import { hasHostHistoryRewrite, noteHostHistoryRewrite, resetHostHistoryRewritesForTests } from "../src/host-history-rewrite.js"
import { onCopyStateReplaced } from "../src/protocol/conversation-state.js"
import { afterAll, afterEach, beforeAll, describe, expect, it, setSystemTime } from "bun:test"
import fs from "node:fs"
import http2 from "node:http2"
import net from "node:net"
import os from "node:os"
import path from "node:path"
import { directoryLinkType } from "./platform.js"
import { pathToFileURL } from "node:url"
import { APICallError, type LanguageModelV3, type LanguageModelV3CallOptions, type LanguageModelV3StreamPart } from "@ai-sdk/provider"
import { createCursor } from "../src/index.js"
import { CursorAuthError, CursorRetryExhaustedError, CursorServerError, CursorTransportError } from "../src/errors.js"
import { decodeFramePayload } from "../src/protocol/framing.js"
import { decodeMessage, encodeMessage } from "../src/protocol/messages.js"
import { encodeJsonAsValue, readAllFields } from "../src/protocol/struct.js"
import { cacheHttp2SessionForTests, closeCachedHttp2SessionsForTests, CursorRunInterruptedError, frameArrival, lastFrameArrival } from "../src/transport/connect.js"
import { resetAgentUrlCache } from "../src/agent-url.js"
import { setHostCacheDirOverride } from "../src/context/paths.js"
import { sessionManager } from "../src/session.js"
import { resetShellCompletionsForTests, trackNativeShellNotice } from "../src/shell-completion.js"
import {
  releaseHostNoteInjectionsForTests, resetTurnStateForTests, restorePersistedHostNotes, settleRunSavesForTests,
} from "../src/language-model.js"
import { encodePersistedHostNotes } from "../src/protocol/host-notes.js"
import { peekConversationId, resetConversationBindingsForTests } from "../src/protocol/conversation-bind.js"
import { resetCheckpointsForTests } from "../src/protocol/checkpoint.js"
import { resetConversationPersistenceForTests } from "../src/protocol/conversation-persistence.js"
import { recordPlanOperation, resetPlanOperationsForTests } from "../src/protocol/plan-operations.js"
import { notifyHostInterrupt } from "../src/host-interrupt.js"
import { resetActiveCursorModesForTests, setActiveCursorMode, takeActiveCursorModeReminder } from "../src/protocol/switch-mode.js"
import { CURSOR_COMPACTION_OPTION, CURSOR_INTERRUPTED_CALLS_OPTION, CURSOR_SESSION_GENERATE_OPTION } from "../src/shared.js"
import { TOOL_RESULT_STATUS_KEY } from "../src/opencode2/tool-results.js"
import { withTempHostCache } from "./host-cache.js"
import { hostReader } from "./host-reader.js"
import { setMinSummaryCharsForTests } from "../src/compaction-run.js"
import { seedText } from "./seed-text.js"
import { waitUntil } from "./wait-until.js"

const ORIGIN = "https://agentn.run-error-test.cursor.sh"
const PROXY_KEYS = ["HTTPS_PROXY", "https_proxy", "NO_PROXY", "no_proxy"] as const
// ErrorDetails{error:13, details{title, detail, is_retryable:false, analytics}, is_expected:true}, as Cursor sent it.
const POLICY_BLOCK = "CA0SlgEKHFJlcXVlc3QgYmxvY2tlZCBieSBBbnRocm9waWMSXVdlIGFyZSB1bmFibGUgdG8gY29tcGxldGUgdGhpcyByZXF1ZXN0IGJlY2F1c2UgaXQgd2FzIGJsb2NrZWQgdW5kZXIgQW50aHJvcGljJ3MgVXNhZ2UgUG9saWN5LiAAUhUKE2N5YmVyX3BvbGljeV9yZXZpZXcYAQ"
// ErrorDetails{error:ERROR_UNAUTHORIZED, details{title:"Unauthorized request.", detail:"The provider refused to serve
// this request based on the content", is_retryable:false, analytics{action_required:"login"}}, is_expected:true}, as Cursor sent it.
const CONTENT_REFUSAL = "CCYSYwoVVW5hdXRob3JpemVkIHJlcXVlc3QuEj9UaGUgcHJvdmlkZXIgcmVmdXNlZCB0byBzZXJ2ZSB0aGlzIHJlcXVlc3QgYmFzZWQgb24gdGhlIGNvbnRlbnQgAFIHCgVsb2dpbhgB"
// ErrorDetails{error:ERROR_RATE_LIMITED_CHANGEABLE, details{title:"Your team has reached its usage limit", detail:"Click
// Continue to increase your team's on-demand limit by $800 per month.", …}, is_expected:true}, as Cursor sent it on 2026-12-17.
const TEAM_LIMIT = "CDMS9wEKJVlvdXIgdGVhbSBoYXMgcmVhY2hlZCBpdHMgdXNhZ2UgbGltaXQSSUNsaWNrIENvbnRpbnVlIHRvIGluY3JlYXNlIHlvdXIgdGVhbSdzIG9uLWRlbWFuZCBsaW1pdCBieSAkODAwIHBlciBtb250aC4gACgAOhEKDWZhbGxiYWNrTW9kZWwSADoVCg1zcGVuZExpbWl0SGl0EgR0cnVlOg8KC2NoYXRNZXNzYWdlEgBCOQoIQ29udGludWU6LQoRdGVhbUxpbWl0SW5jcmVhc2USGAoRdGVhbUxpbWl0SW5jcmVhc2USAzgwMFIJCgd1cGdyYWRlGAE"
const TEAM_LIMIT_END = JSON.stringify({ error: { code: "resource_exhausted", message: "Error",
  details: [{ type: "aiserver.v1.ErrorDetails", value: TEAM_LIMIT }] } })
// ErrorDetails{error:ERROR_RATE_LIMITED_CHANGEABLE, details{title:"Model unavailable on Free", …}}, as Cursor sent it on 2026-12-27.
const FREE_ACCOUNT_ERROR = { code: "resource_exhausted", message: "Error", details: [{ type: "aiserver.v1.ErrorDetails",
  value: "CDMS9wEKGU1vZGVsIHVuYXZhaWxhYmxlIG9uIEZyZWUSaEZyZWUgaW5jbHVkZXMgR3JvayA0LjcsIEdyb2sgNC42LCBhbmQgQXV0byB3aXRoIGZpeGVkIHNldHRpbmdzLiBTd2l0Y2ggdG8gYW4gaW5jbHVkZWQgbW9kZWwgdG8gY29udGludWUuIAAoADoQCghoaWRlSWNvbhIEdHJ1ZToXCg9oaWRlS2V5YmluZGluZ3MSBHRydWVCGQoOVXBncmFkZSB0byBQcm8SBwoDcHJvGABCGwoOU3dpdGNoIHRvIEF1dG8aCQoHZGVmYXVsdFIJCgd1cGdyYWRlGAE" }] }
const TEAM_LIMIT_RAISED_END = TEAM_LIMIT_END.replace(TEAM_LIMIT, Buffer.from(
  Buffer.from(TEAM_LIMIT, "base64").toString("latin1").replace("$800", "$900"), "latin1").toString("base64"))
/** ErrorDetails{error, details{title, detail, is_retryable:false}} for a limit Cursor names by enum only. */
const namedLimitEnd = (error: number, detail: string) => {
  const title = Buffer.from("Rate limited")
  const text = Buffer.from(detail)
  const custom = Buffer.concat([Buffer.of(0x0a, title.length), title, Buffer.of(0x12, text.length), text, Buffer.of(0x20, 0)])
  const value = Buffer.concat([Buffer.of(0x08, error, 0x12, custom.length), custom]).toString("base64")
  return JSON.stringify({ error: { code: "resource_exhausted", message: "Error", details: [{ type: "aiserver.v1.ErrorDetails", value }] } })
}

let server: http2.Http2Server
let client: http2.ClientHttp2Session
let trailer: Record<string, unknown> = {}
let runs = 0
let partialOutput: boolean | Buffer = false
let bareEof = false
let scripted: ((stream: http2.ServerHttp2Stream, message: Record<string, unknown>) => void) | undefined
const savedProxy: Record<string, string | undefined> = {}

function varint(value: number): number[] {
  const out: number[] = []
  while (value > 0x7f) {
    out.push((value & 0x7f) | 0x80)
    value >>>= 7
  }
  out.push(value)
  return out
}

function frame(payload: Uint8Array, flags = 0): Buffer {
  const header = Buffer.alloc(5)
  header[0] = flags
  header.writeUInt32BE(payload.length, 1)
  return Buffer.concat([header, Buffer.from(payload)])
}

/** `mcp_args.args` map entries, as raw protobuf bytes. */
function mcpArgs(args: Record<string, unknown>): Uint8Array[] {
  const struct = readAllFields(encodeJsonAsValue(args)).find((field) => field.fn === 5)!.bytes!
  return readAllFields(struct).map((field) => field.bytes!)
}

/**
 * A text delta as Cursor sends it since 2026-12-22 (#330), in independent bytes: AgentServerMessage #1 →
 * InteractionUpdate text_delta #1 {text #1, message id #3} beside message_started_at_ms #25. The schema has no #3.
 */
function textDeltaWithId(text: string, ids = 1): Buffer {
  const field = (fn: number, body: Uint8Array) => Buffer.from([fn << 3 | 2, body.length, ...body])
  const id = field(3, Buffer.from("7f1c1d0e-5a52-4c39-9d0b-0c6f1f3f2a11"))
  const delta = Buffer.concat([field(1, Buffer.from(text)), ...Array<Buffer>(ids).fill(id)])
  return frame(field(1, Buffer.concat([field(1, delta), Buffer.from([0xc8, 0x01, 0x05])])))
}

beforeAll(async () => {
  // Compaction fixtures use short placeholder summaries.
  setMinSummaryCharsForTests(1)
  for (const key of PROXY_KEYS) {
    savedProxy[key] = process.env[key]
    delete process.env[key]
  }
  server = http2.createServer()
  server.on("stream", (stream) => {
    stream.on("error", () => {})
    stream.respond({ ":status": 200, "content-type": "application/connect+proto" })
    let pending = Buffer.alloc(0)
    stream.on("data", (chunk: Buffer) => {
      pending = Buffer.concat([pending, chunk])
      while (pending.length >= 5) {
        const length = pending.readUInt32BE(1)
        if (pending.length < 5 + length) break
        const message = decodeMessage<Record<string, unknown>>("AgentClientMessage", decodeFramePayload({ flags: pending[0]!, payload: pending.subarray(5, 5 + length) }))
        pending = pending.subarray(5 + length)
        if (scripted) { scripted(stream, message); continue }
        if (!message.run_request) continue
        runs++
        if (partialOutput) {
          stream.write(partialOutput === true ? frame(encodeMessage("AgentServerMessage", {
            interaction_update: { thinking_delta: { text: "Already delivered" } },
          })) : partialOutput)
        }
        if (!bareEof) stream.write(frame(Buffer.from(JSON.stringify(trailer)), 2))
        stream.end()
      }
    })
  })
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject)
    server.listen(0, "127.0.0.1", resolve)
  })
  const address = server.address() as net.AddressInfo
  client = http2.connect(`http://127.0.0.1:${address.port}`)
  await new Promise<void>((resolve, reject) => {
    client.once("connect", () => resolve())
    client.once("error", reject)
  })
})

afterAll(async () => {
  setMinSummaryCharsForTests()
  closeCachedHttp2SessionsForTests()
  client?.destroy()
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
  resetHostHistoryRewritesForTests()
  resetConversationPersistenceForTests()
  resetConversationBindingsForTests()
  resetCheckpointsForTests()
  runs = 0
  partialOutput = false
  bareEof = false
  scripted = undefined
})

async function streamError(sessionKey: string, tools?: LanguageModelV3CallOptions["tools"]): Promise<unknown> {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "cursor-run-error-"))
  cacheHttp2SessionForTests(ORIGIN, client)
  try {
    const model = createCursor({
      name: "cursor", accessToken: "example-token", agentBaseURL: ORIGIN, cacheDir: root,
      retry: { maxAttempts: 2, baseDelayMs: 1, maxDelayMs: 1 },
    })
      .languageModel("composer-2.5")
    const { stream } = await model.doStream({
      prompt: [{ role: "user", content: [{ type: "text", text: "Hello" }] }],
      ...(tools ? { tools } : {}),
      headers: { "x-opencode-session-id": sessionKey },
    } as LanguageModelV3CallOptions)
    const reader = hostReader(stream)
    for (;;) {
      const { done } = await reader.read()
      if (done) return undefined
    }
  } catch (error) {
    return error
  } finally {
    await settleRunSavesForTests()
    fs.rmSync(root, { recursive: true, force: true })
  }
}

describe("a Run resumed from a checkpoint", () => {
  it("records the checkpoint it started from, so Cursor sending it back is no progress", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "cursor-seeded-resume-"))
    const checkpoint = Uint8Array.of(10, 1, 9)
    const key = "ses_seeded_resume"
    let sentState: Uint8Array | undefined
    let recorded: Uint8Array | undefined
    scripted = (stream, message) => {
      if (!message.run_request) return
      const send = (value: Record<string, unknown>) => stream.write(frame(encodeMessage("AgentServerMessage", value)))
      runs++
      if (runs === 1) {
        send({ conversation_checkpoint_update: checkpoint })
        stream.end(frame(Buffer.from('{"error":{"code":"unavailable"}}'), 2))
        return
      }
      sentState = (message.run_request as { conversation_state?: Uint8Array }).conversation_state
      void (async () => {
        for (let i = 0; i < 200 && !recorded; i++) {
          recorded = sessionManager.findOpenByOpenCodeSessionId(key)?.resumedFromCheckpoint
          if (!recorded) await new Promise(resolve => setTimeout(resolve, 10))
        }
        send({ interaction_update: { turn_ended: {} } })
        stream.end()
      })()
    }
    cacheHttp2SessionForTests(ORIGIN, client)
    try {
      const model = createCursor({ name: "cursor", accessToken: "example-token", agentBaseURL: ORIGIN, cacheDir: root,
        retry: { maxAttempts: 2, baseDelayMs: 1, maxDelayMs: 1 } }).languageModel("composer-2.5")
      const turn = async (prompt: LanguageModelV3CallOptions["prompt"]) => {
        const { stream } = await model.doStream({ prompt, headers: { "x-opencode-session-id": key },
          tools: [{ type: "function", name: "bash", inputSchema: { type: "object", properties: {} } }] } as LanguageModelV3CallOptions)
        const reader = hostReader(stream)
        while (!(await reader.read()).done) { /* drain */ }
      }
      await turn([{ role: "user", content: [{ type: "text", text: "Hello" }] }])
    } finally {
      await settleRunSavesForTests()
      fs.rmSync(root, { recursive: true, force: true })
    }
    expect(runs).toBe(2)
    expect(Array.from(sentState ?? [])).toEqual([10, 1, 9])
    expect(Array.from(recorded ?? [])).toEqual([10, 1, 9])
  })
})

