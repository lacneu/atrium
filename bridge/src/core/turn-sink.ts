// TurnSink — the provider-AGNOSTIC half of the old RunManager: it consumes the
// normalized event stream and translates it into ordered ConvexWriter calls. It
// owns NO normalizer and imports NO vendor code, so both the OpenClaw driver and
// (later) Hermes feed the same sink. This is the "core/run-manager.ts sink" of
// docs/BRIDGE_ARCHITECTURE.md §2.1/§2.6.
//
// Event -> writer mapping (see convex/stream.ts + the normalized event shapes):
//   beginTurn(ackRunId)      -> startAssistant(chatId, ackRunId)  [once, returns messageId]
//   message.delta {text}     -> appendDelta(messageId, text)
//   message.snapshot {text}  -> setSnapshot(messageId, text)
//   tool.status {name,phase} -> addToolPart(kind:tool)
//   media {items[]}          -> addMedia per item (writer stores bytes)
//   message.final {text,error?} + paired run.status {status} -> finalize(...)
//   intermediate run.status (working/running/compacting) -> dropped (no schema fit)
//
// finalize semantics (load-bearing): the normalizer emits the PAIR
// [message.final{text,error?}, run.status{status}]. message.final alone cannot
// distinguish complete vs aborted (aborted carries no error), so we BUFFER the
// final text/error from message.final and emit writer.finalize() only when the
// paired terminal run.status arrives (final->complete, error->error,
// aborted->aborted). Every other run.status is intermediate and dropped.

import type { SessionFillSource } from "./context-budget.js";
import {
  EVENT_GATEWAY_SEQ_REPORT,
  EVENT_REASONING,
  EVENT_WIDGET,
  readTurnRetry,
  type NormalizedEvent,
} from "./events.js";
import { ConvexIngestError, type ConvexWriter, type FinalizeStatus, type RowsMark, type ToolPart } from "../convex-writer.js";
import { announcedChildKey } from "../providers/openclaw/run-families.js";
import { cronPartFromTool } from "./cron-part.js";
import {
  redactPrivateToolArgs,
  yieldHandedOff,
} from "./private-tool-args.js";
import { planPartFromTool } from "./plan-part.js";
import {
  withPressureTelemetry,
  type PresendDescribeOutcome,
} from "./pressure-telemetry.js";
import {
  asyncTaskStartFromTool,
  isDeliveryRunId,
  taskChildKey,
  taskDeliveryRunFromRunId,
} from "./async-task.js";
import {
  MAX_PROVENANCE_PARTS_PER_TURN,
  type ProvenancePart,
} from "./provenance.js";
import { errForLog } from "./log-safe-error.js";
import { asSnapshotSource } from "./snapshot-source.js";

/** The `widget` event's payload as the sink reads it (structurally). */
interface WidgetDescriptorEvent {
  viewId?: unknown;
  title?: unknown;
  preferredHeight?: unknown;
}

// Bound on events buffered before a deferred open. Tiny in practice: the first
// tool/media/meaningful-text event OPENS the message, so only provenance +
// non-meaningful deltas ever accumulate here.
const MAX_DEFERRED_EVENTS = 500;

// A turn that finalized COMPLETE but delivered NOTHING the user can act on (no
// reply text, no attached media) despite the agent having WORKED (tool calls or
// an attempted MEDIA: delivery) — a silent blank bubble. It is surfaced as an
// actionable error instead. Covers BOTH observed causes: a recv-timeout that
// cut a still-working/stuck turn, and an agent that "delivered" via a file whose
// MEDIA: was dropped (not_found) downstream (report ms7b5j… 2026-07-05).
const EMPTY_RESPONSE_CODE = "empty_response";
// Silence-driven finalize causes (vs a real gateway terminal): these warrant a
// gateway_pressure trace even when the turn had no pre-send describe.
const AUTO_CLOSE_CAUSES = new Set([
  "recv_timeout",
  "empty_final_timeout",
  "lifecycle_end_timeout",
  "compaction_timeout",
  "private_ack_grace",
  // The silence-recovery settle (gateway never answered within the recovery
  // budget) — same diagnostic family as the timeouts above.
  "response_timeout",
  // The gateway's DEFERRED terminal never became a real one (G-20). Same
  // diagnostic family, and without it the named timeout this lot introduces was
  // computed and never persisted (codex P2).
  "lifecycle_finishing_timeout",
  // Nobody answered a command approval within its budget (G-21).
  "approval_timeout",
]);
const EMPTY_RESPONSE_TEXT =
  "The agent finished without a usable response (no text, and any file delivery failed).";
// ZERO-WORK clean close (silent NO_REPLY on a top-level turn / end-of-run
// grace with nothing at all): distinct from EMPTY_RESPONSE_CODE because ONLY
// this class is auto-retryable — a worked-but-undelivered turn (e.g. a billed
// native media generation whose delivery dropped) must surface its failure,
// never silently re-run (codex P1).
// The turn's visible reply was sent through a message-tool call whose arguments
// the bridge could not parse, and the transcript recovery produced nothing: the
// answer was produced somewhere we cannot see. Distinct from EMPTY_RESPONSE_CODE
// because the cause is KNOWN and actionable (a protocol/shape gap on our side),
// and never auto-retryable — the agent did the work.
const MSGTOOL_UNREADABLE_CODE = "msgtool_args_unreadable";
const MSGTOOL_UNREADABLE_TEXT =
  "The agent sent its reply through a message tool whose arguments could not be read.";
const SILENT_RESPONSE_CODE = "empty_response_silent";
const SILENT_RESPONSE_TEXT =
  "The agent ended the turn without producing any response.";
// LAST RESORT for a turn that finalizes ERROR while nothing named a cause: no
// gateway `errorKind`, no text the classifier recognizes. Measured in prod
// 2026-09-08: an `announce:requester-settle:` turn persisted `errorCode: null`,
// so the per-cause anomaly plane — which keys on the code — had nothing to file
// it under and it fell into the generic "N stream errors over 15m" bucket, the
// count-not-a-cause channel that `CAUSE_ANOMALY_KINDS` exists to replace. The
// zero-content naming block below cannot reach it: it is gated on
// `status === "complete"` AND exempts delivery runs, which is what an announce
// run is.
//
// DELIBERATELY NOT `gateway_error`, which the stats plane already used as its
// own fallback: that code means the GATEWAY said it failed. Filing an
// unexplained terminal under it would merge a real class with "nobody said
// anything", and destroy the distinction on the day we finally have data to
// read. Never retryable — nothing here proves the turn did no work.
const UNCLASSIFIED_ERROR_CODE = "unclassified_error";

const TERMINAL_STATUS: Record<string, FinalizeStatus> = {
  final: "complete",
  complete: "complete",
  error: "error",
  aborted: "aborted",
};

interface MediaItem {
  filename: string;
  path: string;
  /** Delivery intent from discovery: MEDIA: directive / structured field = true;
   *  a path merely embedded in prose = false (freshness-gated at fetch). Absent
   *  on a pre-tag event -> treated as explicit (no gate; fail open). */
  explicit?: boolean;
}

/**
 * Deterministic outbound-media hook (see core/outbound-scan). Called at finalize
 * with the turn-start time + the set of basenames already hosted via MEDIA: this
 * turn; it hosts any other file the agent dropped in the outbound dir. Optional —
 * absent in tests / when outbound media is off.
 */
export type OutboundScan = (
  messageId: string,
  chatId: string,
  sinceMs: number,
  hosted: Set<string>,
  /** TRUE when the turn's own artifacts name this file — the scan's
   *  cross-conversation containment gate (see outbound-scan.ts). */
  correlated: (name: string) => boolean,
  /** The generation (ack runId) of the turn asking for the scan. A rescue upload
   *  can outlive the finalize, and an announce may reopen the same message
   *  meanwhile: stamped explicitly, the late part is rejected by the generation
   *  guard instead of landing in the announce's reply (codex P2). */
  runId: string | null,
  /** PROJECTION `on` only: each rescue upload announces itself to Convex (`markUpload`),
   *  so a file job the transcript settled waits for it (codex phase 4 pass 23). */
  markUpload?: boolean,
) => Promise<{ candidates: string[]; host: () => Promise<void> }>;

/** A well-formed `tool.output_risk` verdict, bounded before it reaches storage.
 *
 *  Content-free by construction upstream — a finding is a pattern identifier, never the
 *  matched text — but the list is still gateway-supplied, so its SIZE is bounded here and
 *  each entry is length-capped. A verdict is a label, not a payload. */
function isRiskVerdict(
  v: unknown,
): v is { level: string; findings: string[]; redacted: boolean } {
  if (typeof v !== "object" || v === null) return false;
  const r = v as { level?: unknown; findings?: unknown; redacted?: unknown };
  return (
    typeof r.level === "string" &&
    r.level !== "" &&
    Array.isArray(r.findings) &&
    typeof r.redacted === "boolean"
  );
}

/** The two LABEL SHAPES upstream's scanner can produce, and nothing else.
 *
 *  A type check plus a length cap was not the promise the comment made: it let a divergent
 *  or compromised gateway store sixteen arbitrary 64-character fragments under the word
 *  "findings" (raised in review). Content-free has to be ENFORCED, not inherited — the
 *  scanner appends a pattern identifier or an `invisible_unicode_U+XXXX` label, both of
 *  which are describable, so anything else is refused rather than truncated.
 *
 *  A label that fails this is DROPPED and counted, never stored: keeping the count means
 *  "a scan found things we could not name", which is honest, where keeping the string
 *  would be storing exactly what the rule forbids. */
const RISK_FINDING_RE = /^(?:[a-z][a-z0-9_]{1,62}|invisible_unicode_U\+[0-9A-F]{4,6})$/;
/** Levels the gateway actually reports (`metadata.get("risk") or "low"`). */
const RISK_LEVELS = new Set(["low", "medium", "high", "critical"]);

/** …and the bound itself, applied rather than merely promised: at most 16 findings, each
 *  at most 64 characters. A pattern identifier is short by nature, so anything longer is a
 *  gateway this build does not model — truncated instead of trusted. */
function boundRisk(v: {
  level: string;
  findings: string[];
  redacted: boolean;
}): { level: string; findings: string[]; redacted: boolean } {
  const kept: string[] = [];
  let refused = 0;
  for (const f of v.findings) {
    if (kept.length >= 16) {
      refused += 1;
      continue;
    }
    if (typeof f === "string" && RISK_FINDING_RE.test(f)) kept.push(f);
    else refused += 1;
  }
  return {
    // An unknown level is reported as such rather than stored verbatim: a level is a
    // small enum, so a value outside it is a gateway this build does not model.
    level: RISK_LEVELS.has(v.level) ? v.level : "unknown",
    // The refusals are COUNTED, not dropped in silence — "a scan found things we could
    // not name" is a fact worth keeping; the strings themselves are exactly what the
    // content-free rule forbids storing.
    findings:
      refused > 0 ? [...kept, `«unnamed»×${Math.min(refused, 999)}`] : kept,
    redacted: v.redacted,
  };
}

/**
 * What became of the write of a fact about a run (a fallback marker, a status notice):
 *  - `written`   — it is on the run's bubble (or the writer keeps no such thing);
 *  - `no_bubble` — Convex ANSWERED that the run has no bubble: nothing to write on;
 *  - `failed`    — the write did not land: the writer's bounded retries of a transient
 *                  failure ran out, or Convex refused the request outright (a 4xx, which
 *                  is not retried). Nothing is known about the bubble; the fact is
 *                  dropped, and traced once, here (`traceRunFactDropped`).
 */
export type RunFactWrite = "written" | "no_bubble" | "failed";

export class TurnSink {
  /** A back-off clear whose POST did not land. The normalizer consumes its own flag on
   *  emit, so without this the clear was never attempted again and the label outlived
   *  the back-off (raised in review). Re-sent on the next phase event. */
  private retryClearOwed = false;

  private readonly chatId: string;
  private readonly writer: ConvexWriter;
  private readonly outboundScan?: OutboundScan;
  // The gateway session key this sink's turns run under. Echoed into
  // startAssistant so Convex can DETERMINISTICALLY join an assistant reply to
  // the send that produced it (the hybrid-rehydration correlate relies on the
  // openclawChatId nonce embedded in it; time-based joins race on late replies).
  private readonly sessionKey?: string;

  // The outbox row THIS turn was dispatched from, set at beginTurn and echoed
  // into startAssistant. Per-TURN (not per-session): a spontaneous delivery on the
  // same session carries none, which is exactly how Convex tells them apart.
  private dispatchOutboxId: string | null = null;

  private messageId: string | null = null;
  /** The assistant message id for the CURRENT/last turn (null before the first
   *  beginTurn). Lets the session tag a sub-agent observation with the message
   *  that spawned it -- robust parent-message correlation (no toolPart parse). */
  get currentMessageId(): string | null {
    return this.messageId;
  }
  private turnActive = false;
  // Turn-start wall clock + the basenames hosted via MEDIA: this turn — together
  // they let the finalize-time outbound scan host ONLY this turn's NEW files and
  // skip ones already delivered.
  private turnStartMs = 0;
  private hostedThisTurn = new Set<string>();
  /** Widgets that LANDED on this turn's message (Convex accepted them; see the
   *  EVENT_WIDGET case). */
  private widgetsLandedThisTurn = 0;
  // Media uploads run in a SEQUENTIAL background chain (not concurrent): part
  // order = item order (a small file can't overtake a big one), and dedup +
  // attach happen at EXECUTION time exactly as the old per-item await did (an
  // explicit re-delivery after a failed mention still attaches). flushFinal
  // awaits the chain AFTER writing the text visibly + before finalizing, so a
  // large attachment never gates the reply text (report ms70hx1c… 2026-07-05)
  // yet is never dropped and the busy-window stays streaming until finalize.
  private mediaChain: Promise<void> = Promise.resolve();
  /** Ceiling on the whole per-turn media chain at finalize (see the call site).
   *  Above the single-upload cap so an ordinary transfer is never cut short by
   *  this one; it exists for the case the per-upload deadline cannot see. */
  private static readonly MEDIA_CHAIN_BUDGET_MS = 6 * 60_000;
  private hasPendingMedia = false;
  // True once ANY non-empty text was made visible this turn (a streamed delta or
  // a snapshot), even if message.final is later empty — Convex keeps the streamed
  // text as the fallback, so the empty-result guard must NOT fire (codex P2).
  private sawVisibleText = false;
  // Running UTF-16 length of the turn's visible text (deltas applied, snapshots
  // replace) — the textOffset stamped on tool parts so the client can anchor
  // each card inside the narrative flow. FIFO ordering with the writer's
  // flushDelta guarantees the server-side text length matches at addPart time.
  private visibleTextLen = 0;
  /** Offset just after the LAST newline of the visible text — the start of
   *  the line currently being written. Tool anchors stamp THIS instead of the
   *  raw length: an anchor landing mid-line would make the client cut the
   *  narrative inside a Markdown construct ("**bold" / a link / a table row),
   *  rendering two broken fragments (codex P2). Snapping to the line start at
   *  EMISSION time is stable forever (the stored offset never moves) and
   *  consistent across live view and reload. */
  private visibleLineStart = 0;
  /** SENTINEL GATE: the first few streamed chars of the turn are HELD while
   *  they are still a prefix of the NO_REPLY protocol sentinel, so a silent
   *  reply never flashes "NO_REPLY" in the live bubble (codex P2). Diverging
   *  text flushes the held prefix; a turn that ends on the pure sentinel
   *  simply never wrote it. Null = gate resolved (text diverged / flushed). */
  private sentinelGate: string | null = "";
  // The turn generated media natively but delivered none (no MEDIA:/outbound) —
  // read from the final event so the empty-result guard sees it (codex P2).
  private pendingMediaGeneratedUndelivered = false;
  // Child keys observed on the wire THIS turn (from the final event) and the
  // keys THIS turn's own sessions_spawn calls returned: only their INTERSECTION
  // proves a CURRENT-turn child is working — the announce pattern (reply arrives
  // as a later spontaneous turn), never an error card (report ms79rj0e…). A
  // stale child of a previous turn or a spawn that never started both fail the
  // intersection, keeping the empty_response guard honest (codex P2 ×2).
  private pendingObservedChildKeys: string[] = [];
  /** TRUE when the normalizer's observed-child list hit its cap: the list is then
   *  incomplete, so an absence in it cannot justify calling a turn empty. */
  private pendingObservedChildKeysTruncated = false;
  private spawnedChildKeysThisTurn = new Set<string>();
  /** TRUE once the cap dropped spawn keys: the set is then INCOMPLETE, so it may no
   *  longer be used to decide that a child does NOT belong to this turn (codex P3).
   *  A missing key would otherwise finalize a parent as empty while its child was
   *  still working. */
  private spawnedKeysTruncated = false;
  // This turn made a message-tool call whose args the normalizer could not read
  // (G-16). It does not by itself make the turn empty — but if the turn DOES end
  // empty, this is the cause, and "the agent produced nothing" would be a lie.
  private pendingMsgtoolArgsUnreadable = false;
  // Chat finals this turn that arrived already CUT at the gateway's 8 000-char
  // display cap (G-13). Counter only — never the text.
  private pendingTruncatedFinals = 0;
  // Terminal metadata from the gateway's lifecycle terminal (G-20).
  /** Tool cards written as RUNNING whose terminal never came — closed at the
   *  turn's terminal so no spinner can outlive the turn. */
  private openToolCards = new Map<string, ToolPart>();
  private pendingDiagTimeoutPhase: string | null = null;
  private pendingDiagProviderStarted: boolean | null = null;
  private pendingDiagAborted = false;
  // Foreign-run frames this turn refused admission (G-12), all reasons summed.
  // The rate at which strangers reach a live turn was never measured; shipping
  // the counter is how the policy stops being a guess.
  private pendingForeignRunRejections = 0;
  /** The same refusals, kept BY REASON. The total says a frame was refused; only
   *  the reason says whether that was the guard working (an announce chain is its
   *  own turn) or a frame this turn could have used going missing. Collapsing them
   *  left a production turn — 21 refusals, `empty_final_timeout` — undiagnosable
   *  without the bridge's own log. */
  private pendingForeignRunRefusalCounts: Record<string, number> = {};
  /** Media attaches enqueued on the chain this turn — the enqueue-time counterpart
   *  of the hosted cap (the set only grows once an upload SUCCEEDS). */
  private queuedMediaCount = 0;
  /** Per-turn caps for the sink's own collections, with the same discipline as the
   *  normalizer's: a runaway turn must not grow them without bound, and a drop must
   *  be VISIBLE — logged once per episode, never a silent truncation. */
  private static readonly MAX_SPAWNED_CHILDREN = 1_000;
  private static readonly MAX_HOSTED_FILES = 1_000;
  private overflowLogged = new Set<string>();

