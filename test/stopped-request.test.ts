import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "bun:test"
import fs from "node:fs"
import http2 from "node:http2"
import net from "node:net"
import os from "node:os"
import path from "node:path"
import { pathToFileURL } from "node:url"
import type { LanguageModelV3CallOptions, LanguageModelV3Prompt } from "@ai-sdk/provider"
import { setHostCacheDirOverride } from "../src/context/paths.js"
import { notifyHostInterrupt } from "../src/host-interrupt.js"
import { createCursor } from "../src/index.js"
import { resetTurnStateForTests, settleRunSavesForTests } from "../src/language-model.js"
import { peekLostRequest, serializeLostRequest } from "../src/lost-request.js"
import { getCheckpoint, resetCheckpointsForTests } from "../src/protocol/checkpoint.js"
import { peekConversationId, resetConversationBindingsForTests } from "../src/protocol/conversation-bind.js"
import { resetConversationPersistenceForTests } from "../src/protocol/conversation-persistence.js"
import { IDLE_CONVERSATION_MS, isConversationReleased, releaseIdleConversations } from "../src/protocol/conversation-state.js"
import { decodeFramePayload } from "../src/protocol/framing.js"
import { decodeMessage, encodeMessage } from "../src/protocol/messages.js"
import { sessionManager } from "../src/session.js"
import { cacheHttp2SessionForTests, closeCachedHttp2SessionsForTests } from "../src/transport/connect.js"
import { CURSOR_COMPACTION_HOOK_OPTION, CURSOR_COMPACTION_OPTION, CURSOR_SESSION_GENERATE_OPTION } from "../src/shared.js"
import { beginShellKillCall, endShellKillCall, markShellCompletionSeen, trackNativeShellNotice } from "../src/shell-completion.js"
import { recordNativeShellExit, registerNativeBackgroundedShell, resetNativeShellViews } from "../src/shell-native.js"
import { endTurnMessages, forgetStoppedMessages, isStoppedMessage, isStoppedToolStep, isTurnStopped, missingStoppedMessages, noteAnswered, noteCheckpointedMessages, noteSteerOfStoppedRun, noteStoppedRollback, noteTurnMessages, noteTurnRun, noteWaitingTurn, resetStoppedMessagesForTests, startsAtStoppedRequest, stoppedLiveMessages, stopTurnMessages, takeStoppedMessages } from "../src/stopped-request.js"
import { announceHostSteer, earlySteerRecords, recordEarlySteer, resetHostSteersForTests, type EarlySteer } from "../src/host-steer.js"
import { noteSentMessage, setHostMessageId } from "../src/host-message-ids.js"
import { hostTailNote } from "../src/protocol/host-tail-note.js"
import { forgetSentMessages, hostCall, type HostMessage } from "./host-messages.js"
import { hostReader } from "./host-reader.js"
import { withTurn, type SavedStep } from "./saved-turns.js"
import { seedText } from "./seed-text.js"
import { waitUntil } from "./wait-until.js"

const ORIGIN = "https://agentn.stopped-request-test.cursor.sh"
const SESSION = "ses_stopped_request"
const SUMMARY = "The user greeted the assistant and discussed the project. All earlier details were summarized accurately for the next turn."
const PROXY_KEYS = ["HTTPS_PROXY", "https_proxy", "NO_PROXY", "no_proxy"] as const
type Request = { conversation_state?: Uint8Array
  action: { user_message_action?: { user_message: { text: string; selected_context?: { selected_images?: unknown[]; selected_documents?: unknown[] } } }; summarize_action?: object } }
type Message = LanguageModelV3Prompt[number]
type Part = Extract<Message, { role: "user" }>["content"][number]

let server: http2.Http2Server
let client: http2.ClientHttp2Session
let root: string
let requests: Request[] = []
/** What each Run does: `hold` says something or nothing and waits for the Stop; anything else answers. */
let runs: Array<"answer" | "silent" | "text" | "fail" | "failtext" | "tool" | "held" | "switch" | "progress" | "cut" | "gated" | "saved" | "savedfail" | "savedquiet" | "heldlate" | "heldon" | "thinks" | "blank" | "row" | "copies" | "copiestext" | "generates"> = []
let toolResults = 0
let injected = 0
let modelId = "composer-2.5"
/** The held Run ends without taking what is injected. */
let leavesSteers = false
/** The held Run reads once more after what is injected, and is lost. */
let readsAgain = false
/** Answers the `gated` Run. */
let answer: (() => void) | undefined
let holdsSummary = false
/** How long Cursor takes to end a cancelled Run. */
let slowEnd = 0
let ending: "eof" | "checkpoint" | "checkpoint+ended" | "echo" | "ended" = "eof"
/** What the checkpoint of a stopped Run holds of its answer, when not what the Run did. */
let savedSteps: SavedStep[] | undefined
let toolNames = ["read"]
/** The kinds of parts the host got from the latest call. */
let got: string[] = []
/** OpenCode cancels the stream on a Stop, a moment before it reports it. */
let stopReading: (() => Promise<unknown>) | undefined
/** Cursor doesn't say that it took what is injected. */
let ignoresSteers = false
/** Cursor says that it took what was injected only while it ends the cancelled Run. */
let takesLate = false
/** Cursor checkpoints each message a working Run takes. */
let savesSteers = false
/** What the call has in place of the newest message. */
let replaced: Message | undefined
/** The copy of the package that handles the call. */
const thisPackage = { createCursor, cacheHttp2SessionForTests }
let handledBy = thisPackage
/** The host sends no ids. */
let withoutIds = false
const savedProxy: Record<string, string | undefined> = {}

const frame = (payload: Uint8Array, flags = 0) => {
  const header = Buffer.alloc(5)
  header[0] = flags
  header.writeUInt32BE(payload.length, 1)
  return Buffer.concat([header, Buffer.from(payload)])
}
const user = (text: string, ...files: Part[]): Message => ({ role: "user", content: [{ type: "text", text }, ...files] })
const assistant = (text: string): Message => ({ role: "assistant", content: [{ type: "text", text }] })
const PDF = Buffer.from("%PDF-1.4\n%%EOF").toString("base64")
const PNG = "iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAIAAACQkWg2AAAAFklEQVR4nGM4ISdHEmIY1TCqYfhqAADkYgQQ60fIxgAAAABJRU5ErkJggg=="
const checkpoint = (id: number) => Uint8Array.of(10, 1, id)
const ids = new WeakMap<Message, string>()
/** OpenCode's own messages, which have ids as well. */
const notes = new WeakSet<Message>()
let sentAgain = 0
/** The same words in a new message, as after an undo. */
const again = (message: Message): Message => {
  const copy = { ...message }
  ids.set(copy, `msg_again_${++sentAgain}`)
  return copy
}
/** Two messages with the same content are the same one, unless `again` made one of them. */
const hosted = (message: Message): HostMessage => {
  const first = typeof message.content === "string" ? message.content : (message.content[0] as { text?: string; filename?: string })
  return { message, id: ids.get(message) ?? `msg_${typeof first === "string" ? first : first?.text ?? first?.filename}`,
    note: message.role === "user" && (notes.has(message) || !!hostTailNote(message) || String((first as { text?: string }).text).startsWith("<conversation-checkpoint>")) }
}

beforeAll(async () => {
  for (const key of PROXY_KEYS) {
    savedProxy[key] = process.env[key]
    delete process.env[key]
  }
  server = http2.createServer()
  server.on("stream", (stream) => {
    stream.on("error", () => {})
    stream.respond({ ":status": 200, "content-type": "application/connect+proto" })
    const send = (value: Record<string, unknown>) => { if (!stream.destroyed) stream.write(frame(encodeMessage("AgentServerMessage", value))) }
    let pending = Buffer.alloc(0)
    let request: Request | undefined
    let id = 0
    let lastInjection = ""
    let does: (typeof runs)[number] = "answer"
    let kv = 0
    const stored = new Map<number, () => void>()
    /** Checkpoints the turn as Cursor does: its parts first, each once the one before is stored. */
    const save = async (number: number) => {
      const { state, blobs } = withTurn(checkpoint(number), request!.action.user_message_action?.user_message.text ?? "",
        savedSteps ?? (does === "text" ? ["reasoning", "text"] : does === "held" ? ["reasoning", "tool"] : ["reasoning"]))
      for (const blob of blobs) await new Promise<void>((resolve) => {
        stored.set(++kv, resolve)
        send({ kv_server_message: { id: kv, set_blob_args: blob } })
      })
      send({ conversation_checkpoint_update: state })
    }
    stream.on("data", (chunk: Buffer) => {
      pending = Buffer.concat([pending, chunk])
      while (pending.length >= 5) {
        const length = pending.readUInt32BE(1)
        if (pending.length < 5 + length) break
        const message = decodeMessage<Record<string, any>>("AgentClientMessage", decodeFramePayload({ flags: pending[0]!, payload: pending.subarray(5, 5 + length) }))
        pending = pending.subarray(5 + length)
        if (message.run_request) {
          request = message.run_request as Request
          requests.push(request)
          id = requests.length
          if (request.action.summarize_action && holdsSummary) return
          if (request.action.summarize_action) {
            send({ interaction_update: { summary: { summary: SUMMARY } } })
            send({ conversation_checkpoint_update: checkpoint(200 + id) })
            send({ interaction_update: { turn_ended: {} } })
            stream.end()
            return
          }
          does = runs[id - 1] ?? "answer"
          if (["text", "answer", "failtext", "gated"].includes(does)) send({ interaction_update: { text_delta: { text: "Some text" } } })
          if (does === "fail" || does === "failtext") stream.end(frame(Buffer.from('{"error":{"code":"invalid_argument"}}'), 2))
          if (does === "saved") void save(id)
          // Cursor's copy of a picture it was sent, and a generated image's write, both name no call.
          if (does === "generates") send({ interaction_update: { tool_call_started: { call_id: "fox", tool_call: { generate_image_tool_call: { args: { description: "a red fox" } } } } } })
          if (does === "copies" || does === "copiestext" || does === "generates") {
            send({ exec_server_message: { id: 1, write_args: { path: path.join(root, "picture.png"), file_bytes: Buffer.from(PNG, "base64") } } })
          }
          if (does === "copiestext") send({ interaction_update: { text_delta: { text: "Some text" } } })
          if (does === "row") send({ interaction_update: { partial_tool_call: { call_id: "row", tool_call: { edit_tool_call: { args: { path: path.join(root, "new.txt") } } } } } })
          if (does === "blank") send({ interaction_update: { text_delta: { text: "\n\n" } } })
          if (does === "thinks") for (const update of [{ thinking_delta: { text: "Let me think about it." } }, { thinking_completed: {} }]) send({ interaction_update: update })
          if (does === "savedfail" || does === "savedquiet") void save(id).then(() => {
            if (does === "savedfail") send({ interaction_update: { text_delta: { text: "Some text" } } })
            stream.end(frame(Buffer.from('{"error":{"code":"invalid_argument"}}'), 2))
          })
          if (does === "cut") setTimeout(() => stream.end(), 5)
          if (does === "tool" || does === "held" || does === "heldlate" || does === "heldon") {
            if (does === "heldlate") send({ conversation_checkpoint_update: checkpoint(100 + id) })
            send({ exec_server_message: { id: 1, read_args: { path: path.join(root, "notes.txt"), tool_call_id: "notes" } } })
            if (does === "tool") setTimeout(() => stream.end(), 60)
          }
          if (does === "switch") {
            send({ conversation_checkpoint_update: checkpoint(id) })
            send({ interaction_update: { text_delta: { is_server_notice: true, text: "Switched to Claude Opus 4.8\nYour request hit a safety filter, and the conversation was automatically switched to Claude Opus 4.8." } } })
            send({ interaction_update: { turn_ended: {} } })
            stream.end()
          }
          if (does === "progress") {
            send({ interaction_update: { text_delta: { text: "Let me check the workspace" } } })
            send({ conversation_checkpoint_update: checkpoint(id) })
            send({ interaction_update: { turn_ended: {} } })
            stream.end()
          }
          answer = () => {
            send({ conversation_checkpoint_update: checkpoint(id) })
            send({ interaction_update: { turn_ended: {} } })
            stream.end()
          }
          if (does === "answer") answer()
        } else if (message.kv_client_message) {
          stored.get(message.kv_client_message.id ?? 0)?.()
        } else if (message.exec_client_message) {
          toolResults++
          if (does === "heldon") send({ interaction_update: { tool_call_completed: { call_id: "notes", tool_call: { tool_call_id: "notes", read_tool_call: { result: { success: { content: "NOTES" } } } } } } })
        } else if (message.conversation_action?.inject_context_action) {
          injected++
          lastInjection = message.conversation_action.inject_context_action.injection_id
          if (ignoresSteers || takesLate) return
          const injectionId = message.conversation_action.inject_context_action.injection_id
          if (!leavesSteers) send({ interaction_update: { context_injection_state: { injection_id: injectionId, state: { delivered: { step: 1 } } } } })
          if (savesSteers) send({ conversation_checkpoint_update: checkpoint(150 + id) })
          if (readsAgain) {
            send({ exec_server_message: { id: 2, read_args: { path: path.join(root, "notes.txt"), tool_call_id: "notes-2" } } })
            setTimeout(() => stream.end(), 60)
          }
          if (leavesSteers) {
            send({ interaction_update: { tool_call_completed: { call_id: "notes", tool_call: { tool_call_id: "notes", read_tool_call: { result: { success: { content: "NOTES" } } } } } } })
            send({ conversation_checkpoint_update: checkpoint(50 + id) })
            send({ interaction_update: { turn_ended: {} } })
            stream.end()
          }
        } else if (message.conversation_action?.cancel_action) {
          if (slowEnd) return void setTimeout(() => stream.end(), slowEnd)
          if (takesLate) send({ interaction_update: { context_injection_state: { injection_id: lastInjection, state: { delivered: { step: 1 } } } } })
          if (ending.startsWith("checkpoint")) return void save(100 + id).then(() => {
            if (ending.endsWith("ended")) send({ interaction_update: { turn_ended: {} } })
            stream.end()
          })
          if (ending === "ended") send({ interaction_update: { turn_ended: {} } })
          if (ending === "echo" && request?.conversation_state?.length) send({ conversation_checkpoint_update: request.conversation_state })
          stream.end()
        }
      }
    })
  })
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
  client = http2.connect(`http://127.0.0.1:${(server.address() as net.AddressInfo).port}`)
  await new Promise<void>((resolve) => client.once("connect", () => resolve()))
})

beforeEach(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), "cursor-stopped-request-")) })

afterEach(async () => {
  sessionManager.dispose()
  await settleRunSavesForTests()
  setHostCacheDirOverride(undefined)
  resetTurnStateForTests()
  resetConversationPersistenceForTests()
  resetConversationBindingsForTests()
  resetCheckpointsForTests()
  fs.rmSync(root, { recursive: true, force: true })
  requests = []
  runs = []
  toolResults = 0
  injected = 0
  modelId = "composer-2.5"
  leavesSteers = false
  readsAgain = false
  ending = "eof"
  savedSteps = undefined
  toolNames = ["read"]
  got = []
  stopReading = undefined
  savesSteers = false
  ignoresSteers = false
  takesLate = false
  slowEnd = 0
  answer = undefined
  holdsSummary = false
  withoutIds = false
  handledBy = thisPackage
  replaced = undefined
  resetHostSteersForTests()
  resetNativeShellViews()
  forgetSentMessages()
})

afterAll(async () => {
  closeCachedHttp2SessionsForTests()
  client.destroy()
  await new Promise<void>((resolve) => server.close(() => resolve()))
  for (const key of PROXY_KEYS) if (savedProxy[key] !== undefined) process.env[key] = savedProxy[key]
})

