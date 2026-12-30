import { afterAll, afterEach, beforeAll, beforeEach, describe, it } from "bun:test"
import fs from "node:fs"
import http2 from "node:http2"
import net from "node:net"
import os from "node:os"
import path from "node:path"
import type { LanguageModelV3CallOptions, LanguageModelV3Prompt } from "@ai-sdk/provider"
import { setHostCacheDirOverride } from "../src/context/paths.js"
import { notifyHostInterrupt } from "../src/host-interrupt.js"
import { announceHostSteer, earlySteerRecords, resetHostSteersForTests } from "../src/host-steer.js"
import { createCursor } from "../src/index.js"
import { peekModelFallbackStop } from "../src/model-fallback.js"
import { resetTurnStateForTests, settleRunSavesForTests } from "../src/language-model.js"
import { resetCheckpointsForTests } from "../src/protocol/checkpoint.js"
import { resetConversationBindingsForTests } from "../src/protocol/conversation-bind.js"
import { resetConversationPersistenceForTests } from "../src/protocol/conversation-persistence.js"
import { decodeFramePayload } from "../src/protocol/framing.js"
import { decodeMessage, encodeMessage } from "../src/protocol/messages.js"
import { sessionManager } from "../src/session.js"
import { CURSOR_COMPACTION_HOOK_OPTION, CURSOR_COMPACTION_OPTION, CURSOR_SESSION_GENERATE_OPTION } from "../src/shared.js"
import { forgetStoppedMessages, forgetTurnMessages } from "../src/stopped-request.js"
import { beginShellKillCall, endShellKillCall, markShellCompletionSeen, trackNativeShellNotice } from "../src/shell-completion.js"
import { recordNativeShellExit, registerNativeBackgroundedShell, resetNativeShellViews } from "../src/shell-native.js"
import { cacheHttp2SessionForTests, closeCachedHttp2SessionsForTests } from "../src/transport/connect.js"
import { noteSentMessage } from "../src/host-message-ids.js"
import { hostCall } from "./host-messages.js"
import { hostReader } from "./host-reader.js"
import { seedText } from "./seed-text.js"
import { waitUntil } from "./wait-until.js"

/**
 * Random sequences of what a user, OpenCode and Cursor do around a Stop, against a Cursor that keeps what each
 * checkpoint holds. After every request to it: nothing the user stopped is in the live text, and nothing the user wants
 * is missing from it or marked. A step ends without a word only when the model wrote after all it holds, and never after
 * a Stop or a Resume since then: those get a Run. More seeds: SEEDS=3000 FROM=1000; FAULTS=<file> collects the faults instead of failing.
 */
const SEEDS = Number(process.env.SEEDS ?? 100)
const FROM = Number(process.env.FROM ?? 1)
const FAULTS = process.env.FAULTS

const ORIGIN = "https://agentn.stopped-sequences-test.cursor.sh"
const SESSION = "ses_stopped_sequences"
const SUMMARY = "The user greeted the assistant and discussed the project. All earlier details were summarized accurately for the next turn."
const PNG = "iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAIAAACQkWg2AAAAFklEQVR4nGM4ISdHEmIY1TCqYfhqAADkYgQQ60fIxgAAAABJRU5ErkJggg=="
const PROXY_KEYS = ["HTTPS_PROXY", "https_proxy", "NO_PROXY", "no_proxy"] as const
const savedProxy: Record<string, string | undefined> = {}

type Message = LanguageModelV3Prompt[number]
/**
 * `waiting`: the host has yet to send it. `open`: failed. `stopped`. `carried`: failed, and taken along by a turn that was
 * stopped. `done`: answered. After a Resume, `loose`: stopped last, but no longer live. `forgotten`: stopped before that.
 */
type Status = "waiting" | "open" | "stopped" | "carried" | "done" | "loose" | "forgotten"
/** `atHost`: Cursor took it mid-turn, and it still waited at the host when the Stop came. */
/** `cut`: what was shown of a turn that failed or was stopped. */
type Entry = { id: string; answeredMid?: boolean; cut?: boolean; message: Message; note?: boolean; name?: string; status?: Status; file?: boolean; atHost?: boolean }
/**
 * What a Run took and the host has yet to list. `answered`: the Run ended by itself on text after it. `since`: what came
 * after that Run began and makes it uncertain; `unsure`: another history came between. `by`: the Run's answer.
 */
type Owed = { entry: Entry; answered: boolean; since?: "stop" | "resume" | "undo" | "restart"; unsure?: boolean; by?: Entry }
type Run = { id: number; base?: ReadonlySet<string>; text: string; seed: string; images: string[]; knows: Set<string>; does: string[]; injected: number; acted: boolean; summarizes: boolean }

let server: http2.Http2Server
let client: http2.ClientHttp2Session
let root: string
let runs: Run[] = []
let script: string[] = []
let importing = false
/** When Cursor takes what is sent mid-turn. */
let takes: "now" | "at the end" | "never" = "now"
let ending = "eof"
let holdsSummary = false
/** Answers a Run that waits for it. */
let answer: (() => void) | undefined
/** A working Run the sequence leads itself. */
let talk: { say(): void; read(file: string): void; call(): void; tool(): void; fail(): void; end(): void; reads: number } | undefined
/** How long Cursor takes to end a cancelled Run. */
let drain = 0
let checkpoints = 0
/** What each checkpoint holds. */
const held = new Map<string, ReadonlySet<string>>()

const frame = (payload: Uint8Array, flags = 0) => {
  const header = Buffer.alloc(5)
  header[0] = flags
  header.writeUInt32BE(payload.length, 1)
  return Buffer.concat([header, Buffer.from(payload)])
}
const names = (text: string) => [...text.matchAll(/(?:REQ|OWN)\d+/g)].map((match) => match[0])
const BLOCK = /<stopped_request>[^]*?<\/stopped_request>/g
const marked = (text: string) => names((text.match(BLOCK) ?? []).join("\n"))
const unmarked = (text: string) => names(text.replace(BLOCK, ""))
const reportsIn = (text: string) => [...text.matchAll(/id="(sh_\d+_\d+)"/g)].map(([, id]) => id!)
const user = (text: string): Message => ({ role: "user", content: [{ type: "text", text }] })
const assistant = (text: string): Message => ({ role: "assistant", content: [{ type: "text", text }] })

