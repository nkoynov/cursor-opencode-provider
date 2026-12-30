import { afterEach, beforeEach, describe, expect, it } from "bun:test"
import type { LanguageModelV3Prompt } from "@ai-sdk/provider"
import { buildOpenCodeInteractionGuidance, pump, resetTurnStateForTests } from "../src/language-model.js"
import { sessionManager, type CursorSession, type Frame } from "../src/session.js"
import { encodeMessage } from "../src/protocol/messages.js"
import { toolsToDescriptors } from "../src/protocol/tools.js"
import { resetCheckpointsForTests } from "../src/protocol/checkpoint.js"
import { ALREADY_ANSWERED, mayEndQuietly, QUIET_TURN_GUIDANCE, quietTurnPromptPrefix } from "../src/protocol/quiet-turn.js"
import { forgetEarlySteers, recordEarlySteer } from "../src/host-steer.js"

const PREFIX = "[Host: scheduled task"
const root = { "x-opencode-session-id": "ses_1", "x-opencode-session": "ses_1" }
const child = { ...root, "x-opencode-parent-session-id": "ses_0" }
const user = (...texts: string[]): LanguageModelV3Prompt[number] => ({ role: "user", content: texts.map((text) => ({ type: "text", text })) })
const answer: LanguageModelV3Prompt[number] = { role: "assistant", content: [{ type: "text", text: "Hello." }] }
const thought: LanguageModelV3Prompt[number] = { role: "assistant", content: [{ type: "reasoning", text: "Hm." }] }
const call: LanguageModelV3Prompt[number] = { role: "assistant", content: [{ type: "tool-call", toolCallId: "c", toolName: "read", input: {} }] }
const result: LanguageModelV3Prompt[number] = {
  role: "tool",
  content: [{ type: "tool-result", toolCallId: "c", toolName: "read", output: { type: "text", value: "ok" } }],
}
const scheduled = user(`${PREFIX} "a"]\n\nCheck the page.`)
const reminder = "<system-reminder>\nBe concise.\n</system-reminder>"
const report = (state: string) => user(`<background-result kind="subagent" state="${state}">\nDone.\n</background-result>`)

beforeEach(() => { process.env.CURSOR_QUIET_TURN_PROMPT_PREFIX = PREFIX })
afterEach(() => { delete process.env.CURSOR_QUIET_TURN_PROMPT_PREFIX })

