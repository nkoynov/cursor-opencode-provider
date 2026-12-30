/**
 * The step OpenCode 2 opens for something the model has already answered, through the real provider against a local
 * HTTP/2 server that plays Cursor's Run endpoint.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "bun:test"
import fs from "node:fs"
import http2 from "node:http2"
import net from "node:net"
import os from "node:os"
import path from "node:path"
import type { LanguageModelV3CallOptions, LanguageModelV3Prompt } from "@ai-sdk/provider"
import { mayEndSilently, noteUserIntervention, resetUserInterventionsForTests } from "../src/answered-step.js"
import { setHostCacheDirOverride } from "../src/context/paths.js"
import { notifyHostInterrupt } from "../src/host-interrupt.js"
import { noteSentMessage } from "../src/host-message-ids.js"
import { announceHostSteer, earlySteerRecords, noteEarlySteersAnswered, recordEarlySteer } from "../src/host-steer.js"
import { createCursor } from "../src/index.js"
import { drainSessionUntilTurnEnded, resetTurnStateForTests, settleRunSavesForTests } from "../src/language-model.js"
import { rememberModelFallbackStop } from "../src/model-fallback.js"
import { resetCheckpointsForTests } from "../src/protocol/checkpoint.js"
import { resetConversationBindingsForTests } from "../src/protocol/conversation-bind.js"
import { resetConversationPersistenceForTests, setConversationPersistenceHookForTests } from "../src/protocol/conversation-persistence.js"
import { decodeFramePayload } from "../src/protocol/framing.js"
import { decodeMessage, encodeMessage } from "../src/protocol/messages.js"
import { sessionManager } from "../src/session.js"
import { beginShellKillCall, endShellKillCall, trackNativeShellNotice } from "../src/shell-completion.js"
import { recordNativeShellExit, registerNativeBackgroundedShell, resetNativeShellViews } from "../src/shell-native.js"
import { forgetStoppedMessages } from "../src/stopped-request.js"
import { CURSOR_COMPACTION_HOOK_OPTION, CURSOR_COMPACTION_OPTION } from "../src/shared.js"
import { cacheHttp2SessionForTests, closeCachedHttp2SessionsForTests } from "../src/transport/connect.js"
import { forgetSentMessages, hostCall } from "./host-messages.js"
import { hostReader } from "./host-reader.js"
import { seedText } from "./seed-text.js"
import { waitUntil } from "./wait-until.js"

const ORIGIN = "https://agentn.answered-step-test.cursor.sh"
const SESSION = "ses_answered_step"
const TOP = { "x-opencode-session": SESSION, "x-opencode-session-id": SESSION }
const PROXY_KEYS = ["HTTPS_PROXY", "https_proxy", "NO_PROXY", "no_proxy"] as const
const savedProxy: Record<string, string | undefined> = {}
type Message = LanguageModelV3Prompt[number]
type Run = {
  text: string
  injections: string[]
  results: number
  cancelled: boolean
  send(update: Record<string, unknown>): void
  say(text: string): void
  think(text: string): void
  take(): void
  read(file: string, id: number, announced?: boolean): void
  own(): void
  save(): void
  saveAt(usedTokens: number): void
  end(): void
  close(error?: string): void
}

let server: http2.Http2Server
let client: http2.ClientHttp2Session
let root: string
let runs: Run[] = []
/** What each Run does first; the test does the rest. Without one it answers. */
let opening: Array<(run: Run) => void> = []
let onCancel: (run: Run) => void = (run) => run.close("canceled")
let checkpoints = 0
/** What the latest step has shown so far. */
let onScreen = ""

const frame = (payload: Uint8Array, flags = 0) => {
  const header = Buffer.alloc(5)
  header[0] = flags
  header.writeUInt32BE(payload.length, 1)
  return Buffer.concat([header, Buffer.from(payload)])
}

function serve(stream: http2.ServerHttp2Stream): void {
  stream.on("error", () => {})
  stream.respond({ ":status": 200, "content-type": "application/connect+proto" })
  const raw = (value: Record<string, unknown>) => { if (!stream.destroyed && !stream.writableEnded) stream.write(frame(encodeMessage("AgentServerMessage", value))) }
  const send = (interaction_update: Record<string, unknown>) => raw({ interaction_update })
  const run: Run = {
    text: "", injections: [], results: 0, cancelled: false, send,
    say: (text) => send({ text_delta: { text } }),
    think: (text) => { send({ thinking_delta: { text } }); send({ thinking_completed: {} }) },
    take: () => send({ context_injection_state: { injection_id: run.injections.at(-1), state: { delivered: { step: 2 } } } }),
    read: (file, id, announced = true) => {
      if (announced) send({ tool_call_started: { call_id: `call-${id}`, tool_call: { tool_call_id: `call-${id}`, read_tool_call: { args: { path: file } } } } })
      raw({ exec_server_message: { id, read_args: { path: file, tool_call_id: `call-${id}` } } })
    },
    // A call that Cursor runs and OpenCode never sees.
    own: () => send({ tool_call_started: { call_id: "own", tool_call: { tool_call_id: "own", await_tool_call: { args: { task_id: "7", block_until_ms: 1000 } } } } }),
    save: () => raw({ conversation_checkpoint_update: Uint8Array.of(10, 1, ++checkpoints) }),
    saveAt: (used_tokens) => raw({ conversation_checkpoint_update: encodeMessage("ConversationStateStructure", { token_details: { used_tokens, max_tokens: 1_000_000 } }) }),
    end: () => { run.save(); send({ turn_ended: { input_tokens: 10, output_tokens: 2 } }); stream.end() },
    close: (error) => { if (!stream.writableEnded) stream.end(error ? frame(Buffer.from(JSON.stringify({ error: { code: error } })), 2) : undefined) },
  }
  let pending = Buffer.alloc(0)
  stream.on("data", (chunk: Buffer) => {
    pending = Buffer.concat([pending, chunk])
    while (pending.length >= 5) {
      const length = pending.readUInt32BE(1)
      if (pending.length < 5 + length) break
      const message = decodeMessage<Record<string, any>>("AgentClientMessage", decodeFramePayload({ flags: pending[0]!, payload: pending.subarray(5, 5 + length) }))
      pending = pending.subarray(5 + length)
      if (message.run_request) {
        run.text = seedText(message.run_request.action.user_message_action ?? {}) + (message.run_request.action.user_message_action?.user_message.text ?? "")
        runs.push(run)
        const start = opening.shift()
        if (message.run_request.action.summarize_action) {
          send({ summary: { summary: "The user asked to wait for the build and to say hello. Both were done, and nothing else is open in this conversation. All earlier details were summarized accurately for the next turn." } })
          run.end()
        } else if (start) start(run)
        else { run.say(`Reply ${runs.length}.`); run.end() }
      } else if (message.exec_client_message) run.results++
      else if (message.conversation_action?.inject_context_action) run.injections.push(message.conversation_action.inject_context_action.injection_id)
      else if (message.conversation_action?.cancel_action) { run.cancelled = true; onCancel(run) }
    }
  })
}

beforeAll(async () => {
  for (const key of PROXY_KEYS) {
    savedProxy[key] = process.env[key]
    delete process.env[key]
  }
  server = http2.createServer()
  server.on("stream", serve)
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
  client = http2.connect(`http://127.0.0.1:${(server.address() as net.AddressInfo).port}`)
  await new Promise<void>((resolve) => client.once("connect", () => resolve()))
})

beforeEach(() => { root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "cursor-answered-step-"))) })

async function forgetEverything(): Promise<void> {
  sessionManager.dispose()
  await settleRunSavesForTests()
  resetTurnStateForTests()
  resetConversationPersistenceForTests()
  resetConversationBindingsForTests()
  resetCheckpointsForTests()
}

