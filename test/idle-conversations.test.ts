import { afterEach, expect, test } from "bun:test"
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { queueConversationStateWrite, resetHostHistoryRewritesForTests } from "../src/host-history-rewrite.js"
import { bindConversationId, peekConversationId, resetConversationBindingsForTests } from "../src/protocol/conversation-bind.js"
import {
  conversationCacheFilePath, getPersistedConversation, resetConversationPersistenceForTests,
  setConversationPersistenceHookForTests,
} from "../src/protocol/conversation-persistence.js"
import {
  hydrateConversationState, IDLE_CONVERSATION_MS, persistConversationState, releaseIdleConversations,
  resetIdleConversationsForTests, resetSnapshotGenerationsForTests, setSnapshotBlobLimitForTests,
} from "../src/protocol/conversation-state.js"
import {
  conversationBlobCount, getConversationBlob, resetConversationBlobsForTests, setConversationBlob,
} from "../src/protocol/blob-store.js"
import { getCheckpoint, resetCheckpointsForTests, setCheckpoint } from "../src/protocol/checkpoint.js"
import { SessionManager } from "../src/session.js"
import type { BidiStream } from "../src/transport/connect.js"
import { sessionFixture } from "./session-fixture.js"

const roots: string[] = []
afterEach(() => {
  setConversationPersistenceHookForTests()
  setSnapshotBlobLimitForTests()
  resetHostHistoryRewritesForTests()
  resetConversationPersistenceForTests()
  resetConversationBindingsForTests()
  resetSnapshotGenerationsForTests()
  resetIdleConversationsForTests()
  resetConversationBlobsForTests()
  resetCheckpointsForTests()
  for (const value of roots.splice(0)) rmSync(value, { recursive: true, force: true })
})

const id = Uint8Array.from({ length: 32 }, (_, i) => (i * 7 + 131) & 0xff)
const data = new Uint8Array(5000).fill(7)
/** ConversationStateStructure.turns (8) naming the blob. */
const checkpoint = () => Uint8Array.from([0x42, id.length, ...id])
const later = () => Date.now() + IDLE_CONVERSATION_MS + 1
const unused = () => 0

async function saved(sessionKey: string, runInProgress = false) {
  const cache = mkdtempSync(join(tmpdir(), "cursor-idle-conversation-"))
  roots.push(cache)
  const conversationId = peekConversationId(sessionKey)
  setConversationBlob(conversationId, id, data)
  setCheckpoint(conversationId, checkpoint())
  const save = () => persistConversationState(cache, {
    sessionKey, conversationId, requestContext: { rules_info_complete: true }, runInProgress,
  })
  await save()
  const held = () => ({ blobs: conversationBlobCount(conversationId), checkpoint: getCheckpoint(conversationId) })
  return { cache, conversationId, save, held, file: conversationCacheFilePath(cache, sessionKey) }
}
const released = { blobs: 0, checkpoint: undefined }

test("an idle saved conversation leaves memory and is back, unchanged, before its next Run", async () => {
  const { cache, conversationId, held } = await saved("idle")
  const before = held()
  releaseIdleConversations(unused)
  expect(held()).toEqual(before)
  releaseIdleConversations(unused, later())
  expect(held()).toEqual(released)
  await Promise.all([hydrateConversationState(cache, "idle"), hydrateConversationState(cache, "idle")])
  expect(held()).toEqual(before)
  expect(getConversationBlob(conversationId, id)).toEqual(data)
  releaseIdleConversations(unused, later())
  expect(held()).toEqual(released)
  await hydrateConversationState(cache, "idle")
  expect(held()).toEqual(before)
})

test("a conversation in use, used lately or not saved as it is now stays", async () => {
  const { cache, conversationId, held } = await saved("busy")
  releaseIdleConversations(() => Infinity, later())
  releaseIdleConversations(() => later() - 60_000, later())
  expect(held().blobs).toBe(1)
  const before = later()
  await new Promise((resolve) => setTimeout(resolve, 5))
  await hydrateConversationState(cache, "busy")
  releaseIdleConversations(unused, before)
  expect(held().blobs).toBe(1)
  setCheckpoint(conversationId, checkpoint())
  releaseIdleConversations(unused, later())
  expect(held().blobs).toBe(1)
})

test("a save in progress, one too large and one that failed release nothing", async () => {
  const running = await saved("running", true)
  releaseIdleConversations(unused, later())
  expect(running.held().blobs).toBe(1)

  setSnapshotBlobLimitForTests(100)
  const large = await saved("large")
  releaseIdleConversations(unused, later())
  expect(existsSync(large.file)).toBe(false)
  expect(large.held().blobs).toBe(1)
  setSnapshotBlobLimitForTests()

  const failed = await saved("failed")
  rmSync(failed.cache, { recursive: true })
  writeFileSync(failed.cache, "")
  await failed.save().catch(() => {})
  releaseIdleConversations(unused, later())
  expect(failed.held().blobs).toBe(1)
})

