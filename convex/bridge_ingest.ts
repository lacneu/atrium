// Convex ingest endpoint for the bridge worker (server -> Convex).
//
// WHY THIS EXISTS: the streaming writes live in `internal.stream.*`
// (internalMutation), which the browser CANNOT call and which the public
// ConvexHttpClient cannot call either (admin auth is a private CLI-only path).
// The supported pattern is an authenticated httpAction that holds a secret and
// runs the internal mutations via `ctx.runMutation`. The bridge POSTs one JSON
// `op` per normalized event to `POST /bridge/ingest`.
//
// SECURITY (load-bearing):
//   - `Authorization: Bearer <per-bridge secret>` — resolved by SHA-256 hash to
//     exactly ONE instance (bridgeAuth.by_hash): the writing bridge's identity
//     is PROVEN, never self-asserted, and every write below is authorized
//     against it (cross-gateway targets → 403). PER-BRIDGE ONLY: there is no
//     shared-secret fallback and no mode — isolation is not configurable.
//   - The boundary check is the fast 403; the AIRTIGHT enforcement is atomic
//     inside each write mutation (chatAllowsInstance re-checked in the same
//     transaction as the write — no authorize→write TOCTOU).
//   - The route is registered in http.ts. Served at the deployment's `.site`
//     origin (NOT the `.cloud` query origin).
//
// NOTE: this file (and the http.ts route) is NOT exercised by the bridge's
// offline tsc/vitest gate (bridge/tsconfig only includes bridge/src + test). It
// is validated by `npx convex dev` / a live deployment.

import { httpAction, ActionCtx, internalQuery } from "./_generated/server";
import { boundPartDepth } from "./lib/partDepth";
import { internal } from "./_generated/api";
import { Id } from "./_generated/dataModel";
import { v } from "convex/values";
import { hashKey } from "./lib/apikeys";
import { chatAllowsInstance } from "./lib/ingestAuthz";
import { compactionReasonClass } from "./lib/compactionReasons";
import { finalizeCauseClass } from "./lib/finalizeCause";
import { isGatewayNoticeText, isModelFallbackLabel } from "./lib/modelFallback";
import {
  gatewayVersionLabel,
  pressureVerdict,
  validPressureCounter,
} from "./lib/pressureTelemetry";
import {
  classifyForeignRunRefusals,
  costlyForeignRunRefusals,
} from "./lib/foreignRunRefusals";
import { usablePlanStamp } from "./lib/planOrder";
import { CHILD_RUN_ID_RE } from "./lib/deliveryRuns";
import { MAX_SUBAGENT_BATCH_RECORDS } from "./subAgents";
import { isSessionRunStatus } from "./lib/sessionRowStatus";
import {
  AGENT_REQUEST_SOURCES,
  type AgentRequestSource,
} from "./lib/agentRequests";

const AGENT_REQUEST_SOURCE_SET: ReadonlySet<string> = new Set(AGENT_REQUEST_SOURCES);
import {
  rehydrateTraceMeta,
  shouldReportRehydrateMissed,
} from "./lib/rehydrateTrace";
import { hashedChatRef, ingestErrorClass, type IngestErrorClass } from "./lib/ingestErrorClass";

/**
 * Stored-object metadata for an outbound media blob — size + content-type, read
 * from the `_storage` system table (NEVER the deprecated ctx.storage.getMetadata).
 * Non-PII (no content, no path, no filename). Lets the `addMediaPart` ingest
 * trace record whether the bytes actually landed: `bytes > 0` means a download
 * failure is the storage URL ORIGIN (self-hosted serving config), not a missing
 * object; `null`/`bytes: 0` means the stream never reached storage.
 */
/**
 * WHERE a run's timeout struck, reduced to the values the gateway emits. The
 * bridge already buckets it, but THIS endpoint is the trust boundary: an older
 * or divergent bridge can post arbitrary gateway text, and `gateway_pressure` is
 * a metadata-ONLY record exposed through the diagnostic surface (codex P1, SOC2).
 */
const TIMEOUT_PHASES = new Set(["provider", "queue", "gateway_draining"]);
/** `chat.gateway_pressure`: where the pre-turn counters came from, and who started the
 *  turn (bridge core/turn-sink.ts). Closed lists — the boundary does not store an
 *  unreviewed label. */
const PRESSURE_SOURCES: ReadonlySet<string> = new Set(["presend_describe", "absent"]);
const TURN_ORIGINS: ReadonlySet<string> = new Set(["dispatch", "gateway_initiated"]);
function bucketTimeoutPhase(phase: string): string {
  return TIMEOUT_PHASES.has(phase) ? phase : "other";
}

/** A settle's observed answers past this many entries are not read (a sanity bound far
 *  above any real request — MAX_QUESTIONS is 5), and are reported unreadable, never cut. */
const SETTLE_ANSWERS_MAX = 64;
/** A settle's question shape (`questionShape`) past this is not one the bridge sends —
 *  dropped, and the settle falls back to the creation time alone. */
const SETTLE_SHAPE_MAX = 200_000;

export const storageMeta = internalQuery({
  args: { storageId: v.id("_storage") },
  handler: async (ctx, { storageId }) => {
    const meta = await ctx.db.system.get("_storage", storageId);
    if (!meta) return null;
    return { bytes: meta.size, contentType: meta.contentType ?? null };
  },
});

/**
 * INGEST AUTHORIZATION (the cross-gateway write barrier). Given the instance a
 * per-bridge-authenticated ingest call PROVED it is (boundInstanceName) and the
 * op's target ids, resolve the target's OWNING instance and decide:
 *   - "allow"  : the target belongs to the calling instance (or has no instance
 *                yet — a null-instance/legacy chat can't be another gateway's data).
 *   - "deny"   : the target EXISTS and belongs to a DIFFERENT instance — the
 *                cross-gateway write this whole design forbids.
 *   - "absent" : the target row (or its chat) does not exist — allow; the op's
 *                mutation handles non-existence, and there is nothing to corrupt.
 * A messageId resolves through its chat; an interactionId through its chat. This
 * is the SINGLE place ingest authorization is decided (one gate to audit).
 */
export const authorizeIngestTarget = internalQuery({
  args: {
    boundInstanceName: v.string(),
    chatId: v.optional(v.string()),
    interactionId: v.optional(v.string()),
    // Sub-agent ops (upsertSubAgent / upsertSubAgentToolPart) resolve their row
    // GLOBALLY by this key — authorization must ALSO follow the EXISTING row's
    // chat, not just the self-asserted chatId. The mutation re-checks atomically
    // (TOCTOU), but the boundary rejects the obvious cross-instance case fast.
    childSessionKey: v.optional(v.string()),
  },
  handler: async (
    ctx,
    { boundInstanceName, chatId, interactionId, childSessionKey },
  ): Promise<{ decision: "allow" | "deny" | "absent" }> => {
    // Resolve EVERY chat this op touches: the provided chatId, the
    // interaction's chat, AND (for a sub-agent key) the existing row's chat.
    // The op is authorized only if the bound instance may write to ALL of them
    // — so B cannot pass its own chat alongside A's key.
    const chatsToCheck: Id<"chats">[] = [];
    if (chatId !== undefined) {
      const cid = ctx.db.normalizeId("chats", chatId);
      if (cid === null) return { decision: "absent" };
      chatsToCheck.push(cid);
    }
    if (interactionId !== undefined) {
      const iid = ctx.db.normalizeId("subAgentInteractions", interactionId);
      if (iid === null) return { decision: "absent" };
      const interaction = await ctx.db.get(iid);
      if (interaction === null) return { decision: "absent" };
      chatsToCheck.push(interaction.chatId);
    }
    if (childSessionKey !== undefined) {
      const existing = await ctx.db
        .query("subAgents")
        .withIndex("by_child", (q) => q.eq("childSessionKey", childSessionKey))
        .first();
      if (existing !== null) chatsToCheck.push(existing.chatId);
    }
    if (chatsToCheck.length === 0) {
      // No target id (instance-level op like calibrate/getUploadUrl): authorized
      // by possession of a valid per-bridge secret alone.
      return { decision: "allow" };
    }
    for (const cid of chatsToCheck) {
      if (!(await chatAllowsInstance(ctx, cid, boundInstanceName))) {
        return { decision: "deny" };
      }
    }
    return { decision: "allow" };
  },
});

/**
 * Emit an inbound ingest trace via the `recordEvent` internalMutation (an
 * httpAction has no `ctx.db`, so it must go through `ctx.runMutation`). D2:
 * metadata only — NEVER message text, attachment contents, or media paths.
 * Wrapped so a trace failure can NEVER turn a successful ingest into a 500.
 *
 * correlationId: `chatId:runId` when both are available (startAssistant);
 * otherwise the `messageId` (the message-only ops carry no chat/run id without
 * a DB lookup, which we deliberately avoid per trace).
 */
async function traceIngest(
  ctx: ActionCtx,
  args: {
    kind: string;
    status?: number;
    correlationId?: string;
    chatId?: string;
    runId?: string;
    meta: Record<string, unknown>;
  },
): Promise<void> {
  try {
    await ctx.runMutation(internal.observability.recordEvent, {
      kind: args.kind,
      direction: "inbound",
      principalType: "system",
      principalId: "bridge",
      status: args.status,
      chatId: args.chatId,
      runId: args.runId,
      correlationId: args.correlationId,
      meta: JSON.stringify(args.meta),
    });
  } catch {
    // Best-effort: never break the ingest flow on a trace error.
  }
}

/** A run id as the gateway mints them: a bounded plain token (letters, digits and the
 *  separators its families use). Anything else is not stored. */
const TRACE_RUN_ID = /^[A-Za-z0-9:._@-]{1,256}$/;

/**
 * The gateway's sequence report -> an `openclaw.gateway_seq_report` trace.
 *
 * The gateway's agent-event handler compares the seq of the event it handles with the
 * last one it handled for that run; the seq itself is the runtime's per-run emission
 * counter, which also counts emissions that handler never sees. `behind` = a seq it had
 * already passed, `ahead` = emissions it did not handle. Both counters are the
 * gateway's: nothing here says a frame was lost on the way to the bridge. Counters, the
 * run the report names and the turn that saw it — never content.
 */
async function traceGatewaySeqReport(
  ctx: ActionCtx,
  body: {
    op: string;
    chatId: string;
    messageId?: unknown;
    runId?: unknown;
    expected?: unknown;
    received?: unknown;
  },
): Promise<void> {
  const counter = (v: unknown): number | null =>
    typeof v === "number" && Number.isSafeInteger(v) && v >= 0 ? v : null;
  const expected = counter(body.expected);
  const received = counter(body.received);
  const messageId = typeof body.messageId === "string" && body.messageId ? body.messageId : null;
  const runId = typeof body.runId === "string" && TRACE_RUN_ID.test(body.runId) ? body.runId : null;
  await traceIngest(ctx, {
    kind: "openclaw.gateway_seq_report",
    chatId: body.chatId,
    ...(runId !== null ? { runId } : {}),
    correlationId: messageId !== null ? `${body.chatId}:${messageId}` : body.chatId,
    meta: {
      op: body.op,
      ...(messageId !== null ? { messageId } : {}),
      ...(expected !== null ? { expected } : {}),
      ...(received !== null ? { received } : {}),
      direction:
        expected === null || received === null || received === expected
          ? "unknown"
          : received < expected
            ? "behind"
            : "ahead",
      ok: true,
    },
  });
}

// NOTE: this file exports the ingest httpAction plus the `storageMeta`
// internalQuery (above). httpActions run in the DEFAULT Convex runtime (fetch +
// ctx.storage are available; Node built-ins are NOT).

