/**
 * Cursor CLI keeps conversation blobs in a durable client store (SQLite) across
 * Runs. ConversationStateStructure only holds blob IDs; the server re-fetches
 * them via get_blob on the next turn. Our per-Run session.blobs Map was wiped
 * on stream close, so follow-up gets echoed 32-byte hashes → server JSON.parse
 * fails ("Unexpected token ... is not valid JSON").
 *
 * This store is keyed by conversation_id and survives across Run streams.
 * At a successful TurnEnded it is compacted to the graph reachable from the
 * latest checkpoint, matching Cursor CLI's conversation-export traversal.
 */

import { errorMessage } from "../debug.js"
import { collectReachableConversationBlobIds, isLastTurnUnanswered } from "./blob-reachability.js"

function hex(b: Uint8Array): string {
  let s = ""
  for (let i = 0; i < b.length; i++) s += b[i]!.toString(16).padStart(2, "0")
  return s
}

const byConversation = new Map<string, Map<string, Uint8Array>>()

function retainedBlobStats(current: Map<string, Uint8Array>): { count: number; bytes: number } {
  let bytes = 0
  for (const data of current.values()) bytes += data.length
  return { count: current.size, bytes }
}

function bucket(conversationId: string): Map<string, Uint8Array> {
  let m = byConversation.get(conversationId)
  if (!m) {
    m = new Map()
    byConversation.set(conversationId, m)
  }
  return m
}

export function setConversationBlob(
  conversationId: string,
  blobId: Uint8Array,
  blobData: Uint8Array,
): string {
  const key = hex(blobId)
  // Copy so decode buffers can't mutate the store later.
  bucket(conversationId).set(key, new Uint8Array(blobData))
  return key
}

export function getConversationBlob(
  conversationId: string,
  blobId: Uint8Array,
): Uint8Array | undefined {
  return byConversation.get(conversationId)?.get(hex(blobId))
}

/** Throws when the store lacks a part of the turn. */
export function lastTurnUnanswered(conversationId: string, checkpoint: Uint8Array): boolean {
  return isLastTurnUnanswered(checkpoint, (id) => getConversationBlob(conversationId, id) ?? (isBlobIdHash(id) ? undefined : id))
}

/** What this module copy holds for all conversations. */
export function conversationBlobTotals(): { conversations: number; blobs: number; bytes: number } {
  const totals = { conversations: byConversation.size, blobs: 0, bytes: 0 }
  for (const blobs of byConversation.values()) {
    const { count, bytes } = retainedBlobStats(blobs)
    totals.blobs += count
    totals.bytes += bytes
  }
  return totals
}

export function conversationBlobCount(conversationId: string): number {
  return byConversation.get(conversationId)?.size ?? 0
}

export type ConversationBlobSnapshot = {
  id: string
  data: Uint8Array
}

export type ConversationBlobCompaction = {
  blobs: ConversationBlobSnapshot[]
  beforeCount: number
  beforeBytes: number
  afterCount: number
  afterBytes: number
  compacted: boolean
  fallbackReason?: string
  /** Fork: the retained blobs exceed `maxBytes`, so none were copied. */
  oversized?: boolean
}

export type ConversationBlobGraphStats = {
  count: number
  bytes: number
  complete: boolean
  inlineVideo?: true
  fallbackReason?: string
}

/**
 * Measure the checkpoint-reachable blob graph without mutating the store.
 * Incomplete graphs conservatively report the complete retained bucket, since
 * that is what the KV channel may have to serve if the checkpoint is used.
 */
export function inspectConversationBlobGraph(
  conversationId: string,
  checkpoint: Uint8Array | undefined,
): ConversationBlobGraphStats {
  const current = byConversation.get(conversationId) ?? new Map<string, Uint8Array>()
  const retainedStats = (fallbackReason?: string): ConversationBlobGraphStats => ({
    ...retainedBlobStats(current),
    complete: fallbackReason === undefined,
    ...(fallbackReason ? { fallbackReason } : {}),
  })
  if (!checkpoint?.length) return retainedStats("checkpoint unavailable")
  try {
    let inlineVideo = false
    let missing: string | undefined
    const reachable = collectReachableConversationBlobIds(checkpoint, (id) => {
      const stored = current.get(hex(id))
      if (stored) return stored
      return isBlobIdHash(id) ? undefined : id
    }, () => { inlineVideo = true }, reason => { missing ??= reason })
    if (missing) return { ...retainedStats(missing), ...(inlineVideo ? { inlineVideo: true } : {}) }
    let count = 0
    let bytes = 0
    for (const id of reachable) {
      const data = current.get(id)
      if (!data) continue
      count++
      bytes += data.length
    }
    return { count, bytes, complete: true, ...(inlineVideo ? { inlineVideo: true } : {}) }
  } catch (error) {
    return retainedStats(errorMessage(error))
  }
}

