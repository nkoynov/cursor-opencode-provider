import type { LanguageModelV3CallOptions } from "@ai-sdk/provider"
import { hostNoteBody, isBackgroundResultHostNote } from "./host-notes.js"

// OpenCode appends host notes after tool results: system updates, plan-agent
// reminders, and detached tool media with a synthetic caption.
export const SYSTEM_UPDATE_OPEN = "<system-update>"
export const SYSTEM_UPDATE_CLOSE = "</system-update>"
export const SYSTEM_REMINDER_OPEN = "<system-reminder>"
const SYSTEM_REMINDER_CLOSE = "</system-reminder>"
const TOOL_MEDIA_CAPTION = "Attached media from tool result:"
// OpenCode 2 loads a nested AGENTS.md during a step as a synthetic user message
// of `Instructions from: <absolute path>\n<content>` blocks (the same text
// OpenCode 1 puts in a read's <system-reminder>). No marker reaches the provider.
export const OPENCODE_INSTRUCTIONS = /^Instructions from: (?:\/|[A-Za-z]:[\\/])/
// OpenCode's notes when it goes on with a turn it cut: session/execution/restart.ts, CONTINUE_AFTER_SERVER_RESTART,
// and from 2.7 session/runner/llm.ts, CONTINUE_AFTER_RELOAD.
const CONTINUE_NOTES = new Set([
  "The server restarted while you were working. Continue from where you left off without repeating completed work.",
  "The location reloaded while you were working. The user did not stop the turn or reject the tool use. Continue from where you left off without repeating completed work.",
])
/** Bare, or in the `<system-update>` a host plugin puts around it. */
export const isContinueNote = (text: string): boolean => CONTINUE_NOTES.has(hostNoteBody(text))
export const holdsContinueNote = (message: LanguageModelV3CallOptions["prompt"][number]): boolean =>
  message.role === "user" && message.content.some((part) => part.type === "text" && isContinueNote(part.text))
type HostTailNote = { notes?: string[]; media?: unknown[] }

export function wrappedHostNote(text: string, open: string, close: string): boolean {
  return text.startsWith(open) && text.endsWith(close)
}

export function isHostNoteText(text: string): boolean {
  return wrappedHostNote(text, SYSTEM_UPDATE_OPEN, SYSTEM_UPDATE_CLOSE)
    || OPENCODE_INSTRUCTIONS.test(text)
    || isBackgroundResultHostNote(text)
}

export function isSystemReminder(text: string): boolean {
  return wrappedHostNote(text.trim(), SYSTEM_REMINDER_OPEN, SYSTEM_REMINDER_CLOSE)
}

export function hostTailNote(message: LanguageModelV3CallOptions["prompt"][number]): HostTailNote | undefined {
  if (message.role === "system") return { notes: [message.content] }
  if (message.role !== "user" || !Array.isArray(message.content) || message.content.length === 0) return undefined
  const [first, ...media] = message.content
  if (first?.type === "text" && first.text === TOOL_MEDIA_CAPTION) return { media }
  const texts: string[] = []
  let append = false
  let reminderOnly = false
  for (const part of message.content) {
    if (part.type !== "text") return undefined
    const text = part.text.trim()
    // Such a note is true only where it stands, so a rebuilt history tells it and nothing carries it on.
    if (isSystemReminder(text) || isContinueNote(text)) {
      reminderOnly = true
      continue
    }
    if (isHostNoteText(text)) {
      texts.push(text)
      append = true
      continue
    }
    return undefined
  }
  // Plan-mode reminders must not ride onto the tool result: they would tell
  // Cursor to keep planning after the user already approved execution.
  if (!append) return reminderOnly ? {} : undefined
  return { notes: texts }
}
