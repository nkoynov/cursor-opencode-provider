import { expect, spyOn, test } from "bun:test"
import fs from "node:fs"
import { collectAboveLimit, heldBytes } from "../src/memory-limit.js"

const GB = 1024 ** 3

test("collects above 8 GB, at most every five minutes", () => {
  let held = 7.9 * GB
  let collected = 0
  const start = Date.now()
  const at = (minutes: number) => collectAboveLimit(start + minutes * 60_000, () => held, () => { collected++ })
  at(0)
  expect(collected).toBe(0)
  held = 9 * GB
  at(1)
  at(2)
  at(5.4)
  expect(collected).toBe(1)
  at(6)
  expect(collected).toBe(2)
})

test("counts swapped memory on Linux", () => {
  const status = spyOn(fs, "readFileSync").mockReturnValue("VmRSS:\t  10 kB\nVmSwap:\t 2097152 kB\n")
  const rss = spyOn(process.memoryUsage, "rss").mockReturnValue(GB)
  try {
    expect(heldBytes()).toBe(process.platform === "linux" ? 3 * GB : GB)
  } finally {
    status.mockRestore()
    rss.mockRestore()
  }
})