// Mirror of bridge/src/convex-writer.ts IngestOp (kept in sync by hand; the
// bridge owns the canonical shape).
type IngestOp =
  | {
      op: "startAssistant";
      chatId: string;
      runId: string | null;
      sessionKey?: string | null;
      /** The outbox row this turn was dispatched from (correlation, see schema). */
      dispatchOutboxId?: string | null;
      /** Projection `on` (phase 4): the steer segment a deferred bubble opens as. */
      runSegment?: number;
      /** 0.102.1: a projected (OpenClaw) turn — the bubble's end is the gateway's. */
      projectedTurn?: boolean;
    }
  // Delivery recorder clock calibration: lightweight (no writes) so its round-trip is
  // free of server work and yields a clean bridge<->Convex skew. See deliveryTiming.ts.
  | { op: "calibrate" }
  | { op: "sweepStreams" }
  // 0.102.1 — a conversation's gateway socket closed (every close, Codex pass 4): that
  // chat's projected bubbles still streaming are asked of the gateway. Without `chatId`
  // (a bridge of the first passes): the instance's projected bubbles.
  // `restartExpectedMs`: the gateway announced a restart before closing, and how long it
  // said it would take — the first question waits for it.
  // `shutdown`: the gateway announced the close itself — a restart or a plain stop.
  | { op: "resumeStreams"; chatId?: string; restartExpectedMs?: number; shutdown?: "restart" | "stop" }
  // `rec*` fields are present only while a turn is being recorded (bridge tags the
  // flush): recSessionId is the turn's recording session (Convex records only if it
  // still matches the active one), bridgeSentAt (t1) + bridgeSkew feed segment A,
  // sizeBytes is the flush size (UTF-8). See convex/deliveryTiming.ts.
  | {
      op: "appendDelta";
      messageId: string;
      text: string;
      runId?: string | null;
      /** Queue mode (OpenClaw ≥ 2026.10.33, convex/lib/liveTail.ts): the stream as the
       *  gateway sends it. Absent: the cumulative mode. */
      tail?: boolean;
      recSessionId?: string;
      bridgeRecvAt?: number;
      bridgeSentAt?: number;
      bridgeSkew?: number;
      sizeBytes?: number;
    }
  | {
      op: "clearSessionState";
      chatId: string;
      /** The instant the session was found/made fresh. Anything observed at or
       *  after it belongs to the NEW session and is kept. */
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
      messageId: string;
      text: string;
      // Declares an AUTHORIZED shrink (compaction reset / upstream `replace`
      // refresh). Absent = the snapshot may only grow (stream.setSnapshot).
      replace?: boolean;
      // Diagnostics for the anti-regression guard (lib/snapshotRegression.ts):
      // the producer of this snapshot / of the kept text. Absent from a bridge
      // older than 0.100.1; normalized to a closed vocabulary server-side.
      snapshotSource?: string;
      keptSource?: string;
      runId?: string | null;
      /** Queue mode (see appendDelta): every gateway `replace`, empty included. */
      tail?: boolean;
      /** …with the repère the bridge read it with (convex/lib/liveTail.ts `RowsMark`). */
      rows?: unknown;
      recSessionId?: string;
      bridgeRecvAt?: number;
      bridgeSentAt?: number;
      bridgeSkew?: number;
      sizeBytes?: number;
    }
  | {
      op: "addPart";
      messageId: string;
      part: Record<string, unknown>;
      runId?: string | null;
    }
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
  // Outbound media (base64-free, no size ceiling): the bridge asks for an upload
  // URL, STREAMS the raw bytes straight to it (a direct binary POST, NOT through
  // this endpoint — the 20MB httpAction limit never applies), then persists the
  // returned storageId. The server-side fs path is NEVER sent to Convex.
  | {
      op: "getUploadUrl";
      // Projection `on` (phase 4, codex pass 22): an upload into this message starts.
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
      /** OPERATOR REPAIR (deliver-media): ask addPart for the settled-target and
       *  one-copy-per-file guarantees, which only that mutation holds atomically. */
      repair?: boolean;
    }
  // SOC2-safe outbound-media DIAGNOSTIC (recorded as an `openclaw.media` trace; no
  // message part, no DB write). Structural codes only — never filename/path/bytes.
  | {
      op: "mediaTrace";
      messageId: string;
      chatId?: string;
      phase: "received" | "stored" | "dropped";
      reason?: string;
      bytesBucket?: string;
      mimeBase?: string;
      fetchMs?: number;
      uploadMs?: number;
    }
  // Content-free FRAME-LOSS diagnostic: a hole in the envelope seq of one of the
  // bridge's sockets (`source`: envelope, speaker_gap, speaker_closed). Counters and a
  // source label only — no frame, no content. No DB write, no part: it records an
  // `openclaw.frame_gap` trace. `source: "gateway"` and `messageId` are what a bridge up
  // to 0.103.6 sent for the gateway's sequence report: recorded as that report.
  | {
      op: "frameGapTrace";
      chatId: string;
      messageId?: string;
      source: string;
      expected?: number;
      received?: number;
      missing?: number;
    }
  // A model fallback the gateway stated for a run (the run was answered by another
  // model, or the session is back on its selected one): a marker part on that run's
  // bubble — `messageId` when the bridge knows it, else found by the run. Model names
  // only. Never creates a bubble.
  | {
      op: "modelFallback";
      chatId: string;
      runId: string;
      messageId?: string;
      sessionKey?: string;
      state: string;
      model: string;
      selected?: string;
    }
  // A status notice the gateway sent beside a run's answer: a notice part on that run's
  // bubble, addressed like `modelFallback`. Never the answer's text, never a new bubble.
  | {
      op: "gatewayNotice";
      chatId: string;
      runId: string;
      messageId?: string;
      sessionKey?: string;
      text: string;
    }
  // The gateway's report about its own per-run numbering (`reason:"seq gap"`): two
  // counters inside the gateway, not a frame lost on the way to the bridge. Records an
  // `openclaw.gateway_seq_report` trace; no DB write, no part.
  | {
      op: "gatewaySeqReportTrace";
      chatId: string;
      messageId?: string;
      runId?: string;
      expected?: number;
      received?: number;
    }
  // Content-free re-hydration DECISION trace (no DB write, no message part): records
  // WHY a dispatch did/didn't re-inject history as an `openclaw.rehydrate` trace keyed
  // `chatId:outboxId`. Enums/scalars only — never prompt/history text.
  | {
      op: "rehydrateTrace";
      chatId: string;
      outboxId: string | null;
      decision: string;
      freshSession: boolean;
      routedSwitch: boolean;
      prependedTurns: number;
      routedAgentId: string;
      routedInstanceName: string | null;
      switchedFromAgentId: string | null;
      switchedFromInstanceName: string | null;
      historyWithheld?: string;
      // Pre-send guard (W2). Every field is re-validated against an allowlist in
      // rehydrateTraceMeta — this union documents the wire, it does not trust it.
      presendAction?: string;
      presendFillPct?: number | null;
      presendFillSource?: string | null;
      presendCompaction?: string;
      presendBlocked?: boolean;
      presendCompactReasonClass?: string;
    }
  // Content-free per-turn GATEWAY CONTEXT-PRESSURE trace (chat.gateway_pressure):
  // the pre-turn token counters (from the bridge's per-turn sessions.describe —
  // zero extra gateway calls) + whether the gateway COMPACTED this turn (phase
  // "preflight"/"midturn", null = no compaction). Counters + enums only.
  | {
      op: "gatewayPressure";
      chatId: string;
      messageId: string;
      totalTokens: number | null;
      contextTokens: number | null;
      costUsd?: number | null;
      toolCalls?: number;
      compaction: string | null;
      /** THE fill, derived once on the send path, and WHICH figure produced it
       *  ("gateway_estimate" | "counter"). Both absent on an older bridge — the
       *  handler then falls back to the raw ratio and stores no source. */
      fillPct?: number | null;
      fillSource?: string | null;
      /** WHICH model the window belongs to (an upstream-declared enum-ish slug).
       *  Three models with different windows run on one instance, so a recorded
       *  `contextTokens` cannot be interpreted without it — reading 372000 on some
       *  turns and 272000 on others of the same chat looked like a contradiction
       *  until the model explained it (prod 2026-08-08). */
      model?: string | null;
      /** Whether the turn had a pre-send describe to read its pressure from, and
       *  who started it. Closed vocabularies: anything else is dropped. */
      pressureSource?: string;
      turnOrigin?: string;
      /** WHY it compacted — bucketed by the bridge, re-bucketed on arrival. */
      compactionReason?: string;
      /** The gateway REFUSED to compact rather than failing at it. */
      compactionRefused?: boolean;
      /** Sequence reports the gateway sent about the turn's runs (omitted when
       *  none) — the per-turn count of the `openclaw.gateway_seq_report` traces. */
      gatewaySeqReports?: number;
      /** What a bridge up to 0.103.6 sent for those same reports, summed as if each
       *  were lost frames. Accepted on the wire, never stored. */
      framesLost?: number;
      finalTruncated?: number;
      foreignRunsRefused?: number;
      foreignRunRefusalCounts?: Record<string, number>;
      timeoutPhase?: string;
      providerStarted?: boolean;
      gatewayAborted?: boolean;
      errorKind?: string | null;
      stopReason?: string | null;
      finalizeCause?: string | null;
      postTotalTokens?: number | null;
      postInputTokens?: number | null;
      postOutputTokens?: number | null;
      postCostUsd?: number | null;
      /** A reading that is not complete, as the bridge explains it (re-derived here). */
      telemetryStatus?: string;
      telemetryMissing?: unknown;
      telemetryCause?: string;
      gatewayVersion?: string;
      runOutputTokens?: number;
    }
  | {
      op: "setPhase";
      messageId: string;
      phase: string;
      retry?: { attempt: number; maxAttempts: number };
      retryReason?: string;
      retryAt?: number;
      onlyIfRetrying?: boolean;
      runId?: string | null;
    }
  | {
      op: "finalize";
      messageId: string;
      status: "complete" | "error" | "aborted";
      /** Absent ONLY with `tail: true` (a queue-mode terminal after a resume whose tail is
       *  unknown): keep what the bubble shows (stream.finalize, convex/lib/liveTail.ts). */
      text?: string;
      error: string | null;
      errorKind?: string | null;
      runId?: string | null;
      /** WHY the turn closed, from the bridge's own account. Allowlisted below
       *  before it reaches storage — the wire never writes its own vocabulary. */
      finalizeCause?: string | null;
      /** Projection `on` (phase 3): a COMPLETE terminal with nothing visible leaves no
       *  bubble (stream.finalize `dropIfEmpty`). */
      dropIfEmpty?: boolean;
      /** TRUE = the streamed text is protocol NOISE (a NO_REPLY sentinel that
       *  reached the live row): the finalize must NOT fall back to it. Carried
       *  ON the finalize so the discard is atomic with it — a separate purge
       *  write could fail and resurrect the sentinel (codex P2). */
      discardStreamText?: boolean;
      /** LEGACY, IGNORED (2026-09-14): older bridges flagged a zero-content aborted
       *  real turn as "killed by a delivery" so stream.finalize re-parked its outbox
       *  row for one automatic re-dispatch (preemptRepark.ts). No frame on the
       *  gateway versions instructed (v2026.7.1 sources, 8.1–9.4 paths read)
       *  proves that attribution, so the field is accepted for wire
       *  compatibility and never relayed. */
      gatewayPreempted?: boolean;
      /** The provider session id this turn was watching, when it ended WITHOUT knowing
       *  whether its run stopped (silence, a dead socket, a stream that just ended), so
       *  the session must not be resumed. Carried ON the finalize so the drop is atomic
       *  with the terminal (lot 31) — a separate write could fail on its own while the
       *  turn settled anyway, handing the suspect session to the next send.
       *
       *  The ID, not a flag, and this relay is why: the value crosses five hops and a hop
       *  that drops it must fail CLOSED. `true` is the LEGACY form of an older bridge
       *  during a rolling deploy, relayed as-is for the mutation to log and honor. */
      clearProviderSession?: boolean | string;
      recoverableSession?: boolean;
      /** Queue mode (see appendDelta): `text` is the terminal's display queue. */
      tail?: boolean;
      /** …the terminal carried `openclawDisplayContent` (something was withdrawn). */
      retired?: boolean;
      /** …the terminal's whole `content`, for a conversation without transcript. */
      complete?: string;
      /** …the repère the terminal was read with (convex/lib/liveTail.ts `RowsMark`). */
      rows?: unknown;
    }
  // Session meta mirrored from the gateway's `sessions.describe` (model,
  // reasoning level + enum, verbosity, context-usage counts) so the chat header
  // can render the model/reasoning chips + context meter. Non-secret knob labels
  // only. The bridge posts this when it learns a turn's session meta.
  | {
      op: "bindProviderChat";
      chatId: string;
      providerChatId: string;
      // The reset epoch the turn started under (see bindProviderChat).
      resetCount?: number;
    }
  // Projection `on` (phase 3): cut a run's bubble at a steered input (CU-20), and add a
  // distinct late final of a settled run to its bubble (CU-8). See stream.ts.
  | {
      op: "splitSegment";
      messageId: string;
      afterMessageId?: string | null;
      /** The settling segment's whole text (authoritative). */
      text?: string;
      /** Queue mode (see appendDelta): sent with `text: ""`, after the rows read before
       *  the steered row were applied. */
      tail?: boolean;
    }
  | {
      op: "appendLateFinal";
      chatId: string;
      runId: string;
      messageId?: string | null;
      text: string;
      sessionKey?: string | null;
    }
  // The same write, NAMED: `writeKey` is the bridge's key for this one late final, the
  // same across its retries — a repeat is answered with the bubble the first one opened
  // (stream.appendLateFinal). A separate op, so that a bridge retrying it against a
  // Convex from before it is REFUSED (unknown op) instead of opening a bubble per retry.
  | {
      op: "appendLateFinalKeyed";
      chatId: string;
      runId: string;
      messageId?: string | null;
      text: string;
      sessionKey?: string | null;
      writeKey: string;
    }
  | { op: "completeSettledText"; messageId: string; runId: string; text: string; tail?: unknown; rows?: unknown }
  | {
      op: "recoverLostReply";
      chatId?: string;
      messageId?: string;
      session?: string;
      text?: string;
    }
  | {
      op: "clearProviderChat";
      chatId: string;
    }
  | {
      op: "updateRunId";
      messageId: string;
      runId: string;
    }
  | {
      op: "linkRunBubble";
      messageId: string;
      clientRunId: string;
      runId: string;
      cursor?: string;
    }
  | {
      op: "heartbeat";
      messageId: string;
    }
  | {
      op: "setSessionMeta" | "setSessionActiveTokens";
      activeTokens?: number;
      observedAt?: number;
      chatId: string;
      meta: {
        model?: string;
        modelProvider?: string;
        agentRuntime?: string;
        thinkingLevel?: string;
        thinkingDefault?: string;
        thinkingLevels?: { id: string; label: string }[];
        reasoningLevel?: string;
        describedSessionKey?: string;
        availableModels?: { id: string; label: string }[];
        availableModelsOwner?: string;
        rosterObservedAt?: number;
        verboseLevel?: string;
        totalTokens?: number;
        contextTokens?: number;
        estimatedCostUsd?: number;
        // Freshness of `totalTokens` (false = stale) and the gateway's own
        // pre-prompt budget assessment — the numbers that let the gauge be
        // honest instead of showing a counter it cannot trust.
        totalTokensFresh?: boolean;
        estimatedPromptTokens?: number;
        promptBudgetBeforeReserve?: number;
        overflowTokens?: number;
        // Who may act on the session, and with what permissions (lib/sessionAccess.ts).
        visibility?: string;
        sharingRole?: string;
        permissionMode?: string | null;
        permissionModePending?: boolean;
        sessionRoot?: string;
      };
    }
  // The bubble the transcript made for a run the bridge closed before opening one
  // (projection `on`, phase 4 — codex pass 21). Read-only; verified against the proven
  // instance, the chat, the session, the run and its segment.
  | {
      op: "projectedBubble";
      chatId: string;
      sessionKey: string;
      runId: string;
      segment: number;
    }
  // Session re-hydration READ (see docs/SESSION_CONTINUITY_DESIGN.md). The bridge
  // asks for a bounded block of this chat's prior turns when it detects a fresh/
  // rolled OpenClaw session, then prepends it to chat.send. `excludeMessageId` is
  // the current turn's user message (so it is not duplicated into the context).
  | {
      op: "getRehydrationContext";
      chatId: string;
      excludeMessageId?: string | null;
      // The agent the block is composed FOR: its own replies are marked as its own
      // and the header names it (stream.rehydrationContext).
      forAgent?: { instanceName?: unknown; agentId?: unknown } | null;
      // Only the turns after this agent's last complete reply (a warm session that
      // missed another agent's turns); the answer's `sinceFound` says if it was found.
      sinceLastReplyOf?: { instanceName?: unknown; agentId?: unknown } | null;
      // The caller's own character ceiling — can only lower the budget.
      maxChars?: unknown;
    }
  // A child's SESSION ROW as the bridge read it from the gateway (0.101.4): the status
  // the Control UI shows. Applied by subAgents.applySubAgentRowStatus (ordered by the
  // row's `snapshotAt`); never creates a row.
  | {
      op: "applySubAgentRowStatus";
      chatId: string;
      childSessionKey: string;
      status?: unknown;
      hasActiveRun?: unknown;
      runId?: unknown;
      snapshotAt?: unknown;
      parentKey?: unknown;
      absent?: unknown;
    }
  // A COMPLETE child list of one parent session (0.101.4): which of its running children
  // the list no longer has — candidates the bridge then reads (subAgents.missingSubAgentRows).
  | {
      op: "missingSubAgentRows";
      chatId: string;
      parentKey: string;
      presentKeys: unknown;
    }
  // Sub-agent observation upsert (inbound only): the bridge observed a child run
  // (spawn / lifecycle phase / final result) on the gateway and records its status
  // here, keyed by childSessionKey. NOT message-scoped (a child outlives the parent
  // turn) — recorded independent of any message stream. resultText is the child's
  // own answer with server-paths already stripped by the bridge.
  | {
      op: "upsertSubAgent";
      chatId: string;
      // The writer's own served instance (one writer per bundle): persisted on
      // the row so the task reconcile probes the registry the work runs on.
      instanceName?: string;
      parentMessageId?: string | null;
      anchorExact?: boolean;
      childSessionKey: string;
      /** The child's run id from its `sessions_spawn` result — the id the
       *  gateway's requester-settle wake names (convex/lib/deliveryRuns.ts). */
      childRunId?: string;
      runTimeoutSeconds?: number;
      /** The run whose terminal the gateway classed as a timeout (schema note). */
      timedOutRunId?: string;
      kind?: "subagent" | "task";
      bornOfRun?: string;
      /** A TASK row of a projected turn (phase 5): the run whose tool frame started it. */
      startRunId?: string;
      taskName?: string;
      /** The bound the TOOL declared for this background task (async-start
       *  details). Relayed to the mutation, which turns it into an absolute
       *  deadline on the row — without it the row falls back to a 24 h net keyed
       *  on `updatedAt`, which the liveness poll refreshes every 30 s and can
       *  therefore hold off forever (prod 2026-08-08: five minutes → 47 h). */
      declaredTimeoutMs?: number;
      status: "running" | "done" | "error" | "aborted";
      /** The gateway's own terminal word, when the four states cannot hold the
       *  distinction (`timeout` vs `failed`). Enum-checked by the bridge. */
      providerStatus?: string;
      /** Per-branch rollups: numbers only — the same upstream payload also carries server
       *  paths and output fragments, which belong to the thread, not to a measurement. */
      rollup?: {
        inputTokens?: number;
        outputTokens?: number;
        reasoningTokens?: number;
        apiCalls?: number;
        durationSeconds?: number;
      };
      resultText?: string;
      phase?: string;
      errorMessage?: string;
      /** The stable failure class of that reason (W2 / G-11). */
      errorCode?: string;
      tools?: Array<{ name: string; status: "running" | "done"; toolCallId?: string }>;
      // STATIC session config (model / reasoning / speed / scope / spawn config) for
      // the panel bar + Advanced. All optional (rendered only when present).
      sessionMeta?: {
        model?: string;
        modelProvider?: string;
        thinkingLevel?: string;
        fastMode?: boolean;
        controlScope?: string;
        subagentRole?: string;
        spawnDepth?: number;
        context?: string;
        runtime?: string;
        mode?: string;
        cleanup?: string;
        sandbox?: string;
        gatewayKind?: string;
        label?: string;
        cwd?: string;
        agentId?: string;
        lightContext?: boolean;
        sessionId?: string;
        spawnedWorkspaceDir?: string;
      };
      // Last-known run telemetry (runtime/tokens/cost) — attached by the bridge only
      // to already-scheduled upserts (heartbeat/terminal). Content-free numbers.
      telemetry?: {
        runtimeMs?: number;
        totalTokens?: number;
        estimatedCostUsd?: number;
        startedAt?: number;
      };
    }
  // Several records of ONE child of ONE chat, in the order the bridge received them,
  // applied by one transaction (subAgents.upsertSubAgentBatch). A record carries what an
  // `upsertSubAgent` body carries beside the two keys, which the batch states once.
  | {
      op: "upsertSubAgentBatch";
      chatId: string;
      childSessionKey: string;
      records: Array<Record<string, unknown>>;
    }
  // Per-tool DETAIL (args + result) for a sub-agent's call, keyed by
  // (childSessionKey, toolCallId). In its OWN table (NOT subAgents.tools[]) to avoid
  // re-pushing the whole array per write. In-app user data; server-paths stripped by
  // the bridge. The observability surfaces (MCP/KPI/traces) never read this.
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
      widgetOmitted?: boolean;
      provisional?: boolean;
    }
  // An agent ASKS the person something (question / approval / credential) — see
  // convex/agentRequests.ts. The presentation is bounded again inside the mutation.
  | {
      op: "upsertAgentRequest";
      chatId: string;
      messageId?: string;
      agentId?: string;
      source: string;
      providerRequestId: string;
      approvalKind?: string;
      sessionKey?: string;
      runId?: string;
      seq?: number;
      providerCreatedAt?: number;
      supersedesBeforeSeq?: number;
      answerById?: boolean;
      providerSeenSeq?: number;
      providerSeenEpoch?: string;
      expiresAt?: number;
      questions?: unknown;
      approval?: unknown;
      credential?: unknown;
    }
  // The provider settled one: answered (here or elsewhere), expired, cancelled.
  | {
      op: "settleAgentRequest";
      chatId: string;
      providerRequestId: string;
      providerCreatedAt?: number;
      family?: string;
      questionShape?: string;
      providerSeenSeq?: number;
      status: string;
      answers?: Array<{ id: string; values: string[] }>;
      decision?: string;
    }
  // The gateway said an exec approval's request FAILED: its command did not run, whatever
  // was decided (convex/agentRequests.ts markGatewayFailedFromBridge). Which card, no text.
  | {
      op: "agentRequestGatewayFailed";
      chatId: string;
      providerRequestId: string;
      providerCreatedAt?: number;
    }
  // THE TRANSCRIPT PROJECTION (redesign phase 1, shadow): what one `chat.history` read
  // returned, as identities. Never touches a message (convex/transcriptProjection.ts).
  | {
      op: "applyTranscript";
      chatId: string;
      sessionKey: string;
      sessionId?: string;
      kind: "page" | "delta" | "reset" | "live";
      deltaCursor?: string;
      rows: unknown[];
      terminals: unknown[];
      activeRunIds?: unknown[];
      hasActiveRun?: boolean;
      lastRunFailure?: unknown;
      queueMode?: unknown;
      effectiveQueueMode?: unknown;
      unidentified?: number;
      readAt?: number;
      // Phase 2 — the input guard (shapes re-validated by the mutation).
      inputRunIds?: unknown[];
      pendingInputs?: unknown;
      inputReceipts?: unknown[];
      inputAbsent?: unknown[];
      inputUnreadable?: unknown[];
      // Phase 4 — the runs the bridge's foreground turn owns (projection `on`).
      foregroundRunIds?: unknown[];
      textsOnly?: boolean;
    }
  // THE TRANSCRIPT FILES (final design step 2, convex/transcriptFiles.ts): a copy the
  // bridge made — the bytes already streamed to an upload URL — or why it could not.
  // The file's instance is checked atomically inside the mutation.
  | {
      op: "transcriptFileCopied";
      fileId: string;
      storageId: string;
      sha256: string;
      sizeBytes: number;
      mimeType: string;
    }
  | {
      op: "transcriptFileFailed";
      fileId: string;
      outcome: "gone" | "refused" | "retry";
      reason: string;
    };

