import { afterAll, afterEach, beforeAll, describe, expect, it } from "bun:test"
import fs from "node:fs"
import http2 from "node:http2"
import net from "node:net"
import os from "node:os"
import path from "node:path"
import { type LanguageModelV3CallOptions, type LanguageModelV3StreamPart } from "@ai-sdk/provider"
import { createCursor } from "../src/index.js"
import { decodeFramePayload } from "../src/protocol/framing.js"
import { decodeMessage, encodeMessage } from "../src/protocol/messages.js"
import { cacheHttp2SessionForTests, closeCachedHttp2SessionsForTests } from "../src/transport/connect.js"
import { setHostCacheDirOverride } from "../src/context/paths.js"
import { sessionManager } from "../src/session.js"
import { resetTurnStateForTests, settleRunSavesForTests } from "../src/language-model.js"
import { resetConversationBindingsForTests } from "../src/protocol/conversation-bind.js"
import { resetCheckpointsForTests } from "../src/protocol/checkpoint.js"
import { resetConversationPersistenceForTests } from "../src/protocol/conversation-persistence.js"
import { seedText } from "./seed-text.js"
import { hostReader } from "./host-reader.js"

const ORIGIN = "https://agentn.exec-abort-held-loss.cursor.sh"
const PROXY_KEYS = ["HTTPS_PROXY", "https_proxy", "NO_PROXY", "no_proxy"] as const
let server: http2.Http2Server
let scripted: ((stream: http2.ServerHttp2Stream, message: Record<string, unknown>) => void) | undefined
const savedProxy: Record<string, string | undefined> = {}

function frame(payload: Uint8Array, flags = 0): Buffer {
  const header = Buffer.alloc(5)
  header[0] = flags
  header.writeUInt32BE(payload.length, 1)
  return Buffer.concat([header, Buffer.from(payload)])
}

beforeAll(async () => {
  for (const key of PROXY_KEYS) { savedProxy[key] = process.env[key]; delete process.env[key] }
  server = http2.createServer()
  server.on("stream", (stream) => {
    stream.respond({ ":status": 200, "content-type": "application/connect+proto" })
    stream.on("error", () => {})
    let pending = Buffer.alloc(0)
    stream.on("data", (chunk: Buffer) => {
      pending = Buffer.concat([pending, chunk])
      while (pending.length >= 5) {
        const length = pending.readUInt32BE(1)
        if (pending.length < 5 + length) break
        const message = decodeMessage<Record<string, unknown>>("AgentClientMessage", decodeFramePayload({ flags: pending[0]!, payload: pending.subarray(5, 5 + length) }))
        pending = pending.subarray(5 + length)
        scripted?.(stream, message)
      }
    })
  })
  await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", resolve) })
})

afterAll(async () => {
  closeCachedHttp2SessionsForTests()
  await new Promise<void>((resolve) => server.close(() => resolve()))
  for (const key of PROXY_KEYS) {
    if (savedProxy[key] === undefined) delete process.env[key]
    else process.env[key] = savedProxy[key]
  }
})

afterEach(() => {
  setHostCacheDirOverride(undefined)
  sessionManager.dispose()
  resetTurnStateForTests()
  resetConversationPersistenceForTests()
  resetConversationBindingsForTests()
  resetCheckpointsForTests()
  scripted = undefined
})

type RunRequest = { conversation_id: string; action: { resume_action?: unknown; user_message_action?: { user_message: { text: string } } } }
type ToolCall = Extract<LanguageModelV3StreamPart, { type: "tool-call" }>
const shellCall = (callId: string) => ({ shell_tool_call: { args: { command: `run ${callId}`, tool_call_id: callId } } })
const shellExec = (id: number, callId: string) => ({ id, shell_stream_args: { command: `run ${callId}`, tool_call_id: callId } })
const sender = (stream: http2.ServerHttp2Stream) => (value: Record<string, unknown>) =>
  stream.write(frame(encodeMessage("AgentServerMessage", value)))