afterEach(async () => {
  await forgetEverything()
  setHostCacheDirOverride(undefined)
  resetNativeShellViews()
  forgetSentMessages()
  fs.rmSync(root, { recursive: true, force: true })
  runs = []
  opening = []
  onCancel = (run) => run.close("canceled")
})

afterAll(async () => {
  closeCachedHttp2SessionsForTests()
  client.destroy()
  await new Promise<void>((resolve) => server.close(() => resolve()))
  for (const key of PROXY_KEYS) if (savedProxy[key] !== undefined) process.env[key] = savedProxy[key]
})

const user = (text: string): Message => ({ role: "user", content: [{ type: "text", text }] })
const assistant = (text: string, type: "text" | "reasoning" = "text"): Message => ({ role: "assistant", content: [{ type, text }] })
const report = (id: string) => user(`<background-result kind="shell" id="${id}" state="completed" command="make">\n${id}-OK\n</background-result>`)
const [ASK, ALSO] = [user("Wait for the build."), user("Also say hello.")]
const NOTE = /^(<background-result|<system-update>|The (location|server) )/
const ownIds = new WeakMap<Message, string>()
const idOf = (message: Message) => ownIds.get(message) ?? `msg_${(message.content[0] as { text?: string }).text}`
/** The same words sent once more. */
const sameWords = (message: Message) => {
  const again = structuredClone(message)
  ownIds.set(again, `${idOf(message)} again`)
  return again
}

/** `withIds`: a message instead gets none. One step of OpenCode: what it shows, how it ends, how many Runs it opened, and what the last of them was asked. */
async function step(prompt: LanguageModelV3Prompt, headers: Record<string, string> = TOP, withIds: boolean | Message = true, cursor?: Record<string, unknown>) {
  const session = headers["x-opencode-session-id"]!
  cacheHttp2SessionForTests(ORIGIN, client)
  const before = runs.length
  const model = createCursor({ name: "cursor", accessToken: "example-token", agentBaseURL: ORIGIN, cacheDir: root, workspaceRoot: root, retry: { maxAttempts: 1 } }).languageModel("composer-2.5")
  const call = withIds
    ? hostCall(session, prompt.map((message) => ({ message, id: idOf(message), note: message === withIds || NOTE.test(String((message.content[0] as { text?: string }).text)) })), cursor)
    : { prompt }
  const { stream } = await model.doStream({ ...call, headers,
    tools: [{ type: "function", name: "read", inputSchema: { type: "object", properties: {} } }] } as LanguageModelV3CallOptions)
  const shown = { text: "", reasoning: "", finish: undefined as string | undefined, call: undefined as { toolCallId: string } | undefined, runs: 0, asked: "" }
  const reader = hostReader(stream)
  onScreen = ""
  for (let part = await reader.read(); !part.done; part = await reader.read()) {
    if (part.value.type === "text-delta") onScreen = shown.text += part.value.delta
    if (part.value.type === "reasoning-delta") shown.reasoning += part.value.delta
    if (part.value.type === "tool-call") shown.call = part.value
    if (part.value.type === "finish") shown.finish = part.value.finishReason.unified
  }
  await settleRunSavesForTests()
  return { ...shown, runs: runs.length - before, asked: runs.length > before ? runs.at(-1)!.text : "" }
}
const SILENT = { text: "", reasoning: "Already answered.", finish: "error", runs: 0 }
/** OpenCode asks for text after this. */
const ASKED = { text: "", reasoning: "", finish: "stop", runs: 0 }

/** A turn in which Cursor has taken `ALSO`, up to where the model goes on. Requests count from the next millisecond. */
async function working(start: (run: Run) => void = (run) => run.say("Waiting."), asked: LanguageModelV3Prompt = [ASK]) {
  await Bun.sleep(2)
  const at = runs.length
  opening = [start]
  const done = step(asked).catch((error: Error) => error)
  await waitUntil(() => runs.length > at && !!sessionManager.findOpenByOpenCodeSessionId(SESSION))
  const run = runs[at]!
  await waitUntil(() => announceHostSteer({ sessionID: SESSION, inboxID: idOf(ALSO), text: "Also say hello." }) !== false)
  await waitUntil(() => run.injections.length === 1)
  run.take()
  return { run, done }
}
const LISTED = [ASK, assistant("Waiting.\n\nHello."), ALSO]

async function answered() {
  const { run, done } = await working()
  run.say("Hello.")
  run.end()
  expect(await done).toMatchObject({ text: "Waiting.\n\nHello.", finish: "stop" })
}
async function stop() {
  await Bun.sleep(2)
  await notifyHostInterrupt(SESSION, "user", Date.now())
  await Bun.sleep(2)
}
/** A turn that is stopped, whose Run Cursor still ends by itself. */
async function stoppedTurn(listed: LanguageModelV3Prompt, text = "", ending = (run: Run) => run.end()) {
  const at = runs.length
  await Bun.sleep(2)
  opening = [(run) => { if (text) run.say(text) }]
  const done = step(listed).catch((error: Error) => error)
  await waitUntil(() => runs.length > at && !!sessionManager.findOpenByOpenCodeSessionId(SESSION) && onScreen === text)
  onCancel = ending
  await stop()
  await Promise.all([done, settleRunSavesForTests()])
}
/** T3's Resume: OpenCode asks the plugin's `prompt` hook about an empty message, then runs the session as it is. */
const resume = () => forgetStoppedMessages(SESSION)

function startShell(hostShellId: string, terminalsRoot = root) {
  const view = registerNativeBackgroundedShell({ sessionKey: SESSION, hostShellId, outputFile: path.join(root, hostShellId), command: "make", workingDirectory: root, terminalsRoot })!
  trackNativeShellNotice({ sessionKey: SESSION, shellId: view.shellId, command: "make", hostShellId, view })
  return view
}
/** The model reads each shell's end, then `goesOn`. */
async function readsEnds(hostShellIds: string[], goesOn: (run: Run) => void, asked: LanguageModelV3Prompt = [ASK]) {
  await Bun.sleep(2)
  const at = runs.length
  opening = [(run) => run.say("Waiting.")]
  const done = step(asked).catch((error: Error) => error)
  await waitUntil(() => runs.length > at && !!sessionManager.findOpenByOpenCodeSessionId(SESSION))
  const { project_folder } = sessionManager.findOpenByOpenCodeSessionId(SESSION)!.requestContext.env as { project_folder: string }
  const terminals = path.join(project_folder, "terminals")
  fs.mkdirSync(terminals, { recursive: true })
  const records: string[] = []
  for (const [index, id] of hostShellIds.entries()) {
    const view = startShell(id, terminals)
    records.push(view.recordPath)
    recordNativeShellExit(id, "exited", 0)
    runs[at]!.read(view.recordPath, index + 1)
  }
  await waitUntil(() => runs[at]!.results >= hostShellIds.length)
  goesOn(runs[at]!)
  return { done, records }
}
const BUILT = [ASK, assistant("Waiting.\n\nBuilt.")]
const WOKEN = [...BUILT, report("sh_1")]
const builds = (run: Run) => { run.say("Built."); run.end() }

