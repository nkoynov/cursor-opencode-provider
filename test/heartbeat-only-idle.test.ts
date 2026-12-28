import { afterEach, describe, expect, it } from "bun:test"
import { heartbeatOnlySilenceNote, pump, pumpWithRecovery, readHeldRun, type CursorRunRecovery } from "../src/language-model.js"
import { encodeMessage } from "../src/protocol/messages.js"
import { resolveContinuationPolicy, sessionManager, type CursorSession, type Frame } from "../src/session.js"
import type { CursorProviderError } from "../src/errors.js"
import { recordEarlySteer, resetHostSteersForTests } from "../src/host-steer.js"
import { sessionFixture } from "./session-fixture.js"

type TimedFrame = { frame: Frame; afterMs?: number }

const IDLE_MS = 60
const CAP_MS = 250

const frame = (message: Record<string, unknown>): Frame => ({ flags: 0, payload: encodeMessage("AgentServerMessage", message) })
const heartbeat = () => frame({ interaction_update: { heartbeat: {} } })
const text = (delta: string) => frame({ interaction_update: { text_delta: { text: delta } } })
const turnEnded = () => frame({ interaction_update: { turn_ended: { input_tokens: 1, output_tokens: 1 } } })
const checkpoint = (bytes: number[]) => frame({ conversation_checkpoint_update: Uint8Array.from(bytes) })
// `InteractionUpdate.token_delta` #8 { count #1 = 5 }, a member the provider does not decode.
const tokenDelta = (): Frame => ({ flags: 0, payload: Uint8Array.from([0x0a, 0x04, 0x42, 0x02, 0x08, 0x05]) })
const awaitStarted = (callId: string, blockUntilMs: number) => frame({
  interaction_update: {
    tool_call_started: { call_id: callId, tool_call: { await_tool_call: { args: { block_until_ms: blockUntilMs } } } },
  },
})
const awaitCompleted = (callId: string) => frame({
  interaction_update: { tool_call_completed: { call_id: callId, tool_call: { await_tool_call: { args: {} } } } },
})

const heartbeats = (forMs: number, everyMs = 20): TimedFrame[] =>
  Array.from({ length: Math.ceil(forMs / everyMs) }, () => ({ frame: heartbeat(), afterMs: everyMs }))

const live: CursorSession[] = []

function fakeSession(id: string, frames: TimedFrame[], capMs = CAP_MS): CursorSession {
  let index = 0
  const session = sessionFixture({
    sessionId: `${id}-${Math.random().toString(16).slice(2)}`,
    conversationId: `conv-${id}`,
    stream: {
      write() { return true },
      end() {},
      frames: () => ({ async *[Symbol.asyncIterator]() {} }),
      destroy() {},
      isClosed: () => false,
      onTerminal: () => () => {},
    } as never,
    frames: {
      next: async () => {
        const next = frames[index++]
        if (!next) return await new Promise<IteratorResult<Frame>>(() => {})
        if (next.afterMs) await Bun.sleep(next.afterMs)
        return { done: false, value: next.frame }
      },
    } as never,
    pending: new Map(),
    displayToolCalls: new Map(),
    nextBridgedExecId: 900_000,
    blobs: new Map(),
    toolDescriptors: [],
    requestContext: {},
    allowTools: true,
    usageEstimate: { inputTokens: 0, outputTokens: 0, cacheRead: 0, cacheWrite: 0, reasoningTokens: 0 },
    pumpActive: false,
    heartbeat: null,
    policy: { semanticIdleMs: IDLE_MS, hardCapMs: 600_000, heartbeatMs: 5, heartbeatOnlyIdleMs: capMs },
  })
  live.push(session)
  return session
}

function controller(parts: Array<{ type: string; delta?: string }> = []) {
  return {
    enqueue(part: { type: string; delta?: string }) { parts.push(part) },
    close() {},
    error(error: unknown) { throw error },
  } as unknown as ReadableStreamDefaultController<any>
}

