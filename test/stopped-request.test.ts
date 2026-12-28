import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "bun:test"
import fs from "node:fs"
import http2 from "node:http2"
import net from "node:net"
import os from "node:os"
import path from "node:path"
import type { LanguageModelV3CallOptions, LanguageModelV3Prompt } from "@ai-sdk/provider"
import { setHostCacheDirOverride } from "../src/context/paths.js"
import { notifyHostInterrupt } from "../src/host-interrupt.js"
import { createCursor } from "../src/index.js"
import { resetTurnStateForTests, settleRunSavesForTests } from "../src/language-model.js"
import { peekLostRequest, serializeLostRequest } from "../src/lost-request.js"
import { processShared } from "../src/process-shared.js"
import { resetCheckpointsForTests } from "../src/protocol/checkpoint.js"
import { resetConversationBindingsForTests } from "../src/protocol/conversation-bind.js"
import { resetConversationPersistenceForTests } from "../src/protocol/conversation-persistence.js"
import { decodeFramePayload } from "../src/protocol/framing.js"
import { decodeMessage, encodeMessage } from "../src/protocol/messages.js"
import { sessionManager } from "../src/session.js"
import { cacheHttp2SessionForTests, closeCachedHttp2SessionsForTests } from "../src/transport/connect.js"
import { CURSOR_COMPACTION_HOOK_OPTION, CURSOR_COMPACTION_OPTION, CURSOR_SESSION_GENERATE_OPTION } from "../src/shared.js"
import { markShellCompletionSeen, trackNativeShellNotice } from "../src/shell-completion.js"
import { noteHostRevert } from "../src/stopped-request.js"
import { hostReader } from "./host-reader.js"
import { seedText } from "./seed-text.js"
import { waitUntil } from "./wait-until.js"

const ORIGIN = "https://agentn.stopped-request-test.cursor.sh"
const SESSION = "ses_stopped_request"
const SUMMARY = "The user greeted the assistant and discussed the project. All earlier details were summarized accurately for the next turn."
const PROXY_KEYS = ["HTTPS_PROXY", "https_proxy", "NO_PROXY", "no_proxy"] as const
type Request = { conversation_state?: Uint8Array
  action: { user_message_action?: { user_message: { text: string; selected_context?: { selected_images?: unknown[] } } }; summarize_action?: object } }
type Message = LanguageModelV3Prompt[number]
type Part = Extract<Message, { role: "user" }>["content"][number]

let server: http2.Http2Server
let client: http2.ClientHttp2Session
let root: string
let requests: Request[] = []
/** What each Run does: `hold` says something or nothing and waits for the Stop; anything else answers. */
let runs: Array<"answer" | "silent" | "text" | "fail" | "failtext" | "tool" | "held"> = []
let toolResults = 0
let ending: "eof" | "checkpoint" | "echo" = "eof"
const savedProxy: Record<string, string | undefined> = {}

const frame = (payload: Uint8Array, flags = 0) => {
  const header = Buffer.alloc(5)
  header[0] = flags
  header.writeUInt32BE(payload.length, 1)
  return Buffer.concat([header, Buffer.from(payload)])
}
const user = (text: string, ...files: Part[]): Message => ({ role: "user", content: [{ type: "text", text }, ...files] })
const assistant = (text: string): Message => ({ role: "assistant", content: [{ type: "text", text }] })
const checkpoint = (id: number) => Uint8Array.of(10, 1, id)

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
          if (request.action.summarize_action) {
            send({ interaction_update: { summary: { summary: SUMMARY } } })
            send({ conversation_checkpoint_update: checkpoint(200 + id) })
            send({ interaction_update: { turn_ended: {} } })
            stream.end()
            return
          }
          const does = runs[id - 1] ?? "answer"
          if (["text", "answer", "failtext"].includes(does)) send({ interaction_update: { text_delta: { text: "Some text" } } })
          if (does === "fail" || does === "failtext") stream.end(frame(Buffer.from('{"error":{"code":"invalid_argument"}}'), 2))
          if (does === "tool" || does === "held") {
            send({ exec_server_message: { id: 1, read_args: { path: path.join(root, "notes.txt"), tool_call_id: "notes" } } })
            if (does === "tool") setTimeout(() => stream.end(), 60)
          }
          if (does !== "answer") return
          send({ conversation_checkpoint_update: checkpoint(id) })
          send({ interaction_update: { turn_ended: {} } })
          stream.end()
        } else if (message.exec_client_message) {
          toolResults++
        } else if (message.conversation_action?.cancel_action) {
          if (ending === "checkpoint") send({ conversation_checkpoint_update: checkpoint(100 + id) })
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
  ending = "eof"
})