function harness(key: string) {
  const requests: RunRequest[] = []
  let firstRun: http2.ServerHttp2Stream | undefined
  const connections: http2.ClientHttp2Session[] = []
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "cursor-exec-abort-held-loss-"))
  const connect = async () => {
    const current = connections.at(-1)
    if (current && !current.closed && !current.destroyed) return
    const next = http2.connect(`http://127.0.0.1:${(server.address() as net.AddressInfo).port}`)
    await new Promise<void>((resolve, reject) => { next.once("connect", () => resolve()); next.once("error", reject) })
    connections.push(next)
    cacheHttp2SessionForTests(ORIGIN, next)
  }
  const provider = createCursor({ name: "cursor", accessToken: "test-token", agentBaseURL: ORIGIN,
    workspaceRoot: root, cacheDir: root, retry: { baseDelayMs: 1, maxDelayMs: 1 } })
  let model = provider.languageModel("composer-2.5")
  const switchModel = (id: string) => { model = provider.languageModel(id) }
  const prompt: LanguageModelV3CallOptions["prompt"] = [{ role: "user", content: [{ type: "text", text: "Do the work" }] }]
  const tools = [{ type: "function" as const, name: "bash", inputSchema: { type: "object", properties: { command: { type: "string" } } } }]
  const read = async () => {
    const parts: LanguageModelV3StreamPart[] = []
    await connect()
    const { stream } = await model.doStream({ prompt, tools, headers: { "x-opencode-session-id": key } })
    const reader = hostReader(stream)
    for (;;) {
      const { done, value } = await reader.read()
      if (done) return parts
      parts.push(value)
    }
  }
  const hostCommands = async () => (await read())
    .filter((part): part is ToolCall => part.type === "tool-call" && !part.providerExecuted)
  const pushNote = (text: string) => { prompt.push({ role: "user", content: [{ type: "text", text }] }) }
  const dropNote = (text: string) => {
    prompt.splice(prompt.findIndex((message) => message.role === "user" && message.content.some((part) => part.type === "text" && part.text === text)), 1)
  }
  const pushResult = (call: ToolCall, value: string, text?: string) => {
    prompt.push({ role: "assistant", content: [...text ? [{ type: "text" as const, text }] : [],
      { type: "tool-call", toolCallId: call.toolCallId, toolName: call.toolName, input: JSON.parse(call.input) }] })
    prompt.push({ role: "tool", content: [{ type: "tool-result", toolCallId: call.toolCallId, toolName: call.toolName, output: { type: "text", value } }] })
  }
  const waitClosed = async () => {
    for (let i = 0; i < 500 && sessionManager.findOpenByOpenCodeSessionId(key); i++) await Bun.sleep(10)
  }
  /** The continuation after the cut: the rebuilt Run's seed, or the refusal's message. */
  const outcome = async () => {
    const result = await read().then(() => undefined, (error: Error) => error)
    if (result) return { rebuilt: false, message: result.message, seed: "" }
    expect(requests).toHaveLength(2)
    expect(requests[1]!.action.resume_action).toBeUndefined()
    return { rebuilt: true, message: "", seed: seedText(requests[1]!.action.user_message_action) }
  }
  const cleanup = async () => {
    sessionManager.dispose()
    await settleRunSavesForTests()
    for (const connection of connections) connection.destroy()
    setHostCacheDirOverride(undefined)
    fs.rmSync(root, { recursive: true, force: true })
  }
  const rerun = (stream: http2.ServerHttp2Stream) => {
    const send = sender(stream)
    send({ interaction_update: { text_delta: { text: "All done." } } })
    send({ interaction_update: { turn_ended: {} } })
    stream.end()
  }
  /** Records a Run request; a second one is the rebuild, which ends at once. */
  const runRequest = (stream: http2.ServerHttp2Stream, message: Record<string, unknown>) => {
    requests.push(message.run_request as RunRequest)
    if (requests.length > 1) {
      rerun(stream)
      return false
    }
    firstRun = stream
    return true
  }
  return { root, prompt, switchModel, requests, hostCommands, pushResult, pushNote, dropNote, waitClosed, outcome, cleanup, runRequest, first: () => firstRun!,
    session: () => sessionManager.findOpenByOpenCodeSessionId(key)!, streams: [] as http2.ServerHttp2Stream[] }
}

const commands = (calls: ToolCall[]) => calls.map((call) => JSON.parse(call.input).command)
const execReply = (message: Record<string, unknown>) =>
  message.exec_client_message as { id: number; shell_stream?: { exit?: unknown } } | undefined