/** The target id(s) an op writes against — what ingest authorization resolves to
 *  an owning instance. Pure (no ctx); mirrors the switch's per-op id fields. An op
 *  with no target (calibrate/getUploadUrl/heartbeat-less-ops) returns {} → allowed
 *  by valid auth alone. `mediaTrace`/`recordSubAgentInteractionReply` etc. are
 *  covered by their chatId/messageId/interactionId. */
function ingestTargetIds(op: IngestOp): {
  chatId?: string;
  interactionId?: string;
  childSessionKey?: string;
} {
  const b = op as Record<string, unknown>;
  // MESSAGE-scoped ops (appendDelta/setSnapshot/setPhase/heartbeat/finalize/
  // addPart/addMediaPart/advancePlan/updateRunId) are deliberately NOT checked
  // at the boundary: their write mutations enforce the barrier ATOMICALLY
  // against the streamingText row's boundInstance stamp (zero extra reads) or
  // the message's chat — a boundary re-check would re-run the per-turn grants
  // resolution ON EVERY DELTA FLUSH (codex P1: per-token getEffectiveGrants).
  // Their cross-instance 403 comes from the mutation throw (the catch below).
  // mediaTrace with only a messageId writes a content-free trace (no data) —
  // covered when it carries a chatId.
  const chatId = typeof b.chatId === "string" ? b.chatId : undefined;
  const interactionId =
    typeof b.interactionId === "string" ? b.interactionId : undefined;
  // Sub-agent ops resolve their row GLOBALLY by childSessionKey; carry it so
  // authorization follows the existing row's chat, not the self-asserted chatId
  // (the mutation re-checks atomically as well — this is the fast 403).
  const childSessionKey =
    (op.op === "upsertSubAgent" ||
      op.op === "upsertSubAgentBatch" ||
      op.op === "upsertSubAgentToolPart" ||
      op.op === "applySubAgentRowStatus") &&
    typeof b.childSessionKey === "string"
      ? b.childSessionKey
      : undefined;
  const base =
    chatId !== undefined
      ? { chatId }
      : interactionId !== undefined
        ? { interactionId }
        : {};
  return childSessionKey !== undefined ? { ...base, childSessionKey } : base;
}

/** One sub-agent record as the mutation takes it — the fields of an `upsertSubAgent`
 *  body beside its keys, bounded at this untrusted boundary. Shared by the single op and
 *  by each record of a batch, so both admit exactly the same values. */
function subAgentRecordArgs(body: Extract<IngestOp, { op: "upsertSubAgent" }>) {
  return {
    parentMessageId: body.parentMessageId
      ? (body.parentMessageId as Id<"messages">)
      : undefined,
    anchorExact: body.anchorExact === true ? true : undefined,
    // Only the shape upstream mints (no ':' or ','): the settle join splits
    // on both, and an id carrying them could pose as another child's.
    childRunId:
      typeof body.childRunId === "string" &&
      CHILD_RUN_ID_RE.test(body.childRunId)
        ? body.childRunId
        : undefined,
    // A declared limit shown to the reader: only a whole, non-negative number
    // of seconds, within a week (the bridge's own bound) — anything else is
    // not a figure the gateway enforced.
    runTimeoutSeconds:
      typeof body.runTimeoutSeconds === "number" &&
      Number.isInteger(body.runTimeoutSeconds) &&
      body.runTimeoutSeconds >= 0 &&
      body.runTimeoutSeconds <= 7 * 24 * 60 * 60
        ? body.runTimeoutSeconds
        : undefined,
    // A run id, in the one shape upstream mints: it is compared with the row's own.
    ...(typeof body.timedOutRunId === "string" && CHILD_RUN_ID_RE.test(body.timedOutRunId)
      ? { timedOutRunId: body.timedOutRunId }
      : {}),
    kind: body.kind,
    bornOfRun: body.bornOfRun,
    // Phase 5: a run id, bounded like one (lib/transcriptProjection MAX_RUN_ID_CHARS).
    ...(typeof body.startRunId === "string" && body.startRunId.length > 0 && body.startRunId.length <= 256
      ? { startRunId: body.startRunId }
      : {}),
    taskName: body.taskName,
    // BOUNDED here, at the untrusted boundary: a non-finite or absurd figure
    // must not become a deadline. The cap is the safety net's own horizon, so
    // a declared value can only ever TIGHTEN what already applies.
    declaredTimeoutMs:
      typeof body.declaredTimeoutMs === "number" &&
      Number.isFinite(body.declaredTimeoutMs) &&
      body.declaredTimeoutMs > 0 &&
      body.declaredTimeoutMs <= 24 * 60 * 60 * 1000
        ? Math.round(body.declaredTimeoutMs)
        : undefined,
    status: body.status,
    providerStatus: body.providerStatus,
    rollup: body.rollup,
    resultText: body.resultText,
    phase: body.phase,
    errorMessage: body.errorMessage,
    errorCode: body.errorCode,
    tools: body.tools,
    sessionMeta: body.sessionMeta,
    telemetry: body.telemetry,
  };
}

