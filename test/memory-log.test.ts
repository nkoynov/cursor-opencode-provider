import { expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"

test("logs one line a minute with what the conversations hold", () => {
  const root = mkdtempSync(join(tmpdir(), "cursor-memory-log-"))
  try {
    const file = join(root, "debug.log")
    const src = resolve(import.meta.dir, "../src")
    const result = spawnSync(process.execPath, ["-e", `
      const { logMemory } = await import(${JSON.stringify(join(src, "memory-log.ts"))})
      const { setConversationBlob } = await import(${JSON.stringify(join(src, "protocol/blob-store.ts"))})
      setConversationBlob("a", Uint8Array.of(1), new Uint8Array(3 * 1048576))
      setConversationBlob("b", Uint8Array.of(2), new Uint8Array(2 * 1048576))
      const now = Date.now()
      logMemory(now)
      logMemory(now + 1_000)
      logMemory(now + 60_000)
    `], { env: { ...process.env, CURSOR_PROVIDER_DEBUG: "1", CURSOR_PROVIDER_DEBUG_FILE: file }, encoding: "utf8" })
    expect(result.status, result.stderr).toBe(0)
    const lines = readFileSync(file, "utf8").split("\n").filter((line) => line.includes("memory: "))
    expect(lines).toHaveLength(2)
    expect(lines[0]).toMatch(/rssMB=\d+ .*heapUsedMB=\d+ .*conversations=2 blobs=2 blobMB=5 copies=1 pendingSaves=0/)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
