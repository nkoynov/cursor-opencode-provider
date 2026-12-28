import type { LanguageModelV3CallOptions } from "@ai-sdk/provider"
import { hostMessageId, sentMessageSince } from "./host-message-ids.js"
import { earlySteerRecords, forgetEarlySteerOfInbox, type EarlySteer } from "./host-steer.js"
import { checkpointKey } from "./lost-request.js"
import { processShared } from "./process-shared.js"
import { isSystemReminder } from "./protocol/host-tail-note.js"

type Prompt = LanguageModelV3CallOptions["prompt"]
type Message = Prompt[number]
type File = { name: string; image: boolean }

/** A message the user sent. */
type Sent = {
  /** Cursor's checkpoint holds it. */
  held: boolean
  /** The next new checkpoint will hold it: a Run has it, or was told of it. */
  coming: boolean
  /** The checkpoint its session's latest turn started from held it: what a rollback of that turn goes back to. */
  heldAtStart?: boolean
  /** What came with it, since the host may not list a file later. */
  files: File[]
  /** Only left out of a later turn, not told to the model. */
  unnamed?: true
  /** It still waits at the host, since a Stop at this time: the host may deliver it by itself, until the user sends another. */
  waitingAt?: number
}

type Turn = {
  /** When the host asked for it. */
  at: number
  /** Cursor's latest checkpoint. */
  checkpointKey: string
  /** By OpenCode's message id. */
  messages: Map<string, Sent>
  /** `CursorSession.sessionId` of the Runs that worked on it. */
  runs: string[]
  /** The user goes on with it. The host may then list nothing of it as live. */
  resumed?: true
}

/** `at`: the time of the latest Stop. */
type Stopped = Turn & {
  /** What was stopped since the user last sent a message; see `latestStopped`. */
  latest?: { ids: string[]; runs: string[] }
}

const MAX_SESSIONS = 1_024
const MAX_STOPPED = 64

/** The turn in progress, by OpenCode session id. */
const turns = () => processShared("turn-messages.v1", () => new Map<string, Turn>())
/** What the user stopped. In memory only: a build that does not know the record would send a saved request as a live one. */
const stoppedBySession = () => processShared("stopped-messages.v1", () => new Map<string, Stopped>())

function setBounded<T>(map: Map<string, T>, key: string, value: T, max = MAX_SESSIONS): void {
  map.delete(key)
  map.set(key, value)
  while (map.size > max) map.delete(map.keys().next().value!)
}

const filesOf = (message: Message): File[] => typeof message.content === "string" ? [] : message.content
  .flatMap((part) => part.type === "file" ? [{ name: part.filename || part.mediaType, image: part.mediaType.startsWith("image/") }] : [])

/** Unanswered messages the turn's Run took while it worked, or was about to take. Not those of a turn stopped before. */
function openSteers(sessionKey: string): Array<[string, Sent]> {
  const stopped = stoppedBySession().get(sessionKey)?.messages
  return earlySteerRecords(sessionKey).flatMap((steer) => !stopped?.has(steer.inboxID)
    && !steer.answered && (steer.delivered || steer.promoted)
    ? [[steer.inboxID, { held: steer.checkpointed, coming: steer.delivered, files: [], ...(steer.promoted ? {} : { waitingAt: 0 }) }]] : [])
}

/**
 * The user's messages of a turn, once its Run is about to open. `goesOn`: the Run also carries what the one before it
 * left open.
 */
export function noteTurnMessages(sessionKey: string, own: readonly Message[], input: {
  at: number
  checkpoint: Uint8Array | undefined
  goesOn: boolean
  unnamed?: readonly Message[]
}): void {
  const turn = turns().get(sessionKey)
  const goesOn = input.goesOn || !!turn?.resumed
  const key = checkpointKey(input.checkpoint)
  const before = new Map([...openSteers(sessionKey), ...turn?.messages ?? []])
  // The Run starts from the checkpoint that holds it.
  const stillHeld = (id: string) => !!before.get(id)?.held && turn?.checkpointKey === key
  const messages = new Map<string, Sent>()
  if (goesOn) for (const [id, sent] of before) {
    // One that waits at the host is in no history yet. One Cursor took while the turn waited is stopped.
    if (sent.waitingAt === undefined && !isStoppedMessage(sessionKey, id)) messages.set(id, { ...sent, coming: true })
  }
  for (const message of [...own, ...input.unnamed ?? []]) {
    const id = hostMessageId(message)
    if (id) messages.set(id, { held: stillHeld(id), coming: true, files: filesOf(message), ...(own.includes(message) ? {} : { unnamed: true }) })
  }
  setBounded(turns(), sessionKey, {
    at: input.at, checkpointKey: key, messages, runs: goesOn ? turn?.runs ?? [] : [],
  })
}