function serve(stream: http2.ServerHttp2Stream): void {
  stream.on("error", () => {})
  stream.respond({ ":status": 200, "content-type": "application/connect+proto" })
  const send = (value: Record<string, unknown>) => { if (!stream.destroyed) stream.write(frame(encodeMessage("AgentServerMessage", value))) }
  const say = (text: string) => send({ interaction_update: { text_delta: { text, ...(text.startsWith("Switched") ? { is_server_notice: true } : {}) } } })
  let run: Run
  let latest: Uint8Array | undefined
  let execs = 0
  let take: (() => void) | undefined
  const save = () => {
    latest = Uint8Array.of(10, 2, ++checkpoints >> 8, checkpoints & 255)
    held.set(Buffer.from(latest).toString("hex"), new Set(run.knows))
    send({ conversation_checkpoint_update: latest })
  }
  const end = () => { send({ interaction_update: { turn_ended: {} } }); stream.end() }
  const act = () => {
    const does = script.shift() ?? "answer"
    run.does.push(does)
    if (does.includes("think")) send({ interaction_update: { thinking_delta: { text: "Hmm" } } })
    if (does.includes("text")) say(`T${run.id} `)
    if (does.includes("save")) save()
    if (does.includes("tool")) send({ exec_server_message: { id: ++execs, read_args: { path: path.join(root, "notes.txt"), tool_call_id: `notes-${run.id}-${execs}` } } })
    if (does.includes("fail")) stream.end(frame(Buffer.from('{"error":{"code":"invalid_argument"}}'), 2))
    if (does.includes("switch")) {
      say("Switched to Claude Opus 4.8\nYour request hit a safety filter, and the conversation was automatically switched to Claude Opus 4.8.")
      end()
    }
    if (does.includes("cut")) setTimeout(() => stream.end(), 5)
    if (does.includes("answer")) { say(`T${run.id} `); save(); end() }
    if (does.includes("talk")) {
      say(`T${run.id} `)
      talk = {
        reads: 0, say: () => say(`T${run.id} `), end: () => { save(); end() },
        fail: () => stream.end(frame(Buffer.from('{"error":{"code":"invalid_argument"}}'), 2)),
        tool: () => send({ exec_server_message: { id: ++execs, read_args: { path: path.join(root, "notes.txt"), tool_call_id: `notes-${run.id}-${execs}` } } }),
        read: (file) => {
          const id = ++execs
          send({ interaction_update: { tool_call_started: { call_id: `end-${run.id}-${id}`, tool_call: { tool_call_id: `end-${run.id}-${id}`, read_tool_call: { args: { path: file } } } } } })
          send({ exec_server_message: { id, read_args: { path: file, tool_call_id: `end-${run.id}-${id}` } } })
        },
        call: () => {
          const call_id = `own-${run.id}-${++execs}`, tool_call = { tool_call_id: call_id, await_tool_call: { args: { task_id: "7", block_until_ms: 1 } } }
          send({ interaction_update: { tool_call_started: { call_id, tool_call } } })
          send({ interaction_update: { tool_call_completed: { call_id, tool_call } } })
        },
      }
    }
    if (does.includes("mute")) { save(); end() }
    if (does.includes("gate")) answer = () => { say(`T${run.id} `); save(); end() }
    run.acted = true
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
        const { conversation_state: state, action } = message.run_request
        latest = state?.length ? state : undefined
        const base = latest && (held.get(Buffer.from(latest).toString("hex")) ?? new Set(["UNKNOWN"]))
        const asked = action.user_message_action
        const text = asked?.user_message.text as string ?? ""
        const seed = asked ? seedText({ prepend_user_messages: asked.prepend_user_messages }) : ""
        // Each picture ends in its message's name.
        const images = (asked?.user_message.selected_context?.selected_images ?? []).flatMap((image: object) =>
          [...new Set(Object.values(image).flatMap((value) => value instanceof Uint8Array ? names(Buffer.from(value).toString("latin1")) : []))])
        run = { id: runs.length + 1, base, text, seed, images,
          knows: new Set([...base ?? [], ...names(text), ...names(seed), ...images, ...reportsIn(text + seed)]), does: [], injected: 0, acted: false, summarizes: !!action.summarize_action }
        runs.push(run)
        if (action.summarize_action && holdsSummary) continue
        if (action.summarize_action) { send({ interaction_update: { summary: { summary: SUMMARY } } }); run.knows = new Set(); save(); end() }
        else if (importing) { say("ok"); save(); end() }
        else act()
      } else if (message.exec_client_message && talk) {
        talk.reads++
        const call_id = `end-${run.id}-${message.exec_client_message.id}`
        send({ interaction_update: { tool_call_completed: { call_id, tool_call: { tool_call_id: call_id, read_tool_call: { result: { success: { content: "BUILD-OK" } } } } } } })
      } else if (message.exec_client_message) {
        const id = `notes-${run.id}-${execs}`
        setTimeout(() => {
          send({ interaction_update: { tool_call_completed: { call_id: id, tool_call: { tool_call_id: id, read_tool_call: { result: { success: { content: "NOTES" } } } } } } })
          act()
        }, 8)
      } else if (message.conversation_action?.inject_context_action) {
        const { injection_id, user_context } = message.conversation_action.inject_context_action
        run.injected++
        take = () => {
          for (const name of names(user_context?.user_message?.text ?? "")) run.knows.add(name)
          send({ interaction_update: { context_injection_state: { injection_id, state: { delivered: { step: 1 } } } } })
        }
        if (takes === "now") take()
      } else if (message.conversation_action?.cancel_action) {
        const how = ending
        const finish = () => {
          if (takes === "at the end") take?.()
          if (how.startsWith("checkpoint")) save()
          if (how.startsWith("echo") && latest) send({ conversation_checkpoint_update: latest })
          if (how.endsWith("ended")) send({ interaction_update: { turn_ended: {} } })
          stream.end()
        }
        if (drain) setTimeout(finish, drain)
        else finish()
      }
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

beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "cursor-stopped-sequences-")))
  fs.writeFileSync(path.join(root, "notes.txt"), "NOTES\n")
  runs = []
  script = []
  importing = false
  drain = 0
  holdsSummary = false
  answer = undefined
  checkpoints = 0
  held.clear()
})

afterEach(async () => {
  sessionManager.dispose()
  await settleRunSavesForTests()
  setHostCacheDirOverride(undefined)
  resetTurnStateForTests()
  resetConversationPersistenceForTests()
  resetConversationBindingsForTests()
  resetCheckpointsForTests()
  resetHostSteersForTests()
  resetNativeShellViews()
  fs.rmSync(root, { recursive: true, force: true })
})

afterAll(async () => {
  closeCachedHttp2SessionsForTests()
  client.destroy()
  await new Promise<void>((resolve) => server.close(() => resolve()))
  for (const key of PROXY_KEYS) if (savedProxy[key] !== undefined) process.env[key] = savedProxy[key]
})

/** The latest call ended in a way after which the host asks for nothing. */
let silent = false

async function call(entries: readonly Entry[], cursor?: Record<string, unknown>, onText?: (text: string) => void) {
  cacheHttp2SessionForTests(ORIGIN, client)
  const model = createCursor({ name: "cursor", accessToken: "example-token", agentBaseURL: ORIGIN, cacheDir: root, workspaceRoot: root,
    retry: { baseDelayMs: 1, maxDelayMs: 2 } }).languageModel("claude-opus-5-5")
  const { stream } = await model.doStream({ ...hostCall(SESSION, entries, cursor), headers: { "x-opencode-session": SESSION, "x-opencode-session-id": SESSION },
    tools: cursor?.[CURSOR_SESSION_GENERATE_OPTION] ? [] : [{ type: "function", name: "read", inputSchema: { type: "object", properties: {} } }] } as LanguageModelV3CallOptions)
  let toolCall: { toolCallId: string; toolName: string; input: string } | undefined
  silent = false
  const reader = hostReader(stream)
  for (let step = await reader.read(); !step.done; step = await reader.read()) {
    if (step.value.type === "tool-call") toolCall = step.value
    if (step.value.type === "text-delta") onText?.(step.value.delta)
    if (step.value.type === "finish") silent = step.value.finishReason.unified === "error"
  }
  return toolCall
}

const atWork = () => talk!
const isSilent = (entry: Entry | undefined) => entry?.message.role === "assistant" && entry.message.content[0]?.type === "reasoning"

/** Where the part of the list begins that has no answer yet. */
const liveFrom = (entries: readonly Entry[]) => entries.map(({ message }) => ["assistant", "tool"].includes(message.role)).lastIndexOf(true) + 1

const random = (seed: number) => () => {
  seed = seed + 0x6D2B79F5 | 0
  let t = Math.imul(seed ^ seed >>> 15, 1 | seed)
  t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t
  return ((t ^ t >>> 14) >>> 0) / 4294967296
}

/** Everything one turn needs is drawn at once, so that the same seed is the same sequence on another build. */
function draw(seed: number) {
  const next = random(seed)
  const pick = <T,>(values: readonly T[]) => values[Math.floor(next() * values.length)]!
  const chance = (share: number) => next() < share
  const outcome = pick(["answer", "answer", "stop", "stop", "stop", "stop", "fail", "retrystop", "switch"])
  const before = pick(["", "", "tool", "tool,tool", "cut", "cut,cut"]).split(",").filter(Boolean)
  const shows = pick(["", "", "save"]) + pick(["", "text", "think"])
  const stopsTool = outcome === "stop" && before.at(-1) === "tool" && chance(0.3)
  return {
    op: pick(["send", "send", "two", "file", "wake", "wake", "own", "btw", "compact", "compactsend", "compactrun", "undo", "resend", "resend", "resendmore", "resendwake", "foreign", "quick"]),
    outcome, stopsTool, ending: pick(["eof", "checkpoint", "echo", "ended", "checkpoint+ended", "echo+ended"]),
    script: stopsTool ? before : [...before.map((step) => step === "tool" && chance(0.3) ? "savetool" : step),
      outcome === "answer" ? "answer" : outcome === "stop" ? `hold${shows}` : outcome === "switch" ? `switch${shows}` : `fail${shows}`],
    steers: [chance(0.35), chance(0.35), chance(0.35)], early: chance(0.3), takes: pick(["now", "now", "now", "at the end", "never"] as const), late: chance(0.2), back: chance(0.5) ? 1 : 0,
    stopsForeign: chance(0.5), delivers: chance(0.5), behind: pick(["", "wake", "message"]),
    resumes: chance(0.35), reported: chance(0.4), gap: Math.floor(next() * 6),
    during: chance(0.3), undone: chance(0.2), retries: chance(0.4), stopsCompaction: chance(0.3), wakes: chance(0.35), wakeFails: chance(0.25),
    report: pick(["", "", "", "seen", "waiting"] as const),
    talks: chance(0.6) ? Array.from({ length: 1 + Math.floor(next() * 5) }, () => pick(["message", "message", "shell", "text", "text", "text", "call", chance(0.3) ? "resume" : "text"] as const)) : [],
    then: pick(["", "", "", "stop", "stop resume", "stop resume", "resume", "message", "stop message", "wake", "stop wake"] as const),
    ends: pick(["itself", "itself", "itself", "stop", "fail", "tool", "tool"] as const), mute: chance(0.35), leaves: chance(0.35), followFails: chance(0.5),
    stays: chance(0.6), brings: chance(0.3), talky: chance(0.4),
    apart: chance(0.5), whole: chance(0.5), between: chance(0.6), restarts: chance(0.25), undoes: chance(0.4),
  }
}
type Plan = ReturnType<typeof draw>

