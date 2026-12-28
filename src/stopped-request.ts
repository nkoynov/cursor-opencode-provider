import type { LanguageModelV3CallOptions } from "@ai-sdk/provider"
import { createHash } from "node:crypto"
import { findEarlySteer } from "./host-steer.js"
import { checkpointKey } from "./lost-request.js"
import { processShared } from "./process-shared.js"
import { isSystemReminder } from "./protocol/host-tail-note.js"

type Prompt = LanguageModelV3CallOptions["prompt"]
type Message = Prompt[number]

/** A user message by its first text, its place among those that start with the same text, and the message before it. */
type MessageRef = { text: string; nth: number; after: string }

type HostRequest = {
  messages: MessageRef[]
  /** Text of an earlier failed request this one carried, which Cursor does not hold either. */
  carried?: string
}

type OpenRequest = HostRequest & {
  at: number
  /** The copy of this package that sent it: only there is Cursor's checkpoint known. */
  owner: symbol
  /** Another copy heard of the Stop first, when Cursor was not known to hold the request. */
  lost?: boolean
  /** Messages the Run took while it worked. */
  steers?: Array<{ injectionId: string; message: MessageRef }>
}

type StoppedRequest = HostRequest & {
  /** Cursor's checkpoint holds it. */
  held: boolean
  stoppedAt: number
}

