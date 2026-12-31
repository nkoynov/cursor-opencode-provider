import { releaseRunAwaitShellCalls } from "./shell-completion.js"
import { callScope, pendingForResult, pendingScope, scopeSessionId } from "./call-id.js"
import type { BidiStream, BidiTerminalEvent } from "./transport/connect.js"
import { trace } from "./debug.js"
import { releaseUnstartedTerminal } from "./terminal-runner.js"
import { CursorProtocolError, type CursorProviderError } from "./errors.js"
import { StreamWriteDrainError, writeStreamMessage } from "./stream-write.js"
import { RUNNING_TOOL_CAP_MS, sessionActivity, type SessionActivitySource } from "./activity.js"
import { rememberLostRunCalls } from "./lost-run-calls.js"
import { processShared } from "./process-shared.js"
import { ASK_QUESTION_RESULT_FIELD } from "./protocol/ask-question.js"
import { CREATE_PLAN_RESULT_FIELD } from "./protocol/create-plan.js"
import { SWITCH_MODE_RESULT_FIELD } from "./protocol/switch-mode.js"

/**
 * Open Runs of every copy of this package in the process, by OpenCode session
 * id (OpenCode 2 loads one module graph per Location). A copy that does not own
 * a session's Run sees here that one is open, so it never summarizes that
 * conversation in place beside it. Plain data: Run session ids only.
 */
const openRunsBySession = processShared("open-runs-by-session.v1", () => new Map<string, Set<string>>())
import type {
  HostSubagentCatalog,
  HostToolDialect,
  OpencodeToolDef,
  ParsedExecRequest,
  ToolAliasRegistry,
} from "./protocol/tools.js"
import type { CursorConversationTokenDetails } from "./protocol/token-details.js"
import type { HostToolRun, ModelSwitch } from "./model-fallback.js"
import type { ContextEpoch } from "./context/epoch.js"
import type { RunHistoryImages } from "./protocol/sent-history-images.js"
import type { ChildTasks } from "./child-task.js"
import type { StepOrderState } from "./step-order.js"
import type { OpenCodeModelCost } from "./pricing.js"
import type { RunCostEstimate } from "./billing.js"
import type { ReplaySafetyState, RunInjection } from "./replay-safety.js"

export type Frame = { flags: number; payload: Uint8Array }

export type CursorContinuationOptions = {
  /** A Run that owes the host nothing fails after this long without any inbound frame. */
  semanticIdleMs?: number
  /** @deprecated Use semanticIdleMs. Kept as a strict alias for compatibility. */
  softHealthMs?: number
  /** Pending-tool inactivity window, renewed by OpenCode session progress and held while a tool runs. */
  hardCapMs?: number
  heartbeatMs?: number
  /**
   * A Run that owes the host nothing fails after this long with only heartbeats since its last
   * other frame or delivered result; a Cursor-side wait (AwaitShell) adds its block time.
   */
  heartbeatOnlyIdleMs?: number
}

export type CursorContinuationPolicy = {
  semanticIdleMs: number
  hardCapMs: number
  heartbeatMs: number
  /** Absent from policies built without it; `heartbeatOnlyIdleMs()` supplies the default. */
  heartbeatOnlyIdleMs?: number
}

export const DEFAULT_CONTINUATION_POLICY: Readonly<Required<CursorContinuationPolicy>> = {
  // Cursor CLI aborts an active attempt after 30 s without an inbound frame.
  semanticIdleMs: 30_000,
  hardCapMs: 600_000,
  heartbeatMs: 5_000,
  // Every heartbeat-only gap of 10 min or more in the host logs of 2026-11-24 to 12-02 was a
  // Cursor-side wait or a Run Cursor never resumed.
  heartbeatOnlyIdleMs: 900_000,
}

export function heartbeatOnlyIdleMs(policy: CursorContinuationPolicy): number {
  return policy.heartbeatOnlyIdleMs ?? Math.max(DEFAULT_CONTINUATION_POLICY.heartbeatOnlyIdleMs, policy.semanticIdleMs)
}

const MAX_TIMER_MS = 2_147_483_647
const DEFAULT_TOMBSTONE_TTL_MS = 15 * 60_000
const DEFAULT_TOMBSTONE_LIMIT = 1_024
// Well below Cursor's server-side concurrent-Run ceiling per HTTP/2 connection,
// so a caller that keeps abandoning Runs instead of delivering continuations
// gets corrected here instead of piling up open streams until Cursor's server
// force-closes the whole shared connection.
const DEFAULT_MAX_OPEN_SESSIONS = 24

function positiveInteger(name: string, value: unknown, fallback: number): number {
  const resolved = value === undefined ? fallback : value
  if (
    typeof resolved !== "number" ||
    !Number.isSafeInteger(resolved) ||
    resolved <= 0 ||
    resolved > MAX_TIMER_MS
  ) {
    throw new CursorProtocolError(
      `Cursor continuation ${name} must be a positive integer no greater than ${MAX_TIMER_MS}`,
    )
  }
  return resolved
}

export function resolveContinuationPolicy(
  options: CursorContinuationOptions | undefined,
): CursorContinuationPolicy {
  if (options !== undefined && (options === null || typeof options !== "object" || Array.isArray(options))) {
    throw new CursorProtocolError("Cursor continuation options must be an object")
  }
  for (const key of Object.keys(options ?? {})) {
    if (!["heartbeatMs", "semanticIdleMs", "softHealthMs", "hardCapMs", "heartbeatOnlyIdleMs"].includes(key)) {
      throw new CursorProtocolError(`Unknown Cursor continuation option: ${key}`)
    }
  }
  // Read the deprecated alias once, without the deprecated typed accessor.
  const legacySemanticIdleMs = (options as { softHealthMs?: unknown } | undefined)?.softHealthMs
  if (
    options?.semanticIdleMs !== undefined &&
    legacySemanticIdleMs !== undefined &&
    options.semanticIdleMs !== legacySemanticIdleMs
  ) {
    throw new CursorProtocolError(
      "Cursor continuation semanticIdleMs and deprecated softHealthMs must match when both are set",
    )
  }
  const heartbeatMs = positiveInteger(
    "heartbeatMs",
    options?.heartbeatMs,
    DEFAULT_CONTINUATION_POLICY.heartbeatMs,
  )
  const semanticIdleMs = positiveInteger(
    "semanticIdleMs",
    options?.semanticIdleMs ?? legacySemanticIdleMs,
    DEFAULT_CONTINUATION_POLICY.semanticIdleMs,
  )
  const hardCapMs = positiveInteger(
    "hardCapMs",
    options?.hardCapMs,
    DEFAULT_CONTINUATION_POLICY.hardCapMs,
  )
  if (heartbeatMs >= semanticIdleMs) {
    throw new CursorProtocolError("Cursor continuation heartbeatMs must be less than semanticIdleMs")
  }
  if (semanticIdleMs > hardCapMs) {
    throw new CursorProtocolError("Cursor continuation semanticIdleMs must be no greater than hardCapMs")
  }
  const heartbeatOnly = options?.heartbeatOnlyIdleMs === undefined
    ? heartbeatOnlyIdleMs({ heartbeatMs, semanticIdleMs, hardCapMs })
    : positiveInteger("heartbeatOnlyIdleMs", options.heartbeatOnlyIdleMs, DEFAULT_CONTINUATION_POLICY.heartbeatOnlyIdleMs)
  if (heartbeatOnly < semanticIdleMs) {
    throw new CursorProtocolError("Cursor continuation heartbeatOnlyIdleMs must be no less than semanticIdleMs")
  }
  return { heartbeatMs, semanticIdleMs, hardCapMs, heartbeatOnlyIdleMs: heartbeatOnly }
}

export type PendingExecState = "pending" | "claimed" | "delivered"

/**
 * A held-open Run stream. Cursor drives the agentic loop server-side and
 * expects tool results on the SAME bidi stream. opencode, by contrast, owns
 * its tool loop: it calls `doStream`, gets a tool-call, executes it, then calls
 * `doStream` again with the result. We bridge the two by keeping the Run stream
 * (and its single frames iterator) alive in a session across `doStream` calls,
 * keyed by the exec ids we are waiting results for.
 */
