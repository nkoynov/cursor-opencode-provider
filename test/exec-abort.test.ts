import { afterEach, describe, expect, it } from "bun:test"
import { SessionActivityTracker } from "../src/activity.js"
import {
  deliverContinuationResults,
  lostRunUnrebuildable,
  preparePriorSessionForFreshTurn,
  pumpWithRecovery,
  resetTurnStateForTests,
} from "../src/language-model.js"
import { decodeMessage, encodeMessage } from "../src/protocol/messages.js"
import { historyCoverage } from "../src/replay-safety.js"
import { toolsToDescriptors, type ParsedExecRequest } from "../src/protocol/tools.js"
import { announceCall, createStepOrder, holdExec } from "../src/step-order.js"
import { SessionManager, sessionManager, type CursorSession, type Frame, type LostRun } from "../src/session.js"
import { resetCursorShellCalls } from "../src/shell-timeout.js"

const frame = (message: Record<string, unknown>, flags = 0): Frame => ({
  flags,
  payload: encodeMessage("AgentServerMessage", message),
})
const text = (value: string) => frame({ interaction_update: { text_delta: { text: value } } })
const heartbeat = () => frame({ interaction_update: { heartbeat: {} } })
const turnEnded = () => frame({ interaction_update: { turn_ended: { input_tokens: 1, output_tokens: 1 } } })
const execAbort = (id: number) => frame({ exec_server_control_message: { abort: { id } } })
const kvSet = (id: number) => frame({
  kv_server_message: { id, set_blob_args: { blob_id: Uint8Array.from([id, 1, 2, 3]), blob_data: Uint8Array.from([4, 5]) } },
})
const listed = (count: number) => frame({ interaction_update: { tool_requests_listed: { call_count: count } } })
const shell = (id: number, callId: string) => [
  frame({ interaction_update: { tool_call_started: { call_id: callId, tool_call: { shell_tool_call: { args: { command: "touch built && sleep 60", tool_call_id: callId } } } } } }),
  frame({ exec_server_message: { id, shell_stream_args: { command: "touch built && sleep 60", tool_call_id: callId } } }),
]

/** Frames in order; a read past the end waits for `push` (Cursor is quiet). */
function scriptedFrames(initial: Frame[] = []) {
  const queue = [...initial]
  let waiting: ((result: IteratorResult<Frame>) => void) | undefined
  const frames: AsyncIterator<Frame> = {
    next: () => {
      const next = queue.shift()
      if (next) return Promise.resolve({ done: false, value: next })
      return new Promise((resolve) => { waiting = resolve })
    },
  }
  return {
    frames,
    push(...next: Frame[]) {
      for (const item of next) {
        if (waiting) {
          const resolve = waiting
          waiting = undefined
          resolve({ done: false, value: item })
        } else queue.push(item)
      }
    },
  }
}

type Held = CursorSession & { writes: Uint8Array[] }
let seq = 0

function heldSession(frames: AsyncIterator<Frame>): Held {
  const writes: Uint8Array[] = []
  const definitions = [{ name: "bash", description: "Shell" }]
  const tools = toolsToDescriptors(definitions, "opencode", [])
  const session = {
    sessionId: `abort_${++seq}`,
    conversationId: `conv_abort_${seq}`,
    runId: `run_${seq}`,
    openCodeSessionId: `ses_abort_${seq}`,
    stream: {
      write(data: Uint8Array) { writes.push(data); return true },
      end() {},
      destroy() {},
      isClosed: () => false,
      frames: () => ({ [Symbol.asyncIterator]: () => frames }),
    },
    frames,
    pending: new Map(),
    displayToolCalls: new Map(),
    nextBridgedExecId: 900_000,
    blobs: new Map(),
    toolCatalog: definitions,
    knownMcpServers: [],
    toolDescriptors: tools,
    requestContext: { tools, env: { workspace_paths: ["/w"] } },
    usageEstimate: { inputTokens: 0, outputTokens: 0, cacheRead: 0, cacheWrite: 0, reasoningTokens: 0 },
    billing: { key: "run:test", prefixTokens: 0 },
    allowTools: true,
    pumpActive: false,
    heartbeat: null,
    writes,
  } as unknown as Held
  sessionManager.registerSession(session)
  return session
}

const clientMessages = (writes: Uint8Array[]): any[] => writes.map((data) => decodeMessage<any>("AgentClientMessage", data))
const execResults = (writes: Uint8Array[]) =>
  clientMessages(writes).map((message) => message.exec_client_message).filter((message) => message)