describe("a Run held on a host call", () => {
  it("keeps the Run's configured plugin entries for a held-Run context rebuild", async () => {
    const h = harness("ses_held_configured_plugins")
    const prevXdgConfig = process.env.XDG_CONFIG_HOME
    process.env.XDG_CONFIG_HOME = path.join(h.root, "xdg")
    fs.writeFileSync(path.join(h.root, "opencode.json"), JSON.stringify({ plugins: ["-zeta"] }))
    scripted = (stream, message) => {
      if (!message.run_request || !h.runRequest(stream, message)) return
      const send = sender(stream)
      send({ interaction_update: { tool_call_started: { call_id: "first", tool_call: shellCall("first") } } })
      send({ interaction_update: { tool_requests_listed: { call_count: 1 } } })
      send({ exec_server_message: shellExec(1, "first") })
    }
    try {
      expect(commands(await h.hostCommands())).toEqual(["run first"])
      expect(h.session().configuredPlugins).toEqual({ plugin: [], plugins: ["-zeta"] })
    } finally {
      if (prevXdgConfig === undefined) delete process.env.XDG_CONFIG_HOME
      else process.env.XDG_CONFIG_HOME = prevXdgConfig
      await h.cleanup()
    }
  }, 30_000)

  it("is rebuilt from history when Cursor cuts it after text deltas that carry a message id", async () => {
    const h = harness("ses_held_loss_message_id")
    const field = (fn: number, bytes: Uint8Array) => Buffer.concat([Buffer.from([(fn << 3) | 2, bytes.length]), bytes])
    const textDelta = (text: string, messageId: string) =>
      frame(field(1, field(1, Buffer.concat([field(1, Buffer.from(text)), field(3, Buffer.from(messageId))]))))
    const step = (stream: http2.ServerHttp2Stream, id: number, callId: string, text: string, messageId: string) => {
      const send = sender(stream)
      stream.write(textDelta(text, messageId))
      send({ interaction_update: { tool_call_started: { call_id: callId, tool_call: shellCall(callId) } } })
      send({ interaction_update: { tool_requests_listed: { call_count: 1 } } })
      send({ exec_server_message: shellExec(id, callId) })
    }
    scripted = (stream, message) => {
      if (message.run_request) {
        if (h.runRequest(stream, message)) step(stream, 1, "first", "Running first.", "0b9c1f7e-3d52-4c1a-9e64-5a7d20c8f913")
        return
      }
      const reply = execReply(message)
      if (reply?.id === 1 && reply.shell_stream?.exit) {
        setTimeout(() => step(stream, 2, "second", "Now the second.", "7e21d0a4-95bb-4f3e-8c06-1d4f6b8e2a57"), 10)
      }
    }
    try {
      const calls1 = await h.hostCommands()
      expect(commands(calls1)).toEqual(["run first"])
      h.pushResult(calls1[0]!, "first result", "Running first.")
      const calls2 = await h.hostCommands()
      expect(commands(calls2)).toEqual(["run second"])
      h.first().end()
      await h.waitClosed()
      expect(h.requests).toHaveLength(1)
      h.pushResult(calls2[0]!, "second result", "Now the second.")
      const result = await h.outcome()
      expect(result.message).toBe("")
      expect(result.seed).toContain("first result")
      expect(result.seed).toContain("second result")
    } finally {
      await h.cleanup()
    }
  }, 30_000)
})

