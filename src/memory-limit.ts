import { readFileSync } from "node:fs"
import { trace } from "./debug.js"
import { processShared } from "./process-shared.js"

const COLLECT_ABOVE_BYTES = 8 * 1024 ** 3
const COLLECT_EVERY_MS = 5 * 60_000
const shared = processShared("memory-limit.v1", () => ({ collectedAt: 0 }))
const bun = (globalThis as { Bun?: { gc(force: boolean): void } }).Bun

/** `rss` leaves out what was swapped. */
function heldBytes(): number {
  const rss = process.memoryUsage.rss()
  if (process.platform !== "linux") return rss
  try {
    return rss + Number(/^VmSwap:\s+(\d+)/m.exec(readFileSync("/proc/self/status", "utf8"))?.[1] ?? 0) * 1024
  } catch {
    return rss
  }
}

/** Bun's own full collection waits until the heap has grown by more than half, which is several GB on a big one. */
export function collectAboveLimit(now = Date.now(), held = heldBytes, collect = bun && (() => bun.gc(true))): void {
  if (!collect || now - shared.collectedAt < COLLECT_EVERY_MS) return
  const before = held()
  if (before < COLLECT_ABOVE_BYTES) return
  shared.collectedAt = now
  const start = performance.now()
  collect()
  const mb = (bytes: number) => Math.round(bytes / 1_048_576)
  trace(`memory: collected beforeMB=${mb(before)} afterMB=${mb(held())} pauseMs=${Math.round(performance.now() - start)}`)
}
