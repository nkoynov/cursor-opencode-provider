import { describe, it, expect, beforeAll, beforeEach, afterAll, afterEach } from "bun:test"
import { EventEmitter } from "node:events"
import fs from "node:fs"
import http2 from "node:http2"
import os from "node:os"
import path from "node:path"
import type { LanguageModelV3CallOptions } from "@ai-sdk/provider"
import { createCursor } from "../src/index.js"
import { resetTurnStateForTests, restoreTurnToolCatalog, settleRunSavesForTests } from "../src/language-model.js"
import { sessionManager } from "../src/session.js"
import { forgetEarlySteers, recordEarlySteer } from "../src/host-steer.js"
import { decodeFramePayload, encodeFrame } from "../src/protocol/framing.js"
import { decodeMessage, encodeMessage } from "../src/protocol/messages.js"
import { recordPlanOperation, resetPlanOperationsForTests } from "../src/protocol/plan-operations.js"
import { mayEndQuietly } from "../src/protocol/quiet-turn.js"
import { resetCheckpointsForTests, setCheckpoint } from "../src/protocol/checkpoint.js"
import { resetConversationBindingsForTests, restoreConversationBinding } from "../src/protocol/conversation-bind.js"
import {
  resetConversationPersistenceForTests,
  setConversationPersistenceHookForTests,
} from "../src/protocol/conversation-persistence.js"
import { persistConversationState } from "../src/protocol/conversation-state.js"
import { opencodeGlobalCacheDir, setHostCacheDirOverride } from "../src/context/paths.js"
import { resetFrozenRequestContextsForTests } from "../src/context/frozen.js"
import { systemInstructionsRule } from "../src/context/build.js"
import { closeCachedHttp2SessionsForTests } from "../src/transport/connect.js"
import { hostReader } from "./host-reader.js"

type Prompt = LanguageModelV3CallOptions["prompt"]

const QUESTION = "Is cursor cli better than open code"
const TASK_NOTE = '<task id="ses_bg" state="completed">\n<summary>Background task completed: run the tests</summary>\n<task_result>\nAll 12 tests pass.\n</task_result>\n</task>'
const SYSTEM_UPDATE = "<system-update>\nThe available tools have changed.\n</system-update>"
const STEER = "Also check the README"
const RESTARTED = "The server restarted while you were working. Continue from where you left off without repeating completed work."
const RELOADED = "The location reloaded while you were working. The user did not stop the turn or reject the tool use. Continue from where you left off without repeating completed work."
const SYSTEM = "You are a coding agent."

const user = (text: string) => ({ role: "user", content: [{ type: "text", text }] })
const assistant = (text: string) => ({ role: "assistant", content: [{ type: "text", text }] })
const checkpoint = (used_tokens = 1_000) => encodeMessage("ConversationStateStructure", { token_details: { used_tokens, max_tokens: 200_000 } })

/** Tokens the next Runs report in total: about twice the checkpoint's context when Cursor asked again. */
let runTokens = 1
/** The parts the last step streamed. */
let streamed: any[] = []

/** Stands in for Cursor's Run endpoint: records each Run request and ends its turn. */
function fakeCursorRuns(): { runs: any[]; restore: () => void } {
  const runs: any[] = []
  const connect = http2.connect
  ;(http2 as any).connect = () => {
    const session: any = Object.assign(new EventEmitter(), {
      closed: false,
      destroyed: false,
      ref() {},
      unref() {},
      request() {
        let written = Buffer.alloc(0)
        const stream: any = Object.assign(new EventEmitter(), {
          closed: false,
          destroyed: false,
          rstCode: 0,
          write(chunk: Uint8Array, callback?: () => void) {
            if (callback) setImmediate(callback)
            written = Buffer.concat([written, chunk])
            if (written.length < 5 || written.length < 5 + written.readUInt32BE(1)) return true
            const frame = written.subarray(0, 5 + written.readUInt32BE(1))
            written = written.subarray(frame.length)
            const message = decodeMessage<any>("AgentClientMessage", decodeFramePayload({ flags: frame[0]!, payload: frame.subarray(5) }))
            if (message.run_request) {
              runs.push(message.run_request)
              setImmediate(() => {
                stream.emit("response", { ":status": 200 })
                if (runTokens > 1) {
                  stream.emit("data", encodeFrame(0, encodeMessage("AgentServerMessage", { conversation_checkpoint_update: checkpoint(1_000 + runs.length) })))
                }
                stream.emit("data", encodeFrame(0, encodeMessage("AgentServerMessage", {
                  interaction_update: { turn_ended: { input_tokens: runTokens, output_tokens: 1 } },
                })))
                stream.emit("end")
                stream.closed = true
                stream.emit("close")
              })
            }
            return true
          },
          end() {},
          close() { stream.closed = true },
          destroy() { stream.destroyed = true },
        })
        return stream
      },
      ping(callback: (error: Error | null) => void) {
        callback(null)
        return true
      },
      close() { session.closed = true },
      destroy() { session.destroyed = true },
    })
    setImmediate(() => session.emit("connect"))
    return session
  }
  return {
    runs,
    restore: () => {
      ;(http2 as any).connect = connect
      closeCachedHttp2SessionsForTests()
    },
  }
}

