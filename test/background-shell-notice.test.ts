import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createManagedTerminal, type ManagedTerminal } from "../src/terminal-runner.js"
import { runtimeLayout } from "../src/runtime-files.js"
import {
  CURSOR_TIMEOUT_BACKGROUND,
  captureCursorShellFailure,
  captureCursorShellResult,
  capturedCursorShellOutcome,
  consumeCursorShellResult,
  cursorShellExitCode,
  forgetCursorShellOutcome,
  registerCursorShellCall,
  resetCursorShellCalls,
  type CursorShellPolicy,
} from "../src/shell-timeout.js"
import {
  AWAIT_GRACE_MS,
  BUSY_SETTLE_MS,
  KILL_SETTLE_MS,
  MAX_HOLD_MS,
  RUNNER_GONE_GRACE_MS,
  STOPPED_HOLD_MS,
  TARGETED_STOP_MS,
  backgroundShellNoticesSupported,
  forgetBackgroundShells,
  noteAgentShellCommand,
  noteAgentShellCommandEnded,
  noteSessionExecution,
  parseKillCommand,
  pollBackgroundShells,
  recordBackgroundShellRead,
  registerBackgroundShellNotifier,
  resetBackgroundShellNotices,
  watchBackgroundShell,
  type BackgroundShellNote,
} from "../src/background-shell-notice.js"

const SHELL_ID = 4242
const LIVE_PID = process.pid
// Above Linux's pid_max and macOS's pid range, so never a live process.
const GONE_PID = 2_000_000_000

let dir: string
let notes: BackgroundShellNote[]
const notifier = async (note: BackgroundShellNote) => {
  notes.push(note)
}

type RecordFields = {
  status?: string
  output?: string
  exitCode?: number | "unknown"
  elapsedMs?: number
  storageFailed?: boolean
  footer?: boolean
  after?: string
}

// The supervisor's record: a fixed-width header, the output, then the completion footer.
function terminalFile(pid: number, input: RecordFields = {}, shellId = SHELL_ID): string {
  const file = join(dir, `${shellId}.txt`)
  const status = input.status ?? "running"
  const header = [
    "---",
    `pid: ${pid}`,
    'cwd: "/work"',
    'command: "sleep 90; echo done"',
    `status: ${status.padEnd(9)}`,
    "started_at: 2026-10-07T10:00:00Z",
    `running_for_ms: ${"0".padEnd(15)}`,
    "---",
    "",
  ].join("\n")
  const lost = input.exitCode === "unknown"
  const footer = status === "running" || input.footer === false
    ? ""
    : `\n---\nexit_code: ${input.exitCode ?? 0}\n`
      + (lost ? "" : `elapsed_ms: ${input.elapsedMs ?? 90_000}\n`)
      + "ended_at: 2026-10-07T10:01:30Z\n"
      + (input.storageFailed ? "output_storage_failed: true\n" : "")
      + "---\n"
  writeFileSync(file, header + (input.output ?? "") + footer + (input.after ?? ""))
  return file
}

function watch(pid: number, file: string, now = 0, sessionID = "ses_a") {
  watchBackgroundShell({ sessionID, shellId: SHELL_ID, pid, file, command: "sleep 90; echo done", notifier, now })
}

beforeEach(() => {
  resetBackgroundShellNotices({ manualPolling: true })
  dir = mkdtempSync(join(tmpdir(), "cursor-bg-notice-"))
  notes = []
  registerBackgroundShellNotifier(notifier)
})

afterEach(() => {
  resetBackgroundShellNotices()
  rmSync(dir, { recursive: true, force: true })
})