export type PendingExec = {
  /** ExecClientMessage result field to reply with (matches the request variant). */
  resultField: string
  state: PendingExecState
  registeredAt: number
  hardDeadlineAt: number
  /**
   * Resolved opencode tool name (read/write/grep/…). Used on continuation so
   * mcp_result can unwrap read envelopes even if the prompt omits toolName.
   */
  toolName?: string
  /** Original request fields required by a typed result message. */
  resultMetadata?: Record<string, unknown>
  /** Cursor's tool_call_id for the exec; its tool_call_completed follows Cursor taking the result. */
  displayCallId?: string
  /** The host's id for this call when an early tool row gave it one other than `cursor_<scope>_<exec>`. */
  toolCallId?: string
  /** `callScope` of the Run that asked for it. */
  scope?: string
  /**
   * True when this pending entry was synthesized from a Cursor display-only
   * tool_call_* frame (no ExecServerMessage). Continuation must not write an
   * exec result back to Cursor — just clear pending and keep pumping.
   */
  bridged?: boolean
  /**
   * Cursor withdrew the exec (`ExecServerControlMessage.abort`). As in Cursor
   * CLI, nothing is written back for it, and it no longer holds the Run, but
   * the host's late result still finds this Run so the turn goes on.
   */
  aborted?: boolean
  /**
   * Cursor already has this exec's reply (it never waits for a copy of an input
   * image). The host step still runs; its result writes nothing back.
   */
  answered?: boolean
}

export type ContinuationTerminalReason =
  | "host-interrupted"
  | "hard-cap-expired"
  | "remote-clean-close"
  | "remote-error"
  | "result-write-failed"
  | "ambiguous-partial-write"
  | "heartbeat-write-failed"
  | "reply-write-failed"
  | "process-disposed"
  | "superseded-by-new-run"
  | "open-session-cap-exceeded"
  | "model-switch-stopped"

export type SessionCloseReason =
  | ContinuationTerminalReason
  | "ordinary-cleanup"
  | "turn-ended"
  | "initial-write-failed"

/**
 * Reasons that lose a Run while the host still runs its calls. In the others
 * the turn ended or never opened, the host stopped it, a newer Run took over
 * after settling it, or this process is going away with its tools.
 */
const LOST_RUN_REASONS: ReadonlySet<SessionCloseReason> = new Set([
  "hard-cap-expired",
  "remote-clean-close",
  "remote-error",
  "result-write-failed",
  "ambiguous-partial-write",
  "heartbeat-write-failed",
  "reply-write-failed",
])

export type ContinuationClaim = {
  session: CursorSession
  execId: number
  pending: PendingExec
}

export type ContinuationClassification =
  | { kind: "deliverable"; session: CursorSession; pending: PendingExec }
  | { kind: "duplicate"; reason: "in-flight" | "delivered" }
  | { kind: "terminal"; reason: ContinuationTerminalReason }
  | { kind: "missing"; reason: "missing-process-local-state" }

export type DeliveryOutcome =
  | { kind: "delivered"; framesWritten: number }
  | { kind: "duplicate"; reason: "in-flight" | "delivered"; framesWritten: number }
  | { kind: "terminal"; reason: ContinuationTerminalReason; framesWritten: number }
  | { kind: "missing"; reason: "missing-process-local-state"; framesWritten: number }