class Sequence {
  readonly log: string[] = []
  readonly faults: string[] = []
  private history: Entry[] = []
  private count = 0
  private stoppedAt = 0
  /** Listed again without its answer after an undo. */
  private readonly unanswered = new Set<string>()
  /** In the turn that ran when another copy heard of an earlier Stop. */
  private readonly heardLate = new Set<string>()
  /** Sent again when the host delivered it after the Stop, though Cursor may have saved it before. */
  private readonly delivered = new Set<string>()
  /** The host delivers by itself what waited at the Stop. */
  private delivers = false
  /** The latest turn was. */
  private stopped = false
  /** Cursor holds all the host lists: the latest turn was answered, and nothing was undone, stopped, lost or replaced since. */
  private intact = false
  private owed: Owed[] = []
  /** The same for what the Run at work has yet to take. */
  private since: Owed["since"]
  /** Taken back by the user. */
  private readonly undone = new Set<string>()
  /** Of those, the ones whose undo goes unnoticed also without silent ends, by why. */
  private readonly undoneUnseen = new Map<string, "NOTHING" | "TOOL-STEP" | "UNFINISHED">()
  /** That one had been resumed. */
  private stoppedAgain = false
  /** Stopped since the user last sent a message, with what each was before. */
  private latest: Array<[Entry, Status]> = []
  /** Names more than one message had, undone ones included: Cursor may hold the other one. */
  private readonly shared = new Set<string>()
  /** In the history a compaction had given Cursor when it was stopped. */
  private readonly imported = new Set<string>()
  /** Stopped once and then resumed: what Cursor holds of it is forgotten. */
  private readonly resumed = new Set<string>()
  /** Not live after a Resume, by what came between. */
  private readonly loosened = new Map<string, string>()
  /** Left out of the live turn by a report's turn, by how that one ended. */
  private readonly leftOut = new Map<string, string>()
  /** Mid-turn messages whose Run Cursor ended itself after the Stop: they count as answered once nothing is stopped. */
  private readonly dropped = new Set<string>()
  /** Names a turn that failed had asked for, undone ones included. */
  private readonly failed = new Set<string>()
  /** Asked for in a turn the safety filter took back. */
  private readonly switched = new Set<string>()
  /** Pictures of a turn the safety filter took back, or of a history whose import was stopped: Cursor no longer has them. */
  private readonly rolledBack = new Set<string>()
  /** The host runs the session once more: for a queued Resume, or to retry a turn that failed. */
  private again: { label: string; resumed: boolean } | undefined
  /** Reports that need no turn of their own. */
  private readonly quiet = new Map<string, Plan["report"]>()
  /** Of those, the ones that wait for the next message. A Stop drops them. */
  private readonly kept = new Set<string>()
  /** Failed messages that a turn stopped later had in its text or history: they may be marked too. */
  private readonly taken = new Set<string>()

  constructor(private readonly seed: number) {}

  private add(message: Message, more: Partial<Entry> = {}): Entry {
    const entry = { id: `msg_${this.seed}_${++this.count}`, message, ...more }
    this.history.push(entry)
    return entry
  }

  private request(again?: string, file = false): Entry {
    const name = again ?? `REQ${this.count + 1}`
    if (again) this.shared.add(again)
    // The user goes on without what waited at the Stop.
    for (const entry of this.history) if (entry.atHost) Object.assign(entry, { status: "stopped", atHost: false })
    const entry = this.add(file ? { role: "user", content: [{ type: "file", mediaType: "image/png", filename: `${name}.png`, data: Buffer.concat([Buffer.from(PNG, "base64"), Buffer.from(name)]).toString("base64") }] } : user(`Do ${name} now`),
      { name, status: "waiting", file })
    noteSentMessage(SESSION, entry.id)
    return entry
  }

  /** `seen`: the model knows of it already. `waiting`: it needs no turn of its own, and goes along with the next message. */
  private wake(kind: Plan["report"]): void {
    const id = `sh_${this.seed}_${this.count}`
    if (kind === "seen") {
      trackNativeShellNotice({ sessionKey: SESSION, shellId: this.count, command: "make", hostShellId: id })
      markShellCompletionSeen(SESSION, this.count)
    } else if (kind === "waiting") {
      const shell = { sessionKey: SESSION, hostShellId: id, command: "make" }
      const view = registerNativeBackgroundedShell({ ...shell, outputFile: path.join(root, id), workingDirectory: root, terminalsRoot: root })!
      trackNativeShellNotice({ ...shell, shellId: view.shellId, view })
      beginShellKillCall(id, SESSION, "kill 4242")
      recordNativeShellExit(id, "exited", undefined)
      endShellKillCall(id)
    }
    if (kind) this.quiet.set(id, kind)
    this.add(user(`<background-result kind="shell" id="${id}" state="completed" command="make">\nBUILD-OK\n</background-result>`), { note: true })
  }

  private fault(kind: string, detail: string): void {
    this.faults.push(`${kind} ${detail}`)
  }