describe("checkpoint eligibility across host results", () => {
  const readParts = async (model: LanguageModelV3, options: LanguageModelV3CallOptions) => {
    const parts: LanguageModelV3StreamPart[] = []
    const { stream } = await model.doStream(options)
    const reader = hostReader(stream)
    for (;;) {
      const { done, value } = await reader.read()
      if (done) return parts
      parts.push(value)
    }
  }
  const appendResult = (prompt: LanguageModelV3CallOptions["prompt"], parts: LanguageModelV3StreamPart[], output: string) => {
    const call = parts.find(part => part.type === "tool-call")
    if (!call || call.type !== "tool-call") throw new Error("Expected a host tool call")
    prompt.push({ role: "assistant", content: [{ type: "tool-call", toolCallId: call.toolCallId, toolName: call.toolName, input: JSON.parse(call.input) }] })
    prompt.push({ role: "tool", content: [{ type: "tool-result", toolCallId: call.toolCallId, toolName: call.toolName, output: { type: "text", value: output } }] })
  }

  for (const scenario of ["finished", "held", "restart"] as const) {
    it(`rebases committed foreign compaction from ${scenario} and keeps the next turn warm`, async () => {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), "cursor-foreign-compaction-"))
      const key = `ses_foreign_compaction_${scenario}`
      const checkpoint = Uint8Array.of(0x2a, 5, 8, 42, 16, 0x80, 2)
      type Request = { conversation_id: string; conversation_group_id: string; conversation_state?: Uint8Array;
        action: { resume_action?: unknown; user_message_action?: { user_message: { text: string } } } }
      const requests: Request[] = []
      scripted = (stream, message) => {
        if (!message.run_request) return
        requests.push(message.run_request as Request)
        const send = (value: Record<string, unknown>) => stream.write(frame(encodeMessage("AgentServerMessage", value)))
        send({ conversation_checkpoint_update: checkpoint })
        if (scenario === "held" && requests.length === 1) {
          send({ exec_server_message: { id: 1, shell_args: { command: "echo done", tool_call_id: "command" } } })
        } else {
          send({ interaction_update: { text_delta: { text: "Cursor answer" } } })
          send({ interaction_update: { turn_ended: {} } })
          stream.end()
        }
      }
      cacheHttp2SessionForTests(ORIGIN, client)
      try {
        const model = createCursor({ name: "cursor", accessToken: "example-token", agentBaseURL: ORIGIN,
          cacheDir: root, workspaceRoot: root }).languageModel("composer-2.5")
        const prompt: LanguageModelV3CallOptions["prompt"] = [{ role: "user", content: [{ type: "text", text: "Original large history" }] }]
        const options: LanguageModelV3CallOptions = { prompt, headers: { "x-opencode-session-id": key },
          tools: [{ type: "function", name: "bash", inputSchema: { type: "object", properties: { command: { type: "string" } } } }] }
        // Fork: a note the held Run carries is not in the compacted history and must reach the replacement Run.
        if (scenario === "held") restorePersistedHostNotes(key, encodePersistedHostNotes(["<system-update>Use bazel for builds.</system-update>"]))
        const parts = await readParts(model, options)
        if (scenario === "held") expect(requests[0]!.action.user_message_action!.user_message.text).toContain("Use bazel for builds.")
        if (scenario === "held") {
          appendResult(prompt, parts, "COMPLETED_HOST_RESULT")
          await notifyHostInterrupt(key, "shutdown")
        } else prompt.push({ role: "assistant", content: [{ type: "text", text: "Cursor answer" }] })
        await noteHostHistoryRewrite(root, key, "evt_compacted")
        if (scenario === "restart") {
          sessionManager.dispose()
          await settleRunSavesForTests()
          resetTurnStateForTests()
          resetHostHistoryRewritesForTests()
          resetConversationPersistenceForTests()
          resetConversationBindingsForTests()
          resetCheckpointsForTests()
        }
        if (scenario === "restart") {
          // A title request can hydrate the snapshot before the main request.
          await readParts(model, { ...options, tools: [], prompt: [
            { role: "user", content: [{ type: "text", text: "Generate a title" }] },
          ] })
        }
        const replacementIndex = requests.length
        // Native compaction replaces the prefix while retaining a recent tail.
        prompt[0] = { role: "user", content: [{ type: "text", text: "COMPACTED_HOST_SUMMARY" }] }
        if (scenario !== "held") prompt.push({ role: "user", content: [{ type: "text", text: "Continue" }] })
        expect((await readParts(model, options)).some(part => part.type === "finish")).toBe(true)
        expect(requests).toHaveLength(replacementIndex + 1)
        expect(requests[replacementIndex]!.conversation_id).not.toBe(requests[0]!.conversation_id)
        expect(requests[replacementIndex]!.conversation_group_id).toBe(requests[0]!.conversation_group_id)
        expect(requests[replacementIndex]!.conversation_state?.length ?? 0).toBe(0)
        expect(requests[replacementIndex]!.action.resume_action).toBeUndefined()
        const seed = seedText(requests[replacementIndex]!.action.user_message_action)
        expect(seed).toContain("COMPACTED_HOST_SUMMARY")
        expect(seed).not.toContain("Original large history")
        if (scenario === "held") expect(seed).toContain("COMPLETED_HOST_RESULT")
        if (scenario === "held") expect(seed.split("Use bazel for builds.")).toHaveLength(2)
        expect(hasHostHistoryRewrite(root, key)).toBe(false)
        prompt.push({ role: "assistant", content: [{ type: "text", text: "Cursor answer" }] },
          { role: "user", content: [{ type: "text", text: "Next warm turn" }] })
        await readParts(model, options)
        expect(requests).toHaveLength(replacementIndex + 2)
        expect(requests[replacementIndex + 1]!.conversation_id).toBe(requests[replacementIndex]!.conversation_id)
        expect(requests[replacementIndex + 1]!.conversation_state).toEqual(checkpoint)
      } finally {
        sessionManager.dispose()
        await settleRunSavesForTests()
        setHostCacheDirOverride(undefined)
        fs.rmSync(root, { recursive: true, force: true })
      }
    })
  }

  for (const checkpointAt of ["prefix-drain", "final-drain"] as const) {
    it(`uses the actual result write cutoff when a checkpoint arrives during ${checkpointAt}`, async () => {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), "cursor-result-drain-"))
      const checkpoint = Uint8Array.of(10, 1, 8)
      let resumed = false
      let resumedState: Uint8Array | undefined
      let blocked = false
      let checkpointSent = false
      let checkpointArrivedDuringDrain = false
      let boundary = 0
      let drainDone!: () => void
      const drained = new Promise<void>(resolve => { drainDone = resolve })
      scripted = (stream, message) => {
        const send = (value: Record<string, unknown>) => stream.write(frame(encodeMessage("AgentServerMessage", value)))
        if (message.run_request) {
          runs++
          resumed = !!(message.run_request as { action?: { resume_action?: unknown } }).action?.resume_action
          resumedState = (message.run_request as { conversation_state?: Uint8Array }).conversation_state
          if (runs > 1) {
            send({ interaction_update: { turn_ended: {} } })
            stream.end()
          } else send({ exec_server_message: { id: 1, shell_stream_args: { command: "echo done", tool_call_id: "command" } } })
          return
        }
        const control = message.exec_client_control_message as { stream_close?: { id: number } } | undefined
        const result = message.exec_client_message as { shell_stream?: { start?: unknown } } | undefined
        if (!checkpointSent && (checkpointAt === "final-drain" ? control?.stream_close?.id === 1 : result?.shell_stream?.start)) {
          checkpointSent = true
          if (checkpointAt === "final-drain") send({ interaction_update: { tool_call_completed: { call_id: "command" } } })
          send({ conversation_checkpoint_update: checkpoint })
        }
        if (control?.stream_close?.id === 1) {
          void drained.then(() => new Promise<void>(resolve => setImmediate(resolve))).then(() => {
            send({ interaction_update: { thinking_delta: { text: "after the result" } } })
            stream.end(frame(Buffer.from('{"error":{"code":"unavailable"}}'), 2))
          })
        }
      }
      cacheHttp2SessionForTests(ORIGIN, client)
      try {
        const key = `ses_checkpoint_${checkpointAt}`
        const model = createCursor({ name: "cursor", accessToken: "example-token", agentBaseURL: ORIGIN, cacheDir: root,
          workspaceRoot: root, retry: { maxAttempts: 2, baseDelayMs: 1, maxDelayMs: 1 } }).languageModel("composer-2.5")
        const prompt: LanguageModelV3CallOptions["prompt"] = [{ role: "user", content: [{ type: "text", text: "Run the command" }] }]
        const options: LanguageModelV3CallOptions = { prompt, headers: { "x-opencode-session-id": key },
          tools: [{ type: "function", name: "bash", inputSchema: { type: "object", properties: { command: { type: "string" } } } }] }
        appendResult(prompt, await readParts(model, options), "done")
        const held = sessionManager.findOpenByOpenCodeSessionId(key)!
        const write = held.stream.write.bind(held.stream)
        const waitForDrain = held.stream.waitForDrain?.bind(held.stream)
        held.stream.write = bytes => {
          const message = decodeMessage<{ exec_client_message?: { shell_stream?: { start?: unknown } }; exec_client_control_message?: { stream_close?: { id: number } } }>("AgentClientMessage", bytes)
          const block = checkpointAt === "final-drain"
            ? message.exec_client_control_message?.stream_close?.id === 1
            : !!message.exec_client_message?.shell_stream?.start
          if (block) { blocked = true; boundary = lastFrameArrival() }
          const accepted = write(bytes)
          return block ? false : accepted
        }
        held.stream.waitForDrain = async () => {
          if (!blocked) { await waitForDrain?.(); return }
          const arrived = () => held.heldFrames?.some(queued => {
            if ((frameArrival(queued) ?? 0) <= boundary) return false
            const message = decodeMessage<{ conversation_checkpoint_update?: Uint8Array }>("AgentServerMessage", queued.payload)
            return message.conversation_checkpoint_update?.every((byte, index) => byte === checkpoint[index])
              && message.conversation_checkpoint_update.length === checkpoint.length
          }) ?? false
          await waitUntil(arrived)
          checkpointArrivedDuringDrain = true
          blocked = false
          drainDone()
        }
        if (checkpointAt === "final-drain") {
          expect((await readParts(model, options)).some(part => part.type === "finish" && part.finishReason.unified === "stop")).toBe(true)
          expect(resumed).toBe(true)
          expect(resumedState).toEqual(checkpoint)
          expect(runs).toBe(2)
        } else {
          // The checkpoint predates the delivered result, so the turn is rebuilt from history instead.
          expect((await readParts(model, options)).some(part => part.type === "finish" && part.finishReason.unified === "stop")).toBe(true)
          expect(resumed).toBe(false)
          expect(runs).toBe(2)
        }
        expect(checkpointArrivedDuringDrain).toBe(true)
      } finally {
        drainDone()
        sessionManager.dispose()
        await settleRunSavesForTests()
        setHostCacheDirOverride(undefined)
        fs.rmSync(root, { recursive: true, force: true })
      }
    }, 30_000)
  }

  for (const [nextId, incomplete, opaque, lateCompletion] of [
    [1, false, false, false], [2, false, false, false], [2, true, false, false],
    [2, false, true, false], [2, false, false, true],
  ] as const) {
    it(`recovers after a resumed Run's completed exec (id=${nextId}, incomplete=${incomplete}, opaque=${opaque}, lateCompletion=${lateCompletion})`, async () => {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), "cursor-resumed-result-"))
      const requests: Array<{ conversation_id: string; action: { resume_action?: unknown; user_message_action?: { user_message: { text: string } } } }> = []
      const contexts: Uint8Array[] = []
      const delivered = new Set<string>()
      scripted = (stream, message) => {
        const send = (value: Record<string, unknown>) => stream.write(frame(encodeMessage("AgentServerMessage", value)))
        if (message.run_request) {
          requests.push(message.run_request as typeof requests[number])
          if (requests.length === 3) { send({ interaction_update: { turn_ended: {} } }); stream.end(); return }
          send({ exec_server_message: { id: 90, request_context_args: {} } })
          if (requests.length === 1 && opaque) stream.write(frame(Uint8Array.of(0xa2, 0x06, 0)))
          send({ interaction_update: { tool_call_started: { call_id: `command-${requests.length}` } } })
          send({ exec_server_message: { id: requests.length === 1 ? 1 : nextId,
            shell_args: { command: `echo step-${requests.length}`, tool_call_id: `command-${requests.length}` } } })
        } else if (message.exec_client_message) {
          const reply = message.exec_client_message as { request_context_result?: { success?: { request_context?: Record<string, unknown> } } }
          const context = reply.request_context_result?.success?.request_context
          if (context) contexts.push(encodeMessage("RequestContext", context))
        } else if (message.exec_client_control_message) {
          const close = (message.exec_client_control_message as { stream_close?: { id: number } }).stream_close
          const key = `${requests.length}:${close?.id}`
          if (!close || close.id !== (requests.length === 1 ? 1 : nextId) || delivered.has(key)) return
          delivered.add(key)
          send({ interaction_update: { tool_call_completed: { call_id: `command-${requests.length}` } } })
          if (requests.length === 1) {
            send({ conversation_checkpoint_update: Uint8Array.of(10, 1, 9) })
            send({ interaction_update: { thinking_delta: { text: "checkpointed first result" } } })
            stream.end(frame(Buffer.from('{"error":{"code":"unavailable"}}'), 2))
          } else {
            // A resumed conversation can still complete an older display call.
            if (lateCompletion) send({ interaction_update: { tool_call_completed: { call_id: "command-1" } } })
            stream.end()
          }
        }
      }
      cacheHttp2SessionForTests(ORIGIN, client)
      try {
        const model = createCursor({ name: "cursor", accessToken: "example-token", agentBaseURL: ORIGIN, cacheDir: root,
          workspaceRoot: root, retry: { baseDelayMs: 1, maxDelayMs: 1 } }).languageModel("composer-2.5")
        const prompt: LanguageModelV3CallOptions["prompt"] = [{ role: "user", content: [{ type: "text", text: "Run both commands" }] }]
        const options: LanguageModelV3CallOptions = { prompt, headers: { "x-opencode-session-id": `ses_resume_owners_${nextId}_${incomplete}_${opaque}_${lateCompletion}` },
          tools: [{ type: "function", name: "bash", inputSchema: { type: "object", properties: { command: { type: "string" } } } }] }
        appendResult(prompt, await readParts(model, options), "first command completed")
        appendResult(prompt, await readParts(model, options), "second command completed")
        expect(requests).toHaveLength(2)
        expect(requests[1]!.action.resume_action).toBeDefined()
        expect(requests[1]!.conversation_id).toBe(requests[0]!.conversation_id)
        await waitUntil(() => contexts.length >= 2)
        expect(contexts).toHaveLength(2)
        const beforeContext = decodeMessage<Record<string, unknown>>("RequestContext", contexts[0]!)
        const afterContext = decodeMessage<Record<string, unknown>>("RequestContext", contexts[1]!)
        const changed = [...new Set([...Object.keys(beforeContext), ...Object.keys(afterContext)])]
          .filter(key => JSON.stringify(beforeContext[key]) !== JSON.stringify(afterContext[key]))
        expect(changed).toEqual([])
        if (incomplete) prompt.splice(1, 2)
        if (incomplete || opaque) {
          expect(await readParts(model, options).catch((error: unknown) => error)).toMatchObject({ isRetryable: false })
          expect(requests).toHaveLength(2)
        } else {
          expect((await readParts(model, options)).some(part => part.type === "finish" && part.finishReason.unified === "stop")).toBe(true)
          expect(requests).toHaveLength(3)
          expect(requests[2]!.action.resume_action).toBeUndefined()
          expect(requests[2]!.conversation_id).not.toBe(requests[0]!.conversation_id)
          const text = seedText(requests[2]!.action.user_message_action)
          expect(text.match(/first command completed/g)).toHaveLength(1)
          expect(text.match(/second command completed/g)).toHaveLength(1)
        }
        expect(delivered.size).toBe(2)
      } finally {
        sessionManager.dispose()
        await settleRunSavesForTests()
        setHostCacheDirOverride(undefined)
        fs.rmSync(root, { recursive: true, force: true })
      }
    }, 30_000)
  }

  for (const scenario of [
    "complete", "announced", "announced-shell", "missing-history", "unknown", "provider-answered-exec", "duplicate-exec",
    "followup-before-result", "new-output", "final-error", "cursor-run-call", "unannounced-completion", "oversized",
    "malformed-completion", "repeated-completion-id", "announced-open",
    "next-call-announced", "provider-exec-after-result", "edit-in-progress", "interaction-after-result",
    "inline-catalog", "spilled-catalog", "unfinished-catalog", "unacknowledged-checkpoint",
    "catalog-lookup", "catalog-lookup-open", "cursor-run-completed", "catalog-lookup-mismatch",
    "catalog-lookup-unknown-variant", "catalog-lookup-reused-id",
    "post-result-abort", "malformed-abort", "text-then-abort", "repeated-id-then-abort",
    "terminal-poll", "terminal-poll-after-result", "mcp-terminal-poll", "refusal-before-result", "refusal-after-result",
    "missing-read", "missing-read-after-result", "refused-read", "new-file-edit",
    "handshake-without-write", "task-attachment", "plan-refusal",
    "soft-denied-background", "soft-denied-background-after-result", "soft-denied-fetch",
    "await-sleep", "await-timed-out", "await-named-poll", "await-finished", "await-woken", "await-short-sleep",
    "await-mismatched-task", "await-mismatched-duration",
    "held-wait", "held-wait-cut", "held-wait-timed-out", "held-wait-lost-reply", "held-wait-text-lost-reply",
    "held-wait-woken", "held-wait-shell-ended", "held-wait-own-read",
    "child-wait", "child-wait-after-result",
    "web-fetch", "summarized", "text-message-id", "text-repeated-message-id",
    "spill-write", "spill-write-failed", "spill-write-after-result", "spill-write-cut", "spill-write-then-poll",
    "spill-read", "spill-mcp-read", "spill-read-after-result",
    "spill-write-cursor-call", "spill-write-cursor-call-completed",
  ] as const) {
    it(`recovers a post-result drop only from represented completed work (${scenario})`, async () => {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), "cursor-result-history-"))
      type RunRequest = { conversation_id: string; action: { resume_action?: unknown; user_message_action?: { user_message: { text: string } } } }
      const requests: RunRequest[] = []
      const delivered: number[] = []
      // Cursor announces each host call before its exec and closes it after the result.
      const lifecycle = scenario === "announced" || scenario === "announced-shell" || scenario === "cursor-run-call"
        || scenario === "text-message-id" || scenario === "text-repeated-message-id"
        || scenario === "unannounced-completion" || scenario === "oversized"
        || scenario === "malformed-completion" || scenario === "repeated-completion-id" || scenario === "announced-open"
      const withAbortText = scenario === "text-then-abort" || scenario === "repeated-id-then-abort"
      const postResultAbort = scenario === "post-result-abort" || withAbortText
      const shellVariant = scenario === "announced-shell" ? "shell_args" : "shell_stream_args"
      const newFileEdit = scenario === "new-file-edit"
      const fileReads = newFileEdit || scenario === "spill-mcp-read" || scenario === "missing-read" || scenario === "missing-read-after-result"
      const softDenied: number[] = []
      const spilled: Array<"success" | "error" | "read"> = []
      const spillFile = () => {
        const env = sessionManager.findOpenByOpenCodeSessionId(`ses_result_history_${scenario}`)!.requestContext.env as { project_folder: string }
        return path.join(env.project_folder, "agent-tools", "12345678-1234-1234-1234-123456789abc.txt")
      }
      scripted = (stream, message) => {
        const send = (value: Record<string, unknown>) => stream.write(frame(encodeMessage("AgentServerMessage", value)))
        const shell = (callId: string, command: string) => ({ shell_tool_call: { args: { command, tool_call_id: callId } } })
        // Independent wire bytes; the local schema has neither these exec requests nor AwaitToolCall.result.
        const varint = (value: number) => {
          const out: number[] = []
          for (; value > 0x7f; value >>>= 7) out.push((value & 0x7f) | 0x80)
          return [...out, value]
        }
        const bytes = (fn: number, value: number[]) => [...varint((fn << 3) | 2), ...varint(value.length), ...value]
        const text = (fn: number, value: string) => bytes(fn, [...Buffer.from(value)])
        const number = (fn: number, value: number) => [...varint(fn << 3), ...varint(value)]
        // AgentServerMessage #2 ExecServerMessage {id #1, variant}: the provider soft-denies both requests
        // itself. force_background_shell_args #30 {tool_call_id #1} asks to move a running shell to the
        // background (Cursor sends it to deliver a queued host note); fetch_args #20 {url #1} is a model call.
        const unsupportedExec = (id: number, field: 20 | 30, value: string) =>
          stream.write(frame(Uint8Array.from(bytes(2, [...number(1, id), ...bytes(field, text(1, value))]))))
        const started = (callId: string, command: string) => {
          if (lifecycle) send({ interaction_update: { tool_call_started: { call_id: callId, tool_call: shell(callId, command) } } })
        }
        const completed = (callId: string, command: string) => {
          if (lifecycle) send({ interaction_update: { tool_call_completed: { call_id: callId, tool_call: shell(callId, command) } } })
        }
        // Cursor stores a large output it already holds in its own agent-tools file.
        const spillWrite = (callId: string, content = "large output\n") =>
          send({ exec_server_message: { id: 80, write_args: { path: spillFile(), file_text: content, tool_call_id: callId } } })
        const spillRead = (id: number) => send({ exec_server_message: { id, read_args: { path: spillFile(), tool_call_id: `read-${id}` } } })
        // An AwaitShell (`wait`) on background shell 7, open beside the second command (#355).
        const childWait = () => {
        started("child", "unused")
        send({ exec_server_message: { id: 90, subagent_args: { tool_call_id: "child", resume_agent_id: "ses_child", readonly: true } } })
      }
      const heldWait = (update: 2 | 3, result: number[] = []) => stream.write(frame(Uint8Array.from(bytes(1, bytes(update, [
          ...text(1, "wait"), ...bytes(2, bytes(42, [...bytes(1, [...text(1, "7"), ...number(2, 30_000)]), ...result])),
        ])))))
        const endHeldWait = (extra: number[] = []) => heldWait(3, bytes(2, bytes(4, bytes(2, [...text(1, "7"), ...number(2, 30_000), ...extra]))))
        if (message.run_request) {
          requests.push(message.run_request as RunRequest)
          if (requests.length > (scenario === "followup-before-result" ? 2 : 1)) {
            send({ interaction_update: { turn_ended: {} } })
            stream.end()
            return
          }
          if (requests.length === 1) send({ conversation_checkpoint_update: Uint8Array.of(10, 1, 7) })
          if (scenario === "followup-before-result" && requests.length === 1) {
            send({ interaction_update: { text_delta: { text: "Checking the workspace" } } })
            send({ interaction_update: { turn_ended: {} } })
            return
          }
          // A valid post-result abort must preserve the earlier text delta's replay verdict.
          if (withAbortText) stream.write(textDeltaWithId("Checking both.", scenario === "text-then-abort" ? 1 : 2))
          if (scenario === "unknown") stream.write(frame(Uint8Array.of(0xa2, 0x06, 0))) // unknown field 100
          if (scenario === "provider-answered-exec") send({ exec_server_message: { id: 90, list_mcp_resources_exec_args: {} } })
          if (scenario === "duplicate-exec") send({ exec_server_message: { id: 1, list_mcp_resources_exec_args: {} } })
          // A call Cursor runs itself: announced, never claimed by a host exec.
          if (scenario === "cursor-run-call") send({ interaction_update: { tool_call_started: { call_id: "cursor-internal" } } })
          if (scenario === "inline-catalog" || scenario === "spilled-catalog" || scenario === "unfinished-catalog") {
            const args = { server: "opencode", tool_name: "bash" }
            send({ interaction_update: { tool_call_started: { call_id: "catalog", tool_call: {
              get_mcp_tools_tool_call: { args },
            } } } })
            if (scenario !== "unfinished-catalog") send({ interaction_update: { tool_call_completed: { call_id: "catalog", tool_call: {
              get_mcp_tools_tool_call: { args, result: { success: {
                content: "bash: run a command", ...(scenario === "spilled-catalog" ? { output_file_path: "/catalog.json" } : {}),
              } } },
            } } } })
          }
          // Cursor looks up an MCP tool in the catalog the provider sent, on its own side.
          if (scenario === "catalog-lookup" || scenario === "catalog-lookup-open") {
            // As Cursor sends them: the lookup, its tool_call_id #57 and varints #59 (and #60 on completion).
            const args = { server: "opencode", tool_name: "slack_read" }
            const lifecycle = (field: 2 | 3, toolCall: Record<string, unknown>, scalars: number[]) => {
              const body = [...encodeMessage("ToolCall", { ...toolCall, tool_call_id: "lookup" }), ...scalars]
              const callId = [0x0a, 6, ...Buffer.from("lookup")]
              const update = [...callId, 0x12, ...varint(body.length), ...body]
              const iu = [(field << 3) | 2, ...varint(update.length), ...update]
              stream.write(frame(Uint8Array.from([0x0a, ...varint(iu.length), ...iu])))
            }
            lifecycle(2, { get_mcp_tools_tool_call: { args } }, [0xd8, 0x03, 0x01])
            if (scenario === "catalog-lookup") {
              lifecycle(3, { get_mcp_tools_tool_call: { args, result: { success: { content: "slack_read(channel: string)" } } } },
                [0xd8, 0x03, 0x01, 0xe0, 0x03, 0x02])
            }
          }
          if (scenario === "catalog-lookup-unknown-variant") {
            // ToolCall{get_mcp_tools #44, unknown variant #99}: the decoder keeps only the lookup.
            const lookup = encodeMessage("ToolCall", { get_mcp_tools_tool_call: { args: { server: "opencode", tool_name: "slack_read" } } })
            const toolCall = [...lookup, 0x9a, 0x06, 0]
            const callId = [0x0a, 6, ...Buffer.from("lookup")]
            for (const field of [2, 3]) {
              const update = [...callId, 0x12, toolCall.length, ...toolCall]
              const iu = [(field << 3) | 2, update.length, ...update]
              stream.write(frame(Uint8Array.from([0x0a, iu.length, ...iu])))
            }
          }
          if (scenario === "catalog-lookup-reused-id") {
            const fetch = { web_fetch_tool_call: { args: { url: "https://example.com" } } }
            const lookup = { get_mcp_tools_tool_call: { args: { server: "opencode", tool_name: "slack_read" } } }
            for (const toolCall of [fetch, lookup]) {
              send({ interaction_update: { tool_call_started: { call_id: "reused", tool_call: toolCall } } })
              send({ interaction_update: { tool_call_completed: { call_id: "reused", tool_call: toolCall } } })
            }
          }
          if (scenario === "cursor-run-completed" || scenario === "catalog-lookup-mismatch") {
            const fetch = { web_fetch_tool_call: { args: { url: "https://example.com" } } }
            send({ interaction_update: { tool_call_started: { call_id: "fetch", tool_call: fetch } } })
            // A completion naming another variant does not turn the fetch Cursor ran into a lookup.
            const done = scenario === "catalog-lookup-mismatch"
              ? { get_mcp_tools_tool_call: { args: { server: "opencode", tool_name: "slack_read" } } }
              : fetch
            send({ interaction_update: { tool_call_completed: { call_id: "fetch", tool_call: done } } })
          }
          // Text in an earlier step reached the host, so its history holds it.
          if (scenario === "text-message-id") stream.write(textDeltaWithId("Checking first."))
          if (scenario === "text-repeated-message-id") stream.write(textDeltaWithId("Checking first.", 2))
          started("first", "echo first")
          send({ exec_server_message: { id: 1, [shellVariant]: { command: "echo first", tool_call_id: "first" } } })
        } else if (message.exec_client_message) {
          const id = (message.exec_client_message as { id: number }).id
          if (scenario.startsWith("held-wait") && id === 51) {
            if (scenario === "held-wait-timed-out") endHeldWait()
            if (scenario === "held-wait-woken") endHeldWait(text(7, "user_message"))
            stream.end()
            return
          }
          if (id >= 80) {
            const { write_result: write } = message.exec_client_message as { write_result?: { success?: unknown } }
            spilled.push(!write ? "read" : write.success ? "success" : "error")
            if (scenario === "spill-write-then-poll" && write) {
              send({ exec_server_message: { id: 82, read_args: { path: path.join(path.dirname(spillFile()), "..", "terminals", "7.txt") } } })
            }
            if (scenario === "spill-write-after-result" || scenario === "spill-write-then-poll") stream.end()
            return
          }
          const reply = message.exec_client_message as { force_background_shell_result?: unknown; fetch_result?: unknown }
          if (reply.force_background_shell_result || reply.fetch_result) softDenied.push(id)
          // A result is complete with its exit; a large stdout arrives first.
          const hostReply = message.exec_client_message as {
            shell_stream?: { exit?: unknown }; shell_result?: unknown; write_result?: unknown; subagent_result?: unknown
          }
          if ((!hostReply.shell_stream?.exit && !hostReply.shell_result && !hostReply.write_result && !hostReply.subagent_result)
            || delivered.includes(id) || id === 80) return
          delivered.push(id)
          if (id === 1) {
            // Live mid-Run abort after a delivered result (#286): 5:2{1:2{1:0}} for exec 1,
            // and 5:2{1:2} (empty abort body, id=0) as a zero-id wire form.
            if (postResultAbort) {
              stream.write(frame(Uint8Array.of(0x2a, 0x04, 0x0a, 0x02, 0x08, 0x01)))
              stream.write(frame(Uint8Array.of(0x2a, 0x02, 0x0a, 0x00)))
            }
            if (scenario === "malformed-abort") {
              stream.write(frame(Uint8Array.of(0x2a, 0x06, 0x0a, 0x04, 0x08, 0x01, 0x10, 0x00)))
            }
            completed("first", "echo first")
            // AwaitShell: Cursor polls the terminal record of a background shell; the provider answers each read.
            if (scenario === "terminal-poll") {
              const env = sessionManager.findOpenByOpenCodeSessionId(`ses_result_history_${scenario}`)!.requestContext.env as { project_folder: string }
              const record = path.join(env.project_folder, "terminals", "7.txt")
              fs.mkdirSync(path.dirname(record), { recursive: true })
              fs.writeFileSync(record, "running\n")
              for (const poll of [50, 51, 52]) {
                send({ exec_server_message: { id: poll, read_args: { path: record, tool_call_id: `poll-${poll}` } } })
              }
            }
            // Fork: the same poll through the advertised canonical read over MCP.
            if (scenario === "mcp-terminal-poll") {
              const env = sessionManager.findOpenByOpenCodeSessionId(`ses_result_history_${scenario}`)!.requestContext.env as { project_folder: string }
              const record = path.join(env.project_folder, "terminals", "7.txt")
              fs.mkdirSync(path.dirname(record), { recursive: true })
              fs.writeFileSync(record, "running\n")
              const struct = readAllFields(encodeJsonAsValue({ filePath: record })).find((field) => field.fn === 5)!.bytes!
              const args = readAllFields(struct).map((field) => field.bytes!)
              send({ exec_server_message: { id: 50, mcp_args: { name: "opencode-read", args, tool_call_id: "poll-mcp" } } })
            }
            // Fork: a refusal earlier in the Run (here of a tool the host does not offer) ran nothing on the host.
            if (scenario === "refusal-before-result") send({ exec_server_message: { id: 50, grep_args: { pattern: "first" } } })
            // The provider answers a read of a missing path itself, with a typed file_not_found.
            // Without an advertised `read` (`refused-read`) it refuses the call instead; fork: a refusal needs no result.
            if (scenario === "missing-read" || scenario === "refused-read") {
              send({ exec_server_message: { id: 60, read_args: { path: path.join(root, "absent.txt"), tool_call_id: "absent" } } })
            }
            // The refusal of a request about a call already sent ran nothing and told the model nothing.
            // A refused model call (`soft-denied-fetch`) showed the model text history lacks.
            if (scenario === "soft-denied-background") unsupportedExec(70, 30, "first")
            if (scenario === "spill-write" || scenario === "spill-read" || scenario === "spill-mcp-read") spillWrite("first")
            if (scenario === "spill-write-failed") spillWrite("first", "binary\0output")
            // The model read the spilled bytes, and history does not hold them.
            if (scenario === "spill-read") spillRead(81)
            if (scenario === "spill-mcp-read") {
              send({ exec_server_message: { id: 81, mcp_args: { name: "opencode-read", tool_name: "read", provider_identifier: "opencode",
                args: mcpArgs({ filePath: spillFile() }) } } })
            }
            // The spilled output belongs to a call Cursor ran itself: history has neither the call nor its result.
            if (scenario === "spill-write-cursor-call" || scenario === "spill-write-cursor-call-completed") {
              const fetch = { web_fetch_tool_call: { args: { url: "https://example.com/status" } } }
              send({ interaction_update: { tool_call_started: { call_id: "fetch", tool_call: fetch } } })
              spillWrite("fetch")
              if (scenario === "spill-write-cursor-call-completed") {
                send({ interaction_update: { tool_call_completed: { call_id: "fetch", tool_call: fetch } } })
              }
            }
            if (scenario === "soft-denied-fetch") unsupportedExec(70, 20, "https://example.com/status")
            // AwaitShell runs in Cursor; only its lifecycle reaches the provider. ToolCall #2 holds
            // await_tool_call #42 {args #1 {task_id #1, block_until_ms #2}, result #2 = AwaitResult
            // success #4 {complete #1 | still_running #2 {task_id #1, runtime_ms #2, output_file_path #3,
            // output_length #4, exit_code #7 (complete) / wake_reason #7 (still_running)}}}.
            if (scenario.startsWith("await-")) {
              const sleep = scenario === "await-sleep" || scenario === "await-short-sleep" || scenario === "await-mismatched-duration"
              const argFields = sleep ? number(2, 20_000) : [...text(1, "7"), ...number(2, 30_000)]
              const lifecycle = (update: 2 | 3, result: number[] = []) => stream.write(frame(Uint8Array.from(bytes(1, bytes(update, [
                ...text(1, "wait"), ...bytes(2, bytes(42, [
                  ...bytes(1, update === 2 && scenario === "await-mismatched-duration" ? number(2, 30_000) : argFields),
                  ...result,
                ])),
              ])))))
              lifecycle(2)
              if (!sleep) {
                const env = sessionManager.findOpenByOpenCodeSessionId(`ses_result_history_${scenario}`)!.requestContext.env as { project_folder: string }
                const record = path.join(env.project_folder, "terminals", "7.txt")
                fs.mkdirSync(path.dirname(record), { recursive: true })
                fs.writeFileSync(record, "running\n")
                // Cursor's polls of the record; only some name the wait.
                for (const poll of [50, 51]) {
                  send({ exec_server_message: { id: poll, read_args: { path: record,
                    ...scenario === "await-named-poll" ? { tool_call_id: "wait" } : {} } } })
                }
              }
              const task = [...text(1, scenario === "await-mismatched-task" ? "8" : "7"),
                ...number(2, 30_000), ...text(3, "terminals/7.txt"), ...number(4, 812)]
              const outcome = scenario === "await-sleep" || scenario === "await-mismatched-duration" ? bytes(1, number(2, 20_000))
                : scenario === "await-short-sleep" ? bytes(1, number(2, 4_000))
                : scenario === "await-finished" ? bytes(1, [...task, ...number(7, 0)])
                : scenario === "await-woken" ? bytes(2, [...task, ...text(7, "user_message")])
                : bytes(2, task)
              lifecycle(3, bytes(2, bytes(4, outcome)))
            }
            // A call Cursor ran itself whose result history cannot hold.
            if (scenario === "web-fetch") {
              const fetch = { web_fetch_tool_call: { args: { url: "https://example.com/status" } } }
              send({ interaction_update: { tool_call_started: { call_id: "fetch", tool_call: fetch } } })
              send({ interaction_update: { tool_call_completed: { call_id: "fetch", tool_call: fetch } } })
            }
            // A new file's edit: the provider answers its read with an empty file, then the write goes to the host.
            if (newFileEdit) {
              const target = path.join(root, "created.txt")
              send({ interaction_update: { tool_call_started: { call_id: "edit", tool_call: { edit_tool_call: { args: { path: target } } } } } })
              send({ exec_server_message: { id: 61, read_args: { path: target, tool_call_id: "edit" } } })
              send({ exec_server_message: { id: 2, write_args: { path: target, file_text: "created\n", tool_call_id: "edit" } } })
            } else if (scenario === "handshake-without-write") {
              // Cursor ends the edit after its handshake read without a write: no host result stands for the read.
              const edit = { edit_tool_call: { args: { path: "created.txt" } } }
              send({ interaction_update: { tool_call_started: { call_id: "edit", tool_call: edit } } })
              send({ exec_server_message: { id: 60, read_args: { path: "created.txt", tool_call_id: "edit" } } })
              send({ interaction_update: { tool_call_completed: { call_id: "edit", tool_call: edit } } })
              started("second", "echo second")
              send({ exec_server_message: { id: 2, [shellVariant]: { command: "echo second", tool_call_id: "second" } } })
            } else if (scenario === "task-attachment") {
              // The provider answers a Task's attachment read; the Task's own result stands for it.
              const args = { description: "Describe the shot", prompt: "Describe the attached image.", attachments: ["shot.png"] }
              send({ interaction_update: { tool_call_started: { call_id: "second", tool_call: { task_tool_call: { args } } } } })
              send({ exec_server_message: { id: 60, read_args: { path: "shot.png", tool_call_id: "second" } } })
              send({ exec_server_message: { id: 2, subagent_args: { tool_call_id: "second", prompt: args.prompt, subagent_type: "generalPurpose" } } })
            } else {
              if (scenario.startsWith("held-wait")) heldWait(2)
              if (scenario === "child-wait") childWait()
              started("second", "echo second")
              send({ exec_server_message: { id: 2, [shellVariant]: { command: "echo second", tool_call_id: "second" } } })
            }
            // A refused plan exit ends the turn, so a cut after the step's result stays refused.
            if (scenario === "plan-refusal") send({ exec_server_message: { id: 50, mcp_args: { name: "opencode-plan_exit", args: [], tool_call_id: "plan" } } })
          } else {
            if (postResultAbort) {
              stream.write(frame(Uint8Array.of(0x2a, 0x04, 0x0a, 0x02, 0x08, 0x02)))
            }
            // The Run can drop before Cursor closes the last call.
            if (scenario !== "announced-open") completed("second", "echo second")
            if (scenario.startsWith("held-wait")) {
              const held = sessionManager.findOpenByOpenCodeSessionId(`ses_result_history_${scenario}`)!
              const env = held.requestContext.env as { project_folder: string }
              const record = path.join(env.project_folder, "terminals", "7.txt")
              fs.mkdirSync(path.dirname(record), { recursive: true })
              fs.writeFileSync(record, scenario === "held-wait-shell-ended"
                ? "---\npid: 7\nstatus: succeeded\n---\nJOB-DONE\n---\nexit_code: 0\nelapsed_ms: 10\nended_at: 2026-12-26T00:00:00.000Z\n---\n" : "running\n")
              if (scenario.endsWith("lost-reply")) {
                held.stream.write = () => { throw Object.assign(new Error("Stream closed"), { code: "ERR_HTTP2_STREAM_ERROR" }) }
              }
              if (scenario === "held-wait-text-lost-reply") send({ interaction_update: { text_delta: { text: "new output" } } })
              for (const poll of [50, 51]) {
                send({ exec_server_message: { id: poll, read_args: { path: record,
                  tool_call_id: scenario === "held-wait-own-read" ? `read-${poll}` : "wait" } } })
              }
              // Otherwise the cut follows the second reply, or needs none: the reply itself fails.
              if (scenario === "held-wait-cut") stream.end()
              return
            }
            if (scenario === "child-wait-after-result") childWait()
            // A poll after the last result belongs to the cut step itself, so the rebuild would lose it.
            if (scenario === "terminal-poll-after-result") {
              const env = sessionManager.findOpenByOpenCodeSessionId(`ses_result_history_${scenario}`)!.requestContext.env as { project_folder: string }
              send({ exec_server_message: { id: 50, read_args: { path: path.join(env.project_folder, "terminals", "7.txt") } } })
            }
            // Saving the last result told the model nothing, so the cut step loses nothing with it.
            // Fork: a refusal in the cut step is as final as a poll there.
            if (scenario === "refusal-after-result") send({ exec_server_message: { id: 51, grep_args: { pattern: "second" } } })
            // A provider answer after the last result belongs to the cut attempt.
            if (scenario === "missing-read-after-result") {
              send({ exec_server_message: { id: 60, read_args: { path: path.join(root, "absent.txt"), tool_call_id: "absent" } } })
            }
            if (scenario === "soft-denied-background-after-result") unsupportedExec(71, 30, "second")
            // A spill write tells the model nothing, wherever the cut falls; any other answer still does.
            if (scenario === "spill-write-after-result" || scenario === "spill-write-cut" || scenario === "spill-write-then-poll") {
              spillWrite("second")
            }
            if (scenario === "spill-write-after-result" || scenario === "spill-write-then-poll") return
            if (scenario === "spill-read-after-result") spillRead(81)
            if (scenario === "malformed-completion" || scenario === "repeated-completion-id") {
              // Independent lifecycle wire: completion #3, call_id #1.
              // The decoder discards the unknown field or duplicate call id.
              const callId = [0x0a, 5, ...Buffer.from("first")]
              const body = [...callId, ...(scenario === "malformed-completion" ? [0x9a, 0x06, 0] : callId)]
              stream.write(frame(Uint8Array.from([0x0a, body.length + 2, 0x1a, body.length, ...body])))
            }
            if (scenario === "unannounced-completion") send({ interaction_update: { tool_call_completed: { call_id: "never-started" } } })
            // Cursor's in-turn summary: InteractionUpdate summary_started #10, summary #9 {summary #1}, summary_completed #11.
            if (scenario === "summarized") {
              for (const update of [bytes(10, []), bytes(9, text(1, "Condensed history")), bytes(11, [])]) {
                stream.write(frame(Uint8Array.from(bytes(1, update))))
              }
            }
            if (scenario === "new-output") send({ interaction_update: { text_delta: { text: "new output" } } })
            // The next step had begun when the Run dropped; nothing of it ran on the host.
            if (scenario === "edit-in-progress") send({ interaction_update: { text_delta: { text: "Fixing the test next." } } })
            if (scenario === "next-call-announced" || scenario === "edit-in-progress") {
              send({ interaction_update: { tool_call_started: { call_id: "third", tool_call: shell("third", "echo third") } } })
            }
            if (scenario === "provider-exec-after-result" || scenario === "edit-in-progress") {
              send({ exec_server_message: { id: 3, list_mcp_resources_exec_args: {} } })
            }
            if (scenario === "interaction-after-result") send({ interaction_query: { id: 4, web_search_request_query: new Uint8Array() } })
            // Arrival after a local write does not prove the checkpoint holds its result.
            if (scenario === "unacknowledged-checkpoint") send({ conversation_checkpoint_update: Uint8Array.of(10, 1, 7) })
            if (scenario === "final-error") stream.end(frame(Buffer.from('{"error":{"code":"permission_denied"}}'), 2))
            else stream.end() // no checkpoint after either completed result
          }
        }
      }
      cacheHttp2SessionForTests(ORIGIN, client)
      try {
        // A route with a measured silent cutoff (src/effective-context-data.ts) checks its seed; others do not.
        const model = createCursor({ name: "cursor", accessToken: "example-token", agentBaseURL: ORIGIN,
          workspaceRoot: root, cacheDir: root, retry: { baseDelayMs: 1, maxDelayMs: 1 } })
          .languageModel(scenario === "oversized" ? "gpt-5.4-mini" : "composer-2.5")
        const prompt: LanguageModelV3CallOptions["prompt"] = [{ role: "user", content: [{ type: "text", text: "Run both commands" }] }]
        // Fork: the tools of the fork's own scenarios.
        const tool = (name: string) => ({ type: "function" as const, name, inputSchema: { type: "object", properties: {
          ...name === "read" || name === "write" || name === "edit" ? { filePath: { type: "string" } } : {},
          ...name === "write" ? { content: { type: "string" } } : {},
          ...name === "task" ? { description: { type: "string" }, prompt: { type: "string" } } : {},
        } } })
        const extraTools = scenario === "mcp-terminal-poll" ? ["read"]
          : scenario === "handshake-without-write" ? ["read", "write", "edit"]
          : scenario === "task-attachment" ? ["task"]
          : scenario === "plan-refusal" ? ["plan_exit"]
          : []
        if (scenario === "task-attachment") fs.writeFileSync(path.join(root, "shot.png"), "shot bytes")
        const options = { prompt, headers: { "x-opencode-session-id": `ses_result_history_${scenario}` },
          ...scenario === "plan-refusal" ? { providerOptions: { cursor: { opencodeSessionEditsDenied: true } } } : {},
          tools: [
            { type: "function" as const, name: "bash", inputSchema: { type: "object", properties: { command: { type: "string" } } } },
            // Without an advertised `read` the provider refuses the read instead of answering it.
            ...(fileReads ? [{ type: "function" as const, name: "read", inputSchema: { type: "object",
              properties: { filePath: { type: "string" } }, required: ["filePath"] } }] : []),
            ...(newFileEdit ? [{ type: "function" as const, name: "write", inputSchema: { type: "object",
              properties: { filePath: { type: "string" }, content: { type: "string" } }, required: ["filePath", "content"] } }] : []),
            ...extraTools.map(tool),
          ] }
        const read = async () => {
          const parts: LanguageModelV3StreamPart[] = []
          const { stream } = await model.doStream(options)
          const reader = hostReader(stream)
          for (;;) {
            const { done, value } = await reader.read()
            if (done) break
            parts.push(value)
          }
          return parts
        }
        // The rebuild seeds every result; this one cannot fit gpt-5.4-mini's measured context.
        const secondOutput = scenario === "oversized" ? `second completed ${"z".repeat(1_000_000)}` : "second completed"
        for (const output of ["first completed", secondOutput]) {
          const parts = await read()
          const call = parts.find(part => part.type === "tool-call")
          if (!call || call.type !== "tool-call") throw new Error("Expected a host command")
          const text = parts.flatMap(part => part.type === "text-delta" ? [part.delta] : []).join("")
          if (output === "first completed" && (scenario === "text-message-id" || scenario === "text-repeated-message-id")) {
            expect(text).toBe("Checking first.")
          }
          prompt.push({ role: "assistant", content: [
            ...(text ? [{ type: "text" as const, text }] : []),
            { type: "tool-call", toolCallId: call.toolCallId, toolName: call.toolName, input: JSON.parse(call.input) },
          ] })
          prompt.push({ role: "tool", content: [{ type: "tool-result", toolCallId: call.toolCallId, toolName: call.toolName, output: { type: "text", value: output } }] })
        }
        if (scenario === "missing-history") prompt.splice(1, 2)
        // Terminal and missing-target reads need no host result, nor do an edit handshake or Task attachment read whose
        // call's result is in history (#174); fork: nor do refusals. Every answer in the interrupted step but a spill write refuses.
        if (scenario === "complete" || scenario === "announced" || scenario === "announced-shell" || scenario === "announced-open"
          || scenario === "new-output" || scenario === "next-call-announced" || scenario === "interaction-after-result"
          || scenario === "inline-catalog" || scenario === "unacknowledged-checkpoint" || scenario === "catalog-lookup"
          || scenario === "post-result-abort" || scenario === "text-then-abort"
          || scenario === "terminal-poll" || scenario === "mcp-terminal-poll" || scenario === "refusal-before-result"
          || scenario === "missing-read" || scenario === "refused-read" || scenario === "new-file-edit" || scenario === "task-attachment"
          || scenario === "soft-denied-background"
          // Fork: OpenCode reports a background subagent's end itself, whatever a wait for it said.
          || scenario === "child-wait" || scenario === "child-wait-after-result"
          // A wait that timed out, or a sleep that ran its whole length, told the model nothing history lacks.
          || scenario === "await-sleep" || scenario === "await-timed-out" || scenario === "await-named-poll"
          // Polls of a wait that is still open, or that timed out, told the model nothing, replied to or not.
          || scenario === "held-wait" || scenario === "held-wait-cut" || scenario === "held-wait-timed-out"
          || scenario === "held-wait-lost-reply" || scenario === "held-wait-text-lost-reply"
          || scenario === "summarized" || scenario === "text-message-id"
          || scenario === "spill-write" || scenario === "spill-write-failed"
          || scenario === "spill-write-after-result" || scenario === "spill-write-cut") {
          const parts = await read()
          expect(parts.some(part => part.type === "finish" && part.finishReason.unified === "stop")).toBe(true)
          expect(parts.some(part => part.type === "tool-call")).toBe(false)
          expect(requests).toHaveLength(2)
          expect(requests[1]!.action.resume_action).toBeUndefined()
          expect(requests[1]!.conversation_id).not.toBe(requests[0]!.conversation_id)
          const text = seedText(requests[1]!.action.user_message_action)
          if (scenario === "text-message-id") {
            expect(text.match(/Checking first\./g)).toHaveLength(1)
            expect(text.indexOf("Checking first.")).toBeLessThan(text.indexOf("first completed"))
          }
          expect(text.match(/first completed/g)).toHaveLength(1)
          expect(text.match(/second completed/g)).toHaveLength(1)
          if (scenario === "text-then-abort") {
            expect(text.match(/Checking both\./g)).toHaveLength(1)
            expect(text.indexOf("Checking both.")).toBeLessThan(text.indexOf("first completed"))
          }
          expect(text).toContain("Do not repeat completed work")
          // Shown output stays on screen; the rebuilt step continues it.
          if (scenario === "new-output" || scenario === "held-wait-text-lost-reply") expect(text).toContain("<interrupted_reply>\nnew output\n</interrupted_reply>")
          else expect(text).not.toContain("<interrupted_reply>")
        } else if (scenario === "oversized") {
          // The host compacts on this context overflow instead of retrying.
          const error = await read().catch((caught: unknown) => caught)
          expect(APICallError.isInstance(error)).toBe(true)
          expect(error).toMatchObject({ statusCode: 413, isRetryable: false })
          expect((error as APICallError).message).toMatch(/^prompt is too long/)
          expect((error as APICallError).responseBody).toBe(
            JSON.stringify({ error: { message: (error as APICallError).message } }),
          )
          expect(requests).toHaveLength(1)
        } else {
          expect(await read().catch((error: unknown) => error)).toMatchObject({ isRetryable: false,
            responseHeaders: { "x-should-retry": "false" } })
          expect(requests).toHaveLength(scenario === "followup-before-result" ? 2 : 1)
        }
        expect(delivered).toEqual([1, 2])
        // The provider stored each spill itself, or refused it. A reply after the cut may not arrive.
        if (scenario === "spill-write-failed") expect(spilled).toEqual(["error"])
        else if (scenario === "spill-read" || scenario === "spill-mcp-read") expect(spilled).toEqual(["success", "read"])
        else if (scenario === "spill-write" || scenario === "spill-write-after-result" || scenario.startsWith("spill-write-cursor-call")) {
          expect(spilled).toEqual(["success"])
        }
        // The provider answered each unsupported request itself; nothing reached the host. A request
        // sent just before the cut may be answered after the stream ended.
        if (scenario !== "soft-denied-background-after-result") {
          expect(softDenied).toEqual(scenario === "soft-denied-background" || scenario === "soft-denied-fetch" ? [70] : [])
        }
      } finally {
        sessionManager.dispose()
        await settleRunSavesForTests()
        setHostCacheDirOverride(undefined)
        fs.rmSync(root, { recursive: true, force: true })
      }
    }, 30_000)
  }

  // Fork: Cursor polls a running shell's terminal record until its AwaitShell ends, and is cut meanwhile. As in the live cuts
  // (2026-12-25), the wait and its first poll belong to the host step before the cut one, beside that step's call;
  // `after-text` and `sleep` start it in the cut step.
  const RUNNING = "---\npid: 4242\nstatus: running  \n---\nbuilding\n"
  const ENDED = "---\npid: 4242\nstatus: succeeded\n---\nbuilding\n\n---\nexit_code: 0\nended_at: 2026-12-25T09:03:00Z\n---\n"
  for (const scenario of [
    "beside-call", "after-text", "sleep", "timed-out", "cut-again", "cut-later-step", "notice-later", "end-unanswered",
    "cut-at-poll", "cut-at-poll-text", "cut-at-poll-reasoning",
    "ended", "woken", "own-read", "own-mcp-read", "missing-result", "call-beside-wait",
  ] as const) {
    const refused = ["ended", "woken", "own-read", "own-mcp-read", "missing-result"].includes(scenario)
    it(`${refused ? "refuses" : "rebuilds"} a Run cut during a Cursor-side wait (${scenario})`, async () => {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), "cursor-cut-wait-"))
      const laterStep = scenario === "cut-later-step" || scenario === "notice-later" || scenario === "end-unanswered"
      const besideCall = scenario !== "after-text" && scenario !== "sleep"
      const withText = scenario === "after-text" || scenario === "cut-at-poll-text"
      const key = `ses_cut_wait_${scenario}`
      type RunRequest = { conversation_id: string; action: { resume_action?: unknown
        user_message_action?: { user_message: { text: string } } } }
      const requests: RunRequest[] = []
      const injected: string[] = []
      const polled: number[] = []
      const record = () => {
        const env = sessionManager.findOpenByOpenCodeSessionId(key)!.requestContext.env as { project_folder: string }
        return path.join(env.project_folder, "terminals", "7.txt")
      }
      const store = (text: string) => {
        fs.mkdirSync(path.dirname(record()), { recursive: true })
        fs.writeFileSync(record(), text)
      }
      scripted = (stream, message) => {
        const run = requests.length
        const send = (value: Record<string, unknown>) => stream.write(frame(encodeMessage("AgentServerMessage", value)))
        const cut = () => stream.end()
        const finish = () => {
          send({ interaction_update: { text_delta: { text: "The build is done." } } })
          send({ interaction_update: { turn_ended: {} } })
          stream.end()
        }
        const listed = (count: number) => send({ interaction_update: { tool_requests_listed: { call_count: count } } })
        const shell = (id: number, callId: string) => {
          const args = { command: `echo ${callId}`, tool_call_id: callId }
          send({ interaction_update: { tool_call_started: { call_id: callId, tool_call: { shell_tool_call: { args } } } } })
          send({ exec_server_message: { id, shell_stream_args: args } })
        }
        const completed = (callId: string) =>
          send({ interaction_update: { tool_call_completed: { call_id: callId, tool_call: { shell_tool_call: { args: { command: `echo ${callId}` } } } } } })
        const args = scenario === "sleep" ? { block_until_ms: 300_000 } : { task_id: "7", block_until_ms: 300_000 }
        const wait = (callId = "wait") => send({ interaction_update: { tool_call_started: { call_id: callId, tool_call: { await_tool_call: { args } } } } })
        const poll = (id: number, callId = "wait") => send({ exec_server_message: { id, read_args: { path: record(), tool_call_id: callId } } })
        // Independent bytes, as in the matrix above: the schema has no AwaitToolCall.result.
        const waitEnded = (wakeReason?: string) => {
          const bytes = (fn: number, value: number[]) => [...varint((fn << 3) | 2), ...varint(value.length), ...value]
          const text = (fn: number, value: string) => bytes(fn, [...Buffer.from(value)])
          const limit = [...varint(2 << 3), ...varint(300_000)]
          const task = [...text(1, "7"), ...limit, ...wakeReason ? text(7, wakeReason) : []]
          const tool = bytes(42, [...bytes(1, [...text(1, "7"), ...limit]), ...bytes(2, bytes(4, bytes(2, task)))])
          stream.write(frame(Uint8Array.from(bytes(1, bytes(3, [...text(1, "wait"), ...bytes(2, tool)])))))
        }
        if (message.run_request) {
          requests.push(message.run_request as RunRequest)
          if (requests.length === 1) {
            send({ conversation_checkpoint_update: Uint8Array.of(10, 1, 7) })
            // Before the call: the provider keeps a step open past a host call only once it has seen Cursor list one.
            listed(1)
            shell(1, "first")
          } else if (requests.length === 2 && scenario === "cut-again") {
            store(RUNNING)
            wait("again")
            poll(50, "again")
          } else if (requests.length === 2 && laterStep) {
            store(RUNNING)
            shell(1, "third")
            listed(scenario === "cut-later-step" ? 2 : 1)
            if (scenario === "cut-later-step") {
              wait("again")
              poll(50, "again")
            }
          } else finish()
          return
        }
        const note = (message.conversation_action as { inject_context_action?: { user_context: { user_message: { text: string } } } } | undefined)
          ?.inject_context_action
        if (note) {
          injected.push(note.user_context.user_message.text)
          finish()
          return
        }
        // The last frame of each answer, so a cut never meets a write of the provider's.
        const id = (message.exec_client_control_message as { stream_close?: { id: number } } | undefined)?.stream_close?.id
        if (id === undefined) return
        if (id >= 50) polled.push(id)
        if (run === 2) {
          if (id === 1) {
            completed("third")
            if (scenario === "cut-later-step") poll(51, "again")
            // Without the note the turn ends all the same, so its absence fails the test at once.
            else setTimeout(() => { if (!injected.length) finish() }, 5_000).unref()
          } else if (id === (scenario === "cut-again" ? 50 : 51)) cut()
        } else if (id === 1) {
          completed("first")
          store(scenario === "end-unanswered" ? ENDED : RUNNING)
          shell(2, "second")
          listed(besideCall ? 2 : 1)
          if (besideCall) wait()
          // Unpolled, so nothing but the open wait itself accounts for its call.
          if (scenario === "call-beside-wait") cut()
          else if (besideCall) poll(50)
          // The model never got this poll's answer, so the shell's end is still news to it.
          if (scenario === "end-unanswered") cut()
        } else if (id === 2) {
          completed("second")
          if (withText) send({ interaction_update: { text_delta: { text: "Waiting for the build." } } })
          if (scenario === "cut-at-poll-reasoning") send({ interaction_update: { thinking_delta: { text: "The build still runs." } } })
          if (!besideCall) wait()
          if (scenario === "sleep") return void cut()
          if (scenario === "ended") store(ENDED)
          poll(51)
          // The provider reads this poll from a connection that no longer takes its answer.
          if (scenario.startsWith("cut-at-poll")) cut()
        } else if (id === 51) {
          if (scenario === "own-read") {
            send({ interaction_update: { tool_call_started: { call_id: "look", tool_call: { read_tool_call: { args: { path: record() } } } } } })
            poll(52, "look")
          } else if (scenario === "own-mcp-read") {
            send({ exec_server_message: { id: 52, mcp_args: { name: "opencode-read", tool_name: "read", provider_identifier: "opencode",
              args: mcpArgs({ filePath: record() }), tool_call_id: "look" } } })
          } else {
            if (scenario === "woken") waitEnded("regex_match")
            if (scenario === "timed-out") waitEnded()
            cut()
          }
        } else if (id === 52) cut()
      }
      cacheHttp2SessionForTests(ORIGIN, client)
      try {
        const model = createCursor({ name: "cursor", accessToken: "test-token", agentBaseURL: ORIGIN,
          workspaceRoot: root, cacheDir: root, retry: { baseDelayMs: 1, maxDelayMs: 1 } }).languageModel("composer-2.5")
        const prompt: LanguageModelV3CallOptions["prompt"] = [{ role: "user", content: [{ type: "text", text: "Build it" }] }]
        const options = { prompt, headers: { "x-opencode-session-id": key }, tools: [
          { type: "function" as const, name: "bash", inputSchema: { type: "object", properties: { command: { type: "string" } } } },
          { type: "function" as const, name: "read", inputSchema: { type: "object", properties: { filePath: { type: "string" } } } },
        ] }
        const notice = '<background-result kind="shell" id="sh_7" state="completed" command="make">\nbuild finished\n</background-result>'
        trackNativeShellNotice({ sessionKey: key, shellId: 7, command: "make", hostShellId: "sh_7" })
        appendResult(prompt, await readParts(model, options), "first completed")
        const second = await readParts(model, options)
        const lost = scenario === "call-beside-wait" || scenario === "end-unanswered"
        for (let i = 0; i < 500 && (lost ? sessionManager.findOpenByOpenCodeSessionId(key) : besideCall && !polled.length); i++) await Bun.sleep(10)
        // The step before the cut one answered the wait's first poll, or lost its Run while the host ran its call.
        expect(polled).toEqual(besideCall && !lost ? [50] : [])
        if (lost) expect(sessionManager.findOpenByOpenCodeSessionId(key)).toBeUndefined()
        appendResult(prompt, second, "second completed")
        if (scenario === "missing-result") prompt.splice(1, 2)
        const result = await readParts(model, options).catch((error: unknown) => error)
        if (refused || scenario === "cut-again") {
          expect(APICallError.isInstance(result)).toBe(true)
          expect(result).toMatchObject({ isRetryable: false, responseHeaders: { "x-should-retry": "false" } })
          expect((result as Error).message).toContain('"continue"')
          expect(requests).toHaveLength(scenario === "cut-again" ? 2 : 1)
        } else {
          let parts = result as LanguageModelV3StreamPart[]
          const spans = (edge: "start" | "end") => parts.flatMap(part =>
            part.type === `text-${edge}` || part.type === `reasoning-${edge}` ? [(part as { id: string }).id] : [])
          expect(spans("end").sort()).toEqual(spans("start").sort())
          if (scenario === "cut-at-poll-reasoning") expect(parts.some(part => part.type === "reasoning-start")).toBe(true)
          if (laterStep) {
            expect(requests).toHaveLength(2)
            // The shell ended after the cut: OpenCode adds its notice at the next step boundary.
            appendResult(prompt, parts, "third completed")
            prompt.push({ role: "user", content: [{ type: "text", text: notice }] })
            parts = await readParts(model, options)
          }
          expect(parts.some(part => part.type === "finish" && part.finishReason.unified === "stop")).toBe(true)
          expect(requests).toHaveLength(scenario === "cut-later-step" ? 3 : 2)
        }
        for (const [index, request] of requests.entries()) {
          if (index === 0) continue
          expect(request.action.resume_action).toBeUndefined()
          const text = seedText(request.action.user_message_action)
          for (const output of ["first completed", "second completed"]) expect(text.split(output)).toHaveLength(2)
          expect(text.includes("<interrupted_reply>\nWaiting for the build.\n</interrupted_reply>")).toBe(withText)
        }
        if (laterStep) {
          // Once either way: in the second rebuild's history, or injected into the first.
          const seeded = requests.slice(1).filter((request) => seedText(request.action.user_message_action).split("build finished").length === 2)
          expect([seeded.length, injected]).toEqual(scenario === "cut-later-step" ? [1, []] : [0, [notice]])
        }
      } finally {
        sessionManager.dispose()
        await settleRunSavesForTests()
        resetShellCompletionsForTests()
        setHostCacheDirOverride(undefined)
        fs.rmSync(root, { recursive: true, force: true })
      }
    }, 30_000)
  }

  it("rebuilds a dropped Run whose step only mirrored a Cursor todo update to the host", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "cursor-bridged-history-"))
    type RunRequest = { conversation_id: string; action: { resume_action?: unknown; user_message_action?: { user_message: { text: string } } } }
    const requests: RunRequest[] = []
    const todo = { update_todos_tool_call: { args: { todos: [{ id: "todo", content: "Review the logs", status: 1 }] } } }
    let firstRun: http2.ServerHttp2Stream | undefined
    scripted = (stream, message) => {
      if (!message.run_request) return
      requests.push(message.run_request as RunRequest)
      const send = (value: Record<string, unknown>) => stream.write(frame(encodeMessage("AgentServerMessage", value)))
      if (requests.length > 1) {
        send({ interaction_update: { turn_ended: {} } })
        stream.end()
        return
      }
      firstRun = stream
      send({ conversation_checkpoint_update: Uint8Array.of(10, 1, 7) })
      send({ interaction_update: { tool_call_started: { call_id: "todo-call", tool_call: todo } } })
      send({ interaction_update: { tool_call_completed: { call_id: "todo-call", tool_call: todo } } })
    }
    cacheHttp2SessionForTests(ORIGIN, client)
    try {
      const model = createCursor({ name: "cursor", accessToken: "test-token", agentBaseURL: ORIGIN,
        workspaceRoot: root, cacheDir: root, retry: { baseDelayMs: 1, maxDelayMs: 1 } }).languageModel("composer-2.5")
      const prompt: LanguageModelV3CallOptions["prompt"] = [{ role: "user", content: [{ type: "text", text: "Plan the review" }] }]
      const options = { prompt, headers: { "x-opencode-session-id": "ses_bridged_history" }, tools: [
        { type: "function" as const, name: "bash", inputSchema: { type: "object", properties: { command: { type: "string" } } } },
        { type: "function" as const, name: "todowrite", inputSchema: { type: "object", properties: { todos: { type: "array" } } } },
      ] }
      const read = async (afterStart?: () => void) => {
        const parts: LanguageModelV3StreamPart[] = []
        const { stream } = await model.doStream(options)
        afterStart?.()
        const reader = hostReader(stream)
        for (;;) {
          const { done, value } = await reader.read()
          if (done) break
          parts.push(value)
        }
        return parts
      }
      const first = await read()
      const call = first.find(part => part.type === "tool-call")
      if (!call || call.type !== "tool-call") throw new Error("Expected the mirrored todo call")
      expect(call.toolName).toBe("todowrite")
      prompt.push({ role: "assistant", content: [{ type: "tool-call", toolCallId: call.toolCallId, toolName: call.toolName, input: JSON.parse(call.input) }] })
      prompt.push({ role: "tool", content: [{ type: "tool-result", toolCallId: call.toolCallId, toolName: call.toolName, output: { type: "text", value: "todos updated" } }] })
      // The Run drops after the host's result, with no checkpoint after it.
      const parts = await read(() => setTimeout(() => firstRun?.end(), 50))
      expect(parts.some(part => part.type === "finish" && part.finishReason.unified === "stop")).toBe(true)
      expect(requests).toHaveLength(2)
      expect(requests[1]!.action.resume_action).toBeUndefined()
      expect(requests[1]!.conversation_id).not.toBe(requests[0]!.conversation_id)
      expect(seedText(requests[1]!.action.user_message_action)).toContain("todos updated")
    } finally {
      sessionManager.dispose()
      await settleRunSavesForTests()
      setHostCacheDirOverride(undefined)
      fs.rmSync(root, { recursive: true, force: true })
    }
  }, 30_000)

  for (const todoInHistory of [true, false]) {
    it(`rebuilds only when history holds a mirrored call's result too (in history: ${todoInHistory})`, async () => {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), "cursor-bridged-missing-"))
      type RunRequest = { conversation_id: string; action: { user_message_action?: { user_message: { text: string } } } }
      const requests: RunRequest[] = []
      const todo = { update_todos_tool_call: { args: { todos: [{ id: "todo", content: "Review the logs", status: 1 }] } } }
      let firstRun: http2.ServerHttp2Stream | undefined
      const send = (stream: http2.ServerHttp2Stream, value: Record<string, unknown>) =>
        stream.write(frame(encodeMessage("AgentServerMessage", value)))
      scripted = (stream, message) => {
        if (message.run_request) {
          requests.push(message.run_request as RunRequest)
          if (requests.length > 1) {
            send(stream, { interaction_update: { turn_ended: {} } })
            stream.end()
            return
          }
          firstRun = stream
          send(stream, { conversation_checkpoint_update: Uint8Array.of(10, 1, 7) })
          send(stream, { interaction_update: { tool_call_started: { call_id: "todo-call", tool_call: todo } } })
          send(stream, { interaction_update: { tool_call_completed: { call_id: "todo-call", tool_call: todo } } })
          return
        }
        const reply = message.exec_client_message as { id?: number; shell_stream?: { exit?: unknown } } | undefined
        // The Run drops after the shell's result, before any checkpoint.
        if (reply?.id === 1 && reply.shell_stream?.exit) setTimeout(() => firstRun?.end(), 20)
      }
      cacheHttp2SessionForTests(ORIGIN, client)
      try {
        const model = createCursor({ name: "cursor", accessToken: "test-token", agentBaseURL: ORIGIN,
          workspaceRoot: root, cacheDir: root, retry: { baseDelayMs: 1, maxDelayMs: 1 } }).languageModel("composer-2.5")
        const prompt: LanguageModelV3CallOptions["prompt"] = [{ role: "user", content: [{ type: "text", text: "Plan the review" }] }]
        const options = { prompt, headers: { "x-opencode-session-id": `ses_bridged_missing_${todoInHistory}` }, tools: [
          { type: "function" as const, name: "bash", inputSchema: { type: "object", properties: { command: { type: "string" } } } },
          { type: "function" as const, name: "todowrite", inputSchema: { type: "object", properties: { todos: { type: "array" } } } },
        ] }
        const read = async (afterStart?: () => void) => {
          const parts: LanguageModelV3StreamPart[] = []
          const { stream } = await model.doStream(options)
          afterStart?.()
          const reader = hostReader(stream)
          for (;;) {
            const { done, value } = await reader.read()
            if (done) break
            parts.push(value)
          }
          return parts
        }
        const push = (parts: LanguageModelV3StreamPart[], output: string) => {
          const call = parts.find(part => part.type === "tool-call")
          if (!call || call.type !== "tool-call") throw new Error("Expected a host call")
          prompt.push({ role: "assistant", content: [{ type: "tool-call", toolCallId: call.toolCallId, toolName: call.toolName, input: JSON.parse(call.input) }] })
          prompt.push({ role: "tool", content: [{ type: "tool-result", toolCallId: call.toolCallId, toolName: call.toolName, output: { type: "text", value: output } }] })
          return call
        }
        expect(push(await read(), "todos updated").toolName).toBe("todowrite")
        const shell = await read(() => setTimeout(() => send(firstRun!, {
          exec_server_message: { id: 1, shell_stream_args: { command: "echo done", tool_call_id: "shell-call" } },
        }), 20))
        expect(push(shell, "done").toolName).toBe("bash")
        // A rewritten history that lost the mirrored call's result.
        if (!todoInHistory) prompt.splice(1, 2)
        if (todoInHistory) {
          expect((await read()).some(part => part.type === "finish" && part.finishReason.unified === "stop")).toBe(true)
          expect(requests).toHaveLength(2)
          expect(seedText(requests[1]!.action.user_message_action)).toContain("todos updated")
        } else {
          expect(await read().catch((error: unknown) => error)).toMatchObject({ isRetryable: false })
          expect(requests).toHaveLength(1)
        }
      } finally {
        sessionManager.dispose()
        await settleRunSavesForTests()
        setHostCacheDirOverride(undefined)
        fs.rmSync(root, { recursive: true, force: true })
      }
    }, 30_000)
  }

  for (const mode of ["answered-grep-glob", "running-held", "running-pump", "malformed-held"] as const) {
    it(`handles mid-Run exec aborts during history recovery (${mode})`, async () => {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), "cursor-exec-abort-"))
      type RunRequest = { conversation_id: string; action: { resume_action?: unknown; user_message_action?: { user_message: { text: string } } } }
      const requests: RunRequest[] = []
      const delivered: number[] = []
      let runStream: http2.ServerHttp2Stream | undefined
      // Independent wire bytes (#286): 5:2{1:2} (id=0 omitted), 5:2{1:2{1:0}} (id=N),
      // and 5:2{1:2{1:0,2:0}} (abort with an unknown extra field #2).
      const abortZero = Uint8Array.of(0x2a, 0x02, 0x0a, 0x00)
      const abortId = (id: number) => Uint8Array.of(0x2a, 0x04, 0x0a, 0x02, 0x08, id)
      const abortExtraField = (id: number) => Uint8Array.of(0x2a, 0x06, 0x0a, 0x04, 0x08, id, 0x10, 0x00)

      scripted = (stream, message) => {
        const send = (value: Record<string, unknown>) => stream.write(frame(encodeMessage("AgentServerMessage", value)))
        if (message.run_request) {
          requests.push(message.run_request as RunRequest)
          if (requests.length > 1) {
            send({ interaction_update: { turn_ended: {} } })
            stream.end()
            return
          }
          runStream = stream
          send({ conversation_checkpoint_update: Uint8Array.of(10, 1, 7) })
          if (mode === "answered-grep-glob") {
            send({ interaction_update: { tool_call_started: { call_id: "grep-0", tool_call: { grep_tool_call: { args: { pattern: "marker" } } } } } })
            send({ exec_server_message: { id: 0, grep_args: { pattern: "marker", path: root, tool_call_id: "grep-0" } } })
          } else {
            send({ interaction_update: { tool_call_started: { call_id: "step-1", tool_call: { shell_tool_call: { args: { command: "echo one", tool_call_id: "step-1" } } } } } })
            send({ exec_server_message: { id: 1, shell_stream_args: { command: "echo one", tool_call_id: "step-1" } } })
          }
        } else if (message.exec_client_message) {
          const id = (message.exec_client_message as { id: number }).id
          const reply = message.exec_client_message as { shell_stream?: { exit?: unknown }; grep_result?: unknown; mcp_result?: unknown }
          if ((!reply.shell_stream?.exit && !reply.grep_result && !reply.mcp_result) || delivered.includes(id)) return
          delivered.push(id)
          if (mode === "answered-grep-glob") {
            if (id === 0) {
              stream.write(frame(abortZero))
              send({ interaction_update: { tool_call_completed: { call_id: "grep-0", tool_call: { grep_tool_call: { args: { pattern: "marker" } } } } } })
              send({ interaction_update: { tool_call_started: { call_id: "glob-1", tool_call: { glob_tool_call: { args: { glob_pattern: "*.ts" } } } } } })
              send({ exec_server_message: { id: 1, mcp_args: { name: "glob", tool_name: "glob", tool_call_id: "glob-1" } } })
            } else {
              stream.write(frame(abortId(1)))
              send({ interaction_update: { tool_call_completed: { call_id: "glob-1", tool_call: { glob_tool_call: { args: { glob_pattern: "*.ts" } } } } } })
              stream.end()
            }
          } else if (id === 1) {
            send({ interaction_update: { tool_call_completed: { call_id: "step-1", tool_call: { shell_tool_call: { args: { command: "echo one", tool_call_id: "step-1" } } } } } })
            if (mode === "running-pump") {
              send({ interaction_update: { tool_requests_listed: { call_count: 2 } } })
              send({ interaction_update: { tool_call_started: { call_id: "step-2", tool_call: { shell_tool_call: { args: { command: "echo two", tool_call_id: "step-2" } } } } } })
              send({ exec_server_message: { id: 2, shell_stream_args: { command: "echo two", tool_call_id: "step-2" } } })
              stream.write(frame(abortId(2)))
              send({ interaction_update: { tool_call_started: { call_id: "step-3", tool_call: { shell_tool_call: { args: { command: "echo three", tool_call_id: "step-3" } } } } } })
              send({ exec_server_message: { id: 3, shell_stream_args: { command: "echo three", tool_call_id: "step-3" } } })
            } else {
              send({ interaction_update: { tool_call_started: { call_id: "step-2", tool_call: { shell_tool_call: { args: { command: "echo two", tool_call_id: "step-2" } } } } } })
              send({ exec_server_message: { id: 2, shell_stream_args: { command: "echo two", tool_call_id: "step-2" } } })
            }
          } else {
            // In running-held, result 2 is dropped by the provider so this branch fires only for running-pump (id=3) or malformed-held (id=2).
            stream.end()
          }
        }
      }
      cacheHttp2SessionForTests(ORIGIN, client)
      try {
        const key = `ses_exec_abort_${mode}`
        const model = createCursor({ name: "cursor", accessToken: "example-token", agentBaseURL: ORIGIN,
          workspaceRoot: root, cacheDir: root, retry: { baseDelayMs: 1, maxDelayMs: 1 } }).languageModel("composer-2.5")
        const prompt: LanguageModelV3CallOptions["prompt"] = [{ role: "user", content: [{ type: "text", text: "Search and run" }] }]
        const options = {
          prompt,
          headers: { "x-opencode-session-id": key },
          tools: [
            { type: "function" as const, name: "bash", inputSchema: { type: "object", properties: { command: { type: "string" } } } },
            { type: "function" as const, name: "grep", inputSchema: { type: "object", properties: { pattern: { type: "string" }, path: { type: "string" } } } },
            { type: "function" as const, name: "glob", inputSchema: { type: "object", properties: { pattern: { type: "string" }, path: { type: "string" } } } },
          ],
        }
        const read = async () => {
          const parts: LanguageModelV3StreamPart[] = []
          const { stream } = await model.doStream(options)
          const reader = hostReader(stream)
          for (;;) {
            const { done, value } = await reader.read()
            if (done) break
            parts.push(value)
          }
          return parts
        }
        const appendToolStep = (parts: LanguageModelV3StreamPart[], output: (index: number) => string) => {
          const calls = parts.filter((part): part is Extract<LanguageModelV3StreamPart, { type: "tool-call" }> => part.type === "tool-call")
          expect(calls.length).toBeGreaterThan(0)
          prompt.push({ role: "assistant", content: calls.map((call) => ({ type: "tool-call" as const, toolCallId: call.toolCallId, toolName: call.toolName, input: JSON.parse(call.input) })) })
          prompt.push({ role: "tool", content: calls.map((call, index) => ({ type: "tool-result" as const, toolCallId: call.toolCallId, toolName: call.toolName, output: { type: "text" as const, value: output(index) } })) })
        }

        // Step 1
        appendToolStep(await read(), () => "first output")
        // Step 2
        const step2 = await read()
        if (mode === "running-held") {
          const open = sessionManager.findOpenByOpenCodeSessionId(key)!
          runStream!.write(frame(abortId(2)))
          await waitUntil(() => open.pending.get(2)?.aborted === true)
          // Cursor closes the stream after aborting step 2; host still delivers step 2's result to doStream.
          runStream!.end()
        } else if (mode === "malformed-held") {
          const open = sessionManager.findOpenByOpenCodeSessionId(key)!
          runStream!.write(frame(abortExtraField(2)))
          await waitUntil(() => (open.heldFrames?.length ?? 0) > 0)
          expect(open.pending.get(2)?.aborted).toBeUndefined()
          expect(open.heldFrames?.length).toBe(1)
        }
        appendToolStep(step2, (index) => index === 0 ? "second output" : "third output")

        if (mode === "answered-grep-glob") {
          const finalParts = await read()
          expect(finalParts.some(part => part.type === "finish" && part.finishReason.unified === "stop")).toBe(true)
          expect(requests).toHaveLength(2)
          const seed = seedText(requests[1]!.action.user_message_action)
          expect(seed).toContain("first output")
          expect(seed).toContain("second output")
          expect(delivered).toEqual([0, 1])
        } else {
          expect(await read().catch((error: unknown) => error)).toMatchObject({
            isRetryable: false,
            responseHeaders: { "x-should-retry": "false" },
          })
          expect(requests).toHaveLength(1)
          if (mode === "running-held") expect(delivered).toEqual([1])
          if (mode === "running-pump") expect(delivered).toEqual([1, 3])
          if (mode === "malformed-held") expect(delivered).toEqual([1, 2])
        }
      } finally {
        sessionManager.dispose()
        await settleRunSavesForTests()
        setHostCacheDirOverride(undefined)
        fs.rmSync(root, { recursive: true, force: true })
      }
    }, 30_000)
  }

  // Cursor answers a delivered injection with `user_message_appended` echoing its
  // `message_id` (#159). Independent bytes: InteractionUpdate #6 → user_message #1 →
  // text #1, message_id #2, then a flag and two timestamps (#24–#26).
  const appendedEcho = (text: string, messageId: string, extra: number[] = []) => {
    const field = (fn: number, bytes: Uint8Array) => {
      const tag: number[] = []
      for (let value = (fn << 3) | 2; ; value >>>= 7) {
        if (value < 0x80) { tag.push(value); break }
        tag.push((value & 0x7f) | 0x80)
      }
      const length: number[] = []
      for (let value = bytes.length; ; value >>>= 7) {
        if (value < 0x80) { length.push(value); break }
        length.push((value & 0x7f) | 0x80)
      }
      return Uint8Array.from([...tag, ...length, ...bytes])
    }
    const message = Uint8Array.from([
      ...field(1, Buffer.from(text)), ...field(2, Buffer.from(messageId)),
      0xc0, 0x01, 0x01, 0xc8, 0x01, 0x05, 0xd0, 0x01, 0x06, ...extra,
    ])
    return field(1, field(6, field(1, message)))
  }

  for (const scenario of [
    "echo", "checkpointed", "unmatched-id", "duplicate", "extra-field", "undelivered", "checkpointed-missing",
    "carried-missing", "carried-missing-retry",
  ] as const) {
    it(`rebuilds a post-result drop past its own host note's echo only when history holds the note (${scenario})`, async () => {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), "cursor-note-echo-"))
      const requests: Array<{ conversation_id: string; action: { resume_action?: unknown; user_message_action?: { user_message: { text: string } } } }> = []
      const injections: Array<{ injection_id: string; user_context: { user_message: { text: string; message_id: string } } }> = []
      const delivered: number[] = []
      scripted = (stream, message) => {
        const send = (value: Record<string, unknown>) => stream.write(frame(encodeMessage("AgentServerMessage", value)))
        if (message.run_request) {
          requests.push(message.run_request as typeof requests[number])
          if (requests.length > 1) {
            send({ interaction_update: { turn_ended: {} } })
            stream.end()
            return
          }
          send({ conversation_checkpoint_update: Uint8Array.of(10, 1, 7) })
          send({ exec_server_message: { id: 1, shell_stream_args: { command: "echo first", tool_call_id: "first" } } })
          return
        }
        const injection = (message.conversation_action as { inject_context_action?: typeof injections[number] } | undefined)?.inject_context_action
        if (injection) {
          injections.push(injection)
          const { text, message_id } = injection.user_context.user_message
          if (scenario !== "undelivered") {
            send({ interaction_update: { context_injection_state: { injection_id: injection.injection_id, state: { delivered: {} } } } })
          }
          const echo = appendedEcho(text, scenario === "unmatched-id" ? "another-message" : message_id,
            scenario === "extra-field" ? [0x20, 0x01] : [])
          stream.write(frame(echo))
          if (scenario === "duplicate") stream.write(frame(echo))
          // Cursor stores the note; the result written next revokes this checkpoint.
          if (scenario === "checkpointed" || scenario === "checkpointed-missing") {
            send({ conversation_checkpoint_update: Uint8Array.of(10, 1, 8) })
          }
          send({ exec_server_message: { id: 2, shell_stream_args: { command: "echo second", tool_call_id: "second" } } })
          return
        }
        const reply = message.exec_client_message as { id: number; shell_stream?: { exit?: unknown } } | undefined
        if (!reply?.shell_stream?.exit || delivered.includes(reply.id)) return
        delivered.push(reply.id)
        // Cut right after the second result, before any later checkpoint.
        if (reply.id === 2) stream.end()
      }
      cacheHttp2SessionForTests(ORIGIN, client)
      try {
        let tokenRequests = 0
        const model = createCursor({ name: "cursor", getAccessToken: async () => {
          if (++tokenRequests === 2 && scenario === "carried-missing-retry") {
            throw new CursorTransportError("Credential service connection reset", { transient: true, replaySafe: true })
          }
          return "example-token"
        }, agentBaseURL: ORIGIN,
          workspaceRoot: root, cacheDir: root, retry: { baseDelayMs: 1, maxDelayMs: 1 } }).languageModel("composer-2.5")
        const prompt: LanguageModelV3CallOptions["prompt"] = [{ role: "user", content: [{ type: "text", text: "Run both commands" }] }]
        const options = { prompt, headers: { "x-opencode-session-id": `ses_note_echo_${scenario}` },
          tools: [{ type: "function" as const, name: "bash", inputSchema: { type: "object", properties: { command: { type: "string" } } } }] }
        const read = async () => {
          const parts: LanguageModelV3StreamPart[] = []
          const { stream } = await model.doStream(options)
          const reader = hostReader(stream)
          for (;;) {
            const { done, value } = await reader.read()
            if (done) break
            parts.push(value)
          }
          return parts
        }
        // OpenCode 2.x's notice that a background shell finished, after the first result.
        const notice = `<background-result kind="shell" id="job-1" state="completed" command="sleep 1">\nbackground job finished\n</background-result>`
        for (const output of ["first completed", "second completed"]) {
          const parts = await read()
          const call = parts.find(part => part.type === "tool-call")
          if (!call || call.type !== "tool-call") throw new Error("Expected a host command")
          prompt.push({ role: "assistant", content: [{ type: "tool-call", toolCallId: call.toolCallId, toolName: call.toolName, input: JSON.parse(call.input) }] })
          prompt.push({ role: "tool", content: [{ type: "tool-result", toolCallId: call.toolCallId, toolName: call.toolName, output: { type: "text", value: output } }] })
          if (output === "first completed") prompt.push({ role: "user", content: [{ type: "text", text: notice }] })
        }
        expect(injections.map(injection => injection.user_context.user_message.text)).toEqual([notice])
        // Host history no longer holds the note Cursor already stored.
        if (scenario === "checkpointed-missing" || scenario === "carried-missing" || scenario === "carried-missing-retry") {
          prompt.splice(prompt.findIndex(message => message.role === "user" && message.content.some(part => part.type === "text" && part.text === notice)), 1)
        }
        if (scenario === "echo" || scenario === "checkpointed" || scenario === "carried-missing" || scenario === "carried-missing-retry") {
          const parts = await read()
          expect(parts.some(part => part.type === "finish" && part.finishReason.unified === "stop")).toBe(true)
          expect(requests).toHaveLength(2)
          expect(requests[1]!.action.resume_action).toBeUndefined()
          expect(requests[1]!.conversation_id).not.toBe(requests[0]!.conversation_id)
          const text = seedText(requests[1]!.action.user_message_action)
          expect(text.match(/first completed/g)).toHaveLength(1)
          expect(text.match(/second completed/g)).toHaveLength(1)
          expect(text.match(/background job finished/g)).toHaveLength(1)
          expect(text).toContain("Do not repeat completed work")
          expect(injections).toHaveLength(1)
          expect(tokenRequests).toBe(scenario === "carried-missing-retry" ? 3 : 2)
        } else {
          expect(await read().catch((error: unknown) => error)).toMatchObject({ isRetryable: false,
            responseHeaders: { "x-should-retry": "false" } })
          expect(requests).toHaveLength(1)
        }
        expect(delivered).toEqual([1, 2])
      } finally {
        sessionManager.dispose()
        await settleRunSavesForTests()
        setHostCacheDirOverride(undefined)
        fs.rmSync(root, { recursive: true, force: true })
      }
    }, 30_000)
  }

  for (const echo of ["matched", "unmatched"] as const) {
    it(`${echo === "matched" ? "rebuilds from history" : "refuses"} a cut right after a result past an earlier note echo (${echo})`, async () => {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), "cursor-echo-fallback-"))
      const requests: Array<{ conversation_id: string; action: { resume_action?: unknown; user_message_action?: { user_message: { text: string } } } }> = []
      const replies: Array<{ id: number; text: string }> = []
      let injections = 0
      scripted = (stream, message) => {
        const send = (value: Record<string, unknown>) => stream.write(frame(encodeMessage("AgentServerMessage", value)))
        if (message.run_request) {
          requests.push(message.run_request as typeof requests[number])
          if (requests.length === 1) {
            send({ conversation_checkpoint_update: Uint8Array.of(10, 1, 7) })
            send({ exec_server_message: { id: 1, shell_stream_args: { command: "echo first", tool_call_id: "first" } } })
          } else if (requests[1]!.action.resume_action) {
            // The resumed Run asks again for the call whose result it lacks.
            send({ exec_server_message: { id: 7, shell_stream_args: { command: "echo second", tool_call_id: "second" } } })
          } else {
            send({ interaction_update: { turn_ended: {} } })
            stream.end()
          }
          return
        }
        const injection = (message.conversation_action as { inject_context_action?: { injection_id: string; user_context: { user_message: { text: string; message_id: string } } } } | undefined)?.inject_context_action
        if (injection) {
          injections++
          send({ interaction_update: { context_injection_state: { injection_id: injection.injection_id, state: { delivered: {} } } } })
          const { text, message_id } = injection.user_context.user_message
          stream.write(frame(appendedEcho(text, echo === "matched" ? message_id : "another-message")))
          send({ interaction_update: { tool_call_completed: { call_id: "first" } } })
          send({ exec_server_message: { id: 2, shell_stream_args: { command: "echo second", tool_call_id: "second" } } })
          // Cursor's checkpoint right after the step lists its call.
          send({ conversation_checkpoint_update: Uint8Array.of(10, 1, 9) })
          return
        }
        const reply = message.exec_client_message as { id: number; shell_stream?: { exit?: unknown; stdout?: { data?: string } } } | undefined
        if (!reply) return
        if (reply.shell_stream?.stdout?.data) replies.push({ id: reply.id, text: reply.shell_stream.stdout.data })
        if (!reply.shell_stream?.exit) return
        if (reply.id === 2) stream.end()
        if (reply.id === 7) {
          send({ interaction_update: { turn_ended: {} } })
          stream.end()
        }
      }
      cacheHttp2SessionForTests(ORIGIN, client)
      try {
        const model = createCursor({ name: "cursor", accessToken: "example-token", agentBaseURL: ORIGIN,
          workspaceRoot: root, cacheDir: root, retry: { baseDelayMs: 1, maxDelayMs: 1 } }).languageModel("composer-2.5")
        const prompt: LanguageModelV3CallOptions["prompt"] = [{ role: "user", content: [{ type: "text", text: "Run both commands" }] }]
        const options = { prompt, headers: { "x-opencode-session-id": `ses_echo_fallback_${echo}` },
          tools: [{ type: "function" as const, name: "bash", inputSchema: { type: "object", properties: { command: { type: "string" } } } }] }
        const read = async () => {
          const parts: LanguageModelV3StreamPart[] = []
          const { stream } = await model.doStream(options)
          const reader = hostReader(stream)
          for (;;) {
            const { done, value } = await reader.read()
            if (done) break
            parts.push(value)
          }
          return parts
        }
        const notice = `<background-result kind="shell" id="job-1" state="completed" command="sleep 1">\nbackground job finished\n</background-result>`
        for (const output of ["first completed", "second completed"]) {
          const parts = await read()
          const call = parts.find(part => part.type === "tool-call")
          if (!call || call.type !== "tool-call") throw new Error("Expected a host command")
          prompt.push({ role: "assistant", content: [{ type: "tool-call", toolCallId: call.toolCallId, toolName: call.toolName, input: JSON.parse(call.input) }] })
          prompt.push({ role: "tool", content: [{ type: "tool-result", toolCallId: call.toolCallId, toolName: call.toolName, output: { type: "text", value: output } }] })
          if (output === "first completed") prompt.push({ role: "user", content: [{ type: "text", text: notice }] })
        }
        const outcome = await read().then(parts => parts, (error: Error) => error)
        expect(injections).toBe(1)
        if (echo === "matched") {
          if (outcome instanceof Error) throw outcome
          expect(outcome.some(part => part.type === "finish" && part.finishReason.unified === "stop")).toBe(true)
          expect(outcome.some(part => part.type === "tool-call")).toBe(false)
          expect(requests).toHaveLength(2)
          expect(requests[1]!.action.resume_action).toBeUndefined()
          expect(requests[1]!.conversation_id).not.toBe(requests[0]!.conversation_id)
          expect(seedText(requests[1]!.action.user_message_action).match(/background job finished/g)).toHaveLength(1)
        } else {
          expect(outcome).toBeInstanceOf(Error)
          expect((outcome as Error).message).toContain("automatic retry unsafe")
          expect(requests).toHaveLength(1)
          expect(replies.some(reply => reply.id === 7)).toBe(false)
        }
      } finally {
        sessionManager.dispose()
        await settleRunSavesForTests()
        setHostCacheDirOverride(undefined)
        fs.rmSync(root, { recursive: true, force: true })
      }
    }, 30_000)
  }

  for (const abort of [false, true]) {
    it(`rebuilds from history a Run cut right after a result${abort ? " and Cursor's abort of the answered exec" : ""}`, async () => {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), "cursor-answered-abort-"))
      const requests: Array<{ conversation_id: string; action: { resume_action?: unknown; user_message_action?: { user_message: { text: string } } } }> = []
      scripted = (stream, message) => {
        const send = (value: Record<string, unknown>) => stream.write(frame(encodeMessage("AgentServerMessage", value)))
        if (message.run_request) {
          requests.push(message.run_request as typeof requests[number])
          if (requests.length === 1) {
            send({ conversation_checkpoint_update: Uint8Array.of(10, 1, 7) })
            send({ exec_server_message: { id: 1, shell_stream_args: { command: "echo first", tool_call_id: "first" } } })
          } else {
            send({ interaction_update: { text_delta: { text: "All done." } } })
            send({ interaction_update: { turn_ended: {} } })
            stream.end()
          }
          return
        }
        const reply = message.exec_client_message as { id: number; shell_stream?: { exit?: unknown } } | undefined
        if (!reply?.shell_stream?.exit) return
        // Since 2026-12-14 Cursor withdraws an exec it already has the result of, in the middle of the Run.
        if (abort) send({ exec_server_control_message: { abort: { id: reply.id } } })
        stream.end()
      }
      cacheHttp2SessionForTests(ORIGIN, client)
      try {
        const model = createCursor({ name: "cursor", accessToken: "example-token", agentBaseURL: ORIGIN,
          workspaceRoot: root, cacheDir: root, retry: { baseDelayMs: 1, maxDelayMs: 1 } }).languageModel("composer-2.5")
        const prompt: LanguageModelV3CallOptions["prompt"] = [{ role: "user", content: [{ type: "text", text: "Run the command" }] }]
        const options = { prompt, headers: { "x-opencode-session-id": `ses_answered_abort_${abort}` },
          tools: [{ type: "function" as const, name: "bash", inputSchema: { type: "object", properties: { command: { type: "string" } } } }] }
        const read = async () => {
          const parts: LanguageModelV3StreamPart[] = []
          const { stream } = await model.doStream(options)
          const reader = hostReader(stream)
          for (;;) {
            const { done, value } = await reader.read()
            if (done) break
            parts.push(value)
          }
          return parts
        }
        const call = (await read()).find(part => part.type === "tool-call")
        if (!call || call.type !== "tool-call") throw new Error("Expected a host command")
        prompt.push({ role: "assistant", content: [{ type: "tool-call", toolCallId: call.toolCallId, toolName: call.toolName, input: JSON.parse(call.input) }] })
        prompt.push({ role: "tool", content: [{ type: "tool-result", toolCallId: call.toolCallId, toolName: call.toolName, output: { type: "text", value: "first completed" } }] })

        const outcome = await read().then(parts => parts, (error: Error) => error)
        if (outcome instanceof Error) throw outcome
        expect(outcome.filter(part => part.type === "text-delta").map(part => part.delta).join("")).toBe("All done.")
        expect(requests).toHaveLength(2)
        expect(requests[1]!.action.resume_action).toBeUndefined()
        expect(requests[1]!.conversation_id).not.toBe(requests[0]!.conversation_id)
        expect(seedText(requests[1]!.action.user_message_action).match(/first completed/g)).toHaveLength(1)
      } finally {
        sessionManager.dispose()
        await settleRunSavesForTests()
        setHostCacheDirOverride(undefined)
        fs.rmSync(root, { recursive: true, force: true })
      }
    }, 30_000)
  }

  it("reports a foreign-history rebase over a measured route's context as an overflow, and sends it whole elsewhere", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "cursor-rebase-overflow-"))
    let requests = 0
    scripted = (stream, message) => {
      if (!message.run_request) return
      requests++
      const send = (value: Record<string, unknown>) => stream.write(frame(encodeMessage("AgentServerMessage", value)))
      send({ interaction_update: { text_delta: { text: "Cursor answer" } } })
      send({ conversation_checkpoint_update: Uint8Array.of(10, 1, 7) })
      send({ interaction_update: { turn_ended: {} } })
      stream.end()
    }
    cacheHttp2SessionForTests(ORIGIN, client)
    try {
      const cursor = createCursor({ name: "cursor", accessToken: "example-token", agentBaseURL: ORIGIN,
        workspaceRoot: root, cacheDir: root })
      const model = cursor.languageModel("gpt-5.4-mini")
      // A tool-less call would be a lifecycle helper, which never rebases.
      const headers = { "x-opencode-session-id": "ses_rebase_overflow" }
      const tools = [{ type: "function" as const, name: "bash", inputSchema: { type: "object", properties: { command: { type: "string" } } } }]
      const first = await model.doStream({ headers, tools, prompt: [{ role: "user", content: [{ type: "text", text: "Hello" }] }] })
      for (const reader = hostReader(first.stream); !(await reader.read()).done;) { /* drain */ }
      setActiveCursorMode("ses_rebase_overflow", "plan")
      // Another model answered since, at a length the 200k window cannot hold.
      const error = await Promise.resolve(model.doStream({ headers, tools, prompt: [
        { role: "user", content: [{ type: "text", text: "Hello" }] },
        { role: "assistant", content: [{ type: "text", text: `Other model ${"x".repeat(1_000_000)}` }] },
        { role: "user", content: [{ type: "text", text: "Continue" }] },
      ] })).catch((caught: unknown) => caught)
      expect(APICallError.isInstance(error)).toBe(true)
      expect(error).toMatchObject({ statusCode: 413, isRetryable: false })
      expect((error as APICallError).message).toMatch(/^prompt is too long/)
      expect((error as APICallError).responseBody).toBe(
        JSON.stringify({ error: { message: (error as APICallError).message } }),
      )
      expect(requests).toBe(1)
      // No Run took that request, so the turn after compaction still gets the first-turn mode reminder.
      expect(takeActiveCursorModeReminder("ses_rebase_overflow")).toContain("Plan mode is active")
      // Like Cursor CLI, an unmeasured route gets the whole history; Cursor's harness summarizes what does not fit.
      const other = { "x-opencode-session-id": "ses_rebase_whole" }
      const hello = await cursor.languageModel("composer-2.5").doStream({ headers: other, tools,
        prompt: [{ role: "user", content: [{ type: "text", text: "Hello" }] }] })
      for (const reader = hostReader(hello.stream); !(await reader.read()).done;) { /* drain */ }
      const whole = await cursor.languageModel("composer-2.5").doStream({ headers: other, tools, prompt: [
        { role: "user", content: [{ type: "text", text: "Hello" }] },
        { role: "assistant", content: [{ type: "text", text: `Other model ${"x".repeat(1_000_000)}` }] },
        { role: "user", content: [{ type: "text", text: "Continue" }] },
      ] })
      for (const reader = hostReader(whole.stream); !(await reader.read()).done;) { /* drain */ }
      expect(requests).toBe(3)
    } finally {
      resetActiveCursorModesForTests()
      sessionManager.dispose()
      await settleRunSavesForTests()
      setHostCacheDirOverride(undefined)
      fs.rmSync(root, { recursive: true, force: true })
    }
  }, 30_000)

  it("counts the system prompt once when it checks a rebase against a measured route's context", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "cursor-rebase-system-"))
    let requests = 0
    scripted = (stream, message) => {
      if (!message.run_request) return
      requests++
      const send = (value: Record<string, unknown>) => stream.write(frame(encodeMessage("AgentServerMessage", value)))
      send({ interaction_update: { text_delta: { text: "Cursor answer" } } })
      send({ conversation_checkpoint_update: Uint8Array.of(10, 1, 7) })
      send({ interaction_update: { turn_ended: {} } })
      stream.end()
    }
    cacheHttp2SessionForTests(ORIGIN, client)
    try {
      const model = createCursor({ name: "cursor", accessToken: "example-token", agentBaseURL: ORIGIN,
        workspaceRoot: root, cacheDir: root }).languageModel("gpt-5.4-mini")
      const headers = { "x-opencode-session-id": "ses_rebase_system_once" }
      const tools = [{ type: "function" as const, name: "bash", inputSchema: { type: "object", properties: { command: { type: "string" } } } }]
      const system = { role: "system" as const, content: `Host system prompt ${"s".repeat(60_000)}` }
      const first = await model.doStream({ headers, tools, prompt: [system, { role: "user", content: [{ type: "text", text: "Hello" }] }] })
      for (const reader = hostReader(first.stream); !(await reader.read()).done;) { /* drain */ }
      // ~36k tokens with the system prompt once, ~51k counted twice; the route keeps 44,800.
      const rebased = await model.doStream({ headers, tools, prompt: [
        system,
        { role: "user", content: [{ type: "text", text: "Hello" }] },
        { role: "assistant", content: [{ type: "text", text: `Other model ${"x".repeat(80_000)}` }] },
        { role: "user", content: [{ type: "text", text: "Continue" }] },
      ] })
      for (const reader = hostReader(rebased.stream); !(await reader.read()).done;) { /* drain */ }
      expect(requests).toBe(2)
    } finally {
      sessionManager.dispose()
      await settleRunSavesForTests()
      setHostCacheDirOverride(undefined)
      fs.rmSync(root, { recursive: true, force: true })
    }
  }, 30_000)

  for (const [afterResult, rejectReplacement] of [[false, false], [true, false], [true, true]] as const) {
    it(`only resumes a checkpoint received after the result (after: ${afterResult}, expired replacement: ${rejectReplacement})`, async () => {
      const checkpoint = Uint8Array.of(10, 1, 7)
      let resumed = false
      let renewals = 0
      scripted = (stream, message) => {
        const send = (message: Record<string, unknown>) => stream.write(frame(encodeMessage("AgentServerMessage", message)))
        if (message.run_request) {
          runs++
          resumed = !!(message.run_request as { action?: { resume_action?: unknown } }).action?.resume_action
          if (resumed) {
            if (rejectReplacement && runs === 2) {
              stream.end(frame(Buffer.from('{"error":{"code":"unauthenticated"}}'), 2))
              return
            }
            send({ interaction_update: { turn_ended: {} } })
            stream.end()
          } else if (runs > 1) {
            // A Run rebuilt from history, which already holds the command's result.
            send({ interaction_update: { turn_ended: {} } })
            stream.end()
          } else {
            send({ exec_server_message: { id: 1, shell_stream_args: { command: "echo done", tool_call_id: "command" } } })
            // This frame arrives while the host tool is outstanding. The held
            // reader may queue it until after the host has delivered its result.
            if (!afterResult) send({ conversation_checkpoint_update: checkpoint })
          }
        } else if (message.exec_client_message) {
          if (afterResult) {
            send({ interaction_update: { tool_call_completed: { call_id: "command" } } })
            send({ conversation_checkpoint_update: checkpoint })
          }
          send({ interaction_update: { thinking_delta: { text: "after the command" } } })
          stream.end(frame(Buffer.from('{"error":{"code":"unavailable"}}'), 2))
        }
      }
      const root = fs.mkdtempSync(path.join(os.tmpdir(), "cursor-result-checkpoint-"))
      cacheHttp2SessionForTests(ORIGIN, client)
      try {
        const model = createCursor({
          name: "cursor", agentBaseURL: ORIGIN, cacheDir: root,
          getAccessToken: async request => {
            if (request?.forceRefresh) renewals++
            return renewals ? "renewed-test-token" : "example-token"
          },
          retry: { maxAttempts: 2, baseDelayMs: 1, maxDelayMs: 1 },
        }).languageModel("composer-2.5")
        const prompt: LanguageModelV3CallOptions["prompt"] = [{ role: "user", content: [{ type: "text", text: "Run echo done" }] }]
        const options = {
          prompt,
          tools: [{ type: "function" as const, name: "bash", inputSchema: { type: "object", properties: { command: { type: "string" } } } }],
          headers: { "x-opencode-session-id": `ses_result_checkpoint_${afterResult}` },
        }
        const read = async (options: LanguageModelV3CallOptions) => {
          const parts: LanguageModelV3StreamPart[] = []
          const { stream } = await model.doStream(options)
          const reader = hostReader(stream)
          for (;;) {
            const { done, value } = await reader.read()
            if (done) return parts
            parts.push(value)
          }
        }
        const first = await read(options)
        const call = first.find(part => part.type === "tool-call")
        if (!call || call.type !== "tool-call") throw new Error("Expected the shell call")
        await new Promise<void>(resolve => setImmediate(resolve))
        prompt.push({ role: "assistant", content: [{ type: "tool-call", toolCallId: call.toolCallId, toolName: call.toolName, input: JSON.parse(call.input) }] })
        prompt.push({ role: "tool", content: [{ type: "tool-result", toolCallId: call.toolCallId, toolName: call.toolName, output: { type: "text", value: "done" } }] })
        if (afterResult) {
          const parts = await read(options)
          expect(parts.some(part => part.type === "finish" && part.finishReason.unified === "stop")).toBe(true)
          expect(resumed).toBe(true)
          expect(runs).toBe(rejectReplacement ? 3 : 2)
          expect(renewals).toBe(rejectReplacement ? 1 : 0)
        } else {
          // The checkpoint predates the delivered result, so the turn is rebuilt from history instead.
          const parts = await read(options)
          expect(parts.some(part => part.type === "finish" && part.finishReason.unified === "stop")).toBe(true)
          expect(resumed).toBe(false)
          expect(runs).toBe(2)
        }
      } finally {
        await settleRunSavesForTests()
        fs.rmSync(root, { recursive: true, force: true })
      }
    }, 30_000)
  }
})