for (const [name, limit, runInProgress] of [["too large", 100, false], ["of a turn in progress", undefined, true]] as const) {
  test(`a slow save that ends after a newer one was taken, ${name}, releases nothing`, async () => {
    const cache = mkdtempSync(join(tmpdir(), "cursor-idle-conversation-"))
    roots.push(cache)
    const conversationId = peekConversationId("slow")
    setConversationBlob(conversationId, id, data)
    setCheckpoint(conversationId, checkpoint())
    let finish!: () => void
    const gate = new Promise<void>((resolve) => { finish = resolve })
    let writes = 0
    setConversationPersistenceHookForTests(async (phase) => { if (phase === "before-write" && writes++ === 0) await gate })
    const save = (inProgress: boolean) => persistConversationState(cache, {
      sessionKey: "slow", conversationId, requestContext: { rules_info_complete: true }, runInProgress: inProgress,
    })
    const slow = save(false)
    while (writes === 0) await new Promise((resolve) => setTimeout(resolve, 1))
    setSnapshotBlobLimitForTests(limit)
    const newer = save(runInProgress)
    finish()
    await Promise.all([slow, newer])
    releaseIdleConversations(unused, later())
    expect(conversationBlobCount(conversationId)).toBe(1)
    expect(getCheckpoint(conversationId)).toBeDefined()
  })
}

test("after its snapshot record was evicted, a released conversation is read from disk once", async () => {
  const { cache, conversationId, held } = await saved("evicted")
  const before = held()
  releaseIdleConversations(unused, later())
  resetConversationBindingsForTests()
  resetSnapshotGenerationsForTests()
  let reads = 0
  setConversationPersistenceHookForTests((phase) => { if (phase === "full-decode") reads++ })
  await hydrateConversationState(cache, "evicted")
  expect(reads).toBe(1)
  expect(held()).toEqual(before)
  expect(getConversationBlob(conversationId, id)).toEqual(data)
})

test("a save without a context takes it from the conversation's own snapshot, else nothing is released", async () => {
  const { cache, conversationId } = await saved("evicted-context")
  const save = (id: string) => persistConversationState(cache, { sessionKey: "evicted-context", conversationId: id, requestContext: {} })
  await save(conversationId)
  expect((await getPersistedConversation(cache, "evicted-context"))?.requestContext).toEqual({ rules_info_complete: true })
  const { conversationId: next } = bindConversationId("evicted-context", { reset: true })
  setConversationBlob(next, id, data)
  setCheckpoint(next, checkpoint())
  await save(next)
  expect(await getPersistedConversation(cache, "evicted-context")).toBeUndefined()
  releaseIdleConversations(unused, later())
  expect(conversationBlobCount(next)).toBe(1)
})

test("a queued write holds the release back, and a read-back waits for one", async () => {
  const { cache, held, save } = await saved("writing")
  let finish!: () => void
  const gate = new Promise<void>((resolve) => { finish = resolve })
  const other = queueConversationStateWrite(cache, "writing", () => gate)
  const queued = save()
  releaseIdleConversations(unused, later())
  expect(held().blobs).toBe(1)
  finish()
  await Promise.all([other, queued])
  releaseIdleConversations(unused, later())
  expect(held()).toEqual(released)
  let landed = false
  void queueConversationStateWrite(cache, "writing", async () => {
    await new Promise((resolve) => setTimeout(resolve, 20))
    landed = true
  })
  await hydrateConversationState(cache, "writing")
  expect(landed).toBe(true)
  expect(held().blobs).toBe(1)
})

for (const [name, damage] of [
  ["missing", (file: string) => rmSync(file)],
  ["cut off", (file: string) => writeFileSync(file, readFileSync(file).subarray(0, 60))],
  ["empty", (file: string) => writeFileSync(file, "")],
] as const) {
  test(`with its snapshot ${name}, a released conversation starts from host history as after a restart`, async () => {
    const { cache, held, file } = await saved("damaged")
    releaseIdleConversations(unused, later())
    damage(file)
    const restored = await hydrateConversationState(cache, "damaged").catch(() => "failed")
    const afterRelease = { restored, ...held() }
    resetConversationPersistenceForTests()
    resetConversationBindingsForTests()
    resetSnapshotGenerationsForTests()
    resetIdleConversationsForTests()
    resetConversationBlobsForTests()
    resetCheckpointsForTests()
    const afterRestart = { restored: await hydrateConversationState(cache, "damaged").catch(() => "failed"), ...held() }
    expect(afterRelease).toEqual(afterRestart)
    expect(held()).toEqual(released)
  })
}

test("a save of a released conversation leaves the complete snapshot alone", async () => {
  const { cache, save, held } = await saved("late")
  releaseIdleConversations(unused, later())
  await save()
  expect((await getPersistedConversation(cache, "late"))?.blobs.length).toBe(1)
  await hydrateConversationState(cache, "late")
  expect(held().blobs).toBe(1)
})

test("a Run counts as use of its conversation while it is open, when it ends, and without an OpenCode session", () => {
  const manager = new SessionManager()
  const session = sessionFixture({
    sessionId: "side",
    conversationId: "conversation",
    stream: { write: () => true, end: () => {}, destroy: () => {}, frames: async function* () {} } as unknown as BidiStream,
    frames: (async function* (): AsyncGenerator<never> {})(),
    pending: new Map(),
    heartbeat: null,
    heartbeatFrame: new Uint8Array(),
    blobs: new Map(),
    advertisedToolNames: new Set<string>(),
    requestContext: {},
    pumpActive: false,
    allowTools: true,
  } as unknown as Parameters<typeof sessionFixture>[0])
  expect(manager.lastConversationUse("ses", "conversation")).toBe(0)
  manager.registerSession(session)
  expect(manager.lastConversationUse("ses", "conversation")).toBe(Infinity)
  manager.close(session)
  expect(Date.now() - manager.lastConversationUse("ses", "conversation")).toBeLessThan(5_000)
  manager.dispose()
})