  /** Buffer a pre-open event, LOUDLY dropping past the cap: these events are the
   *  start of a deferred turn's reply, so losing them silently means a reply that
   *  begins mid-sentence with nothing in the log to explain it. */
  private pushDeferred(event: NormalizedEvent): void {
    if (
      this.capReached(
        "deferredEvents",
        this.deferredEvents.length,
        MAX_DEFERRED_EVENTS,
      )
    ) {
      return;
    }
    this.deferredEvents.push(event);
  }

  private capReached(label: string, size: number, cap: number): boolean {
    if (size < cap) return false;
    if (!this.overflowLogged.has(label)) {
      this.overflowLogged.add(label);
      console.error(
        `[sink] ${label} cap reached (${cap}) — further entries are DROPPED for this turn (chat=${this.chatId})`,
      );
    }
    return true;
  }

  // Fallback signal when the spawn RESULT omits the child key (gateway variance):
  // spawn called this turn + ANY child activity observed still exempts.
  private spawnCalledThisTurn = false;
  // The turn EXPLICITLY handed off to a child via `sessions_yield`: an
  // unambiguous "the child answers, not me" — so an empty parent reply is
  // INTENTIONAL (the async announce pattern), never an error, even when the
  // child ran entirely AFTER the yield so no child key was observed on THIS
  // turn's wire (the intersection can't catch that case). Live prod: denis'
  // delegate-then-yield turn was falsely marked empty_response (2026-07-10).
  private yieldCalledThisTurn = false;
  /** The WAITING REPLY the parent wrote for the user when it handed off.
   *
   *  `sessions_yield` takes two strings and they are opposites, by upstream's own
   *  schema (src/agents/tools/sessions-yield-tool.ts:25-31):
   *    `message`         — "Private context for the resumed turn; NOT sent to the user."
   *    `acknowledgment`  — "Optional waiting reply for an otherwise-silent interactive parent turn."
   *  Only the second one may ever be shown, and showing it is precisely what it is
   *  for. The gateway does NOT put it on the lifecycle terminal (agent-job.ts
   *  carries `yielded` and not this), so the tool frame's own arguments are the
   *  only place it reaches us — which is why it was dropped for so long. */
  private yieldAcknowledgment: string | null = null;
  /** A tool result STARTED a gateway background task this turn (structured
   *  details {async:true, taskId}): the reply may legitimately end silent —
   *  the delivery arrives later as a correlated spontaneous run. Same
   *  empty-response exemption class as an explicit yield. */
  private asyncTaskStartedThisTurn = false;
  /** The ack runId of the CURRENT turn (normal or deferred). Lets the settle
   *  paths recognize a background-task DELIVERY run and close its engagement
   *  row even when the run stayed invisible (NO_REPLY). */
  private turnRunId: string | null = null;
  // Last child-activity heartbeat (ms wall): while the parent waits silently on
  // a long-running child, each observed child frame refreshes the streaming
  // row's updatedAt (via the awaiting_subagents phase) at most once a minute,
  // so the stuck-stream watchdog never orphans a parent whose child is alive.
  private lastChildHeartbeatMs = 0;
  // THIS send prepended rehydration history (threaded from beginTurn): the
  // gateway chews it silently first — surfaced as the processing_history phase.
  private pendingRehydrated = false;
  /** THIS turn's send was preceded by a SUCCESSFUL pre-send compaction (W2). Makes a
   *  `context_length` failure a transient class: the session provably just shrank, so
   *  a single re-dispatch composes a smaller prompt. Without the compaction it is a
   *  hard wall and a retry would only fail again at the user's expense. */
  private compactedBeforeSend = false;

  // Buffered final from message.final, applied when the paired run.status lands.
  private pendingFinalText = "";
  /** QUEUE MODE (providers/openclaw/normalizer.ts `liveTextIsTail`): this turn's live text
   *  is the gateway's stream tail, which every text write states (`tail`) — the sink's own
   *  writes of the turn included, its finalize first (Convex reads a finalize without it
   *  as the end of queue mode). Learned from the events, or from the provider's mode
   *  (`setLiveTextTailSource`); never decided here. */
  private textTail = false;
  private liveTextTailSource: () => boolean = () => false;
  /** Queue mode, from message.final: the gateway retired part of the run, and its whole
   *  text (null: nothing retired). */
  private pendingFinalComplete: string | null = null;
  /** Queue mode, from message.final: the turn resumed a bubble and never learned its text
   *  (normalizer.ts `tailUnknown`) — the finalize keeps what Convex holds. */
  private pendingKeepText = false;
  /** Queue mode: the repère the terminal was read with (providers/openclaw/row-ledger.ts). */
  private pendingFinalRows: RowsMark | undefined = undefined;
  private pendingFinalError: string | null = null;
  // Stable failure class from message.final — the gateway's own errorKind when it
  // sends one, otherwise a class the bridge's text classifier minted from the
  // sentence. Persisted as the message's errorCode at finalize.
  private pendingFinalErrorKind: string | null = null;
  /** The provider marked the streamed live text as NOISE (promoted failure
   *  prose / sentinel): the finalize must not fall back to it. */
  private pendingDiscardStream = false;
  /** A turn that ended on SILENCE cannot vouch for the provider's run: its stored session
   *  must be dropped, and the drop must be atomic with this finalize. */
  private pendingClearProviderSession: string | null = null;
  /** Whether that same terminal's cause is one the gateway may have finished through. */
  private pendingRecoverableSession = false;
  // Trace-only error class: set even when the turn finalizes COMPLETE (a
  // post-reply gateway failure keeps the delivered answer but its class must
  // still reach the gateway_pressure trace). Never sent to writer.finalize —
  // an errorCode on a complete message would paint an error card on a
  // successful reply.
  private pendingDiagErrorKind: string | null = null;
  // Terminal stopReason + real post-turn usage (agent-event session metadata),
  // trace-only diagnostics (the protocol matrix's former gaps, closed here).
  private pendingDiagStopReason: string | null = null;
  private pendingDiagFinalizeCause: string | null = null;
  private pendingDiagUsage: {
    totalTokens: number | null;
    inputTokens: number | null;
    outputTokens: number | null;
    estimatedCostUsd: number | null;
  } | null = null;
  /** The run's output tokens (normalizer `diagnosticOutputTokens`): what a missing
   *  pressure reading still says. */
  private pendingDiagOutputTokens: number | null = null;
  /** The gateway version this sink's connection negotiated, read when a trace is built
   *  (null: unknown, Hermes). */
  private gatewayVersionOf: () => string | null = () => null;
  private hasPendingFinal = false;
  // Per-turn provenance budget: a misbehaving plugin (or several) must never
  // turn the sources affordance into a flood of parts.
  private provenanceCount = 0;
  // Gateway context-pressure for THIS turn (from the send path's pre-send
  // describe — zero extra calls) + whether a compaction was detected. Flushed as
  // ONE content-free `chat.gateway_pressure` trace at finalize (fire-and-forget:
  // observability must never delay the user's reply).
  private pressure: {
    totalTokens: number | null;
    contextTokens: number | null;
    costUsd?: number | null;
    /** The fill AND its provenance, derived once on the send path. Carried here
     *  rather than recomputed: a percentage without its source cannot be told
     *  apart from a gateway-measured one, and the two mean different things. */
    fillPct?: number | null;
    fillSource?: SessionFillSource | null;
    /** WHICH model the window belongs to — a fill without it is uncheckable. */
    model?: string | null;
    /** How the pre-send describe went (pressure-telemetry.ts). */
    describe?: PresendDescribeOutcome;
  } | null = null;
  private compactionPhase: string | null = null;
  /** WHY the gateway compacted this turn, from `session.operation` (W2 / G-09).
   *  null = the event never arrived (broadcast `dropIfSlow`) ⇒ UNKNOWN. */
  private compactionReason: string | null = null;
  /** The gateway REFUSED to compact (already active / deferred / unsupported)
   *  rather than trying and failing — the pre-send guard needs the difference. */
  private compactionRefused = false;
  // Tool calls emitted THIS turn: rides the pressure trace so a mid-turn
  // overflow reads causally at a glance ("40% pre-turn + 66 tool calls ->
  // overflow") instead of needing a manual reconstruction.
  private toolCallCount = 0;
  // The gateway's sequence reports seen during THIS turn (see core/events
  // EVENT_GATEWAY_SEQ_REPORT). A count for triage, not a loss: no frame of the turn is
  // known missing because of them, so it forces no trace of its own.
  private gatewaySeqReportsThisTurn = 0;
  // update_plan calls observed on a DELIVERY run this turn (item-derived —
  // the plan content never reaches those runs' wire). Applied ONCE at turn
  // end: the advance must know whether the turn spawned a further child
  // (chain continues -> one step per call) or left the pipeline idle (the
  // model closed its plan -> settle it), which is only known at finalize.
  private planAdvancesThisTurn = 0;
  /** Whether the LAST native plan of this turn was EMPTY (a cleared /
   *  markdown-only progress card, 2026.8.1+). Not visible work, so on a silent
   *  delivery run no bubble opens and the deferred event would be discarded at
   *  the terminal — while the stale checklist stays on the anchored parent.
   *  Applied run-keyed at that terminal (writer.clearPlanPart), carrying the
   *  receive stamp of the frame that caused it (see lastPlanStamp). Tracks the
   *  latest plan event, not "an empty one was seen": a run that clears and
   *  then posts a real plan ends with a plan, not a clear (codex P2). */
  private lastPlanEmptyThisTurn = false;
  /** The receive stamp a normalizer put on this event (core/events.ts
   *  `stampReceived`), or undefined when its producer carries none.
   *
   *  DELIBERATELY NO FALLBACK CLOCK. The normalizer's `now` is a clock in SECONDS
   *  (session.ts `Clock`), so substituting `Date.now()` here would mix
   *  a millisecond value into the same field and put that part ~1000x ahead of
   *  every real one, permanently. An unstamped part orders by arrival instead
   *  (convex/lib/planOrder.ts) — the behavior that predates this. */
  private static recvStamp(event: NormalizedEvent): number | undefined {
    const at = (event as { recvAt?: unknown }).recvAt;
    return typeof at === "number" && Number.isFinite(at) && at > 0
      ? at
      : undefined;
  }
  /** The stamp of the LAST plan frame of this turn — the instant the sink
   *  received it. Carried on the clear so a retry, which re-posts this same
   *  instant, is ordered by its CAUSE and cannot hide a plan published after
   *  it (src/chat/planView.ts `resolveCurrentPlan`). */
  private lastPlanStamp: number | undefined;
  // Non-update_plan tool calls this turn: a delivery run may keep the chain
  // going through ANY tool (an async generation's item carries no taskId, a
  // spawn's item no childSessionKey) — settling the plan is only safe when
  // update_plan was the turn's ONLY tool activity (codex P2).
  private otherToolCallsThisTurn = 0;
  /** Receive stamp of the LAST plan.advance of this turn — the cause of the
   *  inferred part Convex writes at the terminal (see planAdvancesThisTurn). */
  private lastPlanAdvanceStamp: number | undefined;
  // Everything the TURN itself said or touched (tool args/outputs + the
  // final reply text), flattened to strings and bounded: the outbound scan's
  // correlation source. A shared-dir file the turn never NAMED is another
  // conversation's work — the scan must leave it alone (prod leak reports
  // 2026-07-14/15).
  private turnArtifactChunks: string[] = [];
  private turnArtifactBytes = 0;
  // A USER abort (the /abort RPC) targeted this turn: dispatchAbort is
  // kill-THEN-finalize, so the gateway's chat:aborted lands while the message
  // is still streaming — without this flag the delivery-run fold below would
  // record the user's stop as a success before the guaranteed settle
  // (codex P2). Set by the /abort handler through the session registry.
  private userAbortThisTurn = false;
  // --- Deferred open (SPONTANEOUS announce turns) ---------------------------
  // A gateway-initiated announce run may be entirely silent (the NO_REPLY
  // protocol sentinel: "nothing to show the user"). For those turns the
  // assistant message is NOT created up-front: normalized events buffer here
  // until the first USER-VISIBLE one (meaningful text / tool / media) proves
  // there is something to show — the NORMALIZER is the sole judge of content
  // (all gateway shapes: string content, deltas, message-tool, history
  // recovery). A run that reaches its terminal with nothing visible is
  // discarded without ever creating a message — zero transient bubble.
  private pendingOpen = false;
  private deferredRunId: string | null = null;
  private deferredEvents: NormalizedEvent[] = [];
  private openPromise: Promise<void> | null = null;
  private sawDeferredVisible = false;
  // Turn GENERATION token: bumped by every beginTurn/discard. An in-flight
  // deferred open (startAssistant awaited) captures it and re-checks before
  // mutating sink state — a user send preempting the open must never have the
  // stale closure overwrite the NEW turn's messageId or replay old events
  // into it (codex P1).
  private turnEpoch = 0;
  /** TRANSCRIPT PROJECTION `on` for this turn (redesign phase 3): no empty-response
   *  verdict (the Control UI shows nothing for a run with nothing visible, CU-21), and
   *  a complete terminal with nothing visible leaves no bubble. */
  private projection = false;
  /** PROJECTION `on` NOW (final design step 4) — the instance's CURRENT switch, unlike
   *  `projection` (the turn's, kept across a rollback): while set, no file is taken from
   *  the outbound directory either. Set by RunManager.setProjection. */
  liveFilesOff = false;
  /** PROJECTION `on` (phase 4): a SENT turn's bubble is born from its run, at the run's
   *  first visible content or first tool activity (a tool card is visible in Atrium, and
   *  the sub-agent anchor needs the bubble of the run that spawns) — never at the ACK. */
  private openOnActivity = false;
  /** Steered inputs that cut this run before its bubble opened (CU-20): the bubble that
   *  opens is that segment of the run, not its first. */
  private pendingSegment = 0;
  /** Tool cards opened in an EARLIER segment of this run (a steer split): their later
   *  phases update the card where it was written, never a twin in the new segment. */
  private cardHome = new Map<string, string>();
  /** The last bubble this sink settled and the reply text it holds — what a distinct
   *  late final of the same run joins (CU-8). */
  private lastSettled: { messageId: string; runId: string | null; text: string } | null = null;

  // Notifies the health registry that a TURN finalized in error AFTER its send
  // was accepted (HealthRegistry.recordTurnError) — else errored turns stay
  // invisible in the admin Connections stats ("0 échec(s)" beside two error
  // cards — report 2026-07-09). Observability-only; exceptions are swallowed.
  private readonly onTurnError?: (code: string) => void;

  constructor(
    chatId: string,
    writer: ConvexWriter,
    outboundScan?: OutboundScan,
    sessionKey?: string,
    onTurnError?: (code: string) => void,
  ) {
    this.chatId = chatId;
    this.writer = writer;
    this.outboundScan = outboundScan;
    this.sessionKey = sessionKey;
    this.onTurnError = onTurnError;
  }

  /** The gateway version of the connection this sink writes for (`chat.gateway_pressure`
   *  names it on a missing reading). */
  setGatewayVersionSource(source: () => string | null): void {
    this.gatewayVersionOf = () => {
      const version = source();
      // STRICTLY a release number (codex phase 6 pass 2): the same pattern Convex enforces.
      return typeof version === "string" &&
        /^\d{1,4}\.\d{1,3}\.\d{1,3}(?:-(?:alpha|beta|rc)\.\d{1,3})?$/.test(version)
        ? version
        : null;
    };
  }

  /** True between beginTurn and the terminal flush; gates driving the provider. */
  get active(): boolean {
    return this.turnActive;
  }

  /** True while flushFinal is writing the turn's tail (media chain, plan
   *  advance, the finalize POST): `active` is already false there, but the
   *  message is still `streaming` in Convex — an announce opened in that
   *  window would fail the reopen's streaming gate and fall to a fresh
   *  bubble. The run-manager stashes announce frames while this holds. */
  get finalizing(): boolean {
    return this.finalizeInFlight;
  }

  /** A user /abort RPC targeted the active turn: the terminal `aborted` that
   *  follows is the USER'S stop — the delivery-run fold must let it stand. */
  noteUserAbort(): void {
    this.userAbortThisTurn = true;
  }