export type CursorSession = {
  /**
   * Media can change token occupancy without proportional character growth.
   * The first measured checkpoint that arrives after this frame, with every
   * delivered result acknowledged, admits its reading as a new baseline.
   */
  occupancyMediaAfterFrame?: number
  /**
   * Stable per-Run-stream id (distinct from Cursor's own conversation_id).
   * Tags toolCallIds so two concurrent Run streams with overlapping exec ids
   * (Cursor resets them per stream) can't cross-deliver results.
   */
  sessionId: string
  /** Runs opened on this session so far, absent for one: `replaceStream` counts up. Part of its host call ids (`callScope`). */
  runsOpened?: number
  /** Bound to the user action, whose id survives resume Runs. */
  videoTurn?: { messageId: string; hashes: readonly string[] }
  /**
   * Cursor conversation_id for this Run — used to store/echo
   * conversation_checkpoint_update (CLI parity).
  */
  conversationId: string
  /** Cache root owning this conversation's durable restart state. */
  cacheDir?: string
  /** Latest eligible checkpoint emitted by this Run attempt. */
  resumeCheckpoint?: Uint8Array
  /** The checkpoint this Run attempt was resumed from. */
  resumedFromCheckpoint?: Uint8Array
  /** When this Run attempt last accepted a checkpoint other than the one it resumed from (epoch ms). */
  checkpointAcceptedAt?: number
  /** A checkpoint holding this Run's request was accepted, by this attempt or by the turn's attempt it resumed. */
  requestCheckpointed?: boolean
  /** Fork: when Cursor last completed a tool call in this Run, or a follow-up Run opened (epoch ms). */
  stepActivityAt?: number
  /**
   * This Run asked the host for something, or the provider answered a query, since its last
   * checkpoint: an earlier checkpoint of the turn would replay it, so recovery resumes none.
   */
  earlierCheckpointStale?: boolean
  /** An interaction query or a state-changing host exec came after this Run's own latest checkpoint, which would replay it too. */
  sideEffectAfterCheckpoint?: boolean
  /** Calls of the current step Cursor began streaming that no exec or completion has ended yet. */
  announcedCallIds?: Set<string>
  /** History images `resumeCheckpoint` holds: the Run's own and those sent before it arrived. */
  resumeCheckpointImages?: string[]
  /** Cursor has the reply (input copy or completed plan operation). The next pump drains its queued frames. */
  answeredContinuation?: boolean
  /**
   * This Run sent a user message or tool result after its last checkpoint:
   * recovery must not resume earlier state that lacks the delivered input.
   */
  checkpointRevoked?: boolean
  /** Only a delivered host result, rather than an unrepresented follow-up, revoked it. */
  checkpointRevokedByHostResult?: boolean
  /** A delivered host result still needs a checkpoint, even if a follow-up also revoked it. */
  checkpointMissingToolResults?: boolean
  /** Ignore queued checkpoints received before the latest message/result delivery. */
  resumeCheckpointAfterFrame?: number
  /** Results sent locally but not yet acknowledged by a matching server completion. */
  unacknowledgedHostResults?: Array<{ callId?: string; afterFrame: number }>
  /** Stateful replay barriers survive host tool-step boundaries on this Run. */
  replaySafety?: ReplaySafetyState
  /** Steers and host notes this Run injected whose echo has not arrived yet. */
  injections?: RunInjection[]
  /** A delivered plan result refused execution; terminate this Run without continuing. */
  planReviewDeclined?: boolean
  /** Delivered CreatePlan write outcome, separate from approval to implement. */
  planWrite?: { saved: true } | { saved: false; reason?: string }
  /** Execs delivered by the host (`scope:execId`), promoted only on a terminal finish. */
  deliveredExecs?: Set<string>
  /** Fingerprints of host notes already handled beside this Run's tool results. */
  continuationNoteHashes?: Set<string>
  /**
   * CreatePlan follow-up after a successful host plan write: emit the review
   * tool, or acknowledge without asking, before reading further Cursor frames.
   */
  queuedCreatePlanAction?: {
    kind: "review" | "ack" | "hold"
    interactionId: number
    createPlanToolCallId?: string
    bridgeKind: string
    planUri: string
    planPath: string
    markdown?: string
    planReview?: string
    toolName?: "plan_exit" | "question"
    questionInput?: unknown
    createPlanQuestion?: string
    receiptHostCallId?: string
  }
  /** History images this Run's checkpoints hold or may hold; absent for a Run outside an OpenCode session. */
  historyImages?: RunHistoryImages
  /** Cursor-side waits (AwaitShell) in flight: call id to when the wait's block ends. */
  cursorWaits?: Map<string, number>
  /** Last checkpoint-derived context snapshot, independent of retry eligibility. */
  tokenDetails?: CursorConversationTokenDetails
  /** True only after this Run receives a checkpoint containing token details. */
  tokenDetailsFresh?: boolean
  /** Cost reporting for this Run's steps (`src/billing.ts`). */
  billing: RunCostEstimate & {
    /** Ledger key: the OpenCode session, or this Run for an ephemeral one. */
    key: string
    /** Catalog cost entry; absent for a model Cursor publishes no rate for. */
    cost?: OpenCodeModelCost
    /** Context the previous billed step already sent: read from cache on the next one. */
    prefixTokens: number
  }
  /**
   * Run-lifetime cache evidence. Cursor exposes only aggregate cache counters at
   * TurnEnded, so retain the inputs and protocol activity needed to explain
   * whether a low ratio came from a cold/rebased prefix, context growth, or a
   * multi-step agent Run.
   */
  cacheDiagnostics?: {
    sessionKey?: string
    conversationId: string
    conversationGroupId?: string
    modelId?: string
    priorTokenDetails?: CursorConversationTokenDetails
    startedWithCheckpoint: boolean
    /** Why a Run started without a checkpoint: a reset reason, `ephemeral`, or `no-checkpoint`. */
    coldReason?: string
    requestContextReused: boolean
    requestContextHash: string
    systemPromptHash?: string
    checkpointUpdates: number
    tokenDetailUpdates: number
    pumpPasses: number
    stepStarts: number
    stepCompletes: number
    displayToolCalls: number
    execRequests: number
    createPlanInTurn?: boolean
    switchModeInTurn?: boolean
  }
  /**
   * Non-mutating `session.generate` Run (OpenCode 2 `warming` / `/btw`):
   * may read from the sticky conversation's checkpoint and blobs for prompt-cache
   * continuity, but must never overwrite its stored checkpoint or blob store.
   */
  readOnlyConversation?: boolean
  /** An isolated title, summary or reduced-catalog helper. Replacements keep its isolation. */
  sideRun?: boolean
  /** OpenCode session whose own or descendant activity renews tool leases. */
  openCodeSessionId?: string
  /** OpenCode session whose Stop cancels this Run, also for a helper isolated from it. */
  stoppedWithSessionId?: string
  /** Host primary agent whose prompt/permissions this Run was seeded with. */
  hostAgent?: string
  /** The session's last `edit` rule on `*` was deny when this request started. */
  sessionEditsDenied?: boolean
  /** The host could not provide current session permissions for this request. */
  sessionPermissionsUnavailable?: boolean
  /** Stable host-system + provider-guidance identity for restart validation. */
  stableSystemPromptHash?: string
  /** Fresh turn resumed from a stored checkpoint; a blob miss may reseed it. */
  checkpointRebaseEligible?: boolean
  /** Completed compaction must rebase once before resuming a normal agent. */
  postCompactionRebase?: boolean
  /** A compaction's history-import turn: its reply is discarded, so nothing it streams is billed to the host. */
  historyImport?: boolean
  /**
   * Epoch-held host catalog for this OpenCode session. Refreshed on every
   * `doStream` (including held-Run continuation) so exec #36 and permission
   * can see tools that connected after Run open. Also the lifecycle-turn fallback.
   */
  toolCatalog?: OpencodeToolDef[]
  /** Configured MCP server ids used to split flattened host tool names. */
  knownMcpServers?: string[]
  /** The Run's plugin/plugins config entries, replayed on held-Run overlay growth. */
  configuredPlugins?: { plugin?: unknown[]; plugins?: unknown[] }
  stream: BidiStream
  frames: AsyncIterator<Frame>
  /**
   * A frame read that was started but not consumed (a held tool step closed
   * while waiting on it, or a frame put back for the next pump pass). Every
   * reader takes it before calling `frames.next()` so no frame is skipped.
   */
  queuedFrame?: Promise<IteratorResult<Frame>>
  /**
   * Frames the held-Run reader took while the host ran tools and the next pump
   * must see, in arrival order. Every reader takes them before `queuedFrame`.
   */
  heldFrames?: Frame[]
  /** Model-order holds for a step that changes a file (`src/step-order.ts`). */
  stepOrder?: StepOrderState<Frame, ParsedExecRequest>
  /** Cursor's call count for a step that the ordering split over several pump passes. */
  carriedToolStep?: { listed?: number; resolved: Set<string> }
  pending: Map<number, PendingExec>
  /**
   * Cursor display tool calls (tool_call_started) awaiting either an exec or a
   * tool_call_completed. Keyed by call_id. Cleared when exec handles the call
   * or when we bridge the completed display call into an OpenCode tool-call.
   */
  displayToolCalls: Map<string, Record<string, unknown>>
  /**
   * Last full todo snapshot successfully mirrored into OpenCode `todowrite`.
   * Used to apply Cursor `merge: true` display updates that omit the final
   * completed list so host todos still receive a replace-all snapshot.
   */
  mirroredTodos?: Array<Record<string, unknown>>
  /**
   * CreatePlan display calls whose plan was deferred to the host plan agent.
   * Their completed display carries no recorded plan, so it is not mirrored.
   */
  deferredCreatePlanCalls?: Set<string>
  /**
   * Legacy edit calls whose authoritative exec path is still in progress.
   * Cursor implements these as read -> whole-file write; retaining the path
   * lets the pump expose the final mutation to OpenCode as a targeted edit.
   */
  editToolCalls?: Map<string, { path: string; completeRead?: boolean }>
  /** AgentRunRequest.run_id of the Run on `stream`; Cursor checks injections against it. */
  runId?: string
  /**
   * A steer call's results went to this Run after its last checkpoint; resuming that checkpoint would
   * drop them. Cleared by the next checkpoint accepted, which `unacknowledgedHostResults` holds back
   * until Cursor completed every written result. Results delivered later in the step join it;
   * `toolCallIds` are the OpenCode results a rebase must replay because no checkpoint holds them.
   */
  resultsAfterCheckpoint?: { toolCallIds: Set<string> }
  /** Monotonic synthetic exec ids for bridged (display-only) OpenCode tool calls. */
  nextBridgedExecId: number
  /** KV blob store: blob_id (hex) → data, for Cursor's out-of-band payload channel. */
  blobs: Map<string, Uint8Array>
  /** McpToolDefinition list advertised this turn — echoed into the request_context reply. */
  toolDescriptors: Array<Record<string, unknown>>
  /** Cursor-facing web alias → exact executable host tool for this Run. */
  toolAliases?: ToolAliasRegistry
  /** OpenCode 1.x `filePath`/`bash` vs 2.x `path`/`shell`, from advertised schemas. */
  hostToolDialect?: HostToolDialect
  /** Spawnable host agents extracted from this turn's Task/Actor definition. */
  subagentCatalog?: HostSubagentCatalog
  /** Reads this session's background children; OpenCode 2 only. */
  childTasks?: ChildTasks
  /** Cursor's open waits for a background child by exec id; calling one ends its wait as Cursor's abort does. */
  childWaits?: Map<number, () => void>
  /** Resume the current frame read's idle timer after the last child reply drains. */
  resumeAfterChildWait?: () => void
  /** Fork: when the last of them ended, from which heartbeat-only silence is timed. */
  childWaitsEndedAt?: number
  /** Full RequestContext for exec #10 replies. */
  requestContext: Record<string, unknown>
  /**
   * False when OpenCode passed no tools (compaction/summary) or toolChoice "none".
   * Cursor may still fire native Grep/etc.; we must refuse those on the Run
   * stream instead of emitting tool-call parts OpenCode will reject.
   */
  allowTools: boolean
  /** This turn may end without a reply (`mayEndQuietly`). Once false, it stays false for the Run. */
  mayEndQuietly?: boolean
  /** Context after each of the Run's tool steps, summed; `awaiting` until the step's checkpoint. */
  toolStepTokens?: { sum: number; awaiting: boolean }
  /**
   * Host-enabled tool names for *this* Run (what actually arrived). May be a
   * subset of the epoch advertisement when plan denies edit — advertise fully
   * for cache stability, but refuse exec outside this set.
   */
  permittedToolNames?: ReadonlySet<string>
  /**
   * Best-effort held-Run activity counters used only for diagnostics. Displayed
   * AI SDK usage comes from checkpoint occupancy (tool steps) and TurnEnded
   * (stop); this estimate is never sent to OpenCode.
   */
  usageEstimate: {
    inputTokens: number
    outputTokens: number
    cacheRead: number
    cacheWrite: number
    reasoningTokens: number
  }
  /**
   * True while a doStream pull() is actively reading this session's frames.
   * Prevents a late cancel/abort from a prior ReadableStream from destroying
   * the Run connection after tool results were delivered (pending cleared) but
   * Cursor is still generating.
  */
  pumpActive: boolean
  /** The active pull owner; stale cancel callbacks cannot affect a newer pump. */
  pumpOwner: symbol | null
  heartbeat: ReturnType<typeof setInterval> | null
  heartbeatCancel: (() => void) | null
  hardDeadlineTimer: ReturnType<typeof setTimeout> | null
  semanticDeadlineCancel: (() => void) | null
  terminalUnsubscribe: (() => void) | null
  deferredTerminalReason: "remote-clean-close" | "remote-error" | null
  policy: CursorContinuationPolicy
  createdAt: number
  /** When the host's model call that opened this Run started; it may open the Run after a stop. */
  requestedAt?: number
  lastInboundAt: number
  /** When the Run last moved on: a frame other than a heartbeat, a delivered result, or its (re)sent request. */
  lastProgressAt?: number
  lastProgressKind?: string
  heartbeatsSinceProgress?: number
  /** Heartbeat-only silence already noted in the debug log, in note intervals from `silenceNotedSince`. */
  silenceNotedIntervals?: number
  silenceNotedSince?: number
  lastHeartbeatWriteAt: number
  semanticDeadlineAt: number
  closeError: CursorProviderError | null
  closed: boolean
  /** The host stopped the turn (OpenCode 2 interrupt); the Run is being cancelled and must not be continued. */
  hostInterrupted?: string
  reopenWithUserMessage?: (text: string, abortSignal?: AbortSignal) => Promise<void>
  /** Cursor model id this Run asked for. */
  requestedModelId?: string
  /** Where an agent turn rolls back to if Cursor's safety filter switches the model, and what it already ran. */
  modelSwitchGuard?: ModelSwitchGuard
  /** A switch Cursor marked in this Run that the pump has not acted on yet. */
  modelSwitch?: DetectedModelSwitch
  /** The user accepted the other model for this turn, so a switch does not stop it. */
  allowModelSwitch?: boolean
  /** The model that answered an accepted switch. */
  servedBySwitch?: string
  /** Send the current Run's request again on a new stream, which goes uncompressed once Cursor refused gzip. */
  resendRunRequest?: (signal?: AbortSignal) => Promise<void>
}