function latestStopped(sessionKey: string): Stopped["latest"] {
  const record = stoppedBySession().get(sessionKey)
  return record && !sentMessageSince(sessionKey, record.at) ? record.latest : undefined
}

/** A turn whose call waits for Cursor to end a stopped Run: a Stop meanwhile is about it. */
export function noteWaitingTurn(sessionKey: string, own: readonly Message[], at: number): void {
  const messages = own.flatMap((message): Array<[string, Sent]> => {
    const id = hostMessageId(message)
    return id && !isStoppedMessage(sessionKey, id) ? [[id, { held: false, coming: false, files: filesOf(message) }]] : []
  })
  if (messages.length === 0 || turns().has(sessionKey)) return
  const key = stoppedBySession().get(sessionKey)?.checkpointKey ?? checkpointKey(undefined)
  setBounded(turns(), sessionKey, { at, checkpointKey: key, messages: new Map(messages), runs: [] })
}

/** The user goes on with what they stopped last. A Stop that is heard of only now came before. */
export function resumeStoppedTurn(sessionKey: string): void {
  const turn = turns().get(sessionKey)
  const record = stoppedBySession().get(sessionKey)
  const latest = latestStopped(sessionKey)
  if (turn) turn.at = Date.now()
  if (!record || !latest) return
  const messages = new Map([...record.messages].filter(([id]) => latest.ids.includes(id)))
  for (const id of messages.keys()) record.messages.delete(id)
  record.runs = record.runs.filter((run) => !latest.runs.includes(run))
  record.latest = undefined
  setBounded(turns(), sessionKey, {
    at: Date.now(), checkpointKey: record.checkpointKey, messages, runs: latest.runs, resumed: true,
  })
}

/** Cursor answered no mid-turn message of a resumed turn, also when it ended the stopped Run itself: they go out again. */
export function forgetReceiptsOfResumedTurn(sessionKey: string | undefined): void {
  const turn = sessionKey ? turns().get(sessionKey) : undefined
  if (turn?.resumed) for (const id of turn.messages.keys()) forgetEarlySteerOfInbox(sessionKey!, id)
}

export function noteTurnRun(sessionKey: string, run: string): void {
  turns().get(sessionKey)?.runs.push(run)
}

/** Cursor ended the turn by itself. A message it did not take is still to be answered, by a follow-up Run. */
export function endTurnMessages(sessionKey: string | undefined): void {
  if (!sessionKey) return
  turns().get(sessionKey)?.messages.clear()
  if (openSteers(sessionKey).length === 0) turns().delete(sessionKey)
}

/** The user stopped the turn. Every copy of this package hears of it, some late; the first one records it. */
export function stopTurnMessages(sessionKey: string, stoppedAt: number, begunBefore = stoppedAt): void {
  const turn = turns().get(sessionKey)
  if (!turn || turn.at >= begunBefore) return
  turns().delete(sessionKey)
  const before = stoppedBySession().get(sessionKey)
  const latest = latestStopped(sessionKey)
  const messages = before?.messages ?? new Map<string, Sent>()
  const added = new Map([...openSteers(sessionKey), ...turn.messages])
  for (const [id, sent] of added) {
    setBounded(messages, id, sent.waitingAt === undefined ? sent : { ...sent, waitingAt: stoppedAt }, MAX_STOPPED)
  }
  setBounded(stoppedBySession(), sessionKey, {
    at: stoppedAt, checkpointKey: turn.checkpointKey, messages,
    latest: { ids: [...latest?.ids ?? [], ...added.keys()], runs: [...latest?.runs ?? [], ...turn.runs] },
    runs: [...before?.runs ?? [], ...turn.runs].slice(-MAX_STOPPED),
  })
}

/** Cursor took a mid-turn message only while it ended the stopped Run. */
export function noteSteerOfStoppedRun(sessionKey: string, steer: EarlySteer): void {
  const turn = turns().get(sessionKey)
  // The user may have resumed the turn meanwhile.
  const record = turn?.resumed && turn.messages.has(steer.inboxID) ? turn : stoppedBySession().get(sessionKey)
  if (!record) return
  const sent = record.messages.get(steer.inboxID) ?? { held: false, files: [], waitingAt: record.at }
  setBounded(record.messages, steer.inboxID, { ...sent, coming: true }, MAX_STOPPED)
}