/** Copy all durable blobs so a completed turn can be persisted atomically. */
export function snapshotConversationBlobs(conversationId: string): ConversationBlobSnapshot[] {
  return [...(byConversation.get(conversationId) ?? [])].map(([id, data]) => ({
    id,
    data: new Uint8Array(data),
  }))
}

/**
 * Keep only blobs reachable from the latest checkpoint and snapshot them.
 * Malformed/unknown state or a missing referenced hash falls back to retaining
 * every blob: cache size must never come at the cost of restart correctness.
 * `keepInMemory`: snapshot only, for a Run still in progress, whose next
 * checkpoint may reference blobs this one does not.
 * `maxBytes`: copy nothing when the retained blobs are larger (`oversized`).
 */
export function compactConversationBlobs(
  conversationId: string,
  checkpoint: Uint8Array | undefined,
  options?: { keepInMemory?: boolean; maxBytes?: number },
): ConversationBlobCompaction {
  const current = byConversation.get(conversationId) ?? new Map<string, Uint8Array>()
  const before = retainedBlobStats(current)
  const beforeCount = before.count
  const beforeBytes = before.bytes
  const over = (bytes: number) => options?.maxBytes !== undefined && bytes > options.maxBytes
  const fallback = (reason: string): ConversationBlobCompaction => ({
    blobs: over(beforeBytes) ? [] : snapshotConversationBlobs(conversationId),
    beforeCount,
    beforeBytes,
    afterCount: beforeCount,
    afterBytes: beforeBytes,
    compacted: false,
    fallbackReason: reason,
    ...(over(beforeBytes) ? { oversized: true } : {}),
  })

  if (!checkpoint?.length) return fallback("checkpoint unavailable")

  try {
    const reachable = collectReachableConversationBlobIds(checkpoint, (id) => {
      const stored = current.get(hex(id))
      if (stored) return stored
      // Cursor occasionally uses short literal content as its own id.
      return isBlobIdHash(id) ? undefined : id
    })
    const retained = new Map(
      [...current].filter(([id]) => reachable.has(id)),
    )
    if (!options?.keepInMemory) {
      if (retained.size > 0) byConversation.set(conversationId, retained)
      else byConversation.delete(conversationId)
    }
    const afterBytes = [...retained.values()].reduce((total, data) => total + data.length, 0)
    return {
      blobs: over(afterBytes) ? [] : [...retained].map(([id, data]) => ({ id, data: new Uint8Array(data) })),
      beforeCount,
      beforeBytes,
      afterCount: retained.size,
      afterBytes,
      compacted: true,
      ...(over(afterBytes) ? { oversized: true } : {}),
    }
  } catch (error) {
    return fallback(errorMessage(error))
  }
}

/** Replace the in-memory blob bucket when restoring a persisted conversation. */
export function restoreConversationBlobs(
  conversationId: string,
  blobs: readonly ConversationBlobSnapshot[],
): void {
  if (!conversationId) return
  const restored = new Map<string, Uint8Array>()
  for (const blob of blobs) {
    if (!/^(?:[0-9a-f]{2})+$/i.test(blob.id)) continue
    restored.set(blob.id.toLowerCase(), new Uint8Array(blob.data))
  }
  if (restored.size > 0) byConversation.set(conversationId, restored)
  else byConversation.delete(conversationId)
}

/** Drop all blobs for a conversation (compaction conversation reset). */
export function clearConversationBlobs(conversationId: string): void {
  byConversation.delete(conversationId)
}

/** SHA-256 content hashes are 32 non-text bytes — never echo those as content. */
export function isBlobIdHash(blobId: Uint8Array): boolean {
  if (blobId.length !== 32) return false
  // Content-as-id payloads can also be 32 bytes (short JSON). Real hashes are
  // binary; if every byte is printable ASCII/UTF-8 text, treat as content.
  for (let i = 0; i < blobId.length; i++) {
    const b = blobId[i]!
    if (b < 0x09 || (b > 0x0d && b < 0x20) || b > 0x7e) return true
  }
  return false
}

export function resetConversationBlobsForTests(): void {
  byConversation.clear()
}
