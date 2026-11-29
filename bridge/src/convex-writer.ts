// Maps normalized bridge events onto the INTERNAL Convex stream mutations.
//
// Why an HTTP ingest endpoint and NOT a deploy-key client:
//   `internal.stream.*` are internalMutations — not callable from a browser and
//   not callable from the public `ConvexHttpClient` (admin auth is a private,
//   untyped CLI-only path). The supported server->Convex pattern is to POST to
//   an authenticated httpAction that holds the secret and runs the internal
//   mutations via `ctx.runMutation`. The bridge therefore speaks to ONE Convex
//   ingest endpoint (convex/bridge_ingest.ts) with a Bearer secret.
//
// The `ConvexWriter` INTERFACE is the load-bearing seam: run-manager depends on
// it, the live HTTP writer implements it, and the test substitutes a fake that
// records the calls. Keeping media resolution behind the interface means the
// fake records `addMedia` without touching the filesystem or Convex storage.

import { Readable } from "node:stream";
import { MEDIA_TOO_LARGE_CODE, type MediaFetcher } from "./core/media-fetcher.js";

/** Mirrors convex/schema.ts messagePart `tool` variant. */
export interface ToolPart {
  kind: "tool";
  name: string;
  phase: string;
  input?: unknown;
  output?: unknown;
  /** Provider tool-call id — Convex addPart's upsert key (start->completed
   *  collapse into one part). */
  toolCallId?: string;
  /** The call this one ran inside (a tool called from a code-mode `exec`'s code): the
   *  live frame's `parentToolCallId`, so the card is ranked under its parent while the
   *  reply is still being written (the rows carry the same fact once read). */
  parentToolCallId?: string;
  /** UTF-16 offset into the turn's visible text when the sink emitted this
   *  part (narrative anchor). Omitted on delivery/announce runs. */
  textOffset?: number;
  /** The gateway's RISK VERDICT on this tool's output (Hermes `tool.output_risk`).
   *  Content-free by construction: a finding is a pattern identifier, never the matched
   *  text. */
  risk?: { level: string; findings: string[]; redacted: boolean };
}

/** Mirrors convex/schema.ts messagePart `widget` variant: an inline widget the agent
 *  showed in its reply. A DESCRIPTOR — the document bytes are fetched per view,
 *  after an access check, and never stored (providers/openclaw/widgets.ts). */
export interface WidgetPart {
  kind: "widget";
  provider: "openclaw";
  /** Which carrier named it (providers/openclaw/widgets.ts `WidgetOrigin`): Convex
   *  registers a view to the conversation from `tool` only. */
  origin: "tool" | "canvas" | "shortcode";
  viewId: string;
  title?: string;
  preferredHeight?: number;
  sandbox: "scripts";
}

/** Mirrors convex/schema.ts messagePart `reasoning` variant. `nature` (0.103.0): the
 *  model's reasoning (`thinking`) or the agent's work note (`commentary`); absent on what an
 *  older bridge wrote, which was always a work note. */
export type ReasoningNature = "thinking" | "commentary";
export interface ReasoningPart {
  kind: "reasoning";
  text: string;
  nature?: ReasoningNature;
  /** A live work note's key (a digest of its preamble item id): the upsert key. */
  itemKey?: string;
  /** Its place in the narrative: the reply's line start when it landed (like a tool's). */
  textOffset?: number;
}
export type ReasoningPartOptions = { nature?: ReasoningNature; itemKey?: string; textOffset?: number };

/** Mirrors convex/schema.ts messagePart `compaction` variant: the gateway
 *  summarized this session's older context during the turn. Content-free —
 *  the phase ("preflight" | "midturn") + detection timestamp only. */
export interface CompactionPart {
  kind: "compaction";
  phase: string;
  at: number;
  /** WHY the gateway compacted, from its own `session.operation` account
   *  (W2 / G-09), already ALLOWLISTED. Absent = UNKNOWN (the event is broadcast
   *  `dropIfSlow`), and the marker then says nothing about the cause rather than
   *  implying a pre-emptive threshold compaction. */
  reason?: string;
}

// The provenance part shape lives in core/provenance.ts (pure contract module).
export type { ProvenancePart } from "./core/provenance.js";
// The cron part shape lives in core/cron-part.ts (pure contract module).
export type { CronPart } from "./core/cron-part.js";
import type { CronPart } from "./core/cron-part.js";
import type { TurnRetry, TurnRetryReason } from "./core/events.js";
// The plan part shape lives in core/plan-part.ts (pure contract module).
export type { PlanPart } from "./core/plan-part.js";
import type { PlanPart } from "./core/plan-part.js";
import type {
  AgentRequestGatewayFailure,
  AgentRequestGatewayFailureOutcome,
  AgentRequestRecord,
  AgentRequestSettle,
  AgentRequestSettleOutcome,
} from "./core/agent-requests.js";
import { errForLog } from "./core/log-safe-error.js";
import type { SnapshotSource } from "./core/snapshot-source.js";

export type FinalizeStatus = "complete" | "error" | "aborted";

/**
 * QUEUE MODE of a bubble's live text (OpenClaw 2026.10.33+, providers/openclaw/normalizer.ts
 * `liveTextIsTail`): `tail: true` on a live-text write says the text is the gateway's stream
 * tail — what its transcript has not recorded yet — never the run's whole text. Convex then
 * shows the run's rows before it. Absent: cumulative, the meaning every earlier write had.
 * Never sent in cumulative mode.
 */
/** One row a repère needs stored: its run (the name its row carries) and its `seq`. */
export type RowRef = { runId: string; seq: number };
/** QUEUE MODE: what the gateway had recorded when it sent a `replace` or a terminal
 *  (providers/openclaw/row-ledger.ts): `through`, the highest `seq` of the turn's run rows read before it on the
 *  conversation socket; `needed`, the turn's assistant rows among them. */
export type RowsMark = { through: number; needed: RowRef[] };

export interface LiveTextOpts {
  tail?: true;
  /** Queue mode, on a `replace` or a terminal: the REPÈRE the frame was read with
   *  (providers/openclaw/row-ledger.ts) — the rows the gateway recorded before it. Convex
   *  shows the text with the rows up to `through` once every row `needed` is stored
   *  (convex/lib/liveTail.ts). */
  rows?: RowsMark;
}

/** A finalize's queue-mode facts (`LiveTextOpts`): `retired` — the gateway retired part of
 *  the run, so `text` is the tail and the rows hold the rest; `complete` — the run's whole
 *  text, the fallback of a conversation no row will ever complete. Sent with `retired`
 *  only, and only in queue mode. */
export interface FinalTextOpts extends LiveTextOpts {
  retired?: true;
  complete?: string;
  /** Not a wire field: the finalize is sent WITHOUT `text`, which Convex reads as "keep
   *  the text the bubble holds" (convex/stream.ts `finalizeMessageCore`). Queue mode only:
   *  a resumed turn ended before learning what its bubble shows. */
  keepText?: true;
}

/**
 * A sub-agent observation upsert (see convex/subAgents.ts + the SubAgentObserver).
 * Keyed by `childSessionKey`. NOT message-scoped -- a child outlives the parent
 * turn -- so the writer records it independent of any message stream. `resultText`
 * is the child's own answer with server-paths already stripped by the observer.
 */
export interface SubAgentRecord {
  chatId: string;
  parentMessageId?: string | null;
  /** Anchor provenance: TRUE = correlated (see observer). Absent = fallback. */
  anchorExact?: boolean;
  childSessionKey: string;
  /** Row family: a spawned sub-agent (default) or a gateway BACKGROUND TASK
   *  engagement (`task:<taskId>` rows born from an async tool result). */
  kind?: "subagent" | "task";
  /** The delivery run this child was spawned INSIDE (`<tool>:<taskId>:ok`):
   *  lets the announce merge fall back to the ENGAGEMENT's anchor when the
   *  delivery run never opened a message of its own. */
  bornOfRun?: string;
  /** PROJECTION `on` (phase 5): a TASK row's starting run — the `runId` of the tool frame
   *  that carried `{async:true, taskId}`. Sent only for a projected turn. */
  startRunId?: string;
  /** The child's RUN id from its `sessions_spawn` result — what the gateway's
   *  requester-settle wake names, and so the only exact join from that wake back
   *  to the bubble that spawned the child (convex/lib/deliveryRuns.ts). */
  childRunId?: string;
  /** The per-run limit the `sessions_spawn` call declared (seconds, 0 = none) —
   *  so a child cut off by it is told as such, with its figure. A top-level field
   *  on purpose, never inside `sessionMeta`: the ingest passes that object whole
   *  to a validator, and a Convex older than this field would refuse the entire
   *  upsert — the registration with it. */
  runTimeoutSeconds?: number;
  taskName?: string;
  /** The bound the TOOL declared for this background task (async-start details).
   *  Carried so the row can be bounded by the task's own deadline rather than by a
   *  24 h net the liveness poll keeps resetting. */
  declaredTimeoutMs?: number;
  status: "running" | "done" | "error" | "aborted";
  resultText?: string;
  phase?: string;
  // The failure reason on a status:"error"/"aborted" child (sanitized + capped). Lets the
  // monitor show WHY a sub-agent failed / why the parent is stuck.
  errorMessage?: string;
  /** The gateway's OWN terminal word for the child, when Atrium's four-state enum cannot
   *  hold the distinction: `timeout` and `failed` both land on `error`, and a reader who
   *  cannot tell them apart cannot act on either. Enum-checked, never free text. */
  providerStatus?: string;
  /** Per-branch ROLLUPS the gateway reports when a child ends. Numbers only, on purpose —
   *  see the emission site for what is deliberately NOT taken from that payload. */
  rollup?: {
    inputTokens?: number;
    outputTokens?: number;
    reasoningTokens?: number;
    apiCalls?: number;
    durationSeconds?: number;
  };
  /** The STABLE class of that reason, from the shared classifier (W2 / G-11):
   *  a child that died of a context overflow is now countable, not just
   *  readable. Allowlisted at the ingest boundary. */
  errorCode?: string;
  /** The run whose own terminal the GATEWAY classed as a timeout: the `runId` of the
   *  child's `chat` error frame carrying `errorKind:"timeout"`. A structured fact, never
   *  read from the sentence. On OpenClaw 2026.10.33 a child cut off while a tool ran
   *  leaves a session row that reads `interrupted` (as a restart does); this names the
   *  run so the row's word can be told apart (convex/lib/sessionRowStatus.ts). A
   *  top-level field, like `runTimeoutSeconds`: an older Convex ignores it. */
  timedOutRunId?: string;
  // The tools the CHILD called -- NAME + lifecycle status ONLY here (the cheap,
  // always-loaded summary on the subAgents doc). The full per-tool DETAIL (args +
  // result) rides on `toolPart` below and is routed to a SEPARATE table. Deduped/
  // merged by the Convex upsert.
  tools?: Array<{ name: string; status: "running" | "done"; toolCallId?: string }>;
  // OPTIONAL per-tool DETAIL piggybacked on the same tool-frame emission: the args /
  // result for ONE tool call. Session.flushSubAgentObserved routes it to its own
  // table (subAgentToolParts) so a many-tool child does not re-push the whole tools[]
  // array per write. In-app user data; server-paths stripped by the observer.
  toolPart?: SubAgentToolPartRecord;
  // The child's STATIC session config (model / reasoning / speed / scope), emitted
  // ONLY when a static field changes (write-once in practice). CONFIG, not content.
  sessionMeta?: SubAgentSessionMeta;
  // Last-known run telemetry (runtime/tokens/cost), attached ONLY to upserts that are
  // already being written (heartbeat + terminal) — never a write trigger by itself.
  telemetry?: SubAgentTelemetry;
  // Phase 2c: when set, this frame carried the reply to a USER INTERACTION (the child
  // was re-woken by a chat.send from "Interagir"). Routed to the interaction record
  // (NOT the subAgents.resultText, which stays the original answer). Present only on
  // the interaction's terminal frame.
  interactionReply?: SubAgentInteractionReply;
}

/** A child's SESSION ROW as the bridge read it from the gateway (0.101.4): the status
 *  the Control UI shows. Forwarded as read — Convex derives the badge and orders reads by
 *  `snapshotAt` (convex/lib/sessionRowStatus.ts). */
export interface SubAgentRowStatusRecord {
  chatId: string;
  childSessionKey: string;
  /** The row's `status` (packages/gateway-protocol/src/schema/sessions-row.ts:156). */
  status?: string;
  hasActiveRun?: boolean;
  /** The row's `lastRunId`: the run its terminal projection belongs to (:159-160). */
  runId?: string;
  /** The row's `snapshotAt`: the gateway's sampling time (:139-140). */
  snapshotAt?: number;
  /** The row's parent (`spawnedBy`, :163): which complete child list may report it gone. */
  parentKey?: string;
  /** The gateway stated there is NO session under this key any more (`sessions.describe`
   *  answered `{ session: null }`) — e.g. deleted by `cleanup: "delete"`. */
  absent?: true;
}

/** Convex's answer to a row write: applied, or why not (no such child yet, another
 *  chat's, an older read than the one held). */
export type SubAgentRowStatusResult =
  | { applied: true; display: string }
  | { applied: false; reason: string };

/** The child's reply to a user interaction (2c), keyed by the Convex interactionId. */
export interface SubAgentInteractionReply {
  interactionId: string;
  status: "done" | "error";
  replyText?: string;
  errorMessage?: string;
  /** The reply carried a widget the sub-agent panel cannot show (it renders text):
   *  its shortcode is removed from `replyText` and the panel says a widget was shown. */
  widgetOmitted?: true;
  /** A chat ERROR that may still be recovered (the gateway's overflow recovery can
   *  resume the same run): Convex holds new interactions for the recovery grace. */
  provisional?: true;
}

/** The child's STATIC session config for the panel session bar. CONFIG (SOC2-safe);
 *  live telemetry (tokens/cost/runtime) rides on SubAgentTelemetry instead --
 *  attached only to already-scheduled upserts, never a write-per-tick. */
export interface SubAgentSessionMeta {
  model?: string;
  modelProvider?: string;
  thinkingLevel?: string;
  fastMode?: boolean;
  controlScope?: string;
  subagentRole?: string;
  spawnDepth?: number;
  // Spawn-time config (from the sessions_spawn args). ALL optional (present only when
  // the spawn set them). `context: "fork"` branches the parent transcript into the
  // child (config, but a higher-sensitivity content signal). `gatewayKind` is the
  // source gateway (session.agentRuntime.id) — the provider seam for a later Hermes.
  context?: string;
  runtime?: string;
  mode?: string;
  cleanup?: string;
  sandbox?: string;
  gatewayKind?: string;
  // Extended spawn args (label / cwd / target agentId / lightContext) + child session
  // statics (sessionId, spawnedWorkspaceDir) — so every embedded spawn parameter the
  // gateway exposes reaches the panel. Same sensitivity class as taskName (config;
  // paths sanitized by the observer before they land here).
  label?: string;
  cwd?: string;
  agentId?: string;
  lightContext?: boolean;
  sessionId?: string;
  spawnedWorkspaceDir?: string;
}

/** The child's run TELEMETRY (runtime / tokens / estimated cost, from
 *  `payload.session` on child frames). These change every frame, so the observer
 *  keeps the last-known values IN MEMORY and attaches them only to upserts that are
 *  already being written (heartbeat + terminal) — the write cadence never changes.
 *  Content-free numbers (SOC2-safe). */
export interface SubAgentTelemetry {
  runtimeMs?: number;
  totalTokens?: number;
  estimatedCostUsd?: number;
  startedAt?: number;
}

/**
 * Per-tool DETAIL for a sub-agent's call: the input (argsText) + output (resultText),
 * keyed by (childSessionKey, toolCallId). Stored in its OWN table, fetched on demand
 * by the panel. The observability surfaces (MCP / KPI / traces) never carry this --
 * it is the user's own in-app data, with server-paths stripped + lengths capped.
 */
export interface SubAgentToolPartRecord {
  chatId: string;
  childSessionKey: string;
  toolCallId: string;
  name: string;
  status: "running" | "done" | "error";
  argsText?: string;
  resultText?: string;
}

/**
 * The seam between the run-manager and Convex. Each method maps 1:1 onto an
 * internal stream mutation (see convex/stream.ts). All calls MUST be awaited in
 * order by the run-manager so appendDelta ordering is deterministic.
 */
/** One transcript row, as identities (transcript redesign, phase 1). Provider-neutral:
 *  the OpenClaw reader fills it (providers/openclaw/transcript-rows.ts). */
export interface TranscriptRowReport {
  entryId: string;
  seq: number;
  role: string;
  runId?: string;
  sendId?: string;
  steerTargetRunId?: string;
  mirrorOrigin?: string;
  runTerminal?: boolean;
  hidden: boolean;
  visible: boolean;
  toolCallIds?: string[];
  /** Projection `on` (phase 4): what the row shows (display text, yield acknowledgment). */
  text?: string;
  yieldAck?: string;
  /** Projection `on` (phase 5): the sub-agents the row's run launched. */
  spawns?: Array<{ childSessionKey: string; childRunId: string }>;
  /** Projection `on` (final design step 1): what the row shows, in order, and the identity
   *  facts beside it (providers/openclaw/transcript-rows.ts `TranscriptRow`). */
  blocks?: TranscriptRowBlockReport[];
  blocksTruncated?: true;
  transcriptPosition?: {
    source: string;
    rawSeq: number;
    activity?: { afterRawSeq: number | null; scopeId: string; startOrder: number };
  };
  idempotencyKind?: "message-tool" | "internal-source-reply" | "user" | "settled-finalization-fallback" | "other";
  deliveryMirror?: true;
  stopReason?: string;
  errorMessage?: string;
  provenanceKind?: string;
  provenanceSourceTool?: string;
  /** A stream segment split out of its transcript row (transcript-rows.ts
   *  `streamSegmentEntryId`): shown right before its owner. */
  streamSegment?: true;
  /** Its place among the segments of the same row, as `chat.history` lists them. */
  segmentOrder?: number;
  /** The model's reasoning the row carries (transcript-rows.ts `rowThinking`), and whether
   *  the gateway capped it. */
  thinking?: string;
  thinkingTruncated?: true;
  /** The row is the agent's work note (transcript-rows.ts `rowIsCommentary`). */
  commentary?: true;
}

/** One block of a row (providers/openclaw/row-blocks.ts `RowBlock`). */
export type TranscriptRowBlockReport =
  | { type: "text"; text?: string; omitted?: true }
  | {
      type: "file";
      kind: "image" | "audio" | "video" | "document";
      artifactId?: string;
      mediaSource?: string;
      remote?: true;
      url?: string;
      errorCode?: "file-not-found" | "unsupported-format" | "delivery-failed";
      omitted?: true;
      mimeType?: string;
      sizeBytes?: number;
      label?: string;
    }
  | {
      type: "tool";
      toolCallId: string;
      name?: string;
      status: "call" | "result" | "error";
      input?: unknown;
      output?: unknown;
      inputOmitted?: true;
      inputBytes?: number;
      outputOmitted?: true;
      outputBytes?: number;
    }
  | { type: "widget"; viewId: string; title?: string; preferredHeight?: number; origin: "tool" | "canvas" | "shortcode" };

/** A file Convex asks the bridge to copy (convex/transcriptFiles.ts `FileToCopy`). */
export interface TranscriptFileToCopy {
  fileId: string;
  sessionKey: string;
  artifactId?: string;
  mediaSource?: string;
  kind: string;
  mimeType?: string;
  sizeBytes?: number;
  label?: string;
  attempts: number;
}

export interface TranscriptFileCopiedReport {
  fileId: string;
  storageId: string;
  /** Hex SHA-256 of the bytes that streamed (the source's, byte for byte). */
  sha256: string;
  sizeBytes: number;
  mimeType: string;
}

export interface TranscriptFileFailedReport {
  fileId: string;
  /** `gone`: the gateway no longer has it; `refused`: it will never be copied (too large,
   *  media disabled, a source the fetcher refuses); `retry`: a transient failure. */
  outcome: "gone" | "refused" | "retry";
  reason: string;
}

/** Convex's answer about one file (its state after the report). */
export interface TranscriptFileAnswer {
  ok?: boolean;
  state?: string;
  /** The copy lost a race (another copy finalized first): its blob was released. */
  duplicate?: boolean;
}