export type ModelSwitchGuard = {
  /** Checkpoint the turn's first Run started from. */
  turnBase?: Uint8Array
  /** Latest checkpoint Cursor sent, or the one the Run started from. */
  latestCheckpoint?: Uint8Array
  /** Checkpoint in effect when the current model step began. */
  stepBase?: Uint8Array
  /** A model step has produced output since Cursor last stored an assistant message. */
  stepOpen: boolean
  /** Host tool calls of the turn; `inOpenStep` ones belong to the step Cursor has not stored yet. */
  toolRuns: Array<HostToolRun & { inOpenStep: boolean }>
  /** The turn's request as the host sent it, before provider reminders. */
  userText: string
  /** The context epoch before this turn admitted its host context, for a rollback to before the turn. */
  epochAtTurnStart?: ContextEpoch
}

export type DetectedModelSwitch = ModelSwitch & {
  /** Checkpoint before the first switched step; undefined when there was none. */
  rollback?: Uint8Array
  /** The rollback checkpoint already holds the turn's request and its earlier steps. */
  holdsTurn: boolean
  toolsKept: HostToolRun[]
  toolsSwitched: HostToolRun[]
}

type Tombstone = {
  reason: ContinuationTerminalReason | "delivered"
  expiresAt: number
  settled?: SettledToolTurn
}

type SettledToolTurn = {
  hostSessionId: string
  conversationId: string
  notice: string
  noteHashes: Set<string>
}

export type LostRun = {
  sessionId: string
  /** `callScope` of the Run that was lost. */
  scope: string
  replaySafety?: ReplaySafetyState
  closeError: CursorProviderError | null
  /** Frames the held reader queued unread while the host ran the calls, Cursor's end-of-stream frame included. */
  heldFrames: Frame[]
  /** Fork: the exec ids the host still owed a result for when the Run closed. */
  owedExecIds: ReadonlySet<number>
  /** Fork: where Cursor's own files are, to tell a queued spill write from a host write. */
  requestContext: Record<string, unknown>
  /**
   * What the Run received that nothing read before it closed, in order after `heldFrames`: the held reader's read
   * still in flight, then the frames the stream still buffered. Cursor's end-of-stream verdict is often among them.
   */
  unread?: { read?: Promise<IteratorResult<Frame>>; buffered: Frame[] }
  /** A host result went out in part, or into a drain that failed: Cursor may hold it, so it is not sent again. */
  ambiguousDelivery?: true
  /** Fork: when the Run closed, or when a Run that rebuilt it got its own limit refusal, on the clock the continuation reads. */
  verdictAt: number
  expiresAt: number
}

type SessionManagerOptions = {
  now?: () => number
  setTimer?: (callback: () => void, delayMs: number) => ReturnType<typeof setTimeout>
  clearTimer?: (timer: ReturnType<typeof setTimeout>) => void
  activitySource?: SessionActivitySource
  tombstoneTtlMs?: number
  tombstoneLimit?: number
  maxOpenSessions?: number
}

export function stoppedWith(session: CursorSession): string | undefined {
  return session.stoppedWithSessionId ?? session.openCodeSessionId
}

/** A Cursor exec the host still runs, as opposed to an interaction answer or a display-only mirror. */
export function isOwedCursorExec(pending: PendingExec): boolean {
  return !pending.bridged
    && !pending.answered
    && pending.resultField !== ASK_QUESTION_RESULT_FIELD
    && pending.resultField !== SWITCH_MODE_RESULT_FIELD
    && pending.resultField !== CREATE_PLAN_RESULT_FIELD
}

export class SessionManager {
  /** A claimed result has one writer even while that writer awaits drain. */
  private readonly delivering = new WeakSet<PendingExec>()
  // Composite key `${sessionId}:${execId}` → owning session. Composite keying
  // means two Run streams that both register an execId of 1 (Cursor resets
  // counters per stream) coexist instead of overwriting each other.
  private byExecId = new Map<string, CursorSession>()
  private sessions = new Set<CursorSession>()
  // Most recently registered open session per OpenCode session id. A second
  // registration for the same id means the caller started a fresh Run instead
  // of continuing the held-open one — the prior entry is stale and superseded.
  private byOpenCodeSessionId = new Map<string, CursorSession>()
  private tombstones = new Map<string, Tombstone>()
  /** Fork: what a Run Cursor ended while host calls ran leaves for the rebuild from their results. */
  private lostRuns = new Map<string, LostRun>()
  /**
   * Helper Runs that asked for a host tool. Bounded by count and not by age: a
   * host tool may run for hours, and its result must not reach the parent.
   */
  private sideRunIds = new Set<string>()
  /** Early-row tool call id → the exec that bound it. Bounded like the tombstones. */
  private toolCallRoutes = new Map<string, { sessionId: string; execId: number }>()
  private readonly now: () => number
  private readonly setTimer: (callback: () => void, delayMs: number) => ReturnType<typeof setTimeout>
  private readonly clearTimer: (timer: ReturnType<typeof setTimeout>) => void
  private readonly activitySource: SessionActivitySource
  private readonly tombstoneTtlMs: number
  private readonly tombstoneLimit: number
  private readonly maxOpenSessions: number

  /** By conversation id, also of Runs without an OpenCode session, and by OpenCode session id. */
  private readonly usedAt = new Map<string, number>()
  private readonly held = new Map<string, number>()

  constructor(options: SessionManagerOptions = {}) {
    this.now = options.now ?? Date.now
    this.setTimer = options.setTimer ?? ((callback, delayMs) => setTimeout(callback, delayMs))
    this.clearTimer = options.clearTimer ?? ((timer) => clearTimeout(timer))
    this.activitySource = options.activitySource ?? sessionActivity
    this.tombstoneTtlMs = positiveInteger(
      "tombstoneTtlMs",
      options.tombstoneTtlMs,
      DEFAULT_TOMBSTONE_TTL_MS,
    )
    this.tombstoneLimit = positiveInteger(
      "tombstoneLimit",
      options.tombstoneLimit,
      DEFAULT_TOMBSTONE_LIMIT,
    )
    this.maxOpenSessions = positiveInteger(
      "maxOpenSessions",
      options.maxOpenSessions,
      DEFAULT_MAX_OPEN_SESSIONS,
    )
  }

  /** When a Run on this conversation last ended: Infinity while one is open. */
  lastConversationUse(openCodeSessionId: string, conversationId: string): number {
    if (openRunsBySession.has(openCodeSessionId) || this.held.has(conversationId) || this.held.has(openCodeSessionId)) return Infinity
    for (const session of this.sessions) {
      if (session.conversationId === conversationId || stoppedWith(session) === openCodeSessionId) return Infinity
    }
    return Math.max(this.usedAt.get(conversationId) ?? 0, this.usedAt.get(openCodeSessionId) ?? 0)
  }

  /**
   * Keep a conversation, by its own id or its OpenCode session's, in use although no Run on it may be open: while a call
   * sets its Run up, and between a call's attempts.
   */
  async whileHeld<T>(id: string | undefined, work: () => Promise<T>): Promise<T> {
    if (!id) return work()
    this.held.set(id, (this.held.get(id) ?? 0) + 1)
    try {
      return await work()
    } finally {
      const left = this.held.get(id)! - 1
      if (left > 0) this.held.set(id, left)
      else this.held.delete(id)
      this.noteUse(id)
    }
  }