  /** `states`: before the turn. `first`: the turn's first Run; a later one goes on with it. */
  private check(run: Run, entries: readonly Entry[], states: readonly (Status | undefined)[], turn: { asks: boolean; first: boolean; resumed: boolean; retried?: boolean; afterStop: boolean; stoppedAgain?: boolean; behindSilent?: boolean; label: string }): void {
    const live = unmarked(run.text), told = marked(run.text), seeded = unmarked(run.seed), seededMarks = marked(run.seed)
    const times = (list: readonly string[], name: string) => list.filter((other) => other === name).length
    const goesOn = run.text.startsWith("Continue the interrupted turn") || run.text === ""
    if (turn.first && goesOn && turn.afterStop) this.fault(turn.stoppedAgain ? "STOPPED-AGAIN-CONTINUED" : "STOPPED-CONTINUED", turn.label)
    if (turn.first && !turn.asks && turn.afterStop && run.text.startsWith("Continue the task") && entries.at(-1)?.note && entries.length > 1) this.fault("STOPPED-SUMMARY-CONTINUED", turn.label)
    const reports = reportsIn(run.text)
    if (new Set(reports).size < reports.length) this.fault(turn.resumed ? "RESUMED-REPORT-TWICE" : "REPORT-TWICE", `${turn.label} run${run.id}`)
    if (turn.first && turn.asks) for (const id of entries.flatMap(({ message }) => reportsIn(JSON.stringify(message.content).replaceAll("\\", "")))) {
      if (this.kept.has(id) && !run.knows.has(id)) this.fault("REPORT-LOST", `${turn.label} run${run.id} ${id}`)
    }
    // Sent again in the same words, it counts as long as no Run had it.
    const again = turn.first && !turn.resumed && !turn.retried
    for (const name of this.undone) if (run.base?.has(name) && !entries.some((entry, index) => entry.name === name && !(again && states[index] === "waiting"))) this.fault(["UNDONE-HELD", this.undoneUnseen.get(name)].filter(Boolean).join("-"), `${turn.label} run${run.id} ${name}`)
    for (const name of new Set(entries.flatMap((entry) => entry.name ?? []))) {
      const same = entries.flatMap((entry, index) => entry.name === name ? [{ ...entry, status: states[index] }] : [])
      const having = (...status: Status[]) => same.filter((entry) => status.includes(entry.status!)).length
      const taken = same.filter((entry) => this.taken.has(entry.id) && !["stopped", "carried", "waiting"].includes(entry.status!)).length
      const any = (ids: ReadonlySet<string>) => same.some((entry) => ids.has(entry.id))
      const wanted = having("waiting"), stopped = having("stopped", "carried")
      const free = having("forgotten") + same.filter((entry) => entry.status === "loose" && (turn.resumed || entries.findIndex(({ id }) => id === entry.id) >= liveFrom(entries))).length
      const marks = times(told, name) + times(seededMarks, name)
      const holds = !!run.base?.has(name)
      // A picture also goes along with a request named as stopped, with a history, and again when its turn didn't end.
      const pictures = marks || holds || (!run.base && !wanted && !stopped) ? 0 : times(run.images, name)
      const lives = times(live, name) + pictures
      const at = `${turn.label} run${run.id} ${name}[${same.map((entry) => entry.status ?? "own")}] held=${run.base ? holds : "-"} `
        + `live=${lives} told=${times(told, name)} seed=${times(seeded, name)} marks=${times(seededMarks, name)}`
      if (same.some((entry) => entry.note)) {
        if (marks) this.fault("OWN-MARKED", at)
        continue
      }
      if (marks > stopped + taken + having("forgotten")) this.fault(wanted ? "WANTED-MARKED" : stopped ? "STOPPED-TWICE" : any(this.heardLate) ? "FAILED-MARKED-LATE" : "ANSWERED-OR-FAILED-MARKED", at)
      // Cursor has a picture sent before. A Run that goes on with the turn may have the request in its history.
      const goesFurther = !turn.first || turn.resumed || turn.retried
      if (lives + (goesFurther ? times(seeded, name) : 0) < wanted && !((same[0]!.file || goesFurther) && holds)) {
        this.fault("WANTED-NOT-LIVE", at)
      }
      if (turn.first ? lives > wanted + having("open") + free : lives && !wanted && !having("open") && !free) {
        this.fault(stopped ? "STOPPED-LIVE" : same[0]!.file ? any(this.rolledBack) ? "PICTURE-AGAIN" : "ANSWERED-PICTURE-AGAIN" : having("loose") ? "RESUMED-LIVE-LATER"
          : having("open") ? "FAILED-TWICE" : turn.behindSilent ? "ANSWERED-LIVE-BEHIND-SILENT" : this.failed.has(name) ? "ANSWERED-LIVE-FAILED" : "ANSWERED-LIVE", at)
      }
      const lost = same.flatMap((entry) => this.loosened.get(entry.id) ?? [])[0]
      if (turn.first && turn.resumed && lost && !run.knows.has(name)) this.fault(`RESUMED-LOST-${lost}`, at)
      if (!run.base && times(seeded, name) > same.length - having("stopped")) this.fault("STOPPED-UNMARKED", at)
      if (!turn.asks && times(told, name) && !states.includes("open")) this.fault("WAKE-TOLD", at)
      const front = entries.slice(0, entries.indexOf(entries.find((entry) => entry.name === name)!)).filter(({ message }) => message.role !== "user").at(-1)
      const behindTool = front?.message.role === "tool" ? "-BEHIND-TOOL" : ""
      if (turn.asks && !holds && (pictures || times(run.images, name)) + times(live, name) + times(seeded, name) + marks < having("stopped", "open")) {
        this.fault(having("open") ? any(this.heardLate) ? "FAILED-LOST-LATE" : `FAILED-LOST${behindTool}` : "STOPPED-MISSING", at)
      }
      if (!holds && times(live, name) + times(seeded, name) + marks + pictures + times(run.images, name) < having("done")) this.fault(any(this.switched) ? "ANSWERED-LOST-SWITCHED" : this.failed.has(name) ? "ANSWERED-LOST-FAILED" : `ANSWERED-LOST${behindTool}`, at)
      // Cursor may hold another message with the same words.
      if (holds && times(told, name) && !this.shared.has(name)) {
        this.fault(any(this.imported) ? "TOLD-THOUGH-HELD-IMPORTED" : any(this.resumed) ? "TOLD-THOUGH-HELD-RESUMED" : any(this.delivered) ? "TOLD-THOUGH-HELD-DELIVERED" : any(this.unanswered) ? "TOLD-THOUGH-HELD-UNANSWERED" : "TOLD-THOUGH-HELD", at)
      }
    }
  }

  /** T3's button: an empty message, which the host doesn't list. */
  private resume(): void {
    forgetStoppedMessages(SESSION)
    this.doubt("resume")
  }

  /** What was stopped is as it was before, to the host. */
  private loosen(): void {
    const from = liveFrom(this.history)
    this.history.forEach((entry, index) => {
      const was = this.latest.find(([other]) => other === entry)?.[1]
      const dropped = this.dropped.has(entry.id)
      if (entry.atHost ? !dropped : entry.status !== "stopped" && entry.status !== "carried") return
      entry.atHost = false
      this.resumed.add(entry.id)
      if (was && index >= from && !dropped) entry.status = was
      else if (was || dropped) {
        entry.status = "loose"
        this.loosened.set(entry.id, this.leftOut.get(entry.id) ?? (dropped ? "MID-TURN" : "TEXT"))
      } else entry.status = "forgotten"
    })
    this.latest = []
  }

  private async interrupt(): Promise<void> {
    // A Stop counts for the requests made before its millisecond.
    await Bun.sleep(2)
    this.stoppedAt = Date.now()
    this.kept.clear()
    this.doubt("stop")
    this.intact = false
    await notifyHostInterrupt(SESSION, "user", this.stoppedAt)
  }

  private doubt(since: NonNullable<Owed["since"]>): void {
    this.since = since
    for (const each of this.owed) each.since = since
  }

