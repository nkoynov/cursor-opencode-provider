import type { LanguageModelV3CallOptions } from "@ai-sdk/provider"
import { checkpointKey } from "./lost-request.js"
import { processShared } from "./process-shared.js"
import { isSystemReminder } from "./protocol/host-tail-note.js"

type Prompt = LanguageModelV3CallOptions["prompt"]
type Message = Prompt[number]

/** A user message by its first text and its place among those that start with the same text. */
type MessageRef = { text: string; nth: number }

type HostRequest = {
  messages: MessageRef[]
  /** Text of an earlier failed request this one carried, which Cursor does not hold either. */
  carried?: string
}

type StoppedRequest = HostRequest & {
  /** Cursor's checkpoint holds it. */
  held: boolean
}

type StoppedRecord = {
  conversationId: string
  checkpointKey: string
  requests: StoppedRequest[]
  /** The latest Run was told of them, so its next checkpoint holds them. */
  told: boolean
}

const MAX_SESSIONS = 1_024
const MAX_REQUESTS = 16

/**
 * Requests the user stopped, by OpenCode session id. In memory only: a build that does not know the record would send
 * a saved request as a live one.
 */
const stoppedBySession = () => processShared("stopped-request.v1", () => new Map<string, StoppedRecord>())
/** The request of the turn in progress, by OpenCode session id. */
const openRequests = () => processShared("open-request.v1", () => new Map<string, HostRequest & { at: number }>())

function setBounded<T>(map: Map<string, T>, key: string, value: T): void {
  map.delete(key)
  map.set(key, value)
  while (map.size > MAX_SESSIONS) map.delete(map.keys().next().value!)
}

/** Hosts add parts to the newest user message only, so a stored message is known by its first text. */
function firstText(message: Message): string {
  if (typeof message.content === "string") return message.content
  return (message.content.find((part) => part.type === "text") as { text?: string } | undefined)?.text ?? ""
}

function messageRef(prompt: Prompt, message: Message): MessageRef {
  const text = firstText(message)
  let nth = 0
  for (const candidate of prompt) {
    if (candidate === message) break
    if (candidate.role === "user" && firstText(candidate) === text) nth++
  }
  return { text, nth }
}

function findMessage(prompt: Prompt, ref: MessageRef): Message | undefined {
  let nth = 0
  return prompt.find((message) => message.role === "user" && firstText(message) === ref.text && nth++ === ref.nth)
}

/** The turn's own user messages, once its Run is about to open; none for a turn the user did not start. */
export function noteOpenRequest(sessionKey: string, prompt: Prompt, own: readonly Message[], carried: string | undefined, at: number): void {
  if (own.length === 0) {
    openRequests().delete(sessionKey)
    return
  }
  setBounded(openRequests(), sessionKey, {
    messages: own.map((message) => messageRef(prompt, message)), at, ...(carried ? { carried } : {}),
  })
}

/** The turn ended by itself. */
export function clearOpenRequest(sessionKey: string | undefined): void {
  if (sessionKey) openRequests().delete(sessionKey)
}

/** The user stopped the turn. `before`: when, for a stop that no Run of the turn reports. */
export function noteStoppedRequest(sessionKey: string, input: {
  conversationId: string
  checkpoint: Uint8Array | undefined
  held: boolean
  before?: number
}): void {
  const open = openRequests().get(sessionKey)
  if (!open || (input.before !== undefined && open.at >= input.before)) return
  openRequests().delete(sessionKey)
  const { at: _at, ...request } = open
  const earlier = stoppedBySession().get(sessionKey)
  setBounded(stoppedBySession(), sessionKey, {
    conversationId: input.conversationId,
    checkpointKey: checkpointKey(input.checkpoint),
    requests: [
      ...(earlier?.conversationId === input.conversationId ? earlier.requests : []),
      { ...request, held: input.held },
    ].slice(-MAX_REQUESTS),
    told: false,
  })
}

/** A Run of the session saved a checkpoint: it holds every stopped request the Run was told of. */
export function noteStoppedCheckpoint(sessionKey: string | undefined, bytes: Uint8Array): void {
  const record = sessionKey ? stoppedBySession().get(sessionKey) : undefined
  const key = checkpointKey(bytes)
  if (!record || key === record.checkpointKey) return
  record.checkpointKey = key
  if (record.told) for (const request of record.requests) request.held = true
}

/** Requests Cursor lacks, oldest first. */
type MissingRequests = ReadonlyArray<{ messages: readonly Message[]; carried?: string }>

type Located = { request: StoppedRequest; messages: Message[]; live: boolean }