describe("background shell notices", () => {
  test("posts OpenCode's shell note once the supervisor finishes the record", async () => {
    const file = terminalFile(LIVE_PID)
    watch(LIVE_PID, file)
    noteSessionExecution("ses_a", "succeeded")
    pollBackgroundShells(1000)
    expect(notes).toEqual([])

    terminalFile(LIVE_PID, { status: "succeeded", output: "step 1\ndone\n" })
    pollBackgroundShells(2000)
    await Promise.resolve()
    expect(notes).toHaveLength(1)
    const [note] = notes
    expect(note!.sessionID).toBe("ses_a")
    expect(note!.resume).toBeUndefined()
    expect(note!.description).toBe("sleep 90; echo done")
    expect(note!.metadata).toEqual({ source: "shell", shellID: String(SHELL_ID), state: "completed", exit: 0, file })
    expect(note!.text).toBe([
      "<system-update>",
      `<shell id="${SHELL_ID}" state="completed" command="sleep 90; echo done">`,
      `Background shell ${SHELL_ID} finished with exit code 0 after 1m 30s.`,
      `Its output (also in ${file}):`,
      "step 1",
      "done",
      "</shell>",
      "</system-update>",
    ].join("\n"))
    pollBackgroundShells(3000)
    expect(notes).toHaveLength(1)
  })

  test("only watches a record named after its shell id", () => {
    const file = join(dir, `${LIVE_PID}.txt`)
    writeFileSync(file, "")
    watchBackgroundShell({ sessionID: "ses_a", shellId: SHELL_ID, pid: LIVE_PID, file, command: "x", notifier, now: 0 })
    noteSessionExecution("ses_a", "succeeded")
    pollBackgroundShells(MAX_HOLD_MS * 2)
    expect(notes).toEqual([])
  })

  test("reports a failing command's exit code and a stopped one as cancelled", () => {
    const failed = terminalFile(LIVE_PID, { status: "failed", exitCode: 3, elapsedMs: 4200, output: "boom\n" })
    watch(LIVE_PID, failed)
    noteSessionExecution("ses_a", "succeeded")
    pollBackgroundShells(1000)
    expect(notes[0]!.text).toContain(`Background shell ${SHELL_ID} failed with exit code 3 after 4s.`)
    expect(notes[0]!.metadata.exit).toBe(3)

    const aborted = terminalFile(LIVE_PID, { status: "aborted", exitCode: 143, elapsedMs: 12_000 })
    watch(LIVE_PID, aborted)
    noteSessionExecution("ses_a", "succeeded")
    pollBackgroundShells(2000)
    expect(notes[1]!.text).toContain(`state="cancelled"`)
    expect(notes[1]!.text).toContain(`Background shell ${SHELL_ID} was stopped after 12s (exit code 143).`)
    expect(notes[1]!.text).toContain(`It printed no output. Output file: ${aborted}`)
  })

  test("waits for the footer the supervisor writes after the final status", () => {
    const file = terminalFile(LIVE_PID, { status: "failed", output: "boom\n", footer: false })
    watch(LIVE_PID, file)
    noteSessionExecution("ses_a", "succeeded")
    pollBackgroundShells(1000)
    expect(notes).toEqual([])
    terminalFile(LIVE_PID, { status: "failed", exitCode: 2, output: "boom\n" })
    pollBackgroundShells(2000)
    expect(notes[0]!.text).toContain(`failed with exit code 2 after 1m 30s.`)
  })

  test("takes a final status without a footer once the supervisor is gone", () => {
    const file = terminalFile(GONE_PID, { status: "failed", output: "boom\n", footer: false })
    watch(GONE_PID, file)
    noteSessionExecution("ses_a", "succeeded")
    pollBackgroundShells(1000)
    expect(notes[0]!.text).toContain(`Background shell ${SHELL_ID} has failed after`)
    expect(notes[0]!.metadata.exit).toBeUndefined()
  })

  test("reports a record finalized for a lost supervisor as an error without an exit code", () => {
    const output = "partial\n\n[Terminal supervisor stopped before the command finished; its exit status is unknown.]\n"
    const file = terminalFile(GONE_PID, { status: "aborted", exitCode: "unknown", output })
    watch(GONE_PID, file)
    noteSessionExecution("ses_a", "succeeded")
    pollBackgroundShells(1000)
    expect(notes).toHaveLength(1)
    expect(notes[0]!.text).toContain(`state="error"`)
    expect(notes[0]!.text).toContain(`Background shell ${SHELL_ID} ended without reporting an exit code`)
    expect(notes[0]!.text).toContain("partial\n")
    expect(notes[0]!.text).not.toContain("exit_code")
    expect(notes[0]!.metadata.exit).toBeUndefined()
  })

  test("says when the record's output could not be stored completely", () => {
    const file = terminalFile(LIVE_PID, { status: "aborted", exitCode: 1, storageFailed: true, output: "some\n" })
    watch(LIVE_PID, file)
    noteSessionExecution("ses_a", "succeeded")
    pollBackgroundShells(1000)
    expect(notes[0]!.text).toContain(`(exit code 1).\nIts output could not be stored completely.\nIts output (also in ${file}):\nsome\n</shell>`)
    expect(notes[0]!.text).not.toContain("output_storage_failed")
  })

  test("drops the note when the session read the finished record", () => {
    const file = terminalFile(LIVE_PID, { status: "succeeded" })
    watch(LIVE_PID, file)
    expect(recordBackgroundShellRead(file, "ses_other", { now: 500 })).toBe(false)
    // Only the read that replaces the note says so: a history rebuild would lose it.
    expect(recordBackgroundShellRead(file, "ses_a", { now: 500 })).toBe(true)
    expect(recordBackgroundShellRead(file, "ses_a", { now: 600 })).toBe(false)
    noteSessionExecution("ses_a", "succeeded")
    pollBackgroundShells(MAX_HOLD_MS * 2)
    expect(notes).toEqual([])
    pollBackgroundShells(MAX_HOLD_MS * 3)
    expect(notes).toEqual([])
  })

  test("a ranged read stands in for the note only when it shows the status line or the exit footer", () => {
    // Lines 1-8 header (status on 5), 9-38 output, 41 exit_code.
    const output = Array.from({ length: 30 }, (_, i) => `l${i + 1}`).join("\n") + "\n"
    const file = terminalFile(LIVE_PID, { status: "succeeded", output })
    const cases: Array<[{ offset?: number; limit?: number }, boolean]> = [
      [{ offset: 20, limit: 5 }, false],
      [{ offset: 30 }, true],
      [{ offset: 1, limit: 6 }, true],
      [{ offset: 5, limit: 1 }, true],
      [{ offset: 6, limit: 10 }, false],
      [{ offset: 41, limit: 1 }, true],
      [{ offset: 60 }, false],
      [{ limit: 3 }, false],
    ]
    for (const [range, shown] of cases) {
      notes.length = 0
      watch(LIVE_PID, file)
      noteSessionExecution("ses_a", "succeeded")
      const endRead = recordBackgroundShellRead(file, "ses_a", { ...range, now: 0 })
      pollBackgroundShells(AWAIT_GRACE_MS)
      expect({ range, notes: notes.length, endRead }).toEqual({ range, notes: shown ? 0 : 1, endRead: shown })
    }
  })

  test("finds the exit footer for a ranged read when a descendant wrote after it", () => {
    // Lines 1-8 header, 9-38 output, 41 exit_code, 45 "late".
    const output = Array.from({ length: 30 }, (_, i) => `l${i + 1}`).join("\n") + "\n"
    const file = terminalFile(LIVE_PID, { status: "succeeded", output, after: "late\n" })
    const cases: Array<[{ offset?: number; limit?: number }, boolean]> = [
      [{ offset: 41, limit: 1 }, true],
      [{ offset: 42, limit: 1 }, false],
      [{ offset: 45 }, false],
      [{ offset: 39 }, true],
    ]
    for (const [range, shown] of cases) {
      notes.length = 0
      watch(LIVE_PID, file)
      noteSessionExecution("ses_a", "succeeded")
      recordBackgroundShellRead(file, "ses_a", { ...range, now: 0 })
      pollBackgroundShells(AWAIT_GRACE_MS)
      expect({ range, notes: notes.length }).toEqual({ range, notes: shown ? 0 : 1 })
    }
  })

  test("keeps output a descendant wrote after the exit footer", () => {
    const file = terminalFile(LIVE_PID, { status: "succeeded", output: "early\n", after: "late\n" })
    watch(LIVE_PID, file)
    noteSessionExecution("ses_a", "succeeded")
    pollBackgroundShells(1000)
    expect(notes[0]!.text).toContain(`finished with exit code 0 after 1m 30s.\nIts output (also in ${file}):\nearly\nlate\n</shell>`)
  })

  test("finds the exit code behind a lot of output written after the footer", () => {
    const after = "x".repeat(99) + "\n"
    const file = terminalFile(LIVE_PID, { status: "failed", exitCode: 5, output: "start\n", after: after.repeat(2000) })
    watch(LIVE_PID, file)
    noteSessionExecution("ses_a", "succeeded")
    pollBackgroundShells(1000)
    expect(notes[0]!.text).toContain(`failed with exit code 5 after 1m 30s.\nLast 20 lines of its output`)
  })

  test("another session's read neither drops nor holds the note", () => {
    const file = terminalFile(LIVE_PID, { status: "succeeded" })
    watch(LIVE_PID, file)
    noteSessionExecution("ses_a", "succeeded")
    recordBackgroundShellRead(file, "ses_other", { now: 1000 })
    pollBackgroundShells(1000)
    expect(notes).toHaveLength(1)
  })

  test("waits while the record is being read, then posts when no read saw the end", () => {
    const file = terminalFile(LIVE_PID)
    watch(LIVE_PID, file)
    noteSessionExecution("ses_a", "succeeded")
    recordBackgroundShellRead(file, "ses_a", { now: 1000 })
    terminalFile(LIVE_PID, { status: "succeeded" })
    pollBackgroundShells(1000 + AWAIT_GRACE_MS - 1)
    expect(notes).toEqual([])
    pollBackgroundShells(1000 + AWAIT_GRACE_MS)
    expect(notes).toHaveLength(1)
  })

  test("a read that starts on the finished record during the wait drops the note", () => {
    const file = terminalFile(LIVE_PID)
    watch(LIVE_PID, file)
    noteSessionExecution("ses_a", "succeeded")
    recordBackgroundShellRead(file, "ses_a", { now: 1000 })
    terminalFile(LIVE_PID, { status: "succeeded" })
    pollBackgroundShells(1500)
    recordBackgroundShellRead(file, "ses_a", { now: 1600 })
    pollBackgroundShells(10_000)
    expect(notes).toEqual([])
  })

  test("reads that never show the end hold the note no longer than the cap", () => {
    const output = Array.from({ length: 30 }, (_, i) => `l${i + 1}`).join("\n") + "\n"
    const file = terminalFile(LIVE_PID, { status: "succeeded", output })
    watch(LIVE_PID, file)
    noteSessionExecution("ses_a", "succeeded")
    for (let t = 1000; t < 1000 + MAX_HOLD_MS; t += 1000) {
      recordBackgroundShellRead(file, "ses_a", { offset: 10, limit: 1, now: t })
      pollBackgroundShells(t)
    }
    expect(notes).toEqual([])
    recordBackgroundShellRead(file, "ses_a", { offset: 10, limit: 1, now: 1000 + MAX_HOLD_MS })
    pollBackgroundShells(1000 + MAX_HOLD_MS)
    expect(notes).toHaveLength(1)
  })

  test("mid-turn, a note waits for the model to await a command that ended quickly", () => {
    const file = terminalFile(LIVE_PID, { status: "succeeded" })
    watch(LIVE_PID, file)
    pollBackgroundShells(1000)
    pollBackgroundShells(1000 + BUSY_SETTLE_MS - 1)
    expect(notes).toEqual([])
    pollBackgroundShells(1000 + BUSY_SETTLE_MS)
    expect(notes).toHaveLength(1)
    expect(notes[0]!.resume).toBeUndefined()
  })

  test("a note held over a turn the user stopped waits for their next message", () => {
    const file = terminalFile(LIVE_PID, { status: "succeeded" })
    watch(LIVE_PID, file)
    pollBackgroundShells(1000)
    expect(notes).toEqual([])
    noteSessionExecution("ses_a", "interrupted")
    pollBackgroundShells(1500)
    expect(notes).toHaveLength(1)
    expect(notes[0]!.resume).toBe(false)
  })

  test("execution events count only for a session with a watched shell", () => {
    noteSessionExecution("ses_a", "interrupted")
    const file = terminalFile(LIVE_PID, { status: "succeeded" })
    watch(LIVE_PID, file)
    pollBackgroundShells(1000)
    expect(notes).toEqual([])
    pollBackgroundShells(1000 + BUSY_SETTLE_MS)
    expect(notes).toHaveLength(1)
    expect(notes[0]!.resume).toBeUndefined()

    noteSessionExecution("ses_a", "interrupted")
    watch(LIVE_PID, file, 2000)
    pollBackgroundShells(3000)
    expect(notes).toHaveLength(1)
  })

  test("a turn ending lets a held note go at once", () => {
    const file = terminalFile(LIVE_PID, { status: "succeeded" })
    watch(LIVE_PID, file)
    pollBackgroundShells(1000)
    noteSessionExecution("ses_a", "succeeded")
    pollBackgroundShells(1500)
    expect(notes).toHaveLength(1)
    expect(notes[0]!.resume).toBeUndefined()
  })

  test("a supervisor gone without finishing its record is reported after a grace period", () => {
    const file = terminalFile(GONE_PID, { output: "partial\n" })
    watch(GONE_PID, file)
    noteSessionExecution("ses_a", "succeeded")
    pollBackgroundShells(1000)
    pollBackgroundShells(1000 + RUNNER_GONE_GRACE_MS - 1)
    expect(notes).toEqual([])
    pollBackgroundShells(1000 + RUNNER_GONE_GRACE_MS)
    expect(notes).toHaveLength(1)
    expect(notes[0]!.text).toContain(`state="error"`)
    expect(notes[0]!.text).toContain("ended without reporting an exit code")
    expect(notes[0]!.text).toContain("partial")
  })

  test("keeps the last lines of long output", () => {
    const output = Array.from({ length: 100 }, (_, i) => `line ${i + 1}`).join("\n") + "\n"
    const file = terminalFile(LIVE_PID, { status: "succeeded", output })
    watch(LIVE_PID, file)
    noteSessionExecution("ses_a", "succeeded")
    pollBackgroundShells(1000)
    const text = notes[0]!.text
    expect(text).toContain(`Last 20 lines of its output (full output in ${file}):`)
    expect(text).toContain("line 81\n")
    expect(text).toContain("line 100\n</shell>")
    expect(text).not.toContain("line 80\n")
  })

  test("escapes the command attribute", () => {
    const file = terminalFile(LIVE_PID, { status: "succeeded" })
    watchBackgroundShell({ sessionID: "ses_a", shellId: SHELL_ID, pid: LIVE_PID, file, command: 'echo "a" <b>\nnext & more', notifier, now: 0 })
    noteSessionExecution("ses_a", "succeeded")
    pollBackgroundShells(1000)
    expect(notes[0]!.text).toContain('command="echo &quot;a&quot; &lt;b>&#10;next &amp; more">')
  })

  test("posts through another live notifier once the registering setup is gone", () => {
    resetBackgroundShellNotices({ manualPolling: true })
    const first: BackgroundShellNote[] = []
    const second: BackgroundShellNote[] = []
    const disposeFirst = registerBackgroundShellNotifier(async (note) => void first.push(note))
    const file = terminalFile(LIVE_PID, { status: "succeeded" })
    watchBackgroundShell({ sessionID: "ses_a", shellId: SHELL_ID, pid: LIVE_PID, file, command: "x", notifier: async (note) => void first.push(note), now: 0 })
    disposeFirst()
    noteSessionExecution("ses_a", "succeeded")
    pollBackgroundShells(1000)
    expect(first).toEqual([])
    registerBackgroundShellNotifier(async (note) => void second.push(note))
    pollBackgroundShells(2000)
    expect(second).toHaveLength(1)
    expect(backgroundShellNoticesSupported()).toBe(true)
  })

  test("forgets a deleted session's shells", () => {
    const file = terminalFile(LIVE_PID, { status: "succeeded" })
    watch(LIVE_PID, file)
    forgetBackgroundShells("ses_a")
    pollBackgroundShells(MAX_HOLD_MS)
    expect(notes).toEqual([])
  })

  test("a failed post is retried once", async () => {
    resetBackgroundShellNotices({ manualPolling: true })
    let calls = 0
    const failing = async () => {
      calls++
      throw new Error("session not found")
    }
    registerBackgroundShellNotifier(failing)
    const file = terminalFile(LIVE_PID, { status: "succeeded" })
    watchBackgroundShell({ sessionID: "ses_a", shellId: SHELL_ID, pid: LIVE_PID, file, command: "x", notifier: failing, now: 0 })
    noteSessionExecution("ses_a", "succeeded")
    pollBackgroundShells(1000)
    await Bun.sleep(0)
    pollBackgroundShells(2000)
    await Bun.sleep(0)
    pollBackgroundShells(3000)
    await Bun.sleep(0)
    expect(calls).toBe(2)
  })

  test("a post that fails after its session was deleted, or after a newer watch of the record, is not retried", async () => {
    for (const replace of [false, true]) {
      resetBackgroundShellNotices({ manualPolling: true })
      let calls = 0
      let reject!: (error: Error) => void
      const pending = async () => {
        calls++
        if (calls === 1) await new Promise((_, fail) => { reject = fail })
      }
      registerBackgroundShellNotifier(pending)
      const file = terminalFile(LIVE_PID, { status: "succeeded" })
      watchBackgroundShell({ sessionID: "ses_a", shellId: SHELL_ID, pid: LIVE_PID, file, command: "x", notifier: pending, now: 0 })
      noteSessionExecution("ses_a", "succeeded")
      pollBackgroundShells(1000)
      if (replace) watchBackgroundShell({ sessionID: "ses_a", shellId: SHELL_ID, pid: LIVE_PID, file: terminalFile(LIVE_PID), command: "y", notifier: pending, now: 1500 })
      else forgetBackgroundShells("ses_a")
      reject(new Error("gone"))
      await Bun.sleep(0)
      noteSessionExecution("ses_a", "succeeded")
      pollBackgroundShells(2000)
      await Bun.sleep(0)
      expect({ replace, calls }).toEqual({ replace, calls: 1 })
    }
  })

  test.skipIf(process.platform !== "linux")("a session's turn starting while its note posts is still seen", async () => {
    resetBackgroundShellNotices({ manualPolling: true })
    let reject!: (error: Error) => void
    const posted: BackgroundShellNote[] = []
    let first = true
    const flaky = async (note: BackgroundShellNote) => {
      if (first) { first = false; await new Promise((_, fail) => { reject = fail }) }
      posted.push(note)
    }
    registerBackgroundShellNotifier(flaky)
    const file = terminalFile(LIVE_PID)
    watchBackgroundShell({ sessionID: "ses_a", shellId: SHELL_ID, pid: LIVE_PID, file, command: "x", notifier: flaky, now: 0 })
    noteAgentShellCommand("ses_a", "call_kill", "fuser -k 8000/tcp", 1000)
    noteAgentShellCommandEnded("call_kill", 1100)
    terminalFile(LIVE_PID, { status: "failed", exitCode: 137 })
    noteSessionExecution("ses_a", "succeeded")
    pollBackgroundShells(1500)
    noteSessionExecution("ses_a", "started")
    reject(new Error("busy"))
    await Bun.sleep(0)
    pollBackgroundShells(2500)
    await Bun.sleep(0)
    expect(posted).toEqual([])
    noteSessionExecution("ses_a", "succeeded")
    pollBackgroundShells(3500)
    await Bun.sleep(0)
    expect(posted).toHaveLength(1)
    expect(posted[0]!.resume).toBe(false)
  })

  test.skipIf(process.platform !== "linux")("a retried post keeps the stopped shell's resume: false", async () => {
    resetBackgroundShellNotices({ manualPolling: true })
    const posted: BackgroundShellNote[] = []
    let fail = true
    const flaky = async (note: BackgroundShellNote) => {
      if (fail) { fail = false; throw new Error("busy") }
      posted.push(note)
    }
    registerBackgroundShellNotifier(flaky)
    const file = terminalFile(LIVE_PID)
    watchBackgroundShell({ sessionID: "ses_a", shellId: SHELL_ID, pid: LIVE_PID, file, command: "x", notifier: flaky, now: 0 })
    noteAgentShellCommand("ses_a", "call_kill", "fuser -k 8000/tcp", 1000)
    noteAgentShellCommandEnded("call_kill", 1100)
    terminalFile(LIVE_PID, { status: "failed", exitCode: 137 })
    noteSessionExecution("ses_a", "succeeded")
    pollBackgroundShells(1500)
    await Bun.sleep(0)
    pollBackgroundShells(2500)
    await Bun.sleep(0)
    expect(posted).toHaveLength(1)
    expect(posted[0]!.resume).toBe(false)
  })
})

