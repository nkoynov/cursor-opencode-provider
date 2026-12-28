import type { LanguageModelV3CallOptions } from "@ai-sdk/provider"
import { createHash } from "node:crypto"
import { carriesSteer, earlySteerRecords, findEarlySteer } from "./host-steer.js"
import { checkpointKey } from "./lost-request.js"
import { processShared } from "./process-shared.js"
import { isSystemReminder } from "./protocol/host-tail-note.js"

type Prompt = LanguageModelV3CallOptions["prompt"]
type Message = Prompt[number]

/** A user message by its first text, its place among those that start with the same text, and the message before it. */
type MessageRef = { text: string; nth: number; after: string }

type HostRequest = {
  message: MessageRef
  /** When the host took the message. */
  at: number
  /** Text of an earlier failed request this one carried, which Cursor does not hold either. */
  carried?: string
}

type OpenRequest = {
  requests: HostRequest[]
  /** When the host asked for the turn. */
  at: number
  /** How many messages the host listed then. */
  listed: number
  /** Cursor's latest checkpoint, and whether it came after the request. */
  checkpointKey: string
  held: boolean
  /** Messages the Run took while it worked. */
  steers?: Array<HostRequest & { injectionId: string }>
  /** The user took back what the host took in this time. */
  undone?: { from: number; at: number }
}

