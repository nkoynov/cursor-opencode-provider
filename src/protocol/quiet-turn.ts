import type { LanguageModelV3CallOptions } from "@ai-sdk/provider"
import { hostTailNote } from "./host-tail-note.js"

export const QUIET_TURN_GUIDANCE =
  "Only in a turn that a scheduled task or a webhook started: when your instructions or its prompt ask for silence and you have nothing to report, end with no text at all, which is a complete turn. " +
  "If an automatic reminder then asks you to continue or respond, end with no text again; only when a message says your previous response had no visible output, answer it with one short line. A message from the user always gets a reply."

/** The reasoning of a step that ends because its message was already answered. OpenCode drops an empty step, and the next turn would send that message again. */
export const ALREADY_ANSWERED = "Already answered."

type Message = LanguageModelV3CallOptions["prompt"][number]

export function endedAsAnswered(message: Message): boolean {
  return message.role === "assistant" && message.content.length === 1
    && message.content[0]!.type === "reasoning" && message.content[0]!.text === ALREADY_ANSWERED
}

/** The model's last answer. A step that ended as already answered is none. */
export function lastAnswerIndex(prompt: readonly Message[]): number {
  return prompt.map((message) => message.role === "assistant" && !endedAsAnswered(message)).lastIndexOf(true)
}

/** Only a top-level session of OpenCode 2: a subagent owes its parent a report. */
export function mayFinishWithoutText(headers: LanguageModelV3CallOptions["headers"]): boolean {
  // Only OpenCode 2 sends both to every provider (one-off calls lack the id); only there does the finish below end the turn.
  return !!headers?.["x-opencode-session"] && !!headers["x-opencode-session-id"] && !headers["x-opencode-parent-session-id"]
}

/**
 * OpenCode 2 asks again after an empty "stop", from 2.7 also after "tool-calls" without calls, then fails the turn.
 * "error" without an error part just ends it.
 */
export const finishWithoutText = (raw: "quiet" | "answered" | "stopped") => ({ unified: "error" as const, raw })

/** How the host's scheduled prompts start. Undefined: every turn of this session needs a reply, as a subagent's does. */
export function quietTurnPromptPrefix(headers: LanguageModelV3CallOptions["headers"]): string | undefined {
  if (!mayFinishWithoutText(headers)) return undefined
  return process.env.CURSOR_QUIET_TURN_PROMPT_PREFIX?.trim() || undefined
}

/** The host's scheduled prompt, with nothing beside it but reminders that host plugins add. */
function isScheduled(message: Message, prefix: string): boolean {
  if (message.role !== "user") return false
  const [first, ...rest] = message.content
  return first?.type === "text" && first.text.startsWith(prefix)
    && rest.every((part) => part.type === "text" && /^\s*<system-reminder>[\s\S]*<\/system-reminder>\s*$/.test(part.text))
}

/** How a background report starts, in any state; a host plugin puts some in `<system-update>`, which can escape them. */
const REPORT = /(?:^|\n|<system-update>)(?:<|&lt;)(?:background-result|subagent|shell|task) \w+="/

/** A scheduled prompt started this turn, and it holds no message or answer of the user and no background report. */
export function mayEndQuietly({ prompt, headers }: Pick<LanguageModelV3CallOptions, "prompt" | "headers">): boolean {
  const prefix = quietTurnPromptPrefix(headers)
  if (!prefix) return false
  const answered = prompt.map((message) => endedAsAnswered(message) || (message.role === "assistant"
    && message.content.some((part) => part.type === "text" && part.text.trim())
    && !message.content.some((part) => part.type === "tool-call"))).lastIndexOf(true)
  const turn = prompt.slice(answered + 1)
  return turn.some((message) => isScheduled(message, prefix)) && turn.every((message) => {
    if (message.role === "tool") return !message.content.some((part) => part.type === "tool-result" && part.toolName === "question")
    return message.role !== "user" || isScheduled(message, prefix) || (!!hostTailNote(message)
      && !message.content.some((part) => part.type === "text" && REPORT.test(part.text.trim())))
  })
}