describe("host calls still running when the Run dies", () => {
  type RunRequest = { conversation_id: string; action: { resume_action?: unknown; user_message_action?: { user_message: { text: string } } } }
  const command = "sleep 20; echo done >> ledger"
  const tools = [
    { type: "function" as const, name: "bash", inputSchema: { type: "object", properties: { command: { type: "string" } } } },
    { type: "function" as const, name: "read", inputSchema: { type: "object", properties: { filePath: { type: "string" } } } },
  ]

  /**
   * The step's first call is a command (`held`) or a read (`open`); either waits in its step for the next listed call.
   * `ordered`: the next call's exec comes at once, and step order holds it behind the command.
   */
  const setup = (step: "held" | "open" | "ordered",
    cut: "reset" | "clean-close" | "clean-end" | "trailers-end" | "null-error" | "reply-write" | "final" | "invalid-argument"
      | "kv-final" | "limit" | "free" | "openai-limit" | "vision-limit" | "none", key: string,
    before?: "unknown-frame" | "cursor-run-call" | "catalog-lookup" | "catalog-started" | "provider-exec" | "terminal-poll"
      | "refusal" | "missing-read" | "soft-denied" | "handshake-without-write",
    queued?: "next-step" | "cursor-run-call" | "appended-user" | "unknown-frame" | "exec-abort" | "host-exec-abort" | "checkpoint"
      | "catalog-lookup" | "catalog-started" | "catalog-invalid" | "own-completion",
    /** What each Run after the first does, the last one repeating. */
    laterRuns: readonly ("answer" | "limit" | "raised-limit" | "denied" | "output-then-drop" | "hang")[] = ["answer"],
    /** Each Run looks up its agent host through GetServerConfig, as without `agentBaseURL`. */
    resolvedAgentUrl = false) => {
    const requests: RunRequest[] = []
    let firstRun: http2.ServerHttp2Stream | undefined
    const hanging = new Set<http2.ServerHttp2Stream>()
    scripted = (stream, message) => {
      // A Run that waits ends once the client sends it anything more, such as its cancel.
      if (hanging.delete(stream)) stream.end(frame(Buffer.from("{}"), 2))
      if (!message.run_request) return
      requests.push(message.run_request as RunRequest)
      const send = (value: Record<string, unknown>) => stream.write(frame(encodeMessage("AgentServerMessage", value)))
      const later = requests.length > 1 ? laterRuns[Math.min(requests.length - 2, laterRuns.length - 1)] : undefined
      if (later === "limit" || later === "raised-limit") {
        stream.end(frame(Buffer.from(later === "limit" ? TEAM_LIMIT_END : TEAM_LIMIT_RAISED_END), 2))
        return
      }
      if (later === "denied") {
        stream.end(frame(Buffer.from('{"error":{"code":"permission_denied"}}'), 2))
        return
      }
      if (later === "output-then-drop") {
        send({ interaction_update: { text_delta: { text: "Starting on it." } } })
        stream.end(frame(Buffer.from('{"error":{"code":"unavailable"}}'), 2))
        return
      }
      if (later === "hang") {
        hanging.add(stream)
        return
      }
      if (requests.length > 1) {
        send({ interaction_update: { text_delta: { text: "The command finished." } } })
        send({ interaction_update: { turn_ended: {} } })
        stream.end()
        return
      }
      firstRun = stream
      const shell = (callId: string) => ({ shell_tool_call: { args: { command, tool_call_id: callId } } })
      send({ conversation_checkpoint_update: Uint8Array.of(10, 1, 7) })
      send({ interaction_update: { text_delta: { text: "Running it now." } } })
      if (before === "unknown-frame") stream.write(frame(Uint8Array.of(0xa2, 0x06, 0)))
      if (before === "cursor-run-call" || before === "catalog-lookup") {
        const args = { server: "opencode", tool_name: "slack_read" }
        const own = before === "catalog-lookup"
          ? { get_mcp_tools_tool_call: { args } }
          : { web_fetch_tool_call: { args: { url: "https://example.com" } } }
        send({ interaction_update: { tool_call_started: { call_id: "own", tool_call: own } } })
        const done = before === "catalog-lookup"
          ? { get_mcp_tools_tool_call: { args, result: { success: { content: "slack_read(channel: string)" } } } }
          : own
        send({ interaction_update: { tool_call_completed: { call_id: "own", tool_call: done } } })
      }
      // Execs the provider answers itself in the pass the cut interrupts; history holds none of them.
      if (before === "provider-exec") send({ exec_server_message: { id: 90, list_mcp_resources_exec_args: {} } })
      if (before === "refusal") send({ exec_server_message: { id: 90, grep_args: { pattern: "first" } } })
      if (before === "missing-read") send({ exec_server_message: { id: 90, read_args: { path: "missing.txt" } } })
      // ExecServerMessage{id #1 = 90, force_background_shell_args #30}: a Cursor-native exec the host cannot run.
      if (before === "soft-denied") stream.write(frame(Uint8Array.of(0x12, 5, 0x08, 90, 0xf2, 0x01, 0)))
      if (before === "handshake-without-write") {
        // Cursor ends the edit after its handshake read without a write: no host result stands for the read.
        const edit = { edit_tool_call: { args: { path: "created.txt" } } }
        send({ interaction_update: { tool_call_started: { call_id: "edit", tool_call: edit } } })
        send({ exec_server_message: { id: 90, read_args: { path: "created.txt", tool_call_id: "edit" } } })
        send({ interaction_update: { tool_call_completed: { call_id: "edit", tool_call: edit } } })
      }
      if (before === "terminal-poll") {
        const env = sessionManager.findOpenByOpenCodeSessionId(key)!.requestContext.env as { project_folder: string }
        const record = path.join(env.project_folder, "terminals", "7.txt")
        fs.mkdirSync(path.dirname(record), { recursive: true })
        fs.writeFileSync(record, "running\n")
        send({ exec_server_message: { id: 90, read_args: { path: record, tool_call_id: "poll" } } })
      }
      if (step === "open") {
        send({ interaction_update: { tool_call_started: { call_id: "first", tool_call: { read_tool_call: { args: { path: "notes.txt" } } } } } })
      } else {
        send({ interaction_update: { tool_call_started: { call_id: "first", tool_call: shell("first") } } })
      }
      send({ interaction_update: { tool_call_started: { call_id: "second", tool_call: shell("second") } } })
      // A lookup Cursor starts after the host's call in this pass and completes while the host runs that call.
      if (before === "catalog-started") {
        send({ interaction_update: { tool_call_started: { call_id: "own", tool_call: {
          get_mcp_tools_tool_call: { args: { server: "opencode", tool_name: "slack_read" } } } } } })
      }
      send({ interaction_update: { tool_requests_listed: { call_count: 2 } } })
      send({ exec_server_message: step === "open"
        ? { id: 1, read_args: { path: "notes.txt", tool_call_id: "first" } }
        : { id: 1, shell_stream_args: { command, tool_call_id: "first" } } })
      if (step === "ordered") send({ exec_server_message: { id: 2, shell_stream_args: { command, tool_call_id: "second" } } })
      // Frames Cursor sends while the host runs the call; the held reader queues them for the next pump.
      setTimeout(() => {
        if (queued === "next-step") {
          send({ interaction_update: { text_delta: { text: "Next, the tests." } } })
          send({ interaction_update: { tool_call_started: { call_id: "third", tool_call: shell("third") } } })
        } else if (queued === "cursor-run-call") {
          const fetch = { web_fetch_tool_call: { args: { url: "https://example.com" } } }
          send({ interaction_update: { tool_call_started: { call_id: "late", tool_call: fetch } } })
          send({ interaction_update: { tool_call_completed: { call_id: "late", tool_call: fetch } } })
        } else if (queued === "appended-user") {
          send({ interaction_update: { user_message_appended: { user_message: { text: "also check the logs", message_id: "m1" } } } })
        } else if (queued === "unknown-frame") {
          stream.write(frame(Uint8Array.of(0xa2, 0x06, 0)))
        } else if (queued === "checkpoint") {
          // Cursor's checkpoint from before the running call's result; resuming it would ask for the call again.
          send({ conversation_checkpoint_update: Uint8Array.of(10, 1, 8) })
        } else if (queued === "own-completion") {
          send({ interaction_update: { tool_call_completed: { call_id: "own", tool_call: { get_mcp_tools_tool_call: {
            args: { server: "opencode", tool_name: "slack_read" }, result: { success: { content: "slack_read(channel: string)" } } } } } } })
        } else if (queued === "exec-abort") {
          // After the host step closed, Cursor sends the next call's exec and withdraws it; nothing ran it.
          send({ interaction_update: { text_delta: { text: "Next, the tests." } } })
          send({ exec_server_message: { id: 2, shell_stream_args: { command: "echo second", tool_call_id: "second" } } })
          send({ exec_server_control_message: { abort: { id: 2 } } })
        } else if (queued === "host-exec-abort") {
          // Cursor withdraws the call the host is running: the model never gets the result history will hold.
          send({ exec_server_control_message: { abort: { id: 1 } } })
        } else if (queued?.startsWith("catalog-")) {
          const args = { server: "opencode", tool_name: "slack_read" }
          send({ interaction_update: { tool_call_started: { call_id: "lookup", tool_call: { get_mcp_tools_tool_call: { args } } } } })
          if (queued !== "catalog-started") {
            const result = queued === "catalog-lookup" ? { result: { success: { content: "slack_read(channel: string)" } } } : {}
            send({ interaction_update: { tool_call_completed: { call_id: "lookup", tool_call: { get_mcp_tools_tool_call: { args, ...result } } } } })
          }
        }
      }, 30)
      setTimeout(() => {
        if (cut === "reset") stream.close(http2.constants.NGHTTP2_INTERNAL_ERROR)
        else if (cut === "clean-close") stream.end()
        // Cursor's end-of-stream frame without an error, as production Runs close.
        else if (cut === "clean-end") stream.end(frame(Buffer.from("{}"), 2))
        else if (cut === "trailers-end") stream.end(frame(Buffer.from('{"metadata":{"x-request-id":["r1"]}}'), 2))
        else if (cut === "null-error") stream.end(frame(Buffer.from('{"error":null}'), 2))
        else if (cut === "final") stream.end(frame(Buffer.from('{"error":{"code":"permission_denied"}}'), 2))
        else if (cut === "invalid-argument") stream.end(frame(Buffer.from('{"error":{"code":"invalid_argument"}}'), 2))
        else if (cut === "limit") stream.end(frame(Buffer.from(TEAM_LIMIT_END), 2))
        else if (cut === "free") stream.end(frame(Buffer.from(JSON.stringify({ error: FREE_ACCOUNT_ERROR })), 2))
        // ERROR_OPENAI_RATE_LIMIT_EXCEEDED and ERROR_GPT_4_VISION_PREVIEW_RATE_LIMIT
        else if (cut === "openai-limit") stream.end(frame(Buffer.from(namedLimitEnd(14, "OpenAI rate limit")), 2))
        else if (cut === "vision-limit") stream.end(frame(Buffer.from(namedLimitEnd(28, "GPT-4 Vision rate limit")), 2))
        else if (cut === "reply-write" || cut === "kv-final") {
          send({ kv_server_message: { id: 5, set_blob_args: { blob_id: Uint8Array.of(5, 1, 2, 3), blob_data: Uint8Array.of(4, 5) } } })
          // Cursor's final verdict right behind the KV request whose reply is still draining.
          if (cut === "kv-final") stream.end(frame(Buffer.from('{"error":{"code":"permission_denied"}}'), 2))
        }
        cutSent()
      }, queued ? 80 : 50)
    }
    let cutSent!: () => void
    const cutDone = new Promise<void>((resolve) => { cutSent = resolve })
    /** Until the provider has closed the first Run on the cut, so the host's result goes to a lost Run. */
    const waitForCut = async () => {
      await cutDone
      if (cut === "none") return
      for (let i = 0; i < 500 && sessionManager.findOpenByOpenCodeSessionId(key); i++) await Bun.sleep(10)
    }
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "cursor-held-tool-cut-"))
    fs.writeFileSync(path.join(root, "notes.txt"), "notes\n")
    // The cut retires the Run's connection, as a GOAWAY does; the rebuilt Run needs another.
    const connections: http2.ClientHttp2Session[] = []
    const connect = async () => {
      const current = connections.at(-1)
      if (current && !current.closed && !current.destroyed) return
      const next = http2.connect(`http://127.0.0.1:${(server.address() as net.AddressInfo).port}`)
      await new Promise<void>((resolve, reject) => {
        next.once("connect", () => resolve())
        next.once("error", reject)
      })
      connections.push(next)
      cacheHttp2SessionForTests(ORIGIN, next)
    }
    const model = createCursor({ name: "cursor", accessToken: "test-token", ...resolvedAgentUrl ? {} : { agentBaseURL: ORIGIN },
      workspaceRoot: root, cacheDir: root, retry: { baseDelayMs: 1, maxDelayMs: 1 } }).languageModel("composer-2.5")
    const prompt: LanguageModelV3CallOptions["prompt"] = [{ role: "user", content: [{ type: "text", text: "Run the slow command" }] }]
    const write = { type: "function" as const, name: "write", inputSchema: { type: "object",
      properties: { filePath: { type: "string" }, content: { type: "string" } }, required: ["filePath", "content"] } }
    const options = { prompt, tools: before === "handshake-without-write" ? [...tools, write] : tools,
      headers: { "x-opencode-session-id": key } }
    const read = async (abortSignal?: AbortSignal) => {
      const parts: LanguageModelV3StreamPart[] = []
      await connect()
      if (cut === "none" && prompt.at(-1)?.role === "tool") {
        // The result goes into the held Run's write buffer and its drain fails: Cursor may have it.
        const session = sessionManager.findOpenByOpenCodeSessionId(key)!
        const write = session.stream.write.bind(session.stream)
        session.stream.write = bytes =>
          decodeMessage<{ exec_client_message?: unknown }>("AgentClientMessage", bytes).exec_client_message ? false : write(bytes)
        session.stream.waitForDrain = async () => { throw new Error("stream reset while draining") }
      }
      const { stream } = await model.doStream({ ...options, abortSignal })
      if (cut === "kv-final" && prompt.at(-1)?.role === "user") {
        // The held reader's reply to Cursor's KV write drains until Cursor has sent its final verdict and closed.
        const session = sessionManager.findOpenByOpenCodeSessionId(key)!
        const write = session.stream.write.bind(session.stream)
        session.stream.write = bytes =>
          decodeMessage<{ kv_client_message?: unknown }>("AgentClientMessage", bytes).kv_client_message ? false : write(bytes)
        session.stream.waitForDrain = async () => {
          await Bun.sleep(20)
          throw new Error("stream reset while draining")
        }
      }
      if (cut === "reply-write" && requests.length === 0) {
        // The Run dies under the provider's reply to Cursor's KV write.
        const session = sessionManager.findOpenByOpenCodeSessionId(key)!
        const write = session.stream.write.bind(session.stream)
        session.stream.write = bytes => {
          if (decodeMessage<{ kv_client_message?: unknown }>("AgentClientMessage", bytes).kv_client_message) {
            firstRun?.close(http2.constants.NGHTTP2_INTERNAL_ERROR)
            throw new CursorRunInterruptedError("Cursor Run stream is no longer writable")
          }
          return write(bytes)
        }
      }
      const reader = hostReader(stream)
      for (;;) {
        const { done, value } = await reader.read()
        if (done) return parts
        parts.push(value)
      }
    }
    const cleanup = async () => {
      sessionManager.dispose()
      await settleRunSavesForTests()
      for (const connection of connections) connection.destroy()
      setHostCacheDirOverride(undefined)
      fs.rmSync(root, { recursive: true, force: true })
    }
    return { requests, prompt, read, cleanup, waitForCut }
  }

  const hostCalls = (parts: LanguageModelV3StreamPart[]) =>
    parts.filter((part): part is Extract<LanguageModelV3StreamPart, { type: "tool-call" }> =>
      part.type === "tool-call" && !part.providerExecuted)

  const pushResult = (prompt: LanguageModelV3CallOptions["prompt"], call: Extract<LanguageModelV3StreamPart, { type: "tool-call" }>,
    output: { type: "text" | "error-text"; value: string }) => {
    prompt.push({ role: "assistant", content: [{ type: "text", text: "Running it now." },
      { type: "tool-call", toolCallId: call.toolCallId, toolName: call.toolName, input: JSON.parse(call.input) }] })
    prompt.push({ role: "tool", content: [{ type: "tool-result", toolCallId: call.toolCallId, toolName: call.toolName, output }] })
  }

  for (const [step, cut, before, queued] of [
    ["held", "reset", undefined, undefined], ["held", "clean-close", undefined, undefined], ["open", "reset", undefined, undefined],
    ["open", "clean-close", undefined, undefined], ["open", "reply-write", undefined, undefined],
    ["held", "reset", "catalog-lookup", undefined], ["held", "clean-close", undefined, "next-step"],
    // The provider's own answers in the held pass precede its calls' results, as earlier answers do.
    ["held", "reset", "terminal-poll", undefined], ["held", "reset", "refusal", undefined],
    ["held", "reset", "missing-read", undefined],
    ["held", "clean-close", undefined, "exec-abort"], ["held", "clean-close", undefined, "catalog-lookup"],
    ["held", "reset", undefined, "checkpoint"], ["open", "reset", undefined, "checkpoint"],
    ["held", "clean-close", "catalog-started", "own-completion"],
    ["held", "clean-end", undefined, undefined], ["open", "clean-end", undefined, undefined],
    ["held", "clean-end", undefined, "next-step"], ["held", "trailers-end", undefined, undefined],
    ["open", "trailers-end", undefined, undefined],
    // Fork: nothing ran the call step order still held, and the soft-denied exec ran nothing on the host.
    ["ordered", "reset", undefined, undefined], ["ordered", "clean-close", undefined, undefined],
    ["held", "reset", "soft-denied", undefined],
  ] as const) {
    it(`ends the step on its running host call and rebuilds from its result (${step} step, ${cut}${before ? `, ${before}` : ""}${queued ? `, queued ${queued}` : ""})`, async () => {
      const { requests, prompt, read, cleanup, waitForCut } = setup(step, cut, `ses_held_tool_cut_${step}_${cut}_${before}_${queued}`, before, queued)
      try {
        const first = await read()
        const calls = hostCalls(first)
        expect(calls).toHaveLength(1)
        expect(calls[0]!.toolName).toBe(step === "open" ? "read" : "bash")
        expect(first.some(part => part.type === "finish" && part.finishReason.unified === "tool-calls")).toBe(true)
        expect(first.some(part => part.type === "error")).toBe(false)
        // Nothing reopens while the host is still running the call.
        await waitForCut()
        expect(requests).toHaveLength(1)
        pushResult(prompt, calls[0]!, { type: "text", value: "ledger line written" })
        const second = await read()
        expect(hostCalls(second)).toHaveLength(0)
        expect(second.some(part => part.type === "finish" && part.finishReason.unified === "stop")).toBe(true)
        expect(requests).toHaveLength(2)
        expect(requests[1]!.action.resume_action).toBeUndefined()
        expect(requests[1]!.conversation_id).not.toBe(requests[0]!.conversation_id)
        const text = seedText(requests[1]!.action.user_message_action)
        expect(text.match(/ledger line written/g)).toHaveLength(1)
        expect(text.match(/Running it now\./g)).toHaveLength(1)
      } finally {
        await cleanup()
      }
    }, 30_000)
  }

  for (const [step, cut, before, queued] of [
    ["held", "reset", "unknown-frame", undefined], ["held", "reset", "cursor-run-call", undefined],
    ["open", "reply-write", "cursor-run-call", undefined], ["held", "final", undefined, undefined],
    ["open", "final", undefined, undefined], ["held", "invalid-argument", undefined, undefined],
    ["held", "clean-close", undefined, "cursor-run-call"], ["held", "clean-close", undefined, "appended-user"],
    ["held", "clean-close", undefined, "unknown-frame"], ["held", "clean-close", undefined, "catalog-started"],
    ["held", "clean-close", undefined, "catalog-invalid"], ["held", "final", undefined, "appended-user"],
    ["held", "kv-final", undefined, undefined], ["open", "kv-final", undefined, undefined], ["held", "none", undefined, undefined],
    ["held", "null-error", undefined, undefined], ["open", "null-error", undefined, undefined],
    ["held", "reset", "provider-exec", undefined], ["ordered", "reset", "provider-exec", undefined],
    ["held", "reset", "handshake-without-write", undefined], ["held", "clean-close", undefined, "host-exec-abort"],
  ] as const) {
    it(`ends the turn once the running call's result is in when the Run cannot be rebuilt (${step} step, ${cut}${before ? `, ${before}` : ""}${queued ? `, queued ${queued}` : ""})`, async () => {
      const { requests, prompt, read, cleanup, waitForCut } = setup(step, cut, `ses_held_tool_refuse_${step}_${cut}_${before}_${queued}`, before, queued)
      try {
        const calls = hostCalls(await read())
        expect(calls).toHaveLength(1)
        await waitForCut()
        pushResult(prompt, calls[0]!, { type: "text", value: "ledger line written" })
        const error = await read().catch((caught: unknown) => caught)
        if (cut === "invalid-argument" || cut === "null-error") {
          // The host would send the turn again on an error that doesn't say whether it is final.
          expect(error).toMatchObject({ statusCode: 400, isRetryable: false })
          expect((error as APICallError).cause).toBeInstanceOf(CursorServerError)
          expect((error as Error).message)
            .toBe(`Cursor API error (code=${cut === "null-error" ? "unknown" : "invalid_argument"})`)
        } else {
          expect(APICallError.isInstance(error)).toBe(true)
          expect(error).toMatchObject({ isRetryable: false, responseHeaders: { "x-should-retry": "false" } })
        }
        // Cursor's own final error wins over the provider's refusal.
        if (cut === "final" || cut === "kv-final") {
          expect(error).toMatchObject({ statusCode: 403 })
          expect((error as APICallError).message).toContain("permission_denied")
        }
        else if (cut !== "invalid-argument" && cut !== "null-error") expect((error as APICallError).message).toContain("continue")
        const why = { "provider-exec": "provider-answered-exec id=90", "handshake-without-write": "provider-answered-exec id=90" }
        if (before && before in why) expect((error as APICallError).message).toContain(why[before as keyof typeof why])
        expect(requests).toHaveLength(1)
      } finally {
        await cleanup()
      }
    }, 30_000)
  }

  // Fork: a limit verdict tells how the account stood when the Run closed; the host's result can come back hours later.
  for (const [cut, queued, age, outcome] of [
    ["limit", undefined, 0, "verdict"], ["limit", undefined, 59_000, "verdict"], ["limit", undefined, 61_000, "rebuild"],
    ["limit", undefined, 120_000, "rebuild"], ["final", undefined, 120_000, "verdict"],
    ["limit", "appended-user", 120_000, "continue"],
    ["openai-limit", undefined, 0, "verdict"], ["openai-limit", undefined, 120_000, "rebuild"],
    ["vision-limit", undefined, 120_000, "rebuild"], ["free", undefined, 0, "verdict"], ["free", undefined, 120_000, "rebuild"],
  ] as const) {
    it(`${outcome === "rebuild" ? "asks Cursor again past" : "keeps"} a lost Run's ${cut} verdict ${age / 1_000} s later${queued ? `, queued ${queued}` : ""}`, async () => {
      const { requests, prompt, read, cleanup, waitForCut } = setup("held", cut, `ses_held_tool_verdict_${cut}_${age}_${queued}`, undefined, queued)
      try {
        const calls = hostCalls(await read())
        expect(calls).toHaveLength(1)
        await waitForCut()
        setSystemTime(new Date(Date.now() + age))
        pushResult(prompt, calls[0]!, { type: "text", value: "ledger line written" })
        if (outcome === "rebuild") {
          const second = await read()
          expect(second.some(part => part.type === "finish" && part.finishReason.unified === "stop")).toBe(true)
          expect(requests).toHaveLength(2)
          expect(requests[1]!.action.resume_action).toBeUndefined()
          expect(seedText(requests[1]!.action.user_message_action).match(/ledger line written/g)).toHaveLength(1)
          return
        }
        const error = await read().catch((caught: unknown) => caught)
        expect(APICallError.isInstance(error)).toBe(true)
        expect(error).toMatchObject({ isRetryable: false, responseHeaders: { "x-should-retry": "false" } })
        if (outcome === "continue") {
          expect((error as APICallError).message).toContain("continue")
          expect((error as APICallError).message).not.toContain("on-demand")
        } else if (cut === "free") {
          expect(error).toMatchObject({ statusCode: 400 })
          expect((error as APICallError).message).toStartWith("Cursor treats this account as Free")
        } else if (cut === "limit") {
          expect(error).toMatchObject({ statusCode: 429 })
          expect((error as APICallError).message).toContain("on-demand limit by $800 per month")
        }
        expect(requests).toHaveLength(1)
      } finally {
        setSystemTime()
        await cleanup()
      }
    }, 30_000)
  }

  for (const limit of ["limit", "raised-limit"] as const) {
    it(`ends the turn after one Run on the ${limit === "limit" ? "same" : "new"} refusal the Run that asked again got`, async () => {
      const { requests, prompt, read, cleanup, waitForCut } = setup("held", "limit", `ses_held_tool_verdict_still_${limit}`,
        undefined, undefined, [limit])
      try {
        const calls = hostCalls(await read())
        await waitForCut()
        setSystemTime(new Date(Date.now() + 120_000))
        pushResult(prompt, calls[0]!, { type: "text", value: "ledger line written" })
        const error = await read().catch((caught: unknown) => caught)
        expect(APICallError.isInstance(error)).toBe(true)
        expect(error).toMatchObject({ statusCode: 429, isRetryable: false, responseHeaders: { "x-should-retry": "false" } })
        expect((error as APICallError).message).toContain(limit === "limit" ? "$800 per month" : "$900 per month")
        expect(requests).toHaveLength(2)
      } finally {
        setSystemTime()
        await cleanup()
      }
    }, 30_000)
  }

  for (const later of ["denied", "output-then-drop"] as const) {
    it(`asks Cursor again on a retry after the Run that asked again ${later === "denied" ? "ended on another error" : "dropped after output"}`, async () => {
      const { requests, prompt, read, cleanup, waitForCut } = setup("held", "limit", `ses_held_tool_verdict_then_${later}`,
        undefined, undefined, [later, "answer"])
      try {
        const calls = hostCalls(await read())
        await waitForCut()
        setSystemTime(new Date(Date.now() + 120_000))
        pushResult(prompt, calls[0]!, { type: "text", value: "ledger line written" })
        const first = await read().catch((caught: unknown) => caught)
        expect(APICallError.isInstance(first)).toBe(true)
        expect((first as APICallError).message).not.toContain("on-demand")
        if (later === "output-then-drop") expect(first).toMatchObject({ isRetryable: true })
        expect(requests).toHaveLength(2)
        setSystemTime(new Date(Date.now() + 2_000))
        const again = await read()
        expect(again.some(part => part.type === "finish" && part.finishReason.unified === "stop")).toBe(true)
        expect(requests).toHaveLength(3)
      } finally {
        setSystemTime()
        await cleanup()
      }
    }, 30_000)
  }

  it("asks Cursor again when the Run that asked again failed to open", async () => {
    const { requests, prompt, read, cleanup, waitForCut } = setup("held", "limit",
      "ses_held_tool_verdict_then_setup", undefined, undefined, ["answer"], true)
    const realFetch = globalThis.fetch
    let refusedLookups = 0
    let lookups = 0
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      if (!String(input).includes("GetServerConfig")) throw new Error(`unexpected fetch: ${String(input)}`)
      lookups++
      // Every attempt of the second Run's first lookup.
      if (requests.length === 1 && lookups > 1 && refusedLookups < 3) {
        refusedLookups++
        throw new TypeError("fetch failed", { cause: Object.assign(new Error("connect ECONNREFUSED 1.2.3.4:443"), { code: "ECONNREFUSED" }) })
      }
      return Response.json({ agentUrlConfig: { agentnUrl: ORIGIN, agentUrl: ORIGIN } })
    }) as unknown as typeof fetch
    resetAgentUrlCache()
    try {
      const calls = hostCalls(await read())
      await waitForCut()
      setSystemTime(new Date(Date.now() + 120_000))
      pushResult(prompt, calls[0]!, { type: "text", value: "ledger line written" })
      // The Run that asks again cannot look up its agent host; the provider waits for the network and opens it again.
      resetAgentUrlCache()
      const parts = await read()
      expect(refusedLookups).toBe(3)
      expect(parts.some(part => part.type === "finish" && part.finishReason.unified === "stop")).toBe(true)
      expect(requests).toHaveLength(2)
    } finally {
      globalThis.fetch = realFetch
      resetAgentUrlCache()
      setSystemTime()
      await cleanup()
    }
  }, 30_000)

  it("asks Cursor again after the host stopped the Run that asked again", async () => {
    const { requests, prompt, read, cleanup, waitForCut } = setup("held", "limit", "ses_held_tool_verdict_then_stop",
      undefined, undefined, ["hang", "answer"])
    try {
      const calls = hostCalls(await read())
      await waitForCut()
      setSystemTime(new Date(Date.now() + 120_000))
      pushResult(prompt, calls[0]!, { type: "text", value: "ledger line written" })
      const stop = new AbortController()
      const stopped = read(stop.signal).catch((caught: unknown) => caught)
      for (let i = 0; i < 500 && requests.length < 2; i++) await Bun.sleep(10)
      expect(requests).toHaveLength(2)
      stop.abort()
      expect(await stopped).toBeInstanceOf(Error)
      setSystemTime(new Date(Date.now() + 2_000))
      const again = await read()
      expect(again.some(part => part.type === "finish" && part.finishReason.unified === "stop")).toBe(true)
      expect(requests).toHaveLength(3)
    } finally {
      setSystemTime()
      await cleanup()
    }
  }, 30_000)

  // Fork: the lost held Run's check applies #174's rule to the provider's own answers.
  for (const shape of ["held-new-file-write", "prior-missing-read", "prior-new-file-edit"] as const) {
    it(`rebuilds a lost held Run past the provider's own answers (${shape})`, async () => {
      const key = `ses_held_tool_answers_${shape}`
      const root = fs.mkdtempSync(path.join(os.tmpdir(), "cursor-held-tool-answers-"))
      const target = path.join(root, "created.txt")
      const requests: RunRequest[] = []
      let cutSent!: () => void
      const cutDone = new Promise<void>((resolve) => { cutSent = resolve })
      scripted = (stream, message) => {
        const send = (value: Record<string, unknown>) => stream.write(frame(encodeMessage("AgentServerMessage", value)))
        const newFileEdit = (id: number) => {
          send({ interaction_update: { tool_call_started: { call_id: "edit", tool_call: { edit_tool_call: { args: { path: target } } } } } })
          send({ interaction_update: { tool_requests_listed: { call_count: 1 } } })
          send({ exec_server_message: { id: 60, read_args: { path: target, tool_call_id: "edit" } } })
          send({ exec_server_message: { id, write_args: { path: target, file_text: "created\n", tool_call_id: "edit" } } })
        }
        const heldStep = () => {
          if (shape === "held-new-file-write") newFileEdit(2)
          else {
            send({ interaction_update: { tool_call_started: { call_id: "first", tool_call: { shell_tool_call: { args: { command, tool_call_id: "first" } } } } } })
            send({ interaction_update: { tool_requests_listed: { call_count: 1 } } })
            send({ exec_server_message: { id: 2, shell_stream_args: { command, tool_call_id: "first" } } })
          }
          setTimeout(() => {
            stream.close(http2.constants.NGHTTP2_INTERNAL_ERROR)
            cutSent()
          }, 50)
        }
        if (message.run_request) {
          requests.push(message.run_request as RunRequest)
          if (requests.length > 1) {
            send({ interaction_update: { text_delta: { text: "Done." } } })
            send({ interaction_update: { turn_ended: {} } })
            stream.end()
            return
          }
          send({ conversation_checkpoint_update: Uint8Array.of(10, 1, 7) })
          send({ interaction_update: { text_delta: { text: "Running it now." } } })
          if (shape === "held-new-file-write") return heldStep()
          // An earlier step whose host result reaches the Run before the held step.
          if (shape === "prior-missing-read") {
            send({ exec_server_message: { id: 50, read_args: { path: path.join(root, "absent.txt"), tool_call_id: "absent" } } })
            send({ interaction_update: { tool_call_started: { call_id: "zero", tool_call: { shell_tool_call: { args: { command: "echo zero", tool_call_id: "zero" } } } } } })
            send({ interaction_update: { tool_requests_listed: { call_count: 1 } } })
            send({ exec_server_message: { id: 1, shell_stream_args: { command: "echo zero", tool_call_id: "zero" } } })
          } else newFileEdit(1)
        } else if (message.exec_client_message) {
          const reply = message.exec_client_message as { id: number; shell_stream?: { exit?: unknown }; write_result?: unknown }
          if (reply.id === 1 && (reply.shell_stream?.exit || reply.write_result)) heldStep()
        }
      }
      const connections: http2.ClientHttp2Session[] = []
      const connect = async () => {
        const current = connections.at(-1)
        if (current && !current.closed && !current.destroyed) return
        const next = http2.connect(`http://127.0.0.1:${(server.address() as net.AddressInfo).port}`)
        await new Promise<void>((resolve, reject) => {
          next.once("connect", () => resolve())
          next.once("error", reject)
        })
        connections.push(next)
        cacheHttp2SessionForTests(ORIGIN, next)
      }
      const model = createCursor({ name: "cursor", accessToken: "test-token", agentBaseURL: ORIGIN,
        workspaceRoot: root, cacheDir: root, retry: { baseDelayMs: 1, maxDelayMs: 1 } }).languageModel("composer-2.5")
      const prompt: LanguageModelV3CallOptions["prompt"] = [{ role: "user", content: [{ type: "text", text: "Run it" }] }]
      const options = { prompt, headers: { "x-opencode-session-id": key }, tools: [
        ...tools,
        { type: "function" as const, name: "write", inputSchema: { type: "object",
          properties: { filePath: { type: "string" }, content: { type: "string" } }, required: ["filePath", "content"] } },
      ] }
      const read = async () => {
        const parts: LanguageModelV3StreamPart[] = []
        await connect()
        const { stream } = await model.doStream(options)
        const reader = hostReader(stream)
        for (;;) {
          const { done, value } = await reader.read()
          if (done) return parts
          parts.push(value)
        }
      }
      try {
        const outputs = shape === "held-new-file-write" ? ["write landed"] : ["first step done", "ledger line written"]
        for (const [index, output] of outputs.entries()) {
          const calls = hostCalls(await read())
          expect(calls).toHaveLength(1)
          if (index === outputs.length - 1) {
            await cutDone
            for (let i = 0; i < 500 && sessionManager.findOpenByOpenCodeSessionId(key); i++) await Bun.sleep(10)
            expect(requests).toHaveLength(1)
          }
          pushResult(prompt, calls[0]!, { type: "text", value: output })
        }
        const rebuilt = await read()
        expect(hostCalls(rebuilt)).toHaveLength(0)
        expect(rebuilt.some(part => part.type === "finish" && part.finishReason.unified === "stop")).toBe(true)
        expect(requests).toHaveLength(2)
        expect(requests[1]!.action.resume_action).toBeUndefined()
        const text = seedText(requests[1]!.action.user_message_action)
        for (const output of outputs) expect(text.match(new RegExp(output, "g"))).toHaveLength(1)
      } finally {
        sessionManager.dispose()
        await settleRunSavesForTests()
        for (const connection of connections) connection.destroy()
        setHostCacheDirOverride(undefined)
        fs.rmSync(root, { recursive: true, force: true })
      }
    }, 30_000)
  }

  // Fork: a generated image's write names no call; the host's save of it stands for its GenerateImage call.
  for (const images of ["one", "two-open"] as const) {
    it(`${images === "one" ? "rebuilds" : "refuses"} a lost held Run of parallel Task calls after an earlier GenerateImage (${images})`, async () => {
      const key = `ses_held_tool_generated_image_${images}`
      const root = fs.mkdtempSync(path.join(os.tmpdir(), "cursor-held-tool-image-"))
      const png = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0x0d, 0x49, 0x48, 0x44, 0x52])
      const generate = (callId: string) => ({ generate_image_tool_call: { args: { description: `sprite ${callId}` } } })
      const generations = images === "one" ? ["gen"] : ["gen-1", "gen-2"]
      const reviewers = ["opus", "gpt", "grok"]
      const requests: RunRequest[] = []
      let cutSent!: () => void
      const cutDone = new Promise<void>((resolve) => { cutSent = resolve })
      scripted = (stream, message) => {
        const send = (value: Record<string, unknown>) => stream.write(frame(encodeMessage("AgentServerMessage", value)))
        if (message.run_request) {
          requests.push(message.run_request as RunRequest)
          if (requests.length > 1) {
            send({ interaction_update: { text_delta: { text: "Reviews are in." } } })
            send({ interaction_update: { turn_ended: {} } })
            stream.end()
            return
          }
          send({ conversation_checkpoint_update: Uint8Array.of(10, 1, 7) })
          for (const callId of generations) {
            send({ interaction_update: { tool_call_started: { call_id: callId, tool_call: generate(callId) } } })
          }
          send({ exec_server_message: { id: 1, write_args: { path: "/elsewhere/assets/sprite.png", file_bytes: png } } })
        } else if (message.exec_client_message) {
          const reply = message.exec_client_message as { id: number; write_result?: unknown }
          if (reply.id !== 1 || !reply.write_result) return
          for (const callId of generations) {
            send({ interaction_update: { tool_call_completed: { call_id: callId, tool_call: generate(callId) } } })
          }
          send({ interaction_update: { text_delta: { text: "Asking three reviewers." } } })
          for (const [index, agent] of reviewers.entries()) {
            const args = { description: `Review (${agent})`, prompt: `Review the sprite as ${agent}.` }
            send({ interaction_update: { tool_call_started: { call_id: agent, tool_call: { task_tool_call: { args } } } } })
            send({ interaction_update: { tool_requests_listed: { call_count: reviewers.length } } })
            send({ exec_server_message: { id: 2 + index, subagent_args: { tool_call_id: agent, prompt: args.prompt, subagent_type: agent } } })
          }
          setTimeout(() => {
            stream.close(http2.constants.NGHTTP2_INTERNAL_ERROR)
            cutSent()
          }, 50)
        }
      }
      const connections: http2.ClientHttp2Session[] = []
      const connect = async () => {
        const current = connections.at(-1)
        if (current && !current.closed && !current.destroyed) return
        const next = http2.connect(`http://127.0.0.1:${(server.address() as net.AddressInfo).port}`)
        await new Promise<void>((resolve, reject) => {
          next.once("connect", () => resolve())
          next.once("error", reject)
        })
        connections.push(next)
        cacheHttp2SessionForTests(ORIGIN, next)
      }
      setHostCacheDirOverride(root)
      const model = createCursor({ name: "cursor", accessToken: "test-token", agentBaseURL: ORIGIN,
        workspaceRoot: root, cacheDir: root, retry: { baseDelayMs: 1, maxDelayMs: 1 } }).languageModel("composer-2.5")
      const prompt: LanguageModelV3CallOptions["prompt"] = [{ role: "user", content: [{ type: "text", text: "Draw it, then get it reviewed" }] }]
      const options = { prompt, headers: { "x-opencode-session-id": key }, tools: [
        { type: "function" as const, name: "cursor_image_save", inputSchema: { type: "object", properties: { image_id: { type: "string" } } } },
        { type: "function" as const, name: "subagent", inputSchema: { type: "object",
          properties: { description: { type: "string" }, prompt: { type: "string" }, agent: { type: "string" } } } },
      ] }
      const read = async () => {
        const parts: LanguageModelV3StreamPart[] = []
        await connect()
        const { stream } = await model.doStream(options)
        const reader = hostReader(stream)
        for (;;) {
          const { done, value } = await reader.read()
          if (done) return parts
          parts.push(value)
        }
      }
      const pushResults = (calls: Extract<LanguageModelV3StreamPart, { type: "tool-call" }>[], output: (index: number) => string) => {
        prompt.push({ role: "assistant", content: calls.map((call) =>
          ({ type: "tool-call" as const, toolCallId: call.toolCallId, toolName: call.toolName, input: JSON.parse(call.input) })) })
        prompt.push({ role: "tool", content: calls.map((call, index) => ({ type: "tool-result" as const, toolCallId: call.toolCallId,
          toolName: call.toolName, output: { type: "text" as const, value: output(index) } })) })
      }
      try {
        const save = hostCalls(await read())
        expect(save.map((call) => call.toolName)).toEqual(["cursor_image_save"])
        pushResults(save, () => "Saved the image to assets/sprite.png")
        const tasks = hostCalls(await read())
        expect(tasks.map((call) => call.toolName)).toEqual(["subagent", "subagent", "subagent"])
        await cutDone
        for (let i = 0; i < 500 && sessionManager.findOpenByOpenCodeSessionId(key); i++) await Bun.sleep(10)
        expect(requests).toHaveLength(1)
        pushResults(tasks, (index) => `<subagent state="completed">${reviewers[index]} approves</subagent>`)
        if (images === "two-open") {
          // Neither GenerateImage call can be told to be the one the write served: each stays Cursor's own.
          const error = await read().catch((caught: unknown) => caught)
          expect(APICallError.isInstance(error)).toBe(true)
          expect((error as APICallError).message).toContain("after a call Cursor ran itself")
          expect(requests).toHaveLength(1)
          return
        }
        const rebuilt = await read()
        expect(hostCalls(rebuilt)).toHaveLength(0)
        expect(rebuilt.some(part => part.type === "finish" && part.finishReason.unified === "stop")).toBe(true)
        expect(requests).toHaveLength(2)
        expect(requests[1]!.action.resume_action).toBeUndefined()
        const text = seedText(requests[1]!.action.user_message_action)
        expect(text.match(/Saved the image to assets\/sprite\.png/g)).toHaveLength(1)
        for (const agent of reviewers) expect(text.match(new RegExp(`${agent} approves`, "g"))).toHaveLength(1)
      } finally {
        sessionManager.dispose()
        await settleRunSavesForTests()
        for (const connection of connections) connection.destroy()
        setHostCacheDirOverride(undefined)
        fs.rmSync(root, { recursive: true, force: true })
      }
    }, 30_000)
  }

  // Fork: an AwaitShell Cursor ran on a background shell has no side effect, whether or not a poll named its call.
  // A wait that saw its shell finish (`await-finished`) returned an exit code history lacks, unless a poll named it,
  // and one woken early (`await-woken`) a reason history lacks. A plain sleep naming no shell (`await-sleep`) has no side
  // effect either, but one that ended before its limit (`await-sleep-short`) may have been woken by something history lacks.
  for (const earlier of [
    "await-unnamed-polls", "await-no-polls", "await-named-polls", "web-fetch", "await-finished", "await-woken",
    "await-sleep", "await-sleep-short",
  ] as const) {
    const rebuilds = !["web-fetch", "await-finished", "await-woken", "await-sleep-short"].includes(earlier)
    it(`${rebuilds ? "rebuilds" : "refuses"} a lost held Run of parallel Task calls after an earlier Cursor-run call (${earlier})`, async () => {
      const key = `ses_held_tool_await_${earlier}`
      const root = fs.mkdtempSync(path.join(os.tmpdir(), "cursor-held-tool-await-"))
      const reviewers = ["opus", "gpt", "grok"]
      const shell = "make assets > build.log 2>&1"
      const notice = `<background-result kind="shell" id="545432" state="completed" command="${shell}">\nbuild finished\n</background-result>`
      const requests: RunRequest[] = []
      const injections: string[] = []
      let cutSent!: () => void
      const cutDone = new Promise<void>((resolve) => { cutSent = resolve })
      scripted = (stream, message) => {
        const send = (value: Record<string, unknown>) => stream.write(frame(encodeMessage("AgentServerMessage", value)))
        const call = (id: number, callId: string, variant: Record<string, unknown>) => {
          const [kind, args] = Object.entries(variant)[0]!
          const display = kind === "read_args" ? { read_tool_call: { args } }
            : kind === "subagent_args" ? { task_tool_call: { args: { description: callId, prompt: (args as { prompt: string }).prompt } } }
            : { shell_tool_call: { args } }
          send({ interaction_update: { tool_call_started: { call_id: callId, tool_call: display } } })
          send({ exec_server_message: { id, [kind]: { ...args as object, tool_call_id: callId } } })
        }
        if (message.run_request) {
          requests.push(message.run_request as RunRequest)
          if (requests.length > 1) {
            send({ interaction_update: { text_delta: { text: "Reviews are in." } } })
            send({ interaction_update: { turn_ended: {} } })
            stream.end()
            return
          }
          send({ conversation_checkpoint_update: Uint8Array.of(10, 1, 7) })
          call(1, "build", { shell_stream_args: { command: `${shell} &` } })
          return
        }
        const injection = (message.conversation_action as { inject_context_action?: {
          injection_id: string; user_context: { user_message: { text: string; message_id: string } } } } | undefined)?.inject_context_action
        if (injection) {
          const { text, message_id } = injection.user_context.user_message
          injections.push(text)
          send({ interaction_update: { context_injection_state: { injection_id: injection.injection_id, state: { delivered: {} } } } })
          send({ interaction_update: { user_message_appended: { user_message: { text, message_id } } } })
          // The note follows the check's result; Cursor's next step comes after its echo.
          call(3, "log", { read_args: { path: "build.log" } })
          return
        }
        const reply = message.exec_client_message as { id: number; shell_stream?: { exit?: unknown }; read_result?: unknown } | undefined
        if (!reply || !(reply.shell_stream?.exit || reply.read_result)) return
        if (reply.id === 1) {
          if (earlier === "web-fetch") {
            const fetch = { web_fetch_tool_call: { args: { url: "https://example.com/status" } } }
            send({ interaction_update: { tool_call_started: { call_id: "fetch", tool_call: fetch } } })
            send({ interaction_update: { tool_call_completed: { call_id: "fetch", tool_call: fetch } } })
          } else if (earlier === "await-sleep" || earlier === "await-sleep-short") {
            // A sleep reads no terminal record: args { block_until_ms #2 }, result success #4 { complete #1 { runtime_ms #2 } }.
            const bytes = (fn: number, value: number[]) => [...varint((fn << 3) | 2), ...varint(value.length), ...value]
            const number = (fn: number, value: number) => [...varint(fn << 3), ...varint(value)]
            const args = bytes(1, number(2, 30_000))
            send({ interaction_update: { tool_call_started: { call_id: "wait",
              tool_call: { await_tool_call: { args: { block_until_ms: 30_000 } } } } } })
            const result = bytes(2, bytes(4, bytes(1, number(2, earlier === "await-sleep" ? 30_000 : 12_000))))
            const completed = bytes(3, [...bytes(1, [...Buffer.from("wait")]), ...bytes(2, bytes(42, [...args, ...result]))])
            stream.write(frame(Uint8Array.from(bytes(1, completed))))
          } else {
            // Cursor waits on the background shell itself, polling its terminal record, and its wait times out.
            const wait = { await_tool_call: { args: { task_id: "545432", block_until_ms: 1_800_000 } } }
            send({ interaction_update: { tool_call_started: { call_id: "wait", tool_call: wait } } })
            if (earlier !== "await-no-polls") {
              const env = sessionManager.findOpenByOpenCodeSessionId(key)!.requestContext.env as { project_folder: string }
              const record = path.join(env.project_folder, "terminals", "545432.txt")
              fs.mkdirSync(path.dirname(record), { recursive: true })
              fs.writeFileSync(record, "running\n")
              for (const poll of [100, 101, 102]) {
                send({ exec_server_message: { id: poll, read_args: { path: record,
                  ...earlier === "await-named-polls" ? { tool_call_id: "wait" } : {} } } })
              }
            }
            // The schema lacks AwaitToolCall.result #2: AwaitResult success #4 { still_running #2 / complete #1 { task_id #1,
            // runtime_ms #2, output_file_path #3, output_length #4, then wake_reason #7 or exit_code #7 } }.
            const bytes = (fn: number, value: number[]) => [...varint((fn << 3) | 2), ...varint(value.length), ...value]
            const text = (fn: number, value: string) => bytes(fn, [...Buffer.from(value)])
            const number = (fn: number, value: number) => [...varint(fn << 3), ...varint(value)]
            const task = [...text(1, "545432"), ...number(2, 1_800_000), ...text(3, "terminals/545432.txt"), ...number(4, 812),
              ...earlier === "await-finished" ? number(7, 0) : earlier === "await-woken" ? text(7, "regex_match") : []]
            const result = bytes(2, bytes(4, bytes(earlier === "await-finished" ? 1 : 2, task)))
            const args = bytes(1, [...text(1, "545432"), ...number(2, 1_800_000)])
            const completed = bytes(3, [...text(1, "wait"), ...bytes(2, bytes(42, [...args, ...result]))])
            stream.write(frame(Uint8Array.from(bytes(1, completed))))
          }
          call(2, "check", { shell_stream_args: { command: "tail -1 build.log" } })
        } else if (reply.id === 3) {
          send({ interaction_update: { text_delta: { text: "Asking three reviewers." } } })
          send({ interaction_update: { tool_requests_listed: { call_count: reviewers.length } } })
          for (const [index, agent] of reviewers.entries()) {
            call(4 + index, agent, { subagent_args: { prompt: `Review the build as ${agent}.`, subagent_type: agent } })
          }
          setTimeout(() => {
            stream.close(http2.constants.NGHTTP2_INTERNAL_ERROR)
            cutSent()
          }, 50)
        }
      }
      const connections: http2.ClientHttp2Session[] = []
      const connect = async () => {
        const current = connections.at(-1)
        if (current && !current.closed && !current.destroyed) return
        const next = http2.connect(`http://127.0.0.1:${(server.address() as net.AddressInfo).port}`)
        await new Promise<void>((resolve, reject) => {
          next.once("connect", () => resolve())
          next.once("error", reject)
        })
        connections.push(next)
        cacheHttp2SessionForTests(ORIGIN, next)
      }
      fs.writeFileSync(path.join(root, "build.log"), "done\n")
      const model = createCursor({ name: "cursor", accessToken: "test-token", agentBaseURL: ORIGIN,
        workspaceRoot: root, cacheDir: root, retry: { baseDelayMs: 1, maxDelayMs: 1 } }).languageModel("composer-2.5")
      const prompt: LanguageModelV3CallOptions["prompt"] = [{ role: "user", content: [{ type: "text", text: "Build the assets, then get them reviewed" }] }]
      const options = { prompt, headers: { "x-opencode-session-id": key }, tools: [
        ...tools,
        { type: "function" as const, name: "subagent", inputSchema: { type: "object",
          properties: { description: { type: "string" }, prompt: { type: "string" }, agent: { type: "string" } } } },
      ] }
      const read = async () => {
        const parts: LanguageModelV3StreamPart[] = []
        await connect()
        const { stream } = await model.doStream(options)
        const reader = hostReader(stream)
        for (;;) {
          const { done, value } = await reader.read()
          if (done) return parts
          parts.push(value)
        }
      }
      const pushResults = (calls: Extract<LanguageModelV3StreamPart, { type: "tool-call" }>[], output: (index: number) => string) => {
        prompt.push({ role: "assistant", content: calls.map((call) =>
          ({ type: "tool-call" as const, toolCallId: call.toolCallId, toolName: call.toolName, input: JSON.parse(call.input) })) })
        prompt.push({ role: "tool", content: calls.map((call, index) => ({ type: "tool-result" as const, toolCallId: call.toolCallId,
          toolName: call.toolName, output: { type: "text" as const, value: output(index) } })) })
      }
      try {
        for (const [tool, output] of [["bash", "Started in the background (shell 545432, pid 1693562)"],
          ["bash", "done"], ["read", "done"]] as const) {
          const calls = hostCalls(await read())
          expect(calls.map((call) => call.toolName)).toEqual([tool])
          pushResults(calls, () => output)
          // OpenCode's note that the background shell finished, delivered into the Run as a host note.
          if (output === "done" && tool === "bash") prompt.push({ role: "user", content: [{ type: "text", text: notice }] })
        }
        const tasks = hostCalls(await read())
        expect(tasks.map((call) => call.toolName)).toEqual(["subagent", "subagent", "subagent"])
        expect(injections).toEqual([notice])
        await cutDone
        for (let i = 0; i < 500 && sessionManager.findOpenByOpenCodeSessionId(key); i++) await Bun.sleep(10)
        expect(requests).toHaveLength(1)
        pushResults(tasks, (index) => `<subagent state="completed">${reviewers[index]} approves</subagent>`)
        if (!rebuilds) {
          const error = await read().catch((caught: unknown) => caught)
          expect(APICallError.isInstance(error)).toBe(true)
          expect((error as APICallError).message).toContain("after a call Cursor ran itself")
          expect(requests).toHaveLength(1)
          return
        }
        const rebuilt = await read()
        expect(hostCalls(rebuilt)).toHaveLength(0)
        expect(rebuilt.some(part => part.type === "finish" && part.finishReason.unified === "stop")).toBe(true)
        expect(requests).toHaveLength(2)
        expect(requests[1]!.action.resume_action).toBeUndefined()
        const text = seedText(requests[1]!.action.user_message_action)
        expect(text.match(/build finished/g)).toHaveLength(1)
        for (const agent of reviewers) expect(text.match(new RegExp(`${agent} approves`, "g"))).toHaveLength(1)
      } finally {
        sessionManager.dispose()
        await settleRunSavesForTests()
        for (const connection of connections) connection.destroy()
        setHostCacheDirOverride(undefined)
        fs.rmSync(root, { recursive: true, force: true })
      }
    }, 30_000)
  }

  for (const cut of ["final", "none", "reset"] as const) {
    it(`reads a lost Run's verdict before the unfinished plan notice (${cut})`, async () => {
      const key = `ses_held_tool_plan_${cut}`
      const { requests, prompt, read, cleanup, waitForCut } = setup("held", cut, key)
      const note = "<system-update>Use bazel for builds.</system-update>"
      restorePersistedHostNotes(key, encodePersistedHostNotes([note]))
      try {
        const calls = hostCalls(await read())
        expect(requests[0]!.action.user_message_action!.user_message.text).toContain("Use bazel for builds.")
        expect(releaseHostNoteInjectionsForTests(key).undelivered).toEqual([])
        expect(calls).toHaveLength(1)
        expect(recordPlanOperation(key, {
          interactionId: 42, hostCallId: calls[0]!.toolCallId, planPath: "/workspace/plan.md",
          planUri: "file:///workspace/plan.md", markdown: "# Plan\n", phase: "write", bridgeKind: "approve",
          afterWrite: "review", reviewToolName: "question",
        }).ok).toBe(true)
        await waitForCut()
        pushResult(prompt, calls[0]!, { type: "text", value: "ledger line written" })
        const result = await read().catch((caught: unknown) => caught)
        if (cut === "final") {
          expect(APICallError.isInstance(result)).toBe(true)
          expect((result as APICallError).message).not.toContain("Plan saving or review was interrupted")
        } else if (cut === "none") {
          expect(APICallError.isInstance(result)).toBe(true)
          expect((result as APICallError).message).toContain("may already hold")
        } else {
          const parts = result as LanguageModelV3StreamPart[]
          expect(parts.flatMap(part => part.type === "text-delta" ? [part.delta] : []).join(""))
            .toContain("Plan saving or review was interrupted")
          // The lost Run's checkpoint after the request holds the note, and the next turn continues on it.
          expect(releaseHostNoteInjectionsForTests(key).undelivered).toEqual([])
        }
        expect(requests).toHaveLength(1)
      } finally {
        resetPlanOperationsForTests()
        await cleanup()
      }
    }, 30_000)
  }

  for (const step of ["held", "open"] as const) {
    it(`opens no Run when the user stops while the host still runs the call (${step} step)`, async () => {
      const key = `ses_held_tool_cut_stop_${step}`
      const { requests, prompt, read, cleanup } = setup(step, "reset", key)
      try {
        const calls = hostCalls(await read())
        expect(calls).toHaveLength(1)
        await Bun.sleep(100)
        await notifyHostInterrupt(key, "user", Date.now())
        // The stopped step's late result arrives on an aborted call.
        pushResult(prompt, calls[0]!, { type: "error-text", value: "Tool execution aborted" })
        const stopped = await read(AbortSignal.abort()).then(() => undefined, (error: unknown) => error)
        expect(stopped).toBeInstanceOf(Error)
        await Bun.sleep(100)
        expect(requests).toHaveLength(1)
      } finally {
        await cleanup()
      }
    }, 30_000)
  }
})

