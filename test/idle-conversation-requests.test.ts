/**
 * What Cursor is sent, and which of its blobs it gets back, must not depend on whether a conversation left memory while
 * it was idle. Each case runs twice against a Cursor that asks for every blob its checkpoint names.
 */
import { afterAll, afterEach, beforeAll, expect, it, setSystemTime, spyOn } from "bun:test"
import { createHash } from "node:crypto"
import http2 from "node:http2"
import fs from "node:fs"
import net from "node:net"
import path from "node:path"
import type { LanguageModelV3CallOptions, LanguageModelV3Prompt } from "@ai-sdk/provider"
import { createCursor } from "../src/index.js"
import { resetContextEpochsForTests } from "../src/context/epoch.js"
import { resetFrozenRequestContextsForTests, setFrozenRequestContext } from "../src/context/frozen.js"
import { getHostCacheDirOverride } from "../src/context/paths.js"
import { notifyHostInterrupt } from "../src/host-interrupt.js"
import { resetHostSteersForTests } from "../src/host-steer.js"
import { resetTurnStateForTests, settleRunSavesForTests } from "../src/language-model.js"
import { resetLostRequestsForTests } from "../src/lost-request.js"
import { setOfflineClockForTests } from "../src/offline.js"
import { conversationBlobTotals, resetConversationBlobsForTests } from "../src/protocol/blob-store.js"
import { resetCheckpointsForTests } from "../src/protocol/checkpoint.js"
import { MAX_ACTIVE_CONVERSATION_BINDINGS, peekConversationId, resetConversationBindingsForTests } from "../src/protocol/conversation-bind.js"
import {
  conversationCacheFilePath, resetConversationPersistenceForTests, setConversationPersistenceHookForTests,
} from "../src/protocol/conversation-persistence.js"
import {
  IDLE_CONVERSATION_MS, isConversationReleased, persistConversationState, releaseIdleConversations, resetIdleConversationsForTests, resetSnapshotGenerationsForTests,
} from "../src/protocol/conversation-state.js"
import { decodeFramePayload } from "../src/protocol/framing.js"
import { decodeMessage, encodeMessage } from "../src/protocol/messages.js"
import { resetHeldHistoryImagesForTests } from "../src/protocol/sent-history-images.js"
import { resetSessionEditsGuidanceForTests } from "../src/protocol/session-edits.js"
import { resetTurnProvenanceForTests } from "../src/protocol/turn-provenance.js"
import { sessionManager } from "../src/session.js"
import { CURSOR_COMPACTION_HOOK_OPTION, CURSOR_COMPACTION_OPTION, CURSOR_SESSION_GENERATE_OPTION } from "../src/shared.js"
import { cacheHttp2SessionForTests, closeCachedHttp2SessionsForTests } from "../src/transport/connect.js"
import { useTempHostCache } from "./host-cache.js"
import { forgetSentMessages } from "./host-messages.js"
import { hostReader } from "./host-reader.js"

const ORIGIN = "https://agentn.idle-conversation-test.cursor.sh"
const PROXY_KEYS = ["HTTPS_PROXY", "https_proxy", "NO_PROXY", "no_proxy"] as const
const SUMMARY = "The user greeted the assistant and discussed the project. All earlier details were summarized accurately for the next turn."
const savedProxy: Record<string, string | undefined> = {}
let server: http2.Http2Server
let client: http2.ClientHttp2Session

type Message = LanguageModelV3Prompt[number]
type Fields = Record<string, any>
/** What each Run does after its blobs are back: end the turn, call a tool and wait, or drop after a checkpoint. */
let script: Array<"answer" | "tool" | "drop"> = []
let sent: unknown[] = []
let runs = 0
let failing = 0
let onSummary: (() => void) | undefined
/** Runs while a call gets its token, between reading its conversation back and opening its Run. */
let onSetup: (() => void) | undefined

const frame = (payload: Uint8Array, flags = 0) => {
  const header = Buffer.alloc(5)
  header[0] = flags
  header.writeUInt32BE(payload.length, 1)
  return Buffer.concat([header, Buffer.from(payload)])
}
const blobId = (data: Uint8Array) => {
  const id = Uint8Array.from(createHash("sha256").update(data).digest())
  id[0] = 0xff
  return id
}
/** ConversationStateStructure: `turns` (8) by blob id, then the token details. */
const stateOf = (turns: readonly Uint8Array[]) => Uint8Array.from([...turns.flatMap((id) => [0x42, id.length, ...id]),
  ...encodeMessage("ConversationStateStructure", { token_details: { used_tokens: 1000 * turns.length, max_tokens: 1_000_000 } })])