/** What one transcript read posts (convex/transcriptProjection.ts `applyTranscript`). */
export interface TranscriptApplyReport {
  chatId: string;
  sessionKey: string;
  sessionId: string;
  /** `live`: rows CU-16 admitted from `session.message` (phase 2) — rows only, never a
   *  cursor, a floor or session state. */
  kind: "page" | "delta" | "reset" | "live";
  deltaCursor?: string;
  rows: TranscriptRowReport[];
  terminals: Array<{
    runId: string;
    status: "completed" | "error" | "aborted" | "timeout" | "yielded";
    emptyFinal?: true;
    at: number;
  }>;
  activeRunIds?: string[];
  hasActiveRun?: boolean;
  /** Projection `on`: the session's last run ended failed/timed out, with its recorded
   *  error (providers/openclaw/transcript-rows.ts `LastRunFailure`). */
  lastRunFailure?: { runId: string; status: "failed" | "timeout"; error: string };
  /** The session's queue modes (`sessionInfo.queueMode` / `effectiveQueueMode`). */
  queueMode?: string;
  effectiveQueueMode?: string;
  unidentified: number;
  /** When the read was ISSUED (epoch ms, strictly increasing per reconciler): Convex
   *  never lets an older read replace the cursor or the session. */
  readAt: number;
  /** The sends this read asked the gateway about (`chat.history` `inputRunIds`). */
  inputRunIds?: string[];
  /** Projection `on` (phase 4): the runs the bridge's foreground turn owns. */
  foregroundRunIds?: string[];
  /** Projection `on` (phase 4): a `live` post carrying only row TEXT ahead of its read
   *  (providers/openclaw/transcript-shadow.ts `chunkTextRows`). */
  textsOnly?: boolean;
  /** The gateway's custody of accepted inputs (`pendingInputs`), identity only. */
  pendingInputs?: {
    total: number;
    queuedCount?: number;
    /** The page was the whole list (see transcript-rows.ts PendingInputsFacts). */
    complete?: true;
    items: Array<{
      runId?: string;
      state: "queued" | "cancelled" | "interrupted";
      queued?: true;
    }>;
  };
  /** Receipts for the asked sends (`inputReceipts`). */
  inputReceipts?: Array<{
    runId: string;
    state: "pending" | "consumed";
    queued?: true;
    cancelled?: true;
  }>;
  /** Asked sends, ACKed before the read was issued, for which the gateway answered NO
   *  receipt at all (an exact queried absence). */
  inputAbsent?: string[];
  /** Asked sends whose receipt the reply carried but Atrium could not interpret (an
   *  unknown state): observed, never absent. */
  inputUnreadable?: string[];
}

export interface ConvexWriter {
  /** THE TRANSCRIPT PROJECTION (phase 1, shadow): record one `chat.history` read as
   *  identities. Never touches a message. Optional: fakes that predate it skip it. */
  /** Resolves to Convex's answer (phase 4: `settledRuns`, the runs the projection found
   *  over); void on fakes that predate it. */
  applyTranscript?(
    report: TranscriptApplyReport,
  ): Promise<{ ok?: boolean; reason?: string; settledRuns?: unknown; filesToCopy?: unknown } | void>;
  /** PROJECTION `on` (final design step 2): stream one transcript file's bytes into
   *  Convex storage (an upload URL, then the bytes); resolves to the storage id. */
  transcriptFileUpload?(stream: Readable, mimeType: string): Promise<string>;
  /** …and report the copy (convex/transcriptFiles.ts `finalizeCopy`). */
  transcriptFileCopied?(report: TranscriptFileCopiedReport): Promise<TranscriptFileAnswer>;
  /** …or why it could not be made (`noteCopyFailure`). */
  transcriptFileFailed?(report: TranscriptFileFailedReport): Promise<TranscriptFileAnswer>;
  /** run start -> internal.stream.startAssistant; returns the new message id,
   *  or NULL when the run has nowhere to land — the user stopped the work this
   *  delivery carries, so it is dropped whole and nothing that follows it
   *  (deltas, snapshot, finalize) should be written.
   *  `sessionKey` (optional, additive) is the gateway session the turn runs
   *  under — the deterministic reply-to-send join key. */
  startAssistant(
    chatId: string,
    runId: string | null,
    sessionKey?: string | null,
    /** The OUTBOX row this turn was dispatched from (correlation for
     *  outboxReconcile); null on a gateway-initiated turn. */
    dispatchOutboxId?: string | null,
    /** Projection `on` (phase 4): the run's bubble opens AFTER steered inputs already
     *  cut it (CU-20) — it is that segment, not the run's first. */
    runSegment?: number,
    /** 0.102.1: the turn is a projected (OpenClaw) one — Convex stamps the bubble so the
     *  stuck-stream watchdog leaves its end to the gateway. */
    opts?: { projected?: boolean },
  ): Promise<string | null>;
  /** PROJECTION `on` (phase 3, CU-20): settle this run's live bubble at a steered input
   *  and open the next segment after `afterMessageId`; returns the new segment's id, or
   *  null when the bubble was no longer streaming. Optional: fakes that predate it skip
   *  the split (the run then keeps one bubble). */
  splitSegment?(
    messageId: string,
    afterMessageId: string | null,
    /** The settling segment's whole text (authoritative, like a finalize's). */
    text?: string,
    /** Queue mode (`LiveTextOpts`): the settling segment shows its rows; `text` is "". */
    opts?: LiveTextOpts,
  ): Promise<string | null>;
  /** PROJECTION `on` (phase 3, CU-8): a distinct late final of a settled run. `writeKey`
   *  names THIS write (the same across its retries): with it the write may be asked
   *  again — a failure it could not ask again is marked (`lateFinalAskedOnce`). */
  appendLateFinal?(args: {
    chatId: string;
    runId: string;
    messageId: string | null;
    text: string;
    sessionKey: string | null;
    writeKey?: string | null;
  }): Promise<string | null>;
  /** Text the run sent after its bubble settled: written only as a strict extension of
   *  that message's text (internal.stream.completeSettledText). True: the message holds
   *  this text (written now, or by an earlier attempt). False: refused. */
  completeSettledText?(args: { messageId: string; runId: string; text: string; tail?: true; rows?: RowsMark }): Promise<boolean>;
  /** message.delta -> internal.stream.appendDelta. */
  appendDelta(messageId: string, text: string, opts?: LiveTextOpts): Promise<void>;
  /** The bubble the TRANSCRIPT made for a run (projection `on`, codex phase 4 pass 21):
   *  a run closed by the transcript before its bubble opened here still delivers its
   *  media and terminal — onto that bubble. Verified by Convex against this bridge's
   *  bound instance, the chat, the session, the run and its segment. Null when none. */
  findProjectedBubble?(chatId: string, sessionKey: string, runId: string, segment: number): Promise<string | null>;
  /** The gateway stated, after the bubble opened under a queued input's CLIENT run, that
   *  the run's transcript rows carry `runId` (OpenClaw 2026.10.33 — run-manager
   *  `linkLate`): Convex records it on the bubble, so those rows land on it. Resolves
   *  once EVERY bubble of the run is covered (Convex takes them a page at a time). False
   *  when Convex did not take it (the execution run already shows in another bubble). */
  linkRunBubble?(messageId: string, clientRunId: string, runId: string): Promise<boolean>;
  /** The LIVE terminal of a run the transcript already closed (run-manager
   *  `reconcileTranscriptClosed`, codex phase 4 pass 18): carries THAT run's generation
   *  explicitly — the bubble may belong to another run by now (an announce took it
   *  over) — and touches no per-message writer state (another generation's buffers). */
  finalizeClosedRun?(
    messageId: string,
    runId: string,
    status: FinalizeStatus,
    error: string | null,
    errorKind: string | null,
    finalizeCause: string,
  ): Promise<void>;
  /** The compaction VERDICT (G-08): the last compaction failed for good, so the
   *  session never shrank and the NEXT turn is likely to hit the context wall.
   *  Chat-scoped on purpose — it must outlive the turn that observed it. */
  /** The gateway session was REPLACED (a reset, or a rollover the bridge detects
   *  as fresh): drop every session-scoped context measure and the compaction
   *  verdict, keeping anything already observed for the NEW session. */
  clearSessionState?(chatId: string, observedAt: number): Promise<void>;

  setSessionOverfull?(
    chatId: string,
    overfull: boolean,
    /** Frame-RECEIPT time, so a verdict observed before a session reset still
     *  loses the reset fence when its write queues behind slower ones. */
    observedAt?: number,
  ): Promise<void>;

  /** message.snapshot -> internal.stream.setSnapshot. `replace` declares an
   *  AUTHORIZED shrink (compaction reset / upstream `replace` refresh); without
   *  it Convex refuses a snapshot that would shorten the displayed reply.
   *  `source` names the producing path (closed vocabulary) for the guard's trace. */
  setSnapshot(
    messageId: string,
    text: string,
    replace?: boolean,
    source?: SnapshotSource,
    opts?: LiveTextOpts,
  ): Promise<boolean>;
  /** tool.status -> internal.stream.addPart(kind:tool). */
  addToolPart(messageId: string, part: ToolPart): Promise<void>;
  /** reasoning -> internal.stream.addPart(kind:reasoning): assistant prose that is not
   *  the reply, rendered in the message BODY. Optional so lightweight test writers need
   *  not implement it. */
  addReasoningPart?(messageId: string, text: string, opts?: ReasoningPartOptions): Promise<void>;
  /** A successful cron-tool mutation -> internal.stream.addPart(kind:cron).
   *  Optional so lightweight test writers need not implement it. */
  addCronPart?(messageId: string, part: CronPart): Promise<void>;
  /** A successful update_plan call -> internal.stream.addPart(kind:plan).
   *  Optional so lightweight test writers need not implement it. */
  addPlanPart?(messageId: string, part: PlanPart): Promise<void>;
  /** plan.advance -> internal.stream.advancePlanPart: update_plan calls on a
   *  DELIVERY run (no tool frames on the wire) only prove the plan moved.
   *  Convex advances the message's CURRENT plan part (greatest stamp — see
   *  convex/lib/planOrder.ts, not the last row) one step per call, or settles
   *  it when the turn left the pipeline idle (settleIfIdle + no running
   *  child). */
  advancePlanPart?(
    messageId: string,
    count: number,
    settleIfIdle: boolean,
    /** When the sink decided the advance — the part it writes must be
     *  orderable against a replayed clear (src/chat/planView.ts). */
    stamp?: number,
  ): Promise<void>;
  /** Silent (NO_REPLY) sub-agent announce -> flip the child's stuck running
   *  row (startAssistant's settle only runs on the visible path). */
  settleAnnouncedChild?(chatId: string, childSessionKey: string): Promise<void>;
  /** An EMPTY native plan on a SILENT delivery run -> internal.stream.clearPlanPart:
   *  the run opened no bubble (an empty plan is not visible work), yet the
   *  checklist it replaces is still shown on the anchored parent. Keyed by
   *  (chat, runId) like settleAnnouncedChild: Convex resolves the anchored
   *  message through the run's engagement row and appends the empty plan. */
  clearPlanPart?(
    chatId: string,
    runId: string,
    /** When the sink RECEIVED the empty plan frame. Re-posted unchanged by a
     *  retry, which is what makes the clear lose to a plan published after it
     *  (src/chat/planView.ts `resolveCurrentPlan`). */
    stamp?: number,
  ): Promise<void>;
  /** context.compaction -> internal.stream.addPart(kind:compaction): the
   *  gateway summarized older context during this turn (user-facing marker). */
  addCompactionPart(messageId: string, part: CompactionPart): Promise<void>;
  /** One content-free `chat.gateway_pressure` trace per turn (fire-and-forget
   *  at the call site, AFTER finalize): pre-turn fill counters + whether the
   *  gateway compacted. Never blocks or fails a turn. */
  recordGatewayPressure(
    chatId: string,
    messageId: string,
    data: {
      totalTokens?: number | null;
      contextTokens?: number | null;
      costUsd?: number | null;
      toolCalls?: number;
      compaction: string | null;
      /** Whether this turn HAD a pre-send describe to read its pressure from
       *  (`presend_describe`), or none at all (`absent` — a gateway-initiated run
       *  opens without one, and the gateway stamps no usage on its agent events). The
       *  null counters then mean "never measured", not "telemetry lost". */
      pressureSource?: "presend_describe" | "absent";
      /** Who started this turn: an Atrium dispatch (an outbox row), or the gateway
       *  itself (an announce/requester-settle delivery, a talk consult, any other
       *  spontaneous run). */
      turnOrigin?: "dispatch" | "gateway_initiated";
      /** The send path's fill reading AND the figure it came from. Sent rather
       *  than recomputed in Convex: a percentage stripped of its provenance
       *  cannot be told apart from a gateway-measured one. */
      fillPct?: number | null;
      fillSource?: string | null;
      /** WHICH model the window belongs to. Declared upstream; carried because
       *  three models with different windows run on one instance, so a fill
       *  recorded without its owner cannot be checked against anything. */
      model?: string | null;
      /** Sequence reports the gateway sent about the turn's runs (omitted when
       *  none) — the per-turn count of the `openclaw.gateway_seq_report` traces.
       *  Not frames lost. */
      gatewaySeqReports?: number;
      finalTruncated?: number;
      foreignRunsRefused?: number;
      /** The same count BY REASON, raw. Convex allowlists it. */
      foreignRunRefusalCounts?: Record<string, number>;
      timeoutPhase?: string;
      providerStarted?: boolean;
      gatewayAborted?: boolean;
      /** The STABLE failure class — the gateway's errorKind when it sends one,
       *  otherwise one the bridge's text classifier minted (auth_profile_cooldown,
       *  the storage classes). Hard-overflow marker: set when the turn FAILED on
       *  context_length (vs `compaction` = handled silently). Null otherwise. */
      errorKind?: string | null;
      /** Terminal frame's optional stopReason — diagnosis only (matrix gap closed). */
      stopReason?: string | null;
      /** WHY the turn closed (recv_timeout / lifecycle_end_timeout / gateway_terminal
       *  / compaction_timeout / external / …) — tells an auto-close on a silence
       *  deadline apart from a real gateway terminal. Diagnosis only. */
      finalizeCause?: string | null;
      /** REAL post-turn usage when the gateway stamps session metadata on
       *  agent events (vs the PRE-turn describe counters). Null when absent. */
      postTotalTokens?: number | null;
      postInputTokens?: number | null;
      postOutputTokens?: number | null;
      postCostUsd?: number | null;
      /** A reading that is not complete says so (core/pressure-telemetry.ts): its status,
       *  the counters left out, the cause, the gateway version and the run's output
       *  tokens. No gateway-supplied free string (codex phase 6 pass 3). */
      telemetryStatus?: "partial" | "missing";
      telemetryMissing?: string[];
      telemetryCause?: string;
      gatewayVersion?: string;
      runOutputTokens?: number;
    },
  ): Promise<void>;
  /** Live processing-phase hint for the Tools-ON placeholder (fire-and-forget;
   *  also touches streamingText.updatedAt = a watchdog heartbeat while the agent
   *  works silently). OPTIONAL: fakes/tests may omit it. */
  setPhase?(
    messageId: string,
    phase: string,
    retry?: TurnRetry,
    onlyIfRetrying?: boolean,
  ): void | Promise<void | boolean>;
  /** Boot-time orphan sweep for this writer's instance (best-effort). */
  sweepStreams?(): Promise<void>;
  /** 0.102.1 — a conversation socket closed: ask Convex to have this chat's projected
   *  bubbles still streaming re-asked of the gateway (best-effort shortcut). */
  resumeStreams?(
    chatId: string,
    restartExpectedMs?: number | null,
    shutdown?: "restart" | "stop" | null,
  ): Promise<void>;
  /** inline widget descriptor -> internal.stream.addPart(kind:widget). Resolves to
   *  whether the widget LANDED on the message (Convex refuses a view this
   *  conversation does not own, widgets switched off, a stale generation). */
  addWidgetPart?(messageId: string, part: WidgetPart): Promise<boolean>;
  /** plugin provenance report -> internal.stream.addPart(kind:provenance). */
  addProvenancePart(
    messageId: string,
    part: import("./core/provenance.js").ProvenancePart,
  ): Promise<void>;
  /**
   * media -> fetch bytes for `path`, store in Convex storage, then
   * internal.stream.addPart(kind:media,storageId). Resolution is behind the
   * interface so the fake can record it without I/O.
   */
  /** Returns TRUE when the attachment actually landed as a part (the sink uses
   *  it to dedupe an explicit re-emission of a path whose earlier mention-only
   *  sighting was stale-dropped). Every drop path returns false. */
  addMedia(
    messageId: string,
    media: {
      chatId: string;
      filename: string;
      path: string;
      mimeType?: string;
      explicit?: boolean;
      /** OPERATOR REPAIR: ask Convex for the guarantees only the insert can hold
       *  atomically (settled target, one copy per file). The live delivery path
       *  never sets it — it writes into streaming messages by design. */
      repair?: boolean;
      turnStartMs?: number;
        /** Generation of the turn that started this upload — a late attach must not
     *  inherit whatever generation now owns the message (see the impl note). */
    runId?: string | null;
    /** PROJECTION `on` only: tell Convex an upload into this message has started, so a
     *  file job the transcript settled waits for it (codex phase 4 pass 22). */
    markUpload?: boolean;
  },
  ): Promise<boolean>;
  /** media.undelivered -> a SOC2-safe `openclaw.media` dropped diagnostic (NO part):
   *  the agent generated media (codex imageGeneration) but the turn delivered none. */
  noteMediaUndelivered(messageId: string, chatId: string): Promise<void>;
  /** FRAME LOSS diagnostic -> an `openclaw.frame_gap` trace: a hole in the envelope
   *  `seq` of a socket (providers/openclaw/frame-seq.ts). Counters only, never content.
   *  Connection-level: the envelope seq names neither session nor run, and the same
   *  socket also carries sub-agent frames, so the loss is never charged to a turn.
   *  OPTIONAL so the test fakes and the talk-consult facade stay valid without it. */
  noteFrameGap?(
    chatId: string,
    data: {
      source: string;
      expected: number | null;
      received: number | null;
      missing: number | null;
    },
  ): Promise<void>;
  /** A run was answered by another model than the one selected, or the session is back
   *  on its selected one (see providers/openclaw/model-fallback.ts) -> a marker on that
   *  run's bubble. `messageId` is the bubble when the bridge knows it; null lets Convex
   *  find the run's bubble (it never creates one). Model names only, never the
   *  provider's reasons. Resolves to the bubble that was marked, or null when the run
   *  has none (yet). OPTIONAL so the test fakes stay valid without it. */
  noteModelFallback?(
    chatId: string,
    data: {
      runId: string;
      messageId: string | null;
      sessionKey: string | null;
      state: "active" | "cleared";
      model: string;
      selected?: string;
    },
  ): Promise<string | null>;
  /** A STATUS NOTICE the gateway sent beside a run's answer (a `chat` final whose blocks
   *  are all marked `openclawStatusNotice`) -> a notice line on that run's bubble, never
   *  part of the answer's text and never a bubble of its own. Addressed like
   *  `noteModelFallback`; resolves to the bubble, or null when the run has none. */
  noteGatewayNotice?(
    chatId: string,
    data: { runId: string; messageId: string | null; sessionKey: string | null; text: string },
  ): Promise<string | null>;
  /** The gateway's report about its own per-run numbering (see core/events
   *  EVENT_GATEWAY_SEQ_REPORT) -> an `openclaw.gateway_seq_report` trace. Not a frame
   *  loss. Counters and the run the report names; `messageId` is the turn that saw it.
   *  OPTIONAL for the same reason. */
  noteGatewaySeqReport?(
    chatId: string,
    data: {
      expected: number | null;
      received: number | null;
      runId: string | null;
    },
    messageId?: string | null,
  ): Promise<void>;
  /** message.final -> internal.stream.finalize. */
  finalize(
    messageId: string,
    status: FinalizeStatus,
    text: string,
    error: string | null,
    /** Stable failure class — the gateway's own errorKind
     *  (refusal|timeout|rate_limit|context_length) when it sends one, otherwise a
     *  class the bridge's text classifier minted from the sentence. Persisted as the
     *  message's errorCode; null on clean turns, never `unknown`. */
    errorKind?: string | null,
    /** discardStreamText: the live row's text is protocol noise (NO_REPLY) —
     *  the finalize must not fall back to it (atomic discard).
     *  gatewayPreempted: LEGACY, never sent (2026-09-14). It once attributed a
     *  zero-content aborted real turn to a delivery claiming the session, and
     *  Convex re-parked the outbox row for an automatic re-dispatch. On the
     *  gateway versions instructed (v2026.7.1 sources, 8.1–9.4 paths read) no
     *  frame lets the bridge KNOW that an announce did the killing (TurnSink
     *  flushFinal says why). The writer below still serializes it when a caller
     *  sets it — no caller does. Inbound compatibility with an OLDER bridge that
     *  still sends it lives at the receiver (convex/bridge_ingest.ts accepts the
     *  field and ignores it); the type keeps it only for that same wire shape. */
    opts?: {
      discardStreamText?: boolean;
      gatewayPreempted?: boolean;
      /** The provider session id this turn was watching — a STRING so that a hop
       *  dropping it fails CLOSED (no clear) rather than clearing a binding that may
       *  no longer be ours. */
      clearProviderSession?: string;
      recoverableSession?: boolean;
      /** WHY this turn closed. Rides the finalize so the verdict is stored WITH the
       *  turn: it used to ride the pressure trace alone, which expires while the
       *  message it explains does not — and which fires conditionally, so an
       *  ordinary terminal was computed and written nowhere. */
      finalizeCause?: string | null;
      /** Projection `on` (phase 3): nothing visible ⇒ no bubble (stream.finalize). */
      dropIfEmpty?: boolean;
    } & FinalTextOpts,
  ): Promise<void>;
  /**
   * Session re-hydration: a bounded block of this chat's prior turns (excluding
   * `excludeMessageId`), or null when there is nothing to inject. The bridge
   * prepends it to chat.send when it detects a fresh/rolled OpenClaw session, so
   * the model regains the conversation the webchat displays. Read-only; behind
   * the interface so the fake can stub it without I/O.
   */
  getRehydrationContext(
    chatId: string,
    excludeMessageId?: string | null,
    opts?: RehydrationRequest,
  ): Promise<{
    history: string | null;
    turnCount: number;
    /** Hybrid rehydration counters (absent on a pre-feature Convex): content-free,
     *  echoed into the openclaw.rehydrate trace. */
    summaryUsed?: boolean;
    summaryChars?: number;
    /** With `sinceLastReplyOf`: whether that agent's last reply was found (false =
     *  the whole history came back instead). */
    sinceFound?: boolean;
  }>;
  /**
   * Mirror the gateway session meta onto the chat (LIVE model/reasoning/context
   * for the header strip). Fire-and-forget at the call site: never block or fail
   * a turn on a meta write.
   */
  reportSessionMeta(chatId: string, meta: SessionMetaReport): Promise<void>;
  /** The model roster ALONE, under its own observation stamp: the answer to a
   *  `models.list` that came back after the meta it belongs with was published (a
   *  re-ask off the turn's path). Rides `setSessionMeta` UNSTAMPED — no `observedAt`,
   *  so no other group of the meta is carried or judged — and Convex orders it against
   *  the roster on record by its own stamp, for the current owner only. */
  reportSessionRoster(chatId: string, roster: SessionRosterReport): Promise<void>;
  /** Per-turn REAL window usage (post-usage snapshot at turn end) — feeds the
   *  context gauge; sessions.get totalTokens is cumulative under a context
   *  engine and reads absurd percentages (859% prod report). OPTIONAL: test
   *  fakes may omit it. */
  reportSessionActiveTokens?(
    chatId: string,
    activeTokens: number,
    observedAt?: number,
  ): Promise<void>;
  /** Persist a provider-minted conversation id onto the chat (Hermes creates its
   *  session id lazily on turn 1; later turns must reuse it for continuity).
   *  OPTIONAL: test fakes / degraded writers may omit it. */
  bindProviderChat?(
    chatId: string,
    providerChatId: string,
    resetCount?: number,
  ): Promise<void>;
  /** Clear a persisted Hermes session id on reset (next turn starts fresh). */
  clearProviderChat?(chatId: string): Promise<void>;
  /** Give a harvested reply back to the message that lost it (G-47). */
  recoverLostReply?(
    chatId: string,
    messageId: string,
    session: string,
    text: string,
  ): Promise<void>;
  /** Stamp the provider run id onto an already-created streaming message (Hermes
   *  learns it on run.started, after the message opened) so abort can target it. */
  updateRunId?(messageId: string, runId: string): Promise<void>;
  /** Watchdog heartbeat from a REAL gateway frame (e.g. a Hermes reasoning
   *  stream) — refresh the streaming row's updatedAt so a long pure-thinking
   *  turn is not orphaned by the stuck-stream watchdog. */
  heartbeat?(messageId: string): Promise<void>;
  /**
   * Sub-agent observation upsert (inbound-only): record a spawned child's status /
   * lifecycle phase / final result, keyed by childSessionKey. Best-effort at the
   * call site (a child outlives the parent turn; a failed observation write must
   * never wedge the consume loop). Off the per-message chain -- no message to key
   * on -- mirroring reportSessionMeta.
   */
  upsertSubAgent(record: SubAgentRecord): Promise<void>;
  /**
   * Resolves once no sub-agent row write is in flight or waiting (the process
   * shutdown). Optional: a writer that sends each record at once has nothing to drain.
   */
  drainSubAgentWrites?(): Promise<void>;
  /** How many children have a sub-agent row write in flight or waiting (the shutdown
   *  re-checks it once a drain has ended). */
  readonly pendingSubAgentChildren?: number;
  /**
   * A child's session row as read from the gateway (0.101.4) — the status source once
   * present. Optional: a writer without it leaves the status to the frames.
   */
  applySubAgentRowStatus?(record: SubAgentRowStatusRecord): Promise<SubAgentRowStatusResult>;
  /**
   * A COMPLETE child list of one parent session (0.101.4): which of this chat's running
   * children of that parent the list no longer has — candidates to READ, nothing is
   * written. Optional, like the row write.
   */
  missingSubAgentRows?(chatId: string, parentKey: string, presentKeys: string[]): Promise<string[]>;
  /**
   * Per-tool DETAIL upsert (args + result) for a sub-agent call -> its OWN table
   * (subAgentToolParts), keyed by (childSessionKey, toolCallId). Best-effort + off
   * any chain, exactly like upsertSubAgent: a child outlives the parent turn and a
   * failed detail write must never wedge the consume loop.
   */
  upsertSubAgentToolPart(record: SubAgentToolPartRecord): Promise<void>;
  /**
   * Record a sub-agent's reply to a user INTERACTION (2c) -> the interaction record,
   * keyed by interactionId. Best-effort + off any chain (the reply arrives after the
   * child re-wakes; a failed write must never wedge the consume loop).
   */
  recordInteractionReply(reply: SubAgentInteractionReply): Promise<void>;
  /**
   * An agent ASKED the person something (question / approval / credential).
   * Optional so a writer that predates agent requests (and the test doubles) keeps
   * compiling; the callers use `?.` and treat an absent writer as "not recorded".
   * Off every chain, like the sub-agent writes: a request outlives the turn.
   */
  /** `recorded: false` = Convex answered and REFUSED it (`id: null`: the chat is gone, the
   *  request unreadable…) — no card exists. Void from writers that cannot tell. */
  upsertAgentRequest?(record: AgentRequestRecord): Promise<void | { recorded: boolean }>;
  /** The provider settled a request (answered here or elsewhere, expired, cancelled), and
   *  what Convex did with it: closed the card (`settled`), kept the verdict for a card not
   *  recorded yet (`kept`), or nothing (`none`: already closed, or nothing to keep). Void
   *  from writers that cannot tell. */
  settleAgentRequest?(settle: AgentRequestSettle): Promise<void | { outcome: AgentRequestSettleOutcome }>;
  /** The gateway said an exec approval's request FAILED — its command did not run, whatever
   *  was decided (core/agent-requests.ts readOpenClawApprovalRequestFailed) — and what
   *  Convex did: marked the card, or found none. Void from writers that cannot tell. */
  agentRequestGatewayFailed?(
    failure: AgentRequestGatewayFailure,
  ): Promise<void | { outcome: AgentRequestGatewayFailureOutcome }>;
  /**
   * Re-hydration DECISION trace (content-free reconstruction record) -> an
   * `openclaw.rehydrate` trace keyed `chatId:outboxId`. Emitted once per dispatch at
   * the freshness decision so the obs MCP can show WHY a (cross-agent) turn did or did
   * not re-inject history -- the multi-agent context-carryover diagnosis, without a
   * local repro. Enums/scalars only (decision/freshSession/turn count + routed agent
   * names) -- never prompt/history text. Fire-and-forget like the media trace.
   */
  emitRehydrateTrace(args: RehydrateTraceArgs): void;
}