describe("a Run lost while the host ran its call", () => {
  type Request = { conversation_id: string; conversation_state?: Uint8Array
    action: { resume_action?: unknown; summarize_action?: unknown; user_message_action?: { user_message: { text: string } } } }
  type Prompt = LanguageModelV3CallOptions["prompt"]
  const user = (value: string) => ({ role: "user" as const, content: [{ type: "text" as const, text: value }] })
  const assistant = (value: string) => ({ role: "assistant" as const, content: [{ type: "text" as const, text: value }] })
  const read = async (model: LanguageModelV3, options: LanguageModelV3CallOptions) => {
    const parts: LanguageModelV3StreamPart[] = []
    const reader = hostReader((await model.doStream(options)).stream)
    for (;;) {
      const { done, value } = await reader.read()
      if (done) return parts
      parts.push(value)
    }
  }
  const append = (prompt: Prompt, parts: LanguageModelV3StreamPart[], output: string, outcome: "finished" | "interrupted" = "finished") => {
    const call = parts.find((part) => part.type === "tool-call")
    if (!call || call.type !== "tool-call") throw new Error("Expected a host tool call")
    const { toolCallId, toolName } = call
    prompt.push({ role: "assistant", content: [{ type: "tool-call", toolCallId, toolName, input: JSON.parse(call.input) }] })
    prompt.push({ role: "tool", content: [outcome === "finished"
      ? { type: "tool-result", toolCallId, toolName, output: { type: "text", value: output } }
      : { type: "tool-result", toolCallId, toolName, output: { type: "error-text", value: output },
          // What the 2.x plugin attaches to a call the host stopped.
          providerOptions: { cursor: { [TOOL_RESULT_STATUS_KEY]: { callID: toolCallId, status: "error", failure: { type: "aborted", text: output } } } } }] })
  }
  const checkpointOf = (run: number) => Uint8Array.of(0x2a, 5, 8, 42, 16, 0x80, run)

  /**
   * Run 1 checkpoints its first command's result and asks for a second one; `lose` then drops it
   * while the host still runs that command. Later Runs answer and end their turn unless `later` takes them.
   */
  const withLostRun = async (
    test: (run: {
      model: LanguageModelV3; options: LanguageModelV3CallOptions; prompt: Prompt; requests: Request[]; key: string
      second: LanguageModelV3StreamPart[]; lose: (how?: "error" | "eof") => Promise<void>
    }) => Promise<void>,
    later?: (request: number, stream: http2.ServerHttp2Stream, send: (value: Record<string, unknown>) => void) => boolean,
  ) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "cursor-lost-run-"))
    const key = "ses_lost_run"
    const requests: Request[] = []
    // Its own connection: one of the losses below is a dropped connection.
    const { port } = server.address() as net.AddressInfo
    const connect = () => {
      const connection = http2.connect(`http://127.0.0.1:${port}`)
      connection.on("error", () => {})
      cacheHttp2SessionForTests(ORIGIN, connection)
      return connection
    }
    let connection = connect()
    let first!: http2.ServerHttp2Stream
    let asked = false
    scripted = (stream, message) => {
      const send = (value: Record<string, unknown>) => { stream.write(frame(encodeMessage("AgentServerMessage", value))) }
      if (message.run_request) {
        requests.push(message.run_request as Request)
        const { action } = message.run_request as Request
        if (requests.length === 1) {
          first = stream
          send({ exec_server_message: { id: 1, shell_args: { command: "echo first", tool_call_id: "first" } } })
          return
        }
        if (later?.(requests.length, stream, send)) return
        if (action.summarize_action) send({ interaction_update: { summary: { summary: "CURSOR_SUMMARY" } } })
        send({ conversation_checkpoint_update: checkpointOf(requests.length) })
        send({ interaction_update: { text_delta: { text: "Cursor answer" } } })
        send({ interaction_update: { turn_ended: {} } })
        stream.end()
        return
      }
      if (stream !== first || !(message.exec_client_message as { shell_result?: unknown } | undefined)?.shell_result) return
      if (asked) {
        // The second result reached the Run it belongs to.
        send({ interaction_update: { tool_call_completed: { call_id: "second" } } })
        send({ conversation_checkpoint_update: checkpointOf(9) })
        send({ interaction_update: { text_delta: { text: "Cursor answer" } } })
        send({ interaction_update: { turn_ended: {} } })
        stream.end()
      } else {
        asked = true
        send({ interaction_update: { tool_call_completed: { call_id: "first" } } })
        send({ conversation_checkpoint_update: checkpointOf(1) })
        send({ exec_server_message: { id: 2, shell_args: { command: "echo second", tool_call_id: "second" } } })
      }
    }
    try {
      const model = createCursor({ name: "cursor", accessToken: "example-token", agentBaseURL: ORIGIN, cacheDir: root,
        workspaceRoot: root, retry: { maxAttempts: 2, baseDelayMs: 1, maxDelayMs: 1 } }).languageModel("composer-2.5")
      const prompt: Prompt = [user("Run both commands")]
      const options: LanguageModelV3CallOptions = { prompt, headers: { "x-opencode-session-id": key },
        tools: [{ type: "function", name: "bash", inputSchema: { type: "object", properties: { command: { type: "string" } } } }] }
      append(prompt, await read(model, options), "first completed")
      const second = await read(model, options)
      const lose = async (how: "error" | "eof" = "eof") => {
        const held = sessionManager.findOpenByOpenCodeSessionId(key)!
        expect(held.pending.size).toBe(1)
        if (how === "error") {
          connection.destroy()
          connection = connect()
        } else first.end()
        await waitUntil(() => held.closed)
        expect(sessionManager.classify(held.sessionId, 2)).toEqual({ kind: "terminal", reason: how === "error" ? "remote-error" : "remote-clean-close" })
      }
      await test({ model, options, prompt, requests, key, second, lose })
    } finally {
      sessionManager.dispose()
      await settleRunSavesForTests()
      connection.destroy()
      setHostCacheDirOverride(undefined)
      fs.rmSync(root, { recursive: true, force: true })
    }
  }

  const expectRebuilt = (request: Request | undefined, previous: Request) => {
    expect(request!.conversation_id).not.toBe(previous.conversation_id)
    expect(request!.conversation_state?.length ?? 0).toBe(0)
    const seed = seedText(request!.action.user_message_action)
    expect(seed.match(/first completed/g)).toHaveLength(1)
    expect(seed.match(/second completed/g)).toHaveLength(1)
    return seed
  }
  const expectWarm = (request: Request | undefined, previous: Request, checkpoint: Uint8Array) => {
    expect(request!.conversation_id).toBe(previous.conversation_id)
    expect(request!.conversation_state).toEqual(checkpoint)
  }

  for (const how of ["error", "eof"] as const) {
    it(`rebuilds the next prompt once with the result that finished after the Run was lost (${how})`, () =>
      withLostRun(async ({ model, options, prompt, requests, second, lose }) => {
        await lose(how)
        append(prompt, second, "second completed")
        prompt.push(user("What did they print?"))
        await read(model, options)
        expect(requests).toHaveLength(2)
        expect(expectRebuilt(requests[1], requests[0]!)).toContain("What did they print?")

        prompt.push(assistant("Cursor answer"), user("And now?"))
        await read(model, options)
        expect(requests).toHaveLength(3)
        expectWarm(requests[2], requests[1]!, checkpointOf(2))
      }))
  }

  for (const when of ["after the result", "while the tool runs", "while the tool runs and the reply drains"] as const) {
    it(`shows a refusal hidden behind a failed reply ${when}, and gives the next message the finished result`, async () => {
      await withTempHostCache(async (root) => {
        const key = `ses_hidden_refusal_${when}`
        const requests: Request[] = []
        let first!: http2.ServerHttp2Stream
        const refuse = () => {
          first.write(frame(encodeMessage("AgentServerMessage", {
            kv_server_message: { id: 1, set_blob_args: { blob_id: Uint8Array.of(1, 2, 3), blob_data: Uint8Array.of(4) } } })))
          const end = frame(Buffer.from(JSON.stringify({ error: FREE_ACCOUNT_ERROR })), 2)
          // The drain can fail before the stream reports its end.
          if (when === "while the tool runs and the reply drains") first.write(end)
          else first.end(end)
        }
        scripted = (stream, message) => {
          const send = (value: Record<string, unknown>) => stream.write(frame(encodeMessage("AgentServerMessage", value)))
          if ((message.exec_client_message as { shell_result?: unknown } | undefined)?.shell_result) return refuse()
          if (!message.run_request) return
          requests.push(message.run_request as Request)
          if (requests.length === 1) {
            first = stream
            send({ conversation_checkpoint_update: checkpointOf(1) })
            send({ exec_server_message: { id: 1, shell_args: { command: "echo first", tool_call_id: "first" } } })
            return
          }
          send({ interaction_update: { text_delta: { text: "Cursor answer" } } })
          send({ interaction_update: { turn_ended: {} } })
          stream.end()
        }
        cacheHttp2SessionForTests(ORIGIN, client)
        const model = createCursor({ name: "cursor", accessToken: "example-token", agentBaseURL: ORIGIN, cacheDir: root,
          workspaceRoot: root, retry: { baseDelayMs: 1, maxDelayMs: 1 } }).languageModel("composer-2.5")
        const prompt: Prompt = [user("Run the command")]
        const options: LanguageModelV3CallOptions = { prompt, headers: { "x-opencode-session-id": key },
          tools: [{ type: "function", name: "bash", inputSchema: { type: "object", properties: { command: { type: "string" } } } }] }
        const parts = await read(model, options)
        const held = sessionManager.findOpenByOpenCodeSessionId(key)!
        const transport = held.stream
        const write = transport.write.bind(transport)
        transport.waitForDrain = async () => {
          await Bun.sleep(20)
          throw new Error("stream reset while draining")
        }
        transport.write = (bytes) => decodeMessage<{ kv_client_message?: unknown }>("AgentClientMessage", bytes).kv_client_message
          ? when === "while the tool runs and the reply drains" ? false : (async () => {
            while (!transport.isClosed()) await Bun.sleep(1)
            return await write(bytes) !== false
          })()
          : write(bytes)
        if (when !== "after the result") {
          refuse()
          await waitUntil(() => held.closed)
        }
        append(prompt, parts, "first completed")
        const error = await read(model, options).catch((caught: unknown) => caught)
        expect(APICallError.isInstance(error)).toBe(true)
        expect(error).toMatchObject({ statusCode: 400, isRetryable: false, responseHeaders: { "x-should-retry": "false" } })
        expect((error as Error).message).toStartWith("Cursor treats this account as Free")
        expect(requests).toHaveLength(1)

        prompt.push(user("Is it back?"))
        await read(model, options)
        expect(requests).toHaveLength(2)
        expect(requests[1]!.conversation_state?.length ?? 0).toBe(0)
        const seed = seedText(requests[1]!.action.user_message_action)
        expect(seed.match(/first completed/g)).toHaveLength(1)
        expect(seed).toContain("Is it back?")
        await settleRunSavesForTests()
      })
    }, 30_000)
  }

  for (const [what, refusal] of [
    ["a plain cut", undefined], ["a rejected login", { code: "unauthenticated" }],
  ] as const) {
    it(`rebuilds the step after ${what} behind a reply that failed while draining`, async () => {
      await withTempHostCache(async (root) => {
        const key = `ses_drained_reply_${what}`
        const requests: Request[] = []
        let first!: http2.ServerHttp2Stream
        const refuse = () => {
          first.write(frame(encodeMessage("AgentServerMessage", {
            kv_server_message: { id: 1, set_blob_args: { blob_id: Uint8Array.of(1, 2, 3), blob_data: Uint8Array.of(4) } } })))
          if (refusal) first.write(frame(Buffer.from(JSON.stringify({ error: refusal })), 2))
        }
        scripted = (stream, message) => {
          const send = (value: Record<string, unknown>) => stream.write(frame(encodeMessage("AgentServerMessage", value)))
          if (!message.run_request) return
          requests.push(message.run_request as Request)
          if (requests.length === 1) {
            first = stream
            send({ conversation_checkpoint_update: checkpointOf(1) })
            send({ exec_server_message: { id: 1, shell_args: { command: "echo first", tool_call_id: "first" } } })
            return
          }
          send({ interaction_update: { text_delta: { text: "Cursor answer" } } })
          send({ interaction_update: { turn_ended: {} } })
          stream.end()
        }
        cacheHttp2SessionForTests(ORIGIN, client)
        const model = createCursor({ name: "cursor", accessToken: "example-token", agentBaseURL: ORIGIN, cacheDir: root,
          workspaceRoot: root, retry: { baseDelayMs: 1, maxDelayMs: 1 } }).languageModel("composer-2.5")
        const prompt: Prompt = [user("Run the command")]
        const options: LanguageModelV3CallOptions = { prompt, headers: { "x-opencode-session-id": key },
          tools: [{ type: "function", name: "bash", inputSchema: { type: "object", properties: { command: { type: "string" } } } }] }
        const parts = await read(model, options)
        const held = sessionManager.findOpenByOpenCodeSessionId(key)!
        const transport = held.stream
        const write = transport.write.bind(transport)
        transport.waitForDrain = async () => {
          await Bun.sleep(20)
          throw new Error("stream reset while draining")
        }
        transport.write = (bytes) => decodeMessage<{ kv_client_message?: unknown }>("AgentClientMessage", bytes).kv_client_message
          ? false : write(bytes)
        refuse()
        await waitUntil(() => held.closed)
        append(prompt, parts, "first completed")
        expect(await read(model, options)).toContainEqual(expect.objectContaining({ type: "text-delta", delta: "Cursor answer" }))
        expect(requests).toHaveLength(2)
        expect(requests[1]!.conversation_state?.length ?? 0).toBe(0)
        expect(seedText(requests[1]!.action.user_message_action).match(/first completed/g)).toHaveLength(1)
        await settleRunSavesForTests()
      })
    }, 30_000)
  }

  it("resumes the checkpoint when the host interrupted the lost call, or history has no result for it", () =>
    withLostRun(async ({ model, options, prompt, requests, second, lose }) => {
      await lose()
      const withoutResult: Prompt = [...prompt, user("Never mind")]
      append(prompt, second, "Tool execution aborted", "interrupted")
      prompt.push(user("Never mind"))
      await read(model, options)
      expectWarm(requests[1], requests[0]!, checkpointOf(1))

      await read(model, { ...options, prompt: [...withoutResult, assistant("Cursor answer"), user("Go on")] })
      expectWarm(requests[2], requests[0]!, checkpointOf(2))
    }))

  it("resumes the checkpoint when the user stopped the lost call's OpenCode 2.x shell", () =>
    withLostRun(async ({ model, options, prompt, requests, second, lose }) => {
      await lose()
      // The host reports it as an ordinary failure, not as `aborted`.
      const text = "partial\n\nCommand interrupted by the user (shell ID: sh_1)."
      append(prompt, second, text, "interrupted")
      const [result] = prompt.at(-1)!.content as unknown as [{ toolCallId: string; toolName: string; providerOptions: unknown }]
      result.toolName = "shell"
      result.providerOptions = { cursor: { [TOOL_RESULT_STATUS_KEY]: { callID: result.toolCallId, status: "error", failure: { type: "tool.execution", text } } } }
      prompt.push(user("Never mind"))
      await read(model, options)
      expectWarm(requests[1], requests[0]!, checkpointOf(1))
    }))

  it("resumes the checkpoint when OpenCode 1.x lists the lost call as interrupted", () =>
    withLostRun(async ({ model, options, prompt, requests, second, lose }) => {
      await lose()
      append(prompt, second, "Tool execution aborted")
      prompt.push(user("Never mind"))
      const call = second.find((part) => part.type === "tool-call")!
      const interrupted = (calls: string[]) => ({ ...options, providerOptions: { cursor: { [CURSOR_INTERRUPTED_CALLS_OPTION]: calls } } })
      await read(model, interrupted([(call as { toolCallId: string }).toolCallId]))
      expectWarm(requests[1], requests[0]!, checkpointOf(1))

      // Another call's interruption says nothing about this one.
      prompt.push(assistant("Cursor answer"), user("Go on"))
      await read(model, interrupted(["cursor_other_1"]))
      expect(requests[2]!.conversation_id).not.toBe(requests[1]!.conversation_id)
    }))

  it("stays warm after a turn that ended normally", () =>
    withLostRun(async ({ model, options, prompt, requests, second }) => {
      append(prompt, second, "second completed")
      await read(model, options)
      prompt.push(assistant("Cursor answer"), user("Next"))
      await read(model, options)
      expect(requests).toHaveLength(2)
      expectWarm(requests[1], requests[0]!, checkpointOf(9))
    }))

  it("keeps every result when Cursor cannot restore the checkpoint", () =>
    withLostRun(async ({ model, options, prompt, requests, second }) => {
      append(prompt, second, "second completed")
      await read(model, options)
      prompt.push(assistant("Cursor answer"), user("Next"))
      await read(model, options)
      expect(requests).toHaveLength(3)
      expectWarm(requests[1], requests[0]!, checkpointOf(9))
      expectRebuilt(requests[2], requests[1]!)
    }, (request, stream, send) => {
      if (request !== 2) return false
      stream.once("data", () => stream.end(frame(Buffer.from('{"error":{"code":"unavailable","message":"missing blob"}}'), 2)))
      send({ kv_server_message: { id: 1, get_blob_args: { blob_id: Uint8Array.from({ length: 32 }, (_, i) => 200 + (i % 50)) } } })
      return true
    }))

  it("stays warm after the same turn already took the lost call's result", () =>
    withLostRun(async ({ model, options, prompt, requests, second, lose }) => {
      await lose()
      append(prompt, second, "second completed")
      await read(model, options)
      // Every step's result, not only the lost one's.
      expectRebuilt(requests[1], requests[0]!)
      prompt.push(assistant("Cursor answer"), user("Next"))
      await read(model, options)
      expectWarm(requests[2], requests[1]!, checkpointOf(2))
    }))

  it("keeps every result when the rebuilt Run fails before it did anything", () =>
    withLostRun(async ({ model, options, prompt, requests, second, lose }) => {
      await lose()
      append(prompt, second, "second completed")
      await read(model, options)
      expect(requests).toHaveLength(3)
      expectRebuilt(requests[1], requests[0]!)
      expectRebuilt(requests[2], requests[1]!)
    }, (request, stream) => {
      if (request !== 2) return false
      stream.end(frame(Buffer.from('{"error":{"code":"unavailable"}}'), 2))
      return true
    }))

  it("leaves the rebuild to the user's turn when a title or session.generate call comes first", () =>
    withLostRun(async ({ model, options, prompt, requests, key, second, lose }) => {
      await lose()
      append(prompt, second, "second completed")
      await read(model, { ...options, tools: [], prompt: [...prompt, user("Generate a title")] })
      await read(model, { ...options, prompt: [...prompt, user("Side question")],
        providerOptions: { cursor: { [CURSOR_SESSION_GENERATE_OPTION]: true } } })
      expect(requests).toHaveLength(3)
      expect(peekConversationId(key)).toBe(requests[0]!.conversation_id)

      prompt.push(user("What did they print?"))
      await read(model, options)
      expectRebuilt(requests[3], requests[0]!)
    }))

  for (const failure of ["before a checkpoint", "after a checkpoint"] as const) {
    it(`handles a rebuilt Run that fails ${failure}`, () =>
      withLostRun(async ({ model, options, prompt, requests, second, lose }) => {
        await lose()
        append(prompt, second, "second completed")
        prompt.push(user("What did they print?"))
        await read(model, options).catch(() => {})
        expectRebuilt(requests[1], requests[0]!)

        // The host keeps what the failed Run showed.
        prompt.push(assistant("Partial answer"), user("Please answer"))
        await read(model, options)
        expect(requests).toHaveLength(3)
        // The failed rebuild never saved the results, so only host history has them.
        if (failure === "before a checkpoint") expectRebuilt(requests[2], requests[1]!)
        else expectWarm(requests[2], requests[1]!, checkpointOf(2))
      }, (request, stream, send) => {
        if (request !== 2) return false
        if (failure === "after a checkpoint") send({ conversation_checkpoint_update: checkpointOf(2) })
        send({ interaction_update: { text_delta: { text: "Partial answer" } } })
        stream.end(frame(Buffer.from('{"error":{"code":"permission_denied"}}'), 2))
        return true
      }))
  }

  it("imports host history when the session is compacted after the loss, and stays warm afterwards", () =>
    withLostRun(async ({ model, options, prompt, requests, second, lose }) => {
      await lose()
      append(prompt, second, "second completed")
      await read(model, { ...options, tools: [], prompt: [...prompt, user("Summarize the conversation")],
        providerOptions: { cursor: { [CURSOR_COMPACTION_OPTION]: true } } })
      // The import holds the lost result; the summary then runs on it.
      const seeded = expectRebuilt(requests[1], requests[0]!)
      expect(seeded).toContain("Run both commands")
      const summarized = requests.findIndex((request) => request.action.summarize_action)
      expect(summarized).toBe(2)
      expect(requests[2]!.conversation_id).toBe(requests[1]!.conversation_id)

      await read(model, { ...options, prompt: [user("What did we do so far?"), assistant("CURSOR_SUMMARY"), user("Go on")] })
      expect(requests).toHaveLength(4)
      expectWarm(requests[3], requests[1]!, checkpointOf(3))
    }))
})