describe("exec aborts around a Run lost while the host runs its calls", () => {
  // Exec 1 is delivered and step order releases exec 2 to the host; Cursor then withdraws exec 1, which the held
  // reader queues as nothing waits on it any more, and cuts while exec 2 runs.
  for (const abort of [false, true]) {
    it(`rebuilds after Cursor ${abort ? "withdraws" : "keeps"} a delivered exec while the released call runs`, async () => {
      const h = harness(`ses_held_loss_delivered_${abort}`)
      let cut!: () => void
      const cutDone = new Promise<void>((resolve) => { cut = resolve })
      scripted = (stream, message) => {
        const send = sender(stream)
        if (message.run_request) {
          if (!h.runRequest(stream, message)) return
          send({ conversation_checkpoint_update: Uint8Array.of(10, 1, 7) })
          send({ interaction_update: { text_delta: { text: "Running both." } } })
          send({ interaction_update: { tool_call_started: { call_id: "first", tool_call: shellCall("first") } } })
          send({ interaction_update: { tool_call_started: { call_id: "second", tool_call: shellCall("second") } } })
          send({ interaction_update: { tool_requests_listed: { call_count: 2 } } })
          send({ exec_server_message: shellExec(1, "first") })
          send({ exec_server_message: shellExec(2, "second") })
          return
        }
        const reply = execReply(message)
        if (reply?.id !== 1 || !reply.shell_stream?.exit) return
        setTimeout(() => { if (abort) send({ exec_server_control_message: { abort: { id: 1 } } }) }, 40)
        setTimeout(() => { stream.end(); cut() }, 120)
      }
      try {
        const calls1 = await h.hostCommands()
        expect(commands(calls1)).toEqual(["run first"])
        h.pushResult(calls1[0]!, "first result", "Running both.")
        const calls2 = await h.hostCommands()
        expect(commands(calls2)).toEqual(["run second"])
        await cutDone
        await h.waitClosed()
        expect(h.requests).toHaveLength(1)
        h.pushResult(calls2[0]!, "second result")
        const result = await h.outcome()
        expect(result.message).toBe("")
        expect(result.seed).toContain("first result")
        expect(result.seed).toContain("second result")
      } finally {
        await h.cleanup()
      }
    }, 30_000)
  }

  // Cursor withdraws exec 1 while the host runs it, so its result never reaches the model; the next pass sends exec 2
  // and Cursor cuts while exec 2 runs.
  for (const abort of [false, true]) {
    it(`${abort ? "refuses" : "rebuilds"} a Run cut in a later pass ${abort ? "after Cursor withdrew" : "with"} an exec the host ran`, async () => {
      const h = harness(`ses_held_loss_earlier_pass_${abort}`)
      const nextPass = (send: ReturnType<typeof sender>) => {
        send({ interaction_update: { text_delta: { text: "Now the second." } } })
        send({ interaction_update: { tool_call_started: { call_id: "second", tool_call: shellCall("second") } } })
        send({ interaction_update: { tool_requests_listed: { call_count: 1 } } })
        send({ exec_server_message: shellExec(2, "second") })
      }
      scripted = (stream, message) => {
        const send = sender(stream)
        if (message.run_request) {
          if (!h.runRequest(stream, message)) return
          send({ conversation_checkpoint_update: Uint8Array.of(10, 1, 7) })
          send({ interaction_update: { text_delta: { text: "Running first." } } })
          send({ interaction_update: { tool_call_started: { call_id: "first", tool_call: shellCall("first") } } })
          send({ interaction_update: { tool_requests_listed: { call_count: 1 } } })
          send({ exec_server_message: shellExec(1, "first") })
          if (abort) {
            setTimeout(() => send({ exec_server_control_message: { abort: { id: 1 } } }), 30)
            setTimeout(() => nextPass(send), 60)
          }
          return
        }
        const reply = execReply(message)
        if (!abort && reply?.id === 1 && reply.shell_stream?.exit) setTimeout(() => nextPass(send), 10)
      }
      try {
        const calls1 = await h.hostCommands()
        expect(commands(calls1)).toEqual(["run first"])
        await Bun.sleep(150)
        h.pushResult(calls1[0]!, "first result", "Running first.")
        const calls2 = await h.hostCommands()
        expect(commands(calls2)).toEqual(["run second"])
        h.first().end()
        await h.waitClosed()
        expect(h.requests).toHaveLength(1)
        h.pushResult(calls2[0]!, "second result")
        const result = await h.outcome()
        expect(result.rebuilt).toBe(!abort)
        if (abort) expect(result.message).toContain("after history-unsafe-earlier-pass")
        else expect(result.seed).toContain("second result")
      } finally {
        await h.cleanup()
      }
    }, 30_000)
  }

  it("gives the next turn the result of a call Cursor withdrew before the Run was lost", async () => {
    const h = harness("ses_held_loss_withdrawn_then_continue")
    scripted = (stream, message) => {
      if (!message.run_request || !h.runRequest(stream, message)) return
      const send = sender(stream)
      send({ conversation_checkpoint_update: Uint8Array.of(10, 1, 7) })
      send({ interaction_update: { tool_call_started: { call_id: "first", tool_call: shellCall("first") } } })
      send({ interaction_update: { tool_requests_listed: { call_count: 1 } } })
      send({ exec_server_message: shellExec(1, "first") })
      setTimeout(() => send({ exec_server_control_message: { abort: { id: 1 } } }), 30)
      setTimeout(() => stream.end(), 80)
    }
    try {
      const [call] = await h.hostCommands()
      await h.waitClosed()
      h.pushResult(call!, "first result")
      await expect(h.hostCommands()).rejects.toThrow("continue")
      expect(h.requests).toHaveLength(1)
      h.pushNote("continue")
      const result = await h.outcome()
      expect(result.message).toBe("")
      expect(result.seed).toContain("first result")
    } finally {
      await h.cleanup()
    }
  }, 30_000)

  // Step order holds exec 2 behind exec 1, and Cursor withdraws exec 2 while the host runs exec 1. `pass1`: Cursor
  // cuts while exec 1 runs; otherwise the next pass sends exec 3 and Cursor cuts while exec 3 runs. `extra`: the abort
  // carries a field it never has, `5:2{1:2{1:2,2:0}}`.
  for (const variant of ["none", "held-abort", "held-abort-pass1", "held-abort-extra", "held-abort-extra-pass1"] as const) {
    const refused = variant.includes("extra")
    it(`${refused ? "refuses" : "rebuilds"} a lost Run after ${variant === "none" ? "no abort" : variant.replaceAll("-", " ")}`, async () => {
      const h = harness(`ses_held_loss_${variant}`)
      const pass1 = variant.endsWith("pass1")
      scripted = (stream, message) => {
        const send = sender(stream)
        if (message.run_request) {
          if (!h.runRequest(stream, message)) return
          send({ conversation_checkpoint_update: Uint8Array.of(10, 1, 7) })
          send({ interaction_update: { text_delta: { text: "Running both." } } })
          send({ interaction_update: { tool_call_started: { call_id: "first", tool_call: shellCall("first") } } })
          send({ interaction_update: { tool_call_started: { call_id: "second", tool_call: shellCall("second") } } })
          send({ interaction_update: { tool_requests_listed: { call_count: 2 } } })
          send({ exec_server_message: shellExec(1, "first") })
          send({ exec_server_message: shellExec(2, "second") })
          setTimeout(() => {
            if (refused) stream.write(frame(Uint8Array.of(0x2a, 0x06, 0x0a, 0x04, 0x08, 0x02, 0x10, 0x00)))
            else if (variant !== "none") send({ exec_server_control_message: { abort: { id: 2 } } })
          }, 30)
          return
        }
        const reply = execReply(message)
        if (!pass1 && variant !== "none" && reply?.id === 1 && reply.shell_stream?.exit) {
          setTimeout(() => {
            send({ interaction_update: { text_delta: { text: "Then the third." } } })
            send({ interaction_update: { tool_call_started: { call_id: "third", tool_call: shellCall("third") } } })
            send({ interaction_update: { tool_requests_listed: { call_count: 1 } } })
            send({ exec_server_message: shellExec(3, "third") })
          }, 10)
        }
      }
      try {
        const calls1 = await h.hostCommands()
        expect(commands(calls1)).toEqual(["run first"])
        await Bun.sleep(100)
        let last = calls1[0]!
        let lastResult = "first result"
        if (!pass1) {
          h.pushResult(calls1[0]!, "first result", "Running both.")
          const calls2 = await h.hostCommands()
          // An abort of an unknown shape is not applied before the pump reads it, so step order releases exec 2.
          const second = variant === "none" || refused
          expect(commands(calls2)).toEqual([second ? "run second" : "run third"])
          last = calls2[0]!
          lastResult = second ? "second result" : "third result"
        }
        h.first().end()
        await h.waitClosed()
        expect(h.requests).toHaveLength(1)
        h.pushResult(last, lastResult, pass1 ? "Running both." : undefined)
        const result = await h.outcome()
        expect(result.rebuilt).toBe(!refused)
        if (refused) {
          expect(result.message).toContain("unknown-or-malformed-frame")
        } else {
          expect(result.seed).toContain(lastResult)
          expect(result.seed.includes("second result")).toBe(variant === "none")
        }
      } finally {
        await h.cleanup()
      }
    }, 30_000)
  }
})

