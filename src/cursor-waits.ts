import { trace } from "./debug.js"
import type { CursorSession } from "./session.js"

const AWAIT_TOOL_CALL = "await_tool_call"

/**
 * Cursor runs AwaitShell itself and sends only heartbeats while it waits, so a
 * quiet Run then is not a stall the tool-call ordering should break up.
 */
export function noteCursorWaitStarted(
  session: CursorSession,
  callId: string,
  variant: string,
  args: Record<string, unknown>,
  now = Date.now(),
): void {
  if (variant !== AWAIT_TOOL_CALL) return
  const blockMs = Number(args.block_until_ms)
  if (!Number.isFinite(blockMs) || blockMs <= 0) return
  ;(session.cursorWaits ??= new Map()).set(callId, now + blockMs)
  trace(`cursor wait: callId=${callId.replace(/\r?\n/g, "\\n")} blockUntilMs=${blockMs}`)
}

export function noteCursorWaitEnded(session: CursorSession, callId: string): void {
  session.cursorWaits?.delete(callId)
}

/** When the last Cursor-side wait in flight may end on its own; 0 without one. */
export function cursorWaitsEndAt(session: CursorSession): number {
  let end = 0
  for (const until of session.cursorWaits?.values() ?? []) end = Math.max(end, until)
  return end
}