describe("a Resume after a Stop gets a Run or an answer", () => {
  const ends: Array<[string, (run: Run) => void]> = [
    ["by Cursor itself", (run) => run.end()],
    ["by Cursor itself, with more text", (run) => { run.say("Hello."); run.end() }],
    ["by the cancel", (run) => { run.save(); run.close("canceled") }],
    ["by a lost connection", (run) => run.close()],
  ]
  for (const [how, ending] of ends) {
    for (const does of ["nothing yet", "text", "a tool"] as const) {
      it(`when Cursor had taken a mid-turn message, the Run ended ${how}, stopped in ${does}`, async () => {
        const file = path.join(root, "notes.txt")
        fs.writeFileSync(file, "notes")
        const { run, done } = await working(does === "nothing yet" ? () => {} : undefined)
        if (does === "text") {
          run.say("Hello.")
          await waitUntil(() => onScreen.endsWith("Hello."))
        }
        if (does === "a tool") run.read(file, 1)
        if (does === "a tool") await done
        onCancel = ending
        await stop()
        await Promise.all([done, settleRunSavesForTests()])
        const call = does === "a tool" ? await done as Awaited<ReturnType<typeof step>> : undefined
        const listed: LanguageModelV3Prompt = does === "nothing yet" ? [ASK, ALSO] : call?.call
          ? [ASK, { role: "assistant", content: [{ type: "tool-call", toolCallId: call.call.toolCallId, toolName: "read", input: {} }] },
            { role: "tool", content: [{ type: "tool-result", toolCallId: call.call.toolCallId, toolName: "read", output: { type: "error-text", value: "Tool execution interrupted" } }] }, ALSO]
          : [ASK, assistant("Waiting.\n\nHello."), ALSO]
        resume()
        const resumed = await step(listed)
        // Cursor's own end counts what it had taken as answered.
        expect(resumed).toMatchObject(how.startsWith("by Cursor itself") && does !== "nothing yet" ? ASKED : { runs: 1, text: "Reply 2." })
      })
    }
  }

  it("when the model had read a shell's end before the Stop", async () => {
    await readsEnds(["sh_1"], (run) => run.say("Built."))
    await waitUntil(() => onScreen.endsWith("Built."))
    onCancel = (run) => run.end()
    await stop()
    await settleRunSavesForTests()
    resume()
    expect(await step(WOKEN)).toMatchObject(ASKED)
  })

  it("when the model had answered it all, and the Stop came before OpenCode's own step", async () => {
    await answered()
    await stop()
    resume()
    expect(await step(LISTED)).toMatchObject(ASKED)
  })

  it("when it had answered a shell's end, and the Stop came before the wake", async () => {
    await (await readsEnds(["sh_1"], builds)).done
    await stop()
    resume()
    expect(await step(WOKEN)).toMatchObject(ASKED)
  })

  it("also when no Stop was heard of", async () => {
    await answered()
    await Bun.sleep(2)
    resume()
    expect(await step(LISTED)).toMatchObject(ASKED)
  })

  it("also when it comes while a Run works that then answers the message", async () => {
    const { run, done } = await working()
    await Bun.sleep(2)
    resume()
    run.say("Hello.")
    run.end()
    await done
    expect(await step(LISTED)).toMatchObject(ASKED)
  })

  it("also when it comes behind a step that ended without a word", async () => {
    await answered()
    expect(await step(LISTED)).toMatchObject(SILENT)
    resume()
    expect(await step([...LISTED, assistant("Already answered.", "reasoning")])).toMatchObject({ text: "Reply 2.", runs: 1 })
  })

  it("and the Run it opened can answer a mid-turn message for good", async () => {
    await stop()
    resume()
    await answered()
    expect(await step(LISTED)).toMatchObject(SILENT)
  })
})

describe("OpenCode's own step for a message sent mid-turn", () => {
  it("ends without a word once the model answered it, and the message stays out of the next turn", async () => {
    await answered()
    expect(await step(LISTED)).toMatchObject(SILENT)
    const next = await step([...LISTED, assistant("Already answered.", "reasoning"), user("What next?")])
    expect(next).toMatchObject({ runs: 1, finish: "stop" })
    expect(next.asked).toContain("What next?")
    expect(next.asked).not.toContain("Also say hello.")
  })

  it("keeps the message out of the next turn after a restart too", async () => {
    await answered()
    await step(LISTED)
    await forgetEverything()
    const next = await step([...LISTED, assistant("Already answered.", "reasoning"), user("What next?")])
    expect(next.asked).toContain("What next?")
    expect(next.asked).not.toContain("Also say hello.")
  })

  it.each([
    ["no text followed", () => {}],
    ["only reasoning followed", (run: Run) => run.think("They want a greeting.")],
    ["only blank text followed", (run: Run) => run.say("\n\n")],
    ["a call of Cursor's own followed the text", (run: Run) => { run.say("Hello."); run.own() }],
  ])("asks for text as before when %s", async (_why, goesOn) => {
    const { run, done } = await working()
    goesOn(run)
    run.end()
    const { text } = await done as Awaited<ReturnType<typeof step>>
    expect(await step([ASK, assistant(text), ALSO])).toMatchObject(ASKED)
  })

  it("asks as before when one of two messages has no id", async () => {
    const { run, done } = await working()
    const bye = user("And bye.")
    announceHostSteer({ sessionID: SESSION, inboxID: idOf(bye), text: "And bye." })
    await waitUntil(() => run.injections.length === 2)
    run.take()
    run.say("Hello.")
    run.end()
    await done
    expect(await step([...LISTED, bye], TOP, bye)).toMatchObject(ASKED)
    expect(await step([...LISTED, bye])).toMatchObject(SILENT)
  })

  it("asks as before when the last of two messages got no answer", async () => {
    const { run, done } = await working()
    run.say("Hello.")
    announceHostSteer({ sessionID: SESSION, inboxID: "msg_And bye.", text: "And bye." })
    await waitUntil(() => run.injections.length === 2)
    run.take()
    run.end()
    await done
    expect(await step([...LISTED, user("And bye.")])).toMatchObject(ASKED)
  })

  it.each([
    ["a subagent", { ...TOP, "x-opencode-parent-session-id": "ses_parent" }, true],
    ["OpenCode 1.x", { "x-opencode-session-id": SESSION }, true],
    ["a host that gives no message ids", TOP, false],
  ] as const)("asks as before for %s", async (_who, headers, withIds) => {
    await answered()
    expect(await step(LISTED, headers, withIds)).toMatchObject(ASKED)
  })

  it("asks as before while a safety-filter stop waits for a reply", async () => {
    await answered()
    rememberModelFallbackStop(SESSION, { message: "Stopped.", unrecordedTools: [] } as never)
    expect(await step(LISTED)).toMatchObject(ASKED)
  })

  it("asks as before after a restart", async () => {
    await answered()
    await forgetEverything()
    expect(await step(LISTED)).toMatchObject(ASKED)
  })

  it("opens a Run for what came with it", async () => {
    await answered()
    const next = await step([...LISTED, user("What next?")])
    expect(next).toMatchObject({ runs: 1, text: "Reply 2." })
    expect(next.asked).not.toContain("Also say hello.")
  })
})

describe("a step with a mid-turn message and the report of a shell whose end an earlier Run had answered", () => {
  /** A Run answers the shell's end; the next one takes the message, then `goesOn`. */
  async function both(goesOn: (run: Run) => void): Promise<LanguageModelV3Prompt> {
    await (await readsEnds(["sh_1"], builds)).done
    const asked = [...BUILT, user("Go on.")]
    const { run, done } = await working(undefined, asked)
    goesOn(run)
    run.end()
    return [...asked, assistant((await done as Awaited<ReturnType<typeof step>>).text), ALSO, report("sh_1")]
  }

  it("ends without a word when the model answered both", async () => {
    const listed = await both((run) => run.say("Hello."))
    expect(await step(listed)).toMatchObject(SILENT)
    const next = await step([...listed, assistant("Already answered.", "reasoning"), user("What next?")])
    expect(next.asked).toContain("What next?")
    expect(next.asked).not.toMatch(/Also say hello|-OK/)
  })

  it("asks as before when no text followed the message", async () => {
    expect(await step(await both(() => {}))).toMatchObject(ASKED)
  })

  it("asks as before when the message has no id", async () => {
    expect(await step(await both((run) => run.say("Hello.")), TOP, false)).toMatchObject(ASKED)
  })
})