describe("a host note Cursor appended to a Run lost while the host runs its calls", () => {
  const NOTE = `<background-result kind="shell" id="sh_1" state="completed" command="make assets">\nassets are built\n</background-result>`
  const NOTICE = `<system-update>\n${NOTE}\n</system-update>`

  // `missing`: Cursor's checkpoint holds the note, so the provider tracks it no longer, and host history lost it.
  // `carried`: host history lost it, but the Run still tracks it.
  for (const variant of ["held", "checkpointed", "carried", "missing", "earlier-pass", "earlier-pass-missing"] as const) {
    const refused = variant === "missing"
    it(`${refused ? "refuses" : "rebuilds"} the Run (${variant})`, async () => {
      const h = harness(`ses_held_loss_note_${variant}`)
      const earlier = variant.startsWith("earlier-pass")
      const injected: string[] = []
      const call = (send: ReturnType<typeof sender>, id: number, callId: string) => {
        send({ interaction_update: { tool_call_started: { call_id: callId, tool_call: shellCall(callId) } } })
        send({ interaction_update: { tool_requests_listed: { call_count: 1 } } })
        send({ exec_server_message: shellExec(id, callId) })
      }
      scripted = (stream, message) => {
        const send = sender(stream)
        if (message.run_request) {
          if (!h.runRequest(stream, message)) return
          send({ conversation_checkpoint_update: Uint8Array.of(10, 1, 7) })
          call(send, 1, "first")
          return
        }
        const injection = (message.conversation_action as { inject_context_action?: {
          injection_id: string; user_context: { user_message: { text: string; message_id: string } } } } | undefined)?.inject_context_action
        if (injection) {
          const { text, message_id } = injection.user_context.user_message
          injected.push(text)
          send({ interaction_update: { context_injection_state: { injection_id: injection.injection_id, state: { delivered: {} } } } })
          send({ interaction_update: { user_message_appended: { user_message: { text, message_id } } } })
          if (["checkpointed", "missing", "earlier-pass-missing"].includes(variant)) {
            send({ conversation_checkpoint_update: Uint8Array.of(10, 1, 8) })
          }
          call(send, 2, "second")
          return
        }
        const reply = execReply(message)
        if (earlier && reply?.id === 2 && reply.shell_stream?.exit) call(send, 3, "third")
      }
      try {
        const steps = earlier ? ["first", "second", "third"] : ["first", "second"]
        for (const step of steps) {
          const calls = await h.hostCommands()
          expect(commands(calls)).toEqual([`run ${step}`])
          if (step === steps.at(-1)) {
            h.first().close(http2.constants.NGHTTP2_INTERNAL_ERROR)
            await h.waitClosed()
          }
          h.pushResult(calls[0]!, `${step} result`)
          if (step === "first") h.pushNote(NOTICE)
        }
        expect(injected).toEqual([NOTE])
        if (variant === "carried" || variant.endsWith("missing")) h.dropNote(NOTICE)
        const result = await h.outcome()
        expect(result.rebuilt).toBe(!refused)
        if (refused) {
          expect(result.message).toContain("appended-injection")
          expect(h.requests).toHaveLength(1)
          return
        }
        if (variant !== "earlier-pass-missing") expect(result.seed.split("assets are built")).toHaveLength(2)
        for (const step of steps) expect(result.seed.split(`${step} result`)).toHaveLength(2)
      } finally {
        await h.cleanup()
      }
    }, 30_000)
  }
})

