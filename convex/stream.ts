// Mutations called BY THE BRIDGE to stream normalized OpenClaw events into the
// reactive DB. These map 1:1 onto the normalizer's stable bridge events
// (see backend/app/normalizer.py and docs/BRIDGE_PROTOCOL.md):
//
//   run.status (begin)  -> startAssistant  (creates the streaming message)
//   message.delta       -> appendDelta     (append text)
//   message.snapshot    -> setSnapshot     (replace text)
//   tool.status / media -> addPart         (structured parts)
//   message.final       -> finalize        (complete | error | aborted)
//
// SECURITY: these are `internalMutation`s — NOT callable from the browser.
// The bridge authenticates to Convex with a deploy/service key (bridge env
// only) and invokes them via `internal.stream.*`. They therefore carry no
// user identity; access scoping for these writes is structural (the bridge is
// trusted and only writes to the chat it was told to). Public read access is
// still gated per-user in messages.ts, so a user can never read another user's
// streamed message.

import { capReasoningText, MESSAGE_THINKING_BYTES, producingAgentOf, sessionDigest, showsReasoning } from "./lib/reasoningDisplay";
import { catchUpLiveBubbleFromRows } from "./lib/rowParts";
import { WIDGET_TITLE_MAX_CHARS, WIDGET_VIEW_ID_RE, partWidgetField } from "./lib/widgetDescriptor";
import { conversationWantsWidgets, viewRegisteredTo, widgetInstanceFor } from "./widgets";
import { v, type ObjectType } from "convex/values";
import { boundPartDepth } from "./lib/partDepth";
import { contentLocaleForInstance } from "./lib/serverLocale";
import {
  KNOWN_ERROR_CODES,
  maskCredentialId,
  PER_AGENT_FAILURE_CAUSES,
  reauthProviderFromText,
} from "./lib/chatRenderState";
import { SESSION_ACCESS_FIELDS } from "./lib/sessionAccess";
import { internalMutation, internalQuery, MutationCtx, type QueryCtx } from "./_generated/server";
import { internal } from "./_generated/api";
import { MESSAGE_WINDOW } from "./messages";
import {
  deliveryChildKey,
  deliveryIdentityKey,
  deliveryPartStamp,
  isDeliveryRun,
  isRequesterSettleRun,
  parseRequesterSettleRun,
  taskDeliveryIdentity,
  taskDeliveryOutcome,
} from "./lib/deliveryRuns";
import { spawnAccepted, yieldHandedOff } from "./lib/toolOutcome";
import { Doc, Id } from "./_generated/dataModel";
import { messagePart } from "./schema";
import { traceRegressionSummary, traceStream } from "./lib/streamTrace";
import { isWatchdogOrphan } from "./lib/streamOrphan";
import { writeTraceEvent } from "./observability";
import {
  nextRegressionState,
  normalizeSnapshotSource,
} from "./lib/snapshotRegression";
import {
  deleteFileRowsForStorage,
  deleteFilesByMessage,
  isFilePart,
  recordFileForPart,
} from "./lib/files";
import { drainNextQueued, endProjectedActivityOfRun, MAX_QUEUED_PER_CHAT } from "./lib/outboxQueue";
import { MAX_ADDRESSED_AGENTS } from "./lib/agentMentions";
import { maybeScheduleTurnRetry } from "./turnRetry";
import { regroupIfLaunchWaits, scheduleRegroup } from "./displayGroups";
import { deletedRunSegment, MAX_RUN_ID_CHARS, purgeRowTextsOfMessage, transcriptStoredText } from "./lib/transcriptProjection";
import { bubbleInScope, liveBubbleFor, reopenTranscriptRun, settledProjectedBubble } from "./lib/projectedRuns";
import {
  ALL_ROWS_SHOWN,
  composeQueueText,
  wholeQueueText,
  composeQueueTextFull,
  newRunRowsCache,
  settledQueueFields,
  dueRows,
  extendsShown,
  holdsOfMessage,
  holdsOfRow,
  levelsOf,
  materializeQueueText,
  editSettledOwnText,
  settledWaitWithinBound,
  messageHoldPatch,
  NO_HOLD,
  QUEUE_FIELDS_CLEARED,
  queueLeadOf,
  releaseHoldOnDueRows,
  newRowsReadBudget,
  rowHoldPatch,
  rowsSpeak,
  stepTail,
  stepTerminal,
  MAX_ROWS_NEEDED,
  MAX_WAIT_TEXTS_BYTES,
  MAX_SETTLED_TEXTS_BYTES,
  QUEUE_MAX_TEXT_BYTES,
  type RowsMark,
  withoutLead,
  type Holds,
  type TailStep,
} from "./lib/liveTail";
import { FILE_JOB_MAX_DEFER_MS, UPLOAD_MARKER_MAX_MS } from "./lib/fileJobs";
import { isExplicitTerminal, utf8Bytes } from "./lib/bubbleProjection";
import { maybeReparkPreemptedTurn } from "./preemptRepark";
import { chatAllowsInstance } from "./lib/ingestAuthz";
import { GATEWAY_NOTICES_PER_BUBBLE } from "./lib/modelFallback";
import { currentPlanIndex, usablePlanStamp } from "./lib/planOrder";

// ── ATOMIC ingest authorization (cross-gateway barrier) ──────────────────────
// Runs INSIDE the write transaction (no authorize→write TOCTOU): when the
// ingest passes the caller's proven instance (per-bridge auth), the write's
// target chat must allow it — else throw; the ingest httpAction maps the
// throw to 403. `bound === undefined` = a trusted INTERNAL caller (watchdog,
// dispatch failure path, tests) — no enforcement.
const CROSS_INSTANCE = "forbidden: cross-instance stream target";

async function assertChatBound(
  ctx: MutationCtx | Parameters<typeof chatAllowsInstance>[0],
  chatId: Id<"chats">,
  bound: string | undefined,
): Promise<void> {
  if (bound === undefined) return;
  if (!(await chatAllowsInstance(ctx, chatId, bound))) {
    throw new Error(CROSS_INSTANCE);
  }
}

/** Hot-path variant: authorize against the streamingText row ALREADY READ.
 *  The `boundInstance` stamp (validated atomically at startAssistant) is the
 *  zero-extra-reads compare; a legacy row without the stamp falls back to the
 *  chat check. */
async function assertRowBound(
  ctx: MutationCtx,
  row: { boundInstance?: string; chatId: Id<"chats"> },
  bound: string | undefined,
): Promise<void> {
  if (bound === undefined) return;
  if (row.boundInstance !== undefined) {
    if (row.boundInstance !== bound) throw new Error(CROSS_INSTANCE);
    return;
  }
  await assertChatBound(ctx, row.chatId, bound);
}

/** Message-scoped variant: the DURABLE owner stamp on the message doc wins
 *  (survives finalize — the live row is deleted then); an unstamped legacy
 *  message falls back to the chat check. */
async function assertMessageBound(
  ctx: MutationCtx,
  message: { boundInstance?: string; chatId: Id<"chats"> },
  bound: string | undefined,
): Promise<void> {
  if (bound === undefined) return;
  if (message.boundInstance !== undefined) {
    if (message.boundInstance !== bound) throw new Error(CROSS_INSTANCE);
    return;
  }
  await assertChatBound(ctx, message.chatId, bound);
}

/** The optional proven-instance arg every ingest-reachable mutation takes. */
const boundArg = { boundInstanceName: v.optional(v.string()) };
import { requireActive, requireReachableChat } from "./lib/access";
import { activeRecording, recordDelta } from "./deliveryTiming";
import { correlateDocumentaryFetch } from "./documentAttachments";
import { correlateCuration } from "./agentFileCuration";
import { correlateConversion } from "./fileRenditions";
import {
  correlateSummarize,
  enrichedTurnText,
  loadChildResults,
} from "./chatSummaries";
import { compareOrder, effectiveOrder } from "./lib/messageOrder";
import {
  agentHistoryLabels,
  attributeHistoryAgents,
  composeRehydration,
  historyAgentKey,
  rehydrationBudgetChars,
  type HistoryAgentRef,
} from "./lib/rehydration";
import {
  composeQuotedText,
  hasQuotes,
  quotedRefsOf,
  quotesPreamble,
} from "./lib/quoteReply";
import { providerSessionClearPatch } from "./lib/providerSession";
import { safeAuthorLabel, userTurnAuthorLabels } from "./lib/turnAuthors";
import { reclaimUnheldBlob } from "./lib/blobSweep";
import { partStorageField } from "./lib/blobs";
import {
  clearLiveActivity,
  stampLiveActivity,
  writeLiveActivity,
} from "./lib/liveTurnDifficulty";
import { settleChildEnd } from "./lib/subAgentSettle";

// Optional delivery-recorder fields the bridge attaches to a stream write while a
// turn is being recorded (see convex/deliveryTiming.ts). `recSessionId` is the
// session the turn was started under — Convex records only when it still matches the
// ACTIVE session (so a late delta from an old turn can't be mis-filed into a newer
// session). `bridgeRecvAt` (t0, when the bridge received this flush's first delta) +
// `bridgeSentAt` (t1) bound the single-clock bridge-internal segment; `bridgeSentAt`
// + `bridgeSkew` feed segment A; `sizeBytes` is the flush size (UTF-8). All absent
// (and ignored) when not recording.
const recArgs = {
  recSessionId: v.optional(v.string()),
  bridgeRecvAt: v.optional(v.number()),
  bridgeSentAt: v.optional(v.number()),
  bridgeSkew: v.optional(v.number()),
  sizeBytes: v.optional(v.number()),
};

// Create the streaming assistant message for a run. Returns the message id the
// bridge then threads through the rest of the stream calls.
//
// We derive the owning user from the chat so the new message carries the same
// `userId` (needed for the per-user read scoping in messages.ts).
export const startAssistant = internalMutation({
  args: {
    chatId: v.id("chats"),
    runId: v.optional(v.string()),
    // The gateway session key the turn runs under (additive; old bridges omit it).
    // The DETERMINISTIC reply-to-send join: the hybrid-rehydration correlate
    // matches the summarize job's openclawChatId nonce inside it instead of
    // racing on message creation times.
    turnSessionKey: v.optional(v.string()),
    // The outbox row this turn was dispatched from (see schema note): the
    // correlation outboxReconcile needs to tell "this send never ran" from
    // "its ack was lost". Absent on gateway-initiated turns.
    dispatchOutboxId: v.optional(v.string()),
    // PROJECTION `on` (phase 4): the bubble opens at the run's first visible content,
    // which can come AFTER steered inputs cut the run (CU-20): it is that segment.
    runSegment: v.optional(v.number()),
    // 0.102.1 (Codex pass 2): the bridge opens it for a projected (OpenClaw) turn — stamped
    // on the bubble (`messages.projectedTurn`), which the stuck-stream watchdog reads.
    projectedTurn: v.optional(v.boolean()),
    ...boundArg,
  },
  // NULL = "this run has nowhere to land": the user stopped the work it
  // delivers, so it is dropped whole rather than given a message to write into.
  // Every other outcome is a message id (a fresh turn, a merged announce, or a
  // silent terminal rebroadcast).
  returns: v.union(v.id("messages"), v.null()),
  // THE ONE OPENING POINT of a live bubble (codex review 9): whatever path the run takes — a
  // fresh bubble, its own bubble handed back (`:retry-N`, a replayed delivery), a settled
  // bubble resumed, a parent reopened for an announce merge — what the run's rows already
  // said before the bubble was open is taken up here (lib/rowParts.ts
  // `catchUpLiveBubbleFromRows`), never left for the terminal.
  handler: async (ctx, args) => {
    // Read for a conversation that stored transcript text only (`storedText`, as the core
    // decides it): one never `on` costs exactly what it did (projectionInvariance.test.ts).
    const seen = { storedText: false };
    const opened = await startAssistantCore(ctx, args, seen);
    if (opened !== null && seen.storedText && args.runId !== undefined) await catchUpLiveBubbleFromRows(ctx, opened, args.runId);
    // Whatever path opened it (fresh, handed back, resumed, reopened for a merge): the bubble
    // now streams a projected turn. Only on the bridge's word, so a Hermes turn writes nothing.
    if (opened !== null && args.projectedTurn === true) {
      const doc = await ctx.db.get(opened);
      if (doc !== null && doc.projectedTurn !== true) await ctx.db.patch(opened, { projectedTurn: true });
    }
    return opened;
  },
});

async function startAssistantCore(
  ctx: MutationCtx,
  {
    chatId,
    runId,
    turnSessionKey,
    dispatchOutboxId,
    runSegment,
    boundInstanceName,
  }: {
    chatId: Id<"chats">;
    runId?: string;
    turnSessionKey?: string;
    dispatchOutboxId?: string;
    runSegment?: number;
    boundInstanceName?: string;
  },
  seen: { storedText: boolean },
): Promise<Id<"messages"> | null> {
    // REFUSE a turn whose dispatch was already SETTLED. Aborting the Convex-side POST
    // does not cancel the bridge's `/send` handler: a handler blocked past the
    // reconciliation window (an unbounded internal fetch, a paused process) could
    // reach this point long after `outboxReconcile` failed the row, told the user so,
    // and drained the next queued send — starting the old turn then would overlap two
    // turns on one session and produce a reply under an error card (codex P1). The
    // row's terminal state is the authority, and this is the last place to read it.
    // Throwing is a supported path: the bridge disarms its replay buffer and reports
    // the failed turn (server.ts "beginTurn threw AFTER the ack").
    // A CHAINED reply (the 2nd..Nth agent its message was addressed to) is stamped
    // with ITS agent: the user message names only the first, and an unstamped reply
    // inherits that one — the thread, the export and the rehydrated history would
    // all sign the second agent's answer with the first agent's name.
    let chainedAgent: { instanceName: string; agentId: string } | null = null;
    /** The dispatch's outbox row, as read here (reused below — never read twice). */
    let dispatchRow: Doc<"outbox"> | null = null;
    if (dispatchOutboxId !== undefined) {
      const rowId = ctx.db.normalizeId("outbox", dispatchOutboxId);
      if (rowId !== null) {
        const row = await ctx.db.get(rowId);
        dispatchRow = row;
        if (row !== null && row.status === "failed") {
          throw new Error(
            "dispatch already reconciled — refusing to open a turn for a settled send",
          );
        }
        if (
          row !== null &&
          row.chatId === chatId &&
          row.chainStep !== undefined &&
          row.routedAgent !== undefined
        ) {
          chainedAgent = row.routedAgent;
        }
      }
    }
    const chat = await ctx.db.get(chatId);
    if (chat === null) {
      throw new Error("startAssistant: chat not found");
    }
    // ATOMIC cross-gateway barrier: the STARTING instance must be allowed to
    // write this chat — checked in THIS transaction, before any write, and
    // stamped onto the live row below so every subsequent hot-path write
    // compares at zero extra reads.
    await assertChatBound(ctx, chatId, boundInstanceName);
    const now = Date.now();
    // A run segment whose bubble a person DELETED opens nothing — no bubble, no merge — in
    // EVERY mode: its tombstone (written while the transcript was read) or a merge record
    // pointing at a bubble that is gone. A late, replayed or stashed live frame of that run
    // would otherwise make the deleted answer again (codex phase 4 pass 7). Two index
    // probes; nothing to find in a conversation that never deleted such a bubble.
    // Gated on stored text (lib/transcriptProjection `transcriptStoredText`): a conversation
    // never `on` reads nothing more here than it did before phase 4.
    const storedText = transcriptStoredText(chat);
    seen.storedText = storedText;
    if (
      storedText &&
      runId !== undefined &&
      (await deletedRunSegment(ctx, chatId, turnSessionKey, runId, runSegment !== undefined && runSegment > 0 ? runSegment : 0))
    ) {
      return null;
    }
    // PROJECTION `on` (phase 4): a run the transcript already proved over, whose bubble
    // its rows already settled, opens nothing new — not a bubble, not a merge: its late
    // live frames land on that bubble (text dropped, parts kept). One run, one bubble.
    /** An owned delivery whose settled bubble ENDED IN ERROR: its replay resumes it
     *  through the delivery door below, as in 0.95.0 (codex phase 4 pass 12). */
    let resumesErroredDelivery = false;
    /** Phase 5: a delivery run of an `on` conversation opens a bubble of its own. */
    let ownDelivery = false;
    /** Phase 5 (§14.27): 0.96.0's merge refused because the parent is an own bubble. */
    let ownBubbleByRefusal = false;
    // Whatever the CURRENT mode (codex phase 4 pass 16): a conversation that stored text
    // keeps its projected bubbles after a rollback, and a live start delayed across the
    // switch must land on the one already there — never open a second answer.
    if (storedText && runId !== undefined) {
      // …except a delivery the user STOPPED: it gets no bubble back either, not even the
      // one its rows settled (aborted) — a replayed announce would otherwise land its
      // files and results on it after the Stop (codex phase 4 pass 4). Same verdict as the
      // delivery door below.
      if (await deliveryRefusedByStop(ctx, chat, runId)) return null;
      const settled = await settledProjectedBubble(
        ctx,
        chatId,
        runId,
        {
          ...(boundInstanceName !== undefined ? { instanceName: boundInstanceName } : {}),
          ...(turnSessionKey !== undefined ? { sessionKey: turnSessionKey } : {}),
        },
        runSegment !== undefined && runSegment > 0 ? runSegment : 0,
      );
      if (settled !== null) {
        const delivery = deliveryChildKey(runId) !== null || isRequesterSettleRun(runId);
        if (!delivery) return settled;
        const settledDoc = await ctx.db.get(settled);
        if (settledDoc?.status !== "error") {
          // A replayed DELIVERY handed back its settled bubble: what it re-uploads is
          // deduplicated against what it already attached (codex phase 5 pass 5 #2).
          if (settledDoc !== null) await armReplayWindow(ctx, settledDoc, runId, now, boundInstanceName);
          return settled;
        }
        resumesErroredDelivery = true;
      }
    }
    // SUB-AGENT ANNOUNCE MERGE: a gateway announce-run delivers the result of
    // a sub-agent whose PARENT turn already finished — as a separate run. The
    // user asked ONE question; the answer must land in ONE bubble. When the
    // announce correlates to a finished parent message that is still the
    // chat's last message, REOPEN it and stream the announce into it instead
    // of creating a second assistant message.
    //
    // The REQUESTER-SETTLE wake walks the same door: when its id carries a
    // `yield-N` suffix it is the continuation of a turn that called
    // `sessions_yield`, and it carries that turn's visible answer
    // (lib/deliveryRuns.ts `parseRequesterSettleRun`). It names no child key, so
    // the child-keyed steps below match nothing for it; the reopen resolves it
    // through the settled children's RUN ids instead.
    if (
      runId !== undefined &&
      (deliveryChildKey(runId) !== null || isRequesterSettleRun(runId))
    ) {
      // ── THE INTERRUPTION EPOCH ──────────────────────────────────────────
      // THE single door every post-turn delivery walks through — announce and
      // background task alike. Asked HERE, before the row settles and before any
      // merge is attempted, so it holds whatever the shape of the delivery:
      // whether the parent was still streaming when Stop was pressed, whether
      // the child was ever anchored to a block, whether its result already
      // merged once. Those were four separate ways back in, and they were one
      // defect — the user's intention was inferred from row statuses that keep
      // moving instead of being recorded once.
      //
      // Work that STARTED before the user pressed Stop does not get to deliver
      // afterwards. A child spawned AFTER it is younger than the epoch and
      // passes untouched — stopping this turn must never mute the next one.
      if (await deliveryRefusedByStop(ctx, chat, runId)) {
        // Dropped whole: no bubble, no reopen, no row settle. The bridge
        // treats a null start as "this run has nowhere to land" and stops
        // feeding it, so the deltas that follow never arrive either.
        return null;
      }
      // A task-delivery run arriving means the background task IS finished:
      // settle its engagement row (turns the thread indicator off) whatever
      // the merge decision below. The silent (NO_REPLY) path settles from the
      // bridge sink instead — this covers the visible path.
      const outcome = taskDeliveryOutcome(runId);
      if (outcome !== null) {
        const engagement = await ctx.db
          .query("subAgents")
          .withIndex("by_child", (q) =>
            q.eq("childSessionKey", deliveryChildKey(runId) ?? "" /* requester-settle names no child: match nothing */),
          )
          .filter((q) => q.eq(q.field("chatId"), chatId))
          .first();
        if (engagement !== null && engagement.status === "running") {
          await settleChildEnd(ctx, engagement, outcome === "ok" ? "done" : "error", {
            updatedAt: now,
          });
        }
      } else if (runId.startsWith("announce:")) {
        // SUB-AGENT family: the announce itself proves the child FINISHED.
        // Normally the observer settles the row off the child's terminal
        // frame — but a child killed by the gateway (run timeout) can die
        // without one, and its stuck `running` row keeps the activity
        // spinner and the composer's stop affordance armed forever (live
        // report 2026-07-14). The announce is the authoritative settle;
        // `done` here means "no longer running" — the announce text carries
        // the real outcome (the observer's error path, when it DID see a
        // terminal, already recorded it and this patch never runs).
        const row = await ctx.db
          .query("subAgents")
          .withIndex("by_child", (q) =>
            q.eq("childSessionKey", deliveryChildKey(runId) ?? "" /* requester-settle names no child: match nothing */),
          )
          .filter((q) => q.eq(q.field("chatId"), chatId))
          .first();
        // A late announce of an EARLIER run must not end the run the gateway row now
        // speaks for ("Interagir"): with a row read, the row keeps the status
        // (lib/subAgentSettle.ts). The announce's content is untouched.
        if (row !== null && row.status === "running") {
          await settleChildEnd(ctx, row, "done", { updatedAt: now });
        }
      }
      // A delivery never reopens its parent — it opens its OWN bubble below, and the display
      // groups it with its chain from the transcript's identities (displayGroups.regroup,
      // design §14.2). A delivery run (`announce:`, `requester-settle`, a task delivery)
      // exists only on OpenClaw, which always runs the projection since 0.102.0: EACH RUN
      // HAS ITS BUBBLE (final design §3.4/§3.6) — a `:retry-N` wake that speaks gets its
      // own, in its chain's display group (`chainRoot`); only a replay of the SAME run is
      // handed back the bubble it opened (resumed if it ended in error).
      const own = await ownDeliveryBubble(
        ctx,
        chatId,
        runId,
        runSegment !== undefined && runSegment > 0 ? runSegment : 0,
        boundInstanceName,
        turnSessionKey,
        runId,
      );
      if (own !== null) {
        const landed = await handBackOwnRun(ctx, chatId, own, runId, now, boundInstanceName, false);
        if (landed !== null) return landed;
      }
      ownDelivery = true;
      // In `on`, a delivery 0.96.0 ALREADY merged (a bubble from before the switch: no
      // delivery key, no own marker, so the lookups above miss it) is a replay of that
      // merge, and 0.96.0's idempotence decides it — handed back, its answer checked by
      // `batchAnswered`, resumed after an error — never a second answer (codex phase 5
      // pass 12 #1). Every other delivery opens its own bubble below.
      const refusal = { ownParent: false };
      const merge = await reopenParentForAnnounce(ctx, chatId, runId, now, boundInstanceName, refusal);
      // After a rollback, 0.96.0's path refused to merge into an OWN bubble (§14.26): the
      // delivery's bubble is an own bubble too, whatever the mode — it carries the delivery's
      // identity, so its replay finds it (the lookup above, for any conversation that stored
      // text) instead of opening a second answer (codex phase 5 pass 16, §14.27). Only an
      // own bubble's existence leads here: a conversation never `on` has none.
      if (refusal.ownParent) ownBubbleByRefusal = true;
      if (merge !== null) {
        if (merge.reopened) {
          // The resumed run streams again: its transcript state no longer holds it over,
          // or the next read would settle the reopened bubble back to the old error.
          if (resumesErroredDelivery) await reopenTranscriptRun(ctx, chatId, runId, now);
          await ctx.db.patch(chatId, { updatedAt: now });
          await traceStream(ctx, {
            phase: "start",
            chatId,
            runId,
            messageId: merge.messageId,
            streamStatus: "streaming",
          });
        }
        // Terminal rebroadcast: hand the settled message back SILENTLY — no
        // sidebar reorder (chat.updatedAt), no bogus streaming trace.
        return merge.messageId;
      }
      // A delivery 0.96.0 could not merge and gave a bubble of its OWN — written before
      // the projection, so unmarked: a replay of that same run lands there, as on a phase 5
      // own bubble, never on a second one (codex phase 5 pass 12, §14.23 row L8).
      const standalone = await legacyStandaloneBubble(
        ctx,
        chatId,
        runId,
        runSegment !== undefined && runSegment > 0 ? runSegment : 0,
        {
          ...(boundInstanceName !== undefined ? { instanceName: boundInstanceName } : {}),
          ...(turnSessionKey !== undefined ? { sessionKey: turnSessionKey } : {}),
        },
      );
      if (standalone !== null) {
        const landed = await handBackOwnRun(ctx, chatId, standalone, runId, now, boundInstanceName, true);
        if (landed !== null) return landed;
      }
    }
    // PROJECTION `on` (phase 4): the admitted run shows its first content — the bubble
    // now holds the chat, the admission marker's work is done.
    // Gated on stored text: an admission is only ever written for a conversation that
    // carries the marker (bridge.markOutbox sets both), so no other conversation reads here.
    if (storedText && dispatchRow !== null && dispatchRow.chatId === chatId) {
      const dispatchId = dispatchRow._id;
      const admissions = await ctx.db
        .query("runAdmissions")
        .withIndex("by_outbox", (q) => q.eq("outboxId", dispatchId))
        .take(4);
      for (const a of admissions) await ctx.db.delete(a._id);
    }
    const { messageId, stamped } = await insertAssistantBubble(ctx, ownDelivery || ownBubbleByRefusal, {
      chatId,
      userId: chat.userId,
      ...(turnSessionKey !== undefined ? { turnSessionKey } : {}),
      ...(dispatchOutboxId !== undefined ? { dispatchOutboxId } : {}),
      role: "assistant",
      runId,
      status: "streaming",
      ...(runSegment !== undefined && runSegment > 0 ? { runSegment } : {}),
      ...(chainedAgent !== null
        ? {
            routedInstanceName: chainedAgent.instanceName,
            routedAgentId: chainedAgent.agentId,
          }
        : {}),
      // Durable owner stamp (message-scoped writes compare against it, and it
      // SURVIVES finalize — see the schema note).
      ...(boundInstanceName !== undefined
        ? { boundInstance: boundInstanceName }
        : {}),
      text: "",
      updatedAt: now,
    });
    // Create the live-text row WITH the message (one atomic mutation), so the
    // INVARIANT "streaming message <=> streamingText row exists" holds from t0 —
    // the watchdog (which ranges streamingText by heartbeat) can see a turn that
    // gets stuck BEFORE its first delta, and per-delta writes only touch this row,
    // never the messages doc (so loadChatView stops re-running per delta).
    await ctx.db.insert("streamingText", {
      messageId,
      chatId,
      userId: chat.userId,
      generation: runId ?? null,
      // The proven starting instance (see the barrier above): the hot-path
      // writes' zero-read authorization compare. Absent for internal callers.
      ...(boundInstanceName !== undefined
        ? { boundInstance: boundInstanceName }
        : {}),
      text: "",
      updatedAt: now,
    });
    // A delivery run that opens a bubble of its own: where its children's
    // continuation will look for it (`bubbleWrittenByRun`). (An own bubble's record is
    // written by its birth, `insertAssistantBubble`.)
    if (runId !== undefined && !stamped) await recordRunBubble(ctx, chatId, runId, messageId);
    // Phase 5: the new delivery bubble joins its chain's display group now, not at the
    // next transcript read.
    if (ownDelivery) await scheduleRegroup(ctx, chatId);
    // …and a launch of THIS run read before the run had a bubble now anchors its sub-agent
    // (codex phase 5 pass 1 #6). One probe, for a conversation that stored text only.
    else if (storedText && runId !== undefined) await regroupIfLaunchWaits(ctx, chatId, runId);
    await ctx.db.patch(chatId, { updatedAt: now });
    await traceStream(ctx, {
      phase: "start",
      chatId,
      runId,
      messageId,
      streamStatus: "streaming",
    });
    return messageId;
}

/**
 * PROJECTION `on` (phase 5, codex passes 4 #1 and 5 #2): a REPLAYED delivery run is handed
 * an EXISTING bubble — settled, resumed after an error, or its own not yet settled. What it
 * re-uploads must meet what that run already attached: 0.96.0's filename-keyed window
 * (`addPart`, against the parts stamped with this run), armed for ANNOUNCE_REPLAY_WINDOW_MS
 * and disarmed when it expires. Never for a bubble still streaming: a replay racing its own
 * first attempt is that attempt (0.96.0 arms only a settled parent too).
 */
async function armReplayWindow(
  ctx: MutationCtx,
  message: Doc<"messages">,
  runId: string,
  now: number,
  /** The proven starting instance: a bubble another gateway owns is never armed (codex
   *  phase 5 pass 8 #1 — its own later file would be swallowed as a replay). */
  boundInstanceName: string | undefined,
): Promise<void> {
  if (message.status === "streaming") return;
  await assertMessageBound(ctx, message, boundInstanceName);
  await ctx.db.patch(message._id, {
    announceReplayArmed: now + ANNOUNCE_REPLAY_WINDOW_MS,
    announceReplayRun: runId,
  });
  await ctx.scheduler.runAfter(ANNOUNCE_REPLAY_WINDOW_MS, internal.stream.disarmAnnounceReplay, {
    messageId: message._id,
  });
}

/** The OWN bubble a delivery run opened (phase 5) for THIS segment, in scope — or null
 *  (none, or only a merged parent: 0.96.0's path then). A segment is matched by the identity
 *  the bubble stores (`runSegment`, absent for the first): an exact equality with the
 *  segment the live overlay opens, as `liveBubbleFor` does — never another segment's bubble
 *  (codex phase 5 pass 3 #1: the first segment, ended at a steered input, was handed back to
 *  the replay of the second). */
async function ownDeliveryBubble(
  ctx: MutationCtx,
  chatId: Id<"chats">,
  runId: string,
  segment: number,
  boundInstanceName: string | undefined,
  turnSessionKey: string | undefined,
  /** Only the bubble of THIS run — never an earlier attempt's of the same delivery
   *  (final design step 4). */
  sameRun: string,
): Promise<Doc<"messages"> | null> {
  const key = deliveryIdentityKey(runId);
  if (key === null) return null;
  const candidates = await ctx.db
    .query("messages")
    .withIndex("by_chat_delivery_key", (q) =>
      q.eq("chatId", chatId).eq("deliveryKey", key).eq("runSegment", segment === 0 ? undefined : segment),
    )
    .take(4);
  return (
    candidates.find(
      (m) =>
        m.role === "assistant" &&
        m.deliveryOwnBubble === true &&
        m.runId === sameRun &&
        bubbleInScope(m, {
          ...(boundInstanceName !== undefined ? { instanceName: boundInstanceName } : {}),
          ...(turnSessionKey !== undefined ? { sessionKey: turnSessionKey } : {}),
        }),
    ) ?? null
  );
}

/**
 * A replay of THE SAME delivery run is handed the bubble it opened (final design step 4):
 * settled or still streaming — handed back, re-uploads deduplicated; ended in error —
 * resumed (the same run's bubble, whose rows the transcript keeps placing there). A later
 * attempt (`:retry-N`, another run) is not: it opens its own, and an attempt's bubble is
 * never reused for the next. Null when it could not be resumed (the caller goes on).
 * `legacy`: a bubble 0.96.0 opened for this run, adopted under the delivery's identity
 * (§14.28).
 */
async function handBackOwnRun(
  ctx: MutationCtx,
  chatId: Id<"chats">,
  own: Doc<"messages">,
  runId: string,
  now: number,
  boundInstanceName: string | undefined,
  legacy: boolean,
): Promise<Id<"messages"> | null> {
  if (own.runId !== runId) return null;
  // A bubble 0.96.0 opened for this delivery takes the delivery's identity now (§14.28), so
  // every later replay finds it by that identity instead of 0.96.0's merge into the parent
  // (the answer twice).
  if (legacy) {
    const key = deliveryIdentityKey(runId);
    await ctx.db.patch(own._id, { deliveryOwnBubble: true, ...(key !== null ? { deliveryKey: key } : {}) });
  }
  if (own.status !== "error") {
    // Same for an own bubble the transcript has not settled yet (pass 5 #2).
    await armReplayWindow(ctx, own, runId, now, boundInstanceName);
    return own._id;
  }
  const resumed = await resumeOwnDelivery(ctx, own._id, runId, now, boundInstanceName, legacy);
  if (resumed === null) return null;
  await reopenTranscriptRun(ctx, chatId, runId, now);
  await ctx.db.patch(chatId, { updatedAt: now });
  return resumed;
}

/** PROJECTION `on` over 0.96.0's data (codex phase 5 pass 12, §14.23 row L8): the bubble
 *  0.96.0 opened for THIS delivery when it could not merge it — unmarked, never a merge
 *  target (no parked prefix, no merged run), still owned by this delivery's generation, in
 *  scope. Found through the run → bubble records 0.96.0 wrote; first segment only (0.96.0
 *  had no other). */
async function legacyStandaloneBubble(
  ctx: MutationCtx,
  chatId: Id<"chats">,
  runId: string,
  segment: number,
  scope: { instanceName?: string; sessionKey?: string },
): Promise<Doc<"messages"> | null> {
  if (segment !== 0) return null;
  {
    const records = await ctx.db
      .query("runBubbles")
      .withIndex("by_chat_run", (q) => q.eq("chatId", chatId).eq("runId", runId))
      .take(4);
    for (const r of records) {
      const m = await ctx.db.get(r.messageId);
      if (
        m !== null &&
        m.chatId === chatId &&
        m.role === "assistant" &&
        m.deliveryOwnBubble === undefined &&
        m.announcePrefix === undefined &&
        m.mergedAnnounceRuns === undefined &&
        m.runSegment === undefined &&
        m.runId !== undefined &&
        sameDeliveryGeneration(m.runId, runId) &&
        bubbleInScope(m, scope)
      ) {
        return m;
      }
    }
  }
  return null;
}

/**
 * PROJECTION `on` (phase 5): resume a delivery's OWN bubble that ended in error, for the
 * gateway's replay of the same run — streaming again, the failure cleared, a fresh live row
 * continuing the SSE sequence. Null when the bubble is not the run's own (then the caller
 * opens nothing new for it either: it returns through the ordinary path).
 */
async function resumeOwnDelivery(
  ctx: MutationCtx,
  messageId: Id<"messages">,
  runId: string,
  now: number,
  boundInstanceName: string | undefined,
  /** A bubble 0.96.0 opened for this delivery, proven by the caller (`legacyStandaloneBubble`). */
  legacy = false,
): Promise<Id<"messages"> | null> {
  const message = await ctx.db.get(messageId);
  if (message === null || message.role !== "assistant" || message.status === "streaming") return null;
  // The same DELIVERY (its identity), possibly under a new run: a `:retry-N` wake resumes
  // the bubble of the attempt it repeats, and takes its run (codex phase 5 pass 6 #1).
  // Found by its delivery's identity (or, for 0.96.0's, proven its generation's by the
  // caller): a bubble no other delivery ever merged into (§14.26) — its run is this
  // delivery's own.
  if (message.deliveryOwnBubble !== true && !legacy) return null;
  if (
    boundInstanceName !== undefined &&
    message.boundInstance !== undefined &&
    message.boundInstance !== boundInstanceName
  ) {
    throw new Error(CROSS_INSTANCE);
  }
  await ctx.db.patch(messageId, {
    status: "streaming",
    runId,
    error: undefined,
    errorCode: undefined,
    autoRetry: undefined,
    autoRetryOutcome: undefined,
    finalizeCause: undefined,
    finalizedAt: undefined,
    updatedAt: now,
  });
  // The replay re-delivers what the failed attempt already attached (codex phase 5 pass 4
  // #1): the same window as every other replay handed an existing bubble.
  await armReplayWindow(ctx, { ...message, status: "error" }, runId, now, boundInstanceName);
  const existing = await streamingRow(ctx, messageId);
  if (existing === null) {
    const lastChunk = await ctx.db
      .query("streamChunks")
      .withIndex("by_message_seq", (q) => q.eq("messageId", messageId))
      .order("desc")
      .first();
    await ctx.db.insert("streamingText", {
      messageId,
      chatId: message.chatId,
      userId: message.userId,
      generation: runId,
      ...(boundInstanceName !== undefined ? { boundInstance: boundInstanceName } : {}),
      text: "",
      updatedAt: now,
      ...(lastChunk !== null ? { chunkSeq: lastChunk.seq + 1 } : {}),
    });
  } else {
    await ctx.db.patch(existing._id, {
      generation: runId,
      ...(boundInstanceName !== undefined ? { boundInstance: boundInstanceName } : {}),
      updatedAt: now,
    });
  }
  return messageId;
}

// The streamingText row for a message (the live-text home). `.first()` (not
// `.unique()`): the by_message invariant is one row, but the STREAMING write path
// must never throw on a stray duplicate — it updates the first and keeps flowing.
async function streamingRow(ctx: MutationCtx, messageId: Id<"messages">) {
  return await ctx.db
    .query("streamingText")
    .withIndex("by_message", (q) => q.eq("messageId", messageId))
    .first();
}

/**
 * The QUEUE MODE a stream write puts its live row in (lib/liveTail.ts): `tail` enters it,
 * its absence on a row in it leaves it — a bridge that rolled back writes the cumulative
 * text again, so the hold becomes the text and the mark goes. A write without `tail` on a
 * row never in it reads nothing and patches nothing. `text`: the text the write builds on.
 */
async function tailTransition(
  ctx: MutationCtx,
  row: Doc<"streamingText">,
  tail: true | undefined,
  /** What this write's text weighs (a delta: with the text it extends). */
  incomingBytes: number,
): Promise<{ text: string; holds: Holds; patch: Partial<Doc<"streamingText">>; queue: boolean }> {
  // The queue mode left for good: every write is a cumulative one (lib/liveTail.ts).
  if (row.liveTailOff === true) return { text: row.text, holds: NO_HOLD, patch: {}, queue: false };
  if (
    tail === true &&
    (incomingBytes > QUEUE_MAX_TEXT_BYTES ||
      utf8Bytes(row.text) > QUEUE_MAX_TEXT_BYTES ||
      utf8Bytes(row.pendingText ?? "") > QUEUE_MAX_TEXT_BYTES)
  ) {
    // A text over the bound leaves the queue mode: its wait becomes the text, its rows show
    // as the cumulative mode shows them (QUEUE_MAX_TEXT_BYTES).
    await ctx.db.patch(row.messageId, { ...QUEUE_FIELDS_CLEARED, liveTailOff: true });
    return {
      text: row.pendingText ?? row.text,
      holds: NO_HOLD,
      patch: { liveTail: undefined, liveTailOff: true, ...rowHoldPatch(NO_HOLD) },
      queue: false,
    };
  }
  if (tail === true) {
    if (row.liveTail === true) return { text: row.text, holds: holdsOfRow(row), patch: {}, queue: true };
    // Entering: a merge's parent reply seeded at the head of the live row is the bubble's
    // LEAD, shown before its rows — out of the live text from now on (lib/liveTail.ts).
    const message = await ctx.db.get(row.messageId);
    await ctx.db.patch(row.messageId, { liveTail: true });
    return {
      text: withoutLead(row.text, message === null ? "" : queueLeadOf(message)),
      holds: NO_HOLD,
      // A cumulative refusal kept before (`refusedText`) is read by a cumulative terminal only,
      // and a queue row keeps no third text beside its two (codex 0.106.0 pass 8).
      patch: { liveTail: true, refusedText: undefined },
      queue: true,
    };
  }
  if (row.liveTail !== true) return { text: row.text, holds: NO_HOLD, patch: {}, queue: false };
  await ctx.db.patch(row.messageId, QUEUE_FIELDS_CLEARED);
  return { text: row.pendingText ?? row.text, holds: NO_HOLD, patch: { liveTail: undefined, ...rowHoldPatch(NO_HOLD) }, queue: false };
}

/** The mark past every recording row the bubble's run has stored (a resumed bubble). */
async function lastDue(ctx: MutationCtx, m: Doc<"messages">): Promise<{ mark?: number }> {
  const last = (await dueRows(ctx, m, Number.POSITIVE_INFINITY)).rows.at(-1);
  return last !== undefined ? { mark: last.seq } : {};
}

/** A settled bubble the queue mode still composes (lib/liveTail.ts): its own text is kept
 *  apart (`liveTailText`) from its materialized `text`. Decided by the MODE, never by
 *  comparing the two texts — with no row shown yet they are legitimately equal. */
const inQueueMode = (m: Doc<"messages">): boolean => m.liveTail === true && m.rowLayout === undefined;
/** …its own text: the queue bubble's kept one, every other bubble's `text`. */
const queueOwnText = (m: Doc<"messages">): string => (inQueueMode(m) ? (m.liveTailText ?? m.text) : m.text);

/** The stream write's `tail` argument (OpenClaw ≥ 2026.10.33: the bridge writes the live
 *  stream as the gateway sends it — lib/liveTail.ts). Absent: the cumulative mode. */
const tailArg = { tail: v.optional(v.literal(true)) };
/** …and the REPÈRE the bridge read a `replace` or a terminal with (lib/liveTail.ts `RowsMark`):
 *  what the bubble may show with this text. Absent: a write that only adds. */
const rowsArg = {
  rows: v.optional(
    v.object({ through: v.number(), needed: v.array(v.object({ runId: v.string(), seq: v.number() })) }),
  ),
};
/** A repère as the wait keeps it: its most recent rows only (lib/liveTail.ts MAX_ROWS_NEEDED). */
const boundedMark = (rows: RowsMark): RowsMark => ({ through: rows.through, needed: rows.needed.slice(-MAX_ROWS_NEEDED) });

// Separator between the parent's own reply and the announced sub-agent result
// when the two merge into one bubble.
const ANNOUNCE_SEP = "\n\n";

// A DELIVERY run that finalized COMPLETE while bringing neither text nor a file.
// Shares the sink's curated class so the reader gets the same card and the
// per-cause anomaly plane counts one cause, not two (`KNOWN_ERROR_CODES` gates
// the trace, `CAUSE_ANOMALY_KINDS` files the anomaly, `RETRYABLE_KINDS` — which
// this code is deliberately absent from — keeps a billed turn from re-running).
const DELIVERED_NOTHING_CODE = "empty_response";
const DELIVERED_NOTHING_TEXT =
  "The delivery finished without bringing anything (no text, no file).";

// How many parts the contentless-delivery probe reads before it gives up. A
// bubble carrying more than this has plainly been worked on; evidence we did
// not finish reading may not name a failure (the sink's own doctrine on its
// truncated child-key sets: INCONCLUSIVE beats a wrong verdict).
const DELIVERED_PROBE_CAP = 64;

/**
 * Does this stored object still resolve to something the client can fetch? The
 * client drops a media part with no url (src/chat/convertMessage.ts), so a row
 * whose blob is gone is not content. `onFailure` is the answer when STORAGE
 * itself refuses: each caller states the conservative side of its own decision.
 */
async function blobStillResolves(
  ctx: MutationCtx,
  storageId: Id<"_storage">,
  onFailure = false,
): Promise<boolean> {
  try {
    return (await ctx.storage.getUrl(storageId)) !== null;
  } catch {
    return onFailure;
  }
}

/**
 * Take the contentless-delivery verdict BACK when the bubble does carry a file.
 *
 * The verdict (finalize's `deliveredNothing`) is only as true as the moment it
 * was taken: the bridge deliberately lets a slow upload land its attachment
 * AFTER the final, addPart accepts late parts on a terminal message, and a probe
 * that ran while storage could not answer stood down rather than invent
 * evidence. Both addPart paths end here — the part that lands, and the replayed
 * part that dedupes against a twin the reader can open — so an error card is
 * never left standing over a document.
 */
async function reconcileContentlessDelivery(
  ctx: MutationCtx,
  message: Doc<"messages">,
  messageId: Id<"messages">,
  storageId: Id<"_storage">,
): Promise<void> {
  if (
    message.status !== "error" ||
    message.errorCode !== DELIVERED_NOTHING_CODE ||
    message.runId === undefined ||
    // The exact class this platform stamps, on the exact runs it stamps it for:
    // the bridge never names a delivery run itself.
    !isDeliveryRun(message.runId) ||
    // The EXACT inverse of the verdict, storage included: a row whose blob is
    // gone renders nothing (the client drops it), so clearing the card for it
    // would trade a true failure for a false arrival.
    !(await blobStillResolves(ctx, storageId))
  ) {
    return;
  }
  await ctx.db.patch(messageId, {
    status: "complete",
    error: undefined,
    errorCode: undefined,
    // The failure's retry story goes with the failure.
    autoRetry: undefined,
    autoRetryOutcome: undefined,
  });
  // The reply DID arrive, late: give the sidebar back the arrival cue the
  // finalize withheld (flash / unread dot / reply sound).
  await ctx.db.patch(message.chatId, { lastAssistantAt: Date.now() });
  // …and TELL THE OBSERVABILITY PLANE. The finalize wrote an error row the
  // detector and the KPI rollup have already counted; without this compensation
  // an operator keeps an anomaly (and a chart point) for a delivery the reader
  // received. Same correlation by construction, so the aggregators pair the two.
  await traceStream(ctx, {
    phase: "finalize_repaired",
    chatId: message.chatId,
    runId: message.runId,
    messageId,
    streamStatus: "complete",
    errorCode: DELIVERED_NOTHING_CODE,
  });
}

/**
 * Did this turn EXPLICITLY hand off instead of answering?
 *
 * `sessions_yield` is the parent saying "I am not the one who replies — the child
 * announces later". The sink already exempts it from its own empty-response
 * verdict (`turn-sink.ts`, `yieldCalledThisTurn`, added after a live report where
 * an async child made a legitimate hand-off look like a failure). The DELIVERY
 * verdict here was written later, for the opposite case, and never received that
 * exemption — so a settle run that yielded AGAIN was named a failed delivery.
 *
 * Production, 2026-09-20: one "Continue" produced two assistant messages from the
 * same prompt. The first ran `exec`, `view_image`, `sessions_spawn`, then
 * `sessions_yield` — and got a red "delivery finished without bringing anything"
 * card. The second, five minutes later, carried the PDF and the three images. The
 * hand-off was working; only our account of it was wrong.
 *
 * COMPLETED only: a yield that ERRORED handed nothing to anyone, and a turn that
 * merely started one is not a hand-off. Read off the stored parts, which is where
 * the bridge already writes it — no new field, no new wire contract.
 */
function handedOffToChild(
  runId: string | null | undefined,
  parts: Doc<"messageParts">[],
): boolean {
  // SCOPED BY THE PART'S OWN PROVENANCE, not by the run's family.
  //
  // A bubble outlives the run that wrote its parts: an announce merge REOPENS the
  // parent and rotates its runId (`runId: announceRunId` above) WITHOUT deleting
  // them. So a `sessions_yield` the parent wrote in an earlier run stays attached,
  // and a later delivery that brought neither text nor file matched on that stale
  // part and was exempted — a silent empty bubble with no cause and nothing
  // counted, which is the defect this verdict exists to end.
  //
  // The first repair keyed the exemption on the RUN FAMILY (requester-settle only)
  // on the stated premise that `messageParts` carry no runId. That premise was
  // wrong: `addPart` stamps `announceRun` on every part it inserts during a
  // delivery run (see the stamp computed there), precisely so a replay can never
  // fuse into a prior generation's part. And the family test was too blunt — a
  // delivery turn can legitimately delegate and yield again (captured on the wire:
  // golden/2026.7.1/spawn-parallel-merge.jsonl carries a `sessions_yield` that
  // COMPLETES on an `announce:v1:` run, and on a delivery run an item-stream tool
  // end writes a part with phase "completed", normalizer.ts). Refusing that turn
  // its exemption turns a healthy hand-off into a red `empty_response` card, an
  // anomaly and a KPI point — and, because a parent left in `error` fails the
  // merge gate above, the child's real answer then lands in a NEW bubble with the
  // false card stranded over it. Worse than the silence it replaced.
  //
  // So: the part must have been written BY the run being finalized. The stamp is
  // recomputed exactly as `addPart` would have written it.
  // Every delivery family stamps (lib/deliveryRuns.ts `deliveryPartStamp`) —
  // the requester-settle continuation included, since it now merges into the
  // very bubble whose own `sessions_yield` it must not borrow.
  const stamp = deliveryPartStamp(runId);
  return parts.some(
    (row) =>
      row.part.kind === "tool" &&
      row.part.name === "sessions_yield" &&
      (row.announceRun ?? undefined) === stamp &&
      // …AND the call actually handed off. The phase alone is a PROXY for that, and
      // a wrong one: a gateway that refuses a yield answers through `jsonResult`,
      // which sets no `isError`, so the refusal arrives as a successful call in
      // phase "completed" carrying `{status:"error"}`. Read the payload
      // (lib/toolOutcome.ts) — the second time this rule was written from the card
      // instead of the fact.
      yieldHandedOff(row.part.phase, row.part.output),
  );
}

/**
 * Is the DELEGATION this requester-settle continuation belongs to still under way?
 *
 * A yielded turn's continuation is asked for its visible final answer "only after
 * the requested outcome is complete or genuinely blocked" (upstream
 * subagent-announce.requester-settle-message.ts:44-45 at v2026.9.6). An
 * intermediate one — bookkeeping between two waves of children — rightly says
 * nothing, and naming it `empty_response` was false twice over: a red card over
 * work in progress, and, merged into the turn's bubble, an `error` bubble that
 * refuses every later continuation of the chain (the merge gate reopens only a
 * complete one). Production 2026-09-29 (chat mh70qh2y…, ph77vqr3v3 and
 * ph7ajwt1ej): one `exec`, then read/edit/exec, no text, finalized by the bridge's
 * lifecycle-end grace — and more children were already running, the chain went on
 * for hours.
 *
 * Under way, from stored facts only:
 *   - this run delegated again: an accepted `sessions_spawn` IT wrote (its stamp,
 *     the same provenance rule as `handedOffToChild`; a yield is that rule's case);
 *   - a child of THIS delegation is still running (anchored exactly to this
 *     bubble, or spawned in a run that wrote to it): its result is still to come.
 * A continuation that ends the chain with nothing — no text, no file, no further
 * delegation, nothing running — keeps the verdict. A wave that was only QUEUED
 * behind this run (its children already finished, their wake not yet started) is
 * not visible here; when that wave joins this very bubble, it takes the verdict
 * back (`retractPrematureSilenceVerdict`). */
async function delegationContinues(
  ctx: MutationCtx,
  message: Doc<"messages">,
  parts: Doc<"messageParts">[],
): Promise<boolean> {
  if (!isRequesterSettleRun(message.runId)) return false;
  const stamp = deliveryPartStamp(message.runId);
  const spawnedAgain = parts.some(
    (row) =>
      row.part.kind === "tool" &&
      row.part.name === "sessions_spawn" &&
      (row.announceRun ?? undefined) === stamp &&
      spawnAccepted(row.part.phase, row.part.output),
  );
  if (spawnedAgain) return true;
  // THIS delegation's children only (codex pass 2, P2): a child of another turn
  // still running says nothing about whether this one ended — it would hide a real
  // failure. A child belongs here when it is anchored EXACTLY to this bubble, or was
  // spawned in a run that wrote to this bubble (this run included — the carrier
  // record, `recordRunBubble`, and for a bubble older than it the runs it merged).
  // A positional anchor is a guess and does not count.
  const running = await ctx.db
    .query("subAgents")
    .withIndex("by_chat_status", (q) =>
      q.eq("chatId", message.chatId).eq("status", "running"),
    )
    .take(RUNNING_PROBE_CAP + 1);
  if (running.length === 0) return false;
  // More running children than we read: inconclusive, and a verdict without
  // evidence never names a failure (the probe's own doctrine, DELIVERED_PROBE_CAP).
  if (running.length > RUNNING_PROBE_CAP) return true;
  // Runs the bubble itself still names (a bubble older than the carrier record).
  const runsHere = new Set<string>([
    ...(message.runId !== undefined ? [message.runId] : []),
    ...(message.mergedAnnounceRuns ?? []),
  ]);
  for (const row of running) {
    if (row.anchorExact === true && row.parentMessageId === message._id) return true;
    if (row.bornOfRun === undefined) continue;
    if (runsHere.has(row.bornOfRun)) return true;
    // Where that run wrote — one point read per child, never a capped listing of the
    // bubble's runs that could stop short of it (codex pass 3, P3).
    const wrote = await ctx.db
      .query("runBubbles")
      .withIndex("by_chat_run", (q) =>
        q.eq("chatId", message.chatId).eq("runId", row.bornOfRun as string),
      )
      .first();
    if (wrote?.messageId === message._id) return true;
  }
  return false;
}

/** How many running children the chain probe reads (`delegationContinues`). */
const RUNNING_PROBE_CAP = 64;

/**
 * Take back an `empty_response` verdict a requester-settle continuation earned by
 * saying nothing, once a LATER wave is proven to continue the very bubble that
 * carries it: the delegation was not over, the silence was an intermediate one
 * (`delegationContinues`). This is the case the finalize could not see — a wave
 * whose children had all finished while the silent run held the session, its wake
 * queued behind it.
 *
 * The proof is the caller's (`reopenParentForAnnounce`): an EXACT join of a YIELDED,
 * NEW wave to this bubble, taken back only once that wave has passed every gate and
 * will reopen it (a late replay of an older wave is refused by those gates and
 * must not erase a newer verdict on its way out). Any other new wave — a positional guess, a wave that belongs
 * to another bubble, a wake without a yield whose batch may span several turns —
 * says nothing about whether this silence ended its own chain, and a delayed wave
 * of another turn must never erase a true failure card (codex pass 1, P2).
 *
 * Only the verdict this platform stamps (its class AND its text — never a
 * gateway's own failure), only on a settle continuation, and never for a run of the
 * same batch: a retry of that batch resumes its own failure instead.
 */
function prematureSilenceVerdict(
  message: Doc<"messages">,
  wakeRun: string,
): boolean {
  return (
    message.role === "assistant" &&
    message.status === "error" &&
    message.errorCode === DELIVERED_NOTHING_CODE &&
    message.error === DELIVERED_NOTHING_TEXT &&
    isRequesterSettleRun(message.runId) &&
    !sameDeliveryGeneration(message.runId, wakeRun)
  );
}

async function retractPrematureSilenceVerdict(
  ctx: MutationCtx,
  message: Doc<"messages">,
): Promise<void> {
  const patch = {
    status: "complete" as const,
    error: undefined,
    errorCode: undefined,
    autoRetry: undefined,
    autoRetryOutcome: undefined,
    // What a COMPLETE finalize consumes (the error kept them for a resume that
    // will now never be needed).
    announcePrefix: undefined,
    announceReplayArmed: undefined,
    announceReplayRun: undefined,
  };
  await ctx.db.patch(message._id, patch);
  // Paired with the finalize's error row by construction (same correlation), so the
  // anomaly plane and the KPI stop counting a failure that was not one.
  await traceStream(ctx, {
    phase: "finalize_repaired",
    chatId: message.chatId,
    runId: message.runId,
    messageId: message._id,
    streamStatus: "complete",
    errorCode: DELIVERED_NOTHING_CODE,
  });
}

/**
 * Does this bubble carry a part the READER gets something out of?
 *
 * `plan`, `cron` and `widget` are visible in their own right — a delivery turn whose
 * only act was an `update_plan` has its estimated plan part inserted BEFORE the
 * finalize (`advancePlanPart`), and the reader watches the checklist move.
 * `tool`, `reasoning`, `compaction` and `provenance` deliberately do NOT count:
 * the sink names a worked-but-undelivered ordinary turn empty on exactly that
 * reasoning, and the two verdicts must say the same thing.
 */
async function carriesDeliveredContent(
  ctx: MutationCtx,
  parts: Doc<"messageParts">[],
): Promise<boolean> {
  // THE PLAN THE READER SHOWS, not the presence of a plan row: an empty step
  // list is the normal TOMBSTONE shape (a cleared plan), and the client hides it
  // (src/chat/planView.ts). Resolved with the same rule the UI uses — greatest
  // stamp, lib/planOrder.ts — so "there is a checklist on screen" means the same
  // thing on both sides.
  const planRows = parts
    .filter((e) => e.part.kind === "plan")
    .sort((a, b) => a.order - b.order);
  if (planRows.length > 0) {
    const current =
      planRows[
        currentPlanIndex(
          planRows.map((e) => (e.part.kind === "plan" ? e.part : {})),
        )
      ];
    if (
      current !== undefined &&
      current.part.kind === "plan" &&
      current.part.steps.length > 0 &&
      // …AND IT MUST STILL BE A STATEMENT OF WORK, not a claim of delivery.
      //
      // A checklist with steps left to run tells the reader something true: this is
      // under way. A checklist where EVERY step is ticked, on a delivery that
      // brought neither text nor file, says the opposite of what happened — and it
      // counted as content, so the verdict that exists to name an empty delivery
      // never fired. Production 2026-09-22 (prod-ms75p66z…): a delivery run whose
      // only part was "2/2 complete", the last step reading "check the final render
      // and deliver the image", with no image anywhere. The reader saw a green
      // checklist and an empty bubble, and nothing was counted as a failure.
      current.part.steps.some((step) => step.status !== "completed")
    ) {
      return true;
    }
  }
  for (const row of parts) {
    const part = row.part;
    if (part.kind === "cron") return true;
    // An inline widget is shown in the bubble like media: the reader gets it.
    if (part.kind === "widget") return true;
    if (part.kind === "file" || part.kind === "media") {
      // A part whose blob is gone renders NOTHING: the client drops a media
      // part with no resolved url (src/chat/convertMessage.ts `filePartToContent`).
      // The card is the delivery only while the reader can open it. Called RAW,
      // not through `blobStillResolves`: a storage failure is not an answer, and
      // the throw is what lets the caller rule the probe inconclusive instead of
      // naming a delivery empty on no evidence.
      if ((await ctx.storage.getUrl(part.storageId)) !== null) return true;
    }
  }
  return false;
}

// How long the filename-keyed media dedup stays armed after an announce
// rebroadcast — long enough for the replayed frames to drain, short enough
// that a later legitimate same-named file is never mistaken for a replay.
const ANNOUNCE_REPLAY_WINDOW_MS = 120_000;

/** Timer-scheduled FIELD CLEANUP for an expired replay window. The window
 *  itself is the stored DEADLINE (addPart compares against now), so an older
 *  armer's timer firing during a NEWER window is a no-op — the deadline it
 *  sees has not passed yet. */
export const disarmAnnounceReplay = internalMutation({
  args: { messageId: v.id("messages") },
  handler: async (ctx, { messageId }) => {
    const message = await ctx.db.get(messageId);
    if (
      message === null ||
      message.announceReplayArmed === undefined ||
      message.announceReplayArmed > Date.now()
    ) {
      return;
    }
    await ctx.db.patch(messageId, {
      announceReplayArmed: undefined,
      announceReplayRun: undefined,
    });
  },
});

/** Resolve an announce run to the finished PARENT message it belongs to and
 *  reopen it for streaming. Returns the parent messageId, or null when the
 *  merge must not happen (then the caller creates a fresh message — the
 *  pre-merge behaviour).
 *
 *  Join: `announce:<version>:<childSessionKey>:<childRunId>` — the
 *  childSessionKey (which itself contains ':') is everything between the
 *  version segment and the last segment; the subAgents table maps it to the
 *  spawning parent message. Merge conditions (all fail CLOSED to the old
 *  two-bubble behaviour):
 *    - the subAgents row exists for THIS chat and carries parentMessageId;
 *    - the parent is a COMPLETED assistant message (never error/aborted);
 *    - the parent is still the chat's LAST message (the conversation has not
 *      moved on — merging into an older bubble would hide the result). */
/** The chat's LOGICALLY last message (effectiveOrder — see the windowing
 *  invariant note in reopenParentForAnnounce), or null on an empty chat. */
async function latestChatMessage(
  ctx: MutationCtx,
  chatId: Id<"chats">,
): Promise<Doc<"messages"> | null> {
  const recent = await ctx.db
    .query("messages")
    .withIndex("by_chat", (q) => q.eq("chatId", chatId))
    .order("desc")
    .take(30);
  if (recent.length === 0) return null;
  return recent.reduce((a, b) => (effectiveOrder(b) > effectiveOrder(a) ? b : a));
}

/** The engagement row of the run a child was BORN INSIDE.
 *
 *  A child spawned inside a task-delivery run that never opened a message of its
 *  own (NO_REPLY) has no `parentMessageId`: the anchor lives on the engagement row
 *  of that run — the bubble of the turn that started the background task. Shared by
 *  the announce reopen and the silent plan clear, which used to resolve anchors
 *  differently (codex P2): two resolvers, one of them poorer, is how a delivery
 *  lands in one place and its plan clear in none. */
async function bornOfRunEngagement(
  ctx: MutationCtx,
  chatId: Id<"chats">,
  bornOfRun: string,
): Promise<Doc<"subAgents"> | null> {
  const engagementKey = deliveryChildKey(bornOfRun);
  if (engagementKey === null) return null;
  return await ctx.db
    .query("subAgents")
    .withIndex("by_child", (q) => q.eq("childSessionKey", engagementKey))
    .filter((q) => q.eq(q.field("chatId"), chatId))
    .first();
}

/** Where a requester-settle continuation belongs — always on certain evidence, so
 *  the reopen may return to a bubble the conversation has moved past.
 *
 *  `toRecord`: the member rows the join placed without an exact anchor of their
 *  own — recorded on them once the merge target is known (`recordCarrierAnchors`). */
type SettleJoin = {
  bubble: Id<"messages">;
  toRecord: Id<"subAgents">[];
};

/** The bubble a requester-settle continuation belongs to, or null (fail CLOSED:
 *  the run then opens its own bubble, the behaviour before the merge existed).
 *
 *  Merges ONLY a yielded turn's continuation (`yieldGeneration !== null`). A wake
 *  without a yield is not one: the requester's turn already ended with its own
 *  answer, the wake only asks for a consolidation and tells the model to stay
 *  silent if it already gave one (requester-settle-message.ts:44-46), and its
 *  batch is an interval-graph wave of children that may come from SEVERAL turns
 *  (subagent-registry-queries.ts `selectConnectedSettledSubagentWave`, used at
 *  requester-settle-wake.ts:221-231) — so it has no single bubble to return to.
 *
 *  For a yielded batch the members are exactly the children spawned by that one
 *  requester turn (`settleRequesterTurnAfterSessionSpawns` filters on
 *  `requesterTurnRunId`, subagent-registry-requester-yield.ts:180-188) — one bubble
 *  by construction. So ONE member placed with certainty places the batch, and each
 *  member is weighed by the evidence it carries, not asked to prove the join alone:
 *   - an EXACT anchor (the spawn result ran on the turn) names the bubble;
 *   - a CARRIER run (`bornOfRun`: the continuation it was spawned in — the bridge's
 *     certain fact when a continuation spawned several children at once) names
 *     the bubble that run wrote to (`carrierBubble`);
 *   - a POSITIONAL anchor (the bridge met the child without a sighting to claim and
 *     took the session's last-known message) is a guess, and never decides: a child
 *     of turn A registered late can carry turn B's answer, and while B is still the
 *     last message a gate on position would merge A's continuation into B. A wrong
 *     merge is worse than a separate bubble (codex pass 3, P1) — so it is neutral;
 *   - nothing at all (a row written before the fields existed, a spawn result that
 *     never reached us, a child whose run restart recovery replaced) is no evidence
 *     for or against, like an id no row carries.
 *  Production 2026-09-29 (chat mh70qh2y…): one positional member among five carried
 *  ones used to veto the whole join, and the continuation opened a bubble of its
 *  own. Certain evidence that DISAGREES still refuses (a split batch, two bubbles),
 *  as do a duplicate row and a background-task row. */
async function settleContinuationAnchor(
  ctx: MutationCtx,
  chatId: Id<"chats">,
  settle: { childRunIds: string[]; yieldGeneration: number | null },
): Promise<SettleJoin | null> {
  if (settle.yieldGeneration === null) return null;
  let certain: Id<"messages"> | null = null;
  const toRecord: Id<"subAgents">[] = [];
  for (const childRunId of settle.childRunIds) {
    const rows = await settleMemberRows(ctx, chatId, childRunId);
    if (rows.length === 0) continue;
    const row = rows[0];
    if (rows.length !== 1 || row === undefined) return null;
    if (row.kind === "task") return null;
    let evidence: Id<"messages"> | null = null;
    if (row.anchorExact === true && row.parentMessageId !== undefined) {
      evidence = row.parentMessageId;
    } else {
      toRecord.push(row._id);
      if (row.bornOfRun !== undefined) {
        evidence = await carrierBubble(ctx, chatId, row.bornOfRun);
      }
    }
    if (evidence === null) continue;
    if (certain !== null && certain !== evidence) return null;
    certain = evidence;
  }
  return certain === null ? null : { bubble: certain, toRecord };
}

/** Record, on the members an EXACT join placed, the bubble it proved they belong
 *  to — as an exact anchor, which is what it now is. It puts those children under
 *  their bubble for the reader (the sub-agent monitor and the inline replies read
 *  `parentMessageId`). A positional anchor is replaced: the join proved it or
 *  proved it wrong. An exact anchor is never touched. */
async function recordCarrierAnchors(
  ctx: MutationCtx,
  rowIds: readonly Id<"subAgents">[],
  anchor: Id<"messages">,
): Promise<void> {
  for (const id of rowIds) {
    const row = await ctx.db.get(id);
    if (row === null || row.anchorExact === true) continue;
    await ctx.db.patch(id, { parentMessageId: anchor, anchorExact: true });
  }
}

/**
 * THE birth of an assistant bubble that may be a delivery's OWN (phase 5, codex pass 17,
 * design §14.28). Every path that creates a bubble for a delivery run as its own goes
 * through here — the live door (`startAssistant`, `on` and the §14.27 refusal), a bubble
 * born from transcript rows (`bubbleProjectionStore`), a delivery's later segment
 * (`splitSegment`), a late final (`appendLateFinal`) — so the bubble always carries the
 * delivery's identity: `deliveryOwnBubble`, `deliveryKey` (`deliveryIdentityKey`) and its
 * run → bubble record. Its scope (instance, session, segment) is the bubble's own fields
 * (`boundInstance`, `turnSessionKey`, `runSegment`), which the identity lookup compares.
 * A bubble whose identity is missing escapes every replay lookup and its answer is shown
 * twice. `own` false, or a run that is no delivery: the document exactly as given.
 */
export async function insertAssistantBubble(
  ctx: MutationCtx,
  own: boolean,
  doc: Omit<Doc<"messages">, "_id" | "_creationTime" | "deliveryOwnBubble" | "deliveryKey">,
): Promise<{ messageId: Id<"messages">; stamped: boolean }> {
  const runId = doc.runId;
  const stamped = own && runId !== undefined && isDeliveryRun(runId);
  const key = stamped ? deliveryIdentityKey(runId) : null;
  const messageId = await ctx.db.insert("messages", {
    ...doc,
    ...(stamped ? { deliveryOwnBubble: true, ...(key !== null ? { deliveryKey: key } : {}) } : {}),
  });
  if (stamped) await recordRunBubble(ctx, doc.chatId, runId!, messageId);
  return { messageId, stamped };
}

/** Record that DELIVERY run `runId` wrote to bubble `messageId` — when it opens a
 *  bubble of its own and when it merges into one (`reopenParentForAnnounce`).
 *
 *  Durable and indexed on purpose. The bubble's own `runId` names only the LAST run
 *  that wrote there: a later wave rotates it away, and the requester-settle join
 *  must still find where an earlier run wrote (`carrierBubble`), however far back
 *  that bubble has scrolled. A bounded scan of recent messages could miss it — and
 *  a miss must never read as "this run wrote nowhere". A run writes to one bubble:
 *  the first record stands. */
async function recordRunBubble(
  ctx: MutationCtx,
  chatId: Id<"chats">,
  runId: string,
  messageId: Id<"messages">,
): Promise<void> {
  if (!isDeliveryRun(runId)) return;
  const existing = await ctx.db
    .query("runBubbles")
    .withIndex("by_chat_run", (q) => q.eq("chatId", chatId).eq("runId", runId))
    .first();
  if (existing !== null) return;
  await ctx.db.insert("runBubbles", { chatId, runId, messageId, createdAt: Date.now() });
}

/** Transcript rows an own delivery bubble may hold and still be dropped in one transaction. */
const RELEASABLE_ROWS = 256;

/** The transcript rows assigned to a bubble, or null when there are more than one
 *  transaction releases (the bubble is then kept, never dropped half-released). */
async function releasableRows(
  ctx: MutationCtx,
  messageId: Id<"messages">,
): Promise<Doc<"transcriptRows">[] | null> {
  const rows = await ctx.db
    .query("transcriptRows")
    .withIndex("by_message_seq", (q) => q.eq("messageId", messageId))
    .take(RELEASABLE_ROWS + 1);
  return rows.length > RELEASABLE_ROWS ? null : rows;
}

/** Release what pointed at an own delivery bubble the SYSTEM dropped: its rows go back to
 *  unassigned (their texts kept), its run → bubble records go. */
async function releaseDroppedOwnBubble(
  ctx: MutationCtx,
  message: Doc<"messages">,
  rows: readonly Doc<"transcriptRows">[],
): Promise<void> {
  for (const row of rows) await ctx.db.patch(row._id, { messageId: undefined });
  await dropRunBubbleLinks(ctx, message._id);
  // No release record is written any more (`ownBubbleReleases`, §14.29): its one reader was
  // a rebirth after a rollback, and there is no rollback to `shadow` since 0.102.0. The
  // table stays readable (the chat purge deletes old rows) until the schema drops it.
}

/**
 * FINAL DESIGN §3.3 (step 4): a settled bubble every row of which was RETRACTED — seen only
 * live, absent from every durable read that covers it — shows a text the transcript does
 * not hold. It goes, as a bubble dropped by the SYSTEM: its parts and their `files` rows,
 * its run → bubble records, its live residue; its rows are released (a later durable read
 * that brings one back places it again). Never a streaming bubble (the live turn settles
 * it first). Returns whether it was removed.
 */
export async function dropVanishedBubble(ctx: MutationCtx, messageId: Id<"messages">): Promise<boolean> {
  const message = await ctx.db.get(messageId);
  if (message === null || message.role !== "assistant" || message.status === "streaming") return false;
  const rows = await releasableRows(ctx, messageId);
  if (rows === null) return false;
  if (message.deliveryOwnBubble === true) {
    await releaseDroppedOwnBubble(ctx, message, rows);
  } else {
    for (const row of rows) await ctx.db.patch(row._id, { messageId: undefined });
    await dropRunBubbleLinks(ctx, messageId);
  }
  for (;;) {
    const parts = await ctx.db
      .query("messageParts")
      .withIndex("by_message", (q) => q.eq("messageId", messageId))
      .take(RUN_LINK_DROP_BATCH);
    for (const p of parts) await ctx.db.delete(p._id);
    if (parts.length < RUN_LINK_DROP_BATCH) break;
  }
  await deleteFilesByMessage(ctx, messageId);
  const live = await streamingRow(ctx, messageId);
  if (live !== null) await ctx.db.delete(live._id);
  await clearLiveActivity(ctx, messageId);
  await ctx.db.delete(messageId);
  await ctx.scheduler.runAfter(0, internal.stream.deleteStreamChunksStep, { messageId });
  return true;
}


/** Remove every run → bubble record of a bubble the SYSTEM removed (never one a person
 *  deleted: those records are what refuses its runs while the deletion's tombstoning
 *  paginates). Bounded per step; an own bubble carries one record per attempt. */
async function dropRunBubbleLinks(ctx: MutationCtx, messageId: Id<"messages">): Promise<void> {
  for (;;) {
    const links = await ctx.db
      .query("runBubbles")
      .withIndex("by_message", (q) => q.eq("messageId", messageId))
      .take(RUN_LINK_DROP_BATCH);
    for (const l of links) await ctx.db.delete(l._id);
    if (links.length < RUN_LINK_DROP_BATCH) return;
  }
}
const RUN_LINK_DROP_BATCH = 64;

/** `recordRunBubble` for a NON-delivery run whose id a merge rotated off its bubble
 *  (projection `on` only, see the caller). The first record stands. */
async function recordRotatedRunBubble(
  ctx: MutationCtx,
  chatId: Id<"chats">,
  runId: string,
  messageId: Id<"messages">,
): Promise<void> {
  const existing = await ctx.db
    .query("runBubbles")
    .withIndex("by_chat_run", (q) => q.eq("chatId", chatId).eq("runId", runId))
    .first();
  if (existing !== null) return;
  await ctx.db.insert("runBubbles", { chatId, runId, messageId, createdAt: Date.now() });
}

/**
 * ONE RUN, TWO NAMES, the link stated LATE (OpenClaw 2026.10.33). A queued input's
 * execution is broadcast under the input's CLIENT run while its transcript rows keep the
 * EXECUTION run (src/gateway/server-methods/chat-send-turn-adoption.ts:289-302,
 * src/gateway/server-chat.ts:1158 at v2026.10.33). The bridge reads both under the
 * execution run once it knows the link — but the live stream can speak first, and its
 * bubble is then open under the client run when the gateway's statement arrives
 * (`sessions.changed` with `clientRunId` ≠ `runId`, another socket, best-effort).
 *
 * The statement is recorded as a fact of THAT bubble: it keeps the name the bridge
 * writes with (`runId`, its generation), gains the run its rows carry
 * (`transcriptRunId`), and the execution run gets its run → bubble record — what both
 * "one run, one bubble" doors read (lib/projectedRuns `liveBubbleFor`,
 * `settledProjectedBubble`; lib/bubbleProjectionStore `liveBubbleCharged`, `loadBubble`).
 * Durable, so a bridge that restarts between the first delta and the statement, or
 * after it, changes nothing.
 *
 * Refused, with nothing written, when the bubble is not the client run's, when it
 * already names another execution run, or when the execution run already shows in
 * another bubble (its rows arrived first and made one): nothing here chooses between
 * two bubbles, and no text is ever compared.
 *
 * EVERY bubble of the run, one bounded PAGE per call (codex pass 3: a run cut into more
 * segments than one read takes was confirmed linked with segments left unnamed, and their
 * rows made a second bubble). `continueCursor` in the answer: more segments remain — the
 * link holds for none of the run until the caller has asked again with it and been
 * answered without one (the bridge holds the run's rows back until then, convex-writer
 * `linkRunBubble`). Each page is all or nothing; a refusal on a later page leaves the
 * earlier ones linked — their rows land on their bubbles, and the refused segment already
 * shows elsewhere, which a refusal of the whole run would only have repeated for each.
 */
export const linkRunBubble = internalMutation({
  args: {
    messageId: v.id("messages"),
    clientRunId: v.string(),
    runId: v.string(),
    /** The page to take (an answer's `continueCursor`); absent: the first. */
    cursor: v.optional(v.string()),
    ...boundArg,
  },
  returns: v.object({ linked: v.boolean(), continueCursor: v.optional(v.string()) }),
  handler: async (
    ctx,
    { messageId, clientRunId, runId, cursor, boundInstanceName },
  ): Promise<{ linked: boolean; continueCursor?: string }> => {
    const refused = { linked: false };
    if (
      runId === clientRunId ||
      runId.length === 0 ||
      runId.length > MAX_RUN_ID_CHARS ||
      clientRunId.length === 0 ||
      clientRunId.length > MAX_RUN_ID_CHARS
    ) {
      return refused;
    }
    const message = await ctx.db.get(messageId);
    if (message === null || message.role !== "assistant") return refused;
    // The bubble's durable stamp wins; an unstamped one falls back to the chat's barrier.
    if (
      boundInstanceName !== undefined &&
      message.boundInstance !== undefined &&
      message.boundInstance !== boundInstanceName
    ) {
      throw new Error(CROSS_INSTANCE);
    }
    if (message.boundInstance === undefined) await assertChatBound(ctx, message.chatId, boundInstanceName);
    if (message.runId !== clientRunId) return refused;
    // EVERY bubble of the run: a steered input cuts it into segments (`splitSegment`), all
    // opened under the client run, and the statement can arrive on any of them — in
    // segment order (the index's), one page per call.
    const page = await ctx.db
      .query("messages")
      .withIndex("by_chat_run_segment", (q) => q.eq("chatId", message.chatId).eq("runId", clientRunId))
      .paginate({ numItems: LINK_PAGE_SEGMENTS, cursor: cursor ?? null });
    const segments = page.page.filter(
      (m) =>
        m.role === "assistant" &&
        m.boundInstance === message.boundInstance &&
        m.turnSessionKey === message.turnSessionKey,
    );
    const first = cursor === undefined;
    // ONE segment a page (LINK_PAGE_SEGMENTS): the bubble the statement came on is linked by its
    // own page, never added to another — two segments in one mutation passed a transaction's
    // reads (codex 0.106.0 pass 38).
    // All or nothing, decided before any write: a segment that names another execution
    // run, or whose rows already made a bubble of their own, refuses the whole link.
    for (const m of segments) {
      if (m.transcriptRunId !== undefined) {
        if (m.transcriptRunId !== runId) return refused;
        continue;
      }
      const shown = await liveBubbleFor(ctx, m.chatId, runId, segmentOf(m));
      if (shown !== null && shown !== m._id) return refused;
    }
    // One read budget for every segment's release and composition (codex 0.106.0 pass 6).
    const rowsBudget = newRowsReadBudget();
    for (const m of segments) {
      if (m.transcriptRunId === runId) continue;
      await ctx.db.patch(m._id, { transcriptRunId: runId });
      // E6 (lib/liveTail.ts): the rows it now names may be the ones its hold waits for.
      if (m.liveTail === true) await releaseHoldOnDueRows(ctx, m._id, rowsBudget);
    }
    // The execution run's record names its EARLIEST bubble: the first segment's, or — a
    // run cut before it showed anything, whose bubble was born at a later segment — that
    // one. Every later segment is found through it (`liveBubbleFor`); a record naming a
    // later segment never stands for the first. The first page holds it (segment order).
    if (first) {
      // A first page whose segment belongs elsewhere (another instance, another session):
      // the bubble the statement came on stands for the run.
      const earliest = segments.length > 0 ? segments.reduce((a, b) => (segmentOf(b) < segmentOf(a) ? b : a)) : message;
      await recordRotatedRunBubble(ctx, earliest.chatId, runId, earliest._id);
    }
    return page.isDone ? { linked: true } : { linked: true, continueCursor: page.continueCursor };
  },
});

/** Bubbles of one client run a late link reaches per call (its steer segments). ONE: a
 *  segment is a whole document (up to 1 MiB) read several times — its own lookups, its
 *  release, its composition — beside its rows' reads (lib/liveTail.ts, up to 6 MiB), and
 *  every read of one transaction counts within 16 MiB (codex 0.106.0 pass 7). The rest
 *  follows by the cursor (bridge convex-writer.ts `MAX_LINK_PAGES`). */
const LINK_PAGE_SEGMENTS = 1;

const segmentOf = (m: { runSegment?: number }): number =>
  m.runSegment !== undefined && m.runSegment > 0 ? m.runSegment : 0;

/** The bubble run `run` wrote to in this chat, or null when that is not KNOWN.
 *
 *  The durable record first (`recordRunBubble`); then, for a bubble written before
 *  that record existed, the bubble whose `runId` still names the run — a certain fact
 *  too, only one a later merge can erase. Anything else is unknown, never "lost": a
 *  delivery run that opened no bubble (a silent one, a lost one) leaves no trace
 *  Convex could tell apart, so no guess is made about where its children belong. */
async function bubbleWrittenByRun(
  ctx: MutationCtx,
  chatId: Id<"chats">,
  run: string,
): Promise<Id<"messages"> | null> {
  const recorded = await ctx.db
    .query("runBubbles")
    .withIndex("by_chat_run", (q) => q.eq("chatId", chatId).eq("runId", run))
    .first();
  // The reopen re-reads and re-checks the bubble (chat, role) before any write.
  if (recorded !== null) return recorded.messageId;
  const own = (
    await ctx.db
      .query("messages")
      .withIndex("by_chat_run", (q) => q.eq("chatId", chatId).eq("runId", run))
      .take(2)
  ).filter((m) => m.role === "assistant");
  return own.length === 1 && own[0] !== undefined ? own[0]._id : null;
}

/** The bubble a child's CARRIER run `carrierRun` belongs to, or null (no evidence).
 *
 *  The carrier is the run the child was spawned in; the child's own continuation
 *  belongs where that run wrote. Read DIRECTLY — never by re-running the carrier's
 *  own join: a carrier that failed its join opened a bubble of its own, and it is
 *  there, not in the turn's bubble, that its work sits. Re-deriving it used to find
 *  nothing, so one broken link broke every link after it (production 2026-09-29:
 *  twenty consecutive continuations, twenty bubbles) — and re-deriving it when the
 *  carrier merely could not be found would put the children in the bubble their
 *  carrier did NOT write to. */
async function carrierBubble(
  ctx: MutationCtx,
  chatId: Id<"chats">,
  carrierRun: string,
): Promise<Id<"messages"> | null> {
  return await bubbleWrittenByRun(ctx, chatId, carrierRun);
}

/** The rows (at most two — enough to see an ambiguity) carrying one settled child
 *  run id within this chat. */
async function settleMemberRows(
  ctx: MutationCtx,
  chatId: Id<"chats">,
  childRunId: string,
): Promise<Doc<"subAgents">[]> {
  return await ctx.db
    .query("subAgents")
    .withIndex("by_chat_child_run", (q) =>
      q.eq("chatId", chatId).eq("childRunId", childRunId),
    )
    .take(2);
}

/** THE INTERRUPTION EPOCH's verdict on a run, for every door a delivery can come in by:
 *  the live one (`startAssistant`) and the transcript projection's (phase 4,
 *  lib/bubbleProjectionStore — a refused delivery's rows never make or rewrite a bubble,
 *  codex phase 4 pass 3). Only a post-turn delivery (an announce, a background-task
 *  delivery, a requester-settle continuation) is ever refused, and only once a Stop was
 *  recorded. */
export async function deliveryRefusedByStop(
  ctx: MutationCtx,
  chat: Doc<"chats">,
  runId: string,
): Promise<boolean> {
  const stoppedAt = chat.stoppedAt;
  if (stoppedAt === undefined) return false;
  if (deliveryChildKey(runId) === null && !isRequesterSettleRun(runId)) return false;
  return refusedByStopEpoch(ctx, chat._id, runId, stoppedAt);
}

/** Does the interruption epoch refuse this delivery? The single rule every
 *  post-turn delivery answers to: work that STARTED at or before the user's Stop
 *  does not deliver afterwards (`<=`: a row first persisted in the very millisecond
 *  the Stop was recorded is not proof it started after it).
 *
 *  A child-keyed delivery names ONE child by session key. A requester-settle run
 *  names its children by RUN id only, and the key lookup found nothing for it — so
 *  the check never ran, and a batch whose join then failed opened a new bubble
 *  holding the result the user had stopped (codex pass 3). It is refused when ANY
 *  child it names started before the Stop: the continuation consumes every result
 *  of the batch, so one refused result is enough to refuse it — the same
 *  "dropped whole" the announce family gets.
 *
 *  A named child Convex does not know (no row carries its run id) cannot be dated,
 *  and it is not guessed: refusing on it would mute work spawned AFTER the Stop,
 *  which this epoch promises never to do. A known sibling is enough to date the
 *  batch, since all its members come from one requester turn (see
 *  `settleContinuationAnchor`). */
async function refusedByStopEpoch(
  ctx: MutationCtx,
  chatId: Id<"chats">,
  runId: string,
  stoppedAt: number,
): Promise<boolean> {
  const settle = parseRequesterSettleRun(runId);
  if (settle !== null) {
    for (const childRunId of settle.childRunIds) {
      for (const row of await settleMemberRows(ctx, chatId, childRunId)) {
        if (row.createdAt <= stoppedAt) return true;
      }
    }
    return false;
  }
  const childSessionKey = deliveryChildKey(runId);
  if (childSessionKey === null) return false;
  const row = await ctx.db
    .query("subAgents")
    .withIndex("by_child", (q) => q.eq("childSessionKey", childSessionKey))
    .filter((q) => q.eq(q.field("chatId"), chatId))
    .first();
  return row !== null && row.createdAt <= stoppedAt;
}

/** How many previous generations' verdicts a merged bubble keeps. Bounded because
 *  a row must not grow without limit: four is well past any merge chain observed,
 *  and the oldest is the one a reader is least likely to still need. */
const MAX_PRIOR_FINALIZE_CAUSES = 4;

/** Did this batch's runs already ANSWER on the bubble it owns?
 *
 *  What the delivery verdict counts (`carriesDeliveredContent`, applied at finalize),
 *  with one deliberate difference: text written after the batch's continuation
 *  point, a file whose blob still resolves, or a cron card. Text alone was the first
 *  rule (codex pass 11): a run that delivered only a file was reopened by its retry
 *  and the file landed twice, the replay dedupe being keyed on the run id, which a
 *  retry changes.
 *
 *  TOOL cards do not count, exactly as in that verdict: they are work, not an answer.
 *  A batch left with tool cards and nothing else is the undelivered run the retry
 *  exists for; the retry's own cards are added because its tools ran AGAIN — a
 *  second execution shown as such, not a duplicate. A bare provenance part is not an
 *  answer either.
 *
 *  A live CHECKLIST is the difference. The verdict counts it so that work shown as
 *  under way is not called an empty bubble; here the question is whether the retry
 *  would DUPLICATE an answer, and a plan cannot be duplicated (the reader shows the
 *  one of greatest stamp, src/chat/planView.ts) while silencing the retry would drop
 *  the answer it brings. A cron card does count: the jobs it reports were really
 *  changed, and a rerun's card would repeat it.
 *
 *  Only the parts a run OF THIS BATCH wrote are read (the stamp every delivery run
 *  puts on its parts, lib/deliveryRuns.ts `deliveryPartStamp`) — earlier
 *  generations' parts on the same bubble say nothing about this batch. When storage
 *  cannot answer, the bubble's own `complete` status stands as the evidence: its
 *  verdict already found content there, and a re-uploaded duplicate is the risk
 *  avoided. */
async function batchAnswered(
  ctx: MutationCtx,
  parent: Doc<"messages">,
  parentId: Id<"messages">,
  batch: { at: number; childRunIds: string[] },
  replayRunId: string,
): Promise<boolean> {
  // 0.96.0's reads, one for one: the text first (no part read when it answers), then every
  // part of the bubble (codex phase 5 pass 11: loading the parts before the text check made
  // a retry of an answered batch read megabytes 0.96.0 never read).
  return answeredSince(ctx, parent, batch.at, replayRunId, () =>
    ctx.db
      .query("messageParts")
      .withIndex("by_message", (q) => q.eq("messageId", parentId))
      .collect(),
  );
}

/**
 * THE predicate "did this delivery already answer in this bubble?" — 0.96.0's
 * `batchAnswered`, shared by its merge path and phase 5's own bubbles (codex phase 5 pass
 * 10: a parallel re-implementation kept diverging). From `at` (where this delivery's
 * generation begins in the bubble's text — after an inherited prefix or an earlier batch),
 * any text is an answer; among the parts, only those THIS delivery stamped
 * (`announceRun`, same generation) count: a cron card, a widget, a file or medium whose
 * blob still resolves (storage refusing to answer counts as resolving: the conservative
 * side — a rerun would deliver it twice).
 */
async function answeredSince(
  ctx: MutationCtx,
  message: Doc<"messages">,
  at: number,
  runId: string,
  /** Reads the parts — called ONLY when the text did not answer (0.96.0's short-circuit). */
  loadParts: () => Promise<ReadonlyArray<Doc<"messageParts">>>,
): Promise<boolean> {
  // A settled queue bubble's stored text may be a copy cut to fit (lib/liveTail.ts): its WHOLE
  // answer decides, or a retry reopens an answered batch (codex 0.106.0 pass 40).
  const text = message.liveTail === true ? await wholeQueueText(ctx, message, newRowsReadBudget()) : message.text;
  if (text.slice(at).trim() !== "") return true;
  for (const row of await loadParts()) {
    if (row.announceRun === undefined || !sameDeliveryGeneration(row.announceRun, runId)) continue;
    const part = row.part;
    if (part.kind === "cron") return true;
    // A widget the batch showed is an answer; a rerun would show it again.
    if (part.kind === "widget") return true;
    if (
      (part.kind === "file" || part.kind === "media") &&
      (await blobStillResolves(ctx, part.storageId, true))
    ) {
      return true;
    }
  }
  return false;
}

/** 0.96.0's `batchAnswered`, for the differential test (the same decision and reads as
 *  the v0.96.0 code). */
export async function legacyBatchAnswered(
  ctx: MutationCtx,
  parent: Doc<"messages">,
  childRunIds: string[],
  replayRunId: string,
): Promise<boolean | null> {
  const batch = recordedBatch(parent, childRunIds);
  return batch === null ? null : await batchAnswered(ctx, parent, parent._id, batch, replayRunId);
}

/** Were two delivery runs the SAME delivery? The same run, or two runs of one
 *  settled batch (a retry wake of it) — the replay dedupe's notion of "a replay". */
function sameDeliveryGeneration(
  a: string | undefined,
  b: string | undefined,
): boolean {
  if (a === undefined || b === undefined) return false;
  if (a === b) return true;
  // Two settle runs of one identity: the same settled batch whatever its suffixes, or
  // the same pause notice (which names no settled child — comparing the batches alone
  // made every pause notice of a conversation "the same delivery").
  return (
    parseRequesterSettleRun(a) !== null &&
    parseRequesterSettleRun(b) !== null &&
    deliveryIdentityKey(a) === deliveryIdentityKey(b)
  );
}

/** A settled batch's identity: its child run ids, order-free. */
function batchKey(childRunIds: readonly string[]): string {
  return [...childRunIds].sort().join(",");
}

/** The continuation entry this batch already has on the bubble, or null. */
function recordedBatch(
  parent: Doc<"messages">,
  childRunIds: readonly string[],
): { at: number; childRunIds: string[] } | null {
  const key = batchKey(childRunIds);
  return (parent.continuations ?? []).find((c) => batchKey(c.childRunIds) === key) ?? null;
}

/** How many hand-off continuations one bubble records. Far past any delegation
 *  chain observed; a batch beyond it simply gets no entry, and its replies render
 *  after the text instead (src/chat/convertMessage.ts `bodyWithContinuations`). */
const MAX_CONTINUATIONS = 16;

/** The message's continuation list with this settled batch recorded, or null when
 *  there is nothing to write.
 *
 *  A batch is identified by the child run ids its settle run names — sorted by
 *  upstream (requester-settle-wake.ts:256), and disjoint between batches, since a
 *  yielded batch is exactly the children of ONE requester turn
 *  (requester-yield.ts:180-188). So a replay of the same batch — a `:retry-N` wake,
 *  an error resume — keeps the position it was first given. */
function recordContinuation(
  parent: Doc<"messages">,
  childRunIds: readonly string[],
  at: number,
): Array<{ at: number; childRunIds: string[] }> | null {
  const existing = parent.continuations ?? [];
  if (recordedBatch(parent, childRunIds) !== null) return null;
  if (existing.length >= MAX_CONTINUATIONS) return null;
  return [...existing, { at, childRunIds: [...childRunIds] }];
}

async function reopenParentForAnnounce(
  ctx: MutationCtx,
  chatId: Id<"chats">,
  announceRunId: string,
  now: number,
  // The PROVEN starting instance (per-bridge ingest) — stamped onto the
  // recreated/re-owned live row so the merge generation keeps the same
  // zero-read hot-path authorization as a normal turn (codex P1: the reopen
  // path previously produced an UNSTAMPED row that fell back to the weaker
  // chat-membership check).
  boundInstanceName?: string,
  /** Set when the merge is refused because the parent is an own bubble (§14.26-27). */
  refusal: { ownParent: boolean } = { ownParent: false },
): Promise<{ messageId: Id<"messages">; reopened: boolean } | null> {
  const settle = parseRequesterSettleRun(announceRunId);
  const childSessionKey = deliveryChildKey(announceRunId);
  if (childSessionKey === null && settle === null) return null;
  const sub =
    childSessionKey === null
      ? null
      : await ctx.db
          .query("subAgents")
          .withIndex("by_child", (q) => q.eq("childSessionKey", childSessionKey))
          .filter((q) => q.eq(q.field("chatId"), chatId))
          .first();
  let parentId = sub?.parentMessageId;
  // TRUE when the anchor is CORRELATED (spawn result / task engagement /
  // chain adoption — not the bridge's last-known-message fallback, flagged
  // anchorHeuristic): the join is exact, so the merge may return to a bubble
  // the conversation has moved PAST — the reply belongs to ITS turn, not to
  // the bottom of the thread (user report: deliveries landing after an
  // interleaved follow-up read as out-of-order). Heuristic anchors and the
  // CHAIN fallback below stay position-gated (a stale plausible anchor must
  // fail-close to two bubbles, never merge into a wrong one).
  let anchoredResolution =
    parentId !== undefined && sub?.anchorExact === true;
  let carrierJoin: { toRecord: readonly Id<"subAgents">[]; bubble: Id<"messages"> } | null = null;
  if (settle !== null) {
    // The continuation of a YIELDED turn, and nothing else, joined on certain
    // evidence only: it may return to a bubble the conversation moved past. No
    // join: its own bubble, as before.
    const join = await settleContinuationAnchor(ctx, chatId, settle);
    if (join === null) return null;
    // Where these children belong is recorded once the delivery is known to be a
    // replay of a merge, below.
    carrierJoin = join;
    parentId = join.bubble;
    anchoredResolution = true;
  }
  if (parentId === undefined && sub?.bornOfRun !== undefined) {
    // The child was spawned INSIDE a task-delivery run that never opened a
    // message of its own (NO_REPLY): resolve the anchor through the
    // ENGAGEMENT row of that run — the bubble of the turn that STARTED the
    // background task is where the user expects the result.
    const engagement = await bornOfRunEngagement(ctx, chatId, sub.bornOfRun);
    parentId = engagement?.parentMessageId ?? undefined;
    anchoredResolution = parentId !== undefined && engagement?.anchorExact === true;
  }
  // Set by the CHAIN fallback below; consumed just before the successful
  // reopen return — the synthetic engagement row must only be anchored to a
  // VALIDATED target (an anchor written before the status/last-message gates
  // would leave a pointer to a rejected bubble).
  let chainTaskKeyToAnchor: string | null = null;
  if (parentId === undefined) {
    // CHAIN fallback — measured live (OpenClaw 2026.7.1-beta.5, 2026-07-13):
    // the gateway emits NO tool frames on delivery runs, so a task started
    // INSIDE one (sequential generation: deliver item N, start N+1 in that
    // run) is invisible to the bridge — no acked engagement row exists and
    // nothing above can resolve. The chain itself is the remaining join:
    // (1) the newest ANCHORED same-tool engagement whose anchor is still the
    // conversation's last bubble, or (2) a last bubble already carrying the
    // tool's delivery family. Anything else keeps failing CLOSED to the
    // fresh-bubble behaviour.
    const identity = taskDeliveryIdentity(announceRunId);
    if (identity !== null) {
      const last = await latestChatMessage(ctx, chatId);
      const carriesSameTool = (m: Doc<"messages">): boolean => {
        const own = m.runId !== undefined ? taskDeliveryIdentity(m.runId) : null;
        if (own !== null && own.toolName === identity.toolName) return true;
        return (m.mergedAnnounceRuns ?? []).some(
          (r) => taskDeliveryIdentity(r)?.toolName === identity.toolName,
        );
      };
      // Newest-first BOUNDED window (an old chat accumulates task rows; an
      // unbounded collect could blow the mutation's read limits and kill the
      // delivery). A live chain's rows are always among the newest.
      const recentRows = await ctx.db
        .query("subAgents")
        .withIndex("by_chat", (q) => q.eq("chatId", chatId))
        .order("desc")
        .take(64);
      const sameTool = recentRows.filter(
        (r) => r.kind === "task" && r.taskName === identity.toolName,
      );
      const anchored = sameTool
        .filter((r) => r.parentMessageId !== undefined)
        .sort((a, b) => b.updatedAt - a.updatedAt);
      const newestAnchor = anchored[0]?.parentMessageId ?? null;
      // TWO concurrent chains of the same tool (a running row anchored to a
      // DIFFERENT bubble) make the join ambiguous — fail closed rather than
      // merge a result into the wrong chain.
      const ambiguous =
        newestAnchor !== null &&
        anchored.some(
          (r) => r.status === "running" && r.parentMessageId !== newestAnchor,
        );
      if (last !== null && last.role === "assistant" && !ambiguous) {
        if (newestAnchor === last._id || carriesSameTool(last)) {
          parentId = last._id;
          chainTaskKeyToAnchor = `task:${identity.taskId}`;
        }
      }
    }
  }
  if (parentId === undefined) return null;
  const parent = await ctx.db.get(parentId);
  if (parent === null || parent.chatId !== chatId || parent.role !== "assistant") {
    return null;
  }
  // PROJECTION (phase 5, codex pass 15, design §14.26): a delivery's OWN bubble is never a
  // merge target — not in `on` (deliveries open their own), not after a rollback either.
  // It reads as a parent that cannot be merged into: the delivery gets a bubble of its own,
  // as 0.96.0 gives one whenever it cannot merge. 0.96.0 has no own bubble, so nothing it
  // decides changes (the field is read off the parent already loaded); and a bubble mixing
  // two deliveries' generations, whose inherited text a resume could lose, cannot exist.
  if (parent.deliveryOwnBubble === true) {
    refusal.ownParent = true;
    return null;
  }
  const alreadyMerged =
    parent.runId === announceRunId ||
    (parent.mergedAnnounceRuns ?? []).includes(announceRunId);
  // A NEW RUN OF A BATCH THIS BUBBLE ALREADY RECORDED — the gateway's `:retry-N`
  // wake. Upstream rotates the key only after an attempt came back undelivered with
  // a retryable disposition (requester-settle-wake.ts:501-505, 695-721), and that
  // attempt may still have run a turn we merged (a channel delivery failure after
  // the run finished is retryable: subagent-announce-direct-response.ts ~100-118).
  // `alreadyMerged` is keyed on the run id and cannot see it (codex pass 10).
  const replayOf =
    settle !== null && !alreadyMerged
      ? recordedBatch(parent, settle.childRunIds)
      : null;
  // ONE OWNERSHIP PREDICATE for every decision a delivery that has been here
  // before can take: it OWNS the bubble when it is the bubble's current run, or a
  // run of the same settled batch (`sameDeliveryGeneration`). Anything else that
  // was merged here earlier — an older announce, an older continuation, a retry
  // of an older batch — is history, and may neither reopen, join nor RESUME what a
  // later generation left: a rebroadcast of an older run used to satisfy
  // `alreadyMerged` and resumed the NEXT continuation's failure with its own
  // answer (codex pass 13). Three rounds of findings came from each gate carrying
  // its own notion of "this run may act here"; they now read this one.
  const ownsBubble = sameDeliveryGeneration(parent.runId, announceRunId);
  // Never merged here by 0.96.0 (or 0.101.0 before its instance ran the projection): not
  // this path's to decide — the delivery opens its own bubble.
  if (!alreadyMerged && replayOf === null) return null;
  if (carrierJoin !== null) await recordCarrierAnchors(ctx, carrierJoin.toRecord, carrierJoin.bubble);
  // Silent sink — the parent handed back unopened; every tagged write fails the
  // generation guard. On a COMPLETE parent the replay window is armed too: once
  // the writer forgets the message, a late upload goes out UNTAGGED, and the
  // window dedupes it by name against what that delivery already attached.
  const sink = async (): Promise<{
    messageId: Id<"messages">;
    reopened: boolean;
  }> => {
    if (parent.status === "complete") {
      await ctx.db.patch(parentId, {
        announceReplayArmed: now + ANNOUNCE_REPLAY_WINDOW_MS,
        announceReplayRun: announceRunId,
      });
      await ctx.scheduler.runAfter(
        ANNOUNCE_REPLAY_WINDOW_MS,
        internal.stream.disarmAnnounceReplay,
        { messageId: parentId },
      );
    }
    return { messageId: parentId, reopened: false };
  };
  // Not the owner: history. Whatever the parent's state, it belongs to a later
  // generation.
  if (!ownsBubble) return await sink();
  // The owner, still streaming: an ingest retry of the SAME run joins, anything
  // else of this delivery (a retry racing its first attempt) sinks — never a
  // second bubble, never an interleave. An ABORT is the user's stop: never undone.
  if (parent.status === "streaming" || parent.status === "aborted") {
    return await sink();
  }
  if (parent.status === "complete") {
    // A rebroadcast of the owning run: already delivered, a replay.
    if (alreadyMerged) return await sink();
    // A retry of the owning batch: silent if that batch ANSWERED (text, a file, a
    // cron card — `batchAnswered`); otherwise it brings the answer, an ordinary
    // reopen below.
    if (replayOf !== null && (await batchAnswered(ctx, parent, parentId, replayOf, announceRunId))) {
      return await sink();
    }
  }
  // ERROR, owned: RESUME — this very delivery's merge died (bridge lost
  // mid-delivery, watchdog settled the parent, a retryable attempt failed), and
  // blocking it would lose the result for good. Its parked prefix replaces the
  // failed fragment.
  const resuming = parent.status === "error";
  // The chain's bubble, left in `error` by a silent intermediate continuation, must
  // not refuse the continuation that proves the chain went on. Proven only by an
  // EXACT join of a YIELDED wave to this very bubble — a positional guess, or a wave
  // linked to another bubble, says nothing about whether that silence ended its own
  // chain (a wake without a yield never joins at all, `settleContinuationAnchor`) —
  // and only by a NEW wave: one this bubble already delivered (its run merged here,
  // or its batch recorded here) is history, older than the verdict, and never gets
  // past the ownership gates above (the verdict's own batch is excluded by
  // `prematureSilenceVerdict`). The verdict itself is taken back only below, once
  // every gate that can still refuse this wave has passed (codex pass 2, P1).
  const retracting =
    settle !== null &&
    anchoredResolution &&
    prematureSilenceVerdict(parent, announceRunId);
  // Never repaint an error or an abort that is not this delivery's own (above).
  if (parent.status !== "complete" && !resuming && !retracting) return null;
  // THE USER SAID STOP. A child killed mid-flight can still push its announce
  // afterwards — the kill and the frame race — and reopening here would repaint
  // the very block the user interrupted with the result they refused to wait
  // for: the reply they DID get would be overwritten, the "Interrompu" marker
  // would sit above a report that arrived anyway, and the whole point of the
  // button ("I am not waiting two hours for this") would be undone.
  //
  // Checked on the PARENT's marker rather than on the child's row, because the
  // marker is what the reader can see: whatever raced, a block that was stopped
  // stays stopped.
  if (parent.interruptedAt !== undefined) {
    // Handed back as a TERMINAL REBROADCAST — the same silent sink a replayed
    // announce already uses. Returning null instead would read as "no merge
    // possible", and `startAssistant` would open a NEW bubble: the report the
    // user refused would simply arrive next to the block they stopped, which is
    // the same broken promise one message lower. The parent stays `complete`,
    // has no live row, and the deltas that follow drop against that.
    return { reopened: false, messageId: parentId };
  }
  // Position gate — CHAIN-resolved anchors only. An anchor inherited from
  // the conversation's shape (no engagement row) is only trustworthy while
  // the parent is still the LOGICALLY last message (effectiveOrder: a
  // follow-up queued in the pre-ack window has an EARLIER _creationTime but
  // logically comes after — messageOrder WINDOWING INVARIANT). An ACKED /
  // engagement-resolved anchor is exact, so its delivery merges back into
  // its own turn even after the conversation moved on.
  if (!anchoredResolution) {
    const last = await latestChatMessage(ctx, chatId);
    if (last === null || last._id !== parentId) return null;
  } else {
    // An anchored merge may return to a NON-last bubble, but never to one the
    // client no longer loads: loadChatView ships only the newest
    // MESSAGE_WINDOW rows, so merging past it would make the delivery
    // invisible. Fall back to the fresh bottom bubble instead (codex P2).
    const recent = await ctx.db
      .query("messages")
      .withIndex("by_chat", (q) => q.eq("chatId", chatId))
      .order("desc")
      .take(MESSAGE_WINDOW);
    if (!recent.some((m2) => m2._id === parentId)) return null;
  }
  // The durable ownership stamp GATES the re-own: an instance that is merely
  // another valid per-turn route of the chat must not seize a parent finalized
  // by a DIFFERENT instance via a forged sub-agent anchor + announce (codex
  // P1) — announces come, by construction, from the gateway that spawned the
  // child, i.e. the parent's owner. A pre-R2 parent has no stamp — the re-own
  // below stamps it.
  if (
    boundInstanceName !== undefined &&
    parent.boundInstance !== undefined &&
    parent.boundInstance !== boundInstanceName
  ) {
    throw new Error(CROSS_INSTANCE);
  }
  // RESUME reuses the ORIGINAL prefix preserved by the failed finalize —
  // parent.text at this point is `original + partial announce`, and
  // re-prefixing with THAT would duplicate the partial fragment.
  // Every gate passed: this wave reopens the bubble, in this transaction. (The
  // reopen below reads nothing the retraction changes: `text` is the prefix.)
  if (retracting) await retractPrematureSilenceVerdict(ctx, parent);
  // A settled queue bubble's stored text may be a cut copy: the prefix is its whole answer
  // (codex 0.106.0 pass 40).
  const prefix = resuming
    ? (parent.announcePrefix ?? "")
    : parent.liveTail === true
      ? await wholeQueueText(ctx, parent, newRowsReadBudget())
      : parent.text;
  // Where the continuation's own text will begin in the stored text: the seed
  // below is `prefix + ANNOUNCE_SEP`, or nothing when the turn said nothing.
  const seedLength = prefix !== "" ? prefix.length + ANNOUNCE_SEP.length : 0;
  const continuations =
    settle !== null
      ? recordContinuation(parent, settle.childRunIds, seedLength)
      : null;
  await ctx.db.patch(parentId, {
    status: "streaming",
    // One position PER settled batch (schema note): a continuation that delegates
    // and yields again gets its own entry, so its children's replies land before
    // ITS conclusion rather than before the first one.
    ...(continuations !== null ? { continuations } : {}),
    // Re-own the message for the announce generation (durable stamp).
    ...(boundInstanceName !== undefined
      ? { boundInstance: boundInstanceName }
      : {}),
    // A resume must not carry the failed attempt's error metadata into the
    // (hopefully) successful generation — convertMessage would keep exposing
    // it on a completed message otherwise.
    error: undefined,
    errorCode: undefined,
    // …and what became of the failed generation's automatic retry. Left here, a
    // failure of THIS generation would show the previous one's stand-down, and a
    // success would carry a retry story about an error it no longer has.
    autoRetry: undefined,
    autoRetryOutcome: undefined,
    // …and the previous generation's VERDICT with them. The field is written only
    // when a cause is sent, so a value left here would survive a generation that
    // legitimately reports none — an older bridge, Hermes, a Stop settled
    // directly, a malformed cause refused at the ingest — and the diagnostic plane
    // would then attribute the OLD run's ending to the new one, durably, long
    // after the traces that could contradict it had expired.
    finalizeCause: undefined,
    // …but PARKED, not thrown away. A merged bubble is several turns in one row,
    // and the first one's ending is precisely what a triage reading this bubble a
    // day later needs. Bounded, oldest first; attributed to the run that earned it.
    ...(parent.finalizeCause !== undefined
      ? {
          priorFinalizeCauses: [
            ...(parent.priorFinalizeCauses ?? []),
            {
              ...(parent.runId !== undefined ? { runId: parent.runId } : {}),
              cause: parent.finalizeCause,
            },
          ].slice(-MAX_PRIOR_FINALIZE_CAUSES),
        }
      : {}),
    // Re-stamped by the merge's own finalize: the reply-duration UI must
    // reflect the merged result's arrival, not the first generation's end.
    finalizedAt: undefined,
    // The message now belongs to the ANNOUNCE run: an abort clicked during
    // the merge must target this run (and a LATE terminal write from the old
    // parent run must miss the generation check in finalize).
    runId: announceRunId,
    // ALWAYS parked (even empty, e.g. a media-only parent): its presence is
    // the "reopened by the merge" marker the idempotent-retry path checks.
    announcePrefix: prefix,
    // A queue bubble's state was its previous run's: the prefix (its stored text, rows
    // included — lib/liveTail.ts `materializeQueueText`) is its lead now, and the next
    // `tail` write enters the mode again for the delivery's own rows.
    ...(parent.liveTail === true ? QUEUE_FIELDS_CLEARED : {}),
    // Stamped ONCE: what this bubble WAS before the first delivery took its
    // runId. Preserved on every later merge.
    //
    // A bubble ALREADY merged before this field existed carries a rotated runId
    // and no stamp: reading the run would durably brand a real turn as a
    // delivery, and — unlike the read-side fallback — a written `false` is
    // authoritative forever. A non-empty reopen history at first stamping means
    // exactly "we cannot tell", so it takes the same conservative answer the
    // readers take: a turn. (Empty here on a genuinely fresh standalone
    // delivery bubble, since this runs BEFORE the new run is appended.)
    mergedIntoTurn:
      parent.mergedIntoTurn ??
      ((parent.mergedAnnounceRuns?.length ?? 0) > 0 ||
        !isDeliveryRun(parent.runId)),
    // Consumed-announce history (bounded) — recognizes an OLD announce's
    // rebroadcast even after further merges rotate `runId`.
    mergedAnnounceRuns: [
      ...(parent.mergedAnnounceRuns ?? []),
      announceRunId,
    ].slice(-50),
    // A resume re-delivers parts the failed attempt already attached — arm
    // the filename-keyed dedup for its duration. A NORMAL merge explicitly
    // DISARMS any leftover window from a prior rebroadcast: announce B's
    // legitimate parts must never dedupe against A's replay rules.
    announceReplayArmed: resuming
      ? now + ANNOUNCE_REPLAY_WINDOW_MS
      : undefined,
    announceReplayRun: resuming ? announceRunId : undefined,
    updatedAt: now,
  });
  // Where this run wrote, durably: the bubble's `runId` will name a later run.
  await recordRunBubble(ctx, chatId, announceRunId, parentId);
  // Projection `on` (phase 3, CU-9): the bridge ADOPTS the run the gateway answers a
  // queued input under — a bare id, not a delivery run, opened under its own `runId`.
  // The rotation above erases that id from the bubble; without a record the run →
  // bubble join (I1, a child's birth run) would read a reply that IS shown as lost.
  if (
    parent.runId !== undefined &&
    parent.runId !== announceRunId &&
    !isDeliveryRun(parent.runId)
  ) {
    await recordRotatedRunBubble(ctx, chatId, parent.runId, parentId);
  }
  if (resuming) {
    await ctx.scheduler.runAfter(
      ANNOUNCE_REPLAY_WINDOW_MS,
      internal.stream.disarmAnnounceReplay,
      { messageId: parentId },
    );
  }
  // Live row seeded with the parent text so the reopened bubble never blanks
  // (deltas append after it). Guard a stray existing row (duplicate insert).
  const existing = await streamingRow(ctx, parentId);
  if (existing === null) {
    // SSE cursor MONOTONY across generations: the closed generation's chunks
    // may still exist (their GC is async) — restarting at seq 1 would collide
    // with them and break Last-Event-ID resume. Continue after the max.
    const lastChunk = await ctx.db
      .query("streamChunks")
      .withIndex("by_message_seq", (q) => q.eq("messageId", parentId))
      .order("desc")
      .first();
    const seedText = prefix !== "" ? prefix + ANNOUNCE_SEP : "";
    let nextSeq = lastChunk !== null ? lastChunk.seq + 1 : 1;
    if (seedText !== "") {
      // Publish the seeded prefix as a REPLACE chunk: an SSE consumer opening
      // on the reopened turn must start from the parent's text — an empty
      // chunk stream would clobber the reactive prefix with "" until the
      // first delta (or forever, for a media-only announce).
      await ctx.db.insert("streamChunks", {
        messageId: parentId,
        chatId,
        seq: nextSeq,
        kind: "replace",
        text: seedText,
      });
      nextSeq += 1;
    }
    await ctx.db.insert("streamingText", {
      messageId: parentId,
      chatId,
      userId: parent.userId,
      generation: announceRunId,
      ...(boundInstanceName !== undefined
        ? { boundInstance: boundInstanceName }
        : {}),
      text: seedText,
      updatedAt: now,
      ...(lastChunk !== null || seedText !== "" ? { chunkSeq: nextSeq } : {}),
    });
  } else {
    // A stray leftover row: re-own it for the announce generation, or the
    // merge's own deltas would fail the generation guard and drop. The stamp
    // re-owns with it (same generational semantics).
    await ctx.db.patch(existing._id, {
      generation: announceRunId,
      ...(boundInstanceName !== undefined
        ? { boundInstance: boundInstanceName }
        : {}),
      updatedAt: now,
    });
  }
  if (chainTaskKeyToAnchor !== null) {
    // The chain fallback resolved AND the target passed every gate: anchor
    // the engagement row now (create-or-patch) so the settle at the end of
    // this run finds an anchored row and the NEXT link resolves through it.
    const row = await ctx.db
      .query("subAgents")
      .withIndex("by_child", (q) => q.eq("childSessionKey", chainTaskKeyToAnchor))
      .filter((q) => q.eq(q.field("chatId"), chatId))
      .first();
    if (row === null) {
      await ctx.db.insert("subAgents", {
        chatId,
        userId: parent.userId,
        parentMessageId: parentId,
        anchorExact: true, // validated by the chain gates just above
        childSessionKey: chainTaskKeyToAnchor,
        kind: "task",
        taskName: taskDeliveryIdentity(announceRunId)?.toolName,
        status: "running",
        createdAt: now,
        updatedAt: now,
      });
    } else if (row.parentMessageId === undefined) {
      await ctx.db.patch(row._id, {
        parentMessageId: parentId,
        anchorExact: true, // validated by the chain gates just above
        updatedAt: now,
      });
    }
  }
  return { messageId: parentId, reopened: true };
}

// Append incremental text (message.delta). Writes the LIVE-TEXT ROW, not the
// `messages` doc — so the heavy loadChatView (which reads `messages`) does NOT
// re-run on every delta; only the cheap getStreamingText query does. `updatedAt`
// here is the streaming heartbeat. `messages.text` is written once at finalize.
// Live processing-phase of an in-flight turn (Tools-ON placeholder detail).
// Values are allowlisted here — the bridge is trusted but the wire is not the
// schema. Sets ONLY the phase (+updatedAt, which doubles as a watchdog
// heartbeat while the agent legitimately works in silence).
/**
 * How long the session-RESET fence stays armed.
 *
 * The fence compares a BRIDGE timestamp (`observedAt`) against a CONVEX one
 * (`sessionResetAt`), and the two clocks are not the same machine's. Left armed
 * forever, a bridge running behind would have every valid post-reset write
 * rejected until its drift caught up — the fresh session would sit with no meta
 * and no gauge (codex P2). In-flight writes of the old session land within
 * seconds, so the fence only has to cover that; past this window it disarms and
 * the deployment self-heals whatever its skew.
 */
const RESET_FENCE_WINDOW_MS = 2 * 60 * 1000;

/** True when `observedAt` describes the session a reset just replaced. */
function beforeSessionReset(
  observedAt: number | undefined,
  resetAt: number | undefined,
): boolean {
  if (observedAt === undefined || resetAt === undefined) return false;
  if (Date.now() - resetAt > RESET_FENCE_WINDOW_MS) return false; // disarmed
  // `<=`, not `<` (codex P2): the two timestamps come from different machines,
  // so a verdict of the OLD session observed in the SAME millisecond as the
  // reset is ambiguous — and admitting it leaves a false warning the meta
  // refreshes then preserve. A clock genuinely ahead still slips through; that
  // one self-heals on the next send, which finds the session fresh.
  return observedAt <= resetAt;
}

/** JSON with object keys sorted at every level: two metas built by different paths
 *  compare by CONTENT, not by insertion order. `JSON.stringify` semantics on purpose —
 *  a key holding `undefined` is absent, as it is once stored — which is why the signing
 *  canonical form (lib/signedAnnouncements.ts) is NOT reused here: it keeps such keys,
 *  and a signature must not move for a dedupe. */
function stableJson(value: unknown): string {
  return JSON.stringify(value, (_k, v) =>
    typeof v === "object" && v !== null && !Array.isArray(v)
      ? Object.fromEntries(Object.entries(v as Record<string, unknown>).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
      : v,
  );
}

/** Visible text ENDS a provider back-off, atomically with the write that carries it.
 *
 *  The bridge also emits a `generating` clear, but that is a SEPARATE best-effort POST
 *  that swallows its errors and is never retried — so a lost clear left "retrying 2/10"
 *  on screen for the whole generation, which is the very defect the phase was added to
 *  remove (raised in review). Clearing it here cannot be lost: it rides the same patch
 *  as the text.
 *
 *  Scoped to `retrying` on purpose. Text arriving during `compacting` or
 *  `awaiting_approval` says nothing about those, and clearing them here would make the
 *  label flicker on every delta. */
function clearsRetryPhase(row: { phase?: string }): {
  phase?: undefined;
  phaseRetry?: undefined;
} {
  return row.phase === "retrying" ? { phase: undefined, phaseRetry: undefined } : {};
}

/** The phase a live row keeps after a text write (see clearsRetryPhase). */
function phaseAfterText(row: { phase?: string }): string | undefined {
  return row.phase === "retrying" ? undefined : row.phase;
}

const TURN_PHASES = new Set([
  "processing_history",
  "compacting",
  "querying_gateway",
  "awaiting_subagents",
  // The gateway emitted its DEFERRED terminal (`lifecycle phase:"finishing"`):
  // the answer is complete and it is finishing its post-turn work. Before this
  // the turn simply went silent until the 240 s recv timeout (G-20).
  "post_processing",
  // A tool asked a human to authorise something (G-21): the turn is deliberately
  // waiting, and the person can now answer it (agentRequests).
  "awaiting_approval",
  // The agent asked the person a QUESTION (OpenClaw `ask_user`, Hermes `clarify`)
  // or for a credential, and is blocked until they answer or it expires.
  "awaiting_input",
  // The PROVIDER is rate-limiting and the gateway is backing off (OpenClaw
  // 2026.9.4 `ChatStatusEvent.retry`). Before this, each re-entered attempt
  // re-emitted the deferred terminal and the turn repeated "post-processing" —
  // a finishing label for a turn that had not reached the model yet.
  "retrying",
]);

/** Why a provider is being waited on during `retrying` — the gateway's vocabulary as the
 *  bridge forwards it (bridge/src/core/events.ts `TURN_RETRY_REASONS`: OpenClaw
 *  `ChatStatusEvent.retry.reason` minus `output_limit`). Re-checked here: this boundary
 *  stores only the words the label has a sentence for. */
const PHASE_RETRY_REASONS = ["rate_limit", "overloaded", "server_error", "timeout"] as const;
type PhaseRetryReason = (typeof PHASE_RETRY_REASONS)[number];

export const setPhase = internalMutation({
  args: {
    messageId: v.id("messages"),
    phase: v.string(),
    // Only meaningful with `retrying`; ignored for every other phase so a
    // stale counter can never outlive the back-off that produced it.
    retry: v.optional(v.object({ attempt: v.number(), maxAttempts: v.number() })),
    // Why the provider is waited on and until when (epoch ms, the GATEWAY's clock), beside
    // the counter rather than inside it: a bridge that knows them must still be able to
    // write to a backend whose `retry` validator predates them. Kept only with a sane
    // counter, and only when well formed.
    retryReason: v.optional(v.string()),
    retryAt: v.optional(v.number()),
    // A clear that may ONLY remove a back-off. `generating` is shared with Hermes'
    // resume signal and wipes whatever phase is stored, so a retry clear arriving
    // after some other producer published `awaiting_approval` erased THAT instead
    // (raised in review). With this flag the clear names what it may remove.
    onlyIfRetrying: v.optional(v.boolean()),
    // Generation guard (see appendDelta): a delayed phase write from a run
    // that no longer owns this message must not touch (nor heartbeat) the
    // reopened stream.
    expectedRunId: v.optional(v.union(v.string(), v.null())),
    ...boundArg,
  },
  handler: async (
    ctx,
    { messageId, phase, retry, retryReason, retryAt, onlyIfRetrying, expectedRunId, boundInstanceName },
  ) => {
    // "generating" is Hermes' RESUME signal (sub-agents settled, the model is
    // producing again) — it is not a phase but the END of one: CLEAR the stored
    // phase, else "awaiting_subagents" sticks on the chip after the children
    // return (it was silently dropped before, leaving the stale label).
    const clearing = phase === "generating";
    if (!clearing && !TURN_PHASES.has(phase)) return; // unknown: ignore, never throw
    const row = await streamingRow(ctx, messageId);
    // No live row (turn not open yet, or already finished): drop — the phase is
    // a live-only hint, never worth resurrecting a row the finalize GC'd.
    if (row === null) return;
    if (
      expectedRunId !== undefined &&
      row.generation !== undefined &&
      row.generation !== expectedRunId
    ) {
      return;
    }
    // ATOMIC cross-gateway barrier (row stamp — zero extra reads).
    await assertRowBound(ctx, row, boundInstanceName);
    // Heartbeat (updatedAt) ONLY for phases that prove REAL gateway activity.
    // querying_gateway is the bridge's own doubt about a silent turn — bumping
    // the watchdog there would let a bridge death during the recovery leave the
    // stream stuck ~12 extra minutes (codex P2).
    // The counter belongs to `retrying` alone, and is written on EVERY phase
    // change so it cannot outlive its back-off: a turn that retried twice and
    // then started producing must not still read "2/10". `undefined` clears it.
    //
    // The BOUNDS are re-checked here, not trusted from the bridge. `v.number()`
    // accepts any float, the ingest op only casts its JSON, and this mutation is the
    // last thing between a malformed frame and a label reading "2.5/11" (raised in
    // review). The contract is integers 1..10 on both fields, attempt <= maxAttempts.
    const sane =
      retry !== undefined &&
      Number.isInteger(retry.attempt) &&
      Number.isInteger(retry.maxAttempts) &&
      retry.attempt >= 1 &&
      retry.maxAttempts <= 10 &&
      retry.attempt <= retry.maxAttempts;
    const reason: PhaseRetryReason | undefined = PHASE_RETRY_REASONS.find((r) => r === retryReason);
    const phaseRetry =
      phase === "retrying" && sane
        ? {
            attempt: retry.attempt,
            maxAttempts: retry.maxAttempts,
            ...(reason !== undefined ? { reason } : {}),
            ...(retryAt !== undefined && Number.isFinite(retryAt) && retryAt >= 0 ? { retryAt } : {}),
          }
        : undefined;
    if (clearing && onlyIfRetrying === true && row.phase !== "retrying") {
      // A scoped clear whose target is gone: some other producer owns the phase now,
      // and this must not speak for them. Not an error — the back-off is over either
      // way, which is all this signal was ever asserting.
      return;
    }
    // Every phase change reaches the activity row (phase changes are rare), so the
    // live-turn difficulty reads a declared wait without reading this per-token row;
    // `at` moves only with the heartbeat, on the same rule as `updatedAt`.
    const now = Date.now();
    if (clearing) {
      // Resume signal: real gateway activity — clear the phase AND heartbeat.
      await ctx.db.patch(row._id, {
        phase: undefined,
        phaseRetry: undefined,
        updatedAt: now,
        activityStampedAt: now,
      });
      await writeLiveActivity(ctx, messageId, { at: now, phase: undefined });
    } else if (phase === "querying_gateway") {
      await ctx.db.patch(row._id, { phase, phaseRetry });
      await writeLiveActivity(ctx, messageId, { phase });
    } else {
      await ctx.db.patch(row._id, {
        phase,
        phaseRetry,
        updatedAt: now,
        activityStampedAt: now,
      });
      await writeLiveActivity(ctx, messageId, { at: now, phase });
    }
  },
});

/** Watchdog heartbeat driven by a REAL gateway frame (Hermes reasoning stream):
 *  refresh streamingText.updatedAt so a turn that is genuinely thinking for a
 *  long time — emitting reasoning frames but no reply text yet — is not orphaned
 *  by the 12-min stuck-stream watchdog. Safe by construction: only a LIVE
 *  gateway emits these frames, so a dead bridge (the case the watchdog guards)
 *  produces no heartbeat and still times out. No phase change — purely liveness. */
export const heartbeatStream = internalMutation({
  args: { messageId: v.id("messages"), ...boundArg },
  handler: async (ctx, { messageId, boundInstanceName }) => {
    const row = await streamingRow(ctx, messageId);
    if (row === null) return;
    // ATOMIC cross-gateway barrier (row stamp — zero extra reads).
    await assertRowBound(ctx, row, boundInstanceName);
    const now = Date.now();
    await ctx.db.patch(row._id, {
      updatedAt: now,
      ...(await stampLiveActivity(ctx, row, now, row.phase)),
    });
  },
});

export const appendDelta = internalMutation({
  args: {
    messageId: v.id("messages"),
    text: v.string(),
    ...recArgs,
    // Generation guard (see finalize): a late/retried delta from a run that
    // no longer owns this message drops silently.
    expectedRunId: v.optional(v.union(v.string(), v.null())),
    ...tailArg,
    ...boundArg,
  },
  handler: async (
    ctx,
    {
      messageId,
      text,
      recSessionId,
      bridgeRecvAt,
      bridgeSentAt,
      bridgeSkew,
      sizeBytes,
      expectedRunId,
      tail,
      boundInstanceName,
    },
  ) => {
    const now = Date.now(); // t2: Convex received
    // Only pay the recorder point-read when the bridge actually tagged this delta.
    const rec = recSessionId !== undefined ? await activeRecording(ctx) : null;
    const row = await streamingRow(ctx, messageId);
    // GENERATION guard on the hot path — via the live row (no extra read):
    // a write from a run that no longer owns this message (it was reopened by
    // an announce merge for a NEWER run) must drop, not corrupt the stream.
    if (
      expectedRunId !== undefined &&
      row !== null &&
      row.generation !== undefined &&
      row.generation !== expectedRunId
    ) {
      return;
    }
    // ATOMIC cross-gateway barrier (hot path): compare against the live row's
    // startAssistant-validated stamp — zero extra reads (legacy rows without a
    // stamp fall back to the chat check inside assertRowBound).
    if (row !== null) await assertRowBound(ctx, row, boundInstanceName);
    let streamRowId: Id<"streamingText">;
    let chatId: Id<"chats">;
    let seq: number;
    // The SSE chunk: usually an "append" of this delta, but the FIRST chunk for a row that
    // already carried text (a pre-split `liveText` prefix, or a stream active across the
    // deploy to chunkSeq) must "replace" with the FULL text so a fresh SSE client gets the
    // prefix, not just this delta (Codex review).
    let chunkKind: "append" | "replace";
    let chunkText: string;
    if (row === null) {
      // Defensive: startAssistant creates the row, but a delta arriving without
      // one (a race / a message MID-STREAM across the deploy to this version) still
      // streams — create it, deriving chatId from the message. PRESERVE any legacy
      // `liveText` prefix already streamed pre-deploy, else this delta would orphan
      // it and a no-text finalize would lose everything streamed before the deploy.
      const message = await ctx.db.get(messageId);
      if (message === null) throw new Error("appendDelta: message not found");
      // ATOMIC barrier on the defensive re-create path (durable message stamp).
      await assertMessageBound(ctx, message, boundInstanceName);
      // A late delta for an ALREADY-FINISHED turn (finalize/watchdog deleted the row
      // and set a terminal status) must NOT recreate a row: no finalize will run
      // again to delete it, so it would leak a phantom live row that getStreamingText
      // returns forever. Drop it — the turn is over (mirrors addPart's status guard).
      if (message.status !== "streaming") return;
      // Generation guard (fallback path — the message read is already paid).
      if (
        expectedRunId !== undefined &&
        (message.runId ?? null) !== expectedRunId
      ) {
        return;
      }
      seq = 1; // 1-based: a fresh SSE cursor of 0 reads from the first chunk (seq > 0)
      const prefix =
        message.liveText ??
        // Queue mode: the merge's parent reply is the bubble's lead, never in its live text.
        (tail !== true && message.announcePrefix !== undefined && message.announcePrefix !== ""
          ? message.announcePrefix + ANNOUNCE_SEP
          : "");
      const full = prefix + text;
      streamRowId = await ctx.db.insert("streamingText", {
        messageId,
        chatId: message.chatId,
        userId: message.userId,
        generation: message.runId ?? null,
        ...(boundInstanceName !== undefined
          ? { boundInstance: boundInstanceName }
          : {}),
        text: full,
        updatedAt: now,
        chunkSeq: 2,
        ...(tail === true ? { liveTail: true as const } : {}),
      });
      if (tail === true && message.liveTail !== true) await ctx.db.patch(messageId, { liveTail: true });
      chatId = message.chatId;
      chunkKind = prefix === "" ? "append" : "replace";
      chunkText = prefix === "" ? text : full;
    } else {
      let mode = await tailTransition(ctx, row, tail, utf8Bytes((row.pendingText ?? row.text) + text));
      // A wait whose two texts would pass one document's bound with this delta: shown now,
      // with the mark it waited with (lib/liveTail.ts MAX_WAIT_TEXTS_BYTES, codex 0.106.0
      // pass 4) — a text may show twice for a moment, never a write refused.
      if (mode.holds.pending !== undefined && utf8Bytes(mode.text) + utf8Bytes(mode.holds.pending + text) > MAX_WAIT_TEXTS_BYTES) {
        const bubble = await ctx.db.get(messageId);
        await ctx.db.patch(messageId, { liveRowsSeq: Math.max(bubble?.liveRowsSeq ?? 0, mode.holds.through ?? 0) });
        mode = { text: mode.holds.pending, holds: NO_HOLD, patch: { ...mode.patch, ...rowHoldPatch(NO_HOLD) }, queue: mode.queue };
      }
      if (mode.holds.pending !== undefined) {
        // E3 behind a hold (lib/liveTail.ts): the delta joins the newest held text — nothing
        // shown moves, so no SSE chunk either; the heartbeat still does.
        await ctx.db.patch(row._id, {
          pendingText: mode.holds.pending + text,
          updatedAt: now,
          ...clearsRetryPhase(row),
          ...(await stampLiveActivity(ctx, row, now, phaseAfterText(row))),
        });
        return;
      }
      seq = row.chunkSeq ?? 1;
      const full = mode.text + text;
      await ctx.db.patch(row._id, {
        text: full,
        updatedAt: now,
        chunkSeq: seq + 1,
        ...clearsRetryPhase(row),
        // Throttled last-activity stamp (live-turn difficulty, rule 3).
        ...(await stampLiveActivity(ctx, row, now, phaseAfterText(row))),
        ...mode.patch,
      });
      streamRowId = row._id;
      chatId = row.chatId;
      const firstWithPrefix = (row.chunkSeq === undefined && mode.text !== "") || mode.text !== row.text;
      chunkKind = firstWithPrefix ? "replace" : "append";
      chunkText = firstWithPrefix ? full : text;
    }
    // Recorder: mint the correlator FIRST (when recording) so the SSE chunk below can carry
    // it — the SSE leg then closes segment C at the displayed receipt (Phase 5). Still
    // stamps streamingText.recTimingId for the reactive leg, as before.
    let chunkRecTimingId: string | undefined;
    if (rec !== null && recSessionId === rec.sessionId) {
      // Session match: this delta belongs to the CURRENTLY active recording.
      chunkRecTimingId = await recordDelta(ctx, {
        sessionId: rec.sessionId,
        streamRowId,
        chatId,
        t0: bridgeRecvAt,
        t1: bridgeSentAt ?? now,
        t2: now,
        bridgeSkew,
        sizeBytes,
      });
    } else if (row !== null && row.recTimingId !== undefined) {
      // Not recording for THIS session anymore (stopped / auto-stopped / a late delta
      // from an old turn whose session is no longer active / an untagged delta): drop
      // the stale in-band markers so getStreamingText stops exposing an old sample.
      // Self-heals on the first such write; no cost in the steady OFF case (a normal
      // row has no recTimingId, so this branch never patches).
      await ctx.db.patch(streamRowId, {
        recTimingId: undefined,
        recCommittedAt: undefined,
      });
    }
    // SSE transport (Phase 1): one chunk per stream write. Carries recTimingId ONLY during
    // an active recording (Phase 5: closes segment C on the SSE leg).
    await ctx.db.insert("streamChunks", {
      messageId,
      chatId,
      seq,
      kind: chunkKind,
      text: chunkText,
      ...(chunkRecTimingId !== undefined
        ? { recTimingId: chunkRecTimingId }
        : {}),
    });
  },
});

// Replace the full streaming text (message.snapshot). Same live-text-row target.
export const setSnapshot = internalMutation({
  args: {
    messageId: v.id("messages"),
    text: v.string(),
    ...recArgs,
    // Generation guard (see appendDelta).
    expectedRunId: v.optional(v.union(v.string(), v.null())),
    // An AUTHORIZED shrink. A snapshot normally only ever grows: it is the
    // gateway's full view of the same reply. Two producers legitimately shorten
    // it, and only these two set this flag — the compaction reset (an empty
    // snapshot clearing an invalidated prefix) and an upstream
    // `ChatDeltaEventSchema.replace` refresh. Everything else that shrinks the
    // text is a REGRESSION (an out-of-order or stale snapshot) and is refused
    // here: this is the durable lock that makes the displayed reply insensitive
    // to any residual disorder upstream of Convex.
    replace: v.optional(v.boolean()),
    // DIAGNOSTIC ONLY (never part of the accept/refuse decision): which producer
    // path wrote this snapshot, and which wrote the text the bridge believes Convex
    // holds. A free string on the wire (a newer bridge may know more paths), reduced
    // to the closed vocabulary before it is stored or traced.
    snapshotSource: v.optional(v.string()),
    keptSource: v.optional(v.string()),
    // Queue mode (lib/liveTail.ts): every gateway `replace` comes as one, empty included,
    // with the repère the bridge read it with.
    ...tailArg,
    ...rowsArg,
    ...boundArg,
  },
  handler: async (
    ctx,
    {
      messageId,
      text: rawText,
      recSessionId,
      bridgeRecvAt,
      bridgeSentAt,
      bridgeSkew,
      sizeBytes,
      expectedRunId,
      replace,
      snapshotSource,
      keptSource,
      tail,
      rows,
      boundInstanceName,
    },
  ) => {
    const now = Date.now(); // t2: Convex received
    const rec = recSessionId !== undefined ? await activeRecording(ctx) : null;
    const row = await streamingRow(ctx, messageId);
    // A snapshot REPLACES the live text — on a reopened (announce-merged)
    // message that would wipe the parent's own reply from the live view, so
    // re-prefix it. One point-read per snapshot (never per delta).
    const message = await ctx.db.get(messageId);
    if (message === null) throw new Error("setSnapshot: message not found");
    // ATOMIC cross-gateway barrier: the row's stamp when present (zero extra
    // reads), else the message's chat (the point-read above is already paid).
    if (row !== null) await assertRowBound(ctx, row, boundInstanceName);
    else await assertMessageBound(ctx, message, boundInstanceName);
    // Generation guard (see appendDelta): a snapshot from a run that no
    // longer owns this message drops silently.
    if (
      expectedRunId !== undefined &&
      (message.runId ?? null) !== expectedRunId
    ) {
      return { applied: false as const };
    }
    // Queue mode: the merge's parent reply is the bubble's lead, shown before its rows —
    // never composed into its live text (lib/liveTail.ts `queueLeadOf`).
    let text =
      tail !== true && message.announcePrefix !== undefined && message.announcePrefix !== ""
        ? message.announcePrefix + ANNOUNCE_SEP + rawText
        : rawText;
    let streamRowId: Id<"streamingText">;
    let chatId: Id<"chats">;
    let seq: number;
    if (row === null) {
      // See appendDelta: never recreate a row for a finished turn (no finalize will
      // delete it again) — a late snapshot for a terminal message is dropped.
      if (message.status !== "streaming") return { applied: false as const };
      seq = 1; // 1-based: a fresh SSE cursor of 0 reads from the first chunk (seq > 0)
      streamRowId = await ctx.db.insert("streamingText", {
        messageId,
        chatId: message.chatId,
        userId: message.userId,
        generation: message.runId ?? null,
        ...(boundInstanceName !== undefined
          ? { boundInstance: boundInstanceName }
          : {}),
        text,
        updatedAt: now,
        chunkSeq: 2,
        ...(tail === true ? { liveTail: true as const } : {}),
      });
      if (tail === true && message.liveTail !== true) await ctx.db.patch(messageId, { liveTail: true });
      chatId = message.chatId;
    } else {
      const mode = await tailTransition(ctx, row, tail, utf8Bytes(text));
      // What this snapshot is compared with: the newest text — a hold's, when there is one.
      const base = mode.holds.pending ?? mode.text;
      // ANTI-REGRESSION (G-14): refuse a snapshot that would SHORTEN the text
      // already displayed, unless the shrink is declared. Without this, any
      // stale/out-of-order snapshot silently truncated a reply the user had
      // already read, and nothing recorded it.
      if (replace !== true && text.length < base.length) {
        const oldLen = base.length;
        const source = normalizeSnapshotSource(snapshotSource);
        const kept = normalizeSnapshotSource(keptSource);
        const { state, first } = nextRegressionState(row.snapshotRegression, {
          oldLen,
          newLen: text.length,
          source,
          kept,
          now,
        });
        // ONE trace per stream, at its FIRST refusal: a producer that keeps losing
        // to another refuses every frame (prod: 25 in 9 s), and the rest only
        // count on the row — summarized once where the row ends.
        if (first) {
          await traceStream(ctx, {
            phase: "snapshot_regression",
            chatId: row.chatId,
            runId: message.runId,
            messageId,
            streamStatus: "streaming",
            oldLen,
            newLen: text.length,
            ...(source !== undefined ? { snapshotSource: source } : {}),
            ...(kept !== undefined ? { keptSource: kept } : {}),
          });
        }
        // REMEMBER the refusal: this exact text usually comes back as the turn's
        // final, and finalize is where the kept reply is decided (codex P1).
        await ctx.db.patch(row._id, {
          // Read by a cumulative terminal only (finalize `finalRepeatsRefused`): a queue row
          // keeps no third text beside its two (codex 0.106.0 pass 7 — one document's bound).
          ...(mode.queue ? {} : { refusedText: text }),
          snapshotRegression: state,
          ...mode.patch,
          // Leaving the queue mode applies the hold even when this write is refused.
          ...(mode.text !== row.text ? { text: mode.text } : {}),
        });
        // The caller MUST know: the bridge mirrors `liveText` locally to send
        // suffix-only deltas, and a refused write it believed applied would
        // make the next suffix append onto text that never shrank (codex-class
        // divergence — same lesson as addPart's `accepted:false`).
        return { applied: false as const };
      }
      // Queue mode: E1 (paired with its due row), E2 (held), E3 (shown) — lib/liveTail.ts.
      // A bubble that streamed in the cumulative mode and enters the queue mode on a
      // `replace` that withdraws (the bridge resumed it: `chat.history`'s in-flight text is
      // the queue, src/gateway/chat-inflight-snapshot.ts:19-37 at v2026.10.33): every row
      // already stored is out of the stream — all shown, the queue after them.
      // …without a repère only: one says which rows to wait for (codex 0.106.0 pass 1).
      const resumed =
        mode.queue &&
        rows === undefined &&
        row.liveTail !== true &&
        mode.text !== "" &&
        replace === true &&
        !extendsShown(mode.text, text);
      const step: TailStep = resumed
        ? { text, holds: NO_HOLD, ...(await lastDue(ctx, message)) }
        : mode.queue
          ? await stepTail(ctx, message, mode.text, mode.holds, text, rows === undefined ? undefined : boundedMark(rows), replace === true)
          : { text, holds: NO_HOLD };
      if (step.holds.pending !== undefined) {
        // Held: nothing shown moves (no SSE chunk); the heartbeat still does.
        await ctx.db.patch(row._id, {
          ...rowHoldPatch(step.holds),
          ...(mode.text !== row.text ? { text: mode.text } : {}),
          updatedAt: now,
          ...clearsRetryPhase(row),
          ...(await stampLiveActivity(ctx, row, now, phaseAfterText(row))),
          ...mode.patch,
        });
        return { applied: true as const };
      }
      text = step.text;
      seq = row.chunkSeq ?? 1;
      await ctx.db.patch(row._id, {
        text,
        updatedAt: now,
        chunkSeq: seq + 1,
        ...clearsRetryPhase(row),
        ...(await stampLiveActivity(ctx, row, now, phaseAfterText(row))),
        ...mode.patch,
        ...(mode.holds.pending !== undefined ? rowHoldPatch(NO_HOLD) : {}),
      });
      // …and the mark with the text, in this transaction (E1).
      if (step.mark !== undefined) await ctx.db.patch(messageId, { liveRowsSeq: step.mark });
      streamRowId = row._id;
      chatId = row.chatId;
    }
    // Recorder: mint the correlator FIRST (when recording) so the snapshot chunk can carry
    // it — the SSE leg closes segment C at the displayed receipt (Phase 5).
    let chunkRecTimingId: string | undefined;
    if (rec !== null && recSessionId === rec.sessionId) {
      // Session match: this delta belongs to the CURRENTLY active recording.
      chunkRecTimingId = await recordDelta(ctx, {
        sessionId: rec.sessionId,
        streamRowId,
        chatId,
        t0: bridgeRecvAt,
        t1: bridgeSentAt ?? now,
        t2: now,
        bridgeSkew,
        sizeBytes,
      });
    } else if (row !== null && row.recTimingId !== undefined) {
      // Not recording for THIS session anymore (stopped / auto-stopped / a late delta
      // from an old turn whose session is no longer active / an untagged delta): drop
      // the stale in-band markers so getStreamingText stops exposing an old sample.
      // Self-heals on the first such write; no cost in the steady OFF case (a normal
      // row has no recTimingId, so this branch never patches).
      await ctx.db.patch(streamRowId, {
        recTimingId: undefined,
        recCommittedAt: undefined,
      });
    }
    // SSE transport (Phase 1): a snapshot is a "replace" chunk (the consumer resets its
    // accumulated text to it). Carries recTimingId ONLY during an active recording (Phase 5).
    await ctx.db.insert("streamChunks", {
      messageId,
      chatId,
      seq,
      kind: "replace",
      text,
      ...(chunkRecTimingId !== undefined
        ? { recTimingId: chunkRecTimingId }
        : {}),
    });
    return { applied: true as const };
  },
});

// Add a structured part (tool.status / media / file / reasoning). Order is
// assigned monotonically per message based on existing parts so rendering is
// stable. For media/file the bridge must have already stored the blob via
// `ctx.storage.store(blob)` (in an action) and pass the resulting `_storage`
// id inside `part`.
export const addPart = internalMutation({
  args: {
    messageId: v.id("messages"),
    part: messagePart,
    // Generation guard (see appendDelta): a part from a run that no longer
    // owns this message (an announce merge reopened it) drops silently —
    // it would otherwise pollute the merged result and its provenance.
    expectedRunId: v.optional(v.union(v.string(), v.null())),
    /** OPERATOR REPAIR only (mediaRepair.ts). Two guarantees the repair promises
     *  and that only THIS mutation can hold, because only here are they atomic:
     *   - the target is a SETTLED reply. The action checks it, but a delivery can
     *     reopen a message between that read and this write — and an announce
     *     reopen keeps the SAME runId, so the generation guard would not notice.
     *   - the same file is never attached twice. The action pre-reads the parts
     *     and the bridge keeps its own set, but two overlapping repairs can both
     *     pass those and land two copies (an operator retrying after a timeout
     *     while the first POST is still running is the realistic case).
     *  Off by default: the live delivery path has its own per-turn dedup and
     *  legitimately writes into a streaming message. */
    repair: v.optional(v.boolean()),
    ...boundArg,
  },
  handler: async (
    ctx,
    { messageId, part: rawPart, expectedRunId, repair, boundInstanceName },
  ) => {
    // A tool payload nested past Convex's document limit is kept as JSON text rather than
    // refused (convex/lib/partDepth.ts): the card must not be lost to its own depth.
    let part = boundPartDepth(rawPart);
    // The bridge uploads a media part's bytes BEFORE this call, so any path that
    // refuses the part must RECLAIM them or leave a billable, unreachable
    // storage object behind on every attempt.
    //
    // NEVER A BLOB SOMETHING ELSE STILL POINTS AT. `chatFork` copies a file/media
    // part storageId AND ALL, so one object is legitimately shared by a message
    // and its fork — and this op is network input: a caller naming a storageId it
    // does not own would otherwise destroy the attachment of every message that
    // references it. Every reclaim in this mutation goes through
    // lib/blobSweep.reclaimUnheldBlob, where ANY holder counts — a fork's file
    // row, a documentary attachment, a rendition, a chart logo, a user's
    // not-yet-sent upload — not only `files`.
    const reclaim = async () => {
      if (part.kind !== "media" && part.kind !== "file") return;
      await reclaimUnheldBlob(ctx, part.storageId);
    };
    const message = await ctx.db.get(messageId);
    if (message === null) {
      // A message DELETED while the transfer ran — a real window, up to the
      // repair's whole 420 s budget, and the bytes are already uploaded. Nothing
      // can ever carry this part now, so they are unreachable by construction.
      //
      // RECLAIM AND RETURN, never reclaim and throw: a mutation is a
      // transaction, so a throw rolls the delete back and the object survives
      // anyway. That is why every other refusal here RETURNS — the deletes below
      // only commit because their branches do.
      if (repair === true) {
        await reclaim();
        return { accepted: false as const, reason: "message_missing" as const };
      }
      throw new Error("addPart: message not found");
    }
    // ATOMIC cross-gateway barrier: the message's DURABLE owner stamp (it
    // survives finalize — the chat check alone would reopen terminal messages
    // to any routed instance).
    //
    // IT THROWS, AND IT MUST. On the repair path that means a blob the bridge
    // already uploaded is orphaned — a transaction cannot both delete the object
    // and refuse the write, and `mediaRepair.resolveTarget` pre-flights this very
    // check to keep the window down to a revocation racing the transfer. The
    // ANSWER IS NOT to return a refusal here like the branches below: a bridge
    // authenticated for another instance would then learn the message's state
    // from the difference between a 403 and a 200 (codex P1, pass 7). A rare
    // orphan object is the cheaper of the two.
    await assertMessageBound(ctx, message, boundInstanceName);
    if (repair === true) {
      // REPORTED, not silent: the caller reports the file as not delivered and
      // the operator sees why in the trace, instead of a repair that claims
      // success while nothing landed.
      if (message.status === "streaming") {
        await reclaim();
        return { accepted: false as const, reason: "turn_reopened" as const };
      }
      // A reopen that STARTED AND FINISHED during the transfer is deliberately
      // NOT refused (raised in review). The target is the same bubble, no reopen
      // path deletes its parts, and the operator asked for the file on THAT
      // reply — so attaching is the outcome they want. Refusing on any change
      // since the read (an `updatedAt` compare is the only available signal, and
      // it moves for benign patches) would trade a correct attach for a repair
      // that silently does not happen, plus an orphan blob.
      // DEDUP BY FILENAME IS THE REPAIR'S RULE, AND ONLY THE REPAIR'S. Extending
      // it to the live path was tried and is WRONG: a delegated turn legitimately
      // delivers two DIFFERENT documents under one generated name, and the live
      // path must keep the second (`announceMerge.test.ts`, "outside the replay
      // window, a late same-named DIFFERENT file is kept"). The live path's own
      // rule is the run-keyed replay window further down — narrower on purpose.
      // Here the operator NAMES a file they say is missing, so a same name on
      // this bubble is the thing they asked for and never a second document.
      if (part.kind === "media") {
        const existing = await ctx.db
          .query("messageParts")
          .withIndex("by_message", (q) => q.eq("messageId", messageId))
          .collect();
        const filename = part.filename;
        // BOTH blob-carrying kinds (see `isFilePart`): the bubble may already
        // carry this name as a `file` part — this op takes the whole part union,
        // and `chatFork` copies both kinds. Matching only `media` let the same
        // document land twice and render twice.
        // A part whose blob is GONE is not an attachment: the renderer drops a
        // part without a resolved URL, so treating it as present would make this
        // repair a silent no-op on exactly the bubble it was called to fix. The
        // dangling row is left where it is — removing it is a different
        // operation, and the reader never sees it.
        let already = false;
        let attachedStorageId: Id<"_storage"> | undefined;
        for (const row of existing) {
          if (!isFilePart(row.part) || row.part.filename !== filename) continue;
          if ((await ctx.storage.getUrl(row.part.storageId)) === null) continue;
          already = true;
          attachedStorageId = row.part.storageId;
          break;
        }
        // Already on the bubble: return like any accepted part (this mutation
        // says nothing on success), because the desired state HOLDS. Reporting a
        // failure would send the operator chasing a file that is right there.
        // The bytes THIS attempt uploaded are a duplicate — reclaim them.
        //
        // UNLESS AN EXISTING PART POINTS AT THE VERY SAME OBJECT. Deleting it
        // then would leave the attached part — and its `files` row — referencing
        // a blob that no longer exists: the reader sees the file listed and gets
        // nothing. The replay dedup below states the same rule for the same
        // reason; this branch simply has to obey it too. No current caller
        // replays one storageId (`addMediaPart` is not in the writer's
        // IDEMPOTENT_OPS, and each attempt uploads afresh), so the guard is on
        // the SHAPE this op accepts rather than on a sequence in production.
        if (already) {
          // `reclaim` itself refuses to delete a blob anything still references,
          // so an exact replay keeps the attached object. ONE reader of that rule.
          await reclaim();
          // The desired state HOLDS — including for the verdict: this is the
          // moment an operator repair establishes that the file is there, and a
          // contentless-delivery card still standing over it (a probe that ran
          // while storage was down) is a lie this path can end.
          if (attachedStorageId !== undefined) {
            await reconcileContentlessDelivery(
              ctx,
              message,
              messageId,
              attachedStorageId,
            );
          }
          return;
        }
      }
    }
    // A SEGMENT belongs to an assistant turn, and to nothing else. This op is generic —
    // the bridge posts any part shape through it — so a mis-correlated `messageId` could
    // otherwise attach assistant prose to a USER message, where it renders inside the
    // user's own bubble as if they had written it (raised in review). Dropped rather than
    // thrown: a badly addressed part must not fail the ingest, only fail to land.
    // NETWORK INPUT, at the point of writing. The ingest route screens the stamp
    // ARGUMENT of `clearPlan`/`advancePlan` (bridge_ingest.ts), but the plans the
    // bridge posts normally arrive INSIDE `part`, which it forwards verbatim —
    // so the check for those lives here. A divergent bridge could send a zero,
    // negative or non-finite stamp, which would order that plan behind every
    // real one and hide a checklist that had just arrived. Dropped rather than
    // rejected — the plan is still true, only its ordering claim is not.
    if (
      part.kind === "plan" &&
      part.stamp !== undefined &&
      usablePlanStamp(part.stamp, Date.now()) === undefined
    ) {
      const { stamp: _dropped, ...rest } = part;
      part = rest;
    }
    if (part.kind === "reasoning" && message.role !== "assistant") {
      console.log(
        `[stream] addPart dropped: reasoning part addressed to a ${message.role} message`,
      );
      return;
    }
    // THE MODEL'S REASONING (0.103.0) is stored only for a conversation that shows it — its
    // own choice, else what the agent that answered inherits (lib/reasoningDisplay.ts).
    // Dropped otherwise, saying nothing of its content (its length at most).
    if (part.kind === "reasoning" && part.nature === "thinking") {
      const chat = await ctx.db.get(message.chatId);
      if (chat === null || !(await showsReasoning(ctx, chat, await producingAgentOf(ctx, chat, message)))) {
        console.log(`[stream] addPart: reasoning not kept (conversation hides it), ${part.text.length} chars`);
        return;
      }
    }
    // An inline widget is something the AGENT showed: it may only sit on an assistant
    // message (the reader's fetch authorization reads assistant parts only), and its
    // view id must follow the gateway's managed-document grammar — never a string
    // that could be forwarded as an arbitrary document id.
    // Every widget answer is REPORTED (`accepted`), like a media part's: the bridge
    // counts only a widget that landed when it decides a turn that showed nothing
    // else is still a reply (turn-sink.ts, the empty-response guard).
    let registerView: { instanceName: string; chatId: Id<"chats"> } | null = null;
    if (part.kind === "widget") {
      if (message.role !== "assistant" || !WIDGET_VIEW_ID_RE.test(part.viewId)) {
        console.log(
          `[stream] addPart dropped: widget part refused (role=${message.role})`,
        );
        return { accepted: false as const, reason: "widget_refused" as const };
      }
      const widgetChat = await ctx.db.get(message.chatId);
      const widgetInstance =
        widgetChat === null ? null : await widgetInstanceFor(ctx, message, widgetChat);
      // Widgets OFF for this conversation now (a switch flipped while a voice call kept
      // the old socket open): nothing is stored, so nothing is shown or fetched.
      if (
        widgetChat === null ||
        widgetInstance === null ||
        !conversationWantsWidgets(widgetInstance, widgetChat)
      ) {
        console.log("[stream] addPart dropped: widgets are off for this conversation");
        return { accepted: false as const, reason: "widgets_off" as const };
      }
      // OWNERSHIP (convex/widgets.ts): only the conversation's own `show_widget` result
      // registers a view to it, and only if no other conversation did first. Any other
      // carrier is stored only for a view already registered here.
      const reg = await viewRegisteredTo(ctx, widgetInstance.name, part.viewId, widgetChat._id);
      // The registration itself is written with the part, AFTER the generation guard
      // below: a stale run's result must not claim a view for the conversation.
      if (part.origin === "tool" && !reg.anyone) {
        registerView = { instanceName: widgetInstance.name, chatId: widgetChat._id };
      } else if (!reg.mine) {
        console.log(
          `[stream] addPart dropped: widget view not registered to this conversation (origin=${part.origin ?? "none"})`,
        );
        return { accepted: false as const, reason: "widget_not_registered" as const };
      }
      const { origin: _origin, ...descriptor } = part;
      part = {
        ...descriptor,
        ...(part.title !== undefined ? { title: part.title.slice(0, WIDGET_TITLE_MAX_CHARS) } : {}),
        ...(part.preferredHeight !== undefined
          ? {
              preferredHeight: Number.isFinite(part.preferredHeight)
                ? Math.min(Math.max(Math.trunc(part.preferredHeight), 160), 1200)
                : undefined,
            }
          : {}),
      };
    }
    // A MERGED GENERATION ANCHORS IN ITS OWN COORDINATES. The sink stamps a tool's
    // `textOffset` against the text IT has streamed (turn-sink.ts
    // `visibleLineStart`), which for a reopened bubble starts at zero — while the
    // stored text starts with the parked prefix and its separator, exactly as
    // appendDelta/setSnapshot compose it. Unshifted, a continuation's tool card
    // would be cut into the PREVIOUS generation's prose. Only a requester-settle
    // continuation reaches here with an offset (the sink never anchors the other
    // delivery families); the rebase is written for any reopened generation so a
    // future one cannot re-open the defect. Applied while streaming only: the
    // prefix is consumed at finalize, and a late start part has nothing to rebase
    // against (the client clamps it).
    if (
      (part.kind === "tool" || part.kind === "reasoning") &&
      part.textOffset !== undefined &&
      message.status === "streaming" &&
      message.announcePrefix !== undefined &&
      message.announcePrefix !== ""
    ) {
      part = {
        ...part,
        textOffset:
          part.textOffset + message.announcePrefix.length + ANNOUNCE_SEP.length,
      };
    }
    if (
      expectedRunId !== undefined &&
      (message.runId ?? null) !== expectedRunId
    ) {
      // The bridge uploaded a media part's bytes BEFORE this call — reclaim
      // the blob or every stale-generation retransmit leaks a billable,
      // unreachable storage object (mirrors the dedup path below). Never a blob
      // anything else holds: the id is network input.
      if (part.kind === "media" || part.kind === "file") {
        await reclaimUnheldBlob(ctx, part.storageId);
      }
      // REPORTED, not silent (codex P2): the bridge's `addMedia` returns a boolean
      // that means "an attachment landed", and it uses it to claim the filename as
      // hosted and to emit a `stored` trace. A drop that reads as success makes the
      // dedup set and the diagnostics both wrong.
      return { accepted: false as const, reason: "stale_generation" as const };
    }
    // Heartbeat: a turn streaming ONLY tool/media/reasoning parts (no text deltas)
    // must still refresh its live-text row, else the watchdog (which keys off that
    // row's updatedAt) would reap an actively-working turn as stuck. Bump if present;
    // create (preserving any legacy liveText) for a pre-deploy/race message with no
    // row yet. Does NOT touch the message doc — loadChatView re-runs on the part
    // INSERT below (the parts changed) regardless, so no extra per-text-delta churn.
    if (message.status === "streaming") {
      const liveRow = await streamingRow(ctx, messageId);
      // Row stamp is stricter than chat membership (per-TURN owner) — an
      // instance routed in the chat but not owning THIS stream must not
      // inject parts into it (codex P1).
      if (liveRow !== null) {
        await assertRowBound(ctx, liveRow, boundInstanceName);
        await ctx.db.patch(liveRow._id, { updatedAt: Date.now() });
      } else {
        await ctx.db.insert("streamingText", {
          messageId,
          chatId: message.chatId,
          userId: message.userId,
          generation: message.runId ?? null,
          ...(boundInstanceName !== undefined
            ? { boundInstance: boundInstanceName }
            : {}),
          text: message.liveText ?? "",
          updatedAt: Date.now(),
        });
      }
    }
    const existing = await ctx.db
      .query("messageParts")
      .withIndex("by_message", (q) => q.eq("messageId", messageId))
      .collect();
    // THE MESSAGE'S REASONING BUDGET (codex pass 1 on 0.103.0): what its other reasoning
    // parts hold counts; the part this one updates (same key, same nature) does not. Past
    // it, only the first part is kept, and the part says so.
    if (part.kind === "reasoning" && part.nature === "thinking") {
      const key = part.itemKey;
      const held = existing.reduce(
        (sum, e) =>
          e.part.kind === "reasoning" && e.part.nature === "thinking" && (key === undefined || e.part.itemKey !== key)
            ? sum + utf8Bytes(e.part.text)
            : sum,
        0,
      );
      const { textCapped: _claimed, ...claimed } = part;
      const cut = capReasoningText(part.text, MESSAGE_THINKING_BYTES - held);
      part = cut.capped ? { ...claimed, text: cut.text, textCapped: true } : claimed;
      if (cut.capped) console.log(`[stream] addPart: reasoning cut to the message budget (${cut.text.length} chars kept)`);
    }
    // TERMINAL-message idempotence: a replayed announce run (bridge restarted,
    // its in-memory dedupe lost) re-delivers the same tool/media parts to the
    // settled parent. A LATE part on a terminal message is legitimate (tool
    // results landing after the final) — but an exact duplicate of a part the
    // message already carries is a replay: drop it, or every rebroadcast would
    // stack visible duplicates (and re-mint files rows for media).
    const replayArmed =
      deliveryPartStamp(message.runId) !== undefined &&
      message.announceReplayArmed !== undefined &&
      message.announceReplayArmed > Date.now();
    if (replayArmed) {
      // Replay dedup — ONLY inside an ARMED window (rebroadcast/error-resume,
      // the identifiable replay scenarios) and ONLY against parts born in the
      // SAME announce run (provenance stamp below): the parent reply's own
      // same-named attachment must survive a replay. Media/file parts key on
      // filename+mimeType (a replay re-uploads the bytes, so the storageId
      // always differs); everything else on exact content. OUTSIDE a window
      // no message ever dedupes — late parts on ordinary terminal messages
      // (even identical ones) keep landing, the historic contract.
      const replayRun = message.announceReplayRun ?? message.runId;
      // …or born in another run of the SAME settled batch: a `:retry-N` wake that
      // resumes a failed attempt is that attempt's delivery made again, and meets
      // what it already attached under the same rule a rebroadcast does (codex
      // pass 12) — else a re-sent file lands twice, in the bubble and the files list.
      const sameRun = existing.filter((e) =>
        sameDeliveryGeneration(e.announceRun, replayRun),
      );
      const replayKey = (pt: typeof part): string => {
        if (pt.kind === "media" || pt.kind === "file") {
          return JSON.stringify({
            kind: pt.kind,
            filename: pt.filename,
            mimeType: pt.mimeType,
          });
        }
        if (pt.kind === "plan") {
          // `stamp` is ORDERING metadata, not content: a rebroadcast re-arrives
          // with a fresh receive stamp, so keying on it would defeat the dedup
          // and re-insert a plan a later run had already cleared — resurrecting
          // the checklist (codex).
          //
          // WHAT THIS COSTS, stated because it is a choice: inside an armed
          // window, a run that genuinely re-publishes a plan IDENTICAL to one it
          // already sent is indistinguishable from a rebroadcast of it — nothing
          // in the data separates them — so that update is swallowed and, if a
          // clear landed in between, the checklist stays hidden until the next
          // DIFFERENT update. That is the pre-existing contract of this window
          // (content dedup), and the lesser harm: keying on the stamp instead
          // brings back a checklist the user was shown to be done with.
          return JSON.stringify({
            kind: pt.kind,
            steps: pt.steps,
            explanation: pt.explanation,
            estimated: pt.estimated,
          });
        }
        return JSON.stringify(pt);
      };
      const incoming = replayKey(part);
      const twins = sameRun.filter((e) => replayKey(e.part) === incoming);
      // A media/file twin whose BLOB IS GONE is not a copy the reader can open:
      // the rebroadcast is the repair, and dropping its fresh upload against a
      // dead row would leave the bubble as empty as it already was (the
      // filename+mimeType key cannot see this — the storageId always differs).
      let twinIsUsable = twins.length > 0;
      let usableTwinStorageId: Id<"_storage"> | undefined;
      if (twinIsUsable && (part.kind === "media" || part.kind === "file")) {
        twinIsUsable = false;
        for (const e of twins) {
          if (e.part.kind !== "media" && e.part.kind !== "file") continue;
          // A storage failure keeps the historic behaviour (dedupe): inventing a
          // "dead twin" here would re-attach the file on every rebroadcast.
          if (await blobStillResolves(ctx, e.part.storageId, true)) {
            usableTwinStorageId = e.part.storageId;
            twinIsUsable = true;
            break;
          }
        }
      }
      if (!twinIsUsable && twins.length > 0) {
        // REPAIR, not accumulation: the dead rows stay invisible in the bubble
        // (the client drops a part with no url) but `files.listMine` would list
        // each one forever as an "unavailable" download beside the good copy.
        // The part and its paired `files` row go together — the invariant.
        for (const dead of twins) {
          if (dead.part.kind === "media" || dead.part.kind === "file") {
            await deleteFileRowsForStorage(ctx, messageId, dead.part.storageId);
          }
          await ctx.db.delete(dead._id);
        }
      }
      if (twinIsUsable) {
        // The bridge already uploaded the replayed bytes — reclaim the blob,
        // or every rebroadcast leaks an orphaned (billable) storage object.
        if (
          (part.kind === "media" || part.kind === "file") &&
          !sameRun.some(
            (e) =>
              (e.part.kind === "media" || e.part.kind === "file") &&
              e.part.storageId === part.storageId,
          )
        ) {
          await reclaimUnheldBlob(ctx, part.storageId);
        }
        // NOTHING VISIBLE CHANGED — and that is exactly when the verdict can
        // still be a lie: the finalize's probe is inconclusive when storage
        // cannot answer, so a bubble can be carrying a file the reader opens
        // while the error card stands. The replay that deduped against THAT file
        // is the moment we can see it resolves, so take the card back here too.
        if (usableTwinStorageId !== undefined) {
          await reconcileContentlessDelivery(
            ctx,
            message,
            messageId,
            usableTwinStorageId,
          );
        }
        return;
      }
    }
    const announceRun = replayArmed
      ? (message.announceReplayRun ?? message.runId)
      : deliveryPartStamp(message.runId);
    // TOOL-PART UPSERT: a start and its completed/error share the provider's
    // toolCallId — patch the existing row (fusing phase/input/output) instead
    // of stacking a second card. The ORIGINAL textOffset is preserved: the
    // start's position anchors the card in the narrative flow; the completed
    // (arriving after more text streamed) must not move it. Provenance-scoped
    // (same announceRun stamp) so an announce replay can never fuse into a
    // prior generation's part. Parts without a toolCallId (legacy bridges,
    // the `message` pseudo-tool) keep the append-only path.
    if (part.kind === "tool" && part.toolCallId !== undefined) {
      const row = existing.find(
        (e) =>
          e.part.kind === "tool" &&
          e.part.toolCallId === part.toolCallId &&
          (e.announceRun ?? null) === (announceRun ?? null),
      );
      if (row !== undefined && row.part.kind === "tool") {
        await ctx.db.patch(row._id, {
          part: {
            ...row.part,
            ...part,
            textOffset: row.part.textOffset ?? part.textOffset,
          },
        });
        await ctx.db.patch(messageId, { updatedAt: Date.now() });
        return;
      }
    }
    // WORK-NOTE UPSERT (0.103.0): a live note is keyed by its preamble item (`itemKey`) —
    // a repeated `end` frame or a retried post updates it in place, never stacks a second
    // one. Its first position is kept, like a tool card's.
    if (part.kind === "reasoning" && part.itemKey !== undefined) {
      const row = existing.find(
        (e) =>
          e.part.kind === "reasoning" &&
          e.part.itemKey === part.itemKey &&
          (e.announceRun ?? null) === (announceRun ?? null),
      );
      if (row !== undefined && row.part.kind === "reasoning") {
        if (row.part.text !== part.text) {
          // Whether it is cut is the NEW text's fact, never the old one's.
          const { textCapped: _previous, ...kept } = row.part;
          await ctx.db.patch(row._id, {
            part: { ...kept, ...part, textOffset: row.part.textOffset ?? part.textOffset },
          });
          await ctx.db.patch(messageId, { updatedAt: Date.now() });
        }
        return;
      }
    }
    // COMPACTION-PART UPSERT (same shape as the tool upsert above): a turn
    // carries at most ONE compaction marker by design, but its phase is only
    // FINAL at the gateway's `end` verdict — the explicit-compaction flow
    // announces `midturn` when it starts and only then learns whether the
    // gateway actually compacted (`completed:false` = it did not). Patch in
    // place so the verdict REPLACES the announcement; appending would stack a
    // second, contradictory notice on the same turn. Provenance-scoped like
    // tools. No effect on the historic flow: the bridge writes a single
    // compaction part per turn, so this path only ever fires for the verdict.
    if (part.kind === "compaction") {
      const row = existing.find(
        (e) =>
          e.part.kind === "compaction" &&
          (e.announceRun ?? null) === (announceRun ?? null),
      );
      if (row !== undefined) {
        await ctx.db.patch(row._id, { part, storageId: partStorageField(part).storageId });
        await ctx.db.patch(messageId, { updatedAt: Date.now() });
        return;
      }
    }
    // One widget part per view per message: a re-emission (a replayed frame, a bridge
    // retry) is the same widget, never a second frame of it.
    if (
      part.kind === "widget" &&
      existing.some((e) => e.part.kind === "widget" && e.part.viewId === (part as { viewId: string }).viewId)
    ) {
      // The widget IS on the message: the desired state holds.
      return { accepted: true as const, reason: "duplicate" as const };
    }
    if (registerView !== null && part.kind === "widget") {
      await ctx.db.insert("widgetViews", {
        instanceName: registerView.instanceName,
        viewId: part.viewId,
        chatId: registerView.chatId,
        messageId,
        source: "gateway",
        createdAt: Date.now(),
      });
    }
    // MAX+1, not `existing.length`: a dead-twin replacement (above) deletes rows
    // from `existing`, and a length-derived order would then collide with a row
    // that is still there — loadChatView orders the bubble on this number alone,
    // and a tool part without a provider id takes its identity from its position
    // (src/chat/convertMessage.ts). Gaps are harmless; duplicates are not.
    const order = existing.reduce((m, e) => Math.max(m, e.order + 1), 0);
    await ctx.db.insert("messageParts", {
      messageId,
      order,
      part,
      ...partStorageField(part),
      ...partWidgetField(part),
      ...(announceRun !== undefined ? { announceRun } : {}),
    });
    // Paired files-row write (invariant): a file/media part gets an owner-scoped
    // `files` row. addPart is append-only (no per-flush re-insert), so this never
    // duplicates. Direction from the message role; instanceName = the chat's
    // bound bridge snapshot.
    if (isFilePart(part)) {
      const chat = await ctx.db.get(message.chatId);
      await recordFileForPart(ctx, {
        messageId,
        chatId: message.chatId,
        userId: message.userId,
        direction: message.role === "user" ? "inbound" : "outbound",
        instanceName: chat?.instanceName,
        part,
        createdAt: Date.now(),
      });
    }
    if (isFilePart(part)) {
      await reconcileContentlessDelivery(ctx, message, messageId, part.storageId);
    }
    await ctx.db.patch(messageId, { updatedAt: Date.now() });
    if (part.kind === "widget") return { accepted: true as const };
  },
});

/**
 * Take back a contentless-delivery verdict that a LATER observation disproved.
 *
 * The verdict is taken at the final, from what the message carried then; an
 * operator repair may establish afterwards that the bubble does hold a file the
 * reader can open — including when the repair attaches nothing because the file
 * was already there. Idempotent, and a no-op on every message this platform did
 * not stamp.
 */
export const reconcileDeliveryVerdict = internalMutation({
  args: { messageId: v.string() },
  handler: async (ctx, { messageId }) => {
    const id = ctx.db.normalizeId("messages", messageId);
    if (id === null) return;
    const message = await ctx.db.get(id);
    if (message === null || message.errorCode !== DELIVERED_NOTHING_CODE) return;
    // WHOLE bubble, not the finalize probe's window: that cap exists because a
    // truncated read must not NAME a failure, and this path can only take one
    // back. A file sitting behind 64 tool cards is exactly the bubble an operator
    // is repairing, and stopping short would leave the lie standing. Same read
    // the sibling paths already do on this table (addPart, advancePlanPart).
    const parts = await ctx.db
      .query("messageParts")
      .withIndex("by_message", (q) => q.eq("messageId", id))
      .collect();
    for (const row of parts) {
      if (row.part.kind !== "file" && row.part.kind !== "media") continue;
      await reconcileContentlessDelivery(ctx, message, id, row.part.storageId);
      // `reconcileContentlessDelivery` re-reads nothing: one resolving part is
      // the whole question, and it checks that part itself.
      const fresh = await ctx.db.get(id);
      if (fresh?.errorCode !== DELIVERED_NOTHING_CODE) return;
    }
  },
});

// Advance the message's CURRENT plan part (the one the reader shows — greatest
// stamp, lib/planOrder.ts; NOT the last row) from item-derived update_plan calls.
// DELIVERY runs (sub-agent announce / task delivery) carry no tool frames —
// an update_plan there surfaces as a bare item whose meta only names the
// plan's FIRST step (gateway progress-line builder, verified in the 2026.7.1
// dist), so the actual step content never reaches the wire. The bridge
// forwards "the plan moved N times this turn" + whether the turn left the
// pipeline idle; this mutation advances the last known plan accordingly and
// stamps the new part `estimated` (the UI labels the inferred progression).
export const advancePlanPart = internalMutation({
  args: {
    messageId: v.id("messages"),
    // update_plan calls observed on the delivery turn (one step each).
    count: v.number(),
    // TRUE when the turn spawned no further child: if NO child of the chat is
    // still running, the pipeline settled — the final update_plan call is the
    // model closing its plan, so mark every step completed.
    settleIfIdle: v.optional(v.boolean()),
    // Generation guard (see addPart): a stale run must not advance a plan on
    // a message another run has since re-owned.
    expectedRunId: v.optional(v.union(v.string(), v.null())),
    // When the sink decided this advance (its own clock). Carried onto the
    // part so a clear replayed afterwards, with an OLDER stamp, cannot hide
    // it (src/chat/planView.ts `resolveCurrentPlan`).
    stamp: v.optional(v.number()),
    ...boundArg,
  },
  handler: async (
    ctx,
    {
      messageId,
      count,
      settleIfIdle,
      expectedRunId,
      stamp,
      boundInstanceName,
    },
  ) => {
    if (count <= 0) return;
    const message = await ctx.db.get(messageId);
    if (message === null) return;
    // ATOMIC cross-gateway barrier (durable message stamp — see addPart).
    await assertMessageBound(ctx, message, boundInstanceName);
    if (
      expectedRunId !== undefined &&
      (message.runId ?? null) !== expectedRunId &&
      // Back-to-back deliveries: the NEXT announce can reopen the bubble
      // (rotating runId) before THIS turn's advance lands. An advance from a
      // run that MERGED into this very message belongs to the same pipeline
      // and is still true — only a run foreign to the bubble stays rejected.
      !(
        typeof expectedRunId === "string" &&
        (message.mergedAnnounceRuns ?? []).includes(expectedRunId)
      )
    ) {
      return;
    }
    const existing = await ctx.db
      .query("messageParts")
      .withIndex("by_message", (q) => q.eq("messageId", messageId))
      .collect();
    const planRows = existing
      .filter((e) => e.part.kind === "plan")
      .sort((a, b) => a.order - b.order);
    // Replay dedup (same policy as addPart's armed window): a rebroadcast
    // announce re-delivers its frames after a bridge restart — the estimated
    // advance for THAT run already landed, re-applying it would skip an
    // extra step per rebroadcast (codex P2).
    const replayArmed =
      message.announceReplayArmed !== undefined &&
      message.announceReplayArmed > Date.now();
    if (replayArmed) {
      const replayRun = message.announceReplayRun ?? message.runId;
      if (
        planRows.some(
          (e) =>
            e.announceRun === replayRun &&
            e.part.kind === "plan" &&
            e.part.estimated === true,
        )
      ) {
        return;
      }
    }
    // The plan to advance is the one the READER is showing, which is not
    // necessarily the last row: a retried clear lands after the plan it was
    // caused before, and taking the last row would advance that TOMBSTONE —
    // whose empty step list then compares equal, so the visible plan would
    // silently stop progressing (codex). One rule, shared: lib/planOrder.ts.
    const lastPlan =
      planRows[
        currentPlanIndex(
          planRows.map((e) => (e.part.kind === "plan" ? e.part : {})),
        )
      ];
    if (lastPlan === undefined || lastPlan.part.kind !== "plan") return;
    const prevSteps = lastPlan.part.steps;
    const steps = prevSteps.map((st) => ({ ...st }));
    let settled = false;
    if (settleIfIdle === true) {
      // DIRECT existence probe on (chatId, running): a bounded newest-window
      // could miss an old still-running child behind 64 later terminal rows
      // and settle a live pipeline's plan (codex P2).
      const running = await ctx.db
        .query("subAgents")
        .withIndex("by_chat_status", (q) =>
          q.eq("chatId", message.chatId).eq("status", "running"),
        )
        .first();
      if (running === null) {
        for (const st of steps) st.status = "completed";
        settled = true;
      }
    }
    if (!settled) {
      const bounded = Math.min(count, steps.length);
      for (let n = 0; n < bounded; n++) {
        const cur = steps.findIndex((st) => st.status === "in_progress");
        if (cur >= 0) {
          const step = steps[cur];
          if (step !== undefined) step.status = "completed";
          const next = steps.findIndex(
            (st, i) => i > cur && st.status !== "completed",
          );
          const nextStep = next >= 0 ? steps[next] : undefined;
          if (nextStep !== undefined) nextStep.status = "in_progress";
        } else {
          // Nothing in flight: promote the first pending step instead.
          const first = steps.find((st) => st.status === "pending");
          if (first === undefined) break;
          first.status = "in_progress";
        }
      }
    }
    if (steps.every((st, i) => st.status === prevSteps[i]?.status)) {
      return;
    }
    const announceRun = deliveryPartStamp(message.runId);
    await ctx.db.insert("messageParts", {
      messageId,
      order: existing.length,
      part: {
        kind: "plan",
        steps,
        estimated: true,
        ...(stamp !== undefined ? { stamp } : {}),
      },
      ...(announceRun !== undefined ? { announceRun } : {}),
    });
    await ctx.db.patch(messageId, { updatedAt: Date.now() });
  },
});

/** An EMPTY plan from a SILENT delivery run: gateway 2026.8.1+ emits the plan
 *  stream with `steps: []` when a progress card is cleared or replaced by a
 *  markdown-only put. The run opened no bubble (an empty plan is not visible
 *  work), so the bridge hands it over run-keyed: the run's engagement row
 *  (deliveryChildKey → subAgents) names the anchored parent, whose last plan
 *  part is superseded by an empty one so the stale checklist is hidden
 *  (src/chat/planView.ts). It writes its empty row even when there is nothing to
 *  supersede — that row is also this run's tombstone; see the note below. */
export const clearPlanPart = internalMutation({
  args: {
    chatId: v.id("chats"),
    runId: v.string(),
    // When the BRIDGE received the empty plan frame — the clear's cause, not
    // its arrival. See the ordering note below the dedup.
    stamp: v.optional(v.number()),
    boundInstanceName: v.optional(v.string()),
  },
  handler: async (ctx, { chatId, runId, stamp, boundInstanceName }) => {
    if ((await ctx.db.get(chatId)) === null) return;
    if (
      boundInstanceName !== undefined &&
      !(await chatAllowsInstance(ctx, chatId, boundInstanceName))
    ) {
      throw new Error("forbidden: cross-instance plan target");
    }
    const childKey = deliveryChildKey(runId);
    if (childKey === null) return;
    const row = await ctx.db
      .query("subAgents")
      .withIndex("by_child", (q) => q.eq("childSessionKey", childKey))
      .filter((q) => q.eq(q.field("chatId"), chatId))
      .first();
    // Same anchor resolution as the announce reopen, one hop deep: a child born
    // inside a NO_REPLY delivery carries only `bornOfRun` (codex P2).
    //
    // …but ONLY a CORRELATED anchor. When no sighting tied the child to its parent
    // turn, the observer still fills `parentMessageId` with the session's last-known
    // message — a plausible guess, marked by the ABSENCE of `anchorExact`. Its own
    // comment states the safety argument for that guess: a stale anchor "only
    // fail-closes the announce merge to two bubbles, never merges into a wrong one".
    // That argument is about ADDING content. A clear REMOVES it, and the reopen's
    // positional gates do not run here, so a guess would hide the checklist of an
    // unrelated turn. The clear takes exact anchors only.
    let parentId: Id<"messages"> | null | undefined;
    if (row?.anchorExact === true) parentId = row.parentMessageId;
    if (parentId === undefined && row?.bornOfRun !== undefined) {
      const carrier = await bornOfRunEngagement(ctx, chatId, row.bornOfRun);
      if (carrier?.anchorExact === true) parentId = carrier.parentMessageId;
    }
    // The reopen path has a THIRD resolution — the heuristic CHAIN fallback (guess
    // the bubble from the newest same-tool engagement / the last message). It is
    // deliberately NOT used here. That fallback exists to attach CONTENT, where a
    // wrong guess costs an extra bubble; a clear REMOVES content, and a wrong guess
    // would erase a checklist that belongs to another turn. Failing closed leaves a
    // stale checklist until the next plan — the lesser harm, stated so the omission
    // reads as a decision.
    if (parentId === undefined || parentId === null) return;
    const message = await ctx.db.get(parentId);
    if (message === null || message.chatId !== chatId) return;
    // ATOMIC per-MESSAGE barrier, like every other mutation that edits a message's
    // parts. `chatAllowsInstance` above deliberately admits every instance already
    // used in a per-turn-routed chat, which does NOT prove the caller owns THIS
    // message: without this, a bridge authenticated for instance A could clear the
    // plan on a bubble bound to B by naming an engagement anchored there (codex P1).
    await assertMessageBound(ctx, message, boundInstanceName);
    const existing = await ctx.db
      .query("messageParts")
      .withIndex("by_message", (q) => q.eq("messageId", parentId))
      .collect();
    const planRows = existing
      .filter((e) => e.part.kind === "plan")
      .sort((a, b) => a.order - b.order);
    // Replay dedup: a rebroadcast of this run after a bridge restart must not
    // re-clear a plan a NEWER run has posted since. Only an EMPTY row stamped by
    // THIS run proves the clear already landed — a NON-empty row from the same run
    // is its earlier plan, and treating that as proof abandoned a clear whose write
    // had failed, leaving the stale checklist up (codex P2).
    if (
      planRows.some(
        (e) => e.announceRun === runId && e.part.kind === "plan" && e.part.steps.length === 0,
      )
    ) {
      return;
    }
    // ORDER OF CAUSE, NOT OF ARRIVAL — and NOTHING IS REFUSED HERE.
    //
    // The tombstone above only deduplicates a replay whose FIRST clear landed. When
    // that write FAILS, `clearPlan` is retried (bridge convex-writer IDEMPOTENT_OPS);
    // if another run posted a plan in between, the retry's empty row lands AFTER that
    // plan. While the thread simply showed the newest ROW, that hid a checklist this
    // clear never owned, and no barrier here could tell the two apart: five were
    // tried during 2026.9.1 — by
    // plan ownership, by arrival order in `mergedAnnounceRuns`, by an untruncated
    // merge counter, by the run's own traces, by the engagement row's last sign of
    // life — and review broke each, because Convex sees no causal clock: a silent
    // delivery opens no message and merges into no list, `deliveryChildKey` collapses
    // the engagement row to the CHILD key so sibling runs share it, and the clear is
    // dispatched BEFORE the terminal that would refresh it (core/turn-sink.ts).
    //
    // The clock exists one tier out: the bridge receives a chat's plan frames in
    // order, on one connection. So every plan write now carries the instant its frame
    // was RECEIVED (`stamp`), a retry re-posts that same instant unchanged, and the
    // reader takes the plan of greatest stamp instead of the last row inserted
    // (src/chat/planView.ts `resolveCurrentPlan`). A replayed clear is inert by
    // arithmetic — which is why this mutation still writes unconditionally: every
    // barrier that refused instead FROZE a checklist a later run had to clear, the
    // failure mode proven live, and refusing is what this design no longer needs.
    //
    // HONEST LIMITS — what closes is the RETRY's window, not every replay.
    //   - A gateway REBROADCAST after a bridge restart is a NEW arrival and is
    //     stamped afresh, so it still reads as the newest cause. The run-keyed
    //     tombstone covers it only when the first clear LANDED; when that write was
    //     lost, a rebroadcast can still hide a newer plan. Unchanged by this, and
    //     not claimed to be fixed.
    //   - The stamp has MILLISECOND resolution: two causes inside one millisecond
    //     compare equal and fall back to insertion order — the very ordering this
    //     replaces. Narrow, and stated rather than implied.
    //   - It is the clock of the bridge that saw the frame, and a WALL clock at
    //     that: two instances serving one chat hold two of them, so writes closer
    //     than their skew can invert — and an NTP correction on one bridge can
    //     invert two causes around the jump.
    //   - A bridge too old to send a stamp, and every row written before this
    //     existed, carry none: on their own they read as arrival order, the
    //     behavior that preceded this — though mixed with stamped rows they are
    //     dated by the greatest stamp before them (lib/planOrder.ts), so an
    //     inversion above can still reach them.
    //
    // The empty row is written even when there is nothing to supersede (no plan at
    // all, or a plan already cleared): it is the run's TOMBSTONE, and without it a
    // replay of this run would not be deduplicated (codex P2). An empty plan renders
    // as nothing (src/chat/planView.ts), so an inert tombstone costs a row, not a
    // visible part.
    await ctx.db.insert("messageParts", {
      messageId: parentId,
      order: existing.length,
      part: { kind: "plan", steps: [], ...(stamp !== undefined ? { stamp } : {}) },
      announceRun: runId,
    });
    await ctx.db.patch(parentId, { updatedAt: Date.now() });
  },
});

// SSE transport (Phase 1): bounded, self-scheduling GC of a finished message's stream
// chunks. A long turn can accumulate hundreds, so delete in batches and reschedule to
// stay within Convex transaction limits (same idiom as the recorder's purge).
const CHUNK_GC_BATCH = 2000;
export const deleteStreamChunksStep = internalMutation({
  args: {
    messageId: v.id("messages"),
    // Only delete chunks with seq BELOW this bound (the closed generation) —
    // an announce merge can reopen the message and stream fresh chunks (whose
    // seq continues ABOVE the closed generation's max) while this GC
    // (scheduled by the previous finalize) is still draining. Absent = delete
    // everything (message-deletion flows, where no reopen can follow).
    beforeSeq: v.optional(v.number()),
  },
  handler: async (ctx, { messageId, beforeSeq }) => {
    const rows = await ctx.db
      .query("streamChunks")
      .withIndex("by_message_seq", (q) => q.eq("messageId", messageId))
      .take(CHUNK_GC_BATCH);
    const batch =
      beforeSeq !== undefined
        ? rows.filter((c) => c.seq < beforeSeq)
        : rows;
    for (const c of batch) await ctx.db.delete(c._id);
    // Reschedule ONLY if eligible rows remain under the bound RIGHT NOW —
    // never on the page arithmetic alone: after an exactly-full final page,
    // a reopen landing between the two passes restarts seq at 1 (no old
    // chunks left to continue after), and a blind extra pass would then eat
    // the NEW generation's chunks.
    if (rows.length === CHUNK_GC_BATCH && batch.length > 0) {
      const remaining = await ctx.db
        .query("streamChunks")
        .withIndex("by_message_seq", (q) => q.eq("messageId", messageId))
        .first();
      if (
        remaining !== null &&
        (beforeSeq === undefined || remaining.seq < beforeSeq)
      ) {
        await ctx.scheduler.runAfter(
          0,
          internal.stream.deleteStreamChunksStep,
          { messageId, ...(beforeSeq !== undefined ? { beforeSeq } : {}) },
        );
      }
    }
  },
});

// SSE transport (Phase 2): the poll the streaming httpAction runs each tick. Returns the
// message's chunks AFTER `afterSeq` (the cursor), its lifecycle status, and — once the turn
// is terminal — the AUTHORITATIVE final text (so the client ends correct even if the chunk
// GC already raced ahead). Auth: requires an active user who can REACH the chat — its
// owner or a participant, the same people getChatStreamTransport answers "sse" to and the
// reactive feed shows the stream to (IDOR: a stranger is refused); the httpAction
// propagates ctx.auth into this runQuery. See openclaw-notes/docs/atrium/convex-http-streaming-transport.md.
const POLL_CHUNK_CAP = 500;
export const streamPoll = internalQuery({
  args: { messageId: v.id("messages"), afterSeq: v.number() },
  handler: async (ctx, { messageId, afterSeq }) => {
    const { userId } = await requireActive(ctx);
    const message = await ctx.db.get(messageId);
    if (message === null) throw new Error("streamPoll: message not found");
    await requireReachableChat(ctx, userId, message.chatId); // IDOR
    const rows = await ctx.db
      .query("streamChunks")
      .withIndex("by_message_seq", (q) =>
        q.eq("messageId", messageId).gt("seq", afterSeq),
      )
      .take(POLL_CHUNK_CAP);
    const terminal = message.status !== "streaming";
    return {
      chunks: rows.map((r) => ({
        seq: r.seq,
        kind: r.kind,
        text: r.text,
        // recTimingId present only on a chunk written during a recording (Phase 5: the SSE
        // leg closes segment C). OMIT when absent (Convex rejects an undefined property).
        ...(r.recTimingId !== undefined ? { recTimingId: r.recTimingId } : {}),
      })),
      status: message.status,
      // OMIT finalText (not `undefined`) while streaming: Convex rejects an `undefined`
      // property in a returned object, which would fail the query for the MAIN active-
      // stream case — and convex-test does NOT enforce this, so only a real backend (or
      // the live browser path) catches it (Codex review).
      ...(terminal ? { finalText: message.text } : {}),
    };
  },
});

/**
 * A compaction Atrium learned from the COUNTER, not from a live marker.
 *
 *  Hermes reports how many times it has compacted this session, on every terminal. The
 *  live signal Atrium normally uses — a `status.update` of kind "compacting" — is broadcast
 *  `dropIfSlow` upstream, so a slow consumer never receives it and the thread never
 *  mentions that the session forgot half its history. When the count RISES past what the
 *  chat had recorded, the compaction happened whether or not its marker arrived.
 *
 *  Attached to the chat's LAST assistant message, and only to a SETTLED one: a marker on a
 *  still-streaming bubble would race that turn's own live marker and show one event twice.
 *  The `phase` says where the knowledge came from — "we counted this" is a weaker claim
 *  than "we watched it happen", and the reader deserves the difference.
 */
async function noteCountedCompactions(
  ctx: MutationCtx,
  chatId: Id<"chats">,
  missed: number,
): Promise<void> {
  const last = await latestChatMessage(ctx, chatId);
  if (last === null || last.role !== "assistant") return;
  if (last.status === "streaming") return;
  // ALREADY MARKED? The count POST travels off the ordered chain, so it can land AFTER the
  // finalize — by which time the turn's own live marker may already sit on this very
  // message. Inserting anyway wrote a second part for one event, and the renderer shows
  // only the first, so the duplicate hid in the data rather than on screen (raised in
  // review).
  const existing = await ctx.db
    .query("messageParts")
    .withIndex("by_message", (q) => q.eq("messageId", last._id))
    .collect();
  if (existing.some((p) => (p.part as { kind?: string }).kind === "compaction")) return;
  // Bounded: a counter that jumps by a thousand (a fresh session, a gateway that reset its
  // own tally) must not write a thousand parts. ONE marker, whatever the jump.
  const order = Date.now();
  await ctx.db.insert("messageParts", {
    messageId: last._id,
    order,
    part: {
      kind: "compaction" as const,
      phase: missed > 1 ? "counted-multiple" : "counted",
      at: order,
    },
  });
}

/**
 * Apply a finalize's `clearProviderSession` directive to the chat, if any.
 *
 * Shared by the two exits of `finalize` that must honor it: the normal terminal write,
 * and the "already terminal" no-op — a turn that gave up on silence still has to drop the
 * session it cannot vouch for, even when a user Stop finalized the bubble first and this
 * finalize therefore transitions nothing. Missing that second exit left the drop tied to
 * winning a race it does not need to win.
 */
async function dropUntrustedProviderSession(
  // The FULL MutationCtx, not the narrowed `{ db }` this used to take: the late-path
  // ownership proof queries two tables of its own.
  ctx: MutationCtx,
  chatId: Id<"chats">,
  directive: boolean | string | undefined,
  /** TRUE when this finalize transitioned NOTHING (a retry, or a terminal that lost the
   *  race to a user Stop). Such a writer is late and may only remove a binding it can
   *  name — see `providerSessionClearPatch`. */
  late = false,
  /** The message that LOST a reply on this session, when the cause is one the gateway may
   *  have finished through (G-47). Recorded in the SAME patch as the clear: a handle written
   *  separately could survive a clear that failed, and would then point at a session this
   *  chat is still using. */
  recoverFor: Id<"messages"> | null = null,
  /** The instance the terminal came from — stamped so the handle can never be replayed
   *  against another gateway (session ids are gateway-local). */
  recoverInstance: string | undefined = undefined,
  /** This turn's assistant message creation time, used ONLY on the late path: a dispatch
   *  that took the route AFTER it is a newer turn's, one that took it before is this
   *  turn's own. */
  terminalAt = Number.POSITIVE_INFINITY,
): Promise<void> {
  if (directive === undefined || directive === false) return;
  if (directive === true) {
    // Legacy wire form (pre-id bridge, rolling deploy). Honored on the OWNING path, where
    // it does exactly what it always did; inert on the late path, which needs an id to
    // match. Logged so the window is visible rather than silently permanent.
    console.log("[stream] clearProviderSession: legacy flag with no session id");
  }
  const chat = await ctx.db.get(chatId);
  if (chat === null) return;
  // LATE path: an id match is NOT proof of ownership. A gateway session is deliberately
  // REUSED across turns, so a terminal that lost the race to a user Stop can name the very
  // session a turn started since is now working on — and clearing it there would drop a
  // live binding and bump the epoch under that turn, exactly what the mismatch rule
  // already refuses for a DIFFERENT id (codex). A streaming message other than this
  // turn's is that proof: the chat has moved on, and this writer has no claim left.
  if (late) {
    // Does a LATER turn already hold this chat? Two things can prove it, and the test is
    // on AGE, not on mere presence.
    //
    //  - a `streaming` message: this turn is terminal on this path (the caller's
    //    `already terminal` branch), so any streaming message is a later one;
    //  - a `pending` outbox row NEWER than this turn: the streaming row is only created
    //    after the gateway ACK, while the dispatch acquires the route (and the session)
    //    when the drain promotes its row to `pending` — seconds earlier (codex).
    //
    // The test is on WHEN THE ROW WENT PENDING, not on when it was created. A row's
    // `pendingSince` is stamped at the exact moment a dispatch takes it — send.ts on an
    // idle chat, drainNextQueued on a drain, preemptRepark on a re-park — which is when it
    // acquires the route. Its `_creationTime` says nothing about that: a follow-up written
    // during THIS turn's pre-ack window is OLDER than this turn's own assistant message and
    // is still promoted much later, and a re-park does not move it either (codex).
    //
    // …and this turn's OWN row went pending BEFORE its assistant message existed (the
    // dispatch flips the row, sends, then startAssistant creates the message), so the same
    // test keeps it out. That matters: a fast gateway error finalizes while its own row is
    // typically still `pending` (live trace: the error beat the sent-flip by 190ms — the
    // trap turnRetry.ts documents), and blocking on it would skip a legitimate clear with
    // nothing to retry it afterwards.
    const streaming = await ctx.db
      .query("messages")
      .withIndex("by_chat_status", (q) =>
        q.eq("chatId", chatId).eq("status", "streaming"),
      )
      .first();
    const newerPending =
      streaming === null
        ? (
            await ctx.db
              .query("outbox")
              .withIndex("by_chat_status", (q) =>
                q.eq("chatId", chatId).eq("status", "pending"),
              )
              .collect()
          ).some((row) =>
            // A row with no stamp predates the field: no evidence it is ours, fail closed.
            row.pendingSince === undefined ? true : row.pendingSince > terminalAt,
          )
        : false;
    if (streaming !== null || newerPending) {
      console.log(
        "[stream] clearProviderSession skipped: a newer turn already holds this chat",
      );
      return;
    }
  }
  // PER-TURN ROUTING: what the bridge keys on — and therefore what it NAMES here — is
  // `routingSegment`, which `getChatRouting` sends AS `openclawChatId` while the two live
  // in different fields (convex/bridge.ts). Clearing only the primary slot left the dead
  // segment bound, and the next routed turn resumed it: the very failure this exists to
  // end, still live for every multi-agent chat (codex).
  // The slot is resolved by the NAME, never by which field happens to be populated: the two
  // coexist legitimately (a per-turn chat keeps its primary thread while a routed turn runs
  // on a segment), so keying on the presence of `routingSegment` made a primary terminal
  // read the segment, find a mismatch and abandon its own dead binding (codex).
  if (typeof directive === "string" && chat.routingSegment === directive) {
    await ctx.db.patch(chatId, {
      routingSegment: undefined,
      providerResetCount: (chat.providerResetCount ?? 0) + 1,
    });
    return;
  }
  // A named clear that matches NEITHER slot still bumps the epoch on the OWNING path, and
  // only there.
  //
  // On that path the terminal is this turn's own, and the session it names is one this
  // dispatch minted but nothing has persisted yet: a SWITCH's ephemeral segment lives in
  // the dispatch alone until `confirmTurnRouting` writes it. With no slot to clear and no
  // epoch moved, that confirmation found the epoch unchanged and persisted the very segment
  // the terminal had just declared dead (codex). The epoch is the only thing that can reach
  // an unpersisted binding, and making it stand down is exactly what it is for.
  //
  // On the LATE path the terminal may be a stale writer, so a name that matches nothing is
  // no claim at all — `onlyExactMatch` already refuses it.
  const patch = providerSessionClearPatch(
    chat.openclawChatId,
    chat.providerResetCount,
    {
      ...(typeof directive === "string" ? { expected: directive } : {}),
      onlyExactMatch: late,
    },
  );
  // An empty patch means this writer has no claim on the slot: a newer turn owns it, or
  // a late writer cannot name what is there. Neither the binding nor the epoch moves.
  if (Object.keys(patch).length === 0) {
    console.log("[stream] clearProviderSession skipped: chat bound to a newer session");
    return;
  }
  // The recovery handle rides the SAME patch, and only when a session was actually NAMED and
  // dropped: recorded beside a clear that did not happen, it would point at a session still
  // in use.
  const session = typeof directive === "string" ? directive : null;
  await ctx.db.patch(chatId, {
    ...patch,
    ...(recoverFor !== null && session !== null
      ? {
          recoverableSession: {
            session,
            messageId: recoverFor,
            at: Date.now(),
            ...(recoverInstance !== undefined
              ? { instanceName: recoverInstance }
              : {}),
            // The epoch the clear is SETTING — `providerSessionClearPatch` bumps it in this
            // same patch, so the handle is stamped with the value the chat ends up holding.
            resetCount:
              typeof patch.providerResetCount === "number"
                ? patch.providerResetCount
                : (chat.providerResetCount ?? 0),
          },
        }
      : {}),
  });
}

// Mark the assistant turn done (message.final). `status` is "complete" on a
// clean finish, "error" when the normalizer surfaced an error, or "aborted".
// Optional `text` lets the bridge set the final authoritative text (the
// normalizer's final event carries the accumulated text). On an error turn the
// bridge passes BOTH partial text and error (mirrors the lifecycle-error
// fixture: final text "moitié" + error containing "Context overflow").
/**
 * Give a lost reply back to the message that lost it (G-47).
 *
 * The gateway had FINISHED the turn; only our view of it died. The terminal that settled the
 * bubble in error recorded a read-only handle — the session it cleared, and the message it
 * belonged to — and the bridge has now harvested `inflight.assistant` from that session
 * without resuming it for anything else.
 *
 * Every guard here exists because the alternative is visible to the user:
 *   * matched BY ID, both the session and the message, so a harvest from elsewhere or from a
 *     conversation that has moved on cannot land — no "last message" guess, which is what
 *     made the first attempt at this lot impossible;
 *   * NEVER SHRINKS (lot 11): a terminal may already show a partial the user read, and
 *     replacing it with something shorter is a regression they would see;
 *   * refuses a row a NEWER run owns, and an EMPTY harvest — flipping a named failure into a
 *     silent empty answer is worse than the error it replaced;
 *   * spends the handle, so a retry is a no-op rather than a second write.
 *
 * Returns whether anything changed, so the bridge can say so in its log instead of guessing.
 */
export const recoverLostReply = internalMutation({
  args: {
    chatId: v.id("chats"),
    messageId: v.id("messages"),
    /** The session the text came from — must still be the one this chat recorded losing. */
    session: v.string(),
    text: v.string(),
    ...boundArg,
  },
  handler: async (ctx, { chatId, messageId, session, text, boundInstanceName }) => {
    const chat = await ctx.db.get(chatId);
    if (chat === null) return false;
    await assertChatBound(ctx, chatId, boundInstanceName);
    const handle = chat.recoverableSession;
    if (handle === undefined) return false;
    if (handle.session !== session || handle.messageId !== messageId) {
      console.log("[stream] recoverLostReply refused: the handle names another turn");
      return false;
    }
    if (
      handle.instanceName !== undefined &&
      boundInstanceName !== undefined &&
      handle.instanceName !== boundInstanceName
    ) {
      // A session id belongs to the gateway that minted it. A bridge asking to spend a
      // handle another instance recorded is either a rebind or a routing switch, and the
      // text it read cannot be about this message (raised in review). The handle is left
      // ALONE, so the instance that owns it can still consume it.
      console.log("[stream] recoverLostReply refused: handle belongs to another instance");
      return false;
    }
    if (
      handle.resetCount !== undefined &&
      handle.resetCount !== (chat.providerResetCount ?? 0)
    ) {
      // The epoch moved since this handle was written: a `/reset`, or another untrusted
      // clear. Either way the turn it belongs to has been discarded, and a reset that gave
      // its reply back would be the opposite of a reset.
      console.log("[stream] recoverLostReply refused: the handle predates a reset");
      await ctx.db.patch(chatId, { recoverableSession: undefined });
      return false;
    }
    const message = await ctx.db.get(messageId);
    if (message === null || message.chatId !== chatId) return false;

    // SPEND the handle whatever follows: a harvest that is refused below is still a harvest
    // that happened, and re-reading the same session on every later dispatch would keep
    // paying for an answer already judged unusable.
    await ctx.db.patch(chatId, { recoverableSession: undefined });

    const harvested = text.trim();
    if (message.status === "streaming") {
      console.log("[stream] recoverLostReply refused: a newer run owns this message");
      return false;
    }
    if (message.status === "aborted") {
      // The user cancelled this turn. However a handle came to exist for it, undoing that is
      // not ours to do — and this invariant is what survives a future clearing path
      // forgetting the rule above (raised in review).
      console.log("[stream] recoverLostReply refused: the user aborted this turn");
      return false;
    }
    const current = (message.text ?? "").trim();
    if (current.length >= harvested.length) {
      // Includes the EQUAL case (nothing to gain, and a no-op write would still bump the row)
      // and, by construction, the EMPTY harvest: `inflight.assistant` is "" for a turn that
      // produced nothing, and no text is ever shorter than none. A separate empty check stood
      // here until a neutralization proved it could not fail — dead code says a rule is
      // enforced where nothing enforces it.
      console.log("[stream] recoverLostReply refused: the message already holds as much");
      return false;
    }
    await ctx.db.patch(messageId, {
      status: "complete",
      text: harvested,
      error: undefined,
      errorCode: undefined,
      autoRetry: undefined,
      autoRetryOutcome: undefined,
      updatedAt: Date.now(),
    });
    return true;
  },
});

/** The argument object of `finalize` (shared with the transcript projection, which
 *  settles a bubble in the SAME mutation that recomposes it from its rows). */
export const finalizeArgs = {
    messageId: v.id("messages"),
    status: v.union(
      v.literal("complete"),
      v.literal("error"),
      v.literal("aborted"),
    ),
    text: v.optional(v.string()),
    error: v.optional(v.string()),
    // Stable failure class — persisted into the message's existing `errorCode` field so
    // the UI maps it to an actionable localized label. It is EITHER the gateway's own
    // `ChatErrorEventSchema.errorKind` (refusal|timeout|rate_limit|context_length) or a
    // class the bridge's text classifier minted when the gateway sent none —
    // `auth_profile_cooldown` is one of the latter, and naming only the enum here read
    // as if it could not be (codex).
    errorKind: v.optional(v.string()),
    // Generation guard for LATE terminal writers (dispatchAbort's guaranteed
    // settle): when set and the message meanwhile belongs to ANOTHER run (an
    // announce merge reopened it), this finalize targets a run that no longer
    // owns the bubble — skip instead of killing the newer stream. `null`
    // means "the targeted turn had NO runId" (legacy) — still enforced.
    expectedRunId: v.optional(v.union(v.string(), v.null())),
    // The streamed text is protocol NOISE (a NO_REPLY sentinel reached the
    // live row): never fall back to it. Atomic with the finalize by design.
    discardStreamText: v.optional(v.boolean()),
    // LEGACY (2026-09-14): a zero-content aborted REAL turn attributed to a delivery
    // claiming the session (announce×queue race, inverse direction) — re-park its
    // outbox row for ONE automatic re-dispatch (preemptRepark.ts). The current bridge
    // never mints the flag, bridge_ingest drops it even when an older bridge still sends
    // it, and the dev simulator that set it is gone: no wire value reaches this branch
    // (only preemptRepark.test.ts, through the internal mutation). Kept until the outbox
    // fields it stamps are migrated out (its own lot).
    gatewayPreempted: v.optional(v.boolean()),
    // This turn ended without knowing whether the provider's run stopped (silence, not a
    // delivered error), so its stored provider session must not be resumed.
    //
    // ATOMIC WITH THE FINALIZE, and that is the whole design: a separate clear could fail
    // on its own while the turn settled anyway, handing the suspect session back to the
    // next send — the bridge had to carry an in-memory quarantine to paper over exactly
    // that, and the quarantine died with the process. Here the two outcomes are the only
    // two possible: the finalize lands and the session is cleared, or it does not land
    // and the turn is not settled, so the chat is never released and nothing can resume.
    /** The provider session id this turn was watching, when the turn ended without
     *  knowing whether its run stopped. A STRING, not a flag: this value crosses five
     *  hops (turn → sink → writer → `/bridge/ingest` → here), and a hop that drops it
     *  must fail CLOSED — no id means no clear, costing one rehydration. A boolean that
     *  went missing would instead have to pick a default, and "clear unconditionally"
     *  fails OPEN onto a binding that may no longer be ours.
     *
     *  `v.boolean()` is accepted for ONE release: during a rolling deploy an older
     *  bridge still posts `true`, and rejecting it would fail the finalize and wedge the
     *  turn in `streaming` — the very class of bug this field exists to close. */
    clearProviderSession: v.optional(v.union(v.boolean(), v.string())),
    /** This terminal ended a turn the gateway may well have FINISHED — a dead transport, a
     *  silent provider — so the session it is clearing is worth ONE read-only harvest before
     *  it is forgotten (G-47). Set by the bridge, and only on those causes: a user Stop and a
     *  `/reset` clear the session too and pass nothing, because the user cancelled.
     *
     *  Rides THIS mutation rather than a write of its own, for the reason lot 31 established:
     *  a separate write can fail on its own while the turn settles anyway, and the handle
     *  would then point at a session nobody recorded clearing. */
    recoverableSession: v.optional(v.boolean()),
    /** WHY this turn closed, from the bridge's own account — already allowlisted at
     *  the ingest boundary (`convex/lib/finalizeCause.ts`). Diagnosis only: nothing
     *  reads it to decide anything, and it is content-free by construction.
     *
     *  It rides THIS mutation, not a write of its own, for the reason the session
     *  clear established: a separate write can fail while the turn settles anyway,
     *  and the message would then carry a terminal nobody could explain — which is
     *  the exact gap the field exists to close. */
    finalizeCause: v.optional(v.string()),
    /** TRANSCRIPT PROJECTION `on` (redesign phase 3): a run that ended with nothing a
     *  reader sees — no text and no part — leaves NO bubble, like the Control UI (a
     *  hidden terminal creates no row, CU-21). Only for a COMPLETE terminal: an error
     *  or a Stop keeps its card. The bubble is still created at the ACK until phase 4
     *  makes bubbles from the runs themselves; this removes the empty one. */
    dropIfEmpty: v.optional(v.boolean()),
    /** QUEUE MODE (lib/liveTail.ts, event E8): `text` is the terminal's display queue — what
     *  the gateway has not recorded (`openclawDisplayContent` when present, else `content`,
     *  src/gateway/server-chat.ts:846-856 at v2026.10.33). */
    ...tailArg,
    /** …the terminal carried `openclawDisplayContent`: something was withdrawn, so its row
     *  may still be on its way and the queue waits for it. */
    retired: v.optional(v.literal(true)),
    /** …the terminal's whole `content`: the reply of a conversation that never stored a
     *  transcript (no row will ever complete the queue). */
    complete: v.optional(v.string()),
    /** …the repère the terminal was read with (lib/liveTail.ts `RowsMark`). */
    ...rowsArg,
    ...boundArg,
  };

export type FinalizeArgs = ObjectType<typeof finalizeArgs>;

/** `finalize`'s whole handler, callable from another mutation (phase 4). */
export async function finalizeMessageCore(
  ctx: MutationCtx,
  {
    messageId,
    status,
    text,
    error,
    errorKind,
    expectedRunId,
    boundInstanceName,
    discardStreamText,
    gatewayPreempted,
    clearProviderSession,
    recoverableSession,
    finalizeCause,
    dropIfEmpty,
    tail,
    retired,
    complete,
    rows,
  }: FinalizeArgs,
): Promise<{ transitioned: boolean }> {
  // The gateway's own sentence is stored on the message and served to the browser
  // (messages.ts), copied with the bubble, and written into an archive export. When
  // it is the auth-profile cooldown, that sentence NAMES THE CREDENTIAL — upstream
  // lets an operator call a profile anything, and the reported one was an email
  // address — while the reader of a chat is not necessarily its owner (codex).
  //
  // Masked HERE, at the first mutation that could STORE it, rather than at the view:
  // a view mask leaves the id in the row, in every client's copy of it and in the
  // export. Precise about what this does and does not achieve: the raw body does
  // reach Convex — it arrives on the ingest HTTP action — and this is where it stops
  // for a TURN, before anything persists or serves it. The sub-agent writers are a
  // second door and call the same masker (subAgents.ts, subAgentInteractions.ts). The operator's source of truth for which
  // profile is paused is the GATEWAY's own auth-profile store; the bridge logs raw
  // frames only under BRIDGE_DEBUG / BRIDGE_FRAME_DUMP, which are off in production
  // (codex).
  error = maskCredentialId(error);
  let message = await ctx.db.get(messageId);
  if (message === null) {
    throw new Error("finalize: message not found");
  }
  // ATOMIC cross-gateway barrier (durable message stamp — see addPart).
  await assertMessageBound(ctx, message, boundInstanceName);
  if (
    expectedRunId !== undefined &&
    (message.runId ?? null) !== expectedRunId
  ) {
    console.log(
      "[stream] finalize skipped: message re-owned by another run (announce merge)",
    );
    // …and `clearProviderSession` is skipped with it, deliberately, for a reason the
    // id match does NOT cover: the announce run works on that VERY session, so the id
    // would match and the clear would fire. Dropping it here would break a turn that is
    // working, to protect against one that already lost its claim. The chat is not
    // released by this path either, so nothing resumes in the meantime.
    return { transitioned: false as const };
  }
  // The run ended: what the last read said about it being active no longer stands, even
  // when the re-reads of the transcript fail (endProjectedActivityOfRun). Only for a
  // bubble the projection `on` made (a delivery run's own bubble, or one laid out from rows),
  // read off the message already loaded: a conversation never `on` costs exactly what it
  // cost before (projectionInvariance — a chat read here would add one).
  if (
    message.runId !== undefined &&
    (message.deliveryOwnBubble === true || message.rowLayout !== undefined)
  ) {
    await endProjectedActivityOfRun(ctx, message.chatId, message.runId);
  }
  // THE WATCHDOG'S CLOSE IS NOT A TERMINAL (0.102.1, prod 2026-10-25): a bubble it closed
  // `stream_orphaned` (lib/streamOrphan `isWatchdogOrphan` — no finalize ever ran) while
  // its run still ran is ENDED BY THAT RUN: its own terminal — live, or the transcript's
  // settle of its rows — reopens it here and takes the ordinary terminal path below, as if
  // the watchdog had never fired (status, text, error, the turn's end). The SAME run only:
  // the generation is required, never inferred, so another run's terminal leaves it as is.
  // Anything that DID finalize the bubble — a gateway error, a user Stop, a settle — is a
  // terminal, and the rule below keeps it.
  if (
    message.status !== "streaming" &&
    isWatchdogOrphan(message) &&
    expectedRunId !== undefined &&
    expectedRunId !== null &&
    message.runId === expectedRunId
  ) {
    await ctx.db.patch(messageId, { status: "streaming", error: undefined });
    await writeTraceEvent(ctx, {
      kind: "assistant.reconcile",
      direction: "internal",
      principalType: "system",
      principalId: "run-terminal",
      chatId: message.chatId,
      runId: message.runId,
      correlationId: `${message.chatId}:${message.runId}`,
      meta: JSON.stringify({
        reason: "orphan_corrected",
        messageId,
        status,
        ...(finalizeCause !== undefined ? { finalizeCause } : {}),
      }),
    });
    message = { ...message, status: "streaming", error: undefined };
  }
  // FIRST TERMINAL WRITE WINS (symmetric): a user-aborted message stays
  // aborted when the gateway's late chat:final loses the race — and a reply
  // that COMPLETED before the abort RPC landed stays complete (the kill's
  // guaranteed-settle finalize must not repaint a finished answer as
  // interrupted). A SAME-status redelivery is a full no-op too: the first
  // finalize already wrote the text (possibly recomposed from a consumed
  // announcePrefix — re-running would wipe the merged parent reply), drained
  // the queue and scheduled the GC.
  if (message.status !== "streaming") {
    console.log(
      `[stream] finalize skipped: already terminal (${message.status} vs ${status})`,
    );
    // …but the SESSION DROP still applies — unless the terminal already there is a
    // COMPLETE one. That is the gateway's own account of a run that ENDED: a kill
    // whose POST failed or timed out declares the session untrusted from the
    // action, which reads a state up to forty-five seconds old, and during that
    // wait the run can finish normally and win the race. Dropping then costs a
    // rehydration and the provider's warm context to protect against a run that
    // is demonstrably over. An `aborted` row is the opposite case — our own
    // settle won — and keeps the drop.
    //
    // A user Stop finalizes the bubble `aborted`
    // in Convex while the bridge's own silence terminal is in flight; the bridge writes
    // no terminal of its own on a Stop (`forceSettle(false)`), so if the drop rode only
    // the transition it would vanish with the race — and the chat is released, so the
    // next send reads the very slot this turn declared untrusted. The id match is what
    // makes this late write safe (see `providerSessionClearPatch`).
    await dropUntrustedProviderSession(
      ctx,
      message.chatId,
      message.status === "complete" ? undefined : clearProviderSession,
      true,
      // NEVER on this branch. It exists for the race where a user Stop already settled the
      // message and our terminal is still in flight — so the row is the user's
      // CANCELLATION, and recording a handle for it would let the harvest flip it back to
      // `complete` (raised in review). The drop still applies: the session is untrusted
      // either way.
      null,
      boundInstanceName,
      // This turn's own age: an outbox row older than it is this very turn's, still
      // `pending` because the error beat the sent-flip.
      message._creationTime,
    );
    // A bubble the TRANSCRIPT settled in error (born from its rows, or settled by them)
    // knows THAT the run failed, never WHY: the run's own live terminal carries the
    // cause (masked above) and its curated code. It ENRICHES that bubble — nothing else
    // of the terminal re-runs: no status, text, retry, notification or counter (codex
    // phase 4 pass 14: a billing failure's cause was otherwise lost for good).
    if (
      message.status === "error" &&
      status === "error" &&
      message.finalizeCause === "transcript_settled" &&
      message.error === undefined &&
      message.errorCode === undefined &&
      (error !== undefined || errorKind !== undefined)
    ) {
      await ctx.db.patch(messageId, {
        ...(error !== undefined ? { error } : {}),
        ...(errorKind !== undefined ? { errorCode: errorKind } : {}),
      });
    }
    // The run's live terminal on an answer the TRANSCRIPT settled: its media are in now —
    // the file jobs that waited for them settle (codex phase 4 pass 16). Guarded by each
    // job's identity: a job already settled (deferred check, earlier terminal) is left.
    // AN INFERRED OUTCOME, CORRECTED by the run's own live terminal (codex phase 4 pass
    // 24): an idle read closed the answer `complete` before its `chat:error` arrived.
    // The SAME run (the generation check above) turns it into the error it was — text
    // kept, cause masked above and its code. Once only (the mark goes), and never an
    // explicit terminal's outcome. The correlates that JUDGE the status (summarizer,
    // curator) did NOT run at the inferred close — they were deferred to this terminal
    // and run just below (codex phase 4 pass 25). Nothing else of a terminal is re-run:
    // the remaining end-of-turn hooks do not read the status (the file jobs read parts,
    // the summarize check counts turns), and an answer that showed content is never
    // auto-retried.
    if (message.closeInferred === true && finalizeCause !== "transcript_settled") {
      // ANY live terminal that is not `complete` corrects it (codex phase 4 pass 26): an
      // `error` (a timeout arrives as `error` with errorKind `timeout`) or an `aborted`,
      // to the very status this finalize gives a fresh bubble. `yielded` is no finalize
      // status — the bridge settles a handed-off turn `complete` — so it confirms.
      if (message.status === "complete" && status !== "complete") {
        await ctx.db.patch(messageId, {
          status,
          ...(error !== undefined ? { error } : {}),
          ...(errorKind !== undefined ? { errorCode: errorKind } : {}),
          closeInferred: undefined,
          updatedAt: Date.now(),
        });
      } else {
        await ctx.db.patch(messageId, { closeInferred: undefined });
      }
    }
    // The outcome is KNOWN now (confirmed or corrected): the status-dependent correlates
    // an inferred close deferred run — once (codex phase 4 pass 25).
    if (message.statusJobsDeferred === true && finalizeCause !== "transcript_settled") {
      await settleStatusJobs(ctx, messageId);
    }
    // Only the LIVE terminal (codex phase 4 pass 17): the bridge's own echo of the
    // transcript's settle (`RunManager.settleFromTranscript`, cause `transcript_settled`)
    // arrives BEFORE the run's media — it must never judge the job.
    if (message.finalizeCause === "transcript_settled" && finalizeCause !== "transcript_settled") {
      // The run's uploads are done when its live terminal comes (the bridge's lane awaits
      // them first): no upload holds the answer any more.
      if (message.uploadsInFlightUntil !== undefined) {
        await ctx.db.patch(messageId, { uploadsInFlightUntil: undefined });
      }
      const settledDoc = await ctx.db.get(messageId);
      if (settledDoc !== null) await settleFileJobs(ctx, settledDoc);
    }
    // NOT a transition. The bridge now RETRIES a finalize whose response was lost,
    // so this no-op is expected — and the ingest route must not write a second
    // `openclaw.ingest` trace for it, or every recovered network blip inflates the
    // finalize counters the anomaly detector and the audits read (codex P2).
    return { transitioned: false as const };
  }
  // A2: write the authoritative final text into the searchable/indexed `text`
  // ONCE here, and CLEAR `liveText` (so listByChat now reads `text`). Prefer the
  // normalizer's final text; fall back to whatever streamed into `liveText` (so
  // a final with no explicit text never wipes a streamed reply).
  // The live text now lives in the streamingText row; `message.liveText` is only
  // a fallback for a message that was mid-stream across a deploy to this version.
  const stRow = await streamingRow(ctx, messageId);
  // The live row's stamp is STRICTER than chat membership (per-TURN owner):
  // an instance routed in this chat but not owning THIS stream must not
  // terminate it (codex P1 — a bound C finalizing B's active stream).
  if (stRow !== null) await assertRowBound(ctx, stRow, boundInstanceName);
  const streamedText = discardStreamText
    ? "" // sentinel noise — never resurrect it as the reply (codex P2)
    : (stRow?.text ?? message.liveText ?? message.text);
  const prefix = message.announcePrefix ?? "";
  // QUEUE MODE (lib/liveTail.ts, E8): what the terminal leaves on the bubble — the text,
  // the hold it keeps for a row still on its way, the mark when it moved. `leaveTail`: the
  // bubble goes back to the cumulative mode, its text being the whole reply.
  let tailEnd: TailStep | null = null;
  // The run's rows, read once for this terminal's readers (lib/liveTail.ts `RunRowsCache`):
  // it writes no row (codex 0.106.0 pass 32).
  const runRows = newRunRowsCache();
  let leaveTail = false;
  // A bubble that LEFT the queue mode (QUEUE_MAX_TEXT_BYTES) ends as a cumulative one.
  if ((tail === true || message.liveTail === true) && message.liveTailOff !== true && stRow?.liveTailOff !== true) {
    // A live row already in queue mode had its lead taken off when it entered it: its text is
    // the bubble's own, whatever it begins with (codex 0.106.0 pass 6 — Stop).
    const liveOwn = stRow?.text ?? message.liveText ?? message.text;
    const shownNow = stRow?.liveTail === true ? liveOwn : withoutLead(liveOwn, prefix);
    const held = stRow !== null ? holdsOfRow(stRow) : holdsOfMessage(message);
    const keep: TailStep = { text: shownNow, holds: held };
    // The merge's parent reply is the lead (`queueLead`, composed first): never in the queue.
    const queue = (q: string) => q;
    if (tail !== true) {
      // Not the bridge's queue terminal: the projection settling the run from its rows, or
      // a bridge that rolled back. A whole text replaces the queue state; none keeps it.
      if (text !== undefined && text !== "") leaveTail = true;
      else tailEnd = keep;
    } else if (!transcriptStoredText(await ctx.db.get(message.chatId))) {
      // No transcript ever stored here: no row will complete the queue — the whole reply.
      leaveTail = true;
      if (complete !== undefined && complete !== "") text = complete;
    } else if (text === undefined || (status === "error" && text === "" && retired !== true)) {
      // An error the gateway gave no displayable message for: the text shown stays
      // (src/gateway/server-chat.ts:897-905 at v2026.10.33), with the error. One that
      // RETIRED the run states its queue, the empty one included, with its repère (codex
      // 0.106.0 pass 12): the rows it recorded show.
      tailEnd = keep;
    } else {
      // Without `retired`: the visible stream as it is — a final without message carries
      // the live text, materialized as the Control UI does (ui/src/pages/chat/
      // chat-gateway.ts:458-468 at v2026.10.33); a level still waiting keeps it as its
      // newest text. With `retired`: the queue holds no recorded text (lib/liveTail.ts).
      void retired;
      tailEnd = await stepTerminal(ctx, message, shownNow, held, queue(text), rows === undefined ? undefined : boundedMark(rows), runRows);
    }
  }
  // …and the stored text a settled queue bubble keeps: its shown rows, then its own text
  // (lib/liveTail.ts `materializeQueueText`) — what an export, a fork or a search reads.
  // …what the settled document holds besides its two texts: its lead — ONE copy, `queueLead`
  // or the `announcePrefix` an error keeps (codex 0.106.0 pass 4) — and its wait's text.
  // A wait the settled document cannot keep beside its lead and its text is applied now:
  // the next text is shown at once, as a live wait past its bound (codex 0.106.0 pass 7).
  if (tailEnd !== null) tailEnd = settledWaitWithinBound(tailEnd, prefix, message.liveRowsSeq);
  const settledBesides = tailEnd === null ? 0 : utf8Bytes(prefix) + utf8Bytes(tailEnd.holds.pending ?? "");
  // Whether the bubble's rows speak, read ONCE per finalize: each read scans the run's rows'
  // metadata, and two of them beside the composition passed one transaction's reads (codex
  // 0.106.0 pass 31).
  let rowsSpeakMemo: boolean | undefined;
  const rowsSpeakOnce = async (): Promise<boolean> => (rowsSpeakMemo ??= await rowsSpeak(ctx, message, runRows));
  const tailComposedFull =
    tailEnd === null
      ? null
      : await composeQueueTextFull(
          ctx,
          { ...message, liveTail: true, ...(tailEnd.mark !== undefined ? { liveRowsSeq: tailEnd.mark } : {}) },
          tailEnd.text,
          undefined,
          undefined,
          runRows,
        );
  const tailComposed = tailComposedFull?.text ?? null;
  const tailComplete = tailComposedFull?.complete ?? true;
  // Announce merge: the run's final frame carries ONLY the announce text —
  // recompose behind the parked parent reply. The FALLBACK path (no final
  // text: a preempted or swept merge) must honor the parked prefix too: the
  // reopen seeds the stream row with it, but a SNAPSHOT frame replaces the
  // row text — closing with the bare snapshot would overwrite the already
  // delivered reply (live 2026-07-19: a replayed announce, preempted
  // mid-stream, shrank a full report to its replayed head).
  let finalText =
    text !== undefined && text !== ""
      ? prefix !== ""
        ? prefix + ANNOUNCE_SEP + text
        : text
      : prefix === "" || streamedText.startsWith(prefix)
        ? streamedText // no merge, or the row still carries the seeded prefix
        : streamedText === "" || prefix.startsWith(streamedText)
          ? prefix // replayed head of the parked reply (nothing new): keep the reply
          : prefix + ANNOUNCE_SEP + streamedText; // genuinely new partial content
  // ANTI-REGRESSION AT THE TERMINAL WRITE (G-14, codex P1). The guard on
  // setSnapshot protects the LIVE row, but the reply the user keeps is this
  // `text` — a stale or truncated final would defeat the guard one write later.
  //
  // The test is PREFIX, not length. A final that merely differs is the
  // gateway's authoritative re-render (directives stripped, whitespace
  // collapsed) and may legitimately be shorter — an existing abort test proves
  // that case is real. A final that is a strict PREFIX of what the user has
  // already read is not a re-render: it is the same text, cut. Only for a
  // COMPLETE turn (an error/aborted finalize legitimately carries a partial or
  // an error string), and never for declared stream noise.
  // Two independent reasons to keep the streamed text. The remembered refusal
  // is EXACT and stands on its own: gating it behind the length comparison let
  // an authorized `replace` shorten the row and, once the displayed text was no
  // longer longer, the very same stale final walked back in (codex P2).
  const finalRepeatsRefused =
    stRow?.refusedText !== undefined && finalText === stRow.refusedText;
  // A strict PREFIX of what is displayed is the same text, cut. A final that
  // merely DIFFERS is the gateway's authoritative re-render and may
  // legitimately be shorter — an existing abort test proves that case is real.
  const finalCutsDisplayed =
    finalText.length < streamedText.length &&
    streamedText.startsWith(finalText);
  if (tailComposed !== null && tailEnd !== null) finalText = settledQueueFields(tailComposed, tailEnd.text, settledBesides, tailComplete).text;
  if (
    tailEnd === null &&
    status === "complete" &&
    !discardStreamText &&
    streamedText !== "" &&
    (finalRepeatsRefused || finalCutsDisplayed)
  ) {
    await traceStream(ctx, {
      phase: "snapshot_regression",
      chatId: message.chatId,
      runId: message.runId,
      messageId,
      streamStatus: status,
      oldLen: streamedText.length,
      newLen: finalText.length,
    });
    finalText = streamedText;
  }
  // A DELIVERY run is EXEMPT from the sink's empty-response verdict: its
  // item-derived cards usually ARE the content, and it often merges into an
  // already-complete bubble — two facts the sink cannot see from the wire. The
  // exemption left the opposite case unnamed: a delivery that brought NEITHER
  // text NOR a file landed as a silent empty bubble, with no cause for the
  // reader and nothing for the per-cause anomaly plane to count (live: four
  // consecutive empty replies on one chat, and a delegated task whose
  // deliverable never arrived). The verdict belongs HERE because only the
  // stored message shows what the reader actually has — the merged text and
  // the parts already attached to the bubble.
  let deliveredNothing = false;
  if (
    status === "complete" &&
    errorKind === undefined &&
    isDeliveryRun(message.runId) &&
    // `finalText` is what the reader KEEPS — the merge case included: a settle
    // run that merges into a parent's bubble falls back to the bubble's own
    // text here (see `streamedText`), so a delivery that added nothing to a
    // reply the reader can read is never named a failure.
    finalText.trim() === "" &&
    // A queue bubble's rows are its reply (lib/liveTail.ts).
    (tailEnd === null || !(await rowsSpeakOnce())) &&
    // A delivery's OWN bubble is born at its first visible content and rewritten from its
    // rows — a run with nothing to show has no bubble, one with only tool cards keeps them:
    // the verdict does not apply to it (design §7.4). It applies to the replay of a bubble
    // 0.96.0 merged (the only other bubble a delivery run can write: a delivery exists only
    // on OpenClaw, always projected since 0.102.0).
    message.deliveryOwnBubble !== true
  ) {
    const parts = await ctx.db
      .query("messageParts")
      .withIndex("by_message", (q) => q.eq("messageId", messageId))
      .take(DELIVERED_PROBE_CAP + 1);
    try {
      deliveredNothing =
        parts.length <= DELIVERED_PROBE_CAP &&
        // An explicit hand-off is not a failed delivery: the parent chose to
        // answer nothing and the child replies in its own run. Checked BEFORE
        // the content probe because it is decisive on its own and needs no
        // storage round-trip.
        !handedOffToChild(message.runId, parts) &&
        // An intermediate continuation of a delegation still under way.
        !(await delegationContinues(ctx, message, parts)) &&
        !(await carriesDeliveredContent(ctx, parts));
    } catch {
      // Storage refused to answer: the probe has no evidence, and a verdict
      // without evidence never names a failure. It must not take the FINALIZE
      // down with it either — a thrown mutation leaves the message `streaming`
      // until the watchdog reaps it, which is the very silence this rule
      // exists to end.
      deliveredNothing = false;
    }
  }
  // Same shape as the sink's own empty verdict: a status the UI paints as a
  // failure, and a CURATED class the anomaly plane keys on. `empty_response`
  // (not the `_silent` variant) because a delivery run that failed to deliver
  // has already billed its work — it must never be auto-retried.
  const finalStatus = deliveredNothing ? ("error" as const) : status;
  const finalErrorKind = deliveredNothing
    ? DELIVERED_NOTHING_CODE
    : errorKind;
  /** The chat, as the drop condition below reads it (reused, never read twice). */
  let dropChat: Doc<"chats"> | null = null;
  /** An own delivery bubble's assigned transcript rows, read by the drop condition. */
  let ownRows: Doc<"transcriptRows">[] | null = null;
  if (
    dropIfEmpty === true &&
    finalStatus === "complete" &&
    finalText.trim() === "" &&
    // A queue bubble is not empty while it holds a text or its rows speak (lib/liveTail.ts).
    (tailEnd === null || (levelsOf(tailEnd.holds) === 0 && !(await rowsSpeakOnce()))) &&
    (await ctx.db
      .query("messageParts")
      .withIndex("by_message", (q) => q.eq("messageId", messageId))
      .first()) === null &&
    // A SERVICE conversation (summarizer, curator, documentary…) is never dropped: its
    // terminal handling below is what releases the job's lock (pendingSummarize /
    // pendingCurate) — an empty reply must reach it like any other, and the watchdog
    // cannot free a lock whose live row this branch deleted.
    (dropChat = await ctx.db.get(message.chatId))?.kind === undefined &&
    // PROJECTION `on` (phase 5): an own delivery bubble is dropped only when every transcript
    // row assigned to it can be released in this transaction (`releaseDroppedOwnBubble`);
    // otherwise it stays, settled and empty. Read off the message already loaded: no read
    // for any other bubble.
    (message.deliveryOwnBubble !== true || (ownRows = await releasableRows(ctx, messageId)) !== null)
  ) {
    // Nothing to show: the bubble goes, with its live row and live activity, in the
    // same transaction as the turn's end — then the turn ends like any other.
    if (stRow !== null) {
      await traceRegressionSummary(ctx, stRow, {
        runId: message.runId,
        streamStatus: "dropped_empty",
        endedBy: "dropped_empty",
      });
      await ctx.db.delete(stRow._id);
    }
    await clearLiveActivity(ctx, messageId);
    await ctx.db.delete(messageId);
    if (message.deliveryOwnBubble === true) {
      // PROJECTION `on` (phase 5): an own delivery bubble with nothing to show is dropped by
      // the SYSTEM, not deleted by a person — it leaves no reference to itself behind (codex
      // phase 5 passes 13-14, design §14.25). A run → bubble record or a row assigned to a
      // bubble that no longer exists is what every reader takes for a person's deletion:
      // the run refused for good, its later rows never shown, their texts purged. No purge
      // is scheduled: the rows' texts stay, for the bubble their run may still make.
      await releaseDroppedOwnBubble(ctx, message, ownRows ?? []);
    } else if (transcriptStoredText(dropChat)) {
      // Projection `on` only (a conversation that stored row text): its assigned rows'
      // texts. Read on the chat document (no index read for any other conversation).
      await purgeRowTextsOfMessage(ctx, messageId, message.chatId);
    }
    await ctx.scheduler.runAfter(0, internal.stream.deleteStreamChunksStep, {
      messageId,
      beforeSeq: stRow?.chunkSeq ?? 1,
    });
    await traceStream(ctx, {
      phase: "finalize",
      chatId: message.chatId,
      runId: message.runId,
      messageId,
      streamStatus: "dropped_empty",
      textLen: 0,
    });
    await dropUntrustedProviderSession(
      ctx,
      message.chatId,
      clearProviderSession,
      false,
      null,
      boundInstanceName,
    );
    await drainNextQueued(ctx, message.chatId);
    return { transitioned: true as const };
  }
  // A close BY THE TRANSCRIPT (projection `on` only — the cause) whose outcome nothing
  // stated: no terminal of the run's own is on record (an idle read inferred it). Marked,
  // so the run's live terminal may still correct it (codex phase 4 pass 24).
  let closeInferred = false;
  if (finalizeCause === "transcript_settled" && finalStatus === "complete" && message.runId !== undefined) {
    const runId = message.runId;
    const runs = await ctx.db
      .query("transcriptRuns")
      .withIndex("by_chat_run", (q) => q.eq("chatId", message.chatId).eq("runId", runId))
      .take(4);
    closeInferred = !runs.some((r) => isExplicitTerminal(r.status));
  }
  await ctx.db.patch(messageId, {
    ...(closeInferred ? { closeInferred: true } : {}),
    status: finalStatus,
    text: finalText,
    ...(tailEnd !== null
      ? {
          liveTail: true as const,
          ...(tailEnd.mark !== undefined ? { liveRowsSeq: tailEnd.mark } : {}),
          ...messageHoldPatch(tailEnd.holds),
          ...(() => {
            const f = settledQueueFields(tailComposed ?? tailEnd.text, tailEnd.text, settledBesides, tailComplete);
            return { liveTailText: f.liveTailText, queueTextCut: f.queueTextCut };
          })(),
          // The lead outlives the `announcePrefix` this terminal consumes; an error keeps that
          // `announcePrefix` (below), which is the lead then — never a second copy of it.
          ...(prefix !== "" && finalStatus !== "error" ? { queueLead: prefix } : {}),
        }
      : {}),
    ...(leaveTail ? QUEUE_FIELDS_CLEARED : {}),
    ...(deliveredNothing ? { error: DELIVERED_NOTHING_TEXT } : {}),
    // Consumed on success/abort; PRESERVED on error — a rebroadcast may
    // RESUME the merge and needs the pre-merge prefix (parent.text is by
    // then `original + partial`, unusable as a prefix).
    // `finalStatus`: a contentless delivery IS an error, and the rebroadcast
    // that can still repair it needs both the pre-merge prefix and the armed
    // window (the window is what lets a dead twin be replaced rather than
    // stacked — addPart).
    ...(finalStatus !== "error"
      ? {
          announcePrefix: undefined,
          announceReplayArmed: undefined,
          announceReplayRun: undefined,
        }
      : {}),
    liveText: undefined, // clear the legacy live field (optional → field removed)
    ...(error !== undefined ? { error } : {}),
    // Reuses the existing stable-code field (failDispatch codes live there
    // too) — the UI maps context_length/rate_limit/... to actionable labels.
    ...(finalErrorKind !== undefined ? { errorCode: finalErrorKind } : {}),
    // The turn's own verdict, stored WITH the turn. Written whenever the bridge
    // sent one — including on a success, which is the case the trace channel
    // most often skipped: `gateway_final` fires no pressure trace of its own, so
    // the ordinary terminal was computed and persisted nowhere.
    ...(finalizeCause !== undefined ? { finalizeCause } : {}),
    // A generation's terminal starts its OWN retry story (turnRetry writes it
    // right after this patch). Every reopen path clears the old one already; this
    // holds the rule for any path that forgets to.
    ...(message.status === "streaming"
      ? { autoRetry: undefined, autoRetryOutcome: undefined }
      : {}),
    updatedAt: Date.now(),
    // The FIRST terminal transition stamps the generation end. A same-status
    // re-finalize (redelivered final) or a late addPart may bump updatedAt
    // again, so the reply-duration UI reads THIS stable stamp, never
    // updatedAt (codex: duration must not grow with redeliveries).
    ...(message.finalizedAt === undefined ? { finalizedAt: Date.now() } : {}),
  });
  // Delete the live-text row WITH the lifecycle flip (same atomic mutation) so the
  // "streaming <=> row exists" invariant holds and the watchdog won't re-see it.
  if (stRow !== null) {
    await traceRegressionSummary(ctx, stRow, {
      runId: message.runId,
      streamStatus: finalStatus,
      endedBy: "finalize",
    });
    await ctx.db.delete(stRow._id);
  }
  await clearLiveActivity(ctx, messageId);
  // A COMPLETED reply stamps the chat's `lastAssistantAt` — the single signal
  // the sidebar consumes for the arrival flash / unread dot / reply sound
  // (multi-chat UX). Deliberately NOT on error/aborted: a failed turn already
  // paints its own error card, and "ding + unread" on a failure would read as
  // "a reply arrived". `updatedAt` (bumped at turn START) keeps ordering.
  // ONLY on the INITIAL streaming→complete transition: a redelivered
  // finalize(complete) passes the idempotence guard above (same-status
  // re-finalize is supported) and must NOT re-stamp — it would resurrect the
  // unread dot / replay the cue for a reply the user already saw (codex P2).
  // `finalStatus`, never `status`: a delivery that delivered nothing is a
  // failure — ringing the sidebar's arrival cue would announce a reply that
  // does not exist.
  if (finalStatus === "complete" && message.status === "streaming") {
    await ctx.db.patch(message.chatId, { lastAssistantAt: Date.now() });
  }
  // SSE transport (Phase 1): GC the message's stream chunks (bounded + self-scheduling
  // — a long turn can accumulate hundreds). Off the lifecycle path; best-effort.
  await ctx.scheduler.runAfter(0, internal.stream.deleteStreamChunksStep, {
    messageId,
    // Generation isolation: an announce merge may REOPEN this message right
    // after — this GC then races the new stream and must only ever delete
    // the CLOSED generation's chunks. Bounded by SEQ (exact by
    // construction: the reopened generation continues AFTER the closed
    // one's max — see the reopen's cursor-monotony seed), never by wall
    // clock (same-millisecond writes made a time bound ambiguous).
    beforeSeq: stRow?.chunkSeq ?? 1,
  });
  // The finalized text length — never the text itself.
  const finalLen = finalText.length;
  // The class this turn failed with — filtered through the platform's non-PHI
  // ALLOWLIST. `error` can carry raw gateway text (the schema says so), and a
  // trace must never contain content: an unrecognized value is dropped, and the
  // generic class still surfaces the failure. `errorKind` is curated but goes
  // through the same gate, so one contract governs both.
  const traceCode = (() => {
    const code = finalErrorKind ?? error ?? null;
    return code !== null && (KNOWN_ERROR_CODES as readonly string[]).includes(code)
      ? code
      : undefined;
  })();
  // A REVOKED CREDENTIAL — and every other provider-account refusal in
  // PER_AGENT_FAILURE_CAUSES (a permission, billing, an unknown model) — is fixed per agent,
  // on the gateway, by an operator: the anomaly
  // must say WHICH agent and which provider, or it names a cause nobody can act on. The
  // agent is the one that ran this turn (a room's routed agent, else the chat's own);
  // the provider is the one the gateway's re-authentication hint names, read from the
  // raw `error` before anything else — ids only, the sentence never leaves this mutation.
  const failedAgent =
    traceCode !== undefined && PER_AGENT_FAILURE_CAUSES.has(traceCode)
      ? await (async () => {
          if (message.routedAgentId) {
            return {
              agentId: message.routedAgentId,
              ...(message.routedInstanceName
                ? { instanceName: message.routedInstanceName }
                : {}),
            };
          }
          const owner = await ctx.db.get(message.chatId);
          return owner?.agentId
            ? {
                agentId: owner.agentId,
                ...(owner.instanceName ? { instanceName: owner.instanceName } : {}),
              }
            : undefined;
        })()
      : undefined;
  const authProvider =
    traceCode !== undefined && PER_AGENT_FAILURE_CAUSES.has(traceCode)
      ? (reauthProviderFromText(error) ?? undefined)
      : undefined;
  await traceStream(ctx, {
    phase: "finalize",
    chatId: message.chatId,
    runId: message.runId,
    messageId,
    streamStatus: finalStatus,
    textLen: finalLen,
    ...(traceCode !== undefined ? { errorCode: traceCode } : {}),
    ...(failedAgent !== undefined ? { failedAgent } : {}),
    ...(authProvider !== undefined ? { authProvider } : {}),
  });
  // LEGACY "gateway-preempted" turn (a zero-content real turn once ATTRIBUTED to a
  // delivery claiming the session — never proven; no production caller sets the flag
  // any more, only preemptRepark.test.ts does): re-park the outbox row for one
  // automatic re-dispatch. Kept until the
  // outbox fields are migrated out. BEFORE drainNextQueued so the (deleted) card and
  // the stamped row are settled when the drain reads the world; the row is HELD
  // `pending` at once (the queue's own busy blocker) and the delayed flip takes it
  // pending → queued, so this drain never promotes it.
  if (status === "aborted" && gatewayPreempted === true) {
    const fresh = await ctx.db.get(messageId);
    if (fresh !== null) {
      await maybeReparkPreemptedTurn(ctx, fresh, finalLen);
    }
  }
  // DROP the provider session BEFORE the drain, for the same reason the bridge clears
  // before it settles: the drain is what releases the next send, and a send that reads
  // the slot after this point must not find a session whose run may never have stopped.
  await dropUntrustedProviderSession(
    ctx,
    message.chatId,
    clearProviderSession,
    false,
    recoverableSession === true ? messageId : null,
    boundInstanceName,
  );
  // The turn ended → the chat is now idle. Dispatch the next QUEUED send (if
  // any) — the engine of mid-turn message serialization (Phase 1).
  await drainNextQueued(ctx, message.chatId);

  // TRANSIENT gateway session-init conflict (errorKind minted by the bridge
  // classifier) on a ZERO-content turn → schedule the bounded auto-retry
  // (turnRetry.ts: the system does the delete+regenerate the user would do by
  // hand). AFTER drainNextQueued on purpose: if a queued follow-up just
  // drained, the chat is busy and the retry stands down (checked inside).
  //
  if (status === "error") {
    const fresh = await ctx.db.get(messageId);
    if (fresh !== null) {
      await maybeScheduleTurnRetry(ctx, fresh, errorKind, finalLen);
    }
  }

  // A settle BY THE TRANSCRIPT (projection `on`) comes before the run's media: the file
  // jobs wait for them (`settleTurnEnd` `files`).
  await settleTurnEnd(ctx, message, { files: finalizeCause !== "transcript_settled", inferred: closeInferred });
  // The terminal transition really happened on THIS call (see the no-op returns
  // above): the ingest route traces only this case.
  return { transitioned: true as const };
}

/** How long a file-delivering service job (documentary fetch, conversion) whose answer the
 *  TRANSCRIPT settled waits for the run's media before it is correlated anyway — when no
 *  live terminal ever comes to do it (codex phase 4 pass 16). */
export const FILE_JOB_GRACE_MS = 2 * 60_000;
// The upload-in-flight bounds (lib/fileJobs, codex phase 4 passes 22–23).
export { FILE_JOB_MAX_DEFER_MS, UPLOAD_MARKER_MAX_MS } from "./lib/fileJobs";

/** How long the STATUS-dependent correlates of an answer whose outcome was only INFERRED
 *  (an idle read, no terminal of the run's own — `messages.closeInferred`) wait for the
 *  run's live terminal before they settle on what is known (codex phase 4 pass 25). */
export const STATUS_JOB_WAIT_MS = 5 * 60_000;

/**
 * What a turn's END settles beyond its bubble — the service jobs' correlates (documentary
 * fetch, summarizer, curator, converter: each with its own job-identity guard), their
 * hidden-chat sweeps, and a regular chat's summarize check. Run by `finalizeMessageCore`
 * on its terminal transition, and by the projection for an answer BORN terminal from the
 * transcript's rows (lib/bubbleProjectionStore `executePlan`) — that answer never sees a
 * transition of its own (codex phase 4 pass 15). `message`: the answer as it was before
 * its terminal patch (its creation time dates the job); the correlates re-read it.
 *
 * `files: false` — an answer the TRANSCRIPT settled (codex phase 4 pass 16): its media
 * (a converted PDF, fetched documents) arrive with the LIVE run, after the rows. The
 * correlates that read parts or files wait: the live terminal that later finds the answer
 * terminal runs them (`settleFileJobs`), else a deferred check at FILE_JOB_GRACE_MS does.
 *
 * `inferred: true` — the answer's `complete` was only INFERRED (codex phase 4 pass 25):
 * the summarizer and curator correlates JUDGE the answer's status (a summary is stored,
 * a curation proposed, only from a `complete` answer), so they wait too — for the run's
 * live terminal (`settleStatusJobs`: a `complete` confirms, an `error` corrects), else a
 * bounded check at STATUS_JOB_WAIT_MS (`settleDeferredStatusJobs`). Their job identity
 * (the lock and its nonce) is left untouched meanwhile; they run exactly once.
 */
export async function settleTurnEnd(
  ctx: MutationCtx,
  message: Doc<"messages">,
  opts: { files: boolean; inferred?: boolean } = { files: true },
): Promise<void> {
  const chat = await ctx.db.get(message.chatId);
  if (opts.inferred === true && (chat?.kind === "summarizer" || chat?.kind === "curator")) {
    await ctx.db.patch(message._id, { statusJobsDeferred: true });
    await ctx.scheduler.runAfter(STATUS_JOB_WAIT_MS, internal.stream.settleDeferredStatusJobs, {
      messageId: message._id,
    });
  } else {
    await settleStatusJobsOf(ctx, chat, message);
  }
  if (opts.files) {
    await settleFileJobsOf(ctx, chat, message);
  } else if (chat?.kind === "documentary" || chat?.kind === "converter") {
    await ctx.scheduler.runAfter(FILE_JOB_GRACE_MS, internal.stream.settleDeferredFileJobs, {
      messageId: message._id,
      since: Date.now(),
    });
  }
  // Hybrid rehydration: a REGULAR chat's finished turn may have accumulated enough
  // new content for a summarize job — check OUTSIDE this transaction (scheduled,
  // fire-and-forget; every guard in maybeScheduleSummarize fails quiet).
  if (chat && chat.kind === undefined) {
    await ctx.scheduler.runAfter(
      0,
      internal.chatSummaries.maybeScheduleSummarize,
      { chatId: chat._id },
    );
  }
}

/** The correlates that JUDGE the answer's status (summarizer, curator) — each guarded
 *  by its job's identity — and their cleanup of a reply that settled nothing.
 *  `finalizedView`: the answer as the job must judge it (a bounded check that knows the
 *  run failed — `settleDeferredStatusJobs`); otherwise re-read. */
async function settleStatusJobsOf(
  ctx: MutationCtx,
  chat: Doc<"chats"> | null,
  message: Doc<"messages">,
  finalizedView?: Doc<"messages">,
): Promise<void> {
  // Hybrid rehydration: a finished SUMMARIZE turn → store the reply as the target
  // chat's rolling summary. Same best-effort shape + late-finalize guard as the
  // documentary correlate above (an old released job's late reply must not
  // correlate against a NEWER job's lock).
  if (chat?.kind === "summarizer") {
    let settled = false;
    if (chat.pendingSummarize) {
      try {
        // `message` was read BEFORE this handler's finalize patch (status still
        // "streaming", text possibly stale) — re-read the FINALIZED doc, or every
        // successful summary would be misread as a failure (codex P2). The job
        // identity check (session-key nonce) lives INSIDE correlateSummarize.
        const finalized = finalizedView ?? (await ctx.db.get(message._id));
        if (finalized) {
          settled = await correlateSummarize(ctx, chat, finalized);
        }
      } catch (e) {
        console.error("[chatsum] correlate failed:", (e as Error)?.message ?? e);
      }
    }
    if (!settled) {
      // A LATE/FOREIGN reply that settled nothing (released job, or an old
      // cancelled job's reply arriving under a NEWER lock): it may hold a summary
      // of deleted content and no correlate will ever sweep it — schedule the
      // settled-rows cleanup (its internal guard protects a live job's rows).
      await ctx.scheduler.runAfter(
        0,
        internal.chatSummaries.cleanupSummarizerChat,
        { hiddenChatId: chat._id },
      );
    }
  }
  // Agent-file curation: a finished CURATOR turn → extract+validate the reply
  // into a PROPOSED revision (never a live write). Same best-effort shape +
  // FINALIZED re-read + nonce identity guard as the summarizer correlate above.
  if (chat?.kind === "curator") {
    let settled = false;
    if (chat.pendingCurate) {
      try {
        const finalized = finalizedView ?? (await ctx.db.get(message._id));
        if (finalized) {
          settled = await correlateCuration(ctx, chat, finalized);
        }
      } catch (e) {
        console.error("[curation] correlate failed:", (e as Error)?.message ?? e);
      }
    }
    if (!settled) {
      // A LATE/FOREIGN reply that settled nothing (released/stuck job, or a
      // stale nonce): it holds a COPY of the agent file — sweep the hidden
      // chat's rows or it lingers indefinitely (codex P2; summarizer twin).
      await ctx.scheduler.runAfter(
        0,
        internal.agentFileCuration.cleanupCuratorChat,
        { hiddenChatId: chat._id },
      );
    }
  }
}

/** The status-dependent correlates an INFERRED close deferred, now that the outcome is
 *  known: the run's live terminal confirmed or corrected it, or the bounded check
 *  decided. Exactly once (the mark goes first). */
export async function settleStatusJobs(
  ctx: MutationCtx,
  messageId: Id<"messages">,
  outcome?: "error",
): Promise<void> {
  const message = await ctx.db.get(messageId);
  if (message === null || message.statusJobsDeferred !== true) return;
  await ctx.db.patch(messageId, { statusJobsDeferred: undefined });
  const fresh = (await ctx.db.get(messageId))!;
  const chat = await ctx.db.get(message.chatId);
  await settleStatusJobsOf(ctx, chat, fresh, outcome === "error" ? { ...fresh, status: "error" } : fresh);
}

/**
 * NO LIVE TERMINAL CAME for an answer whose `complete` was inferred (the bridge went away,
 * the frame was lost): its deferred status jobs settle on what the TRANSCRIPT knows by now.
 * A terminal the run table recorded since (an `error`, `timeout` or `aborted` read from the
 * rows or a later frame) fails the job; otherwise the transcript's own verdict stands —
 * the gateway reports a session idle only once the run's terminal row is queryable, and
 * no error row was read. Either way the job's lock is released: it never stays stuck.
 */
export const settleDeferredStatusJobs = internalMutation({
  args: { messageId: v.id("messages") },
  handler: async (ctx, { messageId }) => {
    const message = await ctx.db.get(messageId);
    if (message === null || message.statusJobsDeferred !== true) return;
    let failed = false;
    if (message.closeInferred === true && message.runId !== undefined) {
      const runId = message.runId;
      const runs = await ctx.db
        .query("transcriptRuns")
        .withIndex("by_chat_run", (q) => q.eq("chatId", message.chatId).eq("runId", runId))
        .take(4);
      failed = runs.some((r) => r.status === "error" || r.status === "timeout" || r.status === "aborted");
    }
    await settleStatusJobs(ctx, messageId, failed ? "error" : undefined);
  },
});

/** The file-delivering service jobs' end (documentary fetch, conversion): their
 *  correlates — each guarded by its job's identity, so running it again after the job
 *  settled does nothing — and the hidden chat's sweep of a job they settled. */
async function settleFileJobsOf(
  ctx: MutationCtx,
  chat: Doc<"chats"> | null,
  message: Doc<"messages">,
): Promise<void> {
  // L2: a finished DOCUMENTARY fetch turn → correlate the returned files back to
  // the source reply's references. Best-effort: a correlation failure must NEVER
  // break the turn lifecycle. GUARD: only correlate when THIS finalizing message is
  // the reply to the CURRENT fetch. If an earlier fetch was declared stuck + released
  // and a NEW one started, a LATE finalize of the OLD gateway run must not correlate
  // against the new fetch's rows / clear its lock. The old run's assistant message
  // was created when it streamed (before the new fetch's dispatch), so its
  // _creationTime is strictly BEFORE the current pendingFetch.createdAt.
  // (chatFork's one-shot rehydration flag is NOT consumed here: finalize
  // over/under-approximates delivery — a Hermes WS submit-failure finalizes
  // an error row though nothing was delivered, and the stuck-stream watchdog
  // terminates rows without this mutation. The dispatch consumes it at the
  // gateway-ACK point instead: bridge.consumeForkRehydration.)
  if (
    chat?.kind === "documentary" &&
    chat.pendingFetch &&
    message._creationTime >= chat.pendingFetch.createdAt
  ) {
    try {
      await correlateDocumentaryFetch(ctx, chat, message);
    } catch (e) {
      console.error("[docfetch] correlate failed:", (e as Error)?.message ?? e);
    }
  }
  // Document conversion: a finished CONVERTER turn → the delivered PDF becomes
  // the source file's rendition (ready), else the rendition fails. Same
  // best-effort shape + FINALIZED re-read as the correlations above.
  if (chat?.kind === "converter") {
    if (chat.pendingConvert) {
      try {
        const finalized = await ctx.db.get(message._id);
        if (finalized) {
          await correlateConversion(ctx, chat, finalized);
        }
      } catch (e) {
        console.error("[convert] correlate failed:", (e as Error)?.message ?? e);
      }
    }
  }
  // A DOCUMENTARY or CONVERTER job settled by this finalize: sweep the hidden
  // chat's rows. What the job captured is held elsewhere (documentAttachments /
  // fileRenditions) and survives; the prompt, the reply and every other delivered
  // copy go. Scheduled (never inside this finalize), and a no-op while a newer job
  // holds the chat. A finalize that settled no job sweeps nothing: the next job's
  // settle takes its rows along.
  if (
    (chat?.kind === "documentary" && chat.pendingFetch) ||
    (chat?.kind === "converter" && chat.pendingConvert)
  ) {
    await ctx.scheduler.runAfter(0, internal.chatSummaries.sweepHiddenChat, {
      hiddenChatId: chat._id,
    });
  }
}

/** The file jobs of an answer the transcript settled, once its media had their chance:
 *  the live terminal that finds it terminal, or the deferred check. Only for such an
 *  answer, in a file-delivering service chat; the job guards make it idempotent. */
export async function settleFileJobs(ctx: MutationCtx, message: Doc<"messages">): Promise<void> {
  if (message.finalizeCause !== "transcript_settled") return;
  const chat = await ctx.db.get(message.chatId);
  if (chat?.kind !== "documentary" && chat?.kind !== "converter") return;
  // The job's identity, here where an answer may settle LATE: a conversion lock taken
  // after this answer was created is a NEWER job's, never this one's (the documentary
  // correlate carries the same guard).
  if (chat.kind === "converter" && (chat.pendingConvert === undefined || message._creationTime < chat.pendingConvert.createdAt)) {
    return;
  }
  await settleFileJobsOf(ctx, chat, message);
}

export const settleDeferredFileJobs = internalMutation({
  args: {
    messageId: v.id("messages"),
    /** When the wait began (bounds it: FILE_JOB_MAX_DEFER_MS). */
    since: v.optional(v.number()),
  },
  handler: async (ctx, { messageId, since }) => {
    const message = await ctx.db.get(messageId);
    if (message === null || message.status === "streaming") return;
    const now = Date.now();
    const began = since ?? now;
    // An upload into the answer is under way (codex phase 4 pass 22): judging the job now
    // would miss its file, and the cleanup could delete its destination mid-transfer.
    // Wait for it — never past the overall bound.
    const until = message.uploadsInFlightUntil;
    if (until !== undefined && until > now && now - began < FILE_JOB_MAX_DEFER_MS) {
      await ctx.scheduler.runAt(Math.min(until, began + FILE_JOB_MAX_DEFER_MS), internal.stream.settleDeferredFileJobs, {
        messageId,
        since: began,
      });
      return;
    }
    if (until !== undefined) await ctx.db.patch(messageId, { uploadsInFlightUntil: undefined });
    await settleFileJobs(ctx, message);
  },
});

/** The bridge starts an upload into `messageId` (projection `on` — bridge_ingest
 *  `getUploadUrl`): the answer is marked "upload in flight" for the window the bridge
 *  announced (capped). Bound to the proven instance; inert for a conversation that
 *  never stored transcript text. Expires on its own — a crashed bridge holds nothing. */
export const noteUploadStarted = internalMutation({
  args: { messageId: v.id("messages"), boundInstanceName: v.string(), windowMs: v.number() },
  handler: async (ctx, { messageId, boundInstanceName, windowMs }) => {
    const message = await ctx.db.get(messageId);
    if (message === null || message.role !== "assistant") return;
    if (message.boundInstance !== undefined && message.boundInstance !== boundInstanceName) return;
    if (!(await chatAllowsInstance(ctx, message.chatId, boundInstanceName))) return;
    const chat = await ctx.db.get(message.chatId);
    if (!transcriptStoredText(chat)) return;
    const until = Date.now() + Math.max(0, Math.min(windowMs, UPLOAD_MARKER_MAX_MS));
    if ((message.uploadsInFlightUntil ?? 0) >= until) return;
    await ctx.db.patch(messageId, { uploadsInFlightUntil: until });
  },
});

export const finalize = internalMutation({
  args: finalizeArgs,
  handler: finalizeMessageCore,
});

// Mirror the gateway's `sessions.describe` onto the chat so the header strip can
// surface the model / reasoning level / context meter (CHAT_UX_DESIGN Part 2.1).
// The bridge calls this (via the ingest httpAction) when it learns a turn's
// session meta. INTERNAL (not browser-callable). All fields optional + stamped
// with `updatedAt` — never holds secrets (model/level names are non-sensitive).
/**
 * Record the compaction VERDICT on the chat (G-08).
 *
 * A compaction that failed for good means the session never shrank: the next
 * turn is very likely to hit the context wall, and the counters the gauge shows
 * can look perfectly comfortable meanwhile. Persisted on the chat because it has
 * to PRE-ANNOUNCE the next turn — it deliberately outlives the turn that
 * observed it, and only a compaction that actually completed clears it.
 */
/**
 * Drop the session-scoped context state after the gateway session was ACTUALLY
 * replaced (G-08). Called from the reset ACTION's success path, never from the
 * mutation that schedules it: the bridge refuses a reset when a turn went live
 * in the schedule→execute window, and clearing eagerly would show a fresh,
 * un-warned session while the gateway still held the old, overfull one.
 */
export const clearSessionStateAfterReset = internalMutation({
  args: {
    chatId: v.id("chats"),
    /** When the reset was DISPATCHED. Anything observed at or after it belongs
     *  to the session that came next, not the one being cleared (codex P2): the
     *  panel does not reserve the chat, so a user can send — and that turn can
     *  write fresh meta — between the reset POST and this cleanup. */
    resetStartedAt: v.number(),
    /** When the gateway CONFIRMED the reset. The two instants answer different
     *  questions and a single one cannot do both (codex P2): what to KEEP is
     *  decided by the dispatch time (protecting the new session's early writes),
     *  while the FENCE against later stragglers must sit at the completion —
     *  a background compaction of the OLD session can be received anywhere in
     *  between. Defaults to the dispatch time for an older caller. */
    resetCompletedAt: v.optional(v.number()),
    ...boundArg,
  },
  handler: async (
    ctx,
    { chatId, resetStartedAt, resetCompletedAt, boundInstanceName },
  ) => {
    const chat = await ctx.db.get(chatId);
    if (chat === null) return;
    await assertChatBound(ctx, chatId, boundInstanceName);
    const {
      // The compaction verdict…
      sessionOverfull,
      sessionOverfullAt,
      // …and every SESSION-DEPENDENT context measure with it: the warning also
      // fires when the gateway's own estimate exceeds its budget, and those
      // numbers describe the session that no longer exists. Kept, they would go
      // on saying "this no longer fits" about an empty session until the next
      // send refreshes them. Same set the fork drops.
      estimatedPromptTokens,
      promptBudgetBeforeReserve,
      overflowTokens,
      estimateAt,
      totalTokens,
      totalTokensFresh,
      activeTokens,
      activeTokensAt,
      estimatedCostUsd,
      // SESSION-SCOPED COUNTERS, and the reset is exactly where they must go. They are
      // floored by their own previous value in `setSessionMeta` — a deliberate guard
      // against out-of-order terminals — so leaving them here meant the NEW session's low
      // count stayed capped by the old session's maximum, and its compactions produced no
      // marker until it overtook a tally that no longer describes anything (raised in
      // review). The watermark goes with them: a fence that outlived its counters would
      // reject the new session's first reading as stale.
      compactionCount,
      apiCalls,
      contextPercent,
      activeSubagents,
      terminalFactsAt,
      ...rest
    } = chat.sessionMeta ?? {};
    void compactionCount;
    void apiCalls;
    void contextPercent;
    void activeSubagents;
    void terminalFactsAt;
    void sessionOverfull;
    void sessionOverfullAt;
    void estimatedPromptTokens;
    void promptBudgetBeforeReserve;
    void overflowTokens;
    void estimateAt;
    void totalTokens;
    void totalTokensFresh;
    void activeTokens;
    void activeTokensAt;
    // …but a value the NEXT session already wrote is kept: only what predates
    // the reset is dropped.
    const estimateIsNewer =
      estimateAt !== undefined && estimateAt >= resetStartedAt;
    const usageIsNewer =
      activeTokensAt !== undefined && activeTokensAt >= resetStartedAt;
    // The VERDICT is judged against the COMPLETION bound, the measures against
    // the DISPATCH one — deliberately different (codex P2). A verdict that
    // landed while the reset was in flight almost certainly belongs to the old
    // session, and a false "this no longer fits" is worse than a missing one:
    // the next compaction re-raises it. A missing GAUGE, by contrast, is worse
    // than a briefly stale one, and it self-heals on the next describe.
    const resetSettledAt = resetCompletedAt ?? resetStartedAt;
    const verdictIsNewer =
      sessionOverfullAt !== undefined && sessionOverfullAt > resetSettledAt;
    if (!estimateIsNewer) {
      void estimatedPromptTokens;
      void promptBudgetBeforeReserve;
      void overflowTokens;
      void estimateAt;
      void totalTokens;
      void totalTokensFresh;
      void estimatedCostUsd;
    }
    // The fence is stamped even when no verdict stood: a compaction event of the
    // OLD session may already be in flight, and it must not warn the new one.
    // Anchored at the reset's DISPATCH, the same instant the keeps compare to.
    await ctx.db.patch(chatId, {
      sessionMeta: {
        ...rest,
        ...(estimateIsNewer
          ? {
              ...(estimatedPromptTokens !== undefined
                ? { estimatedPromptTokens }
                : {}),
              ...(promptBudgetBeforeReserve !== undefined
                ? { promptBudgetBeforeReserve }
                : {}),
              ...(overflowTokens !== undefined ? { overflowTokens } : {}),
              estimateAt,
              // The COUNTERS come from the same describe as the estimate above
              // (codex P2): kept apart, the new session would show a fresh
              // estimate with no counter and no cost until the next refresh.
              ...(totalTokens !== undefined ? { totalTokens } : {}),
              ...(totalTokensFresh !== undefined ? { totalTokensFresh } : {}),
              ...(estimatedCostUsd !== undefined ? { estimatedCostUsd } : {}),
            }
          : {}),
        ...(usageIsNewer ? { activeTokens, activeTokensAt } : {}),
        ...(verdictIsNewer
          ? { sessionOverfull, sessionOverfullAt }
          : {}),
        // The fence only ever MOVES FORWARD (codex P2): two resets can settle out
        // of order, and letting the older one overwrite the newer fence would
        // re-open the window for a verdict observed in between.
        sessionResetAt: Math.max(
          resetCompletedAt ?? resetStartedAt,
          chat.sessionMeta?.sessionResetAt ?? 0,
        ),
      },
    });
  },
});

export const setSessionOverfull = internalMutation({
  args: {
    chatId: v.id("chats"),
    overfull: v.boolean(),
    /** Bridge observation time — the fence against a verdict observed BEFORE a
     *  session reset (codex P2). Absent on an older bridge: unfenced, as before. */
    observedAt: v.optional(v.number()),
    ...boundArg,
  },
  handler: async (ctx, { chatId, overfull, observedAt, boundInstanceName }) => {
    // A chat deleted between the HTTP authorization and this late POST is a
    // NO-OP, exactly like setSessionMeta — never a 403 (codex P3):
    // `chatAllowsInstance` returns false for a missing chat, so asserting first
    // turned a benign late compaction event into an authorization failure.
    const chat = await ctx.db.get(chatId);
    if (chat === null) return;
    await assertChatBound(ctx, chatId, boundInstanceName);
    const meta = chat.sessionMeta ?? {};
    // ORDERED BY OBSERVATION, in BOTH directions (codex P2). Verdicts travel as
    // independent fire-and-forget POSTs, so a stale one can land after a fresher
    // one — and a stale `false` erasing a real warning is exactly as wrong as a
    // stale `true` raising a false one. The watermark is the later of the last
    // applied verdict and the last session RESET (a verdict observed before the
    // reset describes the session the user threw away).
    if (beforeSessionReset(observedAt, meta.sessionResetAt)) return;
    const watermark = meta.sessionOverfullAt ?? 0;
    if (observedAt !== undefined && watermark > 0 && observedAt < watermark) {
      return;
    }
    if ((meta.sessionOverfull ?? false) === overfull) {
      // Same verdict: no display churn, but the WATERMARK still advances (codex
      // P2). Skipping it would leave the first all-clear unstamped, and an older
      // failure POST arriving afterwards — the exact reordering this guards
      // against — would then be accepted and re-raise the warning.
      if (observedAt !== undefined && observedAt > watermark) {
        await ctx.db.patch(chatId, {
          sessionMeta: { ...meta, sessionOverfullAt: observedAt },
        });
      }
      return;
    }
    await ctx.db.patch(chatId, {
      sessionMeta: {
        ...meta,
        sessionOverfull: overfull,
        // The watermark of the APPLIED verdict, whatever its value: recording it
        // only on a raise would leave a clear unordered.
        sessionOverfullAt: observedAt ?? Date.now(),
      },
    });
  },
});

/**
 * The session-meta fields ORDERED by an observation stamp of their own, in GROUPS — one
 * rule, one row per group, one loop. A write that CARRIES a group is judged by that
 * group's watermark and moves it; a write that carries none of it neither moves nor is
 * judged by it, and the record's fields it does not name travel through (a usage
 * snapshot never erases the knobs; a roster reported alone never erases the counters).
 * The clocks are not interchangeable: the knobs' stamp is the describe's, the roster's
 * is the gateway's ANSWER time — a describe held across a slow `models.list` is older
 * than the roster it rode with, and one clock for both discarded the very roster a config
 * change had just refreshed; the estimate block rides the describe's clock and is carried
 * by ANY stamped write, because a describe that carries no estimate says the gateway's
 * pre-prompt check did not run — an absence that must be able to win the ordering.
 */
type OrderedGroup = {
  readonly fields: readonly string[];
  /** Which incoming fields mean "this write carries the group", or `"stamped"`: any
   *  write with a stamp does. */
  readonly carriedBy: readonly string[] | "stamped";
  readonly stamp: string;
};
// `describedSession` rides with the knobs: it names the session they describe.
const KNOB_FIELDS = ["model", "modelProvider", "agentRuntime", "thinkingLevel", "thinkingDefault", "thinkingLevels", "reasoningLevel", "verboseLevel", "describedSession"] as const;
const KNOB_GROUP: OrderedGroup = { fields: KNOB_FIELDS, carriedBy: KNOB_FIELDS, stamp: "knobsAt" };
const ROSTER_GROUP: OrderedGroup = { fields: ["availableModels"], carriedBy: ["availableModels"], stamp: "rosterAt" };
// Who may act on the session and with what permissions: describe-sourced like the knobs,
// and ONE unit — a mode cleared on the gateway arrives as `permissionMode: null` with its
// `sessionRoot` absent, and that absence must apply with it. A write carrying none of
// them (a roster reported alone, a Hermes terminal) leaves them as they are.
const ACCESS_GROUP: OrderedGroup = { fields: SESSION_ACCESS_FIELDS, carriedBy: SESSION_ACCESS_FIELDS, stamp: "accessAt" };
const ESTIMATE_GROUP: OrderedGroup = {
  fields: ["estimatedPromptTokens", "promptBudgetBeforeReserve", "overflowTokens", "totalTokensFresh", "totalTokens", "contextTokens", "estimatedCostUsd"],
  carriedBy: "stamped",
  stamp: "estimateAt",
};

function numberOr(value: unknown): number | undefined {
  return typeof value === "number" ? value : undefined;
}

/** The group's contribution to the next meta (spread AFTER the incoming fields, so a key
 *  present here overrides), and whether the incoming fields were applied. */
function orderedGroup(
  group: OrderedGroup,
  prev: Record<string, unknown> | undefined,
  incoming: Record<string, unknown>,
  at: number | undefined,
): { fields: Record<string, unknown>; applied: boolean } {
  const carries = group.carriedBy === "stamped" ? at !== undefined : group.carriedBy.some((k) => incoming[k] !== undefined);
  const prevStamp = numberOr(prev?.[group.stamp]);
  const fields: Record<string, unknown> = {};
  if (carries && at !== undefined && prevStamp !== undefined && at < prevStamp) {
    // Older than the record: the record's fields win — every key set, absent ones as
    // `undefined`, so they OVERRIDE the incoming values.
    for (const k of group.fields) fields[k] = prev?.[k];
    fields[group.stamp] = prevStamp;
    return { fields, applied: false };
  }
  if (!carries) {
    // Not part of this write: what the record has and the write does not name travels
    // through, with the watermark.
    for (const k of group.fields) if (incoming[k] === undefined && prev?.[k] !== undefined) fields[k] = prev[k];
    if (prevStamp !== undefined) fields[group.stamp] = prevStamp;
    return { fields, applied: false };
  }
  // Carried and not older: the incoming fields apply (their absence included); the
  // watermark only moves forward, and an unstamped write leaves it where it is.
  const stamp = at !== undefined ? (prevStamp !== undefined ? Math.max(prevStamp, at) : at) : prevStamp;
  if (stamp !== undefined) fields[group.stamp] = stamp;
  return { fields, applied: true };
}

/** The write stamps a fresh publish always moves: equal on both sides only for a
 *  duplicate delivery, which is then compared in full. */
const WATERMARKS = ["knobsAt", "rosterAt", "estimateAt", "terminalFactsAt", "activeTokensAt", "accessAt"] as const;

export const setSessionMeta = internalMutation({
  args: {
    chatId: v.id("chats"),
    ...boundArg,
    meta: v.object({
      model: v.optional(v.string()),
      modelProvider: v.optional(v.string()),
      agentRuntime: v.optional(v.string()),
      thinkingLevel: v.optional(v.string()),
      thinkingDefault: v.optional(v.string()),
      thinkingLevels: v.optional(
        v.array(v.object({ id: v.string(), label: v.string() })),
      ),
      reasoningLevel: v.optional(v.string()),
      // The session key the describe answered for — stored as a digest only.
      describedSessionKey: v.optional(v.string()),
      availableModels: v.optional(
        v.array(v.object({ id: v.string(), label: v.string() })),
      ),
      availableModelsOwner: v.optional(v.string()),
      rosterObservedAt: v.optional(v.number()),
      verboseLevel: v.optional(v.string()),
      totalTokens: v.optional(v.number()),
      contextTokens: v.optional(v.number()),
      estimatedCostUsd: v.optional(v.number()),
      // Honest-gauge inputs (see schema): the freshness flag for the counter
      // above, and the gateway's own pre-prompt budget assessment. All optional
      // and additive — an older bridge simply never sends them.
      totalTokensFresh: v.optional(v.boolean()),
      estimatedPromptTokens: v.optional(v.number()),
      promptBudgetBeforeReserve: v.optional(v.number()),
      overflowTokens: v.optional(v.number()),
      // Hermes reports these on its terminal and Atrium used to drop them. The gauge is
      // the user-visible consequence: a compaction the thread never mentions, and an
      // occupancy figure the gateway computed that nobody compared with ours.
      compactionCount: v.optional(v.number()),
      contextPercent: v.optional(v.number()),
      activeSubagents: v.optional(v.number()),
      apiCalls: v.optional(v.number()),
      // Who may act on the session, and with what permissions (lib/sessionAccess.ts).
      // `permissionMode: null` = the session sets none; absent = not reported.
      visibility: v.optional(v.string()),
      sharingRole: v.optional(v.string()),
      permissionMode: v.optional(v.union(v.string(), v.null())),
      permissionModePending: v.optional(v.boolean()),
      sessionRoot: v.optional(v.string()),
      observedAt: v.optional(v.number()),
    }),
  },
  handler: async (ctx, { chatId, meta, boundInstanceName }) => {
    // A chat deleted between the gateway event and this POST stays a NO-OP
    // (the pre-existing contract) — never a 403 (codex P2).
    if ((await ctx.db.get(chatId)) === null) return;
    // ATOMIC cross-gateway barrier.
    await assertChatBound(ctx, chatId, boundInstanceName);
    const chat = await ctx.db.get(chatId);
    if (chat === null) return; // chat gone (e.g. deleted mid-turn) — nothing to do
    // Preserve the bridge's per-turn activeTokens stamp across sessions.get
    // refreshes — UNLESS this refresh, OBSERVED AFTER the stamp, describes a
    // NEW session: its cumulative counter FELL below the previous values, or
    // it carries no counter at all (a fresh session's describe legitimately
    // omits usage). Snapshots and stamps travel as independent
    // fire-and-forget POSTs, so a PRE-turn snapshot landing late must never
    // outrank the newer stamp (codex P2 ×2): ordering comes from the
    // bridge-stamped observedAt; a legacy snapshot without one only drops
    // the stamp on the conservative counter-fell signal.
    const { observedAt: metaAt, rosterObservedAt, describedSessionKey, ...metaFields } = meta;
    // The session these facts describe, named by a digest (never the key) and only under
    // the instance the serving bridge is bound to: without it the facts name no session.
    const metaRest =
      describedSessionKey !== undefined && boundInstanceName !== undefined
        ? { ...metaFields, describedSession: await sessionDigest(boundInstanceName, describedSessionKey) }
        : metaFields;
    const prev = chat.sessionMeta;
    const incoming = metaRest as Record<string, unknown>;
    const record = prev as Record<string, unknown> | undefined;
    const knobs = orderedGroup(KNOB_GROUP, record, incoming, metaAt);
    // THE ROSTER'S OWNER. The picker must offer the models of the agent whose knobs it
    // shows, so the current owner is the owner of the latest KNOBS write accepted (the
    // turn's agent, as described), and a roster counts for the current owner only:
    // another agent's answer landing late — a turn routed elsewhere meanwhile, a slow
    // re-ask — is ignored, whatever its stamp; an owner change starts the roster from a
    // clean slate (its watermark included), and a write with no roster keeps the one on
    // record for the same owner only. An owner unknown on either side (an older bridge)
    // takes part in no such rule.
    // Only a STAMPED write declares the owner (a describe-sourced publish; a roster
    // reported alone is unstamped and names the owner it was asked for, never a new
    // current one), and it is judged by the knobs' own clock — not by whether this
    // particular describe happened to carry a knob field, which a session with no model
    // set legitimately does not.
    const owner = typeof incoming.availableModelsOwner === "string" ? incoming.availableModelsOwner : undefined;
    const prevOwner = typeof record?.availableModelsOwner === "string" ? record.availableModelsOwner : undefined;
    const prevKnobsAt = numberOr(record?.knobsAt);
    const knobsClockStale = metaAt !== undefined && prevKnobsAt !== undefined && metaAt < prevKnobsAt;
    const ownerNow = metaAt !== undefined && owner !== undefined && !knobsClockStale ? owner : prevOwner;
    const ownerChanged = ownerNow !== undefined && prevOwner !== undefined && ownerNow !== prevOwner;
    const foreign = owner !== undefined && ownerNow !== undefined && owner !== ownerNow;
    const rosterRecord = ownerChanged ? { ...record, availableModels: undefined, rosterAt: undefined } : record;
    const keepRoster: Record<string, unknown> = foreign
      ? { availableModels: rosterRecord?.availableModels, rosterAt: rosterRecord?.rosterAt }
      : // The roster's stamp is its own (the gateway's answer); an older bridge that
        // sends one clock is ordered by the describe's.
        orderedGroup(ROSTER_GROUP, rosterRecord, incoming, rosterObservedAt ?? metaAt).fields;
    keepRoster.availableModelsOwner = ownerNow;
    const keepKnobs = knobs.fields;
    // RESET FENCE (codex P2): a describe snapshot OBSERVED BEFORE the user reset
    // this conversation describes the session they threw away. Landing after the
    // reset it would restore the old estimate and budget — and immediately
    // re-raise the "no longer fits" warning on a brand-new, empty session.
    if (beforeSessionReset(metaAt, prev?.sessionResetAt)) return;
    const stampAt = prev?.activeTokensAt;
    const metaIsNewer =
      metaAt !== undefined && (stampAt === undefined || metaAt > stampAt);
    const counterFell =
      meta.totalTokens != null &&
      ((prev?.totalTokens != null && meta.totalTokens < prev.totalTokens) ||
        (prev?.activeTokens != null && meta.totalTokens < prev.activeTokens));
    const dropStamp =
      metaAt !== undefined
        ? metaIsNewer && (counterFell || meta.totalTokens == null)
        : counterFell;
    const keepActive =
      prev?.activeTokens !== undefined && !dropStamp
        ? {
            activeTokens: prev.activeTokens,
            ...(prev.activeTokensAt !== undefined
              ? { activeTokensAt: prev.activeTokensAt }
              : {}),
          }
        : dropStamp && metaAt !== undefined
          ? // The stamp is CLEARED but its watermark survives at the
            // snapshot's observation time: a stale end-of-turn POST from the
            // DEAD session still in flight (observedAt < metaAt) must keep
            // losing the ordering check — without this it would resurrect
            // the old session's fill (codex P2).
            { activeTokensAt: metaAt }
          : prev?.activeTokensAt !== undefined
            ? // No active value to carry, but a watermark exists (a prior
              // drop, or a stampless refresh after one): it must survive
              // EVERY later snapshot until a fresh active observation
              // replaces it — dropping it here would re-admit the dead
              // session's in-flight POST one refresh later (codex P2).
              {
                activeTokensAt:
                  metaAt !== undefined && metaAt > prev.activeTokensAt
                    ? metaAt
                    : prev.activeTokensAt,
              }
            : {};
    // BUDGET-ESTIMATE ordering (codex P1): the describe-sourced block, ONE unit under
    // the describe's clock — the freshness flag and the counters it qualifies included,
    // so a recent "this is fresh" is never paired with an old number — and the cost
    // figure with it, which had no watermark at all (an older describe landing late
    // showed an older cost until the next turn).
    const estimateFields = orderedGroup(ESTIMATE_GROUP, record, incoming, metaAt).fields;
    const accessFields = orderedGroup(ACCESS_GROUP, record, incoming, metaAt).fields;
    // TERMINAL FACTS, ordered and monotonic (G-50, raised in review).
    //
    // These four arrive on a turn's TERMINAL, off the ordered chain and un-awaited, so two
    // reports can land inverted. Without a guard that walks `compactionCount` BACKWARDS —
    // a session that compacted three times reported as having compacted twice — which is
    // worse than not recording it at all, because it reads as authoritative.
    //
    // Two different kinds of fact, so two different rules:
    //  * `compactionCount` / `apiCalls` are CUMULATIVE for the session: they can only
    //    grow, so the floor is the previous value and no clock is needed.
    //  * `contextPercent` / `activeSubagents` are POINT-IN-TIME: they legitimately fall,
    //    so they take the observation watermark instead.
    const prevFacts = prev ?? {};
    const monotonic = <K extends "compactionCount" | "apiCalls">(k: K) => {
      const incoming = (metaRest as Record<string, unknown>)[k];
      const before = (prevFacts as Record<string, unknown>)[k];
      if (typeof incoming !== "number") {
        return before !== undefined ? { [k]: before } : {};
      }
      return { [k]: typeof before === "number" ? Math.max(before, incoming) : incoming };
    };
    const factsAt = prevFacts.terminalFactsAt;
    const staleFacts =
      metaAt !== undefined && factsAt !== undefined && metaAt < factsAt;
    const pointInTime = <K extends "contextPercent" | "activeSubagents">(k: K) => {
      // An older report keeps whatever the fresher one established.
      const before = (prevFacts as Record<string, unknown>)[k];
      const incoming = (metaRest as Record<string, unknown>)[k];
      if (staleFacts) return before !== undefined ? { [k]: before } : {};
      if (incoming !== undefined) return { [k]: incoming };
      return before !== undefined ? { [k]: before } : {};
    };
    const terminalFacts = {
      ...monotonic("compactionCount"),
      ...monotonic("apiCalls"),
      ...pointInTime("contextPercent"),
      ...pointInTime("activeSubagents"),
      // Kept even when this report carried none, for the same reason the estimate
      // watermark is: a later ABSENCE must still be able to win the ordering.
      ...(metaAt !== undefined && !staleFacts
        ? { terminalFactsAt: metaAt }
        : factsAt !== undefined
          ? { terminalFactsAt: factsAt }
          : {}),
    };
    // A RISE in the compaction count is a compaction the thread must SHOW. This is the
    // whole reason the count is worth reading: Atrium's live marker rides a
    // `status.update` that upstream broadcasts `dropIfSlow`, so a slow consumer never
    // learns the session forgot half its history. Storing the number without acting on it
    // would have been the same mistake as saving text nobody renders.
    const before = (prevFacts as { compactionCount?: number }).compactionCount;
    const after = (terminalFacts as { compactionCount?: number }).compactionCount;
    if (
      typeof after === "number" &&
      typeof before === "number" &&
      after > before
    ) {
      await noteCountedCompactions(ctx, chatId, after - before);
    }
    const next = {
        ...metaRest,
        ...keepRoster,
        ...keepKnobs,
        ...keepActive,
        ...estimateFields,
        ...accessFields,
        ...terminalFacts,
        // The compaction VERDICT belongs to setSessionOverfull and to nothing
        // else: this meta refresh rebuilds the object from scratch, so without
        // carrying it forward an ordinary describe (every send) would erase the
        // warning right before the turn it exists to pre-announce (codex P2).
        ...(prev?.sessionOverfull !== undefined
          ? { sessionOverfull: prev.sessionOverfull }
          : {}),
        // The WATERMARK travels independently of the verdict (codex P2): the
        // first all-clear stamps a watermark while leaving `sessionOverfull`
        // absent, and dropping it here would let an older `true` POST arrive
        // afterwards against a zero watermark and re-raise the warning the
        // fresher verdict had just cleared.
        ...(prev?.sessionOverfullAt !== undefined
          ? { sessionOverfullAt: prev.sessionOverfullAt }
          : {}),
        // …and the reset FENCE with it: dropped, a late verdict from the old
        // session would be admitted on the very next refresh.
        ...(prev?.sessionResetAt !== undefined
          ? { sessionResetAt: prev.sessionResetAt }
          : {}),
        updatedAt: Date.now(),
    };
    // A DUPLICATE delivery is not written (the writer re-POSTs what it could not
    // confirm): identical with the watermarks included — a fresh publish always moves
    // one, so the stamps are compared first and the full content (sorted keys, without
    // the write stamp, which would differ by construction) only when they all agree.
    const nextRecord = next as Record<string, unknown>;
    if (
      record !== undefined &&
      WATERMARKS.every((k) => record[k] === nextRecord[k]) &&
      stableJson({ ...prev, updatedAt: 0 }) === stableJson({ ...next, updatedAt: 0 })
    ) {
      return;
    }
    await ctx.db.patch(chatId, { sessionMeta: next });
  },
});

/** Per-turn REAL window usage (the bridge's post-usage snapshot at turn end):
 *  merged into sessionMeta so the context gauge shows the window fill, not
 *  the session-cumulative counter (859% prod report). */
export const setSessionActiveTokens = internalMutation({
  args: {
    chatId: v.id("chats"),
    ...boundArg,
    activeTokens: v.number(),
    // Bridge observation time: fire-and-forget POSTs of two rapid turns can
    // land out of order — the stale one must lose (codex P2).
    observedAt: v.optional(v.number()),
  },
  handler: async (ctx, { chatId, activeTokens, observedAt, boundInstanceName }) => {
    const chat = await ctx.db.get(chatId);
    if (chat === null) return;
    // ATOMIC cross-gateway barrier.
    await assertChatBound(ctx, chatId, boundInstanceName);
    const prevAt = chat.sessionMeta?.activeTokensAt;
    if (observedAt !== undefined && prevAt !== undefined && observedAt <= prevAt) {
      return; // an older observation arriving late must not overwrite
    }
    // RESET FENCE (codex P2), same rule as setSessionMeta: a measure of the
    // session the user just threw away must not describe the fresh one.
    if (beforeSessionReset(observedAt, chat.sessionMeta?.sessionResetAt)) return;
    // The pre-prompt ESTIMATE describes the turn that was about to run — this
    // write is the MEASURE of the turn that just finished, so it supersedes it.
    // Leaving the estimate in place would pin the gauge to a stale pre-turn figure
    // for the rest of the session, exactly after a big message or a long reply
    // (codex P1). The next `sessions.describe` re-supplies a current estimate.
    // The pre-prompt ESTIMATE describes the turn that was about to run; this write
    // is the MEASURE of the turn that just finished, so it supersedes it. Leaving
    // it in place would pin the gauge to a stale pre-turn figure for the rest of
    // the session, right after a big message or a long reply.
    // …but ONLY when this measure is the more recent of the two. The usage
    // watermark does not settle this on its own: a describe whose counter did not
    // fall CARRIES THE PREVIOUS stamp forward (see `keepActive` in
    // `setSessionMeta`) rather than advancing it to its own observation time, so
    // from the second turn on a late post-turn POST clears the ordering check and
    // would erase the estimate a NEWER describe had just written — pinning the
    // gauge to a pre-compaction figure exactly when an overflow is brewing (codex
    // P1). The estimate keeps its own clock, so compare against that clock.
    const estimateSurvives =
      observedAt !== undefined &&
      chat.sessionMeta?.estimateAt !== undefined &&
      chat.sessionMeta.estimateAt > observedAt;
    const {
      estimatedPromptTokens: _staleEstimate,
      promptBudgetBeforeReserve: _staleBudget,
      overflowTokens: _staleOverflow,
      estimateAt: _previousEstimateAt,
      ...metaWithoutEstimate
    } = chat.sessionMeta ?? {};
    // The clear ADVANCES the watermark instead of dropping it (codex P1): a
    // describe delayed past this write would otherwise look current and
    // resurrect the estimate we just superseded. Keep the later of the two.
    const clearedEstimateAt =
      observedAt !== undefined
        ? _previousEstimateAt !== undefined && _previousEstimateAt > observedAt
          ? _previousEstimateAt
          : observedAt
        : _previousEstimateAt;
    await ctx.db.patch(chatId, {
      sessionMeta: {
        ...metaWithoutEstimate,
        // A newer describe's assessment outlives this older measure; the measure
        // itself still lands (it is real, and the gauge prefers the estimate).
        ...(estimateSurvives
          ? {
              estimatedPromptTokens: _staleEstimate,
              promptBudgetBeforeReserve: _staleBudget,
              overflowTokens: _staleOverflow,
            }
          : {}),
        activeTokens,
        ...(observedAt !== undefined ? { activeTokensAt: observedAt } : {}),
        ...(clearedEstimateAt !== undefined
          ? { estimateAt: clearedEstimateAt }
          : {}),
        updatedAt: Date.now(),
      },
    });
  },
});

// SESSION RE-HYDRATION (see docs/SESSION_CONTINUITY_DESIGN.md + #61 follow-up).
// OpenClaw sessions are ephemeral (daily/idle reset, compaction); our webchat
// displays the FULL conversation. When the bridge detects a FRESH/rolled OpenClaw
// session (`sessions.describe.session.systemSent === false`) it asks for this
// bounded, display-of-prior-turns block and PREPENDS it to the new `chat.send`
// message — so the model's context matches what the user sees. We are the source
// of truth for the conversation; this re-grounds the gateway from it.
//
// V1 is TEXT-ONLY: earlier image/file turns survive only as their text trace
// (filenames/captions), not re-uploaded media — an accepted v1 cut.
//
// Budget: bounded by the chat's known context window (`sessionMeta.contextTokens`)
// minus a reserve, keeping the MOST RECENT turns (older turns dropped with a
// notice). Only `complete` user/assistant turns with text are included; the
// current turn (`excludeMessageId`) and streaming/empty rows are skipped.
//
// SEVERAL AGENTS. When more than one agent answered in the window — or the chat is
// per-turn routed — each assistant turn is labelled with the agent that wrote it
// (lib/rehydration attributeHistoryAgents: the thread's own attribution rule). A
// single-agent chat renders exactly as before. `forAgent` names the READER: its own
// replies say so, and the header states which agent it is. `sinceLastReplyOf` asks
// only for what that agent has not seen — the turns after its last complete reply —
// for a session that is warm but missed the other agents' turns. `maxChars` lowers
// the budget for a caller that knows its room is smaller.
const agentRefArg = v.object({ instanceName: v.string(), agentId: v.string() });

/** Below this, a history block is too small to ground anything: none is sent. */
export const MIN_REHYDRATION_CHARS = 500;

/** How many turns addressed to an agent are examined, newest first, when its last
 *  reply lies before the tail a history is built from; and how far past a turn its
 *  reply is looked for. Bounds, not guesses: a longer run of failed turns reads as
 *  "never replied" (the full history is then sent, as before this search existed). */
const SINCE_TURN_SCAN = 64;
// Past a turn, in CREATION order, before its replies: every send queued while it was
// answered (created first, placed after it — lib/messageOrder), then the replies of
// every agent the turn was addressed to.
const REPLY_LOOKAHEAD = MAX_QUEUED_PER_CHAT + MAX_ADDRESSED_AGENTS + 8;
/** How far back a window-opening reply's question is looked for. */
const TURN_LOOKBACK = 20;

type Stamped = Pick<Doc<"messages">, "routedInstanceName" | "routedAgentId">;
function stampOf(m: Stamped): HistoryAgentRef | null {
  return m.routedInstanceName && m.routedAgentId
    ? { instanceName: m.routedInstanceName, agentId: m.routedAgentId }
    : null;
}

/** The stamp of the user turn `first` answers (null: unstamped, none, or beyond the
 *  lookback — the primary then applies, the thread's own rule). */
async function precedingTurnAgent(
  ctx: QueryCtx,
  chatId: Id<"chats">,
  first: Doc<"messages">,
): Promise<HistoryAgentRef | null> {
  // CORRELATION FIRST: a reply names the row it was dispatched from, and the row its
  // question. A creation-order window guesses — the sends queued while the reply was
  // written are created before it and fill that window (pass 15).
  const asked = await questionOfReply(ctx, first);
  if (asked !== undefined) return asked === null ? null : stampOf(asked);
  // A reply without that provenance (older data, a spontaneous delivery): bounded walk.
  const before = await ctx.db
    .query("messages")
    .withIndex("by_chat", (q) => q.eq("chatId", chatId).lte("_creationTime", first._creationTime))
    .order("desc")
    .take(TURN_LOOKBACK + 1);
  const turn = before
    .filter((m) => m._id !== first._id && compareOrder(m, first) < 0)
    .sort((a, b) => compareOrder(b, a))
    .find((m) => m.role === "user");
  return turn === undefined ? null : stampOf(turn);
}

/** The question a reply was dispatched for, through its outbox row: the message, null
 *  when the row names none, undefined when the reply carries no usable provenance. */
async function questionOfReply(
  ctx: QueryCtx,
  reply: Doc<"messages">,
): Promise<Doc<"messages"> | null | undefined> {
  if (reply.dispatchOutboxId === undefined) return undefined;
  const rowId = ctx.db.normalizeId("outbox", reply.dispatchOutboxId);
  const row = rowId === null ? null : await ctx.db.get(rowId);
  if (row === null || row.messageId === undefined) return undefined;
  const question = await ctx.db.get(row.messageId);
  return question !== null && question.role === "user" ? question : undefined;
}

/** The replies dispatched from a user turn's own rows (newest rows first: a regenerate
 *  appends its generation, and the replies of older ones were deleted with them). */
async function repliesOfTurn(
  ctx: QueryCtx,
  turn: Doc<"messages">,
): Promise<Doc<"messages">[]> {
  const rows = await ctx.db
    .query("outbox")
    .withIndex("by_message", (q) => q.eq("messageId", turn._id))
    .order("desc")
    .take(MAX_ADDRESSED_AGENTS + 8);
  const out: Doc<"messages">[] = [];
  for (const row of rows) {
    for (const m of await ctx.db
      .query("messages")
      .withIndex("by_dispatch_outbox", (q) => q.eq("dispatchOutboxId", String(row._id)))
      .take(4)) {
      if (m.role === "assistant") out.push(m);
    }
  }
  return out;
}

/**
 * The agent's newest COMPLETE reply lying before the rows already read (`read`, the
 * oldest of which is `oldest`), by the thread's attribution rule: an assistant message
 * stamped with the agent, or one answering a user turn stamped with it — or, when the
 * agent is the chat's PRIMARY, an unstamped one (unstamped ⇒ the current primary, which
 * chatAgents.pinUnroutedBatch keeps true). Found through `by_chat_routed_instance_agent`,
 * never a scan of the thread.
 */
async function lastReplyBefore(
  ctx: QueryCtx,
  chat: Doc<"chats">,
  agent: HistoryAgentRef,
  oldest: Doc<"messages">,
  read: ReadonlyArray<Doc<"messages">>,
): Promise<Doc<"messages"> | null> {
  const readIds = new Set(read.map((m) => String(m._id)));
  const key = historyAgentKey(agent);
  const isPrimary = chat.instanceName === agent.instanceName && chat.agentId === agent.agentId;
  const stamped = await ctx.db
    .query("messages")
    .withIndex("by_chat_routed_instance_agent", (q) =>
      q
        .eq("chatId", chat._id)
        .eq("routedInstanceName", agent.instanceName)
        .eq("routedAgentId", agent.agentId)
        .lte("_creationTime", oldest._creationTime),
    )
    .order("desc")
    .take(SINCE_TURN_SCAN);
  const unstamped = isPrimary
    ? (
        await ctx.db
          .query("messages")
          .withIndex("by_chat_routed_instance_agent", (q) =>
            q
              .eq("chatId", chat._id)
              .eq("routedInstanceName", undefined)
              .eq("routedAgentId", undefined)
              .lte("_creationTime", oldest._creationTime),
          )
          .order("desc")
          .take(SINCE_TURN_SCAN)
      ).filter((m) => m.role === "user")
    : [];
  const candidates = [...stamped, ...unstamped]
    .filter((m) => !readIds.has(String(m._id)))
    .sort((a, b) => compareOrder(b, a));
  for (const c of candidates) {
    if (c.role === "assistant") {
      if (c.status === "complete") return c;
      continue;
    }
    if (c.role !== "user") continue;
    // The replies to this turn, by CORRELATION first: the replies dispatched from its
    // own rows (newest rows first — the current generation's).
    const correlated = await repliesOfTurn(ctx, c);
    let reply: Doc<"messages"> | null = null;
    for (const m of correlated.sort((a, b) => compareOrder(a, b))) {
      if (m.status !== "complete") continue;
      const by = stampOf(m) ?? stampOf(c) ?? (isPrimary ? agent : null);
      if (by !== null && historyAgentKey(by) === key) reply = m;
    }
    if (reply !== null) return reply;
    // …else, for replies without that provenance: after it, up to the next user turn.
    const after = await ctx.db
      .query("messages")
      .withIndex("by_chat", (q) => q.eq("chatId", chat._id).gte("_creationTime", c._creationTime))
      .take(REPLY_LOOKAHEAD);
    for (const m of after
      .filter((m) => m._id !== c._id && compareOrder(m, c) > 0)
      .sort((a, b) => compareOrder(a, b))) {
      if (m.role === "user") break;
      if (m.role !== "assistant" || m.status !== "complete") continue;
      const by = stampOf(m) ?? stampOf(c) ?? (isPrimary ? agent : null);
      if (by !== null && historyAgentKey(by) === key) reply = m;
    }
    if (reply !== null) return reply;
  }
  return null;
}

/** Is there any message strictly between `from` and `to` that `read` does not hold? */
async function messagesBetween(
  ctx: QueryCtx,
  chatId: Id<"chats">,
  from: Doc<"messages">,
  to: Doc<"messages">,
  read: ReadonlyArray<Doc<"messages">>,
): Promise<boolean> {
  const readIds = new Set(read.map((m) => String(m._id)));
  const rows = await ctx.db
    .query("messages")
    .withIndex("by_chat", (q) =>
      q
        .eq("chatId", chatId)
        .gte("_creationTime", from._creationTime)
        .lte("_creationTime", to._creationTime),
    )
    .take(read.length + 2);
  return rows.some((m) => m._id !== from._id && !readIds.has(String(m._id)));
}

export const rehydrationContext = internalQuery({
  args: {
    chatId: v.id("chats"),
    excludeMessageId: v.optional(v.id("messages")),
    forAgent: v.optional(agentRefArg),
    sinceLastReplyOf: v.optional(agentRefArg),
    maxChars: v.optional(v.number()),
    ...boundArg,
  },
  handler: async (
    ctx,
    { chatId, excludeMessageId, boundInstanceName, forAgent, sinceLastReplyOf, maxChars },
  ): Promise<{
    history: string | null;
    turnCount: number;
    // Additive (hybrid rehydration): content-free counters for the bridge's
    // `openclaw.rehydrate` trace. Older bridges ignore them.
    summaryUsed: boolean;
    summaryChars: number;
    /** Present only when `sinceLastReplyOf` was asked: whether that agent's last
     *  reply was found (false = the full history was composed instead). */
    sinceFound?: boolean;
  }> => {
    // Cross-gateway READ barrier: the rebuilt history is chat CONTENT — only
    // an instance allowed to write this chat may read it for rehydration.
    if (boundInstanceName !== undefined) {
      if (!(await chatAllowsInstance(ctx, chatId, boundInstanceName))) {
        throw new Error(CROSS_INSTANCE);
      }
    }
    const empty = {
      history: null,
      turnCount: 0,
      summaryUsed: false,
      summaryChars: 0,
      ...(sinceLastReplyOf !== undefined ? { sinceFound: false } : {}),
    };
    const chat = await ctx.db.get(chatId);
    if (chat === null) return empty;

    // History is everything LOGICALLY BEFORE the current turn (see lib/messageOrder).
    // Ordering by raw _creationTime is wrong here: a mid-turn QUEUE follow-up inserted
    // in the pending-pre-ack window has a _creationTime EARLIER than the in-flight
    // turn's assistant reply. compareOrder (orderTime, tie-broken by _creationTime)
    // sorts a queued follow-up correctly, and "strictly before the CURRENT turn" both
    // KEEPS the prior assistant and EXCLUDES still-queued later follow-ups.
    const current = excludeMessageId ? await ctx.db.get(excludeMessageId) : null;

    // Budget: the legacy window-derived formula (50% of the window, ~3 chars/token)
    // BOUNDED by the hard ceiling — a large-window model must not re-ingest hundreds
    // of kilochars of raw history on every cold start. The rolling summary (below)
    // carries the older conversation instead (docs/HYBRID_REHYDRATION.md).
    const windowTokens = chat.sessionMeta?.contextTokens ?? 32_000;
    // A caller's own ceiling can only LOWER the budget; one too small to ground
    // anything sends nothing rather than a header around a fragment.
    const budgetChars =
      maxChars === undefined
        ? rehydrationBudgetChars(windowTokens)
        : Math.min(rehydrationBudgetChars(windowTokens), Math.floor(maxChars));
    if (!(budgetChars >= MIN_REHYDRATION_CHARS)) return empty;

    // Rolling summary (maintained asynchronously by chatSummaries.ts). An empty
    // summary string = reset/none. The verbatim tail starts AFTER its watermark so
    // summarized turns are never re-sent raw. NOTE: the history_summary INJECTION
    // toggle only shapes the summarizer PROMPT (dedicated agents carry their own
    // briefing) — it never gates using a stored summary here; the FEATURE switch is
    // the instance `rehydration` config, which gates this whole query's caller.
    const summaryRow = await ctx.db
      .query("chatSummaries")
      .withIndex("by_chat", (q) => q.eq("chatId", chatId))
      .unique();
    const hasSummary = summaryRow !== null && summaryRow.summary.length > 0;
    const watermark = hasSummary ? summaryRow.watermarkOrderTime : 0;

    // Bounded tail read by _creationTime (valid: an orderTime-bearing row has a recent
    // _creationTime), then keep usable PRIOR turns in LOGICAL order within budget.
    const TAIL_READ = 80;
    // Read ONE extra row: a chat of exactly TAIL_READ messages must not be flagged
    // as clipped (a false "omitted" marker misinforms the agent — codex P3).
    const recentProbe = await ctx.db
      .query("messages")
      .withIndex("by_chat", (q) => q.eq("chatId", chatId))
      .order("desc")
      .take(TAIL_READ + 1);
    // Drop the CURRENT turn's row BEFORE judging the clip: with exactly TAIL_READ
    // prior turns + the current send, the probe returns 81 rows of which only 80
    // are history — slicing first would evict the oldest prior turn AND render a
    // false gap marker (codex P3).
    const priorProbe = recentProbe.filter(
      (m) => !(excludeMessageId && m._id === excludeMessageId),
    );
    // Judge the clip on UNCOVERED rows only: a summary-covered bonus row is already
    // represented by the summary, not omitted — counting it would render a false
    // gap marker at exactly TAIL_READ uncovered turns (codex P3). The watermark is
    // a single boundary on a newest-first read, so once the probe reaches covered
    // territory everything older is covered too — no false negative.
    const uncoveredProbe = priorProbe.filter(
      (m) => effectiveOrder(m) > watermark,
    );
    const clippedByRead = uncoveredProbe.length > TAIL_READ;
    const recent = clippedByRead
      ? uncoveredProbe.slice(0, TAIL_READ)
      : uncoveredProbe;
    // Sub-agent results anchored to a turn ARE its content (a sessions_spawn
    // turn's parent text is often EMPTY — without this join, a session reset
    // loses the sub-agent-produced answers entirely). One bounded read.
    // Content locale (instance override -> admin default -> base): the language
    // of the framing strings AND the sub-agent digest labels — same locale as
    // the prompt injections. On a PER-TURN ROUTED chat the current message
    // carries the ROUTED instance (getChatRouting sends the injections for that
    // instance) — the history block must follow the SAME instance, not the
    // chat's primary (codex P2: a routed turn otherwise mixed languages).
    const rehydInstanceName =
      (current?.routedInstanceName ?? chat?.instanceName) || null;
    const rehydInstance = rehydInstanceName
      ? await ctx.db
          .query("instances")
          .withIndex("by_name", (q) => q.eq("name", rehydInstanceName))
          .first()
      : null;
    const contentLocale = await contentLocaleForInstance(
      ctx,
      rehydInstance?.config,
    );
    const childResults = await loadChildResults(ctx, chatId, contentLocale);
    // WHO ANSWERED each message, on everything read before the current turn (summary-
    // covered rows included: a reply inherits from the turn it answers, which may sit
    // just under the watermark).
    const primary: HistoryAgentRef | null =
      chat.instanceName && chat.agentId
        ? { instanceName: chat.instanceName, agentId: chat.agentId }
        : null;
    const priorAsc = priorProbe
      .filter((m) => current === null || compareOrder(m, current) < 0)
      .sort((a, b) => compareOrder(a, b));
    // Replies OPENING the window answer a turn that lies before it: that turn's stamp,
    // looked up, rather than the primary by default — or the reply of an agent the
    // read cut off from its question is taken for the primary's.
    const leadingTurnAgent =
      priorAsc[0]?.role === "assistant"
        ? await precedingTurnAgent(ctx, chatId, priorAsc[0])
        : null;
    const agentOf = attributeHistoryAgents(priorAsc, primary, leadingTurnAgent);
    // SINCE the reader's last COMPLETE reply: the newest one read — else, when the read
    // did not reach the start of the chat, the newest one BEFORE it (bounded, indexed:
    // lastReplyBefore). Not found at all = it never replied: the full history, as if
    // not asked, and `sinceFound: false`.
    const probeReachesStart = recentProbe.length < TAIL_READ + 1;
    const sinceInRead =
      sinceLastReplyOf === undefined
        ? null
        : ([...priorAsc]
            .reverse()
            .find((m) => {
              if (m.role !== "assistant" || m.status !== "complete") return false;
              const by = agentOf.get(m._id);
              return (
                by !== undefined &&
                by !== null &&
                historyAgentKey(by) === historyAgentKey(sinceLastReplyOf)
              );
            }) ?? null);
    const oldestProbed = priorProbe[priorProbe.length - 1];
    const sinceBeyond =
      sinceLastReplyOf !== undefined &&
      sinceInRead === null &&
      !probeReachesStart &&
      oldestProbed !== undefined
        ? await lastReplyBefore(ctx, chat, sinceLastReplyOf, oldestProbed, priorProbe)
        : null;
    const sinceAnchor = sinceInRead ?? sinceBeyond;
    const usableDesc = (sinceAnchor !== null ? priorProbe : recent)
      .filter((m) => current === null || compareOrder(m, current) < 0) // strictly before the current turn
      .filter(
        (m) =>
          m.status === "complete" &&
          (m.role === "user" || m.role === "assistant") &&
          // A quoted excerpt IS content: an attachment-only quoted turn has an
          // empty text but its dispatched prompt carried the quote (codex P2).
          (m.text.trim().length > 0 ||
            hasQuotes(m) ||
            (childResults.byMsg.get(m._id as string)?.length ?? 0) > 0),
      )
      // A since-block starts after the reader's own reply — the reader's session holds
      // everything before it, the summary included. Otherwise summary-covered turns
      // stay summarized.
      .filter((m) =>
        sinceAnchor !== null
          ? compareOrder(m, sinceAnchor) > 0
          : effectiveOrder(m) > watermark,
      )
      .sort((a, b) => compareOrder(b, a)); // newest logical first, for the budget walk

    // The bounded read may hide messages between the summary coverage (or the chat
    // start) and the oldest row read — surface that as an honest omission marker.
    // A since-block whose anchor WAS read misses nothing after it; one whose anchor
    // lies before the read misses what sits between the two, when anything does.
    const oldestRead = recent[recent.length - 1];
    const readWindowClipped =
      sinceAnchor === null
        ? clippedByRead && (oldestRead ? effectiveOrder(oldestRead) > watermark : false)
        : sinceBeyond !== null &&
          oldestProbed !== undefined &&
          (await messagesBetween(ctx, chatId, sinceBeyond, oldestProbed, priorProbe));

    // LABEL THE AGENTS only where several take part: more than one answered in the
    // window, or the chat routes per turn. A single-agent chat stays byte-identical.
    const answeredBy = new Map<string, HistoryAgentRef>();
    for (const m of usableDesc) {
      const by = m.role === "assistant" ? agentOf.get(m._id) : null;
      if (by) answeredBy.set(historyAgentKey(by), by);
    }
    const labelAgents = chat.perTurnRouting === true || answeredBy.size > 1;
    const named = new Map(answeredBy);
    if (labelAgents && forAgent !== undefined) named.set(historyAgentKey(forAgent), forAgent);
    const agentLabels = labelAgents
      ? agentHistoryLabels(
          await Promise.all(
            [...named.values()].map(async (a) => {
              const row = await ctx.db
                .query("agents")
                .withIndex("by_instance_agent", (q) =>
                  q.eq("instanceName", a.instanceName).eq("agentId", a.agentId),
                )
                .first();
              // Names land inside a prompt: bounded, single-line, no framing characters.
              return {
                ...a,
                name:
                  safeAuthorLabel(row?.displayName) ??
                  safeAuthorLabel(a.agentId) ??
                  "agent",
                instance: safeAuthorLabel(a.instanceName) ?? "instance",
              };
            }),
          ),
        )
      : null;
    const readerKey = forAgent !== undefined ? historyAgentKey(forAgent) : null;

    // A group conversation's user turns carry their author (lib/turnAuthors); a solo
    // chat's get none and render exactly as before. Resolved on the usable window
    // only: at most its distinct authors.
    const authors = await userTurnAuthorLabels(ctx, chat, usableDesc);
    const composed = composeRehydration({
      locale: contentLocale,
      turns: usableDesc
        .slice()
        .reverse()
        .map((m) => ({
          role: m.role as "user" | "assistant",
          ...(m.role === "user" && authors?.has(m._id)
            ? { author: authors.get(m._id)! }
            : {}),
          ...(() => {
            const by = m.role === "assistant" ? agentOf.get(m._id) : null;
            const label = by ? agentLabels?.get(historyAgentKey(by)) : undefined;
            if (label === undefined) return {};
            return historyAgentKey(by!) === readerKey
              ? { agent: label, self: true }
              : { agent: label };
          })(),
          // QUOTE-REPLY: a user turn that replied to a block re-carries the
          // same preamble the dispatch sent (resolved for the SAME instance/
          // locale as the injections above) — the rebuilt history reads like
          // the original prompt. NOTE: a template edited since the original
          // send recomposes with the NEW wording (accepted, documented).
          text:
            m.role === "user" && hasQuotes(m)
              ? composeQuotedText(
                  quotesPreamble(
                    quotedRefsOf(m).map((q) => q.excerpt),
                    rehydInstance?.config?.promptInjections,
                    contentLocale,
                  ),
                  enrichedTurnText(m, childResults),
                )
              : enrichedTurnText(m, childResults),
        })),
      summary:
        hasSummary && sinceAnchor === null
          ? { text: summaryRow.summary, coveredCount: summaryRow.coveredCount }
          : null,
      readWindowClipped,
      budgetChars,
      ...(readerKey !== null && agentLabels?.has(readerKey)
        ? { reader: agentLabels.get(readerKey)! }
        : {}),
      ...(sinceAnchor !== null ? { since: true } : {}),
    });
    return {
      history: composed.history,
      turnCount: composed.turnCount,
      summaryUsed: composed.summaryUsed,
      summaryChars: composed.summaryChars,
      ...(sinceLastReplyOf !== undefined ? { sinceFound: sinceAnchor !== null } : {}),
    };
  },
});

// ── TRANSCRIPT PROJECTION `on` (redesign phase 3): the live placement of a run that
//    received a steered input, and of a distinct late final. ─────────────────────────

/** Most text a late final may add to a closed bubble (a gateway fallback sentence is a
 *  hundred characters; a whole reply is bounded by the stream's own caps). */
const LATE_FINAL_MAX_CHARS = 64 * 1024;
/** Bound on the authoritative text a steer cut settles a segment with. */
const SEGMENT_TEXT_MAX_CHARS = 512 * 1024;

/**
 * STEER (CU-20): an input was injected into the run this bubble streams — its
 * `<sendId>:user` row names the run as `steerTargetRunId`. The Control UI cuts the run's
 * live stream at that row (ui/src/pages/chat/session-message-apply.ts:168-187,
 * `rolloverChatStream`, at v2026.9.8), so what the run writes AFTER the injection sits
 * under the steered message. Here: the current segment settles as it stands (text +
 * parts), and a new STREAMING bubble of the same run opens after `afterMessageId` — in
 * ONE transaction, so the reader never sees the run without a live bubble.
 *
 * Not a turn end: no drain, no retry, no arrival cue — the run is still working.
 * Returns the new segment's id, or null when the bubble is no longer streaming (the run
 * ended first: nothing to cut).
 */
export const splitSegment = internalMutation({
  args: {
    messageId: v.id("messages"),
    /** The steered user message: the new segment is ordered after it. */
    afterMessageId: v.optional(v.id("messages")),
    /** The settling segment's WHOLE text as the bridge holds it — authoritative, like a
     *  finalize's: a stream write lost or doubled before the cut never decides what the
     *  segment says (codex pass 5). Absent (older bridge): the streamed text. */
    text: v.optional(v.string()),
    /** Queue mode (E7, lib/liveTail.ts): the settling segment has nothing of its own beyond
     *  its rows — the stream's text moves to the new segment, a hold applied first (every
     *  row before the steer is applied before the bridge cuts). `text` is ignored. */
    ...tailArg,
    ...boundArg,
  },
  returns: v.union(v.id("messages"), v.null()),
  handler: async (ctx, { messageId, afterMessageId, text, tail, boundInstanceName }) => {
    const message = await ctx.db.get(messageId);
    if (message === null || message.role !== "assistant") return null;
    if (message.status !== "streaming") {
      // A REPEAT of a split that committed but whose answer was lost (the bridge retries
      // it, or re-arms the cut at the next delivery of the steered row): hand back the
      // segment that split opened, while it still streams — answering null left the
      // bridge on the settled segment and the new one empty forever (codex pass 4).
      if (message.finalizeCause !== "steer_segment" || message.runId === undefined) return null;
      await assertMessageBound(ctx, message, boundInstanceName);
      const runId = message.runId;
      const want = (message.runSegment ?? 0) + 1;
      // A point read of the successor, whatever the number of cuts (codex pass 6: a scan
      // of the first 50 segments lost it after the 50th).
      const opened = (
        await ctx.db
          .query("messages")
          .withIndex("by_chat_run_segment", (q) =>
            q.eq("chatId", message.chatId).eq("runId", runId).eq("runSegment", want),
          )
          .take(4)
      ).find((x) => x.role === "assistant");
      return opened !== undefined && opened.status === "streaming" ? opened._id : null;
    }
    await assertMessageBound(ctx, message, boundInstanceName);
    const stRow = await streamingRow(ctx, messageId);
    if (stRow !== null) await assertRowBound(ctx, stRow, boundInstanceName);
    const now = Date.now();
    // A DELIVERY that reopened this bubble (announce merge) parked the parent's reply
    // in `announcePrefix`; the run's own text is only the delivery's. The segment is
    // settled exactly as finalize recomposes it — the parent's reply first (codex
    // pass 6: replacing the text with the delivery segment alone erased it).
    const prefix = message.announcePrefix ?? "";
    // Queue mode: the stream as it stands, its hold applied — a hold no row claimed by now
    // is the gateway's own rewrite (the rows before the steer are all in).
    // …unless the closed segment LEFT the queue mode (QUEUE_MAX_TEXT_BYTES): it settles as a
    // cumulative one; the next segment opens in the queue mode again.
    const queue = tail === true && message.liveTailOff !== true && stRow?.liveTailOff !== true;
    const carried = queue ? (stRow?.pendingText ?? stRow?.text ?? "") : "";
    // The closed segment's stored text: its rows (all of its segment), then its own.
    const closedFull = queue
      ? await composeQueueTextFull(ctx, { ...message, liveTail: true, liveRowsSeq: ALL_ROWS_SHOWN }, "")
      : { text: "", complete: true };
    const closedText = closedFull.text;
    // The parent's reply seeded at the head of the live row is taken off only while the row
    // still holds it — a row already in queue mode had its lead taken off when it entered it,
    // and its own text may begin like the lead (codex 0.106.0 pass 5).
    const carriedOwn =
      prefix !== "" && stRow?.liveTail !== true && carried.startsWith(prefix + ANNOUNCE_SEP)
        ? carried.slice(prefix.length + ANNOUNCE_SEP.length)
        : carried;
    if (!queue && message.liveTail === true) {
      // A cut written without `tail` (a bridge that rolled back): the cumulative mode.
      await ctx.db.patch(messageId, QUEUE_FIELDS_CLEARED);
    }
    const streamed = stRow?.text ?? message.liveText ?? message.text;
    // Queue mode: the closed segment's composition holds its lead, and the lead is kept beside
    // it (`queueLead`) — both in one document's bound (codex 0.106.0 pass 5).
    const closedFields = queue ? settledQueueFields(closedText, "", utf8Bytes(prefix), closedFull.complete) : null;
    const settledText = closedFields !== null
      ? closedFields.text
      : text !== undefined
        ? prefix !== ""
          ? prefix + ANNOUNCE_SEP + text.slice(0, SEGMENT_TEXT_MAX_CHARS)
          : text.slice(0, SEGMENT_TEXT_MAX_CHARS)
        : prefix === "" || streamed.startsWith(prefix)
          ? streamed
          : streamed === "" || prefix.startsWith(streamed)
            ? prefix
            : prefix + ANNOUNCE_SEP + streamed;
    await ctx.db.patch(messageId, {
      status: "complete",
      text: settledText,
      liveText: undefined,
      // Consumed, as a complete finalize consumes it.
      announcePrefix: undefined,
      announceReplayArmed: undefined,
      announceReplayRun: undefined,
      finalizeCause: "steer_segment",
      updatedAt: now,
      ...(message.finalizedAt === undefined ? { finalizedAt: now } : {}),
      // The closed segment shows every row of its segment (lib/liveTail.ts ALL_ROWS_SHOWN).
      ...(queue
        ? {
            liveTail: true as const,
            liveRowsSeq: ALL_ROWS_SHOWN,
            ...messageHoldPatch(NO_HOLD),
            liveTailText: "",
            ...(prefix !== "" ? { queueLead: prefix } : {}),
            queueTextCut: closedFields?.queueTextCut,
          }
        : {}),
    });
    if (stRow !== null) {
      await traceRegressionSummary(ctx, stRow, {
        runId: message.runId,
        streamStatus: "complete",
        endedBy: "steer_segment",
      });
      await ctx.db.delete(stRow._id);
    }
    await clearLiveActivity(ctx, messageId);
    await ctx.scheduler.runAfter(0, internal.stream.deleteStreamChunksStep, {
      messageId,
      beforeSeq: stRow?.chunkSeq ?? 1,
    });
    // Strictly after the steered message, whatever its stamp (a queued-then-drained
    // send carries a logical orderTime later than its _creationTime).
    let orderTime: number | undefined;
    // …and the send that steered (schema `segmentSendId`): the cut that starts the new
    // segment in the transcript is that send's user row.
    let segmentSendId: string | undefined;
    if (afterMessageId !== undefined) {
      const after = await ctx.db.get(afterMessageId);
      if (after !== null && after.chatId === message.chatId) {
        const floor = effectiveOrder(after) + 1;
        if (floor > now) orderTime = floor;
        if (after.role === "user" && after.sendId !== undefined) segmentSendId = after.sendId;
      }
    }
    // A delivery's own bubble stays one across its segments (phase 5, codex pass 3 #1): born
    // with the delivery's identity (§14.28).
    const { messageId: next } = await insertAssistantBubble(ctx, message.deliveryOwnBubble === true, {
      chatId: message.chatId,
      userId: message.userId,
      ...(message.turnSessionKey !== undefined ? { turnSessionKey: message.turnSessionKey } : {}),
      // The next segment streams the same projected turn (0.102.1).
      ...(message.projectedTurn === true ? { projectedTurn: true } : {}),
      ...(message.dispatchOutboxId !== undefined
        ? { dispatchOutboxId: message.dispatchOutboxId }
        : {}),
      role: "assistant",
      runId: message.runId,
      // A run linked late keeps its transcript name on every segment (`linkRunBubble`).
      ...(message.transcriptRunId !== undefined ? { transcriptRunId: message.transcriptRunId } : {}),
      status: "streaming",
      runSegment: (message.runSegment ?? 0) + 1,
      ...(segmentSendId !== undefined ? { segmentSendId } : {}),
      ...(message.routedInstanceName !== undefined
        ? { routedInstanceName: message.routedInstanceName }
        : {}),
      ...(message.routedAgentId !== undefined ? { routedAgentId: message.routedAgentId } : {}),
      ...(message.boundInstance !== undefined ? { boundInstance: message.boundInstance } : {}),
      ...(orderTime !== undefined ? { orderTime } : {}),
      // Queue mode: the new segment inherits the mark (its due rows may lie before the cut).
      ...(queue ? { liveTail: true as const } : {}),
      ...(queue && message.liveRowsSeq !== undefined ? { liveRowsSeq: message.liveRowsSeq } : {}),
      text: "",
      updatedAt: now,
    });
    await ctx.db.insert("streamingText", {
      messageId: next,
      chatId: message.chatId,
      userId: message.userId,
      generation: message.runId ?? null,
      ...(message.boundInstance !== undefined ? { boundInstance: message.boundInstance } : {}),
      text: carriedOwn,
      ...(queue ? { liveTail: true as const } : {}),
      updatedAt: now,
    });
    await traceStream(ctx, {
      phase: "start",
      chatId: message.chatId,
      runId: message.runId,
      messageId: next,
      streamStatus: "streaming",
    });
    // The one opening point (see startAssistant): what the run's rows of the NEW segment
    // already said (a steer and its show_widget result read before this cut) is taken up now.
    const rowsRun = message.transcriptRunId ?? message.runId;
    if (rowsRun !== undefined) await catchUpLiveBubbleFromRows(ctx, next, rowsRun);
    return next;
  },
});

/**
 * A DISTINCT FINAL of a run whose bubble already settled (CU-8, ui/src/pages/chat/
 * chat-gateway.ts:257-304 at v2026.9.8: a late final already accepted, empty or hidden
 * only reconciles; a DISTINCT one is added). Measured on 2026.9.8: a run that ended
 * with `NO_REPLY` outside a group gets a second `chat final` carrying the gateway's own
 * fallback ("The tool run finished, but no final summary was produced…") ~100 ms after
 * the first. The text joins the run's last bubble; when the run left none (its first
 * terminal had nothing to show), a bubble is created for it.
 */
/**
 * The bubble a RUN-KEYED fact goes on (a model fallback, a gateway status notice): the
 * gateway states these after the run's work, so the bubble is usually settled already.
 *
 * The bubble the bridge names, when that is an answer of this chat — the bridge keeps,
 * for every run a turn owned (the run it was sent as, a run it adopted on the gateway's
 * word), the bubble that turn wrote, so the named bubble may carry another run's id.
 * Without a name, the run's own answer in this chat (and session, when given). In both
 * cases a bubble bound to another instance is not this bridge's to touch. Null when the
 * run left no bubble: the caller writes nothing, and never creates one.
 */
async function runBubbleFor(
  ctx: MutationCtx,
  a: {
    chatId: Id<"chats">;
    runId: string;
    messageId?: Id<"messages">;
    turnSessionKey?: string;
    boundInstanceName?: string;
  },
): Promise<Doc<"messages"> | null> {
  await assertChatBound(ctx, a.chatId, a.boundInstanceName);
  const answerHere = (m: Doc<"messages"> | null): m is Doc<"messages"> =>
    m !== null &&
    m.chatId === a.chatId &&
    m.role === "assistant" &&
    (a.boundInstanceName === undefined ||
      m.boundInstance === undefined ||
      m.boundInstance === a.boundInstanceName);
  const named = a.messageId === undefined ? null : await ctx.db.get(a.messageId);
  if (answerHere(named)) return named;
  // The run's answer: its last segment when the run was cut at steered inputs.
  const ofRun = await ctx.db
    .query("messages")
    .withIndex("by_chat_run", (q) => q.eq("chatId", a.chatId).eq("runId", a.runId))
    .order("desc")
    .take(8);
  return (
    ofRun.find(
      (m) =>
        answerHere(m) &&
        (a.turnSessionKey === undefined || m.turnSessionKey === undefined || m.turnSessionKey === a.turnSessionKey),
    ) ?? null
  );
}

/**
 * A MODEL FALLBACK the gateway stated for a run -> a marker on that run's bubble
 * (`runBubbleFor`). It writes ONE part and touches nothing else — not the text, not the
 * status, not the finalize stamps — and never creates a bubble.
 */
export const noteModelFallback = internalMutation({
  args: {
    chatId: v.id("chats"),
    runId: v.string(),
    messageId: v.optional(v.id("messages")),
    turnSessionKey: v.optional(v.string()),
    state: v.union(v.literal("active"), v.literal("cleared")),
    model: v.string(),
    selected: v.optional(v.string()),
    ...boundArg,
  },
  returns: v.union(v.id("messages"), v.null()),
  handler: async (ctx, a) => {
    const target = await runBubbleFor(ctx, a);
    if (target === null) return null;
    const now = Date.now();
    const part = {
      kind: "model_fallback" as const,
      state: a.state,
      model: a.model,
      ...(a.state === "active" && a.selected !== undefined ? { selected: a.selected } : {}),
      at: now,
    };
    const parts = await ctx.db
      .query("messageParts")
      .withIndex("by_message", (q) => q.eq("messageId", target._id))
      .collect();
    const held = parts.find((p) => p.part.kind === "model_fallback");
    if (held !== undefined) {
      const same =
        held.part.kind === "model_fallback" &&
        held.part.state === part.state &&
        held.part.model === part.model &&
        held.part.selected === part.selected;
      // A retransmit changes nothing — not even the bubble's `updatedAt`.
      if (same) return target._id;
      await ctx.db.patch(held._id, { part });
    } else {
      await ctx.db.insert("messageParts", {
        messageId: target._id,
        order: parts.reduce((m, e) => Math.max(m, e.order + 1), 0),
        part,
      });
    }
    await ctx.db.patch(target._id, { updatedAt: now });
    return target._id;
  },
});

/**
 * A STATUS NOTICE of the gateway for a run -> a notice line on that run's bubble
 * (`runBubbleFor`). The answer's text is never touched and no bubble is created: the
 * gateway sends these beside the answer ("status notices … do not define the terminal
 * reply they accompany", upstream). A notice already on the bubble is not written twice;
 * past the per-bubble bound, further ones are dropped.
 */
export const noteGatewayNotice = internalMutation({
  args: {
    chatId: v.id("chats"),
    runId: v.string(),
    messageId: v.optional(v.id("messages")),
    turnSessionKey: v.optional(v.string()),
    text: v.string(),
    ...boundArg,
  },
  returns: v.union(v.id("messages"), v.null()),
  handler: async (ctx, a) => {
    const target = await runBubbleFor(ctx, a);
    if (target === null) return null;
    const parts = await ctx.db
      .query("messageParts")
      .withIndex("by_message", (q) => q.eq("messageId", target._id))
      .collect();
    const notices = parts.filter((p) => p.part.kind === "gateway_notice");
    if (notices.some((p) => p.part.kind === "gateway_notice" && p.part.text === a.text)) return target._id;
    if (notices.length >= GATEWAY_NOTICES_PER_BUBBLE) return target._id;
    const now = Date.now();
    await ctx.db.insert("messageParts", {
      messageId: target._id,
      order: parts.reduce((m, e) => Math.max(m, e.order + 1), 0),
      part: { kind: "gateway_notice" as const, text: a.text, at: now },
    });
    await ctx.db.patch(target._id, { updatedAt: now });
    return target._id;
  },
});

/** How long the key of a late final's write is kept: a key serves the retries of ONE
 *  write — the writer's own (seconds) and the bridge's later passes (the next frames). */
export const LATE_FINAL_KEY_TTL_MS = 24 * 60 * 60 * 1000;
/** Expired keys deleted per recorded write (the sweep is paid by the writes themselves). */
const LATE_FINAL_KEY_SWEEP = 16;
/** A write key as the bridge mints it (a uuid); anything else is not a key. */
const LATE_FINAL_KEY_MAX_CHARS = 128;

/**
 * EVERY keyed late final records its key with the bubble it wrote into — opened or joined
 * — in its own transaction: the op is retried by the bridge, and a repeat with no record
 * would act a second time (a second bubble; or, the joined bubble deleted meanwhile, a
 * bubble for a text its reader removed). The chat's purge finds these records through the
 * projection's marker (`transcriptSeenAt` — "the projection wrote something for this
 * conversation"), so a conversation that does not carry it yet (its transcript reads
 * failed so far) is given it here, with the record. The chat's keys no retry can still
 * carry are forgotten on the way (oldest first, bounded per write).
 */
async function recordLateFinalKey(
  ctx: MutationCtx,
  chat: Doc<"chats"> | null,
  chatId: Id<"chats">,
  key: string,
  messageId: Id<"messages">,
  now: number,
): Promise<void> {
  if (chat !== null && !transcriptStoredText(chat)) await ctx.db.patch(chatId, { transcriptSeenAt: now });
  const stale = await ctx.db
    .query("lateFinalWrites")
    .withIndex("by_chat", (q) => q.eq("chatId", chatId))
    .take(LATE_FINAL_KEY_SWEEP);
  for (const s of stale) if (s.createdAt < now - LATE_FINAL_KEY_TTL_MS) await ctx.db.delete(s._id);
  await ctx.db.insert("lateFinalWrites", { chatId, writeKey: key, messageId, createdAt: now });
}

/** `base` with a late final `add` joined: a LONGER view of the text the same write added
 *  last (the whole text, or its last paragraph) replaces it; anything else is added. */
function withLongerView(base: string, add: string): string {
  if (base.trim() === "" || add.startsWith(base)) return add;
  const cut = base.lastIndexOf("\n\n");
  if (cut >= 0 && add.startsWith(base.slice(cut + 2))) return base.slice(0, cut + 2) + add;
  return `${base}\n\n${add}`;
}

/**
 * A DISTINCT late final of a settled run (CU-8): joined to the run's bubble when the
 * bridge names one, else a settled bubble of its own.
 *
 * `writeKey` (the bridge's name for THIS write, the same across its retries) makes the
 * OPENING idempotent: the bubble a key opened is remembered (`lateFinalWrites`), and a
 * repeat of that write is answered with it — never with another turn's bubble of the same
 * run and text, whose write carries another key. Without a key (an older bridge) every
 * call that names no bubble opens one, as before.
 */
export const appendLateFinal = internalMutation({
  args: {
    chatId: v.id("chats"),
    runId: v.string(),
    /** The run's last bubble, when the bridge knows it. */
    messageId: v.optional(v.id("messages")),
    text: v.string(),
    turnSessionKey: v.optional(v.string()),
    writeKey: v.optional(v.string()),
    ...boundArg,
  },
  returns: v.union(v.id("messages"), v.null()),
  handler: async (ctx, { chatId, runId, messageId, text, turnSessionKey, writeKey, boundInstanceName }) => {
    const add = text.trim().slice(0, LATE_FINAL_MAX_CHARS);
    if (add === "") return null;
    await assertChatBound(ctx, chatId, boundInstanceName);
    const key = writeKey !== undefined && writeKey !== "" && writeKey.length <= LATE_FINAL_KEY_MAX_CHARS ? writeKey : undefined;
    const now = Date.now();
    // A REPEAT of a write that opened a bubble: that bubble is its destination.
    const opened =
      key === undefined
        ? null
        : await ctx.db
            .query("lateFinalWrites")
            .withIndex("by_chat_key", (q) => q.eq("chatId", chatId).eq("writeKey", key))
            .first();
    if (opened !== null) {
      const bubble = await ctx.db.get(opened.messageId);
      // Deleted since (by its reader): the write landed, and nothing is opened again.
      if (bubble === null || bubble.chatId !== chatId || bubble.role !== "assistant") return null;
      await assertMessageBound(ctx, bubble, boundInstanceName);
      // …and its own session's only: a key answers the session that recorded it.
      if (!bubbleInScope(bubble, { sessionKey: turnSessionKey })) return null;
      // A settled queue bubble keeps its own text apart (lib/liveTail.ts): the repeat
      // reads and writes THAT text, and its stored text is composed again (codex 0.106.0
      // pass 7) — patching `text` alone left the own text short, and the next
      // composition dropped what this write added.
      const queue = inQueueMode(bubble);
      const base = queue ? queueOwnText(bubble) : bubble.text;
      // The same rule as the write it repeats: a text the bubble already shows (its rows
      // included) adds nothing (codex 0.106.0 pass 14).
      if (bubble.text.includes(add) || base.includes(add)) return bubble._id;
      // A LONGER view of the text this write added (the bridge's debt grew between two
      // passes) replaces it; anything else is added, as for any join.
      const next = withLongerView(base, add);
      if (queue) {
        await ctx.db.patch(bubble._id, { updatedAt: now });
        await editSettledOwnText(ctx, bubble._id, (own) => withLongerView(own, add));
      } else {
        await ctx.db.patch(bubble._id, { text: next, updatedAt: now });
      }
      return bubble._id;
    }
    const existing = messageId === undefined ? null : await ctx.db.get(messageId);
    if (
      existing !== null &&
      existing.chatId === chatId &&
      existing.role === "assistant" &&
      existing.status !== "streaming"
    ) {
      // The bubble's OWN bridge only: in a conversation several instances serve, the
      // chat check alone would let bridge A write into a bubble bridge B settled.
      await assertMessageBound(ctx, existing, boundInstanceName);
      // …and its own session only: a bubble another session of this gateway settled is
      // not joined, whatever id the bridge names (nothing is written).
      if (!bubbleInScope(existing, { sessionKey: turnSessionKey })) return null;
      // A keyed JOIN records its key too, with its outcome: its answer can be lost and the
      // bubble deleted before the bridge asks again — the repeat is then answered from
      // the record (nothing), never by opening a bubble for a text that was already shown.
      if (key !== undefined) await recordLateFinalKey(ctx, await ctx.db.get(chatId), chatId, key, existing._id, now);
      // Idempotent: a retransmit of the same final finds its text already there.
      if (existing.text.includes(add)) return existing._id;
      // A settled queue bubble (lib/liveTail.ts): the final joins its own text, and the
      // stored text is composed again from its rows and that.
      const join = (own: string) => (own.trim() === "" ? add : `${own}\n\n${add}`);
      if (inQueueMode(existing)) {
        await ctx.db.patch(existing._id, { updatedAt: now });
        await editSettledOwnText(ctx, existing._id, join);
      } else {
        await ctx.db.patch(existing._id, { text: join(existing.text), updatedAt: now });
      }
      return existing._id;
    }
    const chat = await ctx.db.get(chatId);
    if (chat === null) return null;
    // A delivery's late final is its own bubble (§14.28): a delivery exists only on
    // OpenClaw, always projected since 0.102.0.
    const own = isDeliveryRun(runId);
    const { messageId: created } = await insertAssistantBubble(ctx, own, {
      chatId,
      userId: chat.userId,
      ...(turnSessionKey !== undefined ? { turnSessionKey } : {}),
      role: "assistant",
      runId,
      status: "complete",
      text: add,
      finalizeCause: "gateway_final",
      ...(boundInstanceName !== undefined ? { boundInstance: boundInstanceName } : {}),
      updatedAt: now,
      finalizedAt: now,
    });
    await ctx.db.patch(chatId, { updatedAt: now, lastAssistantAt: now });
    if (key !== undefined) await recordLateFinalKey(ctx, chat, chatId, key, created, now);
    return created;
  },
});

/**
 * TEXT A RUN SENT AFTER ITS BUBBLE SETTLED. A turn can close before its run's `chat`
 * terminal — the run's definitive `lifecycle` error leaves before the gateway flushes the
 * paced chat buffer and sends the terminal that carries it (src/gateway/server-chat.ts,
 * `finalizeLifecycleEvent` → `emitChatTerminal`). The bridge offers that text here.
 *
 * It is taken ONLY as a strict extension of what this message of this run holds: the
 * settled bubble gains its missing tail, and nothing else about it moves — no status, no
 * error, no verdict, no part. Anything else is refused (false): a stale or rewritten view,
 * another run's bubble, a bubble still streaming, one the transcript already recomposed
 * from its rows (`rowLayout`: the durable rows are then the authority).
 *
 * IDEMPOTENT: a repeat of a write that landed finds exactly its text there and is answered
 * as written (true). The bridge retries a write whose answer it lost, and reads `false` as
 * "this text is not in the bubble": answering a landed write `false` made it join the
 * text a second time, as a late final.
 */
export const completeSettledText = internalMutation({
  args: {
    messageId: v.id("messages"),
    runId: v.string(),
    text: v.string(),
    /** Queue mode: `text` REPLACES the bubble's own text (the gateway's tail), with the
     *  repère of the frame that carried it. */
    tail: v.optional(v.literal(true)),
    ...rowsArg,
    ...boundArg,
  },
  returns: v.boolean(),
  handler: async (ctx, { messageId, runId, text, tail, rows, boundInstanceName }) => {
    const message = await ctx.db.get(messageId);
    if (message === null || message.role !== "assistant") return false;
    await assertMessageBound(ctx, message, boundInstanceName);
    if (message.status === "streaming" || message.runId !== runId) return false;
    if (message.rowLayout !== undefined) return false;
    // A settled queue bubble (lib/liveTail.ts): the completion extends its OWN text — the
    // terminal's queue the bridge holds — and the stored text is composed again.
    // QUEUE MODE, a replacement (codex 0.106.0 pass 9): the run's tail after its bubble
    // settled — the gateway withdrew what its transcript recorded, so it never extends the
    // text held. Applied as a live `replace` is (lib/liveTail.ts `stepTail`): shown once the
    // rows its repère needs are stored, waiting until then; the wait and the stored text in
    // one write. Refused only past what ONE settled document can hold beside its lead (codex
    // 0.106.0 pass 10): a refusal falls back to a late final, which keeps far less.
    if (tail === true && inQueueMode(message)) {
      if (text.length > SEGMENT_TEXT_MAX_CHARS || utf8Bytes(text) + utf8Bytes(queueLeadOf(message)) > MAX_SETTLED_TEXTS_BYTES) return false;
      const shownOwn = message.liveTailText ?? message.text;
      const holds = holdsOfMessage(message);
      if (rows === undefined && text === (holds.pending ?? shownOwn)) return true;
      const step = settledWaitWithinBound(
        await stepTail(ctx, message, shownOwn, holds, text, rows === undefined ? undefined : boundedMark(rows), true),
        queueLeadOf(message),
        message.liveRowsSeq,
      );
      await ctx.db.patch(messageId, { updatedAt: Date.now() });
      await materializeQueueText(ctx, messageId, step.text, undefined, { holds: step.holds, ...(step.mark !== undefined ? { mark: step.mark } : {}) });
      return true;
    }
    // A wait still open holds the terminal's queue: the text the completion extends
    // (codex 0.106.0 pass 8), the one shown gaining the same addition.
    const own = inQueueMode(message) ? (message.pendingTail ?? queueOwnText(message)) : message.text;
    if (text === own) return true;
    if (
      text.length > SEGMENT_TEXT_MAX_CHARS ||
      text.length <= own.length ||
      !text.startsWith(own)
    ) {
      return false;
    }
    if (inQueueMode(message)) {
      const added = text.slice(own.length);
      await ctx.db.patch(messageId, { updatedAt: Date.now() });
      await editSettledOwnText(ctx, messageId, (t) => t + added);
    } else {
      await ctx.db.patch(messageId, { text, updatedAt: Date.now() });
    }
    return true;
  },
});