// docref: atrium#convex.bridge-ingest
export const ingest = httpAction(async (ctx, request) => {
  // Earliest server timestamp (≈ request receipt), captured BEFORE auth/parse so the
  // delivery recorder's `calibrate` op can return a clean clock reference near the
  // round-trip midpoint — not biased by any later server work. See convex/deliveryTiming.ts.
  const receivedAt = Date.now();
  // AUTH (bridge -> Convex): PER-BRIDGE ONLY. The Bearer token must be a
  // per-bridge secret that resolves (by hash) to exactly ONE instance — the
  // proven identity every write below is authorized against. There is NO shared
  // fallback and NO mode: cross-gateway isolation is not configurable (the
  // legacy BRIDGE_INGEST_SECRET path was removed in the narrow phase; a bridge
  // still presenting it gets 401 and must be updated + given its per-bridge
  // secret, minted in Settings → Instances).
  const header = request.headers.get("authorization") ?? "";
  const token = header.startsWith("Bearer ") ? header.slice(7).trim() : "";

  let boundInstanceName: string | null = null;
  if (token) {
    // hash -> the ONE instance this secret authenticates. No timing oracle
    // worth the surface (238-bit secret; the hash lookup is the compare).
    const resolved = await ctx.runQuery(
      internal.bridgeAuth.resolveBridgeInstanceBySecretHash,
      { hash: await hashKey(token) },
    );
    if (resolved !== null) {
      boundInstanceName = resolved.instanceName;
      // NOTE: NO per-op lastUsed write here. Ingest is high-frequency (dozens of
      // ops/turn, many concurrent streams per bridge) — patching one bridgeAuth
      // doc per op would add write amplification and an OCC-contended hot doc,
      // and (worse) a failed patch would abort the ingest before its real write
      // (codex P2). The `/bridge/credentials` fetch already heartbeats lastUsed
      // periodically; that is the bridge-liveness signal.
    }
  }

  if (boundInstanceName === null) {
    await traceIngest(ctx, {
      kind: "openclaw.ingest.denied",
      status: 401,
      meta: { reason: token ? "unknown_secret" : "no_token" },
    });
    return new Response(JSON.stringify({ ok: false, error: "unauthorized" }), {
      status: 401,
      headers: { "Content-Type": "application/json" },
    });
  }

  let body: IngestOp;
  try {
    body = (await request.json()) as IngestOp;
  } catch {
    await traceIngestRejected(ctx, null, 400, "invalid_body");
    return new Response(JSON.stringify({ ok: false, error: "invalid body" }), {
      status: 400,
      headers: { "Content-Type": "application/json" },
    });
  }

  // BOUNDARY AUTHORIZATION (fast 403, clear error). Every op's target must
  // belong to the proven instance. This runs in its OWN transaction, so it is
  // the FAST-PATH rejection only — the airtight enforcement is ATOMIC inside
  // each write mutation (they re-check chatAllowsInstance in the SAME
  // transaction as the write, closing the authorize→write TOCTOU when a
  // concurrent rebind moves the chat between the two).
  {
    const target = ingestTargetIds(body);
    const authz = await ctx.runQuery(
      internal.bridge_ingest.authorizeIngestTarget,
      { boundInstanceName, ...target },
    );
    if (authz.decision === "deny") {
      return await forbiddenResponse(ctx, body.op, boundInstanceName, false);
    }
  }

  try {
  switch (body.op) {
    case "sweepStreams": {
      // BOOT-TIME orphan sweep: the calling bridge just (re)started, so no run
      // of ITS instance is in flight — close every stale live row bound to it
      // (see stuckStreams.sweepInstanceStreams). Scoped to the PROVEN identity;
      // no self-asserted target, so no boundary check beyond auth.
      const res = await ctx.runMutation(
        internal.stuckStreams.sweepInstanceStreams,
        { instanceName: boundInstanceName },
      );
      return json({ ok: true, swept: res.swept });
    }
    case "resumeStreams": {
      // A RECONNECTION, not a boot: the calling bridge lost a conversation's socket (any
      // close, Codex pass 4) and lives on. Convex decides from ITS state: that chat's
      // projected bubbles still streaming are asked what the gateway says of them; none,
      // nothing happens. The chat passed the boundary check above (its target), and the
      // mutation re-checks it atomically. An older bridge names no chat: its instance's
      // projected bubbles, as before. Nothing else is touched.
      if (typeof body.chatId === "string") {
        const expected = body.restartExpectedMs;
        await ctx.runMutation(internal.stuckStreams.resumeChatStreams, {
          instanceName: boundInstanceName,
          chatId: body.chatId,
          ...(typeof expected === "number" && Number.isFinite(expected) && expected >= 0
            ? { restartExpectedMs: expected }
            : {}),
          ...(body.shutdown === "restart" || body.shutdown === "stop" ? { shutdown: body.shutdown } : {}),
        });
      } else {
        await ctx.runMutation(internal.stuckStreams.sweepInstanceStreams, {
          instanceName: boundInstanceName,
          projectedOnly: true,
        });
      }
      return json({ ok: true });
    }
    case "calibrate":
      // Lightweight clock reference for the delivery recorder (NO writes): serverNow is
      // the entry timestamp, so the bridge's measured round-trip excludes server work
      // and yields a clean bridge<->Convex skew. See convex/deliveryTiming.ts.
      return json({ serverNow: receivedAt });
    case "startAssistant": {
      const correlationId = body.runId
        ? `${body.chatId}:${body.runId}`
        : `${body.chatId}`;
      const messageId = await ctx.runMutation(internal.stream.startAssistant, {
        chatId: body.chatId as Id<"chats">,
        runId: body.runId ?? undefined,
        turnSessionKey: body.sessionKey ?? undefined,
        dispatchOutboxId: body.dispatchOutboxId ?? undefined,
        ...(typeof body.runSegment === "number" &&
        Number.isSafeInteger(body.runSegment) &&
        body.runSegment > 0 &&
        body.runSegment <= 10_000
          ? { runSegment: body.runSegment }
          : {}),
        ...(body.projectedTurn === true ? { projectedTurn: true } : {}),
        boundInstanceName,
      });
      // Delivery recorder: a ONCE-per-turn probe (not per delta) telling the bridge
      // whether this turn is recorded + under which session. When OFF the bridge sends
      // no recSessionId, so the delta hot path skips activeRecording. (The clock skew
      // comes from the separate lightweight `calibrate` op, not from this heavy call.)
      const rec = await ctx.runQuery(
        internal.deliveryTiming.getActiveRecordingForBridge,
        {},
      );
      await traceIngest(ctx, {
        kind: "openclaw.ingest",
        chatId: body.chatId,
        runId: body.runId ?? undefined,
        correlationId,
        meta: { op: body.op, messageId, ok: true },
      });
      return json({ messageId, rec });
    }
    // The per-delta stream ops (appendDelta/setSnapshot) are the HIGH-FREQUENCY hot
    // path: a single turn emits dozens of them. We deliberately do NOT write a
    // traceEvents row per delta -- that write amplification bloats the traceEvents
    // table, contends (OCC) with the detectAnomalies/kpi scans of the same `by_at`
    // range, and adds a synchronous write to every delta's ack on a backend that may
    // be resource-constrained. The turn lifecycle stays observable via startAssistant
    // + finalize (which records status + final textLen) + dispatch/error traces;
    // per-delta progress is intentionally not traced.
    case "appendDelta": {
      await ctx.runMutation(internal.stream.appendDelta, {
        messageId: body.messageId as Id<"messages">,
        text: body.text,
        boundInstanceName,
        ...(body.runId !== undefined ? { expectedRunId: body.runId } : {}),
        ...(body.tail === true ? { tail: true as const } : {}),
        recSessionId: body.recSessionId,
        bridgeRecvAt: body.bridgeRecvAt,
        bridgeSentAt: body.bridgeSentAt,
        bridgeSkew: body.bridgeSkew,
        sizeBytes: body.sizeBytes,
      });
      return json({ ok: true });
    }
    case "clearSessionState": {
      await ctx.runMutation(internal.stream.clearSessionStateAfterReset, {
        chatId: body.chatId as Id<"chats">,
        resetStartedAt: body.observedAt,
        // ATOMIC cross-instance barrier, like every other ingest write (codex
        // P1): a chat rebound between the HTTP check and this mutation must not
        // have its session state wiped by the instance that no longer serves it.
        boundInstanceName,
      });
      return json({ ok: true });
    }
    case "setSessionOverfull": {
      await ctx.runMutation(internal.stream.setSessionOverfull, {
        chatId: body.chatId as Id<"chats">,
        overfull: body.overfull,
        ...(typeof body.observedAt === "number"
          ? { observedAt: body.observedAt }
          : {}),
        boundInstanceName,
      });
      return json({ ok: true });
    }
    case "setSnapshot": {
      const snap = await ctx.runMutation(internal.stream.setSnapshot, {
        messageId: body.messageId as Id<"messages">,
        text: body.text,
        boundInstanceName,
        ...(body.replace !== undefined ? { replace: body.replace } : {}),
        // Only a string crosses into the mutation's validator: a malformed value
        // from an untrusted body must cost the diagnostic, never the write.
        ...(typeof body.snapshotSource === "string"
          ? { snapshotSource: body.snapshotSource.slice(0, 64) }
          : {}),
        ...(typeof body.keptSource === "string"
          ? { keptSource: body.keptSource.slice(0, 64) }
          : {}),
        ...(body.runId !== undefined ? { expectedRunId: body.runId } : {}),
        ...(body.tail === true ? { tail: true as const } : {}),
        ...rowsMarkOf(body.tail === true ? body.rows : undefined),
        recSessionId: body.recSessionId,
        bridgeRecvAt: body.bridgeRecvAt,
        bridgeSentAt: body.bridgeSentAt,
        bridgeSkew: body.bridgeSkew,
        sizeBytes: body.sizeBytes,
      });
      // Report the refusal: the bridge mirrors liveText to send suffix-only
      // deltas and must not advance that mirror past a write we rejected.
      return json({ ok: true, applied: snap.applied });
    }
    case "addPart": {
      const partOutcome = await ctx.runMutation(internal.stream.addPart, {
        messageId: body.messageId as Id<"messages">,
        // The bridge only sends tool/reasoning parts through `addPart`; media
        // goes through `addMedia` (needs a storage round-trip).
        // Bounded in depth HERE too, before the value crosses into the mutation's
        // arguments: Convex documents a 16-level limit on values, not only on stored
        // documents. The mutation bounds again (the other callers do not pass here).
        part: boundPartDepth(body.part as { kind: string }) as never,
        boundInstanceName,
        ...(body.runId !== undefined ? { expectedRunId: body.runId } : {}),
      });
      await traceIngest(ctx, {
        kind: "openclaw.ingest",
        correlationId: body.messageId,
        meta: {
          op: body.op,
          messageId: body.messageId,
          // `part.kind` is a structural label (tool/reasoning) — non-PHI.
          partKind:
            typeof body.part.kind === "string" ? body.part.kind : undefined,
          ok: partOutcome?.accepted !== false,
          ...(partOutcome?.accepted === false ? { reason: partOutcome.reason } : {}),
        },
      });
      // The outcome rides back (as for addMedia): a widget the mutation refused is
      // not a reply, and only the bridge's sink can act on that.
      return json(
        partOutcome?.accepted === false
          ? { ok: true, accepted: false, reason: partOutcome.reason }
          : { ok: true, accepted: true },
      );
    }
    case "clearPlan": {
      // An empty plan from a silent delivery run: supersede the anchored
      // parent's checklist without a bubble (stream.clearPlanPart).
      await ctx.runMutation(internal.stream.clearPlanPart, {
        chatId: body.chatId as Id<"chats">,
        runId: body.runId,
        boundInstanceName,
        // Network input: see the advancePlan case — an unusable stamp is
        // dropped, which degrades this clear to arrival order, never to a
        // stamp that would outrank or underrank every real one.
        ...(() => {
          const at = usablePlanStamp(body.stamp, Date.now());
          return at !== undefined ? { stamp: at } : {};
        })(),
      });
      await traceIngest(ctx, {
        kind: "openclaw.ingest",
        meta: { op: body.op, ok: true },
      });
      return json({ ok: true });
    }
    case "settleAnnouncedChild": {
      // A silent (NO_REPLY) sub-agent announce still proves the child ended —
      // flip its stuck `running` row without waiting for the reaper.
      await ctx.runMutation(internal.subAgents.settleAnnouncedChild, {
        chatId: body.chatId as Id<"chats">,
        childSessionKey: body.childSessionKey,
        boundInstanceName,
      });
      await traceIngest(ctx, {
        kind: "openclaw.ingest",
        meta: { op: body.op, ok: true },
      });
      return json({ ok: true });
    }
    case "advancePlan": {
      // Item-derived update_plan on a DELIVERY run (announce / task delivery):
      // those runs carry no tool frames, so only "the plan moved N times"
      // reaches the wire — stream.advancePlanPart advances the message's last
      // known plan part accordingly (estimated), or settles it when the turn
      // left the pipeline idle.
      await ctx.runMutation(internal.stream.advancePlanPart, {
        messageId: body.messageId as Id<"messages">,
        count: Number(body.count ?? 0),
        settleIfIdle: body.settleIfIdle === true,
        boundInstanceName,
        ...(body.runId !== undefined ? { expectedRunId: body.runId } : {}),
        // Network input: screened, never coerced (lib/planOrder.ts
        // `usablePlanStamp` — the same screen `addPart` applies to the stamp
        // that arrives inside a part). An unusable one is DROPPED, which
        // degrades cleanly to arrival order.
        ...(() => {
          const at = usablePlanStamp(body.stamp, Date.now());
          return at !== undefined ? { stamp: at } : {};
        })(),
      });
      await traceIngest(ctx, {
        kind: "openclaw.ingest",
        correlationId: body.messageId,
        meta: { op: body.op, messageId: body.messageId, ok: true },
      });
      return json({ ok: true });
    }
    case "getUploadUrl": {
      // A short-lived URL the bridge POSTs raw file bytes to (no size limit,
      // no base64). Returned to the bridge, never persisted.
      const uploadUrl = await ctx.storage.generateUploadUrl();
      // Projection `on` only: the bridge names the destination of the upload starting
      // now, so a file job the transcript settled waits for it (stream.noteUploadStarted
      // — bound to the proven instance, inert for a conversation that never stored text).
      if (typeof body.messageId === "string" && body.messageId !== "") {
        await ctx.runMutation(internal.stream.noteUploadStarted, {
          messageId: body.messageId as Id<"messages">,
          boundInstanceName,
          windowMs:
            typeof body.uploadWindowMs === "number" && Number.isFinite(body.uploadWindowMs)
              ? body.uploadWindowMs
              : 0,
        });
      }
      await traceIngest(ctx, {
        kind: "openclaw.ingest",
        meta: { op: body.op, ok: true },
      });
      return json({ uploadUrl });
    }
    case "addMediaPart": {
      // The bytes are already in storage (streamed straight to the upload URL);
      // persist the storageId as a media part. mimeType is a content-type label
      // (non-PHI); filename/content are NOT logged.
      const mimeType = body.mimeType || "application/octet-stream";
      const partOutcome = await ctx.runMutation(internal.stream.addPart, {
        messageId: body.messageId as Id<"messages">,
        part: {
          kind: "media",
          storageId: body.storageId as Id<"_storage">,
          filename: body.filename,
          mimeType,
        },
        boundInstanceName,
        ...(body.runId !== undefined ? { expectedRunId: body.runId } : {}),
        // OPERATOR REPAIR: ask the mutation for the two guarantees only IT can
        // hold atomically — a settled target, and one copy per file.
        ...(body.repair === true ? { repair: true as const } : {}),
      });
      // Read the stored object's size/type for the trace (best-effort, non-PII):
      // distinguishes "bytes landed -> a failed download is the storage URL
      // origin" from "nothing stored -> the stream never reached storage".
      // A part dropped by the GENERATION guard is not an attachment: report it so
      // the bridge does not claim the file as hosted or trace it as stored (codex
      // P2). The blob was already reclaimed server-side.
      if (partOutcome?.accepted === false) {
        await traceIngest(ctx, {
          kind: "openclaw.ingest",
          correlationId: body.messageId,
          meta: {
            op: body.op,
            messageId: body.messageId,
            partKind: "media",
            mimeType,
            ok: false,
            // THE REFUSAL'S OWN REASON. This constant predates the repair path,
            // where `accepted:false` also means the target was deleted or has
            // reopened — and the trace is the one place the operator is promised
            // a why. Reporting every refusal as a stale generation sent them
            // looking at generations for a message that no longer exists.
            reason: partOutcome?.reason ?? "stale_generation",
          },
        });
        // The reason rides back too: the BRIDGE emits its own media trace for
        // this drop, and it had no way to know which refusal it was.
        return json({
          ok: true,
          accepted: false,
          reason: partOutcome?.reason ?? "stale_generation",
        });
      }
      let bytes: number | null = null;
      let storedType: string | null = null;
      try {
        const meta = await ctx.runQuery(internal.bridge_ingest.storageMeta, {
          storageId: body.storageId as Id<"_storage">,
        });
        bytes = meta?.bytes ?? null;
        storedType = meta?.contentType ?? null;
      } catch {
        // Never let a metadata read turn a successful ingest into a 500.
      }
      await traceIngest(ctx, {
        kind: "openclaw.ingest",
        correlationId: body.messageId,
        meta: {
          op: body.op,
          messageId: body.messageId,
          partKind: "media",
          mimeType,
          bytes,
          storedType,
          ok: true,
        },
      });
      return json({ ok: true });
    }
    case "frameGapTrace": {
      // An older bridge's sequence report, sent through this op: it is not a frame gap.
      if (body.source === "gateway") {
        await traceGatewaySeqReport(ctx, body);
        return json({ ok: true });
      }
      // FRAME LOSS on one of the bridge's sockets (a hole in its envelope seq). NO DB
      // write and NO message part: the loss is a diagnostic, and a lost frame must never
      // be able to fail a turn. Counters only, so nothing to redact by construction.
      // Correlated to the CHAT alone: the envelope seq names neither session nor run,
      // and the same socket also carries sub-agent frames, so blaming the active reply
      // would be a fabricated diagnostic.
      await traceIngest(ctx, {
        kind: "openclaw.frame_gap",
        chatId: body.chatId,
        correlationId: body.chatId,
        meta: {
          op: body.op,
          source: body.source,
          ...(body.expected !== undefined ? { expected: body.expected } : {}),
          ...(body.received !== undefined ? { received: body.received } : {}),
          ...(body.missing !== undefined ? { missing: body.missing } : {}),
          ok: true,
        },
      });
      return json({ ok: true });
    }
    case "modelFallback": {
      if (
        typeof body.chatId !== "string" ||
        typeof body.runId !== "string" ||
        body.runId === "" ||
        body.runId.length > 256 ||
        (body.state !== "active" && body.state !== "cleared") ||
        !isModelFallbackLabel(body.model) ||
        (body.selected !== undefined && !isModelFallbackLabel(body.selected))
      ) {
        return json({ error: "invalid body" }, 400);
      }
      const marked = await ctx.runMutation(internal.stream.noteModelFallback, {
        chatId: body.chatId as Id<"chats">,
        runId: body.runId,
        ...(typeof body.messageId === "string" && body.messageId !== ""
          ? { messageId: body.messageId as Id<"messages"> }
          : {}),
        ...(typeof body.sessionKey === "string" && body.sessionKey !== ""
          ? { turnSessionKey: body.sessionKey }
          : {}),
        state: body.state,
        model: body.model,
        ...(body.selected !== undefined ? { selected: body.selected } : {}),
        boundInstanceName,
      });
      await traceIngest(ctx, {
        kind: "openclaw.ingest",
        correlationId: marked ?? body.chatId,
        meta: {
          op: body.op,
          ...(marked !== null ? { messageId: marked } : {}),
          // The state only: a model name is gateway text, kept out of traces.
          state: body.state,
          ok: marked !== null,
          ...(marked === null ? { reason: "no_bubble_for_run" } : {}),
        },
      });
      return json({ ok: true, messageId: marked });
    }
    case "gatewayNotice": {
      if (
        typeof body.chatId !== "string" ||
        typeof body.runId !== "string" ||
        body.runId === "" ||
        body.runId.length > 256 ||
        !isGatewayNoticeText(body.text)
      ) {
        return json({ error: "invalid body" }, 400);
      }
      const noticed = await ctx.runMutation(internal.stream.noteGatewayNotice, {
        chatId: body.chatId as Id<"chats">,
        runId: body.runId,
        ...(typeof body.messageId === "string" && body.messageId !== ""
          ? { messageId: body.messageId as Id<"messages"> }
          : {}),
        ...(typeof body.sessionKey === "string" && body.sessionKey !== ""
          ? { turnSessionKey: body.sessionKey }
          : {}),
        text: body.text,
        boundInstanceName,
      });
      await traceIngest(ctx, {
        kind: "openclaw.ingest",
        correlationId: noticed ?? body.chatId,
        meta: {
          op: body.op,
          ...(noticed !== null ? { messageId: noticed } : {}),
          // Its size only: the text is the gateway's, kept out of traces.
          textChars: body.text.length,
          ok: noticed !== null,
          ...(noticed === null ? { reason: "no_bubble_for_run" } : {}),
        },
      });
      return json({ ok: true, messageId: noticed });
    }
    case "gatewaySeqReportTrace": {
      await traceGatewaySeqReport(ctx, body);
      return json({ ok: true });
    }
    case "mediaTrace": {
      // SOC2-safe outbound-media diagnostic: record as an `openclaw.media` trace,
      // create NO message part and touch NO table. Structural codes/buckets only
      // (phase/reason/bytesBucket/mimeBase) — the bridge already guarantees no
      // filename/path/content reaches here. `received` with no later `stored` for
      // a turn = the file was surfaced but never persisted (fetcher/mount); NO
      // `received` at all = the gateway never surfaced it (normalizer/frame gap).
      await traceIngest(ctx, {
        kind: "openclaw.media",
        // chatId makes the trace findable alongside the turn's other traces
        // (list_traces q=chatId); correlationId chatId:messageId matches the
        // assistant.stream / gateway_pressure of the same message.
        ...(body.chatId ? { chatId: body.chatId } : {}),
        correlationId: body.chatId
          ? `${body.chatId}:${body.messageId}`
          : body.messageId,
        meta: {
          op: body.op,
          messageId: body.messageId,
          phase: body.phase,
          ...(body.reason !== undefined ? { reason: body.reason } : {}),
          ...(body.bytesBucket !== undefined
            ? { bytesBucket: body.bytesBucket }
            : {}),
          ...(body.mimeBase !== undefined ? { mimeBase: body.mimeBase } : {}),
          // Delivery durations (phase "stored"): the media-latency breakdown.
          ...(typeof body.fetchMs === "number" ? { fetchMs: body.fetchMs } : {}),
          ...(typeof body.uploadMs === "number"
            ? { uploadMs: body.uploadMs }
            : {}),
        },
      });
      return json({ ok: true });
    }
    case "rehydrateTrace": {
      // Content-free reconstruction record of the bridge's re-hydration decision for
      // a dispatch. correlationId = `chatId:outboxId` (the master join key — matches
      // chat.send + openclaw.dispatch, NOT chatId:runId) so the obs MCP can show WHY a
      // (cross-agent) turn re-injected history or not, with NO local repro. Enums +
      // scalars + routed agent NAMES only — never prompt/history text.
      const rehydrateCorrelationId = body.outboxId
        ? `${body.chatId}:${body.outboxId}`
        : body.chatId;
      const rehydrateMeta = rehydrateTraceMeta(body);
      await traceIngest(ctx, {
        kind: "openclaw.rehydrate",
        chatId: body.chatId,
        correlationId: rehydrateCorrelationId,
        meta: rehydrateMeta,
      });
      // EXCEPTION anomaly: a per-turn ROUTED switch (or a fork's first turn) whose
      // session was FRESH but that still did NOT re-inject history — i.e. the agent
      // got no context. A regression/gap detector: an attachment turn on a gateway
      // that cannot take history beside a file, or history withheld for the window
      // or the frame. Content-free evidence only.
      if (shouldReportRehydrateMissed(body)) {
        await ctx.runMutation(internal.anomalies.reportAnomalyInternal, {
          kind: "routing.rehydrate_missed",
          severity: "warn",
          message: `A routed agent switch did not re-inject conversation history (decision=${body.decision}); the new agent may lack context.`,
          correlationId: rehydrateCorrelationId,
          evidence: JSON.stringify({
            chatId: body.chatId,
            routedAgentId: body.routedAgentId,
            routedInstanceName: body.routedInstanceName,
            switchedFromAgentId: body.switchedFromAgentId,
            switchedFromInstanceName: body.switchedFromInstanceName,
            decision: body.decision,
            freshSession: body.freshSession,
            ...(rehydrateMeta.historyWithheld !== undefined
              ? { historyWithheld: rehydrateMeta.historyWithheld }
              : {}),
          }),
        });
      }
      return json({ ok: true });
    }
    case "gatewayPressure": {
      // One content-free record per turn: how full the gateway session was
      // BEFORE the turn (counters from the per-turn describe) + whether the
      // gateway compacted during it. correlationId = `chatId:messageId` so the
      // obs MCP can line pressure up with the turn's other traces. The fill
      // percentage is derived here (single place) for direct MCP readability.
      // WHOSE reading is this? The send path derives the fill ONCE (the bridge's
      // context-budget sessionFillDetail) and sends it WITH its source, because
      // only that side holds the gateway's own prompt estimate and usable budget.
      // Deriving `totalTokens/contextTokens` here as well gave the same session a
      // second, blinder reading that could not be told apart from the first — and
      // when a turn died of `context_length` at a displayed 51 %, nothing said
      // which figure had decided (live prod 2026-08-05).
      //
      // The wire is DOCUMENTED, not trusted: an out-of-range percentage or an
      // unknown source label is dropped rather than stored.
      // The pair is ATOMIC. A measurement and its provenance are one fact, and
      // validating them apart lets a divergent or half-upgraded bridge produce
      // shapes that reintroduce the exact ambiguity this lot removes: a source
      // with no measurement, or a measurement whose label was rejected and now
      // reads as unattributed. Either half being wrong voids both.
      const rawPct =
        typeof body.fillPct === "number" &&
        Number.isFinite(body.fillPct) &&
        body.fillPct >= 0
          ? Math.round(body.fillPct)
          : null;
      const rawSource =
        body.fillSource === "gateway_estimate" || body.fillSource === "counter"
          ? body.fillSource
          : null;
      // null/null is the send path's explicit UNKNOWN — coherent, and kept.
      // Anything else half-formed collapses to that same UNKNOWN rather than
      // being half-stored.
      const coherent =
        (rawPct === null && rawSource === null) ||
        (rawPct !== null && rawSource !== null);
      const sentPct = coherent ? rawPct : null;
      const fillSource = coherent ? rawSource : null;
      // ABSENT and NULL are different answers. BOTH absent = an older bridge never
      // computed one, so the raw ratio is the best available and it is stored with
      // no source, staying visibly unattributed. Anything else means this bridge
      // DID speak: an explicit null (it looked and could not tell), or a
      // half-formed pair from a divergent build. Neither may be answered with a
      // ratio of our own — that would resurrect a figure the send path declined to
      // give, or hand an orphan source a measurement to hide behind, which is the
      // ambiguity this lot exists to remove.
      // A 0.98.0+ bridge LEAVES OUT a fill it could not determine and says so with
      // `telemetryStatus`: that is the explicit unknown, never an older bridge.
      const sentAbsent =
        body.fillPct === undefined &&
        body.fillSource === undefined &&
        body.telemetryStatus === undefined;
      const fillPct = sentAbsent
        ? typeof body.totalTokens === "number" &&
          typeof body.contextTokens === "number" &&
          body.contextTokens > 0
          ? Math.round((body.totalTokens / body.contextTokens) * 100)
          : null
        : sentPct;
      // THE GAP, SAID (prod 2026-10-10: 53 of 58 traces all-null, alternating with
      // complete ones in one conversation). A counter is stored only when it is a valid
      // number; a reading that is not complete names what is missing, why
      // (lib/pressureTelemetry `pressureVerdict`, re-derived here — an older bridge sends no
      // cause), and what identifies it without content: the agent as an opaque key (its
      // `agents` row id, never its name), the gateway version, the run's model and output
      // tokens. A complete reading stores what 0.97.0 stored, plus `telemetryStatus`.
      const verdict = pressureVerdict(
        { totalTokens: body.totalTokens, contextTokens: body.contextTokens, fillPct },
        body,
      );
      // ZERO reads on this path beyond 0.97.0's (codex phase 6 pass 3): everything below is
      // derived from the body alone. No gateway-supplied free string is stored — the run's
      // announced model and the agent id are not read at all (the trace's `chatId` names the
      // conversation, and so its agent); only a strict release number and an integer.
      const gatewayVersion = gatewayVersionLabel(body.gatewayVersion);
      await traceIngest(ctx, {
        kind: "chat.gateway_pressure",
        chatId: body.chatId,
        correlationId: `${body.chatId}:${body.messageId}`,
        meta: {
          ...(validPressureCounter("totalTokens", body.totalTokens)
            ? { totalTokens: body.totalTokens }
            : {}),
          ...(validPressureCounter("contextTokens", body.contextTokens)
            ? { contextTokens: body.contextTokens }
            : {}),
          ...(validPressureCounter("fillPct", fillPct) ? { fillPct } : {}),
          ...(fillSource !== null && validPressureCounter("fillPct", fillPct) ? { fillSource } : {}),
          telemetryStatus: verdict.status,
          ...(verdict.status !== "present"
            ? {
                telemetryMissing: verdict.missing,
                telemetryCause: verdict.cause,
                ...(gatewayVersion !== null ? { gatewayVersion } : {}),
                ...(typeof body.runOutputTokens === "number" &&
                Number.isSafeInteger(body.runOutputTokens) &&
                body.runOutputTokens >= 0
                  ? { runOutputTokens: body.runOutputTokens }
                  : {}),
              }
            : {}),
          // A SLUG, capped: config-class like `taskName`, never free text.
          ...(typeof body.model === "string" && body.model
            ? { model: body.model.slice(0, 64) }
            : {}),
          // WHY the counters may be null, and WHO started the turn: a
          // gateway-initiated run (announce/requester-settle, talk consult) has no
          // pre-send describe, so `absent` is its honest reading — not lost
          // telemetry. Closed vocabularies: an unknown value is dropped, never stored.
          ...(PRESSURE_SOURCES.has(String(body.pressureSource))
            ? { pressureSource: body.pressureSource }
            : {}),
          ...(TURN_ORIGINS.has(String(body.turnOrigin)) ? { turnOrigin: body.turnOrigin } : {}),
          // Session-cumulative cost BEFORE the turn (per-turn cost = the delta
          // between consecutive gateway_pressure traces of the chat).
          ...(typeof body.costUsd === "number" ? { costUsd: body.costUsd } : {}),
          // Tool calls this turn: the mid-turn growth driver (a hard overflow at
          // a low pre-turn fill reads causally: many tool results accumulated).
          ...(typeof body.toolCalls === "number" ? { toolCalls: body.toolCalls } : {}),
          // Sequence reports the gateway sent about the turn's runs (absent when
          // none). Counter only. An older bridge's `framesLost` counted these same
          // reports as lost frames: it is deliberately not carried.
          ...(typeof body.gatewaySeqReports === "number" &&
          Number.isSafeInteger(body.gatewaySeqReports) &&
          body.gatewaySeqReports > 0
            ? { gatewaySeqReports: body.gatewaySeqReports }
            : {}),
          // Chat finals the gateway CUT at its display cap before sending them
          // (absent when none). Counter only — the text stays out of traces.
          ...(typeof body.finalTruncated === "number"
            ? { finalTruncated: body.finalTruncated }
            : {}),
          // Frames of a FOREIGN run refused admission to this turn (absent when
          // none). Counter only — this is the exposure measurement for G-12.
          ...(typeof body.foreignRunsRefused === "number"
            ? { foreignRunsRefused: body.foreignRunsRefused }
            : {}),
          // …and WHY, which is the half that decides. `gateway_initiated` and
          // `heartbeat` are the guard doing its job — an announce chain is its own
          // turn — while `no_grace` and `compaction_no_replay_signal` are frames
          // this turn could have used. The total alone cannot tell them apart, and
          // a 2026-09-20 production turn (21 refusals, `empty_final_timeout`) is
          // what proved that. Allowlisted here, like `compactionReason`: the
          // boundary does not trust the sender's vocabulary.
          ...(() => {
            const by = classifyForeignRunRefusals(body.foreignRunRefusalCounts);
            if (by === null) return {};
            const costly = costlyForeignRunRefusals(by);
            return {
              foreignRunRefusalsByReason: by,
              // Pre-computed rather than left to every reader to re-derive from a
              // vocabulary they would have to know: this is the number that means
              // "a frame went missing from this turn".
              ...(costly > 0 ? { foreignRunsRefusedCostly: costly } : {}),
            };
          })(),
          // Terminal metadata the gateway ships on its lifecycle terminal
          // (G-20): WHERE a timeout struck, whether the provider had even
          // started, whether the run was aborted. Structural only.
          ...(typeof body.timeoutPhase === "string" && body.timeoutPhase
            ? { timeoutPhase: bucketTimeoutPhase(body.timeoutPhase) }
            : {}),
          ...(typeof body.providerStarted === "boolean"
            ? { providerStarted: body.providerStarted }
            : {}),
          ...(body.gatewayAborted === true ? { gatewayAborted: true } : {}),
          compaction: body.compaction,
          // WHY the gateway compacted, from its OWN account (G-09). The bridge
          // computed this and shipped it; the ingest DROPPED it, so the cause the
          // lot existed to surface never reached a single trace. Re-bucketed here
          // because the boundary does not trust the sender's vocabulary.
          ...(() => {
            const cls = compactionReasonClass(body.compactionReason);
            return cls !== null ? { compactionReason: cls } : {};
          })(),
          // The gateway DECLINED to compact (vs tried and failed): the difference
          // between "your session is unchanged" and "something broke".
          ...(body.compactionRefused === true ? { compactionRefused: true } : {}),
          // The stable failure class, whether the gateway sent it or the bridge's
          // text classifier minted it. "context_length" is the hard, UN-recovered
          // overflow — the counterpart of `compaction` (= handled silently), which
          // distinguishes "the gateway coped" from "the turn FAILED on context".
          ...(body.errorKind ? { errorKind: body.errorKind } : {}),
          // Terminal stopReason (diagnosis only — protocol-matrix gap closed).
          ...(typeof body.stopReason === "string" && body.stopReason
            ? { stopReason: body.stopReason }
            : {}),
          // WHY the turn closed — the label that tells an auto-close on a silence
          // deadline (recv_timeout / lifecycle_end_timeout / empty_final_timeout)
          // apart from a real gateway terminal (gateway_final / gateway_terminal).
          // Bucketed like `compactionReason`: this boundary does not trust the
          // sender's vocabulary, and this field alone was still storing the raw
          // wire string.
          ...(() => {
            const cls = finalizeCauseClass(body.finalizeCause);
            return cls !== null ? { finalizeCause: cls } : {};
          })(),
          // REAL post-turn usage when the gateway stamps session metadata on
          // agent events (vs the PRE-turn counters above): per-turn tokens/cost
          // read directly instead of by delta.
          ...(typeof body.postTotalTokens === "number"
            ? { postTotalTokens: body.postTotalTokens }
            : {}),
          ...(typeof body.postInputTokens === "number"
            ? { postInputTokens: body.postInputTokens }
            : {}),
          ...(typeof body.postOutputTokens === "number"
            ? { postOutputTokens: body.postOutputTokens }
            : {}),
          ...(typeof body.postCostUsd === "number"
            ? { postCostUsd: body.postCostUsd }
            : {}),
        },
      });
      return json({ ok: true });
    }
    case "setPhase": {
      await ctx.runMutation(internal.stream.setPhase, {
        messageId: body.messageId as Id<"messages">,
        phase: body.phase,
        boundInstanceName,
        ...(body.retry !== undefined ? { retry: body.retry } : {}),
        ...(typeof body.retryReason === "string" ? { retryReason: body.retryReason } : {}),
        ...(typeof body.retryAt === "number" ? { retryAt: body.retryAt } : {}),
        ...(body.onlyIfRetrying === true ? { onlyIfRetrying: true } : {}),
        ...(body.runId !== undefined ? { expectedRunId: body.runId } : {}),
      });
      return json({ ok: true });
    }
    case "finalize": {
      // A terminal states its text — except a queue-mode one that keeps what the bubble
      // shows (`tail: true`, no text). A cumulative bridge never sends it absent.
      if (!(typeof body.text === "string" || (body.text === undefined && body.tail === true))) {
        return json({ error: "invalid body" }, 400);
      }
      const outcome = await ctx.runMutation(internal.stream.finalize, {
        messageId: body.messageId as Id<"messages">,
        status: body.status,
        ...(typeof body.text === "string" ? { text: body.text } : {}),
        error: body.error ?? undefined,
        errorKind: body.errorKind ?? undefined,
        boundInstanceName,
        ...(body.runId !== undefined ? { expectedRunId: body.runId } : {}),
        ...(body.discardStreamText === true ? { discardStreamText: true } : {}),
        ...(body.dropIfEmpty === true ? { dropIfEmpty: true } : {}),
        ...(body.tail === true ? { tail: true as const } : {}),
        ...(body.retired === true ? { retired: true as const } : {}),
        ...(typeof body.complete === "string" ? { complete: body.complete } : {}),
        ...rowsMarkOf(body.tail === true ? body.rows : undefined),
        // `body.gatewayPreempted` is deliberately NOT relayed: the current bridge never
        // mints it, and an older bridge still running during a rolling deploy must
        // not trigger the supposition-based re-dispatch either (see preemptRepark.ts).
        ...(body.recoverableSession === true
          ? { recoverableSession: true }
          : {}),
        ...(body.clearProviderSession === true ||
        (typeof body.clearProviderSession === "string" &&
          body.clearProviderSession !== "")
          ? { clearProviderSession: body.clearProviderSession }
          : {}),
        // WHY the turn closed, onto the MESSAGE — allowlisted here, so no raw wire
        // string can reach storage. Until now this only ever rode the pressure
        // trace, which expires while the message it explains does not.
        ...(() => {
          const cls = finalizeCauseClass(body.finalizeCause);
          return cls !== null ? { finalizeCause: cls } : {};
        })(),
      });
      // Trace only a REAL terminal transition. The bridge retries a finalize whose
      // response was lost, so the second call is an expected no-op — tracing it too
      // would inflate the finalize counters the anomaly detector and the audits read
      // (codex P2).
      if (outcome?.transitioned === false) {
        return json({ ok: true });
      }
      await traceIngest(ctx, {
        kind: "openclaw.ingest",
        correlationId: body.messageId,
        meta: {
          op: body.op,
          messageId: body.messageId,
          // String lifecycle status lives in meta (the `status` column is numeric).
          finalizeStatus: body.status,
          // WHETHER the terminal dropped the session, never WHICH one: the trace answers
          // the operator's question with a boolean and keeps the identifier out of it.
          ...(body.clearProviderSession ? { clearProviderSession: true } : {}),
          textLen: body.text?.length ?? 0,
          // Whether an error was surfaced (boolean only — never the error text).
          hasError: body.error != null,
          // Stable failure class (refusal|timeout|rate_limit|context_length) —
          // non-PHI by construction (schema enum), safe in the trace.
          ...(body.errorKind ? { errorKind: body.errorKind } : {}),
          ok: true,
        },
      });
      return json({ ok: true });
    }
    case "bindProviderChat": {
      await ctx.runMutation(internal.bridge.bindProviderChat, {
        chatId: body.chatId as Id<"chats">,
        providerChatId: body.providerChatId,
        boundInstanceName,
        ...(typeof body.resetCount === "number"
          ? { resetCount: body.resetCount }
          : {}),
      });
      return json({ ok: true });
    }
    case "splitSegment": {
      if (typeof body.messageId !== "string") return json({ error: "invalid body" }, 400);
      const afterId = typeof body.afterMessageId === "string" ? body.afterMessageId : null;
      const next = await ctx.runMutation(internal.stream.splitSegment, {
        messageId: body.messageId as Id<"messages">,
        ...(afterId !== null ? { afterMessageId: afterId as Id<"messages"> } : {}),
        ...(typeof body.text === "string" ? { text: body.text } : {}),
        ...(body.tail === true ? { tail: true as const } : {}),
        boundInstanceName,
      });
      return json({ messageId: next });
    }
    case "appendLateFinal":
    case "appendLateFinalKeyed": {
      if (
        typeof body.chatId !== "string" ||
        typeof body.runId !== "string" ||
        body.runId === "" ||
        body.runId.length > 256 ||
        typeof body.text !== "string" ||
        (body.op === "appendLateFinalKeyed" &&
          (typeof body.writeKey !== "string" || body.writeKey === "" || body.writeKey.length > 128))
      ) {
        return json({ error: "invalid body" }, 400);
      }
      const id = await ctx.runMutation(internal.stream.appendLateFinal, {
        chatId: body.chatId as Id<"chats">,
        runId: body.runId,
        ...(typeof body.messageId === "string"
          ? { messageId: body.messageId as Id<"messages"> }
          : {}),
        text: body.text,
        ...(typeof body.sessionKey === "string" && body.sessionKey !== ""
          ? { turnSessionKey: body.sessionKey }
          : {}),
        ...(body.op === "appendLateFinalKeyed" ? { writeKey: body.writeKey } : {}),
        boundInstanceName,
      });
      return json({ messageId: id });
    }
    case "completeSettledText": {
      if (
        typeof body.messageId !== "string" ||
        typeof body.runId !== "string" ||
        body.runId === "" ||
        body.runId.length > 256 ||
        typeof body.text !== "string"
      ) {
        return json({ error: "invalid body" }, 400);
      }
      const applied = await ctx.runMutation(internal.stream.completeSettledText, {
        messageId: body.messageId as Id<"messages">,
        runId: body.runId,
        text: body.text,
        // Queue mode (codex 0.106.0 pass 9): the text replaces the bubble's own, with its repère.
        ...(body.tail === true ? { tail: true as const } : {}),
        ...rowsMarkOf(body.tail === true ? body.rows : undefined),
        boundInstanceName,
      });
      return json({ ok: true, applied });
    }
    case "recoverLostReply": {
      await ctx.runMutation(internal.stream.recoverLostReply, {
        chatId: body.chatId as Id<"chats">,
        messageId: body.messageId as Id<"messages">,
        session: String(body.session ?? ""),
        text: String(body.text ?? ""),
        boundInstanceName,
      });
      return json({ ok: true });
    }
    case "clearProviderChat": {
      await ctx.runMutation(internal.bridge.clearProviderChat, {
        chatId: body.chatId as Id<"chats">,
        boundInstanceName,
      });
      return json({ ok: true });
    }
    case "updateRunId": {
      await ctx.runMutation(internal.bridge.updateMessageRunId, {
        messageId: body.messageId as Id<"messages">,
        runId: body.runId,
        boundInstanceName,
      });
      return json({ ok: true });
    }
    case "linkRunBubble": {
      if (
        typeof body.messageId !== "string" ||
        typeof body.clientRunId !== "string" ||
        typeof body.runId !== "string" ||
        (body.cursor !== undefined && typeof body.cursor !== "string")
      ) {
        return json({ error: "invalid body" }, 400);
      }
      const result = await ctx.runMutation(internal.stream.linkRunBubble, {
        messageId: body.messageId as Id<"messages">,
        clientRunId: body.clientRunId,
        runId: body.runId,
        ...(body.cursor !== undefined ? { cursor: body.cursor } : {}),
        boundInstanceName,
      });
      return json({
        ok: true,
        linked: result.linked,
        ...(result.continueCursor !== undefined ? { continueCursor: result.continueCursor } : {}),
      });
    }
    case "heartbeat": {
      await ctx.runMutation(internal.stream.heartbeatStream, {
        messageId: body.messageId as Id<"messages">,
        boundInstanceName,
      });
      return json({ ok: true });
    }
    case "setSessionActiveTokens": {
      await ctx.runMutation(internal.stream.setSessionActiveTokens, {
        chatId: body.chatId as Id<"chats">,
        activeTokens: body.activeTokens as number,
        boundInstanceName,
        observedAt:
          typeof body.observedAt === "number" ? body.observedAt : undefined,
      });
      return json({ ok: true });
    }
    case "setSessionMeta": {
      await ctx.runMutation(internal.stream.setSessionMeta, {
        chatId: body.chatId as Id<"chats">,
        meta: body.meta,
        boundInstanceName,
      });
      await traceIngest(ctx, {
        kind: "openclaw.ingest",
        chatId: body.chatId,
        correlationId: body.chatId,
        meta: {
          op: body.op,
          // Non-PHI knob labels + derived context % only — never raw counts/PHI.
          model: body.meta.model,
          thinkingLevel: body.meta.thinkingLevel,
          pctContext:
            body.meta.totalTokens != null && body.meta.contextTokens
              ? Math.round(
                  (body.meta.totalTokens / body.meta.contextTokens) * 100,
                )
              : undefined,
          ok: true,
        },
      });
      return json({ ok: true });
    }
    case "projectedBubble": {
      const result = await ctx.runQuery(internal.transcriptProjection.projectedBubble, {
        chatId: body.chatId as Id<"chats">,
        boundInstanceName,
        sessionKey: String(body.sessionKey ?? ""),
        runId: String(body.runId ?? ""),
        segment: typeof body.segment === "number" && Number.isFinite(body.segment) ? body.segment : 0,
      });
      return json(result);
    }
    case "getRehydrationContext": {
      // Network input: an agent reference is used only when both names are strings,
      // and a ceiling only when it is a finite number — anything else is ignored, as
      // an older bridge's body that carries none of them.
      const agentRef = (raw: unknown) => {
        if (raw === null || typeof raw !== "object") return undefined;
        const r = raw as { instanceName?: unknown; agentId?: unknown };
        return typeof r.instanceName === "string" && typeof r.agentId === "string"
          ? { instanceName: r.instanceName, agentId: r.agentId }
          : undefined;
      };
      const forAgent = agentRef(body.forAgent);
      const sinceLastReplyOf = agentRef(body.sinceLastReplyOf);
      const maxChars =
        typeof body.maxChars === "number" && Number.isFinite(body.maxChars)
          ? body.maxChars
          : undefined;
      const result = await ctx.runQuery(internal.stream.rehydrationContext, {
        chatId: body.chatId as Id<"chats">,
        boundInstanceName,
        excludeMessageId: body.excludeMessageId
          ? (body.excludeMessageId as Id<"messages">)
          : undefined,
        ...(forAgent ? { forAgent } : {}),
        ...(sinceLastReplyOf ? { sinceLastReplyOf } : {}),
        ...(maxChars !== undefined ? { maxChars } : {}),
      });
      // Metadata only — NEVER the history text (PHI). Just whether we re-hydrated
      // and how many prior turns were included.
      await traceIngest(ctx, {
        kind: "openclaw.ingest",
        chatId: body.chatId,
        correlationId: body.chatId,
        meta: {
          op: body.op,
          rehydrated: result.history !== null,
          turnCount: result.turnCount,
          ...(result.sinceFound !== undefined ? { sinceFound: result.sinceFound } : {}),
          ok: true,
        },
      });
      return json(result);
    }
    case "applySubAgentRowStatus": {
      // Network input: each field is used only in the shape upstream mints, else dropped
      // (an unknown status reads as no status — the badge then says "unknown").
      const result = await ctx.runMutation(internal.subAgents.applySubAgentRowStatus, {
        chatId: body.chatId as Id<"chats">,
        boundInstanceName,
        childSessionKey: String(body.childSessionKey ?? ""),
        ...(isSessionRunStatus(body.status) ? { status: body.status } : {}),
        ...(typeof body.hasActiveRun === "boolean" ? { hasActiveRun: body.hasActiveRun } : {}),
        ...(typeof body.runId === "string" && body.runId.length > 0 && body.runId.length <= 256
          ? { runId: body.runId }
          : {}),
        ...(typeof body.snapshotAt === "number" &&
        Number.isFinite(body.snapshotAt) &&
        body.snapshotAt >= 0
          ? { snapshotAt: body.snapshotAt }
          : {}),
        ...(typeof body.parentKey === "string" && body.parentKey.length > 0 && body.parentKey.length <= 512
          ? { parentKey: body.parentKey }
          : {}),
        ...(body.absent === true ? { absent: true } : {}),
      });
      await traceIngest(ctx, {
        kind: "openclaw.ingest",
        chatId: body.chatId,
        correlationId: body.chatId,
        meta: {
          op: body.op,
          // Structural only: the row's word and whether it was applied.
          ...(isSessionRunStatus(body.status) ? { status: body.status } : {}),
          applied: result.applied,
          ...(result.applied ? { display: result.display } : { reason: result.reason }),
          ok: true,
        },
      });
      return json(result);
    }
    case "missingSubAgentRows": {
      const keys = Array.isArray(body.presentKeys)
        ? body.presentKeys.filter((k): k is string => typeof k === "string" && k.length <= 512)
        : null;
      if (keys === null || typeof body.parentKey !== "string" || body.parentKey.length === 0) {
        return json({ error: "bad missingSubAgentRows body" }, 400);
      }
      const result = await ctx.runQuery(internal.subAgents.missingSubAgentRows, {
        chatId: body.chatId as Id<"chats">,
        boundInstanceName,
        parentKey: body.parentKey,
        presentKeys: keys,
      });
      await traceIngest(ctx, {
        kind: "openclaw.ingest",
        chatId: body.chatId,
        correlationId: body.chatId,
        // Counts only — never the keys.
        meta: { op: body.op, presentCount: keys.length, missing: result.keys.length, ok: true },
      });
      return json(result);
    }
    case "upsertSubAgent": {
      await ctx.runMutation(internal.subAgents.upsertSubAgent, {
        chatId: body.chatId as Id<"chats">,
        // The PROVEN instance (per-bridge auth) WINS over the self-asserted body
        // field — a bridge can no longer stamp another gateway's name on a
        // sub-agent row. Falls back to the (legacy shared path's) self-asserted
        // value only when no instance was proven.
        // The PROVEN instance — the self-asserted body field is ignored.
        instanceName: boundInstanceName,
        // ATOMIC cross-gateway re-check inside the mutation (global-key TOCTOU +
        // parentMessageId).
        boundInstanceName,
        childSessionKey: body.childSessionKey,
        ...subAgentRecordArgs(body),
      });
      await traceIngest(ctx, {
        kind: "openclaw.ingest",
        chatId: body.chatId,
        correlationId: body.chatId,
        meta: {
          op: body.op,
          // Structural only — never the child's result text/task content.
          status: body.status,
          ...(body.phase !== undefined ? { phase: body.phase } : {}),
          hasResult: body.resultText != null,
          // Content-free: how MANY tools the child has used (never the names/args).
          ...(Array.isArray(body.tools) ? { toolCount: body.tools.length } : {}),
          ok: true,
        },
      });
      return json({ ok: true });
    }
    case "upsertSubAgentBatch": {
      // ONE chat and ONE child per batch, stated once: a record naming another chat or
      // another child is refused with the whole batch (nothing written) rather than
      // quietly applied under the batch's keys.
      const records: unknown = body.records;
      const valid =
        Array.isArray(records) &&
        records.length >= 1 &&
        records.length <= MAX_SUBAGENT_BATCH_RECORDS &&
        records.every(
          (r) =>
            r !== null &&
            typeof r === "object" &&
            !Array.isArray(r) &&
            ((r as { chatId?: unknown }).chatId === undefined ||
              (r as { chatId?: unknown }).chatId === body.chatId) &&
            ((r as { childSessionKey?: unknown }).childSessionKey === undefined ||
              (r as { childSessionKey?: unknown }).childSessionKey === body.childSessionKey),
        );
      if (!valid) {
        await traceIngestRejected(ctx, body.op, 400, "invalid_body");
        return json({ ok: false, error: "invalid body" }, 400);
      }
      const list = records as Array<Extract<IngestOp, { op: "upsertSubAgent" }>>;
      const res = await ctx.runMutation(internal.subAgents.upsertSubAgentBatch, {
        chatId: body.chatId as Id<"chats">,
        // The PROVEN instance, as for the single op.
        instanceName: boundInstanceName,
        boundInstanceName,
        childSessionKey: body.childSessionKey,
        records: list.map((r) => subAgentRecordArgs(r)),
      });
      const last = list[res.applied - 1];
      await traceIngest(ctx, {
        kind: "openclaw.ingest",
        chatId: body.chatId,
        correlationId: body.chatId,
        meta: {
          op: body.op,
          // Structural only: how many records came, how many this transaction wrote, and
          // the status of the last one written.
          count: list.length,
          applied: res.applied,
          ...(last !== undefined ? { status: last.status } : {}),
          ok: true,
        },
      });
      return json({ ok: true, applied: res.applied });
    }
    case "upsertSubAgentToolPart": {
      await ctx.runMutation(internal.subAgents.upsertSubAgentToolPart, {
        chatId: body.chatId as Id<"chats">,
        childSessionKey: body.childSessionKey,
        toolCallId: body.toolCallId,
        name: body.name,
        status: body.status,
        argsText: body.argsText,
        resultText: body.resultText,
        // ATOMIC cross-gateway re-check (global (childSessionKey, toolCallId) key).
        boundInstanceName,
      });
      await traceIngest(ctx, {
        kind: "openclaw.ingest",
        chatId: body.chatId,
        correlationId: body.chatId,
        meta: {
          op: body.op,
          // Structural only — the tool's args/result are the child's CONTENT (shown
          // in-app), never written to the observability trace; only presence flags.
          status: body.status,
          hasArgs: body.argsText != null,
          hasResult: body.resultText != null,
          ok: true,
        },
      });
      return json({ ok: true });
    }
    case "recordSubAgentInteractionReply": {
      await ctx.runMutation(
        internal.subAgentInteractions.recordInteractionReply,
        {
          interactionId: body.interactionId as Id<"subAgentInteractions">,
          status: body.status,
          replyText: body.replyText,
          errorMessage: body.errorMessage,
          ...(body.widgetOmitted === true ? { widgetOmitted: true } : {}),
          ...(body.provisional === true ? { provisional: true } : {}),
          boundInstanceName,
        },
      );
      await traceIngest(ctx, {
        kind: "openclaw.ingest",
        chatId: undefined,
        meta: {
          op: body.op,
          // Structural only — the reply text is the user's in-app content, never traced.
          status: body.status,
          hasReply: body.replyText != null,
        },
      });
      return json({ ok: true });
    }
    case "upsertAgentRequest": {
      const source = AGENT_REQUEST_SOURCE_SET.has(body.source)
        ? (body.source as AgentRequestSource)
        : null;
      if (source === null || typeof body.providerRequestId !== "string") {
        return json({ ok: false, error: "invalid agent request" }, 400);
      }
      const approvalKind =
        body.approvalKind === "exec" ||
        body.approvalKind === "plugin" ||
        body.approvalKind === "system-agent"
          ? body.approvalKind
          : undefined;
      const res = await ctx.runMutation(internal.agentRequests.upsertFromBridge, {
        chatId: body.chatId as Id<"chats">,
        boundInstanceName,
        ...(typeof body.messageId === "string" ? { messageId: body.messageId } : {}),
        ...(typeof body.agentId === "string" ? { agentId: body.agentId } : {}),
        source,
        providerRequestId: body.providerRequestId,
        ...(approvalKind !== undefined ? { approvalKind } : {}),
        ...(typeof body.sessionKey === "string" ? { sessionKey: body.sessionKey } : {}),
        ...(typeof body.runId === "string" ? { runId: body.runId } : {}),
        ...(typeof body.seq === "number" ? { seq: body.seq } : {}),
        ...(typeof body.providerCreatedAt === "number"
          ? { providerCreatedAt: body.providerCreatedAt }
          : {}),
        ...(typeof body.supersedesBeforeSeq === "number"
          ? { supersedesBeforeSeq: body.supersedesBeforeSeq }
          : {}),
        ...(body.answerById === true ? { answerById: true } : {}),
        ...(typeof body.providerSeenSeq === "number" ? { providerSeenSeq: body.providerSeenSeq } : {}),
        ...(typeof body.providerSeenEpoch === "string" ? { providerSeenEpoch: body.providerSeenEpoch } : {}),
        ...(typeof body.expiresAt === "number" ? { expiresAt: body.expiresAt } : {}),
        questions: body.questions,
        approval: body.approval,
        credential: body.credential,
      });
      await traceIngest(ctx, {
        kind: "openclaw.ingest",
        chatId: body.chatId,
        correlationId: body.chatId,
        // Structural only — never the question, the command or the prompt.
        meta: { op: body.op, source, created: res.created, ok: res.id !== null },
      });
      return json({ ok: true, id: res.id, created: res.created });
    }
    case "settleAgentRequest": {
      const status =
        body.status === "answered" ||
        body.status === "allowed" ||
        body.status === "denied" ||
        body.status === "expired" ||
        body.status === "cancelled"
          ? body.status
          : null;
      if (status === null || typeof body.providerRequestId !== "string") {
        return json({ ok: false, error: "invalid agent request settle" }, 400);
      }
      const decision =
        body.decision === "allow-once" ||
        body.decision === "allow-session" ||
        body.decision === "allow-always" ||
        body.decision === "deny"
          ? body.decision
          : undefined;
      // The provider's verdict, WHOLE or not at all: a filtered or cut copy is a different
      // answer, and could match ours by its remainder (codex P2). Unreadable → said so.
      const wellFormed = (a: unknown): a is { id: string; values: string[] } =>
        typeof a === "object" &&
        a !== null &&
        typeof (a as { id?: unknown }).id === "string" &&
        Array.isArray((a as { values?: unknown }).values) &&
        ((a as { values: unknown[] }).values).every((x) => typeof x === "string");
      // Absent is readable (no verdict carried); anything else must be the list, whole —
      // `answers: {}` is a verdict we cannot read, never an absence (codex P2, 0.21.5 pass 22).
      const answersReadable =
        body.answers === undefined ||
        (Array.isArray(body.answers) &&
          body.answers.length <= SETTLE_ANSWERS_MAX &&
          body.answers.every(wellFormed));
      const answers =
        Array.isArray(body.answers) && answersReadable
          ? (body.answers as Array<{ id: string; values: string[] }>)
          : undefined;
      const res = await ctx.runMutation(internal.agentRequests.settleFromBridge, {
        chatId: body.chatId as Id<"chats">,
        boundInstanceName,
        providerRequestId: body.providerRequestId,
        ...(typeof body.providerCreatedAt === "number"
          ? { providerCreatedAt: body.providerCreatedAt }
          : {}),
        ...(body.family === "question" || body.family === "approval" ? { family: body.family } : {}),
        ...(typeof body.questionShape === "string" && body.questionShape.length <= SETTLE_SHAPE_MAX
          ? { questionShape: body.questionShape }
          : {}),
        ...(typeof body.providerSeenSeq === "number" && Number.isFinite(body.providerSeenSeq)
          ? { providerSeenSeq: body.providerSeenSeq }
          : {}),
        status,
        ...(answers !== undefined ? { answers } : {}),
        ...(answersReadable ? {} : { answersUnreadable: true }),
        ...(decision !== undefined ? { decision } : {}),
      });
      await traceIngest(ctx, {
        kind: "openclaw.ingest",
        chatId: body.chatId,
        correlationId: body.chatId,
        meta: { op: body.op, status, settled: res.settled, outcome: res.outcome },
      });
      // What the settle DID — closed the card, kept the verdict for a card not recorded yet,
      // or nothing: the bridge reads it instead of taking any answer for a closed card.
      return json({ ok: true, settled: res.settled, outcome: res.outcome });
    }
    case "agentRequestGatewayFailed": {
      if (typeof body.providerRequestId !== "string" || body.providerRequestId === "") {
        return json({ ok: false, error: "invalid agent request gateway failure" }, 400);
      }
      const res = await ctx.runMutation(internal.agentRequests.markGatewayFailedFromBridge, {
        chatId: body.chatId as Id<"chats">,
        boundInstanceName,
        providerRequestId: body.providerRequestId,
        ...(typeof body.providerCreatedAt === "number" && Number.isFinite(body.providerCreatedAt)
          ? { providerCreatedAt: body.providerCreatedAt }
          : {}),
      });
      await traceIngest(ctx, {
        kind: "openclaw.ingest",
        chatId: body.chatId,
        correlationId: body.chatId,
        // Structural only — never the command.
        meta: { op: body.op, outcome: res.outcome },
      });
      return json({ ok: true, outcome: res.outcome });
    }
    case "applyTranscript": {
      // Shape is re-validated by the mutation's validators (a malformed body is a 500
      // traced as `handler_threw`, never a partial write); the barrier is atomic inside.
      const res = await ctx.runMutation(internal.transcriptProjection.applyTranscript, {
        chatId: body.chatId as Id<"chats">,
        boundInstanceName,
        sessionKey: body.sessionKey,
        sessionId: typeof body.sessionId === "string" ? body.sessionId : "",
        kind: body.kind,
        ...(typeof body.deltaCursor === "string" ? { deltaCursor: body.deltaCursor } : {}),
        rows: body.rows as never,
        terminals: body.terminals as never,
        ...(Array.isArray(body.activeRunIds)
          ? {
              activeRunIds: body.activeRunIds.filter(
                (x): x is string => typeof x === "string",
              ),
            }
          : {}),
        ...(typeof body.hasActiveRun === "boolean" ? { hasActiveRun: body.hasActiveRun } : {}),
        // Final design step 4: the session row's failed / timed-out last run (re-validated
        // by the mutation's validator; anything else is dropped here).
        ...(lastRunFailureOf(body.lastRunFailure) ?? {}),
        ...(typeof body.queueMode === "string" && body.queueMode.length <= 32
          ? { queueMode: body.queueMode }
          : {}),
        ...(typeof body.effectiveQueueMode === "string" && body.effectiveQueueMode.length <= 32
          ? { effectiveQueueMode: body.effectiveQueueMode }
          : {}),
        unidentified:
          typeof body.unidentified === "number" && Number.isFinite(body.unidentified)
            ? body.unidentified
            : 0,
        ...(typeof body.readAt === "number" && Number.isFinite(body.readAt)
          ? { readAt: body.readAt }
          : {}),
        ...(Array.isArray(body.inputRunIds)
          ? { inputRunIds: body.inputRunIds.filter((x): x is string => typeof x === "string") }
          : {}),
        ...(body.pendingInputs !== undefined && body.pendingInputs !== null
          ? { pendingInputs: body.pendingInputs as never }
          : {}),
        ...(Array.isArray(body.inputReceipts) ? { inputReceipts: body.inputReceipts as never } : {}),
        ...(Array.isArray(body.inputAbsent)
          ? { inputAbsent: body.inputAbsent.filter((x): x is string => typeof x === "string") }
          : {}),
        ...(Array.isArray(body.inputUnreadable)
          ? {
              inputUnreadable: body.inputUnreadable.filter(
                (x): x is string => typeof x === "string",
              ),
            }
          : {}),
        ...(Array.isArray(body.foregroundRunIds)
          ? {
              foregroundRunIds: body.foregroundRunIds
                .filter((x): x is string => typeof x === "string")
                .slice(0, 10),
            }
          : {}),
        ...(body.textsOnly === true ? { textsOnly: true } : {}),
      });
      // NO per-apply trace row: reads follow every run terminal, and the cursor doc
      // already carries the counters an operator needs (reads, resets, unidentified).
      return json(res);
    }
    case "transcriptFileCopied": {
      // Shapes re-validated by the mutation; the reason/sha are closed or bounded there.
      const res = await ctx.runMutation(internal.transcriptFiles.finalizeCopy, {
        boundInstanceName,
        fileId: String(body.fileId),
        storageId: String(body.storageId),
        sha256: typeof body.sha256 === "string" ? body.sha256 : "",
        sizeBytes: typeof body.sizeBytes === "number" && Number.isFinite(body.sizeBytes) ? body.sizeBytes : -1,
        mimeType: typeof body.mimeType === "string" ? body.mimeType.slice(0, 128) : "",
      });
      return json(res);
    }
    case "transcriptFileFailed": {
      const outcome = body.outcome === "gone" || body.outcome === "refused" ? body.outcome : "retry";
      const res = await ctx.runMutation(internal.transcriptFiles.noteCopyFailure, {
        boundInstanceName,
        fileId: String(body.fileId),
        outcome,
        reason: typeof body.reason === "string" ? body.reason.slice(0, 64) : "other",
      });
      return json(res);
    }
    default:
      await traceIngestRejected(ctx, (body as { op?: unknown }).op, 400, "unknown_op");
      return json({ ok: false, error: "unknown op" }, 400);
  }
  } catch (e) {
    // ATOMIC barrier throw from ANY write mutation (the in-transaction
    // chatAllowsInstance re-check) → 403. Any other error re-throws — a real
    // failure must never read as a cross-instance denial.
    const msg = e instanceof Error ? e.message : String(e);
    if (!msg.includes("forbidden: cross-instance")) {
      // The 500 the bridge reports as `ConvexIngestError.<op>.500`: traced HERE too, so
      // the drift sample on the bridge and a row on this side name the same write.
      // Content-free — the op and the status, never the message.
      await traceIngestRejected(ctx, body.op, 500, "handler_threw", {
        errorClass: ingestErrorClass(e),
        chatRef: await hashedChatRef((body as { chatId?: unknown }).chatId),
      });
      throw e;
    }
    return await forbiddenResponse(ctx, body.op, boundInstanceName, true);
  }
});