async function turn(prompt: LanguageModelV3Prompt, cursor?: Record<string, unknown>, onText?: (text: string) => unknown) {
  got = []
  handledBy.cacheHttp2SessionForTests(ORIGIN, client)
  const model = handledBy.createCursor({ name: "cursor", accessToken: "example-token", agentBaseURL: ORIGIN, cacheDir: root, workspaceRoot: root,
    nativeMedia: { pdfModels: ["composer-2.5"] } })
    .languageModel(modelId)
  const request = withoutIds ? { prompt, providerOptions: { cursor } } : hostCall(SESSION, prompt.map(hosted), cursor)
  if (replaced) request.prompt.splice(-1, 1, replaced)
  const { stream } = await model.doStream({ ...request, headers: { "x-opencode-session-id": SESSION },
    tools: cursor?.[CURSOR_SESSION_GENERATE_OPTION] ? [] : toolNames.map((name) => ({ type: "function", name, inputSchema: { type: "object", properties: {} } })) } as LanguageModelV3CallOptions)
  let call: { toolCallId: string; toolName: string; input: string } | undefined
  const reader = hostReader(stream)
  stopReading = () => reader.cancel()
  for (let step = await reader.read(); !step.done; step = await reader.read()) {
    got.push(step.value.type)
    if (step.value.type === "tool-call") call = step.value
    // OpenCode cancels the stream on a Stop, a moment before it reports it.
    if (step.value.type === "text-delta" && onText?.(step.value.delta) === "stop") return void await reader.cancel()
  }
  return call
}

/** A stop counts for the requests made before its millisecond. */
async function interrupt(): Promise<void> {
  await Bun.sleep(2)
  await notifyHostInterrupt(SESSION, "user", Date.now())
  await Bun.sleep(2)
}

/** Sends the prompt and stops it once its Run is open; for `text`, once the model has said something. */
async function stop(prompt: LanguageModelV3Prompt, does: "silent" | "text"): Promise<void> {
  const run = requests.length
  runs[run] = does
  let said = does === "silent"
  const running = turn(prompt, undefined, () => { said = true }).catch(() => undefined)
  await waitUntil(() => said && requests.length > run && !!sessionManager.findOpenByOpenCodeSessionId(SESSION))
  await interrupt()
  await running
}

/** Sends the prompt, then a message while its Run works, which Cursor takes, and stops it before the host delivers that one. */
async function stopWithWaiting(prompt: LanguageModelV3Prompt, message: Message, does: "silent" | "text", how: typeof ending = "eof"): Promise<void> {
  ending = how
  const run = requests.length
  runs[run] = does
  let said = does === "silent"
  const running = turn(prompt, undefined, () => { said = true }).catch(() => undefined)
  await waitUntil(() => said && requests.length > run && !!sessionManager.findOpenByOpenCodeSessionId(SESSION))
  const { id } = hosted(message)
  noteSentMessage(SESSION, id)
  await waitUntil(() => announceHostSteer({ sessionID: SESSION, inboxID: id, text: (message.content[0] as { text: string }).text }) !== false)
  await waitUntil(() => takesLate ? injected > 0 : earlySteerRecords(SESSION).some((steer) => steer.inboxID === id && steer.delivered))
  await interrupt()
  await running
  ending = "eof"
}

const live = (index = requests.length - 1) => {
  const text = requests[index]!.action.user_message_action!.user_message.text
  const block = /^<stopped_request>[\s\S]*?<\/stopped_request>(\n\n)?/.exec(text)?.[0] ?? ""
  return { block, rest: text.replace(block, "") }
}
const toolStep = (call: Awaited<ReturnType<typeof turn>>): LanguageModelV3Prompt => [
  { role: "assistant", content: [{ type: "tool-call", toolCallId: call!.toolCallId, toolName: call!.toolName, input: JSON.parse(call!.input) }] },
  { role: "tool", content: [{ type: "tool-result", toolCallId: call!.toolCallId, toolName: call!.toolName, output: { type: "text", value: "NOTES" } }] }]
/** A tool's result as OpenCode lists it after a Stop during the tool. */
const interrupted = (result: Message): Message => {
  const [part] = result.content as Array<{ toolCallId: string }>
  const text = "Tool execution interrupted"
  return { role: "tool", content: [{ ...part, output: { type: "error-text", value: text },
    providerOptions: { cursor: { opencodeToolResult: { callID: part!.toolCallId, status: "error", failure: { type: "aborted", text } } } } }] } as unknown as Message
}
const NOTE = user('<background-result kind="shell" id="sh_1" state="completed" command="make">\nBUILD-OK\n</background-result>')
const COMPACTION = { [CURSOR_COMPACTION_OPTION]: true, [CURSOR_COMPACTION_HOOK_OPTION]: "hook" }
const SUMMARIZED = user(`<conversation-checkpoint>\nHistory.\n\n<summary>\n${SUMMARY}\n</summary>\n</conversation-checkpoint>`)
const BTW = { [CURSOR_SESSION_GENERATE_OPTION]: true }
const HELLO = [user("Hello"), assistant("Some text")]
const startsFrom = () => [...requests.at(-1)!.conversation_state!.slice(0, 3)]
const OPEN = "The user stopped you before you had answered what they last asked above. Do not carry it out just because it is unanswered. "
const HELD = `${OPEN}Do so only if the user's message below asks for it, changes it, adds to it (even with only a detail, a picture or a file), `
  + "answers a question about it, or makes no sense without it. "
  + 'If it could mean either, such as a bare "ok", or only a picture or a file that the request had no need of, ask whether they still want it.'
const HELD_NOTICE = `${OPEN}What follows is a notice, perhaps together with a message that the user sent after that request and that still needs its answer. `
  + "Only such a message can bring that request back; the notice can't."
const block = (text: string) => `<stopped_request>\n${text}\n</stopped_request>\n\n`