describe("follow-up checkpoint arrival", () => {
  it("resumes a progress follow-up checkpoint received before reopen returns", async () => {
    const checkpoint = Uint8Array.of(10, 1, 8)
    let firstRun: http2.ServerHttp2Stream | undefined
    const requests: Record<string, unknown>[] = []
    scripted = (run, message) => {
      if (!message.run_request) return
      const request = message.run_request as Record<string, unknown>
      requests.push(request)
      const send = (message: Record<string, unknown>) => run.write(frame(encodeMessage("AgentServerMessage", message)))
      if (requests.length === 1) {
        firstRun = run
        send({ conversation_checkpoint_update: Uint8Array.of(10, 1, 7) })
        send({ interaction_update: { text_delta: { text: "Checking the workspace" } } })
      } else if (requests.length === 2) {
        send({ conversation_checkpoint_update: checkpoint })
        send({ interaction_update: { thinking_delta: { text: "Continuing the follow-up" } } })
        run.end(frame(Buffer.from('{"error":{"code":"unavailable"}}'), 2))
      } else {
        send({ interaction_update: { text_delta: { text: "Finished." } } })
        send({ interaction_update: { turn_ended: {} } })
        run.end()
      }
    }
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "cursor-followup-checkpoint-"))
    cacheHttp2SessionForTests(ORIGIN, client)
    try {
      const key = "ses_progress_early_checkpoint"
      const model = createCursor({
        name: "cursor", accessToken: "example-token", agentBaseURL: ORIGIN, cacheDir: root, workspaceRoot: root,
        retry: { maxAttempts: 2, baseDelayMs: 1, maxDelayMs: 1 },
      }).languageModel("composer-2.5")
      const { stream } = await model.doStream({
        prompt: [{ role: "user", content: [{ type: "text", text: "Check the workspace" }] }],
        tools: [{ type: "function", name: "bash", inputSchema: { type: "object", properties: { command: { type: "string" } } } }],
        headers: { "x-opencode-session-id": key },
      })
      let wrapped = false
      let arrivedBeforeReopenReturned = false
      const parts: LanguageModelV3StreamPart[] = []
      const reader = hostReader(stream)
      for (;;) {
        const { done, value: part } = await reader.read()
        if (done) break
        parts.push(part)
        if (part.type !== "text-delta" || wrapped) continue
        wrapped = true
        const session = sessionManager.findOpenByOpenCodeSessionId(key)!
        const reopen = session.reopenWithUserMessage!
        session.reopenWithUserMessage = async (text, signal) => {
          const before = lastFrameArrival()
          await reopen(text, signal)
          // Force the replacement's frames into the transport queue while the
          // caller still awaits reopen (as while draining the previous stream).
          await waitUntil(() => lastFrameArrival() > before)
          arrivedBeforeReopenReturned = true
        }
        firstRun!.write(frame(encodeMessage("AgentServerMessage", { interaction_update: { turn_ended: {} } })))
      }
      expect(arrivedBeforeReopenReturned).toBe(true)
      expect(requests).toHaveLength(3)
      expect(requests[2]).toMatchObject({ action: { resume_action: {} }, conversation_state: checkpoint,
        conversation_id: requests[0]!.conversation_id })
      expect(parts.some(part => part.type === "text-delta" && part.delta === "Finished.")).toBe(true)
    } finally {
      await settleRunSavesForTests()
      fs.rmSync(root, { recursive: true, force: true })
    }
  }, 30_000)
})