/** Content-free meta for the `openclaw.rehydrate` trace (see emitRehydrateTrace). */
export interface RehydrateTraceArgs {
  chatId: string;
  outboxId: string | null;
  decision: string;
  freshSession: boolean;
  /** Convex marked this a per-turn ROUTED dispatch (the multi-agent path). With
   *  `freshSession` + a non-rehydrate decision it is the `routing.rehydrate_missed`
   *  anomaly condition (a switched agent that still got no history). */
  routedSwitch: boolean;
  prependedTurns: number;
  routedAgentId: string;
  routedInstanceName: string | null;
  /** The agent this turn switched away from (null = not a switch) — the diagnostic
   *  "switched from X to Y" half. Non-secret names. */
  switchedFromAgentId: string | null;
  switchedFromInstanceName: string | null;
  /** Hybrid rehydration: a rolling summary was part of the injected history (and its
   *  bounded size) — content-free counters, absent on skip decisions. */
  summaryUsed?: boolean;
  summaryChars?: number;
  /** A `rehydrate` decision whose history existed but did NOT ride the turn: it did
   *  not fit the live context window (`window`) or the frame beside the turn's
   *  inline attachments (`frame`). Absent when the history rode or there was none. */
  historyWithheld?: "window" | "frame";
  /** Pre-send guard (W2): the graduated action taken, the measured fill and where
   *  it came from, what the compaction attempt did, and whether the send was
   *  WITHHELD. Content-free by construction (enums + an integer percent). */
  presendAction?: string;
  presendFillPct?: number | null;
  presendFillSource?: string | null;
  presendCompaction?: string;
  presendBlocked?: boolean;
  presendCompactReasonClass?: string;
}

/** Operations the Convex ingest httpAction understands (its JSON `op` field). */
/**
 * OpenClaw `sessions.describe` meta the bridge mirrors to Convex (non-secret knob
 * labels + token counts) so the chat header can render the model/reasoning chips
 * + context meter from LIVE gateway state. Every field optional (a fresh session
 * omits the token counts). Matches the `setSessionMeta` ingest op shape.
 */
/** A roster the gateway ANSWERED: the models, the owner they were asked for (`""` =
 *  connection-wide, on a generation whose `models.list` takes no owner) and when the
 *  answer was in hand. The stamp is the ROSTER's own: a describe held across a slow
 *  ask is older than the answer, and ordering the two by one clock discarded the very
 *  roster a config change had just refreshed. */
export interface SessionRosterReport {
  models: { id: string; label: string }[];
  owner: string;
  observedAt: number;
}

/** What a record carries on the wire beside its two keys — the same fields for the
 *  single op and for each record of a batch. */
function subAgentRecordFields(record: SubAgentRecord) {
  return {
    parentMessageId: record.parentMessageId ?? null,
    anchorExact: record.anchorExact,
    kind: record.kind,
    bornOfRun: record.bornOfRun,
    ...(record.startRunId !== undefined ? { startRunId: record.startRunId } : {}),
    ...(record.childRunId !== undefined ? { childRunId: record.childRunId } : {}),
    ...(record.runTimeoutSeconds !== undefined
      ? { runTimeoutSeconds: record.runTimeoutSeconds }
      : {}),
    taskName: record.taskName,
    declaredTimeoutMs: record.declaredTimeoutMs,
    status: record.status,
    ...(record.providerStatus !== undefined
      ? { providerStatus: record.providerStatus }
      : {}),
    ...(record.rollup !== undefined ? { rollup: record.rollup } : {}),
    resultText: record.resultText,
    phase: record.phase,
    errorMessage: record.errorMessage,
    ...(record.errorCode !== undefined ? { errorCode: record.errorCode } : {}),
    ...(record.timedOutRunId !== undefined ? { timedOutRunId: record.timedOutRunId } : {}),
    tools: record.tools,
    sessionMeta: record.sessionMeta,
    telemetry: record.telemetry,
  };
}

/** One record of a child waiting to be written, and the caller that waits for it. */
interface QueuedSubAgentWrite {
  record: SubAgentRecord;
  resolve: () => void;
  reject: (err: unknown) => void;
  /** Sent in a batch that Convex stopped before this record: it goes alone next. */
  alone?: true;
}

/** The most records one batch carries — Convex's own bound (convex/subAgents.ts
 *  `MAX_SUBAGENT_BATCH_RECORDS`), which refuses a larger one whole. */
export const SUBAGENT_BATCH_MAX_RECORDS = 64;

/**
 * CONVEX refused (or never answered) a write the bridge made while processing a frame.
 *
 * A distinct CLASS because the reader-exception sensor (protocol-drift.ts) records only
 * the error's class name and the frame's shape — never the message, which can quote
 * content. As a plain `Error` a refused write read exactly like a bug in the bridge's own
 * reader: production showed `«exception».Error@feed.agent` and nothing said which side
 * failed. The class says it, and the sensor adds the op and the status — both structural
 * (`ConvexIngestError.<op>.<status|timeout>`), so the sample says WHICH write Convex
 * refused, and how.
 */
export class ConvexIngestError extends Error {
  constructor(
    /** The ingest op — a compile-time literal of `IngestOp`, never wire text: the
     *  reader-exception sensor names it in the drift report. */
    readonly op: IngestOp["op"],
    /** Convex's HTTP status, or null when it never answered (the write timed out). */
    readonly status: number | null,
    message: string,
  ) {
    super(message);
    this.name = "ConvexIngestError";
  }
}

/**
 * A late final whose write was asked WITHOUT a key (the caller had none, or this Convex
 * predates the keyed op) and failed: it must not be asked again — a repeat of an unkeyed
 * write that did land opens a second bubble. The error says so to whoever would retry.
 */
function markAskedOnce(err: unknown): Error {
  const e = err instanceof Error ? err : new Error(String(err));
  (e as { askedOnce?: true }).askedOnce = true;
  return e;
}

/** Was this failed late-final write one that cannot be asked again (`markAskedOnce`)? */
export function lateFinalAskedOnce(err: unknown): boolean {
  return (err as { askedOnce?: unknown } | null)?.askedOnce === true;
}

/** What a re-hydration asks Convex for, beyond the chat and the turn to exclude. */
export interface RehydrationRequest {
  /** The agent the history is FOR: its own replies are marked as its own, and the
   *  others' carry the name of the agent that wrote them (a room holds several). */
  forAgent?: { instanceName: string; agentId: string };
  /** Only the turns since THIS agent's last reply (what it has not seen). Falls back
   *  to the whole history when it never replied. */
  sinceLastReplyOf?: { instanceName: string; agentId: string };
  /** A character ceiling below Convex's own budget (what still fits the window). */
  maxChars?: number;
}

export interface SessionMetaReport {
  model?: string;
  modelProvider?: string;
  agentRuntime?: string;
  thinkingLevel?: string;
  thinkingDefault?: string;
  thinkingLevels?: { id: string; label: string }[];
  /** The session's reasoning visibility (`off`|`on`|`stream`), 0.103.0. */
  reasoningLevel?: string;
  /** The session key this describe answered for: the chat keeps ONE meta while its turns
   *  can go to several sessions (per-turn routing, a rebind), so Convex trusts the facts
   *  above for a session only when they name it (convex/lib/reasoningDisplay.ts). */
  describedSessionKey?: string;
  // Available models for the write-back picker (deduped by id from models.list),
  // with the owner they were asked for and the roster's OWN observation stamp (see
  // SessionRosterReport). Omitted models keep the roster on record — for the SAME
  // owner; a turn routed to another agent whose ask failed must not inherit them.
  availableModels?: { id: string; label: string }[];
  availableModelsOwner?: string;
  rosterObservedAt?: number;
  verboseLevel?: string;
  totalTokens?: number;
  contextTokens?: number;
  estimatedCostUsd?: number;
  /** The gateway's freshness flag for `totalTokens`: false = stale, so the gauge
   *  must report "unknown" rather than a frozen percentage (upstream's own rule). */
  totalTokensFresh?: boolean;
  /** The gateway's OWN pre-prompt budget assessment (from `contextBudgetStatus`):
   *  the estimate it displays itself, and the only figure accounting for what the
   *  counters miss. Absent when its pre-prompt check did not run. */
  estimatedPromptTokens?: number;
  promptBudgetBeforeReserve?: number;
  overflowTokens?: number;
  /** COMPACTIONS SO FAR on this Hermes session (`usage.compressions`). The gateway keeps
   *  the count itself, and it rides the TERMINAL — so unlike the `status.update` marker,
   *  which upstream broadcasts `dropIfSlow`, it cannot be missed by a slow consumer. A
   *  count is also strictly more than a marker: it says HOW MANY, so a reader can tell one
   *  compaction from five. */
  compactionCount?: number;
  /** The gateway's OWN occupancy figure (`usage.context_percent`), kept beside the two
   *  token counts Atrium derives its gauge from. Recorded rather than recomputed: when the
   *  two disagree, the disagreement is the finding. */
  contextPercent?: number;
  /** Delegations the gateway considers live (`usage.active_subagents`). */
  activeSubagents?: number;
  /** Provider API calls this session (`usage.calls`). */
  apiCalls?: number;
  /** WHO MAY ACT, and with what permissions — as the gateway reports them on the
   *  describe (providers/openclaw/session-access.ts). Shown, never enforced by Atrium.
   *  `permissionMode: null` = the session sets none (a default applies). */
  visibility?: string;
  sharingRole?: string;
  permissionMode?: string | null;
  permissionModePending?: boolean;
  sessionRoot?: string;
  // Bridge observation time: snapshots and per-turn stamps travel as
  // independent fire-and-forget POSTs — Convex orders them by this.
  observedAt?: number;
}

// Delivery-recorder tags, present only while a turn is being recorded (learned once
// per turn from the startAssistant ack). recSessionId is the turn's recording session
// (Convex correlates the delta by the timing row's _id and records only if this still
// matches the active session); bridgeRecvAt (t0) + bridgeSentAt (t1) bound the
// single-clock bridge-internal segment; bridgeSentAt (t1) + bridgeSkew feed segment A;
// sizeBytes is the flush size in UTF-8 bytes. See convex/deliveryTiming.ts.
interface RecTags {
  recSessionId?: string;
  bridgeRecvAt?: number;
  bridgeSentAt?: number;
  bridgeSkew?: number;
  sizeBytes?: number;
}

