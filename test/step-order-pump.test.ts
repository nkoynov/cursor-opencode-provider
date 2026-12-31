import { afterEach, beforeEach, describe, expect, it } from "bun:test"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import type { LanguageModelV3StreamPart } from "@ai-sdk/provider"
import {
  attachSessionHeartbeat,
  cancelRunForHostInterrupt,
  deliverContinuationResults,
  pump,
  resetTurnStateForTests,
} from "../src/language-model.js"
import { billingLedger } from "../src/billing.js"
import { recordEarlySteer, resetHostSteersForTests } from "../src/host-steer.js"
import { decodeMessage, encodeMessage } from "../src/protocol/messages.js"
import { encodeJsonAsValue, readAllFields } from "../src/protocol/struct.js"
import { OPENCODE_1_TOOL_DIALECT, OPENCODE_2_TOOL_DIALECT, toolsToDescriptors } from "../src/protocol/tools.js"
import { historyCoverage } from "../src/replay-safety.js"
import { HELD_CALL_CANCELLED_REASON } from "../src/step-order.js"
import { callScope } from "../src/call-id.js"
import { sessionManager, type CursorSession, type Frame } from "../src/session.js"
import { sessionFixture } from "./session-fixture.js"
import { withTempHostCache } from "./host-cache.js"
import { waitUntil } from "./wait-until.js"

const frame = (message: Record<string, unknown>): Frame => ({ flags: 0, payload: encodeMessage("AgentServerMessage", message) })
const listed = (call_count: number) => frame({ interaction_update: { tool_requests_listed: { call_count } } })
const started = (call_id: string, tool_call: Record<string, unknown>) =>
  frame({ interaction_update: { tool_call_started: { call_id, tool_call } } })
const editStarted = (callId: string, target: string) => started(callId, { edit_tool_call: { args: { path: target } } })
const shellStarted = (callId: string, command = "git commit -am change") =>
  started(callId, { shell_tool_call: { args: { command } } })
const readExec = (id: number, target: string, tool_call_id: string) =>
  frame({ exec_server_message: { id, read_args: { path: target, tool_call_id } } })
const writeExec = (id: number, target: string, file_text: string, tool_call_id: string) =>
  frame({ exec_server_message: { id, write_args: { path: target, file_text, tool_call_id } } })
const shellExec = (id: number, tool_call_id: string, command = "git commit -am change") =>
  frame({ exec_server_message: { id, shell_stream_args: { command, tool_call_id } } })
const completed = (call_id: string) => frame({ interaction_update: { tool_call_completed: { call_id } } })
const execAbort = (id: number) => frame({ exec_server_control_message: { abort: { id } } })
const ended = () => frame({ interaction_update: { turn_ended: {} } })

/** Frames in order; a read past the end waits until the test pushes more. */
function scriptedFrames(initial: Frame[]) {
  const queue = [...initial]
  let reads = 0
  let waiting: ((result: IteratorResult<Frame>) => void) | undefined
  const iterator: AsyncIterator<Frame> = {
    next: () => {
      reads++
      const next = queue.shift()
      if (next) return Promise.resolve({ done: false, value: next })
      return new Promise((resolve) => { waiting = resolve })
    },
  }
  return {
    iterator,
    reads: () => reads,
    push(...frames: Frame[]) {
      queue.push(...frames)
      const resolve = waiting
      waiting = undefined
      const next = queue.shift()
      if (resolve && next) resolve({ done: false, value: next })
      else if (next) queue.unshift(next)
    },
  }
}

const roots: string[] = []
function workspace(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "cursor-step-order-"))
  roots.push(root)
  return root
}

function fixture(initial: Frame[], root: string) {
  const script = scriptedFrames(initial)
  const writes: Uint8Array[] = []
  const tools = [
    { name: "bash", description: "Shell" },
    { name: "read", description: "Read" },
    { name: "grep", description: "Search" },
    { name: "edit", description: "Edit" },
    { name: "write", description: "Write" },
  ]
  const session = sessionFixture({
    sessionId: `step-order-${Math.random().toString(16).slice(2)}`,
    conversationId: `step-order-conversation-${Math.random().toString(16).slice(2)}`,
    stream: {
      write(data: Uint8Array) { writes.push(data); return true }, end() {}, destroy() {}, isClosed: () => false,
      onTerminal: () => () => {},
      frames: () => ({ [Symbol.asyncIterator]: () => script.iterator }),
    },
    frames: script.iterator, pending: new Map(), displayToolCalls: new Map(),
    nextBridgedExecId: 900_000, blobs: new Map(), toolCatalog: tools,
    toolDescriptors: toolsToDescriptors(tools, "opencode"), requestContext: { env: { workspace_paths: [root] } },
    allowTools: true, pumpActive: false, heartbeat: null, heartbeatCancel: null,
    usageEstimate: { inputTokens: 0, outputTokens: 0, cacheRead: 0, cacheWrite: 0, reasoningTokens: 0 },
  })
  const parts: LanguageModelV3StreamPart[] = []
  const controller = {
    desiredSize: 1, close() {},
    enqueue(part: LanguageModelV3StreamPart) { parts.push(part) },
    error(error: unknown) { throw error },
  } as ReadableStreamDefaultController<LanguageModelV3StreamPart>
  const run = () => pump(session, controller, { textId: "text", reasoningId: "reasoning" })
  return { session, writes, parts, run, push: script.push, reads: script.reads }
}