describe("Run errors as the host sees them", () => {
  for (const method of ["doStream", "doGenerate"] as const) {
    for (const failure of ["empty token", "rejected login"] as const) {
      it(`ends ${method} on a pre-stream ${failure} without opening a Run`, async () => {
        const root = fs.mkdtempSync(path.join(os.tmpdir(), "cursor-run-auth-error-"))
        let requests = 0
        const authError = new CursorAuthError("Cursor login expired; sign in again")
        try {
          const model = createCursor({
            name: "cursor",
            cacheDir: root,
            getAccessToken: async () => {
              requests++
              if (failure === "rejected login") throw authError
              return ""
            },
          }).languageModel("composer-2.5")
          let caught: unknown
          try {
            await model[method]({
              prompt: [{ role: "user", content: [{ type: "text", text: "Hello" }] }],
              headers: { "x-opencode-session-id": `ses_auth_${method}_${failure}` },
            })
          } catch (error) {
            caught = error
          }
          expect(APICallError.isInstance(caught)).toBe(true)
          expect(caught).toMatchObject({
            statusCode: 401,
            isRetryable: false,
            responseHeaders: { "x-should-retry": "false" },
          })
          expect((caught as APICallError).responseBody).toBe(
            JSON.stringify({ error: { message: (caught as APICallError).message } }),
          )
          expect((caught as APICallError).cause).toBeInstanceOf(CursorAuthError)
          if (failure === "rejected login") expect((caught as APICallError).cause).toBe(authError)
          expect(requests).toBe(1)
          expect(runs).toBe(0)
        } finally {
          await settleRunSavesForTests()
          fs.rmSync(root, { recursive: true, force: true })
        }
      })
    }
  }

  it("reports a request Cursor declared not retryable as a 400 APICallError, without a provider retry", async () => {
    trailer = {
      error: { code: "invalid_argument", message: "Error", details: [{ type: "aiserver.v1.ErrorDetails", value: POLICY_BLOCK }] },
    }
    const error = await streamError("ses_policy_block")

    expect(APICallError.isInstance(error)).toBe(true)
    expect(error).toMatchObject({ statusCode: 400, isRetryable: false })
    expect((error as Error).message).toBe("Cursor API error (code=invalid_argument): Request blocked by Anthropic " +
      "We are unable to complete this request because it was blocked under Anthropic's Usage Policy.")
    expect(runs).toBe(1)
  }, 30_000)

  it.each([
    ["with", [{ type: "aiserver.v1.ErrorDetails", value: CONTENT_REFUSAL }]],
    ["without", undefined],
  ])("reports a content refusal %s ErrorDetails as a refused request, not a login failure", async (_, details) => {
    trailer = { error: { code: "unauthenticated", message: "The provider refused to serve this request based on the content", details } }
    let renewals = 0
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "cursor-content-refusal-"))
    cacheHttp2SessionForTests(ORIGIN, client)
    try {
      const model = createCursor({
        name: "cursor", agentBaseURL: ORIGIN, cacheDir: root,
        getAccessToken: async (request) => {
          if (request?.forceRefresh) renewals++
          return "example-token"
        },
        retry: { maxAttempts: 2, baseDelayMs: 1, maxDelayMs: 1 },
      }).languageModel("composer-2.5")
      const { stream } = await model.doStream({
        prompt: [{ role: "user", content: [{ type: "text", text: "Hello" }] }],
        headers: { "x-opencode-session-id": "ses_content_refusal" },
      } as LanguageModelV3CallOptions)
      const error = await (async () => {
        for (const reader = hostReader(stream); !(await reader.read()).done;) { /* drain */ }
      })().then(() => undefined, (caught: unknown) => caught)

      expect(APICallError.isInstance(error)).toBe(true)
      expect({ status: (error as APICallError).statusCode, runs, renewals }).toEqual({ status: 400, runs: 1, renewals: 0 })
      expect(error).toMatchObject({ isRetryable: false, responseHeaders: { "x-should-retry": "false" } })
      // OpenCode 2 classifies this provider code as `provider.content-filter`.
      expect((error as APICallError).data).toEqual({ error: { code: "content_filter" } })
      expect((error as APICallError).responseBody).toBe(
        JSON.stringify({ error: { message: (error as Error).message, code: "content_filter" } }),
      )
      expect((error as Error).message).toBe("Cursor refused the request: The provider refused to serve this request based on the content")
    } finally {
      fs.rmSync(root, { recursive: true, force: true })
    }
  }, 30_000)

  // OpenCode 2.6 reads the status, `x-should-retry` and body of a mid-stream failure only from an `error` part
  // (upstream packages/core/src/aisdk.ts `failure`); a stream that rejects is an unknown failure, which it retries.
  it.each([
    ["a final verdict", { code: "invalid_argument", message: "Error", details: [{ type: "aiserver.v1.ErrorDetails", value: POLICY_BLOCK }] }, 400],
    ["a content refusal", { code: "unauthenticated", message: "The provider refused to serve this request based on the content" }, 400],
    ["a spent retry budget", { code: "unavailable" }, 400],
  ])("hands the host %s as an error part and ends the stream", async (label, error, statusCode) => {
    trailer = { error }
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "cursor-error-part-"))
    cacheHttp2SessionForTests(ORIGIN, client)
    try {
      const model = createCursor({
        name: "cursor", accessToken: "example-token", agentBaseURL: ORIGIN, cacheDir: root,
        retry: { maxAttempts: 2, baseDelayMs: 1, maxDelayMs: 1 },
      }).languageModel("composer-2.5")
      const call = (session: string) => ({
        prompt: [{ role: "user", content: [{ type: "text", text: "Hello" }] }],
        headers: { "x-opencode-session-id": session },
      }) as LanguageModelV3CallOptions
      const parts: LanguageModelV3StreamPart[] = []
      const reader = (await model.doStream(call(`ses_part_${label}`))).stream.getReader()
      for (let step = await reader.read(); !step.done; step = await reader.read()) parts.push(step.value)

      expect(parts.map((part) => part.type)).toEqual(["stream-start", "error"])
      const failure = (parts[1] as { error: unknown }).error as APICallError
      expect(APICallError.isInstance(failure)).toBe(true)
      expect(failure).toMatchObject({ statusCode, responseHeaders: { "x-should-retry": "false" } })
      expect(JSON.parse(failure.responseBody!).error.message).toBe(failure.message)

      const generated = await Promise.resolve(model.doGenerate(call(`ses_generate_${label}`))).catch((caught: unknown) => caught)
      expect(APICallError.isInstance(generated)).toBe(true)
      expect(generated).toMatchObject({ statusCode, isRetryable: false })
    } finally {
      fs.rmSync(root, { recursive: true, force: true })
    }
  }, 30_000)

  it.each(["throw", "drain"])("ends a failed missing-file reply (%s) with one terminal error part", async (mode) => {
    await withTempHostCache(async (root) => {
      const key = `ses_failed_reply_${mode}`
      let peer: http2.ServerHttp2Stream | undefined
      scripted = (run, message) => {
        if (!message.run_request) return
        runs++
        peer = run
        run.write(frame(encodeMessage("AgentServerMessage", {
          interaction_update: { text_delta: { text: "Checking" } },
        })))
      }
      cacheHttp2SessionForTests(ORIGIN, client)
      const model = createCursor({
        name: "cursor", accessToken: "example-token", agentBaseURL: ORIGIN, cacheDir: root, workspaceRoot: root,
      }).languageModel("composer-2.5")
      const { stream } = await model.doStream({
        prompt: [{ role: "user", content: [{ type: "text", text: "Check" }] }],
        tools: [{ type: "function", name: "read", inputSchema: { type: "object", properties: { filePath: { type: "string" } } } }],
        headers: { "x-opencode-session-id": key },
      })
      const parts: LanguageModelV3StreamPart[] = []
      const reader = stream.getReader()
      for (let step = await reader.read(); !step.done; step = await reader.read()) {
        parts.push(step.value)
        if (step.value.type !== "text-delta") continue
        const session = sessionManager.findOpenByOpenCodeSessionId(key)!
        session.stream.write = () => {
          if (mode === "throw") throw new Error("reply write failed")
          return false
        }
        session.stream.waitForDrain = async () => { throw new Error("drain failed") }
        peer!.write(frame(encodeMessage("AgentServerMessage", {
          exec_server_message: { id: 21, read_args: { path: path.join(root, "absent.txt") } },
        })))
      }
      expect(parts.filter(part => part.type === "error" || part.type === "finish")).toHaveLength(1)
      const last = parts.at(-1)
      if (last?.type !== "error" || !APICallError.isInstance(last.error)) throw new Error("Expected terminal APICallError")
      expect(last.error).toMatchObject({ statusCode: 400, isRetryable: false, responseHeaders: { "x-should-retry": "false" } })
      expect(JSON.parse(last.error.responseBody!).error.message).toBe(last.error.message)
      expect(runs).toBe(1)
      expect(sessionManager.findOpenByOpenCodeSessionId(key)).toBeUndefined()
    })
  })

  const OPAQUE = { tool_call_started: { call_id: "own", tool_call: { web_search_tool_call: { args: { search_term: "tides" } } } } }
  /** One Run whose KV request is followed at once by `end`; the reply meets the stream only after Cursor closed it. */
  const replyAfterClose = async (key: string, end: Record<string, unknown> | undefined, before: Record<string, unknown>[] = [],
    unread: Record<string, unknown>[] = [], getAccessToken?: () => Promise<string>) => {
    const parts: LanguageModelV3StreamPart[] = []
    let opened = 0
    let runError: unknown
    await withTempHostCache(async (root) => {
      scripted = (run, message) => {
        if (!message.run_request) return
        opened++
        const send = (value: Record<string, unknown>) => run.write(frame(encodeMessage("AgentServerMessage", value)))
        if (opened > 1) {
          send({ interaction_update: { text_delta: { text: "Answered" } } })
          send({ interaction_update: { turn_ended: {} } })
          run.end()
          return
        }
        for (const update of before) send({ interaction_update: update })
        send({ kv_server_message: { id: 1, set_blob_args: { blob_id: Uint8Array.of(1, 2, 3), blob_data: Uint8Array.of(4) } } })
        for (const message of unread) send(message)
        run.end(end ? frame(Buffer.from(JSON.stringify(end)), 2) : undefined)
      }
      cacheHttp2SessionForTests(ORIGIN, client)
      const model = createCursor({ name: "cursor", ...getAccessToken ? { getAccessToken } : { accessToken: "example-token" },
        agentBaseURL: ORIGIN, cacheDir: root, workspaceRoot: root, retry: { baseDelayMs: 1, maxDelayMs: 1 } }).languageModel("composer-2.5")
      const { stream } = await model.doStream({
        prompt: [{ role: "user", content: [{ type: "text", text: "Hello" }] }],
        tools: [{ type: "function", name: "read", inputSchema: { type: "object", properties: { filePath: { type: "string" } } } }],
        headers: { "x-opencode-session-id": key },
      })
      const transport = sessionManager.findOpenByOpenCodeSessionId(key)!.stream
      const write = transport.write.bind(transport)
      transport.write = async (bytes) => {
        while (!transport.isClosed()) await Bun.sleep(1)
        return await write(bytes) !== false
      }
      try {
        const reader = hostReader(stream)
        for (let step = await reader.read(); !step.done; step = await reader.read()) parts.push(step.value)
      } catch (error) {
        runError = error
      } finally {
        await settleRunSavesForTests()
      }
    })
    const shown = parts.flatMap(part => part.type === "text-delta" || part.type === "reasoning-delta" ? [part.delta] : []).join("")
    return { error: runError as APICallError | undefined, opened, shown }
  }

  it.each([
    ["an account on Free", FREE_ACCOUNT_ERROR, 400, "Cursor treats this account as Free"],
    ["a team spend limit", JSON.parse(TEAM_LIMIT_END).error, 429, "Your team has reached its usage limit"],
    ["a policy block", { code: "invalid_argument", message: "Error",
      details: [{ type: "aiserver.v1.ErrorDetails", value: POLICY_BLOCK }] }, 400, "Request blocked by Anthropic"],
  ])("shows Cursor's refusal of %s that arrived before a reply met the closed stream", async (label, refusal, statusCode, text) => {
    const { error, opened } = await replyAfterClose(`ses_reply_after_refusal_${label}`, { error: refusal })
    expect(APICallError.isInstance(error)).toBe(true)
    expect(error).toMatchObject({ statusCode, isRetryable: false, responseHeaders: { "x-should-retry": "false" } })
    expect(error!.message).toContain(text)
    expect(error!.message).not.toContain("no longer writable")
    expect(opened).toBe(1)
  }, 30_000)

  const HIGH_LOAD = { code: "resource_exhausted", message: "Error", details: [{ type: "aiserver.v1.ErrorDetails",
    value: Buffer.from([0x08, 41, 0x12, 13, 0x0a, 9, ...Buffer.from("High Load"), 0x20, 0x01]).toString("base64") }] }
  it.each([
    ["an account on Free", FREE_ACCOUNT_ERROR, "Cursor treats this account as Free", 2],
    ["High Load", HIGH_LOAD, "Cursor has no capacity", 3],
  ])("shows a refusal of %s behind a failed reply also on a Run resumed after a cut", async (label, refusal, text, runsOpened) => {
    await withTempHostCache(async (root) => {
      const key = `ses_resumed_refusal_${label}`
      let opened = 0
      const patched = new Set<unknown>()
      scripted = (run, message) => {
        if (!message.run_request) return
        const send = (value: Record<string, unknown>) => run.write(frame(encodeMessage("AgentServerMessage", value)))
        if (++opened === 1) {
          send({ interaction_update: OPAQUE })
          send({ conversation_checkpoint_update: Uint8Array.of(10, 1, 9) })
          run.end(frame(Buffer.from('{"error":{"code":"unavailable"}}'), 2))
          return
        }
        void (async () => {
          const current = () => sessionManager.findOpenByOpenCodeSessionId(key)?.stream
          await waitUntil(() => !!current() && !patched.has(current()))
          const transport = current()!
          patched.add(transport)
          const write = transport.write.bind(transport)
          transport.write = async (bytes) => {
            while (!transport.isClosed()) await Bun.sleep(1)
            return await write(bytes) !== false
          }
          send({ kv_server_message: { id: 1, set_blob_args: { blob_id: Uint8Array.of(1, 2, 3), blob_data: Uint8Array.of(4) } } })
          run.end(frame(Buffer.from(JSON.stringify({ error: refusal })), 2))
        })()
      }
      cacheHttp2SessionForTests(ORIGIN, client)
      const model = createCursor({ name: "cursor", accessToken: "example-token", agentBaseURL: ORIGIN, cacheDir: root,
        workspaceRoot: root, retry: { maxAttempts: 3, baseDelayMs: 1, maxDelayMs: 1 } }).languageModel("composer-2.5")
      const { stream } = await model.doStream({
        prompt: [{ role: "user", content: [{ type: "text", text: "Hello" }] }],
        tools: [{ type: "function", name: "read", inputSchema: { type: "object", properties: { filePath: { type: "string" } } } }],
        headers: { "x-opencode-session-id": key },
      })
      patched.add(sessionManager.findOpenByOpenCodeSessionId(key)!.stream)
      const error = await (async () => {
        for (const reader = hostReader(stream); !(await reader.read()).done;) { /* drain */ }
      })().catch((caught: unknown) => caught)
      await settleRunSavesForTests()
      expect(APICallError.isInstance(error)).toBe(true)
      expect(error).toMatchObject({ statusCode: 400, isRetryable: false })
      expect((error as Error).message).toStartWith(text)
      expect(opened).toBe(runsOpened)
    })
  }, 30_000)

  it.each([
    ["alone", []],
    ["behind a context probe nobody read", [{ exec_server_message: { id: 7, request_context_args: {} } }]],
  ])("retries a refusal Cursor calls temporary, though a reply met the closed stream (%s)", async (label, unread) => {
    const { error, opened } = await replyAfterClose(`ses_reply_after_temporary_${label}`, { error: { code: "unavailable" } }, [], unread)
    expect(error).toBeUndefined()
    expect(opened).toBe(2)
  }, 30_000)

  const TEXT = { text_delta: { text: "Looking into it." } }
  const THINKING = { thinking_delta: { text: "Looking into it." } }
  const LOGGED_OUT = { code: "unauthenticated" }
  const LOOKING = { text_delta: { text: "Looking into it." } }
  it.each([
    ["after text", [[LOOKING, "checkpoint"]], true],
    ["after text and thinking", [[LOOKING, THINKING, "checkpoint"]], true],
    ["after text and Cursor's own work", [[LOOKING, OPAQUE, "checkpoint"]], true],
    ["after text, then thinking", [[LOOKING, "checkpoint"], [THINKING, "checkpoint"]], true],
    ["after a progress note", [[THINKING, { thinking_completed: { narration: true } }, "checkpoint"]], true],
    ["after thinking alone", [[THINKING, "checkpoint"]], false],
    ["before any text", [[OPAQUE, "checkpoint"]], false],
  ] as const)("ends a Run resumed after a cut on an unflagged refusal, for the host to send again unless text was shown (cut %s)", async (label, cuts, final) => {
    await withTempHostCache(async (root) => {
      const key = `ses_resumed_unflagged_${label}`
      let opened = 0
      scripted = (run, message) => {
        if (!message.run_request) return
        const send = (value: Record<string, unknown>) => run.write(frame(encodeMessage("AgentServerMessage", value)))
        const cut = cuts[opened++]
        for (const update of cut ?? []) send(update === "checkpoint"
          ? { conversation_checkpoint_update: Uint8Array.of(10, 1, 9 + opened) } : { interaction_update: update })
        run.end(frame(Buffer.from(JSON.stringify({ error: { code: cut ? "unavailable" : "invalid_argument" } })), 2))
      }
      cacheHttp2SessionForTests(ORIGIN, client)
      const model = createCursor({ name: "cursor", accessToken: "example-token", agentBaseURL: ORIGIN, cacheDir: root,
        workspaceRoot: root, retry: { maxAttempts: 5, baseDelayMs: 1, maxDelayMs: 1 } }).languageModel("composer-2.5")
      const { stream } = await model.doStream({
        prompt: [{ role: "user", content: [{ type: "text", text: "Hello" }] }],
        tools: [{ type: "function", name: "read", inputSchema: { type: "object", properties: { filePath: { type: "string" } } } }],
        headers: { "x-opencode-session-id": key },
      })
      let shown = ""
      const error = await (async () => {
        const reader = hostReader(stream)
        for (let part = await reader.read(); !part.done; part = await reader.read()) if (part.value.type === "text-delta") shown += part.value.delta
      })().catch((caught: unknown) => caught)
      await settleRunSavesForTests()
      expect(opened).toBe(cuts.length + 1)
      expect(shown).toBe(final ? "Looking into it." : "")
      expect((error as Error).message).toBe("Cursor API error (code=invalid_argument)")
      expect(APICallError.isInstance(error)).toBe(final)
    })
  }, 30_000)

  it.each([
    ["an account on Free", "text", FREE_ACCOUNT_ERROR, [TEXT], 400, "Cursor treats this account as Free"],
    ["a team spend limit", "text", JSON.parse(TEAM_LIMIT_END).error, [TEXT], 429, "Your team has reached its usage limit"],
    ["a rejected login", "text", LOGGED_OUT, [TEXT], 401, "Cursor authentication failed"],
    ["an account on Free", "reasoning", FREE_ACCOUNT_ERROR, [THINKING], 400, "Cursor treats this account as Free"],
  ])("shows Cursor's refusal of %s behind a failed reply after %s, which stays", async (label, kind, refusal, before, statusCode, text) => {
    const { error, opened, shown } = await replyAfterClose(`ses_reply_after_${kind}_${label}`, { error: refusal }, before)
    expect(error).toMatchObject({ statusCode, isRetryable: false, responseHeaders: { "x-should-retry": "false" } })
    expect(error!.message).toContain(text)
    expect(shown).toBe("Looking into it.")
    expect(opened).toBe(1)
  }, 30_000)

  it.each([
    ["renews a rejected login once", [], 2],
    ["doesn't renew a rejected login when Cursor's own work lies unread", [{ interaction_update: OPAQUE }], 1],
  ])("%s behind a failed reply", async (label, unread, runsOpened) => {
    let tokens = 0
    const { error, opened } = await replyAfterClose(`ses_reply_after_login_${label}`, { error: LOGGED_OUT }, [], unread,
      async () => `example-token-${++tokens}`)
    expect({ opened, tokens, status: error?.statusCode }).toEqual({ opened: runsOpened, tokens: runsOpened, status: runsOpened === 1 ? 401 : undefined })
  }, 30_000)

  it.each([
    ["the stream ended without a verdict", undefined, [], false, []],
    ["the stream ended without a verdict after text", undefined, [TEXT], true, []],
    ["a temporary refusal follows text", { error: { code: "unavailable" } }, [TEXT], true, []],
    ["a temporary refusal follows reasoning", { error: { code: "unavailable" } }, [THINKING], false, []],
    ["a temporary refusal follows Cursor's own work", { error: { code: "unavailable" } }, [OPAQUE], false, []],
    ["a temporary refusal follows Cursor's own work, unread as well", { error: { code: "unavailable" } }, [], false, [{ interaction_update: OPAQUE }]],
    ["a timeout follows text", { error: { code: "deadline_exceeded" } }, [TEXT], true, []],
    // Before any output OpenCode sends the turn again on an error that doesn't say whether it is final.
    ["a refusal says nothing about a retry", { error: { code: "invalid_argument" } }, [], false, []],
  ])("handles the Run as cut off when %s", async (label, end, before, hostRetries, unread) => {
    const { error, opened } = await replyAfterClose(`ses_reply_after_cut_${label}`, end, before, unread)
    expect(error!.message).toContain("no longer writable")
    expect(error!.isRetryable).toBe(hostRetries)
    expect(opened).toBe(1)
  }, 30_000)

  it.each([
    ["text", [TEXT], []], ["Cursor's own work", [OPAQUE], []], ["Cursor's own work nobody read", [], [{ interaction_update: OPAQUE }]],
  ])("ends the turn on a refusal without a retry verdict behind a failed reply after %s", async (label, before, unread) => {
    const { error, opened } = await replyAfterClose(`ses_reply_unflagged_${label}`, { error: { code: "invalid_argument" } }, before, unread)
    expect(error).toMatchObject({ message: "Cursor API error (code=invalid_argument)", statusCode: 400, isRetryable: false })
    expect(opened).toBe(1)
  }, 30_000)

  it("ends the turn on a refusal without a retry verdict after text", async () => {
    trailer = { error: { code: "invalid_argument" } }
    partialOutput = true
    const error = await streamError("ses_plain_error_after_text")
    expect(error).toMatchObject({ message: "Cursor API error (code=invalid_argument)", statusCode: 400, isRetryable: false })
    expect(runs).toBe(1)
  }, 30_000)

  it.each([["invalid_argument", false], ["deadline_exceeded", true], ["unknown", true]])("keeps an error without a Cursor verdict as the provider error (%s, after text: %p)", async (code, afterText) => {
    trailer = { error: { code } }
    partialOutput = afterText
    const error = await streamError(`ses_plain_error_${code}`)

    expect(APICallError.isInstance(error)).toBe(false)
    expect(error).toBeInstanceOf(CursorServerError)
    expect((error as Error).message).toBe(`Cursor API error (code=${code})`)
    expect(runs).toBe(1)
  }, 30_000)

  it("stops host retries after the Run retry budget is spent", async () => {
    trailer = { error: { code: "unavailable" } }
    const error = await streamError("ses_terminal_budget")

    expect(APICallError.isInstance(error)).toBe(true)
    expect(error).toMatchObject({
      statusCode: 400,
      isRetryable: false,
      responseHeaders: { "x-should-retry": "false" },
    })
    const cause = (error as APICallError).cause
    expect(cause).toBeInstanceOf(CursorRetryExhaustedError)
    expect(cause).toMatchObject({ transient: false, replaySafe: false, code: "unavailable" })
    expect(runs).toBe(2)
  }, 30_000)

  it("reports High Load as a final server error once the Run retries are spent, not as a usage limit", async () => {
    // ErrorDetails{error:RESOURCE_EXHAUSTED, details{title:"High Load", is_retryable:true}}
    const title = Buffer.from("High Load")
    const details = [0x0a, title.length, ...title, 0x20, 0x01]
    const value = Buffer.from([0x08, 41, 0x12, details.length, ...details]).toString("base64")
    trailer = { error: { code: "resource_exhausted", message: "Error", details: [{ type: "aiserver.v1.ErrorDetails", value }] } }
    const error = await streamError("ses_high_load")

    expect(APICallError.isInstance(error)).toBe(true)
    expect(error).toMatchObject({ statusCode: 400, isRetryable: false, responseHeaders: { "x-should-retry": "false" } })
    const cause = (error as APICallError).cause
    expect(cause).toBeInstanceOf(CursorRetryExhaustedError)
    expect(cause).toMatchObject({ code: "resource_exhausted", cursorError: 41 })
    expect(runs).toBe(2)
  }, 30_000)

  // Cursor CLI sends the same action again. The provider cannot, because the
  // host already shows the reasoning, so the host retries the turn.
  it("leaves the retry to the host after output only, before any checkpoint", async () => {
    trailer = { error: { code: "unavailable" } }
    partialOutput = true
    const error = await streamError("ses_host_retry")

    expect(APICallError.isInstance(error)).toBe(true)
    expect(error).toMatchObject({
      statusCode: undefined,
      isRetryable: true,
      responseHeaders: { "x-should-retry": "true" },
    })
    expect((error as Error).message).not.toContain("automatic retry unsafe")
    const cause = (error as APICallError).cause
    expect(cause).toMatchObject({ hostRetryable: true, transient: false, replaySafe: false, code: "unavailable" })
    expect(runs).toBe(1)
  }, 30_000)

  it.each([[1, true], [2, false]])("retries after a text delta with %i message id(s) only when its shape is known", async (ids, retryable) => {
    trailer = { error: { code: "unavailable" } }
    partialOutput = textDeltaWithId("Already delivered", ids)
    // A call without tools holds its text, so nothing would have reached the host.
    const error = await streamError(`ses_text_message_id_${ids}`,
      [{ type: "function", name: "bash", inputSchema: { type: "object", properties: { command: { type: "string" } } } }])

    expect(APICallError.isInstance(error)).toBe(true)
    expect(error).toMatchObject({ isRetryable: retryable, responseHeaders: { "x-should-retry": String(retryable) } })
    expect((error as Error).message.includes("automatic retry unsafe")).toBe(!retryable)
    expect(runs).toBe(1)
  }, 30_000)
})