/** An ingest op as it may be STORED: the bridge's literal (`IngestOp["op"]`), or a
 *  sentinel — a 400 can carry anything, and a trace never stores wire text. */
const INGEST_OP_LABEL = /^[A-Za-z][A-Za-z0-9]{0,39}$/;

/** `openclaw.ingest.rejected`: Convex refused a bridge write with a 400 or a 500. The
 *  bridge sees the same refusal as `ConvexIngestError.<op>.<status>` in its drift report;
 *  this row is the Convex side of it, so the two can be matched. Structural only. */
async function traceIngestRejected(
  ctx: ActionCtx,
  op: unknown,
  status: 400 | 500,
  reason: "invalid_body" | "unknown_op" | "handler_threw",
  /** A thrown handler only: the error's CLASS and the chat's hashed reference — never the
   *  message, never the id (lib/ingestErrorClass). */
  thrown?: { errorClass: IngestErrorClass; chatRef: string | null },
): Promise<void> {
  await traceIngest(ctx, {
    kind: "openclaw.ingest.rejected",
    status,
    meta: {
      op: typeof op === "string" && INGEST_OP_LABEL.test(op) ? op : op == null ? "«none»" : "«unprintable»",
      status,
      reason,
      ...(thrown === undefined
        ? {}
        : { errorClass: thrown.errorClass, ...(thrown.chatRef === null ? {} : { chatRef: thrown.chatRef }) }),
    },
  });
}