function collector() {
  const parts: any[] = []
  const controller = {
    enqueue(part: unknown) { parts.push(part) },
    close() {},
    error() {},
  } as unknown as ReadableStreamDefaultController<any>
  return { parts, controller }
}

const until = async (check: () => boolean) => {
  for (let i = 0; i < 200 && !check(); i++) await Bun.sleep(5)
}

const shellResult = (session: CursorSession, execId: number) => ({
  toolCallId: `cursor_${session.sessionId}_${execId}`,
  sessionId: session.sessionId,
  execId,
  toolName: "shell",
  output: "done",
})

afterEach(() => {
  sessionManager.dispose()
  resetCursorShellCalls()
  resetTurnStateForTests()
})

describe("Cursor's exec abort (ExecServerControlMessage.abort)", () => {
  it("is answered while the host still runs the tool, and leaves other frames for the pump", async () => {
    const script = scriptedFrames([listed(1), ...shell(1, "a")])
    const session = heldSession(script.frames)
    const { controller, parts } = collector()
    await pumpWithRecovery({ initialSession: session, controller, recover: async () => { throw new Error("no") } })
    expect(parts.filter((part) => part.type === "tool-call").map((part) => part.toolCallId)).toEqual([`cursor_${session.sessionId}_1`])
    expect(session.pending.get(1)?.aborted).toBeFalsy()

    script.push(kvSet(7), heartbeat(), execAbort(1), text("Moving on."))
    await until(() => session.pending.get(1)?.aborted === true && (session.heldFrames?.length ?? 0) > 0)

    expect(clientMessages(session.writes).map((message) => message.kv_client_message?.id).filter((id) => id !== undefined)).toEqual([7])
    expect(session.pending.get(1)?.aborted).toBe(true)
    expect(session.heldFrames?.map((held) => held.payload)).toEqual([text("Moving on.").payload])
    expect(session.replaySafety?.historyRebaseUnsafe).toBe(true)
    expect(session.replaySafety?.attempt?.unrebuildable).toBe("aborted-owed-exec")
  })

  for (const id of [0, 1]) {
    it(`leaves history able to rebuild the Run after Cursor aborts an exec the host already answered (id ${id})`, async () => {
      const script = scriptedFrames([listed(1), ...shell(id, "a")])
      const session = heldSession(script.frames)
      const { controller, parts } = collector()
      const recover = async () => { throw new Error("no") }
      await pumpWithRecovery({ initialSession: session, controller, recover })
      expect(await deliverContinuationResults(session, [shellResult(session, id)])).toBe(session)

      // As Cursor sends it: id 0 is left off the wire (`5:2{1:2}`).
      script.push(id === 0 ? { flags: 0, payload: Uint8Array.of(0x2a, 0x02, 0x0a, 0x00) } : execAbort(id), text("Done."), turnEnded())
      await pumpWithRecovery({ initialSession: session, controller, recover })

      expect(parts.filter((part) => part.type === "text-delta").map((part) => part.delta).join("")).toBe("Done.")
      expect(session.replaySafety?.historyRebaseUnsafe).toBeUndefined()
      expect(session.replaySafety?.attempt?.unrebuildable).toBeUndefined()
      expect(historyCoverage(session.replaySafety, new Set()).complete).toBe(false)
      expect(historyCoverage(session.replaySafety, new Set([`${session.sessionId}:${id}`])).complete).toBe(true)
    })
  }

  it("keeps history from rebuilding the Run when Cursor aborts an exec the host still owes mid-pass", async () => {
    const script = scriptedFrames([listed(2), ...shell(1, "a"), execAbort(1), ...shell(2, "b")])
    const session = heldSession(script.frames)
    const { controller } = collector()
    await pumpWithRecovery({ initialSession: session, controller, recover: async () => { throw new Error("no") } })
    await until(() => session.pending.get(1)?.aborted === true)

    expect(session.pending.get(1)?.aborted).toBe(true)
    expect(session.replaySafety?.historyRebaseUnsafe).toBe(true)
    expect(session.replaySafety?.attempt?.unrebuildable).toBe("aborted-owed-exec")
  })

  it("leaves an exec control frame of any other shape to the pump as an unknown frame", async () => {
    const script = scriptedFrames([listed(1), ...shell(1, "a")])
    const session = heldSession(script.frames)
    const { controller } = collector()
    const recover = async () => { throw new Error("no") }
    await pumpWithRecovery({ initialSession: session, controller, recover })
    // 5:2{1:2{1:1,2:0}}: an abort of exec 1 with a field Cursor never sends.
    const extra = { flags: 0, payload: Uint8Array.of(0x2a, 0x06, 0x0a, 0x04, 0x08, 0x01, 0x10, 0x00) }
    script.push(extra, text("Moving on."))
    await until(() => (session.heldFrames?.length ?? 0) === 2)

    expect(session.heldFrames?.map((held) => held.payload)).toEqual([extra.payload, text("Moving on.").payload])
    expect(session.pending.get(1)?.aborted).toBeFalsy()
    expect(session.replaySafety?.historyRebaseUnsafe).toBeUndefined()
    expect(await deliverContinuationResults(session, [shellResult(session, 1)])).toBe(session)
    script.push(turnEnded())
    await pumpWithRecovery({ initialSession: session, controller, recover })
    expect(session.replaySafety?.historyRebaseUnsafe).toBe(true)
    expect(session.replaySafety?.attempt?.unrebuildable).toBe("unknown-or-malformed-frame")
  })

  it("aborts an exec the tool-call ordering still holds back", async () => {
    const script = scriptedFrames([listed(1), ...shell(1, "a")])
    const session = heldSession(script.frames)
    const { controller } = collector()
    await pumpWithRecovery({ initialSession: session, controller, recover: async () => { throw new Error("no") } })
    const order = createStepOrder<Frame, ParsedExecRequest>()
    announceCall(order, "a", true)
    holdExec(order, { callId: "b", execId: 2, frame: text("x"), request: {} as ParsedExecRequest, pending: undefined })
    session.stepOrder = order

    script.push(execAbort(2))
    await until(() => order.held.length === 0)

    expect(order.held).toEqual([])
    expect(session.heldFrames ?? []).toEqual([])
  })

  it("drops the host's late result without a write and keeps the same Run", async () => {
    const session = heldSession(scriptedFrames().frames)
    sessionManager.registerPending(1, session, "shell_stream", "shell")
    sessionManager.registerPending(2, session, "shell_stream", "shell")
    expect(sessionManager.markExecAborted(session, 1)).toBe(true)

    const continued = await deliverContinuationResults(session, [shellResult(session, 1), shellResult(session, 2)])

    expect(continued).toBe(session)
    expect([...new Set(execResults(session.writes).map((message) => message.id))]).toEqual([2])
    expect(session.pending.size).toBe(0)
  })

  it("does not resume the Run's own checkpoint from before a state-changing host exec", async () => {
    const checkpoint = frame({ conversation_checkpoint_update: Uint8Array.of(10, 1, 7) })
    const session = heldSession(scriptedFrames([checkpoint, listed(1), ...shell(1, "a")]).frames)
    const { controller } = collector()
    await pumpWithRecovery({ initialSession: session, controller, recover: async () => { throw new Error("no") } })
    expect(session.resumeCheckpoint).toEqual(Uint8Array.of(10, 1, 7))
    expect(session.sideEffectAfterCheckpoint).toBe(true)
  })

  it("stops resuming the checkpoint from before a withdrawn exec the host ran anyway", async () => {
    const session = heldSession(scriptedFrames().frames)
    session.resumeCheckpoint = Uint8Array.of(10, 1, 7)
    sessionManager.registerPending(1, session, "shell_stream", "shell")
    expect(sessionManager.markExecAborted(session, 1)).toBe(true)

    await deliverContinuationResults(session, [shellResult(session, 1)])

    expect(execResults(session.writes)).toEqual([])
    expect(session.resumeCheckpoint).toBeUndefined()
    expect(session.checkpointRevokedByHostResult).toBe(true)
  })

  it("is not answered with an error when the host starts a new turn", async () => {
    const script = scriptedFrames([turnEnded()])
    const session = heldSession(script.frames)
    sessionManager.registerPending(3, session, "shell_stream", "shell")
    sessionManager.markExecAborted(session, 3)

    expect(await preparePriorSessionForFreshTurn(session.openCodeSessionId, { timeoutMs: 200 })).toBe("drained")
    expect(execResults(session.writes)).toEqual([])
  })

  it("no longer holds the Run for the host's running tool", () => {
    let now = Date.now()
    const timers: Array<{ at: number; fn: () => void; live: boolean }> = []
    const tracker = new SessionActivityTracker()
    const manager = new SessionManager({
      now: () => now,
      setTimer: (fn, delayMs) => {
        const timer = { at: now + delayMs, fn, live: true }
        timers.push(timer)
        return timer as unknown as ReturnType<typeof setTimeout>
      },
      clearTimer: (timer) => { (timer as unknown as { live: boolean }).live = false },
      activitySource: tracker,
    })
    const advance = (ms: number) => {
      const target = now + ms
      for (;;) {
        const due = timers.filter((timer) => timer.live && timer.at <= target).sort((a, b) => a.at - b.at)[0]
        if (!due) break
        now = due.at
        due.live = false
        due.fn()
      }
      now = target
    }
    const session = heldSession(scriptedFrames().frames)
    sessionManager.close(session, "ordinary-cleanup")
    session.closed = false
    manager.registerPending(1, session, "shell_stream", "shell")
    tracker.toolStarted(session.openCodeSessionId!, `cursor_${session.sessionId}_1`)
    advance(20 * 60_000)
    expect(session.closed).toBe(false)

    manager.markExecAborted(session, 1)
    advance(10 * 60_000)
    expect(session.closed).toBe(true)
  })
})