  private noteUse(id: string | undefined): void {
    if (!id) return
    this.usedAt.delete(id)
    this.usedAt.set(id, Date.now())
    if (this.usedAt.size > 2_048) this.usedAt.delete(this.usedAt.keys().next().value!)
  }

  registerSession(session: CursorSession): void {
    if (session.closed) throw new CursorProtocolError("Cannot register a closed Cursor session")
    if (this.sessions.has(session)) return
    session.closed ??= false
    session.closeError ??= null
    session.pumpOwner ??= null
    session.heartbeatCancel ??= null
    session.hardDeadlineTimer ??= null
    session.semanticDeadlineCancel ??= null
    session.terminalUnsubscribe ??= null
    session.deferredTerminalReason ??= null
    session.policy ??= { ...DEFAULT_CONTINUATION_POLICY }
    session.createdAt ??= this.now()
    session.lastInboundAt ??= this.now()
    session.lastProgressAt ??= this.now()
    session.lastProgressKind ??= "run-request"
    session.lastHeartbeatWriteAt ??= this.now()
    session.semanticDeadlineAt ??= this.now() + session.policy.semanticIdleMs
    this.sessions.add(session)
    if (session.openCodeSessionId) {
      const prior = this.byOpenCodeSessionId.get(session.openCodeSessionId)
      if (prior && prior !== session && !prior.closed) {
        if (this.isPumping(prior)) {
          // A live pull() is mid-await on this stream (nextFrameWithSemanticDeadline
          // or the raw frame iterator). Forcing close() here would reject that await
          // and propagate a real error to whatever still holds the ReadableStream —
          // exactly the kind of self-inflicted failure this cap is meant to prevent.
          // Let it finish or expire on its own (hard deadline / heartbeat failure).
          trace(
            `sessionManager.registerSession: openCodeSessionId=${session.openCodeSessionId} ` +
              `has a still-pumping prior session ${prior.sessionId} (pending=${prior.pending.size}) ` +
              `— leaving it to finish or expire naturally instead of interrupting it`,
          )
        } else {
          // Display-only bridged pendings do not need a Cursor exec write — settle
          // them first so a todowrite-only prior can still be superseded cleanly.
          const settled = this.settleBridgedPending(prior)
          if (settled > 0) {
            trace(
              `sessionManager.registerSession: settled ${settled} bridged pending on prior ` +
                `session ${prior.sessionId} before supersede`,
            )
          }
          if (prior.pending.size > 0) {
            // Real execs still outstanding — preparePriorSessionForFreshTurn should
            // have cancelled + drained. Do not mid-exec supersede.
            trace(
              `sessionManager.registerSession: openCodeSessionId=${session.openCodeSessionId} ` +
                `has prior session ${prior.sessionId} with ${prior.pending.size} still-pending ` +
                `exec(s) — refusing supersede; leaving held Run for cancel/drain/continuation`,
            )
          } else {
            trace(
              `sessionManager.registerSession: superseding stale session ${prior.sessionId} ` +
                `(openCodeSessionId=${session.openCodeSessionId}, pending=${prior.pending.size}) ` +
                `with new session ${session.sessionId}`,
            )
            this.close(prior, "superseded-by-new-run")
          }
        }
      }
      this.byOpenCodeSessionId.set(session.openCodeSessionId, session)
      const runs = openRunsBySession.get(session.openCodeSessionId) ?? new Set<string>()
      runs.add(session.sessionId)
      openRunsBySession.set(session.openCodeSessionId, runs)
    }
    this.enforceOpenSessionCap(session)
    this.subscribeTerminal(session)
  }

  /** Whether another copy of this package holds an open Run for this OpenCode session. */
  hasOpenRunElsewhere(openCodeSessionId: string | undefined): boolean {
    if (!openCodeSessionId) return false
    const mine = new Set([...this.sessions].map((session) => session.sessionId))
    return [...openRunsBySession.get(openCodeSessionId) ?? []].some((id) => !mine.has(id))
  }

  /** Live open Run for this OpenCode session id, if any. */
  findOpenByOpenCodeSessionId(openCodeSessionId: string | undefined): CursorSession | undefined {
    if (!openCodeSessionId) return undefined
    const session = this.byOpenCodeSessionId.get(openCodeSessionId)
    return session && !session.closed ? session : undefined
  }

  isActivelyPumping(session: CursorSession): boolean {
    return this.isPumping(session)
  }

  /** Every open Run a Stop of this OpenCode session cancels, including one a newer Run did not supersede. */
  openSessionsStoppedWith(openCodeSessionId: string | undefined): CursorSession[] {
    return [...this.sessions].filter((session) =>
      !session.closed && (openCodeSessionId === undefined || stoppedWith(session) === openCodeSessionId))
  }

  /**
   * Forget every result the host still owed this Run, without writing any: the
   * host stopped the turn, and the Run is about to be cancelled.
   *
   * @returns number of pendings dropped
   */
  abandonPending(session: CursorSession): number {
    if (session.closed) return 0
    const dropped = session.pending.size
    for (const [execId, pending] of session.pending) {
      const directory = pending.resultMetadata?.managed_job_directory
      if (typeof directory === "string") releaseUnstartedTerminal(directory)
      const key = this.key(pendingScope(session, pending), execId)
      this.byExecId.delete(key)
      this.putTombstone(key, "host-interrupted", session)
    }
    session.pending.clear()
    session.deliveredExecs = undefined
    this.scheduleHardDeadline(session)
    return dropped
  }

  /** Cursor withdrew this exec; returns false when it is not one the host still owes. */
  markExecAborted(session: CursorSession, execId: number): boolean {
    const pending = session.pending.get(execId)
    if (session.closed || !pending || pending.bridged || pending.aborted || pending.answered || pending.state !== "pending") return false
    pending.aborted = true
    this.scheduleHardDeadline(session)
    return true
  }

  /**
   * Clear pendings that do not require a Cursor exec write: display-only bridged
   * ones, execs Cursor aborted and ones it already has the reply for. Used when the host starts a fresh user turn
   * instead of returning the result (e.g. human `continue` while a todowrite
   * mirror is outstanding).
   *
   * @returns number of pendings settled
   */
  settleBridgedPending(session: CursorSession): number {
    if (session.closed) return 0
    let settled = 0
    for (const [execId, pending] of [...session.pending.entries()]) {
      if (!pending.bridged && !pending.aborted && !pending.answered) continue
      if (pending.state === "claimed") continue
      const key = this.key(pendingScope(session, pending), execId)
      this.putTombstone(key, "delivered", session)
      session.pending.delete(execId)
      this.byExecId.delete(key)
      settled++
    }
    if (settled > 0) {
      if (session.pending.size === 0) this.recordRunProgress(session, "settled-call")
      this.scheduleHardDeadline(session)
    }
    return settled
  }

  private isPumping(session: CursorSession): boolean {
    return session.pumpOwner != null || session.pumpActive
  }

  /**
   * Force-close the oldest idle open session(s) once registration exceeds the
   * cap. Never closes a session with a live pull() mid-await, or one still
   * holding pending execs (continuation / fresh-turn cancel+drain owns those).
   * An unclosable backlog of genuinely active sessions just means the cap
   * can't be enforced until one finishes.
   */
  private enforceOpenSessionCap(justRegistered: CursorSession): void {
    while (this.sessions.size > this.maxOpenSessions) {
      let oldest: CursorSession | undefined
      for (const candidate of this.sessions) {
        if (candidate === justRegistered || this.isPumping(candidate)) continue
        // Held-open Runs with pending tools must not be cap-evicted — that is
        // mid-exec supersede by another name and throws away the prefix. An
        // exec Cursor aborted no longer waits on the host, so it does not hold.
        if ([...candidate.pending.values()].some((pending) => !pending.aborted)) continue
        if (!oldest || candidate.createdAt < oldest.createdAt) oldest = candidate
      }
      if (!oldest) {
        trace(
          `sessionManager.registerSession: open session cap exceeded ` +
            `(${this.sessions.size} > ${this.maxOpenSessions}) but no idle session is ` +
            `available to close — all remaining sessions are pumping or held-pending`,
        )
        return
      }
      trace(
        `sessionManager.registerSession: open session cap exceeded ` +
          `(${this.sessions.size} > ${this.maxOpenSessions}), force-closing oldest idle session ` +
          `${oldest.sessionId} (openCodeSessionId=${oldest.openCodeSessionId ?? "-"}, ` +
          `ageMs=${this.now() - oldest.createdAt}, pending=${oldest.pending.size})`,
      )
      this.close(oldest, "open-session-cap-exceeded")
    }
  }