describe("what goes on is never cut off by what was answered", () => {
  const RELOADED = "The location reloaded while you were working. The user did not stop the turn or reject the tool use. Continue from where you left off without repeating completed work."
  const RESTARTED = "The server restarted while you were working. Continue from where you left off without repeating completed work."
  const wrapped = (text: string) => `<system-update>\n${text}\n</system-update>`
  const child = '<background-result kind="subagent" id="ses_c" state="completed">\nCHILD-DONE\n</background-result>'

  describe.each([["a reload", RELOADED], ["a restart", RESTARTED], ["a wrapped reload note", wrapped(RELOADED)]])("%s", (_what, text) => {
    const note = user(text)
    const goesOn = async (listed: LanguageModelV3Prompt) => {
      const next = await step(listed)
      expect(next).toMatchObject({ runs: 1, finish: "stop", text: expect.stringMatching(/^Reply/) })
      expect(next.asked).toContain("Continue from where you left off")
      expect(next.asked).not.toContain("Also say hello.")
    }

    it("beside an answered message", async () => {
      await answered()
      await goesOn([...LISTED, note])
    })
    it("in front of an answered message", async () => {
      await answered()
      await goesOn([...LISTED.slice(0, -1), note, ALSO])
    })
    it("beside a shell's report the model had read", async () => {
      await (await readsEnds(["sh_1"], builds)).done
      await goesOn([...WOKEN, note])
    })
    it("in front of a shell's report the model had read", async () => {
      await (await readsEnds(["sh_1"], builds)).done
      await goesOn([...BUILT, note, report("sh_1")])
    })
    it("beside both", async () => {
      await (await readsEnds(["sh_1"], builds)).done
      const asked = [...BUILT, user("Go on.")]
      const { run, done } = await working(undefined, asked)
      run.say("Hello.")
      run.end()
      await goesOn([...asked, assistant((await done as Awaited<ReturnType<typeof step>>).text), ALSO, report("sh_1"), note])
    })
  })

  it.each([["whose Run Cursor still ended by itself", true], ["and its Run with it", false]])("a tool a reload cut off, %s", async (_how, itself) => {
    const file = path.join(root, "notes.txt")
    fs.writeFileSync(file, "notes")
    const { run, done } = await working()
    run.say("Hello.")
    run.read(file, 1)
    const { call } = await done as Awaited<ReturnType<typeof step>>
    if (itself) {
      const held = sessionManager.findOpenByOpenCodeSessionId(SESSION)!
      sessionManager.abandonPending(held)
      onCancel = (cut) => cut.end()
      expect(await drainSessionUntilTurnEnded(held, { cancelReason: "reload" })).toBe("turn-ended")
    }
    expect(earlySteerRecords(SESSION).map(({ answered }) => answered)).toEqual([itself])
    sessionManager.dispose()
    await settleRunSavesForTests()
    const cut = { callID: call!.toolCallId, status: "error", failure: { type: "tool.interrupted", text: "The location shut down" } }
    const next = await step([ASK,
      { role: "assistant", content: [{ type: "text", text: "Waiting.\n\nHello." }, { type: "tool-call", toolCallId: call!.toolCallId, toolName: "read", input: {} }] },
      { role: "tool", content: [{ type: "tool-result", toolCallId: call!.toolCallId, toolName: "read", output: { type: "error-text", value: "The location shut down" }, providerOptions: { cursor: { opencodeToolResult: cut } } }] },
      ALSO, user(RELOADED)])
    expect(next).toMatchObject({ runs: 1, finish: "stop", text: "Reply 2." })
    if (itself) {
      expect(next.asked).toContain(RELOADED)
      expect(next.asked).not.toContain("Also say hello.")
    } else expect(next.asked).toContain("Also say hello.")
  })

  it.each([["bare", child], ["wrapped", wrapped(child)], ["escaped", wrapped(child.replaceAll("<", "&lt;").replaceAll(">", "&gt;"))]])("an unread report beside a read one, %s", async (_how, text) => {
    await (await readsEnds(["sh_1"], builds)).done
    expect(await step([...WOKEN, user(text)])).toMatchObject({ runs: 1, asked: expect.stringContaining("CHILD-DONE") })
  })

  it("but a turn stopped as it went on doesn't go on when a read report comes", async () => {
    await (await readsEnds(["sh_1"], builds)).done
    const cut = [...BUILT, user(RELOADED)]
    const at = runs.length
    opening = [() => {}]
    const done = step(cut).catch((error: Error) => error)
    await waitUntil(() => runs.length > at && !!sessionManager.findOpenByOpenCodeSessionId(SESSION))
    await stop()
    await Promise.all([done, settleRunSavesForTests()])
    expect(await step([...cut, report("sh_1")])).toMatchObject(ASKED)
    resume()
    expect(await step([...cut, report("sh_1")])).toMatchObject({ runs: 1, text: "Reply 3." })
  })
})

describe("a turn a reload cut off after an earlier Stop", () => {
  const RELOADED = "The location reloaded while you were working. The user did not stop the turn or reject the tool use. Continue from where you left off without repeating completed work."
  const woke = (id: string) => user(`<background-result kind="subagent" id="${id}" state="completed">\n${id}-DONE\n</background-result>`)

  it("never ends without a word when a report woke it", async () => {
    await stoppedTurn([ASK], "Working.")
    const asked = [ASK, assistant("Working."), woke("ses_c")]
    const { done } = await readsEnds(["sh_1"], builds, asked)
    const listed = [...asked, assistant((await done as Awaited<ReturnType<typeof step>>).text), woke("ses_d")]
    const at = runs.length
    opening = [(run) => run.say("Looking.")]
    const cut = step(listed).catch((error: Error) => error)
    await waitUntil(() => runs.length > at && onScreen === "Looking.")
    sessionManager.dispose()
    await Promise.all([cut, settleRunSavesForTests()])
    expect(await step([...listed, assistant("Looking."), report("sh_1"), user(RELOADED)])).toMatchObject(ASKED)
  })

  it.each([["beside a read report", [report("sh_1")]], ["alone", []]])("says why it goes on, %s, when the message in front was stopped", async (_what, reports) => {
    await (await readsEnds(["sh_1"], builds)).done
    const third = user("Now the third.")
    await stoppedTurn([...BUILT, third])
    await Bun.sleep(2)
    noteSentMessage(SESSION, "msg_withdrawn")
    const next = await step([...BUILT, third, ...reports, user(RELOADED)])
    expect(next.runs).toBe(1)
    expect(next.asked).toContain(RELOADED)
  })
})