  private async turn(drawn: Plan, label: string, resumed = false): Promise<void> {
    const plan: Plan = drawn.talky && !(drawn.during && this.latest.length > 0) ? { ...drawn, outcome: "answer", stopsTool: false, script: [...drawn.script.slice(0, -1), "answer"],
      talks: drawn.talks.some((what) => what === "message" || what === "shell") ? drawn.talks : [drawn.back ? "message" : "shell", ...drawn.talks] } : drawn
    // A Resume while the turn runs also forgets what a Stop of it would record.
    const ends = plan.ends === "stop" && plan.talks.includes("resume") ? "itself" : plan.ends
    const asks = this.history.some((entry) => entry.status === "waiting")
    /** What the host listed for each call. */
    const calls: Array<{ from: number; entries: Entry[]; states: Array<Status | undefined> }> = []
    const steers: Entry[] = []
    const listedLive = this.history.slice(liveFrom(this.history))
    // A turn stopped behind a tool's results is left out as a whole: without any of this, the wake would go on with it.
    const behindTool = this.history[liveFrom(this.history) - 1]?.message.role === "tool"
    const passed = asks || resumed ? [] : (behindTool ? [...this.latest.map(([entry]) => entry), ...this.history.filter(({ atHost }) => atHost)] : listedLive.filter(({ id }) => !this.dropped.has(id)))
      .filter((entry) => entry.status === "stopped" || entry.status === "carried" || entry.atHost)
    const during = !asks && !resumed && plan.during && this.latest.length > 0 && plan.script.length === 1 && !plan.stopsTool && ["answer", "stop"].includes(plan.outcome)
    const start = runs.length
    const intact = this.intact
    let whole = false
    const afterStop = this.stopped && !resumed, stoppedAgain = this.stoppedAgain
    const behindSilent = resumed && isSilent(this.history.at(-1))
    if (asks) this.latest = []
    const own = this.history.filter((entry) => entry.status === "waiting")
    for (const entry of own) {
      if (entry.atHost) this.delivered.add(entry.id)
      entry.atHost = false
    }
    script = during && plan.outcome === "answer" ? ["gate"] : [...plan.script]
    const talks = plan.outcome === "answer" && !during && plan.talks.some((what) => what === "message" || what === "shell")
    if (talks) script[script.length - 1] = "talk"
    let led: Owed[] | undefined
    /** Answered by a Run whose follow-up then failed. */
    const answeredFirst: Entry[] = []
    talk = undefined
    answer = undefined
    ending = plan.ending
    takes = "now"
    this.log.push(`${label} does=[${script}] ${plan.outcome} ending=${ending}${plan.stopsTool ? " during the tool" : ""}`)
    const settle = (stopped: boolean) => {
      this.stopped = stopped
      this.stoppedAgain = stopped && (resumed || during || (!asks && stoppedAgain))
      const sent = (part: "text" | "seed", { name = "" }: Entry) => runs.slice(start).some((run) => unmarked(run[part]).includes(name))
      const pictured = ({ name = "" }: Entry) => runs.slice(start).some((run) => run.images.includes(name))
      for (const entry of this.history) {
        if (own.includes(entry)) {
          entry.status = stopped ? "stopped" : "open"
          if (stopped) this.latest.push([entry, "waiting"])
        }
        if (!stopped || !["open", "loose", "forgotten"].includes(entry.status!)) continue
        if (sent("text", entry) || sent("seed", entry) || pictured(entry) || (entry.status !== "open" && listedLive.includes(entry))) this.taken.add(entry.id)
        // Behind text only the last message goes out again.
        if (sent("text", entry) && (listedLive.includes(entry) || this.history.filter(({ name }) => name === entry.name).at(-1) === entry)) {
          entry.status = "carried"
          this.latest.push([entry, "open"])
        }
      }
      if (stopped && ending.endsWith("ended")) for (const { id } of steers) this.dropped.add(id)
    }
    const late = plan.late && this.stoppedAt > 0
    for (let step = 0; step < 6; step++) {
      let said = ""
      let ended: { toolCall?: Awaited<ReturnType<typeof call>>; error?: unknown } | undefined
      calls.push({ from: runs.length, entries: [...this.history], states: this.history.map((entry) => entry.status) })
      const running = call(this.history, undefined, (text) => { said += text }).then((toolCall) => { ended = { toolCall } }, (error) => { ended = { error } })
      // Another copy of the package hears of the Stop before this turn only now.
      if (late && step === 0) {
        for (const entry of this.history) if (entry.status === "open" || entry.status === "waiting") this.heardLate.add(entry.id)
        this.kept.clear()
        void notifyHostInterrupt(SESSION, "user", this.stoppedAt)
      }
      const holds = () => plan.outcome === "stop" && !plan.stopsTool && script.length === 0 && runs.length > start && runs.at(-1)!.acted
        && !!runs.at(-1)!.does.at(-1)?.startsWith("hold") && !!sessionManager.findOpenByOpenCodeSessionId(SESSION)
        && (!runs.at(-1)!.does.at(-1)!.includes("text") || said.includes("T"))
      await waitUntil(() => !!ended || holds() || !!answer || !!talk)
      if (!ended && talk) {
        led = await this.lead(plan.talks)
        const run = atWork()
        talk = undefined
        this.log.push(`   talked ${plan.talks}, then ${ends}`)
        if (ends === "stop") {
          const messages = this.collect(({ entry }) => !!entry.name)
          if (messages.length && own.length === 0) this.latest = []
          await this.interrupt()
          await running
          if (said) this.add(assistant(said), { cut: true })
          settle(true)
          for (const { entry } of messages) {
            this.history.push(Object.assign(entry, { status: "waiting", atHost: true }))
            if (ending.endsWith("ended")) this.dropped.add(entry.id)
          }
          if (messages.length) this.delivers = plan.delivers
          break
        }
        if (ends === "tool") {
          script.push(plan.mute ? "mute" : "answer", ...(plan.leaves && plan.followFails ? ["fail"] : []))
          run.tool()
        } else if (ends === "fail") run.fail()
        else run.end()
        await running
      }
      if (!ended && during) {
        await Bun.sleep(2)
        this.resume()
        this.log.push("   resumed meanwhile")
        this.again = { label: "resumed", resumed: true }
        await Bun.sleep(2)
        const gate = answer as (() => void) | undefined
        gate?.()
        if (gate) await running
      }
      if (!ended) {
        await Bun.sleep(6)
        const early = plan.early && !during ? { id: `msg_${this.seed}_${++this.count}`, name: `REQ${this.count}` } : undefined
        takes = plan.takes
        if (early && own.length === 0) this.latest = []
        const behind: Entry | undefined = early && plan.delivers && plan.behind === "message"
          ? { id: `msg_${this.seed}_${++this.count}`, name: `REQ${this.count}`, message: user(`Do REQ${this.count} now`), status: "waiting" } : undefined
        for (const waits of [early, behind]) if (waits) noteSentMessage(SESSION, waits.id)
        if (early && announceHostSteer({ sessionID: SESSION, inboxID: early.id, text: `Do ${early.name} now` })) {
          await waitUntil(() => plan.takes === "now" ? earlySteerRecords(SESSION).some((steer) => steer.inboxID === early.id && steer.delivered) : runs.at(-1)!.injected > 0)
        }
        await this.interrupt()
        await running
        if (said) this.add(assistant(said), { cut: true })
        settle(true)
        if (early) {
          this.history.push({ id: early.id, message: user(`Do ${early.name} now`), name: early.name, status: "waiting", atHost: plan.takes !== "never" })
          if (plan.takes !== "never" && ending.endsWith("ended")) this.dropped.add(early.id)
          this.log.push(`   sent mid-turn ${early.name} ${plan.takes}`)
          this.delivers = plan.delivers
          if (behind) this.history.push(behind)
          else if (plan.delivers && plan.behind === "wake") this.wake(plan.report)
        }
        this.log.push(`   stopped said=${JSON.stringify(said)}`)
        break
      }
      const { toolCall, error } = ended!
      if (silent) this.fault("SILENT-TURN", label)
      if (!asks && !toolCall && !error && runs.length === start) {
        // The step needed no Run, so the host asks for text.
        for (const [id, kind] of this.quiet) if (kind === "waiting") this.kept.add(id)
        this.log.push("   no Run")
        this.add(user("Your previous response had no visible output. Continue and produce a visible response."), { note: true })
        continue
      }
      if (toolCall) {
        this.add({ role: "assistant", content: [...(said ? [{ type: "text" as const, text: said }] : []),
          { type: "tool-call", toolCallId: toolCall.toolCallId, toolName: toolCall.toolName, input: JSON.parse(toolCall.input) }] })
        const stops = plan.stopsTool && script.length === 0
        if (stops) await this.interrupt()
        this.add({ role: "tool", content: [{ type: "tool-result", toolCallId: toolCall.toolCallId, toolName: toolCall.toolName,
          output: stops ? { type: "error-text", value: "Tool execution interrupted" } : { type: "text", value: "NOTES" } }] })
        if (stops) {
          settle(true)
          await settleRunSavesForTests()
          break
        }
        if (led && !stops) {
          // The host lists what Cursor took behind the tool's result.
          const messages = this.collect(({ entry }) => !!entry.name).map(({ entry }) => Object.assign(entry, { status: "waiting" as const }))
          if (messages.length && own.length === 0) this.latest = []
          this.history.push(...messages)
          own.push(...messages)
          steers.push(...messages)
          answeredFirst.push(...messages)
          if (plan.leaves) takes = "never"
        }
        if (led ? plan.leaves : plan.steers[step]) {
          const steer = this.request()
          if (own.length === 0) this.latest = []
          own.push(steer)
          steers.push(steer)
          this.log.push(`   sent mid-turn ${steer.name}`)
        }
        continue
      }
      if (led && ends === "tool") for (const each of led) each.answered = !error && !!said
      if (led && !said && !error && runs.at(-1)!.does.at(-1) === "mute") {
        this.log.push("   no text")
        this.add(user("Your previous response had no visible output. Continue and produce a visible response."), { note: true })
        script = ["answer"]
        led = undefined
        continue
      }
      if (said || !error) {
        const by = this.add(assistant(said || "(empty)"), { cut: !!error })
        for (const each of led ?? []) each.by = by
      }
      if (error) {
        this.log.push(`   failed ${String((error as Error).message).slice(0, 80)}`)
        for (const { name } of own) if (name) this.failed.add(name)
        this.intact = false
        if (plan.outcome === "retrystop") await this.interrupt()
        settle(plan.outcome === "retrystop")
        if (plan.outcome === "fail" && !said && plan.retries) {
          this.again = { label: "retried", resumed }
          for (const entry of own) entry.status = "waiting"
        }
        for (const entry of answeredFirst) entry.status = "done"
        for (const each of led ?? []) each.answered = false
        // The host goes on with what still waits there.
        const messages = this.collect(({ entry }) => !!entry.name).map(({ entry }) => Object.assign(entry, { status: "waiting" as const }))
        this.history.push(...messages)
        if (messages.length) this.again = { label: "delivered", resumed: false }
      } else {
        settle(false)
        whole = plan.outcome !== "switch"
        for (const entry of this.history) {
          const live = runs.slice(start).some((run) => unmarked(run.text).includes(entry.name!))
          if (live) this.taken.delete(entry.id)
          if (entry.status === "open" || (live && ["loose", "forgotten"].includes(entry.status!))) entry.status = "done"
        }
        for (const { name } of steers) if (!runs.slice(start).some((run) => run.knows.has(name!))) this.fault("MID-TURN-LOST", `${label} ${name}`)
      }
      break
    }
    const opened = runs.slice(start)
    if (opened.length === 0 && asks) this.fault("WANTED-NO-RUN", label)
    this.rebuilt(intact, opened[0], label)
    this.intact = whole
    opened.forEach((run, index) => {
      const { entries, states } = calls.filter(({ from }) => from <= start + index).at(-1)!
      this.check(run, entries, states, { asks: states.includes("waiting"), first: index === 0, resumed, retried: label.includes("retried"), afterStop, stoppedAgain, behindSilent, label })
    })
    if (plan.outcome === "switch") for (const { id, name = "" } of this.history) if (opened.some((run) => unmarked(run.text + run.seed).includes(name))) this.switched.add(id)
    if (plan.outcome === "switch") for (const run of opened) for (const entry of this.history) if (run.images.includes(entry.name!)) this.rolledBack.add(entry.id)
    const from = liveFrom(this.history)
    const how = during ? "RUNNING" : this.stopped ? "STOPPED" : plan.outcome === "answer" || plan.outcome === "switch" ? "ANSWERED" : "FAILED"
    for (const entry of passed) if (this.history.indexOf(entry) < from && !this.leftOut.has(entry.id)) this.leftOut.set(entry.id, how)
    if (during) this.loosen()
    if (resumed && !this.again) this.loosened.clear()
    if (!this.stopped && !this.again && this.owed.length && this.settled()) await this.ownStep(plan.then, label, plan.stays, plan.apart)
  }