  recordSemanticProgress(session: CursorSession, at?: number): void {
    if (session.closed) return
    const now = at ?? this.now()
    session.lastInboundAt = now
    session.semanticDeadlineAt = now + session.policy.semanticIdleMs
  }

  /** Something other than a heartbeat moved the Run on: a frame, a delivered result or a (re)sent request. */
  recordRunProgress(session: CursorSession, kind: string, at?: number): void {
    if (session.closed) return
    const now = at ?? this.now()
    this.recordSemanticProgress(session, now)
    this.markRunProgress(session, kind, now)
  }

  private markRunProgress(session: CursorSession, kind: string, now: number): void {
    session.lastProgressAt = now
    session.lastProgressKind = kind
    session.heartbeatsSinceProgress = 0
    session.silenceNotedIntervals = 0
  }

  recordHeartbeatWrite(session: CursorSession): void {
    if (!session.closed) session.lastHeartbeatWriteAt = this.now()
  }

  /** Register that `session` is awaiting a result for `execId`. */
  registerPending(
    execId: number,
    session: CursorSession,
    resultField: string,
    toolName?: string,
    bridged = false,
    resultMetadata?: Record<string, unknown>,
    displayCallId?: string,
    answered = false,
  ): void {
    this.registerSession(session)
    if (session.closed) throw new CursorProtocolError("Cannot register a pending exec on a closed Cursor session")
    const now = this.now()
    const scope = callScope(session)
    const key = this.key(scope, execId)
    this.tombstones.delete(key)
    const replaced = session.pending.get(execId)
    if (replaced) this.byExecId.delete(this.key(pendingScope(session, replaced), execId))
    session.earlierCheckpointStale = true
    session.pending.set(execId, {
      resultField,
      toolName,
      bridged,
      resultMetadata,
      scope,
      ...(displayCallId ? { displayCallId } : {}),
      ...(answered ? { answered } : {}),
      state: "pending",
      registeredAt: now,
      hardDeadlineAt: now + session.policy.hardCapMs,
    })
    this.byExecId.set(key, session)
    this.scheduleHardDeadline(session)
  }

  /** The pending exec info for an id on a specific session, if still awaiting it. */
  pendingFor(sessionId: string, execId: number): PendingExec | undefined {
    const session = this.byExecId.get(this.key(sessionId, execId))
    return session && pendingForResult(session, { sessionId, execId })
  }

  classify(sessionId: string, execId: number): ContinuationClassification {
    const key = this.key(sessionId, execId)
    const session = this.byExecId.get(key)
    if (session) {
      const pending = pendingForResult(session, { sessionId, execId })
      const legacyExpiresAt = (session as CursorSession & { expiresAt?: number }).expiresAt
      if (
        !pending ||
        session.closed ||
        // Cursor never waits for an answered step, so its result writes nothing
        // and needs no live stream, also before the end has been announced.
        (session.stream.isClosed() && !pending.answered) ||
        (typeof legacyExpiresAt === "number" && this.now() >= legacyExpiresAt)
      ) {
        this.byExecId.delete(key)
        if (!session.closed) this.close(session, "remote-clean-close")
      } else if (this.hardDeadlineExpired(session, pending)) {
        this.close(session, "hard-cap-expired")
      } else if (pending.state === "pending") {
        return { kind: "deliverable", session, pending }
      } else if (pending.state === "claimed") {
        return { kind: "duplicate", reason: "in-flight" }
      } else {
        return { kind: "duplicate", reason: "delivered" }
      }
    }

    const tombstone = this.getTombstone(key)
    if (!tombstone) return { kind: "missing", reason: "missing-process-local-state" }
    if (tombstone.reason === "delivered") return { kind: "duplicate", reason: "delivered" }
    return { kind: "terminal", reason: tombstone.reason }
  }

  claim(sessionId: string, execId: number): ContinuationClaim | ContinuationClassification {
    const classification = this.classify(sessionId, execId)
    if (classification.kind !== "deliverable") return classification
    classification.pending.state = "claimed"
    return {
      session: classification.session,
      execId,
      pending: classification.pending,
    }
  }

  async deliverClaim(
    claim: ContinuationClaim,
    frames: readonly Uint8Array[],
    /** Called at each actual serialized write, before write() and its drain. */
    beforeWrite?: () => void,
    /** A completed host phase queued the interaction's next phase instead of its final reply. */
    options?: { replyDeferred: boolean },
  ): Promise<DeliveryOutcome> {
    const { session, execId, pending } = claim
    const scope = pendingScope(session, pending)
    const key = this.key(scope, execId)
    const unavailable = (framesWritten: number): DeliveryOutcome | undefined => {
      if (
        !session.closed &&
        this.byExecId.get(key) === session &&
        session.pending.get(execId) === pending
      ) return undefined
      const lost = framesWritten > 0 ? this.lostRuns.get(session.sessionId) : undefined
      if (lost) lost.ambiguousDelivery = true
      const current = this.classify(scope, execId)
      if (current.kind === "duplicate" || current.kind === "terminal") return { ...current, framesWritten }
      return { kind: "missing", reason: "missing-process-local-state", framesWritten }
    }
    const invalid = unavailable(0)
    if (invalid) return invalid
    if (pending.state !== "claimed" || this.delivering.has(pending)) {
      return {
        kind: "duplicate",
        reason: pending.state === "delivered" ? "delivered" : "in-flight",
        framesWritten: 0,
      }
    }
    if (this.hardDeadlineExpired(session, pending)) {
      this.close(session, "hard-cap-expired")
      return { kind: "terminal", reason: "hard-cap-expired", framesWritten: 0 }
    }
    this.delivering.add(pending)

    let framesWritten = 0
    try {
      if (!pending.bridged && !pending.aborted && !pending.answered && frames.length === 0 && !options?.replyDeferred) {
        throw new CursorProtocolError("No result frames were produced")
      }
      for (const frame of frames) {
        try {
          await writeStreamMessage(session.stream, frame, "continuation result", beforeWrite ? () => {
            beforeWrite()
            return true
          } : undefined)
        } catch (error) {
          // write() returned false before the drain failed: the bytes are buffered.
          if (error instanceof StreamWriteDrainError) framesWritten++
          throw error
        }
        framesWritten++
        // The Run can close or replace this pending exec while drain is awaited.
        // Never send its remaining frames or apply approval/state to that owner.
        const invalid = unavailable(framesWritten)
        if (invalid) return invalid
      }
    } catch {
      const invalid = unavailable(framesWritten)
      if (invalid) return invalid
      const reason: ContinuationTerminalReason =
        framesWritten === 0 ? "result-write-failed" : "ambiguous-partial-write"
      this.close(session, reason)
      return { kind: "terminal", reason, framesWritten }
    }

    pending.state = "delivered"
    if (pending.answered) session.answeredContinuation = true
    this.putTombstone(key, "delivered", session)
    ;(session.deliveredExecs ??= new Set()).add(key)
    session.pending.delete(execId)
    this.byExecId.delete(key)
    if (session.pending.size === 0) this.recordRunProgress(session, "tool-result")
    this.scheduleHardDeadline(session)
    return { kind: "delivered", framesWritten }
  }

  /** Only a terminal Cursor finish proves a locally delivered result is settled. */
  settleTurn(session: CursorSession, notice: string): void {
    const hostSessionId = session.openCodeSessionId
    if (!hostSessionId || session.pending.size !== 0 || !session.deliveredExecs?.size) return
    const settled = {
      hostSessionId,
      conversationId: session.conversationId,
      notice,
      noteHashes: session.continuationNoteHashes ?? new Set<string>(),
    }
    for (const key of session.deliveredExecs) {
      if (this.getTombstone(key)?.reason === "delivered") {
        this.putTombstone(key, "delivered", session, settled)
      }
    }
    session.deliveredExecs = undefined
  }

  settledResult(
    hostSessionId: string | undefined,
    result: { sessionId: string; execId: number },
  ): SettledToolTurn | undefined {
    const settled = this.getTombstone(this.key(result.sessionId, result.execId))?.settled
    return settled && settled.hostSessionId === hostSessionId ? settled : undefined
  }

  /** A delayed result must rebuild the helper that requested it, even after its stream closed. */
  wasSideRun(result: { sessionId: string }): boolean {
    return this.sideRunIds.has(scopeSessionId(result.sessionId))
  }

