import { randomUUID } from "node:crypto"
import { isDebugEnabled, trace } from "./debug.js"
import { pendingConversationStateWrites } from "./host-history-rewrite.js"
import { processShared } from "./process-shared.js"
import { conversationBlobTotals } from "./protocol/blob-store.js"

const copyId = randomUUID()
type Totals = ReturnType<typeof conversationBlobTotals>
const shared = processShared("memory-log.v1", () => ({ loggedAt: 0, copies: new Map<string, Totals>() }))

/** One line a minute for the whole process: what it holds, and how much of that is conversations of all copies. */
export function logMemory(now = Date.now()): void {
  if (!isDebugEnabled()) return
  shared.copies.set(copyId, conversationBlobTotals())
  if (now - shared.loggedAt < 55_000) return
  shared.loggedAt = now
  const mb = (bytes: number) => Math.round(bytes / 1_048_576)
  const { rss, heapTotal, heapUsed, external, arrayBuffers } = process.memoryUsage()
  const totals = [...shared.copies.values()]
  const sum = (key: keyof Totals) => totals.reduce((total, copy) => total + copy[key], 0)
  trace(`memory: rssMB=${mb(rss)} heapTotalMB=${mb(heapTotal)} heapUsedMB=${mb(heapUsed)} externalMB=${mb(external)} ` +
    `arrayBuffersMB=${mb(arrayBuffers)} conversations=${sum("conversations")} blobs=${sum("blobs")} blobMB=${mb(sum("bytes"))} ` +
    `copies=${totals.length} pendingSaves=${pendingConversationStateWrites()}`)
}