type IngestOp =
  | {
      op: "startAssistant";
      chatId: string;
      runId: string | null;
      sessionKey?: string | null;
      dispatchOutboxId?: string | null;
      runSegment?: number;
      projectedTurn?: boolean;
    }
  // Delivery recorder clock calibration: a lightweight round-trip (no server writes)
  // so the measured RTT is free of server work -> a clean skew. See deliveryTiming.ts.
  | { op: "calibrate" }
  | { op: "sweepStreams" }
  | { op: "resumeStreams"; chatId?: string; restartExpectedMs?: number; shutdown?: "restart" | "stop" }
  | ({
      op: "appendDelta";
      messageId: string;
      text: string;
      runId?: string | null;
    } & RecTags &
      LiveTextOpts)
  | ({
      op: "clearSessionState";
      chatId: string;
      observedAt: number;
    }
  | {
      op: "setSessionOverfull";
      chatId: string;
      overfull: boolean;
      observedAt?: number;
    }
  | {
      op: "setSnapshot";
      replace?: boolean;
      messageId: string;
      text: string;
      runId?: string | null;
      /** The producer of THIS snapshot (diagnostic only; an older Convex ignores it). */
      snapshotSource?: SnapshotSource;
      /** The producer of the text Convex holds now, as this writer last confirmed it. */
      keptSource?: SnapshotSource;
    } & RecTags &
      LiveTextOpts)
  | {
      op: "advancePlan";
      messageId: string;
      count: number;
      settleIfIdle: boolean;
      runId?: string | null;
      stamp?: number;
    }
  | {
      op: "settleAnnouncedChild";
      chatId: string;
      childSessionKey: string;
    }
  | {
      op: "clearPlan";
      chatId: string;
      runId: string;
      stamp?: number;
    }
  | {
      op: "addPart";
      messageId: string;
      part:
        | ToolPart
        | ReasoningPart
        | CronPart
        | PlanPart
        | CompactionPart
        | WidgetPart
        | import("./core/provenance.js").ProvenancePart;
      runId?: string | null;
    }
  // Content-free per-turn context-pressure trace (chat.gateway_pressure):
  // pre-turn token counters + whether the gateway compacted this turn.
  | {
      op: "gatewayPressure";
      chatId: string;
      messageId: string;
      totalTokens?: number | null;
      contextTokens?: number | null;
      costUsd?: number | null;
      toolCalls?: number;
      compaction: string | null;
      // THE fill and the figure it came from, derived once on the send path.
      fillPct?: number | null;
      fillSource?: string | null;
      // THE window's owner: three models with different windows run on one
      // instance, so a window value alone cannot be interpreted.
      model?: string | null;
      // The stable failure class — the gateway's own, or one the bridge's text
      // classifier minted. "context_length" here is the hard-overflow marker on a
      // FAILED turn.
      errorKind?: string | null;
      stopReason?: string | null;
      postTotalTokens?: number | null;
      postInputTokens?: number | null;
      postOutputTokens?: number | null;
      postCostUsd?: number | null;
      telemetryStatus?: "partial" | "missing";
      telemetryMissing?: string[];
      telemetryCause?: string;
      gatewayVersion?: string;
      runOutputTokens?: number;
    }
  // Outbound media is a 3-step, base64-free flow (Convex upload URL pattern):
  //   1. getUploadUrl -> Convex `ctx.storage.generateUploadUrl()` (no size limit)
  //   2. the bridge STREAMS the raw file bytes straight to that URL (not an ingest
  //      op — a direct binary POST; the server-side fs path NEVER reaches Convex)
  //   3. addMediaPart -> persist the returned storageId as a kind:media part
  | {
      op: "getUploadUrl";
      /** PROJECTION `on`: the upload's destination and the window it may take. */
      messageId?: string;
      runId?: string | null;
      uploadWindowMs?: number;
    }
  | {
      op: "addMediaPart";
      messageId: string;
      storageId: string;
      filename: string;
      mimeType: string;
      runId?: string | null;
    }
  // SOC2-safe DIAGNOSTIC for the outbound-media path (no message part created).
  // Recorded as an `openclaw.media` trace so the chain "gateway surfaced a file
  // -> bridge fetched bytes -> stored part" is observable remotely WITHOUT any
  // filename/path/content on the wire — only structural codes/buckets:
  //   phase "received" : the normalizer surfaced a media ref (addMedia called).
  //                      Its ABSENCE for a file-gen turn => the gateway never
  //                      surfaced the file (normalizer/frame-parsing gap).
  //   phase "stored"   : bytes fetched + persisted (bytesBucket + mimeBase).
  //   phase "dropped"  : not persisted; `reason` says WHY (no_fetcher,
  //                      not_found, too_large, path_escape, ... upload_error).
  | {
      op: "mediaTrace";
      messageId: string;
      chatId?: string;
      phase: "received" | "stored" | "dropped";
      reason?: string;
      bytesBucket?: string;
      mimeBase?: string;
      // Delivery durations (phase "stored"): open/HTTP-fetch of the source, and
      // the stream-to-storage upload. Together = the media-delivery cost.
      fetchMs?: number;
      uploadMs?: number;
    }
  // FRAME LOSS (content-free) -> an `openclaw.frame_gap` trace: a hole in a socket's
  // envelope seq. `source`: "envelope" = this conversation's socket, "speaker_gap" /
  // "speaker_closed" = a participant's speaker socket. Counters only; no DB write, no part.
  | {
      op: "frameGapTrace";
      chatId: string;
      source: string;
      expected?: number;
      received?: number;
      missing?: number;
    }
  // A model fallback stated for a run -> a marker part on that run's bubble (found by
  // `messageId`, else by the run). Never creates a bubble.
  | {
      op: "modelFallback";
      chatId: string;
      runId: string;
      messageId?: string;
      sessionKey?: string;
      state: "active" | "cleared";
      model: string;
      selected?: string;
    }
  // A status notice of the gateway for a run -> a notice part on that run's bubble
  // (found like `modelFallback`). Never creates a bubble.
  | {
      op: "gatewayNotice";
      chatId: string;
      runId: string;
      messageId?: string;
      sessionKey?: string;
      text: string;
    }
  // The gateway's report about its own per-run numbering (content-free) -> an
  // `openclaw.gateway_seq_report` trace. Not a frame loss.
  | {
      op: "gatewaySeqReportTrace";
      chatId: string;
      messageId?: string;
      runId?: string;
      expected?: number;
      received?: number;
    }
  // Re-hydration decision (content-free) -> `openclaw.rehydrate` trace keyed
  // chatId:outboxId. Message-less (its own correlation key) -> doPost, not enqueue.
  | ({ op: "rehydrateTrace" } & RehydrateTraceArgs)
  | {
      op: "setPhase";
      messageId: string;
      phase: string;
      // Only `retrying` carries it: the provider back-off's bounded counter, so
      // the label can say 2/10 instead of an unbounded "still working".
      retry?: { attempt: number; maxAttempts: number };
      // …and why the provider is waited on, and until when (2026.10.33), when known.
      retryReason?: TurnRetryReason;
      retryAt?: number;
      // A clear that may ONLY remove a back-off, never another producer's phase.
      onlyIfRetrying?: boolean;
      runId?: string | null;
    }
  | ({
      op: "finalize";
      messageId: string;
      status: FinalizeStatus;
      /** Absent: keep the text the bubble holds (queue mode, `FinalTextOpts.keepText`). */
      text?: string;
      error: string | null;
      errorKind?: string | null;
      runId?: string | null;
      /** The streamed live text is protocol noise (NO_REPLY sentinel) — the
       *  finalize must not fall back to it. Atomic with the finalize. */
      discardStreamText?: boolean;
      /** The provider session id this turn was watching, when it ended on SILENCE and so
       *  cannot vouch for the run. Atomic with the finalize BY DESIGN — see the mutation.
       *  The ID, not a flag: it narrows the drop to the binding this turn actually had. */
      clearProviderSession?: string;
      recoverableSession?: boolean;
      /** Projection `on`: a complete terminal with nothing visible leaves no bubble. */
      dropIfEmpty?: boolean;
    } & FinalTextOpts)
  // The bubble the transcript made for a closed run (projection `on`, phase 4).
  | {
      op: "projectedBubble";
      chatId: string;
      sessionKey: string;
      runId: string;
      segment: number;
    }
  // Session re-hydration READ: fetch a bounded block of this chat's prior turns
  // (excluding the current message) to prepend when the OpenClaw session is fresh.
  | {
      op: "getRehydrationContext";
      chatId: string;
      excludeMessageId?: string | null;
    }
  // Mirror the gateway's `sessions.describe` meta onto the chat so the header
  // strip (model + reasoning chips + context meter) shows LIVE values.
  | { op: "setSessionMeta"; chatId: string; meta: SessionMetaReport }
  | {
      op: "setSessionActiveTokens";
      chatId: string;
      activeTokens: number;
      observedAt?: number;
    }
  | {
      op: "bindProviderChat";
      chatId: string;
      providerChatId: string;
      resetCount?: number;
    }
  | { op: "clearProviderChat"; chatId: string }
  | {
      op: "recoverLostReply";
      chatId: string;
      messageId: string;
      session: string;
      text: string;
    }
  | { op: "updateRunId"; messageId: string; runId: string }
  | { op: "linkRunBubble"; messageId: string; clientRunId: string; runId: string; cursor?: string }
  | { op: "heartbeat"; messageId: string }
  | ({ op: "splitSegment"; messageId: string; afterMessageId: string | null; text?: string } & LiveTextOpts)
  | {
      op: "appendLateFinal";
      chatId: string;
      runId: string;
      messageId: string | null;
      text: string;
      sessionKey: string | null;
    }
  | {
      op: "appendLateFinalKeyed";
      chatId: string;
      runId: string;
      messageId: string | null;
      text: string;
      sessionKey: string | null;
      /** The bridge's key for THIS write, the same across its retries. */
      writeKey: string;
    }
  | { op: "completeSettledText"; messageId: string; runId: string; text: string; tail?: true; rows?: RowsMark }
  // A child's session row as read from the gateway (0.101.4).
  | {
      op: "applySubAgentRowStatus";
      chatId: string;
      childSessionKey: string;
      status?: string;
      hasActiveRun?: boolean;
      runId?: string;
      snapshotAt?: number;
      parentKey?: string;
      absent?: true;
    }
  | { op: "missingSubAgentRows"; chatId: string; parentKey: string; presentKeys: string[] }
  // Sub-agent observation upsert (inbound-only). Keyed by childSessionKey; NOT
  // message-scoped (a child outlives the parent turn). resultText is server-path
  // stripped by the observer before it reaches here.
  | {
      op: "upsertSubAgent";
      chatId: string;
      providerStatus?: string;
      rollup?: SubAgentRecord["rollup"];
      instanceName?: string;
      parentMessageId?: string | null;
      anchorExact?: boolean;
      childSessionKey: string;
      kind?: "subagent" | "task";
      bornOfRun?: string;
      taskName?: string;
      declaredTimeoutMs?: number;
      status: "running" | "done" | "error" | "aborted";
      resultText?: string;
      phase?: string;
      errorMessage?: string;
      tools?: Array<{ name: string; status: "running" | "done"; toolCallId?: string }>;
      sessionMeta?: SubAgentSessionMeta;
      telemetry?: SubAgentTelemetry;
    }
  // Several records of ONE child of ONE chat, in the order received: Convex applies the
  // single upsert to each, in one transaction, and answers how many it wrote.
  | {
      op: "upsertSubAgentBatch";
      chatId: string;
      childSessionKey: string;
      records: Array<Record<string, unknown>>;
    }
  // Per-tool DETAIL (args + result) for a sub-agent call -> its own table. Keyed by
  // (childSessionKey, toolCallId). In-app user data; server-paths stripped.
  | {
      op: "upsertSubAgentToolPart";
      chatId: string;
      childSessionKey: string;
      toolCallId: string;
      name: string;
      status: "running" | "done" | "error";
      argsText?: string;
      resultText?: string;
    }
  // Phase 2c: a sub-agent's reply to a user interaction -> the interaction record.
  | {
      op: "recordSubAgentInteractionReply";
      interactionId: string;
      status: "done" | "error";
      replyText?: string;
      errorMessage?: string;
    }
  | ({ op: "upsertAgentRequest" } & AgentRequestRecord)
  | ({ op: "settleAgentRequest" } & AgentRequestSettle)
  | ({ op: "agentRequestGatewayFailed" } & AgentRequestGatewayFailure)
  | ({ op: "applyTranscript" } & TranscriptApplyReport)
  | ({ op: "transcriptFileCopied" } & TranscriptFileCopiedReport)
  | ({ op: "transcriptFileFailed" } & TranscriptFileFailedReport);

export interface HttpConvexWriterOptions {
  /** Convex httpActions base URL (the `.site` origin). */
  convexHttpActionsUrl: string;
  /** The served instance this writer belongs to (one writer per bundle).
   *  Auto-stamped on sub-agent/task rows so the task reconcile probes the
   *  registry the work actually runs on — never a guess from chat state. */
  instanceName?: string | null;
  /** Bearer secret presented to the ingest endpoint: the PER-BRIDGE secret
   *  (the ingest endpoint is per-bridge only — it proves WHICH instance this
   *  writer writes for; the legacy shared-secret path no longer exists). */
  ingestSecret: string;
  /** Coalesce window for deltas in ms (one mutation per flush, not per token). */
  deltaFlushMs?: number;
  /** Injected fetch (defaults to global fetch); lets tests stub the network. */
  fetchImpl?: typeof fetch;
  /**
   * Resolves an outbound media path to bytes (see core/media-fetcher.ts). When
   * absent, `addMedia` is a no-op: the turn still streams text/tools, but no
   * attachment part is created (logged once). This is the OpenClaw/Hermes media
   * seam — the writer never knows HOW bytes are obtained. STATIC: frozen for the
   * writer's lifetime. Tests use this; production uses `getFetcher` (hot-swap).
   */
  mediaFetcher?: MediaFetcher;
  /**
   * DYNAMIC fetcher resolver (D-E). Read lazily on EVERY `addMedia` so a hot
   * `mediaMode`/`mediaMaxMb` change (applied per-`/send` via MediaFetcherProvider)
   * takes effect immediately — the outbound media path runs async on gateway
   * events, decoupled from the send that delivered the config, so a frozen
   * fetcher would never reflect the change. Takes precedence over `mediaFetcher`.
   */
  getFetcher?: () => MediaFetcher | undefined;
}

const INGEST_PATH = "/bridge/ingest";

/**
 * Coarse byte bucket for the media diagnostic — never the exact size (mirrors the
 * SOC2 textLen->bucket discipline). Tells "empty vs small vs large" without a
 * fingerprint of the content.
 */
export function bytesBucket(size: number | null | undefined): string {
  // UNKNOWN (a chunked download with no Content-Length/size) is distinct from a
  // genuinely empty file: never collapse it to "0" (would read as empty).
  if (size == null || !Number.isFinite(size)) return "unknown";
  if (size <= 0) return "0";
  if (size < 1024) return "<1KB";
  if (size < 100 * 1024) return "1KB-100KB";
  if (size < 1024 * 1024) return "100KB-1MB";
  if (size < 10 * 1024 * 1024) return "1MB-10MB";
  return ">10MB";
}

/**
 * Content-Type for a storage UPLOAD: text-like types get an explicit
 * `charset=utf-8`. Convex storage re-serves blobs with the stored
 * Content-Type verbatim; without a charset the browser renders text/* opened
 * in a tab as Latin-1 -> mojibake on every accent (live report 2026-07-04:
 * an agent-generated .md displayed "lâ€™historique"). Agent-produced files
 * are UTF-8 by construction (the gateway container writes UTF-8).
 */
export function uploadContentType(mimeType: string): string {
  const base = mimeType.split(";")[0]?.trim().toLowerCase() ?? "";
  const textLike =
    base.startsWith("text/") ||
    base === "application/json" ||
    base === "application/xml" ||
    base === "image/svg+xml";
  if (!textLike || mimeType.toLowerCase().includes("charset")) return mimeType;
  return `${mimeType}; charset=utf-8`;
}

/** Base type of a mime (e.g. "image" from "image/png") — the SOC2 mimeType base. */
export function mimeBaseOf(mimeType: string): string {
  const slash = mimeType.indexOf("/");
  return slash > 0 ? mimeType.slice(0, slash) : mimeType || "unknown";
}

/**
 * Did this error originate from the streamed byte-cap (MEDIA_TOO_LARGE_CODE)?
 * The cap fires mid-upload, and fetch/undici wraps a request-body stream error
 * (the original becomes `.cause`), so we walk the cause chain rather than trust a
 * top-level `.code`. Bounded depth — never loop on a self-referential cause.
 */
export function causedByTooLarge(err: unknown): boolean {
  let cur: unknown = err;
  for (let i = 0; i < 5 && cur != null; i++) {
    if (
      typeof cur === "object" &&
      (cur as { code?: unknown }).code === MEDIA_TOO_LARGE_CODE
    ) {
      return true;
    }
    cur = (cur as { cause?: unknown }).cause;
  }
  return false;
}

/**
 * Live writer that POSTs each op to the Convex ingest httpAction.
 *
 * Delta coalescing: rather than one `appendDelta` mutation per streamed token,
 * deltas are buffered per message and flushed every `deltaFlushMs` (~50ms) or
 * immediately before any non-delta op (snapshot/part/finalize) so ordering is
 * preserved relative to the rest of the stream.
 */
// Bridge-level deadline on EVERY Convex write. Without it a slow/hung Convex
// backend (the prod listChats-saturation incident) backs up the writer and the
// consume loop awaiting it -> chats wedge with no self-heal. On timeout the op
// aborts + throws; the per-message chain swallows the rejection so it self-heals.
const WRITE_TIMEOUT_MS = 20_000;

/**
 * Bounded retry for IDEMPOTENT ops — `finalize` and the session-state clear.
 *
 * A finalize whose POST times out or hits a transient 5xx leaves the assistant row
 * `streaming`: the reply is COMPLETE and the reader watches "Generating…" until the
 * Convex stuck-stream watchdog terminates it twelve minutes later. Retrying is safe
 * for exactly this op because Convex's finalize is first-terminal-wins — a second
 * one is a no-op. It must NEVER be extended to a content op (`addPart`,
 * `appendDelta`): re-posting those duplicates what the reader sees.
 */
const RETRY_BACKOFF_MS: readonly number[] = [500, 2_000];

/**
 * Ceiling on ONE media upload to Convex storage.
 *
 * Generous — a large attachment on a slow link is legitimate — but finite: the
 * finalize waits on the media chain, so an upload that never returns holds a reply
 * that is already written. Five minutes leaves real transfers alone while keeping
 * the turn's fate out of the transfer's hands.
 */
const UPLOAD_TIMEOUT_MS = 5 * 60_000;
/** How long ONE upload may hold a projected file job (`getUploadUrl` `uploadWindowMs`):
 *  its byte transfer's own timeout plus the part write that follows it. Convex caps it
 *  (convex/stream.ts UPLOAD_MARKER_MAX_MS) and caps the whole wait. */
export const UPLOAD_MARKER_WINDOW_MS = UPLOAD_TIMEOUT_MS + WRITE_TIMEOUT_MS;
// Hard cap on ONE message's un-flushed delta buffer (chars). A sustained Convex
// outage would otherwise grow it without bound -> OOM (which the process safety
// net CANNOT catch). The turn's setSnapshot/finalize carries the FULL text, so
// only intermediate streaming fidelity is trimmed under extreme backpressure.
const MAX_PENDING_DELTA_CHARS = 256 * 1024;
// Delivery-recorder clock calibration. Take several samples and keep the min-RTT one
// (NTP technique: least queuing => most symmetric => least-biased midpoint), and
// re-arm after a TTL so NTP drift / a noisy one-off sample can't bias segment A for
// the whole life of a long-running ("Mars") bridge.
const CALIBRATE_SAMPLES = 5;
const SKEW_TTL_MS = 5 * 60 * 1000;

// Grace subtracted from the turn start when freshness-gating a MENTION-ONLY media
// path (clock skew bridge<->gateway host + a file written just before the turn's
// first frame reached the bridge).
const STALE_MENTION_GRACE_MS = 120_000;

export class HttpConvexWriter implements ConvexWriter {
  private readonly url: string;
  private readonly ingestSecret: string;
  private readonly instanceName: string | null;
  private readonly deltaFlushMs: number;
  private readonly fetchImpl: typeof fetch;
  // Resolve the current fetcher lazily (hot-swap seam). Built from `getFetcher`
  // when given, else a constant returning the static `mediaFetcher` (tests).
  private readonly getFetcher: () => MediaFetcher | undefined;
  // Warn once (not per attachment) when media arrives without a configured
  // fetcher, so a misconfigured deployment is visible without log spam.
  private warnedNoFetcher = false;

