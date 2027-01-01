import { afterEach, describe, expect, it } from "bun:test"
import { callScope, hostCallId } from "../src/call-id.js"
import { preparePriorSessionForFreshTurn, shouldIsolateInSessionHelper } from "../src/language-model.js"
import { captureChildLaunch } from "../src/opencode2/child-task.js"
import { decodeMessage } from "../src/protocol/messages.js"
import { sessionManager, type CursorSession } from "../src/session.js"
import { sessionFixture } from "./session-fixture.js"

const opened: CursorSession[] = []
afterEach(() => { for (const session of opened.splice(0)) sessionManager.close(session) })

function run(sessionId: string) {
  const written: Uint8Array[] = []
  const stream = {
    write(frame: Uint8Array) { written.push(frame); return true },
    end() {},
    frames: () => ({ [Symbol.asyncIterator]: () => ({ next: async () => ({ done: true as const, value: undefined }) }) }),
    destroy() {},
    isClosed: () => false,
  } as never
  const session = sessionFixture({
    sessionId, conversationId: `conv-${sessionId}`, openCodeSessionId: `ses_${sessionId}`, stream,
    frames: { next: async () => ({ done: true, value: undefined }) } as never,
    pending: new Map(), displayToolCalls: new Map(), nextBridgedExecId: 900_000, blobs: new Map(),
    toolDescriptors: [], requestContext: {}, allowTools: true, pumpActive: false, heartbeat: null,
    usageEstimate: { inputTokens: 0, outputTokens: 0, cacheRead: 0, cacheWrite: 0, reasoningTokens: 0 },
  } as never)
  sessionManager.registerSession(session)
  opened.push(session)
  return { session, stream, sent: () => written.map((frame) => JSON.stringify(decodeMessage("AgentClientMessage", frame))).join("\n") }
}

const result = (scope: string, output: string, toolName = "read") => ({
  toolCallId: hostCallId(scope, 3), sessionId: scope, execId: 3, toolName, output,
})

/** Exec 3 answered on the first Run, then again exec 3 on the follow-up Run, still waiting. */
function twoRuns(sessionId: string, before: [field: string, tool: string], waiting: [field: string, tool: string]) {
  const opened = run(sessionId)
  sessionManager.registerPending(3, opened.session, ...before)
  sessionManager.resolve(callScope(opened.session), 3)
  sessionManager.replaceStream(opened.session, opened.stream, "follow-up")
  sessionManager.registerPending(3, opened.session, ...waiting)
  return opened
}

describe("tool call ids across the Runs of one turn", () => {
  it("answers the waiting call with its own result", async () => {
    const { session, sent } = twoRuns("both", ["read_result", "read"], ["read_result", "read"])
    await preparePriorSessionForFreshTurn(session.openCodeSessionId, {
      timeoutMs: 50, toolResults: [result("both", "OLD-CALL-OUTPUT"), result("both-r2", "NEW-CALL-OUTPUT")],
    })
    expect(sent()).toContain("NEW-CALL-OUTPUT")
    expect(sent()).not.toContain("OLD-CALL-OUTPUT")
  })

  it("cancels the waiting call when only the earlier call's result is there", async () => {
    const { session, sent } = twoRuns("only-old", ["read_result", "read"], ["write_result", "write"])
    await preparePriorSessionForFreshTurn(session.openCodeSessionId, {
      timeoutMs: 50, toolResults: [result("only-old", "OLD-CALL-OUTPUT")],
    })
    expect(sent()).not.toContain("OLD-CALL-OUTPUT")
    expect(sent()).not.toContain('"success"')
    expect(sent()).toContain("Host started a new user turn")
  })

  it("keeps a subagent's receipt and answer apart from another tool's call", async () => {
    const receipt = { metadata: { sessionID: "ses_child", status: "running" } }
    const after = twoRuns("subagent-first", ["subagent_result", "subagent"], ["shell_stream", "shell"])
    expect(captureChildLaunch(after.session.openCodeSessionId!, "cursor_subagent-first_3", receipt)).toBe(false)
    expect(sessionManager.classify("subagent-first", 3)).toMatchObject({ kind: "duplicate", reason: "delivered" })
    expect(sessionManager.classify("subagent-first-r2", 3)).toMatchObject({ kind: "deliverable" })

    const { session, sent } = twoRuns("subagent-second", ["shell_stream", "shell"], ["subagent_result", "subagent"])
    expect(captureChildLaunch(session.openCodeSessionId!, "cursor_subagent-second_3", receipt)).toBe(false)
    expect(captureChildLaunch(session.openCodeSessionId!, "cursor_subagent-second-r2_3", receipt)).toBe(true)
    await preparePriorSessionForFreshTurn(session.openCodeSessionId, {
      timeoutMs: 50, toolResults: [result("subagent-second", "SHELL-OUTPUT", "shell"), result("subagent-second-r2", "Started", "subagent")],
    })
    expect(sent()).toContain('"agent_id":"ses_child"')
    expect(sent()).not.toContain("SHELL-OUTPUT")
  })

  it("takes a call with fewer tools for a helper when only an earlier call's result has the waiting call's exec id", () => {
    const { session } = twoRuns("helper", ["read_result", "read"], ["read_result", "read"])
    session.toolCatalog = [{ name: "read" }, { name: "write" }] as never
    const isolates = (scope: string) => shouldIsolateInSessionHelper(session.openCodeSessionId, [{ name: "read" }], [result(scope, "output")])
    expect(isolates("helper")).toBe(true)
    expect(isolates("helper-r2")).toBe(false)
  })

  it("finds a lost follow-up Run by the ids of its calls", () => {
    const { session } = twoRuns("lost", ["read_result", "read"], ["read_result", "read"])
    sessionManager.close(session, "remote-clean-close")
    expect(sessionManager.lostRun("lost-r2")).toMatchObject({ sessionId: "lost", scope: "lost-r2" })
    expect(sessionManager.classify("lost-r2", 3)).toMatchObject({ kind: "terminal", reason: "remote-clean-close" })
    expect(sessionManager.classify("lost", 3)).toMatchObject({ kind: "duplicate" })
  })
})