type StoppedRequest = (HostRequest | {
  /** A message Cursor took from the host's inbox, by its id there: the host lists it only with a later turn. */
  inboxID: string
  text: string
  at: number
  /** How many messages the host listed when the turn that took it began: it comes behind them. */
  behind: number
}) & {
  /** Cursor's checkpoint holds it. */
  held: boolean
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
const MAX_MESSAGES = 256

/**
 * Requests the user stopped, by OpenCode session id. In memory only: a build that does not know the record would send
 * a saved request as a live one.
 */
const stoppedBySession = () => processShared("stopped-request.v1", () => new Map<string, StoppedRecord>())
/** The request of the turn in progress, by OpenCode session id. */
const openRequests = () => processShared("open-request.v1", () => new Map<string, OpenRequest>())
/** The messages the host took, by OpenCode session id and message id. */
const hostMessages = () => processShared("host-messages.v1", () => new Map<string, Map<string, { at: number; textHash: string }>>())
/** The host's own list, for a prompt some of its messages were left out of. */
const hostPrompts = new WeakMap<Prompt, Prompt>()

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

/** `prompt` is the host's without some messages: what a message follows is still read from the host's list. */
export function notePromptOfHost(prompt: Prompt, host: Prompt): void {
  hostPrompts.set(prompt, host)
}

/** The host's messages; system messages come and go between turns. */
function listedByHost(prompt: Prompt): Message[] {
  return (hostPrompts.get(prompt) ?? prompt).filter((message) => message.role !== "system")
}

function messageRef(prompt: Prompt, message: Message): MessageRef {
  const host = hostPrompts.get(prompt) ?? prompt
  const text = firstText(message)
  const index = host.indexOf(message)
  const nth = host.slice(0, index).filter((candidate) => candidate.role === "user" && firstText(candidate) === text).length
  const previous = host[index - 1]
  // The host rewrites a system message between turns.
  const before = !previous || previous.role === "system" ? [] : [previous.role, firstText(previous),
    ...(typeof previous.content === "string" ? [] : previous.content.flatMap((part) => "toolCallId" in part ? [part.toolCallId] : []))]
  return { text, nth, after: createHash("sha256").update(JSON.stringify(before)).digest("hex") }
}

function findMessage(prompt: Prompt, ref: MessageRef): Message | undefined {
  let nth = 0
  const found = (hostPrompts.get(prompt) ?? prompt)
    .find((message) => message.role === "user" && firstText(message) === ref.text && nth++ === ref.nth)
  return found && prompt.includes(found) && messageRef(prompt, found).after === ref.after ? found : undefined
}

const textHash = (text: string) => createHash("sha256").update(text).digest("hex")

/** When the host took a message with this text, or `at` when it did not say. */
function takenAt(sessionKey: string, text: string, at: number): number {
  const hash = textHash(text)
  return [...hostMessages().get(sessionKey)?.values() ?? []].filter((message) => message.textHash === hash && message.at <= at).at(-1)?.at ?? at
}

/**
 * The turn's own user messages, once its Run is about to open; none for a turn the user did not start.
 * `continues`: the Run goes on with what the one before it left open.
 */
export function noteOpenRequest(sessionKey: string, prompt: Prompt, own: readonly Message[], input: {
  carried: string | undefined
  at: number
  checkpoint: Uint8Array | undefined
  continues: boolean
}): void {
  const requests: HostRequest[] = []
  for (const message of [...own].reverse()) {
    const ref = messageRef(prompt, message)
    // Before the one behind it, also when its text does not tell the two apart.
    requests.unshift({ message: ref, at: Math.min(takenAt(sessionKey, ref.text, input.at), (requests[0]?.at ?? Infinity) - 1) })
  }
  if (requests[0] && input.carried) requests[0].carried = input.carried
  const before = input.continues ? openRequests().get(sessionKey) : undefined
  const left = before ? [...before.requests, ...unansweredSteers(sessionKey, before).map(({ message, at }): HostRequest => ({ message, at }))] : []
  const same = (a: MessageRef, b: MessageRef) => a.text === b.text && a.nth === b.nth && a.after === b.after
  setBounded(openRequests(), sessionKey, {
    requests: [...left.filter(({ message }) => !requests.some((request) => same(request.message, message))), ...requests],
    at: input.at, listed: listedByHost(prompt).length, checkpointKey: checkpointKey(input.checkpoint), held: false,
  })
}

/** Messages the turn's Run takes while it works. */
export function noteOpenSteers(sessionKey: string, prompt: Prompt, steers: ReadonlyArray<{ index: number; injectionId: string }>): void {
  const open = openRequests().get(sessionKey)
  if (!open) return
  const known = new Set(open.steers?.map((steer) => steer.injectionId))
  open.steers = [...open.steers ?? [], ...steers.filter((steer) => !known.has(steer.injectionId))
    .map(({ index, injectionId }) => {
      const message = messageRef(prompt, prompt[index]!)
      return { injectionId, message, at: takenAt(sessionKey, message.text, Date.now()) }
    })]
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
  if (steers.length > 0) openRequests().set(sessionKey, { ...open, requests: [], steers })
  else openRequests().delete(sessionKey)
}

export function noteHostMessage(sessionKey: string, messageId: string, text: string, at: number): void {
  const messages = hostMessages().get(sessionKey) ?? new Map<string, { at: number; textHash: string }>()
  messages.set(messageId, { at, textHash: textHash(text) })
  if (messages.size > MAX_MESSAGES) messages.delete(messages.keys().next().value!)
  setBounded(hostMessages(), sessionKey, messages)
}

export function forgetHostMessages(sessionKey: string): void {
  hostMessages().delete(sessionKey)
}

/** The user withdrew a message the host had not listed yet. */
export function forgetStoppedInboxMessage(sessionKey: string, inboxID: string): void {
  const record = stoppedBySession().get(sessionKey)
  if (record) record.requests = record.requests.filter((request) => !("inboxID" in request && request.inboxID === inboxID))
}

const staysAfter = (undone: { from: number; at: number }) => (request: { at: number }) => request.at < undone.from || request.at > undone.at

/** The user took back the message `to` and all after it. One of them sent again is a new request, also with the same text. */
export function noteHostRevert(sessionKey: string, to: string, at: number): void {
  // An unknown message is older than every request known here.
  const from = hostMessages().get(sessionKey)?.get(to)?.at ?? 0
  const stays = staysAfter({ from, at })
  const open = openRequests().get(sessionKey)
  if (open) {
    open.undone = { from, at }
    open.requests = open.requests.filter(stays)
    open.steers = open.steers?.filter(stays)
  }
  const record = stoppedBySession().get(sessionKey)
  if (record) record.requests = record.requests.filter(stays)
}

/** The user stopped the turn. */
export function noteStoppedRequest(sessionKey: string, stoppedAt: number): void {
  const open = openRequests().get(sessionKey)
  if (!open || open.at >= stoppedAt) return
  openRequests().delete(sessionKey)
  const stopped: StoppedRequest[] = [
    ...open.requests.map((request) => ({ ...request, held: open.held })),
    ...unansweredSteers(sessionKey, open).map(({ message, at }) => ({ message, at, held: false })),
    ...earlySteerRecords(sessionKey).filter((steer) => steer.delivered && !steer.answered && !steer.promoted)
      .map(({ inboxID, text }) => ({ inboxID, text, at: takenAt(sessionKey, text, stoppedAt), behind: open.listed, held: false }))
      .filter(open.undone ? staysAfter(open.undone) : () => true),
  ]
  if (stopped.length === 0) return
  const earlier = stoppedBySession().get(sessionKey)?.requests ?? []
  setBounded(stoppedBySession(), sessionKey, {
    checkpointKey: open.checkpointKey, requests: [...earlier, ...stopped].slice(-MAX_REQUESTS), told: false,
  })
}

/** A Run of the session saved a checkpoint: it holds the Run's request, and every stopped one the Run was told of. */
export function noteStoppedCheckpoint(sessionKey: string | undefined, bytes: Uint8Array): void {
  if (!sessionKey) return
  const key = checkpointKey(bytes)
  const open = openRequests().get(sessionKey)
  if (open && key !== open.checkpointKey) {
    open.checkpointKey = key
    open.held = true
  }
  const record = stoppedBySession().get(sessionKey)
  if (!record || key === record.checkpointKey) return
  record.checkpointKey = key
  if (record.told) for (const request of record.requests) request.held = true
}

/** Requests Cursor lacks, oldest first. */
type MissingRequests = ReadonlyArray<{ message: Message; carried?: string }>

type Located = { request: HostRequest & { held: boolean }; message: Message; live: boolean }

function locate(sessionKey: string, prompt: Prompt, liveStart: number): Located[] {
  const live = new Set(prompt.slice(liveStart))
  const found = new Set<Message>()
  const listed = listedByHost(prompt)
  // A list that became shorter was compacted: only the live turn can hold it.
  const behind = (count: number) => (count <= listed.length ? listed.slice(count) : [...live]).filter((message) => prompt.includes(message))
  return (stoppedBySession().get(sessionKey)?.requests ?? []).flatMap((request) => {
    const message = "message" in request ? findMessage(prompt, request.message)
      : behind(request.behind).find((candidate) => candidate.role === "user" && !found.has(candidate) && carriesSteer(firstText(candidate), request.text))
    // Reverted or compacted away: the host dropped it.
    if (!message) return []
    found.add(message)
    const { held, at } = request
    return [{ request: "message" in request ? request : { message: messageRef(prompt, message), at, held }, message, live: live.has(message) }]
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
  const stopped = new Set(locate(sessionKey, prompt, liveStart).filter(({ live }) => live).map(({ message }) => message))
  const newest = prompt.map((message) => stopped.has(message)).lastIndexOf(false)
  return input?.alone ? stopped : new Set(prompt.slice(liveStart, Math.max(liveStart, newest)).filter((message) => stopped.has(message)))
}

/** The host's messages with those of stopped requests marked in place, for a history sent to Cursor. */
export function markStoppedMessages(sessionKey: string | undefined, prompt: Prompt): Prompt {
  if (!sessionKey) return prompt
  const stopped = new Set(locate(sessionKey, prompt, prompt.length).map(({ message }) => message))
  if (stopped.size === 0) return prompt
  return prompt.map((message) => stopped.has(message)
    ? { role: "user", content: [{ type: "text", text: stoppedRequestNote([{ message }]) }] }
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
    .filter(({ live, message }) => !live || skip.has(message))
    .map((entry) => ({ ...entry, request: { ...entry.request, held: input.checkpoint?.length ? known && entry.request.held : !entry.live } }))
}

const missing = (requests: readonly Located[]): MissingRequests => requests.filter(({ request }) => !request.held)
  .map(({ request, message }) => ({ message, ...(request.carried ? { carried: request.carried } : {}) }))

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

function attachmentLine(message: Message): string | undefined {
  const files = typeof message.content === "string" ? [] : message.content
    .flatMap((part) => part.type === "file" ? [{ name: part.filename || part.mediaType, image: part.mediaType.startsWith("image/") }] : [])
  const names = (image: boolean) => files.filter((file) => file.image === image).map((file) => file.name).join(", ")
  return [
    names(true) && `[Attached image: ${names(true)}]`,
    names(false) && `[Attached, but not included here: ${names(false)}]`,
  ].filter(Boolean).join("\n") || undefined
}

function requestText(message: Message, carried?: string): string {
  const own = typeof message.content === "string" ? message.content : message.content
    .flatMap((part) => part.type === "text" && !isSystemReminder(part.text) ? [part.text] : []).join("\n")
  return [carried, own, attachmentLine(message)].filter(Boolean).join("\n\n")
}

/** What the model hears of requests the user stopped. */
export function stoppedRequestNote(requests: MissingRequests): string {
  if (requests.length === 0) return ""
  const many = requests.length > 1
  return `<stopped_request>\nThe user sent ${many ? "these messages" : "this message"} earlier and then stopped you. `
    + `${many ? "They are" : "It is"} here only so that you know what was asked. Do not act on ${many ? "them" : "it"} `
    + "unless the user's message below asks you to. Work you had begun is not listed here and may have left changes.\n"
    + requests.map(({ message, carried }) => `<message>\n${requestText(message, carried)}\n</message>`).join("\n")
    + "\n</stopped_request>"
}

export function resetStoppedRequestsForTests(): void {
  stoppedBySession().clear()
  openRequests().clear()
  hostMessages().clear()
}