  // Per-message pending delta buffer + its flush timer.
  private pendingDelta = new Map<string, string>();
  private flushTimer = new Map<string, NodeJS.Timeout>();
  // Delivery recorder t0: when the FIRST delta of the current (un-flushed) batch was
  // received by the writer. Read + cleared on flush; bridge-internal = t1 - t0 (single
  // bridge clock, no skew). See convex/deliveryTiming.ts.
  private pendingFirstAt = new Map<string, number>();
  // One-shot "this message's deltas were capped" marker (log once per message).
  private deltaCapped = new Set<string>();
  // The text Convex's `liveText` CURRENTLY holds for a message (== the sum of
  // flushed deltas, or the last snapshot). Lets setSnapshot send only the new
  // SUFFIX as a delta when a snapshot STRICTLY EXTENDS what we already wrote --
  // turning a stream of full ~2KB snapshot re-writes into a few bytes per frame on a
  // write-constrained backend, with an IDENTICAL final `liveText`. Updated ONLY on
  // a SUCCESSFUL post (flushDelta append + setSnapshot), so it never diverges from
  // the server (a post-backpressure trimmed liveText makes the next snapshot fail
  // the prefix test -> a full setSnapshot corrects it). Evicted with forgetMessage.
  private confirmedText = new Map<string, string>();
  // Messages whose last SUFFIX appendDelta post FAILED. appendDelta is NOT
  // idempotent, and a timeout/lost-response is NOT proof the mutation didn't apply
  // server-side -> re-extending from the old prefix could DOUBLE the suffix. So the
  // next snapshot for such a message is forced to a FULL (idempotent) setSnapshot,
  // which corrects liveText whether or not the failed delta landed. Cleared once a
  // full snapshot resyncs; evicted with forgetMessage.
  private pendingResync = new Set<string>();
  // Messages whose live text is in QUEUE MODE (a write said `tail`): the coalesced delta
  // flush states it too. Evicted with forgetMessage.
  private tailMessages = new Set<string>();
  // WHICH producer wrote what `confirmedText` holds (the last successful write that
  // advanced it: a snapshot's source, or `delta_stream` for flushed deltas). Rides a
  // full setSnapshot as `keptSource`, so a write Convex refuses as a regression names
  // BOTH sides of the conflict. Diagnostic only; evicted with forgetMessage.
  private confirmedSource = new Map<string, SnapshotSource>();
  // PER-MESSAGE serialization chains: ordering is load-bearing only WITHIN a
  // message (a flush timer firing concurrently with a snapshot/finalize must not
  // scramble that message's ingest order). A SINGLE global chain (the old design)
  // also serialized UNRELATED chats, so one slow op blocked EVERY chat. Keyed by
  // messageId; message-less ops (startAssistant/getUploadUrl/getRehydrationContext)
  // run independently. Entries are evicted on finalize so the map stays bounded.
  private chains = new Map<string, Promise<unknown>>();
  // The children with a sub-agent row write in flight (see upsertSubAgent), and the
  // records of each that arrived meanwhile, in order. Keyed by childSessionKey — the key
  // Convex resolves the row by — and shared by every session of this writer's instance,
  // so two sockets of one conversation meet here.
  private subAgentLanes = new Map<string, QueuedSubAgentWrite[]>();
  // An older Convex answered "unknown op" to a batch: records go one at a time from then on.
  private subAgentBatchUnsupported = false;
  private subAgentIdleWaiters: Array<() => void> = [];

  // Delivery recorder (convex/deliveryTiming.ts). Learned ONCE per turn from the
  // startAssistant ack — so the per-delta hot path stays free when not recording.
  //   recTurns : messageId -> the recording sessionId the turn was started under.
  //              Sent back on each tagged delta so Convex can reject a late delta
  //              whose session is no longer active (no in-memory seq counter, so a
  //              bridge restart mid-session can't collide a correlator).
  //   recSkew  : bridge<->Convex clock offset (serverClock - bridgeClock), measured
  //              once via the lightweight `calibrate` op (see calibrate()); feeds A.
  //   calibrating : in-flight guard so calibration fires at most once.
  private readonly recTurns = new Map<string, string>();
  private recSkew: number | undefined = undefined;
  private skewAt = 0; // bridge-clock time recSkew was measured (for the TTL re-arm)
  private calibrating = false;

  constructor(opts: HttpConvexWriterOptions) {
    this.url = opts.convexHttpActionsUrl.replace(/\/$/, "") + INGEST_PATH;
    this.ingestSecret = opts.ingestSecret;
    this.instanceName = opts.instanceName ?? null;
    this.deltaFlushMs = opts.deltaFlushMs ?? 50;
    this.fetchImpl = opts.fetchImpl ?? fetch;
    const staticFetcher = opts.mediaFetcher;
    this.getFetcher = opts.getFetcher ?? (() => staticFetcher);
  }

  /** Post an op. A message-keyed op (it carries `messageId`) is serialized on that
   *  message's chain; a message-less op (startAssistant/getUploadUrl/...) runs
   *  independently so it never blocks behind another chat's work. */
  /** Ops safe to re-POST: see RETRY_BACKOFF_MS. Deliberately TINY — adding a
   *  content op here would duplicate what the reader sees. */
  private static readonly IDEMPOTENT_OPS: ReadonlySet<string> = new Set([
    "finalize",
    // The session-state clear is idempotent BY CONSTRUCTION: it drops only what
    // predates its own `observedAt`, so a replay after the state is already
    // clean changes nothing. It has to be retried (codex P2) — a lost POST
    // during a rollover leaves the OLD session's counters and overfull verdict
    // on the new one, and no later send is "fresh" again to try once more.
    "clearSessionState",
    // Retried, with its precondition stated rather than implied (codex): the mutation
    // deduplicates a rebroadcast through its run-keyed TOMBSTONE, so a replay whose
    // first write LANDED changes nothing. The other case — first write LOST, another
    // run's plan posted meanwhile, then this retry — used to hide that plan, because
    // the thread showed the last row written. It no longer does: the op carries the
    // instant the frame was RECEIVED and a retry re-posts that same instant, so the
    // replayed clear is older than the plan it lands after and the reader keeps the
    // plan (convex/lib/planOrder.ts). Two causes inside ONE millisecond still compare
    // equal and fall back to insertion order — the residual, stated in full at
    // convex/stream.ts `clearPlanPart`. Retrying is therefore no longer a trade: not
    // retrying simply left the superseded checklist on screen for good.
    "clearPlan",
    // AGENT REQUESTS: idempotent by construction in Convex — a creation is keyed by
    // (chat, providerRequestId) and a replay returns the existing row; a settle acts
    // only on an OPEN row, so one that landed leaves nothing for its replay to change,
    // and the verdict it keeps for a card not recorded yet is kept once.
    // Not retrying LOST the request for good (codex P1): its broadcast is not repeated,
    // and the agent waited on a card nobody could see.
    "upsertAgentRequest",
    "settleAgentRequest",
    // A mark on one card, set once: its replay finds it set and changes nothing.
    "agentRequestGatewayFailed",
    // A fact of the run's bubbles, set once: a repeat is answered with what Convex holds
    // (convex/stream.ts `linkRunBubble`). Retried because the transcript's rows wait for
    // it (run-manager `runLinksRecorded`).
    "linkRunBubble",
    // The steer cut (projection `on`): a repeat of a split that committed answers the
    // segment it opened (convex/stream.ts `splitSegment`), so a lost answer is retried
    // instead of leaving the turn on the settled segment (codex pass 4).
    "splitSegment",
    // FACTS ABOUT A RUN (a fallback marker, a status notice): Convex keeps one marker
    // per bubble and one line per notice text, so a repeat of a write that landed
    // changes nothing (convex/stream.ts `noteModelFallback`, `noteGatewayNotice`). They
    // are written off the frame path, one at a time (RunManager `factsTail`): the
    // back-off below delays the next fact, never a turn.
    "modelFallback",
    "gatewayNotice",
    // THE COMPLETION OF A SETTLED BUBBLE: Convex takes the text only as a strict
    // extension of what the message holds, and answers a repeat of a write that landed
    // as written (convex/stream.ts `completeSettledText`) — so a lost answer is retried
    // without the text being joined twice. Not retrying lost the text for good: the
    // gateway does not send a run's chat terminal again. Written off the frame path
    // (RunManager `completionTail`): the back-off delays the next completion, never a
    // turn.
    "completeSettledText",
    // A LATE FINAL, NAMED BY ITS WRITE: Convex remembers the bubble a write key opened
    // and answers a repeat with it (convex/stream.ts `appendLateFinal`, table
    // `lateFinalWrites`); a join into a named bubble never adds a text it already holds.
    // The UNKEYED op stays out of this set: a repeat of it opens a second bubble.
    "appendLateFinalKeyed",
  ]);

  /** `doPost`, retried on TRANSIENT failures when the op is idempotent. */
  private async doPostWithRetry<T>(body: IngestOp): Promise<T> {
    if (!HttpConvexWriter.IDEMPOTENT_OPS.has(body.op)) {
      return await this.doPost<T>(body);
    }
    let lastErr: unknown;
    for (let attempt = 0; attempt <= RETRY_BACKOFF_MS.length; attempt++) {
      try {
        return await this.doPost<T>(body);
      } catch (err) {
        lastErr = err;
        const canRetry =
          attempt < RETRY_BACKOFF_MS.length &&
          HttpConvexWriter.isTransientPostFailure(err);
        if (!canRetry) break;
        const delay = RETRY_BACKOFF_MS[attempt] ?? 0;
        console.error(
          `[writer] ${body.op} failed transiently — retrying in ${delay}ms ` +
            `(attempt ${attempt + 1}/${RETRY_BACKOFF_MS.length + 1}): ` +
            (errForLog(err)),
        );
        await new Promise((r) => {
          const t = setTimeout(r, delay);
          if (typeof t.unref === "function") t.unref();
        });
      }
    }
    // Exhausted. The turn is NOT silently lost: the row stays `streaming`, the
    // Convex watchdog settles it as `stream_orphaned`, and that is now a NAMED
    // turn-costing anomaly class that stays open until a human closes it
    // (convex/anomalies.ts). The retry lowers how often that path is taken; it
    // does not pretend to remove it.
    throw lastErr;
  }

  private post<T>(body: IngestOp): Promise<T> {
    const messageId =
      "messageId" in body && typeof (body as { messageId?: unknown }).messageId === "string"
        ? (body as { messageId: string }).messageId
        : null;
    if (messageId === null) return this.doPostWithRetry<T>(body);
    return this.enqueue<T>(messageId, () => this.doPostWithRetry<T>(body));
  }

  /** Run `op` after the message's prior op, and become its new chain tail. The
   *  tail swallows rejections (don't poison later ops) but the caller still sees
   *  this op's error via the returned promise. */
  private enqueue<T>(messageId: string, op: () => Promise<T>): Promise<T> {
    const prev = this.chains.get(messageId) ?? Promise.resolve();
    const run = prev.then(op);
    const tail = run.catch(() => undefined);
    this.chains.set(messageId, tail);
    // LATE writes (a media upload that finished after its finalize) re-create this
    // entry, and no second finalize will ever remove it — every late attach would
    // keep a messageId and a promise for the life of the process (codex P2). A
    // message that is no longer TRACKED is post-finalize by definition, so reap its
    // entry once this op settles, unless a newer op has already claimed the tail.
    if (!this.runByMessage.has(messageId)) {
      void tail.then(() => {
        if (this.chains.get(messageId) === tail) {
          this.chains.delete(messageId);
        }
      });
    }
    return run;
  }

  /** Diagnostic/test seam: does this message still hold ANY retained state (chain,
   *  buffered delta, cap flag, or flush timer)? The memory-bounding invariant is
   *  "after finalize, false for every message" — so a test can assert cleanup ran
   *  even when the final flush/post failed, without reaching into private maps. */
  hasMessageState(messageId: string): boolean {
    return (
      this.chains.has(messageId) ||
      this.pendingDelta.has(messageId) ||
      this.deltaCapped.has(messageId) ||
      this.confirmedText.has(messageId) ||
      this.pendingResync.has(messageId) ||
      this.flushTimer.has(messageId) ||
      this.pendingFirstAt.has(messageId) ||
      this.recTurns.has(messageId)
    );
  }

  /** Drop a finalized message's chain + buffers so the maps stay bounded (the
   *  finalize is its last op). Idempotent. */
  // The run each open message belongs to — attached to every stream write as
  // its GENERATION: an announce merge can re-own a message for a new run, and
  // a late/retried write from the previous run must then be droppable
  // server-side instead of corrupting the new stream.
  private runByMessage = new Map<string, string | null>();

  /** Generation tag for a stream write: present ONLY while the message is
   *  tracked. After forgetMessage (post-finalize), late writes (tool results,
   *  media) go out UNTAGGED — the server then applies no generation guard,
   *  the historic late-part contract. A fabricated `null` would get them all
   *  rejected on any message that owns a runId. */
  private genTag(messageId: string): { runId?: string | null } {
    return this.runByMessage.has(messageId)
      ? { runId: this.runByMessage.get(messageId) ?? null }
      : {};
  }

  private forgetMessage(messageId: string): void {
    this.runByMessage.delete(messageId);
    const t = this.flushTimer.get(messageId);
    if (t) {
      clearTimeout(t);
      this.flushTimer.delete(messageId);
    }
    this.pendingDelta.delete(messageId);
    this.pendingFirstAt.delete(messageId);
    this.deltaCapped.delete(messageId);
    this.confirmedText.delete(messageId);
    this.confirmedSource.delete(messageId);
    this.pendingResync.delete(messageId);
    this.tailMessages.delete(messageId);
    this.chains.delete(messageId);
    this.recTurns.delete(messageId);
  }

  /** The `tail` field of a write to `messageId` (`LiveTextOpts`), noting it for the
   *  message's later coalesced flushes. Empty in cumulative mode. */
  private tailOf(messageId: string, opts?: LiveTextOpts): LiveTextOpts {
    if (opts?.tail === true) this.tailMessages.add(messageId);
    return this.tailMessages.has(messageId) ? { tail: true } : {};
  }

  /**
   * Is this failure worth a second try? A TRANSIENT one is: a timeout, a network
   * error, a 5xx. A 4xx is the server telling us the request itself is wrong —
   * repeating it wastes the budget and delays the honest failure.
   */
  private static isTransientPostFailure(err: unknown): boolean {
    const msg = err instanceof Error ? err.message : String(err ?? "");
    if (/timed out after/.test(msg)) return true;
    const http = /-> HTTP (\d{3})/.exec(msg);
    if (http !== null) {
      const status = Number(http[1]);
      // 408 and 429 are the server saying "valid request, not right now" — the very
      // case this retry exists for (codex P2). Every other 4xx is a rejection that
      // repeating only delays.
      return status >= 500 || status === 408 || status === 429;
    }
    return true; // network-level (fetch threw): no status to judge by
  }