describe("a message sent again after an undo and compacted before it goes out", () => {
  const COMPACTION = { [CURSOR_COMPACTION_OPTION]: true, [CURSOR_COMPACTION_HOOK_OPTION]: "hook" }
  const SUMMARY = user("<conversation-checkpoint>\nHistory.\n\n<summary>\nThe user asked to wait for the build and to say hello. Both were done, and nothing else is open in this conversation. All earlier details were summarized accurately for the next turn.\n</summary>\n</conversation-checkpoint>")
  async function goesOut(listed: LanguageModelV3Prompt, message: Message) {
    const again = sameWords(message)
    await step([...listed, again], TOP, true, COMPACTION)
    const next = await step([SUMMARY])
    expect(next.runs).toBe(1)
    expect(next.asked).toContain((message.content[0] as { text: string }).text)
  }

  it("reaches the model when its turn had been an ordinary one", async () => {
    const third = user("Now the third.")
    await step([ASK])
    await step([ASK, assistant("Reply 1."), third])
    await goesOut([ASK, assistant("Reply 1.")], third)
  })

  it("reaches the model when its turn had ended on a report's silent step", async () => {
    const third = user("Now the third.")
    await step([ASK])
    const front = [ASK, assistant("Reply 1.")]
    const { text } = await (await readsEnds(["sh_1"], builds, [...front, third])).done as Awaited<ReturnType<typeof step>>
    expect(await step([...front, third, assistant(text), report("sh_1")])).toMatchObject(SILENT)
    await goesOut(front, third)
  })

  it("reaches the model when it was a mid-turn message undone alone", async () => {
    await answered()
    expect(await step(LISTED)).toMatchObject(SILENT)
    await goesOut(LISTED.slice(0, -1), ALSO)
  })
})

describe("a scheduled turn with a silent step", () => {
  const PREFIX = "[Host: scheduled task"
  const SCHEDULED = user(`${PREFIX} "a"]\n\nCheck the page.`)
  const SETTLED = assistant("Already answered.", "reasoning")
  const child = '<background-result kind="subagent" id="ses_c" state="completed">\nCHILD-DONE\n</background-result>'
  const wrapped = (text: string) => `<system-update>\n${text}\n</system-update>`
  const forms: Array<[string, string]> = [["bare", child], ["wrapped", wrapped(child)], ["escaped", wrapped(child.replaceAll("<", "&lt;").replaceAll(">", "&gt;"))]]
  /** Cursor asks once more after a reply without text, so the total is that of two requests. */
  const quietly = (run: Run) => {
    run.think("Nothing to report.")
    run.saveAt(1000)
    run.send({ turn_ended: { input_tokens: 1990, output_tokens: 10 } })
    run.close()
  }
  beforeEach(() => { process.env.CURSOR_QUIET_TURN_PROMPT_PREFIX = PREFIX })
  afterEach(() => { delete process.env.CURSOR_QUIET_TURN_PROMPT_PREFIX })

  async function silentStep(): Promise<LanguageModelV3Prompt> {
    await (await readsEnds(["sh_1"], builds, [SCHEDULED])).done
    const listed = [SCHEDULED, assistant("Waiting.\n\nBuilt."), report("sh_1")]
    expect(await step(listed)).toMatchObject(SILENT)
    return [...listed, SETTLED]
  }

  it("lets the next scheduled turn end quietly", async () => {
    const listed = await silentStep()
    opening = [quietly]
    expect(await step([...listed, SCHEDULED])).toMatchObject({ runs: 1, text: "", finish: "error" })
  })

  it.each(forms)("asks for a reply to a report that comes after it, %s", async (_how, text) => {
    const listed = await silentStep()
    opening = [quietly]
    expect(await step([...listed, user(text)])).toMatchObject({ runs: 1, finish: "stop", asked: expect.stringContaining("CHILD-DONE") })
  })

  it.each(forms)("asks for a reply to a report that comes with the next scheduled prompt, %s", async (_how, text) => {
    const listed = await silentStep()
    opening = [quietly]
    expect(await step([...listed, user(text), SCHEDULED])).toMatchObject({ runs: 1, finish: "stop", asked: expect.stringContaining("CHILD-DONE") })
  })

  it.each(forms)("asks for a reply to an unread report in the same step, %s", async (_how, text) => {
    await (await readsEnds(["sh_1"], builds, [SCHEDULED])).done
    opening = [quietly]
    expect(await step([SCHEDULED, assistant("Waiting.\n\nBuilt."), user(text), report("sh_1")])).toMatchObject({ runs: 1, finish: "stop", asked: expect.stringContaining("CHILD-DONE") })
  })
})