describe("a runtime file Cursor uses in a Run lost while the host runs its calls", () => {
  // `queued write`: it saves a call Cursor ran itself and arrives unread behind the running call, with that call's end.
  for (const use of ["write", "failed write", "read", "queued write"] as const) {
    const rebuilds = use === "write" || use === "failed write"
    it(`${rebuilds ? "rebuilds" : "refuses"} the Run after a ${use}`, async () => {
      const h = harness(`ses_held_loss_spill_${use.replace(" ", "_")}`)
      let file = ""
      scripted = (stream, message) => {
        const send = sender(stream)
        if (message.run_request) {
          if (!h.runRequest(stream, message)) return
          send({ conversation_checkpoint_update: Uint8Array.of(10, 1, 7) })
          send({ exec_server_message: shellExec(1, "first") })
          return
        }
        const reply = execReply(message)
        if (reply?.id !== 1 || !reply.shell_stream?.exit) return
        const env = h.session().requestContext.env as { project_folder: string }
        file = path.join(env.project_folder, "agent-tools", "12345678-1234-1234-1234-123456789abc.txt")
        if (use !== "queued write") {
          send({ exec_server_message: { id: 50, write_args: { path: file, file_text: use === "failed write" ? "not text\0" : "a large output" } } })
        }
        if (use === "read") send({ exec_server_message: { id: 51, read_args: { path: file } } })
        send({ exec_server_message: shellExec(2, "second") })
      }
      const queueWrite = async () => {
        const send = sender(h.first())
        const fetch = { web_fetch_tool_call: { args: { url: "https://example.com/status" } } }
        send({ interaction_update: { tool_call_started: { call_id: "fetch", tool_call: fetch } } })
        send({ exec_server_message: { id: 50, write_args: { path: file, file_text: "a page", tool_call_id: "fetch" } } })
        send({ interaction_update: { tool_call_completed: { call_id: "fetch", tool_call: fetch } } })
        for (let i = 0; i < 500 && (h.session().heldFrames?.length ?? 0) < 3; i++) await Bun.sleep(10)
        expect(h.session().heldFrames).toHaveLength(3)
      }
      try {
        for (const step of ["first", "second"]) {
          const calls = await h.hostCommands()
          expect(commands(calls)).toEqual([`run ${step}`])
          if (step === "second") {
            if (use === "queued write") await queueWrite()
            h.first().close(http2.constants.NGHTTP2_INTERNAL_ERROR)
            await h.waitClosed()
          }
          h.pushResult(calls[0]!, `${step} result`)
        }
        const result = await h.outcome()
        expect(result.rebuilt).toBe(rebuilds)
        if (use === "read") expect(result.message).toContain("provider-answered-exec id=51")
        else if (use === "queued write") expect(result.message).toContain("a call Cursor ran itself")
        else for (const step of ["first", "second"]) expect(result.seed.split(`${step} result`)).toHaveLength(2)
      } finally {
        await h.cleanup()
      }
    }, 30_000)
  }
})