describe("shells the agent stopped itself", () => {
  const children: Array<{ kill: () => void }> = []
  afterEach(() => {
    for (const child of children.splice(0)) child.kill()
  })

  // A process under the watched supervisor (this test process stands in for it).
  function payload(): number {
    const child = Bun.spawn(["sleep", "30"])
    children.push(child)
    return child.pid
  }

  test("recognizes kill commands and the pids they name", () => {
    const pids = (command: string) => parseKillCommand(command)?.pids
    expect(pids("kill 1815815 1815829")).toEqual([1815815, 1815829])
    expect(pids("kill -9 4242; sleep 1; ss -ltn")).toEqual([4242])
    expect(pids("kill -s TERM 4242")).toEqual([4242])
    expect(pids("kill -TERM -- -4242")).toEqual([4242])
    expect(pids("kill -TERM -4242")).toEqual([4242])
    expect(pids("cd /w && sudo kill \"4242\" || true")).toEqual([4242])
    expect(pids("sudo -n kill 4242")).toEqual([4242])
    expect(pids("sudo -u gs kill 4242")).toEqual([4242])
    expect(pids("env -u X kill 4242")).toEqual([4242])
    expect(pids("timeout 5 kill 4242")).toEqual([4242])
    for (const command of ["kill $(cat server.pid)", "kill \"$SERVER_PID\"", "kill %1", "kill -- -0", "fuser -k 8000/tcp", "lsof -ti :8000 | xargs kill", "pkill \"$NAME\"", "pkill -u bob web"]) {
      expect({ command, parsed: parseKillCommand(command) }).toMatchObject({ command, parsed: { pids: [], names: [], unresolved: true } })
    }
  })

  test("takes pkill and killall names with their matching options", () => {
    expect(parseKillCommand("pkill -f 'uvicorn app'")?.names).toEqual([{ program: "pkill", pattern: "uvicorn app", full: true, exact: false, regex: true, ignoreCase: false }])
    expect(parseKillCommand("pkill -x -9 node")?.names).toEqual([{ program: "pkill", pattern: "node", full: false, exact: true, regex: true, ignoreCase: false }])
    expect(parseKillCommand("killall -I Node")?.names).toEqual([{ program: "killall", pattern: "Node", full: false, exact: false, regex: false, ignoreCase: true }])
    expect(parseKillCommand("pkill -f 'a|b'")?.names[0]?.pattern).toBe("a|b")
    expect(parseKillCommand("pkill -s 12 web")).toMatchObject({ names: [], unresolved: true })
    expect(parseKillCommand("pkill -U bob web")).toMatchObject({ names: [], unresolved: true })
    for (const command of ["pkill '(?:node)'", "pkill '(?=node)'", "pkill -P123 node", "pkill --parent=123 node", "pkill -n node", "pkill -v node", "pkill 'node[0-9]'", "killall -u bob node", "killall -i node", "killall -o 5m node"]) {
      expect({ command, parsed: parseKillCommand(command) }).toMatchObject({ command, parsed: { names: [], unresolved: true } })
    }
    expect(parseKillCommand("pkill -q 7 web")?.names.map((name) => name.pattern)).toEqual(["web"])
    expect(parseKillCommand("killall -e a-very-long-server-name")?.names[0]?.exact).toBe(true)
    expect(parseKillCommand("killall -r 'node|deno'")?.names[0]).toMatchObject({ pattern: "node|deno", regex: true })
    expect(parseKillCommand("pkill web")?.unresolved).toBe(false)
  })

  test("lookups, listings and signal 0 are not kills", () => {
    for (const command of [
      "command -v kill", "command -V pkill", "type kill", "which killall", "kill -l", "kill -L", "kill --list", "kill --help",
      "pkill --help", "killall --version", "fuser -l", "kill -0 4242", "kill -s 0 4242 && echo up", "kill -s SIG0 4242",
      "kill --signal=SIG0 4242", "kill --signal 0 4242", "kill -SIG0 4242", "kill -n 0 4242", "kill -s0 4242", "kill -n0 4242",
      "kill -sSIG0 4242", "kill -00 4242", "kill -s00 4242", "kill -999 4242", "kill -s BOGUS 4242", "killall -s0 node", "fuser -k -0 8000/tcp", "pkill -0 server",
      "pkill --signal=0 server", "killall -s 0 node", "killall -SIG0 node", "fuser 8000/tcp", "echo kill 4242",
      "git commit -m 'kill the server'", "touch demo.stop",
    ]) {
      expect({ command, parsed: parseKillCommand(command) }).toEqual({ command, parsed: undefined })
    }
  })

  test("a kill counts as leading only after quick commands", () => {
    const leading = (command: string) => parseKillCommand(command)?.leading
    expect(leading("fuser -k 8000/tcp")).toBe(true)
    expect(leading("cd /w && fuser -k 8000/tcp; sleep 1")).toBe(true)
    expect(leading("lsof -ti :8000 | xargs kill")).toBe(true)
    expect(leading("kill $(cat /tmp/server.pid)")).toBe(true)
    expect(leading("sleep 60; pkill \"$NAME\"")).toBe(false)
    expect(leading("curl -s localhost:8000 && fuser -k 8000/tcp")).toBe(false)
    expect(leading("false && kill 4242")).toBe(false)
    expect(parseKillCommand("kill -STOP 4242")).toBeUndefined()
    expect(parseKillCommand("kill -s CONT 4242")).toBeUndefined()
    expect(parseKillCommand("kill 4242")).toMatchObject({ signals: [15], lastIsKill: true })
    expect(parseKillCommand("fuser -k 8000/tcp")).toMatchObject({ signals: [9] })
    expect(parseKillCommand("curl -s x; kill -KILL 4242")).toMatchObject({ laterSignals: [9], lastIsKill: true })
    expect(parseKillCommand("kill 4242 || true")).toMatchObject({ lastIsKill: false })
    expect(parseKillCommand("kill -RTMIN+2 4242")).toMatchObject({ signals: [36] })
    expect(parseKillCommand("kill -RTMAX-1 4242")).toMatchObject({ signals: [63] })
    for (const command of ["kill -RTMIN-1 4242", "kill -RTMAX+1 4242", "kill -RTMIN+99 4242", "kill -65 4242"]) {
      expect({ command, parsed: parseKillCommand(command) }).toEqual({ command, parsed: undefined })
    }
    expect(parseKillCommand("pkill -kill node")).toMatchObject({ signals: [9], names: [{ pattern: "node" }] })
    expect(parseKillCommand("pkill -fx node")?.names[0]).toMatchObject({ full: true, exact: true })
    expect(parseKillCommand("curl x; kill -9 1; kill 2")?.kills.map((entry) => [entry.signals, entry.rightAway, entry.last]))
      .toEqual([[[9], false, false], [[15], false, true]])
    expect(parseKillCommand("curl x || kill 4242")?.kills.map((entry) => [entry.last, entry.orElse])).toEqual([[true, true]])
    expect(parseKillCommand("curl x && kill 4242")?.kills.map((entry) => [entry.last, entry.orElse])).toEqual([[true, false]])
    expect(parseKillCommand("curl x || true; kill 4242")?.kills.map((entry) => [entry.last, entry.orElse])).toEqual([[true, false]])
    expect(leading("test -f /tmp/x.pid && kill 4242")).toBe(false)
    expect(leading("true || kill 4242")).toBe(false)
    expect(leading("cd /w && kill 4242")).toBe(true)
    expect(parseKillCommand("kill 4242 || true")).toMatchObject({ pids: [4242], leading: true })
    expect(parseKillCommand("cat 3<<EOF\nkill 4242\nEOF")).toBeUndefined()
    expect(parseKillCommand("fuser --kill 8000/tcp")).toMatchObject({ unresolved: true, leading: true })
  })

  test("kills behind other commands bring their targets apart, and no timing fallback", () => {
    expect(parseKillCommand("kill 4242; sleep 60; kill 4343")).toMatchObject({ pids: [4242], laterPids: [4343], unresolved: false })
    expect(parseKillCommand("pkill web; sleep 60; fuser -k 8000/tcp")).toMatchObject({ names: [{ pattern: "web" }], unresolved: false })
    expect(parseKillCommand("sleep 60; kill 4242")).toMatchObject({ pids: [], laterPids: [4242], names: [], unresolved: false, leading: false })
    expect(parseKillCommand("curl -s x && pkill node")).toMatchObject({ names: [], laterNames: [{ pattern: "node" }] })
    expect(parseKillCommand("cat <<EOF\nkill 4242\nEOF")).toBeUndefined()
  })

  test.skipIf(process.platform !== "linux")("a pkill whose name matches one of the shell's processes is the agent's stop", () => {
    const name = `qk${process.pid % 100000}nm`
    const script = join(dir, name)
    writeFileSync(script, "#!/bin/sh\nsleep 30\n", { mode: 0o755 })
    const child = Bun.spawn([script])
    children.push(child)
    const deadline = Date.now() + 3000
    while (Date.now() < deadline) {
      try {
        if (readFileSync(`/proc/${child.pid}/comm`, "utf8").trim() === name) break
      } catch { /* starting */ }
      Bun.sleepSync(20)
    }
    const file = terminalFile(LIVE_PID)
    watch(LIVE_PID, file)
    noteAgentShellCommand("ses_a", "call_other", "pkill qkzz-no-such-process", 900)
    noteAgentShellCommand("ses_a", "call_kill", `pkill ${name}; sleep 2`, 1000)
    terminalFile(LIVE_PID, { status: "failed", exitCode: 143 })
    pollBackgroundShells(1500)
    noteAgentShellCommandEnded("call_kill", 3000, 0)
    noteSessionExecution("ses_a", "succeeded")
    pollBackgroundShells(3500)
    expect(notes).toHaveLength(1)
    expect(notes[0]!.resume).toBe(false)
  })

  test.skipIf(process.platform !== "linux")("killall matches a short name by the process name, not by an argv[0] alias", () => {
    const alias = `qk${process.pid % 100000}al`
    // coreutils picks its program by argv[0], so a JavaScript runtime stands in for the server.
    const child = Bun.spawn({ cmd: [process.execPath, "-e", "setTimeout(() => {}, 30000)"], argv0: alias })
    children.push(child)
    const deadline = Date.now() + 3000
    while (Date.now() < deadline) {
      try {
        if (readFileSync(`/proc/${child.pid}/cmdline`, "utf8").startsWith(`${alias}\0`)) break
      } catch { /* starting */ }
      Bun.sleepSync(20)
    }
    expect(readFileSync(`/proc/${child.pid}/cmdline`, "utf8").split("\0")[0]).toBe(alias)
    const file = terminalFile(LIVE_PID)
    watch(LIVE_PID, file)
    noteAgentShellCommand("ses_a", "call_kill", `killall ${alias}`, 1000)
    terminalFile(LIVE_PID, { status: "succeeded", exitCode: 0 })
    noteSessionExecution("ses_a", "succeeded")
    pollBackgroundShells(1500)
    expect(notes).toHaveLength(1)
    expect(notes[0]!.resume).toBeUndefined()
  })

  test.skipIf(process.platform !== "linux")("a pkill whose name matches none of the shell's processes leaves the note as it was", () => {
    const file = terminalFile(LIVE_PID)
    watch(LIVE_PID, file)
    noteAgentShellCommand("ses_a", "call_kill", "pkill qkzz-no-such-process", 1000)
    terminalFile(LIVE_PID, { status: "failed", exitCode: 143 })
    noteSessionExecution("ses_a", "succeeded")
    pollBackgroundShells(1500)
    expect(notes).toHaveLength(1)
    expect(notes[0]!.resume).toBeUndefined()
  })

  test.skipIf(process.platform !== "linux")("a shell whose process the agent killed by pid waits out the turn and starts none", () => {
    const file = terminalFile(LIVE_PID)
    watch(LIVE_PID, file)
    noteAgentShellCommand("ses_a", "call_kill", `kill ${payload()}`, 1000)
    noteAgentShellCommandEnded("call_kill", 1100, 0)
    terminalFile(LIVE_PID, { status: "succeeded", exitCode: 0 })
    pollBackgroundShells(3000)
    pollBackgroundShells(3000 + MAX_HOLD_MS)
    expect(notes).toEqual([])
    noteSessionExecution("ses_a", "succeeded")
    pollBackgroundShells(3000 + MAX_HOLD_MS + 500)
    expect(notes).toHaveLength(1)
    expect(notes[0]!.resume).toBe(false)
  })

  test.skipIf(process.platform !== "linux")("a kill that names another process leaves the note as it was", () => {
    const file = terminalFile(LIVE_PID)
    watch(LIVE_PID, file)
    noteAgentShellCommand("ses_a", "call_kill", "kill 1", 1000)
    noteAgentShellCommandEnded("call_kill", 1100)
    terminalFile(LIVE_PID, { status: "succeeded", exitCode: 0 })
    noteSessionExecution("ses_a", "succeeded")
    pollBackgroundShells(2000)
    expect(notes).toHaveLength(1)
    expect(notes[0]!.resume).toBeUndefined()
  })

  test.skipIf(process.platform !== "linux")("a shell that ends long after the kill named it is reported as usual", () => {
    const file = terminalFile(LIVE_PID)
    watch(LIVE_PID, file)
    noteAgentShellCommand("ses_a", "call_kill", `kill ${payload()}`, 1000)
    noteAgentShellCommandEnded("call_kill", 1100)
    noteSessionExecution("ses_a", "succeeded")
    terminalFile(LIVE_PID, { status: "failed", exitCode: 1 })
    pollBackgroundShells(1100 + TARGETED_STOP_MS + 1)
    expect(notes).toHaveLength(1)
    expect(notes[0]!.resume).toBeUndefined()
  })

  test.skipIf(process.platform !== "linux")("a kill counts once it is known to have run, or for a right-away kill's own signal; never a crash", () => {
    // [command, the shell's exit, the command's own exit, the agent's stop?]
    for (const [command, exitCode, commandExit, stopped] of [
      [`kill ${payload()}`, 0, 0, true],
      [`kill ${payload()}; sleep 60`, 143, 0, true],
      [`kill ${payload()}; sleep 60`, 0, 0, false],
      [`curl -s localhost:8000 -o page.html; kill ${payload()}`, 143, 1, false],
      [`sleep 60; kill ${payload()}`, 143, 1, false],
      [`until curl -fs localhost:8000; do sleep 0.1; done && kill ${payload()}`, 143, 0, true],
      [`curl -s localhost:8000 -o page.html; kill -9 ${payload()}`, 137, 0, true],
      [`curl -s localhost:8000 -o page.html; kill ${payload()}`, 0, 0, true],
      [`curl -s localhost:8000 -o page.html; kill ${payload()}`, 0, 1, false],
      [`curl -s localhost:8000 -o page.html; kill ${payload()} || true`, 0, 0, false],
      [`curl -sf localhost:8000/health || kill ${payload()}`, 143, 0, false],
      [`curl -f localhost:8000/crash && kill ${payload()}`, 134, 22, false],
      [`curl -f localhost:8000/crash && kill ${payload()}`, 139, 22, false],
      [`curl -s localhost:8000; kill ${payload()}`, 137, 0, false],
      [`kill ${payload()}`, 134, 0, false],
      [`sleep 60; kill ${payload()}`, 0, 1, false],
      [`sleep 60; kill ${payload()}`, 1, 1, false],
      [`cat > notes.txt <<'EOF'\nkill ${payload()}\nEOF`, 143, 0, false],
    ] as const) {
      notes.length = 0
      const file = terminalFile(LIVE_PID)
      watch(LIVE_PID, file)
      const id = `call_${command}_${exitCode}_${commandExit}`
      noteAgentShellCommand("ses_a", id, command, 1000)
      terminalFile(LIVE_PID, { status: exitCode === 0 ? "succeeded" : "failed", exitCode })
      pollBackgroundShells(45_000)
      noteAgentShellCommandEnded(id, 61_000, commandExit)
      noteSessionExecution("ses_a", "succeeded")
      pollBackgroundShells(62_000)
      expect({ command, exitCode, commandExit, resume: notes[0]?.resume }).toEqual({ command, exitCode, commandExit, resume: stopped ? false : undefined })
    }
  })

  // Stands in for a supervisor, with a payload of its own.
  function supervisorWithChild(): { supervisor: ReturnType<typeof Bun.spawn>; child: number } {
    const supervisor = Bun.spawn(["/bin/sh", "-c", "sleep 30 & wait"])
    children.push(supervisor)
    let child: number | undefined
    for (const deadline = Date.now() + 3000; child === undefined && Date.now() < deadline; Bun.sleepSync(20)) {
      const pids = readFileSync(`/proc/${supervisor.pid}/task/${supervisor.pid}/children`, "utf8").trim()
      if (pids) child = Number(pids.split(" ")[0])
    }
    expect(child).toBeDefined()
    return { supervisor, child: child! }
  }

  async function killSupervisor({ supervisor, child }: { supervisor: ReturnType<typeof Bun.spawn>; child: number }) {
    supervisor.kill("SIGKILL")
    await supervisor.exited
    try { process.kill(child, "SIGKILL") } catch { /* already gone */ }
  }

  test.skipIf(process.platform !== "linux")("a kill of the supervisor itself is the agent's stop even though no exit code is left", async () => {
    // [command, how the kill call ended, when the supervisor is gone, the agent's stop?]
    for (const [shape, ended, goneAt, stopped] of [
      ["kill -9 SUP 2>/dev/null || true", "ok", 2000, true],
      ["kill -9 SUP; tail -n 5 server.log", "ok", 2000, true],
      ["cd /w && kill -KILL -SUP || true", "ok", 2000, true],
      ["kill -9 SUP", "ok", 2000, true],
      ["sleep 1; kill -9 SUP", "ok", 2000, true],
      ["sleep 1; kill -9 SUP", "unknown", 2000, false],
      ["kill -9 CHILD 2>/dev/null || true", "ok", 2000, false],
      ["kill -9 CHILD", "ok", 2000, false],
      ["kill -USR1 SUP || true", "ok", 2000, false],
      ["kill -HUP SUP || true", "ok", 2000, false],
      ["kill -QUIT SUP || true", "ok", 2000, false],
      ["kill -INT SUP || true", "ok", 2000, true],
      ["kill SUP 2>/dev/null || true", "ok", 2000, true],
      ["curl -sf localhost:8000/health && kill -9 SUP", "ok", 2000, true],
      ["curl -sf localhost:8000/health; kill -9 SUP", "ok", 2000, true],
      ["curl -sf localhost:8000/health || kill -9 SUP", "ok", 2000, false],
      ["sleep 1; kill -9 SUP || true", "ok", 2000, false],
      ["kill -9 SUP 2>/dev/null || true", "failed", 2000, false],
      ["kill -9 SUP 2>/dev/null || true", "ok", 1100 + TARGETED_STOP_MS + 1000, false],
      ["echo no kill here", "ok", 2000, false],
    ] as const) {
      notes.length = 0
      resetBackgroundShellNotices({ manualPolling: true })
      registerBackgroundShellNotifier(notifier)
      const shell = supervisorWithChild()
      const file = terminalFile(shell.supervisor.pid)
      watch(shell.supervisor.pid, file)
      const command = shape.replace("SUP", String(shell.supervisor.pid)).replace("CHILD", String(shell.child))
      const id = `call_${shape}_${ended}_${goneAt}`
      noteAgentShellCommand("ses_a", id, command, 1000)
      noteAgentShellCommandEnded(id, 1100, ended === "ok" ? 0 : undefined, ended === "failed")
      noteSessionExecution("ses_a", "succeeded")
      await killSupervisor(shell)
      pollBackgroundShells(goneAt)
      pollBackgroundShells(goneAt + RUNNER_GONE_GRACE_MS)
      expect({ shape, ended, goneAt, count: notes.length, resume: notes[0]?.resume, state: notes[0]?.metadata.state })
        .toEqual({ shape, ended, goneAt, count: 1, resume: stopped ? false : undefined, state: stopped ? "cancelled" : "error" })
      expect(notes[0]!.text).toContain(stopped ? "was stopped after" : "ended without reporting an exit code")
    }
  })

  test.skipIf(process.platform !== "linux")("a supervisor that dies by itself next to one the agent killed is still reported", async () => {
    const shells = [supervisorWithChild(), supervisorWithChild()]
    const files = shells.map(({ supervisor }, i) => {
      const file = terminalFile(supervisor.pid, {}, 5000 + i)
      watchBackgroundShell({ sessionID: "ses_a", shellId: 5000 + i, pid: supervisor.pid, file, command: `server ${i}`, notifier, now: 0 })
      return file
    })
    noteAgentShellCommand("ses_a", "call_kill", `kill -9 ${shells[0]!.supervisor.pid} 2>/dev/null || true`, 1000)
    noteAgentShellCommandEnded("call_kill", 1100, 0)
    noteSessionExecution("ses_a", "succeeded")
    for (const shell of shells) await killSupervisor(shell)
    pollBackgroundShells(2000)
    pollBackgroundShells(2000 + RUNNER_GONE_GRACE_MS)
    const seen = files.map((file) => notes.find((note) => note.metadata.file === file))
    expect(seen.map((note) => [note?.metadata.state, note?.resume])).toEqual([["cancelled", false], ["error", undefined]])
  })

  test.skipIf(process.platform !== "linux")("a supervisor killed by a call that is still running waits for the call's end", async () => {
    const shell = supervisorWithChild()
    const file = terminalFile(shell.supervisor.pid)
    watch(shell.supervisor.pid, file)
    noteAgentShellCommand("ses_a", "call_kill", `kill -9 ${shell.supervisor.pid}; sleep 5`, 1000)
    await killSupervisor(shell)
    pollBackgroundShells(1500)
    pollBackgroundShells(1500 + RUNNER_GONE_GRACE_MS)
    expect(notes).toEqual([])
    noteAgentShellCommandEnded("call_kill", 6000, 0)
    noteSessionExecution("ses_a", "succeeded")
    pollBackgroundShells(6500)
    expect(notes.map((note) => [note.metadata.state, note.resume])).toEqual([["cancelled", false]])
  })

  test.skipIf(process.platform !== "linux")("each kill of a command counts for its own targets and signal", () => {
    // [command shape, each shell's exit, the command's exit, which shells are the agent's stop]
    for (const [shape, exitCode, commandExit, stopped] of [
      ["sleep 1; kill A; kill B", 0, 0, [false, true]],
      ["curl -s x; kill -9 A; kill B", 143, 0, [false, true]],
      ["curl -s x; kill -9 A; kill B", 143, 1, [false, false]],
      ["curl -s x; kill A B", 0, 0, [false, false]],
    ] as const) {
      notes.length = 0
      resetBackgroundShellNotices({ manualPolling: true })
      registerBackgroundShellNotifier(notifier)
      // Each child stands in for a shell's supervisor.
      const pids = [payload(), payload()]
      const files = pids.map((pid, i) => {
        const file = terminalFile(pid, {}, 5000 + i)
        watchBackgroundShell({ sessionID: "ses_a", shellId: 5000 + i, pid, file, command: `server ${i}`, notifier, now: 0 })
        return file
      })
      const command = shape.replace("A", String(pids[0])).replace("B", String(pids[1]))
      noteAgentShellCommand("ses_a", `call_${shape}`, command, 1000)
      pids.forEach((pid, i) => terminalFile(pid, { status: exitCode === 0 ? "succeeded" : "failed", exitCode }, 5000 + i))
      pollBackgroundShells(2000)
      noteAgentShellCommandEnded(`call_${shape}`, 3000, commandExit)
      noteSessionExecution("ses_a", "succeeded")
      pollBackgroundShells(4000)
      const resume = files.map((file) => notes.find((note) => note.metadata.file === file)?.resume === false)
      expect({ shape, resume }).toEqual({ shape, resume: [...stopped] })
    }
  })

  test.skipIf(process.platform !== "linux")("a kill call that failed or was refused names nothing", () => {
    for (const command of [`kill ${payload()}`, "fuser -k 8000/tcp"]) {
      notes.length = 0
      const file = terminalFile(LIVE_PID)
      watch(LIVE_PID, file)
      noteAgentShellCommand("ses_a", `call_${command}`, command, 1000)
      terminalFile(LIVE_PID, { status: "failed", exitCode: command.startsWith("fuser") ? 137 : 143 })
      pollBackgroundShells(1500)
      noteAgentShellCommandEnded(`call_${command}`, 1600, undefined, true)
      noteSessionExecution("ses_a", "succeeded")
      pollBackgroundShells(2000)
      expect({ command, count: notes.length, resume: notes[0]?.resume }).toEqual({ command, count: 1, resume: undefined })
    }
  })

  test.skipIf(process.platform !== "linux")("a shell whose record finished before the kill command is never its doing", () => {
    for (const command of [`kill ${payload()}`, "fuser -k -TERM 8000/tcp"]) {
      notes.length = 0
      const file = terminalFile(LIVE_PID)
      watch(LIVE_PID, file)
      terminalFile(LIVE_PID, { status: "failed", exitCode: 143 })
      noteAgentShellCommand("ses_a", `call_${command}`, command, 1000)
      noteAgentShellCommandEnded(`call_${command}`, 1200, 0)
      noteSessionExecution("ses_a", "succeeded")
      pollBackgroundShells(2000)
      expect({ command, count: notes.length, resume: notes[0]?.resume }).toEqual({ command, count: 1, resume: undefined })
    }
  })

  test.skipIf(process.platform !== "linux")("a final pkill or multi-pid kill that exits non-zero names nothing", () => {
    const name = `qk${process.pid % 100000}nz`
    const script = join(dir, name)
    writeFileSync(script, "#!/bin/sh\nsleep 30\n", { mode: 0o755 })
    const child = Bun.spawn([script])
    children.push(child)
    const deadline = Date.now() + 3000
    while (Date.now() < deadline) {
      try {
        if (readFileSync(`/proc/${child.pid}/comm`, "utf8").trim() === name) break
      } catch { /* starting */ }
      Bun.sleepSync(20)
    }
    for (const command of [`curl -s x; pkill ${name}`, `pkill ${name}`, `kill ${payload()} ${payload()}`]) {
      notes.length = 0
      const file = terminalFile(LIVE_PID)
      watch(LIVE_PID, file)
      noteAgentShellCommand("ses_a", `call_${command}`, command, 1000)
      terminalFile(LIVE_PID, { status: "failed", exitCode: 143 })
      pollBackgroundShells(1500)
      noteAgentShellCommandEnded(`call_${command}`, 1600, 1)
      noteSessionExecution("ses_a", "succeeded")
      pollBackgroundShells(2000)
      expect({ command, count: notes.length, resume: notes[0]?.resume }).toEqual({ command, count: 1, resume: undefined })
    }
  })

  test.skipIf(process.platform !== "linux")("a single-pid kill that exits non-zero, one whose end never comes, or a reused call id names nothing", () => {
    for (const shape of ["failed kill", "no end", "reused id"] as const) {
      notes.length = 0
      const file = terminalFile(LIVE_PID)
      watch(LIVE_PID, file)
      const id = `call_${shape}`
      noteAgentShellCommand("ses_a", id, `kill ${payload()}`, 1000)
      if (shape === "reused id") noteAgentShellCommand("ses_a", id, "echo hello", 1100)
      terminalFile(LIVE_PID, { status: "failed", exitCode: 143 })
      pollBackgroundShells(1500)
      if (shape === "failed kill") noteAgentShellCommandEnded(id, 1600, 1)
      if (shape === "reused id") noteAgentShellCommandEnded(id, 1600, 0)
      noteSessionExecution("ses_a", "succeeded")
      pollBackgroundShells(2000)
      expect({ shape, count: notes.length, resume: notes[0]?.resume }).toEqual({ shape, count: 1, resume: undefined })
    }
  })

  test.skipIf(process.platform !== "linux")("without pids, two unresolved kills, or one that found nothing, start a turn", () => {
    for (const [command, commandExit] of [
      ["fuser -k -TERM 8000/tcp; fuser -k -KILL 9000/tcp", 0],
      ["fuser -k 8000/tcp", 1],
    ] as const) {
      notes.length = 0
      const file = terminalFile(LIVE_PID)
      watch(LIVE_PID, file)
      noteAgentShellCommand("ses_a", `call_${command}`, command, 1000)
      noteAgentShellCommandEnded(`call_${command}`, 1200, commandExit)
      terminalFile(LIVE_PID, { status: "failed", exitCode: 137 })
      noteSessionExecution("ses_a", "succeeded")
      pollBackgroundShells(2000)
      expect({ command, count: notes.length, resume: notes[0]?.resume }).toEqual({ command, count: 1, resume: undefined })
    }
  })

  test.skipIf(process.platform !== "linux")("a death by signal right after a kill without pids is the agent's stop", () => {
    const file = terminalFile(LIVE_PID)
    watch(LIVE_PID, file)
    noteAgentShellCommand("ses_a", "call_kill", "fuser -k 8000/tcp", 1000)
    terminalFile(LIVE_PID, { status: "failed", exitCode: 137 })
    pollBackgroundShells(1500)
    noteAgentShellCommandEnded("call_kill", 1600)
    noteSessionExecution("ses_a", "succeeded")
    pollBackgroundShells(2000)
    expect(notes).toHaveLength(1)
    expect(notes[0]!.resume).toBe(false)
  })

  test("without pids, a normal exit or a signal well after the kill still starts a turn", () => {
    for (const [exitCode, seen] of [[0, 1500], [143, 1100 + KILL_SETTLE_MS + 1000]] as const) {
      notes.length = 0
      const file = terminalFile(LIVE_PID)
      watch(LIVE_PID, file)
      noteAgentShellCommand("ses_a", "call_kill", "fuser -k 8000/tcp", 1000)
      noteAgentShellCommandEnded("call_kill", 1100)
      noteSessionExecution("ses_a", "succeeded")
      terminalFile(LIVE_PID, { status: exitCode === 0 ? "succeeded" : "failed", exitCode })
      pollBackgroundShells(seen)
      expect({ exitCode, resume: notes[0]?.resume, count: notes.length }).toEqual({ exitCode, resume: undefined, count: 1 })
    }
  })

  test("without pids, a shell that ends before a slow command's kill, long into it, or without an exit code, still starts a turn", () => {
    for (const [command, end, seen] of [
      ["sleep 60; fuser -k 8000/tcp", { status: "failed", exitCode: 143 }, 1500],
      ["fuser -k 8000/tcp; sleep 60", { status: "failed", exitCode: 143 }, 1000 + KILL_SETTLE_MS + 1000],
      ["fuser -k 8000/tcp", { status: "aborted", exitCode: "unknown" }, 1500],
    ] as const) {
      notes.length = 0
      const file = terminalFile(GONE_PID)
      watch(GONE_PID, file)
      noteAgentShellCommand("ses_a", `call_${command}_${seen}`, command, 1000)
      noteSessionExecution("ses_a", "succeeded")
      terminalFile(GONE_PID, end)
      pollBackgroundShells(seen)
      expect({ end, resume: notes[0]?.resume, count: notes.length }).toEqual({ end, resume: undefined, count: 1 })
    }
  })

  test("another session's kill does not count", () => {
    const file = terminalFile(LIVE_PID)
    watch(LIVE_PID, file)
    noteAgentShellCommand("ses_other", "call_kill", "fuser -k 8000/tcp", 1000)
    terminalFile(LIVE_PID, { status: "failed", exitCode: 143 })
    noteSessionExecution("ses_a", "succeeded")
    pollBackgroundShells(1500)
    expect(notes).toHaveLength(1)
    expect(notes[0]!.resume).toBeUndefined()
  })

  test.skipIf(process.platform !== "linux")("a stopped shell's note goes without a turn once held for the cap", () => {
    const file = terminalFile(LIVE_PID)
    watch(LIVE_PID, file)
    noteAgentShellCommand("ses_a", "call_kill", "fuser -k 8000/tcp", 1000)
    terminalFile(LIVE_PID, { status: "failed", exitCode: 137 })
    pollBackgroundShells(1500)
    noteAgentShellCommandEnded("call_kill", 1600)
    // Past the kill record's expiry, the note is still the agent's stop.
    pollBackgroundShells(1600 + TARGETED_STOP_MS + 1000)
    expect(notes).toEqual([])
    pollBackgroundShells(1500 + STOPPED_HOLD_MS - 1)
    expect(notes).toEqual([])
    pollBackgroundShells(1500 + STOPPED_HOLD_MS)
    expect(notes).toHaveLength(1)
    expect(notes[0]!.resume).toBe(false)
  })

  test("reading the stopped shell's end still drops its note", () => {
    const file = terminalFile(LIVE_PID)
    watch(LIVE_PID, file)
    noteAgentShellCommand("ses_a", "call_kill", "fuser -k 8000/tcp", 1000)
    terminalFile(LIVE_PID, { status: "failed", exitCode: 137 })
    pollBackgroundShells(1500)
    expect(recordBackgroundShellRead(file, "ses_a", { now: 1600 })).toBe(true)
    noteSessionExecution("ses_a", "succeeded")
    pollBackgroundShells(5000)
    expect(notes).toEqual([])
  })
})