  /** A real dispatch is taking over the SINK while an OPEN spontaneous (announce)
   *  turn's final has not arrived: a LOCAL hand-over — the sink serves one turn —
   *  not a statement about the gateway run. Upstream behaves differently by
   *  generation: in the observed 2026.7.x incident (live 2026-07-19) the
   *  announce's final never came after such a send, its cause attributed to a
   *  session takeover by timing; on 2026.9.4, under the default `steer` queue mode
   *  (the bridge sets no `queueMode`), the announce run was observed still alive
   *  and ending normally while the send waited as a followup (live 2026-09-14,
   *  defect 18 — its tail is then refused as stale; the send path now holds a send
   *  while it can see such a run, so this is reached only when it could not); an effective `interrupt` mode
   *  aborts it instead. Either way this finalizes the open bubble COMPLETE now with the
   *  streamed text (writer.finalize falls back to the stream row's text when the
   *  buffer is empty). Without this the reopened bubble strands in `streaming` —
   *  busy chat, stalled queue drain, then the 12-min watchdog errors it as
   *  stream_orphaned. The dispatch-side busy re-check (bridge.reparkIfBusy) makes
   *  this window rare; this is the belt. No-op when the turn is inactive or the
   *  message was never created. */
  async preemptOpenTurn(status: FinalizeStatus = "complete"): Promise<void> {
    await this.flushFinal(status);
  }

  /** The run segment the turn's bubble opens (or opened) as: the steer cuts seen before
   *  it opened (CU-20). A closed run without a local bubble looks its bubble up by it. */
  get openSegment(): number {
    return this.pendingSegment;
  }

  /** When the current (or last) turn began (epoch ms): a reconciled late delivery of
   *  its run keeps the same freshness gate as the turn's own (run-manager). */
  get turnStartedAtMs(): number {
    return this.turnStartMs;
  }

  /** The bubble THIS turn settled, or null (a silent deferred turn settles none) —
   *  projection `on`, CU-8. Reset when a turn begins. */
  get lastSettledBubble(): { messageId: string; runId: string | null; text: string } | null {
    return this.lastSettled;
  }

  /**
   * A model fallback the gateway stated for a run -> the marker on that run's bubble:
   * `messageId` when the caller knows it, otherwise Convex finds the run's bubble.
   * Three outcomes, never two (see RunFactWrite): a write that FAILED says nothing about
   * whether the bubble exists. It opens no turn and changes no bubble's state; a marker
   * never fails a turn. Called off the frame path (RunManager's detached chain).
   */
  async writeRunFallback(
    fallback: { runId: string; state: "active" | "cleared"; model: string; selected?: string },
    messageId: string | null,
  ): Promise<RunFactWrite> {
    if (this.writer.noteModelFallback === undefined) return "written";
    try {
      const marked = await this.writer.noteModelFallback(this.chatId, {
        runId: fallback.runId,
        messageId,
        sessionKey: this.sessionKey ?? null,
        state: fallback.state,
        model: fallback.model,
        ...(fallback.state === "active" && fallback.selected !== undefined && fallback.selected !== ""
          ? { selected: fallback.selected }
          : {}),
      });
      return typeof marked === "string" ? "written" : "no_bubble";
    } catch (e) {
      this.traceRunFactDropped("a model fallback marker", fallback.runId, e);
      return "failed";
    }
  }

  /**
   * A status notice the gateway sent beside a run's answer (see
   * ConvexWriter.noteGatewayNotice) -> a notice line on that run's bubble, addressed
   * like `writeRunFallback`, with the same three outcomes. Never the answer's text,
   * never a bubble of its own.
   */
  async writeRunNotice(runId: string, messageId: string | null, text: string): Promise<RunFactWrite> {
    if (this.writer.noteGatewayNotice === undefined) return "written";
    try {
      const noticed = await this.writer.noteGatewayNotice(this.chatId, {
        runId,
        messageId,
        sessionKey: this.sessionKey ?? null,
        text,
      });
      return typeof noticed === "string" ? "written" : "no_bubble";
    } catch (e) {
      this.traceRunFactDropped("a gateway notice", runId, e);
      return "failed";
    }
  }

  /** The ONE trace of a run fact that will not be shown, with what really happened: a
   *  refusal (Convex answered 4xx — an older deployment that does not know the op, say)
   *  is not a failure to reach it. */
  private traceRunFactDropped(what: string, runId: string, err: unknown): void {
    const status = err instanceof ConvexIngestError ? err.status : null;
    const refused = status !== null && status >= 400 && status < 500 && status !== 408 && status !== 429;
    console.warn(
      `[run-facts] ${what} dropped: ${
        refused ? `Convex refused it (HTTP ${status}, not retried)` : "its write failed"
      } run=${runId.slice(0, 60)}:`,
      errForLog(err),
    );
  }

  /** A DISTINCT late final of a settled run (CU-8): joins `messageId` (that run's
   *  bubble), or opens a settled bubble of its own when the run left none. */
  async writeLateFinal(
    runId: string,
    messageId: string | null,
    text: string,
    /** The caller's key for THIS write, kept across its retries (convex-writer.ts). */
    writeKey?: string,
  ): Promise<string | null> {
    return (await this.writer.appendLateFinal?.({
      chatId: this.chatId,
      runId,
      messageId,
      text,
      sessionKey: this.sessionKey ?? null,
      ...(writeKey !== undefined ? { writeKey } : {}),
    })) ?? null;
  }

  /**
   * The settled bubble's text, COMPLETED by text its run sent after the turn closed
   * (Normalizer.settledCompletion). Never a turn event: nothing is reopened, the status,
   * the error and the verdict stay as the terminal wrote them. Convex is the judge — it
   * takes the text only as a strict extension of what that message of that run holds.
   * The bubble is NAMED by the caller (the run's own record, RunManager `settledRuns`):
   * a turn may have begun since, and nothing of this sink's turn is read or moved.
   * False: the message does not hold the text.
   */
  async completeSettledText(
    messageId: string,
    runId: string,
    text: string,
    /** Queue mode: the text REPLACES the bubble's own, with its repère. */
    opts?: { tail: true; rows?: RowsMark },
  ): Promise<boolean> {
    if (this.writer.completeSettledText === undefined) return false;
    return await this.writer.completeSettledText({ messageId, runId, text, ...(opts ?? {}) });
  }

  /**
   * STEER SPLIT (projection `on`, CU-20): an input was injected into this turn's run.
   * The current bubble settles as it stands and the rest of the run streams into a new
   * segment placed after the steered message. Returns whether a split happened (no
   * bubble yet, or a bubble no longer streaming, has nothing to cut).
   */
  async splitSegment(
    afterMessageId: string | null,
    segmentText?: string,
    /** Queue mode: the cut states it (the settled segment shows its rows). */
    opts?: { tail?: true },
  ): Promise<boolean> {
    const current = this.messageId;
    if (this.turnActive && this.pendingOpen && this.projection) {
      // Nothing visible yet: the cut is a fact the bubble will be born with (its segment).
      this.pendingSegment++;
      return true;
    }
    if (!this.turnActive || this.pendingOpen || current === null) return false;
    if (this.writer.splitSegment === undefined) return false;
    let text = segmentText;
    if (text !== undefined && text.trim() === "NO_REPLY") text = "";
    // Without the segment's whole text, a held sentinel prefix is part of what was
    // streamed before the cut. With it, the text says it all.
    if (
      text === undefined &&
      this.sentinelGate !== null &&
      this.sentinelGate.trim() !== "" &&
      this.sentinelGate.trim() !== "NO_REPLY"
    ) {
      await this.writer.appendDelta(current, this.sentinelGate);
    }
    const next =
      opts?.tail === true
        ? await this.writer.splitSegment(current, afterMessageId, text, { tail: true })
        : await this.writer.splitSegment(current, afterMessageId, text);
    if (next === null) return false;
    // A card keeps the segment it was opened in: a card still open across a SECOND cut
    // already has its home, and moving it would finish it in the wrong bubble.
    for (const id of this.openToolCards.keys()) {
      if (!this.cardHome.has(id)) this.cardHome.set(id, current);
    }
    this.messageId = next;
    this.sawVisibleText = false;
    this.visibleTextLen = 0;
    this.visibleLineStart = 0;
    this.sentinelGate = "";
    return true;
  }

  /** Where the provider's live-text mode is read from (OpenClaw: the gateway's version). */
  setLiveTextTailSource(source: () => boolean): void {
    this.liveTextTailSource = source;
  }

  private get inTailMode(): boolean {
    return this.textTail || this.liveTextTailSource();
  }

  /** The trailing writer argument that states queue mode (`inTailMode`); none otherwise, so
   *  a cumulative turn's writes are the calls they always were. */
  private tailOpts(rows?: RowsMark): [] | [{ tail: true; rows?: RowsMark }] {
    return this.inTailMode ? [{ tail: true, ...(rows !== undefined ? { rows } : {}) }] : [];
  }

  /** The message a tool card's write goes to: the segment it was opened in. */
  private cardMessage(toolCallId: string | undefined, fallback: string): string {
    return (toolCallId && this.cardHome.get(toolCallId)) || fallback;
  }

  /**
   * RESUME a bubble this process did not open (projection `on`, CU-22): after a bridge
   * restart the gateway still runs the turn whose bubble is streaming in Convex. The
   * Control UI adopts the in-flight run on reconnect (ui/src/pages/chat/
   * chat-history-stream.ts, `inFlightRun`); here the sink goes active on that bubble
   * without creating one.
   */
  async resumeTurn(messageId: string, runId: string): Promise<void> {
    await this.beginTurn(runId, undefined, false, false, null, {
      projection: true,
      resumeMessageId: messageId,
    });
  }

  /** True while a deferred (spontaneous) turn is active but its assistant
   *  message has not been created yet — the preemption-sensitive window. */
  get deferredUnopened(): boolean {
    return this.turnActive && this.pendingOpen;
  }

  /**
   * Start a new assistant turn: reset the finalize buffer and create the
   * streaming assistant message up-front (run.status begin is not guaranteed
   * before content; chat-final-content has none until the end). The provider
   * driver calls this AFTER seeding its own per-turn state.
   */
  async beginTurn(
    ackRunId: string | null,
    pressure?: {
      totalTokens: number | null;
      contextTokens: number | null;
      costUsd?: number | null;
      fillPct?: number | null;
      fillSource?: SessionFillSource | null;
      model?: string | null;
      /** How the pre-send describe went (pressure-telemetry.ts). */
      describe?: PresendDescribeOutcome;
    },
    deferOpen = false,
    rehydrated = false,
    /** The outbox row this turn was dispatched from; null for a gateway-initiated
     *  turn (announce/task delivery, talk) — no queued send is waiting on those. */
    dispatchOutboxId: string | null = null,
    /** Further per-turn facts. An OBJECT, not another positional boolean: five
     *  trailing positionals is already one too many to read at a call site. */
    opts: {
      compactedBeforeSend?: boolean;
      /** Transcript projection `on` for this turn (see the field). */
      projection?: boolean;
      /** Resume this existing bubble instead of creating one (resumeTurn). */
      resumeMessageId?: string;
      /** Projection `on`, a SENT turn: deferred, opened by a tool start too. */
      openOnActivity?: boolean;
    } = {},
  ): Promise<void> {
    this.turnEpoch++;
    this.projection = opts.projection === true;
    this.openOnActivity = opts.openOnActivity === true;
    this.pendingSegment = 0;
    this.cardHome = new Map();
    this.lastSettled = null;
    this.dispatchOutboxId = dispatchOutboxId;
    // A REAL turn preempting a DEFERRED (announce) turn that never opened must
    // deactivate the sink BEFORE the startAssistant await below: leaving
    // turnActive=true across that await would route the new run's racing
    // frames into apply() (null messageId / stale deferred state) instead of
    // the armed pre-ack buffer — losing the start of the user's reply. No-op
    // on the normal path (a finalized turn already left turnActive false).
    this.turnActive = false;
    this.pendingFinalText = "";
    this.textTail = false;
    this.pendingFinalComplete = null;
    this.pendingKeepText = false;
    this.pendingFinalRows = undefined;
    this.pendingFinalError = null;
    this.pendingFinalErrorKind = null;
    this.pendingDiscardStream = false;
    this.pendingDiagErrorKind = null;
    this.pendingDiagStopReason = null;
    this.pendingDiagFinalizeCause = null;
    this.pendingDiagUsage = null;
    this.pendingDiagOutputTokens = null;
    this.hasPendingFinal = false;
    this.provenanceCount = 0;
    this.pressure = pressure ?? null;
    this.compactionPhase = null;
    this.compactionReason = null;
    this.compactionRefused = false;
    this.toolCallCount = 0;
    this.gatewaySeqReportsThisTurn = 0;
    this.planAdvancesThisTurn = 0;
    this.lastPlanEmptyThisTurn = false;
    this.lastPlanStamp = undefined;
    this.lastPlanAdvanceStamp = undefined;
    this.otherToolCallsThisTurn = 0;
    this.userAbortThisTurn = false;
    this.turnArtifactChunks = [];
    this.turnArtifactBytes = 0;
    this.turnStartMs = Date.now();
    this.hostedThisTurn = new Set<string>();
    this.widgetsLandedThisTurn = 0;
    this.overflowLogged.clear();
    this.mediaChain = Promise.resolve();
    this.hasPendingMedia = false;
    this.sawVisibleText = false;
    this.visibleTextLen = 0;
    this.visibleLineStart = 0;
    this.sentinelGate = "";
    this.pendingMediaGeneratedUndelivered = false;
    this.pendingObservedChildKeys = [];
    this.spawnedChildKeysThisTurn = new Set();
    this.spawnedKeysTruncated = false;
    // Left set, ONE turn with an unreadable message-tool call would relabel every
    // later empty turn of the session with a cause that was not theirs.
    this.pendingMsgtoolArgsUnreadable = false;
    this.pendingTruncatedFinals = 0;
    this.openToolCards.clear();
    this.pendingDiagTimeoutPhase = null;
    this.pendingDiagProviderStarted = null;
    this.pendingDiagAborted = false;
    this.pendingForeignRunRejections = 0;
    this.pendingForeignRunRefusalCounts = {};
    this.queuedMediaCount = 0;
    this.spawnCalledThisTurn = false;
    this.yieldCalledThisTurn = false;
    this.yieldAcknowledgment = null;
    this.asyncTaskStartedThisTurn = false;
    this.turnRunId = ackRunId;
    this.lastChildHeartbeatMs = 0;
    this.pendingRehydrated = false;
    this.compactedBeforeSend = false;
    this.pendingOpen = false;
    this.deferredRunId = null;
    this.deferredEvents = [];
    this.openPromise = null;
    this.sawDeferredVisible = false;
    if (deferOpen) {
      // SPONTANEOUS (announce) turn: go active WITHOUT creating the assistant
      // message — apply() opens it on the first user-visible event, or discards
      // the whole turn silently if none ever arrives (NO_REPLY announce).
      this.deferredRunId = ackRunId;
      this.pendingOpen = true;
      this.messageId = null;
      this.turnActive = true;
      return;
    }
    // Create the streaming message FIRST, go active SECOND. If we flipped
    // turnActive before awaiting startAssistant, frames arriving during that
    // network round-trip would see an ACTIVE sink with a null messageId and be
    // dropped (apply() early-returns on messageId === null) — reopening the very
    // race the pre-ack buffer fixes. Staying inactive across the await keeps
    // RunManager.feed buffering them (the buffer is still armed); the replay loop
    // drains them right after this returns. (No await between the two lines, so
    // there is no active-with-null-messageId window.)
    this.pendingRehydrated = rehydrated;
    this.compactedBeforeSend = opts.compactedBeforeSend === true;
    if (opts.resumeMessageId !== undefined) {
      this.messageId = opts.resumeMessageId;
      this.turnActive = true;
      return;
    }
    this.messageId = await this.openBubble(ackRunId, 0);
    this.turnActive = true;
    if (this.pendingRehydrated && this.messageId !== null) {
      // Tools-ON placeholder detail: the gateway is silently processing the
      // prepended history before any visible output.
      this.writer.setPhase?.(this.messageId, "processing_history");
    }
  }