describe("a message sent after a Run was lost while the host ran its call", () => {
  const NOTE = `<system-update>\n<background-result kind="shell" id="sh_1" state="completed" command="make assets">\nassets are built\n</background-result>\n</system-update>`
  const CHECKPOINTS = [Uint8Array.of(10, 1, 7), Uint8Array.of(10, 1, 8), Uint8Array.of(10, 1, 9)] as const
  const times = (text: string, part: string) => text.split(part).length - 1
  const stateOf = (request: RunRequest) => Buffer.from((request as { conversation_state?: Uint8Array }).conversation_state ?? [])

  /**
   * Each Run asks for `perRun` commands, a checkpoint holding every result but the last one's, then ends its turn.
   * `refuse`: the last pass also has a frame history can't account for.
   */
  function serve(h: ReturnType<typeof harness>, perRun: number[], refuse = false) {
    scripted = (stream, message) => {
      const send = sender(stream)
      const total = (run: number) => perRun.slice(0, run + 1).reduce((sum, count) => sum + count, 0)
      const run = h.streams.includes(stream) ? h.streams.indexOf(stream) : h.streams.push(stream) - 1
      const next = (id: number) => {
        if (id > total(run)) {
          send({ interaction_update: { text_delta: { text: "All done." } } })
          send({ conversation_checkpoint_update: CHECKPOINTS[2] })
          send({ interaction_update: { turn_ended: {} } })
          stream.end()
          return
        }
        if (refuse && id === total(run)) stream.write(frame(Uint8Array.of(0xa2, 0x06, 0)))
        send({ interaction_update: { tool_call_started: { call_id: `c${id}`, tool_call: shellCall(`c${id}`) } } })
        send({ interaction_update: { tool_requests_listed: { call_count: 1 } } })
        send({ exec_server_message: shellExec(id, `c${id}`) })
      }
      if (message.run_request) {
        h.requests.push(message.run_request as RunRequest)
        send({ conversation_checkpoint_update: CHECKPOINTS[0] })
        next(run === 0 ? 1 : total(run - 1) + 1)
        return
      }
      const reply = execReply(message)
      if (!reply?.shell_stream?.exit) return
      const callId = `c${reply.id}`
      send({ interaction_update: { tool_call_completed: { call_id: callId, tool_call: shellCall(callId) } } })
      send({ conversation_checkpoint_update: CHECKPOINTS[1] })
      next(reply.id + 1)
    }
  }
  const step = async (h: ReturnType<typeof harness>, id: number, lose: boolean) => {
    const calls = await h.hostCommands()
    expect(commands(calls)).toEqual([`run c${id}`])
    if (lose) {
      h.streams.at(-1)!.close(http2.constants.NGHTTP2_INTERNAL_ERROR)
      await h.waitClosed()
    }
    h.pushResult(calls[0]!, `result ${id};`)
  }
  const finish = async (h: ReturnType<typeof harness>) => {
    expect(await h.hostCommands()).toEqual([])
    h.prompt.push({ role: "assistant", content: [{ type: "text", text: "All done." }] })
  }

  for (const variant of ["message", "refused, then continue", "note and message", "another model"] as const) {
    it(`goes with the finished result to a rebuilt Run, and the turn after resumes that one (${variant})`, async () => {
      const h = harness(`ses_lost_then_${variant.replaceAll(/\W+/g, "_")}`)
      const refused = variant.startsWith("refused")
      serve(h, [2, 0, 0], refused)
      try {
        await step(h, 1, false)
        await step(h, 2, true)
        if (refused) {
          expect((await h.hostCommands().then(() => undefined, (error: Error) => error))?.message).toContain("unknown-or-malformed-frame")
          expect(h.requests).toHaveLength(1)
        }
        if (variant === "note and message") h.pushNote(NOTE)
        if (variant === "another model") h.switchModel("gpt-5.4-mini")
        h.pushNote("Also check the logs.")
        await finish(h)
        expect(h.requests).toHaveLength(2)
        const [lost, rebuilt] = h.requests as [RunRequest, RunRequest]
        expect(rebuilt.conversation_id).not.toBe(lost.conversation_id)
        expect(stateOf(rebuilt)).toHaveLength(0)
        const text = seedText(rebuilt.action.user_message_action)
        for (const part of ["result 1;", "result 2;", "Also check the logs."]) expect(times(text, part)).toBe(1)
        expect(times(text, "assets are built")).toBe(variant === "note and message" ? 1 : 0)
        h.pushNote("Thanks. Next?")
        await finish(h)
        expect(h.requests[2]!.conversation_id).toBe(rebuilt.conversation_id)
        expect(stateOf(h.requests[2]!)).toEqual(Buffer.from(CHECKPOINTS[2]))
      } finally {
        await h.cleanup()
      }
    }, 30_000)
  }

  it("goes with the results of every lost Run", async () => {
    const h = harness("ses_lost_twice_then_message")
    serve(h, [1, 1, 0])
    try {
      await step(h, 1, true)
      h.pushNote("Go on.")
      await step(h, 2, true)
      h.pushNote("Also check the logs.")
      await finish(h)
      expect(new Set(h.requests.map((request) => request.conversation_id)).size).toBe(3)
      const text = seedText(h.requests[2]!.action.user_message_action)
      for (const part of ["result 1;", "result 2;", "Go on.", "Also check the logs."]) expect(times(text, part)).toBe(1)
    } finally {
      await h.cleanup()
    }
  }, 30_000)

  for (const variant of ["no loss", "interrupted call"] as const) {
    it(`resumes the checkpoint when no finished result is missing (${variant})`, async () => {
      const h = harness(`ses_not_lost_${variant.replace(" ", "_")}`)
      serve(h, [2, 0])
      try {
        await step(h, 1, false)
        await step(h, 2, variant !== "no loss")
        if (variant === "no loss") await finish(h)
        if (variant === "interrupted call") {
          const part = (h.prompt.at(-1)!.content as Array<{ output: unknown }>)[0]!
          part.output = { type: "error-text", value: "Tool execution aborted" }
        }
        h.pushNote("Also check the logs.")
        await finish(h)
        expect(h.requests).toHaveLength(2)
        expect(h.requests[1]!.conversation_id).toBe(h.requests[0]!.conversation_id)
        expect(stateOf(h.requests[1]!)).toEqual(Buffer.from(CHECKPOINTS[variant === "no loss" ? 2 : 1]))
      } finally {
        await h.cleanup()
      }
    }, 30_000)
  }
})