  /** Find the live session awaiting one of the given exec ids. */
  findByExecIds(sessionId: string, execIds: number[]): CursorSession | undefined {
    for (const id of execIds) {
      const classification = this.classify(sessionId, id)
      if (classification.kind === "deliverable") return classification.session
    }
    return undefined
  }

  /** Mark an exec id as resolved (its result has been delivered). */
  resolve(sessionId: string, execId: number): void {
    const k = this.key(sessionId, execId)
    const s = this.byExecId.get(k)
    if (s) {
      s.pending.delete(execId)
      this.putTombstone(k, "delivered", s)
      this.scheduleHardDeadline(s)
    }
    this.byExecId.delete(k)
  }

  beginPump(session: CursorSession, owner: symbol): void {
    this.registerSession(session)
    if (session.pumpOwner && session.pumpOwner !== owner) {
      throw new CursorProtocolError("Cursor session already has an active pump")
    }
    session.pumpOwner = owner
    session.pumpActive = true
    session.answeredContinuation = undefined
  }

  isPumpOwner(session: CursorSession, owner: symbol): boolean {
    return !session.closed && session.pumpOwner === owner
  }

  endPump(session: CursorSession, owner: symbol): boolean {
    if (session.pumpOwner !== owner) return false
    session.pumpOwner = null
    session.pumpActive = false
    const deferred = session.deferredTerminalReason
    session.deferredTerminalReason = null
    if (deferred === "remote-clean-close" && this.holdsOnlyAnsweredWork(session)) {
      this.holdAfterCleanClose(session)
      return true
    }
    // A Run the host stopped is closed by its cancel, after it has read what Cursor sent last.
    if (deferred && !session.hostInterrupted) this.close(session, deferred)
    return true
  }

  /**
   * Cursor can close the Run cleanly while the host finishes an input copy
   * or clears a plan receipt after replying. Keep its final frames for the
   * next pump so the host need not rebuild the Run and repeat the work.
   */
  private holdsOnlyAnsweredWork(session: CursorSession): boolean {
    if (session.hostInterrupted) return false
    // Delivered, with the pump that plays Cursor's queued frames still to come.
    if (session.pending.size === 0) return !!session.answeredContinuation
    return [...session.pending.values()].every((pending) => pending.answered)
  }

  private holdAfterCleanClose(session: CursorSession): void {
    session.deferredTerminalReason = "remote-clean-close"
    // Nothing can be written to an ended stream; a heartbeat would fail and close the Run.
    if (session.heartbeatCancel) session.heartbeatCancel()
    else if (session.heartbeat) clearInterval(session.heartbeat)
    session.heartbeat = null
    trace(`sessionManager: Run closed cleanly while the host finishes answered steps; keeping it for the queued frames ` +
      `pending=${session.pending.size} queued=${session.heldFrames?.length ?? 0} sessionId=${session.sessionId}`)
  }



  /**
   * Swap the live bidi Run while a pump is still pulling frames.
   * Callers must cancel the session heartbeat and wait for the old stream's
   * write chain before this, so an in-flight heartbeat cannot close the session.
   */
  replaceStream(session: CursorSession, next: BidiStream, runId?: string): void {
    if (session.closed) throw new CursorProtocolError("Cannot replace stream on a closed Cursor session")
    session.heartbeatCancel?.()
    session.terminalUnsubscribe?.()
    session.terminalUnsubscribe = null
    session.deferredTerminalReason = null
    session.closeError = null
    const old = session.stream
    session.stream = next
    // Preserve session totals but give the replacement Run its own estimates.
    session.billing.estimatedUsd = 0
    session.billing.estimatedOutputTokens = 0
    session.billing.estimatedReasoningTokens = 0
    delete session.billing.ledgerEpoch
    if (runId !== undefined) session.runId = runId
    session.runsOpened = (session.runsOpened ?? 1) + 1
    session.frames = next.frames()[Symbol.asyncIterator]()
    session.queuedFrame = undefined
    session.heldFrames = undefined
    session.carriedToolStep = undefined
    session.stepOrder = undefined
    session.cursorWaits?.clear()
    for (const abort of session.childWaits?.values() ?? []) abort()
    session.childWaits?.clear()
    session.childWaitsEndedAt = undefined
    this.recordRunProgress(session, "run-request")
    this.subscribeTerminal(session)
    try { old.destroy() } catch { /* already closed */ }
  }

  private subscribeTerminal(session: CursorSession): void {
    const boundStream = session.stream
    const unsubscribe = boundStream.onTerminal?.(
      (event) => {
        if (session.stream !== boundStream) return
        this.onStreamTerminal(session, event)
      },
    ) ?? (() => {})
    if (session.closed) unsubscribe()
    else session.terminalUnsubscribe = unsubscribe
  }

  private key(sessionId: string, execId: number): string {
    return `${sessionId}:${execId}`
  }

  close(
    session: CursorSession,
    reason: SessionCloseReason = "ordinary-cleanup",
    error?: CursorProviderError,
  ): void {
    if (session.closed) return
    session.closed = true
    for (const abort of session.childWaits?.values() ?? []) abort()
    session.childWaits?.clear()
    releaseRunAwaitShellCalls(session.sessionId)
    session.closeError = error ?? session.closeError ?? null
    trace(`sessionManager.close: reason=${reason} pendingCount=${session.pending.size} blobs=${session.blobs.size}`)
    if (session.heartbeatCancel) session.heartbeatCancel()
    else if (session.heartbeat) clearInterval(session.heartbeat)
    session.heartbeat = null
    session.heartbeatCancel = null
    if (session.hardDeadlineTimer) this.clearTimer(session.hardDeadlineTimer)
    session.hardDeadlineTimer = null
    session.semanticDeadlineCancel?.()
    session.semanticDeadlineCancel = null
    session.terminalUnsubscribe?.()
    session.terminalUnsubscribe = null
    session.deferredTerminalReason = null
    if ((reason === "remote-error" || reason === "remote-clean-close" || reason === "reply-write-failed"
      || reason === "ambiguous-partial-write") && session.pending.size > 0) {
      this.lostRuns.delete(session.sessionId)
      this.lostRuns.set(session.sessionId, {
        sessionId: session.sessionId,
        scope: callScope(session),
        replaySafety: session.replaySafety,
        closeError: session.closeError,
        heldFrames: [...(session.heldFrames ?? [])],
        owedExecIds: new Set([...session.pending].flatMap(([id, pending]) => isOwedCursorExec(pending) ? [id] : [])),
        requestContext: session.requestContext,
        unread: { read: session.queuedFrame, buffered: session.stream.takeBufferedFrames?.() ?? [] },
        ...(reason === "ambiguous-partial-write" ? { ambiguousDelivery: true as const } : {}),
        verdictAt: Date.now(),
        // The calls' results can come back as late as a running tool may last.
        expiresAt: this.now() + Math.max(this.tombstoneTtlMs, RUNNING_TOOL_CAP_MS + this.tombstoneTtlMs),
      })
      while (this.lostRuns.size > this.tombstoneLimit) {
        const oldest = this.lostRuns.keys().next().value as string | undefined
        if (oldest === undefined) break
        this.lostRuns.delete(oldest)
      }
    }
    if (session.openCodeSessionId && !session.readOnlyConversation && LOST_RUN_REASONS.has(reason)) {
      // Calls Cursor still waited for. The host runs them on, so their results miss every checkpoint.
      // Fork: also the ones Cursor withdrew, since the host finishes those too.
      const owed = [...session.pending].filter(([, pending]) => !pending.bridged && !pending.answered)
      rememberLostRunCalls(session.openCodeSessionId, session.conversationId,
        owed.map(([id, pending]) => this.key(pendingScope(session, pending), id)))
    }
    for (const [id, pending] of session.pending) {
      const directory = pending.resultMetadata?.managed_job_directory
      if (typeof directory === "string") releaseUnstartedTerminal(directory)
      const key = this.key(pendingScope(session, pending), id)
      this.byExecId.delete(key)
      if (this.isTerminalReason(reason)) this.putTombstone(key, reason, session)
    }
    session.pending.clear()
    session.deliveredExecs = undefined
    session.queuedFrame = undefined
    session.heldFrames = undefined
    session.carriedToolStep = undefined
    session.stepOrder = undefined
    session.pumpOwner = null
    session.pumpActive = false
    session.displayToolCalls?.clear()
    session.mirroredTodos = undefined
    session.blobs?.clear()
    this.sessions.delete(session)
    this.noteUse(session.conversationId)
    this.noteUse(stoppedWith(session))
    if (session.openCodeSessionId) {
      const runs = openRunsBySession.get(session.openCodeSessionId)
      runs?.delete(session.sessionId)
      if (runs && runs.size === 0) openRunsBySession.delete(session.openCodeSessionId)
    }
    if (
      session.openCodeSessionId &&
      this.byOpenCodeSessionId.get(session.openCodeSessionId) === session
    ) {
      this.byOpenCodeSessionId.delete(session.openCodeSessionId)
    }
    try { session.stream.destroy() } catch { /* already closed */ }
  }