describe("mayEndQuietly", () => {
  const allowed = (prompt: LanguageModelV3Prompt, headers: Record<string, string> = root) => mayEndQuietly({ prompt, headers })

  it("allows turns a scheduled prompt started", () => {
    expect(allowed([user("hi"), answer, scheduled])).toBe(true)
    expect(allowed([user("hi"), answer, scheduled, call, result])).toBe(true)
    expect(allowed([user("hi"), answer, scheduled, thought, scheduled])).toBe(true)
    expect(allowed([user("hi"), answer, user(`${PREFIX} "a"]`, reminder)])).toBe(true)
    expect(allowed([scheduled, call, result, user("<system-update>\nx\n</system-update>")])).toBe(true)
  })

  it("never allows a turn that holds a message of the user", () => {
    expect(allowed([user("what broke?")])).toBe(false)
    expect(allowed([user("what broke?", reminder)])).toBe(false)
    expect(allowed([scheduled, call, result, user("what broke?")])).toBe(false)
    expect(allowed([scheduled, call, result, user("what broke?"), call, result])).toBe(false)
    expect(allowed([user("what broke?"), call, result, scheduled])).toBe(false)
    expect(allowed([user("what broke?"), thought, scheduled])).toBe(false)
    expect(allowed([user("what broke?"), scheduled])).toBe(false)
    expect(allowed([user(`${PREFIX} "a"]`, "what broke?")])).toBe(false)
    const asked: LanguageModelV3Prompt = [
      { role: "assistant", content: [{ type: "tool-call", toolCallId: "q", toolName: "question", input: {} }] },
      { role: "tool", content: [{ type: "tool-result", toolCallId: "q", toolName: "question", output: { type: "text", value: "Yes, but why?" } }] },
    ]
    expect(allowed([scheduled, ...asked])).toBe(false)
    expect(allowed([scheduled, ...asked, call, result])).toBe(false)
    expect(allowed([user(`as in ${PREFIX}`)])).toBe(false)
  })

  it("never allows a turn that a background report started or reached", () => {
    for (const state of ["completed", "running"]) {
      expect(allowed([user("hi"), answer, report(state)])).toBe(false)
      expect(allowed([scheduled, call, result, report(state)])).toBe(false)
    }
  })

  it("never allows a turn that a wrapped report reached, in any state, of any kind, beside anything", () => {
    const update = (...texts: string[]) => `<system-update>\n${texts.join("\n\n")}\n</system-update>`
    const escaped = (text: string) => text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;")
    const background = (kind: string, state: string) => `<background-result kind="${kind}" id="x_1" state="${state}">\nWhich one?\n</background-result>`
    const reached = (note: LanguageModelV3Prompt[number]) => {
      expect(allowed([scheduled, call, result, note])).toBe(false)
      expect(allowed([scheduled, call, result, note, call, result])).toBe(false)
    }
    for (const kind of ["subagent", "shell", "tool", "codemode", "image", "video"]) {
      for (const state of ["running", "completed", "cancelled", "error"]) {
        reached(user(background(kind, state)))
        reached(user(update(background(kind, state))))
        reached(user(update(escaped(background(kind, state)))))
      }
    }
    const running = background("subagent", "running")
    const date = "Today's date: Wed Dec 30 2026"
    reached(user(update(date), update(running)))
    reached(user(`${update(date)}\n${update(running)}`))
    reached(user(update(date, running)))
    reached(user(update(`The following shell command was executed by the user:\n${background("shell", "completed")}`)))
    reached(user(update(running), reminder))
    for (const old of ['<subagent sessionID="ses_1" state="running" description="x">', '<shell id="sh_1" state="completed" command="ls">', '<task id="ses_1" state="completed">']) {
      reached(user(update(`${old}\nDone.`)))
    }
    for (const note of [date, "Instructions from: /repo/AGENTS.md\nA report comes as `<background-result>` text, <task> or not.", "The available tools have changed."]) {
      expect(allowed([scheduled, call, result, user(update(note))])).toBe(true)
      expect(allowed([scheduled, call, result, user(update(note), update(date))])).toBe(true)
    }
  })

  it("takes a step that ended as already answered for the end of its turn", () => {
    const settled: LanguageModelV3Prompt[number] = { role: "assistant", content: [{ type: "reasoning", text: ALREADY_ANSWERED }] }
    expect(allowed([scheduled, answer, user("also this"), settled, scheduled])).toBe(true)
    expect(allowed([scheduled, answer, report("completed"), settled, scheduled])).toBe(true)
    expect(allowed([scheduled, answer, report("completed"), thought, scheduled])).toBe(false)
    expect(allowed([scheduled, answer, report("completed"), settled, user("what broke?")])).toBe(false)
    const note = '<background-result kind="subagent" id="x_1" state="completed">\nWhich one?\n</background-result>'
    for (const text of [note, `<system-update>\n${note}\n</system-update>`, `<system-update>\n${note.replaceAll("<", "&lt;").replaceAll(">", "&gt;")}\n</system-update>`]) {
      expect(allowed([scheduled, answer, user("also this"), settled, user(text)])).toBe(false)
      expect(allowed([scheduled, answer, user("also this"), settled, scheduled, call, result, user(text)])).toBe(false)
      expect(allowed([scheduled, answer, user("also this"), settled, user(text), scheduled])).toBe(false)
    }
  })

  it("never allows an attachment, a subagent, OpenCode 1.x, or a host that names no prefix", () => {
    const file: LanguageModelV3Prompt[number] = {
      role: "user",
      content: [{ type: "text", text: `${PREFIX} "a"]` }, { type: "file", mediaType: "image/png", data: "AA==" }],
    }
    expect(allowed([file])).toBe(false)
    expect(allowed([scheduled], child)).toBe(false)
    expect(allowed([scheduled], {})).toBe(false)
    expect(allowed([scheduled], { "x-opencode-session": "ses_1" })).toBe(false)
    expect(allowed([scheduled], { "x-opencode-session-id": "ses_1", "x-session-affinity": "ses_1" })).toBe(false)
    process.env.CURSOR_QUIET_TURN_PROMPT_PREFIX = " "
    expect(allowed([scheduled])).toBe(false)
  })
})