export function noteCheckpointedMessages(sessionKey: string | undefined, bytes: Uint8Array): void {
  if (!sessionKey) return
  const key = checkpointKey(bytes)
  for (const record of [turns().get(sessionKey), stoppedBySession().get(sessionKey)]) {
    if (!record || record.checkpointKey === key) continue
    record.checkpointKey = key
    for (const sent of record.messages.values()) if (sent.coming) sent.held = true
  }
}

/** Cursor's conversation went back to a checkpoint from before the latest turn, or from within it (`holdsTurn`). */
export function noteStoppedRollback(sessionKey: string, checkpoint: Uint8Array | undefined, holdsTurn: boolean): void {
  const record = stoppedBySession().get(sessionKey)
  if (!record) return
  record.checkpointKey = checkpointKey(checkpoint)
  if (!holdsTurn) for (const sent of record.messages.values()) sent.held = !!sent.heldAtStart
}

/** Whether the user stopped the latest turn and has sent nothing since. */
export function isTurnStopped(sessionKey: string | undefined): boolean {
  return !!sessionKey && !!latestStopped(sessionKey)
}

export function isStoppedMessage(sessionKey: string | undefined, id: string | undefined): boolean {
  return !!sessionKey && !!id && !!stoppedBySession().get(sessionKey)?.messages.has(id)
}

/** Whether these are results of a turn the user stopped. */
export function isStoppedToolStep(sessionKey: string | undefined, results: ReadonlyArray<{ sessionId: string }>): boolean {
  const runs = sessionKey ? stoppedBySession().get(sessionKey)?.runs : undefined
  return !!runs && results.some((result) => runs.includes(result.sessionId))
}

type Located = { id: string; message: Message; live: boolean; sent: Sent }

function locate(sessionKey: string | undefined, prompt: Prompt, liveStart: number): Located[] {
  const stopped = sessionKey ? stoppedBySession().get(sessionKey)?.messages : undefined
  return stopped ? prompt.flatMap((message, index) => {
    const id = hostMessageId(message)
    const sent = id ? stopped.get(id) : undefined
    if (!id || !sent || (sent.waitingAt !== undefined && !sentMessageSince(sessionKey!, sent.waitingAt))) return []
    return [{ id, message, sent, live: index >= liveStart }]
  }) : []
}

/**
 * The live turn's messages the user stopped. Not one with nothing newer after it: the host sends it again by itself, so
 * it wants an answer after all. `alone`: also then.
 */
export function stoppedLiveMessages(
  sessionKey: string | undefined, prompt: Prompt, liveStart: number, input?: { alone: boolean },
): ReadonlySet<Message> {
  const stopped = new Set(locate(sessionKey, prompt, liveStart).flatMap(({ live, message }) => live ? [message] : []))
  const newest = prompt.map((message) => stopped.has(message)).lastIndexOf(false)
  return input?.alone ? stopped : new Set([...stopped].filter((message) => prompt.indexOf(message) < newest))
}

/** The host's messages with the stopped ones marked in place, for a history sent to Cursor. */
export function markStoppedMessages(sessionKey: string | undefined, prompt: Prompt): Prompt {
  const stopped = new Map(locate(sessionKey, prompt, prompt.length).map((entry) => [entry.message, entry]))
  if (stopped.size === 0) return prompt
  return prompt.map((message) => {
    const entry = stopped.get(message)
    return entry ? { role: "user", content: [{ type: "text", text: stoppedRequestNote([entry]) }] } : message
  })
}

type RunStart = {
  liveStart: number
  /** The one the Run starts from; without it the Run gets the host's history up to the live turn. */
  checkpoint: Uint8Array | undefined
}

/** The stopped messages of the prompt, and whether Cursor holds each when a Run starts so. */
function standing(sessionKey: string | undefined, prompt: Prompt, input: RunStart): Located[] {
  const known = !!sessionKey && stoppedBySession().get(sessionKey)?.checkpointKey === checkpointKey(input.checkpoint)
  const skip = stoppedLiveMessages(sessionKey, prompt, input.liveStart)
  return locate(sessionKey, prompt, input.liveStart).filter(({ live, message }) => !live || skip.has(message))
    .map((entry) => ({ ...entry, sent: { ...entry.sent, held: input.checkpoint?.length ? known && entry.sent.held : !entry.live } }))
}

