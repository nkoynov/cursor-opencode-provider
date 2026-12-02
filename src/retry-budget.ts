import { CursorRetryExhaustedError, type CursorProviderError } from "./errors.js"
import { processShared } from "./process-shared.js"

/** Plain data shared by the plugin and SDK copies, for one logical user turn. */
export type RetryBudget = {
  server: number
  transport: number
  retries: number
  /** Fork: capacity retries, outside the CLI counts but under an explicit maxAttempts. */
  capacity?: number
  /** Fork: failures Cursor sent late in a step, since the host last received a step. */
  lateFailures?: number
  /** Fork: heartbeat-only cuts, also counted as server retries. */
  heartbeatOnly?: number
  stallStartedAt?: number
  /** A plain-text host continuation is admitted only after we requested a host retry. */
  hostRetryPending?: boolean
  hostRetryKey?: string
}

const budgets = () => processShared("run-retry-budgets.v1", () => new Map<string, Map<string, RetryBudget>>())
const MAX_SESSIONS = 1_024
const MAX_TURNS_PER_SESSION = 16

export function newRetryBudget(): RetryBudget {
  return { server: 0, transport: 0, retries: 0 }
}

/** A host retry or tool continuation must not mint a fresh retry allowance. */
export function turnRetryBudget(sessionKey: string | undefined, turnKey: string, continuationKey?: string): RetryBudget {
  if (!sessionKey) return newRetryBudget()
  const sessions = budgets()
  let turns = sessions.get(sessionKey)
  if (!turns) {
    turns = new Map()
  }
  sessions.delete(sessionKey)
  sessions.set(sessionKey, turns)
  const lookup = (key: string): [string, RetryBudget] | undefined => {
    const direct = turns.get(key)
    return direct ? [key, direct] : [...turns].find(([, budget]) => budget.hostRetryKey === key)
  }
  let entry = lookup(turnKey)
  let budget = entry?.[1]
  const currentKey = turnKey
  if (entry) turnKey = entry[0]
  if (!budget && continuationKey !== undefined) {
    entry = lookup(continuationKey)
    const previous = entry?.[1]
    if (previous?.hostRetryPending) {
      budget = previous
      budget.hostRetryKey = currentKey
      turnKey = entry![0]
    }
  }
  if (!budget) {
    budget = newRetryBudget()
  }
  budget.hostRetryPending = false
  turns.delete(turnKey)
  turns.set(turnKey, budget)
  // Abandoned host retries and ephemeral helpers never reach turn_ended.
  // Bound their lookup records; live recovery loops retain their budget object.
  while (turns.size > MAX_TURNS_PER_SESSION) turns.delete(turns.keys().next().value!)
  while (sessions.size > MAX_SESSIONS) sessions.delete(sessions.keys().next().value!)
  return budget
}

export function forgetRetryBudget(sessionKey: string | undefined, budget?: RetryBudget): void {
  if (!sessionKey) return
  const sessions = budgets()
  const turns = sessions.get(sessionKey)
  if (!turns) return
  if (!budget) sessions.delete(sessionKey)
  else {
    for (const [key, value] of turns) if (value === budget) turns.delete(key)
    if (turns.size === 0) sessions.delete(sessionKey)
  }
}

export function endlessRetriesEnabled(): boolean {
  return process.env.CURSOR_ENDLESS_RETRIES === "1" || process.env.CURSOR_ENDLESS_RETRIES === "true"
}

/** Fork: a Run that sent only heartbeats for the whole heartbeat-only limit; it opens no stall window. */
export const HEARTBEAT_ONLY_TIMEOUT = "CURSOR_HEARTBEAT_ONLY_TIMEOUT"

/** CLI's incomplete-stream error is explicitly transport; an idle deadline is server. */
export function retryCategory(failure: CursorProviderError): "server" | "transport" {
  return failure.origin === "transport"
    && failure.code !== "CURSOR_READ_IDLE_TIMEOUT"
    && failure.code !== HEARTBEAT_ONLY_TIMEOUT ? "transport" : "server"
}

/**
 * Only stalls back to back share the stall window: any other failure, a completed step, or a new checkpoint
 * Cursor saved after the window opened, ends it, including on recovery paths that never reserve a retry.
 */
export function noteRunFailure(budget: RetryBudget, failure: CursorProviderError, checkpointAcceptedAt: number | undefined): void {
  const progressed = checkpointAcceptedAt !== undefined && budget.stallStartedAt !== undefined
    && checkpointAcceptedAt > budget.stallStartedAt
  if (progressed || failure.code !== "CURSOR_SEMANTIC_IDLE_TIMEOUT") budget.stallStartedAt = undefined
}

/**
 * Fork: a step the host received from a Run that did not fail is progress too. Cursor saves no
 * checkpoint while it generates images, for dozens of steps and many minutes.
 */
export function noteStepCompleted(budget: RetryBudget): void {
  budget.stallStartedAt = undefined
}

/** Reserve one retry before either reopening locally or handing it to OpenCode. */
export function reserveRetry(budget: RetryBudget, failure: CursorProviderError, maxAttempts?: number, now = Date.now()): void {
  const category = retryCategory(failure)
  const stalled = failure.code === "CURSOR_SEMANTIC_IDLE_TIMEOUT"
  if (!stalled) budget.stallStartedAt = undefined
  const stallExpired = stalled && budget.stallStartedAt !== undefined && now - budget.stallStartedAt >= 180_000
  // Each of these cost the turn the whole limit, so endless retries don't lift their bound.
  const heartbeatOnly = failure.code === HEARTBEAT_ONLY_TIMEOUT
  const heartbeatOnlyExhausted = heartbeatOnly && (budget.heartbeatOnly ?? 0) >= 3
  if (stallExpired || heartbeatOnlyExhausted || (!endlessRetriesEnabled() && (
    budget[category] >= (category === "server" ? 3 : 10)
    || (maxAttempts !== undefined && budget.retries + (budget.capacity ?? 0) >= maxAttempts - 1)
  ))) throw new CursorRetryExhaustedError(budget.retries + 1, failure)
  if (stalled) budget.stallStartedAt ??= now
  if (heartbeatOnly) budget.heartbeatOnly = (budget.heartbeatOnly ?? 0) + 1
  budget[category]++
  budget.retries++
}

export function resetRetryBudgetsForTests(): void {
  budgets().clear()
}
