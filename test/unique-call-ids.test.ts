import { afterEach, describe, expect, it } from "bun:test"
import { preparePriorSessionForFreshTurn } from "../src/language-model.js"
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

describe("tool call ids across the Runs of one turn", () => {
  it("answers a pending call with the newest of the results that share its id", async () => {
    const { session, sent } = run("shared-id")
    sessionManager.registerPending(3, session, "read_result", "read")
    const result = (output: string) => ({
      toolCallId: "cursor_shared-id_3", sessionId: "shared-id", execId: 3, toolName: "read", output,
    })
    await preparePriorSessionForFreshTurn(session.openCodeSessionId, {
      timeoutMs: 50, toolResults: [result("OLD-CALL-OUTPUT"), result("NEW-CALL-OUTPUT")],
    })
    expect(sent()).toContain("NEW-CALL-OUTPUT")
    expect(sent()).not.toContain("OLD-CALL-OUTPUT")
  })
})