  private async doPost<T>(body: IngestOp): Promise<T> {
    // Bridge-level deadline: a slow/hung Convex backend must time out + throw (the
    // chain then self-heals) rather than wedge the writer — and the consume loop
    // awaiting it — forever. Mirrors the gateway-http-media-fetcher abort pattern.
    //
    // The deadline covers the WHOLE exchange, the body included: headers that arrive
    // followed by a body that never completes must end like any other silence. It is
    // raced, not only signalled, so the bound does not depend on the transport
    // surfacing the abort to a body read already in progress.
    //
    // Serialised BEFORE the deadline is armed: a body that cannot be serialised (a
    // BigInt or a cycle in a tool's `output: unknown`) throws here, and nothing may be
    // left ticking behind that throw.
    const serialized = JSON.stringify(body);
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        controller.abort();
        reject(
          new ConvexIngestError(
            body.op,
            null,
            `Convex ingest ${body.op} timed out after ${WRITE_TIMEOUT_MS}ms`,
          ),
        );
      }, WRITE_TIMEOUT_MS);
      if (typeof timer.unref === "function") timer.unref();
    });
    // Never an unhandled rejection, whatever path leaves this function first.
    deadline.catch(() => undefined);
    const exchange = async (): Promise<T> => {
      const response = await this.fetchImpl(this.url, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${this.ingestSecret}`,
        },
        body: serialized,
        signal: controller.signal,
      });
      if (!response.ok) {
        const detail = await response.text().catch(() => "");
        throw new ConvexIngestError(
          body.op,
          response.status,
          `Convex ingest ${body.op} -> HTTP ${response.status}${detail ? `: ${detail}` : ""}`,
        );
      }
      return (await response.json()) as T;
    };
    try {
      return await Promise.race([exchange(), deadline]);
    } catch (err) {
      // The transport's own word for the abort is the same timeout.
      if (controller.signal.aborted && !(err instanceof ConvexIngestError)) {
        throw new ConvexIngestError(
          body.op,
          null,
          `Convex ingest ${body.op} timed out after ${WRITE_TIMEOUT_MS}ms`,
        );
      }
      throw err;
    } finally {
      clearTimeout(timer);
    }
  }

  async findProjectedBubble(chatId: string, sessionKey: string, runId: string, segment: number): Promise<string | null> {
    const res = await this.post<{ messageId?: string | null }>({
      op: "projectedBubble",
      chatId,
      sessionKey,
      runId,
      segment,
    });
    return typeof res?.messageId === "string" ? res.messageId : null;
  }

  /** Most pages of one run's bubbles a link asks for (Convex takes ONE a page from 0.106.0 —
   *  convex/stream.ts `linkRunBubble` LINK_PAGE_SEGMENTS): beyond every segment a transcript
   *  read can place (convex/lib/transcriptProjection.ts `MAX_CUTS_READ`, 1000 cuts). */
  private static readonly MAX_LINK_PAGES = 1024;

  async linkRunBubble(messageId: string, clientRunId: string, runId: string): Promise<boolean> {
    // EVERY bubble of the run, page after page: the link holds only once Convex answers
    // without a cursor — until then it is owed, and the run's rows wait for it.
    let cursor: string | undefined;
    for (let page = 0; page < HttpConvexWriter.MAX_LINK_PAGES; page++) {
      const res = await this.post<{ linked?: boolean; continueCursor?: unknown }>({
        op: "linkRunBubble",
        messageId,
        clientRunId,
        runId,
        ...(cursor !== undefined ? { cursor } : {}),
      });
      if (res?.linked !== true) return false;
      if (typeof res.continueCursor !== "string") return true;
      cursor = res.continueCursor;
    }
    console.warn(
      `[run-link] the run has more bubbles than a link covers: refused client=${clientRunId.slice(0, 60)} execution=${runId.slice(0, 60)}`,
    );
    return false;
  }

  async finalizeClosedRun(
    messageId: string,
    runId: string,
    status: FinalizeStatus,
    error: string | null,
    errorKind: string | null,
    finalizeCause: string,
  ): Promise<void> {
    // No flush, no `forgetMessage`: those belong to whichever generation streams into
    // the message now. The run id is this run's, never `genTag(messageId)`.
    await this.post({
      op: "finalize",
      messageId,
      status,
      text: "",
      error,
      errorKind,
      ...{ finalizeCause },
      runId,
    });
  }

  async startAssistant(
    chatId: string,
    runId: string | null,
    sessionKey?: string | null,
    /** The OUTBOX row this turn was dispatched from — the correlation Convex
     *  needs to answer "did this send ever run?" (see convex/outboxReconcile.ts).
     *  Null on gateway-initiated turns (announce/task deliveries, talk), which is
     *  itself the signal that no queued send is waiting on them. */
    dispatchOutboxId?: string | null,
    runSegment?: number,
    opts?: { projected?: boolean },
  ): Promise<string> {
    const ack = await this.post<{
      messageId: string;
      rec?: { recording: boolean; sessionId: string | null };
    }>({
      op: "startAssistant",
      chatId,
      runId,
      sessionKey: sessionKey ?? null,
      dispatchOutboxId: dispatchOutboxId ?? null,
      ...(runSegment !== undefined && runSegment > 0 ? { runSegment } : {}),
      ...(opts?.projected === true ? { projectedTurn: true } : {}),
    });
    this.runByMessage.set(ack.messageId, runId);
    // Delivery recorder: learn ONCE per turn the recording session (if any) to tag
    // this turn's deltas with, and trigger a one-time clock calibration. The skew is
    // NOT derived from this round-trip (startAssistant does heavy server work between
    // receipt and response, which would bias it negative — see calibrate()).
    if (ack.rec?.recording && ack.rec.sessionId) {
      this.recTurns.set(ack.messageId, ack.rec.sessionId);
      void this.calibrate();
    }
    return ack.messageId;
  }

  /** One-time bridge<->Convex clock calibration via the LIGHTWEIGHT `calibrate` op
   *  (no server writes), so the measured round-trip is free of mutation time and the
   *  skew is accurate (a startAssistant-derived skew was biased by ~half its server
   *  work, pushing segment A negative). serverNow is the server's request-receipt time
   *  (≈ the round-trip midpoint for symmetric latency):
   *    skew = serverNow - (sentAt + RTT/2)   (serverClock - bridgeClock)
   *  Fire-and-forget from startAssistant; resolves long before the first delta (the
   *  model thinks first). Best-effort: a failure leaves skew unset (A uncorrected) and
   *  is retried on the next recorded turn. */
  private async calibrate(): Promise<void> {
    if (this.calibrating) return;
    // Re-arm after the TTL so drift on a long-lived bridge is corrected; skip while
    // a fresh skew is still valid.
    if (this.recSkew !== undefined && Date.now() - this.skewAt < SKEW_TTL_MS) {
      return;
    }
    this.calibrating = true;
    try {
      // Keep the MIN-RTT sample: the least-queued round-trip has the most symmetric
      // up/down split, so its midpoint estimate is the least biased.
      let best: { skew: number; rtt: number } | undefined;
      for (let i = 0; i < CALIBRATE_SAMPLES; i++) {
        const sentAt = Date.now();
        const { serverNow } = await this.post<{ serverNow: number }>({
          op: "calibrate",
        });
        const rtt = Date.now() - sentAt;
        const skew = serverNow - (sentAt + rtt / 2);
        if (best === undefined || rtt < best.rtt) best = { skew, rtt };
      }
      if (best !== undefined) {
        this.recSkew = best.skew;
        this.skewAt = Date.now();
      }
    } catch {
      // Keep any prior (stale) skew — better than none; retried next recorded turn.
    } finally {
      this.calibrating = false;
    }
  }

  /** Delivery-recorder tags for a stream write (session + t1 + skew + UTF-8 size), or
   *  {} when this turn isn't being recorded -> the op body is byte-identical to before
   *  and Convex's appendDelta/setSnapshot skip the recorder entirely. */
  private recTags(messageId: string, text: string, recvAt?: number): RecTags {
    const sessionId = this.recTurns.get(messageId);
    if (sessionId === undefined) return {};
    return {
      recSessionId: sessionId,
      bridgeRecvAt: recvAt, // t0 (delta-flush batch start OR snapshot-frame receipt)
      bridgeSentAt: Date.now(),
      bridgeSkew: this.recSkew,
      sizeBytes: Buffer.byteLength(text, "utf8"),
    };
  }

  async appendDelta(messageId: string, text: string, opts?: LiveTextOpts): Promise<void> {
    if (opts?.tail === true) this.tailMessages.add(messageId);
    // t0: stamp when the first delta of the current (un-flushed) batch arrives.
    if (!this.pendingFirstAt.has(messageId)) {
      this.pendingFirstAt.set(messageId, Date.now());
    }
    let buffered = (this.pendingDelta.get(messageId) ?? "") + text;
    if (buffered.length > MAX_PENDING_DELTA_CHARS) {
      // Sustained backpressure: cap the buffer (keep the most-recent tail) so it
      // can't grow without bound -> OOM. setSnapshot/finalize still carries the
      // full normalizer text, so only intermediate streaming fidelity is trimmed.
      if (!this.deltaCapped.has(messageId)) {
        this.deltaCapped.add(messageId);
        console.warn(
          `[stream] delta buffer capped for ${messageId} (Convex backpressure) — intermediate text trimmed; snapshot will correct`,
        );
      }
      buffered = buffered.slice(buffered.length - MAX_PENDING_DELTA_CHARS);
      // The discarded PREFIX means the original t0 now points at content that won't be
      // sent, which would inflate the bridge-internal segment (Codex review). Advance t0
      // to now so it bounds only the kept (recent) tail.
      this.pendingFirstAt.set(messageId, Date.now());
    }
    this.pendingDelta.set(messageId, buffered);
    if (this.flushTimer.has(messageId)) {
      return; // a flush is already scheduled
    }
    const timer = setTimeout(() => {
      // A failed timer-fired flush must NEVER surface as an unhandled rejection
      // (which would kill the bridge process); the error is logged and the next
      // flush retries with the (still-buffered + newer) text.
      this.flushDelta(messageId).catch((err) => {
        console.warn(
          `[stream] delta flush failed for ${messageId}: ${err instanceof Error ? err.message : String(err)}`,
        );
      });
    }, this.deltaFlushMs);
    // Do not keep the process alive solely for a pending flush.
    if (typeof timer.unref === "function") {
      timer.unref();
    }
    this.flushTimer.set(messageId, timer);
  }

  /** Flush the coalesced delta buffer for a message as a single appendDelta.
   *
   * BACKPRESSURE-ADAPTIVE: the buffer is captured at CHAIN-EXECUTION time, not at
   * timer-fire time. While an earlier op is still in flight (slow backend), new
   * deltas keep accumulating in the SAME buffer and the next executed flush
   * carries ALL of them in ONE appendDelta — so the queue stays bounded (one real
   * POST per backend round-trip, no-op flushes in between). With fire-time
   * capture, a slow backend enqueued one ~50ms-of-text POST per window and kept
   * "streaming" for minutes after the gateway had finished. */
  private flushDelta(messageId: string): Promise<void> {
    const timer = this.flushTimer.get(messageId);
    if (timer) {
      clearTimeout(timer);
      this.flushTimer.delete(messageId);
    }
    const enqueuedAt = Date.now();
    return this.enqueue(messageId, async () => {
      const text = this.pendingDelta.get(messageId);
      this.pendingDelta.delete(messageId);
      // Consume this batch's t0 (read + clear; the next delta starts a fresh batch).
      const recvAt = this.pendingFirstAt.get(messageId);
      this.pendingFirstAt.delete(messageId);
      if (text === undefined || text === "") {
        return; // everything already carried by an earlier flush — no POST
      }
      const waitedMs = Date.now() - enqueuedAt;
      const postStart = Date.now();
      try {
        await this.doPost({
          op: "appendDelta",
          messageId,
          text,
          ...this.genTag(messageId),
          ...this.recTags(messageId, text, recvAt),
          ...this.tailOf(messageId),
        });
        // liveText now == prior + this delta. Track it so a later snapshot can be
        // diffed to a suffix (only AFTER the post succeeds — a failure re-buffers
        // the text below, so the server never received it).
        this.confirmedText.set(
          messageId,
          (this.confirmedText.get(messageId) ?? "") + text,
        );
        this.confirmedSource.set(messageId, "delta_stream");
        // Per-flush timing (~1 line per backend round-trip while streaming): the
        // production diagnostic that separates "backend slow" (high postMs),
        // "queue starved" (high waitedMs) and "gateway delivered late" (no flush
        // lines at all during the silent window) without dashboard access.
        console.log(
          `[stream] flush msg=${messageId} bytes=${text.length} waitedMs=${waitedMs} postMs=${Date.now() - postStart}`,
        );
      } catch (err) {
        // Re-buffer the UNSENT text (PREPEND — deltas may have arrived since) so
        // a transient ingest failure loses nothing; the next flush retries. Bounded
        // by appendDelta's MAX_PENDING_DELTA_CHARS cap so a long outage can't OOM.
        const merged = text + (this.pendingDelta.get(messageId) ?? "");
        const overflowed = merged.length > MAX_PENDING_DELTA_CHARS;
        this.pendingDelta.set(
          messageId,
          overflowed
            ? merged.slice(merged.length - MAX_PENDING_DELTA_CHARS)
            : merged,
        );
        // Restore this batch's t0 onto the re-buffered text (Codex review). The catch
        // PREPENDS the failed text, so normally the merged batch's oldest content is the
        // original one — keep the EARLIEST receipt so the retry's bridge-internal segment
        // reflects the full wait. BUT if the merge OVERFLOWED, that original prefix was
        // just dropped, so the old t0 would point at unsent content and inflate the
        // segment — advance to now instead (bounds only the kept tail).
        if (overflowed) {
          this.pendingFirstAt.set(messageId, Date.now());
        } else if (recvAt !== undefined) {
          const cur = this.pendingFirstAt.get(messageId);
          this.pendingFirstAt.set(
            messageId,
            cur === undefined ? recvAt : Math.min(cur, recvAt),
          );
        }
        // A timed-out / lost-response append MAY have applied server-side; the
        // re-buffered retry would then DOUBLE it. confirmedText (success-only) tracks
        // a single copy, so a later snapshot must NOT trust the prefix and emit a
        // suffix — force the next snapshot to a full (idempotent) setSnapshot that
        // corrects any such doubling. (Finalize's full text is the same backstop for
        // a pure-delta stream that never snapshots.)
        this.pendingResync.add(messageId);
        throw err;
      }
    });
  }

  async clearSessionState(chatId: string, observedAt: number): Promise<void> {
    await this.post({ op: "clearSessionState", chatId, observedAt });
  }

  async setSessionOverfull(
    chatId: string,
    overfull: boolean,
    observedAt?: number,
  ): Promise<void> {
    await this.post({
      op: "setSessionOverfull",
      chatId,
      overfull,
      // The fence a session reset uses to refuse a verdict that belongs to the
      // session the user just threw away. The CALLER's receipt time when it has
      // one — stamping it here would date the verdict from the POST, after a
      // reset that landed while it queued (codex P2).
      observedAt: observedAt ?? Date.now(),
    });
  }

  async setSnapshot(
    messageId: string,
    text: string,
    replace?: boolean,
    source?: SnapshotSource,
    opts?: LiveTextOpts,
  ): Promise<boolean> {
    const tail = this.tailOf(messageId, opts);
    // t0: this snapshot FRAME's receipt (snapshot-streaming gateways never call
    // appendDelta, so without this the bridge-internal segment is empty for them).
    const recvAt = Date.now();
    await this.flushDelta(messageId); // ordering: drain deltas first (-> confirmedText current)
    // WRITE REDUCTION: many gateways stream by re-sending the WHOLE text each frame
    // (full ~2KB snapshots), which on a write-constrained backend is wasteful. When
    // the new snapshot STRICTLY EXTENDS what `liveText` already holds, send only the
    // new suffix as a delta (a few bytes) instead of the whole text; otherwise (a
    // revision/shrink, or a backpressure-trimmed liveText whose prefix the full text
    // no longer matches) write the full snapshot, which also CORRECTS liveText.
    //
    // We NEVER skip a write: an identical frame falls to the else and re-stamps the
    // message. Both Convex handlers patch `updatedAt` (stream.ts appendDelta AND
    // setSnapshot), so EVERY frame keeps bumping the heartbeat reconcileStuckStreams
    // relies on -- skipping identical frames would let a slow-but-alive turn (model
    // re-sending the same partial text) be reaped as stream_orphaned after 12min.
    // `liveText` ends byte-identical to `text` either way. flushDelta + the turn-sink's
    // per-message ordering make this read-then-post race-free; confirmedText advances
    // ONLY after a SUCCESSFUL post (this.post propagates the rejection), so a failed
    // write leaves it at `prev` and the next snapshot re-extends with no gap.
    const prev = this.confirmedText.get(messageId) ?? "";
    const kept = this.confirmedSource.get(messageId);
    // QUEUE MODE: a replacement is always written whole. What this writer confirmed is not
    // always what Convex shows (a bubble resumed after a restart, a segment a cut opened,
    // a replacement Convex holds back for its row), and Convex reads the replacement itself.
    const canSuffix =
      !this.pendingResync.has(messageId) &&
      !(tail.tail === true && replace === true) &&
      text.length > prev.length &&
      text.startsWith(prev);
    try {
      if (canSuffix) {
        const suffix = text.slice(prev.length);
        await this.post({
          op: "appendDelta",
          messageId,
          text: suffix,
          ...this.genTag(messageId),
          ...this.recTags(messageId, suffix, recvAt),
          ...tail,
        });
      } else {
        const ack = await this.post<{ applied?: boolean }>({
          op: "setSnapshot",
          messageId,
          text,
          ...(replace === true ? { replace: true } : {}),
          ...(source !== undefined ? { snapshotSource: source } : {}),
          ...(kept !== undefined ? { keptSource: kept } : {}),
          ...this.genTag(messageId),
          ...this.recTags(messageId, text, recvAt),
          ...tail,
          ...(tail.tail === true && opts?.rows !== undefined ? { rows: opts.rows } : {}),
        });
        if (ack?.applied === false) {
          // Convex kept the text it already had (anti-regression guard, a
          // generation mismatch, or a terminal message). Leaving confirmedText
          // at `prev` keeps our mirror EQUAL to what Convex holds, so the next
          // snapshot still extends from the right place; advancing it to the
          // refused text would make a later suffix append onto the longer
          // stored text and corrupt the reply.
          //
          // `pendingResync` is deliberately NOT cleared (codex P2): a refused
          // write proves nothing about the timed-out append that set it, so the
          // next snapshot must still go out FULL. Only an ACCEPTED full snapshot
          // resolves that ambiguity.
          return false;
        }
      }
    } catch (err) {
      // ANY timed-out / lost-response write MAY have applied server-side. appendDelta
      // is not idempotent (re-extending from `prev` could double), and even a
      // maybe-applied full setSnapshot leaves confirmedText behind so a later suffix
      // could double onto it. Force the NEXT snapshot to a full (idempotent)
      // setSnapshot that corrects liveText either way; confirmedText is NOT advanced
      // (we rethrow before the set below).
      this.pendingResync.add(messageId);
      throw err;
    }
    // Success: liveText == text. A full snapshot here also resyncs any prior
    // ambiguity, so clear the flag.
    this.pendingResync.delete(messageId);
    this.confirmedText.set(messageId, text);
    if (source !== undefined) this.confirmedSource.set(messageId, source);
    else this.confirmedSource.delete(messageId);
    return true;
  }

  async addToolPart(messageId: string, part: ToolPart): Promise<void> {
    await this.flushDelta(messageId);
    await this.post({
      op: "addPart",
      messageId,
      part,
      ...this.genTag(messageId),
    });
  }

  async addReasoningPart(messageId: string, text: string, opts?: ReasoningPartOptions): Promise<void> {
    const nature = opts?.nature;
    const itemKey = opts?.itemKey;
    const textOffset = opts?.textOffset;
    // Ordered behind the buffered deltas, like every other part: a segment must land
    // where it happened in the narrative, not wherever the flush happened to be.
    await this.flushDelta(messageId);
    await this.post({
      op: "addPart",
      messageId,
      part: {
        kind: "reasoning",
        text,
        ...(nature !== undefined ? { nature } : {}),
        ...(itemKey !== undefined ? { itemKey } : {}),
        ...(textOffset !== undefined ? { textOffset } : {}),
      } satisfies ReasoningPart,
      ...this.genTag(messageId),
    });
  }

  async addCronPart(messageId: string, part: CronPart): Promise<void> {
    await this.flushDelta(messageId);
    await this.post({
      op: "addPart",
      messageId,
      part,
      ...this.genTag(messageId),
    });
  }

  async addPlanPart(messageId: string, part: PlanPart): Promise<void> {
    await this.flushDelta(messageId);
    await this.post({
      op: "addPart",
      messageId,
      part,
      ...this.genTag(messageId),
    });
  }

  async settleAnnouncedChild(
    chatId: string,
    childSessionKey: string,
  ): Promise<void> {
    await this.post({ op: "settleAnnouncedChild", chatId, childSessionKey });
  }

  async clearPlanPart(
    chatId: string,
    runId: string,
    stamp?: number,
  ): Promise<void> {
    await this.post({
      op: "clearPlan",
      chatId,
      runId,
      ...(stamp !== undefined ? { stamp } : {}),
    });
  }

  async advancePlanPart(
    messageId: string,
    count: number,
    settleIfIdle: boolean,
    stamp?: number,
  ): Promise<void> {
    await this.flushDelta(messageId);
    await this.post({
      op: "advancePlan",
      messageId,
      count,
      settleIfIdle,
      ...(stamp !== undefined ? { stamp } : {}),
      ...this.genTag(messageId),
    });
  }

  async addCompactionPart(
    messageId: string,
    part: CompactionPart,
  ): Promise<void> {
    await this.flushDelta(messageId);
    await this.post({
      op: "addPart",
      messageId,
      part,
      ...this.genTag(messageId),
    });
  }

  /** See ConvexWriter.recordGatewayPressure. Rides doPost directly (off the
   *  per-message chain) — the turn is already finalized when this fires. */
  async recordGatewayPressure(
    chatId: string,
    messageId: string,
    data: {
      totalTokens?: number | null;
      contextTokens?: number | null;
      costUsd?: number | null;
      toolCalls?: number;
      compaction: string | null;
      errorKind?: string | null;
    },
  ): Promise<void> {
    await this.doPost({ op: "gatewayPressure", chatId, messageId, ...data });
  }

  /** BOOT-time orphan sweep (best-effort): tells Convex to close every stale
   *  live-text row bound to THIS writer's instance — no run of ours is in
   *  flight right after a (re)start, so those rows are orphans of a previous
   *  bridge life. Failure is non-fatal (the 12-min watchdog remains the net for an
   *  unprojected bubble; a projected one is asked again at the next reconnection). */
  /**
   * A RECONNECTION shortcut (0.102.1): a conversation's gateway socket closed — at EVERY
   * close, whatever this process believed about it. Convex decides from its state: a
   * projected bubble of this chat still streaming is asked of the gateway now; none,
   * nothing. Best-effort and LATENCY only (Codex pass 5): the guarantee is the periodic
   * reconciliation (every successful agent discovery of the instance asks about each
   * projected bubble still streaming), so a lost or early request costs a cycle, never a
   * bubble.
   */
  resumeStreams(
    chatId: string,
    restartExpectedMs?: number | null,
    shutdown?: "restart" | "stop" | null,
  ): Promise<void> {
    // An ANNOUNCED restart: Convex's first question waits for the delay the gateway gave.
    // The announced shutdown itself is kept on the turn's bubble (an older Convex ignores
    // the field).
    return this.doPost({
      op: "resumeStreams",
      chatId,
      ...(typeof restartExpectedMs === "number" ? { restartExpectedMs } : {}),
      ...(shutdown === "restart" || shutdown === "stop" ? { shutdown } : {}),
    })
      .then(() => undefined)
      .catch((e) => {
        console.warn("[resume] reconnection shortcut failed (non-fatal; the next cycle asks):", errForLog(e));
      });
  }

  sweepStreams(): Promise<void> {
    return this.doPost({ op: "sweepStreams" })
      .then(() => undefined)
      .catch((e) => {
        console.warn(
          "[sweep] boot stream sweep failed (non-fatal):",
          errForLog(e),
        );
      });
  }

  setPhase(
    messageId: string,
    phase: string,
    retry?: TurnRetry,
    onlyIfRetrying?: boolean,
  ): Promise<boolean> {
    // Best-effort hint — but RETURN the promise so an ORDER-sensitive caller
    // (Hermes ws-turn's awaiting_subagents/generating pair) can serialize the
    // actual HTTP writes; fire-and-forget callers just ignore it (codex P2).
    //
    // It now also REPORTS whether the write landed. Swallowing the failure silently
    // meant a lost back-off clear was never retried and the label stayed on screen for
    // the rest of the turn — the caller could not even know (raised in review).
    return this.doPost({
      op: "setPhase",
      messageId,
      phase,
      // The counter as its own closed object, the reason and the time BESIDE it: a backend
      // older than these two facts validates `retry` as exactly {attempt, maxAttempts} and
      // would refuse the whole phase write for one more key inside it, while it ignores a
      // body field it does not know. A newer bridge must never cost an older backend its label.
      ...(retry ? { retry: { attempt: retry.attempt, maxAttempts: retry.maxAttempts } } : {}),
      ...(retry?.reason !== undefined ? { retryReason: retry.reason } : {}),
      ...(retry?.retryAt !== undefined ? { retryAt: retry.retryAt } : {}),
      ...(onlyIfRetrying ? { onlyIfRetrying: true } : {}),
      ...this.genTag(messageId),
    })
      .then(() => true)
      .catch(() => {
        // Losing the hint still never fails the turn — it is reported, not thrown.
        return false;
      });
  }

  async addWidgetPart(messageId: string, part: WidgetPart): Promise<boolean> {
    await this.flushDelta(messageId);
    const ack = await this.post<{ ok?: boolean; accepted?: boolean; reason?: string }>({
      op: "addPart",
      messageId,
      part,
      ...this.genTag(messageId),
    });
    // An older Convex answers `{ok:true}` with no verdict: it stored the part.
    return ack?.accepted !== false;
  }

  async addProvenancePart(
    messageId: string,
    part: import("./core/provenance.js").ProvenancePart,
  ): Promise<void> {
    await this.flushDelta(messageId);
    await this.post({
      op: "addPart",
      messageId,
      part,
      ...this.genTag(messageId),
    });
  }

  /** Basenames ALREADY attached to a message, per message id.
   *
   *  Two paths can deliver the same file to the same bubble: the turn's own
   *  media pipeline, and a delegated child's delivery attached to its anchor
   *  (session.ts). `addPart` INSERTS — it does not upsert — so without this the
   *  reader would see the same document twice. Keyed on the MESSAGE rather than
   *  on the run, deliberately: that is where the two paths meet, and deriving a
   *  child key from a runId here would add yet another reader of a grammar that
   *  already has too many. Recorded on SUCCESS only, so a failed transfer leaves
   *  a later re-delivery free to attach (the rule the turn's own dedup states). */
  private readonly attachedByMessage = new Map<string, Set<string>>();
  /** How many messages' attachment sets this process keeps (FIFO eviction). */
  private static readonly ATTACHED_CACHE_MAX = 500;

  async addMedia(
    messageId: string,
    media: {
      chatId: string;
      filename: string;
      path: string;
      mimeType?: string;
      // Delivery intent (see the normalizer's discovery tagging): explicit=false
      // (a path merely MENTIONED in tool prose) is freshness-gated below so an
      // agent reading old notes never re-attaches last week's files. Absent /
      // true / no turnStartMs -> no gate (fail open for legit deliveries).
      explicit?: boolean;
      /** OPERATOR REPAIR: ask Convex for the guarantees only the insert can
       *  hold atomically (settled target, one copy per file). The live delivery
       *  path never sets it — it writes into streaming messages by design. */
      repair?: boolean;
      turnStartMs?: number;
      /** The generation (ack runId) of the turn that STARTED this upload. Passed
       *  explicitly because a slow upload can outlive its own finalize: the lazily
       *  read tag is gone by then, the part goes out untagged, and Convex accepts it
       *  into whatever generation now owns the message — an announce's reply could
       *  inherit the previous turn's attachment (codex P2). */
      runId?: string | null;
      /** PROJECTION `on` only (codex phase 4 pass 22): the upload-start signal carries
       *  the message and this writer's own delivery window (UPLOAD_MARKER_WINDOW_MS), so
       *  a file job the transcript settled waits for the bytes instead of judging the
       *  job without them. Never set for a conversation that is not projected. */
      markUpload?: boolean;
    },
  ): Promise<boolean> {
    // NOT ON A REPAIR (codex P1). This set is this PROCESS's memory of what it
    // attached, and an operator repair is called precisely when the bubble does
    // not show what the process believes it delivered — a part whose stored bytes
    // are gone being the case that motivated it. Short-circuiting here answered
    // "attached" without uploading anything, so the repair reported success and
    // the bubble stayed empty. Convex holds the durable answer (`alreadyAttached`,
    // which ignores a part whose blob no longer resolves) and `addPart` re-checks
    // it in the same transaction as the write, so nothing is lost by asking.
    if (
      media.repair !== true &&
      this.attachedByMessage.get(messageId)?.has(media.filename) === true
    ) {
      // Already on this bubble — the other delivery path got there first.
      return true;
    }
    await this.flushDelta(messageId); // ordering: drain deltas before the part
    // DIAGNOSTIC (SOC2-safe): the normalizer surfaced a media ref, so addMedia was
    // called. This "received" trace is the load-bearing A/B discriminator — if it
    // is ABSENT for a file-gen turn, the gateway never surfaced the file (a
    // normalizer/frame gap), NOT a fetcher/mount problem.
    this.emitMediaTrace(messageId, media.chatId, "received");
    // Resolve the fetcher lazily so a hot mediaMode change (off ↔ shared-fs ↔
    // gateway-http) applied since boot takes effect on THIS attachment.
    const fetcher = this.getFetcher();
    if (!fetcher) {
      if (!this.warnedNoFetcher) {
        this.warnedNoFetcher = true;
        console.warn(
          "[media] no MediaFetcher configured -> outbound attachments are dropped",
        );
      }
      this.emitMediaTrace(messageId, media.chatId, "dropped", { reason: "no_fetcher" });
      return false;
    }
    // Best-effort: an attachment failure must NEVER abort the assistant turn —
    // the text + tool parts still land; only the attachment is skipped (logged).
    try {
      // The bridge STREAMS the raw bytes (no base64, no full buffer) directly to
      // a Convex upload URL — sidesteps the 20MB httpAction ceiling and the ~33%
      // base64 inflation. The server-side fs path stays inside the bridge.
      // Freshness bound for MENTION-ONLY paths: the source must have been
      // modified during (or just before) THIS turn. The grace absorbs clock skew
      // between the bridge and the gateway host / a file written moments before
      // the turn's first frame reached us.
      const rejectOlderThanMs =
        media.explicit === false && typeof media.turnStartMs === "number"
          ? media.turnStartMs - STALE_MENTION_GRACE_MS
          : null;
      const fetchStartMs = Date.now();
      const opened = await fetcher.open(media.path, { rejectOlderThanMs });
      const fetchMs = Date.now() - fetchStartMs;
      if (!opened.ok) {
        // The structural reason (not_found / too_large / path_escape / ...) — the
        // single most useful signal: each is a DIFFERENT fix. Already warned
        // locally by the fetcher (with the filename); the trace stays code-only.
        this.emitMediaTrace(messageId, media.chatId, "dropped", { reason: opened.reason });
        return false;
      }
      const mimeType = media.mimeType ?? opened.mimeType;
      const { uploadUrl } = await this.post<{ uploadUrl: string }>({
        op: "getUploadUrl",
        ...(media.markUpload === true
          ? { messageId, runId: media.runId ?? null, uploadWindowMs: UPLOAD_MARKER_WINDOW_MS }
          : {}),
      });
      // The getUploadUrl await is the window where the just-opened fs stream can
      // fail (file removed after the stat, EACCES). If it errored BEFORE we start
      // reading, the stream is settled and toWeb would yield 0 bytes cleanly -> a
      // silent EMPTY upload. Detect that here and DROP instead. (There is NO async
      // gap between this check and toWeb in streamToUploadUrl, and an fs error is
      // always async, so a post-check error can only fire mid-read, where toWeb
      // propagates it -> the catch below reports the drop.)
      if (opened.readError?.()) {
        this.emitMediaTrace(messageId, media.chatId, "dropped", { reason: "read_error" });
        return false;
      }
      const uploadStartMs = Date.now();
      const storageId = await this.streamToUploadUrl(
        uploadUrl,
        opened.stream,
        mimeType,
      );
      const uploadMs = Date.now() - uploadStartMs;
      const ack = await this.post<{
        ok?: boolean;
        accepted?: boolean;
        reason?: string;
      }>({
        op: "addMediaPart",
        // The CALLER's generation wins when it STATED one — including an explicit
        // `null`, which is a real generation for a turn opened without an ack runId
        // (the Hermes transports do exactly that). Honoring it is what makes a late
        // attach REJECTED when an announce has reopened the message, instead of
        // inheriting whatever generation now owns it (codex P2).
        //
        // Keyed on PRESENCE, not on the value: a caller that says nothing falls back
        // to the lazily read tag. Both media callers state it (turn-sink and the
        // outbound scan, threaded through the production wrapper in index.ts) — that
        // wiring is what makes honoring `null` safe, because a DROPPED parameter
        // silently defaulting to null would reject every part on a message that owns
        // a runId (codex P1, the hazard genTag's own note warns about).
        ...("runId" in media
          ? { runId: media.runId ?? null }
          : this.genTag(messageId)),
        messageId,
        storageId,
        filename: media.filename,
        mimeType,
        ...(media.repair === true ? { repair: true } : {}),
      });
      // The server can REFUSE a part whose generation no longer owns the message (an
      // announce reopened it while this upload ran). That is not an attachment: the
      // boolean says so, so the caller neither claims the filename as hosted nor
      // records a `stored` trace for a file that never landed (codex P2).
      // A 200 IS NOT A RESULT — the rule this lot applies to the bridge's OWN
      // answers, applied here to Convex's. The ingest returns `{ok:true}` on a
      // write and `{ok:true, accepted:false, reason}` on a refusal; anything else
      // (a divergent proxy answering `200 {}`) is NOT proof the mutation ran, and
      // reading it as success reported a file as attached to a bubble that has
      // none.
      if (ack?.ok !== true) {
        this.emitMediaTrace(messageId, media.chatId, "dropped", {
          reason: "unacknowledged",
          mimeBase: mimeBaseOf(mimeType),
        });
        return false;
      }
      if (ack.accepted === false) {
        // THE SERVER'S OWN REASON when it gives one. A refusal used to be traced
        // as a stale generation whatever it was, and on the repair path
        // `accepted:false` also means the target was deleted or has reopened —
        // so the trace that exists to explain the drop named the wrong cause.
        this.emitMediaTrace(messageId, media.chatId, "dropped", {
          reason:
            typeof ack.reason === "string" && ack.reason.length > 0
              ? ack.reason
              : "stale_generation",
          mimeBase: mimeBaseOf(mimeType),
        });
        return false;
      }
      // fetchMs (open/HTTP-fetch of the source) + uploadMs (stream to Convex
      // storage): the two durations that, summed, ARE the media-delivery cost —
      // the diagnostic that pins a "the text lagged behind the video" latency
      // report to fetch vs upload (report ms70hx1c… 2026-07-05). Bytes bucket
      // stays SOC2-safe (no exact size).
      this.emitMediaTrace(messageId, media.chatId, "stored", {
        bytesBucket: bytesBucket(opened.size),
        mimeBase: mimeBaseOf(mimeType),
        fetchMs,
        uploadMs,
      });
      // A REPAIR DOES NOT WRITE INTO THIS SET EITHER (codex P1). It is the LIVE
      // path's per-turn memory, and the live path must keep a late same-named
      // DIFFERENT file (convex/announceMerge.test.ts). Recording a repaired name
      // here made the next live delivery of a different document under that name
      // short-circuit to `true` without reading or uploading anything — the sink
      // then believed it hosted a file the reader never gets.
      if (media.repair === true) return true;
      const attached = this.attachedByMessage.get(messageId);
      if (attached === undefined) {
        // BOUNDED. This map used to grow one entry per message that ever carried
        // a file and was never cleared — a long-lived bridge is exactly where
        // that accumulates. Eviction is by insertion order and safe: the set
        // guards against a SECOND delivery path inside one turn, so an entry
        // stops mattering once the turn is far behind.
        if (this.attachedByMessage.size >= HttpConvexWriter.ATTACHED_CACHE_MAX) {
          const oldest = this.attachedByMessage.keys().next();
          if (!oldest.done) this.attachedByMessage.delete(oldest.value);
        }
        this.attachedByMessage.set(messageId, new Set([media.filename]));
      } else {
        attached.add(media.filename);
      }
      return true;
    } catch (err) {
      // Structural only (never the bytes/content). Filename hints at content, so
      // log just the failure class. A cap-exceeded error surfaces HERE (not from
      // open()) when the gateway omits Content-Length/size: report `too_large` so
      // the diagnostic points at the real fix (raise cap / shrink file), not at a
      // generic upload/storage failure.
      console.warn(
        `[media] attachment skipped: ${err instanceof Error ? err.message : String(err)}`,
      );
      this.emitMediaTrace(messageId, media.chatId, "dropped", {
        reason: causedByTooLarge(err) ? "too_large" : "upload_error",
      });
      return false;
    }
  }

  /**
   * The agent GENERATED media this turn (e.g. a codex `imageGeneration` item) but
   * delivered none — no `MEDIA:`/`mediaUrls`/outbound path, so there is nothing for
   * the bridge to fetch. Record a SOC2-safe `openclaw.media` dropped diagnostic
   * (reason `generated_no_delivery`, NO part, no content) so the #7 self-correction
   * loop can flag the agent's missing delivery directive.
   */
  async noteMediaUndelivered(messageId: string, chatId: string): Promise<void> {
    this.emitMediaTrace(messageId, chatId, "dropped", {
      reason: "generated_no_delivery",
    });
  }

  /**
   * FRAME-LOSS diagnostic. Same discipline as the media trace: fire-and-forget
   * OFF the per-message serialization chain (a direct doPost) so recording a
   * loss can never delay or fail the turn that suffered it, and errors are
   * swallowed. Counters only — the frames themselves never reach here, so there
   * is nothing to leak by construction.
   */
  async noteFrameGap(
    chatId: string,
    data: {
      source: string;
      expected: number | null;
      received: number | null;
      missing: number | null;
    },
  ): Promise<void> {
    await this.doPost({
      op: "frameGapTrace",
      chatId,
      source: data.source,
      ...(data.expected !== null ? { expected: data.expected } : {}),
      ...(data.received !== null ? { received: data.received } : {}),
      ...(data.missing !== null ? { missing: data.missing } : {}),
    }).catch((e) =>
      console.error(
        "[frame-gap] trace skipped (non-fatal):",
        errForLog(e),
      ),
    );
  }

  /** Off the per-message chain: the bubble it names is already written (a live turn's
   *  open bubble, or a settled run's), and a marker must not delay the turn's own ops. */
  async noteModelFallback(
    chatId: string,
    data: {
      runId: string;
      messageId: string | null;
      sessionKey: string | null;
      state: "active" | "cleared";
      model: string;
      selected?: string;
    },
  ): Promise<string | null> {
    const ack = await this.doPostWithRetry<{ messageId?: string | null }>({
      op: "modelFallback",
      chatId,
      runId: data.runId,
      ...(data.messageId !== null ? { messageId: data.messageId } : {}),
      ...(data.sessionKey !== null ? { sessionKey: data.sessionKey } : {}),
      state: data.state,
      model: data.model,
      ...(data.selected !== undefined ? { selected: data.selected } : {}),
    });
    return typeof ack?.messageId === "string" ? ack.messageId : null;
  }

  /** Same contract as `noteModelFallback`. */
  async noteGatewayNotice(
    chatId: string,
    data: { runId: string; messageId: string | null; sessionKey: string | null; text: string },
  ): Promise<string | null> {
    const ack = await this.doPostWithRetry<{ messageId?: string | null }>({
      op: "gatewayNotice",
      chatId,
      runId: data.runId,
      ...(data.messageId !== null ? { messageId: data.messageId } : {}),
      ...(data.sessionKey !== null ? { sessionKey: data.sessionKey } : {}),
      text: data.text,
    });
    return typeof ack?.messageId === "string" ? ack.messageId : null;
  }

  /** Same contract as `noteFrameGap`: off the per-message chain, errors swallowed. */
  async noteGatewaySeqReport(
    chatId: string,
    data: {
      expected: number | null;
      received: number | null;
      runId: string | null;
    },
    messageId?: string | null,
  ): Promise<void> {
    await this.doPost({
      op: "gatewaySeqReportTrace",
      chatId,
      ...(messageId ? { messageId } : {}),
      ...(data.runId !== null ? { runId: data.runId } : {}),
      ...(data.expected !== null ? { expected: data.expected } : {}),
      ...(data.received !== null ? { received: data.received } : {}),
    }).catch((e) =>
      console.error(
        "[gateway-seq] trace skipped (non-fatal):",
        errForLog(e),
      ),
    );
  }

  /**
   * Fire-and-forget SOC2-safe media diagnostic. Sent OFF the serialization chain
   * (a direct doPost, NOT this.post) so a slow/stuck observability mutation can
   * NEVER delay the turn's real ops (getUploadUrl/addMediaPart/finalize) — a
   * diagnostic must never block the flow (Codex P2). It records an independent
   * `openclaw.media` trace (own timestamp, no part, no ordering-sensitive state),
   * so racing the chain is harmless. Errors are swallowed; carries only structural
   * codes/buckets: no filename, no path, no bytes.
   */
  private emitMediaTrace(
    messageId: string,
    chatId: string,
    phase: "received" | "stored" | "dropped",
    extra?: {
      reason?: string;
      bytesBucket?: string;
      mimeBase?: string;
      fetchMs?: number;
      uploadMs?: number;
    },
  ): void {
    void this.doPost({ op: "mediaTrace", messageId, chatId, phase, ...extra }).catch(
      () => {
        // best-effort: never surface as an unhandled rejection.
      },
    );
  }

  /** See ConvexWriter.emitRehydrateTrace. Message-less (keyed chatId:outboxId), so it
   *  rides doPost directly (off the per-message chain), fire-and-forget. */
  emitRehydrateTrace(args: RehydrateTraceArgs): void {
    void this.doPost({ op: "rehydrateTrace", ...args }).catch(() => {
      // best-effort: a trace write must never surface as an unhandled rejection.
    });
  }

  /**
   * POST a raw byte stream to a Convex upload URL and return the storageId. The
   * URL is pre-signed (generateUploadUrl) so no auth header is sent; the body is
   * the file's web ReadableStream with `duplex: "half"` (required by undici for
   * a streaming request body), so bytes flow disk -> network without buffering.
   */
  private async streamToUploadUrl(
    uploadUrl: string,
    stream: Readable,
    mimeType: string,
  ): Promise<string> {
    // BOUNDED: a streaming upload that never completes used to hold the whole turn
    // — the finalize waits on the media chain, so a complete reply sat in
    // "Generating…" until the 12-minute watchdog. The reply must not depend on a
    // hung transfer; past this deadline the attachment is the thing that fails.
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), UPLOAD_TIMEOUT_MS);
    if (typeof timer.unref === "function") timer.unref();
    try {
      const response = await this.fetchImpl(uploadUrl, {
        method: "POST",
        headers: { "Content-Type": uploadContentType(mimeType) },
        body: Readable.toWeb(stream) as ReadableStream,
        // `duplex` is not in the DOM RequestInit type but is required by undici
        // for a streaming body; cast keeps the rest of the init type-checked.
        duplex: "half",
        signal: controller.signal,
      } as RequestInit & { duplex: "half" });
      // The deadline stays ARMED through the response body (codex P2): a storage
      // endpoint can send headers and then stall on the body — including the JSON
      // that carries the storageId. Clearing the timer at the headers would leave
      // that read unbounded, and the media chain pending behind it.
      if (!response.ok) {
        const detail = await response.text().catch(() => "");
        throw new Error(
          `upload POST -> HTTP ${response.status}${detail ? `: ${detail}` : ""}`,
        );
      }
      const body = (await response.json()) as { storageId?: string };
      if (!body.storageId) {
        throw new Error("upload POST returned no storageId");
      }
      return body.storageId;
    } catch (err) {
      if (controller.signal.aborted) {
        throw new Error(`upload POST timed out after ${UPLOAD_TIMEOUT_MS}ms`);
      }
      throw err;
    } finally {
      clearTimeout(timer);
    }
  }

  async finalize(
    messageId: string,
    status: FinalizeStatus,
    text: string,
    error: string | null,
    errorKind: string | null = null,
    opts?: {
      discardStreamText?: boolean;
      gatewayPreempted?: boolean;
      /** The provider session id this turn was watching — a STRING so that a hop
       *  dropping it fails CLOSED (no clear) rather than clearing a binding that may
       *  no longer be ours. */
      clearProviderSession?: string;
      recoverableSession?: boolean;
      /** WHY this turn closed. Rides the finalize so the verdict is stored WITH the
       *  turn: it used to ride the pressure trace alone, which expires while the
       *  message it explains does not — and which fires conditionally, so an
       *  ordinary terminal was computed and written nowhere. */
      finalizeCause?: string | null;
      /** Projection `on` (phase 3): nothing visible ⇒ no bubble (stream.finalize). */
      dropIfEmpty?: boolean;
    } & FinalTextOpts,
  ): Promise<void> {
    try {
      await this.flushDelta(messageId); // never strand buffered deltas behind final
      const postStart = Date.now();
      await this.post({
        op: "finalize",
        messageId,
        status,
        ...(opts?.tail === true && opts.keepText === true ? {} : { text }),
        error,
        errorKind,
        ...(opts?.discardStreamText === true ? { discardStreamText: true } : {}),
        ...(opts?.gatewayPreempted === true ? { gatewayPreempted: true } : {}),
        ...(opts?.recoverableSession === true ? { recoverableSession: true } : {}),
        ...(typeof opts?.clearProviderSession === "string" &&
        opts.clearProviderSession !== ""
          ? { clearProviderSession: opts.clearProviderSession }
          : {}),
        ...(typeof opts?.finalizeCause === "string" && opts.finalizeCause !== ""
          ? { finalizeCause: opts.finalizeCause }
          : {}),
        ...(opts?.dropIfEmpty === true ? { dropIfEmpty: true } : {}),
        ...this.tailOf(messageId, opts),
        ...(opts?.tail === true && opts.retired === true
          ? { retired: true as const, complete: opts.complete ?? "" }
          : {}),
        ...(opts?.tail === true && opts.rows !== undefined ? { rows: opts.rows } : {}),
        ...this.genTag(messageId),
      });
      // The finalize is the LAST write (it stamps the message's updatedAt) — its
      // wall-clock here vs the gateway's turn end is the end-to-end lag readout.
      console.log(
        `[stream] finalize msg=${messageId} status=${status} bytes=${text.length} postMs=${Date.now() - postStart}`,
      );
    } finally {
      // The message is terminal: drop its chain + buffers so the maps never grow
      // without bound across the process lifetime (one entry per message ever).
      // MUST cover the flush too: if the FINAL flushDelta (or the finalize post)
      // throws/times out under Convex backpressure, a `finally` that began AFTER the
      // flush would leak this message's chain + delta buffer forever and strand it
      // in `streaming` — defeating the very memory bound this cleanup exists for.
      this.forgetMessage(messageId);
    }
  }

  async getRehydrationContext(
    chatId: string,
    excludeMessageId?: string | null,
    opts: RehydrationRequest = {},
  ): Promise<{
    history: string | null;
    turnCount: number;
    summaryUsed?: boolean;
    summaryChars?: number;
    /** With `sinceLastReplyOf`: whether that agent's last reply was found (false =
     *  the whole history came back instead). */
    sinceFound?: boolean;
  }> {
    return this.post<{
      history: string | null;
      turnCount: number;
      summaryUsed?: boolean;
      summaryChars?: number;
      sinceFound?: boolean;
    }>({
      op: "getRehydrationContext",
      chatId,
      excludeMessageId: excludeMessageId ?? null,
      ...(opts.forAgent ? { forAgent: opts.forAgent } : {}),
      ...(opts.sinceLastReplyOf ? { sinceLastReplyOf: opts.sinceLastReplyOf } : {}),
      ...(opts.maxChars !== undefined ? { maxChars: opts.maxChars } : {}),
    });
  }

  async bindProviderChat(
    chatId: string,
    providerChatId: string,
    resetCount?: number,
  ): Promise<void> {
    // Best-effort: losing it only costs a fresh Hermes session next turn (a
    // benign continuity miss), never the turn itself. `resetCount` = the
    // reset epoch the turn started under — Convex refuses a bind that raced
    // a /reset (bindProviderChat mutation).
    await this.doPost({
      op: "bindProviderChat",
      chatId,
      providerChatId,
      ...(resetCount !== undefined ? { resetCount } : {}),
    }).catch(
      (e) =>
        console.error(
          "[convex-writer] bindProviderChat failed:",
          errForLog(e),
        ),
    );
  }

  async heartbeat(messageId: string): Promise<void> {
    await this.doPost({ op: "heartbeat", messageId }).catch(() => {
      // Best-effort liveness: a missed beat only risks the 12-min watchdog,
      // never the turn.
    });
  }

  async splitSegment(
    messageId: string,
    afterMessageId: string | null,
    text?: string,
    opts?: LiveTextOpts,
  ): Promise<string | null> {
    if (text === undefined) {
      // Everything streamed so far belongs to the segment that settles.
      await this.flushDelta(messageId);
    } else {
      // The cut carries the segment's whole text and settles it with that, so a stream
      // write that failed — or committed with its answer lost — is superseded rather
      // than replayed onto it (codex pass 5). Its ordering still holds: the flush goes
      // first on this message's chain, and its failure no longer blocks the cut.
      await this.flushDelta(messageId).catch(() => undefined);
      this.pendingDelta.delete(messageId);
    }
    const run = this.runByMessage.get(messageId);
    const tail = this.tailOf(messageId, opts);
    const ack = await this.post<{ messageId: string | null }>({
      op: "splitSegment",
      messageId,
      afterMessageId,
      ...(text === undefined ? {} : { text }),
      ...tail,
    });
    this.forgetMessage(messageId);
    if (ack.messageId !== null && run !== undefined) this.runByMessage.set(ack.messageId, run);
    if (ack.messageId !== null && tail.tail === true) {
      // The new segment's live text is written whole first: this writer never wrote it.
      this.tailMessages.add(ack.messageId);
      this.pendingResync.add(ack.messageId);
    }
    return ack.messageId;
  }

  async appendLateFinal(args: {
    chatId: string;
    runId: string;
    messageId: string | null;
    text: string;
    sessionKey: string | null;
    writeKey?: string | null;
  }): Promise<string | null> {
    const { writeKey, ...write } = args;
    if (typeof writeKey === "string" && writeKey !== "") {
      try {
        // NAMED, so it can be asked again (IDEMPOTENT_OPS): Convex answers a repeat with
        // the bubble the first one opened.
        const ack = await this.post<{ messageId: string | null }>({ op: "appendLateFinalKeyed", ...write, writeKey });
        return ack.messageId ?? null;
      } catch (err) {
        // A Convex from before the keyed op refuses it WHOLE (unknown op: nothing was
        // written). The write is then asked the old way — once, since that Convex opens a
        // bubble at every call that names none.
        if (!(err instanceof ConvexIngestError) || err.status !== 400 || !/unknown op/.test(err.message)) throw err;
      }
    }
    try {
      const ack = await this.post<{ messageId: string | null }>({ op: "appendLateFinal", ...write });
      return ack.messageId ?? null;
    } catch (err) {
      throw markAskedOnce(err);
    }
  }

  async completeSettledText(args: {
    messageId: string;
    runId: string;
    text: string;
    tail?: true;
    rows?: RowsMark;
  }): Promise<boolean> {
    const ack = await this.post<{ applied?: boolean }>({ op: "completeSettledText", ...args });
    return ack.applied === true;
  }

  async updateRunId(messageId: string, runId: string): Promise<void> {
    // Best-effort: a missed stamp only weakens abort targeting (falls back to
    // best-effort), never the turn itself. The LOCAL run map advances only
    // AFTER the server acknowledged — if this POST fails, the server-side
    // generation still holds the old value and tagging subsequent writes with
    // the new run id would get them all rejected by the generation guard.
    await this.doPost({ op: "updateRunId", messageId, runId }).then(
      () => {
        this.runByMessage.set(messageId, runId);
      },
      (e) => {
        // A lost ACK proves NOTHING about the server state (the mutation may
        // have applied): stop tagging this message's writes entirely — an
        // untagged write bypasses the generation guard, so the turn keeps
        // flowing whichever side of the update the server landed on.
        this.runByMessage.delete(messageId);
        console.error(
          "[convex-writer] updateRunId failed (generation tagging disabled for this message):",
          errForLog(e),
        );
      },
    );
  }

  async recoverLostReply(
    chatId: string,
    messageId: string,
    session: string,
    text: string,
  ): Promise<void> {
    await this.doPost({ op: "recoverLostReply", chatId, messageId, session, text });
  }

  async clearProviderChat(chatId: string): Promise<void> {
    // UNLIKE bindProviderChat (best-effort — a lost bind only costs a fresh
    // session), a lost CLEAR leaves the OLD Hermes session persisted → the
    // reset/regenerate would resume stale context. So PROPAGATE: /reset must
    // 502 rather than report success without clearing (codex P2).
    await this.doPost({ op: "clearProviderChat", chatId });
  }

  async reportSessionMeta(chatId: string, meta: SessionMetaReport): Promise<void> {
    // OFF the serialization chain ON PURPOSE. This chat-level meta (header chips +
    // context meter) is independent of the per-MESSAGE delta/part/finalize
    // ORDERING the chain guarantees, so it doesn't need the chain — and putting it
    // ON the chain makes a slow/hung meta POST block the turn's CRITICAL writes
    // that share it (getRehydrationContext + startAssistant), defeating the
    // "fire-and-forget at the call site" contract. doPost runs it concurrently;
    // both call sites already handle the rejection (performSend voids+catches,
    // performPatch awaits in try/catch). Two near-concurrent describes may land
    // last-write-wins — acceptable for a meta snapshot.
    await this.doPost({
      op: "setSessionMeta",
      chatId,
      meta: { ...meta, observedAt: meta.observedAt ?? Date.now() },
    });
  }

  async reportSessionRoster(chatId: string, roster: SessionRosterReport): Promise<void> {
    // Off the chain for the same reason as the meta above. Deliberately NOT stamped
    // with `observedAt`: an unstamped meta neither carries nor is judged by the
    // describe-sourced groups, so only the roster (under `rosterObservedAt`) moves.
    await this.doPost({
      op: "setSessionMeta",
      chatId,
      meta: { availableModels: roster.models, availableModelsOwner: roster.owner, rosterObservedAt: roster.observedAt },
    });
  }

  async reportSessionActiveTokens(
    chatId: string,
    activeTokens: number,
    observedAt?: number,
  ): Promise<void> {
    await this.doPost({
      op: "setSessionActiveTokens",
      chatId,
      activeTokens,
      observedAt,
    });
  }

  upsertSubAgent(record: SubAgentRecord): Promise<void> {
    // OFF the per-message serialization chain ON PURPOSE: a sub-agent observation
    // is keyed by childSessionKey and outlives the parent turn -- there is no
    // message to key on, and putting it on a chain would block the turn's critical
    // ordered writes. The CALL SITE (Session.consume) fires it best-effort (void +
    // catch) so a slow/failed observation write never delays or wedges the consume
    // loop.
    //
    // ONE REQUEST IN FLIGHT PER CHILD. Every write of a child reads and patches the
    // SAME Convex document, so two of them in flight always conflict: a child running
    // tools in parallel emits one record per tool frame within a millisecond, and
    // fired together they made each other lose every optimistic-concurrency retry
    // (HTTP 500 occ_conflict, in bursts).
    //
    // The records that arrive during a request wait IN ORDER and leave together as
    // one batch, which Convex applies record by record with the single write's own
    // logic, in one transaction. Nothing is merged here: what two records amount to
    // depends on the row's stored state, which only the mutation reads. So a terminal,
    // or the registration the frame path awaits, waits for the request in flight and
    // is carried by the next one — as long as no more than SUBAGENT_BATCH_MAX_RECORDS
    // records arrived during that request; beyond, the rest follows in further
    // requests, still one at a time and in order.
    // Children do not wait for one another. Each caller's promise settles with the
    // request that carried its record.
    const key = record.childSessionKey;
    return new Promise<void>((resolve, reject) => {
      const entry: QueuedSubAgentWrite = { record, resolve, reject };
      const waiting = this.subAgentLanes.get(key);
      if (waiting !== undefined) {
        waiting.push(entry);
        return;
      }
      this.subAgentLanes.set(key, []);
      // Nothing in flight for this child: sent at once.
      this.sendSubAgentRecords(key, [entry]);
    });
  }

  /** Send `entries` (one child, one chat, in order) as ONE request, then the next. */
  private sendSubAgentRecords(key: string, entries: QueuedSubAgentWrite[]): void {
    // Whatever the outcome (doPost always settles): what waits goes next, or the
    // child's entry is removed — before the callers are answered, so none of them
    // observes a write of its child still held here.
    const next = (unwritten: QueuedSubAgentWrite[]): void => {
      const waiting = this.subAgentLanes.get(key) ?? [];
      // Records the request did not write keep their place ahead of later ones.
      if (unwritten.length > 0) waiting.unshift(...unwritten);
      if (waiting.length === 0) {
        this.subAgentLanes.delete(key);
        if (this.subAgentLanes.size === 0) {
          for (const done of this.subAgentIdleWaiters.splice(0)) done();
        }
        return;
      }
      this.subAgentLanes.set(key, waiting);
      // One batch names one chat: records of another (never produced for one child,
      // but not this function's to assume) leave in a request of their own.
      const chatId = waiting[0]!.record.chatId;
      let take = 1;
      // A record Convex left unwritten was stopped by a row that runs its terminal
      // effects on every write: each such record ends its transaction, so sending the
      // tail again as a batch would only re-send it once per record.
      if (!this.subAgentBatchUnsupported && waiting[0]!.alone !== true) {
        while (
          take < waiting.length &&
          take < SUBAGENT_BATCH_MAX_RECORDS &&
          waiting[take]!.record.chatId === chatId
        ) {
          take++;
        }
      }
      this.sendSubAgentRecords(key, waiting.splice(0, take));
    };
    void this.postSubAgentRecords(entries.map((e) => e.record)).then(
      (applied) => {
        const unwritten = entries.slice(applied);
        for (const e of unwritten) e.alone = true;
        next(unwritten);
        for (const e of entries.slice(0, applied)) e.resolve();
      },
      (err: unknown) => {
        // An older Convex refuses the batch op WHOLE (unknown op: nothing was written):
        // the same records go again, one at a time, and so does everything after them.
        if (
          entries.length > 1 &&
          err instanceof ConvexIngestError &&
          err.status === 400 &&
          /unknown op/.test(err.message)
        ) {
          this.subAgentBatchUnsupported = true;
          next(entries);
          return;
        }
        // The request failed: its records are its callers' failure; what waits is untouched.
        next([]);
        for (const e of entries) e.reject(err);
      },
    );
  }

  /** One request for `records`; resolves with how many of them Convex wrote, from the
   *  first. One record is the single op (every Convex knows it). */
  private async postSubAgentRecords(records: SubAgentRecord[]): Promise<number> {
    const first = records[0]!;
    if (records.length === 1) {
      await this.doPost({
        op: "upsertSubAgent",
        chatId: first.chatId,
        instanceName: this.instanceName ?? undefined,
        childSessionKey: first.childSessionKey,
        ...subAgentRecordFields(first),
      });
      return 1;
    }
    const res = await this.doPost<{ applied?: unknown }>({
      op: "upsertSubAgentBatch",
      chatId: first.chatId,
      childSessionKey: first.childSessionKey,
      records: records.map(subAgentRecordFields),
    });
    // Convex stops a batch after the first record that ran the terminal effects and
    // says how many it wrote. A count that is missing, zero or out of range says nothing
    // about what was written: the request FAILED for its callers, like a write that timed
    // out — never an acknowledgement, and nothing is sent again on a guess.
    const applied = res?.applied;
    if (typeof applied !== "number" || !Number.isInteger(applied) || applied < 1 || applied > records.length) {
      throw new ConvexIngestError(
        "upsertSubAgentBatch",
        200,
        "Convex ingest upsertSubAgentBatch -> HTTP 200 without a usable applied count",
      );
    }
    return applied;
  }

  /** Test/diagnostic seam: the children with a sub-agent row write in flight or waiting. */
  get pendingSubAgentChildren(): number {
    return this.subAgentLanes.size;
  }

  /**
   * Resolves once no sub-agent row write is in flight or waiting. For the process
   * shutdown: a record still waiting behind a write has not left yet, and a terminal
   * dropped there leaves its row `running`. The caller bounds the wait.
   */
  drainSubAgentWrites(): Promise<void> {
    if (this.subAgentLanes.size === 0) return Promise.resolve();
    return new Promise<void>((resolve) => {
      this.subAgentIdleWaiters.push(resolve);
    });
  }

  async applySubAgentRowStatus(
    record: SubAgentRowStatusRecord,
  ): Promise<SubAgentRowStatusResult> {
    // Off the per-message chain, like upsertSubAgent, and NOT retried here: the caller
    // (ChildRowStatus) reads again on the next trigger, plus one deferred retry.
    return await this.doPost<SubAgentRowStatusResult>({
      op: "applySubAgentRowStatus",
      chatId: record.chatId,
      childSessionKey: record.childSessionKey,
      ...(record.status !== undefined ? { status: record.status } : {}),
      ...(record.hasActiveRun !== undefined ? { hasActiveRun: record.hasActiveRun } : {}),
      ...(record.runId !== undefined ? { runId: record.runId } : {}),
      ...(record.snapshotAt !== undefined ? { snapshotAt: record.snapshotAt } : {}),
      ...(record.parentKey !== undefined ? { parentKey: record.parentKey } : {}),
      ...(record.absent === true ? { absent: true as const } : {}),
    });
  }

  async missingSubAgentRows(
    chatId: string,
    parentKey: string,
    presentKeys: string[],
  ): Promise<string[]> {
    const res = await this.doPost<{ keys?: unknown }>({
      op: "missingSubAgentRows",
      chatId,
      parentKey,
      presentKeys,
    });
    return Array.isArray(res?.keys) ? res.keys.filter((k): k is string => typeof k === "string") : [];
  }

  async upsertSubAgentToolPart(record: SubAgentToolPartRecord): Promise<void> {
    // Same contract as upsertSubAgent: independent of the per-message chain, fired
    // best-effort by the call site. One small tool's payload per write (no array
    // re-push), upserted by (childSessionKey, toolCallId) on the Convex side.
    await this.doPost({
      op: "upsertSubAgentToolPart",
      chatId: record.chatId,
      childSessionKey: record.childSessionKey,
      toolCallId: record.toolCallId,
      name: record.name,
      status: record.status,
      argsText: record.argsText,
      resultText: record.resultText,
    });
  }

  async recordInteractionReply(reply: SubAgentInteractionReply): Promise<void> {
    await this.doPost({
      op: "recordSubAgentInteractionReply",
      interactionId: reply.interactionId,
      status: reply.status,
      replyText: reply.replyText,
      errorMessage: reply.errorMessage,
      ...(reply.widgetOmitted === true ? { widgetOmitted: true } : {}),
      ...(reply.provisional === true ? { provisional: true } : {}),
    });
  }

  async upsertAgentRequest(record: AgentRequestRecord): Promise<{ recorded: boolean }> {
    const res = await this.doPostWithRetry<{ id?: unknown } | null>({
      op: "upsertAgentRequest",
      ...record,
    });
    return { recorded: typeof res?.id === "string" && res.id !== "" };
  }

  async settleAgentRequest(settle: AgentRequestSettle): Promise<{ outcome: AgentRequestSettleOutcome }> {
    const res = await this.doPostWithRetry<{ settled?: unknown; outcome?: unknown } | null>({
      op: "settleAgentRequest",
      ...settle,
    });
    const outcome = res?.outcome;
    if (outcome === "settled" || outcome === "kept" || outcome === "none") return { outcome };
    // A Convex that predates the outcome says `settled` only.
    return { outcome: res?.settled === true ? "settled" : "none" };
  }

  async agentRequestGatewayFailed(
    failure: AgentRequestGatewayFailure,
  ): Promise<{ outcome: AgentRequestGatewayFailureOutcome }> {
    const res = await this.doPostWithRetry<{ outcome?: unknown } | null>({
      op: "agentRequestGatewayFailed",
      ...failure,
    });
    return { outcome: res?.outcome === "marked" ? "marked" : "none" };
  }

  async applyTranscript(
    report: TranscriptApplyReport,
  ): Promise<{ ok?: boolean; reason?: string; settledRuns?: unknown; filesToCopy?: unknown }> {
    // OFF the per-message chain, like the session meta: a transcript read is keyed by
    // session, not message, and a slow one must never delay a turn's ordered writes.
    const res = await this.doPost<{
      ok?: boolean;
      reason?: string;
      settledRuns?: unknown;
      filesToCopy?: unknown;
    } | null>({
      op: "applyTranscript",
      ...report,
    });
    return res ?? {};
  }

  // PROJECTION `on` (final design step 2): a transcript file's copy. OFF the per-message
  // chain like the reads: a copy belongs to a transcript row, not to a bubble's ordered
  // writes, and a slow one never delays a turn.
  async transcriptFileUpload(stream: Readable, mimeType: string): Promise<string> {
    const { uploadUrl } = await this.doPost<{ uploadUrl: string }>({ op: "getUploadUrl" });
    return this.streamToUploadUrl(uploadUrl, stream, mimeType);
  }

  async transcriptFileCopied(report: TranscriptFileCopiedReport): Promise<TranscriptFileAnswer> {
    return (await this.doPost<TranscriptFileAnswer | null>({ op: "transcriptFileCopied", ...report })) ?? {};
  }

  async transcriptFileFailed(report: TranscriptFileFailedReport): Promise<TranscriptFileAnswer> {
    return (await this.doPost<TranscriptFileAnswer | null>({ op: "transcriptFileFailed", ...report })) ?? {};
  }
}