it("mentions quiet turns only to top-level sessions of a host that names its scheduled prompts", () => {
  const guidance = (quietTurns: boolean) => buildOpenCodeInteractionGuidance([{ name: "read" }], false, "/workspace", { quietTurns })
  expect(guidance(false)).not.toContain(QUIET_TURN_GUIDANCE)
  expect(guidance(true)).toContain(QUIET_TURN_GUIDANCE)
  expect(quietTurnPromptPrefix(root)).toBe(PREFIX)
  expect(quietTurnPromptPrefix(child)).toBeUndefined()
})

describe("the finish of a turn without a reply", () => {
  afterEach(() => {
    sessionManager.dispose()
    resetTurnStateForTests()
    resetCheckpointsForTests()
  })
  const update = (interaction_update: Record<string, unknown>): Frame =>
    ({ flags: 0, payload: encodeMessage("AgentServerMessage", { interaction_update }) })
  const context = (used_tokens: number): Frame => ({
    flags: 0,
    payload: encodeMessage("AgentServerMessage", {
      conversation_checkpoint_update: encodeMessage("ConversationStateStructure", { token_details: { used_tokens, max_tokens: 1_000_000 } }),
    }),
  })
  const listed = update({ tool_requests_listed: { call_count: 0 } })
  const thinking = update({ thinking_delta: { text: "Nothing to report.", thinking_style: 1 } })
  const ended = (input_tokens: number) => update({ turn_ended: { input_tokens, output_tokens: 10 } })
  let seq = 0
  let shown: Record<"text-delta" | "reasoning-delta", string>

  async function finish(frames: Frame[], init: Partial<CursorSession> = {}, steer?: { delivered: boolean; checkpointed: boolean }) {
    const queue = [...frames]
    const iterator: AsyncIterator<Frame> = {
      next: () => {
        const value = queue.shift()
        return value ? Promise.resolve({ done: false, value }) : new Promise(() => {})
      },
    }
    const tools = toolsToDescriptors([{ name: "bash", description: "Shell" }], "opencode", [])
    const session = {
      sessionId: `run-quiet-${++seq}`,
      conversationId: `conv-quiet-${seq}`,
      openCodeSessionId: `ses-quiet-${seq}`,
      stream: { write: () => true, end() {}, destroy() {}, frames: () => ({ [Symbol.asyncIterator]: () => iterator }) },
      frames: iterator,
      pending: new Map(),
      displayToolCalls: new Map(),
      nextBridgedExecId: 900_000,
      blobs: new Map(),
      knownMcpServers: [],
      toolDescriptors: tools,
      requestContext: { tools },
      usageEstimate: { inputTokens: 0, outputTokens: 0, cacheRead: 0, cacheWrite: 0, reasoningTokens: 0 },
      billing: { key: "run:test", prefixTokens: 0 },
      allowTools: true,
      pumpActive: true,
      heartbeat: null,
      mayEndQuietly: true,
      ...init,
    } as unknown as CursorSession
    sessionManager.registerSession(session)
    if (steer) recordEarlySteer({ sessionID: `ses-quiet-${seq}`, inboxID: "msg_1", text: "what broke?", injectionId: "inj_1", run: session.sessionId, answered: false, ...steer })
    const parts: Array<{ type: string; delta?: string; finishReason?: { unified: string } }> = []
    const controller = {
      enqueue: (part: never) => { parts.push(part) },
      error(error: Error) { throw error },
    } as unknown as ReadableStreamDefaultController<never>
    await pump(session, controller, { textId: "text", reasoningId: "reasoning" })
    forgetEarlySteers(`ses-quiet-${seq}`)
    const joined = (type: string) => parts.flatMap((part) => part.type === type ? [part.delta] : []).join("")
    shown = { "text-delta": joined("text-delta"), "reasoning-delta": joined("reasoning-delta") }
    return parts.at(-1)?.finishReason?.unified
  }

  it("ends quietly once Cursor has asked again", async () => {
    expect(await finish([thinking, context(1000), ended(1990)])).toBe("error")
  })

  it("keeps the thinking of both requests in reasoning when neither brought a reply", async () => {
    const done = (narration?: boolean) => update({ thinking_completed: { thinking_duration_ms: 1200, narration } })
    const again = update({ thinking_delta: { text: "Still nothing.", thinking_style: 1 } })
    const twice = (narration?: boolean) => [thinking, done(), context(1000), again, done(narration), context(1000), ended(1990)]
    expect(await finish(twice())).toBe("error")
    expect(shown).toEqual({ "text-delta": "", "reasoning-delta": "Nothing to report.Still nothing." })
    // A note Cursor marks, and one in a turn that needs a reply, stay visible.
    expect(await finish(twice(true))).toBe("stop")
    expect(shown["text-delta"]).toBe("Still nothing.")
    expect(await finish(twice(), { mayEndQuietly: false })).toBe("stop")
    expect(shown["text-delta"]).toBe("Still nothing.")
  })

  it("stays a normal stop when Cursor did not ask again", async () => {
    expect(await finish([thinking, context(1000), ended(990)])).toBe("stop")
  })

  it("stays a normal stop with a reply, or in a turn that needs one", async () => {
    expect(await finish([thinking, update({ text_delta: { text: "All fine." } }), context(1000), ended(1990)])).toBe("stop")
    expect(await finish([thinking, context(1000), ended(1990)], { mayEndQuietly: false })).toBe("stop")
    expect(await finish([update({ text_delta: { text: "All fine." } }), context(1000), ended(1990)], { allowTools: false })).toBe("stop")
  })

  it("stays a normal stop when the user wrote while the Run worked", async () => {
    expect(await finish([thinking, context(1000), ended(1990)], {}, { delivered: true, checkpointed: true })).toBe("stop")
    expect(await finish([thinking, context(1000), ended(1990)], {}, { delivered: false, checkpointed: false })).toBe("stop")
  })

  it("does not take an earlier tool step for the extra request", async () => {
    const step = [listed, context(900)]
    expect(await finish([...step, thinking, context(1000), ended(1890)])).toBe("stop")
    expect(await finish([...step, thinking, context(1000), ended(2880)])).toBe("error")
  })

  it("stays a normal stop when the token total can't be explained or a call is open", async () => {
    expect(await finish([listed, listed, context(900), thinking, context(1000), ended(2880)])).toBe("stop")
    expect(await finish([listed, context(0), thinking, context(1000), ended(2880)])).toBe("stop")
    expect(await finish([context(900), listed, thinking, ended(1890)])).toBe("stop")
    expect(await finish([thinking, ended(1990)], { tokenDetails: { usedTokens: 1000, maxTokens: 1_000_000 } as CursorSession["tokenDetails"] })).toBe("stop")
    const open = update({ tool_call_started: { call_id: "c", tool_call: { shell_tool_call: { args: { command: "ls", tool_call_id: "c" } } } } })
    expect(await finish([open, thinking, context(1000), ended(1990)])).toBe("stop")
    const pending = new Map([[1, { toolName: "bash" }]]) as unknown as CursorSession["pending"]
    expect(await finish([thinking, context(1000), ended(1990)], { pending })).toBe("stop")
  })
})