function json(value: unknown, status = 200): Response {
  return new Response(JSON.stringify(value), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

/** The cross-instance 403: traced (structural meta only — the calling instance
 *  NAME, never chat data) + a stable error body. `atomic` distinguishes the
 *  in-mutation barrier (the TOCTOU catch) from the boundary fast-path. */
async function forbiddenResponse(
  ctx: ActionCtx,
  op: string,
  boundInstance: string,
  atomic: boolean,
): Promise<Response> {
  await traceIngest(ctx, {
    kind: "openclaw.ingest.denied",
    status: 403,
    meta: { reason: "cross_instance", op, boundInstance, atomic },
  });
  return json({ ok: false, error: "forbidden: cross-instance target" }, 403);
}

/** The `lastRunFailure` an apply carries, in the shape the mutation takes — or null. */
function lastRunFailureOf(
  value: unknown,
): { lastRunFailure: { runId: string; status: "failed" | "timeout"; error: string } } | null {
  if (typeof value !== "object" || value === null) return null;
  const v = value as Record<string, unknown>;
  if (typeof v.runId !== "string" || typeof v.error !== "string") return null;
  if (v.status !== "failed" && v.status !== "timeout") return null;
  if (v.runId.length === 0 || v.runId.length > 256 || v.error.length > 4096) return null;
  return { lastRunFailure: { runId: v.runId, status: v.status, error: v.error } };
}

/** The repère of a queue-mode write (convex/lib/liveTail.ts `RowsMark`), read from an
 *  untrusted body: dropped whole unless well formed — a malformed one costs the pairing of
 *  that write (it then only adds), never the write. Bounded like the wait that keeps it. */
function rowsMarkOf(raw: unknown): { rows?: { through: number; needed: Array<{ runId: string; seq: number }> } } {
  if (typeof raw !== "object" || raw === null) return {};
  const { through, needed } = raw as { through?: unknown; needed?: unknown };
  if (typeof through !== "number" || !Number.isSafeInteger(through) || through < 0) return {};
  if (!Array.isArray(needed) || needed.length > 256) return {};
  const refs: Array<{ runId: string; seq: number }> = [];
  for (const r of needed) {
    if (typeof r !== "object" || r === null) return {};
    const { runId, seq } = r as { runId?: unknown; seq?: unknown };
    if (typeof runId !== "string" || runId === "" || runId.length > 512) return {};
    if (typeof seq !== "number" || !Number.isSafeInteger(seq) || seq < 0) return {};
    refs.push({ runId, seq });
  }
  return { rows: { through, needed: refs.slice(-64) } };
}
