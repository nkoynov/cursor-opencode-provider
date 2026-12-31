import type { CursorSession, PendingExec } from "./session.js"

/**
 * Cursor counts its execs from 0 again on every Run, and `replaceStream` opens further Runs on one session. The
 * session part of a host call id is therefore the session's id, from the second Run on with `-r<n>`.
 */
export function callScope(session: Pick<CursorSession, "sessionId" | "runsOpened">): string {
  const runs = session.runsOpened ?? 1
  return runs > 1 ? `${session.sessionId}-r${runs}` : session.sessionId
}

/** The session a call scope belongs to. */
export function scopeSessionId(scope: string): string {
  return scope.replace(/-r\d+$/, "")
}

export function hostCallId(scope: string, execId: number): string {
  return `cursor_${scope}_${execId}`
}

/** The scope a pending call was registered under, which stays when a later Run opens beside it. */
export function pendingScope(session: Pick<CursorSession, "sessionId">, pending: PendingExec): string {
  return pending.scope ?? session.sessionId
}

/** The pending call a host result belongs to; one of an earlier Run's calls can have the same exec id. */
export function pendingForResult(
  session: Pick<CursorSession, "sessionId" | "pending">,
  result: { sessionId: string; execId: number },
): PendingExec | undefined {
  const pending = session.pending.get(result.execId)
  return pending && pendingScope(session, pending) === result.sessionId ? pending : undefined
}