type StoppedMessages = ReadonlyArray<{ message: Message; sent: Sent }>

const missing = (messages: readonly Located[]): StoppedMessages => messages.filter(({ sent }) => !sent.held && !sent.unnamed)

/** The stopped messages a Run started so lacks. */
export function missingStoppedMessages(sessionKey: string | undefined, prompt: Prompt, input: RunStart): StoppedMessages {
  return missing(standing(sessionKey, prompt, input))
}

/** What a resumed turn asked and a Run started so lacks: it is no longer live once text was shown or a report came. */
export function missingResumedMessages(sessionKey: string, prompt: Prompt, input: RunStart): Message[] {
  const turn = turns().get(sessionKey)
  if (!turn?.resumed || !input.checkpoint?.length) return []
  const known = turn.checkpointKey === checkpointKey(input.checkpoint)
  return prompt.slice(0, input.liveStart).filter((message) => {
    const sent = turn.messages.get(hostMessageId(message) ?? "")
    return sent && !(known && sent.held)
  })
}

/**
 * The stopped messages a Run of the user's next message must hear of, and the record of them for what follows.
 * `tell`: the turn has a message of the user's; a wake leaves them for the next one. `rebuilds`: the Run takes over from
 * a lost one of the same turn.
 */
export function takeStoppedMessages(sessionKey: string, prompt: Prompt, input: RunStart & { tell: boolean; rebuilds: boolean }): StoppedMessages {
  const record = stoppedBySession().get(sessionKey)
  if (!record) return []
  const kept = standing(sessionKey, prompt, input)
  const tell = input.tell || !!turns().get(sessionKey)?.resumed
  // One that goes out live after all is no longer stopped, nor answered.
  for (const message of prompt.slice(input.liveStart)) {
    const id = hostMessageId(message)
    if (!id || !record.messages.has(id) || kept.some((entry) => entry.message === message)) continue
    record.messages.delete(id)
    forgetEarlySteerOfInbox(sessionKey, id)
  }
  const known = !!input.checkpoint?.length && record.checkpointKey === checkpointKey(input.checkpoint)
  for (const sent of record.messages.values()) {
    if (!input.rebuilds) sent.heldAtStart = known && sent.held
    // A Run doesn't bring what its prompt doesn't list.
    sent.coming = false
  }
  for (const { id, sent } of kept) {
    record.messages.set(id, { ...sent, heldAtStart: record.messages.get(id)!.heldAtStart, coming: tell })
  }
  record.checkpointKey = checkpointKey(input.checkpoint)
  if (tell) record.latest = undefined
  return tell ? missing(kept) : []
}

function requestText(message: Message, sent: Sent): string {
  const own = typeof message.content === "string" ? message.content : message.content
    .flatMap((part) => part.type === "text" && !isSystemReminder(part.text) ? [part.text] : []).join("\n")
  const listed = filesOf(message)
  const images = listed.filter((file) => file.image)
  const absent = [...listed.filter((file) => !file.image), ...sent.files.filter((file) => !listed.some(({ name }) => name === file.name))]
  const names = (files: readonly File[]) => files.map((file) => file.name).join(", ")
  const attached = [
    images.length > 0 && `[Attached image: ${names(images)}]`,
    absent.length > 0 && `[Attached, but not included here: ${names(absent)}]`,
  ].filter(Boolean).join("\n")
  return [own, attached].filter(Boolean).join("\n\n")
}

/** What the model hears of messages the user stopped. */
export function stoppedRequestNote(messages: StoppedMessages): string {
  if (messages.length === 0) return ""
  const many = messages.length > 1
  const it = many ? "them" : "it"
  return `<stopped_request>\nThe user sent ${many ? "these messages" : "this message"} earlier and then stopped you. `
    + `${many ? "They are" : "It is"} here only so that you know what was asked. Do not act on ${it} `
    + `unless the user's message below asks you to, goes on with ${it} or answers what you asked about ${it}. `
    + "Work you had begun is not listed here and may have left changes.\n"
    + messages.map(({ message, sent }) => `<message>\n${requestText(message, sent)}\n</message>`).join("\n")
    + "\n</stopped_request>"
}

export function forgetTurnMessages(sessionKey: string): void {
  turns().delete(sessionKey)
}

export function resetStoppedMessagesForTests(): void {
  turns().clear()
  stoppedBySession().clear()
}