describe("completion notes from supervised terminal records", () => {
  const jobs: ManagedTerminal[] = []
  afterEach(async () => {
    for (const job of jobs.splice(0)) {
      if (existsSync(join(job.directory, "done"))) continue
      try { process.kill(Number(readFileSync(join(job.directory, "ready"), "utf8")), "SIGTERM") } catch { /* stopped */ }
    }
    resetCursorShellCalls()
  })

  async function run(callID: string, policy: CursorShellPolicy, metadata: Record<string, unknown>) {
    runtimeLayout(dir, true)
    const terminal = createManagedTerminal(policy, dir)
    jobs.push(terminal)
    registerCursorShellCall(callID, { ...metadata, managed_command: terminal.command, managed_job_directory: terminal.directory })
    const proc = Bun.spawn(["/bin/sh", "-c", terminal.command], { stdout: "pipe", stderr: "pipe" })
    const stdout = await new Response(proc.stdout).text()
    await proc.exited
    captureCursorShellResult(callID, stdout)
    const outcome = capturedCursorShellOutcome(callID)
    if (outcome?.kind !== "backgrounded" || !outcome.outputFile) throw new Error(`not backgrounded: ${stdout}`)
    watchBackgroundShell({ sessionID: "ses_run", shellId: outcome.shellId, pid: outcome.pid, file: outcome.outputFile, command: outcome.command, notifier })
    noteSessionExecution("ses_run", "succeeded")
    return { terminal, outcome }
  }

  async function noteWithin(ms: number): Promise<BackgroundShellNote | undefined> {
    const end = Date.now() + ms
    while (notes.length === 0 && Date.now() < end) {
      pollBackgroundShells()
      await Bun.sleep(50)
    }
    return notes[0]
  }

  test("a backgrounded call's host exit is the launcher's, not the command's", async () => {
    const command = "sleep 0.3; exit 3"
    await run("cursor_exit_bg", {
      command, workingDirectory: dir, timeoutMs: 0, timeoutBehavior: 0, backgroundSpawn: true,
    }, { background_shell_spawn: true, command, working_directory: dir })
    expect(cursorShellExitCode("cursor_exit_bg", 0)).toBeUndefined()
    captureCursorShellResult("cursor_exit_fg", "done\n", { exit: 3 })
    expect(cursorShellExitCode("cursor_exit_fg", 0)).toBe(3)
    expect(cursorShellExitCode("cursor_exit_uncaptured", 0)).toBe(0)
    expect(cursorShellExitCode("cursor_exit_uncaptured", null)).toBeUndefined()
    // A reused call id starts without the earlier call's outcome or failure.
    forgetCursorShellOutcome("cursor_exit_fg")
    expect(cursorShellExitCode("cursor_exit_fg", undefined)).toBeUndefined()
    registerCursorShellCall("cursor_exit_err", { shell_stream: true, command: "x", working_directory: dir, timeout_ms: 300, timeout_behavior: CURSOR_TIMEOUT_BACKGROUND })
    captureCursorShellFailure("cursor_exit_err", new Error("refused"))
    expect(consumeCursorShellResult("cursor_exit_err", "").error).toBe("refused")
    registerCursorShellCall("cursor_exit_err", { shell_stream: true, command: "x", working_directory: dir, timeout_ms: 300, timeout_behavior: CURSOR_TIMEOUT_BACKGROUND })
    captureCursorShellFailure("cursor_exit_err", new Error("refused"))
    forgetCursorShellOutcome("cursor_exit_err")
    expect(consumeCursorShellResult("cursor_exit_err", "").error).toBeUndefined()
  }, 15_000)

  test("reports a background spawn's exit code and output", async () => {
    const command = "sleep 0.3; printf 'a\\nb\\n'; exit 3"
    const { terminal, outcome } = await run("cursor_note_spawn", {
      command, workingDirectory: dir, timeoutMs: 0, timeoutBehavior: 0, backgroundSpawn: true,
    }, { background_shell_spawn: true, command, working_directory: dir })
    expect(outcome.outputFile).toBe(terminal.file)
    const note = await noteWithin(8000)
    expect(note?.text).toContain(`<shell id="${terminal.shellId}" state="completed" command="sleep 0.3; printf 'a\\nb\\n'; exit 3">`)
    expect(note?.text).toMatch(new RegExp(`Background shell ${terminal.shellId} failed with exit code 3 after \\d+s\\.\\nIts output \\(also in [^)]+\\):\\na\\nb\\n</shell>`))
    expect(note?.metadata.exit).toBe(3)
  }, 15_000)

  test("reports a soft-background command once it ends after its window", async () => {
    const command = "printf 'start\\n'; sleep 1.2; printf 'end\\n'"
    const { terminal } = await run("cursor_note_soft", {
      command, workingDirectory: dir, timeoutMs: 300, timeoutBehavior: CURSOR_TIMEOUT_BACKGROUND,
    }, { shell_stream: true, command, working_directory: dir, timeout_ms: 300, timeout_behavior: CURSOR_TIMEOUT_BACKGROUND })
    const note = await noteWithin(8000)
    expect(note?.text).toContain(`Background shell ${terminal.shellId} finished with exit code 0 after`)
    expect(note?.text).toContain("start\nend\n</shell>")
  }, 15_000)

  test("reports a command stopped through its supervisor as cancelled", async () => {
    const command = "printf 'start\\n'; sleep 30"
    const { terminal, outcome } = await run("cursor_note_stop", {
      command, workingDirectory: dir, timeoutMs: 0, timeoutBehavior: 0, backgroundSpawn: true,
    }, { background_shell_spawn: true, command, working_directory: dir })
    await Bun.sleep(300)
    process.kill(outcome.pid, "SIGTERM")
    const note = await noteWithin(8000)
    expect(note?.text).toContain(`state="cancelled"`)
    expect(note?.text).toContain(`Background shell ${terminal.shellId} was stopped after`)
    expect(note?.text).toContain("(exit code 143)")
  }, 15_000)

  test.skipIf(process.platform !== "linux")("a command the agent kills by pid is reported without starting a turn", async () => {
    const pidFile = join(dir, "server.pid")
    const command = `echo $$ > '${pidFile}'; exec sleep 30`
    await run("cursor_note_killed", {
      command, workingDirectory: dir, timeoutMs: 0, timeoutBehavior: 0, backgroundSpawn: true,
    }, { background_shell_spawn: true, command, working_directory: dir })
    const deadline = Date.now() + 5000
    while (!existsSync(pidFile) && Date.now() < deadline) await Bun.sleep(20)
    const pid = Number(readFileSync(pidFile, "utf8"))
    noteAgentShellCommand("ses_run", "call_kill", `kill ${pid}`)
    process.kill(pid, "SIGTERM")
    noteAgentShellCommandEnded("call_kill")
    const note = await noteWithin(8000)
    expect(note?.text).toContain("failed with exit code 143")
    expect(note?.resume).toBe(false)
  }, 15_000)

  test("reports a killed supervisor's command as ended without an exit code", async () => {
    const command = "printf 'start\\n'; sleep 30"
    const { outcome } = await run("cursor_note_lost", {
      command, workingDirectory: dir, timeoutMs: 0, timeoutBehavior: 0, backgroundSpawn: true,
    }, { background_shell_spawn: true, command, working_directory: dir })
    await Bun.sleep(300)
    process.kill(outcome.pid, "SIGKILL")
    const note = await noteWithin(RUNNER_GONE_GRACE_MS + 6000)
    expect(note?.text).toContain(`state="error"`)
    expect(note?.text).toContain("ended without reporting an exit code")
    expect(note?.text).toContain("start")
  }, 20_000)

  test.skipIf(process.platform !== "linux")("a supervisor the agent kills by its pid is reported as stopped without starting a turn", async () => {
    const command = "printf 'start\\n'; sleep 30"
    const { terminal, outcome } = await run("cursor_note_killed_supervisor", {
      command, workingDirectory: dir, timeoutMs: 0, timeoutBehavior: 0, backgroundSpawn: true,
    }, { background_shell_spawn: true, command, working_directory: dir })
    await Bun.sleep(300)
    noteAgentShellCommand("ses_run", "call_kill_supervisor", `kill -9 ${outcome.pid} 2>/dev/null || true`)
    process.kill(outcome.pid, "SIGKILL")
    noteAgentShellCommandEnded("call_kill_supervisor", Date.now(), 0)
    const note = await noteWithin(RUNNER_GONE_GRACE_MS + 6000)
    expect(note?.text).toContain(`state="cancelled"`)
    expect(note?.text).toContain(`Background shell ${terminal.shellId} was stopped after`)
    expect(note?.resume).toBe(false)
  }, 20_000)
})