describe("a step that ended without a word", () => {
  const SETTLED = [...LISTED, assistant("Already answered.", "reasoning")]

  it("doesn't hide that a later turn was undone", async () => {
    await answered()
    await step(LISTED)
    const next = await step([...SETTLED, user("Delete the backups.")])
    expect(next.asked).not.toContain("Wait for the build.")
    const undone = await step([...SETTLED, user("Say hi.")])
    // The conversation is rebuilt from what the host still lists.
    expect(undone.asked).toContain("Wait for the build.")
    expect(undone.asked).toContain("Say hi.")
  })

  it("doesn't hide that its message was undone", async () => {
    await answered()
    await step(LISTED)
    const undone = await step([ASK, assistant("Waiting.\n\nHello."), user("Say hi.")])
    expect(undone.asked).toContain("Wait for the build.")
    expect(undone.asked).not.toContain("Also say hello.")
    const next = await step([ASK, assistant("Waiting.\n\nHello."), user("Say hi."), assistant(undone.text), user("And then?")])
    expect(next.asked).not.toContain("Wait for the build.")
  })

  describe("doesn't hide that its message was undone", () => {
    const SILENT_STEP = assistant("Already answered.", "reasoning")
    const CHILD = user('<background-result kind="subagent" id="ses_c" state="completed">\nCHILD-DONE\n</background-result>')
    const ANSWERED = [ASK, assistant("Waiting.\n\nHello.")]
    /** One Run answers a shell's end and the message. */
    async function answersBoth() {
      const { done } = await readsEnds(["sh_1"], () => {})
      const run = runs.at(-1)!
      await waitUntil(() => announceHostSteer({ sessionID: SESSION, inboxID: idOf(ALSO), text: "Also say hello." }) !== false)
      await waitUntil(() => run.injections.length === 1)
      run.take()
      run.say("Hello.")
      run.end()
      expect(await done).toMatchObject({ text: "Waiting.\n\nHello." })
    }
    async function rebuilds(listed: LanguageModelV3Prompt) {
      const next = await step([...listed, user("Say hi.")])
      expect(next.asked).toContain("Wait for the build.")
      expect(next.asked).toContain("Say hi.")
      expect(next.asked).not.toContain("Also say hello.")
    }

    it("after a restart", async () => {
      await answered()
      expect(await step(LISTED)).toMatchObject(SILENT)
      await forgetEverything()
      await rebuilds(ANSWERED)
    })

    it("after a restart, when a shell's report was in its step", async () => {
      await answersBoth()
      expect(await step([...LISTED, report("sh_1")])).toMatchObject(SILENT)
      await forgetEverything()
      await rebuilds(ANSWERED)
    })

    it("when a shell's report had ended without a word before it, and is undone too", async () => {
      await answersBoth()
      expect(await step([...ANSWERED, report("sh_1")])).toMatchObject(SILENT)
      expect(await step([...ANSWERED, report("sh_1"), SILENT_STEP, ALSO])).toMatchObject(SILENT)
      await rebuilds(ANSWERED)
    })

    it("when a shell's report comes after the undo", async () => {
      await answersBoth()
      expect(await step(LISTED)).toMatchObject(SILENT)
      const woken = await step([...ANSWERED, report("sh_1")])
      expect(woken.runs).toBe(1)
      expect(woken.asked).toContain("Wait for the build.")
      expect(woken.asked).not.toContain("Also say hello.")
    })

    it.each([["message", "", user("Now the third.")], ["message", "Working on it.", user("Now the third.")], ["report", "", CHILD], ["report", "Working on it.", CHILD]])(
      "when a %s's turn was stopped after it (%p) and is undone too", async (_what, text, third) => {
        await answered()
        expect(await step(LISTED)).toMatchObject(SILENT)
        await stoppedTurn([...LISTED, SILENT_STEP, third], text)
        await rebuilds(ANSWERED)
      })

    it("from a compaction", async () => {
      await answered()
      await step(LISTED)
      const before = runs.length
      await step(ANSWERED, TOP, true, { [CURSOR_COMPACTION_OPTION]: true, [CURSOR_COMPACTION_HOOK_OPTION]: "hook" })
      const imported = runs.slice(before).map(({ text }) => text).join("\n")
      expect(imported).toContain("Wait for the build.")
      expect(imported).not.toContain("Also say hello.")
    })
  })

  it.each([
    ["another message comes with it", [...LISTED, user("What next?")]],
    ["an unread report comes with it", [...LISTED, user('<background-result kind="subagent" id="ses_c" state="completed">\nCHILD-DONE\n</background-result>')]],
    ["a report comes after it", [...SETTLED, user('<background-result kind="subagent" id="ses_c" state="completed">\nCHILD-DONE\n</background-result>')]],
  ])("keeps the conversation when %s", async (_what, listed) => {
    await answered()
    if (listed.length > 4) await step(LISTED)
    const next = await step(listed)
    expect(next.runs).toBe(1)
    expect(next.asked).not.toContain("Wait for the build.")
  })

  it("is taken for undone when its message is listed again without it, which gets a Run", async () => {
    await answered()
    expect(await step(LISTED)).toMatchObject(SILENT)
    const next = await step(LISTED)
    expect(next).toMatchObject({ runs: 1, text: "Reply 2." })
    expect(next.asked).toContain("Wait for the build.")
    expect(next.asked).toContain("Also say hello.")
  })

  it("keeps the conversation when two answered messages are listed one after the other", async () => {
    const { run, done } = await working()
    const bye = user("And bye.")
    announceHostSteer({ sessionID: SESSION, inboxID: idOf(bye), text: "And bye." })
    await waitUntil(() => run.injections.length === 2)
    run.take()
    run.say("Hello.")
    run.end()
    await done
    expect(await step(LISTED)).toMatchObject(SILENT)
    expect(await step([...SETTLED, bye])).toMatchObject(SILENT)
    const next = await step([...SETTLED, bye, assistant("Already answered.", "reasoning"), user("What next?")])
    expect(next.runs).toBe(1)
    expect(next.asked).not.toContain("Wait for the build.")
  })

  describe.each([["another message", false], ["the same words", true]])("behind another one, for %s", (_what, same) => {
    const second = same ? sameWords(ALSO) : user("And bye.")
    const BOTH = [...SETTLED, second, assistant("Already answered.", "reasoning")]
    async function twoSilent() {
      const { run, done } = await working()
      announceHostSteer({ sessionID: SESSION, inboxID: idOf(second), text: (second.content[0] as { text: string }).text })
      await waitUntil(() => run.injections.length === 2)
      run.take()
      run.say("Hello.")
      run.end()
      await done
      expect(await step(LISTED)).toMatchObject(SILENT)
      expect(await step([...SETTLED, second])).toMatchObject(SILENT)
    }
    it.each([["", false], [", after a restart", true]])("doesn't hide that it was undone%s", async (_how, restarts) => {
      await twoSilent()
      if (restarts) await forgetEverything()
      expect((await step([...SETTLED, user("Say hi.")])).asked).toContain("Wait for the build.")
    })
    it.each([["", false], [", after a restart", true]])("keeps the conversation%s", async (_how, restarts) => {
      await twoSilent()
      if (restarts) await forgetEverything()
      expect((await step([...BOTH, user("What next?")])).asked).not.toContain("Wait for the build.")
    })
  })

  it.each([["", false], [", after a restart", true]])("keeps the conversation when the turn behind it was stopped%s", async (_how, restarts) => {
    await answered()
    await step(LISTED)
    const third = user("Now the third.")
    await stoppedTurn([...SETTLED, third], "Working on it.")
    if (restarts) await forgetEverything()
    expect((await step([...SETTLED, third, assistant("Working on it."), user("What next?")])).asked).not.toContain("Wait for the build.")
  })

  it("keeps the conversation when it was a report's, after a restart", async () => {
    await (await readsEnds(["sh_1"], builds)).done
    expect(await step(WOKEN)).toMatchObject(SILENT)
    await forgetEverything()
    expect((await step([...WOKEN, assistant("Already answered.", "reasoning"), user("What next?")])).asked).not.toContain("Wait for the build.")
  })

  it("doesn't forget the receipt of a message still to be listed for an older one in the same words without an id", async () => {
    const older = user("Also say hello.")
    const again = sameWords(ALSO)
    await step([older], TOP, older)
    const asked = [older, assistant("Reply 1."), ASK]
    const { done } = await readsEnds(["sh_1"], () => {}, asked)
    const run = runs.at(-1)!
    await waitUntil(() => announceHostSteer({ sessionID: SESSION, inboxID: idOf(again), text: "Also say hello." }) !== false)
    await waitUntil(() => run.injections.length === 1)
    run.take()
    run.say("Hello.")
    run.end()
    const { text } = await done as Awaited<ReturnType<typeof step>>
    // As after a restart, whose ids are gone.
    forgetSentMessages()
    const listed = [...asked, assistant(text), report("sh_1")]
    expect(await step(listed, TOP, older)).toMatchObject(SILENT)
    expect(await step([...listed, assistant("Already answered.", "reasoning"), again], TOP, older)).toMatchObject(SILENT)
  })

  it("is saved once", async () => {
    await answered()
    let saves = 0
    setConversationPersistenceHookForTests((phase) => { if (phase === "before-write") saves++ })
    try {
      expect(await step(LISTED)).toMatchObject(SILENT)
    } finally {
      setConversationPersistenceHookForTests(undefined)
    }
    expect(saves).toBe(1)
  })

  it("costs one rebuild when the host drops its reasoning", async () => {
    await answered()
    await step(LISTED)
    const next = await step([...LISTED, user("What next?")])
    expect(next).toMatchObject({ runs: 1 })
    const later = await step([...LISTED, user("What next?"), assistant(next.text), user("And then?")])
    expect(later.asked).not.toContain("Wait for the build.")
  })

  it("doesn't take the same words for its message when the host doesn't say the new one's id", async () => {
    await answered()
    await step(LISTED)
    const again = sameWords(ALSO)
    const next = await step([...SETTLED, again], TOP, again)
    expect(next).toMatchObject({ runs: 1, text: "Reply 2." })
  })

  it.each([["with", true], ["without", false]])("answers nothing new once a later turn was stopped: the same words, %s an id", async (_how, named) => {
    await answered()
    await step(LISTED)
    const third = [...SETTLED, user("Now the third.")]
    await stoppedTurn(third)
    const again = sameWords(ALSO)
    const next = await step([...third, again], TOP, named || again)
    expect(next).toMatchObject({ runs: 1, text: "Reply 3." })
    expect(next.asked).toContain("Also say hello.")
  })

  it("nor when the Run that took the message was stopped itself", async () => {
    const { run, done } = await working()
    run.say("Hello.")
    await waitUntil(() => onScreen.endsWith("Hello."))
    onCancel = (cut) => cut.end()
    await stop()
    await Promise.all([done, settleRunSavesForTests()])
    const third = [...LISTED, user("Now the third.")]
    await stoppedTurn(third, "Working on it.")
    const again = sameWords(ALSO)
    const next = await step([...third, assistant("Working on it."), again], TOP, again)
    expect(next).toMatchObject({ runs: 1, text: "Reply 3." })
  })

  describe("loses no message that is still listed when only the one behind it is undone", () => {
    const BYE = user("And bye.")
    /** One Run answers both messages, and their step ends without a word. */
    async function answersTwo(front: LanguageModelV3Prompt, run: Run, done: Promise<unknown>) {
      announceHostSteer({ sessionID: SESSION, inboxID: idOf(BYE), text: "And bye." })
      await waitUntil(() => run.injections.length === 2)
      run.take()
      run.say("Hello.")
      run.end()
      await done
      expect(await step([...front, ALSO, BYE])).toMatchObject(SILENT)
    }
    async function keepsAlso(front: LanguageModelV3Prompt) {
      const next = await step([...front, ALSO, user("Say hi.")])
      expect(next).toMatchObject({ runs: 1, finish: "stop" })
      for (const words of ["Wait for the build.", "Also say hello.", "Say hi."]) expect(next.asked).toContain(words)
      expect(next.asked).not.toContain("And bye.")
    }
    const FRONT = LISTED.slice(0, -1)
    const endings: Array<[string, (run: Run) => void]> = [
      ["ended by itself", (run) => run.end()],
      ["ended by the cancel", (run) => { run.save(); run.close("canceled") }],
      ["lost its connection", (run) => run.close()],
      ["never ended", () => {}],
    ]
    it.each([["", false], [", after a restart", true]])("behind a tool's result, once a read report's step has ended%s", async (_how, restarts) => {
      const file = path.join(root, "notes.txt")
      fs.writeFileSync(file, "NOTES")
      await (await readsEnds(["sh_1"], builds)).done
      await Bun.sleep(2)
      const run = () => runs[1]!
      opening = [(run) => { run.say("Reading."); run.read(file, 1) }]
      const asked = [...BUILT, user("Go on.")]
      const { call } = await step(asked)
      const front: LanguageModelV3Prompt = [...asked,
        { role: "assistant", content: [{ type: "text", text: "Reading." }, { type: "tool-call", toolCallId: call!.toolCallId, toolName: "read", input: {} }] },
        { role: "tool", content: [{ type: "tool-result", toolCallId: call!.toolCallId, toolName: "read", output: { type: "text", value: "NOTES" } }] }]
      // OpenCode lists what came while the tool ran with its result.
      const done = step([...front, ALSO, BYE])
      await waitUntil(() => run().injections.length === 2)
      for (const injection_id of run().injections) run().send({ context_injection_state: { injection_id, state: { delivered: { step: 2 } } } })
      run().say("Hello.")
      run().end()
      const { text } = await done
      expect(await step([...front, ALSO, BYE, assistant(text), report("sh_1")])).toMatchObject(SILENT)
      if (restarts) await forgetEverything()
      await keepsAlso(front)
    })

    for (const restarts of [false, true]) {
      const after = restarts ? ", after a restart" : ""
      it(`right behind the silent step${after}`, async () => {
        const { run, done } = await working()
        await answersTwo(FRONT, run, done)
        if (restarts) await forgetEverything()
        await keepsAlso(FRONT)
      })
      it.each(endings)(`behind a stopped turn whose Run %s${after}`, async (_how, ending) => {
        const { run, done } = await working()
        await answersTwo(FRONT, run, done)
        await stoppedTurn([...FRONT, ALSO, BYE, assistant("Already answered.", "reasoning"), user("Now the third.")], "", ending)
        if (restarts) await forgetEverything()
        await keepsAlso(FRONT)
      })
    }
  })

  it("is not taken for undone while another message of its Run still waits at the host", async () => {
    const { run, done } = await working()
    announceHostSteer({ sessionID: SESSION, inboxID: "msg_And bye.", text: "And bye." })
    await waitUntil(() => run.injections.length === 2)
    run.take()
    run.say("Hello.")
    run.end()
    await done
    expect(await step(LISTED)).toMatchObject(SILENT)
    expect((await step([...SETTLED, user("What next?")])).asked).not.toContain("Wait for the build.")
  })

  it("is not how a report ends when everything before it was undone", async () => {
    await (await readsEnds(["sh_1"], builds)).done
    // Nothing the model said is left to compare with. What the turn in its place takes itself counts.
    const instead = user("Say hi.")
    const { done } = await readsEnds(["sh_2"], (run) => { run.say("Built instead."); run.end() }, [instead])
    const listed = [instead, assistant((await done as Awaited<ReturnType<typeof step>>).text)]
    expect(await step([...listed, report("sh_1")])).toMatchObject(ASKED)
    expect(await step([...listed, report("sh_1"), report("sh_2")])).toMatchObject(ASKED)
    expect(await step([...listed, report("sh_2")])).toMatchObject(SILENT)
  })

  it("is not taken for undone once a summary stands in place of its message", async () => {
    await answered()
    await step(LISTED)
    const { text } = await step(SETTLED, TOP, true, { [CURSOR_COMPACTION_OPTION]: true, [CURSOR_COMPACTION_HOOK_OPTION]: "hook" })
    expect(text).toContain("say hello")
    const summary = user(`<conversation-checkpoint>\nHistory.\n\n<summary>\n${text}\n</summary>\n</conversation-checkpoint>`)
    const next = await step([summary, user("What next?")])
    expect(next.asked).toContain("What next?")
    // Cursor's conversation holds the summary.
    expect(next.asked).not.toContain("conversation-checkpoint")
  })

  it("is not how a report ends whose answer was undone", async () => {
    await (await readsEnds(["sh_0"], builds)).done
    const first: LanguageModelV3Prompt = [ASK, assistant("Waiting.\n\nBuilt.")]
    await step([...first, user("What next?")])
    await (await readsEnds(["sh_1"], (run) => { run.say("Built again."); run.end() }, [...first, user("Build again.")])).done
    // What the turn in its place takes itself counts.
    const { done } = await readsEnds(["sh_2"], (run) => { run.say("Built instead."); run.end() }, [...first, user("Say hi.")])
    const instead = await done as Awaited<ReturnType<typeof step>>
    expect(instead.asked).toContain("Wait for the build.")
    const listed = [...first, user("Say hi."), assistant(instead.text)]
    expect(await step([...listed, report("sh_1")])).toMatchObject(ASKED)
    expect(await step([...listed, report("sh_2")])).toMatchObject(SILENT)
  })

  it("is the end of a history Cursor was given, and doesn't make the next turn rebuild it", async () => {
    const fork = { "x-opencode-session": "ses_fork", "x-opencode-session-id": "ses_fork" }
    await answered()
    await step(LISTED)
    const first = await step([...SETTLED, user("What next?")], fork)
    expect(first.asked).toMatch(/Also say hello\.[^]*<assistant>\n\(Already answered above\.\)[^]*What next\?/)
    const second = await step([...SETTLED, user("What next?"), assistant(first.text), user("And then?")], fork)
    expect(second.asked).toContain("And then?")
    expect(second.asked).not.toContain("Wait for the build.")
  })
})

