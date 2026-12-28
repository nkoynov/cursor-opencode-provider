import type { LanguageModelV3CallOptions, LanguageModelV3Prompt } from "@ai-sdk/provider"
import { hostMessageEntries, noteSentMessage, sentMessageId } from "../src/host-message-ids.js"
import { hookPrompt } from "../src/opencode2/compaction-hook.js"
import { processShared } from "../src/process-shared.js"
import { CURSOR_COMPACTION_OPTION, CURSOR_MESSAGE_IDS_OPTION } from "../src/shared.js"

/** A message as OpenCode stores it. `note`: OpenCode's own, which has an id too. */
export type HostMessage = { id: string; message: LanguageModelV3Prompt[number]; note?: boolean }

const part = (value: Record<string, unknown>) =>
  value.type === "tool-call" ? { type: "tool-call", id: value.toolCallId, name: value.toolName, input: value.input }
  : value.type === "tool-result" ? { type: "tool-result", id: value.toolCallId, name: value.toolName,
      result: { type: (value.output as { type: string }).type === "text" ? "text" : "error", value: (value.output as { value: string }).value } }
  : value

/** The call OpenCode 2 makes with these messages, the plugin's hooks included. */
export function hostCall(
  sessionID: string, messages: readonly HostMessage[], cursor: Record<string, unknown> = {},
): Pick<LanguageModelV3CallOptions, "prompt" | "providerOptions"> {
  for (const { id, message, note } of messages) if (message.role === "user" && !note && !sentMessageId(sessionID, id)) noteSentMessage(sessionID, id)
  const listed = messages.map(({ id, message }) => ({ id, role: message.role,
    content: typeof message.content === "string" ? [{ type: "text", text: message.content }] : (message.content as unknown as Record<string, unknown>[]).map(part) }))
  return (cursor[CURSOR_COMPACTION_OPTION]
    ? { prompt: hookPrompt([], listed, sessionID), providerOptions: { cursor } }
    : { prompt: structuredClone(messages.map(({ message }) => message)),
        providerOptions: { cursor: { ...cursor, [CURSOR_MESSAGE_IDS_OPTION]: hostMessageEntries(sessionID, listed) } } }) as never
}

export const forgetSentMessages = () => processShared("host-sent-messages.v1", () => new Map()).clear()