  /**
   * Close only if nothing is awaiting a tool result AND no pull() is actively
   * pumping this session. OpenCode aborts each doStream after finishReason
   * "tool-calls"; that abort must NOT tear down the Cursor Run stream.
   * Equally, a late cancel from the previous ReadableStream must not destroy
   * the session once the continuation has cleared pending and resumed pumping.
   * Returns true if the session was closed.
   */
  closeUnlessPending(session: CursorSession): boolean {
    if (session.closed) return true
    const pumpActive = this.isPumping(session)
    if (session.pending.size > 0 || pumpActive) {
      trace(
        `sessionManager.closeUnlessPending: KEEP open pendingCount=${session.pending.size} pumpActive=${pumpActive}`,
      )
      return false
    }
    this.close(session, "ordinary-cleanup")
    return true
  }

  dispose(): void {
    for (const session of [...this.sessions]) this.close(session, "process-disposed")
    this.byExecId.clear()
    this.toolCallRoutes.clear()
    this.lostRuns.clear()
  }

  sweepHardDeadlines(): void {
    for (const session of [...this.sessions]) {
      if (
        !session.closed &&
        [...session.pending.values()].some((pending) => this.hardDeadlineExpired(session, pending))
      ) {
        this.close(session, "hard-cap-expired")
      }
    }
  }

  private onStreamTerminal(session: CursorSession, event: BidiTerminalEvent): void {
    if (event.kind === "local-close" || session.closed) return
    const reason = event.kind === "remote-error" ? "remote-error" : "remote-clean-close"
    if (event.kind === "remote-error") session.closeError = event.error
    if (reason === "remote-clean-close" && session.pumpOwner === null && this.holdsOnlyAnsweredWork(session)) {
      this.holdAfterCleanClose(session)
      return
    }
    if (session.pumpOwner !== null || session.hostInterrupted) {
      session.deferredTerminalReason = reason
      return
    }
    this.close(session, reason, event.kind === "remote-error" ? event.error : undefined)
  }

  /**
   * The host tool-call id a continuation will send for this exec, when it is
   * not `cursor_<scope>_<execId>` (an early row bound to the real exec).
   * The route outlives its Run, like a tombstone, so a result that arrives
   * after the Run closed still names its exec and rebuilds from host history.
   */
  bindToolCall(toolCallId: string, sessionId: string, execId: number): void {
    this.toolCallRoutes.delete(toolCallId)
    this.toolCallRoutes.set(toolCallId, { sessionId, execId })
    while (this.toolCallRoutes.size > this.tombstoneLimit) {
      const oldest = this.toolCallRoutes.keys().next().value as string | undefined
      if (oldest === undefined) break
      this.toolCallRoutes.delete(oldest)
    }
  }

  toolCallExec(toolCallId: string): { sessionId: string; execId: number } | undefined {
    return this.toolCallRoutes.get(toolCallId)
  }

  /**
   * Leases only grow. Session activity renews from its own time; a running
   * host tool renews from now, but never past that tool's own ceiling. The
   * ceiling limits the tool's extension, not the lease activity already gave.
   */
  private refreshHardDeadline(session: CursorSession, pending: PendingExec): number {
    if (!session.openCodeSessionId) return pending.hardDeadlineAt
    const now = this.now()
    const toolCapAt = this.activitySource.runningToolDeadline?.(
      session.openCodeSessionId,
      now,
      RUNNING_TOOL_CAP_MS,
    )
    const activityAt = this.activitySource.lastActivityAt(session.openCodeSessionId)
    if (activityAt !== undefined && activityAt > pending.registeredAt) {
      const renewedDeadline = activityAt + session.policy.hardCapMs
      if (renewedDeadline > pending.hardDeadlineAt) {
        pending.hardDeadlineAt = renewedDeadline
        trace("continuation lease renewed from OpenCode session activity")
      }
    }
    // Any expired pending closes the Run, so a running tool holds every pending exec, unless
    // Cursor aborted them all and no longer waits on the Run.
    if (toolCapAt !== undefined && [...session.pending.values()].some((other) => !other.aborted)) {
      const renewedDeadline = Math.min(now + session.policy.hardCapMs, toolCapAt)
      if (renewedDeadline > pending.hardDeadlineAt) {
        pending.hardDeadlineAt = renewedDeadline
        trace("continuation lease renewed while a host tool is running")
      }
    }
    return pending.hardDeadlineAt
  }

  private hardDeadlineExpired(session: CursorSession, pending: PendingExec): boolean {
    return this.now() >= this.refreshHardDeadline(session, pending)
  }

  private scheduleHardDeadline(session: CursorSession): void {
    if (session.hardDeadlineTimer) this.clearTimer(session.hardDeadlineTimer)
    session.hardDeadlineTimer = null
    if (session.closed || session.pending.size === 0) return
    const earliest = Math.min(
      ...[...session.pending.values()].map((pending) => this.refreshHardDeadline(session, pending)),
    )
    const delayMs = Math.max(0, earliest - this.now())
    const timer = this.setTimer(() => {
      session.hardDeadlineTimer = null
      if (session.closed) return
      if (
        [...session.pending.values()].some((pending) => this.hardDeadlineExpired(session, pending))
      ) {
        this.close(session, "hard-cap-expired")
      } else {
        this.scheduleHardDeadline(session)
      }
    }, delayMs)
    session.hardDeadlineTimer = timer
    const unref = (timer as unknown as { unref?: () => void }).unref
    if (typeof unref === "function") unref.call(timer)
  }

  /** By the session's id or by one of its call scopes. */
  lostRun(scope: string): LostRun | undefined {
    const sessionId = scopeSessionId(scope)
    const run = this.lostRuns.get(sessionId)
    if (run && this.now() >= run.expiresAt) {
      this.lostRuns.delete(sessionId)
      return undefined
    }
    return run
  }

  private getTombstone(key: string): Tombstone | undefined {
    const tombstone = this.tombstones.get(key)
    if (!tombstone) return undefined
    if (this.now() >= tombstone.expiresAt) {
      this.tombstones.delete(key)
      return undefined
    }
    return tombstone
  }

  private putTombstone(
    key: string,
    reason: ContinuationTerminalReason | "delivered",
    session: CursorSession,
    settled?: Tombstone["settled"],
  ): void {
    if (session.sideRun) {
      this.sideRunIds.delete(session.sessionId)
      this.sideRunIds.add(session.sessionId)
      while (this.sideRunIds.size > this.tombstoneLimit) {
        this.sideRunIds.delete(this.sideRunIds.values().next().value!)
      }
    }
    this.tombstones.delete(key)
    this.tombstones.set(key, {
      reason,
      settled,
      expiresAt: this.now() + this.tombstoneTtlMs,
    })
    while (this.tombstones.size > this.tombstoneLimit) {
      const oldest = this.tombstones.keys().next().value as string | undefined
      if (oldest === undefined) break
      this.tombstones.delete(oldest)
    }
  }

  private isTerminalReason(reason: SessionCloseReason): reason is ContinuationTerminalReason {
    return !["ordinary-cleanup", "turn-ended", "initial-write-failed"].includes(reason)
  }
}

/**
 * The oldest unread frame: what the held-Run reader queued, then the queued
 * read, else a new one. The reader queues frames only after taking
 * `queuedFrame` and only while nothing pumps, so `heldFrames` are always older.
 */
export function readSessionFrame(session: CursorSession): Promise<IteratorResult<Frame>> {
  const held = session.heldFrames?.shift()
  if (held) return Promise.resolve({ done: false, value: held })
  const queued = session.queuedFrame
  session.queuedFrame = undefined
  return queued ?? session.frames.next()
}

/** Give a frame a reader took back to the next reader, ahead of every frame still unread. */
export function putBackFrame(session: CursorSession, read: IteratorResult<Frame>): void {
  if (!read.done) (session.heldFrames ??= []).unshift(read.value)
  else session.queuedFrame ??= Promise.resolve(read)
}

export const sessionManager = new SessionManager()

function installProcessCleanup(): void {
  const dispose = () => {
    try {
      sessionManager.dispose()
    } catch {
      /* ignore */
    }
  }
  process.once("exit", dispose)
  process.once("beforeExit", dispose)
}

installProcessCleanup()