describe("the wake for a shell's end the model has read", () => {
  it("ends without a word once the model wrote after reading it, and the report stays out of the next turn", async () => {
    await (await readsEnds(["sh_1", "sh_2"], builds)).done
    expect(await step([...WOKEN, report("sh_2")])).toMatchObject(SILENT)
    const next = await step([...WOKEN, report("sh_2"), assistant("Already answered.", "reasoning"), user("What next?")])
    expect(next.asked).toContain("What next?")
    expect(next.asked).not.toContain("-OK")
  })

  it("asks as before when no text followed", async () => {
    await (await readsEnds(["sh_1"], (run) => run.end())).done
    expect(await step([ASK, assistant("Waiting."), report("sh_1")])).toMatchObject(ASKED)
  })

  it("asks as before when the Run that read it ended on a tool's result, also behind one that was answered", async () => {
    await (await readsEnds(["sh_1"], builds)).done
    const file = path.join(root, "notes.txt")
    fs.writeFileSync(file, "notes")
    const { done } = await readsEnds(["sh_2"], (run) => { run.say("One more look."); run.read(file, 9) }, [...BUILT, user("Go on.")])
    const { text, call } = await done as Awaited<ReturnType<typeof step>>
    const run = runs.at(-1)!
    const listed: LanguageModelV3Prompt = [...BUILT, user("Go on."),
      { role: "assistant", content: [{ type: "text", text }, { type: "tool-call", toolCallId: call!.toolCallId, toolName: "read", input: { filePath: file } }] },
      { role: "tool", content: [{ type: "tool-result", toolCallId: call!.toolCallId, toolName: "read", output: { type: "text", value: "1: notes" } }] }]
    const ending = step(listed)
    await waitUntil(() => run.results === 2)
    run.end()
    expect(await ending).toMatchObject({ text: "", runs: 0 })
    // OpenCode asks for the text that step lacks, and another Run gives it.
    listed.push(user("Your previous response had no visible output. Continue and produce a visible response."))
    const reply = await step(listed)
    expect(reply.runs).toBe(1)
    expect(await step([...listed, assistant(reply.text), report("sh_2")])).toMatchObject(ASKED)
  })

  it.each([
    ["the end was read outside a call", async (run: Run, record: string) => { run.read(record, 2, false); await waitUntil(() => run.results === 2) }],
    ["a message was added", (run: Run) => run.send({ user_message_appended: { user_message: { text: "More.", message_id: "m" } } })],
  ])("asks as before when the text came before %s", async (_what, last) => {
    const { done, records } = await readsEnds(["sh_1"], (run) => run.say("Built."))
    await last(runs.at(-1)!, records[0]!)
    runs.at(-1)!.end()
    await done
    expect(await step(WOKEN)).toMatchObject(ASKED)
  })

  it("goes on from the history Cursor was given for a summary the host didn't keep", async () => {
    await (await readsEnds(["sh_1"], builds)).done
    const settled = [...WOKEN, assistant("Already answered.", "reasoning")]
    await step(settled, TOP, true, { [CURSOR_COMPACTION_OPTION]: true, [CURSOR_COMPACTION_HOOK_OPTION]: "hook" })
    const next = await step([...settled, user("What next?")])
    expect(next.asked).toContain("What next?")
    expect(next.asked).not.toContain("Wait for the build.")
  })

  it.each([
    ["failed", (followUp: Run) => followUp.close("invalid_argument")],
    ["ended without text", (followUp: Run) => followUp.end()],
  ])("asks as before when the Run went on with a message Cursor had not taken, and that %s", async (how, goesOn) => {
    const file = path.join(root, "notes.txt")
    fs.writeFileSync(file, "notes")
    const { done } = await readsEnds(["sh_1"], (run) => { run.say("Built."); run.read(file, 9) })
    const { text, call } = await done as Awaited<ReturnType<typeof step>>
    const run = runs.at(-1)!
    const listed: LanguageModelV3Prompt = [ASK,
      { role: "assistant", content: [{ type: "text", text }, { type: "tool-call", toolCallId: call!.toolCallId, toolName: "read", input: { filePath: file } }] },
      { role: "tool", content: [{ type: "tool-result", toolCallId: call!.toolCallId, toolName: "read", output: { type: "text", value: "1: notes" } }] }, ALSO]
    const failing = step(listed).catch((error: Error) => error)
    await waitUntil(() => run.injections.length === 1)
    const at = runs.length
    opening = [goesOn]
    run.send({ tool_call_completed: { call_id: "call-9", tool_call: { tool_call_id: "call-9", read_tool_call: { result: { success: { content: "notes" } } } } } })
    run.save()
    run.say("Notes read.")
    run.end()
    const ended = await failing
    expect(ended instanceof Error).toBe(how === "failed")
    if (!(ended instanceof Error)) listed.push(assistant(ended.text))
    expect(runs).toHaveLength(at + 1)
    const later = await step([...listed, user("Go on.")])
    expect(await step([...listed, user("Go on."), assistant(later.text), report("sh_1")])).toMatchObject(ASKED)
  })

  it("asks as before when the user declined the plan of that turn", async () => {
    const { done } = await readsEnds(["sh_1"], (run) => run.say("Built."))
    await waitUntil(() => onScreen.endsWith("Built."))
    sessionManager.findOpenByOpenCodeSessionId(SESSION)!.planReviewDeclined = true
    runs.at(-1)!.end()
    await done
    expect(await step(WOKEN)).toMatchObject(ASKED)
  })

  it("asks as before for a subagent and after a Stop", async () => {
    await (await readsEnds(["sh_1"], builds)).done
    expect(await step(WOKEN, { ...TOP, "x-opencode-parent-session-id": "ses_parent" })).toMatchObject(ASKED)
    await stop()
    expect(await step(WOKEN)).toMatchObject(ASKED)
  })

  it("asks as before beside the note of a shell the session's own command killed", async () => {
    await (await readsEnds(["sh_1"], builds)).done
    startShell("sh_2")
    beginShellKillCall("kill", SESSION, "kill 4242")
    recordNativeShellExit("sh_2", "exited", undefined)
    endShellKillCall("kill")
    expect(await step([...WOKEN, report("sh_2")])).toMatchObject(ASKED)
  })

  it("opens a Run for a report it has not read", async () => {
    await (await readsEnds(["sh_1"], builds)).done
    startShell("sh_2")
    recordNativeShellExit("sh_2", "exited", 0)
    const woken = await step([...WOKEN, report("sh_2")])
    expect(woken).toMatchObject({ runs: 1, text: "Reply 2." })
    expect(woken.asked).toContain("sh_2-OK")
  })
})