describe("retry limits across OpenCode calls", () => {
  it("also budgets transient setup errors and refuses ambiguous uploads", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "cursor-setup-retry-budget-"))
    let renewals = 0
    let ambiguous = false
    let transient = true
    const model = createCursor({
      name: "cursor", agentBaseURL: ORIGIN, cacheDir: root,
      getAccessToken: async () => {
        renewals++
        throw new CursorTransportError("connection reset", { transient, replaySafe: !ambiguous, code: "ECONNRESET" })
      },
    }).languageModel("composer-2.5")
    const attempt = async (): Promise<unknown> => {
      try {
        return await model.doStream({
          prompt: [{ role: "user", content: [{ type: "text", text: "Hello" }] }],
          headers: { "x-opencode-session-id": "ses_setup_retries" },
        })
      } catch (error) { return error }
    }
    try {
      const setupAttempts = []
      for (let i = 0; i < 10; i++) {
        const error = await attempt() as { isRetryable?: boolean; message?: string }
        setupAttempts.push({
          i,
          isRetryable: error?.isRetryable ?? null,
          mentionsVisibleOutput: String(error?.message ?? "").includes("after visible output"),
        })
      }
      expect(setupAttempts).toEqual(Array.from({ length: 10 }, (_, i) => ({
        i,
        isRetryable: true,
        mentionsVisibleOutput: false,
      })))
      expect(await attempt()).toMatchObject({ isRetryable: false, responseHeaders: { "x-should-retry": "false" } })
      expect(renewals).toBe(11)
      await notifyHostInterrupt("ses_setup_retries", "test-stop")
      ambiguous = true
      expect(await attempt()).toMatchObject({ isRetryable: false, responseHeaders: { "x-should-retry": "false" } })
      transient = false
      expect(await attempt()).toMatchObject({ isRetryable: false, responseHeaders: { "x-should-retry": "false" } })
      expect(runs).toBe(0)
    } finally {
      setHostCacheDirOverride(undefined)
      await settleRunSavesForTests()
      fs.rmSync(root, { recursive: true, force: true })
    }
  })

  for (const [endless, maxAttempts, retries, reminderParts, incomplete] of [
    [false, undefined, 3, false, false], [false, 2, 1, false, false], [true, 2, 14, false, false],
    [false, undefined, 3, true, false], [false, 2, 1, true, false], [true, 2, 14, true, false],
    [false, undefined, 10, true, true],
  ] as const) {
    it(`bounds output-only host retries (endless=${endless}, maxAttempts=${maxAttempts}, reminderParts=${reminderParts}, bareEOF=${incomplete})`, async () => {
      const saved = process.env.CURSOR_ENDLESS_RETRIES
      if (endless) process.env.CURSOR_ENDLESS_RETRIES = "true"
      else delete process.env.CURSOR_ENDLESS_RETRIES
      const root = fs.mkdtempSync(path.join(os.tmpdir(), "cursor-host-retry-budget-"))
      cacheHttp2SessionForTests(ORIGIN, client)
      trailer = { error: { code: "unavailable" } }
      partialOutput = true
      bareEof = incomplete
      const prompt: LanguageModelV3CallOptions["prompt"] = [{ role: "user", content: [{ type: "text", text: "Hello" }] }]
      const attempt = async () => {
        // Hosts may reload the SDK model between retries. State belongs to the turn.
        const model = createCursor({
          name: "cursor", accessToken: "example-token", agentBaseURL: ORIGIN, cacheDir: root,
          retry: { maxAttempts, baseDelayMs: 1, maxDelayMs: 1 },
        }).languageModel("composer-2.5")
        try {
          // A plugin transforms this request, not the host's stored history.
          const requestPrompt = structuredClone(prompt)
          const last = requestPrompt.at(-1)
          if (reminderParts && last?.role === "user") last.content.push({ type: "text",
            text: `<system-reminder>Pending task reminder ${runs}</system-reminder>` })
          const { stream } = await model.doStream({ prompt: requestPrompt, headers: { "x-opencode-session-id": "ses_repeated_output" } })
          const reader = hostReader(stream)
          while (!(await reader.read()).done) { /* drain host-visible output */ }
        } catch (error) { return error }
        return undefined
      }
      try {
        const continued = []
        for (let i = 0; i < retries; i++) {
          const error = await attempt() as { isRetryable?: boolean; responseHeaders?: Record<string, string> }
          continued.push({
            i,
            isRetryable: error?.isRetryable ?? null,
            retry: error?.responseHeaders?.["x-should-retry"] ?? null,
          })
          // OpenCode 2.5.1 retries a failed stream with the turn's own prompt:
          // `runner/to-llm-message.ts` cuts the failed reply back to its last
          // tool result that ran, here none, and adds no message of its own.
        }
        expect(continued).toEqual(Array.from({ length: retries }, (_, i) => ({
          i,
          isRetryable: true,
          retry: "true",
        })))
        expect(runs).toBe(retries)
        if (endless) {
          trailer = { error: { code: "permission_denied" } }
          expect(await attempt()).toMatchObject({ isRetryable: false, responseHeaders: { "x-should-retry": "false" } })
        } else {
          expect(await attempt()).toMatchObject({ isRetryable: false, statusCode: 400, responseHeaders: { "x-should-retry": "false" } })
          expect(runs).toBe(retries + 1)
          // After a final error the user's next message is a new turn with its
          // own allowance, which its host retries share.
          prompt.push({ role: "user", content: [{ type: "text", text: "Please continue" }] })
          const next = []
          for (let i = 0; i < retries; i++) {
            const error = await attempt() as { isRetryable?: boolean }
            next.push({ i, isRetryable: error?.isRetryable ?? null })
          }
          expect(next).toEqual(Array.from({ length: retries }, (_, i) => ({ i, isRetryable: true })))
          expect(await attempt()).toMatchObject({ isRetryable: false })
          // A later identical user message is a new turn, even in the same session.
          prompt.push({ role: "user", content: [{ type: "text", text: "Hello" }] })
          expect(await attempt()).toMatchObject({ isRetryable: true })
          // Stop also resets a failed turn when there is no longer an open Run.
          await notifyHostInterrupt("ses_repeated_output", "test-stop")
          expect(await attempt()).toMatchObject({ isRetryable: true })
          scripted = (stream, message) => {
            if (!message.run_request) return
            stream.end(frame(encodeMessage("AgentServerMessage", { interaction_update: { turn_ended: {} } })))
          }
          expect(await attempt()).toBeUndefined()
          scripted = undefined
          expect(await attempt()).toMatchObject({ isRetryable: true })
        }
      } finally {
        if (saved === undefined) delete process.env.CURSOR_ENDLESS_RETRIES
        else process.env.CURSOR_ENDLESS_RETRIES = saved
        sessionManager.dispose()
        setHostCacheDirOverride(undefined)
        await settleRunSavesForTests()
        fs.rmSync(root, { recursive: true, force: true })
      }
    }, 30_000)
  }
})