const named = (state: Uint8Array = new Uint8Array()) => {
  const turns: Uint8Array[] = []
  for (let at = 0; state[at] === 0x42; at += 34) turns.push(state.slice(at + 2, at + 34))
  return turns
}

function serve(stream: http2.ServerHttp2Stream): void {
  stream.on("error", () => {})
  stream.respond({ ":status": 200, "content-type": "application/connect+proto" })
  const send = (value: Fields) => { if (!stream.destroyed) stream.write(frame(encodeMessage("AgentServerMessage", value))) }
  const replies = new Map<number, (reply: Fields) => void>()
  let kv = 0
  const ask = (args: Fields) => new Promise<Fields>((resolve) => {
    replies.set(++kv, resolve)
    send({ kv_server_message: { id: kv, ...args } })
  })
  let turns: Uint8Array[] = []
  const save = async (label: string) => {
    const data = new TextEncoder().encode(`${label} ${"x".repeat(2_000)}`)
    await ask({ set_blob_args: { blob_id: blobId(data), blob_data: data } })
    turns = [...turns, blobId(data)]
    send({ conversation_checkpoint_update: stateOf(turns) })
  }
  const end = () => { send({ interaction_update: { turn_ended: {} } }); stream.end() }
  const run = ++runs
  const start = async (request: Fields) => {
    turns = [...named(request.conversation_state)]
    const blobs: number[] = []
    for (const blob_id of turns) blobs.push((await ask({ get_blob_args: { blob_id } })).get_blob_result?.blob_data?.length ?? 0)
    sent.push({ request, blobs })
    if (request.action.summarize_action) {
      onSummary?.()
      send({ interaction_update: { summary: { summary: SUMMARY } } })
      turns = []
      await save(`summary ${run}`)
      return end()
    }
    const does = script.shift() ?? "answer"
    if (does === "tool") {
      await save(`tool ${run}`)
      return send({ exec_server_message: { id: 1, shell_args: { command: "make", tool_call_id: "call-make" } } })
    }
    send({ interaction_update: { text_delta: { text: `T${run}` } } })
    await save(`turn ${run}`)
    if (does === "drop") {
      failing = 2
      return void setTimeout(() => stream.end(frame(Buffer.from('{"error":{"code":"unavailable","message":"drop"}}'), 2)), 20)
    }
    end()
  }
  let pending = Buffer.alloc(0)
  stream.on("data", (chunk: Buffer) => {
    pending = Buffer.concat([pending, chunk])
    while (pending.length >= 5) {
      const length = pending.readUInt32BE(1)
      if (pending.length < 5 + length) break
      const message = decodeMessage<Fields>("AgentClientMessage", decodeFramePayload({ flags: pending[0]!, payload: pending.subarray(5, 5 + length) }))
      pending = pending.subarray(5 + length)
      if (message.run_request) void start(message.run_request)
      else if (message.kv_client_message) replies.get(message.kv_client_message.id ?? 0)?.(message.kv_client_message)
      else if (message.exec_client_message?.shell_stream?.exit || message.exec_client_message?.shell_result) {
        send({ interaction_update: { tool_call_completed: { call_id: "call-make", tool_call: { shell_tool_call: { args: { command: "make" } } } } } })
        send({ interaction_update: { text_delta: { text: `T${run}` } } })
        void save(`result ${run}`).then(end)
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
afterAll(async () => {
  closeCachedHttp2SessionsForTests()
  client.destroy()
  await new Promise<void>((resolve) => server.close(() => resolve()))
  for (const key of PROXY_KEYS) if (savedProxy[key] !== undefined) process.env[key] = savedProxy[key]
})
useTempHostCache()

async function restart(): Promise<void> {
  sessionManager.dispose()
  await settleRunSavesForTests()
  resetTurnStateForTests()
  resetConversationPersistenceForTests()
  resetConversationBindingsForTests()
  resetSnapshotGenerationsForTests()
  resetIdleConversationsForTests()
  resetConversationBlobsForTests()
  resetCheckpointsForTests()
  resetTurnProvenanceForTests()
  resetFrozenRequestContextsForTests()
  resetContextEpochsForTests()
  resetHeldHistoryImagesForTests()
  resetSessionEditsGuidanceForTests()
  resetLostRequestsForTests()
  resetHostSteersForTests()
  forgetSentMessages()
}
afterEach(async () => {
  setSystemTime()
  setOfflineClockForTests(undefined)
  await restart()
})

const user = (text: string): Message => ({ role: "user", content: [{ type: "text", text }] })
const assistant = (text: string): Message => ({ role: "assistant", content: [{ type: "text", text }] })
const tool = (name: string) => ({ type: "function" as const, name, inputSchema: { type: "object" as const, properties: { command: { type: "string" as const } } } })

async function call(session: string, prompt: Message[], more: { cursor?: Fields; tools?: string[] } = {}): Promise<Message | undefined> {
  cacheHttp2SessionForTests(ORIGIN, client)
  const root = getHostCacheDirOverride()!
  const model = createCursor({ name: "cursor", agentBaseURL: ORIGIN, cacheDir: root, workspaceRoot: root, retry: { baseDelayMs: 1, maxDelayMs: 2 },
    getAccessToken: async () => {
      onSetup?.()
      if (failing-- > 0) throw Object.assign(new Error("getaddrinfo ENOTFOUND"), { code: "ENOTFOUND" })
      return "example-token"
    } }).languageModel("claude-opus-5-5")
  const { stream } = await model.doStream({ prompt, headers: { "x-opencode-session-id": session },
    tools: (more.tools ?? ["bash", "read"]).map(tool), providerOptions: { cursor: more.cursor ?? {} } } as LanguageModelV3CallOptions)
  let toolCall: { toolCallId: string; input: string } | undefined
  const reader = hostReader(stream)
  for (let step = await reader.read(); !step.done; step = await reader.read()) if (step.value.type === "tool-call") toolCall = step.value
  await settleRunSavesForTests()
  return toolCall && { role: "assistant", content: [{ type: "tool-call", toolCallId: toolCall.toolCallId, toolName: "bash", input: JSON.parse(toolCall.input) }] }
}
const result = (step: Message): Message => ({ role: "tool", content: [{ type: "tool-result", toolName: "bash",
  toolCallId: (step.content[0] as { toolCallId: string }).toolCallId, output: { type: "text", value: "ok" } }] })
const summarize = { [CURSOR_COMPACTION_OPTION]: true, [CURSOR_COMPACTION_HOOK_OPTION]: "hook" }
const aside = { cursor: { [CURSOR_SESSION_GENERATE_OPTION]: true } }

const A = "ses_a"
const first = [user("One")]
const second = [...first, assistant("T1"), user("Two")]
const afterSummary = [user(`<conversation-checkpoint>\nHistory.\n\n<summary>\n${SUMMARY}\n</summary>\n</conversation-checkpoint>`), user("Next")]
const third = [...second, assistant("T2"), user("Three")]
/** A turn ends and `pause` follows while its helper waits for the network; the helper's next Run then stays open. Returns the next prompt. */
async function pauseUnderHelper(pause: () => void, tools?: string[]): Promise<Message[]> {
  const step = await call(A, first, { tools })
  let ended!: () => void
  const turn = new Promise<void>((resolve) => { ended = resolve })
  setOfflineClockForTests({ now: () => 0, sleep: async () => { await turn; pause() } })
  const helper = call(A, [user("Check the docs")], { tools: ["bash"] })
  while (runs < 2) await new Promise((resolve) => setTimeout(resolve, 1))
  await call(A, [...first, step!, result(step!)], { tools })
  ended()
  await helper
  expect(sessionManager.openSessionsStoppedWith(A)).toHaveLength(1)
  return [...first, step!, result(step!), assistant("T1"), user("Two")]
}
/** More than stay bound. They leave nothing in the blob store. */
async function saveOtherSessions(): Promise<void> {
  for (let i = 0; i < MAX_ACTIVE_CONVERSATION_BINDINGS + 5; i++) {
    await persistConversationState(getHostCacheDirOverride()!, {
      sessionKey: `ses_other_${i}`, conversationId: peekConversationId(`ses_other_${i}`), requestContext: { rules_info_complete: true },
    })
  }
}
type Case = { script?: typeof script; kept?: number; play(pause: () => void): Promise<void> }
const CASES: Record<string, Case> = {
  "a message or a Resume hours later, twice": { play: async (pause) => {
    await call(A, first); pause(); await call(A, second); pause(); await call(A, third)
  } },
  "a report into an idle thread": { play: async (pause) => {
    await call(A, first); pause()
    await call(A, [...first, assistant("T1"), user('<background-result kind="shell" id="sh_1" state="completed" command="make">\nOK\n</background-result>')])
  } },
  "a subagent woken by its id, its parent idle too": { play: async (pause) => {
    await call(A, first); await call("ses_child", [user("Task")]); pause()
    await call("ses_child", [user("Task"), assistant("T2"), user("Go on")]); pause(); await call(A, second)
  } },
  "a compaction, then the next message": { play: async (pause) => {
    await call(A, second); pause(); await call(A, second, { cursor: summarize }); pause()
    await call(A, afterSummary)
  } },
  "a fork, then the original": { play: async (pause) => {
    await call(A, first); await call(A, second); pause(); await call("ses_fork", third); pause(); await call(A, third)
  } },
  "an undo": { play: async (pause) => {
    await call(A, first); await call(A, second); pause(); await call(A, [...first, assistant("T1"), user("Other")])
  } },
  "side questions between messages": { play: async (pause) => {
    await call(A, first); pause(); await call(A, second, aside); pause(); await call(A, second, aside); pause(); await call(A, second)
  } },
  "a Stop, then the next message": { script: ["answer", "tool"], kept: 1, play: async (pause) => {
    await call(A, first); pause()
    const step = await call(A, second); await notifyHostInterrupt(A, "user", Date.now()); await settleRunSavesForTests(); pause()
    await call(A, [...second, step!, result(step!), user("Three")])
  } },
  "a tool that runs for hours": { script: ["answer", "tool"], kept: 1, play: async (pause) => {
    await call(A, first); pause(); const step = await call(A, second); pause(); await call(A, [...second, step!, result(step!)])
  } },
  "a helper's tool that outlasts the turn": { script: ["tool", "tool"], kept: 2, play: async (pause) => {
    const step = await call(A, first)
    await call(A, [user("Check the docs")], { tools: ["bash"] })
    await call(A, [...first, step!, result(step!)]); pause()
    await call(A, [...first, step!, result(step!), assistant("T1"), user("Two")])
  } },
  "a helper that waits for the network past the turn's end": { script: ["tool", "drop", "tool"], kept: 1, play: async (pause) => {
    await call(A, await pauseUnderHelper(pause))
  } },
  "a side question that waits for the network": { script: ["answer", "drop"], kept: 1, play: async (pause) => {
    setOfflineClockForTests({ now: () => 0, sleep: async () => pause() })
    await call(A, first); await call(A, second, aside)
  } },
  "a turn that waits for the network": { script: ["answer", "drop"], kept: 1, play: async (pause) => {
    setOfflineClockForTests({ now: () => 0, sleep: async () => pause() })
    await call(A, first); await call(A, second)
  } },
  "a restart, then another pause": { play: async (pause) => {
    await call(A, first); await restart(); await call(A, second, aside); pause(); await call(A, second)
  } },
}

it("a message and side questions at once after a release all get every blob", async () => {
  script = []
  sent = []
  runs = 0
  await call(A, first)
  await call(A, second)
  releaseIdleConversations(() => 0, Date.now() + IDLE_CONVERSATION_MS + 60_000)
  expect(conversationBlobTotals().conversations).toBe(0)
  await Promise.all([call(A, third), call(A, third, aside), call(A, third, aside)])
  const after = (sent as Array<{ request: Fields; blobs: number[] }>).slice(2)
  expect(after).toHaveLength(3)
  expect(after.flatMap(({ blobs }) => blobs)).not.toContain(0)
  const message = after.filter(({ request }) => request.conversation_id === (sent[0] as { request: Fields }).request.conversation_id)
  expect(message.some(({ blobs }) => blobs.length === 2)).toBe(true)
})

it("the minute's sweep releases a conversation only read from disk, but none during its compaction", async () => {
  script = []
  await call(A, first)
  await restart()
  const timers = spyOn(globalThis, "setInterval")
  let sweeps: Array<() => void>
  try {
    await call(A, second, aside)
    sweeps = timers.mock.calls.filter(([, delay]) => delay === 60_000).map(([sweep]) => sweep as () => void)
  } finally {
    timers.mockRestore()
  }
  expect(sweeps).toHaveLength(1)
  const sweepAfter = (minutes: number) => {
    setSystemTime(new Date(Date.now() + minutes * 60_000))
    sweeps[0]!()
    return conversationBlobTotals().conversations
  }
  expect(sweepAfter(10)).toBe(1)
  expect(sweepAfter(10)).toBe(0)
  let during = -1
  onSummary = () => { during = sweepAfter(20) }
  await call(A, second, { cursor: summarize })
  onSummary = undefined
  expect(during).toBe(1)
})

it("a message beside a helper's Run keeps its conversation when that Run ends during the message's setup", async () => {
  script = ["tool", "tool"]
  sent = []
  runs = 0
  const step = await call(A, first)
  await call(A, [user("Check the docs")], { tools: ["bash"] })
  const turn = [...first, step!, result(step!)]
  await call(A, turn)
  const helper = sessionManager.openSessionsStoppedWith(A)
  expect(helper).toHaveLength(1)
  let swept = 0
  onSetup = () => {
    for (const run of helper) sessionManager.close(run)
    releaseIdleConversations((key, id) => sessionManager.lastConversationUse(key, id), Date.now() + IDLE_CONVERSATION_MS + 60_000)
    swept++
  }
  try {
    await call(A, [...turn, assistant("T1"), user("Two")])
  } finally {
    onSetup = undefined
  }
  expect(swept).toBeGreaterThan(0)
  expect((sent.at(-1) as { blobs: number[] }).blobs).toEqual([2007, 2009])
})

it("beside a helper's Run, and after hundreds of other sessions, a released conversation goes on with every blob", async () => {
  script = ["tool", "drop", "tool"]
  sent = []
  runs = 0
  const next = await pauseUnderHelper(() => {
    releaseIdleConversations((key, id) => sessionManager.lastConversationUse(key, id), Date.now() + IDLE_CONVERSATION_MS + 60_000)
  })
  await saveOtherSessions()
  await call(A, next)
  const { request, blobs } = sent.at(-1) as { request: Fields; blobs: number[] }
  expect(request.conversation_state?.length ?? 0).toBeGreaterThan(0)
  expect(blobs).toEqual([2007, 2009])
})

it("a message beside a helper's Run gets its conversation while a side question still reads it", async () => {
  script = ["tool", "drop", "tool"]
  sent = []
  runs = 0
  const next = await pauseUnderHelper(() => {
    releaseIdleConversations((key, id) => sessionManager.lastConversationUse(key, id), Date.now() + IDLE_CONVERSATION_MS + 60_000)
  })
  await saveOtherSessions()
  let finish!: () => void
  const gate = new Promise<void>((resolve) => { finish = resolve })
  let reading!: () => void
  const read = new Promise<void>((resolve) => { reading = resolve })
  setConversationPersistenceHookForTests(async (phase) => { if (phase === "full-decode") { reading(); await gate } })
  try {
    const side = call(A, next, aside)
    await read
    // The message must not take the helper's Run for the owner of the conversation now.
    expect(isConversationReleased(getHostCacheDirOverride()!, A)).toBe(true)
    const message = call(A, next)
    finish()
    await Promise.all([side, message])
  } finally {
    setConversationPersistenceHookForTests()
  }
  const main = (sent[0] as { request: Fields }).request.conversation_id
  const after = (sent as Array<{ request: Fields; blobs: number[] }>).slice(-2).filter(({ request }) => request.conversation_id === main)
  expect(after.map(({ blobs }) => blobs)).toEqual([[2007, 2009]])
})

it("a compaction whose frozen context was evicted leaves a snapshot that brings the conversation back", async () => {
  script = []
  sent = []
  runs = 0
  await call(A, second)
  for (let i = 0; i < 300; i++) setFrozenRequestContext(`other-${i}`, { rules_info_complete: true })
  await call(A, second, { cursor: summarize })
  releaseIdleConversations((key, id) => sessionManager.lastConversationUse(key, id), Date.now() + IDLE_CONVERSATION_MS + 60_000)
  expect(conversationBlobTotals().conversations).toBe(0)
  await call(A, afterSummary)
  expect((sent.at(-1) as { blobs: number[] }).blobs).toHaveLength(1)
})

it("with its snapshot missing, a released conversation keeps nothing of its old turns beside a helper's Run either", async () => {
  script = ["tool", "drop", "tool"]
  sent = []
  runs = 0
  const next = await pauseUnderHelper(() => {
    releaseIdleConversations((key, id) => sessionManager.lastConversationUse(key, id), Date.now() + IDLE_CONVERSATION_MS + 60_000)
  }, ["bash", "read", "grep"])
  fs.rmSync(conversationCacheFilePath(getHostCacheDirOverride()!, A))
  await call(A, next)
  const { request } = sent.at(-1) as { request: Fields }
  expect(request.conversation_state?.length ?? 0).toBe(0)
  expect(comparable(request)).toContain('"read"')
  expect(comparable(request)).not.toContain('"grep"')
})

it("a side question late in the snapshot's day keeps the conversation for the next one", async () => {
  script = []
  sent = []
  runs = 0
  const hour = 60 * 60_000, start = Date.now()
  const sweepAt = (hours: number) => {
    setSystemTime(new Date(start + hours * hour))
    releaseIdleConversations((key, id) => sessionManager.lastConversationUse(key, id))
    return conversationBlobTotals().conversations
  }
  await call(A, first)
  expect(sweepAt(1)).toBe(0)
  setSystemTime(new Date(start + 23 * hour))
  await call(A, second, aside)
  expect(sweepAt(23.5)).toBe(1)
  setSystemTime(new Date(start + 25 * hour))
  await call(A, second)
  expect((sent.at(-1) as { blobs: number[] }).blobs).toHaveLength(1)
})

const DAMAGE: Record<string, (file: string) => void> = {
  missing: (file) => fs.rmSync(file),
  "cut off": (file) => fs.writeFileSync(file, fs.readFileSync(file).subarray(0, 60)),
  empty: (file) => fs.writeFileSync(file, ""),
  expired: () => setSystemTime(new Date(Date.now() + 25 * 60 * 60_000)),
}

/** Ids are new each time: number them by first use. */
function comparable(value: unknown): string {
  const ids = new Map<string, string>()
  return JSON.stringify(value, (_, item) => item?.type === "Buffer" ? Buffer.from(item.data).toString("base64") : item, 1)
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g, (id) => ids.get(id) ?? ids.set(id, `id${ids.size}`).get(id)!)
    .replace(/cursor-host-cache-\w+|\d{13}/g, "")
}

for (const [name, test] of Object.entries(CASES)) {
  it(name, async () => {
    const play = async (release: boolean) => {
      script = [...test.script ?? []]
      sent = []
      runs = 0
      failing = 0
      const left: number[] = []
      await test.play(() => {
        if (!release) return
        releaseIdleConversations((key, id) => sessionManager.lastConversationUse(key, id), Date.now() + IDLE_CONVERSATION_MS + 60_000)
        left.push(conversationBlobTotals().conversations)
      })
      setOfflineClockForTests(undefined)
      const all = sent as Array<{ blobs: number[] }>
      await restart()
      const root = getHostCacheDirOverride()!
      for (const entry of fs.readdirSync(root)) fs.rmSync(path.join(root, entry), { recursive: true, force: true })
      return { all: comparable(all), blobs: all.map(({ blobs }) => blobs), left }
    }
    const plain = await play(false)
    const released = await play(true)
    expect(plain.blobs.flat().length).toBeGreaterThan(0)
    expect(released.blobs.flat()).not.toContain(0)
    expect(released.left.length).toBeGreaterThan(0)
    if (test.kept) expect(released.left.at(-1)).toBe(test.kept)
    else expect(released.left.every((count) => count === 0)).toBe(true)
    expect(released.all).toBe(plain.all)
  }, 20_000)
}

for (const [name, damage] of Object.entries(DAMAGE)) {
  it(`with its snapshot ${name}, the next request is the one after a restart, with the latest instructions`, async () => {
    const play = async (release: boolean) => {
      script = []
      sent = []
      runs = 0
      const system = (content: string): Message => ({ role: "system", content })
      await call(A, [system("Old instructions."), ...first])
      await call(A, [system("New instructions."), ...second])
      if (release) releaseIdleConversations(() => 0, Date.now() + IDLE_CONVERSATION_MS + 60_000)
      expect(conversationBlobTotals().conversations).toBe(release ? 0 : 1)
      damage(conversationCacheFilePath(getHostCacheDirOverride()!, A))
      if (!release) await restart()
      await call(A, [system("New instructions."), ...third])
      setSystemTime()
      const last = comparable(sent.at(-1))
      await restart()
      const root = getHostCacheDirOverride()!
      for (const entry of fs.readdirSync(root)) fs.rmSync(path.join(root, entry), { recursive: true, force: true })
      return last
    }
    const restarted = await play(false)
    expect(restarted).toContain("New instructions.")
    expect(await play(true)).toBe(restarted)
  }, 20_000)
}