afterAll(async () => {
  closeCachedHttp2SessionsForTests()
  client.destroy()
  await new Promise<void>((resolve) => server.close(() => resolve()))
  for (const key of PROXY_KEYS) if (savedProxy[key] !== undefined) process.env[key] = savedProxy[key]
})

async function turn(prompt: LanguageModelV3Prompt, cursor?: Record<string, unknown>, onText?: () => void) {
  cacheHttp2SessionForTests(ORIGIN, client)
  const model = createCursor({ name: "cursor", accessToken: "example-token", agentBaseURL: ORIGIN, cacheDir: root, workspaceRoot: root,
    nativeMedia: { pdfModels: ["composer-2.5"] } })
    .languageModel("composer-2.5")
  const { stream } = await model.doStream({ prompt, headers: { "x-opencode-session-id": SESSION }, providerOptions: { cursor: cursor ?? {} },
    tools: cursor?.[CURSOR_SESSION_GENERATE_OPTION] ? [] : [{ type: "function", name: "read", inputSchema: { type: "object", properties: {} } }] } as LanguageModelV3CallOptions)
  let call: { toolCallId: string; toolName: string; input: string } | undefined
  const reader = hostReader(stream)
  for (let step = await reader.read(); !step.done; step = await reader.read()) {
    if (step.value.type === "tool-call") call = step.value
    if (step.value.type === "text-delta") onText?.()
  }
  return call
}