  private rebuilt(intact: boolean, run: Run | undefined, label: string): void {
    if (intact && run && !run.base) this.fault("NEEDLESS-REBUILD", `${label} run${run.id}`)
  }

  /** The host's list ends on an answer. */
  private settled(): boolean {
    const last = this.history.at(-1)?.message
    return last?.role === "assistant" && !last.content.some((part) => part.type === "tool-call")
  }

  private collect(which: (owed: Owed) => boolean): Owed[] {
    const taken = this.owed.filter(which)
    this.owed = this.owed.filter((each) => !taken.includes(each))
    return taken
  }

  /** What the user, a background shell and the model do while a Run works. */
  private async lead(talks: Plan["talks"]): Promise<Owed[]> {
    const taken: Owed[] = []
    this.since = undefined
    const take = (entry: Entry) => {
      const each: Owed = { entry, answered: false, since: this.since }
      taken.push(each)
      this.owed.push(each)
    }
    await waitUntil(() => !!sessionManager.findOpenByOpenCodeSessionId(SESSION))
    const { env } = sessionManager.findOpenByOpenCodeSessionId(SESSION)!.requestContext as { env: { project_folder: string } }
    for (const what of talks) {
      if (what === "text") {
        talk!.say()
        for (const each of taken) each.answered = true
      }
      if (what === "call") talk!.call()
      if (what === "resume") {
        await Bun.sleep(2)
        this.resume()
        this.loosen()
        this.loosened.clear()
      }
      if (what === "message") {
        const id = `msg_${this.seed}_${++this.count}`, name = `REQ${this.count}`
        noteSentMessage(SESSION, id)
        if (!announceHostSteer({ sessionID: SESSION, inboxID: id, text: `Do ${name} now` })) throw new Error("not injected")
        await waitUntil(() => earlySteerRecords(SESSION).some((steer) => steer.inboxID === id && steer.delivered))
        take({ id, name, message: user(`Do ${name} now`), status: "done" })
      }
      if (what === "shell") {
        const id = `sh_${this.seed}_${++this.count}`, terminalsRoot = path.join(env.project_folder, "terminals"), reads = talk!.reads
        fs.mkdirSync(terminalsRoot, { recursive: true })
        const shell = { sessionKey: SESSION, hostShellId: id, command: "make" }
        const view = registerNativeBackgroundedShell({ ...shell, outputFile: path.join(root, id), workingDirectory: root, terminalsRoot })!
        trackNativeShellNotice({ ...shell, shellId: view.shellId, view })
        recordNativeShellExit(id, "exited", 0)
        talk!.read(view.recordPath)
        await waitUntil(() => talk!.reads > reads)
        take({ id, note: true, message: user(`<background-result kind="shell" id="${id}" state="completed" command="make">\nBUILD-OK\n</background-result>`) })
      }
      // The model wrote before this, not as the last thing it did.
      if (what === "call" || what === "message" || what === "shell") for (const each of taken) each.answered = false
      await Bun.sleep(1)
    }
    return taken
  }

  /** The host's own step for what Runs took while they worked, and what comes before it. `stays`: a report comes later. `apart`: the reports have a step before the messages'. */
  private async ownStep(then: Plan["then"], label: string, stays: boolean, apart = false): Promise<void> {
    if (!stays || this.owed.some(({ entry }) => entry.name)) {
      // One that stays is the latest.
      const late = stays ? this.owed.filter(({ entry }) => !entry.name).at(-1) : undefined
      const reports = apart ? this.collect((each) => each !== late && !each.entry.name) : []
      const start = runs.length
      if (reports.length) await this.listOwed(then, label, reports)
      const taken = this.collect((each) => each !== late)
      // A Run in between has the host's copies go out as new messages.
      if (runs.length > start) for (const each of taken) each.unsure = true
      if (taken.length) await this.listOwed(reports.length ? "" : then, label, taken)
    }
  }

  private async listOwed(then: Plan["then"], label: string, taken: Owed[]): Promise<void> {
    const kept = this.owed
    this.owed = [...taken, ...kept]
    if (then.includes("stop")) await this.interrupt()
    if (then) await Bun.sleep(2)
    if (then.includes("resume")) {
      this.resume()
      this.loosen()
      this.loosened.clear()
    }
    this.owed = kept
    this.history.push(...taken.map(({ entry, answered }) => Object.assign(entry, { answeredMid: answered })))
    const asked = then.includes("message") ? this.request() : undefined
    if (asked) this.latest = []
    if (then.includes("wake")) this.wake("")
    const start = runs.length
    const intact = this.intact
    const at = `${label} then=${then || "-"} ${taken.map(({ entry, answered, since, unsure }) => `${entry.name ?? "report"}:${answered ? "answered" : "not answered"}${since ? `+${since}` : ""}${unsure ? "+unsure" : ""}`)}`
    const next = async () => {
      let said = ""
      script = ["answer"]
      await call(this.history, undefined, (text) => { said += text }).catch((error: Error) => this.fault("OWN-STEP-FAILED", `${at} ${error.message}`))
      return said
    }
    const switched = !!peekModelFallbackStop(SESSION)
    let said = await next()
    this.log.push(`   own step ${at} runs=${runs.length - start} silent=${silent}`)
    const certain = !/message|wake/.test(then) && taken.every(({ answered, since }) => answered && !since)
    if (silent) {
      const since = taken.find((each) => each.since)?.since
      if (!certain) this.fault(`SILENT-${since ? since.toUpperCase() : "UNANSWERED"}`, at)
      this.add({ role: "assistant", content: [{ type: "reasoning", text: "Already answered." }] })
      return
    }
    if (certain && !taken.some(({ unsure }) => unsure)) this.fault(switched ? "ANSWERED-TWICE-SWITCHED" : "ANSWERED-TWICE", at)
    if (runs.length === start) {
      this.add(user("Your previous response had no visible output. Continue and produce a visible response."), { note: true })
      said = await next()
    }
    if (runs.length === start || !said) this.fault("NOTHING-SHOWN", at)
    this.rebuilt(intact, runs[start], at)
    this.intact = !!said
    for (const run of runs.slice(start)) for (const { entry, unsure } of taken) if (entry.name && !unsure && unmarked(run.text).includes(entry.name)) this.fault("ANSWERED-LIVE", at)
    if (asked && !runs.slice(start).some((run) => unmarked(run.text).includes(asked.name!))) this.fault("WANTED-NOT-LIVE", at)
    if (asked) asked.status = "done"
    this.add(assistant(said || "(empty)"))
    this.stopped = this.stoppedAgain = false
  }

  /** The user stops the compaction itself: the host's history stays. */
  private async stopCompaction(label: string): Promise<void> {
    for (const each of this.owed) each.unsure = true
    await settleRunSavesForTests()
    const start = runs.length
    let ended = false
    importing = holdsSummary = true
    const running = call(this.history.filter((entry) => !entry.atHost), { [CURSOR_COMPACTION_OPTION]: true, [CURSOR_COMPACTION_HOOK_OPTION]: "hook" }).catch(() => undefined).finally(() => { ended = true })
    await waitUntil(() => ended || runs.slice(start).some((run) => run.summarizes))
    await this.interrupt()
    await running
    importing = holdsSummary = false
    await settleRunSavesForTests()
    for (const run of runs.slice(start)) for (const entry of this.history) if (run.knows.has(entry.name!)) this.imported.add(entry.id)
    if (runs.length > start) for (const entry of this.history) if (entry.file) this.rolledBack.add(entry.id)
    this.log.push(`${label} stopped`)
  }