const ids = { textId: "t", reasoningId: "r" }

afterEach(() => {
  for (const session of live.splice(0)) {
    if (!session.closed) sessionManager.close(session, "ordinary-cleanup")
  }
})

async function failure(run: Promise<unknown>): Promise<CursorProviderError | undefined> {
  return run.then(() => undefined, (cause: unknown) => cause as CursorProviderError)
}

describe("heartbeat-only silence cap", () => {
  it("defaults to 15 minutes, takes an override and refuses one below the idle window", () => {
    expect(resolveContinuationPolicy(undefined).heartbeatOnlyIdleMs).toBe(900_000)
    expect(resolveContinuationPolicy({ heartbeatOnlyIdleMs: 600_000 }).heartbeatOnlyIdleMs).toBe(600_000)
    expect(resolveContinuationPolicy({ semanticIdleMs: 1_200_000, hardCapMs: 1_200_000 }).heartbeatOnlyIdleMs).toBe(1_200_000)
    expect(() => resolveContinuationPolicy({ heartbeatOnlyIdleMs: 20_000 })).toThrow(/heartbeatOnlyIdleMs/)
    expect(() => resolveContinuationPolicy({ heartbeatOnlyIdleMs: 0 })).toThrow(/heartbeatOnlyIdleMs/)
    expect(() => resolveContinuationPolicy({ heartbeatOnlyIdleMs: 1.5 })).toThrow(/heartbeatOnlyIdleMs/)
  })

  it("ends a Run that sends only heartbeats after its last output, as a retryable idle timeout", async () => {
    const session = fakeSession("hb-only", [
      { frame: text("Working on it.") },
      ...heartbeats(CAP_MS * 3),
      { frame: turnEnded() },
    ])
    const started = Date.now()
    const error = await failure(pump(session, controller(), ids))
    const elapsed = Date.now() - started
    expect(error).toMatchObject({ code: "CURSOR_HEARTBEAT_ONLY_TIMEOUT", transient: true })
    expect(error?.message).toContain("only heartbeats")
    expect(elapsed).toBeGreaterThanOrEqual(CAP_MS - 5)
    expect(elapsed).toBeLessThan(CAP_MS * 2)
  })

  it("keeps a Run whose real progress continues past the cap, token counts included", async () => {
    const progress: TimedFrame[] = []
    for (let i = 0; i < 8; i++) {
      progress.push(...heartbeats(100), { frame: i % 2 ? tokenDelta() : text(".") })
    }
    const session = fakeSession("hb-progress", [...progress, { frame: turnEnded() }])
    const parts: Array<{ type: string }> = []
    const started = Date.now()
    await pump(session, controller(parts), ids)
    expect(Date.now() - started).toBeGreaterThan(CAP_MS * 2)
    expect(parts.at(-1)?.type).toBe("finish")
  })

  it("lets a Cursor-side wait run to its block, then caps the heartbeats after it", async () => {
    const waited = fakeSession("hb-wait", [
      { frame: awaitStarted("w1", 400) },
      ...heartbeats(500),
      { frame: awaitCompleted("w1") },
      { frame: turnEnded() },
    ])
    const parts: Array<{ type: string }> = []
    await pump(waited, controller(parts), ids)
    expect(parts.at(-1)?.type).toBe("finish")

    const stuck = fakeSession("hb-wait-stuck", [{ frame: awaitStarted("w2", 100) }, ...heartbeats(5_000)])
    const started = Date.now()
    const error = await failure(pump(stuck, controller(), ids))
    const elapsed = Date.now() - started
    expect(error).toMatchObject({ code: "CURSOR_HEARTBEAT_ONLY_TIMEOUT" })
    expect(error?.message).toContain("only heartbeats")
    expect(elapsed).toBeGreaterThanOrEqual(100 + CAP_MS - 5)
    expect(elapsed).toBeLessThan(100 + CAP_MS * 2)
  })

  it("lets a wait for a background subagent run, then caps the heartbeats after it", async () => {
    const session = fakeSession("hb-child", [{ frame: text("Waiting.") }, ...heartbeats(5_000)])
    let ended = 0
    session.childWaits = new Map([[57, () => {}]])
    setTimeout(() => {
      session.childWaits!.clear()
      session.childWaitsEndedAt = ended = Date.now()
      session.resumeAfterChildWait?.()
    }, CAP_MS * 2)
    const error = await failure(pump(session, controller(), ids))
    expect(error).toMatchObject({ code: "CURSOR_HEARTBEAT_ONLY_TIMEOUT" })
    expect(ended).toBeGreaterThan(0)
    expect(Date.now() - ended).toBeGreaterThanOrEqual(CAP_MS - 5)
    expect(Date.now() - ended).toBeLessThan(CAP_MS * 2)
  })

  it("leaves a pending host call to the hard cap, and times the silence from its delivered result", async () => {
    const session = fakeSession("hb-pending", heartbeats(5_000))
    sessionManager.registerPending(1, session, "shell_result", "bash")
    readHeldRun(session)
    await Bun.sleep(CAP_MS * 2)
    expect(session.closed).toBe(false)
    expect(session.heartbeatsSinceProgress).toBeGreaterThan(5)
    const claim = sessionManager.claim(session.sessionId, 1)
    expect("session" in claim).toBe(true)
    const delivered = Date.now()
    expect(await sessionManager.deliverClaim(claim as Parameters<typeof sessionManager.deliverClaim>[0], [Uint8Array.of(1)]))
      .toMatchObject({ kind: "delivered" })

    const error = await failure(pump(session, controller(), ids))
    expect(error).toMatchObject({ code: "CURSOR_HEARTBEAT_ONLY_TIMEOUT" })
    expect(error?.message).toContain("only heartbeats")
    expect(Date.now() - delivered).toBeGreaterThanOrEqual(CAP_MS - 5)
    expect(Date.now() - delivered).toBeLessThan(CAP_MS * 2)
  })

  it("resumes the cut Run from its checkpoint", async () => {
    const recoveries: CursorRunRecovery[] = []
    const started = Date.now()
    const final = await pumpWithRecovery({
      initialSession: fakeSession("hb-resume", [
        { frame: text("partial") },
        { frame: checkpoint([0x0a, 0x01, 0x07]) },
        ...heartbeats(5_000),
      ]),
      controller: controller(),
      retryPolicy: { maxAttempts: 3, baseDelayMs: 0, maxDelayMs: 0 },
      recover: async (recovery) => {
        recoveries.push(recovery)
        return fakeSession("hb-resumed", [{ frame: text(" rest") }, { frame: turnEnded() }])
      },
    })
    expect(final.sessionId).toStartWith("hb-resumed")
    expect(recoveries.map((recovery) => recovery.kind)).toEqual(["resume"])
    expect(Date.now() - started).toBeLessThan(CAP_MS * 2)
  })

  it("starts the silence and the idle window over, without the old Run's waits, when the Run is sent again on a new stream", () => {
    const session = fakeSession("hb-replaced", [])
    sessionManager.registerSession(session)
    session.lastProgressAt = Date.now() - 3_600_000
    session.lastProgressKind = "interaction_update.text_delta"
    session.semanticDeadlineAt = Date.now() - 14_000
    session.cursorWaits = new Map([["w-old", Date.now() + 3_600_000]])
    sessionManager.replaceStream(session, session.stream, "replacement-run")
    expect(session.lastProgressAt).toBeGreaterThan(Date.now() - 1_000)
    expect(session.lastProgressKind).toBe("run-request")
    expect(session.semanticDeadlineAt).toBeGreaterThanOrEqual(Date.now() + IDLE_MS - 1_000)
    expect(session.cursorWaits.size).toBe(0)
  })

  it("gives a follow-up Run its whole idle window after a slow reopen", async () => {
    resetHostSteersForTests()
    const session = fakeSession("hb-slow-reopen", [
      { frame: text("Done with that.") },
      { frame: checkpoint([0x0a, 0x01, 0x07]) },
      { frame: turnEnded() },
    ])
    sessionManager.registerSession(session)
    session.openCodeSessionId = `ses_${session.sessionId}`
    recordEarlySteer({
      sessionID: session.openCodeSessionId, inboxID: "i1", text: "also do X", injectionId: "inj1",
      run: session.sessionId, delivered: false, checkpointed: false, answered: false, promoted: true,
    })
    let reopened = 0
    session.reopenWithUserMessage = async () => {
      reopened++
      await Bun.sleep(IDLE_MS * 2)
      let sent = false
      const followUp: AsyncIterator<Frame> = {
        next: async () => {
          if (sent) return await new Promise<IteratorResult<Frame>>(() => {})
          sent = true
          await Bun.sleep(IDLE_MS / 2)
          return { done: false, value: turnEnded() }
        },
      }
      sessionManager.replaceStream(session, { ...session.stream, frames: () => ({ [Symbol.asyncIterator]: () => followUp }) }, "follow-up")
    }
    const parts: Array<{ type: string }> = []
    await pump(session, controller(parts), ids)
    resetHostSteersForTests()
    expect(reopened).toBe(1)
    expect(parts.at(-1)?.type).toBe("finish")
  })

  it("does not count a reply still uploading to Cursor as silence", async () => {
    const blobRequest = frame({ kv_server_message: { id: 4, get_blob_args: { blob_id: Uint8Array.of(0xb1, 0x0b) } } })
    const session = fakeSession("hb-upload", [{ frame: blobRequest }, ...heartbeats(5_000)])
    session.blobs.set("b10b", new Uint8Array(64).fill(7))
    const stream = session.stream as unknown as Record<string, unknown>
    stream.write = () => false
    stream.waitForDrain = () => Bun.sleep(CAP_MS * 2)
    const started = Date.now()
    const error = await failure(pump(session, controller(), ids))
    expect(error).toMatchObject({ code: "CURSOR_HEARTBEAT_ONLY_TIMEOUT" })
    expect(Date.now() - started).toBeGreaterThanOrEqual(CAP_MS * 3 - 5)
  })

  it("leaves a Run that sent nothing at all to the ordinary idle timeout, also when both limits are equal", async () => {
    const session = fakeSession("hb-none", [{ frame: text("Working on it.") }], IDLE_MS)
    const error = await failure(pump(session, controller(), ids))
    expect(error).toMatchObject({ code: "CURSOR_SEMANTIC_IDLE_TIMEOUT" })
    expect(error?.message).toContain("sent no frames")
  })

  it("notes each interval of heartbeat-only silence once, with the last real frame", () => {
    const session = fakeSession("hb-note", [], 900_000)
    const start = 1_000_000
    session.lastProgressAt = start
    session.lastProgressKind = "interaction_update.text_delta"
    session.heartbeatsSinceProgress = 61
    expect(heartbeatOnlySilenceNote(session, start + 299_000)).toBeUndefined()
    expect(heartbeatOnlySilenceNote(session, start + 300_500)).toBe(
      `recovery: heartbeat-only silence sessionId=${session.sessionId} minutes=5 ` +
        "lastProgress=interaction_update.text_delta heartbeats=61 capMinutes=15",
    )
    expect(heartbeatOnlySilenceNote(session, start + 301_000)).toBeUndefined()
    expect(heartbeatOnlySilenceNote(session, start + 600_000)).toContain("minutes=10")

    session.cursorWaits = new Map([["w1", start + 660_000]])
    expect(heartbeatOnlySilenceNote(session, start + 700_000)).toBeUndefined()
    expect(heartbeatOnlySilenceNote(session, start + 960_500)).toContain("minutes=5")
  })
})
