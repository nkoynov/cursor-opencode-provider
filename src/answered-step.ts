import type { LanguageModelV3CallOptions } from "@ai-sdk/provider"
import { peekModelFallbackStop } from "./model-fallback.js"
import { processShared } from "./process-shared.js"
import { holdsContinueNote } from "./protocol/host-tail-note.js"
import { mayFinishWithoutText } from "./protocol/quiet-turn.js"

const MAX_SESSIONS = 1_024

/** When the user last stopped or resumed each session, or its history was last found changed. `floor`: the latest of those no longer listed. */
const interventions = () => processShared("user-interventions.v1", () => ({ floor: 0, at: new Map<string, number>() }))

export function noteUserIntervention(sessionKey: string, at: number): void {
  const known = interventions()
  const latest = Math.max(at, known.at.get(sessionKey) ?? 0)
  known.at.delete(sessionKey)
  known.at.set(sessionKey, latest)
  if (known.at.size <= MAX_SESSIONS) return
  const [oldest, time] = known.at.entries().next().value!
  known.floor = Math.max(known.floor, time)
  known.at.delete(oldest)
}

/**
 * Whether a step made only of what the model has answered may end without a word. `answeredIn`: for each message or
 * notice in it, when the Run that ended on an answer to it was asked for. A Stop or T3's Resume since then may be what
 * the step is about, and a Resume always gets a Run or an answer. Nor may a turn stay cut that OpenCode goes on with.
 */
export function mayEndSilently(
  sessionKey: string, { headers, prompt }: Pick<LanguageModelV3CallOptions, "headers" | "prompt">, answeredIn: ReadonlyArray<number | undefined>,
): boolean {
  return mayFinishWithoutText(headers) && !peekModelFallbackStop(sessionKey)
    && !prompt.slice(prompt.map(({ role }) => role === "assistant" || role === "tool").lastIndexOf(true) + 1).some(holdsContinueNote)
    && answeredIn.every((asked) => asked !== undefined && !steppedInSince(sessionKey, asked))
}

export function steppedInSince(sessionKey: string, askedAt: number): boolean {
  const { floor, at } = interventions()
  return askedAt <= (at.get(sessionKey) ?? floor)
}

export function resetUserInterventionsForTests(): void {
  interventions().floor = 0
  interventions().at.clear()
}