  private async compact(label: string): Promise<void> {
    this.intact = false
    for (const each of this.owed) each.unsure = true
    await settleRunSavesForTests()
    // What waits at the host is in no list yet.
    const atHost = this.history.filter((entry) => entry.atHost)
    const old = this.history.filter((entry) => !entry.atHost)
    const start = runs.length
    importing = true
    const failed = await call(old, { [CURSOR_COMPACTION_OPTION]: true, [CURSOR_COMPACTION_HOOK_OPTION]: "hook" }).then(() => undefined, (error: Error) => error)
    importing = false
    this.log.push(`${label} runs=${runs.length - start}`)
    if (failed) return this.fault("COMPACTION-FAILED", `${label} ${failed.message}`)
    for (const run of runs.slice(start)) {
      const count = (list: readonly string[], name?: string) => list.filter((other) => other === name).length
      for (const { name, status } of old) if (status === "stopped" && count(unmarked(run.seed), name) > old.filter((entry) => entry.name === name && entry.status !== "stopped").length) {
        this.fault("STOPPED-UNMARKED", `${label} ${name}`)
      }
    }
    this.history = []
    this.add(user(`<conversation-checkpoint>\nHistory.\n\n<summary>\n${SUMMARY}\n</summary>\n</conversation-checkpoint>`), { note: true })
    const waiting = old.filter((entry) => entry.status === "waiting" && !entry.file)
    if (waiting.length === 0) {
      this.history.push(...atHost)
      return
    }
    let said = ""
    script = ["answer"]
    await call(this.history, undefined, (text) => { said += text }).catch((error: Error) => this.log.push(`   failed ${error.message}`))
    this.add(assistant(said))
    this.stopped = false
    this.latest = []
    this.history.push(...atHost)
    const live = unmarked(runs.at(-1)!.text)
    for (const { name, status } of old) {
      const lives = live.filter((other) => other === name).length, wanted = waiting.filter((entry) => entry.name === name).length
      if (status === "waiting" && lives < wanted) this.fault("WANTED-NOT-LIVE", `${label} ${name}`)
      if (status === "stopped" && lives > wanted) this.fault("STOPPED-LIVE", `${label} ${name}`)
    }
  }

  async step(index: number): Promise<void> {
    await this.act(index)
    for (let more = 1; this.delivers || this.again; more++) {
      const { label, resumed } = this.again ?? { label: "delivered", resumed: false }
      if (!this.again) this.delivers = false
      this.again = undefined
      await Bun.sleep(2)
      await this.turn(draw(this.seed * 7919 + index + more * 1_000_003), `#${index} ${label}`, resumed)
    }
  }

  /** Only with nothing stopped, failed or kept for later: what the provider knows of those is in memory alone. */
  private async restart(index: number): Promise<void> {
    if (this.kept.size || this.latest.length || this.stopped || peekModelFallbackStop(SESSION)
      || this.history.some(({ name, note, status, atHost }) => atHost || (name && !note && status !== "done"))) return
    await settleRunSavesForTests()
    sessionManager.dispose()
    resetTurnStateForTests()
    resetConversationPersistenceForTests()
    resetConversationBindingsForTests()
    resetCheckpointsForTests()
    for (const each of this.owed) each.since = "restart"
    this.log.push(`#${index} restart`)
  }

  private async act(index: number): Promise<void> {
    const drawn = draw(this.seed * 7919 + index)
    const behindSilent = drawn.undoes && isSilent(this.history.at(-1))
    const plan: Plan = behindSilent ? { ...drawn, op: drawn.op.startsWith("resend") ? drawn.op : "undo", back: 0 } : drawn
    const op = index === 0 ? "send" : this.latest.length > 0 && plan.wakes ? "wake" : plan.op
    const label = `#${index} ${op}`
    await Bun.sleep(2)
    if (plan.restarts) await this.restart(index)
    if (plan.brings && this.owed.length && this.settled()) await this.ownStep("", `#${index} report`, false)
    if (this.latest.length > 0 && plan.resumes) {
      if (plan.reported) this.wake(plan.report)
      if (plan.undone) noteSentMessage(SESSION, `msg_undone_${index}`)
      this.resume()
      this.loosen()
      await Bun.sleep(2)
      const how = `#${index} resume${plan.reported ? " reported" : ""}${plan.undone ? " after an undo" : ""}`
      if (!plan.stopsCompaction || plan.gap > 2) return this.turn(plan, how, true)
      await Bun.sleep(2)
      await this.stopCompaction(`${how}, compaction`)
      // Stopped once more, but no turn was: the host lists it all as it did.
      this.stopped = false
      this.loosened.clear()
      for (const entry of this.history) if (entry.status === "waiting") Object.assign(entry, { status: "forgotten", atHost: false })
      return
    }
    if (op === "quick") {
      // Two Stops while Cursor still ends the first Run.
      this.request()
      script = ["hold"]
      const from = runs.length
      const list = () => ({ entries: [...this.history], states: this.history.map((entry) => entry.status) })
      const turnOf = { asks: true, first: true, resumed: false, afterStop: false, label }
      const asked = list()
      const first = call(this.history).catch(() => undefined)
      await waitUntil(() => runs.length > from && !!runs.at(-1)!.acted && !!sessionManager.findOpenByOpenCodeSessionId(SESSION))
      drain = 40
      ending = plan.ending
      await this.interrupt()
      await Bun.sleep(2)
      this.request()
      this.check(runs[from]!, asked.entries, asked.states, turnOf)
      const then = runs.length
      for (const entry of asked.entries) if (entry.status === "waiting") entry.status = "stopped"
      const later = list()
      const second = call(this.history).catch(() => undefined)
      await Bun.sleep(2 + plan.gap)
      await this.interrupt()
      drain = 0
      for (const entry of this.history) {
        if (entry.status === "waiting") entry.status = "stopped"
        if (entry.status !== "open" || !(runs[from]!.text + runs[from]!.seed).includes(entry.name!)) continue
        this.taken.add(entry.id)
        if (runs[from]!.text.includes(entry.name!)) entry.status = "carried"
      }
      this.stopped = true
      await Bun.sleep(2)
      for (const run of runs.slice(then)) this.check(run, later.entries, later.states, turnOf)
      this.request()
      await this.turn(plan, label)
      await Promise.all([first, second])
      return
    }
    if (op === "send" || op === "two" || op === "file") {
      this.request(undefined, op === "file")
      if (op === "two") this.request(this.history.at(-1)!.name)
      return this.turn(plan, label)
    }
    if (op === "wake") {
      this.wake(plan.report)
      return this.turn(plan.wakes && plan.wakeFails ? { ...plan, outcome: "fail", stopsTool: false, script: ["fail"] } : plan, label)
    }
    if (op === "own") {
      this.add(user(`The working directory has changed to OWN${this.count + 1}.`), { note: true, name: `OWN${this.count + 1}` })
      this.request()
      return this.turn(plan, label)
    }
    if (op === "btw") {
      // What Cursor has not taken yet is not stopped yet.
      if (plan.back || takes === "at the end") await settleRunSavesForTests()
      const listed = this.history.filter((entry) => !entry.atHost)
      const entries = [...listed, { id: "btw", message: user(listed.filter((entry) => entry.name && !entry.file).at(-1)?.name ?? "What is up?"), note: true }]
      const start = runs.length
      script = ["answer"]
      await call(entries, { [CURSOR_SESSION_GENERATE_OPTION]: true }).catch((error: Error) => this.log.push(`   failed ${error.message}`))
      this.log.push(label)
      const run = runs[start]
      if (!run) return this.fault("SIDE-QUESTION-NO-RUN", label)
      const question = names((entries.at(-1)!.message.content[0] as { text: string }).text)[0]
      for (const name of new Set(listed.flatMap((entry) => entry.note ? [] : entry.name ?? []))) {
        const same = listed.filter((entry) => entry.name === name)
        const having = (...status: Status[]) => same.filter((entry) => status.includes(entry.status!)).length
        const count = (list: readonly string[]) => list.filter((other) => other === name).length
        const marks = count(marked(run.text)) + count(marked(run.seed))
        const lives = count(unmarked(run.text)) + count(unmarked(run.seed)) - (name === question ? 1 : 0)
        const at = `${label} ${name}[${same.map((entry) => entry.status)}] held=${run.base?.has(name) ?? "-"} live=${lives} marks=${marks}`
        if (lives > same.length - having("stopped")) this.fault("STOPPED-LIVE", at)
        if (marks > having("stopped", "carried") + having("forgotten") + same.filter((entry) => this.taken.has(entry.id) && !["stopped", "carried", "waiting"].includes(entry.status!)).length) this.fault("WANTED-MARKED", at)
        if (!run.base?.has(name) && lives + marks < having("stopped")) this.fault("STOPPED-MISSING", at)
      }
      return
    }
    if (op === "compactrun") {
      await this.compact(label)
      return this.turn(plan, label)
    }
    if (op === "compact" && plan.stopsCompaction) return this.stopCompaction(label)
    if (op === "compact" || op === "compactsend") {
      if (op === "compactsend") this.request()
      return this.compact(label)
    }
    if (op === "foreign") {
      const asked = this.request()
      for (const each of this.owed) each.unsure = true
      // Another provider's turn is none of ours, stopped or not.
      this.latest = []
      this.stopped = false
      this.intact = false
      forgetTurnMessages(SESSION)
      this.log.push(`${label} ${asked.name}`)
      if (plan.stopsForeign) await this.interrupt()
      this.add(assistant("Another model's answer"))
      for (const entry of this.history) if (entry.status === "open" || entry.status === "waiting") entry.status = "done"
      return
    }
    // An undo takes back a message and everything after it.
    const sent = this.history.flatMap((entry, at) => entry.name && !entry.note ? [at] : [])
    let at = sent.at(-1 - plan.back) ?? sent.at(-1)
    if (at === undefined) return
    await settleRunSavesForTests()
    const { name, file } = this.history[at]!
    const answersOf = (entries: readonly Entry[]) => entries.filter((entry) => entry.message.role === "assistant")
    const taken = answersOf(this.history.slice(at)), left = answersOf(this.history.slice(0, at)).filter((entry) => !isSilent(entry)).at(-1)
    const unseen = taken.length === 0 || !left ? "NOTHING" as const : taken.at(-1)!.cut ? "UNFINISHED" as const
      : (left.message.content as Array<{ type: string }>).some((part) => part.type === "tool-call") ? "TOOL-STEP" as const : undefined
    for (const entry of this.history.slice(at)) if (entry.name && !entry.note) {
      this.undone.add(entry.name)
      if (unseen) this.undoneUnseen.set(entry.name, unseen)
      else this.undoneUnseen.delete(entry.name)
    }
    // T3 takes back the whole turn: the reports in front of the message too.
    while (plan.whole && at > 0 && (isSilent(this.history[at - 1]) || (this.history[at - 1]!.note && !this.history[at - 1]!.name))) at--
    this.history = this.history.slice(0, at)
    this.intact = false
    for (const each of this.owed) {
      each.unsure = true
      if (!each.by || !this.history.includes(each.by)) each.since = "undo"
    }
    const answers = this.history.map(({ message }) => message.role === "assistant" && !(message.content as Array<{ type: string }>).some((part) => part.type === "tool-call"))
    for (const entry of this.history.slice(answers.lastIndexOf(true) + 1)) if (entry.status === "done") {
      Object.assign(entry, { status: "open", answeredMid: false })
      this.unanswered.add(entry.id)
    }
    if (plan.between && this.owed.length && this.settled()) await this.ownStep("", `${label} report`, false)
    this.request(op === "undo" ? undefined : name, op !== "undo" && file)
    if (op === "resendmore") this.request()
    if (op === "resendwake") this.wake(plan.report)
    return this.turn(plan, `${label} from ${name}`)
  }
}