type Part = LanguageModelV3StreamPart
const toolCalls = (parts: Part[]) => parts.filter((part): part is Extract<Part, { type: "tool-call" }> => part.type === "tool-call")
const finishes = (parts: Part[]) => parts.filter((part): part is Extract<Part, { type: "finish" }> => part.type === "finish")
const replies = (writes: Uint8Array[]) => writes
  .map((bytes) => decodeMessage<any>("AgentClientMessage", bytes).exec_client_message)
  .filter((message) => message !== undefined)
/** Exec ids in the order Cursor got their first reply frame (a shell result streams several). */
const replyOrder = (writes: Uint8Array[]) => [...new Set(replies(writes).map((message) => message.id))]
const replyText = (writes: Uint8Array[], id: number) =>
  JSON.stringify(replies(writes).filter((message) => message.id === id))

async function answer(session: CursorSession, call: Extract<Part, { type: "tool-call" }>, execId: number, extra: Record<string, unknown> = {}) {
  expect(await deliverContinuationResults(session, [{
    sessionId: callScope(session), execId, toolCallId: call.toolCallId, toolName: call.toolName, output: "done", ...extra,
  }])).toBe(session)
}

/** An edit of an existing file, then a command that depends on it, in one step. */
function editThenShell(root: string) {
  const target = path.join(root, "target.txt")
  fs.writeFileSync(target, "before\n")
  return {
    target,
    frames: [
      listed(2),
      editStarted("edit", target),
      readExec(1, target, "edit"),
      shellStarted("shell"),
      shellExec(2, "shell"),
    ],
  }
}

