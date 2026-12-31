import { expect, test } from "bun:test"
import { collectAboveLimit } from "../src/memory-limit.js"

const GB = 1024 ** 3

test("collects above 8 GB, at most every five minutes", () => {
  let held = 7.9 * GB
  let collected = 0
  const at = (minutes: number) => collectAboveLimit(Date.now() + minutes * 60_000, () => held, () => { collected++ })
  at(0)
  expect(collected).toBe(0)
  held = 9 * GB
  at(1)
  at(2)
  at(5.9)
  expect(collected).toBe(1)
  at(6)
  expect(collected).toBe(2)
})
