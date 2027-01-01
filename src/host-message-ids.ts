import type { LanguageModelV3CallOptions } from "@ai-sdk/provider"
import { createHash } from "node:crypto"
import { trace } from "./debug.js"
import { processShared } from "./process-shared.js"
import { isSystemReminder } from "./protocol/host-tail-note.js"
import { CURSOR_MESSAGE_IDS_OPTION } from "./shared.js"
import { asRecord } from "./values.js"

type Message = LanguageModelV3CallOptions["prompt"][number]
type HostMessage = { id?: unknown; role?: string; content?: unknown }
/** One user message of the host's request. No `id` when the user did not send it. `files`: it has no text of its own. */
type Entry = { id?: string; hash: string; files?: true }

const MAX_SESSIONS = 1_024
const MAX_MESSAGES = 256

/** When the user sent each message, by OpenCode session and message id. OpenCode's own notes have ids too, and are not listed. */
const sentMessages = () => processShared("host-sent-messages.v1", () => new Map<string, Map<string, number>>())
/** No id for one the host says is not the user's; not listed when the host's list doesn't tell. */
const ids = new WeakMap<object, string | undefined>()

export function noteSentMessage(sessionID: string, messageID: string): void {
  const sent = sentMessages().get(sessionID) ?? new Map<string, number>()
  sent.delete(messageID)
  sent.set(messageID, Date.now())
  if (sent.size > MAX_MESSAGES) sent.delete(sent.keys().next().value!)
  sentMessages().delete(sessionID)
  sentMessages().set(sessionID, sent)
  if (sentMessages().size > MAX_SESSIONS) sentMessages().delete(sentMessages().keys().next().value!)
}

/** The id, when the user sent that message. */
export function sentMessageId(sessionID: string | undefined, id: unknown): string | undefined {
  return typeof id === "string" && sessionID && sentMessages().get(sessionID)?.has(id) ? id : undefined
}

export function messageSentSince(sessionID: string, id: string | undefined, at: number): boolean {
  return !!id && (sentMessages().get(sessionID)?.get(id) ?? 0) > at
}

export function sentMessageSince(sessionID: string, at: number): boolean {
  return ([...sentMessages().get(sessionID)?.values() ?? []].at(-1) ?? 0) > at
}

/** Hosts add reminders to a message after the plugin has seen it, so they don't count. */
function contentHash(content: unknown): { hash: string; files?: true } {
  const parts = typeof content === "string" ? [{ type: "text", text: content }] : Array.isArray(content) ? content.map(asRecord) : []
  const text = parts.find((part) => part?.type === "text" && typeof part.text === "string" && part.text && !isSystemReminder(part.text))?.text
  const files = () => parts.flatMap((part) => part?.type === "file" || part?.type === "media"
    ? [part.filename ?? part.mediaType ?? asRecord(part.media)?.mediaType] : [])
  return { hash: createHash("sha256").update(JSON.stringify(text ?? files())).digest("hex").slice(0, 16), ...(text === undefined ? { files: true } : {}) }
}

export function hostMessageEntries(sessionID: string, messages: readonly unknown[]): Entry[] {
  return (messages as readonly HostMessage[]).filter((message) => message.role === "user")
    .map(({ id, content }) => ({ id: sentMessageId(sessionID, id), ...contentHash(content) }))
}

export function setHostMessageId(message: object, id: string | undefined): void {
  ids.set(message, id)
}

export function passHostMessageId(from: object, to: object): void {
  if (ids.has(from)) ids.set(to, ids.get(from))
}

/** OpenCode's own message, such as the notice of a fork or a new working directory. */
export function isHostsOwnMessage(message: object): boolean {
  return ids.has(message) && !ids.get(message)
}

export function hostMessageId(message: object): string | undefined {
  return ids.get(message)
}

/** Gives the prompt's messages their ids, from the list the plugin sent along. A message with an uncertain match gets none. */
export function matchHostMessages(callOptions: LanguageModelV3CallOptions, sessionID: string | undefined): void {
  const listed = callOptions.providerOptions?.cursor?.[CURSOR_MESSAGE_IDS_OPTION]
  if (!Array.isArray(listed)) return
  const entries = listed.map(asRecord).filter((entry): entry is Record<string, unknown> => typeof entry?.hash === "string")
  const byHash = new Map<unknown, { entries: typeof entries; messages: Message[] }>()
  const group = (hash: unknown) => byHash.get(hash) ?? byHash.set(hash, { entries: [], messages: [] }).get(hash)!
  for (const entry of entries) group(entry.hash).entries.push(entry)
  for (const message of callOptions.prompt) if (message.role === "user") group(contentHash(message.content).hash).messages.push(message)
  let unmatched = 0
  for (const { entries, messages } of byHash.values()) {
    if (entries.length !== messages.length) {
      // OpenCode puts a line of text in place of a file the model can't take, so a message of files alone often has no match.
      unmatched += entries.filter((entry) => entry.id && !entry.files).length
      continue
    }
    entries.forEach((entry, index) => setHostMessageId(messages[index]!, typeof entry.id === "string" ? entry.id : undefined))
  }
  if (unmatched) {
    trace(`host message ids: unmatched=${unmatched} of=${entries.filter((entry) => entry.id && !entry.files).length} sessionKey=${sessionID}`)
  }
}