describe("a lost held Run's queued exec aborts", () => {
  const lostRun = (heldFrames: Frame[]): LostRun => ({
    sessionId: "run-1",
    scope: "run-1",
    requestContext: {},
    replaySafety: {
      execs: [{ sessionId: "run-1", id: 1, callId: "first", host: true }, { sessionId: "run-1", id: 2, callId: "second", host: true }],
      announcedCalls: ["first", "second"],
    },
    closeError: null,
    heldFrames,
    owedExecIds: new Set([2]),
    verdictAt: 0,
    expiresAt: Number.MAX_SAFE_INTEGER,
  })

  it("leaves out an abort of an exec the host already answered", () => {
    expect(lostRunUnrebuildable(lostRun([execAbort(1)]), new Set(["run-1:1", "run-1:2"]))).toBeUndefined()
    expect(lostRunUnrebuildable(lostRun([execAbort(7)]), new Set(["run-1:1", "run-1:2"]))).toBeUndefined()
  })

  it("refuses an abort of an exec the host still owed when the Run closed", () => {
    expect(lostRunUnrebuildable(lostRun([execAbort(2)]), new Set(["run-1:1", "run-1:2"]))).toBe("aborted-host-exec")
  })

  it("owes only the execs the host still runs when the Run closes", () => {
    const manager = new SessionManager()
    const session = heldSession(scriptedFrames().frames)
    sessionManager.close(session, "ordinary-cleanup")
    session.closed = false
    manager.registerPending(1, session, "shell_stream", "shell")
    // An input-image write the provider answered itself, under Cursor's exec id.
    manager.registerPending(2, session, "write_result", "write")
    session.pending.get(2)!.answered = true
    session.replaySafety = {
      execs: [1, 2].map((id) => ({ sessionId: session.sessionId, id, callId: `call-${id}`, host: true })),
      announcedCalls: ["call-1", "call-2"],
    }
    manager.close(session, "remote-error")
    const run = manager.lostRun(session.sessionId)!
    expect(run.owedExecIds).toEqual(new Set([1]))
    const completed = new Set([`${session.sessionId}:1`, `${session.sessionId}:2`])
    expect(lostRunUnrebuildable({ ...run, heldFrames: [execAbort(2)] }, completed)).toBeUndefined()
    expect(lostRunUnrebuildable({ ...run, heldFrames: [execAbort(1)] }, completed)).toBe("aborted-host-exec")
    manager.dispose()
  })

  it("tells a lost follow-up Run's queued exec from the first Run's with the same id", () => {
    const run: LostRun = {
      ...lostRun(shell(1, "queued")),
      scope: "run-1-r2",
      replaySafety: {
        execs: [{ sessionId: "run-1", id: 1, callId: "first", host: true }, { sessionId: "run-1-r2", id: 0, callId: "second", host: true }],
        announcedCalls: ["first", "second"],
      },
      owedExecIds: new Set([0]),
    }
    expect(lostRunUnrebuildable(run, new Set(["run-1:1", "run-1-r2:0"]))).toBeUndefined()
    // The same id twice on one Run still can't be told apart.
    expect(lostRunUnrebuildable({ ...run, heldFrames: shell(0, "queued") }, new Set(["run-1:1", "run-1-r2:0"]))).toBe("repeated-exec-id")
  })

  it("refuses an exec control frame of any other shape", () => {
    const extra = { flags: 0, payload: Uint8Array.of(0x2a, 0x06, 0x0a, 0x04, 0x08, 0x01, 0x10, 0x00) }
    expect(lostRunUnrebuildable(lostRun([extra]), new Set(["run-1:1", "run-1:2"]))).toBe("unknown-or-malformed-frame")
  })
})