function locate(sessionKey: string, prompt: Prompt, liveStart: number): Located[] {
  const live = new Set(prompt.slice(liveStart))
  return (stoppedBySession().get(sessionKey)?.requests ?? []).flatMap((request) => {
    const messages = request.messages.flatMap((ref) => findMessage(prompt, ref) ?? [])
    // Reverted or compacted away: the host dropped it.
    if (messages.length < request.messages.length) return []
    return [{ request, messages, live: live.has(messages.at(-1)!) }]
  })
}

/**
 * The live turn's messages that belong to stopped requests. None when the host sends such a request by itself again,
 * without a newer message or a note: then it wants an answer after all.
 */
export function stoppedLiveMessages(sessionKey: string | undefined, prompt: Prompt, liveStart: number): ReadonlySet<Message> {
  if (!sessionKey) return new Set()
  const stopped = new Set(locate(sessionKey, prompt, liveStart).filter(({ live }) => live).flatMap(({ messages }) => messages))
  return prompt.slice(liveStart).some((message) => !stopped.has(message)) ? stopped : new Set()
}

/** The host's messages with those of stopped requests marked in place, for a history sent to Cursor. */
export function markStoppedMessages(sessionKey: string | undefined, prompt: Prompt): Prompt {
  if (!sessionKey) return prompt
  const stopped = new Set(locate(sessionKey, prompt, prompt.length).flatMap(({ messages }) => messages))
  if (stopped.size === 0) return prompt
  return prompt.map((message) => stopped.has(message)
    ? { role: "user", content: [{ type: "text", text: stoppedRequestNote([{ messages: [message] }]) }] }
    : message)
}

/**
 * The stopped requests a Run of the user's next message must hear of, and the record of them for what follows.
 * `checkpoint`: the one the Run starts from; without it the Run gets the host's history up to the live turn.
 * `tell`: the turn has a message of the user's; a wake leaves them for the next one.
 */
export function takeStoppedRequests(sessionKey: string, prompt: Prompt, input: {
  liveStart: number
  conversationId: string
  checkpoint: Uint8Array | undefined
  tell: boolean
}): MissingRequests {
  const record = stoppedBySession().get(sessionKey)
  if (!record) return []
  const key = checkpointKey(input.checkpoint)
  const known = !!input.checkpoint?.length && record.conversationId === input.conversationId && record.checkpointKey === key
  const skip = stoppedLiveMessages(sessionKey, prompt, input.liveStart)
  const kept = locate(sessionKey, prompt, input.liveStart)
    .filter(({ live, messages }) => !live || messages.some((message) => skip.has(message)))
    .map((entry) => ({ ...entry, held: known ? entry.request.held : !entry.live }))
  if (kept.length === 0) {
    stoppedBySession().delete(sessionKey)
    return []
  }
  setBounded(stoppedBySession(), sessionKey, {
    conversationId: input.conversationId,
    checkpointKey: key,
    requests: kept.map(({ request, held }) => ({ ...request, held })),
    told: input.tell,
  })
  if (!input.tell) return []
  return kept.filter(({ held }) => !held).map(({ request, messages }) => ({
    messages, ...(request.carried ? { carried: request.carried } : {}),
  }))
}

function attachmentLine(messages: readonly Message[]): string | undefined {
  const files = messages.flatMap((message) => typeof message.content === "string" ? [] : message.content
    .flatMap((part) => part.type === "file" ? [{ name: part.filename || part.mediaType, image: part.mediaType.startsWith("image/") }] : []))
  const names = (image: boolean) => files.filter((file) => file.image === image).map((file) => file.name).join(", ")
  return [
    names(true) && `[Attached image: ${names(true)}]`,
    names(false) && `[Attached, but not included here: ${names(false)}]`,
  ].filter(Boolean).join("\n") || undefined
}

function requestText(messages: readonly Message[], carried?: string): string {
  const own = messages.map((message) => typeof message.content === "string" ? message.content : message.content
    .flatMap((part) => part.type === "text" && !isSystemReminder(part.text) ? [part.text] : []).join("\n"))
  return [carried, ...own, attachmentLine(messages)].filter(Boolean).join("\n\n")
}

/** What the model hears of requests the user stopped. */
export function stoppedRequestNote(missing: MissingRequests): string {
  if (missing.length === 0) return ""
  const many = missing.length > 1
  return `<stopped_request>\nThe user sent ${many ? "these messages" : "this message"} earlier and then stopped you. `
    + `${many ? "They are" : "It is"} here only so that you know what was asked. Do not act on ${many ? "them" : "it"} `
    + "unless the user's message below asks you to. Work you had begun is not listed here and may have left changes.\n"
    + missing.map(({ messages, carried }) => `<message>\n${requestText(messages, carried)}\n</message>`).join("\n")
    + "\n</stopped_request>"
}

export function resetStoppedRequestsForTests(): void {
  stoppedBySession().clear()
  openRequests().clear()
}
