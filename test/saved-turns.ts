import { createHash } from "node:crypto"
import { encodeMessage } from "../src/protocol/messages.js"

/** What Cursor saves of an answer: text, a tool call or only reasoning. */
export type SavedStep = "text" | "tool" | "reasoning"

const field = (number: number, bytes: Uint8Array) => {
  const length: number[] = []
  let rest = bytes.length
  for (; rest > 127; rest >>>= 7) length.push((rest & 127) | 128)
  return Uint8Array.from([(number << 3) | 2, ...length, rest, ...bytes])
}
const text = (value: string) => encodeMessage("AssistantMessage", { text: value })
/** ConversationStep: assistant_message (1), tool_call (2), thinking_message (3). */
const STEPS: Record<SavedStep, () => Uint8Array> = {
  text: () => encodeMessage("ConversationStep", { assistant_message: { text: "Some text" } }),
  tool: () => field(2, field(8, text("notes.txt"))),
  reasoning: () => field(3, text("Hmm")),
}

/** Cursor's state with one more turn: each turn (8), its user message and its steps by blob id, as Cursor sends them. `inline`: each part is its own id. */
export function withTurn(state: Uint8Array, user: string, steps: readonly SavedStep[], inline = false): { state: Uint8Array; blobs: Array<{ blob_id: Uint8Array; blob_data: Uint8Array }> } {
  const blobs: Array<{ blob_id: Uint8Array; blob_data: Uint8Array }> = []
  const save = (blob_data: Uint8Array) => {
    if (inline) return blob_data
    const blob_id = Uint8Array.from(createHash("sha256").update(blob_data).digest())
    blob_id[0] = 0xff
    blobs.push({ blob_id, blob_data })
    return blob_id
  }
  const agentTurn = [field(1, save(encodeMessage("UserMessage", { text: user }))), ...steps.map((step) => field(2, save(STEPS[step]())))]
  const turn = save(field(1, Buffer.concat(agentTurn)))
  return { state: Uint8Array.from([...state, ...field(8, turn)]), blobs }
}