/** What stays as it was, one line each. */
const ACCEPTED: Array<{ why: string; is: RegExp }> = [
  { why: "a failed request can go out twice, listed by the host and carried by us", is: /^FAILED-TWICE/ },
  { why: "a resumed turn that had shown text goes on with its last message, or only with a report", is: /^RESUMED-LOST-TEXT/ },
  { why: "a mid-turn message counts as answered when Cursor ends the stopped Run itself, and is not sent again by a Resume", is: /^RESUMED-LOST-MID-TURN/ },
  { why: "so can a report whose turn failed", is: /^REPORT-TWICE/ },
  { why: "a wake goes on with a tool step from before a Resume, also when the resumed turn was stopped", is: /^STOPPED-AGAIN-CONTINUED/ },
  { why: "limit: a report's turn left out the stopped request and was stopped too, and a Resume doesn't bring it back", is: /^RESUMED-LOST-STOPPED/ },
  { why: "limit: a Resume while a report's turn runs that left out the stopped request doesn't bring it back", is: /^RESUMED-LOST-RUNNING/ },
  { why: "a request that failed beside a report goes out twice when the host sends both again", is: /^ANSWERED-LIVE #\d+ retried/ },
  { why: "a shell's report Cursor had is not sent again when an undo has the conversation rebuilt", is: /^REPORT-LOST #\d+ (undo|resend)/ },
  { why: "a failed request goes in front of the next message, also when an undo made the host list it again", is: /^ANSWERED-LIVE-FAILED #\d+ (undo|resend)/ },
  { why: "a Stop another copy hears late also drops the failed request of the turn after it", is: /^FAILED-LOST-LATE/ },
  { why: "a picture whose turn the safety filter took back, or whose history a stopped compaction replaced, goes along once more", is: /^PICTURE-AGAIN/ },
  { why: "a waiting message goes out when the host delivers it, and is told when that turn is stopped too", is: /^TOLD-THOUGH-HELD-DELIVERED/ },
  { why: "an undo makes the host list a message again without its answer, and Cursor still holds it", is: /^TOLD-THOUGH-HELD-UNANSWERED/ },
  { why: "the host asks for text after an answered step while a stop by the safety filter waits for its reply", is: /^ANSWERED-TWICE-SWITCHED/ },
]

/** Worse than without any of this, so FAULTS lists them. Only the suite lets them pass. */
const REPORTED: Array<{ why: string; is: RegExp }> = [
  { why: "a compaction stopped after its import leaves Cursor with the stopped request, and it is told once more", is: /^TOLD-THOUGH-HELD-IMPORTED/ },
  { why: "stopped again after a Resume, it is told although Cursor holds it from before", is: /^TOLD-THOUGH-HELD-RESUMED/ },
  { why: "a report's turn left out the stopped request and was answered, and a later Resume doesn't bring it back", is: /^RESUMED-LOST-ANSWERED/ },
  { why: "limit: another copy hears late of a Stop during a compaction, and a failed request counts as stopped", is: /^FAILED-MARKED-LATE/ },
  { why: "a Resume right behind a step that ended without a word asks that step's message again", is: /^ANSWERED-LIVE-BEHIND-SILENT/ },
  { why: "a report's turn left out the stopped request and failed behind some text, and a Resume doesn't bring it back", is: /^RESUMED-LOST-FAILED/ },
]

/** The same without silent ends. FAULTS lists them. */
const FROM_BEFORE: Array<{ why: string; is: RegExp }> = [
  { why: "an undo that takes back no answer, or leaves none, goes unnoticed, and Cursor keeps what was undone", is: /^UNDONE-HELD-NOTHING / },
  { why: "so does one that leaves a tool step of the same turn last", is: /^UNDONE-HELD-TOOL-STEP / },
  { why: "so does one of a turn that failed or was stopped", is: /^UNDONE-HELD-UNFINISHED / },
  { why: "a mid-turn message Cursor took with a tool's result is left out of the history rebuilt after an undo", is: /^FAILED-LOST-BEHIND-TOOL #\d+ (undo|resend)/ },
  { why: "so is an answered one from any history rebuilt later", is: /^ANSWERED-LOST-BEHIND-TOOL / },
  { why: "a Stop also drops the failed request of the turn before it", is: /^FAILED-LOST #\d+ (?!undo|resend)/ },
  { why: "a request whose turn failed can be missing later, though a turn after it was answered", is: /^ANSWERED-LOST-FAILED / },
  { why: "a request whose turn the safety filter took back can be missing from a history rebuilt later", is: /^ANSWERED-LOST-SWITCHED / },
]

describe("random sequences around a Stop", () => {
  for (let seed = FROM; seed < FROM + SEEDS; seed++) {
    it(`seed ${seed}`, async () => {
      const sequence = new Sequence(seed)
      for (let index = 0; index < 7; index++) await sequence.step(index)
      const faults = sequence.faults.filter((fault) => !ACCEPTED.some(({ is }) => is.test(fault)))
      if (FAULTS) fs.appendFileSync(FAULTS, faults.map((fault) => `${seed} ${fault}\n`).join(""))
      else if (faults.some((fault) => ![...FROM_BEFORE, ...REPORTED].some(({ is }) => is.test(fault)))) throw new Error([...faults, ...sequence.log,
        ...runs.map(({ id, base, does, text, seed }) => `run${id} holds=[${[...base ?? []]}] does=[${does}]\n  ${JSON.stringify(text.slice(0, 700))}\n  ${JSON.stringify(seed.slice(-900))}`),
      ].join("\n"))
    })
  }
})