type StoppedRecord = {
  /** The checkpoint `held` is about. */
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
const openRequests = () => processShared("open-request.v1", () => new Map<string, OpenRequest>())
/** The last undo handled per OpenCode session: every copy of this package hears of each. */
const handledReverts = () => processShared("stopped-request-reverts.v1", () => new Map<string, string>())

function setBounded<T>(map: Map<string, T>, key: string, value: T): void {
  map.delete(key)
  map.set(key, value)
  while (map.size > MAX_SESSIONS) map.delete(map.keys().next().value!)
}

/** Hosts add parts to the newest user message only, so a stored message is known by its first text, or its files. */
function firstText(message: Message): string {
  if (typeof message.content === "string") return message.content
  for (const part of message.content) if (part.type === "text" && !isSystemReminder(part.text)) return part.text
  return message.content.flatMap((part) => part.type === "file" ? [part.filename ?? part.mediaType] : []).join("\n")
}

function messageRef(prompt: Prompt, message: Message): MessageRef {
  const text = firstText(message)
  const index = prompt.indexOf(message)
  const nth = prompt.slice(0, index).filter((candidate) => candidate.role === "user" && firstText(candidate) === text).length
  const previous = prompt[index - 1]
  // The host rewrites a system message between turns.
  const before = !previous || previous.role === "system" ? [] : [previous.role, firstText(previous),
    ...(typeof previous.content === "string" ? [] : previous.content.flatMap((part) => "toolCallId" in part ? [part.toolCallId] : []))]
  return { text, nth, after: createHash("sha256").update(JSON.stringify(before)).digest("hex") }
}

function findMessage(prompt: Prompt, ref: MessageRef): Message | undefined {
  let nth = 0
  const found = prompt.find((message) => message.role === "user" && firstText(message) === ref.text && nth++ === ref.nth)
  return found && messageRef(prompt, found).after === ref.after ? found : undefined
}

/** The turn's own user messages, once its Run is about to open; none for a turn the user did not start. */
export function noteOpenRequest(sessionKey: string, prompt: Prompt, own: readonly Message[], input: {
  carried: string | undefined
  at: number
  owner: symbol
}): void {
  if (own.length === 0) {
    openRequests().delete(sessionKey)
    return
  }
  const { carried, ...rest } = input
  setBounded(openRequests(), sessionKey, {
    messages: own.map((message) => messageRef(prompt, message)), ...rest, ...(carried ? { carried } : {}),
  })
}

/** Messages the turn's Run takes while it works; `at` and `owner` for a turn the user did not start. */
export function noteOpenSteers(sessionKey: string, prompt: Prompt, steers: ReadonlyArray<{ index: number; injectionId: string }>, input: {
  at: number
  owner: symbol
}): void {
  const open: OpenRequest = openRequests().get(sessionKey) ?? { messages: [], ...input }
  const known = new Set(open.steers?.map((steer) => steer.injectionId))
  open.steers = [...open.steers ?? [], ...steers.filter((steer) => !known.has(steer.injectionId))
    .map(({ index, injectionId }) => ({ injectionId, message: messageRef(prompt, prompt[index]!) }))]
  setBounded(openRequests(), sessionKey, open)
}

/** A steer Cursor has answered is no open request. */
function unansweredSteers(sessionKey: string, open: OpenRequest): NonNullable<OpenRequest["steers"]> {
  return (open.steers ?? []).filter(({ injectionId }) => {
    const record = findEarlySteer(sessionKey, injectionId)
    return record && !record.answered
  })
}

/** Cursor ended the turn by itself. A steer it did not take is still to be answered, by a follow-up Run. */
export function clearOpenRequest(sessionKey: string | undefined): void {
  const open = sessionKey ? openRequests().get(sessionKey) : undefined
  if (!sessionKey || !open) return
  const steers = unansweredSteers(sessionKey, open)
  if (steers.length > 0) openRequests().set(sessionKey, { messages: [], at: open.at, owner: open.owner, steers })
  else openRequests().delete(sessionKey)
}

/** Before a copy of this package drops the lost request at a Stop: the owner of the turn may hear of the Stop later. */
export function noteOpenRequestLost(sessionKey: string): void {
  const open = openRequests().get(sessionKey)
  if (open) open.lost = true
}

/** The user took back the latest messages. One sent again after that is a new request, also with the same text. */
export function noteHostRevert(sessionKey: string, eventId: string, at: number): void {
  if (handledReverts().get(sessionKey) === eventId) return
  setBounded(handledReverts(), sessionKey, eventId)
  const open = openRequests().get(sessionKey)
  if (open && open.at <= at) {
    openRequests().delete(sessionKey)
    return
  }
  const record = stoppedBySession().get(sessionKey)
  if (record && record.requests.at(-1)!.stoppedAt <= at) record.requests.pop()
  if (record?.requests.length === 0) stoppedBySession().delete(sessionKey)
}

/** The user stopped the turn. `retryWait`: no Run of the turn is open to report it. */
export function noteStoppedRequest(sessionKey: string, input: {
  checkpoint: Uint8Array | undefined
  held: boolean
  retryWait?: { stoppedAt: number; owner: symbol }
}): void {
  const open = openRequests().get(sessionKey)
  if (!open || (input.retryWait && (open.at >= input.retryWait.stoppedAt || open.owner !== input.retryWait.owner))) return
  openRequests().delete(sessionKey)
  const earlier = stoppedBySession().get(sessionKey)
  const key = checkpointKey(input.checkpoint)
  const stoppedAt = input.retryWait?.stoppedAt ?? Date.now()
  const requests = [
    ...(earlier?.requests ?? []).map((request) => ({ ...request, held: request.held && earlier!.checkpointKey === key })),
    ...(open.messages.length > 0 ? [{
      messages: open.messages, ...(open.carried ? { carried: open.carried } : {}),
      held: input.held && !(input.retryWait && open.lost), stoppedAt,
    }] : []),
    ...unansweredSteers(sessionKey, open).map(({ message }) => ({ messages: [message], held: false, stoppedAt })),
  ].slice(-MAX_REQUESTS)
  if (requests.length > 0) setBounded(stoppedBySession(), sessionKey, { checkpointKey: key, requests, told: false })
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
 * The live turn's messages that belong to stopped requests. Not when the host sends such a request by itself again,
 * without a newer message or note after it: then it wants an answer after all. `alone`: also then.
 */
export function stoppedLiveMessages(
  sessionKey: string | undefined, prompt: Prompt, liveStart: number, input?: { alone: boolean },
): ReadonlySet<Message> {
  if (!sessionKey) return new Set()
  const stopped = new Set(locate(sessionKey, prompt, liveStart).filter(({ live }) => live).flatMap(({ messages }) => messages))
  const newest = prompt.map((message) => stopped.has(message)).lastIndexOf(false)
  return input?.alone ? stopped : new Set(prompt.slice(liveStart, Math.max(liveStart, newest)).filter((message) => stopped.has(message)))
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

type RunStart = {
  liveStart: number
  /** The one the Run starts from; without it the Run gets the host's history up to the live turn. */
  checkpoint: Uint8Array | undefined
}

/** The stopped requests of the prompt, and whether Cursor holds each when a Run starts so. */
function standing(sessionKey: string, prompt: Prompt, input: RunStart): Located[] {
  const record = stoppedBySession().get(sessionKey)
  if (!record) return []
  const known = record.checkpointKey === checkpointKey(input.checkpoint)
  const skip = stoppedLiveMessages(sessionKey, prompt, input.liveStart)
  return locate(sessionKey, prompt, input.liveStart)
    .filter(({ live, messages }) => !live || messages.some((message) => skip.has(message)))
    .map((entry) => ({ ...entry, request: { ...entry.request, held: input.checkpoint?.length ? known && entry.request.held : !entry.live } }))
}

const missing = (requests: readonly Located[]): MissingRequests => requests.filter(({ request }) => !request.held)
  .map(({ request, messages }) => ({ messages, ...(request.carried ? { carried: request.carried } : {}) }))

/** The stopped requests a Run started so lacks. */
export function missingStoppedRequests(sessionKey: string | undefined, prompt: Prompt, input: RunStart): MissingRequests {
  return sessionKey ? missing(standing(sessionKey, prompt, input)) : []
}

/**
 * The stopped requests a Run of the user's next message must hear of, and the record of them for what follows.
 * `tell`: the turn has a message of the user's; a wake leaves them for the next one.
 */
export function takeStoppedRequests(sessionKey: string, prompt: Prompt, input: RunStart & { tell: boolean }): MissingRequests {
  if (!stoppedBySession().has(sessionKey)) return []
  const kept = standing(sessionKey, prompt, input)
  if (kept.length === 0) {
    stoppedBySession().delete(sessionKey)
    return []
  }
  setBounded(stoppedBySession(), sessionKey, {
    checkpointKey: checkpointKey(input.checkpoint), requests: kept.map(({ request }) => request), told: input.tell,
  })
  return input.tell ? missing(kept) : []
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
export function stoppedRequestNote(requests: MissingRequests): string {
  if (requests.length === 0) return ""
  const many = requests.length > 1
  return `<stopped_request>\nThe user sent ${many ? "these messages" : "this message"} earlier and then stopped you. `
    + `${many ? "They are" : "It is"} here only so that you know what was asked. Do not act on ${many ? "them" : "it"} `
    + "unless the user's message below asks you to. Work you had begun is not listed here and may have left changes.\n"
    + requests.map(({ messages, carried }) => `<message>\n${requestText(messages, carried)}\n</message>`).join("\n")
    + "\n</stopped_request>"
}

export function resetStoppedRequestsForTests(): void {
  stoppedBySession().clear()
  openRequests().clear()
  handledReverts().clear()
}