describe("model order in a step that changes a file", () => {
  beforeEach(() => {
    resetTurnStateForTests()
    resetHostSteersForTests()
  })
  afterEach(() => {
    sessionManager.dispose()
    resetTurnStateForTests()
    resetTurnStateForTests()
    billingLedger.clear()
    for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true })
  })

  it("runs the command after the edit's write lands, and answers Cursor in that order", async () => {
    const root = workspace()
    const { target, frames } = editThenShell(root)
    const f = fixture(frames, root)

    await f.run()
    // The edit's private read goes to the host; the command waits.
    expect(toolCalls(f.parts).map((call) => call.toolName)).toEqual(["read"])
    expect(finishes(f.parts)).toHaveLength(1)
    expect([...f.session.pending.keys()]).toEqual([1])
    expect(f.session.stepOrder?.held.map((held) => held.execId)).toEqual([2])

    await answer(f.session, toolCalls(f.parts)[0]!, 1)
    f.push(writeExec(3, target, "after\n", "edit"))
    await f.run()
    // The write is the edit's host call; the command still waits for its result.
    expect(toolCalls(f.parts).map((call) => call.toolName)).toEqual(["read", "edit"])
    expect(f.session.stepOrder?.held.map((held) => held.execId)).toEqual([2])

    await answer(f.session, toolCalls(f.parts)[1]!, 3)
    await f.run()
    const calls = toolCalls(f.parts)
    expect(calls.map((call) => call.toolName)).toEqual(["read", "edit", "bash"])
    expect(calls[2]!.toolCallId).toBe(`cursor_${f.session.sessionId}_2`)
    expect(JSON.parse(calls[2]!.input).command).toBe("git commit -am change")
    expect(finishes(f.parts).map((finish) => finish.finishReason.unified)).toEqual(["tool-calls", "tool-calls", "tool-calls"])
    expect(f.session.stepOrder?.held).toEqual([])

    await answer(f.session, calls[2]!, 2)
    expect(replyOrder(f.writes)).toEqual([1, 3, 2])
    f.push(completed("edit"), completed("shell"), ended())
    await f.run()
    expect(finishes(f.parts).at(-1)!.finishReason.unified).toBe("stop")
  })

  it("releases a call held in the follow-up Run a progress-only turn opens", async () => {
    const root = workspace()
    const { target, frames } = editThenShell(root)
    const checkpointed = frame({
      conversation_checkpoint_update: encodeMessage("ConversationStateStructure", { token_details: { used_tokens: 200, max_tokens: 1_000_000 } }),
    })
    const f = fixture([frame({ interaction_update: { text_delta: { text: "Checking the workspace files" } } }), checkpointed, ended()], root)
    const followUp = scriptedFrames(frames)
    let reopened = 0
    f.session.reopenWithUserMessage = async () => {
      reopened++
      sessionManager.replaceStream(f.session, {
        ...f.session.stream,
        frames: () => ({ [Symbol.asyncIterator]: () => followUp.iterator }),
      }, "follow-up")
    }

    await f.run()
    expect(reopened).toBe(1)
    expect(toolCalls(f.parts).map((call) => call.toolName)).toEqual(["read"])
    expect(f.session.stepOrder?.held.map((held) => held.execId)).toEqual([2])

    await answer(f.session, toolCalls(f.parts)[0]!, 1)
    followUp.push(writeExec(3, target, "after\n", "edit"))
    await f.run()
    expect(toolCalls(f.parts).map((call) => call.toolName)).toEqual(["read", "edit"])

    await answer(f.session, toolCalls(f.parts)[1]!, 3)
    await f.run()
    expect(toolCalls(f.parts).map((call) => call.toolName)).toEqual(["read", "edit", "bash"])
    await answer(f.session, toolCalls(f.parts)[2]!, 2)
    expect(replyOrder(f.writes)).toEqual([1, 3, 2])
  })

  it("releases a call held in the follow-up Run an undelivered early steer opens", async () => {
    const root = workspace()
    const { target, frames } = editThenShell(root)
    const checkpointed = frame({
      conversation_checkpoint_update: encodeMessage("ConversationStateStructure", { token_details: { used_tokens: 200, max_tokens: 1_000_000 } }),
    })
    const f = fixture([frame({ interaction_update: { text_delta: { text: "Done with that." } } }), checkpointed, ended()], root)
    f.session.openCodeSessionId = "ses_steer_followup"
    recordEarlySteer({
      sessionID: "ses_steer_followup", inboxID: "i1", text: "also do X", injectionId: "inj1",
      run: f.session.sessionId, delivered: false, checkpointed: false, answered: false, promoted: true,
    })
    const followUp = scriptedFrames(frames)
    const reopenTexts: string[] = []
    f.session.reopenWithUserMessage = async (text) => {
      reopenTexts.push(text)
      sessionManager.replaceStream(f.session, {
        ...f.session.stream,
        frames: () => ({ [Symbol.asyncIterator]: () => followUp.iterator }),
      }, "follow-up")
    }

    await f.run()
    expect(reopenTexts).toEqual(["also do X"])
    expect(toolCalls(f.parts).map((call) => call.toolName)).toEqual(["read"])
    expect(f.session.stepOrder?.held.map((held) => held.execId)).toEqual([2])

    await answer(f.session, toolCalls(f.parts)[0]!, 1)
    followUp.push(writeExec(3, target, "after\n", "edit"))
    await f.run()
    expect(toolCalls(f.parts).map((call) => call.toolName)).toEqual(["read", "edit"])

    await answer(f.session, toolCalls(f.parts)[1]!, 3)
    await f.run()
    expect(toolCalls(f.parts).map((call) => call.toolName)).toEqual(["read", "edit", "bash"])
    // A call keeps the id of the Run that asked for it, also one held back for a later step.
    expect(toolCalls(f.parts).map((call) => call.toolCallId)).toEqual([1, 3, 2].map((id) => `cursor_${f.session.sessionId}-r2_${id}`))
    await answer(f.session, toolCalls(f.parts)[2]!, 2)
    expect(replyOrder(f.writes)).toEqual([1, 3, 2])
  })

  it("closes the listed write step without another read after the edit's earlier permission read", async () => {
    const root = workspace()
    const target = path.join(root, "target.txt")
    fs.writeFileSync(target, "before\n")
    const f = fixture([editStarted("edit", target), readExec(1, target, "edit")], root)
    await f.run()
    await answer(f.session, toolCalls(f.parts)[0]!, 1)

    f.push(listed(2), writeExec(3, target, "after\n", "edit"), shellStarted("shell"), shellExec(2, "shell"), ended())
    await f.run()
    expect(f.reads()).toBe(6)
    expect(toolCalls(f.parts).map(call => call.toolName)).toEqual(["read", "edit"])
    expect(f.session.stepOrder?.held.map(held => held.execId)).toEqual([2])
    await answer(f.session, toolCalls(f.parts)[1]!, 3)
    await f.run()
    expect(toolCalls(f.parts).map(call => call.toolName)).toEqual(["read", "edit", "bash"])
    expect(f.reads()).toBe(6)
  })

  it("counts a held write after the edit's earlier permission read", async () => {
    const root = workspace()
    const target = path.join(root, "target.txt")
    fs.writeFileSync(target, "before\n")
    const f = fixture([shellStarted("status", "git status"), editStarted("edit", target), readExec(1, target, "edit")], root)
    await f.run()
    await answer(f.session, toolCalls(f.parts)[0]!, 1)

    f.push(listed(2), shellExec(4, "status", "git status"), writeExec(3, target, "after\n", "edit"), ended())
    await f.run()
    expect(f.reads()).toBe(6)
    expect(toolCalls(f.parts).map(call => call.toolName)).toEqual(["read", "bash"])
    expect(f.session.stepOrder?.held.map(held => held.execId)).toEqual([3])
  })

  it("counts a locally refused write after the edit's earlier permission read", async () => {
    const root = workspace()
    const target = path.join(root, "target.txt")
    fs.writeFileSync(target, "before\n")
    const f = fixture([editStarted("edit", target), readExec(1, target, "edit")], root)
    await f.run()
    await answer(f.session, toolCalls(f.parts)[0]!, 1)
    f.session.permittedToolNames = new Set(["read", "bash"])

    f.push(listed(2), shellStarted("shell"), shellExec(2, "shell"), writeExec(3, target, "after\n", "edit"), ended())
    await f.run()
    expect(f.reads()).toBe(6)
    expect(toolCalls(f.parts).map(call => call.toolName)).toEqual(["read", "bash"])
    expect(replyText(f.writes, 3)).toContain("not permitted")
  })

  it("still ignores a prior call's late completion when counting a new host step", async () => {
    const root = workspace()
    const target = path.join(root, "target.txt")
    fs.writeFileSync(target, "before\n")
    const f = fixture([editStarted("edit", target), readExec(1, target, "edit")], root)
    await f.run()
    await answer(f.session, toolCalls(f.parts)[0]!, 1)
    f.push(listed(2), completed("edit"), shellStarted("first", "git status"), shellExec(4, "first", "git status"),
      shellStarted("second", "git log -1"), shellExec(5, "second", "git log -1"), ended())
    await f.run()
    expect(f.reads()).toBe(8)
    expect(toolCalls(f.parts).map(call => call.toolName)).toEqual(["read", "bash", "bash"])
  })

  it("holds a command whose exec arrives before an announced host edit called through MCP", async () => {
    const root = workspace()
    const target = path.join(root, "target.txt")
    fs.writeFileSync(target, "before\n")
    const mcpArgs = (args: Record<string, unknown>) => ({
      name: "opencode-edit",
      args: readAllFields(readAllFields(encodeJsonAsValue(args)).find((field) => field.fn === 5)!.bytes!)
        .map((field) => field.bytes!),
      tool_call_id: "edit",
    })
    const edit = mcpArgs({ filePath: target, oldString: "before", newString: "after" })
    const f = fixture([
      listed(2),
      started("edit", { mcp_tool_call: { args: edit } }),
      shellStarted("shell"),
      shellExec(2, "shell"),
      frame({ exec_server_message: { id: 1, mcp_args: edit } }),
    ], root)

    await f.run()
    // The command came first on the wire but follows the edit in the model's order.
    expect(toolCalls(f.parts).map((call) => call.toolName)).toEqual(["edit"])
    expect(f.session.stepOrder?.held.map((held) => held.execId)).toEqual([2])

    await answer(f.session, toolCalls(f.parts)[0]!, 1)
    await f.run()
    expect(toolCalls(f.parts).map((call) => call.toolName)).toEqual(["edit", "bash"])
    expect(f.session.stepOrder?.held).toEqual([])
    await answer(f.session, toolCalls(f.parts)[1]!, 2)
    expect(replyOrder(f.writes)).toEqual([1, 2])
  })

  it("holds the command behind an edit whose read Cursor answers locally", async () => {
    const root = workspace()
    const target = path.join(root, "new.txt")
    const f = fixture([
      listed(2),
      editStarted("edit", target),
      readExec(1, target, "edit"),
      shellStarted("shell"),
      shellExec(2, "shell"),
      writeExec(3, target, "created\n", "edit"),
    ], root)

    await f.run()
    // A missing target's read is answered here; the write is the step's only host call.
    expect(toolCalls(f.parts).map((call) => call.toolName)).toEqual(["write"])
    expect(replyOrder(f.writes)).toEqual([1])
    expect(f.session.stepOrder?.held.map((held) => held.execId)).toEqual([2])

    await answer(f.session, toolCalls(f.parts)[0]!, 3)
    await f.run()
    expect(toolCalls(f.parts).map((call) => call.toolName)).toEqual(["write", "bash"])
  })

  it("settles a locally rejected read without a display id before a later edit", async () => {
    const root = workspace()
    const target = path.join(root, "new.txt")
    const f = fixture([
      listed(3),
      frame({ exec_server_message: { id: 1, read_args: { path: path.join(root, "missing.txt") } } }),
      editStarted("edit", target),
      writeExec(2, target, "created\n", "edit"),
      shellStarted("shell"),
      shellExec(3, "shell"),
      ended(),
    ], root)

    await f.run()
    expect(replyOrder(f.writes)).toEqual([1])
    expect(toolCalls(f.parts).map((call) => call.toolName)).toEqual(["write"])
    await answer(f.session, toolCalls(f.parts)[0]!, 2)
    await f.run()
    expect(toolCalls(f.parts).map((call) => call.toolName)).toEqual(["write", "bash"])
  })

  it("runs the command when Cursor finishes the edit without a write", async () => {
    const root = workspace()
    const { frames } = editThenShell(root)
    const f = fixture(frames, root)
    await f.run()
    await answer(f.session, toolCalls(f.parts)[0]!, 1)
    // Cursor could not apply the edit and completes it; that ends the hold.
    f.push(completed("edit"))
    await f.run()
    expect(toolCalls(f.parts).map((call) => call.toolName)).toEqual(["read", "bash"])
    expect(f.session.stepOrder?.held).toEqual([])
  })

  it("cancels the command when the host refuses the edit", async () => {
    const root = workspace()
    const target = path.join(root, "new.txt")
    const f = fixture([
      listed(2),
      editStarted("edit", target),
      readExec(1, target, "edit"),
      shellStarted("shell"),
      shellExec(2, "shell"),
      writeExec(3, target, "created\n", "edit"),
    ], root)
    await f.run()
    await answer(f.session, toolCalls(f.parts)[0]!, 3, {
      output: "The user rejected permission to use this specific tool call.",
      error: "The user rejected permission to use this specific tool call.",
      refusal: "rejected",
    })
    f.push(ended())
    await f.run()

    expect(toolCalls(f.parts).map((call) => call.toolName)).toEqual(["write"])
    expect(replyText(f.writes, 2)).toContain(HELD_CALL_CANCELLED_REASON)
    expect(f.session.closed).toBe(true)
  })

  it("cancels the command when the user stops the edit", async () => {
    const root = workspace()
    const target = path.join(root, "new.txt")
    const f = fixture([
      listed(2),
      editStarted("edit", target),
      readExec(1, target, "edit"),
      shellStarted("shell"),
      shellExec(2, "shell"),
      writeExec(3, target, "created\n", "edit"),
    ], root)
    await f.run()
    await answer(f.session, toolCalls(f.parts)[0]!, 3, { error: "Tool execution aborted", interrupted: true })
    f.push(ended())
    await f.run()
    expect(toolCalls(f.parts).map((call) => call.toolName)).toEqual(["write"])
    expect(replyText(f.writes, 2)).toContain(HELD_CALL_CANCELLED_REASON)
  })

  it("keeps a denied change's cancellation when a listed follower arrives after the idle boundary", async () => {
    const root = workspace()
    const target = path.join(root, "new.txt")
    const f = fixture([listed(2), editStarted("edit", target), writeExec(1, target, "created\n", "edit")], root)
    await f.run()
    await answer(f.session, toolCalls(f.parts)[0]!, 1, { error: "Permission rejected", refusal: "rejected" })
    f.push(shellStarted("shell"), shellExec(2, "shell"), ended())
    await f.run()

    expect(toolCalls(f.parts).map((call) => call.toolName)).toEqual(["write"])
    expect(replyText(f.writes, 2)).toContain(HELD_CALL_CANCELLED_REASON)
    expect(finishes(f.parts).at(-1)!.finishReason.unified).toBe("stop")
  })

  const uncountedRefusalCases = [OPENCODE_1_TOOL_DIALECT, OPENCODE_2_TOOL_DIALECT].flatMap(dialect =>
    [false, true].flatMap(lateCount => [false, true].map(interrupted => ({ dialect, lateCount, interrupted }))))

  it.each(uncountedRefusalCases)("cancels an uncounted follower ($dialect.shellTool, late count: $lateCount, interrupted: $interrupted)", async ({ dialect, lateCount, interrupted }) => {
    const root = workspace()
    const target = path.join(root, "new.txt")
    const f = fixture([editStarted("edit", target), writeExec(1, target, "created\n", "edit")], root)
    f.session.hostToolDialect = dialect
    const tools = f.session.toolCatalog!.map(tool => tool.name === "bash" ? { ...tool, name: dialect.shellTool } : tool)
    f.session.toolCatalog = tools
    f.session.toolDescriptors = toolsToDescriptors(tools, "opencode")

    // The first host call finishes before count-capability discovery.
    await f.run()
    expect(toolCalls(f.parts).map(call => call.toolName)).toEqual(["write"])
    expect(f.session.stepOrder?.listedCount).toBeUndefined()
    await answer(f.session, toolCalls(f.parts)[0]!, 1, interrupted
      ? { error: "Tool execution aborted", interrupted: true }
      : { error: "Permission rejected", refusal: "rejected" })
    // The same generation's follower arrives before its count, if there is one.
    f.push(shellStarted("shell"), shellExec(2, "shell"), ...(lateCount ? [listed(2)] : []), ended())
    await f.run()

    expect(toolCalls(f.parts).map(call => call.toolName)).toEqual(["write"])
    expect(replyText(f.writes, 2)).toContain(HELD_CALL_CANCELLED_REASON)
    expect(f.session.pending.size).toBe(0)
    expect(finishes(f.parts).at(-1)!.finishReason.unified).toBe("stop")
  })

  it("never runs a held call Cursor withdraws", async () => {
    const root = workspace()
    const { frames } = editThenShell(root)
    const f = fixture(frames, root)
    await f.run()
    await answer(f.session, toolCalls(f.parts)[0]!, 1)
    f.push(execAbort(2), completed("edit"), ended())
    await f.run()
    expect(toolCalls(f.parts).map((call) => call.toolName)).toEqual(["read"])
    expect(replyOrder(f.writes)).toEqual([1])
    expect(finishes(f.parts).at(-1)!.finishReason.unified).toBe("stop")
    expect(f.session.replaySafety?.execs?.map((exec) => exec.id)).toEqual([1])
    expect(f.session.replaySafety?.historyRebaseUnsafe).toBeUndefined()
    expect(historyCoverage(f.session.replaySafety, new Set([`${f.session.sessionId}:1`])).complete).toBe(true)
  })

  it("applies an already queued abort before releasing its held call", async () => {
    const root = workspace()
    const { frames } = editThenShell(root)
    const f = fixture(frames, root)
    await f.run()
    await answer(f.session, toolCalls(f.parts)[0]!, 1)
    f.session.heldFrames = [completed("edit"), execAbort(2), ended()]

    await f.run()
    expect(toolCalls(f.parts).map((call) => call.toolName)).toEqual(["read"])
    expect(replyOrder(f.writes)).toEqual([1])
    expect(finishes(f.parts).at(-1)!.finishReason.unified).toBe("stop")
    expect(f.session.replaySafety?.execs?.map((exec) => exec.id)).toEqual([1])
    expect(historyCoverage(f.session.replaySafety, new Set([`${f.session.sessionId}:1`])).complete).toBe(true)
  })

  it("rechecks a held tool against the permitted catalog on release", async () => {
    const root = workspace()
    const target = path.join(root, "new.txt")
    const f = fixture([
      listed(2), editStarted("edit", target), writeExec(1, target, "created\n", "edit"),
      shellStarted("shell"), shellExec(2, "shell"),
    ], root)
    await f.run()
    await answer(f.session, toolCalls(f.parts)[0]!, 1)
    f.session.permittedToolNames = new Set(["read", "write"])
    f.push(ended())
    await f.run()
    expect(toolCalls(f.parts).map((call) => call.toolName)).toEqual(["write"])
    expect(replyText(f.writes, 2)).toContain("not permitted")
    expect(f.session.pending.size).toBe(0)
  })

  it("releases a follower when the provider refuses the change's mapping", async () => {
    const root = workspace()
    const target = path.join(root, "new.txt")
    const f = fixture([
      listed(2), editStarted("edit", target), shellStarted("shell"), shellExec(2, "shell"),
      writeExec(1, target, "created\n", "edit"),
    ], root)
    f.session.permittedToolNames = new Set(["read", "bash"])
    await f.run()
    expect(toolCalls(f.parts).map((call) => call.toolName)).toEqual(["bash"])
    expect(replyText(f.writes, 1)).toContain("not permitted")
    expect(replyText(f.writes, 2)).toBe("[]")
  })

  it("never runs a held call after the host stops the turn", async () => {
    const root = workspace()
    const { frames } = editThenShell(root)
    const f = fixture(frames, root)
    await f.run()
    expect(f.session.stepOrder?.held.map((held) => held.execId)).toEqual([2])

    const cancelled = cancelRunForHostInterrupt(f.session, "user", { graceMs: 60_000 })
    await waitUntil(() => f.writes.some((bytes) => decodeMessage<any>("AgentClientMessage", bytes).conversation_action))
    f.push(ended())
    await cancelled

    expect(f.session.closed).toBe(true)
    expect(toolCalls(f.parts).map((call) => call.toolName)).toEqual(["read"])
    expect(replies(f.writes)).toEqual([])
    expect(f.session.stepOrder).toBeUndefined()
  })

  it("emits every call of a step without a file change at once", async () => {
    const root = workspace()
    const f = fixture([
      listed(3),
      shellStarted("status", "git status"),
      shellExec(1, "status", "git status"),
      started("search", { grep_tool_call: { args: { pattern: "TODO" } } }),
      frame({ exec_server_message: { id: 2, grep_args: { pattern: "TODO", path: root, tool_call_id: "search" } } }),
      shellStarted("log", "git log -1"),
      shellExec(3, "log", "git log -1"),
    ], root)
    await f.run()
    expect(toolCalls(f.parts).map((call) => call.toolName)).toEqual(["bash", "grep", "bash"])
    expect(finishes(f.parts)).toHaveLength(1)
    expect(f.session.stepOrder?.held ?? []).toEqual([])
  })

  /** A state-changing command, then a read of the file it writes, in one step. */
  function commandThenRead(root: string) {
    const target = path.join(root, "made.txt")
    fs.writeFileSync(target, "old\n")
    return fixture([
      listed(2),
      shellStarted("make", "echo new > made.txt"),
      shellExec(1, "make", "echo new > made.txt"),
      started("look", { read_tool_call: { args: { path: target } } }),
      readExec(2, target, "look"),
    ], root)
  }

  it("holds the calls after a state-changing command until its result", async () => {
    const f = commandThenRead(workspace())
    await f.run()
    expect(toolCalls(f.parts).map((call) => call.toolName)).toEqual(["bash"])
    expect(f.session.stepOrder?.held.map((held) => held.execId)).toEqual([2])

    await answer(f.session, toolCalls(f.parts)[0]!, 1)
    await f.run()
    expect(toolCalls(f.parts).map((call) => call.toolName)).toEqual(["bash", "read"])
    expect(f.session.stepOrder?.held).toEqual([])
  })

  it("runs the calls after a command that failed", async () => {
    const f = commandThenRead(workspace())
    await f.run()
    await answer(f.session, toolCalls(f.parts)[0]!, 1, { error: "Exited with code 1" })
    await f.run()
    expect(toolCalls(f.parts).map((call) => call.toolName)).toEqual(["bash", "read"])
  })

  it.each([
    ["refuses", { error: "The user rejected permission to use this specific tool call.", refusal: "rejected" }],
    ["stops", { error: "Tool execution aborted", interrupted: true }],
  ] as const)("cancels the calls after a state-changing command the host %s", async (_label, outcome) => {
    const f = commandThenRead(workspace())
    await f.run()
    await answer(f.session, toolCalls(f.parts)[0]!, 1, { ...outcome })
    f.push(ended())
    await f.run()
    expect(toolCalls(f.parts).map((call) => call.toolName)).toEqual(["bash"])
    expect(replyText(f.writes, 2)).toContain(HELD_CALL_CANCELLED_REASON)
  })

  it("orders a state-changing command announced over MCP before its exec", async () => {
    const root = workspace()
    const target = path.join(root, "made.txt")
    fs.writeFileSync(target, "old\n")
    const mcpArgs = (args: Record<string, unknown>) => ({
      name: "opencode-bash",
      args: readAllFields(readAllFields(encodeJsonAsValue(args)).find((field) => field.fn === 5)!.bytes!)
        .map((field) => field.bytes!),
      tool_call_id: "make",
    })
    const make = mcpArgs({ command: "echo new > made.txt" })
    const f = fixture([
      listed(2),
      started("make", { mcp_tool_call: { args: make } }),
      started("look", { read_tool_call: { args: { path: target } } }),
      readExec(2, target, "look"),
      frame({ exec_server_message: { id: 1, mcp_args: make } }),
    ], root)
    await f.run()
    // The read came first on the wire but follows the command in the model's order.
    expect(toolCalls(f.parts).map((call) => call.toolName)).toEqual(["bash"])
    expect(f.session.stepOrder?.held.map((held) => held.execId)).toEqual([2])
  })

  it("reads a background launch from Cursor's ShellArgs.is_background (#11) on the display call", () => {
    const command = Buffer.from("tail -f app.log")
    const args = decodeMessage<Record<string, unknown>>("ShellArgs", Uint8Array.from([0x0a, command.length, ...command, 0x58, 0x01]))
    expect(args).toMatchObject({ command: "tail -f app.log", is_background: true })
  })

  it("holds a follower whose exec arrives before a read-only background launch's", async () => {
    const root = workspace()
    const target = path.join(root, "app.log")
    fs.writeFileSync(target, "line\n")
    const command = "tail -f app.log"
    const f = fixture([
      listed(2),
      started("bg", { shell_tool_call: { args: { command, is_background: true } } }),
      started("look", { read_tool_call: { args: { path: target } } }),
      readExec(2, target, "look"),
      frame({ exec_server_message: { id: 1, background_shell_spawn_args: { command, working_directory: root, tool_call_id: "bg" } } }),
    ], root)
    await f.run()
    expect(toolCalls(f.parts).map((call) => call.toolName)).toEqual(["bash"])
    expect(f.session.stepOrder?.held.map((held) => held.execId)).toEqual([2])
  })

  it("does not count an unordered image-copy refusal as a listed model call", async () => {
    const root = workspace()
    const f = fixture([
      listed(2),
      frame({ exec_server_message: { id: 99, write_args: { path: path.join(root, "copy.png"), file_bytes: new Uint8Array([0, 255, 0]) } } }),
      shellStarted("status", "git status"), shellExec(1, "status", "git status"),
      shellStarted("log", "git log -1"), shellExec(2, "log", "git log -1"),
    ], root)
    await f.run()
    expect(replyOrder(f.writes)).toEqual([99])
    expect(toolCalls(f.parts).map((call) => call.toolName)).toEqual(["bash", "bash"])
    expect(finishes(f.parts)).toHaveLength(1)
  })

  it("runs a call before the edit with it and holds only the call after it", async () => {
    const root = workspace()
    const target = path.join(root, "target.txt")
    fs.writeFileSync(target, "before\n")
    const f = fixture([
      listed(3),
      shellStarted("status", "git status"),
      shellExec(1, "status", "git status"),
      editStarted("edit", target),
      shellStarted("commit"),
      shellExec(3, "commit"),
      readExec(2, target, "edit"),
    ], root)
    await f.run()
    // The commit waits for the edit, which closes the host step; the edit's read follows the status's result.
    expect(toolCalls(f.parts).map((call) => call.toolName)).toEqual(["bash"])
    expect(f.session.stepOrder?.held.map((held) => held.execId)).toEqual([3])
    await answer(f.session, toolCalls(f.parts)[0]!, 1)
    await f.run()
    expect(toolCalls(f.parts).map((call) => call.toolName)).toEqual(["bash", "read"])
    expect(f.session.stepOrder?.held.map((held) => held.execId)).toEqual([3])
  })

  it("books one Cursor step once when its calls run in two host steps", async () => withTempHostCache(async cacheDir => {
    const root = workspace()
    const target = path.join(root, "new.txt")
    const f = fixture([
      listed(2),
      editStarted("edit", target),
      readExec(1, target, "edit"),
      shellStarted("shell"),
      shellExec(2, "shell"),
      writeExec(3, target, "created\n", "edit"),
    ], root)
    f.session.cacheDir = cacheDir
    f.session.openCodeSessionId = "ses_step_order_billing"
    f.session.tokenDetails = { usedTokens: 40_000, maxTokens: 256_000 }
    f.session.tokenDetailsFresh = true
    f.session.billing = { key: "ses_step_order", cost: { input: 2, output: 6, cache_read: 0.5 }, prefixTokens: 30_000 }

    await f.run()
    const first = finishes(f.parts)[0]!
    expect(first.usage.inputTokens.total! + first.usage.outputTokens.total!).toBe(40_000)
    const booked = billingLedger.totals(f.session.billing.key).billedUsd
    expect(booked).toBeGreaterThan(0)

    await answer(f.session, toolCalls(f.parts)[0]!, 3)
    await f.run()
    const released = finishes(f.parts)[1]!
    expect(toolCalls(f.parts).map((call) => call.toolName)).toEqual(["write", "bash"])
    expect(released.usage.inputTokens.total ?? 0).toBe(0)
    expect(released.usage.outputTokens.total ?? 0).toBe(0)
    expect(released.providerMetadata).toMatchObject({ copilot: { totalNanoAiu: 0 }, cursor: { releasedStep: true } })
    expect(billingLedger.totals(f.session.billing.key).billedUsd).toBe(booked)
  }))

  it("books nothing for a later call of the split Cursor step that was never held", async () => withTempHostCache(async cacheDir => {
    const root = workspace()
    const target = path.join(root, "new.txt")
    const a = path.join(root, "a.txt")
    const b = path.join(root, "b.txt")
    fs.writeFileSync(a, "a\n")
    fs.writeFileSync(b, "b\n")
    const f = fixture([
      listed(3),
      editStarted("edit", target),
      readExec(1, target, "edit"),
      writeExec(2, target, "created\n", "edit"),
      started("ra", { read_tool_call: { args: { path: a } } }),
      readExec(3, a, "ra"),
      // Unread when the hold closes the first host step.
      started("rb", { read_tool_call: { args: { path: b } } }),
      readExec(4, b, "rb"),
    ], root)
    f.session.cacheDir = cacheDir
    f.session.openCodeSessionId = "ses_step_order_split_billing"
    f.session.tokenDetails = { usedTokens: 40_000, maxTokens: 256_000 }
    f.session.tokenDetailsFresh = true
    f.session.billing = { key: "ses_step_order_split", cost: { input: 2, output: 6, cache_read: 0.5 }, prefixTokens: 30_000 }

    await f.run()
    expect(toolCalls(f.parts).map((call) => call.toolName)).toEqual(["write"])
    const booked = billingLedger.totals(f.session.billing.key).billedUsd
    expect(booked).toBeGreaterThan(0)

    await answer(f.session, toolCalls(f.parts)[0]!, 2)
    await f.run()
    expect(toolCalls(f.parts).map((call) => call.toolName)).toEqual(["write", "read", "read"])
    expect(finishes(f.parts)).toHaveLength(2)
    expect(finishes(f.parts)[1]!.providerMetadata).toMatchObject({ cursor: { releasedStep: true } })
    expect(billingLedger.totals(f.session.billing.key).billedUsd).toBe(booked)
  }))

  it("keeps a split Cursor step's count through a host step that books nothing", async () => withTempHostCache(async cacheDir => {
    const root = workspace()
    const target = path.join(root, "target.txt")
    const a = path.join(root, "a.txt")
    const c = path.join(root, "c.txt")
    const d = path.join(root, "d.txt")
    for (const file of [target, a, c, d]) fs.writeFileSync(file, `${path.basename(file)}\n`)
    const f = fixture([
      listed(4),
      started("ra", { read_tool_call: { args: { path: a } } }),
      readExec(1, a, "ra"),
      editStarted("edit", target),
      readExec(2, target, "edit"),
    ], root)
    f.session.cacheDir = cacheDir
    f.session.openCodeSessionId = "ses_step_order_carry_unbilled"
    f.session.tokenDetails = { usedTokens: 40_000, maxTokens: 256_000 }
    f.session.tokenDetailsFresh = true
    f.session.billing = { key: "ses_step_order_carry", cost: { input: 2, output: 6, cache_read: 0.5 }, prefixTokens: 30_000 }

    await f.run()
    expect(toolCalls(f.parts)).toHaveLength(1)
    const booked = billingLedger.totals(f.session.billing.key).billedUsd
    expect(booked).toBeGreaterThan(0)
    await answer(f.session, toolCalls(f.parts)[0]!, 1)
    await f.run()
    // The edit's released private read ends its host step.
    expect(toolCalls(f.parts)).toHaveLength(2)
    await answer(f.session, toolCalls(f.parts)[1]!, 2)

    f.push(
      writeExec(3, target, "after\n", "edit"),
      started("rc", { read_tool_call: { args: { path: c } } }),
      readExec(4, c, "rc"),
      started("rd", { read_tool_call: { args: { path: d } } }),
      readExec(5, d, "rd"),
    )
    await f.run()
    expect(toolCalls(f.parts).map((call) => call.toolName)).toEqual(["read", "read", "edit"])
    expect(f.session.stepOrder?.held.map((held) => held.execId)).toEqual([4])
    // The host step that books nothing still records that the Cursor step goes on.
    expect(f.session.carriedToolStep?.listed).toBe(4)

    await answer(f.session, toolCalls(f.parts)[2]!, 3)
    await f.run()
    expect(toolCalls(f.parts).map((call) => call.toolName)).toEqual(["read", "read", "edit", "read", "read"])
    expect(finishes(f.parts)).toHaveLength(4)
    for (const finish of finishes(f.parts).slice(1)) {
      expect(finish.providerMetadata).toMatchObject({ cursor: { releasedStep: true } })
    }
    expect(billingLedger.totals(f.session.billing.key).billedUsd).toBe(booked)
  }))

  it("books a Cursor step whose first host call was held and released before any host step closed", async () => withTempHostCache(async cacheDir => {
    const root = workspace()
    const { frames } = editThenShell(root)
    // Cursor completes the edit itself (no write), which releases the held command.
    const f = fixture([listed(2), frames[1]!, frames[3]!, frames[4]!, completed("edit")], root)
    f.session.cacheDir = cacheDir
    f.session.openCodeSessionId = "ses_step_order_first_released"
    f.session.tokenDetails = { usedTokens: 40_000, maxTokens: 256_000 }
    f.session.tokenDetailsFresh = true
    f.session.billing = { key: "ses_step_order_first_released", cost: { input: 2, output: 6, cache_read: 0.5 }, prefixTokens: 30_000 }

    await f.run()
    expect(toolCalls(f.parts).map((call) => call.toolName)).toEqual(["bash"])
    const [finish] = finishes(f.parts)
    expect(finish!.providerMetadata).not.toMatchObject({ cursor: { releasedStep: true } })
    expect(finish!.usage.inputTokens.total! + finish!.usage.outputTokens.total!).toBe(40_000)
    expect(billingLedger.totals(f.session.billing.key).billedUsd).toBeGreaterThan(0)
  }))

  it("keeps a held call owed to Cursor with the usual exec heartbeats", async () => {
    const root = workspace()
    const { frames } = editThenShell(root)
    const f = fixture(frames, root)
    f.session.policy = { heartbeatMs: 1_000, semanticIdleMs: 60_000, hardCapMs: 120_000 }
    await f.run()
    attachSessionHeartbeat(f.session)
    try {
      await Bun.sleep(3_300)
      const heartbeats = f.writes.flatMap((bytes) => {
        const control = decodeMessage<any>("AgentClientMessage", bytes).exec_client_control_message
        return control?.heartbeat ? [control.heartbeat.id ?? 0] : []
      })
      expect(heartbeats.sort()).toEqual([1, 2])
    } finally {
      f.session.heartbeatCancel?.()
    }
  }, 15_000)
})