describe("the user turn of a fresh Run", () => {
  let root: string
  let cursor: ReturnType<typeof fakeCursorRuns>
  let seq = 0
  const sessions: string[] = []

  beforeAll(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "cursor-live-turn-"))
    setHostCacheDirOverride(path.join(root, "cache"))
    cursor = fakeCursorRuns()
  })

  afterAll(async () => {
    await settleRunSavesForTests()
    cursor.restore()
    setHostCacheDirOverride(undefined)
    fs.rmSync(root, { recursive: true, force: true })
  })

  afterEach(() => {
    for (const sessionKey of sessions.splice(0)) forgetEarlySteers(sessionKey)
    sessionManager.dispose()
    resetTurnStateForTests()
    resetPlanOperationsForTests()
    resetCheckpointsForTests()
    resetConversationBindingsForTests()
    resetConversationPersistenceForTests()
    resetFrozenRequestContextsForTests()
  })

  /** `bound`: this process already runs the session's conversation; `checkpointed`: and holds its checkpoint. */
  function newSession(options: { bound?: boolean; checkpointed?: boolean } = {}): string {
    const sessionKey = `ses_live_turn_${++seq}`
    sessions.push(sessionKey)
    if (options.bound || options.checkpointed) restoreConversationBinding(sessionKey, `conv-${sessionKey}`)
    if (options.checkpointed) setCheckpoint(`conv-${sessionKey}`, checkpoint())
    return sessionKey
  }

  /** Run one step; returns the Run request Cursor got, if the step opened one. */
  async function step(sessionKey: string, prompt: Prompt, options: { toolsAllowed?: boolean; tools?: LanguageModelV3CallOptions["tools"]; cursor?: Record<string, boolean> } = {}): Promise<any> {
    const realFetch = globalThis.fetch
    globalThis.fetch = (async () => { throw new Error("no network in this test") }) as unknown as typeof fetch
    try {
      const model = createCursor({
        name: "cursor",
        accessToken: "token",
        agentBaseURL: "https://agentn.us.api5.cursor.sh",
        workspaceRoot: root,
      }).languageModel("cursor-test")
      const before = cursor.runs.length
      const result = await model.doStream({
        prompt,
        headers: { "x-opencode-session-id": sessionKey, "x-opencode-session": sessionKey },
        tools: options.tools ?? [{ type: "function", name: "read", description: "Read a file", inputSchema: { type: "object", properties: {} } }],
        ...(options.cursor ? { providerOptions: { cursor: options.cursor } } : {}),
        ...(options.toolsAllowed === false ? { toolChoice: { type: "none" } } : {}),
      } as LanguageModelV3CallOptions)
      const reader = hostReader(result.stream)
      streamed = []
      for (let next = await reader.read(); !next.done; next = await reader.read()) streamed.push(next.value)
      expect(cursor.runs.length - before).toBeLessThanOrEqual(1)
      return cursor.runs.length > before ? cursor.runs.at(-1) : undefined
    } finally {
      globalThis.fetch = realFetch
    }
  }

  const userText = (run: any): string => run.action.user_message_action.user_message.text
  /** A Run without a checkpoint carries the replayed history as earlier user turns. */
  const splitTranscript = (run: any): { transcript: string; live: string } => {
    const parts = (run.action.user_message_action.prepend_user_messages ?? []) as Array<{ text: string }>
    return { transcript: parts.map((part) => part.text).join("\n\n"), live: userText(run) }
  }
  const occurrences = (text: string, part: string) => text.split(part).length - 1
  const answeredEarly = (sessionKey: string, text: string) => recordEarlySteer({
    sessionID: sessionKey,
    inboxID: `msg_${text.length}`,
    text,
    injectionId: `inj_${text.length}`,
    run: `run-${sessionKey}`,
    delivered: true,
    checkpointed: true,
    answered: true,
  })

  it("sends the user's message and a host note that arrived right after it, in order, on a Run with a checkpoint", async () => {
    const run = await step(newSession({ checkpointed: true }), [
      { role: "system", content: "You are a coding agent." },
      user("hello"),
      assistant("Hi."),
      user(QUESTION),
      user(TASK_NOTE),
    ] as Prompt)

    expect(new Uint8Array(run.conversation_state)).toEqual(checkpoint())
    const text = userText(run)
    expect(text).toStartWith(`${QUESTION}\n\n${TASK_NOTE}`)
    expect(occurrences(text, QUESTION)).toBe(1)
    expect(occurrences(text, TASK_NOTE)).toBe(1)
  })

  it("sends a host note queued before the user's message ahead of it on a Run with a checkpoint", async () => {
    const run = await step(newSession({ checkpointed: true }), [
      { role: "system", content: "You are a coding agent." },
      user("hello"),
      assistant("Hi."),
      user(SYSTEM_UPDATE),
      user(QUESTION),
    ] as Prompt)

    expect(userText(run)).toStartWith(`${SYSTEM_UPDATE}\n\n${QUESTION}`)
  })

  it("keeps the user's message and the note out of the replayed history of a Run without a checkpoint", async () => {
    const run = await step(newSession({ bound: true }), [
      { role: "system", content: "You are a coding agent." },
      user("hello"),
      assistant("Hi."),
      user(QUESTION),
      user(TASK_NOTE),
    ] as Prompt)

    const { transcript, live } = splitTranscript(run)
    expect(live).toStartWith(`${QUESTION}\n\n${TASK_NOTE}`)
    expect(transcript).toContain("<user>\nhello\n</user>")
    expect(transcript).toContain("<assistant>\nHi.\n</assistant>")
    expect(transcript).not.toContain(QUESTION)
    expect(transcript).not.toContain("task_result")
  })

  /** Two reads whose results are `earlyChars` and `laterChars` long, then the user's question. */
  const readsPrompt = (earlyChars: number, laterChars: number) => [
    { role: "system", content: SYSTEM },
    user("Read a and b"),
    { role: "assistant", content: [{ type: "tool-call", toolCallId: "call_a", toolName: "read", input: { path: "a" } }] },
    { role: "tool", content: [{ type: "tool-result", toolCallId: "call_a", toolName: "read", output: { type: "text", value: `a-start ${"a".repeat(earlyChars)} a-end` } }] },
    { role: "assistant", content: [{ type: "tool-call", toolCallId: "call_b", toolName: "read", input: { path: "b" } }] },
    { role: "tool", content: [{ type: "tool-result", toolCallId: "call_b", toolName: "read", output: { type: "text", value: `b-start ${"b".repeat(laterChars)} b-end` } }] },
    assistant("Read both."),
    user(QUESTION),
  ] as Prompt

  it("replays every earlier tool result whole on a Run without a checkpoint", async () => {
    const { transcript } = splitTranscript(await step(newSession({ bound: true }), readsPrompt(50_000, 50_000)))
    expect(transcript).toContain("a-end")
    expect(transcript).toContain("b-end")
    expect(transcript).not.toContain("left out of this replay")
  })

  it("replays the whole history past the window of a model without a measured cutoff", async () => {
    // cursor-test has the 200K default context; Cursor summarizes earlier turns that do not fit.
    const { transcript } = splitTranscript(await step(newSession({ bound: true }), readsPrompt(400_000, 400_000)))
    expect(transcript).toContain("a-end")
    expect(transcript).toContain("b-end")
  })

  it("leaves a call without tools, such as a title, to its own last message", async () => {
    const run = await step(newSession(), [
      { role: "system", content: "Write a short title." },
      user(QUESTION),
      user("Generate a title for this conversation."),
    ] as Prompt, { toolsAllowed: false })

    expect(splitTranscript(run).live).toBe("Write a short title.\n\n<input>\nGenerate a title for this conversation.\n</input>")
  })

  it("sends a title call without the session's tools, its task opening the user turn", async () => {
    const sessionKey = newSession()
    restoreTurnToolCatalog(sessionKey, [{ name: "read", description: "Read a file", inputSchema: { type: "object", properties: {} } }])
    const run = await step(sessionKey, [
      { role: "system", content: "You are a title generator." },
      user("get my latest Slack message"),
    ] as Prompt, { tools: [] })

    const requestContext = run.action.user_message_action.request_context
    expect(requestContext.mcp_meta_tool_options?.mcp_descriptors ?? []).toEqual([])
    expect(userText(run)).toBe("You are a title generator.\n\n<input>\nget my latest Slack message\n</input>")
  })

  it("tells the model of fetch() inside execute only on a host without webfetch", async () => {
    const tools = [{ type: "function" as const, name: "execute", description: "Run JavaScript. Use `fetch` for HTTP requests.", inputSchema: { type: "object" as const, properties: {} } }]
    const told = async (cursor?: Record<string, boolean>) =>
      JSON.stringify(await step(newSession(), [{ role: "system", content: SYSTEM }, user(QUESTION)] as Prompt, { tools, ...(cursor ? { cursor } : {}) }))
    expect(await told({ opencodeHostWithoutWebfetch: true })).toContain("To read a known URL, use `fetch(url)`")
    expect(await told()).not.toContain("To read a known URL")
  })

  it("follows what execute offers this turn, not in the session's first", async () => {
    const PLAIN = "Run JavaScript. Use `fetch` for HTTP requests."
    const FULL = "Run JavaScript. Use `fetch` for HTTP requests, and `file(path)` instead of Node's `fs`."
    const DENIED = "Run JavaScript. HTTP `fetch` is denied by permission policy."
    const session = (hostWithoutWebfetch: boolean) => {
      const sessionKey = newSession({ checkpointed: true })
      const prompt: unknown[] = [{ role: "system", content: SYSTEM }]
      return async (description: string) => {
        prompt.push(user(`Question ${prompt.length}`))
        const run = await step(sessionKey, prompt as Prompt, {
          tools: ["shell", "execute"].map((name) => ({ type: "function" as const, name, description, inputSchema: { type: "object" as const, properties: {} } })),
          ...(hostWithoutWebfetch ? { cursor: { opencodeHostWithoutWebfetch: true } } : {}),
        })
        expect(run.conversation_state.length).toBeGreaterThan(0)
        return JSON.stringify(run)
      }
    }
    runTokens = 1_999
    try {
      const next = session(true)
      expect(await next(DENIED)).not.toContain("To read a known URL")
      expect(await next(PLAIN)).toContain("to a file with a shell command")
      const denied = await next(DENIED)
      expect(denied).toContain("OpenCode interaction guidance was updated for this session")
      expect(denied).not.toContain("To read a known URL")
      expect(await next(FULL)).toContain("to a file with `await file(path)")
      expect(await next(PLAIN)).toContain("to a file with a shell command")
      const old = session(false)
      for (const description of [DENIED, PLAIN, FULL]) expect(await old(description)).not.toContain("To read a known URL")
    } finally {
      runTokens = 1
    }
  })

  it("does not send again a steer the model answered early when a note follows it", async () => {
    const sessionKey = newSession({ checkpointed: true })
    answeredEarly(sessionKey, STEER)

    const run = await step(sessionKey, [
      user("Read the docs"),
      assistant("Read them, and the README too."),
      user(STEER),
      user(TASK_NOTE),
    ] as Prompt)

    expect(userText(run)).toStartWith(TASK_NOTE)
    expect(userText(run)).not.toContain(STEER)
  })

  it("does not send again an answered steer that ended its step without a Run", async () => {
    const sessionKey = newSession({ checkpointed: true })
    answeredEarly(sessionKey, STEER)
    const answered = [user("Read the docs"), assistant("Read them, and the README too."), user(STEER)] as Prompt

    expect(await step(sessionKey, answered)).toBeUndefined()
    const run = await step(sessionKey, [...answered, user(QUESTION)] as Prompt)

    expect(userText(run)).toStartWith(QUESTION)
    expect(userText(run)).not.toContain(STEER)
  })

  it("leaves an answered steer out of the replay and the request of a Run without a checkpoint", async () => {
    const sessionKey = newSession({ bound: true })
    answeredEarly(sessionKey, STEER)

    const run = await step(sessionKey, [
      user("Read the docs"),
      assistant("Read them, and the README too."),
      user(STEER),
      user(QUESTION),
    ] as Prompt)

    const { transcript, live } = splitTranscript(run)
    expect(live).toStartWith(QUESTION)
    expect(live).not.toContain(STEER)
    expect(transcript).not.toContain(STEER)
  })

  /** The last turn ended and saved its snapshot; then the provider restarted. */
  async function savedBeforeRestart(sessionKey: string, saved: { answeredSteers?: string[]; hostNote?: string }): Promise<void> {
    for (const steer of saved.answeredSteers ?? []) answeredEarly(sessionKey, steer)
    await persistConversationState(opencodeGlobalCacheDir(), {
      sessionKey,
      conversationId: `conv-${sessionKey}`,
      requestContext: { rules_info_complete: true, rules: [systemInstructionsRule(SYSTEM)] },
      ...(saved.hostNote ? { hostNote: saved.hostNote } : {}),
    })
    resetConversationPersistenceForTests()
    resetConversationBindingsForTests()
    resetCheckpointsForTests()
    resetTurnStateForTests()
  }

  it("does not send again an answered steer after a restart", async () => {
    const sessionKey = newSession({ checkpointed: true })
    await savedBeforeRestart(sessionKey, { answeredSteers: [STEER] })

    const run = await step(sessionKey, [
      user("Read the docs"),
      assistant("Read them, and the README too."),
      user(STEER),
      user(QUESTION),
    ] as Prompt)

    expect(new Uint8Array(run.conversation_state)).toEqual(checkpoint())
    expect(userText(run)).toStartWith(QUESTION)
    expect(userText(run)).not.toContain(STEER)
  })

  it("checks answered steers after a restart without decoding the snapshot again", async () => {
    const sessionKey = newSession({ checkpointed: true })
    await savedBeforeRestart(sessionKey, { answeredSteers: [STEER] })
    let decodes = 0
    setConversationPersistenceHookForTests((phase) => { if (phase === "full-decode") decodes++ })
    const turn = [
      user("Read the docs"),
      assistant("Read them, and the README too."),
      user(STEER),
      user(QUESTION),
    ] as Prompt

    const run = await step(sessionKey, turn)
    expect(userText(run)).toStartWith(QUESTION)
    expect(userText(run)).not.toContain(STEER)
    expect(decodes).toBe(1)

    const next = await step(sessionKey, [...turn, assistant("Yes."), user(SYSTEM_UPDATE), user("And the docs?")] as Prompt)
    expect(splitTranscript(next).live).toStartWith(SYSTEM_UPDATE)
    expect(decodes).toBe(1)
  })

  it("after a restart that lost the snapshot, sends every message of the user turn", async () => {
    const run = await step(newSession(), [
      user("What is 17 * 23?"),
      assistant("391"),
      user(STEER),
      user(QUESTION),
    ] as Prompt)

    expect(splitTranscript(run).live).toStartWith(`${STEER}\n\n${QUESTION}`)
  })

  it("sends a note and the user's first message of a new session together", async () => {
    const run = await step(newSession(), [
      { role: "system", content: SYSTEM },
      user(SYSTEM_UPDATE),
      user(QUESTION),
    ] as Prompt)

    expect(splitTranscript(run).live).toStartWith(`${SYSTEM_UPDATE}\n\n${QUESTION}`)
  })

  it("sends an undelivered host note once when the user turn holds it too", async () => {
    const sessionKey = newSession({ checkpointed: true })
    await savedBeforeRestart(sessionKey, { hostNote: SYSTEM_UPDATE })

    const run = await step(sessionKey, [
      { role: "system", content: SYSTEM },
      user("hello"),
      assistant("Hi."),
      user(SYSTEM_UPDATE),
      user(QUESTION),
    ] as Prompt)

    const text = userText(run)
    expect(text).toStartWith(`${SYSTEM_UPDATE}\n\n${QUESTION}`)
    expect(occurrences(text, SYSTEM_UPDATE)).toBe(1)
  })

  it("still sends a steer the model has not answered", async () => {
    const sessionKey = newSession({ checkpointed: true })
    recordEarlySteer({
      sessionID: sessionKey,
      inboxID: "msg_open",
      text: STEER,
      injectionId: "inj_open",
      run: `run-${sessionKey}`,
      delivered: false,
      checkpointed: false,
      answered: false,
    })

    const run = await step(sessionKey, [
      user("Read the docs"),
      assistant("Reading."),
      user(STEER),
      user(TASK_NOTE),
    ] as Prompt)

    expect(userText(run)).toStartWith(`${STEER}\n\n${TASK_NOTE}`)
  })

  describe.each([["reloaded the folder", RELOADED], ["restarted", RESTARTED]])("after OpenCode %s under an open question", (_what, RELOADED) => {
    const REMINDER = "<system-reminder>\nBe concise.\n</system-reminder>"
    const id = (exec: number) => `cursor_00000000-0000-4000-8000-000000000001_${exec}`
    const calls = (...tools: Array<[number, string]>) => ({ role: "assistant",
      content: tools.map(([exec, toolName]) => ({ type: "tool-call", toolCallId: id(exec), toolName, input: { path: "a" } })) })
    const finished = { type: "tool-result", toolCallId: id(1), toolName: "read", output: { type: "text", value: "WORK-DONE" } }
    const cancelled = { type: "tool-result", toolCallId: id(2), toolName: "question",
      output: { type: "text", value: "Interaction cancelled because the location shut down" },
      providerOptions: { cursor: { opencodeToolResult: { callID: id(2), status: "error",
        failure: { type: "tool.interrupted", text: "Interaction cancelled because the location shut down" } } } } }
    const asked = [{ role: "system", content: SYSTEM }, user("Hello"), assistant("Hi."), user("Pick a colour"),
      calls([2, "question"]), { role: "tool", content: [cancelled] }]
    const besideWork = [...asked.slice(0, -2), calls([1, "read"], [2, "question"]), { role: "tool", content: [finished, cancelled] }]
    const WRAPPED = user(`<system-update>\n${RELOADED}\n</system-update>`)
    const withReminder = { role: "user", content: [{ type: "text", text: RELOADED }, { type: "text", text: REMINDER }] }

    it.each([["alone", user(RELOADED)], ["with a plugin's reminder", withReminder], ["wrapped by a plugin", WRAPPED]])(
      "rebuilds the turn with every result and tells the note once (%s)", async (_, note) => {
        for (const [turn, results] of [[asked, []], [besideWork, ["WORK-DONE"]]] as const) {
          const run = await step(newSession({ checkpointed: true }), [...turn, note] as Prompt)
          const { transcript, live } = splitTranscript(run)
          expect(run.conversation_state?.length ?? 0).toBe(0)
          expect(live).toStartWith("Continue the interrupted turn from the conversation history above.")
          expect(live).not.toContain(RELOADED)
          for (const text of [...results, "[called question]", "Interaction cancelled because the location shut down", RELOADED]) {
            expect(occurrences(transcript, text)).toBe(1)
          }
        }
      })

    it.each([["bare", user(RELOADED)], ["wrapped", WRAPPED]])("does not tell the note again in a later turn, nor after the conversation is replaced (%s)", async (_, note) => {
      const sessionKey = newSession({ checkpointed: true })
      runTokens = 1_999
      try {
        await step(sessionKey, [...besideWork, note] as Prompt)
        const later = [...besideWork, note, assistant("Teal."), user("Thanks")]
        expect(userText(await step(sessionKey, later as Prompt))).not.toContain(RELOADED)
        // The host rewrote its history, so nothing of the old conversation goes on.
        const rewritten = splitTranscript(await step(sessionKey, [user("Summary"), assistant("Not Cursor's"), user("Next")] as Prompt))
        expect(rewritten.transcript + rewritten.live).not.toContain(RELOADED)
        expect(rewritten.transcript).toContain("Not Cursor's")
      } finally {
        runTokens = 1
      }
    })

    it.each(["Use teal", `${RELOADED} Is that your doing?`, `What does "${RELOADED}" mean?`])(
      "goes on with the user's message, not the note: %s", async (text) => {
        for (const note of [user(RELOADED), WRAPPED]) {
          const run = await step(newSession({ checkpointed: true }), [...asked, note, user(text)] as Prompt)
          expect(run.conversation_state.length).toBeGreaterThan(0)
          expect(userText(run)).toStartWith(text)
          expect(occurrences(userText(run), RELOADED)).toBe(occurrences(text, RELOADED))
        }
      })

    it.each([`${RELOADED} Is that your doing?`, `What does "${RELOADED}" mean?`])(
      "takes a message that quotes the note for the user's: %s", async (text) => {
        expect(userText(await step(newSession({ checkpointed: true }), [...asked, user(text)] as Prompt))).toStartWith(text)
        const sameMessage = { role: "user", content: [{ type: "text", text: RELOADED }, { type: "text", text }] }
        expect(userText(await step(newSession({ checkpointed: true }), [...asked, sameMessage] as Prompt))).toContain(text)
      })

    it("keeps an open plan review unapproved, until the user writes", async () => {
      const sessionKey = newSession({ checkpointed: true })
      expect(recordPlanOperation(sessionKey, { interactionId: 42, hostCallId: id(2), planPath: "/workspace/plan.md",
        planUri: "file:///workspace/plan.md", markdown: "# Plan\n", phase: "review", bridgeKind: "approve",
        afterWrite: "review", reviewToolName: "question" }).ok).toBe(true)
      expect(await step(sessionKey, [...asked, WRAPPED] as Prompt)).toBeUndefined()
      expect(await step(sessionKey, [...asked, user(RELOADED)] as Prompt)).toBeUndefined()
      expect(streamed.map((part) => part.delta ?? "").join("")).toStartWith("The plan is saved but not approved.")
      const run = await step(sessionKey, [...asked, user(RELOADED), user("Build it")] as Prompt)
      expect(userText(run)).toStartWith("Build it")
    })

    it("says of a plan only what is certain", async () => {
      const plan = (exec: number) => ({ interactionId: 42, hostCallId: id(exec), planPath: "/workspace/plan.md", planUri: "file:///workspace/plan.md",
        markdown: "# Plan\n", phase: "review" as const, bridgeKind: "approve", afterWrite: "review" as const, reviewToolName: "question" as const })
      const answered = { ...cancelled, output: { type: "text", value: "Yes" }, providerOptions: {} }
      const another = { ...cancelled, toolName: "read" }
      for (const [result, plans] of [[answered, [2]], [another, [2]], [cancelled, [2, 3]]] as const) {
        const sessionKey = newSession({ checkpointed: true })
        for (const exec of plans) expect(recordPlanOperation(sessionKey, plan(exec)).ok).toBe(true)
        const prompt = [...asked.slice(0, -1), { role: "tool", content: [result] }, user(RELOADED)]
        expect(await step(sessionKey, prompt as Prompt)).toBeUndefined()
        expect(streamed.map((part) => part.delta ?? "").join("")).toStartWith("Plan saving or review was interrupted.")
      }
    })

    it("tells a Run that goes on with another model's tool step why it goes on", async () => {
      const theirs = JSON.parse(JSON.stringify(asked).replaceAll(id(2), "call_theirs"))
      const { transcript, live } = splitTranscript(await step(newSession(), [...theirs, user(RELOADED)] as Prompt))
      expect(live).toStartWith(RELOADED)
      expect(userText(await step(newSession(), [...theirs, WRAPPED] as Prompt))).toContain(RELOADED)
      expect(transcript).toContain("Pick a colour")
      expect(transcript).not.toContain(RELOADED)
      expect(userText(await step(newSession(), [...theirs, user(REMINDER)] as Prompt))).not.toContain(RELOADED)
    })

    it("still tells it when other notes stand behind it in such a step", async () => {
      const theirs = JSON.parse(JSON.stringify(asked).replaceAll(id(2), "call_theirs"))
      for (const note of [user(RELOADED), WRAPPED, withReminder]) {
        for (const [behind, told] of [[[user(SYSTEM_UPDATE)], [SYSTEM_UPDATE]], [[user(REMINDER)], []], [[user(SYSTEM_UPDATE), user(REMINDER)], [SYSTEM_UPDATE]]] as const) {
          const { transcript, live } = splitTranscript(await step(newSession(), [...theirs, note, ...behind] as Prompt))
          for (const text of [RELOADED, ...told]) expect(occurrences(live, text)).toBe(1)
          expect(live).not.toContain("Be concise.")
          expect(transcript).not.toContain(RELOADED)
        }
        const { live } = splitTranscript(await step(newSession(), [...theirs, note, user(SYSTEM_UPDATE), user("Use teal")] as Prompt))
        expect(live).toStartWith(`${SYSTEM_UPDATE}\n\nUse teal`)
        expect(live).not.toContain(RELOADED)
      }
    })

    it("goes on with a quiet scheduled turn", async () => {
      process.env.CURSOR_QUIET_TURN_PROMPT_PREFIX = "[Host: scheduled task"
      try {
        const scheduled = [...besideWork.slice(0, 3), user('[Host: scheduled task "a"]\n\nCheck the page.'), ...besideWork.slice(4)]
        const run = await step(newSession({ checkpointed: true }), [...scheduled, user(RELOADED)] as Prompt)
        expect(splitTranscript(run).transcript).toContain("WORK-DONE")
        const headers = { "x-opencode-session-id": "ses_1", "x-opencode-session": "ses_1" }
        const reading = [calls([3, "read"]), { role: "tool", content: [{ ...finished, toolCallId: id(3) }] }]
        const quiet = scheduled.map((message) => JSON.parse(JSON.stringify(message).replaceAll('"question"', '"shell"')))
        expect(mayEndQuietly({ headers, prompt: [...quiet, user(RELOADED), ...reading] as Prompt })).toBe(true)
        expect(mayEndQuietly({ headers, prompt: [...quiet, user(`${RELOADED} Why?`), ...reading] as Prompt })).toBe(false)
      } finally {
        delete process.env.CURSOR_QUIET_TURN_PROMPT_PREFIX
      }
    })
  })

  it("goes on after a restart that cut an answer or came before one", async () => {
    const cut = [{ role: "system", content: SYSTEM }, user("Hello"), assistant("Hi."), user(QUESTION)]
    const before = await step(newSession({ checkpointed: true }), [...cut, user(RESTARTED)] as Prompt)
    expect(userText(before)).toStartWith(QUESTION)
    expect(userText(before)).not.toContain(RESTARTED)
    const within = await step(newSession({ checkpointed: true }), [...cut, assistant("It depends"), user(RESTARTED)] as Prompt)
    expect(userText(within)).toStartWith(RESTARTED)
  })

  describe("a turn that ends without a reply", () => {
    const PREFIX = "[Host: scheduled task"
    const check = (n: number) => user(`${PREFIX} "a"]\n\nPayload ${n}`)
    const history = [{ role: "system", content: SYSTEM }, user("Hello"), assistant("Hi.")]
    beforeEach(() => {
      process.env.CURSOR_QUIET_TURN_PROMPT_PREFIX = PREFIX
      runTokens = 1_999
    })
    afterEach(() => {
      delete process.env.CURSOR_QUIET_TURN_PROMPT_PREFIX
      runTokens = 1
    })
    const finish = () => streamed.at(-1).finishReason.unified

    it("leaves something in the history, so the next turn does not send its prompt again", async () => {
      const sessionKey = newSession({ checkpointed: true })
      const first = await step(sessionKey, [...history, check(1)] as Prompt)
      expect(JSON.stringify(first)).toContain("end with no text at all")
      expect(finish()).toBe("error")
      const reasoning = streamed.filter((part) => part.type === "reasoning-delta").map((part) => part.delta).join("")
      expect(reasoning).not.toBe("")
      expect(streamed.some((part) => part.type === "text-delta" || part.type === "error")).toBe(false)

      const quiet = { role: "assistant", content: [{ type: "reasoning", text: reasoning }] }
      const run = await step(sessionKey, [...history, check(1), quiet, check(2)] as Prompt)
      expect(userText(run)).toContain("Payload 2")
      expect(userText(run)).not.toContain("Payload 1")
      expect(finish()).toBe("error")
    })

    it("needs a reply when a background report came in after a tool call, wrapped by a plugin or not", async () => {
      const working = [...history, check(1),
        { role: "assistant", content: [{ type: "tool-call", toolCallId: "call_1", toolName: "read", input: { path: "a" } }] },
        { role: "tool", content: [{ type: "tool-result", toolCallId: "call_1", toolName: "read", output: { type: "text", value: "ok" } }] }]
      for (const state of ["running", "completed"]) {
        const report = `<background-result kind="subagent" sessionID="ses_1" state="${state}" description="Look">\nWhich one?\n</background-result>`
        for (const text of [report, `<system-update>\n${report}\n</system-update>`]) {
          expect(JSON.stringify(await step(newSession({ checkpointed: true }), [...working, user(text)] as Prompt))).toContain("Which one?")
          expect(finish()).toBe("stop")
        }
      }
      await step(newSession({ checkpointed: true }), [...working, user(SYSTEM_UPDATE)] as Prompt)
      expect(finish()).toBe("error")
    })

    it("needs a reply when the user wrote, or when the Run replaces a lost one", async () => {
      await step(newSession({ checkpointed: true }), [...history, check(1), user("What broke?")] as Prompt)
      expect(finish()).toBe("stop")

      const toolCallId = "cursor_00000000-0000-4000-8000-000000000001_1"
      await step(newSession({ checkpointed: true }), [
        ...history,
        check(1),
        { role: "assistant", content: [{ type: "tool-call", toolCallId, toolName: "read", input: { path: "a" } }] },
        { role: "tool", content: [{ type: "tool-result", toolCallId, toolName: "read", output: { type: "text", value: "ok" } }] },
      ] as Prompt)
      expect(finish()).toBe("stop")
    })
  })
})