it("marks only what the Run itself took as answered", () => {
  const steer = (inboxID: string, run: string) => ({ sessionID: SESSION, inboxID, injectionId: inboxID, run, text: inboxID, delivered: true, checkpointed: false, answered: false })
  recordEarlySteer(steer("one", "run-1"))
  recordEarlySteer(steer("two", "run-2"))
  noteEarlySteersAnswered(SESSION, "run-2", 5)
  expect(earlySteerRecords(SESSION).map(({ answeredIn }) => answeredIn)).toEqual([undefined, 5])
})

it("still knows that a session was stopped or resumed once it no longer lists it", () => {
  resetUserInterventionsForTests()
  noteUserIntervention("ses_old", 100)
  noteUserIntervention("ses_old", 50)
  expect(mayEndSilently("ses_old", { headers: TOP, prompt: [] }, [100])).toBe(false)
  expect(mayEndSilently("ses_old", { headers: TOP, prompt: [] }, [101])).toBe(true)
  for (let index = 0; index < 1_024; index++) noteUserIntervention(`ses_${index}`, 10)
  expect(mayEndSilently("ses_old", { headers: TOP, prompt: [] }, [100])).toBe(false)
  expect(mayEndSilently("ses_old", { headers: TOP, prompt: [] }, [101])).toBe(true)
  expect(mayEndSilently("ses_0", { headers: TOP, prompt: [] }, [11])).toBe(true)
  expect(mayEndSilently("ses_0", { headers: TOP, prompt: [] }, [11, undefined])).toBe(false)
  const note = user("The server restarted while you were working. Continue from where you left off without repeating completed work.")
  expect(mayEndSilently("ses_0", { headers: TOP, prompt: [ASK, note, assistant("Hello."), ALSO] }, [11])).toBe(true)
  expect(mayEndSilently("ses_0", { headers: TOP, prompt: [ASK, assistant("Hello."), note, ALSO] }, [11])).toBe(false)
  resetUserInterventionsForTests()
})