describe("a session that returns to a Location", () => {
  // Register each directory before copying or linking the second module graph.
  const directories: string[] = []
  function scratch(prefix: string) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
    directories.push(dir)
    return dir
  }
  afterEach(() => {
    for (const dir of directories.splice(0)) fs.rmSync(dir, { recursive: true, force: true })
  })

  it("resumes the conversation another Location advanced, without that Location's stale turn state", async () => {
    const root = scratch("cursor-location-return-")
    const graph = scratch("cursor-location-graph-")
    fs.cpSync(path.resolve(import.meta.dir, "../src"), path.join(graph, "src"), { recursive: true })
    fs.symlinkSync(path.resolve(import.meta.dir, "../node_modules"), path.join(graph, "node_modules"), directoryLinkType)
    const load = (file: string) => import(pathToFileURL(path.join(graph, "src", file)).href)
    const other = await load("index.ts") as typeof import("../src/index.js")
    const otherConnect = await load("transport/connect.ts") as typeof import("../src/transport/connect.js")
    const otherModel = await load("language-model.ts") as typeof import("../src/language-model.js")
    const otherSessions = await load("session.ts") as typeof import("../src/session.js")
    type Request = { conversation_id: string; conversation_state?: Uint8Array; action: { summarize_action?: unknown } }
    const requests: Request[] = []
    scripted = (stream, message) => {
      if (!message.run_request) return
      requests.push(message.run_request as Request)
      const send = (value: Record<string, unknown>) => stream.write(frame(encodeMessage("AgentServerMessage", value)))
      if ((message.run_request as Request).action.summarize_action) {
        send({ interaction_update: { summary: { summary: "SUMMARY" } } })
      } else {
        send({ interaction_update: { text_delta: { text: "Cursor answer" } } })
      }
      send({ conversation_checkpoint_update: Uint8Array.of(0x2a, 5, 8, 42, 16, 0x80, requests.length) })
      send({ interaction_update: { turn_ended: {} } })
      stream.end()
    }
    const read = async (model: LanguageModelV3, options: LanguageModelV3CallOptions) => {
      const reader = hostReader((await model.doStream(options)).stream)
      while (!(await reader.read()).done) { /* drain */ }
    }
    const user = (text: string) => ({ role: "user" as const, content: [{ type: "text" as const, text }] })
    const answer = { role: "assistant" as const, content: [{ type: "text" as const, text: "Cursor answer" }] }
    const headers = { "x-opencode-session-id": "ses_location_return" }
    const tools = [{ type: "function" as const, name: "bash", inputSchema: { type: "object", properties: { command: { type: "string" } } } }]
    cacheHttp2SessionForTests(ORIGIN, client)
    otherConnect.cacheHttp2SessionForTests(ORIGIN, client)
    const options = { name: "cursor", accessToken: "example-token", agentBaseURL: ORIGIN, cacheDir: root, workspaceRoot: root }
    try {
      const locationA = createCursor(options).languageModel("composer-2.5")
      const locationB = other.createCursor(options).languageModel("composer-2.5")
      await read(locationA, { headers, tools, prompt: [user("Hello")] })
      // Location A compacts on the Cursor model: Cursor summarizes the conversation in place.
      await read(locationA, { headers, tools, prompt: [user("Hello"), answer, user("Summarize")],
        providerOptions: { cursor: { opencodeCompaction: true } } })
      await settleRunSavesForTests()
      expect(requests[1]!.action.summarize_action).toEqual({})
      expect(requests[1]!.conversation_id).toBe(requests[0]!.conversation_id)
      // The session moves to Location B, which continues on the summary's checkpoint.
      const summary = { role: "assistant" as const, content: [{ type: "text" as const, text: "SUMMARY" }] }
      await read(locationB, { headers, tools, prompt: [user("Summarize"), summary, user("Continue")] })
      await otherModel.settleRunSavesForTests()
      const advanced = requests.at(-1)!
      expect(advanced.conversation_id).toBe(requests[0]!.conversation_id)
      expect(Array.from(advanced.conversation_state ?? [])).toEqual([0x2a, 5, 8, 42, 16, 0x80, 2])
      // Back in Location A, the next turn resumes B's conversation.
      await read(locationA, { headers, tools, prompt: [user("Summarize"), summary, user("Continue"), answer, user("Next")] })
      const returned = requests.at(-1)!
      expect(requests).toHaveLength(4)
      expect(returned.conversation_id).toBe(advanced.conversation_id)
      expect(Array.from(returned.conversation_state ?? [])).toEqual([0x2a, 5, 8, 42, 16, 0x80, 3])
    } finally {
      otherSessions.sessionManager.dispose()
      await otherModel.settleRunSavesForTests()
      otherModel.resetTurnStateForTests()
      sessionManager.dispose()
      await settleRunSavesForTests()
      setHostCacheDirOverride(undefined)
    }
  }, 30_000)

  it("leaves a Run it still holds alone when another Location advanced the conversation meanwhile", async () => {
    const root = scratch("cursor-location-held-")
    const graph = scratch("cursor-location-graph-")
    fs.cpSync(path.resolve(import.meta.dir, "../src"), path.join(graph, "src"), { recursive: true })
    fs.symlinkSync(path.resolve(import.meta.dir, "../node_modules"), path.join(graph, "node_modules"), directoryLinkType)
    const load = (file: string) => import(pathToFileURL(path.join(graph, "src", file)).href)
    const other = await load("index.ts") as typeof import("../src/index.js")
    const otherConnect = await load("transport/connect.ts") as typeof import("../src/transport/connect.js")
    const otherModel = await load("language-model.ts") as typeof import("../src/language-model.js")
    const otherSessions = await load("session.ts") as typeof import("../src/session.js")
    const replaced: string[] = []
    onCopyStateReplaced(key => replaced.push(key))
    const requests: unknown[] = []
    let heldResult = false
    scripted = (stream, message) => {
      const send = (value: Record<string, unknown>) => stream.write(frame(encodeMessage("AgentServerMessage", value)))
      if (message.run_request) {
        requests.push(message.run_request)
        send({ conversation_checkpoint_update: Uint8Array.of(0x2a, 5, 8, 42, 16, 0x80, requests.length) })
        if (requests.length === 1) {
          send({ exec_server_message: { id: 1, shell_args: { command: "echo done", tool_call_id: "command" } } })
          return
        }
        send({ interaction_update: { text_delta: { text: "Cursor answer" } } })
        send({ interaction_update: { turn_ended: {} } })
        stream.end()
        return
      }
      if (message.exec_client_message && !heldResult) {
        heldResult = true
        send({ interaction_update: { tool_call_completed: { call_id: "command" } } })
        send({ conversation_checkpoint_update: Uint8Array.of(0x2a, 5, 8, 42, 16, 0x80, 9) })
        send({ interaction_update: { text_delta: { text: "Done" } } })
        send({ interaction_update: { turn_ended: {} } })
        stream.end()
      }
    }
    const read = async (model: LanguageModelV3, options: LanguageModelV3CallOptions) => {
      const parts: LanguageModelV3StreamPart[] = []
      const reader = hostReader((await model.doStream(options)).stream)
      for (;;) {
        const { done, value } = await reader.read()
        if (done) return parts
        parts.push(value)
      }
    }
    const headers = { "x-opencode-session-id": "ses_location_held" }
    const tools = [{ type: "function" as const, name: "bash", inputSchema: { type: "object", properties: { command: { type: "string" } } } }]
    cacheHttp2SessionForTests(ORIGIN, client)
    otherConnect.cacheHttp2SessionForTests(ORIGIN, client)
    const options = { name: "cursor", accessToken: "example-token", agentBaseURL: ORIGIN, cacheDir: root, workspaceRoot: root }
    try {
      const locationA = createCursor(options).languageModel("composer-2.5")
      const locationB = other.createCursor(options).languageModel("composer-2.5")
      const prompt: LanguageModelV3CallOptions["prompt"] = [{ role: "user", content: [{ type: "text", text: "Run it" }] }]
      const call = (await read(locationA, { headers, tools, prompt })).find(part => part.type === "tool-call")
      if (!call || call.type !== "tool-call") throw new Error("Expected the shell call")
      await read(locationB, { headers, tools, prompt: [{ role: "user", content: [{ type: "text", text: "Meanwhile" }] }] })
      await otherModel.settleRunSavesForTests()
      prompt.push({ role: "assistant", content: [{ type: "tool-call", toolCallId: call.toolCallId, toolName: call.toolName, input: JSON.parse(call.input) }] })
      prompt.push({ role: "tool", content: [{ type: "tool-result", toolCallId: call.toolCallId, toolName: call.toolName, output: { type: "text", value: "done" } }] })
      const parts = await read(locationA, { headers, tools, prompt })
      expect(replaced).toEqual([])
      expect(heldResult).toBe(true)
      expect(requests).toHaveLength(2)
      expect(parts.some(part => part.type === "finish")).toBe(true)
    } finally {
      otherSessions.sessionManager.dispose()
      await otherModel.settleRunSavesForTests()
      otherModel.resetTurnStateForTests()
      sessionManager.dispose()
      await settleRunSavesForTests()
      setHostCacheDirOverride(undefined)
    }
  }, 30_000)
})


describe("foreign compaction follow-ups", () => {
  type Request = { conversation_id: string; conversation_state?: Uint8Array
    action: { resume_action?: unknown; summarize_action?: unknown; user_message_action?: { user_message: { text: string } } } }
  const textOf = (parts: LanguageModelV3StreamPart[]) =>
    parts.map(part => part.type === "text-delta" ? part.delta : "").join("")
  const tool = (name: string) => ({ type: "function" as const, name, inputSchema: { type: "object", properties: { command: { type: "string" } } } })
  const text = (value: string) => ({ role: "user" as const, content: [{ type: "text" as const, text: value }] })
  const readParts = async (model: LanguageModelV3, options: LanguageModelV3CallOptions) => {
    const parts: LanguageModelV3StreamPart[] = []
    const reader = hostReader((await model.doStream(options)).stream)
    for (;;) {
      const { done, value } = await reader.read()
      if (done) return parts
      parts.push(value)
    }
  }
  const appendResult = (prompt: LanguageModelV3CallOptions["prompt"], parts: LanguageModelV3StreamPart[], output: string) => {
    const call = parts.find(part => part.type === "tool-call")
    if (!call || call.type !== "tool-call") throw new Error("Expected a host tool call")
    prompt.push({ role: "assistant", content: [{ type: "tool-call", toolCallId: call.toolCallId, toolName: call.toolName, input: JSON.parse(call.input) }] })
    prompt.push({ role: "tool", content: [{ type: "tool-result", toolCallId: call.toolCallId, toolName: call.toolName, output: { type: "text", value: output } }] })
  }
  // The first Run waits on a shell call; every later Run answers and ends its turn.
  const heldThenAnswer = (requests: Request[]) => (stream: http2.ServerHttp2Stream, message: Record<string, unknown>) => {
    if (!message.run_request) return
    requests.push(message.run_request as Request)
    const send = (value: Record<string, unknown>) => stream.write(frame(encodeMessage("AgentServerMessage", value)))
    if ((message.run_request as Request).action.summarize_action) {
      // Cursor's answer to summarize_action (live 2026-11-28).
      send({ interaction_update: { summary: { summary: "CURSOR_SUMMARY" } } })
      send({ conversation_checkpoint_update: Uint8Array.of(0x2a, 5, 8, 42, 16, 0x80, 0x7f) })
      send({ interaction_update: { turn_ended: {} } })
      stream.end()
      return
    }
    send({ conversation_checkpoint_update: Uint8Array.of(0x2a, 5, 8, 42, 16, 0x80, requests.length) })
    if (requests.length === 1) {
      send({ exec_server_message: { id: 1, shell_args: { command: "echo done", tool_call_id: "command" } } })
      return
    }
    send({ interaction_update: { text_delta: { text: "Cursor answer" } } })
    send({ interaction_update: { turn_ended: {} } })
    stream.end()
  }
  const restart = async () => {
    sessionManager.dispose()
    await settleRunSavesForTests()
    resetTurnStateForTests()
    resetHostHistoryRewritesForTests()
    resetConversationPersistenceForTests()
    resetConversationBindingsForTests()
    resetCheckpointsForTests()
  }

  // Without a rewrite, a restart still rebuilds the late tool result from host history.
  for (const scenario of ["live", "restart", "restart-without-rewrite"] as const) {
    it(`keeps the host notes a held Run carried when its next Run starts without its checkpoint (${scenario})`, async () => {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), "cursor-foreign-notes-"))
      const key = `ses_foreign_notes_${scenario}`
      const requests: Request[] = []
      scripted = heldThenAnswer(requests)
      cacheHttp2SessionForTests(ORIGIN, client)
      try {
        const model = createCursor({ name: "cursor", accessToken: "example-token", agentBaseURL: ORIGIN,
          cacheDir: root, workspaceRoot: root }).languageModel("composer-2.5")
        const prompt: LanguageModelV3CallOptions["prompt"] = [text("Original large history")]
        const options: LanguageModelV3CallOptions = { prompt, headers: { "x-opencode-session-id": key }, tools: [tool("bash")] }
        restorePersistedHostNotes(key, encodePersistedHostNotes(["<system-update>Use bazel for builds.</system-update>"]))
        const parts = await readParts(model, options)
        expect(seedText(requests[0]!.action.user_message_action)).toContain("Use bazel for builds.")
        appendResult(prompt, parts, "COMPLETED_HOST_RESULT")
        const restarts = scenario !== "live"
        const rewrites = scenario !== "restart-without-rewrite"
        if (restarts) await notifyHostInterrupt(key, "shutdown")
        if (rewrites) await noteHostHistoryRewrite(root, key, "evt_compacted")
        if (restarts) await restart()
        if (rewrites) prompt[0] = text("COMPACTED_HOST_SUMMARY")
        await readParts(model, options)
        const seed = seedText(requests.at(-1)!.action.user_message_action)
        expect(requests.at(-1)!.conversation_state?.length ?? 0).toBe(0)
        if (rewrites) expect(seed).toContain("COMPACTED_HOST_SUMMARY")
        expect(seed.split("Use bazel for builds.")).toHaveLength(2)
      } finally {
        sessionManager.dispose()
        await settleRunSavesForTests()
        fs.rmSync(root, { recursive: true, force: true })
      }
    })
  }

  it("keeps a held Run's notes through restart, a compaction Run and another restart", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "cursor-foreign-notes-compaction-"))
    const key = "ses_foreign_notes_compaction"
    const requests: Request[] = []
    scripted = heldThenAnswer(requests)
    cacheHttp2SessionForTests(ORIGIN, client)
    try {
      const model = createCursor({ name: "cursor", accessToken: "example-token", agentBaseURL: ORIGIN,
        cacheDir: root, workspaceRoot: root }).languageModel("composer-2.5")
      const prompt: LanguageModelV3CallOptions["prompt"] = [text("Original large history")]
      const options: LanguageModelV3CallOptions = { prompt, headers: { "x-opencode-session-id": key }, tools: [tool("bash")] }
      restorePersistedHostNotes(key, encodePersistedHostNotes(["<system-update>Use bazel for builds.</system-update>"]))
      appendResult(prompt, await readParts(model, options), "COMPLETED_HOST_RESULT")
      await notifyHostInterrupt(key, "shutdown")
      await restart()
      // The restored checkpoint predates the held call's host result, so the
      // compaction imports the host history, then summarizes that conversation.
      // Neither Run delivers the note.
      const summary = textOf(await readParts(model, { prompt: [...prompt, text("Summarize the conversation.")], tools: [],
        headers: { "x-opencode-session-id": key }, providerOptions: { cursor: { [CURSOR_COMPACTION_OPTION]: true } } }))
      expect(summary).toBe("CURSOR_SUMMARY")
      const [imported, summarized] = requests.slice(-2)
      expect(imported!.conversation_id).not.toBe(requests[0]!.conversation_id)
      expect(seedText(imported!.action.user_message_action)).toContain("COMPLETED_HOST_RESULT")
      expect(seedText(imported!.action.user_message_action)).not.toContain("Use bazel for builds.")
      expect(summarized!.action.summarize_action).toEqual({})
      expect(summarized!.conversation_id).toBe(imported!.conversation_id)
      await restart()
      prompt.splice(0, prompt.length, text("COMPACTED_HOST_SUMMARY"), text("Continue."))
      await readParts(model, options)
      // The next turn continues on the summary's checkpoint and delivers the note once.
      const next = requests.at(-1)!
      expect(next.conversation_id).toBe(imported!.conversation_id)
      expect(next.conversation_state?.length ?? 0).toBeGreaterThan(0)
      expect(next.action.user_message_action!.user_message.text.split("Use bazel for builds.")).toHaveLength(2)
    } finally {
      sessionManager.dispose()
      await settleRunSavesForTests()
      fs.rmSync(root, { recursive: true, force: true })
    }
  })

  it("keeps restored request notes when its checkpoint cannot be loaded and recovery rebuilds history", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "cursor-foreign-notes-missing-blob-"))
    const key = "ses_restored_notes_missing_blob"
    const requests: Request[] = []
    const answer = heldThenAnswer(requests)
    scripted = (stream, message) => {
      if (message.run_request && requests.length === 1) {
        requests.push(message.run_request as Request)
        stream.write(frame(encodeMessage("AgentServerMessage", {
          kv_server_message: { id: 1, get_blob_args: { blob_id: new Uint8Array(32).fill(0xc8) } },
        })))
      } else if (message.kv_client_message && requests.length === 2) {
        stream.end(frame(Buffer.from(JSON.stringify({ error: { code: "internal" } })), 2))
      } else answer(stream, message)
    }
    cacheHttp2SessionForTests(ORIGIN, client)
    try {
      const model = createCursor({ name: "cursor", accessToken: "example-token", agentBaseURL: ORIGIN,
        cacheDir: root, workspaceRoot: root, retry: { maxAttempts: 2, baseDelayMs: 1, maxDelayMs: 1 } }).languageModel("composer-2.5")
      const prompt: LanguageModelV3CallOptions["prompt"] = [text("Original history")]
      const options: LanguageModelV3CallOptions = { prompt, headers: { "x-opencode-session-id": key }, tools: [tool("bash")] }
      restorePersistedHostNotes(key, encodePersistedHostNotes(["<system-update>Use bazel for builds.</system-update>"]))
      await readParts(model, options)
      await notifyHostInterrupt(key, "shutdown")
      await restart()
      prompt.push(text("Continue."))
      await readParts(model, options)
      expect(requests).toHaveLength(3)
      expect(requests[1]!.conversation_state!.length).toBeGreaterThan(0)
      expect(seedText(requests[1]!.action.user_message_action)).not.toContain("Use bazel for builds.")
      expect(requests[2]!.conversation_state?.length ?? 0).toBe(0)
      expect(seedText(requests[2]!.action.user_message_action).split("Use bazel for builds.")).toHaveLength(2)
    } finally {
      sessionManager.dispose()
      await settleRunSavesForTests()
      fs.rmSync(root, { recursive: true, force: true })
    }
  })

  it("leaves the rebase to the main turn when a smaller-catalog helper arrives first", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "cursor-foreign-helper-"))
    const key = "ses_foreign_helper"
    const requests: Request[] = []
    scripted = heldThenAnswer(requests)
    cacheHttp2SessionForTests(ORIGIN, client)
    try {
      const model = createCursor({ name: "cursor", accessToken: "example-token", agentBaseURL: ORIGIN,
        cacheDir: root, workspaceRoot: root }).languageModel("composer-2.5")
      const prompt: LanguageModelV3CallOptions["prompt"] = [text("Original large history")]
      const options: LanguageModelV3CallOptions = { prompt, headers: { "x-opencode-session-id": key }, tools: [tool("bash"), tool("task")] }
      appendResult(prompt, await readParts(model, options), "COMPLETED_HOST_RESULT")
      await noteHostHistoryRewrite(root, key, "evt_compacted")
      prompt[0] = text("COMPACTED_HOST_SUMMARY")
      await readParts(model, { prompt: [text("Helper task")], headers: { "x-opencode-session-id": key }, tools: [tool("bash")] })
      expect(hasHostHistoryRewrite(root, key)).toBe(true)
      await readParts(model, options)
      const main = requests.at(-1)!
      expect(main.conversation_state?.length ?? 0).toBe(0)
      expect(seedText(main.action.user_message_action)).toContain("COMPACTED_HOST_SUMMARY")
    } finally {
      sessionManager.dispose()
      await settleRunSavesForTests()
      fs.rmSync(root, { recursive: true, force: true })
    }
  })

  it("keeps a consumed rewrite only as a tombstone against a late copy of its event", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "cursor-foreign-forget-"))
    const key = "ses_foreign_forget"
    const requests: Request[] = []
    scripted = heldThenAnswer(requests)
    cacheHttp2SessionForTests(ORIGIN, client)
    try {
      const model = createCursor({ name: "cursor", accessToken: "example-token", agentBaseURL: ORIGIN,
        cacheDir: root, workspaceRoot: root }).languageModel("composer-2.5")
      const prompt: LanguageModelV3CallOptions["prompt"] = [text("Original large history")]
      const options: LanguageModelV3CallOptions = { prompt, headers: { "x-opencode-session-id": key }, tools: [tool("bash")] }
      appendResult(prompt, await readParts(model, options), "COMPLETED_HOST_RESULT")
      await noteHostHistoryRewrite(root, key, "evt_compacted")
      prompt[0] = text("COMPACTED_HOST_SUMMARY")
      await readParts(model, options)
      expect(hasHostHistoryRewrite(root, key)).toBe(false)
      // Another module copy can deliver the same compaction event after the main turn consumed it.
      await noteHostHistoryRewrite(root, key, "evt_compacted")
      expect(hasHostHistoryRewrite(root, key)).toBe(false)
    } finally {
      sessionManager.dispose()
      await settleRunSavesForTests()
      fs.rmSync(root, { recursive: true, force: true })
    }
  })
})