  /** When the settling turn IS a background-task delivery run, close its
   *  engagement row (`task:<taskId>`), bubble or not: the task registry has
   *  delivered — the thread indicator must stop pointing at it. Idempotent
   *  (the Convex upsert never downgrades a terminal row). */
  /**
   * Wait for one media step, but not past `deadlineAt`. Returns whether it settled.
   *
   * The budget belongs to the whole media PHASE, not to one step: explicit uploads
   * and the rescue scan run one after the other, so bounding only the first left the
   * second free to hold the reply past the 12-minute watchdog — the defect moved
   * rather than closed (codex P2). A timeout is reported, never silent: a reply
   * arriving without its attachment needs an explanation.
   */
  private async awaitWithinMediaBudget(
    work: Promise<unknown>,
    deadlineAt: number,
    label: string,
  ): Promise<boolean> {
    const remaining = deadlineAt - Date.now();
    if (remaining <= 0) {
      console.error(
        `[sink] media budget already spent — skipping ${label} (chat=${this.chatId})`,
      );
      return false;
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    const budget = new Promise<"timeout">((resolve) => {
      timer = setTimeout(() => resolve("timeout"), remaining);
      if (typeof timer.unref === "function") timer.unref();
    });
    try {
      const outcome = await Promise.race([
        work.then(() => "done" as const),
        budget,
      ]);
      if (outcome === "timeout") {
        console.error(
          `[sink] ${label} exceeded the ${TurnSink.MEDIA_CHAIN_BUDGET_MS}ms media budget — finalizing the TEXT without waiting (chat=${this.chatId})`,
        );
      }
      return outcome === "done";
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }

  private async settleTaskDeliveryEngagement(): Promise<void> {
    // A cleared checklist on a silent delivery run (see lastPlanEmptyThisTurn):
    // no bubble carried the empty plan, so hand it to the anchored parent
    // run-keyed — FIRST, before either family's own settle returns. Best-effort.
    {
      const silentRun = this.turnRunId;
      if (
        this.lastPlanEmptyThisTurn &&
        typeof silentRun === "string" &&
        isDeliveryRunId(silentRun)
      ) {
        try {
          await this.writer.clearPlanPart?.(
            this.chatId,
            silentRun,
            this.lastPlanStamp,
          );
        } catch (err) {
          console.error(
            "plan clear on silent delivery failed (non-fatal):",
            errForLog(err),
          );
        }
      }
    }
    const delivery = taskDeliveryRunFromRunId(this.turnRunId);
    if (delivery !== null) {
      try {
        await this.writer.upsertSubAgent?.({
          chatId: this.chatId,
          childSessionKey: taskChildKey(delivery.taskId),
          kind: "task",
          status: delivery.outcome === "ok" ? "done" : "error",
          taskName: delivery.toolName,
        });
      } catch (err) {
        console.error(
          "task engagement settle failed (non-fatal):",
          errForLog(err),
        );
      }
      return;
    }
    // SUB-AGENT announce family: a SILENT (NO_REPLY) announce never reaches
    // startAssistant, so its Convex-side settle never runs — yet the announce
    // proves the child ended. Flip a stuck running row here (running->done
    // only, server-side; an observer-recorded failure stands) or the dead
    // child holds the chat until the reaper (codex P2).
    const runId = this.turnRunId;
    if (typeof runId === "string" && runId.startsWith("announce:v1:")) {
      // The grammar lives in ONE place (run-families.ts): a delivery lane suffix
      // (`:agent-loop`, `:wake`) makes the child run id stop being the last
      // segment, and slicing blindly folded it into the key here.
      const childKey = announcedChildKey(runId);
      if (childKey !== null) {
        try {
          await this.writer.settleAnnouncedChild?.(this.chatId, childKey);
        } catch (err) {
          console.error(
            "announced child settle failed (non-fatal):",
            errForLog(err),
          );
        }
      }
    }
  }

  /** Apply a batch of normalized events to the writer, strictly in order. */
  async apply(events: NormalizedEvent[]): Promise<void> {
    for (const event of events) {
      if (event.type === "plan") {
        // STAMPED AT THE CAUSE, not at the write. The stamp is the instant the
        // FRAME arrived (the normalizer's `now`, preserved across an announce
        // stash), never the moment this write leaves: the write may be DEFERRED
        // (a silent turn buffers its events until it opens) or RETRIED later,
        // and both must carry that same instant — that is what lets the reader
        // order a replayed clear behind a plan published after it
        // (src/chat/planView.ts). Set once, so a buffered event replayed through
        // applyOne keeps the stamp it arrived with.
        const plan = (event as {
          plan?: { steps?: unknown[]; stamp?: number };
        }).plan;
        if (plan !== undefined && plan.stamp === undefined) {
          plan.stamp = TurnSink.recvStamp(event);
        }
        this.lastPlanEmptyThisTurn = (plan?.steps?.length ?? 0) === 0;
        this.lastPlanStamp = plan?.stamp;
      }
      // CHAT-scoped, message-independent: the compaction verdict describes the
      // SESSION, not this turn's bubble. Applied before the deferred gate (codex
      // P2): a silent announce turn buffers its events and then discards the
      // buffer at its terminal, so a compaction that failed during one would
      // have left the next ordinary turn un-warned. It creates no message.
      // WHY the gateway compacted, from its OWN account (W2 / G-09). Handled here,
      // before the deferred gate, because it creates no message: the PRIMARY cause
      // signal, where until now it was inferred from a session-id rotation — and
      // the marker shown to the reader implied a pre-emptive threshold compaction
      // even when the session had actually hit an OVERFLOW. A `dropIfSlow` event
      // may never arrive, so its ABSENCE stays "unknown", never "threshold".
      if (event.type === "compaction.cause") {
        const r = asString((event as { reason?: unknown }).reason);
        if (r) this.compactionReason = r;
        if ((event as { refusal?: unknown }).refusal === true) {
          this.compactionRefused = true;
        }
        continue;
      }
      if (event.type === "session.overfull") {
        try {
          const seen = (event as { observedAt?: unknown }).observedAt;
          await this.writer.setSessionOverfull?.(
            this.chatId,
            (event as { overfull?: unknown }).overfull === true,
            // The producer's own receipt time when it has one; otherwise NOW,
            // which is still before the awaited write below.
            typeof seen === "number" ? seen : Date.now(),
          );
        } catch (e) {
          console.error(
            "[sink] session-overfull verdict not recorded (non-fatal):",
            errForLog(e),
          );
        }
        continue;
      }
      if (this.pendingOpen) {
        const consumed = await this.applyDeferred(event);
        if (consumed) continue;
        // The turn just opened — fall through to the normal path.
      }
      const messageId = this.messageId;
      if (messageId === null) {
        return; // beginTurn not called: nothing to write to
      }
      await this.applyOne(event, messageId);
    }
  }

  /**
   * Deferred-open gate for spontaneous (announce) turns. Returns true when the
   * event was consumed here (buffered, or the whole silent turn discarded);
   * false when the message just got created and the event should flow through
   * the normal path.
   */
  private async applyDeferred(event: NormalizedEvent): Promise<boolean> {
    const epoch = this.turnEpoch;
    if (event.type === "run.status") {
      const status = asString(event.status);
      if (TERMINAL_STATUS[status] === undefined) {
        return true; // intermediate status — dropped anyway
      }
      if (this.sawDeferredVisible) {
        // Visible content WAS seen but a transient create failure kept us
        // unopened — one last attempt so a brief Convex outage doesn't eat the
        // report; only a persistent failure (nothing writable anyway) loses it.
        const opened = await this.tryOpenDeferred();
        if (this.turnEpoch !== epoch) return true; // preempted: dead turn's event
        if (opened) return false; // finalize normally
        console.error(
          "[announce] report LOST: message create kept failing through the terminal",
        );
      } else {
        // The run terminated with nothing user-visible (the NO_REPLY protocol
        // sentinel / an empty reply): no message was ever created — silence.
        //
        // IDENTIFIERS AND COUNTS, never content (SOC2): which run stayed silent, how
        // many events were buffered and dropped with it, and the terminal that ended
        // it — no text, no arguments, no message. The bare version of this
        // line cost a full session of diagnosis on 2026-07-28 — a bench scenario went
        // red on a parallel fan-out and nothing anywhere said WHICH run had chosen to
        // stay silent, so the answer had to be reconstructed from a raw capture.
        // Deliberately not an anomaly and never a bubble: a silent announce is the
        // routine case (a parent waiting on a sibling child), not a failure.
        console.log(
          `[announce] silent run discarded (no visible content): run=${
            (this.deferredRunId ?? this.turnRunId ?? "?").slice(0, 64)
          } bufferedEvents=${this.deferredEvents.length} status=${status}`,
        );
      }
      // Even a silent delivery means the background task FINISHED.
      await this.settleTaskDeliveryEngagement();
      this.resetDeferred();
      return true;
    }
    if (!eventIsVisible(event) && !(this.openOnActivity && event.type === "tool.status")) {
      this.pushDeferred(event);
      return true;
    }
    this.sawDeferredVisible = true;
    const opened = await this.tryOpenDeferred();
    if (this.turnEpoch !== epoch) {
      return true; // preempted while opening: this event belongs to a dead turn
    }
    if (!opened) {
      // Transient create failure: keep the event so the next visible one (or
      // the terminal's last attempt) replays it.
      this.pushDeferred(event);
      return true;
    }
    return false;
  }

  /** Open the turn's bubble (`createBubble`), in queue mode marked as one at once. */
  private async openBubble(runId: string | null, segment: number): Promise<string | null> {
    const id = await this.createBubble(runId, segment);
    // QUEUE MODE: the bubble says so at once, with an empty live text (convex/stream.ts
    // `setSnapshot`, a no-op on the text). A recording row of its run stored before its
    // first stream write would otherwise be read as a cumulative bubble's, then masked
    // when the stream enters queue mode, then shown again once paired. Best-effort: the
    // stream's first write says it all the same.
    if (id !== null && this.inTailMode) {
      try {
        await this.writer.setSnapshot(id, "", false, undefined, { tail: true });
      } catch (e) {
        console.warn(`[sink] queue-mode opening of the bubble not written (non-fatal): ${errForLog(e)}`);
      }
    }
    return id;
  }

  /** The one `startAssistant` of this sink. A projected turn says so (0.102.1): Convex
   *  stamps the bubble, and its end is the gateway's, never the stuck-stream watchdog's.
   *  The argument list is unchanged for any other turn. */
  private createBubble(runId: string | null, segment: number): Promise<string | null> {
    if (this.projection) {
      return this.writer.startAssistant(
        this.chatId,
        runId,
        this.sessionKey ?? null,
        this.dispatchOutboxId,
        segment > 0 ? segment : undefined,
        { projected: true },
      );
    }
    return segment > 0
      ? this.writer.startAssistant(this.chatId, runId, this.sessionKey ?? null, this.dispatchOutboxId, segment)
      : this.writer.startAssistant(this.chatId, runId, this.sessionKey ?? null, this.dispatchOutboxId);
  }

  /** Create the deferred assistant message once (mutex via openPromise: the
   *  consume loop and a stash flush can apply concurrently) and replay the
   *  buffered pre-open events in arrival order. */
  private async tryOpenDeferred(): Promise<boolean> {
    if (!this.pendingOpen) return true;
    if (this.openPromise === null) {
      const epoch = this.turnEpoch;
      this.openPromise = (async () => {
        const id = await this.openBubble(this.deferredRunId, this.pendingSegment);
        // GENERATION FIRST, always. A user send can call beginTurn while this
        // open is in flight: it installs its own message and bumps the epoch,
        // and this stale resolution — refusal included — must not touch the
        // sink the new turn now owns. Resetting before this check wiped that
        // turn's state, losing its frames and leaving its Convex message
        // streaming until the watchdog.
        if (this.turnEpoch !== epoch) {
          if (id !== null) {
            console.error(
              "[announce] deferred open superseded by a new turn — orphan message",
              id,
            );
          }
          return;
        }
        if (id === null) {
          // REFUSED BY THE INTERRUPTION EPOCH: the user stopped the work this
          // delivery carries, so Convex gave it nowhere to land.
          //
          // ABANDON THE TURN WHOLE, not just its buffer. Clearing the events
          // alone left the sink ACTIVE with a null messageId: `tryOpenDeferred`
          // then reported success, the terminal fell through `apply()` without
          // ever resetting, and the run-manager went on believing a spontaneous
          // turn was in flight — holding its frames across a preemption and
          // blocking the legitimate announces queued behind it. And no Convex
          // message exists for the watchdog to sweep, so nothing would have
          // freed it later either.
          this.turnActive = false;
          this.pendingOpen = false;
          this.deferredRunId = null;
          this.deferredEvents = [];
          this.sawDeferredVisible = false;
          this.messageId = null;
          this.openPromise = null;
          return;
        }
        this.messageId = id;
        this.pendingOpen = false;
        const buffered = this.deferredEvents;
        this.deferredEvents = [];
        for (const ev of buffered) {
          try {
            await this.applyOne(ev, id);
          } catch (e) {
            // The message EXISTS: a replay failure must not reject this
            // promise — the caller's catch would treat it as a CREATE failure
            // and re-buffer behind a now-closed gate (events never replayed,
            // message stuck streaming). Best-effort per event: log, keep
            // replaying; the terminal run.status still finalizes the message.
            console.error(
              "[announce] deferred replay event failed (skipped, non-fatal):",
              errForLog(e),
            );
          }
        }
      })();
    }
    try {
      await this.openPromise;
      return true;
    } catch (e) {
      this.openPromise = null; // allow a retry on the next visible event
      console.error(
        "[announce] deferred message create failed (will retry):",
        errForLog(e),
      );
      return false;
    }
  }

  /** Abandon a deferred turn that produced nothing visible. */
  private resetDeferred(): void {
    this.turnEpoch++;
    this.turnActive = false;
    this.pendingOpen = false;
    this.deferredRunId = null;
    this.deferredEvents = [];
    this.openPromise = null;
    this.sawDeferredVisible = false;
  }

  /** Apply ONE normalized event to the writer (the turn's message exists). */
  private async applyOne(
    event: NormalizedEvent,
    messageId: string,
  ): Promise<void> {
    {
      switch (event.type) {
        case "message.delta": {
          let text = asString(event.text);
          if (text && this.sentinelGate !== null) {
            // Hold the turn's opening chars while they can still be the
            // NO_REPLY sentinel — never flash it live (codex P2). Divergence
            // flushes the whole held prefix through the normal path below.
            const candidate = this.sentinelGate + text;
            if ("NO_REPLY".startsWith(candidate.trimStart())) {
              this.sentinelGate = candidate;
              break;
            }
            this.sentinelGate = null;
            text = candidate;
          }
          if (text) {
            // Only NON-whitespace makes the reply "visible" — a whitespace-only
            // delta before an empty final is still a blank bubble (codex P2).
            if (text.trim().length > 0) this.sawVisibleText = true;
            const nl = text.lastIndexOf("\n");
            if (nl !== -1) this.visibleLineStart = this.visibleTextLen + nl + 1;
            this.visibleTextLen += text.length;
            if (event.tail === true) this.textTail = true;
            await this.writer.appendDelta(messageId, text, ...this.tailOpts());
          }
          break;
        }
        case "message.snapshot": {
          let snap = asString(event.text);
          // The producer DECLARED this snapshot may shorten the reply (a
          // compaction reset, or an upstream `replace` refresh). Convex refuses
          // any other shrink as a regression (G-14), so the declaration has to
          // travel with the write.
          let snapReplace = event.replace === true;
          // A snapshot of exactly the sentinel is silence — write the purge,
          // never the literal (codex P2). Any other snapshot resolves the gate.
          if (snap.trim() === "NO_REPLY") {
            snap = "";
            snapReplace = true; // a DELIBERATE purge of streamed noise
          }
          this.sentinelGate = null;
          // A snapshot REPLACES the whole reply text, so visibility must track the
          // new content: an empty/whitespace snapshot (e.g. the "" emitted to clear
          // an invalidated prefix on compaction) RESETS visibility to false, so a
          // replay that then ends empty still trips the empty-result guard (codex P2).
          //
          // Updated ONLY when Convex ACCEPTED the write (codex P2): on a refused
          // regression the stored text is still the longer one, and mirroring the
          // refused length here would anchor every later tool card at an offset
          // that does not exist in the reply the user is reading.
          // The producing path rides along (closed vocabulary, structural only) so
          // a refusal by the guard names the frame that wrote it.
          if (event.tail === true) this.textTail = true;
          const snapApplied = await this.writer.setSnapshot(
            messageId,
            snap,
            snapReplace,
            asSnapshotSource(event.snapshotSource),
            ...this.tailOpts(rowsMarkOf(event.rows)),
          );
          if (snapApplied !== false) {
            this.sawVisibleText = snap.trim().length > 0;
            this.visibleTextLen = snap.length;
            this.visibleLineStart = snap.lastIndexOf("\n") + 1;
          }
          break;
        }
        case "reasoning": {
          // Assistant prose that is NOT the reply — its own segment in the message BODY.
          // Deliberately NOT a tool part: the activity row is the ANALYSIS view and is
          // hidden by default, so routing a segment there stores it where nobody can see
          // it (lot 34's unfinished half — the text was saved and still lost to the user).
          const reasoningText = asString(event.text).trim();
          if (!reasoningText) break;
          const nature = event.nature === "thinking" || event.nature === "commentary" ? event.nature : undefined;
          const itemKey = asString(event.itemKey);
          // A WORK NOTE (0.103.0) takes its place in the narrative like a tool card: the
          // line the reply was on when it landed, under the same rule (no anchor on a
          // delivery or announce run, whose merged text this sink cannot vouch for).
          const anchorable =
            nature === "commentary" &&
            taskDeliveryRunFromRunId(this.turnRunId) === null &&
            !(this.turnRunId ?? "").startsWith("announce:v1:");
          // ISOLATED (codex pass 9 on 0.103.0): this prose is not the reply, and it is written
          // in the same batch as what ended it — a delta, a tool, the terminal. A failed write
          // here (a 503) must never cost those: logged by length only, the batch goes on.
          try {
            await this.writer.addReasoningPart?.(messageId, reasoningText, {
              ...(nature !== undefined ? { nature } : {}),
              ...(itemKey ? { itemKey } : {}),
              ...(anchorable ? { textOffset: this.visibleLineStart } : {}),
            });
          } catch (e) {
            console.warn(
              `[sink] reasoning part not written (${nature ?? "commentary"}, ${reasoningText.length} chars): ${e instanceof Error ? e.message : String(e)}`,
            );
          }
          break;
        }
        case "tool.status": {
          // Real tools arrive COALESCED (one completed/error event per call);
          // the message tool emits every phase — count it once, on its start.
          {
            const ph = asString(event.phase);
            if (
              ph === "completed" ||
              ph === "error" ||
              (ph === "start" && asString(event.name) === "message")
            ) {
              this.toolCallCount++;
              const nm = asString(event.name);
              // The plan tool is not "other tool activity": a turn whose ONLY
              // calls are plan updates must still count as plan-only (codex P2).
              // `progress_card` REPLACED `update_plan` at gateway 2026.8.1, so
              // both names are exempt — reading one name would have made every
              // 2026.8.1 plan-only turn look like it had done other work.
              if (nm !== "update_plan" && nm !== "progress_card" && nm !== "message") {
                this.otherToolCallsThisTurn++;
              }
            }
            if (
              asString(event.name) === "sessions_spawn" &&
              // A FAILED spawn is not a live delegation: the fallback exemption
              // must never ride an errored spawn call (codex P2).
              asString(event.phase) === "completed"
            ) {
              this.spawnCalledThisTurn = true;
              // The spawn tool's RESULT carries the child's session key — string-
              // match it shape-agnostically (output nesting varies by gateway).
              const m = JSON.stringify(event.output ?? "").match(
                // Agent ids may carry dots/dashes; a NESTED child appends
                // further `:subagent:<uuid>` segments — capture the FULL key
                // or the intersection with the frame's key fails (codex P2).
                /agent:[A-Za-z0-9_.-]+(?::subagent:[A-Za-z0-9-]+)+/g,
              );
              for (const k of m ?? []) {
                // Membership FIRST, exactly as the normalizer does for observed
                // keys: at the cap, a repeated spawn result naming a child we
                // already recorded drops nothing, and marking the set truncated
                // would exempt a genuinely empty parent from the guard (codex P3).
                if (this.spawnedChildKeysThisTurn.has(k)) continue;
                if (
                  this.capReached(
                    "spawnedChildKeys",
                    this.spawnedChildKeysThisTurn.size,
                    TurnSink.MAX_SPAWNED_CHILDREN,
                  )
                ) {
                  this.spawnedKeysTruncated = true;
                  break;
                }
                this.spawnedChildKeysThisTurn.add(k);
              }
              if ((m?.length ?? 0) > 0 && messageId !== null) {
                // The parent is now waiting on its children (announce pattern).
                this.writer.setPhase?.(messageId, "awaiting_subagents");
              }
            }
            // An explicit hand-off to a child: the parent deliberately produces
            // no reply of its own (the child announces later). Exempts the
            // empty-response guard even when the child ran async after the yield.
            // …AND the yield actually handed off. The phase is a PROXY for that and
            // a wrong one: a gateway that refuses a yield answers through
            // `jsonResult`, which sets no `isError`, so the refusal arrives as a
            // SUCCESSFUL call in phase "completed" carrying `{status:"error"}`.
            // Taken as a hand-off it exempted the empty-response guard AND promoted
            // the acknowledgment into the reply — a turn that delegated nothing
            // settling as a calm "I'm on it", with no error and no anomaly. Third
            // reader of this one fact; see core/private-tool-args.ts.
            if (
              asString(event.name) === "sessions_yield" &&
              yieldHandedOff(asString(event.phase), event.output)
            ) {
              this.yieldCalledThisTurn = true;
              // …and the sentence the parent wrote FOR THE USER while handing
              // off. Read from the call's own arguments — never from `message`,
              // which upstream declares private to the resumed turn.
              const ack = asString(
                (event.input as { acknowledgment?: unknown } | undefined)
                  ?.acknowledgment,
              );
              // NOT the protocol sentinel. `NO_REPLY` means SILENCE on this wire
              // (the gateway's own spawn note instructs the agent to answer
              // exactly that when a child's completion lands late), and the
              // sentinel check on the reply text runs BEFORE this value is
              // promoted into it — so an acknowledgment of `NO_REPLY` would have
              // settled a bubble that literally reads "NO_REPLY". The same word,
              // the same meaning, on both of the two roads into the bubble.
              if (
                ack !== undefined &&
                ack.trim() !== "" &&
                ack.trim() !== "NO_REPLY"
              ) {
                this.yieldAcknowledgment = ack;
              }
            }
          }
          // Correlation source for the outbound scan: the call's ARGUMENTS
          // only — an agent that CREATED a file chose its name, so the name
          // rides its own tool args (or the reply text / a media event).
          // Tool OUTPUTS are deliberately excluded: a mere `ls`/`find` of the
          // shared dir would list ANOTHER conversation's fresh files and
          // turn a listing into false ownership (codex P1).
          this.noteTurnArtifacts(event.input);
          // Delivery/announce runs render as MERGED bubbles whose server-side
          // text is not provably aligned with this sink's accumulator — omit
          // the anchor there (legacy grouped rendering, zero replay-dedup
          // interaction). Normal turns stamp the offset at emission time.
          // KNOWN RESIDUAL (accepted): a REPLACING snapshot (compaction clear +
          // replay, private-ack replace) invalidates the offsets of parts
          // ALREADY persisted — the sink cannot rebase them without keeping the
          // full old/new texts. The client clamps stale offsets into range
          // (buildTurnFlow), and the dominant case (compaction "" + refill of
          // near-identical text) re-aligns naturally; a rare divergent replace
          // may shift a card toward the end of the reply — display-only.
          const anchorable =
            taskDeliveryRunFromRunId(this.turnRunId) === null &&
            !(this.turnRunId ?? "").startsWith("announce:v1:") &&
            // The `message` pseudo-tool IS the visible reply (OpenClaw's
            // delivery mechanism), not user-facing activity: anchoring it
            // would render the reply's own text as an inline tool card
            // (codex P2). It stays on the legacy metadata path.
            asString(event.name) !== "message";
          const toolCallId = asString(event.toolCallId);
          const parentToolCallId = asString(event.parentToolCallId);
          const part: ToolPart = {
            kind: "tool",
            name: asString(event.name),
            phase: asString(event.phase),
            ...(toolCallId ? { toolCallId } : {}),
            ...(parentToolCallId ? { parentToolCallId } : {}),
            ...(anchorable ? { textOffset: this.visibleLineStart } : {}),
            // PRIVATE ARGUMENTS NEVER REACH THE DATABASE. `sessions_yield.message`
            // is the parent's note to its own resumed turn ("not sent to the
            // user", upstream's schema) and the chat renders tool input, its
            // header preview AND its output. Stripped before the write.
            //
            // This is ONE of the two writers, not the only one: a CHILD's tool
            // arguments are persisted by the sub-agent observer on its own path
            // (providers/openclaw/sub-agent-observer.ts), and it applies the same
            // rule. An earlier comment here claimed to be the only layer and was
            // wrong, which left the child's yield note on screen.
            ...(event.input !== undefined
              ? {
                  input: redactPrivateToolArgs(
                    asString(event.name) ?? "",
                    event.input,
                    "input",
                  ),
                }
              : {}),
            ...(event.output !== undefined
              ? {
                  output: redactPrivateToolArgs(
                    asString(event.name) ?? "",
                    event.output,
                    "output",
                  ),
                }
              : {}),
            // The gateway's risk verdict on this tool's output, when it sent one. Rides
            // the SAME part as the call it judges (upsert-keyed by toolCallId), so the
            // reader sees the verdict on the card it is about.
            ...(isRiskVerdict(event.risk) ? { risk: boundRisk(event.risk) } : {}),
          };
          // LAST-RESORT ANTI-SPINNER (W5 confinement): remember the cards that
          // are RUNNING so the turn's terminal can close any the gateway never
          // finished. Hermes already flushes its open tools on every terminal
          // path (`ws-turn.ts`); OpenClaw did not, and this lot deliberately
          // changes WHEN a turn reaches its terminal. Tracked here — the sink is
          // the only layer that knows a card was actually written (a deferred
          // announce turn with no bubble has none, and flushing there would open
          // an empty one).
          if (toolCallId && part.phase === "start") {
            this.openToolCards.set(toolCallId, part);
          }
          await this.writer.addToolPart(this.cardMessage(toolCallId, messageId), part);
          // Forgotten only once the TERMINAL write actually landed (codex P2):
          // dropping the entry first means a transient failure leaves the `start`
          // card persisted as running with nothing left to close it — the exact
          // spinner this tracking exists to prevent.
          if (toolCallId && part.phase !== "start") {
            this.openToolCards.delete(toolCallId);
          }
          // A successful cron mutation (add/update/remove) ALSO gets its own
          // compact part so the thread renders a dedicated "Crons" section —
          // the user must see their prompt produced/changed scheduled jobs
          // without digging into raw tool cards. Read-only cron actions and
          // errored calls yield null. (OpenClaw only: Hermes tool events
          // carry no args/result to parse — its jobs still surface in
          // Settings > Scheduled via cron.manage.)
          {
            const cronPart = cronPartFromTool(
              asString(event.name),
              asString(event.phase),
              event.input,
              event.output,
            );
            if (cronPart !== null) {
              await this.writer.addCronPart?.(messageId, cronPart);
            }
          }
          // update_plan (GPT-5-family runs): each successful call is a plan
          // snapshot part — the thread renders the newest as the live plan
          // and the user watches steps complete in real time.
          {
            const planPart = planPartFromTool(
              asString(event.name),
              asString(event.phase),
              event.input,
              event.output,
            );
            if (planPart !== null) {
              // The tool path writes the SAME part as the native stream, so it
              // carries the same receive stamp. Without one it would be dated by
              // the greatest stamp already written (convex/lib/planOrder.ts) —
              // enough to win by position today, but it would carry no cause of
              // its own, so a clear caused BEFORE it and written after would
              // still outrank it. The stamp is what settles that pair.
              const at = TurnSink.recvStamp(event);
              if (at !== undefined) planPart.stamp = at;
              await this.writer.addPlanPart?.(messageId, planPart);
            }
          }
          // BACKGROUND TASK started (structured {async:true, taskId} on the
          // tool result — image/video generation, any durable gateway work):
          // record the ENGAGEMENT as a task row anchored to THIS message, so
          // the thread's activity indicator keeps running after the turn
          // settles and the delivery run can merge back into this bubble.
          {
            const asyncStart = asyncTaskStartFromTool(
              asString(event.name),
              asString(event.phase),
              event.output,
            );
            if (asyncStart !== null) {
              this.asyncTaskStartedThisTurn = true;
              // PROJECTION `on` (phase 5): the run that started the task — the frame's own
              // run, beside the structured `taskId`. The proof the delivery run
              // `<tool>:<taskId>:ok` joins its chain by (convex/lib/delegationChain.ts):
              // the transcript row cannot carry it (chat.history strips tool details).
              const startRunId = this.projection ? asString((event as { runId?: unknown }).runId) : undefined;
              const engagement = {
                chatId: this.chatId,
                parentMessageId: messageId,
                // The ack landed in THIS run's own message -> correlated.
                anchorExact: true,
                childSessionKey: taskChildKey(asyncStart.taskId),
                kind: "task" as const,
                ...(startRunId !== undefined && startRunId !== "" ? { startRunId } : {}),
                status: "running" as const,
                taskName: asyncStart.toolName,
                // The bound the TOOL declared for itself, when it states one.
                // Without it the row's only limit was a 24 h net keyed on
                // `updatedAt`, which the liveness poll refreshes every 30 s —
                // so a wedged task span 47 h in production while its own call
                // said five minutes.
                ...(asyncStart.timeoutMs !== undefined
                  ? { declaredTimeoutMs: asyncStart.timeoutMs }
                  : {}),
              };
              try {
                await this.writer.upsertSubAgent?.(engagement);
              } catch (err) {
                // Non-critical observation write: a transient failure must
                // never abort the frame (it would not be replayed) — but the
                // row is the ONLY seed the reconciliation reads, so retry
                // once off the critical path before giving up.
                console.error(
                  "task engagement upsert failed (retrying once):",
                  errForLog(err),
                );
                setTimeout(() => {
                  void this.writer.upsertSubAgent?.(engagement).catch((e) =>
                    console.error(
                      "task engagement upsert retry failed:",
                      errForLog(e),
                    ),
                  );
                }, 2_000);
              }
            }
          }
          break;
        }
        case EVENT_WIDGET: {
          // Already validated, bounded and deduplicated per view by the normalizer
          // (providers/openclaw/widgets.ts is its only producer).
          const widget = (event as { widget?: WidgetDescriptorEvent }).widget;
          if (!widget || typeof widget.viewId !== "string") break;
          const origin = (event as { origin?: unknown }).origin;
          const widgetOrigin =
            origin === "tool" || origin === "canvas" ? origin : ("shortcode" as const);
          // A widget that LANDED is the reply: the empty-response guard must not paint
          // a widget-only turn as a failure. Only Convex's verdict counts — it refuses
          // a view this conversation does not own (a forged canvas part or shortcode),
          // widgets switched off, a stale generation — so a refused widget leaves an
          // empty turn empty, whatever carrier named it.
          const landed = await this.writer.addWidgetPart?.(messageId, {
            kind: "widget",
            provider: "openclaw",
            origin: widgetOrigin,
            viewId: widget.viewId,
            ...(typeof widget.title === "string" ? { title: widget.title } : {}),
            ...(typeof widget.preferredHeight === "number"
              ? { preferredHeight: widget.preferredHeight }
              : {}),
            sandbox: "scripts",
          });
          if (landed === true) this.widgetsLandedThisTurn++;
          break;
        }
        case "provenance": {
          // Already validated + bounded by core/provenance.parseProvenanceReport
          // (the only producer of this event type). Per-turn cap as the belt.
          if (this.provenanceCount >= MAX_PROVENANCE_PARTS_PER_TURN) break;
          this.provenanceCount++;
          await this.writer.addProvenancePart(
            messageId,
            event.part as ProvenancePart,
          );
          break;
        }
        case "media": {
          for (const item of mediaItems(event.items)) {
            const filename = item.filename;
            const path = item.path;
            const explicit = item.explicit;
            // Correlation source too: an explicit MEDIA:/mediaUrls delivery
            // whose attach FAILS (readiness race) must stay rescuable by the
            // scan — the directive is stripped from the visible text, so
            // this event is the only place its name appears (codex P1).
            this.noteTurnArtifacts(filename, path);
            const turnStartMs = this.turnStartMs;
            // ALWAYS enqueue on the SEQUENTIAL chain — dedup is at ATTACH time
            // only (hostedThisTurn), never at claim time. A delivery that fails
            // (file not yet readable, not_found, upload_error) leaves a same-turn
            // re-delivery — explicit OR mention — free to attach (codex P2), and
            // an explicit rescues a stale mention. The chain's leading
            // hostedThisTurn check keeps it to ONE real attach per file. Part
            // order = item order (sequential chain).
            // Cap at ENQUEUE (codex P2): one terminal can carry a whole directory,
            // and checking only inside each queued callback means thousands of
            // retained closures before the first one runs — the cap would bound the
            // uploads but not the memory it exists to bound.
            if (
              this.capReached(
                "queuedMedia",
                this.queuedMediaCount,
                TurnSink.MAX_HOSTED_FILES,
              )
            ) {
              continue;
            }
            this.queuedMediaCount += 1;
            this.hasPendingMedia = true;
            // Bind THIS turn's dedup set (beginTurn replaces the field): a chain
            // that outlives its finalize must never write into the NEXT turn's set,
            // or a later file with the same basename is deduped against a name it
            // never attached — and silently never delivered (codex P2).
            const hostedForThisTurn = this.hostedThisTurn;
            // …and THIS turn's generation, for the same reason.
            const runIdForThisTurn = this.turnRunId;
            const projectedTurn = this.projection;
            this.mediaChain = this.mediaChain.then(async () => {
              if (hostedForThisTurn.has(filename)) return; // already attached
              // Capacity is checked BEFORE the upload (codex P2): checking after
              // means the work was already done — and a later re-mention of the same
              // file passes the dedup test and uploads it AGAIN, so the cap bounded
              // neither the transfers nor the duplicates.
              if (
                this.capReached(
                  "hostedFiles",
                  hostedForThisTurn.size,
                  TurnSink.MAX_HOSTED_FILES,
                )
              ) {
                return;
              }
              try {
                const attached = await this.writer.addMedia(messageId, {
                  chatId: this.chatId,
                  filename,
                  path,
                  // Mention-only paths are freshness-gated against THIS turn's
                  // start, so an agent reading old notes never re-attaches last
                  // week's files.
                  ...(explicit !== undefined ? { explicit } : {}),
                  turnStartMs,
                  runId: runIdForThisTurn,
                  // Projection `on`: the transcript may settle this bubble while the
                  // bytes travel — Convex is told an upload is under way.
                  ...(projectedTurn ? { markUpload: true } : {}),
                });
                if (attached) hostedForThisTurn.add(filename);
              } catch (e) {
                console.error(
                  "[sink] media upload failed (non-fatal):",
                  errForLog(e),
                );
              }
            });
          }
          break;
        }
        case "media.undelivered": {
          // The agent generated media (e.g. a codex imageGeneration item) but the
          // turn delivered none -> record a SOC2-safe diagnostic so the gap (missing
          // MEDIA:/mediaUrls delivery directive) is visible. No content, no part.
          await this.writer.noteMediaUndelivered(messageId, this.chatId);
          break;
        }
        case EVENT_GATEWAY_SEQ_REPORT: {
          // The gateway's report about its own per-run numbering (see core/events):
          // recorded under its own name, never as a frame this turn lost.
          this.gatewaySeqReportsThisTurn++;
          // NOT awaited: a slow or unavailable Convex must not delay the deltas and
          // the finalize by the write timeout — a diagnostic never stalls the stream.
          void this.writer
            .noteGatewaySeqReport?.(
              this.chatId,
              {
                expected: asNumber(event.expected),
                received: asNumber(event.received),
                runId: asString(event.runId) || null,
              },
              messageId,
            )
            ?.catch((e: unknown) =>
              console.error(
                "[gateway-seq] trace skipped (non-fatal):",
                errForLog(e),
              ),
            );
          break;
        }
        case "message.final": {
          // Buffer; the paired run.status decides complete vs error vs aborted.
          this.pendingFinalText = asString(event.text);
          if (event.tail === true) this.textTail = true;
          this.pendingKeepText = event.tail === true && event.keepText === true;
          this.pendingFinalComplete =
            event.tail === true && event.retired === true ? asString(event.complete) : null;
          this.pendingFinalRows = event.tail === true ? rowsMarkOf(event.rows) : undefined;
          this.pendingFinalError =
            event.error === undefined || event.error === null
              ? null
              : String(event.error);
          this.pendingFinalErrorKind =
            typeof event.errorKind === "string" && event.errorKind
              ? event.errorKind
              : null;
          this.pendingDiscardStream =
            (event as { discardStreamText?: unknown }).discardStreamText === true;
          // Rides the SAME buffered final the flags above do, so it reaches the one
          // finalize call rather than a second write that could fail on its own.
          {
            const cps = (event as { clearProviderSession?: unknown })
              .clearProviderSession;
            this.pendingClearProviderSession =
              typeof cps === "string" && cps !== "" ? cps : null;
            // Rides the SAME buffered final: the recovery handle must be recorded by the
            // very write that clears the session, or it could outlive a clear that failed
            // and point at a session still in use (G-47).
            this.pendingRecoverableSession =
              (event as { recoverableSession?: unknown }).recoverableSession === true;
          }
          this.pendingDiagErrorKind =
            typeof event.diagnosticErrorKind === "string" &&
            event.diagnosticErrorKind
              ? event.diagnosticErrorKind
              : this.pendingFinalErrorKind;
          this.pendingDiagStopReason =
            typeof event.diagnosticStopReason === "string" &&
            event.diagnosticStopReason
              ? event.diagnosticStopReason
              : null;
          this.pendingDiagTimeoutPhase =
            typeof event.diagnosticTimeoutPhase === "string" &&
            event.diagnosticTimeoutPhase
              ? event.diagnosticTimeoutPhase
              : null;
          this.pendingDiagProviderStarted =
            typeof event.diagnosticProviderStarted === "boolean"
              ? event.diagnosticProviderStarted
              : null;
          this.pendingDiagAborted = event.diagnosticAborted === true;
          this.pendingDiagFinalizeCause =
            typeof event.diagnosticFinalizeCause === "string" &&
            event.diagnosticFinalizeCause
              ? event.diagnosticFinalizeCause
              : null;
          this.pendingDiagUsage =
            typeof event.diagnosticUsage === "object" &&
            event.diagnosticUsage !== null
              ? (event.diagnosticUsage as {
                  totalTokens: number | null;
                  inputTokens: number | null;
                  outputTokens: number | null;
                  estimatedCostUsd: number | null;
                })
              : null;
          {
            const out = (event as { diagnosticOutputTokens?: unknown }).diagnosticOutputTokens;
            this.pendingDiagOutputTokens =
              Number.isSafeInteger(out) && (out as number) >= 0 ? (out as number) : null;
          }
          this.pendingMediaGeneratedUndelivered =
            (event as { mediaGeneratedUndelivered?: unknown })
              .mediaGeneratedUndelivered === true;
          {
            const keys = (event as { observedChildKeys?: unknown })
              .observedChildKeys;
            this.pendingObservedChildKeys = Array.isArray(keys)
              ? keys.filter((k): k is string => typeof k === "string")
              : [];
            this.pendingObservedChildKeysTruncated =
              (event as { observedChildKeysTruncated?: unknown })
                .observedChildKeysTruncated === true;
            const unreadable = (event as { msgtoolArgsUnreadable?: unknown })
              .msgtoolArgsUnreadable;
            this.pendingMsgtoolArgsUnreadable =
              typeof unreadable === "number" && unreadable > 0;
            // The gateway's OWN hand-off signal (G-20): PRIMARY, with the
            // `sessions_yield` tool frame kept as the multi-version fallback.
            if ((event as { gatewayYielded?: unknown }).gatewayYielded === true) {
              this.yieldCalledThisTurn = true;
            }
            const cut = (event as { truncatedFinals?: unknown }).truncatedFinals;
            this.pendingTruncatedFinals = typeof cut === "number" ? cut : 0;
            const refused = (event as { foreignRunRejections?: unknown })
              .foreignRunRejections;
            // The map is kept AND summed, from the same pass: two readings of one
            // fact, never two facts that can disagree.
            const counts: Record<string, number> = {};
            let total = 0;
            if (typeof refused === "object" && refused !== null) {
              for (const [reason, n] of Object.entries(
                refused as Record<string, unknown>,
              )) {
                // `Number.isInteger`, NOT `isFinite` — the SAME predicate the other
                // side of this boundary applies (convex/lib/foreignRunRefusals.ts:65).
                // A count of 1.5 is not a count; accepted here and refused there, it
                // went into the TOTAL the bridge reports while vanishing from the
                // per-reason breakdown Convex keeps, so the two readings of one fact
                // disagreed — which is exactly what keeping them in one pass was
                // meant to prevent.
                if (typeof n !== "number" || !Number.isInteger(n) || n <= 0) continue;
                counts[reason] = (counts[reason] ?? 0) + n;
                total += n;
              }
            }
            this.pendingForeignRunRejections = total;
            this.pendingForeignRunRefusalCounts = counts;
          }
          this.hasPendingFinal = true;
          break;
        }
        case "run.status": {
          const status = asString(event.status);
          const mapped = TERMINAL_STATUS[status];
          if (mapped !== undefined) {
            await this.flushFinal(mapped);
          }
          // Intermediate statuses (working/running/compacting) have no schema
          // representation -> dropped.
          break;
        }
        case "turn.phase": {
          // A live processing phase the PROVIDER discovered (G-20). Convex
          // allowlists the value, so an unknown one is dropped there rather than
          // trusted here.
          //
          // AWAITED, unlike the other setPhase callers: `setPhase` bypasses the
          // writer's per-message chain, so two quick transitions (an approval
          // `requested` immediately `resolved`) are independent fire-and-forget
          // POSTs that can land out of order — the stale label would then stick
          // for the rest of the reply (codex P2). Best-effort: a label must
          // never fail a turn.
          {
            const ph = asString(event.phase);
            if (ph) {
              // The back-off counter rides ALONG the phase rather than being
              // re-derived downstream: a label recomposed from a second source
              // is how a fact goes stale in the next normalizer.
              // Re-read here, not trusted from the normalizer: every provider's events
              // pass through this sink, and the counter's contract is the label's.
              const retry = readTurnRetry(event.retry);
              // A retry clear may only remove the retry: see the normalizer's
              // `clearRetryingPhase`. Carried as a flag rather than a second phase
              // name so Convex's allowlist stays the single vocabulary.
              const onlyIfRetrying = event.onlyIfRetrying === true;
              try {
                // An OWED back-off clear goes first. The normalizer consumes its flag
                // when it emits the clear, so a POST that never landed was never tried
                // again and the "retrying 2/10" label stayed for the rest of the turn
                // (raised in review). Re-sending on the next phase event costs one
                // extra request after a failure and nothing at all otherwise.
                if (this.retryClearOwed && !onlyIfRetrying) {
                  const ok = await this.writer.setPhase?.(
                    messageId,
                    "generating",
                    undefined,
                    true,
                  );
                  if (ok !== false) this.retryClearOwed = false;
                }
                const landed = await this.writer.setPhase?.(
                  messageId,
                  ph,
                  retry,
                  onlyIfRetrying,
                );
                if (onlyIfRetrying) this.retryClearOwed = landed === false;
              } catch (e) {
                console.error(
                  "[sink] phase not recorded (non-fatal):",
                  errForLog(e),
                );
              }
            }
          }
          break;
        }
        case "plan": {
          // NATIVE work plan (G-22): the SAME part the `update_plan` tool path
          // writes, from the gateway's own stream. Deliberately NOT counted as a
          // tool call or a plan ADVANCE — it is a snapshot of the plan, not a
          // step completion, and the spawn/yield gates read those counters.
          {
            const plan = (event as { plan?: unknown }).plan;
            if (plan && typeof plan === "object") {
              await this.writer.addPlanPart?.(
                messageId,
                plan as Parameters<
                  NonNullable<typeof this.writer.addPlanPart>
                >[1],
              );
            }
          }
          break;
        }
        case "plan.advance": {
          // Item-derived update_plan on a DELIVERY run (no tool frames on the
          // wire — see the normalizer's item branch). Counted here, applied
          // once at flushFinal: only the turn's END knows whether the chain
          // continued (a further spawn) or the pipeline settled.
          this.planAdvancesThisTurn++;
          // The inferred part is written at the terminal, but it is CAUSED here.
          // Stamping it at the finalize would let it outrank a clear received in
          // between, which is the ordering this exists to get right.
          this.lastPlanAdvanceStamp = TurnSink.recvStamp(event);
          break;
        }
        case "context.compaction": {
          this.writer.setPhase?.(messageId, "compacting");
          // The gateway summarized this session's older context during the turn
          // (see core/events.ts). Persist ONE user-facing marker part — it both
          // explains a long "Réflexion…" wait live (parts stream to the UI) and
          // stays in the thread as the honest "context was optimized" note.
          // Content-free: phase + timestamp only, never the summary.
          const phase = asString(event.phase) || "preflight";
          // ONE marker per turn — but the VERDICT wins over the announcement
          // (codex P1). The explicit-compaction flow emits `midturn` at
          // `phase:"start"` and only learns at `phase:"end"` whether the gateway
          // actually compacted; a first-wins rule would drop the `failed`
          // verdict and leave the neutral "context was optimized" note on a
          // session that never shrank. Convex upserts the compaction part on
          // (message, kind, announceRun) — see stream.addPart — so the upgrade
          // REPLACES the marker instead of stacking a contradictory second one.
          // A verdict may upgrade an ANNOUNCEMENT of the same compaction
          // (`midturn`) — never a `preflight` marker (codex P2): that one records
          // a DIFFERENT compaction which actually COMPLETED before the prompt
          // (detected by session-id rotation), so replacing it with a failure
          // would tell the user the conversation was never compacted when it
          // was. In that case the display keeps the truth it already has and the
          // dropped verdict goes to the operator log (never silent — the richer
          // signal rides the context lot that reworks the pressure trace).
          const canUpgrade =
            phase === "failed" && this.compactionPhase === "midturn";
          if (this.compactionPhase === null || canUpgrade) {
            this.compactionPhase = phase;
            await this.writer.addCompactionPart(messageId, {
              kind: "compaction",
              phase,
              at: Date.now(),
              // The marker can finally say WHY (G-09), or stay silent about the
              // cause when the gateway's account did not reach us — instead of
              // wording that implied a pre-emptive compaction either way.
              ...(this.compactionReason !== null
                ? { reason: this.compactionReason }
                : {}),
            });
          } else if (phase === "failed") {
            console.log(
              `[sink] compaction verdict FAILED not shown: a "${this.compactionPhase}" marker already records a completed compaction on this turn`,
            );
          }
          break;
        }
        case "agent.activity": {
          // Child observation (persisted by the SubAgentObserver, not here) —
          // but it PROVES the delegated work is alive: refresh the parent's
          // awaiting-subagents phase/heartbeat (throttled) so the watchdog
          // never orphans a silent parent whose child still works (codex P2).
          const nowMs = Date.now();
          // Correlate to THIS turn's children (same predicate as the empty-
          // result exemption): a PREVIOUS turn's chatty child must not keep a
          // stuck current turn alive forever (codex P2).
          const childKey =
            typeof (event as { childSessionKey?: unknown }).childSessionKey ===
            "string"
              ? String((event as { childSessionKey?: unknown }).childSessionKey)
              : null;
          const belongsToThisTurn =
            (childKey !== null && this.spawnedChildKeysThisTurn.has(childKey)) ||
            // An INCOMPLETE set cannot rule a child out (codex P3): past the cap a
            // key we never recorded would read as "not ours" and finalize the parent
            // empty while that child was still working. Truncated ⇒ fall back to the
            // permissive rule, exactly as when no key was captured at all.
            (this.spawnCalledThisTurn &&
              (this.spawnedChildKeysThisTurn.size === 0 ||
                this.spawnedKeysTruncated));
          if (
            this.turnActive &&
            messageId !== null &&
            belongsToThisTurn &&
            nowMs - this.lastChildHeartbeatMs >= 60_000
          ) {
            this.lastChildHeartbeatMs = nowMs;
            this.writer.setPhase?.(messageId, "awaiting_subagents");
          }
          break;
        }
        case "openclaw.frame":
        default:
          // Deprecated raw passthrough / unknown -> not persisted.
          break;
      }
    }
  }

  /** Emit the buffered final via writer.finalize(); ends the turn. */
  /** Flatten every string reachable in a tool payload into the turn's
   *  artifact bag (bounded — older chunks stay, overflow is dropped: the
   *  filename of a rescue-worthy file appears in the SAME call that created
   *  it, so early chunks are the valuable ones). */
  private noteTurnArtifacts(...values: unknown[]): void {
    const CAP = 512 * 1024;
    // FIFO walk (never LIFO): tool ARGS come before a possibly huge OUTPUT —
    // the filename of a rescue-worthy file usually rides the args (codex P2).
    const queue = [...values];
    let head = 0;
    while (head < queue.length) {
      if (this.turnArtifactBytes >= CAP) return;
      const v = queue[head++];
      if (typeof v === "string") {
        if (v === "") continue;
        // Truncate to the remaining budget: one multi-megabyte tool output
        // must not blow past the announced cap (codex P2).
        const room = CAP - this.turnArtifactBytes;
        const chunk = v.length > room ? v.slice(0, room) : v;
        this.turnArtifactChunks.push(chunk);
        this.turnArtifactBytes += chunk.length;
      } else if (Array.isArray(v)) {
        queue.push(...v);
      } else if (typeof v === "object" && v !== null) {
        queue.push(...Object.values(v));
      }
    }
  }

  /** TRUE when the turn's artifacts name `name` — the outbound scan's
   *  containment predicate. WHOLE-name match: `report.pdf` inside
   *  `annual-report.pdf` is another file (codex P1), so the char before the
   *  hit must not be filename material, and the char after must not extend
   *  it (an extension continuation like `.old` refuses; a sentence period
   *  does not). */
  private turnNames(name: string): boolean {
    if (name === "") return false;
    return this.turnArtifactChunks.some((c) => chunkNamesFile(c, name));
  }

  private finalizeInFlight = false;

  private async flushFinal(status: FinalizeStatus): Promise<void> {
    const messageId = this.messageId;
    if (messageId === null || !this.turnActive) {
      return;
    }
    this.turnActive = false;
    this.finalizeInFlight = true;
    try {
      await this.flushFinalInner(messageId, status);
    } finally {
      this.finalizeInFlight = false;
    }
  }

  private async flushFinalInner(
    messageId: string,
    status: FinalizeStatus,
  ): Promise<void> {
    // DETERMINISTIC outbound media — PHASE 1 (DETECT, fast, no upload): list any
    // file the agent dropped in the outbound dir this turn (LLM omitted MEDIA:,
    // or an explicit delivery lost a readiness race). Runs first so the
    // text-first gate below knows the FULL media set. Best-effort.
    let scanHost: (() => Promise<void>) | null = null;
    let scanCandidates = 0;
    // PROJECTION `on` (final design step 4): no file from the live side either — the
    // outbound directory's files reach a bubble only through the rows that carry them.
    if (this.outboundScan && !this.liveFilesOff) {
      try {
        // The reply text is part of the turn's artifacts too (an agent that
        // wrote "j'ai produit rapport.pdf" without MEDIA: still names it).
        // Pushed DIRECTLY, bypassing the cap: an early oversized tool-args
        // chunk must never starve the final reply out of the correlation
        // (codex P2). Bounded on its own.
        const replyArtifact = this.hasPendingFinal ? this.pendingFinalText : "";
        if (replyArtifact !== "") {
          this.turnArtifactChunks.push(replyArtifact.slice(0, 64 * 1024));
        }
        const r = await this.outboundScan(
          messageId,
          this.chatId,
          this.turnStartMs,
          this.hostedThisTurn,
          (name) => this.turnNames(name),
          this.turnRunId,
          this.projection,
        );
        scanHost = r.host;
        scanCandidates = r.candidates.length;
        // The predicate is consumed at DETECT time (candidates are already
        // filtered) — release the bag now instead of holding up to the cap
        // across an idle session until the next turn (codex P2).
        this.turnArtifactChunks = [];
        this.turnArtifactBytes = 0;
      } catch (e) {
        console.error(
          "[outbound-scan] detect skipped (non-fatal):",
          errForLog(e),
        );
      }
    }
    // TEXT-FIRST: write the reply text VISIBLY before waiting on any media upload
    // (explicit MEDIA: OR a scan candidate), so an attachment never gates the
    // text (report ms70hx1c… 2026-07-05). Status stays `streaming` until
    // writer.finalize() below (busy window unchanged). Gated on ACTUAL media
    // this turn — a normal (no-media) turn writes its text once, at finalize,
    // with no extra op.
    const earlyText = this.hasPendingFinal ? this.pendingFinalText : "";
    if (
      (this.hasPendingMedia || scanCandidates > 0) &&
      status === "complete" &&
      earlyText
    ) {
      try {
        await this.writer.setSnapshot(messageId, earlyText, undefined, "early_text_media", ...this.tailOpts());
      } catch (e) {
        console.error(
          "[sink] early text snapshot failed (non-fatal):",
          errForLog(e),
        );
      }
    }
    // Await the explicit media chain, THEN host the scan candidates (PHASE 2):
    // hosting re-checks hostedThisTurn so a file the chain already attached is
    // deduped, while a failed/undelivered file is rescued. Media never dropped;
    // the message finalizes complete only once every part has landed.
    //
    // BOUNDED (G-31): "once every part has landed" must not become "never". Each
    // upload is capped in the writer, but a chain of them — or one wedged before
    // its own deadline — still held a reply that was already written, and the
    // reader watched "Generating…" until the 12-minute watchdog. Past this budget
    // the TEXT is finalized and the missing attachment becomes a media diagnostic:
    // an answer with a missing file beats no answer at all. The chain is not
    // cancelled — a late attach still lands on the message.
    // ONE deadline for the whole media phase (uploads THEN the rescue scan).
    const mediaDeadlineAt = Date.now() + TurnSink.MEDIA_CHAIN_BUDGET_MS;
    const mediaSettled = await this.awaitWithinMediaBudget(
      this.mediaChain,
      mediaDeadlineAt,
      "media chain",
    );
    // The rescue scan exists to host files the chain did NOT attach — it decides by
    // reading the dedup set. While the chain is still in flight that set is not yet
    // the answer, so rescuing now would attach a second copy of a file whose upload
    // is simply slow: two parts, two storage objects, for one file (codex P2). A
    // missed rescue is recoverable; a duplicated attachment is what the user sees.
    if (scanHost && !mediaSettled) {
      console.error(
        `[outbound-scan] skipped: media still in flight past the budget (chat=${this.chatId})`,
      );
    }
    if (scanHost && mediaSettled) {
      try {
        // Bounded on the SAME budget: several stalled scan uploads run sequentially,
        // and the reply must not depend on their total.
        await this.awaitWithinMediaBudget(
          scanHost(),
          mediaDeadlineAt,
          "outbound-scan hosting",
        );
      } catch (e) {
        console.error(
          "[outbound-scan] host skipped (non-fatal):",
          errForLog(e),
        );
      }
    }
    // EMPTY-RESULT guard: a COMPLETE turn with NO reply text AND no media
    // actually attached (hostedThisTurn drained after the media chain above) —
    // yet the agent WORKED (tool calls or an attempted MEDIA:) — is a silent
    // blank bubble. Surface it as an actionable error (never overriding a real
    // error already buffered). The `hostedThisTurn` check is AFTER the media
    // chain, so a media that DROPPED not_found downstream correctly counts as
    // "nothing delivered" (report ms7b5j…).
    // A held gate remnant that never diverged NOR matched the full sentinel
    // (e.g. an abort after 3 chars): it is part of the streamed reply — flush
    // it so the fallback text is complete. A full-sentinel hold stays unwritten.
    if (
      this.sentinelGate !== null &&
      this.sentinelGate.trim() !== "" &&
      this.sentinelGate.trim() !== "NO_REPLY"
    ) {
      try {
        await this.writer.appendDelta(messageId, this.sentinelGate, ...this.tailOpts());
      } catch {
        /* best-effort — the final text below still carries the full reply */
      }
    }
    this.sentinelGate = null;
    let replyText = this.hasPendingFinal ? this.pendingFinalText : "";
    // The NO_REPLY protocol sentinel is SILENCE, not content: a top-level
    // model reply of exactly the sentinel must neither render nor count as
    // visible work — it falls through to the zero-work guard below instead of
    // settling a bubble that literally shows "NO_REPLY" (codex P2).
    const sentinelOnly = replyText.trim() === "NO_REPLY";
    if (sentinelOnly) replyText = "";
    // THE HAND-OFF'S OWN WORDS. A parent that yields answers nothing of its own,
    // so the bubble arrived with a plan card, a sub-agent card and not one
    // sentence — while the agent HAD written the sentence, into
    // `sessions_yield.acknowledgment`, for exactly this moment (prod report
    // 2026-09-20: "Les trois propositions de la page 4 sont en préparation. Je te
    // les livre ici après contrôle." — never shown).
    //
    // ONLY when the reply is otherwise empty, which is the condition upstream's
    // own description states ("an otherwise-silent … parent turn"): text the model
    // actually wrote always wins, and the acknowledgment never appends to it.
    // (Queue mode: a tail the gateway retired whole is no silence — the rows hold the
    // reply, and `complete` says what it was.)
    if (
      replyText.trim() === "" &&
      (this.pendingFinalComplete ?? "").trim() === "" &&
      this.yieldAcknowledgment !== null
    ) {
      replyText = this.yieldAcknowledgment;
    }
    let effectiveStatus = status;
    let effectiveError = this.pendingFinalError;
    let effectiveErrorKind = this.pendingFinalErrorKind;
    // A RETRYABLE provider failure on a turn that already GENERATED media it
    // never delivered (native imageGeneration billed, delivery lost): the
    // auto-retry would re-bill that generation (codex P1 — the undelivered
    // signal is trace-only, invisible to the Convex gates). Reclass to the
    // WORKED-but-undelivered class (non-retryable, honest delivery-failure
    // card); the provider error text stays as the detail.
    if (
      effectiveErrorKind === "provider_internal" &&
      this.pendingMediaGeneratedUndelivered
    ) {
      effectiveErrorKind = EMPTY_RESPONSE_CODE;
    }
    // A `context_length` on a turn whose session was JUST compacted is not the wall
    // it looks like: the prompt that overflowed was assembled before the shrink took
    // effect, or the shrink was not quite enough. Name it distinctly so Convex can
    // re-dispatch it ONCE under the zero-content gates (turnRetry) instead of
    // handing the user a dead end. An un-compacted overflow keeps `context_length`:
    // retrying it would fail identically and cost the user another wait.
    if (effectiveErrorKind === "context_length" && this.compactedBeforeSend) {
      effectiveErrorKind = "context_length_compacted";
    }
    // A DELIVERY run's terminal `aborted` with nothing streamed is the gateway
    // closing a TOOL-ONLY continuation turn (measured live 2026.7.1: an
    // announce turn that only ran update_plan/sessions_spawn ends
    // state=aborted with no content) — never a user stop on visible work.
    // Fold it to complete so a bubble the turn merged into keeps its settled
    // look (its parts stay). A real abort of streamed text keeps aborting.
    if (
      status === "aborted" &&
      isDeliveryRunId(this.turnRunId) &&
      !this.userAbortThisTurn &&
      !this.sawVisibleText &&
      replyText.trim().length === 0 &&
      effectiveError === null
    ) {
      effectiveStatus = "complete";
    }
    // A GATEWAY-initiated abort of a REAL turn that produced NOTHING was once flagged
    // here (`gatewayPreempted` — live prod 2026-07-21 on a 2026.7.x gateway: a queued
    // follow-up dispatched, was aborted 19 s in with stopReason "rpc", and the
    // sub-agent's announce started 4 s later; the user's message was silently
    // consumed — an incident ATTRIBUTED to the announce race by its timing, never
    // proven by a frame) so that Convex re-parked the outbox row for one automatic
    // re-dispatch (convex/preemptRepark.ts). The flag is NOT minted any more, on any
    // gateway version (decided 2026-09-14):
    //   - from 2026.8.1 no announce-kill mechanism was found on the production paths
    //     read at the instructed tags (docs/UPSTREAM_INTERPRETATION.md §2: one-slot
    //     session lane, non-supersedable stopped handles, active-wake injection; a live
    //     observation on 2026.9.4 is consistent with it), while known deliberate causes
    //     of a zero-content abort do exist — an interrupt queue mode, a rollover, a
    //     restart, an archive/delete, a timeout, a chat.abort from another client (not an
    //     exhaustive list) — and re-dispatching a turn one of those causes ended would
    //     undo it;
    //   - before 2026.8.1 no frame tells the announce kill apart: "rpc" is the DEFAULT
    //     stop reason of that gateway (upstream v2026.7.1 gateway/server-methods/chat.ts
    //     `abortStopReason ?? "rpc"` on the active run, agent.ts
    //     `resolveAbortedAgentStopReason`) and the one a chat.abort from another client
    //     carries (chat.ts `abortOrigin: "rpc", stopReason: "rpc"`; `abortOrigin` never
    //     reaches the wire), and a recently finished child is a temporal correlation,
    //     not a cause.
    //     A re-dispatch on that shape acts on a supposition, which this bridge does not
    //     do: the turn keeps the honest aborted card. What IS established is only that
    //     the mechanism the incident was attributed to was not found on the production
    //     paths read from 2026.8.1 — not that it was the cause on 7.x.
    // The finalize contract still carries the field for older peers; the Convex ingest
    // ignores it, so an older bridge cannot trigger the re-dispatch either.
    if (
      status === "complete" &&
      // PROJECTION `on`: no verdict at all. A run that ended with nothing visible shows
      // nothing, like the Control UI (CU-21) — the finalize below removes an empty
      // bubble — and is never re-run (I4: the gateway held that input).
      !this.projection &&
      // DELIVERY runs are exempt: their tool-only turns legitimately end with
      // no text of their own (the item-derived cards ARE the content, and the
      // turn usually merged into an already-complete bubble) — the guard
      // would misread every one of them as an empty response.
      !isDeliveryRunId(this.turnRunId) &&
      effectiveErrorKind === null &&
      replyText.trim().length === 0 &&
      (!this.sawVisibleText || sentinelOnly) &&
      // An EXPLICIT hand-off (sessions_yield): the parent deliberately answers
      // nothing — the child announces later. Unambiguous, and it catches the
      // ASYNC case the child-key intersection below cannot (the child ran after
      // the yield, so no child key was on THIS turn's wire — live prod denis
      // 2026-07-10, falsely flagged empty_response).
      !this.yieldCalledThisTurn &&
      // A background task was STARTED this turn (async tool ack): the reply
      // arrives later as the task's correlated delivery run — a silent end
      // here is the async pattern, not an empty response.
      !this.asyncTaskStartedThisTurn &&
      // A child SPAWNED BY THIS TURN was observed working (intersection of the
      // turn's own spawn results with the observed child keys): the parent
      // ending silent is the ANNOUNCE pattern (reply arrives as a spontaneous
      // turn) — keep the pre-0.34 contract, never an error card (ms79rj0e…).
      !(
        this.pendingObservedChildKeys.some((k) =>
          this.spawnedChildKeysThisTurn.has(k),
        ) ||
        // INCONCLUSIVE beats a wrong verdict (codex P2): child activity WAS observed,
        // the turn DID spawn, and one side of the intersection was truncated by its
        // cap — so a missing key proves nothing, and the cost of being wrong is an
        // error card on a parent that legitimately delegated a silent reply. A cap
        // must bound memory, never decide a turn. Activity is still required: with
        // none observed at all, "empty" remains the honest verdict.
        (this.spawnCalledThisTurn &&
          this.pendingObservedChildKeys.length > 0 &&
          (this.spawnedKeysTruncated ||
            this.pendingObservedChildKeysTruncated)) ||
        // Fallback (gateway variance: spawn result without a child key): the
        // turn CALLED the spawn tool and SOME child activity was observed —
        // ONLY when no key could be extracted at all. When keys WERE extracted,
        // the intersection above is the sole judge (a stale old child must not
        // ride a failed intersection through this fallback — codex).
        (this.spawnCalledThisTurn &&
          this.spawnedChildKeysThisTurn.size === 0 &&
          this.pendingObservedChildKeys.length > 0)
      ) &&
      this.hostedThisTurn.size === 0 &&
      this.widgetsLandedThisTurn === 0
      // No "the agent WORKED" requirement anymore: a top-level turn the
      // gateway closes CLEANLY with zero content and zero activity (a silent
      // NO_REPLY reply, an end-of-run grace with nothing) rendered as a
      // SILENT empty complete bubble — the user cannot tell a failure from
      // "nothing to say" (live prod 2026-07-19 ×3: 7-8 min thinking runs all
      // settled empty; reproduced live 2026-07-20 with the NO_REPLY
      // sentinel). Every legitimate silent class is already exempted above
      // (delivery/announce runs, yield hand-off, async task start, observed
      // children, private ack, media in flight).
    ) {
      effectiveStatus = "error";
      const zeroWork =
        this.toolCallCount === 0 &&
        !this.hasPendingMedia &&
        scanCandidates === 0 &&
        !this.pendingMediaGeneratedUndelivered;
      if (zeroWork) {
        // Clean close with nothing at all (the Fabien signature, prod
        // 2026-07-19 ×3; reproduced live 2026-07-20 via NO_REPLY) — the ONLY
        // auto-retryable empty class (zero work = re-running bills nothing).
        effectiveError = SILENT_RESPONSE_TEXT;
        effectiveErrorKind = SILENT_RESPONSE_CODE;
      } else if (this.pendingMsgtoolArgsUnreadable) {
        // NAMED cause (P8): the reply mechanism ran, its arguments were
        // unreadable, and the transcript recovery found nothing either. Never
        // the auto-retryable silent class — the agent worked and billed.
        effectiveError = MSGTOOL_UNREADABLE_TEXT;
        effectiveErrorKind = MSGTOOL_UNREADABLE_CODE;
      } else {
        effectiveError = EMPTY_RESPONSE_TEXT;
        effectiveErrorKind = EMPTY_RESPONSE_CODE;
      }
    }
    if (this.planAdvancesThisTurn > 0) {
      // Apply the delivery turn's plan movement now that the chain outcome is
      // known: a turn that spawned a further child advances one step per
      // update_plan call; a turn that spawned nothing may settle the plan
      // (Convex checks that no child is still running). Best-effort — a plan
      // estimation must never break the finalize.
      try {
        await this.writer.advancePlanPart?.(
          messageId,
          this.planAdvancesThisTurn,
          // Settle only when update_plan was the turn's ONLY tool activity
          // AND the turn closed successfully: any other call (spawn, async
          // generation, exec) may be the next link of the chain — its item
          // carries no taskId/childSessionKey, so no engagement row exists
          // yet for Convex's idle check — and an errored/aborted close must
          // never mark the whole plan done (codex P2). The one-step advances
          // themselves stand: their update_plan calls DID complete.
          this.otherToolCallsThisTurn === 0 && effectiveStatus === "complete",
          // The stamp of the advance that CAUSED it — not this terminal. An
          // advance received before a clear must not outrank that clear just
          // because it is applied after it (src/chat/planView.ts).
          this.lastPlanAdvanceStamp,
        );
      } catch (e) {
        console.error(
          "[sink] plan advance failed (non-fatal):",
          errForLog(e),
        );
      }
    }
    // ANTI-SPINNER (W5 confinement): close every card still RUNNING. Convex
    // upserts tool parts on (message, toolCallId), so this patches the card in
    // place — the reader sees the tool stop, not a second card. Placed HERE, at
    // the very end, because it must read the EFFECTIVE outcome (codex P2): a
    // clean gateway terminal that the empty-response guard reclassifies as an
    // error would otherwise show the unfinished tool as a success next to a
    // failed reply. Best-effort: a spinner outliving its turn is a worse failure
    // than a card closed without its result.
    if (this.openToolCards.size > 0) {
      // A SYNTHETIC close (a silence deadline, a deferred terminal that never
      // arrived) confirms nothing about the tool either: painting the card green
      // would report a success the gateway never reported.
      const syntheticClose =
        this.pendingDiagFinalizeCause !== null &&
        AUTO_CLOSE_CAUSES.has(this.pendingDiagFinalizeCause);
      const closingPhase =
        effectiveStatus === "complete" && !syntheticClose ? "completed" : "error";
      console.log(
        `[sink] closing ${this.openToolCards.size} tool card(s) the gateway never finished`,
      );
      for (const [cardId, running] of this.openToolCards) {
        try {
          await this.writer.addToolPart(this.cardMessage(cardId, messageId), {
            ...running,
            phase: closingPhase,
          });
        } catch (e) {
          console.error(
            "[sink] open tool card not closed (non-fatal):",
            errForLog(e),
          );
        }
      }
      this.openToolCards.clear();
    }
    // The error string (if any) was buffered from message.final; on a clean turn
    // it is null. lifecycle:error finalizes with both partial text + error.
    // ONE derivation of the turn's failure class, applied to the DURABLE field and
    // to the stats plane below alike. The fallback used to live only on the stats
    // call twelve lines down, so the ephemeral plane knew a class the persisted
    // message did not — and `unknown` is what every reader saw.
    if (
      effectiveStatus === "error" &&
      effectiveErrorKind === null &&
      // NOTHING reported a cause — no class AND no prose. A turn whose failure text
      // IS the cause (the promoted `Error: <detail>` prose, G-42) is deliberately
      // left unclassed: the user reads the reason, and a wall like an invalid model
      // must never be filed as "unexplained". Naming those would be a lie about our
      // own reporting, and would bury the real hole this code exists to count.
      (effectiveError ?? "").trim().length === 0
    ) {
      effectiveErrorKind = UNCLASSIFIED_ERROR_CODE;
      // NO synthetic prose. The code is the whole statement, and the UI turns it into
      // a LOCALIZED headline (`ERROR_CODE_LABEL`); anything else in `error` is shown
      // BELOW it as a technical detail (`errorDetailView`: detail = text ≠ code), so
      // an invented English sentence would appear under its own French translation,
      // saying the same thing twice in two languages. `effectiveError` is empty here
      // by construction — the guard above requires it — so leaving it alone is also
      // the honest thing: we have nothing to add.
    }
    await this.writer.finalize(
      messageId,
      effectiveStatus,
      replyText,
      effectiveError,
      effectiveErrorKind,
      // Discard the live-stream fallback whenever the reply was the SENTINEL
      // (even on a turn that worked — yield/tool then NO_REPLY, codex P2), the
      // turn classed SILENT (its stream holds only noise/whitespace, which
      // would also block the auto-retry via finalTextLen>0), or the PROVIDER
      // marked the streamed text as noise (promoted Hermes failure prose —
      // codex P1: without the flag the prose survives as the reply via the
      // stream fallback and blocks the retry). Atomic with the finalize.
      {
        ...(sentinelOnly ||
        effectiveErrorKind === SILENT_RESPONSE_CODE ||
        this.pendingDiscardStream
          ? { discardStreamText: true }
          : {}),
        ...(this.pendingClearProviderSession !== null
          ? { clearProviderSession: this.pendingClearProviderSession }
          : {}),
        ...(this.pendingRecoverableSession &&
        this.pendingClearProviderSession !== null
          ? { recoverableSession: true }
          : {}),
        // WHY this turn closed, stored WITH the turn. It rode the pressure trace
        // alone — which expires while the message it explains does not, and which
        // fires only on pre-send pressure or an AUTO_CLOSE cause, so an ordinary
        // `gateway_final` was computed and persisted nowhere at all. Passed on
        // EVERY terminal, success included: a turn that ended well is exactly the
        // one whose verdict the trace channel skipped.
        ...(this.pendingDiagFinalizeCause !== null
          ? { finalizeCause: this.pendingDiagFinalizeCause }
          : {}),
        ...(this.projection && effectiveStatus === "complete" ? { dropIfEmpty: true } : {}),
        ...(this.inTailMode ? { tail: true as const } : {}),
        ...(this.inTailMode && this.pendingKeepText && replyText === "" ? { keepText: true as const } : {}),
        ...(this.inTailMode && this.pendingFinalComplete !== null
          ? { retired: true as const, complete: this.pendingFinalComplete }
          : {}),
        ...(this.inTailMode && this.pendingFinalRows !== undefined ? { rows: this.pendingFinalRows } : {}),
      },
    );
    this.lastSettled = { messageId, runId: this.turnRunId, text: replyText };
    // A visible task-delivery run also settles its engagement here (the
    // Convex-side settle on startAssistant covers the merge path; this one is
    // the belt for a delivery that opened its own bubble).
    await this.settleTaskDeliveryEngagement();
    // Stats: a turn that ends in ERROR (never a user abort) counts as a
    // downstream failure on its target — AFTER the finalize so a stats throw
    // can never break the turn lifecycle.
    if (effectiveStatus === "error") {
      try {
        // By the time we get here a kind-less error NECESSARILY carries prose: the
        // guard above named the prose-less case, and only the prose case is left
        // deliberately unclassed (G-42 — the text IS the cause, and a wall like an
        // invalid model must not be auto-retried). So this label keeps saying
        // `gateway_error`: telling the health view "nothing reported a cause" about a
        // turn that explained itself would be the same lie in the other direction.
        this.onTurnError?.(effectiveErrorKind ?? "gateway_error");
      } catch {
        // observability-only — never let stats break a finalize
      }
    }
    // Context-pressure trace (Inc 2): one content-free record per turn — the
    // pre-turn fill counters + whether the gateway compacted. Fire-and-forget
    // AFTER finalize so observability never delays the visible reply; a write
    // failure only loses the trace, never the turn.
    if (
      this.pressure !== null ||
      this.compactionPhase !== null ||
      // Either error-class channel triggers the trace: the message's own
      // errorKind, OR the trace-only diagnostic kind (a post-reply failure
      // finalizes COMPLETE with errorKind null — the diag channel is then the
      // only copy of the class; codex P2).
      this.pendingFinalErrorKind === "context_length" ||
      this.pendingDiagErrorKind !== null ||
      // The new diagnostics (terminal stopReason / post-turn usage) must also
      // trigger the trace: a spontaneous turn has no pre-turn describe, and
      // its telemetry would otherwise be silently dropped (codex P2).
      this.pendingDiagStopReason !== null ||
      this.pendingDiagUsage !== null ||
      // Same reasoning for a gateway-TRUNCATED final: it is the direct answer to
      // "why does this reply stop mid-sentence", and it must ship even on a turn
      // with no other diagnostic.
      this.pendingTruncatedFinals > 0 ||
      this.pendingForeignRunRejections > 0 ||
      // Terminal metadata with nothing else to ride on (codex P2): a spontaneous
      // turn has no pre-send pressure, and these fields exist precisely to make a
      // partial terminal observable — computed and then never shipped would be
      // the opposite of the fix.
      this.pendingDiagTimeoutPhase !== null ||
      this.pendingDiagProviderStarted !== null ||
      this.pendingDiagAborted ||
      // A silence AUTO-close (recv/empty_final/lifecycle_end/compaction timeout,
      // private_ack grace) warrants a trace even with no pre-send pressure — it
      // is the exact diagnostic the launch bug hinges on. A NORMAL gateway
      // terminal does NOT force a trace (finalizeCause just rides one already
      // firing), so the common path keeps its writer-call sequence.
      (this.pendingDiagFinalizeCause !== null &&
        AUTO_CLOSE_CAUSES.has(this.pendingDiagFinalizeCause))
    ) {
      const turnOrigin = this.dispatchOutboxId !== null ? "dispatch" : "gateway_initiated";
      const body: Parameters<ConvexWriter["recordGatewayPressure"]>[2] = {
          totalTokens: this.pressure?.totalTokens ?? null,
          contextTokens: this.pressure?.contextTokens ?? null,
          // Session-cumulative cost BEFORE this turn (sessions.describe): the
          // delta between consecutive turns' traces IS the per-turn cost.
          costUsd: this.pressure?.costUsd ?? null,
          // The send path's OWN reading, with the figure it came from. Sent
          // whenever there WAS a pre-send describe — including as an explicit
          // null, which means "the send path looked and could not tell". Convex
          // must not answer that with a raw ratio of its own: omission means an
          // older bridge, `null` means a measured UNKNOWN, and the two get
          // different treatment there.
          ...(this.pressure !== null
            ? {
                fillPct: this.pressure.fillPct ?? null,
                fillSource: this.pressure.fillSource ?? null,
                model: this.pressure.model ?? null,
              }
            : {}),
          toolCalls: this.toolCallCount,
          // WHERE the counters above came from, and WHO started the turn. A
          // gateway-initiated run (an announce/requester-settle delivery, a talk
          // consult) opens with no pre-send describe and the gateway stamps no usage
          // on its agent events, so its counters are null BY CONSTRUCTION — said so,
          // rather than left to read as lost telemetry. Never backfilled from an older
          // describe: that would be another session state presented as this turn's.
          pressureSource: this.pressure !== null ? "presend_describe" : "absent",
          turnOrigin,
          // How many sequence reports the gateway sent about this turn's runs
          // (absent when none). Not frames lost: see EVENT_GATEWAY_SEQ_REPORT.
          ...(this.gatewaySeqReportsThisTurn > 0
            ? { gatewaySeqReports: this.gatewaySeqReportsThisTurn }
            : {}),
          ...(this.pendingTruncatedFinals > 0
            ? { finalTruncated: this.pendingTruncatedFinals }
            : {}),
          ...(this.pendingForeignRunRejections > 0
            ? {
                foreignRunsRefused: this.pendingForeignRunRejections,
                // Raw, as the normalizer named them. Convex allowlists the
                // vocabulary, so an unreviewed reason never reaches storage —
                // the same split `compactionReason` uses.
                foreignRunRefusalCounts: this.pendingForeignRunRefusalCounts,
              }
            : {}),
          compaction: this.compactionPhase,
          // The CAUSE, allowlisted upstream of here. Absent = the gateway's own
          // account never reached us: an operator reading this trace must see
          // "unknown", not infer a threshold compaction (G-09).
          ...(this.compactionReason !== null
            ? { compactionReason: this.compactionReason }
            : {}),
          ...(this.compactionRefused ? { compactionRefused: true } : {}),
          // The STABLE failure class for the diagnostic channel: the gateway's own
          // errorKind when it sends one, otherwise a class the bridge's classifier
          // minted from the sentence. "context_length" here is the HARD-overflow
          // marker (un-recovered), vs `compaction` = handled silently.
          errorKind: this.pendingDiagErrorKind,
          stopReason: this.pendingDiagStopReason,
          finalizeCause: this.pendingDiagFinalizeCause,
          // Terminal metadata the gateway ships and we used to drop (G-20): a
          // provider-timeout kill now reads as one instead of an unexplained end.
          ...(this.pendingDiagTimeoutPhase !== null
            ? { timeoutPhase: this.pendingDiagTimeoutPhase }
            : {}),
          ...(this.pendingDiagProviderStarted !== null
            ? { providerStarted: this.pendingDiagProviderStarted }
            : {}),
          ...(this.pendingDiagAborted ? { gatewayAborted: true } : {}),
          // REAL post-turn usage when the gateway stamps it on agent events
          // (vs the pre-turn describe counters above) — the delta per turn.
          postTotalTokens: this.pendingDiagUsage?.totalTokens ?? null,
          postInputTokens: this.pendingDiagUsage?.inputTokens ?? null,
          postOutputTokens: this.pendingDiagUsage?.outputTokens ?? null,
          postCostUsd: this.pendingDiagUsage?.estimatedCostUsd ?? null,
        };
      void this.writer
        .recordGatewayPressure(
          this.chatId,
          messageId,
          withPressureTelemetry(body, this.pressure, turnOrigin, {
            gatewayVersion: this.gatewayVersionOf(),
            runOutputTokens: this.pendingDiagOutputTokens,
          }) as typeof body,
        )
        .catch((e) =>
          console.error(
            "[gateway-pressure] trace skipped (non-fatal):",
            errForLog(e),
          ),
        );
    }
    // REAL window usage of this turn -> the chat's context gauge. The
    // sessions.get totalTokens is CUMULATIVE under a context engine (LCM):
    // dividing it by the window read 859% in prod. Fire-and-forget.
    const active = this.pendingDiagUsage?.totalTokens;
    if (active != null && active > 0) {
      void this.writer
        .reportSessionActiveTokens?.(this.chatId, active, Date.now())
        ?.catch((e) =>
          console.error(
            "[session-active-tokens] skipped (non-fatal):",
            errForLog(e),
          ),
        );
    }
  }
}

/**
 * True when a normalized event carries USER-VISIBLE content — the deferred-open
 * trigger for spontaneous turns. Tools and media always show in the UI;
 * text counts only when meaningful (non-empty and not the NO_REPLY protocol
 * sentinel, which the gateway emits to mean "nothing to show the user").
 * Provenance/compaction/diagnostics never justify a message on their own.
 */
function eventIsVisible(event: NormalizedEvent): boolean {
  switch (event.type) {
    case "message.delta":
    case "message.snapshot":
      return meaningfulText(asString((event as { text?: unknown }).text));
    case "message.final": {
      // An ERRORED final counts as visible even with no text: a failed announce
      // must surface as an error banner, never vanish silently (codex P2).
      const ev = event as { text?: unknown; error?: unknown; retired?: unknown; complete?: unknown };
      return (
        meaningfulText(asString(ev.text)) ||
        // Queue mode: a run the gateway retired whole spoke all the same (its rows hold it).
        (ev.retired === true && meaningfulText(asString(ev.complete))) ||
        (ev.error != null && asString(ev.error) !== "")
      );
    }
    case "tool.status":
      // A tool START alone must not open a spontaneous bubble: a NO_REPLY
      // delivery run may do invisible work and end bubble-less (its start is
      // buffered and replayed if a visible event opens the bubble later). The
      // completed/error card keeps the historic open-on-activity behavior.
      return asString((event as { phase?: unknown }).phase) !== "start";
    case "media":
      return true;
    // An inline widget is shown in the bubble exactly like media.
    case EVENT_WIDGET:
      return true;
    case EVENT_REASONING:
      // A WORK NOTE (0.103.0) is shown the moment it lands, as the Control UI shows the
      // agent's commentary between its actions: it opens a deferred bubble like a tool card
      // does (codex pass 5 on 0.103.0 — a preamble alone stayed buffered until the next tool
      // or text). The model's reasoning alone does not: it is not the agent speaking, and a
      // conversation that hides it would get a bubble with nothing to show.
      return (
        (event as { nature?: unknown }).nature === "commentary" &&
        meaningfulText(asString((event as { text?: unknown }).text))
      );
    case "plan":
      // The NATIVE plan stream (G-22) is user-visible work, exactly like the
      // `update_plan` tool card it mirrors — which DOES open a bubble through
      // `tool.status`. Without this a spontaneous run whose only output is a
      // plan update has its event buffered and then discarded at the terminal,
      // so the plan never reaches the thread (codex P2).
      // An EMPTY plan is the opposite case: it exists to hide a stale checklist
      // (a cleared / markdown-only progress card, 2026.8.1+) and the UI shows
      // nothing for it — opening a bubble on it alone would yield a reply that
      // reads "no reply" for a mere checklist removal (codex P2). It still
      // rides along, and merges, when something else opens the bubble.
      return ((event as { plan?: { steps?: unknown[] } }).plan?.steps?.length ?? 0) > 0;
    default:
      return false;
  }
}

function meaningfulText(text: string): boolean {
  const t = text.trim();
  return t.length > 0 && t !== "NO_REPLY";
}

// Anything that can CONTINUE a filename on a Unix filesystem: Unicode
// letters/digits (accented names are common here) plus the usual joiners.
// `~` included (backup suffixes). Everything else — spaces, quotes,
// brackets, slashes, punctuation — delimits (codex P1).
const FILENAME_CHAR = /[\p{L}\p{N}._~-]/u;

/** WHOLE-name occurrence of `name` in `chunk` (see turnNames). Pure.
 *  KNOWN residual: a Unix filename may itself contain spaces/punctuation
 *  ("IFOA Presentation.pdf"), so a foreign file named exactly like the TAIL
 *  of a mentioned space-containing name still whole-matches. Accepted:
 *  reaching it requires an exact tail collision inside the turn's own mtime
 *  window on top of the args-only sourcing — defense in depth, not a proof
 *  of creation (a per-conversation outbound dir would be the real proof;
 *  that is a gateway-side layout change, out of the bridge's hands). */
export function chunkNamesFile(chunk: string, name: string): boolean {
  let from = 0;
  for (;;) {
    const i = chunk.indexOf(name, from);
    if (i < 0) return false;
    from = i + 1;
    const before = i > 0 ? (chunk[i - 1] as string) : "";
    // A filename char right BEFORE the hit means we matched a suffix of a
    // longer name (`annual-report.pdf` vs `report.pdf`). Path separators are
    // fine (`outbound/report.pdf`).
    if (before !== "" && FILENAME_CHAR.test(before)) continue;
    const after = i + name.length < chunk.length ? (chunk[i + name.length] as string) : "";
    if (after === "" || !FILENAME_CHAR.test(after)) return true;
    // A dot may end a SENTENCE ("j'ai produit report.pdf.") — only a dot that
    // CONTINUES into filename material extends the name (`report.pdf.old`).
    if (after === ".") {
      const next = i + name.length + 1 < chunk.length ? (chunk[i + name.length + 1] as string) : "";
      if (next === "" || !FILENAME_CHAR.test(next)) return true;
    }
    // Otherwise the hit extends into a longer name — keep scanning.
  }
}

function asString(value: unknown): string {
  return typeof value === "string" ? value : value == null ? "" : String(value);
}

/** A finite number, or null — diagnostics must never ship NaN/Infinity. */
function asNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function mediaItems(value: unknown): MediaItem[] {
  if (!Array.isArray(value)) {
    return [];
  }
  const items: MediaItem[] = [];
  for (const raw of value) {
    if (
      typeof raw === "object" &&
      raw !== null &&
      typeof (raw as Record<string, unknown>).filename === "string" &&
      typeof (raw as Record<string, unknown>).path === "string"
    ) {
      const obj = raw as { filename: string; path: string; explicit?: unknown };
      items.push({
        filename: obj.filename,
        path: obj.path,
        ...(typeof obj.explicit === "boolean"
          ? { explicit: obj.explicit }
          : {}),
      });
    }
  }
  return items;
}

/** A repère carried by an event (providers/openclaw/row-ledger.ts), as the writer sends it. */
function rowsMarkOf(raw: unknown): RowsMark | undefined {
  if (typeof raw !== "object" || raw === null) return undefined;
  const { through, needed } = raw as { through?: unknown; needed?: unknown };
  if (typeof through !== "number" || !Array.isArray(needed)) return undefined;
  return { through, needed: needed as RowsMark["needed"] };
}