describe("a request the user stopped", () => {
  for (const does of ["silent", "text"] as const) {
    const partial = does === "text" ? [assistant("Some text")] : []
    it.each(["eof", "echo"] as const)(`goes along once, marked, when Cursor saved nothing (${does}, %s)`, async (how) => {
      ending = how
      await turn([user("Hello")])
      await stop([...HELLO, user("Write the essay")], does)
      const next = [...HELLO, user("Write the essay"), ...partial, user("What is two plus two?")]
      await turn(next)
      expect(live().block).toContain("<message>\nWrite the essay\n</message>")
      expect(live().rest).toStartWith("What is two plus two?")
      expect(live().rest).not.toContain("Write the essay")
      // A failed Run would be saved with this: it must stay the user's own text.
      await turn([...next, assistant("Some text"), user("Thanks")])
      expect(live()).toMatchObject({ block: "", rest: expect.stringMatching(/^Thanks/) })
      expect(live().rest).not.toContain("Write the essay")
    })

    it(`is ${does === "silent" ? "named once, without its text," : "not told"} when Cursor's checkpoint holds it (${does})`, async () => {
      ending = "checkpoint"
      await turn([user("Hello")])
      await stop([...HELLO, user("Write the essay")], does)
      const next = [...HELLO, user("Write the essay"), ...partial, user("What is two plus two?")]
      await turn(next)
      expect(startsFrom()).toEqual([...checkpoint(102)])
      expect(live()).toMatchObject({ block: does === "silent" ? block(HELD) : "", rest: expect.stringMatching(/^What is two plus two\?/) })
      await turn([...next, assistant("Some text"), user("Thanks")])
      expect(live()).toMatchObject({ block: "", rest: expect.stringMatching(/^Thanks/) })
    })
  }

  it("is no live request in a session's first turn either", async () => {
    await stop([user("Write the essay")], "silent")
    await turn([user("Write the essay"), user("What is two plus two?")])
    expect(requests.at(-1)!.conversation_state?.length ?? 0).toBe(0)
    expect(live().block).toContain("<message>\nWrite the essay\n</message>")
    expect(live().rest).toStartWith("What is two plus two?")
    expect(seedText(requests.at(-1)!.action.user_message_action).match(/Write the essay/g)).toHaveLength(1)
  })

  it("stays live when the user sends the same text again", async () => {
    await turn([user("Hello")])
    await stop([...HELLO, user("Write the essay")], "silent")
    await turn([...HELLO, user("Write the essay"), again(user("Write the essay"))])
    expect(live().block).toContain("<message>\nWrite the essay\n</message>")
    expect(live().rest).toStartWith("Write the essay")
  })

  it("is sent as before when the host sends it again by itself", async () => {
    await turn([user("Hello")])
    await stop([...HELLO, user("Write the essay")], "silent")
    await turn([...HELLO, user("Write the essay")])
    expect(live()).toMatchObject({ block: "", rest: expect.stringMatching(/^Write the essay/) })
  })

  it("waits for the user's next message over a wake", async () => {
    const note = user('<background-result kind="shell" id="sh_1" state="completed" command="make">\nBUILD-OK\n</background-result>')
    for (const does of ["silent", "text"] as const) {
      const partial = does === "text" ? [assistant("Some text")] : []
      const start = requests.length
      const base = [...HELLO, ...(does === "text" ? [user("Turn two"), assistant("Some text")] : [])]
      await turn(does === "text" ? base.slice(0, -1) : [user("Hello")])
      await stop([...base, user(`Write the ${does} essay`)], does)
      await turn([...base, user(`Write the ${does} essay`), ...partial, note])
      expect(live().block).toBe("")
      expect(live().rest).toContain("BUILD-OK")
      expect(live().rest).not.toContain(`Write the ${does} essay`)
      await turn([...base, user(`Write the ${does} essay`), ...partial, note, assistant("Some text"), user("What is two plus two?")])
      expect(live().block).toContain(`<message>\nWrite the ${does} essay\n</message>`)
      expect(requests.length - start).toBe(4)
      sessionManager.dispose()
      resetTurnStateForTests()
      resetConversationBindingsForTests()
      resetCheckpointsForTests()
    }
  })

  it("is listed with the one stopped after it, and a failed Run of the next message is told again", async () => {
    await turn([user("Hello")])
    await stop([...HELLO, user("Write the essay")], "text")
    const two = [...HELLO, user("Write the essay"), assistant("Some text"), user("Write a poem")]
    await stop(two, "silent")
    expect(live().block).toContain("Write the essay")
    runs[3] = "fail"
    await turn([...two, user("What is two plus two?")]).catch(() => undefined)
    // What a restart or an older build reads back is the user's own text.
    expect(peekLostRequest(SESSION)).toMatchObject({ text: "What is two plus two?" })
    expect(serializeLostRequest(SESSION)).not.toContain("stopped")
    await turn([...two, user("What is two plus two?")])
    expect(live().block).toContain("<message>\nWrite the essay\n</message>\n<message>\nWrite a poem\n</message>")
    expect(live().rest).toStartWith("What is two plus two?")
  })

  it("is marked in the history a lost Run is rebuilt from", async () => {
    await turn([user("Hello")])
    await stop([...HELLO, user("Write the essay")], "silent")
    runs[2] = "tool"
    fs.writeFileSync(path.join(root, "notes.txt"), "NOTES\n")
    const asked = [...HELLO, user("Write the essay"), user("Read the notes")]
    const call = await turn(asked)
    expect(live().block).toContain("Write the essay")
    await turn([...asked,
      { role: "assistant", content: [{ type: "tool-call", toolCallId: call!.toolCallId, toolName: call!.toolName, input: JSON.parse(call!.input) }] },
      { role: "tool", content: [{ type: "tool-result", toolCallId: call!.toolCallId, toolName: call!.toolName, output: { type: "text", value: "NOTES" } }] }])
    expect(requests.at(-1)!.conversation_state?.length ?? 0).toBe(0)
    const seed = seedText(requests.at(-1)!.action.user_message_action)
    expect(seed.match(/Write the essay/g)).toHaveLength(1)
    expect(seed).toMatch(/<stopped_request>[^]*Write the essay[^]*<\/stopped_request>[^]*Read the notes[^]*NOTES/)
  })

  it.each([["silent", "The location reloaded"], ["fail", "The location reloaded"], ["silent", "The server restarted"], ["fail", "The server restarted"]] as const)("never counts OpenCode's note of a reloaded folder or a restart as the user's (%s, %s)", async (does, starts) => {
    const reloaded = user(`${starts} while you were working. ${starts === "The location reloaded" ? "The user did not stop the turn or reject the tool use. " : ""}Continue from where you left off without repeating completed work.`)
    fs.writeFileSync(path.join(root, "notes.txt"), "NOTES\n")
    await turn([user("Hello")])
    runs[1] = "held"
    const call = await turn([...HELLO, user("Read the notes")])
    sessionManager.dispose()
    const step = toolStep(call)
    Object.assign(step[1]!.content[0]!, { providerOptions: { cursor: { opencodeToolResult: {
      callID: call!.toolCallId, status: "error", failure: { type: "tool.interrupted", text: "The location shut down" } } } } })
    const open = [...HELLO, user("Read the notes"), ...step, reloaded]
    if (does === "silent") {
      await stop(open, "silent")
      expect(seedText(requests.at(-1)!.action.user_message_action).split(starts)).toHaveLength(2)
      await turn([...open, NOTE])
      expect(live().rest).toContain("BUILD-OK")
      expect(live().rest).not.toContain(starts)
    } else {
      runs[2] = "fail"
      await turn([...open, user("What is two plus two?")]).catch(() => undefined)
      expect(peekLostRequest(SESSION)?.text).toEndWith("What is two plus two?")
      expect(serializeLostRequest(SESSION)).not.toContain(starts)
    }
    await turn([...open, user("What is two plus two?")])
    expect(live().rest).toContain("What is two plus two?")
    expect(live().block + live().rest).not.toContain(starts)
  })

  it("is left out once the user took the message back", async () => {
    await turn([user("Hello")])
    await stop([...HELLO, user("Write the essay")], "text")
    await turn([...HELLO, user("What is two plus two?")])
    expect(live()).toMatchObject({ block: "", rest: expect.stringMatching(/^What is two plus two\?/) })
  })

  it("covers a turn stopped while the host waits to send it again", async () => {
    await turn([user("Hello")])
    runs[1] = "fail"
    await turn([...HELLO, user("Write the essay")]).catch(() => undefined)
    await interrupt()
    await turn([...HELLO, user("Write the essay"), user("What is two plus two?")])
    expect(live().block).toContain("<message>\nWrite the essay\n</message>")
    expect(live().rest).toStartWith("What is two plus two?")
  })

  it("brings its image along, names another file as missing and leaves out a plugin's reminder", async () => {
    const asked = user("What is this?", { type: "file", mediaType: "image/png", filename: "shot.png", data: PNG },
      { type: "file", mediaType: "application/pdf", filename: "report.pdf", data: PDF })
    await turn([user("Hello")])
    await stop([...HELLO, { role: "user", content: [...asked.content as Part[], { type: "text", text: "<system-reminder>\nBe brief.\n</system-reminder>" }] }], "text")
    await turn([...HELLO, asked, assistant("Some text"), user("What is two plus two?")])
    expect(live().block).toContain("What is this?\n\n[Attached image: shot.png]\n[Attached, but not included here: report.pdf]\n</message>")
    expect(live().block).not.toContain("Be brief")
    expect(requests.at(-1)!.action.user_message_action!.user_message.selected_context?.selected_images).toHaveLength(1)
  })

  it("covers it for a separately loaded copy too, whichever copy hears of the Stop first", async () => {
    const globals = globalThis as unknown as Record<symbol, unknown>
    const listeners = globals[Symbol.for("cursor-opencode-provider.host-interrupt-listeners")] as Set<unknown>
    const handoffs = globals[Symbol.for("cursor-opencode-provider.run-handoff-listeners.v1")] as Map<string, unknown>
    const own = [...listeners]
    const ownHandoffs = new Set(handoffs.keys())
    await import(`../src/language-model.js?copy=${crypto.randomUUID()}`)
    const others = [...listeners].filter((listener) => !own.includes(listener))
    expect(others).toHaveLength(1)
    listeners.clear()
    for (const listener of [...others, ...own]) listeners.add(listener)
    try {
      await turn([user("Hello")])
      runs[1] = "failtext"
      await turn([...HELLO, user("Write the essay")]).catch(() => undefined)
      await interrupt()
      await turn([...HELLO, user("Write the essay"), assistant("Some text"), user("What is two plus two?")])
      expect(live().block).toContain("<message>\nWrite the essay\n</message>")
    } finally {
      for (const listener of others) listeners.delete(listener)
      for (const id of [...handoffs.keys()]) if (!ownHandoffs.has(id)) handoffs.delete(id)
    }
  })

  it.each(["silent", "text"] as const)("is a new request when sent again after an undo, also beside a note (%s)", async (does) => {
    await turn([user("Hello")])
    await stop([...HELLO, user("Write the essay")], does)
    await turn([...HELLO, NOTE, again(user("Write the essay"))])
    expect(live().block).toBe("")
    expect(live().rest).toMatch(/BUILD-OK[^]*Write the essay/)
  })

  it("is a new request when sent again after an undo with another message behind it", async () => {
    await turn([user("Hello")])
    await stop([...HELLO, user("Write a poem"), user("Write the essay")], "silent")
    await turn([...HELLO, user("Write a poem"), again(user("Write the essay")), user("Make it short")])
    expect(live().block).toContain("<message>\nWrite a poem\n</message>\n</stopped_request>")
    expect(live().rest).toMatch(/^Write the essay\s+Make it short/)
  })

  it("is still not live after an undo of a later message", async () => {
    await turn([user("Hello")])
    await stop([...HELLO, user("Write a poem")], "silent")
    await turn([...HELLO, user("Write a poem"), user("What is two plus two?")])
    await turn([...HELLO, user("Write a poem"), user("What is three plus three?")])
    expect(live().rest).toStartWith("What is three plus three?")
  })

  it("is known behind a steer the model had answered", async () => {
    await turn([user("Hello")])
    recordEarlySteer({ sessionID: SESSION, inboxID: "msg_Use port 8080", injectionId: "port", run: "earlier-run", text: "Use port 8080", delivered: true, checkpointed: true, answered: true })
    const steer = user("Use port 8080")
    await stop([...HELLO, steer, user("Write the essay")], "silent")
    expect(live().rest).not.toContain("Use port 8080")
    await turn([...HELLO, steer, user("Write the essay"), user("What is two plus two?")])
    expect(live().rest).toStartWith("What is two plus two?")
    expect(live().block).toContain("<message>\nWrite the essay\n</message>")
  })

  it("is known by itself when only the message queued behind it is undone, or it comes behind a note", async () => {
    await turn([user("Hello")])
    await stop([...HELLO, user("Write a poem"), user("Write the essay")], "silent")
    await turn([...HELLO, user("Write a poem"), user("Make it short")])
    expect(live().block).toContain("<message>\nWrite a poem\n</message>\n</stopped_request>")
    expect(live().rest).toStartWith("Make it short")
    const after = [...HELLO, user("Write a poem"), user("Make it short"), assistant("Some text"), NOTE, again(user("Write the essay"))]
    await stop(after, "silent")
    await turn(after)
    expect(live().block).toBe("")
    expect(live().rest).toMatch(/BUILD-OK[^]*Write the essay/)
  })

  it("is told again when a later turn went back to a checkpoint without it", async () => {
    modelId = "claude-opus-5-5"
    await turn([user("Hello")])
    await stop([...HELLO, user("Write the essay")], "text")
    const after = [...HELLO, user("Write the essay"), assistant("Some text"), user("Sensitive task")]
    runs[2] = "switch"
    let said = ""
    await turn(after, undefined, (text) => { said += text })
    expect(said).toContain("**Stopped:**")
    const next = [...after, assistant(said), user("What did I ask before?")]
    ending = "echo"
    await stop(next, "silent")
    expect(live().block).toContain("<message>\nWrite the essay\n</message>")
    await turn([...next, user("And now?")])
    expect(live().block).toContain("<message>\nWrite the essay\n</message>")
  })

  it("is told with the one before it when Cursor saved neither, and behind a word about it when Cursor saved that one", async () => {
    await turn([user("Hello")])
    ending = "checkpoint"
    await stop([...HELLO, user("Write a poem")], "silent")
    ending = "eof"
    const two = [...HELLO, user("Write a poem"), user("Write the essay")]
    await stop(two, "silent")
    await turn([...two, user("What is two plus two?")])
    expect(live().block).toStartWith(`<stopped_request>\n${HELD}\nThe user sent this message earlier and then stopped you.`)
    expect(live().block).toContain("<message>\nWrite the essay\n</message>")
    expect(live().block).not.toContain("Write a poem")
    expect(live().block.match(/stopped_request>/g)).toHaveLength(2)
  })

  it("is not told again after a rollback to a checkpoint that holds it, but one told in the turn rolled back is", async () => {
    modelId = "claude-opus-5-5"
    await turn([user("Hello")])
    await stop([...HELLO, user("Write the essay")], "text")
    const told = [...HELLO, user("Write the essay"), assistant("Some text"), user("What is two plus two?")]
    await turn(told)
    const poem = [...told, assistant("Some text"), user("Write a poem")]
    await stop(poem, "text")
    runs[4] = "switch"
    let said = ""
    const after = [...poem, assistant("Some text"), user("Sensitive task")]
    await turn(after, undefined, (text) => { said += text })
    await turn([...after, assistant(said), user("What is three plus three?")])
    expect(live().block).toContain("<message>\nWrite a poem\n</message>\n</stopped_request>")
    expect(live().block).not.toContain("essay")
  })

  it("is told again after a turn without a checkpoint was taken back", async () => {
    modelId = "claude-opus-5-5"
    await stop([user("Write the essay")], "silent")
    runs[1] = "switch"
    let said = ""
    await turn([user("Write the essay"), user("Sensitive task")], undefined, (text) => { said += text })
    await turn([user("Write the essay"), user("Sensitive task"), assistant(said), user("What did I ask?")])
    expect(requests.at(-1)!.conversation_state?.length ?? 0).toBe(0)
    expect(seedText(requests.at(-1)!.action.user_message_action).match(/<message>\nWrite the essay\n<\/message>/g)).toHaveLength(1)
    expect(live().rest).toStartWith("What did I ask?")
  })

  it("is told again after a Run rebuilt from the host's history was taken back", async () => {
    modelId = "claude-opus-5-5"
    await turn([user("Hello")])
    await stop([...HELLO, user("Write the essay")], "silent")
    runs[2] = "cut"
    runs[3] = "switch"
    const sensitive = [...HELLO, user("Write the essay"), user("Sensitive task")]
    let said = ""
    await turn(sensitive, undefined, (text) => { said += text })
    expect(seedText(requests.at(-1)!.action.user_message_action)).toContain("Write the essay")
    await turn([...sensitive, assistant(said), user("What did I ask?")])
    expect(requests.at(-1)!.conversation_state?.length).toBeGreaterThan(0)
    expect(live().block).toContain("<message>\nWrite the essay\n</message>")
  })

  it("is told again after a turn was taken back whose Run was rebuilt twice", async () => {
    modelId = "claude-opus-5-5"
    await turn([user("Hello")])
    await stop([...HELLO, user("Write the essay")], "text")
    runs.push("cut", "cut", "switch")
    let said = ""
    const sensitive = [...HELLO, user("Write the essay"), assistant("Some text"), user("Sensitive task")]
    await turn(sensitive, undefined, (text) => { said += text })
    expect(requests).toHaveLength(5)
    await turn([...sensitive, assistant(said), user("What did I ask?")])
    expect(live().block).toContain("<message>\nWrite the essay\n</message>")
  })

  it("is not told again after a rebuilt turn was taken back to a checkpoint that holds it", async () => {
    modelId = "claude-opus-5-5"
    ending = "checkpoint"
    await turn([user("Hello")])
    await stop([...HELLO, user("Write the essay")], "silent")
    runs.push("cut", "switch")
    let said = ""
    const sensitive = [...HELLO, user("Write the essay"), user("Sensitive task")]
    await turn(sensitive, undefined, (text) => { said += text })
    expect(requests).toHaveLength(4)
    await turn([...sensitive, assistant(said), user("What did I ask?")])
    expect(startsFrom()).toEqual([...checkpoint(102)])
    expect(live().block).not.toContain("<message>")
  })

  it("brings the failed request its turn carried", async () => {
    await turn([user("Hello")])
    runs[1] = "failtext"
    await turn([...HELLO, user("Write a poem")]).catch(() => undefined)
    const after = [...HELLO, user("Write a poem"), assistant("Some text")]
    await stop([...after, user("Make it short")], "silent")
    expect(live().rest).toMatch(/^Write a poem\s+Make it short/)
    await turn([...after, user("Make it short"), user("What is two plus two?")])
    expect(live().block).toContain("<message>\nWrite a poem\n</message>\n<message>\nMake it short\n</message>")
  })

  it.each(["same text", "file"] as const)("is known by itself when the message undone behind it says the same, or it is only a file (%s)", async (what) => {
    const file: Message = { role: "user", content: [{ type: "file", mediaType: "application/pdf", filename: "report.pdf", data: PDF }] }
    const first = what === "file" ? file : user("Run the migration")
    await turn([user("Hello")])
    await stop([...HELLO, first, again(user("Run the migration"))], "silent")
    await turn([...HELLO, first, user("What is two plus two?")])
    expect(live().block).toContain(what === "file" ? "report.pdf" : "Run the migration")
    expect(live().rest).toStartWith("What is two plus two?")
  })

  it("covers a message sent as a follow-up Run because the first one ended without it", async () => {
    fs.writeFileSync(path.join(root, "notes.txt"), "NOTES\n")
    await turn([user("Hello")])
    runs[1] = "held"
    runs[2] = "silent"
    leavesSteers = true
    const asked = [...HELLO, user("Read the notes")]
    const call = await turn(asked)
    const step: LanguageModelV3Prompt = [...asked,
      { role: "assistant", content: [{ type: "tool-call", toolCallId: call!.toolCallId, toolName: call!.toolName, input: JSON.parse(call!.input) }] },
      { role: "tool", content: [{ type: "tool-result", toolCallId: call!.toolCallId, toolName: call!.toolName, output: { type: "text", value: "NOTES" } }] },
      user("Also delete temp files")]
    const running = turn(step).catch(() => undefined)
    await waitUntil(() => requests.length === 3)
    expect(live().rest).toStartWith("Also delete temp files")
    await interrupt()
    await running
    expect(isStoppedMessage(SESSION, hosted(user("Read the notes")).id)).toBe(false)
    await turn([...step, user("What is two plus two?")])
    expect(live().block).toContain("<message>\nAlso delete temp files\n</message>")
    expect(live().rest).not.toContain("Also delete temp files")
  })

  it("covers a failed request that a wake carried", async () => {
    await turn([user("Hello")])
    runs[1] = "failtext"
    await turn([...HELLO, user("Write the essay")]).catch(() => undefined)
    const woken = [...HELLO, user("Write the essay"), assistant("Some text"), NOTE]
    await stop(woken, "silent")
    expect(live().rest).toContain("Write the essay")
    await turn([...woken, user("What did I ask?")])
    expect(live().block).toContain("<message>\nWrite the essay\n</message>")
    expect(live().rest).not.toContain("Write the essay")
  })

  it("covers the whole turn when its lost Run was rebuilt with a message sent meanwhile", async () => {
    fs.writeFileSync(path.join(root, "notes.txt"), "NOTES\n")
    await turn([user("Hello")])
    runs[1] = "tool"
    const asked = [...HELLO, user("Read the notes")]
    const call = await turn(asked)
    await waitUntil(() => !sessionManager.findOpenByOpenCodeSessionId(SESSION))
    const step = [...asked, ...toolStep(call), user("Also delete temp files")]
    await stop(step, "silent")
    await turn([...step, user("What is two plus two?")])
    expect(seedText(requests.at(-1)!.action.user_message_action)).toMatch(/<message>\nRead the notes\n<\/message>[^]*NOTES/)
    expect(live().block).toContain("<message>\nAlso delete temp files\n</message>")
    expect(live().rest).toStartWith("What is two plus two?")
  })

  it("doesn't cover an earlier turn that failed by itself, also when its results are sent again as history", async () => {
    fs.writeFileSync(path.join(root, "notes.txt"), "NOTES\n")
    await turn([user("Hello")])
    runs[1] = "tool"
    const step = [...HELLO, user("Read the notes")]
    step.push(...toolStep(await turn(step)))
    await waitUntil(() => !sessionManager.findOpenByOpenCodeSessionId(SESSION))
    runs[2] = "failtext"
    await turn(step).catch(() => undefined)
    const next = [...step, assistant("Some text"), user("Write the essay")]
    await stop(next, "text")
    await turn([...next, assistant("Some text"), user("What is two plus two?")])
    const seed = seedText(requests.at(-1)!.action.user_message_action)
    expect(seed).toContain("<message>\nWrite the essay\n</message>")
    expect(seed).toContain("Read the notes")
    expect(seed).not.toContain("<message>\nRead the notes")
  })

  it("covers a message a Run took before it was lost and rebuilt", async () => {
    fs.writeFileSync(path.join(root, "notes.txt"), "NOTES\n")
    await turn([user("Hello")])
    runs[1] = "held"
    readsAgain = true
    const asked = [...HELLO, user("Read the notes")]
    const step = [...asked, ...toolStep(await turn(asked)), user("Also delete temp files")]
    const again = [...step, ...toolStep(await turn(step))]
    await waitUntil(() => !sessionManager.findOpenByOpenCodeSessionId(SESSION))
    await stop(again, "silent")
    await turn([...again, user("What is two plus two?")])
    const seed = seedText(requests.at(-1)!.action.user_message_action)
    expect(seed).toContain("<message>\nRead the notes\n</message>")
    expect(seed).toContain("<message>\nAlso delete temp files\n</message>")
  })

  it("is a new request when sent again after a compaction", async () => {
    await turn([user("Hello")])
    await stop([...HELLO, user("continue")], "text")
    await turn([...HELLO, user("continue"), assistant("Some text")], COMPACTION)
    await turn([SUMMARIZED, again(user("continue"))])
    expect(live()).toMatchObject({ block: "", rest: expect.stringMatching(/^continue/) })
    await stop([...HELLO, user("Write the essay")], "silent")
    await turn([user("<conversation-checkpoint>\nHistory.\n</conversation-checkpoint>"), again(user("Write the essay")), user("Make it short")])
    expect(live().block).toBe("")
    expect(live().rest).toMatch(/Write the essay\s+Make it short/)
  })

  it("is found again after the turn whose end retires the answered steer in front of it", async () => {
    await turn([user("Hello")])
    recordEarlySteer({ sessionID: SESSION, inboxID: "msg_Use port 8080", injectionId: "port", run: "earlier-run", text: "Use port 8080", delivered: true, checkpointed: true, answered: true })
    const asked = [...HELLO, user("Use port 8080"), user("Write the essay")]
    await stop(asked, "text")
    const woken = [...asked, assistant("Some text"), NOTE]
    await turn(woken)
    expect(earlySteerRecords(SESSION)).toEqual([])
    await turn([...woken, assistant("Some text"), user("What is two plus two?")])
    expect(live().block).toContain("<message>\nWrite the essay\n</message>")
  })

  it("is only the turn that began before the Stop", () => {
    const prompt = [user("Write the essay")]
    setHostMessageId(prompt[0]!, "msg_essay")
    const stopped = () => stoppedLiveMessages(SESSION, prompt, 0, { alone: true }).size
    noteTurnMessages(SESSION, prompt, { at: 10, checkpoint: undefined, goesOn: false })
    stopTurnMessages(SESSION, 10)
    stopTurnMessages(SESSION, 20, 10)
    expect(stopped()).toBe(0)
    stopTurnMessages(SESSION, 11)
    expect(stopped()).toBe(1)
  })

  it("does not come back through a compaction, whose import marks it", async () => {
    await stop([user("Refactor everything")], "silent")
    await turn([user("Refactor everything")], COMPACTION)
    expect(seedText(requests[1]!.action.user_message_action)).toMatch(/<stopped_request>[^]*Refactor everything[^]*<\/stopped_request>/)
    await turn([SUMMARIZED])
    expect(live().rest).not.toContain("Refactor everything")
  })

  it("covers a message the stopped Run took while it worked", async () => {
    fs.writeFileSync(path.join(root, "notes.txt"), "NOTES\n")
    await turn([user("Hello")])
    runs[1] = "held"
    const asked = [...HELLO, user("Read the notes")]
    const call = await turn(asked)
    const step: LanguageModelV3Prompt = [...asked,
      { role: "assistant", content: [{ type: "tool-call", toolCallId: call!.toolCallId, toolName: call!.toolName, input: JSON.parse(call!.input) }] },
      { role: "tool", content: [{ type: "tool-result", toolCallId: call!.toolCallId, toolName: call!.toolName, output: { type: "text", value: "NOTES" } }] },
      user("Also delete temp files")]
    const running = turn(step).catch(() => undefined)
    await waitUntil(() => !!earlySteerRecords(SESSION)[0]?.delivered)
    await interrupt()
    await running
    await turn([...step, user("What is two plus two?")])
    expect(live().block).toContain("<message>\nAlso delete temp files\n</message>")
    expect(live().rest).not.toContain("Also delete temp files")
    expect(seedText(requests.at(-1)!.action.user_message_action)).toMatch(/<stopped_request>[^]*Read the notes[^]*<\/stopped_request>[^]*NOTES/)
  })

  it("does not make a wake that needs no answer open a Run", async () => {
    trackNativeShellNotice({ sessionKey: SESSION, shellId: 5, command: "echo", hostShellId: "shl_5" })
    markShellCompletionSeen(SESSION, 5)
    await turn([user("Hello")])
    await stop([...HELLO, user("Write the essay")], "silent")
    await turn([...HELLO, user("Write the essay"), user('<background-result kind="shell" id="shl_5" state="completed" command="echo">\nhi\n</background-result>')])
    expect(requests).toHaveLength(2)
    const step = await holdNotes([...HELLO, user("Write the essay"), user("Read the notes")])
    await interrupt()
    await settleRunSavesForTests()
    await turn([...step, user('<background-result kind="shell" id="shl_5" state="completed" command="echo">\nhi\n</background-result>')])
    expect(requests).toHaveLength(3)
    // A tool step nobody stopped still goes on.
    runs[3] = "tool"
    const other: LanguageModelV3Prompt = [...HELLO, user("What is two plus two?")]
    other.push(...toolStep(await turn(other)))
    await waitUntil(() => !sessionManager.findOpenByOpenCodeSessionId(SESSION))
    await turn([...other, user('<background-result kind="shell" id="shl_5" state="completed" command="echo">\nhi\n</background-result>')])
    expect(requests).toHaveLength(5)
  })

  describe.each(["silent", "text", "tool"] as const)("with a report behind it that needs no Run (stopped: %s)", (does) => {
    const [essay, next, answered] = [user("Write the essay"), user("What is two plus two?"), assistant("Some text")]
    const stopped = async (): Promise<LanguageModelV3Prompt> => {
      await turn([user("Hello")])
      if (does !== "tool") {
        await stop([...HELLO, essay], does)
        return [...HELLO, essay, ...(does === "text" ? [answered] : [])]
      }
      const step = await holdNotes([...HELLO, essay])
      await interrupt()
      await settleRunSavesForTests()
      return step
    }
    const ASKS = user("Your previous response had no visible output. Continue and produce a visible response.")
    notes.add(ASKS)
    const report = (id: string) => user(`<background-result kind="shell" id="${id}" state="completed" command="make">\n${id}-OK\n</background-result>`)
    const seen = (shellId: number) => {
      trackNativeShellNotice({ sessionKey: SESSION, shellId, command: "make", hostShellId: `shl_${shellId}` })
      markShellCompletionSeen(SESSION, shellId)
      return report(`shl_${shellId}`)
    }
    /** Its shell was ended by the session's own command, so it goes along with the next message. */
    const waiting = () => {
      const shell = { sessionKey: SESSION, hostShellId: "shl_kept", command: "make" }
      const view = registerNativeBackgroundedShell({ ...shell, outputFile: path.join(root, "shl_kept"), workingDirectory: root, terminalsRoot: root })!
      trackNativeShellNotice({ ...shell, shellId: view.shellId, view })
      beginShellKillCall("kill", SESSION, "kill 4242")
      recordNativeShellExit("shl_kept", "exited", undefined)
      endShellKillCall("kill")
      return report("shl_kept")
    }
    /** The step needs no Run, so OpenCode asks for text. What the host lists after that. */
    const wake = async (prompt: LanguageModelV3Prompt): Promise<LanguageModelV3Prompt> => {
      const [before, latest] = [requests.length, isTurnStopped(SESSION)]
      await turn(prompt)
      expect(requests).toHaveLength(before)
      expect(isTurnStopped(SESSION)).toBe(latest)
      await turn([...prompt, ASKS])
      expect(requests).toHaveLength(before + 1)
      expect(live()).toMatchObject({ block: "", rest: expect.stringMatching(/^Your previous response had no visible output/) })
      return [...prompt, ASKS, answered]
    }
    const times = (text: string) => live().rest.split(text).length - 1
    const told = () => live().block.match(/<message>[^]*<\/message>/)?.[0]

    it.each(["seen", "waiting"] as const)("is told once and not live, and the report arrives once unless the model has seen it (%s)", async (kind) => {
      const woken = await wake([...await stopped(), kind === "seen" ? seen(5) : waiting()])
      expect(times("-OK")).toBe(kind === "seen" ? 0 : 1)
      await turn([...woken, next])
      expect(told()).toBe("<message>\nWrite the essay\n</message>")
      expect(live().rest).toStartWith("What is two plus two?")
      expect(times("-OK")).toBe(0)
      await turn([...woken, next, answered, user("Thanks")])
      expect(live()).toMatchObject({ block: "", rest: expect.stringMatching(/^Thanks/) })
    })

    it("is told with the one stopped after that", async () => {
      const woken = [...await wake([...await stopped(), seen(5)]), user("Write a poem")]
      await stop(woken, "silent")
      expect(told()).toBe("<message>\nWrite the essay\n</message>")
      const again = await wake([...woken, seen(7)])
      await turn([...again, next])
      expect(told()).toBe("<message>\nWrite the essay\n</message>\n<message>\nWrite a poem\n</message>")
      expect(live().rest).toStartWith("What is two plus two?")
      await turn([...again, next, answered, user("Thanks")])
      expect(live()).toMatchObject({ block: "", rest: expect.stringMatching(/^Thanks/) })
    })
  })

  it("is not a mid-turn message Cursor had answered, when a report that needs no Run comes while the stopped Run ends", async () => {
    const [port, essay] = [user("Use port 8080"), user("Write the essay")]
    await turn([user("Hello")])
    recordEarlySteer({ sessionID: SESSION, inboxID: "msg_Use port 8080", injectionId: "port", run: "earlier-run", text: "Use port 8080", delivered: true, checkpointed: true, answered: true })
    trackNativeShellNotice({ sessionKey: SESSION, shellId: 5, command: "make", hostShellId: "sh_1" })
    markShellCompletionSeen(SESSION, 5)
    slowEnd = 100
    runs[1] = "silent"
    const running = turn([...HELLO, port, essay]).catch(() => undefined)
    await waitUntil(() => requests.length === 2 && !!sessionManager.findOpenByOpenCodeSessionId(SESSION))
    await Bun.sleep(2)
    void notifyHostInterrupt(SESSION, "user", Date.now())
    await Bun.sleep(2)
    await turn([...HELLO, port, essay, NOTE])
    await running
    expect(requests).toHaveLength(2)
    await interrupt()
    await turn([...HELLO, port, essay, NOTE, user("What is two plus two?")])
    expect(live().block.match(/<message>[^]*<\/message>/)?.[0]).toBe("<message>\nWrite the essay\n</message>")
  })

  it("is told to a side question with its text only when Cursor lacks it, and still to the next message", async () => {
    await turn([user("Hello")])
    await stop([...HELLO, user("Write the essay")], "text")
    await settleRunSavesForTests()
    const after = [...HELLO, user("Write the essay"), assistant("Some text")]
    await turn([...after, user("btw what did I just ask?")], BTW)
    expect(live().block).toContain("<message>\nWrite the essay\n</message>")
    await turn([...after, user("What is two plus two?")])
    expect(live().block).toContain("<message>\nWrite the essay\n</message>")
    ending = "checkpoint"
    const next = [...after, user("What is two plus two?"), assistant("Some text")]
    await stop([...next, user("Write a poem")], "silent")
    await settleRunSavesForTests()
    await turn([...next, user("Write a poem"), user("btw what is 2+2?")], BTW)
    expect(live()).toMatchObject({ block: block(HELD), rest: expect.stringMatching(/^btw what is 2\+2\?/) })
    await turn([...next, user("Write a poem"), user("What is three plus three?")])
    expect(live()).toMatchObject({ block: block(HELD), rest: expect.stringMatching(/^What is three plus three\?/) })
  })

  it.each([
    ["a picture", { role: "user", content: [{ type: "file", mediaType: "image/png", filename: "shot.png", data: PNG }] }, /^(?!\s*\.)/],
    ["a typed dot", user("."), /^\.(\s|$)/],
  ] as Array<[string, Message, RegExp]>)("is told with its text before a message that is only %s, without a stand-in for that one's", async (_, next, rest) => {
    await turn([user("Hello")])
    await stop([...HELLO, user("Write the essay")], "silent")
    await turn([...HELLO, user("Write the essay"), next])
    expect(live()).toMatchObject({ block: expect.stringContaining("<message>\nWrite the essay\n</message>"), rest: expect.stringMatching(rest) })
  })

  it("keeps its image for the message that tells of it, also when it has no text", async () => {
    const file: Part = { type: "file", mediaType: "image/png", filename: "shot.png", data: PNG }
    const asked: Message = { role: "user", content: [file] }
    const images = () => requests.at(-1)!.action.user_message_action!.user_message.selected_context?.selected_images?.length ?? 0
    await turn([user("Hello")])
    await stop([...HELLO, { role: "user", content: [file, { type: "text", text: "<system-reminder>\nBe brief.\n</system-reminder>" }] }], "text")
    await turn([...HELLO, asked, assistant("Some text"), NOTE])
    expect(images()).toBe(0)
    await turn([...HELLO, asked, assistant("Some text"), NOTE, assistant("Some text"), user("What is two plus two?")])
    expect(live().block).toContain("[Attached image: shot.png]")
    expect(images()).toBe(1)
  })

  it("keeps its image over a wake before any checkpoint too", async () => {
    const asked = user("What is this?", { type: "file", mediaType: "image/png", filename: "shot.png", data: PNG })
    const images = () => requests.at(-1)!.action.user_message_action!.user_message.selected_context?.selected_images?.length ?? 0
    await stop([asked], "silent")
    await turn([asked, NOTE])
    expect(images()).toBe(0)
    await turn([asked, NOTE, assistant("Some text"), user("What is two plus two?")])
    expect(live().block).toContain("[Attached image: shot.png]")
    expect(images()).toBe(1)
  })

  it("does not send its document along with the next message", async () => {
    const asked: Message = user("Read this", { type: "file", mediaType: "application/pdf", filename: "report.pdf", data: PDF })
    await turn([user("Hello")])
    await stop([...HELLO, asked], "silent")
    await turn([...HELLO, asked, user("What is two plus two?")])
    expect(live().block).toContain("[Attached, but not included here: report.pdf]")
    const documents = requests.map((request) => request.action.user_message_action!.user_message.selected_context?.selected_documents?.length ?? 0)
    expect(documents).toEqual([0, 1, 0])
  })

  it("is told of in the retry wait too when it is only a file", async () => {
    const asked: Message = { role: "user", content: [{ type: "file", mediaType: "application/pdf", filename: "report.pdf", data: PDF }] }
    await turn([user("Hello")])
    runs[1] = "fail"
    await turn([...HELLO, asked]).catch(() => undefined)
    await interrupt()
    await turn([...HELLO, asked, user("What is two plus two?")])
    expect(live().block).toContain("[Attached, but not included here: report.pdf]")
  })

  it("is no longer stopped once it went out live", async () => {
    await turn([user("Hello")])
    await stop([...HELLO, user("Write the essay")], "silent")
    runs[2] = "fail"
    await turn([...HELLO, user("Write the essay")]).catch(() => undefined)
    await turn([...HELLO, user("Write the essay"), user("Make it short")])
    expect(live()).toMatchObject({ block: "", rest: expect.stringMatching(/^Write the essay\s+Make it short/) })
  })

  it("goes out as before when the host sends no ids, or doesn't say which messages the user sent", async () => {
    withoutIds = true
    await turn([user("Hello")])
    await stop([...HELLO, user("Write the essay")], "silent")
    await turn([...HELLO, user("Write the essay"), user("Make it short")])
    expect(live()).toMatchObject({ block: "", rest: expect.stringMatching(/^Write the essay\s+Make it short/) })
    withoutIds = false
    const moved = user("The working directory has changed.")
    notes.add(moved)
    const after = [...HELLO, user("Write the essay"), user("Make it short"), assistant("Some text"), moved]
    await stop([...after, user("Write a poem")], "silent")
    await turn([...after, user("Write a poem"), user("What is two plus two?")])
    expect(live().block).toContain("<message>\nWrite a poem\n</message>\n</stopped_request>")
    expect(live().block).not.toContain("directory")
    expect(live().rest).toMatch(/^The working directory has changed\.\s+What is two plus two\?/)
  })

  it("waits over a turn with only a message of OpenCode's own", async () => {
    const moved = user("The working directory has changed.")
    notes.add(moved)
    await turn([user("Hello")])
    await stop([...HELLO, user("Write the essay")], "silent")
    await turn([...HELLO, user("Write the essay"), moved])
    expect(live()).toMatchObject({ block: "", rest: expect.stringMatching(/^The working directory has changed/) })
    await turn([...HELLO, user("Write the essay"), moved, assistant("Some text"), user("What is two plus two?")])
    expect(live().block).toContain("<message>\nWrite the essay\n</message>")
  })

  it("is told with a message whose id the host's list doesn't tell", async () => {
    await turn([user("Hello")])
    await stop([...HELLO, user("Write the essay")], "silent")
    const file: Message = { role: "user", content: [{ type: "file", mediaType: "image/png", filename: "shot.png", data: PNG }] }
    // OpenCode puts a line of text in place of a file the model can't take.
    replaced = user("ERROR: Cannot read shot.png")
    await turn([...HELLO, user("Write the essay"), file])
    expect(live().block).toContain("<message>\nWrite the essay\n</message>")
    expect(live().rest).toStartWith("ERROR: Cannot read shot.png")
  })

  it("is told once with the failed request a retried turn carried", async () => {
    await turn([user("Hello")])
    runs[1] = "failtext"
    await turn([...HELLO, user("Write a poem")]).catch(() => undefined)
    const after = [...HELLO, user("Write a poem"), assistant("Some text"), user("Make it short")]
    runs[2] = "fail"
    await turn(after).catch(() => undefined)
    await stop(after, "silent")
    expect(live().rest).toMatch(/^Write a poem\s+Make it short/)
    await turn([...after, user("What is two plus two?")])
    expect(live().block).toEndWith("Work you had begun is not listed here and may have left changes.\n"
      + "<message>\nWrite a poem\n</message>\n<message>\nMake it short\n</message>\n</stopped_request>\n\n")
    expect(live().rest).not.toMatch(/poem|short/)
  })

  it("does not come back through a compaction from behind a message with only a file", async () => {
    const file: Message = { role: "user", content: [{ type: "file", mediaType: "image/png", filename: "shot.png", data: PNG }] }
    await stop([file, user("Refactor everything")], "silent")
    await turn([file, user("Refactor everything")], COMPACTION)
    expect(seedText(requests[1]!.action.user_message_action)).toMatch(/<stopped_request>[^]*Refactor everything[^]*<\/stopped_request>/)
    await turn([SUMMARIZED])
    expect(live().rest).not.toContain("Refactor everything")
  })

  it("is not carried out by a wake after a compaction, nor is the summarized task", async () => {
    await turn([user("Hello")])
    await turn(HELLO, COMPACTION)
    const after = [SUMMARIZED, user("Write the essay", { type: "file", mediaType: "image/png", filename: "shot.png", data: PNG })]
    await stop(after, "silent")
    const images = () => requests.at(-1)!.action.user_message_action!.user_message.selected_context?.selected_images?.length ?? 0
    await turn([...after, NOTE])
    expect(live()).toMatchObject({ block: "", rest: expect.stringMatching(/BUILD-OK/) })
    expect(live().rest).not.toMatch(/Continue the task|essay/)
    expect(images()).toBe(0)
    await turn([...after, NOTE, assistant("Some text"), user("What is two plus two?")])
    expect(live().block).toContain("<message>\nWrite the essay\n\n[Attached image: shot.png]\n</message>")
    expect(images()).toBe(1)
  })

  const holdNotes = async (prompt: LanguageModelV3Prompt) => {
    fs.writeFileSync(path.join(root, "notes.txt"), "NOTES\n")
    runs[requests.length] = "held"
    return [...prompt, ...toolStep(await turn(prompt))]
  }

  it("is not continued by a wake after a Stop during a tool, also when that wake is stopped or fails", async () => {
    await turn([user("Hello")])
    const step = await holdNotes([...HELLO, user("Read the notes")])
    await interrupt()
    await settleRunSavesForTests()
    const woken = [...step, NOTE]
    for (const how of ["silent", "fail", "answer"] as const) {
      if (how === "silent") await stop(woken, how)
      else { runs[requests.length] = how; await turn(woken).catch(() => undefined) }
      expect(live().block).toBe("")
      expect(seedText(requests.at(-1)!.action.user_message_action)).not.toContain("Continue the interrupted turn")
    }
    await turn([...woken, assistant("Some text"), user("What did I ask?")])
    expect(live().block).toContain("<message>\nRead the notes\n</message>")
  })

  it("is not continued by a wake either when it was stopped right after a compaction in the middle of it", async () => {
    await turn([user("Hello")])
    await turn(HELLO, COMPACTION)
    await stop([SUMMARIZED], "silent")
    expect(live().rest).toStartWith("Continue the task")
    for (const how of ["fail", "answer"] as const) {
      runs[requests.length] = how
      await turn([SUMMARIZED, NOTE]).catch(() => undefined)
      expect(live().rest).toContain("BUILD-OK")
      expect(live().rest).not.toContain("Continue the task")
    }
  })

  it("does not keep a summarized task from going on, by the host itself or once the user sent another message", async () => {
    await turn([user("Hello")])
    await turn(HELLO, COMPACTION)
    await stop([SUMMARIZED], "silent")
    await turn([SUMMARIZED])
    expect(live().rest).toStartWith("Continue the task")
    const next = [SUMMARIZED, assistant("Some text"), user("What is two plus two?")]
    await turn(next)
    await turn([...next, assistant("Some text")], COMPACTION)
    await turn([SUMMARIZED, NOTE])
    expect(live().rest).toContain("Continue the task")
  })

  it("is not continued by a wake when the provider had gone on with it by itself", async () => {
    await turn([user("Hello")])
    runs[1] = "progress"
    runs[2] = "held"
    fs.writeFileSync(path.join(root, "notes.txt"), "NOTES\n")
    const asked = [...HELLO, user("Fix the bug")]
    const step = [...asked, ...toolStep(await turn(asked))]
    expect(requests).toHaveLength(3)
    await interrupt()
    await settleRunSavesForTests()
    await turn([...step, NOTE])
    expect(live().rest).not.toContain("Continue the interrupted turn")
    expect(live().rest).toContain("BUILD-OK")
  })

  it("leaves a wake's own tool step alone", async () => {
    await turn([user("Hello")])
    await stop([...HELLO, user("Write the essay")], "silent")
    const step = await holdNotes([...HELLO, user("Write the essay"), NOTE])
    const open = requests.length
    sessionManager.dispose()
    await turn([...step, NOTE])
    expect(requests.length).toBe(open + 1)
    expect(live().rest).toStartWith("Continue the interrupted turn")
  })

  it("keeps the id of a message that came with a tool's results", async () => {
    await turn([user("Hello")])
    const step = await holdNotes([...HELLO, user("Read the notes")])
    const running = turn([...step, user("Also delete temp files")]).catch(() => undefined)
    await waitUntil(() => earlySteerRecords(SESSION).length > 0)
    expect(earlySteerRecords(SESSION)[0]!.inboxID).toBe("msg_Also delete temp files")
    await interrupt()
    await running
  })

  it.each(["eof", "ended"] as const)("covers a message the host lists only after the Stop, once the user sent another (%s)", async (how) => {
    await turn([user("Hello")])
    await stopWithWaiting([...HELLO, user("Write the essay")], user("Also delete temp files"), "silent", how)
    await turn([...HELLO, user("Write the essay"), user("Also delete temp files"), user("What is two plus two?")])
    expect(live().block).toContain("<message>\nWrite the essay\n</message>\n<message>\nAlso delete temp files\n</message>")
    expect(live().rest).toStartWith("What is two plus two?")
    expect(live().rest).not.toContain("Also delete")
  })

  it.each(["eof", "ended", "checkpoint"] as const)("covers one that Cursor took only while it ended the stopped Run (%s)", async (how) => {
    takesLate = true
    await turn([user("Hello")])
    await stopWithWaiting([...HELLO, user("Write the essay")], user("Also delete temp files"), "text", how)
    await turn([...HELLO, user("Write the essay"), assistant("Some text"), user("Also delete temp files"), user("What is two plus two?")])
    const seed = seedText(requests.at(-1)!.action.user_message_action)
    expect(seed.replace(/<stopped_request>[^]*?<\/stopped_request>/g, "")).not.toContain("Also delete")
    if (how !== "checkpoint") expect(seed.match(/<message>\nAlso delete temp files\n<\/message>/g)).toHaveLength(1)
    expect(live().rest).toStartWith("What is two plus two?")
  })

  // OpenCode's TUI stops with `resume`: what waited is delivered at once.
  describe.each(["eof", "ended"] as const)("leaves a waiting message alone that the host delivers after the Stop (%s)", (how) => {
    const picture = user("Use this picture", { type: "file", mediaType: "image/png", filename: "shot.png", data: PNG })
    it.each([["alone", [], ""], ["before a report", [NOTE], "BUILD-OK"], ["before another one", [picture], "Use this picture"]] as const)("%s", async (_, behind, text) => {
      for (const does of ["silent", "text"] as const) {
        const start = requests.length
        await turn([user("Hello")])
        noteSentMessage(SESSION, hosted(picture).id)
        await stopWithWaiting([...HELLO, user("Write the essay")], user("Also in French"), does, how)
        const partial = does === "text" ? [assistant("Some text")] : []
        const next = [...HELLO, user("Write the essay"), ...partial, user("Also in French"), ...behind]
        runs[start + 2] = "fail"
        await turn(next).catch(() => undefined)
        await turn(next)
        for (const index of [start + 2, start + 3]) {
          expect(live(index).block).toContain("<message>\nWrite the essay\n</message>\n</stopped_request>")
          expect(live(index).rest).toMatch(new RegExp(`^Also in French[^]*${text}`))
        }
        sessionManager.dispose()
        resetTurnStateForTests()
        resetConversationBindingsForTests()
        resetCheckpointsForTests()
      }
    })
  })

  it("is a new request when sent again after an undo of a mid-turn message Cursor had answered", async () => {
    await turn([user("Hello")])
    recordEarlySteer({ sessionID: SESSION, inboxID: "msg_Use port 8080", injectionId: "port", run: "earlier-run", text: "Use port 8080", delivered: true, checkpointed: true, answered: true })
    await turn([...HELLO, again(user("Use port 8080"))])
    expect(requests).toHaveLength(2)
    expect(live().rest).toStartWith("Use port 8080")
  })

  it.each(["alone", "with another"])("is a new request when the words of a stopped mid-turn message are sent again (%s)", async (how) => {
    await turn([user("Hello")])
    const does = how === "alone" ? "silent" : "text"
    await stopWithWaiting([...HELLO, user("Write the essay")], user("Also in French"), does, "ended")
    await turn([...HELLO, user("Write the essay"), ...(does === "text" ? [assistant("Some text")] : []), user("Also in French"),
      again(user("Also in French")), ...(how === "alone" ? [] : [user("Make it short")])])
    expect(live().rest).toMatch(how === "alone" ? /^Also in French/ : /^Also in French\s+Make it short/)
    expect(live().rest).not.toContain("Write the essay")
  })

  it("is not brought by a wake whose prompt doesn't list it", async () => {
    await turn([user("Hello")])
    await stopWithWaiting([...HELLO, user("Write the essay")], user("Also in French"), "text")
    const woken = [...HELLO, user("Write the essay"), assistant("Some text"), NOTE]
    await turn(woken)
    await turn([...woken, assistant("Some text"), user("Also in French"), user("What did I ask?")])
    expect(live().block).toContain("Also in French")
  })

  it("is marked in a later history when Cursor had saved it as a message sent mid-turn", async () => {
    await turn([user("Hello")])
    savesSteers = true
    const step = [...await holdNotes([...HELLO, user("Read the notes")]), user("Also delete temp files")]
    const running = turn(step).catch(() => undefined)
    await waitUntil(() => !!earlySteerRecords(SESSION)[0]?.checkpointed)
    await interrupt()
    await running
    await turn([...step, user("What is two plus two?")])
    const seed = seedText(requests.at(-1)!.action.user_message_action)
    expect(seed.match(/<message>\nAlso delete temp files\n<\/message>/g)).toHaveLength(1)
    expect(live().rest).toStartWith("What is two plus two?")
  })

  it("is the request, not the reply that let another model answer it", async () => {
    modelId = "claude-opus-5-5"
    await turn([user("Hello")])
    runs[1] = "switch"
    let said = ""
    await turn([...HELLO, user("Sensitive task")], undefined, (text) => { said += text })
    // The provider had ended that turn already.
    await interrupt()
    const after = [...HELLO, user("Sensitive task"), assistant(said), user("continue with opus 4.8")]
    await stop(after, "silent")
    expect(live()).toMatchObject({ block: "", rest: expect.stringMatching(/^Sensitive task/) })
    await turn([...after, user("What is two plus two?")])
    expect(live().block).toContain("<message>\nSensitive task\n</message>\n</stopped_request>")
    expect(live().rest).toStartWith("What is two plus two?")
    expect(live().rest).not.toContain("continue with")
  })

  it("is told on its own beside the request another model was to answer", async () => {
    modelId = "claude-opus-5-5"
    await turn([user("Hello")])
    ending = "checkpoint"
    await stop([...HELLO, user("Write a poem")], "silent")
    ending = "eof"
    runs[2] = "switch"
    let said = ""
    await turn([...HELLO, user("Write a poem"), user("Sensitive task")], undefined, (text) => { said += text })
    const after = [...HELLO, user("Write a poem"), user("Sensitive task"), assistant(said), user("continue with opus 4.8")]
    await stop(after, "silent")
    await turn([...after, user("What is two plus two?")])
    expect(live().block).toContain("<message>\nSensitive task\n</message>\n</stopped_request>")
    // Cursor's checkpoint holds this one.
    expect(live().block).not.toContain("poem")
  })

  it("names a document the host no longer lists", async () => {
    await turn([user("Hello")])
    await stop([...HELLO, user("Read this", { type: "file", mediaType: "application/pdf", filename: "report.pdf", data: PDF })], "text")
    await turn([...HELLO, user("Read this"), assistant("Some text"), user("What is two plus two?")])
    expect(live().block).toContain("<message>\nRead this\n\n[Attached, but not included here: report.pdf]\n</message>")
  })

  it("is told to a side question right after the Stop, also one in the same words", async () => {
    await turn([user("Hello")])
    runs[1] = "silent"
    const running = turn([...HELLO, user("Write the essay")]).catch(() => undefined)
    await waitUntil(() => requests.length === 2 && !!sessionManager.findOpenByOpenCodeSessionId(SESSION))
    await interrupt()
    const question = again(user("Write the essay"))
    notes.add(question)
    await turn([...HELLO, user("Write the essay"), question], BTW)
    const seed = seedText(requests.at(-1)!.action.user_message_action)
    expect(seed).toMatch(/<message>\nWrite the essay\n<\/message>\n<\/stopped_request>[^]*Write the essay/)
    expect(seed.match(/Write the essay/g)).toHaveLength(2)
    await running
  })

  it("is one also when the Stop comes while its Run is set up", async () => {
    await turn([user("Hello")])
    const running = turn([...HELLO, user("Write the essay")]).catch(() => undefined)
    await notifyHostInterrupt(SESSION, "user", Date.now() + 1)
    await running
    expect(requests).toHaveLength(1)
    await turn([...HELLO, user("Write the essay"), user("What is two plus two?")])
    expect(live().block).toContain("<message>\nWrite the essay\n</message>")
    expect(live().rest).toStartWith("What is two plus two?")
  })

  it("limit: is told once more after a compaction whose summary the host doesn't keep, though Cursor holds it", async () => {
    const next = [...HELLO, user("Write the essay"), assistant("Some text"), user("What is two plus two?"), assistant("Some text")]
    await turn([user("Hello")])
    ending = "checkpoint"
    await stop(next.slice(0, 3), "text")
    await turn(next.slice(0, 5))
    expect(live().block).toBe("")
    await turn(next, COMPACTION)
    await turn([...next, user("Thanks")])
    expect(live().block).toContain("<message>\nWrite the essay\n</message>")
    await turn([...next, user("Thanks"), assistant("Some text"), user("Bye")])
    expect(live().block).toBe("")
  })

  it("limit: is also a request that had only failed when the Stop comes while the next one is set up", async () => {
    await turn([user("Hello")])
    runs[1] = "fail"
    await turn([...HELLO, user("Write a poem")]).catch(() => undefined)
    await Bun.sleep(2)
    const running = turn([...HELLO, user("Write a poem"), user("Write the essay")]).catch(() => undefined)
    await notifyHostInterrupt(SESSION, "user", Date.now() + 1)
    await running
    expect(requests).toHaveLength(2)
    await turn([...HELLO, user("Write a poem"), user("Write the essay"), user("What is two plus two?")])
    expect(live().block).toContain("<message>\nWrite a poem\n</message>\n<message>\nWrite the essay\n</message>")
    expect(live().rest).toStartWith("What is two plus two?")
  })

  it("covers a message sent with a tool's results that Cursor had not taken yet", async () => {
    await turn([user("Hello")])
    const step = [...await holdNotes([...HELLO, user("Read the notes")]), user("Also delete temp files")]
    ignoresSteers = true
    const running = turn(step).catch(() => undefined)
    await waitUntil(() => injected === 1)
    await interrupt()
    await running
    await turn([...step, user("What is two plus two?")])
    expect(live().block).toContain("<message>\nAlso delete temp files\n</message>")
    expect(live().rest).toStartWith("What is two plus two?")
  })

  it("is one as soon as the host stops reading, before it reports the Stop", async () => {
    await turn([user("Hello")])
    runs[1] = "text"
    await turn([...HELLO, user("Write the essay")], undefined, () => "stop")
    await settleRunSavesForTests()
    await turn([...HELLO, user("Write the essay"), assistant("Some text"), user("What is two plus two?")])
    expect(live().block).toContain("<message>\nWrite the essay\n</message>")
  })

  it("leaves out a reminder the host still lists with it", async () => {
    const asked: Message = { role: "user", content: [{ type: "text", text: "Write the essay" }, { type: "text", text: "<system-reminder>\nBe brief.\n</system-reminder>" }] }
    await turn([user("Hello")])
    await stop([...HELLO, asked], "silent")
    await turn([...HELLO, asked, user("What is two plus two?")])
    expect(live().block).toContain("<message>\nWrite the essay\n</message>")
  })

  it("is not continued by a wake once its lost Run was rebuilt, but goes on when the host itself continues it", async () => {
    fs.writeFileSync(path.join(root, "notes.txt"), "NOTES\n")
    await turn([user("Hello")])
    runs[1] = "tool"
    const step = [...HELLO, user("Read the notes")]
    step.push(...toolStep(await turn(step)))
    await waitUntil(() => !sessionManager.findOpenByOpenCodeSessionId(SESSION))
    await stop(step, "silent")
    await turn([...step, NOTE])
    expect(live().rest).not.toContain("Continue the interrupted turn")
    await turn(step)
    expect(live().rest).toStartWith("Continue the interrupted turn")
  })

  it("is not one Cursor had answered when the Stop came", async () => {
    await turn([user("Hello")])
    await interrupt()
    await settleRunSavesForTests()
    resetCheckpointsForTests()
    await turn([...HELLO, user("What is two plus two?")])
    expect(seedText(requests.at(-1)!.action.user_message_action)).toContain("Hello")
    expect(seedText(requests.at(-1)!.action.user_message_action)).not.toContain("<stopped_request>")
  })

  // T3's Resume: the host sends the session on as it is.
  describe("goes on when the user resumes it", () => {
    const seed = () => seedText(requests.at(-1)!.action.user_message_action)
    const essay = user("Write the essay"), partial = assistant("Some text")
    const NOTE2 = user('<background-result kind="shell" id="sh_2" state="completed" command="test">\nTESTS-OK\n</background-result>')
    /** Whether the Run gets the request, or starts from a checkpoint of a Run that knew it. Each is numbered by its Run, plus a multiple of 50. */
    const known = (index = requests.length - 1): boolean => {
      const { conversation_state: state, action } = requests[index]!
      return /Write the essay/.test(live(index).rest + seedText(action.user_message_action)) || (!!state?.length && known(state[2]! % 50 - 1))
    }

    it.each([["eof", false], ["eof", true], ["checkpoint", false], ["checkpoint", true]] as const)("after a Stop during a tool (%s, with a report: %p)", async (how, reported) => {
      ending = how
      await turn([user("Hello")])
      const step = await holdNotes([...HELLO, user("Read the notes")])
      await interrupt()
      await settleRunSavesForTests()
      forgetStoppedMessages(SESSION)
      const resumed = [...step, ...(reported ? [NOTE] : [])]
      await turn(resumed)
      expect(live().rest).toStartWith("Continue the interrupted turn")
      expect(seed()).toContain("Read the notes")
      expect(seed()).not.toContain("<stopped_request>")
      if (reported) expect(seed() + live().rest).toContain("BUILD-OK")
      const next = [...resumed, partial, user("What is two plus two?")]
      runs[requests.length] = "tool"
      next.push(...toolStep(await turn(next)))
      expect(live().block).toBe("")
      await waitUntil(() => !sessionManager.findOpenByOpenCodeSessionId(SESSION))
      await turn(next)
      expect(seed()).toContain("Read the notes")
      expect(seed()).not.toContain("<stopped_request>")
    })

    it("with a report waiting, and is stopped again", async () => {
      await turn([user("Hello")])
      await stop([...HELLO, essay], "silent")
      forgetStoppedMessages(SESSION)
      await stop([...HELLO, essay, NOTE], "silent")
      expect(live()).toMatchObject({ block: "", rest: expect.stringMatching(/^Write the essay\s+<[^]*BUILD-OK/) })
      await turn([...HELLO, essay, user("What is two plus two?")])
      expect(live().block.match(/<message>/g)).toHaveLength(1)
      expect(live().block).toContain("<message>\nWrite the essay\n</message>")
    })

    it("right after a compaction in the middle of it, with a report waiting", async () => {
      await turn([user("Hello")])
      await turn(HELLO, COMPACTION)
      await stop([SUMMARIZED], "silent")
      forgetStoppedMessages(SESSION)
      await turn([SUMMARIZED, NOTE])
      expect(live().rest).toContain("Continue the task")
    })

    it("also when the Stop is heard of only afterwards", async () => {
      await turn([user("Hello")])
      runs[1] = "silent"
      const running = turn([...HELLO, essay]).catch(() => undefined)
      await waitUntil(() => requests.length === 2 && !!sessionManager.findOpenByOpenCodeSessionId(SESSION))
      await Bun.sleep(2)
      const stoppedAt = Date.now()
      await Bun.sleep(2)
      forgetStoppedMessages(SESSION)
      await notifyHostInterrupt(SESSION, "user", stoppedAt)
      await running
      expect(isStoppedMessage(SESSION, hosted(essay).id)).toBe(false)
      await turn([...HELLO, essay, NOTE])
      expect(live()).toMatchObject({ block: "", rest: expect.stringMatching(/^Write the essay/) })
    })

    it("after a later message was undone, with a report waiting", async () => {
      await turn([user("Hello")])
      await stop([...HELLO, essay], "silent")
      noteSentMessage(SESSION, "msg_undone")
      forgetStoppedMessages(SESSION)
      await turn([...HELLO, essay, NOTE])
      expect(live()).toMatchObject({ block: "", rest: expect.stringMatching(/^Write the essay\s+<[^]*BUILD-OK/) })
    })

    it("after a report's turn failed, with the report only once", async () => {
      await turn([user("Hello")])
      await stop([...HELLO, essay], "silent")
      runs[requests.length] = "fail"
      await turn([...HELLO, essay, NOTE]).catch(() => undefined)
      forgetStoppedMessages(SESSION)
      await turn([...HELLO, essay, NOTE])
      expect(live()).toMatchObject({ block: "", rest: expect.stringMatching(/^Write the essay\s+<[^]*BUILD-OK/) })
      expect(live().rest.match(/BUILD-OK/g)).toHaveLength(1)
    })

    it.each(["silent", "text"] as const)("and is not brought back by the message after a compaction that was stopped (%s)", async (does) => {
      await turn([user("Hello")])
      const asked = [...HELLO, essay, ...(does === "text" ? [partial] : [])]
      await stop([...HELLO, essay], does)
      forgetStoppedMessages(SESSION)
      holdsSummary = true
      const at = requests.length
      const compaction = turn(asked, COMPACTION).catch(() => "stopped")
      await waitUntil(() => requests.length > at)
      await interrupt()
      expect(await compaction).toBe("stopped")
      holdsSummary = false
      await settleRunSavesForTests()
      await turn([...asked, user("What is two plus two?")])
      // The host lists it as unanswered only before any text.
      expect(live()).toMatchObject({ block: "", rest: expect.stringMatching(does === "text" ? /^What is two/ : /^Write the essay\s+What is two/) })
    })

    it("limit: is lost when a report's turn left it out and was stopped too", async () => {
      await turn([user("Hello")])
      await stop([...HELLO, essay], "silent")
      ending = "checkpoint"
      await stop([...HELLO, essay, NOTE], "text")
      forgetStoppedMessages(SESSION)
      const resumed = [...HELLO, essay, NOTE, partial]
      runs[requests.length] = "fail"
      await turn(resumed).catch(() => undefined)
      expect(known()).toBe(false)
      await turn(resumed)
      expect(known()).toBe(false)
      await turn([...resumed, partial, user("What is two plus two?")])
      expect(known()).toBe(false)
    })

    it("limit: is lost when a report's turn that left it out still runs, which then ends as usual", async () => {
      await turn([user("Hello")])
      await stop([...HELLO, essay], "silent")
      runs[requests.length] = "gated"
      answer = undefined
      const wake = turn([...HELLO, essay, NOTE])
      await waitUntil(() => !!answer)
      forgetStoppedMessages(SESSION)
      answer!()
      await wake
      const resumed = [...HELLO, essay, NOTE, partial]
      await stop(resumed, "silent")
      expect([...requests.at(-1)!.conversation_state!]).toEqual([...checkpoint(3)])
      expect(known()).toBe(false)
      await turn([...resumed, user("What is two plus two?")])
      expect(live().block).toBe("")
      expect(known()).toBe(false)
    })

    it("limit: is lost when an earlier report's turn left it out and was answered", async () => {
      await turn([user("Hello")])
      await stop([...HELLO, essay], "silent")
      await turn([...HELLO, essay, NOTE])
      const later = [...HELLO, essay, NOTE, partial, NOTE2]
      await stop(later, "silent")
      forgetStoppedMessages(SESSION)
      await turn(later)
      expect(live()).toMatchObject({ block: "", rest: expect.stringMatching(/^<[^]*TESTS-OK/) })
      expect(known()).toBe(false)
    })

    it("limit: is stopped unseen while a report's turn runs, once the user has resumed", async () => {
      await turn([user("Hello")])
      await stop([...HELLO, essay], "silent")
      runs[requests.length] = "silent"
      const wake = turn([...HELLO, essay, NOTE]).catch(() => undefined)
      await waitUntil(() => requests.length === 3 && !!sessionManager.findOpenByOpenCodeSessionId(SESSION))
      forgetStoppedMessages(SESSION)
      await interrupt()
      await wake
      await turn([...HELLO, essay, NOTE, user("What is two plus two?")])
      expect(live()).toMatchObject({ block: "", rest: expect.stringMatching(/^Write the essay/) })
    })
  })

  describe("when Cursor saved it before any answer", () => {
    const essay = user("Write the essay"), sum = user("What is two plus two?")
    const stopEarly = async (base: LanguageModelV3Prompt = HELLO) => {
      ending = "checkpoint"
      await turn([user("Hello")])
      await stop([...base, essay], "silent")
      ending = "eof"
    }
    const told = (rest: RegExp, text = HELD) => expect(live()).toMatchObject({ block: block(text), rest: expect.stringMatching(rest) })
    const notTold = () => expect(live().block + seedText(requests.at(-1)!.action.user_message_action)).not.toContain("<stopped_request>")

    it.each([
      ["a shell's report", '<background-result kind="shell" id="sh_9" state="completed" command="make">\nBUILD-OK\n</background-result>'],
      ["a subagent's report", '<background-result kind="subagent" sessionID="ses_child" state="completed" description="Look">\nBUILD-OK\n</background-result>'],
      ["another note of the host's", "The working directory has changed. BUILD-OK"],
    ])("tells %s to leave it, and the next message only when that Run saved nothing", async (_, text) => {
      const note = user(text)
      if (!text.startsWith("<")) notes.add(note)
      trackNativeShellNotice({ sessionKey: SESSION, shellId: 9, command: "make", hostShellId: "sh_9" })
      await stopEarly()
      await settleRunSavesForTests()
      const woken = [...HELLO, essay, note]
      runs[2] = "fail"
      await turn(woken).catch(() => undefined)
      told(/BUILD-OK/, HELD_NOTICE)
      await turn(woken)
      told(/BUILD-OK/, HELD_NOTICE)
      expect(live().rest).not.toContain("Write the essay")
      await turn([...woken, assistant("Some text"), sum])
      expect(startsFrom()).toEqual([...checkpoint(4)])
      notTold()
    })

    it("is named to the next message when the report's Run failed", async () => {
      await stopEarly()
      runs[2] = "fail"
      await turn([...HELLO, essay, NOTE]).catch(() => undefined)
      await turn([...HELLO, essay, NOTE, sum])
      told(/What is two plus two\?/)
    })

    const shot: Message = { role: "user", content: [{ type: "file", mediaType: "image/png", filename: "shot.png", data: PNG }] }
    const report: Message = { role: "user", content: [{ type: "file", mediaType: "application/pdf", filename: "report.pdf", data: PDF }] }
    const earlier = user('<background-result kind="shell" id="sh_2" state="completed" command="test">\nTESTS-OK\n</background-result>')
    it.each([
      ["a message that failed", sum, "failtext", true],
      ["a picture that failed", shot, "failtext", true],
      ["a message sent before the Stop and delivered after it, that failed", sum, "waited", true],
      ["a message stopped too", sum, "stop", false],
      ["a message undone", sum, "undone", false],
      ["a message the safety filter took back", sum, "switch", false],
      ["a picture the safety filter took back", shot, "switch", true],
      ["a document that failed", report, "failtext", false],
      ["an earlier report that failed", earlier, "failtext", true],
    ] as const)("is named to a report in the same words whatever goes along with it (%s)", async (_, between, does, goesAlong) => {
      if (does === "switch") modelId = "claude-opus-5-5"
      if (does === "waited") noteSentMessage(SESSION, hosted(between).id)
      await stopEarly()
      const asked = [...HELLO, essay, between]
      let said = ""
      if (does === "stop") await stop(asked, "text")
      else {
        runs[2] = does === "switch" ? "switch" : "failtext"
        await turn(asked, undefined, (text) => { said += text }).catch(() => undefined)
      }
      await turn([...(does === "undone" ? [...HELLO, essay] : [...asked, assistant(said || "Some text")]), NOTE])
      expect(startsFrom()).toEqual([...checkpoint(102)])
      told(/BUILD-OK/, HELD_NOTICE)
      const carried = between === shot
        ? requests.at(-1)!.action.user_message_action!.user_message.selected_context?.selected_images?.length === 1
        : /What is two plus two\?|TESTS-OK/.test(live().rest)
      expect(carried).toBe(goesAlong)
    })

    it("is named to a report in the same words when its own picture goes along again", async () => {
      ending = "checkpoint"
      const asked = user("What is this?", { type: "file", mediaType: "image/png", filename: "shot.png", data: PNG })
      await turn([user("Hello")])
      await stop([...HELLO, asked], "silent")
      await turn([...HELLO, asked, NOTE])
      told(/BUILD-OK/, HELD_NOTICE)
      expect(requests.at(-1)!.action.user_message_action!.user_message.selected_context?.selected_images).toHaveLength(1)
    })

    describe("with a picture, of which Cursor has a copy saved", () => {
      const asked: LanguageModelV3Prompt = [...HELLO, user("What is this?", { type: "file", mediaType: "image/png", filename: "shot.png", data: PNG })]
      /** Stops the turn while the host still saves the picture, or after that, once the host has got the text if there is any. */
      const stopAt = async (does: "copies" | "copiestext" | "generates", when: "saving" | "saved"): Promise<LanguageModelV3Prompt> => {
        toolNames = ["read", "cursor_image_save"]
        ending = "checkpoint"
        await turn([user("Hello")])
        runs[1] = does
        const saves = await turn(asked)
        expect(saves).toMatchObject({ toolName: "cursor_image_save" })
        const [call, result] = toolStep(saves)
        const listed = [...asked, call!, when === "saved" ? result! : interrupted(result!)]
        const running = when === "saved" ? turn(listed).catch(() => undefined) : undefined
        if (running) await waitUntil(() => {
          const run = sessionManager.findOpenByOpenCodeSessionId(SESSION)
          return !!run && sessionManager.isActivelyPumping(run) && (does !== "copiestext" || got.includes("text-delta"))
        })
        await interrupt()
        await running
        await settleRunSavesForTests()
        return listed
      }

      it.each([
        ["saving", sum, HELD], ["saving", user("ok"), HELD], ["saving", NOTE, HELD_NOTICE],
        ["saved", sum, HELD], ["saved", user("ok"), HELD], ["saved", NOTE, HELD_NOTICE],
      ] as Array<["saving" | "saved", Message, string]>)("is one while nothing but the copy had gone out (%s, then %j)", async (when, next, text) => {
        await turn([...await stopAt("copies", when), next])
        expect(requests).toHaveLength(3)
        expect(startsFrom()).toEqual([...checkpoint(102)])
        told(new RegExp(`^${(next.content[0] as { text: string }).text.slice(0, 15).replace(/[?.]/g, "\\$&")}`), text)
      })

      it("is none once a word of an answer had gone out after the copy", async () => {
        await turn([...await stopAt("copiestext", "saved"), assistant("Some text"), sum])
        expect(startsFrom()).toEqual([...checkpoint(102)])
        notTold()
      })

      it("is none when the picture saved is one the model generated", async () => {
        await turn([...await stopAt("generates", "saving"), sum])
        expect(startsFrom()).toEqual([...checkpoint(102)])
        notTold()
      })

      // The next Run starts from the checkpoint only behind a step the host keeps, such as this save.
      it.each(["the request", "a message sent mid-turn"] as const)("is none when a tool call had gone out after %s, before the Run was lost and rebuilt", async (what) => {
        fs.writeFileSync(path.join(root, "notes.txt"), "NOTES\n")
        toolNames = ["read", "cursor_image_save"]
        ending = "checkpoint"
        await turn([user("Hello")])
        const listed = [...asked]
        readsAgain = what !== "the request"
        runs[1] = readsAgain ? "silent" : "tool"
        const reading = turn(asked)
        if (readsAgain) {
          await waitUntil(() => requests.length === 2 && !!sessionManager.findOpenByOpenCodeSessionId(SESSION))
          const { id } = hosted(sum)
          noteSentMessage(SESSION, id)
          await waitUntil(() => announceHostSteer({ sessionID: SESSION, inboxID: id, text: "What is two plus two?" }) !== false)
        }
        listed.push(...toolStep(await reading), ...(readsAgain ? [sum] : []))
        await waitUntil(() => !sessionManager.findOpenByOpenCodeSessionId(SESSION))
        runs[2] = "copies"
        const saves = await turn(listed)
        expect(saves).toMatchObject({ toolName: "cursor_image_save" })
        expect(seedText(requests[2]!.action.user_message_action)).toContain("NOTES")
        await interrupt()
        await settleRunSavesForTests()
        const [call, result] = toolStep(saves)
        await turn([...listed, call!, interrupted(result!), user("ok")])
        expect(startsFrom()).toEqual([...checkpoint(103)])
        notTold()
      })

      it("is marked in the host's history for a side question", async () => {
        await turn([...await stopAt("copies", "saved"), user("btw what is 2+2?")], BTW)
        expect(requests.at(-1)!.conversation_state?.length ?? 0).toBe(0)
        expect(seedText(requests.at(-1)!.action.user_message_action)).toMatch(/<stopped_request>[^]*<message>\nWhat is this\?/)
      })
    })

    it("is one in a session's first turn too", async () => {
      ending = "checkpoint"
      await stop([essay], "silent")
      await turn([essay, sum])
      expect(startsFrom()).toEqual([...checkpoint(101)])
      told(/^What is two plus two\?/)
    })

    it("is still one when the conversation left memory meanwhile", async () => {
      ending = "checkpoint+ended"
      await turn([user("Hello")])
      await stop([...HELLO, essay], "silent")
      await settleRunSavesForTests()
      releaseIdleConversations((key, id) => sessionManager.lastConversationUse(key, id), Date.now() + IDLE_CONVERSATION_MS + 60_000)
      expect(isConversationReleased(root, SESSION)).toBe(true)
      expect(getCheckpoint(peekConversationId(SESSION))).toBeUndefined()
      await turn([...HELLO, essay, sum])
      expect(startsFrom()).toEqual([...checkpoint(102)])
      told(/^What is two plus two\?/)
    })

    it("is not what a stopped report's Run left unanswered", async () => {
      await stopEarly()
      ending = "checkpoint"
      await stop([...HELLO, essay, NOTE], "silent")
      told(/BUILD-OK/, HELD_NOTICE)
      await turn([...HELLO, essay, NOTE, sum])
      expect(startsFrom()).toEqual([...checkpoint(103)])
      notTold()
    })

    it("is named after an undo too, though the host no longer lists it", async () => {
      await stopEarly()
      await turn([...HELLO, sum])
      expect(startsFrom()).toEqual([...checkpoint(102)])
      told(/^What is two plus two\?/)
    })

    it("goes out once behind the note when the same text is sent again after an undo", async () => {
      await stopEarly()
      await turn([...HELLO, again(essay)])
      told(/^Write the essay/)
      expect(live().rest.match(/Write the essay/g)).toHaveLength(1)
    })

    it("goes through a compaction by the host's history, which marks it, and is not named afterwards", async () => {
      await stopEarly()
      await turn([...HELLO, essay], COMPACTION)
      expect(requests).toHaveLength(4)
      expect(seedText(requests[2]!.action.user_message_action)).toMatch(/<stopped_request>[^]*<message>\nWrite the essay\n<\/message>/)
      await turn([SUMMARIZED, sum])
      notTold()
      expect(live().rest).toContain("What is two plus two?")
    })

    it("is named before a message with only a picture or a file, without a stand-in for its text", async () => {
      for (const file of [{ type: "file", mediaType: "image/png", filename: "shot.png", data: PNG }, { type: "file", mediaType: "application/pdf", filename: "report.pdf", data: PDF }] as const) {
        const start = requests.length
        await stopEarly()
        await turn([...HELLO, essay, { role: "user", content: [file] }])
        expect(requests.length - start).toBe(3)
        expect(requests.at(-1)!.action.user_message_action!.user_message.text).toStartWith(block(HELD).trimEnd())
        expect(live().rest).not.toMatch(/^\s*\./)
        const context = requests.at(-1)!.action.user_message_action!.user_message.selected_context
        expect([...context?.selected_images ?? [], ...context?.selected_documents ?? []]).toHaveLength(1)
        sessionManager.dispose()
        await settleRunSavesForTests()
        resetTurnStateForTests()
        resetConversationBindingsForTests()
        resetCheckpointsForTests()
      }
    })

    it.each([".", ". ", " ."])("is named before a message that is only a dot, which stays (%p)", async (dot) => {
      await stopEarly()
      await turn([...HELLO, essay, user(dot)])
      told(/^\s?\.(\s|$)/)
    })

    it.each(["fails", "is stopped"] as const)("is named again when the next message %s before Cursor saved it", async (how) => {
      await stopEarly()
      const next = [...HELLO, essay, sum]
      if (how === "fails") {
        runs[2] = "fail"
        await turn(next).catch(() => undefined)
      } else await stop(next, "silent")
      told(/^What is two plus two\?/)
      await turn([...next, user("Thanks")])
      expect(live().block).toStartWith(`<stopped_request>\n${HELD}\n`)
      expect(live().block.match(/<message>[^]*?<\/message>/g) ?? []).toEqual(how === "fails" ? [] : ["<message>\nWhat is two plus two?\n</message>"])
      expect(live().rest).toContain("Thanks")
    })

    it("is named again when the next message's turn was taken back", async () => {
      modelId = "claude-opus-5-5"
      await stopEarly()
      runs[2] = "switch"
      let said = ""
      const sensitive = [...HELLO, essay, user("Sensitive task")]
      await turn(sensitive, undefined, (text) => { said += text })
      told(/^Sensitive task/)
      await turn([...sensitive, assistant(said), user("What did I ask?")])
      expect(startsFrom()).toEqual([...checkpoint(102)])
      told(/^What did I ask\?/)
    })

    it("is the next message when that one was saved and stopped too", async () => {
      await stopEarly()
      ending = "checkpoint"
      await stop([...HELLO, essay, sum], "silent")
      await turn([...HELLO, essay, sum, user("Thanks")])
      expect(startsFrom()).toEqual([...checkpoint(103)])
      told(/^Thanks/)
    })

    it("is only marked in the history a lost Run is rebuilt from", async () => {
      await stopEarly()
      runs[2] = "cut"
      await turn([...HELLO, essay, sum])
      expect(requests).toHaveLength(4)
      expect(requests[3]!.conversation_state?.length ?? 0).toBe(0)
      expect(live().block).toBe("")
      expect(seedText(requests[3]!.action.user_message_action).match(/<stopped_request>/g)).toHaveLength(1)
    })

    it.each([["text", ["text"]], ["a tool call", ["tool"]], ["reasoning", ["reasoning"]], ["nothing", []]] as Array<[string, SavedStep[]]>)("is one whatever Cursor saved of an answer the host never got (%s)", async (_, saved) => {
      savedSteps = saved
      await stopEarly()
      await settleRunSavesForTests()
      await turn([...HELLO, essay, user("ok")], BTW)
      told(/^ok/)
      await turn([...HELLO, essay, user("ok")])
      told(/^ok/)
    })

    it("goes through a compaction by the host's history too when Cursor saved some text the host never got", async () => {
      savedSteps = ["text"]
      await stopEarly()
      await turn([...HELLO, essay], COMPACTION)
      expect(requests).toHaveLength(4)
      expect(seedText(requests[2]!.action.user_message_action)).toMatch(/<stopped_request>[^]*<message>\nWrite the essay\n<\/message>/)
    })

    it.each([["thinks", "reasoning-delta"], ["blank", "text-delta"]] as const)("is one when the host got only reasoning or empty lines (%s)", async (does, part) => {
      ending = "checkpoint"
      await turn([user("Hello")])
      runs[1] = does
      const running = turn([...HELLO, essay]).catch(() => undefined)
      await waitUntil(() => got.includes(part))
      await interrupt()
      await running
      await turn([...HELLO, essay, sum])
      told(/^What is two plus two\?/)
    })

    it.each(["silent", "text"] as const)("is the same when the host stops reading before it reports the Stop (%s)", async (does) => {
      savedSteps = ["reasoning"]
      ending = "checkpoint"
      await turn([user("Hello")])
      runs[1] = does
      const running = turn([...HELLO, essay]).catch(() => undefined)
      await waitUntil(() => requests.length === 2 && !!sessionManager.findOpenByOpenCodeSessionId(SESSION) && (does === "silent" || got.includes("text-delta")))
      await stopReading!()
      await running
      await settleRunSavesForTests()
      await turn([...HELLO, essay, ...(does === "text" ? [assistant("Some text")] : []), sum])
      expect(startsFrom()).toEqual([...checkpoint(102)])
      expect(live().block).toBe(does === "silent" ? block(HELD) : "")
    })

    it.each(["text", "tool", "tool, saved before it", "text of its first try", "tool before it went on", "only an open edit row"] as const)("is none once the host had got some answer, though Cursor saved only reasoning (%s)", async (what) => {
      savedSteps = ["reasoning"]
      ending = what === "tool, saved before it" ? "eof" : "checkpoint"
      await turn([user("Hello")])
      const asked: LanguageModelV3Prompt = [...HELLO, essay]
      if (what === "text") await stop(asked, "text")
      else if (what === "text of its first try") {
        runs[1] = "savedfail"
        await turn(asked).catch(() => undefined)
        await stop(asked, "silent")
      } else if (what === "only an open edit row") {
        toolNames = ["read", "edit", "write"]
        runs[1] = "row"
        const running = turn(asked).catch(() => undefined)
        await waitUntil(() => got.includes("tool-input-start"))
        expect(got).not.toContain("tool-call")
        await interrupt()
        await running
      } else {
        fs.writeFileSync(path.join(root, "notes.txt"), "NOTES\n")
        const goesOn = what === "tool before it went on"
        runs[1] = ending === "eof" ? "heldlate" : goesOn ? "heldon" : "held"
        const [call, result] = toolStep(await turn(asked))
        asked.push(call!, goesOn ? result! : interrupted(result!))
        const running = goesOn ? turn(asked).catch(() => undefined) : undefined
        if (running) await waitUntil(() => toolResults > 0)
        await interrupt()
        await running
        await settleRunSavesForTests()
      }
      await turn([...asked, sum])
      expect(startsFrom()).toEqual([...checkpoint(what === "text of its first try" ? 103 : 102)])
      notTold()
    })

    it.each([["next message", sum, undefined], ["side question", user("btw what is 2+2?"), BTW], ["report", NOTE, undefined]] as const)("is none after a Stop during a tool (%s)", async (_, next, cursor) => {
      ending = "checkpoint"
      await turn([user("Hello")])
      const [call, result] = (await holdNotes([...HELLO, user("Read the notes")])).slice(-2)
      await interrupt()
      await settleRunSavesForTests()
      await turn([...HELLO, user("Read the notes"), call!, interrupted(result!), next], cursor)
      expect(requests).toHaveLength(3)
      expect(live()).toMatchObject({ block: "", rest: expect.stringContaining((next.content[0] as { text: string }).text) })
      const { conversation_state: state, action } = requests[2]!
      if (cursor) {
        // A side question behind a tool step gets the host's history, where the request is marked.
        expect(state?.length ?? 0).toBe(0)
        expect(seedText(action.user_message_action)).toMatch(/<stopped_request>[^]*<message>\nRead the notes\n<\/message>/)
        expect(seedText(action.user_message_action)).not.toContain(OPEN)
      } else {
        expect(startsFrom()).toEqual([...checkpoint(102)])
        notTold()
      }
    })

    it("is one also when the checkpoint came before the Stop", async () => {
      await turn([user("Hello")])
      runs[1] = "saved"
      const before = getCheckpoint(peekConversationId(SESSION))
      const running = turn([...HELLO, essay]).catch(() => undefined)
      await waitUntil(() => getCheckpoint(peekConversationId(SESSION)) !== before && !!sessionManager.findOpenByOpenCodeSessionId(SESSION))
      await interrupt()
      await running
      await turn([...HELLO, essay, sum])
      expect(startsFrom()).toEqual([...checkpoint(2)])
      told(/^What is two plus two\?/)
    })

    it("is an ordinary request again when the user resumes it", async () => {
      await stopEarly()
      forgetStoppedMessages(SESSION)
      await turn([...HELLO, essay])
      notTold()
      expect(live().rest).toStartWith("Write the essay")
    })

    it("is never one that failed by itself before any answer", async () => {
      await turn([user("Hello")])
      runs[1] = "savedquiet"
      await turn([...HELLO, essay]).catch(() => undefined)
      await turn([...HELLO, essay, sum])
      expect(startsFrom()).toEqual([...checkpoint(2)])
      notTold()
    })

    it("is never one that failed by itself, also when the next one is stopped", async () => {
      await turn([user("Hello")])
      runs[1] = "savedfail"
      await turn([...HELLO, essay]).catch(() => undefined)
      const failed = [...HELLO, essay, assistant("Some text")]
      await stop([...failed, sum], "silent")
      expect(startsFrom()).toEqual([...checkpoint(2)])
      notTold()
      await turn([...failed, sum, user("Thanks")])
      expect(startsFrom()).toEqual([...checkpoint(2)])
      expect(live().block).toContain("<message>\nWhat is two plus two?\n</message>")
      expect(live().block).not.toContain(OPEN)
    })

    it("is one when it was stopped on the host's second try, whose Run saved nothing new", async () => {
      await turn([user("Hello")])
      runs[1] = "savedquiet"
      await turn([...HELLO, essay]).catch(() => undefined)
      await stop([...HELLO, essay], "silent")
      await turn([...HELLO, essay, sum])
      expect(startsFrom()).toEqual([...checkpoint(2)])
      told(/^What is two plus two\?/)
    })

    it.each(["silent", "text"] as const)("is known to another copy of the package that hears of the Stop first and handles the next message (%s)", async (does) => {
      const globals = globalThis as unknown as Record<symbol, Set<unknown> & Map<string, unknown>>
      const listeners = globals[Symbol.for("cursor-opencode-provider.host-interrupt-listeners")]!
      const handoffs = globals[Symbol.for("cursor-opencode-provider.run-handoff-listeners.v1")]!
      const own = new Set([...listeners, ...handoffs.keys()])
      const graph = path.join(root, "copy")
      fs.cpSync(path.resolve(import.meta.dir, "../src"), path.join(graph, "src"), { recursive: true })
      fs.symlinkSync(path.resolve(import.meta.dir, "../node_modules"), path.join(graph, "node_modules"), process.platform === "win32" ? "junction" : "dir")
      const load = (file: string) => import(pathToFileURL(path.join(graph, "src", file)).href)
      const { createCursor: otherCursor } = await load("index.ts") as typeof import("../src/index.js")
      const { cacheHttp2SessionForTests: otherCache } = await load("transport/connect.ts") as typeof import("../src/transport/connect.js")
      const other = await load("language-model.ts") as typeof import("../src/language-model.js")
      const { resetConversationPersistenceForTests: resetOther } = await load("protocol/conversation-persistence.ts") as typeof import("../src/protocol/conversation-persistence.js")
      for (const listener of [...listeners]) if (own.has(listener)) { listeners.delete(listener); listeners.add(listener) }
      try {
        ending = "checkpoint"
        await turn([user("Hello")])
        await stop([...HELLO, essay], does)
        ending = "eof"
        await settleRunSavesForTests()
        const asked = [...HELLO, essay, ...(does === "text" ? [assistant("Some text")] : []), sum]
        handledBy = { createCursor: otherCursor, cacheHttp2SessionForTests: otherCache }
        await turn(asked)
        expect(startsFrom()).toEqual([...checkpoint(102)])
        if (does === "silent") told(/^What is two plus two\?/)
        else notTold()
        await turn([...asked, assistant("Some text"), user("Thanks")])
        notTold()
      } finally {
        await other.settleRunSavesForTests()
        resetOther()
        for (const listener of [...listeners]) if (!own.has(listener)) listeners.delete(listener)
        for (const id of [...handoffs.keys()]) if (!own.has(id)) handoffs.delete(id)
      }
    })
  })

  describe("while Cursor still ends the Run before it", () => {
    const [poem, essay] = [user("Write a poem"), user("Write the essay")]
    const twoStops = async (...front: Message[]) => {
      await turn([user("Hello")])
      if (front.length > 0) recordEarlySteer({ sessionID: SESSION, inboxID: "msg_Use port 8080", injectionId: "port", run: "earlier-run", text: "Use port 8080", delivered: true, checkpointed: true, answered: true })
      slowEnd = 150
      runs[1] = "silent"
      void turn([...HELLO, ...front, poem]).catch(() => undefined)
      await waitUntil(() => requests.length === 2 && !!sessionManager.findOpenByOpenCodeSessionId(SESSION))
      const stops = async () => { await Bun.sleep(2); void notifyHostInterrupt(SESSION, "user", Date.now()); await Bun.sleep(2) }
      await stops()
      const waiting = turn([...HELLO, ...front, poem, essay]).then(() => "answered", () => "ended")
      await stops()
      return { waiting }
    }

    it("is not sent, and told with the one before it", async () => {
      const { waiting } = await twoStops()
      await turn([...HELLO, poem, essay, user("What is two plus two?")])
      expect(await waiting).toBe("ended")
      expect(requests).toHaveLength(3)
      expect(live().block).toContain("<message>\nWrite a poem\n</message>\n<message>\nWrite the essay\n</message>")
      expect(live().rest).toStartWith("What is two plus two?")
    })

    it("is not a mid-turn message in front of it that Cursor had answered", async () => {
      const port = user("Use port 8080")
      const { waiting } = await twoStops(port)
      await turn([...HELLO, port, poem, essay, user("What is two plus two?")])
      await waiting
      expect(live().block.match(/<message>[^]*<\/message>/)?.[0]).toBe("<message>\nWrite a poem\n</message>\n<message>\nWrite the essay\n</message>")
    })
  })

  describe("in the record", () => {
    const [essay, poem] = [user("Write the essay"), user("Write a poem")] as [Message, Message]
    for (const message of [essay, poem]) setHostMessageId(message, `msg_${(message.content[0] as { text: string }).text}`)
    const [first, second] = [checkpoint(1), checkpoint(2)]
    const begins = (own: Message[], from: Uint8Array | undefined, goesOn = false) => noteTurnMessages(SESSION, own, { at: 10, checkpoint: from, goesOn })
    const stopped = () => [...stoppedLiveMessages(SESSION, [essay, poem], 0, { alone: true })]
    const lacks = (from: Uint8Array) => missingStoppedMessages(SESSION, [essay, poem], { liveStart: 2, checkpoint: from }).map(({ message }) => message)

    const sent = (delivered: boolean, promoted = true) => recordEarlySteer({ sessionID: SESSION, inboxID: "msg_Write a poem", injectionId: "poem", run: "run", text: "Write a poem",
      delivered, checkpointed: false, answered: false, promoted })

    it("is only of the turn that was stopped, and of what its Run carried", () => {
      begins([essay], undefined)
      begins([poem], undefined)
      stopTurnMessages(SESSION, 11)
      expect(stopped()).toEqual([poem])
      begins([essay], undefined)
      begins([], undefined, true)
      stopTurnMessages(SESSION, 11)
      expect(stopped()).toEqual([essay, poem])
    })

    it("is held by the checkpoint a failed Run saved, as long as the next one starts from it", () => {
      for (const [goesOn, from, missing] of [[false, first, []], [true, first, []], [false, second, [essay]], [true, undefined, [essay]]] as const) {
        begins([essay], second)
        noteCheckpointedMessages(SESSION, first)
        begins(goesOn ? [] : [essay], from, goesOn)
        stopTurnMessages(SESSION, 11)
        noteTurnMessages(SESSION, [], { at: 10, checkpoint: from, goesOn: false })
        if (from) expect(lacks(from)).toEqual([...missing])
        else {
          // Built from the host's history, so its first checkpoint holds it.
          noteCheckpointedMessages(SESSION, first)
          expect(lacks(first)).toEqual([])
          expect(lacks(second)).toEqual([...missing])
        }
      }
    })

    it("does not keep what Cursor had answered before a follow-up Run", () => {
      sent(true)
      begins([essay], undefined)
      endTurnMessages(SESSION)
      stopTurnMessages(SESSION, 11)
      expect(stopped()).toEqual([poem])
    })

    it("is held by the next checkpoint only when a Run had it, or was told of it", () => {
      sent(false)
      begins([essay], first)
      stopTurnMessages(SESSION, 11)
      noteCheckpointedMessages(SESSION, second)
      expect(lacks(second)).toEqual([poem])
      // The message is still known as one sent mid-turn, but the next turn doesn't have it.
      const wake = { liveStart: 2, checkpoint: second, rebuilds: false }
      takeStoppedMessages(SESSION, [essay, poem], { ...wake, tell: false })
      begins([], undefined, true)
      stopTurnMessages(SESSION, 11)
      noteCheckpointedMessages(SESSION, first)
      expect(lacks(first)).toEqual([poem])
      takeStoppedMessages(SESSION, [essay, poem], { ...wake, tell: true })
      noteCheckpointedMessages(SESSION, second)
      expect(lacks(second)).toEqual([essay, poem])
      noteCheckpointedMessages(SESSION, checkpoint(3))
      expect(lacks(checkpoint(3))).toEqual([])
    })

    it("is not in a Run rebuilt while it waited at the host", () => {
      sent(true, false)
      begins([essay], undefined)
      begins([], undefined, true)
      resetHostSteersForTests()
      stopTurnMessages(SESSION, 11)
      noteSentMessage(SESSION, "msg_later")
      expect(stopped()).toEqual([essay])
    })

    it("counts at once when the host had delivered it before the Stop, though Cursor took it after", () => {
      sent(false)
      begins([essay], undefined)
      stopTurnMessages(SESSION, 11)
      noteSteerOfStoppedRun(SESSION, earlySteerRecords(SESSION)[0]!)
      expect(stopped()).toEqual([essay, poem])
      expect(lacks(second)).toEqual([essay, poem])
      noteCheckpointedMessages(SESSION, second)
      expect(lacks(second)).toEqual([])
      // Cursor may say so again, or only after the checkpoint that holds it.
      noteSteerOfStoppedRun(SESSION, earlySteerRecords(SESSION)[0]!)
      expect(lacks(second)).toEqual([])
    })

    it("is the latest turn until the user's next message is sent, or told of it", () => {
      for (const next of ["sent", "told"]) {
        begins([essay], first)
        stopTurnMessages(SESSION, 11)
        const input = { liveStart: 1, checkpoint: first, rebuilds: false }
        takeStoppedMessages(SESSION, [essay, poem], { ...input, tell: false })
        expect(isTurnStopped(SESSION)).toBe(true)
        if (next === "told") takeStoppedMessages(SESSION, [essay, poem], { ...input, tell: true })
        else noteSentMessage(SESSION, "msg_Write a poem")
        expect(isTurnStopped(SESSION)).toBe(false)
        forgetSentMessages()
      }
    })

    it("was answered by its own Run, not by the turn stopped while that one still ends", () => {
      for (const answers of [false, true]) {
        begins([essay], undefined)
        noteTurnRun(SESSION, "essay-run")
        if (answers) noteAnswered(SESSION, "essay-run")
        stopTurnMessages(SESSION, 11)
        noteWaitingTurn(SESSION, [poem], 12)
        stopTurnMessages(SESSION, 13)
        noteCheckpointedMessages(SESSION, first, "essay-run")
        expect(startsAtStoppedRequest(SESSION, first)).toBe(!answers)
        resetStoppedMessagesForTests()
      }
    })

    it("is not answered by a part of the Run stopped before it", () => {
      begins([essay], undefined)
      noteTurnRun(SESSION, "essay-run")
      stopTurnMessages(SESSION, 11)
      noteWaitingTurn(SESSION, [poem], 12)
      noteAnswered(SESSION, "essay-run")
      noteTurnMessages(SESSION, [poem], { at: 12, checkpoint: first, goesOn: false })
      noteTurnRun(SESSION, "poem-run")
      noteAnswered(SESSION, "essay-run")
      stopTurnMessages(SESSION, 13)
      noteCheckpointedMessages(SESSION, second, "poem-run")
      expect(startsAtStoppedRequest(SESSION, second)).toBe(true)
    })

    it("is not in a checkpoint of a Run that is none of its turn's", () => {
      begins([essay], undefined)
      noteTurnRun(SESSION, "essay-run")
      stopTurnMessages(SESSION, 11)
      noteCheckpointedMessages(SESSION, first, "other-run")
      expect(startsAtStoppedRequest(SESSION, first)).toBe(false)
      noteCheckpointedMessages(SESSION, second, "essay-run")
      expect(startsAtStoppedRequest(SESSION, second)).toBe(true)
    })

    it("is unanswered when only the failed message it took along had got some answer", () => {
      begins([essay], first)
      noteTurnRun(SESSION, "essay-run")
      noteAnswered(SESSION, "essay-run")
      begins([poem], first, true)
      noteCheckpointedMessages(SESSION, second)
      stopTurnMessages(SESSION, 11)
      expect(startsAtStoppedRequest(SESSION, second)).toBe(true)
    })

    it("is unanswered when it came after one whose Run had shown some answer and failed", () => {
      begins([essay], first)
      noteTurnRun(SESSION, "essay-run")
      noteAnswered(SESSION, "essay-run")
      begins([essay, poem], first)
      noteTurnRun(SESSION, "both-run")
      stopTurnMessages(SESSION, 11)
      noteCheckpointedMessages(SESSION, second, "both-run")
      expect(startsAtStoppedRequest(SESSION, second)).toBe(true)
    })

    it("is unanswered when sent during a report's Run that came after a failed answer", () => {
      begins([essay], first)
      noteTurnRun(SESSION, "essay-run")
      noteAnswered(SESSION, "essay-run")
      begins([], first)
      noteTurnRun(SESSION, "report-run")
      sent(true)
      stopTurnMessages(SESSION, 11)
      noteCheckpointedMessages(SESSION, second, "report-run")
      expect(startsAtStoppedRequest(SESSION, second)).toBe(true)
    })

    it("is answered by what had gone out after it was taken mid-turn, also once its Run was rebuilt with it", () => {
      begins([essay], first)
      noteTurnRun(SESSION, "run")
      sent(true)
      noteAnswered(SESSION, "run")
      begins([poem], undefined, true)
      noteTurnRun(SESSION, "rebuilt-run")
      stopTurnMessages(SESSION, 11)
      noteCheckpointedMessages(SESSION, second, "rebuilt-run")
      expect(startsAtStoppedRequest(SESSION, second)).toBe(false)
    })

    it("is not in the checkpoint of a summary because an older one held it", () => {
      begins([essay], undefined)
      noteCheckpointedMessages(SESSION, first)
      begins([poem], second, true)
      stopTurnMessages(SESSION, 11)
      expect(startsAtStoppedRequest(SESSION, second)).toBe(false)
    })

    it("is the turn that waits, also behind a call without a message", () => {
      noteWaitingTurn(SESSION, [], 10)
      noteWaitingTurn(SESSION, [essay], 10)
      stopTurnMessages(SESSION, 11)
      expect(stopped()).toEqual([essay])
    })

    it("is a message of the turn that waits when Cursor had not taken it mid-turn", () => {
      sent(false, false)
      noteWaitingTurn(SESSION, [essay, poem], 10)
      stopTurnMessages(SESSION, 11)
      expect(stopped()).toEqual([essay, poem])
    })

    it("is not held after a rollback of a turn that began at an older checkpoint", () => {
      begins([essay], first)
      noteCheckpointedMessages(SESSION, second)
      stopTurnMessages(SESSION, 11)
      takeStoppedMessages(SESSION, [essay, poem], { liveStart: 1, checkpoint: first, tell: true, rebuilds: false })
      noteStoppedRollback(SESSION, first, false)
      expect(lacks(first)).toEqual([essay])
    })

    it("is forgotten when too many are stopped, however they came", () => {
      begins([essay], undefined)
      stopTurnMessages(SESSION, 11)
      for (let id = 0; id < 64; id++) noteSteerOfStoppedRun(SESSION, { inboxID: `msg_${id}` } as EarlySteer)
      expect(stopped()).toEqual([])
    })

    it("stays held after a rollback within the turn that was told of it", () => {
      begins([essay], first)
      stopTurnMessages(SESSION, 11)
      takeStoppedMessages(SESSION, [essay, poem], { liveStart: 1, checkpoint: first, tell: true, rebuilds: false })
      noteCheckpointedMessages(SESSION, second)
      noteStoppedRollback(SESSION, second, true)
      expect(lacks(second)).toEqual([])
      noteStoppedRollback(SESSION, first, false)
      expect(lacks(first)).toEqual([essay])
    })

    it("is held by the next checkpoint once the Run was rebuilt with it", () => {
      sent(false)
      begins([], undefined, true)
      stopTurnMessages(SESSION, 11)
      noteCheckpointedMessages(SESSION, first)
      expect(lacks(first)).toEqual([])
    })

    it("goes back to what it was at the start of a turn taken back, however often its Run was rebuilt", () => {
      const saved = (id: number) => noteCheckpointedMessages(SESSION, checkpoint(id))
      for (const held of [false, true]) for (const rebuilt of [0, 1, 2]) for (const saves of [false, true]) for (const then of ["taken back", "answered"]) {
        begins([essay], undefined)
        if (held) saved(10)
        stopTurnMessages(SESSION, 11)
        const start = checkpoint(held ? 10 : 11)
        if (!held) noteStoppedRollback(SESSION, start, true)
        const take = (from: Uint8Array | undefined, rebuilds: boolean) => takeStoppedMessages(SESSION, [essay, poem], { liveStart: 1, checkpoint: from, tell: true, rebuilds })
        take(start, false)
        if (saves) saved(20)
        for (let run = 0; run < rebuilt; run++) {
          take(undefined, true)
          if (saves) saved(21 + run)
        }
        if (then === "taken back") {
          noteStoppedRollback(SESSION, start, false)
          expect(lacks(start)).toEqual(held ? [] : [essay])
        } else {
          saved(30)
          expect(lacks(checkpoint(30))).toEqual([])
        }
        resetStoppedMessagesForTests()
      }
    })

    it("knows the tool results of the Runs that worked on it", () => {
      begins([essay], undefined)
      noteTurnRun(SESSION, "failed")
      begins([poem], undefined)
      noteTurnRun(SESSION, "lost")
      begins([], undefined, true)
      noteTurnRun(SESSION, "rebuilt")
      stopTurnMessages(SESSION, 11)
      expect(["failed", "lost", "rebuilt", "other"].map((sessionId) => isStoppedToolStep(SESSION, [{ sessionId }]))).toEqual([false, true, true, false])
      expect(isStoppedToolStep(SESSION, [])).toBe(false)
    })
  })
})