/** A stop counts for the requests made before its millisecond. */
async function interrupt(): Promise<void> {
  await Bun.sleep(2)
  await notifyHostInterrupt(SESSION, "user", Date.now())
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

const live = (index = requests.length - 1) => {
  const text = requests[index]!.action.user_message_action!.user_message.text
  const block = /<stopped_request>[\s\S]*?<\/stopped_request>\n\n/.exec(text)?.[0] ?? ""
  return { block, rest: text.replace(block, "") }
}
const NOTE = user('<background-result kind="shell" id="sh_1" state="completed" command="make">\nBUILD-OK\n</background-result>')
const COMPACTION = { [CURSOR_COMPACTION_OPTION]: true, [CURSOR_COMPACTION_HOOK_OPTION]: "hook" }
const BTW = { [CURSOR_SESSION_GENERATE_OPTION]: true }
const HELLO = [user("Hello"), assistant("Some text")]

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

    it(`stays out of the next message when Cursor's checkpoint holds it (${does})`, async () => {
      ending = "checkpoint"
      await turn([user("Hello")])
      await stop([...HELLO, user("Write the essay")], does)
      await turn([...HELLO, user("Write the essay"), ...partial, user("What is two plus two?")])
      expect([...requests.at(-1)!.conversation_state!]).toEqual([...checkpoint(102)])
      expect(live()).toMatchObject({ block: "", rest: expect.stringMatching(/^What is two plus two\?/) })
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
    await turn([...HELLO, user("Write the essay"), user("Write the essay")])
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

  it("leaves it to the copy of this package that holds the Run", async () => {
    // Each copy hears of the Stop; only the one with the Run knows what Cursor saved.
    await turn([user("Hello")])
    runs[1] = "fail"
    await turn([...HELLO, user("Write the essay")]).catch(() => undefined)
    const openRuns = processShared("open-runs-by-session.v1", () => new Map<string, Set<string>>())
    openRuns.set(SESSION, new Set(["run-of-another-copy"]))
    await interrupt()
    openRuns.delete(SESSION)
    await turn([...HELLO, user("Write the essay"), user("What is two plus two?")])
    expect(live().block).toBe("")
  })

  it("brings its image along, names another file as missing and leaves out a plugin's reminder", async () => {
    const png = "iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAIAAACQkWg2AAAAFklEQVR4nGM4ISdHEmIY1TCqYfhqAADkYgQQ60fIxgAAAABJRU5ErkJggg=="
    const asked = user("What is this?", { type: "file", mediaType: "image/png", filename: "shot.png", data: png },
      { type: "file", mediaType: "application/pdf", filename: "report.pdf", data: Buffer.from("%PDF-1.4\n%%EOF").toString("base64") })
    await turn([user("Hello")])
    await stop([...HELLO, { role: "user", content: [...asked.content as Part[], { type: "text", text: "<system-reminder>\nBe brief.\n</system-reminder>" }] }], "text")
    await turn([...HELLO, asked, assistant("Some text"), user("What is two plus two?")])
    expect(live().block).toContain("What is this?\n\n[Attached image: shot.png]\n[Attached, but not included here: report.pdf]\n</message>")
    expect(live().block).not.toContain("Be brief")
    expect(requests.at(-1)!.action.user_message_action!.user_message.selected_context?.selected_images).toHaveLength(1)
  })
  it("covers it for a separately loaded copy too, whichever copy hears of the Stop first", async () => {
    const listeners = (globalThis as unknown as Record<symbol, Set<unknown>>)[Symbol.for("cursor-opencode-provider.host-interrupt-listeners")]!
    const own = [...listeners]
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
    }
  })

  it.each(["silent", "text"] as const)("is a new request when sent again after an undo, also beside a note (%s)", async (does) => {
    await turn([user("Hello")])
    await stop([...HELLO, user("Write the essay")], does)
    await turn([...HELLO, NOTE, user("Write the essay")])
    expect(live().block).toBe("")
    expect(live().rest).toMatch(/BUILD-OK[^]*Write the essay/)
  })

  it("is a new request when sent again after an undo with another message behind it", async () => {
    await turn([user("Hello")])
    await stop([...HELLO, user("Write a poem")], "silent")
    await stop([...HELLO, user("Write a poem"), user("Write the essay")], "silent")
    const undone = Date.now()
    // Every loaded copy of this package hears of the same undo.
    noteHostRevert(SESSION, "evt_1", undone)
    noteHostRevert(SESSION, "evt_1", undone)
    await turn([...HELLO, user("Write a poem"), user("Write the essay"), user("Make it short")])
    expect(live().block).toContain("<message>\nWrite a poem\n</message>\n</stopped_request>")
    expect(live().rest).toMatch(/^Write the essay\s+Make it short/)
  })

  it("is a new request when sent again after a compaction", async () => {
    await turn([user("Hello")])
    await stop([...HELLO, user("continue")], "text")
    await turn([...HELLO, user("continue"), assistant("Some text")], COMPACTION)
    await turn([user(`<conversation-checkpoint>\nHistory.\n\n<summary>\n${SUMMARY}\n</summary>\n</conversation-checkpoint>`), user("continue")])
    expect(live()).toMatchObject({ block: "", rest: expect.stringMatching(/^continue/) })
  })

  it("does not come back through a compaction, whose import marks it", async () => {
    await stop([user("Refactor everything")], "silent")
    await turn([user("Refactor everything")], COMPACTION)
    expect(seedText(requests[1]!.action.user_message_action)).toMatch(/<stopped_request>[^]*Refactor everything[^]*<\/stopped_request>/)
    await turn([user(`<conversation-checkpoint>\nHistory.\n\n<summary>\n${SUMMARY}\n</summary>\n</conversation-checkpoint>`)])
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
    await waitUntil(() => toolResults > 0)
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
  })

  it("is told to a side question only when Cursor lacks it, and still to the next message", async () => {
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
    expect(live()).toMatchObject({ block: "", rest: expect.stringMatching(/^btw what is 2\+2\?/) })
  })

  it("keeps its image for the message that tells of it, also when it has no text", async () => {
    const png = "iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAIAAACQkWg2AAAAFklEQVR4nGM4ISdHEmIY1TCqYfhqAADkYgQQ60fIxgAAAABJRU5ErkJggg=="
    const file: Part = { type: "file", mediaType: "image/png", filename: "shot.png", data: png }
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
})
