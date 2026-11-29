// Public, reactive read surface for chat messages.
//
// `listByChat` is what the frontend subscribes to via `useQuery`. assistant-ui
// turns each returned message (with its resolved parts) into a
// ThreadMessageLike. Streaming works because the bridge patches the underlying
// `messages.text` / inserts `messageParts`, which re-runs this query and
// re-renders the thread.
//
// ACCESS CONTROL: scoped to the authenticated user. A user can only read
// messages in a chat they own.
//
// BOUND (load-bearing — see Convex guidelines: never .collect() unbounded):
// we read AT MOST `MESSAGE_WINDOW` most-recent messages via the `by_chat`
// index in descending creation order, then present them chronologically.
// Messages older than the window are intentionally NOT returned by this
// reactive query; a full-history/scrollback view should paginate (see
// `listByChatPaginated`) rather than widen this window.

import { currentAgentOf, inheritedReasoning, layoutWithoutReasoning, persistedNoteKeys, showsReasoning } from "./lib/reasoningDisplay";
import {
  hasQuotes,
  outboxQuoteFieldsFor,
  quoteFieldsFor,
  quotedRefsOf,
  type QuoteRef,
} from "./lib/quoteReply";
import { v } from "convex/values";
import { purgeBookmarksForMessages } from "./chatBookmarks";
import { query, mutation, internalQuery, type MutationCtx, type QueryCtx } from "./_generated/server";
import { addressedChain, chainClientMessageId } from "./lib/agentMentions";
import { internal } from "./_generated/api";
import { STALE_STREAM_MS } from "./stuckStreams";
import {
  runStatusKind,
  textLenBucket,
  normalizeMessageErrorCode,
  mimeTypeBase,
  summarizeToolActivity, maskCredentialId } from "./lib/chatRenderState";
import {
  clearLiveActivity,
  loadLiveTurnDifficultyFacts,
} from "./lib/liveTurnDifficulty";
import { turnDifficultyVerdict, type TurnDifficulty } from "./lib/turnDifficulty";
import { provenancePartStructure, sourceItems } from "./lib/provenance";
import { Id, Doc } from "./_generated/dataModel";
import {
  MAX_GUEST_OWNERS_JUDGED,
  chatParticipantRows,
  currentParticipations,
  profileIsActive,
  resolveChatAccess,
  writtenAtOf,
} from "./lib/chatAccess";
import { requireActive, requireOwnedChat, requireReachableChat } from "./lib/access";
import { agentIdFromChildKey } from "./lib/subAgentFailure";
import { followedUpChildRunIds } from "./lib/deliveryRuns";
import { drainNextQueued, MAX_QUEUED_PER_CHAT } from "./lib/outboxQueue";
import { DEFAULT_STREAM_TRANSPORT } from "./lib/instanceConfig";
import { resolveTargetForChat } from "./routing";
import { auditImpersonated } from "./lib/audit";
import { deleteFilesByMessage } from "./lib/files";
import { LAYOUT_MAX_FILES, type LayoutRow } from "./lib/bubbleProjection";
import { toPlanRow } from "./lib/bubbleProjectionStore";
import {
  hydrateToolParts,
  reconcileToolParts,
  renderedFilePieces,
  toolPayloadsOf,
  type FilePiece,
  type ToolPayload,
} from "./lib/viewReconcile";
import {
  enrichUserAgents,
  guestRoomView,
  resolveAgentForChat,
  type PresentAgentsCache,
} from "./agents";
import { chatAgentRows } from "./chatAgents";
import { invalidateSummaryOnDeletion } from "./chatSummaries";
import { withdrawNotifications } from "./notifications";
import { compareOrder, effectiveOrder } from "./lib/messageOrder";
import { releaseDanglingDocumentaryFetch } from "./documentAttachments";
import {
  classifySubAgentError,
  shortChildId,
  type SubAgentStatus,
} from "./lib/subAgentFailure";
import { deleteMessageAgentRequests } from "./agentRequests";
import { textIsYieldAcknowledgment, type YieldAckToolPart } from "./lib/toolOutcome";
import { isTrashed } from "./lib/trash";
import { releaseBlob, storageIdsOfPart } from "./lib/blobs";
import { deletionTombstones, segmentOfRow, steerSeqsOf, tombstonedSegments } from "./lib/transcriptProjection";
import { budgetSpent, bubbleRowsOf, composeWithOverflow, queueLeadOf, shownOfDoc, withoutLead, type RowsReadBudget } from "./lib/liveTail";
import { meteredCtx, ReadBudgetExceeded, type ArmedReadMeter } from "./lib/meteredReads";
import { deletionStart } from "./lib/displayGroupHead";
import { traceRegressionSummary } from "./lib/streamTrace";
import { fileOfLayout } from "./lib/rowParts";
import { displayDecisions, type DedupBubble, type DedupDecision } from "./lib/displayDedup";

// Hard upper bound on how many recent messages the reactive feed loads. Chosen
// to cover a typical visible conversation while keeping the query (and the
// per-message part fan-out below) cheap and bounded. Older history must be
// reached via pagination, not by raising this.
/** The quote fields a thread row carries: the ARRAY, plus the singular mirror
 *  the previous bundle reads during the deployment window (quoteFieldsFor). */
function quoteProjection(
  message: Doc<"messages">,
): ReturnType<typeof quoteFieldsFor<Id<"messages">>> {
  return quoteFieldsFor(quotedRefsOf(message) as QuoteRef<Id<"messages">>[]);
}

export const MESSAGE_WINDOW = 200;

// Bounded caps for the key-authed chat-state diagnostic reads (NEVER the
// unbounded listSubAgents.collect()): mirror subAgentReports' bounded
// by_chat_status point-ranges. Each is a CONSTANT number of indexed reads
// regardless of how many messages / sub-agents a long-lived chat accumulates —
// so this MCP-hit path can't reintroduce the listChats "too many system
// operations" read-amplification. A slice that hits the cap is flagged
// (`truncated`), never silently dropped.
const CHAT_STATE_SUBAGENT_CAP = 20; // per status (sample + count cap)
const CHAT_STATE_OUTBOX_CAP = 50; // per status, recent-first

// A part as returned to the client. For media/file parts we resolve the Convex
// storage id to a signed URL (`url`) so the browser can render it directly;
// the raw storageId is intentionally NOT returned.
type ClientPart =
  // Oversized `input`/`output` are ELIDED from this window projection (see
  // PART_FIELD_CAP): a big tool dump (e.g. a 15KB web_search result) re-pushed in
  // full on every window change stalled the WAN. `*Omitted` + `*Bytes` let the UI
  // show a "(N KB, not loaded here)" line; the full value stays in the DB.
  | {
      kind: "tool";
      name: string;
      phase: string;
      /** Provider tool-call id (upsert key) — stable across start->completed. */
      toolCallId?: string;
      /** Narrative anchor (UTF-16 offset at emission) — interleaved rendering. */
      textOffset?: number;
      input?: unknown;
      inputOmitted?: boolean;
      inputBytes?: number;
      output?: unknown;
      outputOmitted?: boolean;
      outputBytes?: number;
      /** The arguments came from a transcript row: the card masks them at display as the
       *  Control UI masks history (src/chat/toolActivityView.ts `toolCardDisplay`). */
      inputFromTranscript?: boolean;
      /** The call this one ran inside (the Control UI's nesting key). */
      parentToolCallId?: string;
      /** THE STRUCTURED REMNANT OF AN ELIDED OUTPUT.
       *
       *  A tool result carries the same object twice: destructured under `details`,
       *  and re-serialized inside `content[0].text`. The bulk is the echo — a
       *  `sessions_spawn` repeats its whole brief there — so an oversized result
       *  dropped `details` with it, and every structured reader downstream went
       *  blind on exactly the turns that delegate the most work. `details` alone is
       *  a few hundred bytes; it survives when it fits, under the same cap. The
       *  DISPLAY is unchanged: `outputOmitted` still drives the size note. */
      outputDetails?: unknown;
    }
  // `storageId` is exposed (as an opaque string) ONLY so the Document Viewer can
  // request a PDF rendition of an Office file (fileRenditions.requestRendition).
  // SAFE despite the general "no raw storageId to the client" rule: every
  // rendition op is OWNERSHIP-gated server-side (ownedFile) and READ-ONLY — this
  // is NOT the delete-IDOR class (a client-provided id the SERVER deletes). The
  // signed `url` already embeds the same storage path, so this reveals nothing new.
  | { kind: "media"; url: string | null; storageId: string; filename: string; mimeType: string; transcriptFileId?: Id<"transcriptFiles"> }
  | { kind: "file"; url: string | null; storageId: string; filename: string; mimeType: string; transcriptFileId?: Id<"transcriptFiles"> }
  // Gateway context-compaction marker (content-free: phase + timestamp).
  | { kind: "compaction"; phase: string; at: number }
  // The run was answered by another model than the one selected, or the session is back
  // on its selected one. Model names only, bounded at write.
  | { kind: "model_fallback"; state: "active" | "cleared"; model: string; selected?: string; at: number }
  // A status notice the gateway sent beside the answer (its own sentence, bounded).
  | { kind: "gateway_notice"; text: string; at: number }
  // A work-plan update (update_plan): ordered steps + status. Bounded at
  // write time. WHICH part is current is decided by `stamp` — when the bridge
  // received the frame behind it — not by its position (lib/planOrder.ts), so
  // the field has to reach the client with the part.
  | {
      kind: "plan";
      steps: { step: string; status: "pending" | "in_progress" | "completed" }[];
      explanation?: string;
      estimated?: boolean;
      stamp?: number;
    }
  // A cron job the agent created/updated/removed this turn (compact snapshot;
  // bounded at write time by the bridge — passes through untouched).
  | {
      kind: "cron";
      op: "created" | "updated" | "removed" | "unchanged";
      jobId?: string;
      name?: string;
      enabled?: boolean;
      schedule?: string;
      message?: string;
      deliveryMode?: string;
      agentId?: string;
      nextRunAtMs?: number;
    }
  // `text` elided when oversized (same rationale as tool fields).
  | {
      kind: "reasoning";
      text?: string;
      textOmitted?: boolean;
      textBytes?: number;
      nature?: "thinking" | "commentary";
      entryId?: string;
      itemKey?: string;
      textOffset?: number;
    }
  // An inline widget the agent showed (descriptor only; the reader fetches the
  // document per view through /api/v1/widget-view, convex/widgets.ts).
  | {
      kind: "widget";
      provider: "openclaw";
      viewId: string;
      title?: string;
      preferredHeight?: number;
      sandbox: "scripts";
    }
  // Provenance reports (docs/PROVENANCE_CONTRACT.md). The REACTIVE projection
  // is COMPACT: item texts are stripped (Codex review P2 — the window-wide
  // stream must never carry megabytes of excerpts); `hasExcerpts` flags that
  // the on-demand getProvenanceParts query has more for this message.
  | {
      kind: "provenance";
      v: number;
      pluginId: string;
      source: string;
      group: "memory" | "documents";
      hasExcerpts?: boolean;
      injected?: { chars?: number; position?: string; truncated?: boolean };
      retrieval?: {
        route?: string;
        bank?: string;
        collections?: string[];
        lightragMode?: string;
      };
      items: {
        id?: string;
        type?: string;
        date?: string;
        score?: number;
        text?: string;
        file_name?: string;
        // Additive (provenance/v1): human display name for a document item. Carried to
        // the client as metadata (not stripped by compactProvenancePart); the Sources
        // view shows it as the title while file_name stays the retrieval/attach key.
        title?: string;
        collection?: string;
        // Additive (provenance/v1): documents-group synthesized context excerpt —
        // carried through to the client so the Sources view classifies it (see
        // convex/lib/provenance.ts). Text is stripped by compactProvenancePart; this
        // metadata flag is not.
        context?: boolean;
      }[];
    };

/** Stored provenance part shape (matches the schema union variant). */
type StoredProvenancePart = Extract<
  ClientPart,
  { kind: "provenance" }
>;

/**
 * Reactive-stream projection of a provenance part: identical metadata, item
 * TEXTS stripped (they can weigh up to 32KB per report and the stream carries
 * the whole MESSAGE_WINDOW). `hasExcerpts` lets the UI decide whether
 * expanding the Sources panel should fetch getProvenanceParts.
 */
/** A stored report as the reader is shown it: without the items that are a search that
 *  found nothing (lib/provenance.ts), and null when none is left. The stored part is
 *  untouched. */
function sourceReport(part: StoredProvenancePart): StoredProvenancePart | null {
  const items = sourceItems(part.items, part.group);
  if (items.length === 0) return null;
  return items.length === part.items.length ? part : { ...part, items };
}

function compactProvenancePart(part: StoredProvenancePart): StoredProvenancePart {
  let hasExcerpts = false;
  const items = part.items.map((item) => {
    if (item.text === undefined) return item;
    hasExcerpts = true;
    const { text: _text, ...rest } = item;
    return rest;
  });
  return { ...part, items, ...(hasExcerpts ? { hasExcerpts: true } : {}) };
}

// Oversized tool/reasoning part fields are ELIDED from the window projection.
// loadChatView ships the WHOLE MESSAGE_WINDOW and re-runs on any message change
// (e.g. finalize), so a large field — measured: a single web_search turn carried
// ~89KB of raw tool `output`, re-pushed in full over the WS on each change —
// stalled delivery over the WAN. The full value stays in the DB (and in the
// stored part); only this reactive read drops it, flagged with `*Bytes` so the UI
// renders a "(N KB, not shown here)" line instead of the payload. Cap chosen from
// the wire: ordinary tool outputs are ≤~6KB, the pathological dumps are 10–15KB.
import { readableToolValue } from "./lib/privateToolArgs";

const PART_FIELD_CAP = 8192;

/** The `details` of an oversized tool result, when it alone fits under the cap.
 *  Returns `{}` otherwise, so the spread is a no-op. Never throws: a payload that
 *  cannot be measured is simply not kept. */
function elidedDetails(
  toolName: string,
  output: unknown,
): { outputDetails?: unknown } {
  if (typeof output !== "object" || output === null || Array.isArray(output)) {
    return {};
  }
  const details = (output as { details?: unknown }).details;
  if (details === undefined) return {};
  if (fieldBytes(details) > PART_FIELD_CAP) return {};
  // The remnant is a READ value like any other — it must not become the way the
  // private note gets out.
  const clean = readableToolValue(
    toolName,
    { details, content: [] },
    "output",
  ) as { details?: unknown } | undefined;
  return { outputDetails: clean?.details ?? details };
}
// Real UTF-8 byte size (what crosses the wire), NOT UTF-16 `.length`: a CJK/emoji
// field is multi-byte, so `.length` undercounts and would let an oversized payload
// slip past the cap (and mis-report its size).
const utf8 = new TextEncoder();
const fieldBytes = (v: unknown): number =>
  v === undefined ? 0 : utf8.encode(JSON.stringify(v)).length;

/**
 * The bytes the chat view may READ before its window stops — everything it reads, through
 * a metered context (lib/meteredReads.ts): the conversation, the message documents, their
 * parts, row layouts' files, an active bubble's rows, the outbox, the names. A long
 * conversation of heavy turns (tool outputs, rows, files) read as a whole MESSAGE_WINDOW
 * passed Convex's 16 MiB per-function limit, and the query THREW — the conversation no
 * longer opened at all (prod, 0.103.4). Half the limit: the window stops at most one
 * document (≤ 1 MiB) past it, and its callers read beside it (chatStateInternal: the live
 * texts, the outbox again, the sub-agents). The measure over-counts (JSON), never under.
 */
export const CHAT_VIEW_READ_BUDGET_BYTES = 8 * 1024 * 1024;
/** …of which the message documents themselves may take half: the rest is for what they
 *  carry, so a window of heavy documents still shows its newest bubbles whole. */
export const CHAT_VIEW_MESSAGE_DOCS_BYTES = 4 * 1024 * 1024;

/**
 * The newest messages of a chat, newest first (by creation, the `by_chat` order): at most
 * MESSAGE_WINDOW, and no further once the meter reaches `docsBudget`. Read lazily, so a
 * stop reads nothing past it. `cut`: older messages may exist that the window does not
 * hold — the full window counts as one, as it always has for the client.
 */
async function windowDocs(
  ctx: QueryCtx,
  meter: ArmedReadMeter,
  chatId: Id<"chats">,
  docsBudget: number,
): Promise<{ docs: Doc<"messages">[]; cut: boolean }> {
  const docs: Doc<"messages">[] = [];
  let cut = false;
  for await (const m of ctx.db
    .query("messages")
    .withIndex("by_chat", (q) => q.eq("chatId", chatId))
    .order("desc")) {
    docs.push(m);
    if (docs.length >= MESSAGE_WINDOW) {
      cut = true;
      break;
    }
    if (meter.bytes >= docsBudget) {
      cut = true;
      break;
    }
  }
  return { docs, cut };
}

/**
 * Build each message, newest first, while the meter stays under `budget` (armed: a read
 * past it throws, so a message stops at most one document past the line). The window is
 * the newest messages built WHOLE; the first one that does not fit ends it, and what it
 * read is dropped with it. The NEWEST message is never dropped: when it alone does not fit,
 * `bare` builds it without reading anything more (the caller decides what that shows), so
 * the view always opens. `cut`: a message of `docs` is not in the result.
 */
async function withinReadBudget<T>(
  meter: ArmedReadMeter,
  budget: number,
  docs: readonly Doc<"messages">[],
  build: (message: Doc<"messages">) => Promise<T>,
  bare?: (message: Doc<"messages">) => Promise<T>,
): Promise<{ built: T[]; cut: boolean }> {
  const built: T[] = [];
  try {
    for (const message of docs) {
      if (built.length > 0 && meter.bytes >= budget) break;
      meter.ceiling = budget;
      try {
        const out = await build(message);
        // A reader that caught the throw has still read past the line.
        if (meter.bytes > budget) throw new ReadBudgetExceeded();
        built.push(out);
      } catch (e) {
        if (!(e instanceof ReadBudgetExceeded)) throw e;
        meter.ceiling = Infinity;
        if (built.length === 0 && bare !== undefined) built.push(await bare(message));
        break;
      }
    }
  } finally {
    meter.ceiling = Infinity;
  }
  return { built, cut: built.length < docs.length };
}

// Shared CORE of the chat view: the EXACT bounded read + per-message part
// resolution the client renders from. Extracted so the key-authed diagnostic
// (chatStateInternal) consumes the SAME data path as listByChat — a structural
// bug surfaces identically in both, never hidden behind a second implementation
// (the projection-drift the API was asked to eliminate). Auth + owner-scoping
// stay in the CALLERS; this core is identity-agnostic, keyed by a validated id.
//
// BOUNDED IN BYTES as well as in messages (CHAT_VIEW_READ_BUDGET_BYTES): the window holds
// the newest messages whose reads fit, and says so (`windowTruncated` on its first row)
// whenever older ones may be missing — a full MESSAGE_WINDOW included, as before.
async function loadChatView(
  rawCtx: QueryCtx,
  id: Id<"chats">,
  /** The person READING: marks the mention that concerns them, and their own turns. */
  viewerId: Id<"users">,
) {
  // EVERY read below is charged to the window's meter, whichever helper makes it.
  const meter: ArmedReadMeter = { bytes: 0, ceiling: Infinity };
  const ctx = meteredCtx(rawCtx, meter);
  // IMPORTED history: the agent this conversation was bound to elsewhere. Read
  // once here rather than copied onto every imported message, because a
  // conversation-wide fallback stored per message would override the real routed
  // agent of every turn in a multi-agent one.
  const chatDoc = await ctx.db.get(id);
  const chatImportedAgentLabel = chatDoc?.importedAgentLabel;
  // 0.103.0: the model's reasoning is shown only while the conversation shows it
  // (lib/reasoningDisplay.ts) — what was kept while it did stays stored, unshown. Decided
  // once, and only for a window that holds a reasoning: any other view reads what it did.
  let showReasoningMemo: Promise<boolean> | null = null;
  const showReasoningView = (): Promise<boolean> =>
    (showReasoningMemo ??= chatDoc === null ? Promise.resolve(false) : showsReasoning(ctx, chatDoc));
  // A row's reasoning is never in the window (codex pass 1 on 0.103.0: a window of rows
  // that each carry one read past Convex's 16 MiB): the layout marks the rows that carry one,
  // and the reader fetches one text when it opens it (`getRowReasoning`). A conversation
  // that hides reasoning gets no mark.
  const layoutForView = async (layout: LayoutRow[]): Promise<LayoutRow[]> =>
    !layout.some((r) => r.thinking === true) || (await showReasoningView()) ? layout : layoutWithoutReasoning(layout);
  // R4 (no visible duplicate) is decided over every assistant bubble of a conversation that
  // stored transcript content (`on`); any other conversation reads exactly what it did.
  // Bounded read: most-recent MESSAGE_WINDOW messages, newest first — fewer when their
  // documents alone weigh CHAT_VIEW_MESSAGE_DOCS_BYTES.
  const { docs: recentDesc, cut: docsCut } = await windowDocs(ctx, meter, id, CHAT_VIEW_MESSAGE_DOCS_BYTES);
  // …and over a copy of such a conversation (an import, a fork): its rows-composed
  // bubbles show the same decisions without the copy pretending it read a transcript
  // (codex review 17). A conversation with neither reads exactly what it did.
  const decidesDisplay =
    chatDoc?.transcriptSeenAt !== undefined || recentDesc.some((m) => m.rowLayout !== undefined);

    // Present in LOGICAL turn order (see lib/messageOrder): identical to creation
    // time for idle sends + assistants, but a mid-turn QUEUE follow-up's orderTime
    // places it AFTER the in-flight turn instead of where its early _creationTime
    // fell. The window above is still read by _creationTime — valid because an
    // orderTime-bearing row always has a recent _creationTime (it can't escape the
    // newest-N window). Tie-break by _creationTime for a stable order.
    const messages = [...recentDesc].sort(compareOrder);

    // AUTHOR NAMES for a group conversation. One profile read per DISTINCT author
    // in the window, not per message: a 200-message window written by three people
    // costs three reads. Empty (and free) on a solo chat, which is every chat until
    // somebody is invited.
    //
    // A name belongs to the account that wrote the words: a message OLDER than its
    // author's current profile was written by a deleted account whose users row
    // was provisioned again — the same rule as a seat (lib/chatAccess.seatIsCurrent)
    // — and is shown like any author without a profile ("?"), never under the
    // successor's name. The reader's own turns and mentions follow the same rule.
    const authorProfiles = new Map<string, { name: string; since: number } | null>();
    const namedUsers: Id<"users">[] = [];
    for (const msg of messages) {
      if (msg.authorUserId !== undefined) namedUsers.push(msg.authorUserId);
      for (const mention of msg.mentions ?? []) namedUsers.push(mention.userId);
    }
    namedUsers.push(viewerId);
    for (const author of namedUsers) {
      if (authorProfiles.has(String(author))) continue;
      const profile = await ctx.db
        .query("profiles")
        .withIndex("by_user", (q) => q.eq("userId", author))
        .unique();
      authorProfiles.set(
        String(author),
        profile === null
          ? null
          : {
              name: profile.name ?? profile.email ?? profile.canonical ?? "?",
              since: profile._creationTime,
            },
      );
    }
    /** The account `userId` names NOW, if it existed when `writtenAt` was written. */
    const currentAt = (userId: Id<"users">, writtenAt: number) => {
      const p = authorProfiles.get(String(userId));
      return p !== undefined && p !== null && writtenAt >= p.since ? p : null;
    };
    const nameAt = (userId: Id<"users">, writtenAt: number) =>
      currentAt(userId, writtenAt)?.name ?? "?";

    // Dispatch lifecycle per message (queued | pending | sent | failed) — a CONSTANT
    // 4-read budget (see loadOutboxByMessage), NOT per-message. The frontend reads
    // `outbox.status === "queued"` to badge a mid-turn QUEUE follow-up "En attente"
    // (message badge + the synthetic placeholder RunStatus). Outbox transitions are
    // infrequent (send/dispatch/drain), NOT per-token, so this does not reintroduce a
    // per-delta re-run of this heavy view.
    const { byMessage: outboxByMsg } = await loadOutboxByMessage(ctx, id);

    // THE AGENTS a user turn is addressed to, by name — one read per DISTINCT agent
    // named in the window (a room holds a handful), none on a chat that never names
    // one. The name is today's: an agent mention marks WHO the turn was for, and the
    // span, not the name, is the record.
    const addressedNames = new Map<string, string>();
    for (const msg of messages) {
      for (const a of msg.addressedAgents ?? []) {
        const key = `${a.instanceName}\u0000${a.agentId}`;
        if (addressedNames.has(key)) continue;
        const row = await ctx.db
          .query("agents")
          .withIndex("by_instance_agent", (q) =>
            q.eq("instanceName", a.instanceName).eq("agentId", a.agentId),
          )
          .first();
        addressedNames.set(key, row?.displayName ?? a.agentId);
      }
    }

    // Part resolution, per message (Convex has no SQL join), NEWEST FIRST and one message
    // at a time: each one's reads are charged before the next starts, so the window stops
    // where the budget does (withinReadBudget). Within a message, parts are read lazily —
    // a turn whose parts alone pass the budget stops at the part that crosses it.
    //
    // `bare`: the newest message when it alone does not fit — its own fields and text,
    // WITHOUT its parts or rows (no read at all), marked `partsOmitted`. The conversation
    // opens and shows what the turn said; what it carried stays stored, unshown here.
    // The rows' index reads and documents scanned by every bubble this view composes from its
    // rows, together (codex 0.106.0 pass 26): Convex allows 4 096 index reads per call. A bubble
    // the budget cannot compose whole shows its stored text.
    const rowsBudget: RowsReadBudget = {
      bytes: 0,
      limit: Number.MAX_SAFE_INTEGER,
      queries: 0,
      queryLimit: VIEW_ROWS_QUERIES,
      scanned: 0,
      scanLimit: VIEW_ROWS_SCANNED,
    };
    const viewOf = async (message: Doc<"messages">, bare: boolean) => {
        const partDocs: Doc<"messageParts">[] = [];
        if (!bare) {
          for await (const d of ctx.db
            .query("messageParts")
            .withIndex("by_message", (q) => q.eq("messageId", message._id))) {
            partDocs.push(d);
          }
        }
        partDocs.sort((a, b) => a.order - b.order);
        const transcriptFileOf = new Map<unknown, Id<"transcriptFiles">>();
        for (const d of partDocs) if (d.transcriptFileId !== undefined) transcriptFileOf.set(d.part, d.transcriptFileId);
        // A bare bubble shows no rows: its rows index parts and files it does not read.
        const rowLayout = bare ? undefined : message.rowLayout;
        // Final design step 3: a bubble the transcript rows composed shows them row by
        // row; each file of a row is read with its copy's state. Read only for such a
        // bubble (`rowLayout`): every other one costs exactly what it did.
        const rowFiles = rowLayout === undefined ? undefined : await rowFilesOf(ctx, message);
        // An ACTIVE bubble of a projected conversation: what its rows already say, now
        // (codex review 6 — lib/viewReconcile.ts) — a queue-mode one included, settled or not:
        // its rows, then its own text (lib/liveTail.ts). A SETTLED queue bubble keeps its
        // stored `text` (its rows then its own text, `materializeQueueText`) and carries no
        // row layout: a tab on an older SPA reads a settled bubble's `text` alone (codex
        // 0.106.0 pass 1), this SPA its rows and its own text whole (pass 3).
        const settledQueue = message.liveTail === true && message.status !== "streaming";
        const composedActive =
          !bare &&
          decidesDisplay &&
          message.role === "assistant" &&
          (message.status === "streaming" || message.liveTail === true) &&
          message.rowLayout === undefined
            ? await activeRowLayout(ctx, message, rowsBudget)
            : undefined;
        // `null`: the view's rows budget could not compose it — its stored text shows, as is.
        const rowsCut = composedActive === null;
        const active = composedActive ?? undefined;
        const activeLayout = active?.layout;
        // The rows of an ACTIVE bubble are its layout too: the view, R4 and the SPA treat
        // them as a settled bubble's; the live text adds only the message still being
        // written (src/chat/streamTail.ts).
        const layoutFiles = active === undefined ? rowFiles : await rowFilesOf(ctx, { ...message, rowLayout: active.layout });
        // …and the bytes of the file parts no row of the LAYOUT shows, for a bubble that can
        // share a display group with one (R4 over a mixed group). Every other bubble: no read.
        const liveFileShas =
          !bare && decidesDisplay && message.role === "assistant"
            ? await filePiecesOf(
                ctx,
                partDocs,
                new Set((layoutFiles ?? []).flatMap((f) => (f.fileId === undefined ? [] : [String(f.fileId)]))),
              )
            : undefined;

        const parts: ClientPart[] = [];
        // Codex review 11: the tool parts completed by what the rows say (arguments, result),
        // and a card for each call only a row names — with its payloads — BEFORE the one
        // projection below, so a rebuilt card is read like a live one (same cap, same
        // redaction). Settled bubbles were hydrated in storage (lib/rowParts.ts).
        const rawParts = (
          active !== undefined
            ? hydrateToolParts(partDocs.map((d) => d.part), active.layout, active.payloads)
            : rowLayout !== undefined
              ? hydrateToolParts(partDocs.map((d) => d.part), rowLayout, new Map())
              : partDocs.map((d) => d.part)
        ) as Array<Doc<"messageParts">["part"]>;
        const noteRows = persistedNoteKeys(rowLayout ?? activeLayout);
        for (const part of rawParts) {
          switch (part.kind) {
            case "tool": {
              // Elide oversized input/output from the window read (see PART_FIELD_CAP).
              const inBytes = fieldBytes(part.input);
              const outBytes = fieldBytes(part.output);
              parts.push({
                kind: "tool",
                name: part.name,
                phase: part.phase,
                ...(part.toolCallId !== undefined
                  ? { toolCallId: part.toolCallId }
                  : {}),
                ...(part.textOffset !== undefined
                  ? { textOffset: part.textOffset }
                  : {}),
                ...(part.inputFromTranscript === true ? { inputFromTranscript: true } : {}),
                ...(part.parentToolCallId !== undefined ? { parentToolCallId: part.parentToolCallId } : {}),
                // REDACTED ON READ, not only on write. The bridge stopped storing
                // `sessions_yield.message`, which covers new turns and nothing
                // else: every conversation that ran before the repair still holds
                // it, and this projection handed it straight to `ToolCard`.
                ...(part.input === undefined && part.inputOmittedBytes !== undefined
                  ? { inputOmitted: true, inputBytes: part.inputOmittedBytes }
                  : inBytes > PART_FIELD_CAP
                  ? { inputOmitted: true, inputBytes: inBytes }
                  : { input: readableToolValue(part.name, part.input, "input") }),
                ...(part.output === undefined && part.outputOmittedBytes !== undefined
                  ? { outputOmitted: true, outputBytes: part.outputOmittedBytes }
                  : outBytes > PART_FIELD_CAP
                  ? {
                      outputOmitted: true,
                      outputBytes: outBytes,
                      // …but keep the structured copy when it fits on its own.
                      ...(elidedDetails(part.name, part.output)),
                    }
                  : {
                      output: readableToolValue(part.name, part.output, "output"),
                    }),
              });
              break;
            }
            case "media":
            case "file": {
              // Resolve storage id -> signed URL. Requires a live deployment to
              // produce a real URL; offline this returns null.
              const url = await ctx.storage.getUrl(part.storageId);
              parts.push({
                kind: part.kind,
                url,
                storageId: part.storageId,
                filename: part.filename,
                mimeType: part.mimeType,
                // Final design step 3: the transcript file this part shows (its row's).
                ...(transcriptFileOf.get(part) !== undefined ? { transcriptFileId: transcriptFileOf.get(part) } : {}),
              });
              break;
            }
            case "cron": {
              // Compact and bounded at write time (core/cron-part.ts) — ship as-is.
              parts.push(part);
              break;
            }
            case "plan": {
              // Compact and bounded at write time (core/plan-part.ts) — ship as-is.
              parts.push(part);
              break;
            }
            case "reasoning": {
              if (part.nature === "thinking" && !(await showReasoningView())) break;
              // A work note its row already shows (lib/reasoningDisplay.ts persistedNoteKeys).
              if (part.nature !== "thinking" && part.itemKey !== undefined && noteRows.has(part.itemKey)) break;
              const tBytes = fieldBytes(part.text);
              const facts = {
                ...(part.nature !== undefined ? { nature: part.nature } : {}),
                ...(part.itemKey !== undefined ? { itemKey: part.itemKey } : {}),
                ...(part.textOffset !== undefined ? { textOffset: part.textOffset } : {}),
                ...(part.textCapped === true ? { textCapped: true } : {}),
              };
              // A reasoning part is bounded at write (MESSAGE_THINKING_BYTES, stream.ts):
              // shown whole, never elided.
              parts.push(
                tBytes > PART_FIELD_CAP && part.nature !== "thinking"
                  ? { kind: "reasoning", textOmitted: true, textBytes: tBytes, ...facts }
                  : { kind: "reasoning", text: part.text, ...facts },
              );
              break;
            }
            case "provenance":
              // COMPACT projection (Codex review P2): the reactive stream
              // carries the whole MESSAGE_WINDOW, so shipping the `full`-level
              // excerpts verbatim could reach tens of MB (200 msgs × 8
              // reports × 32KB) even with the Sources panel collapsed. Strip
              // item texts here; `hasExcerpts` tells the UI whether expanding
              // should fetch the bounded per-message detail
              // (getProvenanceParts) on demand.
              // A report with no real source left (a search that found nothing) is
              // not a source of the reply: no Sources card for it.
              {
                const reported = sourceReport(part);
                if (reported !== null) parts.push(compactProvenancePart(reported));
              }
              break;
            case "widget":
              // A descriptor — bounded at write time (stream.addPart) — ship as-is.
              parts.push(part);
              break;
            case "compaction":
              // Gateway context-compaction marker (content-free by construction:
              // phase + timestamp). Always shipped — the user-facing "context was
              // optimized" note is not a tool detail.
              // `reason` RIDES: it is the whole point of the marker's cause
              // sentence, and it is allowlisted by the bridge AND re-checked at
              // ingest. Stripping it here made the sentence unreachable — the
              // measurement existed and the reader never saw it.
              parts.push({
                kind: "compaction",
                phase: part.phase,
                at: part.at,
                ...(part.reason !== undefined ? { reason: part.reason } : {}),
              });
              break;
            case "model_fallback":
              // Model names only, bounded at write (stream.noteModelFallback): as-is.
              parts.push(part);
              break;
            case "gateway_notice":
              // The gateway's own sentence, bounded at write (stream.noteGatewayNotice).
              parts.push(part);
              break;
          }
        }

        return {
          _id: message._id,
          chatId: message.chatId,
          _creationTime: message._creationTime,
          // Logical-order stamp (fork copies carry the SOURCE time here) — the
          // client shows `orderTime ?? _creationTime` as the message's moment.
          orderTime: message.orderTime,
          // Stable end of the generation window (first terminal transition,
          // stamped once by stream.finalize) — feeds the reply-duration UI.
          finalizedAt: message.finalizedAt,
          role: message.role,
          status: message.status,
          runId: message.runId,
          // TRUE only when a delivery/announce actually MERGED into this
          // bubble (reopen history) — the renderer skips its typewriter
          // replay there; a fail-closed FRESH delivery bubble keeps it.
          hasMergedRuns: (message.mergedAnnounceRuns?.length ?? 0) > 0,
          // TRUE while the PRE-MERGE reply is parked on this bubble (presence
          // only — never the text). Set for the duration of a merge, consumed
          // on success/abort, PRESERVED on error. Its presence says the turn
          // answered and it is the REPORT that is in flight or failed — the
          // discriminator lib/diagnose needs once the merge has rotated runId.
          hasAnnouncePrefix: message.announcePrefix !== undefined,
          // What this bubble WAS before a delivery took its runId (schema note).
          // UNDEFINED on rows written before the stamp existed — readers fall
          // back to `hasMergedRuns`, the old inference.
          mergedIntoTurn: message.mergedIntoTurn,
          // Where a yielded turn's merged continuation begins (schema note): the
          // renderer places the delegated children's replies here.
          continuationAt: message.continuationAt,
          // One position per merged continuation, with the batch it answered.
          continuations: message.continuations,
          // …and which of those batches the bubble visibly FOLLOWED UP (text after
          // the batch, or a file one of its runs delivered): a failed child the
          // agent received and answered is not the bubble's verdict — one it
          // received and left unanswered still is. Ids only.
          followedUpChildRunIds:
            message.continuations === undefined
              ? undefined
              : followedUpChildRunIds(
                  message.text,
                  message.continuations,
                  partDocs
                    .filter((d) => d.part.kind === "file" || d.part.kind === "media")
                    .map((d) => d.announceRun),
                ),
          // MULTI-AGENT per-turn routing (read projection only — routing/dispatch is
          // owned server-side). Which agent THIS turn was addressed to; absent on a
          // single-agent message. The frontend attributes each reply (inheriting the
          // preceding user turn's agent for an assistant that lacks its own) and
          // defaults the composer to the last-used agent.
          routedInstanceName: message.routedInstanceName,
          routedAgentId: message.routedAgentId,
          // GROUP CHAT: who wrote this turn, when it was not the chat owner.
          // Resolved to a NAME here (the client never receives the other person's
          // user id) and absent on every solo conversation, which keeps this hot
          // per-message view exactly as wide as it was.
          ...(message.authorUserId === undefined
            ? {}
            : { authorName: nameAt(message.authorUserId, writtenAtOf(message)) }),
          // TRANSCRIPT PROJECTION `on` (phase 3): what the gateway does with this input
          // (accepted / queued / steered / persisted / cancelled / interrupted).
          ...(message.role === "user" && message.custody !== undefined
            ? { custody: message.custody }
            : {}),
          // …and, ONLY while the gateway holds it queued, its send identity: the composer
          // matches it against the queue facts of its own session (followUp.followUpState),
          // which never load a message (codex phase 6 pass 5). Absent everywhere else.
          ...(message.role === "user" && message.custody === "queued" && message.sendId !== undefined
            ? { queuedSendId: message.sendId }
            : {}),
          // …and the bubble of a run that settled because an input was STEERED into it:
          // what the run wrote before the cut (often tool work only).
          ...(message.role === "assistant" && message.finalizeCause === "steer_segment"
            ? { steerSegment: true }
            : {}),
          // …and the display group of a delegation chain (phase 5): consecutive bubbles
          // sharing it read as ONE answer. Absent everywhere else.
          ...(message.displayGroupId !== undefined ? { displayGroupId: message.displayGroupId } : {}),
          // …and what is known of a turn the gateway cut (a restart, a stop) and resumed
          // by itself: the bubble states it (lib/restartRecovery.ts). Absent everywhere else.
          ...(message.role === "assistant" && message.interruption !== undefined
            ? { interruption: message.interruption }
            : {}),
          // Written by the READER — what decides who may rewrite a queued turn
          // (only its author) without handing the client anybody's user id.
          ...(message.role === "user"
            ? {
                mine:
                  (message.authorUserId ?? message.userId) === viewerId &&
                  currentAt(viewerId, writtenAtOf(message)) !== null,
              }
            : {}),
          // WHO THIS TURN NAMES, as spans plus a display name — never another
          // person's id. `isViewer` is what lets the bubble mark the one mention
          // that concerns the reader, which is why they were notified.
          // The AGENTS it is addressed to ride the same list, marked `isAgent`, so
          // the bubble highlights both alike — in text order, as it walks them.
          ...((message.mentions?.length ?? 0) === 0 &&
          (message.addressedAgents?.length ?? 0) === 0
            ? {}
            : {
                mentions: [
                  ...(message.mentions ?? []).map((mention) => ({
                    start: mention.start,
                    end: mention.end,
                    name: nameAt(mention.userId, writtenAtOf(message)),
                    isViewer:
                      String(mention.userId) === String(viewerId) &&
                      currentAt(viewerId, writtenAtOf(message)) !== null,
                  })),
                  ...(message.addressedAgents ?? []).map((a) => ({
                    start: a.start,
                    end: a.end,
                    name:
                      addressedNames.get(`${a.instanceName}\u0000${a.agentId}`) ??
                      a.agentId,
                    isViewer: false,
                    isAgent: true,
                  })),
                ].sort((a, b) => a.start - b.start),
              }),
          // IMPORTED history: the agent that answered, as a name only. Absence of
          // `routedAgentId` already means "inherit the turn's agent, else the
          // chat's", so without this the reader would see an imported reply
          // attributed to whichever agent they later bind.
          importedAgentLabel: message.importedAgentLabel,
          // The conversation's own, used only where neither the message nor the
          // turn it answers names one.
          chatImportedAgentLabel,
          // QUOTE-REPLY: the block this user turn replies to (collapsed header
          // in the bubble). The stored excerpt is the display truth even if the
          // quoted message is later deleted.
          // Sent as the ARRAY whatever the row's vintage — the thread renders
          // one chip per passage and never has to know which fields were used.
          // Omitted entirely when the turn quotes nothing: this view is the hot
          // per-message path and an empty array on every row is pure weight.
          //
          // The three SINGULAR fields ride alongside during the deployment
          // window: a tab still running the previous bundle reads only those,
          // and dropping them would make every quote header vanish from it —
          // including on rows that tab had just written. They mirror the FIRST
          // passage, which is exactly what that bundle could display anyway.
          // Remove them once no old bundle is served.
          ...quoteProjection(message),
          // The live streaming tokens of a CURRENT-version turn live in the
          // `streamingText` table (read by the cheap getStreamingText), so this heavy
          // view does not re-run per delta — the frontend overlays them by id. The
          // `liveText ?? text` fallback is for a message that was MID-STREAM across
          // the deploy to the split: its tokens are still on the legacy `liveText`
          // and it has no streamingText row, so without this it would render empty
          // until its next delta/finalize. SAFE for the perf goal: the new write path
          // never writes `liveText` per delta (it writes streamingText), so reading it
          // here cannot reintroduce a per-delta re-run.
          text:
            message.status === "streaming"
              ? (message.liveText ?? message.text)
              : message.text,
          // A row the backfill has not reached still holds the credential id, and the
          // backfill is operator-invoked, so a read can always precede it (codex).
          error: maskCredentialId(message.error),
          errorCode: message.errorCode, // stable curated code (set by failDispatch)
          // WHY the turn closed (diagnosis only). INERT for the browser — no
          // client path reads it, and it must stay that way: it names a mechanism,
          // not something to tell a reader. It rides this projection because the
          // observability inspector consumes the EXACT client path by design, so
          // that a structural bug cannot surface in one and not the other.
          finalizeCause: message.finalizeCause,
          // …and the verdicts of this bubble's earlier generations (merged
          // bubbles only). Inert for the browser, for the same reason.
          priorFinalizeCauses: message.priorFinalizeCauses,
          // The user's Stop landed on this block while its delegated work ran.
          // Carried so the reply can be marked interrupted WITHOUT its status or
          // its text being rewritten.
          interruptedAt: message.interruptedAt,
          // Visible auto-retry countdown (turnRetry stamp): attempt/max/firesAt.
          autoRetry: message.autoRetry,
          // …and what became of it when the card survived it (turnRetry).
          autoRetryOutcome: message.autoRetryOutcome,
          // L2: ready downloadable-attachment count (subtle Sources-chip badge).
          attachedDocCount: message.attachedDocCount,
          // Dispatch lifecycle (queued | pending | sent | failed); null when no outbox
          // row (assistant messages; or a user message older than the outbox read cap).
          // Drives the mid-turn QUEUE "En attente" badge + placeholder.
          outbox: outboxByMsg.get(message._id) ?? null,
          updatedAt: message.updatedAt,
          // The live parts once the rows have spoken (lib/viewReconcile.ts): a card takes
          // its row's outcome, a card only a row names is added.
          parts: reconcileToolParts(parts, rowLayout ?? activeLayout) as ClientPart[],
          ...(rowLayout !== undefined ? { rowLayout: await layoutForView(rowLayout), rowFiles } : {}),
          ...(active !== undefined
            ? {
                ...(settledQueue
                  ? {}
                  : {
                      rowLayout: await layoutForView(active.layout),
                      rowFiles: layoutFiles,
                      // The composition is the text the layout indexes; the SPA overlays the
                      // live text and keeps only its tail (`activeRows.persisted`).
                      text: active.text,
                    }),
                activeRows: {
                  text: active.text,
                  // The rows' texts a CUMULATIVE live text is reduced by (src/chat/streamTail.ts).
                  // None in queue mode: its live text holds no row (an older SPA, which reduces
                  // whatever it is given, then reduces nothing — codex 0.106.0 pass 4).
                  persisted: message.liveTail === true ? [] : active.persisted,
                  // A SETTLED queue bubble's row layout, for this SPA only: an older SPA reads
                  // a settled bubble's `text` alone (codex 0.106.0 pass 4).
                  ...(settledQueue ? { rowLayout: await layoutForView(active.layout), rowFiles: layoutFiles } : {}),
                  // Queue mode: the bubble's own text, shown AS IS after its rows (the live
                  // text overlays it while it streams).
                  ...(message.liveTail === true
                    ? {
                        tail:
                          message.status === "streaming"
                            ? withoutLead(message.liveText ?? message.text, queueLeadOf(message))
                            : (message.liveTailText ?? message.text),
                        // …and what it shows BEFORE its rows: a merge's parent reply.
                        ...(queueLeadOf(message) !== "" ? { lead: queueLeadOf(message) } : {}),
                      }
                    : {}),
                },
              }
            : {}),
          // A SETTLED queue bubble NO row composes: its own text and lead, whole (codex 0.106.0
          // pass 11) — its stored `text` is a copy cut to fit one document beside them.
          ...(active === undefined &&
          !rowsCut &&
          !bare &&
          settledQueue &&
          message.rowLayout === undefined &&
          message.liveTailText !== undefined
            ? {
                activeRows: {
                  text: "",
                  persisted: [],
                  tail: message.liveTailText,
                  ...(queueLeadOf(message) !== "" ? { lead: queueLeadOf(message) } : {}),
                },
              }
            : {}),
          ...(message.liveTail === true ? { liveTail: true as const } : {}),
          // …a queue-mode merge's parent reply, for the live overlay of a bubble no row composes.
          ...(message.liveTail === true && queueLeadOf(message) !== "" ? { queueLead: queueLeadOf(message) } : {}),
          ...(liveFileShas !== undefined && liveFileShas.length > 0 ? { liveFileShas } : {}),
          ...(bare ? { partsOmitted: true as const } : {}),
        };
    };
    const { built, cut } = await withinReadBudget(
      meter,
      CHAT_VIEW_READ_BUDGET_BYTES,
      recentDesc,
      (m) => viewOf(m, false),
      (m) => viewOf(m, true),
    );
    // Thread order (see above), and the window's own truth on its first row: older
    // messages may be missing — a full window, or one the budget stopped. The client reads
    // this flag, never the row count (src/chat/transcriptExport.ts windowIsTruncated).
    const windowTruncated = docsCut || cut;
    const result = built
      .sort(compareOrder)
      .map((row, i) => ({ ...row, ...(windowTruncated && i === 0 ? { windowTruncated: true as const } : {}) }));

  // Olivier's R4 decision: no visible duplicate. Decided over the window, in thread order,
  // group by group (lib/displayDedup.ts) — a display fact, never a stored one.
  return withDisplayDecisions(result);
}

/** The bytes `displayReport` may read. It rides `projectionReportInternal` AFTER the
 *  projection report has read up to PROJECTION_READ_BUDGET_BYTES (6 MiB), so it keeps to
 *  what is left under Convex's 16 MiB with a margin, bounded like the view it mirrors. */
export const DISPLAY_REPORT_READ_BUDGET_BYTES = 4 * 1024 * 1024;

/** What the display withholds in a chat's recent bubbles (Olivier's R4 decision) — the
 *  metadata `diagnose_chat` reports: message and row ids, the rule, never content.
 *  Over the newest bubbles whose reads fit DISPLAY_REPORT_READ_BUDGET_BYTES — the same
 *  bounded walk as the view; `windowTruncated` says older ones may be left out. */
export async function displayReport(
  rawCtx: QueryCtx,
  chatId: Id<"chats">,
): Promise<{
  bubbles: number;
  hiddenFiles: number;
  hiddenRows: number;
  decisions: DedupDecision[];
  windowTruncated: boolean;
}> {
  const meter: ArmedReadMeter = { bytes: 0, ceiling: Infinity };
  const ctx = meteredCtx(rawCtx, meter);
  const { docs, cut: docsCut } = await windowDocs(ctx, meter, chatId, DISPLAY_REPORT_READ_BUDGET_BYTES / 2);
  const { built, cut } = await withinReadBudget(meter, DISPLAY_REPORT_READ_BUDGET_BYTES, docs, async (m) => {
    if (m.role !== "assistant") return null;
    // EVERY part, as the conversation view reads them: R4 here decides over what it renders.
    const partDocs: Doc<"messageParts">[] = [];
    for await (const d of ctx.db
      .query("messageParts")
      .withIndex("by_message", (q) => q.eq("messageId", m._id))) {
      partDocs.push(d);
    }
    const rowFiles = m.rowLayout !== undefined ? await rowFilesOf(ctx, m) : undefined;
    return {
      ...m,
      ...(rowFiles !== undefined ? { rowFiles } : {}),
      liveFileShas: await filePiecesOf(
        ctx,
        partDocs,
        new Set((rowFiles ?? []).flatMap((f) => (f.fileId === undefined ? [] : [String(f.fileId)]))),
      ),
    };
  });
  const views = built.flatMap((v) => (v === null ? [] : [v])).sort(compareOrder);
  const decided = withDisplayDecisions(views);
  const decisions = decided.flatMap((m) => m.displayHidden ?? []);
  return {
    bubbles: views.length,
    hiddenFiles: decisions.filter((d) => d.rule === "same_sha256_in_group").length,
    hiddenRows: decisions.filter((d) => d.rule === "repeated_text_in_group").length,
    decisions: decisions.slice(0, 50),
    windowTruncated: docsCut || cut,
  };
}

/** `_storage.sha256` (base64) → hex, the encoding `transcriptFiles.sha256` keeps. */
function base64ToHex(b64: string): string | undefined {
  try {
    const bin = atob(b64);
    let hex = "";
    for (let i = 0; i < bin.length; i++) hex += bin.charCodeAt(i).toString(16).padStart(2, "0");
    return hex.length === 64 ? hex : undefined;
  } catch {
    return undefined;
  }
}

/**
 * THE FILE PIECES A BUBBLE SHOWS BESIDE ITS ROWS, with their bytes (sha256, hex) — what R4
 * decides over (lib/displayDedup.ts). Which pieces, in which order, and the bound: the
 * view's one reconciliation (lib/viewReconcile.ts `renderedFilePieces`), over EVERY file
 * part of the bubble — the bound counts rendered pieces, never cards or plans. Read only for
 * a conversation that stored transcript content (`on`).
 */
async function filePiecesOf(
  ctx: QueryCtx,
  partDocs: ReadonlyArray<Doc<"messageParts">>,
  rowFileIds: ReadonlySet<string>,
): Promise<Array<{ storageId: string; sha256?: string }>> {
  const pieces: FilePiece[] = [];
  for (const d of partDocs) {
    if (d.part.kind !== "media" && d.part.kind !== "file") continue;
    pieces.push({
      storageId: String(d.part.storageId),
      ...(d.transcriptFileId !== undefined ? { transcriptFileId: String(d.transcriptFileId) } : {}),
      order: d.order,
    });
  }
  // The row position of each derived part still in the running (bounded by the layout).
  const derivedLeft = pieces.filter((p) => p.transcriptFileId !== undefined && !rowFileIds.has(p.transcriptFileId));
  for (const p of derivedLeft.slice(0, LAYOUT_MAX_FILES)) {
    const record = await ctx.db.get(p.transcriptFileId as Id<"transcriptFiles">);
    if (record === null) continue;
    const row = await ctx.db
      .query("transcriptRows")
      .withIndex("by_chat_session_entry", (q) =>
        q.eq("chatId", record.chatId).eq("sessionKey", record.sessionKey).eq("entryId", record.entryId),
      )
      .first();
    if (row !== null) p.seq = row.seq;
    p.blockIndex = record.blockIndex;
  }
  const out: Array<{ storageId: string; sha256?: string }> = [];
  for (const p of renderedFilePieces(pieces, rowFileIds)) {
    const meta = await ctx.db.system.get(p.storageId as Id<"_storage">);
    const sha256 = meta === null ? undefined : base64ToHex(meta.sha256);
    out.push({ storageId: p.storageId, ...(sha256 !== undefined ? { sha256 } : {}) });
  }
  return out;
}

/**
 * WHAT THE ROWS OF AN ACTIVE BUBBLE ALREADY SAY (codex review 6): the layout of the rows of
 * its run received so far — their files, cards and their outcome, widgets — composed by the
 * planner's own function (lib/bubbleProjection.ts `composeBubble`), so the view shows them
 * from the moment the rows exist, not at the terminal. Only the rows not placed in another
 * bubble, of the bubble's own session and segment, at most `LAYOUT_MAX_ROWS`. Undefined:
 * nothing to say (no rows yet, or not a projected conversation).
 */
type ActiveRows = {
  layout: LayoutRow[];
  /** The rows' composition (the layout's spans index it). */
  text: string;
  /** The run's own assistant rows' texts, in transcript order — what the SPA retires from
   *  the head of the live cumulative text (src/chat/streamTail.ts, the Control UI's rule). */
  persisted: Array<{ role: string; runId: string | null; commentaryItemId?: string; text: string | null }>;
  /** The payloads the rows' tool blocks carry, by call id (lib/viewReconcile.ts). */
  payloads: Map<string, ToolPayload>;
};

/** Index reads and documents scanned a chat view's row compositions may take together. */
const VIEW_ROWS_QUERIES = 2_000;
const VIEW_ROWS_SCANNED = 12_000;

async function activeRowLayout(ctx: QueryCtx, message: Doc<"messages">, budget?: RowsReadBudget): Promise<ActiveRows | undefined | null> {
  if (budgetSpent(budget)) return null;
  // The rows of its run, session and segment, unplaced — under the name its ROWS carry (a
  // bubble the live stream opened under a queued input's client run names its execution run
  // beside it, stream.ts `linkRunBubble`); a queue bubble's due rows left out
  // (lib/liveTail.ts `bubbleRowsOf`, shared with the text every other reader stores).
  const selected = await bubbleRowsOf(ctx, message, budget);
  if (selected === undefined) return undefined;
  // Cut short by the view's budget — or, settled, by any bound: never a partial composition
  // shown as the whole answer; its stored text shows (codex 0.106.0 passes 26-27). A bubble
  // still streaming keeps the rows read, its live text after them.
  if (!selected.complete && (budgetSpent(budget) || message.status !== "streaming")) return null;
  const { runId } = selected;
  const rows = [];
  const persisted: ActiveRows["persisted"] = [];
  const toolBlocks: Array<NonNullable<Doc<"transcriptRowTexts">["blocks"]>[number]> = [];
  // The display order of the planner (`composeBubble`): seq, a segment before its owner,
  // segments in `chat.history`'s order — what the tail resolver consumes in turn.
  for (const { d, doc } of selected.rows) {
    // The messages upstream's resolver reads (src/chat/streamTail.ts): each visible assistant
    // row with its identity — its run (a row shown with a presentation owner names none of
    // its own), a keyed stream segment (commentary), its text.
    for (const b of doc?.blocks ?? []) if (b.type === "tool") toolBlocks.push(b);
    if (d.role.toLowerCase() === "assistant" && !d.hidden) {
      persisted.push({
        role: "assistant",
        // Under the BUBBLE's run name, the one the SPA tells the live text's recorded prefix
        // by: a late-linked bubble's rows carry its execution run, every row read here does
        // (`runId` above), and a client that knows only `message.runId` reads them the same.
        runId: d.presentationOwner === true ? null : (message.runId ?? null),
        ...(d.streamSegment === true ? { commentaryItemId: "segment" } : {}),
        text: doc?.text ?? null,
      });
    }
    rows.push(toPlanRow(d, shownOfDoc(doc)));
  }
  // The shown rows past the layout's bound: composed by the planner too, after the laid-out
  // ones (lib/liveTail.ts `composeWithOverflow`, codex 0.106.0 passes 21-28).
  const overflowRows = [];
  for (const { d, doc } of selected.overflow) {
    for (const b of doc?.blocks ?? []) if (b.type === "tool") toolBlocks.push(b);
    if (d.role.toLowerCase() === "assistant") {
      persisted.push({ role: "assistant", runId: d.presentationOwner === true ? null : (message.runId ?? null), text: doc?.text ?? null });
    }
    overflowRows.push(toPlanRow(d, shownOfDoc(doc)));
  }
  const { text, layout } = composeWithOverflow(rows, overflowRows);
  return layout.length > 0 || persisted.length > 0
    ? { layout, text, persisted, payloads: toolPayloadsOf(toolBlocks) }
    : undefined;
}

/** Whether the UNASSIGNED rows of `runId` are held back from every bubble: a deleted segment
 *  of the run still awaits the cut that starts it (`transcriptTombstones.awaitsCut`), so
 *  which segment such a row belongs to cannot be told yet — the projection places none of
 *  them until the cut (transcriptProjection.ts), and no view shows one meanwhile. */
async function unassignedRowsHeld(
  ctx: QueryCtx,
  chatId: Id<"chats">,
  sessionKey: string,
  runId: string,
): Promise<boolean> {
  return (await tombstonedSegments(ctx, chatId, sessionKey, runId)).awaiting.length > 0;
}

/** The state of each file a bubble's rows name (final design step 3). */
async function rowFilesOf(ctx: QueryCtx, message: Doc<"messages">): Promise<RowFileView[]> {
  const out: RowFileView[] = [];
  // The layout's own bound on files (lib/bubbleProjection.ts `LAYOUT_MAX_FILES`), over EVERY
  // row: a queue bubble's layout runs past LAYOUT_MAX_ROWS (its overflow, lib/liveTail.ts
  // `composeWithOverflow`) and a row past it renders its files too (codex 0.106.0 pass 29).
  let files = 0;
  for (const row of message.rowLayout ?? []) {
    for (const f of row.files ?? []) {
      if (++files > LAYOUT_MAX_FILES) return out;
      // A remote https reference: shown as is, never copied (no record to read).
      if (f.remoteUrl !== undefined) {
        out.push({
          entryId: row.entryId,
          blockIndex: f.blockIndex,
          state: "remote",
          url: f.remoteUrl,
          ...(f.label !== undefined ? { label: f.label } : {}),
          ...(f.mimeType !== undefined ? { mimeType: f.mimeType } : {}),
        });
        continue;
      }
      const record = await fileOfLayout(ctx, message, row.entryId, f);
      out.push({
        entryId: row.entryId,
        blockIndex: f.blockIndex,
        ...(record === null
          ? { state: "pending" as const }
          : {
              fileId: record._id,
              state: record.state,
              ...(record.reason !== undefined ? { reason: record.reason } : {}),
              ...(record.label !== undefined ? { label: record.label } : {}),
              kind: record.kind,
              ...(record.mimeType !== undefined ? { mimeType: record.mimeType } : {}),
              ...(record.sizeBytes !== undefined ? { sizeBytes: record.sizeBytes } : {}),
              ...(record.sha256 !== undefined ? { sha256: record.sha256 } : {}),
              // The copy itself, read now (codex review 8): a row's copied file shows
              // whatever derived part exists or not yet — the view never waits for one.
              ...(record.state === "copied" && record.storageId !== undefined
                ? { storageId: String(record.storageId), url: (await ctx.storage.getUrl(record.storageId)) ?? undefined }
                : {}),
            }),
      });
    }
  }
  return out;
}


export type RowFileView = {
  entryId: string;
  blockIndex: number;
  fileId?: Id<"transcriptFiles">;
  /** `remote`: an https reference the reader's browser loads (`url`), never copied. */
  state: "pending" | "copied" | "gone" | "refused" | "remote";
  url?: string;
  reason?: string;
  label?: string;
  kind?: string;
  mimeType?: string;
  sizeBytes?: number;
  sha256?: string;
};

/** Attach the display decisions (lib/displayDedup.ts) to the bubbles of a window. */
export function withDisplayDecisions<
  M extends {
    _id: Id<"messages">;
    role: string;
    text: string;
    displayGroupId?: string;
    rowLayout?: Doc<"messages">["rowLayout"];
    rowFiles?: RowFileView[];
    liveFileShas?: ReadonlyArray<{ storageId: string; sha256?: string }>;
    /** A settled queue bubble's layout rides here (its top-level one stays absent for an
     *  older SPA): it is deduplicated like any (codex 0.106.0 pass 5). */
    activeRows?: { text: string; rowLayout?: Doc<"messages">["rowLayout"]; rowFiles?: RowFileView[] };
  },
>(messages: M[]): Array<M & { displayHidden?: DedupDecision[] }> {
  const bubbles: DedupBubble[] = [];
  for (const m of messages) {
    const layout = m.rowLayout ?? m.activeRows?.rowLayout;
    if (m.role !== "assistant" || (layout === undefined && m.liveFileShas === undefined)) continue;
    // The text and the files the layout indexes: the bubble's own, or its active rows'.
    const indexed = m.rowLayout !== undefined ? m.text : (m.activeRows?.text ?? m.text);
    const files = m.rowLayout !== undefined ? m.rowFiles : m.activeRows?.rowFiles;
    bubbles.push({
      messageId: String(m._id),
      groupId: m.displayGroupId ?? String(m._id),
      ...(m.liveFileShas !== undefined ? { parts: m.liveFileShas } : {}),
      rows: (layout ?? []).map((r) => ({
        entryId: r.entryId,
        text: indexed.slice(r.start, r.end),
        files: (r.files ?? []).map((f) => {
          const sha = files?.find((x) => x.entryId === r.entryId && x.blockIndex === f.blockIndex)?.sha256;
          return { blockIndex: f.blockIndex, ...(sha !== undefined ? { sha256: sha } : {}) };
        }),
      })),
    });
  }
  const decisions = displayDecisions(bubbles);
  if (decisions.length === 0) return messages;
  const byMessage = new Map<string, DedupDecision[]>();
  for (const d of decisions) byMessage.set(d.messageId, [...(byMessage.get(d.messageId) ?? []), d]);
  return messages.map((m) => {
    const hidden = byMessage.get(String(m._id));
    return hidden === undefined ? m : { ...m, displayHidden: hidden };
  });
}

/**
 * Bounded reverse map messageId -> { outboxId, status } for a chat (the dispatch
 * JOIN KEY). FOUR indexed point-range reads (one per lifecycle status, capped),
 * joined in memory — a CONSTANT read budget independent of message count. (A
 * per-message `outbox.by_message` reverse lookup would be O(messages) on a
 * key-authed/MCP path — the exact read-amplification the listChats incident
 * warns against.) `outbox` rows are never deleted for a live chat, so the key is
 * durably recoverable, not just for in-flight turns. The resulting
 * `chatId:outboxId` is the correlationId of this turn's chat.send / openclaw.dispatch
 * (and the forthcoming openclaw.rehydrate) traces — so a chat-state message can be
 * stitched to its dispatch chain via list_traces. `truncated` flags a status slice
 * that hit the cap (a very long chat), never a silent drop.
 */
async function loadOutboxByMessage(
  ctx: QueryCtx,
  chatId: Id<"chats">,
): Promise<{
  byMessage: Map<string, { outboxId: Id<"outbox">; status: string }>;
  truncated: boolean;
}> {
  const byMessage = new Map<
    string,
    { outboxId: Id<"outbox">; status: string }
  >();
  let truncated = false;
  const STATUSES = ["queued", "pending", "sent", "failed"] as const;
  for (const status of STATUSES) {
    const rows = await ctx.db
      .query("outbox")
      .withIndex("by_chat_status", (q) =>
        q.eq("chatId", chatId).eq("status", status),
      )
      .order("desc")
      .take(CHAT_STATE_OUTBOX_CAP + 1);
    if (rows.length > CHAT_STATE_OUTBOX_CAP) truncated = true;
    for (const r of rows.slice(0, CHAT_STATE_OUTBOX_CAP)) {
      // Recent-first within a status; a message maps to exactly one outbox row in
      // practice (dedup on clientMessageId), so first write wins. A CHAINED reply's
      // row shares the message but is not its lifecycle: it stays `queued` while the
      // head runs, and read here it would send the question back to the queue dock.
      if (r.chainStep !== undefined) continue;
      if (r.messageId !== undefined && !byMessage.has(r.messageId)) {
        byMessage.set(r.messageId, { outboxId: r._id, status });
      }
    }
  }
  return { byMessage, truncated };
}

/** One content-free sub-agent row for the chat-state summary. */
type SubAgentEntry = {
  childIdShort: string;
  status: SubAgentStatus;
  errorCategory: string;
  /** The STABLE failure class of the child's error (W2 / G-11), allowlisted at
   *  ingest — the value an operator can AGGREGATE ("how many sub-agents died of
   *  context overflow this week"), which `errorCategory` (a text heuristic)
   *  could never answer. null when the child did not fail, or when its prose
   *  matched nothing recognizable. SOC2-safe: an enum, never gateway text. */
  errorCode: string | null;
  hasTaskName: boolean;
  // The spawning assistant message — surfaces the parent<->child CORRELATION for
  // debugging (a structural message id only, never content; SOC2-safe). null for a
  // row written before parentMessageId tagging. This is the field whose absence made
  // a "delegated turn shows no sub-agent" bug hard to diagnose from the obs API.
  parentMessageId: string | null;
  // The message whose RUN this child was born in (`bornOfRun` resolved through the
  // durable `runBubbles` record, else the observed messages' current run ids). A child
  // spawned by a requester-settle continuation has NO `parentMessageId` — the
  // continuation is not a delivery with a carrier row to inherit from — and this is
  // the only join from it to the bubble that delegated it. A structural message id,
  // never the run id itself (it embeds the session key: canonical + chatId).
  bornOfMessageId: string | null;
  // Presence booleans for the two joins a merged hand-off depends on: whether the
  // row knows its child RUN id (what a requester-settle continuation names), and
  // whether its anchor is CORRELATED rather than the bridge's positional fallback.
  // A continuation that opened a second bubble is triaged from these two alone.
  hasChildRunId: boolean;
  anchorExact: boolean;
  // How many tools the child has used (COUNT only — never names/args; SOC2-safe).
  toolCount: number;
  // The child's STATIC session config (CONFIG, not content — SOC2-safe): model /
  // reasoning / speed / control scope / role / depth. Lets the obs MCP diagnose a
  // misconfigured sub-agent (wrong model, unexpected scope/depth) without any content.
  // The parent session key is NEVER surfaced (it embeds the canonical + chatId).
  model: string | null;
  modelProvider: string | null;
  thinkingLevel: string | null;
  fastMode: boolean | null;
  controlScope: string | null;
  subagentRole: string | null;
  spawnDepth: number | null;
  // Spawn-time config (CONFIG, SOC2-safe). NOTE: `context:"fork"` means the child's
  // captured CONTENT is higher-sensitivity (parent transcript branched in) — the FLAG
  // is fine here, but this MUST NOT widen what content the observability path exposes.
  context: string | null;
  runtime: string | null;
  mode: string | null;
  cleanup: string | null;
  sandbox: string | null;
  gatewayKind: string | null;
  ageSeconds: number;
};

/**
 * CONTENT-FREE per-chat sub-agent summary for the diagnostic (G3 — make a failed/
 * stuck delegation visible to the MCP, not only to the UI monitor + a user-flagged
 * anomaly). Bounded reads via `by_chat_status` (running/done/error/aborted,
 * capped) — mirrors subAgentReports' point-ranges, NEVER the unbounded
 * listSubAgents.collect().
 *
 * SOC2: every per-child field is derived through the lib/subAgentFailure
 * content-free helpers (classifySubAgentError -> a FIXED enum, shortChildId -> an
 * opaque id tail) or a boolean (hasTaskName). The raw taskName / errorMessage /
 * resultText / phase are NEVER read into the output — `phase` in particular is a
 * free-form gateway string and is treated as content (the sentinel test seeds it
 * and asserts its absence).
 */
async function loadSubAgentSummary(
  ctx: QueryCtx,
  chatId: Id<"chats">,
  now: number,
  /** Run id -> message id, for the messages in the observed window. */
  messageIdByRun: ReadonlyMap<string, string> = new Map(),
): Promise<{
  total: number;
  byStatus: { running: number; done: number; error: number; aborted: number };
  failedSample: SubAgentEntry[];
  runningSample: SubAgentEntry[];
  truncated: boolean;
}> {
  // Read each status slice via (chatId, status, updatedAt) so ordering is by the
  // STALENESS signal the detectors use, not by _creationTime:
  //   - running ASC  -> STALEST-updated first, so the stuck child (oldest updatedAt,
  //     ageSeconds > STUCK_SUBAGENT_SECONDS) is ALWAYS within the cap and the
  //     subagent_stuck detector is never blind to it (Codex P2: a newest-first
  //     sample drops exactly the oldest running rows the stuck check needs).
  //   - error/aborted DESC -> most-recently-updated first, so a RECENT failure (the
  //     subagent_failure signal) is within the cap.
  //   - done DESC -> count only (order irrelevant).
  const readStatus = (status: SubAgentStatus, dir: "asc" | "desc") =>
    ctx.db
      .query("subAgents")
      .withIndex("by_chat_status_updated", (q) =>
        q.eq("chatId", chatId).eq("status", status),
      )
      .order(dir)
      .take(CHAT_STATE_SUBAGENT_CAP + 1);
  const [running, done, errored, aborted] = await Promise.all([
    readStatus("running", "asc"),
    readStatus("done", "desc"),
    readStatus("error", "desc"),
    readStatus("aborted", "desc"),
  ]);
  const cap = CHAT_STATE_SUBAGENT_CAP;
  const truncated =
    running.length > cap ||
    done.length > cap ||
    errored.length > cap ||
    aborted.length > cap;
  const capRows = <T,>(rows: T[]): T[] => rows.slice(0, cap);
  const byStatus = {
    running: capRows(running).length,
    done: capRows(done).length,
    error: capRows(errored).length,
    aborted: capRows(aborted).length,
  };
  const toEntry = (c: Doc<"subAgents">): SubAgentEntry => ({
    childIdShort: shortChildId(c.childSessionKey),
    status: c.status,
    // PATTERN-MATCHES the raw error but RETURNS ONLY a fixed enum (never the text).
    errorCategory: classifySubAgentError(c.status, c.errorMessage, c.errorCode),
    errorCode: c.errorCode ?? null,
    // Presence boolean ONLY — never the taskName text.
    hasTaskName: typeof c.taskName === "string" && c.taskName.trim() !== "",
    // The spawning message id (structural, SOC2-safe) — the correlation link.
    parentMessageId: c.parentMessageId ?? null,
    bornOfMessageId:
      c.bornOfRun !== undefined ? (bubbleByRun.get(c.bornOfRun) ?? null) : null,
    hasChildRunId: typeof c.childRunId === "string" && c.childRunId !== "",
    anchorExact: c.anchorExact === true,
    // Count of the child's tools (never the names/args).
    toolCount: c.tools?.length ?? 0,
    // Static session config (CONFIG, SOC2-safe) — null until the first session frame.
    model: c.sessionMeta?.model ?? null,
    modelProvider: c.sessionMeta?.modelProvider ?? null,
    thinkingLevel: c.sessionMeta?.thinkingLevel ?? null,
    fastMode: c.sessionMeta?.fastMode ?? null,
    controlScope: c.sessionMeta?.controlScope ?? null,
    subagentRole: c.sessionMeta?.subagentRole ?? null,
    spawnDepth: c.sessionMeta?.spawnDepth ?? null,
    context: c.sessionMeta?.context ?? null,
    runtime: c.sessionMeta?.runtime ?? null,
    mode: c.sessionMeta?.mode ?? null,
    cleanup: c.sessionMeta?.cleanup ?? null,
    sandbox: c.sessionMeta?.sandbox ?? null,
    gatewayKind: c.sessionMeta?.gatewayKind ?? null,
    ageSeconds: Math.round((now - c.updatedAt) / 1000),
  });
  // Failed = error ∪ aborted, newest-first (each slice already desc by creation).
  const failedRows = [...capRows(errored), ...capRows(aborted)]
    .sort((a, b) => b.updatedAt - a.updatedAt)
    .slice(0, cap);
  const runningRows = capRows(running);
  // Where each sampled child's BIRTH RUN wrote. The durable record first (`runBubbles`,
  // written by stream.ts for every delivery run, the bubble it opened or merged into):
  // a bubble's own `runId` names only the LAST run that wrote there, so once a later
  // continuation merges in, the current run ids no longer lead back to it. Then the
  // current run ids, for a bubble written before that record existed. Bounded: one
  // point read per distinct birth run among the capped samples.
  const bornRuns = [
    ...new Set(
      [...failedRows, ...runningRows].flatMap((c) =>
        c.bornOfRun !== undefined ? [c.bornOfRun] : [],
      ),
    ),
  ];
  const recorded = await Promise.all(
    bornRuns.map((run) =>
      ctx.db
        .query("runBubbles")
        .withIndex("by_chat_run", (q) => q.eq("chatId", chatId).eq("runId", run))
        .first(),
    ),
  );
  const bubbleByRun = new Map<string, string>();
  bornRuns.forEach((run, i) => {
    const messageId = recorded[i]?.messageId ?? messageIdByRun.get(run);
    if (messageId !== undefined) bubbleByRun.set(run, messageId);
  });
  const failedSample = failedRows.map(toEntry);
  const runningSample = runningRows.map(toEntry);
  return {
    total: byStatus.running + byStatus.done + byStatus.error + byStatus.aborted,
    byStatus,
    failedSample,
    runningSample,
    truncated,
  };
}

export const listByChat = query({
  // v.string (NOT v.id): the chatId comes straight from the URL (/chat/$chatId)
  // and may be malformed (a truncated/typo'd deep link). With v.id a bad value
  // throws an ArgumentValidationError that surfaces as the router's raw "Something
  // went wrong" screen. We accept a string and validate via normalizeId instead.
  args: { chatId: v.string() },
  handler: async (ctx, { chatId }) => {
    const { userId } = await requireActive(ctx);
    // normalizeId validates the id FORMAT (null on a malformed shape). A
    // well-formed-but-deleted id passes here, then db.get returns null — so
    // malformed AND deleted both funnel to the same clean empty result the client
    // renders as "conversation introuvable". A chat owned by someone else still
    // throws (an IDOR signal, handled by the route fallback).
    const id = ctx.db.normalizeId("chats", chatId);
    if (id === null) return [];
    // OWNER or PARTICIPANT: reading the conversation is exactly what taking part
    // in it means. Administering it stays owner-only (see lib/chatAccess).
    const access = await resolveChatAccess(ctx, id, userId);
    if (access === null) {
      const exists = await ctx.db.get(id);
      // A deleted chat renders as "introuvable"; a foreign one is an IDOR signal.
      if (exists === null || isTrashed(exists)) return [];
      throw new Error("Forbidden: chat not owned by user");
    }
    return await loadChatView(ctx, id, userId);
  },
});

/**
 * The LIVE streaming text for a chat's in-flight assistant turn(s) — the CHEAP,
 * high-frequency companion to `listByChat`. The bridge's per-delta writes land in
 * `streamingText` (not the `messages` doc), so THIS query re-runs token-by-token
 * while the heavy `listByChat`/`loadChatView` does NOT (it only re-runs when the
 * message set / parts change). The frontend overlays each row onto its streaming
 * message by `messageId`. Owner-scoped (same IDOR guard as listByChat); a stable
 * empty array for a malformed/deleted/foreign chat. Typically 0-1 rows (one
 * in-flight turn per chat); bounded by the chat's streaming set regardless.
 */
export const getStreamingText = query({
  args: { chatId: v.string() },
  handler: async (ctx, { chatId }) => {
    const { userId } = await requireActive(ctx);
    const id = ctx.db.normalizeId("chats", chatId);
    if (id === null) return [];
    // Without this, a participant would read the transcript but watch it arrive
    // in one silent jump at the end of each turn — the live text lives here.
    const access = await resolveChatAccess(ctx, id, userId);
    if (access === null) {
      const exists = await ctx.db.get(id);
      if (exists === null || isTrashed(exists)) return [];
      throw new Error("Forbidden: chat not owned by user");
    }
    const rows = await ctx.db
      .query("streamingText")
      .withIndex("by_chat", (q) => q.eq("chatId", id))
      .collect();
    return rows.map((r) => ({
      messageId: r.messageId,
      // Stream GENERATION key: an announce merge can reopen a finished message
      // with a FRESH live row under the SAME messageId — the SSE consumer must
      // restart on that transition, and this row id is what changes.
      streamRowId: r._id,
      text: r.text,
      // SSE transport (Phase 4): the reactive frontier seq, so the runtime can tell a
      // REPLAYING SSE connection (its lastSeq is behind this) from one AT the frontier
      // (>=). That's what lets the SSE win on a `replace`-shrink yet NOT regress during a
      // reload replay. OMITTED when no chunk is written yet (Convex rejects an undefined
      // returned property).
      ...(r.chunkSeq !== undefined ? { chunkSeq: r.chunkSeq } : {}),
      // Live processing phase (Tools-ON placeholder detail) — absent on plain turns.
      ...(r.phase !== undefined ? { phase: r.phase } : {}),
      // The back-off counter that belongs to `phase: "retrying"`. Projected with
      // its phase: a label that has to fetch its own number from somewhere else
      // is the shape that goes stale.
      ...(r.phaseRetry !== undefined ? { phaseRetry: r.phaseRetry } : {}),
      // Queue mode (lib/liveTail.ts): this text is read here, not from the SSE transport,
      // whose chunks cannot move with the bubble's mark.
      ...(r.liveTail === true ? { liveTail: true as const } : {}),
      // In-band delivery-recorder fields, present ONLY while a recording is active
      // (appendDelta/setSnapshot stamp them) -> zero added payload otherwise. The
      // frontend reads recTimingId (the timing row's correlator) to stamp t4 and
      // close segment C (convex/deliveryTiming.ts).
      ...(r.recTimingId !== undefined
        ? { recTimingId: r.recTimingId, recCommittedAt: r.recCommittedAt }
        : {}),
    }));
  },
});

// SSE transport (Phase 4b): the live-stream transport CHOSEN for this chat's gateway
// instance (reactive | sse), so the frontend runtime knows whether to consume the SSE
// endpoint or stay on the reactive push. Per-instance config (Settings>Agents>Bridge);
// defaults to reactive when the chat has no instance / no override. Not sensitive (a
// display preference) but gated to the chat owner; a non-owned/absent chat -> the default.
export const getChatStreamTransport = query({
  args: { chatId: v.string() },
  handler: async (ctx, { chatId }) => {
    const { userId } = await requireActive(ctx);
    const id = ctx.db.normalizeId("chats", chatId);
    if (id === null) return DEFAULT_STREAM_TRANSPORT;
    const chat = await ctx.db.get(id);
    if (chat === null) return DEFAULT_STREAM_TRANSPORT;
    if (chat.userId !== userId && (await resolveChatAccess(ctx, chat._id, userId)) === null) {
      return DEFAULT_STREAM_TRANSPORT;
    }
    // Resolve the SAME routed target as dispatch (resolveTargetForChat: honor the chat's
    // binding, else the default agent + rebind) rather than the raw chat.instanceName — so a
    // legacy / unbound / stale-bound chat reads the instance ACTUALLY used (Codex review).
    // Mirrors getChatInboundPolicy.
    // On the OWNER's grants, a guest's included: the dispatch resolves every turn of
    // the conversation that way (the delegation).
    const res = await resolveTargetForChat(ctx, chat, chat.userId);
    const instanceName = res.target?.instanceName ?? null;
    if (instanceName === null) return DEFAULT_STREAM_TRANSPORT;
    const instance = await ctx.db
      .query("instances")
      .withIndex("by_name", (q) => q.eq("name", instanceName))
      .first();
    return instance?.streamTransport ?? DEFAULT_STREAM_TRANSPORT;
  },
});

/**
 * Diagnostic chat-state inspector behind the key-authed GET /api/v1/chat-state.
 *
 * SAME FUNCTIONS AS THE CLIENT: it consumes loadChatView (the EXACT data path
 * listByChat renders from) and the SHARED runStatusKind derivation — so a
 * structural/derived bug surfaces identically here and in the browser, with no
 * second implementation to drift.
 *
 * SOC2 / PHI: a POSITIVE-ALLOWLIST serializer — it emits STRUCTURE + LIFECYCLE
 * only, NEVER content (per the regulatory spec). No message text, filename,
 * storage URL, tool input/output, reasoning text or provenance source ever
 * leaves; `error` is normalized to a stable code, exact `textLen` is bucketed,
 * `mimeType` is reduced to its base. The no-content guarantee is pinned by a
 * sentinel test (see chatState.test). `internalQuery`: the HTTP route owns the
 * key auth + permission (traces.read).
 */
export const chatStateInternal = internalQuery({
  args: {
    chatId: v.string(),
    // FALSE = drop the per-part list and keep its aggregates. Defaults to the
    // historical shape (parts included): a diagnostic surface never quietly
    // returns less than it used to.
    includeParts: v.optional(v.boolean()),
  },
  handler: async (ctx, { chatId, includeParts: includePartsArg }) => {
    const includeParts = includePartsArg !== false;
    const id = ctx.db.normalizeId("chats", chatId);
    if (id === null) return { ok: false as const, error: "bad chatId" };
    const chat = await ctx.db.get(id);
    if (chat === null) return { ok: false as const, error: "not found" };
    // SAME data path as the client. There is no reader here — this is the
    // observability projection, consumed by an operator tool, not by a person in
    // the room — so no mention is marked as "yours". The chat OWNER stands in,
    // which keeps the shape identical without inventing a viewer.
    const view = await loadChatView(ctx, id, chat.userId);
    const now = Date.now();
    // The streaming HEARTBEAT + live length live on streamingText now (not the
    // message doc, whose updatedAt is frozen at the turn's start during streaming).
    // Read them so the stuck-stream + length signals stay accurate.
    const streamRows = await ctx.db
      .query("streamingText")
      .withIndex("by_chat", (q) => q.eq("chatId", id))
      .collect();
    const streamByMsg = new Map(streamRows.map((r) => [r.messageId, r]));
    // Dispatch JOIN KEY (G4 + the turn-reconstruction spine): map each message to
    // its outbox row id + lifecycle status, via a CONSTANT 4 indexed reads (not a
    // per-message reverse lookup). `chatId:outboxId` is the correlationId of the
    // turn's chat.send / openclaw.dispatch traces — the key that stitches a
    // chat-state message to its dispatch chain in list_traces.
    const { byMessage: outboxByMsg, truncated: outboxTruncated } =
      await loadOutboxByMessage(ctx, id);
    // LIVE-TURN DIFFICULTY of each streaming message (typically none or one), from
    // the SAME loader the sidebar and the bubble read (chatReads.liveTurnDifficulty),
    // judged at this read's clock. Names and phases only — nothing the per-part
    // projection below does not already carry.
    const liveDifficultyByMsg = new Map<string, TurnDifficulty | null>();
    for (const mDoc of view) {
      if (mDoc.status !== "streaming") continue;
      const doc = await ctx.db.get(mDoc._id);
      if (doc === null) continue;
      liveDifficultyByMsg.set(
        mDoc._id,
        turnDifficultyVerdict(await loadLiveTurnDifficultyFacts(ctx, doc), now),
      );
    }
    const messages = view.map((mDoc) => {
      const live =
        mDoc.status === "streaming" ? streamByMsg.get(mDoc._id) : undefined;
      // For a streaming message use the live-text row's heartbeat/length; else the
      // message doc (a finalized message, or a streaming one missing its row in the
      // rare race, falls back to the doc).
      const effectiveUpdatedAt = live ? live.updatedAt : mDoc.updatedAt;
      const ageMs = now - effectiveUpdatedAt;
      const effectiveLen = live ? live.text.length : (mDoc.text?.length ?? 0);
      const hasText = effectiveLen > 0;
      // Redacted structural parts (allowlist) — presence/type/order, never bytes.
      const parts = mDoc.parts.map((p) => {
        switch (p.kind) {
          case "tool":
            return {
              kind: "tool" as const,
              name: p.name, // base tool name as stored (no instantiated args)
              phase: p.phase ?? null,
              // Account for fields ELIDED by loadChatView (this consumes its view):
              // an oversized input/output is dropped but flagged, so presence must
              // OR in the omitted flag — else a big tool reads as having no IO.
              hasInput: p.input !== undefined || p.inputOmitted === true,
              hasOutput: p.output !== undefined || p.outputOmitted === true,
            };
          case "media":
          case "file":
            return {
              kind: p.kind,
              mimeType: mimeTypeBase(p.mimeType),
              hasFilename: Boolean(p.filename),
              hasStorageUrl: p.url !== null && p.url !== undefined,
            };
          case "reasoning":
            // Presence, nature and length only — never .text (0.103.0: the nature tells a
            // model's reasoning from an agent's work note).
            return {
              kind: "reasoning" as const,
              nature: p.nature ?? ("commentary" as const),
              textLength: typeof p.text === "string" ? p.text.length : 0,
            };
          case "provenance":
            // SOC2-safe STRUCTURE (convex/lib/provenance.ts): Atrium-derived item
            // kinds + presence booleans + allowlisted group/source/route + counts —
            // NEVER a file_name / excerpt / score VALUE. Lets the MCP diagnose e.g.
            // "the document items carry no score and no excerpt" (a bare LightRAG
            // attribution turn) without exposing any content.
            return {
              kind: "provenance" as const,
              structure: provenancePartStructure(p),
            };
          case "compaction":
            // Content-free by construction (phase + timestamp): the gateway
            // compacted this turn — pairs with the chat.gateway_pressure trace.
            return { kind: "compaction" as const, phase: p.phase };
          case "model_fallback":
            // Structure only: that a fallback was stated, and which way — never a
            // model name (gateway text) on the diagnostic surface.
            return { kind: "model_fallback" as const, state: p.state };
          case "gateway_notice":
            // Structure only: that the gateway sent a notice, and its size — never its
            // text on the diagnostic surface.
            return { kind: "gateway_notice" as const, textChars: p.text.length };
          case "widget":
            // Structure only: an inline widget is present — never its title (user
            // content) nor its view id (a document address).
            return { kind: "widget" as const, hasPreferredHeight: p.preferredHeight !== undefined };
          case "cron":
            // Structure only: the op + presence booleans — never the job's
            // name/message/schedule values (user content).
            return {
              kind: "cron" as const,
              op: p.op,
              hasJobId: p.jobId !== undefined,
              hasSchedule: p.schedule !== undefined,
            };
          case "plan":
            // Structure only: step counts by status — never the step texts.
            return {
              kind: "plan" as const,
              stepCount: p.steps.length,
              completedCount: p.steps.filter((s) => s.status === "completed")
                .length,
            };
          default:
            return { kind: "unknown" as const };
        }
      });
      // REPETITION SUMMARY of the turn's tool activity. Derived from `parts`
      // ABOVE — the SOC2 projection, not the raw parts — so it can never expose
      // anything the response does not already carry: tool names and phases are
      // already there, one entry at a time.
      //
      // Why it exists: an agent going round in circles and an agent making
      // progress are the same 74 entries to a reader, and the shape that tells
      // them apart (many calls over few distinct tools, the same tool back to
      // back, the same tool erroring again and again) had to be reconstructed by
      // hand from the whole list. A prod turn ran 60 tool calls against an
      // instruction capping it at 25 (anomaly 2026-08-24) and nothing said so.
      // The remedy is deliberately NOT a verdict: Atrium reports the shape and
      // the caller decides, because "too many" belongs to the agent's
      // instructions, not here.
      const toolActivity = summarizeToolActivity(parts);
      return {
        messageId: mDoc._id,
        role: mDoc.role,
        status: mDoc.status,
        runId: mDoc.runId ?? null,
        // WHOSE bubble is this once `runId` says `announce:`? A merged report
        // rotates the parent turn's runId and never restores it, so the run
        // alone cannot tell a reopened turn from a standalone delivery — and
        // reading it alone excluded the very turn the user is looking at.
        // PRESENCE ONLY (never the parked text): `hasMergedRuns` = a report
        // merged into a bubble that already existed; `hasAnnouncePrefix` = the
        // pre-merge reply is still parked, i.e. the turn answered and it is the
        // REPORT that is in flight or failed. Consumed by lib/diagnose's
        // isTurnBubble.
        hasMergedRuns: mDoc.hasMergedRuns,
        hasAnnouncePrefix: mDoc.hasAnnouncePrefix,
        mergedIntoTurn: mDoc.mergedIntoTurn,
        // MULTI-AGENT per-turn routing (G1): which agent THIS turn was routed to —
        // null = the chat's primary agent. Non-secret slugs (same class as the
        // chat-level instanceName/agentId already exposed). Lets the MCP see a
        // switched turn that the rehydration/context bug hinges on.
        routedInstanceName: mDoc.routedInstanceName ?? null,
        routedAgentId: mDoc.routedAgentId ?? null,
        // Dispatch JOIN KEY + lifecycle (G4): the outbox row id (-> correlationId
        // chatId:outboxId) and its status (queued | pending | sent | failed). null
        // when no outbox row (assistant messages; or a user message older than the
        // outbox read cap — see outboxTruncated).
        outbox: outboxByMsg.get(mDoc._id) ?? null,
        updatedAt: effectiveUpdatedAt,
        ageSeconds: Math.round(ageMs / 1000),
        textLenBucket: textLenBucket(effectiveLen),
        // The bubble's ONLY text is the acknowledgment its `sessions_yield` wrote while
        // handing off ("I'll check the corpus, then explain") — a hand-off that has not
        // answered yet, which `textLenBucket` alone cannot tell from an answer. A
        // boolean: the comparison reads the text and the tool's arguments, and returns
        // neither (lib/toolOutcome textIsYieldAcknowledgment).
        textIsHandOffAck:
          mDoc.role === "assistant" &&
          mDoc.status !== "streaming" &&
          textIsYieldAcknowledgment(mDoc.text, mDoc.parts as readonly YieldAckToolPart[]),
        // How many FILES this bubble carries (media / file parts): a count, never a name.
        // A hand-off whose bubble shows only its acknowledgment still answered when a
        // delegated child delivered a file into it (lib/diagnose lostHandOff).
        deliveredFileCount: parts.filter((p) => p.kind === "media" || p.kind === "file")
          .length,
        // Prefer the STORED stable code (set by failDispatch) so a dispatch failure
        // is classified precisely; fall back to normalizing the error text (the
        // path for gateway/stream errors that only carry a text reason).
        errorCode: mDoc.errorCode ?? normalizeMessageErrorCode(mDoc.error),
        // WHY this turn closed, as the bridge named it (allowlisted at ingest).
        // The point of storing it on the message is that it can be READ here: the
        // triage that motivated the field looked at a red turn from the previous
        // day and found its traces already out of retention, so the verdict existed
        // nowhere a reader could reach. null = no cause reached us (an older
        // bridge, or a message that predates the field) — never "we hid it".
        finalizeCause: mDoc.finalizeCause ?? null,
        // A merged bubble is several turns in one row. Without these, the first
        // turn's ending vanished the moment a delegated report came back — and a
        // merged bubble is what the triage that motivated this field was reading.
        priorFinalizeCauses: mDoc.priorFinalizeCauses ?? null,
        // Client's DERIVED render-state from the SHARED logic (runStatusView core).
        runStatusKind: runStatusKind(
          mDoc.status,
          hasText,
          mDoc.interruptedAt !== undefined,
        ),
        stuckStreaming: mDoc.status === "streaming" && ageMs > STALE_STREAM_MS,
        // L2: count of READY downloadable document attachments fetched for this
        // reply (a COUNT — never references/filenames). null when none.
        attachedDocCount: mDoc.attachedDocCount ?? null,
        partCount: parts.length,
        // The view showed this bubble WITHOUT its parts and rows: on its own it weighs more
        // than the window's read budget (loadChatView `bare`). Absent everywhere else.
        ...(mDoc.partsOmitted === true ? { partsOmitted: true } : {}),
        // null when the turn called no tool — an absent aggregate says "no tool
        // activity", which a zero-filled one would blur into "tools that did
        // nothing".
        toolActivity,
        // The live verdict the reader sees on a turn still running (sidebar bar +
        // bubble status line): null = no difficulty; absent on a settled turn,
        // whose shape `toolActivity` above already carries without a verdict.
        ...(mDoc.status === "streaming"
          ? { liveDifficulty: liveDifficultyByMsg.get(mDoc._id) ?? null }
          : {}),
        // Omitted when the caller asked for the summary only: this is the field
        // that makes the response unreadable on a long conversation (a real prod
        // chat returned 414 KB over 180 messages, past every practical limit),
        // and `toolActivity` above answers the repetition question without it.
        ...(includeParts ? { parts } : {}),
      };
    });
    // CONTENT-FREE sub-agent summary (G3): make a failed / stuck delegation visible
    // to the MCP, not only the UI monitor. Bounded reads; enums + counts + opaque
    // ids only (see loadSubAgentSummary).
    // Run id -> message, so a child born in a continuation's run joins the bubble that
    // delegated it (see SubAgentEntry.bornOfMessageId). First wins: a run id names one
    // bubble, and a merged one keeps the newest run it rotated to.
    const messageIdByRun = new Map<string, string>();
    for (const mDoc of view) {
      if (mDoc.runId !== undefined && !messageIdByRun.has(mDoc.runId)) {
        messageIdByRun.set(mDoc.runId, mDoc._id);
      }
    }
    const subAgents = await loadSubAgentSummary(ctx, id, now, messageIdByRun);
    // Bounded: the roster read is capped, and the instance is a single point read.
    const participantCountForState = (await chatParticipantRows(ctx, id)).length;
    const instanceForState = chat.instanceName
      ? await ctx.db
          .query("instances")
          .withIndex("by_name", (q) => q.eq("name", chat.instanceName!))
          .first()
      : null;
    const authModeForState = instanceForState?.authMode ?? "token";
    return {
      ok: true as const,
      chatId: id,
      // WHO SHARES this conversation, and under which gateway identity it runs.
      // Counts and an enum, never a name or an address: an operator asking why a
      // session is attributed to the bridge, or why a turn came from someone who
      // does not own the chat, gets the answer from the assessment itself instead
      // of correlating traces by hand. `participantCount` is 0 on the solo chats
      // that are still the overwhelming majority, so the shape is unchanged there.
      participantCount: participantCountForState,
      authMode: authModeForState,
      // THE TRASH (convex/trash.ts): a trashed conversation stays inspectable here —
      // this is an operator's metadata tool, not a surface of the conversation — and
      // says so, with the date its purge is due. Null when it is not in the trash.
      trash:
        chat.trashedAt !== undefined
          ? { trashedAt: chat.trashedAt, purgeAfter: chat.purgeAfter ?? null }
          : null,
      // The slug (instances.name), never the admin-settable displayName.
      instanceName: chat.instanceName ?? null,
      agentId: chat.agentId ?? null,
      // MULTI-AGENT per-turn routing at the chat level (G1): has the chat flipped to
      // per-turn routing, and what was the LAST-routed agent + the gateway session
      // SEGMENT the bridge keys on (`turn:<id>`, an opaque token). Non-secret slugs +
      // an opaque id — the chat-level half of the routing picture the rehydration /
      // switched-context bug needs (the dispatch half rides openclaw.rehydrate traces).
      routing: {
        perTurnRouting: chat.perTurnRouting === true,
        lastRoutedInstanceName: chat.lastRoutedInstanceName ?? null,
        lastRoutedAgentId: chat.lastRoutedAgentId ?? null,
        routingSegment: chat.routingSegment ?? null,
      },
      // CONTENT-FREE sub-agent summary (G3): counts by lifecycle status + a capped
      // failed/running sample (enums + opaque ids only). `truncated` flags a status
      // slice past the cap.
      subAgents,
      // The dispatch JOIN-KEY read hit its per-status cap (a very long chat): some
      // older messages' `outbox` may read null even though a row exists. Honest flag,
      // never a silent omission.
      outboxTruncated,
      // L2: the HIDDEN per-user documentary chat is tagged `kind:"documentary"`; a
      // diagnostic consumer keys off this (it's excluded from the sidebar).
      kind: chat.kind ?? null,
      // L2: an in-flight document fetch. A LARGE ageSeconds = a STUCK fetch (the
      // owner is locked out by the fetch_in_flight guard until the watchdog releases
      // it) — the primary L2 anomaly signal. sourceMessageId is an opaque id (SOC2).
      pendingDocFetch: chat.pendingFetch
        ? {
            sourceMessageId: chat.pendingFetch.sourceMessageId,
            ageSeconds: Math.round((now - chat.pendingFetch.createdAt) / 1000),
          }
        : null,
      messageCount: messages.length,
      // Older messages may exist that the window does not hold: a full MESSAGE_WINDOW, or
      // one its read budget stopped (CHAT_VIEW_READ_BUDGET_BYTES) — the client's own flag.
      windowTruncated: view.some((m) => m.windowTruncated === true),
      streamingCount: messages.filter((m) => m.status === "streaming").length,
      stuckCount: messages.filter((m) => m.stuckStreaming).length,
      anyStreaming: messages.some((m) => m.status === "streaming"),
      messages,
    };
  },
});

/**
 * ON-DEMAND provenance detail for ONE message (Codex review P2): the reactive
 * listByChat ships the COMPACT projection (no item texts); the Sources panel
 * fetches the full reports — excerpts included — only when the user expands
 * it. Bounded by construction: a single message's provenance parts (bridge
 * caps: ≤8 reports × ≤32KB). Owner-scoped through the message's chat.
 */
export const getProvenanceParts = query({
  args: { messageId: v.id("messages") },
  handler: async (ctx, { messageId }) => {
    const { userId } = await requireActive(ctx);
    const message = await ctx.db.get(messageId);
    if (message === null) return []; // deleted mid-expand: render nothing
    await requireReachableChat(ctx, userId, message.chatId);
    const partDocs = await ctx.db
      .query("messageParts")
      .withIndex("by_message", (q) => q.eq("messageId", messageId))
      .collect();
    partDocs.sort((a, b) => a.order - b.order);
    const parts: StoredProvenancePart[] = [];
    for (const { part } of partDocs) {
      if (part.kind !== "provenance") continue;
      const reported = sourceReport(part);
      if (reported !== null) parts.push(reported);
    }
    return parts;
  },
});

/**
 * THE MODEL'S REASONING OF ONE ROW (0.103.0, codex passes 1-2), read when the reader opens
 * its block: one row's reasoning (bounded at write, MAX_ROW_THINKING_BYTES, stored apart
 * from its text in `transcriptRowReasoning`), never a window of them. Read from the row's
 * own document, so a corrected reasoning is the one shown; `truncated` when the gateway
 * served only its first part and the full row could not be read. Null when the message,
 * its row or its reasoning is gone, the row is not this message's, or the conversation does
 * not show reasoning (lib/reasoningDisplay.ts).
 */
export const getRowReasoning = query({
  args: { messageId: v.id("messages"), entryId: v.string() },
  handler: async (ctx, { messageId, entryId }): Promise<{ text: string; truncated?: true } | null> => {
    const { userId } = await requireActive(ctx);
    const message = await ctx.db.get(messageId);
    if (message === null || message.role !== "assistant" || message.turnSessionKey === undefined) return null;
    await requireReachableChat(ctx, userId, message.chatId);
    const chat = await ctx.db.get(message.chatId);
    if (chat === null) return null;
    // The view's own decision (loadChatView `showReasoningView`): a row it marks is a row
    // this reads, and a row it does not mark is never read.
    if (!(await showsReasoning(ctx, chat))) return null;
    const row = await ctx.db
      .query("transcriptRows")
      .withIndex("by_chat_session_entry", (q) =>
        q.eq("chatId", message.chatId).eq("sessionKey", message.turnSessionKey!).eq("entryId", entryId),
      )
      .first();
    // The row of THIS bubble: assigned to it, or still unassigned on its active run — under
    // the name its rows carry, as the active layout reads them (`activeRowLayout`: a bubble
    // opened under a queued input's client run names its execution run beside it).
    if (row === null || row.retracted === true || row.hidden === true) return null;
    const rowsRunId = message.transcriptRunId ?? message.runId;
    if (row.messageId !== undefined ? row.messageId !== messageId : row.runId !== rowsRunId) return null;
    // …and, unassigned, a row of the bubble's own segment, which no deleted segment awaiting
    // its cut may share — the rows the active layout shows, no other (codex 0.105.2 pass 4).
    if (row.messageId === undefined) {
      const cuts = await steerSeqsOf(ctx, message.chatId, message.turnSessionKey, rowsRunId!);
      if ((segmentOfRow(row.seq, cuts) ?? 0) !== (message.runSegment ?? 0)) return null;
      if (await unassignedRowsHeld(ctx, message.chatId, message.turnSessionKey, rowsRunId!)) return null;
    }
    const reasoning = await ctx.db.query("transcriptRowReasoning").withIndex("by_row", (q) => q.eq("rowId", row._id)).first();
    if (reasoning === null || reasoning.text.trim() === "") return null;
    return { text: reasoning.text, ...(reasoning.truncated === true ? { truncated: true as const } : {}) };
  },
});

// Chat-header read: the chat's title + OpenClaw session meta (model, reasoning
// level + its enum, verbosity, and the context-usage counts) so the top strip
// can render the model/reasoning chips + context meter. Owner-scoped; resilient
// to a just-deleted chat (returns null instead of throwing, so the reactive
// header does not error while the active chat is being removed).
export const getSessionMeta = query({
  // v.string + normalizeId (same rationale as listByChat): tolerate a malformed
  // URL chatId. Returns null for a malformed/deleted chat so the header renders
  // the clean "introuvable" state instead of throwing the router error screen.
  args: { chatId: v.string() },
  handler: async (ctx, { chatId }) => {
    const { userId } = await requireActive(ctx);
    const id = ctx.db.normalizeId("chats", chatId);
    if (id === null) return null;
    const access = await resolveChatAccess(ctx, id, userId);
    if (access === null) {
      const exists = await ctx.db.get(id);
      if (exists === null || isTrashed(exists)) return null;
      throw new Error("Forbidden: chat not owned by user");
    }
    const chat = access.chat;
    return {
      title: chat.title ?? null,
      // The viewer's own standing in this conversation, so the UI can offer the
      // owner's controls to the owner and nobody else.
      viewerRole: access.role,
      // Folder membership (null = unfiled) — the header breadcrumb resolves
      // the path client-side against listProjects (one shared subscription).
      //
      // NOT sent to a participant: folders are the OWNER's private tree, their
      // `listProjects` would resolve nothing from it anyway, and an id from a
      // namespace somebody cannot reach has no business leaving the server.
      projectId: access.role === "owner" ? (chat.projectId ?? null) : null,
      // MULTI-AGENT: has this chat flipped to per-turn routing (a turn was routed to
      // an agent other than the primary)? Gates the per-message agent chip in the
      // thread. Read-only projection of the chat flag the dispatch maintains.
      perTurnRouting: chat.perTurnRouting === true,
      // MULTI-AGENT: the chat's LAST-ROUTED agent (the dispatch-maintained
      // `lastRouted*`). Surfaced so the composer can default to the last-used agent
      // even BEFORE listByChat loads (this loads fast — a single chat-doc read) —
      // without it, a fast send while messages are still loading would route a
      // perTurnRouting chat to the primary instead of the last-used agent. Names are
      // non-secret slugs (read-only projection — routing/dispatch is server-owned).
      lastRoutedInstanceName: chat.lastRoutedInstanceName ?? null,
      lastRoutedAgentId: chat.lastRoutedAgentId ?? null,
      sessionMeta: chat.sessionMeta ?? null,
      // The user's explicit write-back intent (reasoning/model). The panel uses
      // it to mark which knob is an override vs inherited; the chip itself reads
      // sessionMeta (live truth).
      sessionSettings: chat.sessionSettings ?? null,
      // The permission chip's fallback: the described agent's default mode, for a
      // session that sets none. Shown to every reader, like the meta itself.
      agentDefaultPermissionMode: await describedAgentDefaultMode(ctx, chat),
      // 0.103.0 — "Afficher le raisonnement": the inherited value of the conversation's knob
      // and where it comes from (the current agent's exception, else its instance's default,
      // else none), and the effective decision (lib/reasoningDisplay.ts).
      ...(await (async () => {
        const inherited = await inheritedReasoning(ctx, currentAgentOf(chat));
        return {
          showReasoningDefault: inherited.show,
          showReasoningDefaultSource: inherited.source,
          showReasoning: chat.sessionSettings?.showReasoning ?? inherited.show,
        };
      })()),
    };
  },
});

/**
 * The default permission mode of the agent whose session `sessionMeta` describes —
 * read only when it matters (the session sets no mode), so the header does not
 * subscribe to the agents table otherwise. The described agent is the bound one, or
 * the last routed one on a per-turn chat; `availableModelsOwner` names the agent the
 * describe was actually for, and a disagreement answers "unknown" rather than another
 * agent's default.
 */
async function describedAgentDefaultMode(
  ctx: QueryCtx,
  chat: Doc<"chats">,
): Promise<string | null> {
  const meta = chat.sessionMeta;
  if (meta === undefined || meta.permissionMode !== null) return null;
  const instanceName = chat.perTurnRouting === true
    ? (chat.lastRoutedInstanceName ?? chat.instanceName)
    : chat.instanceName;
  const agentId = chat.perTurnRouting === true
    ? (chat.lastRoutedAgentId ?? chat.agentId)
    : chat.agentId;
  if (instanceName === undefined || agentId === undefined) return null;
  const owner = meta.availableModelsOwner;
  if (typeof owner === "string" && owner !== "" && owner !== agentId) return null;
  const agent = await ctx.db
    .query("agents")
    .withIndex("by_instance_agent", (q) =>
      q.eq("instanceName", instanceName).eq("agentId", agentId),
    )
    .first();
  return agent?.defaultPermissionMode ?? null;
}

// Optional: list the chats owned by the authenticated user (sidebar). Scoped.
// Hard upper bound on how many recent chats the sidebar feed loads. Pinned chats
// are returned IN ADDITION (any age), so this caps only the unbounded "recent"
// tail, not the user's curated set.
const CHAT_WINDOW = 200;
// Hard ceiling on rows SCANNED while filling the recency window. The recency
// index (`by_user_updated`) is shared by archived chats, so a naive
// `take(CHAT_WINDOW)` could be entirely consumed by archived rows and evict
// active chats from the sidebar when a user has >= CHAT_WINDOW archived chats
// more recent than their active ones (Codex P2). We instead scan desc, SKIP
// archived, and stop at CHAT_WINDOW kept OR this cap — bounding the read either
// way. MUST be > CHAT_WINDOW: a value equal to it would break the scan at exactly
// CHAT_WINDOW archived rows and re-introduce the eviction.
const CHAT_RECENT_SCAN_CAP = CHAT_WINDOW * 5;

export const listChats = query({
  args: {},
  handler: async (ctx) => {
    const { userId } = await requireActive(ctx);
    // BOUND (load-bearing — see Convex guidelines: never .collect() unbounded).
    // The sidebar must NOT read ALL of a user's chats: that scan grows forever and
    // on a heavy account exceeds Convex's per-function operation budget (observed
    // in prod: listChats failing "too many system operations" under load). Read AT
    // MOST CHAT_WINDOW most-recent NON-ARCHIVED chats by updatedAt, UNIONed with
    // every PINNED chat regardless of age — a pinned chat is explicitly kept by the
    // user, so the recency window must never silently drop it. Non-pinned chats
    // older than the window fall off the sidebar (still reachable via global search
    // / direct URL), as in every mainstream chat app.
    //
    // DELIBERATE tradeoff: a NON-pinned chat that was manually drag-ordered
    // (`sortKey`) but is older than the window also falls off. We do NOT union the
    // drag-ordered set: it would reintroduce an unbounded read, and drag-order is a
    // soft preference (pinning is the strong "keep this" signal). The chat re-enters
    // the sidebar on its next activity (updatedAt bumps back into the window).
    // Fill the recency window with NON-ARCHIVED chats. A plain take(CHAT_WINDOW)
    // here would let archived chats — which share this index — consume the window
    // and push active chats off the sidebar (Codex P2). Scan desc, SKIP archived,
    // stop at CHAT_WINDOW kept OR CHAT_RECENT_SCAN_CAP scanned. Async iteration
    // reads lazily, so `break` ends the scan — the read stays bounded either way.
    // `!c.archived` treats both undefined (legacy) and false as active, so no data
    // assumption is needed. DELIBERATE residual (mirrors the sortKey tradeoff
    // below): a user with MORE than CHAT_RECENT_SCAN_CAP archived chats newer than
    // an active one can still push that active chat off — acceptable, and there is
    // no archive feature today.
    const recent: Doc<"chats">[] = [];
    let scanned = 0;
    for await (const c of ctx.db
      .query("chats")
      .withIndex("by_user_updated", (q) => q.eq("userId", userId))
      .order("desc")) {
      if (++scanned > CHAT_RECENT_SCAN_CAP) break;
      if (c.archived) continue;
      if (isTrashed(c)) continue; // in the trash: hidden until restored (convex/trash.ts)
      if (c.kind !== undefined) continue; // hidden utility chats (documentary/summarizer) — never in the sidebar
      // WORKING-SET opt-out: the user removed this chat from the sidebar (it
      // lives on in its folder page / search). Pinned rows come from their own
      // read below — pinning always wins over the opt-out.
      if (c.sidebarHidden === true) continue;
      recent.push(c);
      if (recent.length >= CHAT_WINDOW) break;
    }
    // Pinned set, BOUNDED too (same op-budget discipline as `recent` — never an
    // unbounded .collect()). Pinning is a deliberate per-chat action; a curated set
    // is ≪ CHAT_WINDOW in practice. The cap only bites a pathological pinner, who
    // would lose the oldest-pinned overflow from the sidebar — never a data loss.
    const pinnedRows = await ctx.db
      .query("chats")
      .withIndex("by_user_pinned", (q) =>
        q.eq("userId", userId).eq("pinned", true),
      )
      .take(CHAT_WINDOW);
    // Union by id (same doc from either source — last write wins, identical).
    const byId = new Map<Id<"chats">, Doc<"chats">>();
    for (const c of recent) byId.set(c._id, c);
    for (const c of pinnedRows) if (!isTrashed(c)) byId.set(c._id, c);
    // GROUP CHATS the user takes part in without owning. Read in FULL rather than
    // through the recency window: participations are bounded by their own cap and
    // are few by nature, and a conversation somebody deliberately invited you into
    // must not fall off the sidebar because your own chats are busier than it.
    //
    // A GUEST'S VIEW OF IT IS THEIR OWN. The owner's folder, pin, manual order and
    // colour are the owner's organisation of THEIR sidebar: carried over, a chat
    // the owner filed in one of their folders matched none of the guest's folders
    // and was not folder-less either, so it rendered in no section at all. A guest
    // row has no folder, the guest's own pin, and the owner's name to say whose
    // conversation it is.
    const guestPins = new Map<Id<"chats">, boolean>();
    const guestViewer = new Set<Id<"chats">>();
    // A guest's OWN opt-out ("hide from my sidebar"). Returned, flagged, rather than
    // dropped: a guest row has no folder and search reads only one's own chats, so
    // a row filtered out here would have no way back (codex pass 21) — the sidebar
    // keeps these apart, folded, each with a way to show it again.
    const guestHidden = new Set<Id<"chats">>();
    // CURRENT seats only: a deleted account's leftovers never reach its successor.
    for (const row of await currentParticipations(ctx, userId)) {
      if (byId.has(row.chatId)) continue;
      const c = await ctx.db.get(row.chatId);
      // Same exclusions as the owner path: archived rows and the hidden utility
      // chats (documentary/summarizer) never reach the sidebar. NOT the chat's own
      // `sidebarHidden` — that is the OWNER's working-set choice, and applying it
      // here would let their tidying clear the conversation from every sidebar in
      // the room. A participant's own opt-out is filtered above, on their row.
      if (c === null || c.archived || c.kind !== undefined || isTrashed(c)) continue;
      byId.set(c._id, c);
      guestPins.set(c._id, row.pinned === true);
      if (row.role === "viewer") guestViewer.add(c._id);
      if (row.sidebarHidden === true) guestHidden.add(c._id);
    }
    const isGuest = (c: Doc<"chats">) => guestPins.has(c._id);
    const pinnedFor = (c: Doc<"chats">) =>
      isGuest(c) ? guestPins.get(c._id) === true : c.pinned === true;
    const sortKeyFor = (c: Doc<"chats">) => (isGuest(c) ? 0 : (c.sortKey ?? 0));
    // WHICH OF MY OWN CHATS ARE GROUPS — people or agents added. Asked per chat the
    // sidebar shows (at most one row read per table per chat), not by scanning the
    // owner's rows: a bound on ROWS is not a bound on CHATS — a few full rooms
    // (32 people + 8 agents each) would exhaust it and drop the mark from others.
    const groupIds = new Set<string>();
    for (const c of byId.values()) {
      if (isGuest(c)) continue; // a guest row is a group by definition
      const person = await ctx.db
        .query("chatParticipants")
        .withIndex("by_chat", (q) => q.eq("chatId", c._id))
        .first();
      const agent =
        person === null
          ? await ctx.db
              .query("chatAgents")
              .withIndex("by_chat", (q) => q.eq("chatId", c._id))
              .first()
          : null;
      if (person !== null || agent !== null) groupIds.add(String(c._id));
    }
    // Owner names for the guest rows, one profile read per distinct owner. The
    // same read says whether the owner is still ACTIVE: when not, every seat of
    // their rooms acts as a viewer (resolveChatAccess) and the row is read-only.
    const ownerNames = new Map<string, string>();
    const inactiveOwners = new Set<string>();
    for (const c of byId.values()) {
      if (!isGuest(c) || ownerNames.has(String(c.userId))) continue;
      const profile = await ctx.db
        .query("profiles")
        .withIndex("by_user", (q) => q.eq("userId", c.userId))
        .unique();
      if (!profileIsActive(profile)) inactiveOwners.add(String(c.userId));
      ownerNames.set(
        String(c.userId),
        profile?.name ?? profile?.email ?? `#${String(c.userId).slice(0, 6)}`,
      );
    }
    const chats = [...byId.values()];
    // Single comparator: pinned first, then manual sortKey (asc), then recency.
    // Manual order WINS over recency (user explicitly drags); recency is only a
    // tiebreaker for chats that have never been ordered.
    chats.sort((a, b) => {
      const pa = pinnedFor(a) ? 0 : 1;
      const pb = pinnedFor(b) ? 0 : 1;
      if (pa !== pb) return pa - pb;
      const ka = sortKeyFor(a);
      const kb = sortKeyFor(b);
      if (ka !== kb) return ka - kb;
      return b.updatedAt - a.updatedAt;
    });

    // Per-chat provider kind (OpenClaw vs Hermes) for the sidebar's self-hiding
    // bridge badge. Resolved through the SAME `resolveAgentForChat` the header
    // chip uses (and that mirrors dispatch): a chat bound to a deleted/revoked
    // agent — or with a deleted default — resolves to the agent the NEXT turn
    // actually uses, so the badge can't name a bridge that won't handle the turn.
    // BATCHED: `enrichUserAgents` loads the user's agents + their instance kinds
    // ONCE (it already maps a kind-unset legacy instance to "openclaw"); then each
    // chat is mapped purely. The frontend shows the badge ONLY when chats span >1
    // kind (invisible until Hermes).
    // ONE all-pool read for every resolution below (reader + each owner).
    const presentCache: PresentAgentsCache = {};
    const agents = await enrichUserAgents(ctx, userId, presentCache);
    const active = chats.filter((c) => !c.archived);
    // WHOSE GRANTS judge a row. The reader's for their own chats. The OWNER's for a
    // conversation the reader was invited into: a guest speaks through its agents
    // on the owner's delegation (send.ts), so the lock and the provider are the
    // owner's — the guest's own grants would show a false lock (a guest with none)
    // or hide a real one (the owner lost the agent). One read per distinct owner,
    // and at most MAX_GUEST_OWNERS_JUDGED of them: participations are capped in
    // ROWS, and every row may belong to a different owner, whose enrichment is
    // itself dozens of reads — past the bound the query would exceed its read
    // budget and take the whole sidebar down. The rows are visited in display order
    // (pinned, then recent), so the owners judged are those of the rows on screen.
    const ownerAgents = new Map<string, typeof agents>();
    const agentsJudging = async (c: Doc<"chats">) => {
      if (!isGuest(c)) return agents;
      const key = String(c.userId);
      let set = ownerAgents.get(key);
      if (set === undefined) {
        if (ownerAgents.size >= MAX_GUEST_OWNERS_JUDGED) return null;
        set = await enrichUserAgents(ctx, c.userId, presentCache);
        ownerAgents.set(key, set);
      }
      return set;
    };

    // For chats bound to an agent NOT in the judging set, the sidebar lock must
    // match the dispatch: read-only only when the agent still EXISTS (a restriction)
    // vs gone/purged (fallback). Existence is looked up ONCE per distinct bound agent
    // (typically 0-few) so this stays bounded on the listChats hot path.
    // Collision-free key (length-prefixed instanceName), so an instanceName or
    // agentId containing "/" can never make two distinct pairs share a key (which
    // would desync the sidebar lock from the dispatch/getChatAgent read-only state).
    const agentKey = (instanceName: string, agentId: string) =>
      `${instanceName.length}:${instanceName}/${agentId}`;
    const existsCache = new Map<string, boolean>();
    const boundExists = async (instanceName: string, agentId: string) => {
      const key = agentKey(instanceName, agentId);
      const cached = existsCache.get(key);
      if (cached !== undefined) return cached;
      const row = await ctx.db
        .query("agents")
        .withIndex("by_instance_agent", (q) =>
          q.eq("instanceName", instanceName).eq("agentId", agentId),
        )
        .first();
      // PRESENT only (not gateway-deleted): a presentInLastOk:false row is "gone"
      // (falls back), same as the dispatch.
      const exists = row !== null && row.presentInLastOk !== false;
      existsCache.set(key, exists);
      return exists;
    };
    const resolvedById = new Map<
      string,
      ReturnType<typeof resolveAgentForChat>
    >();
    for (const c of active) {
      const judging = await agentsJudging(c);
      if (judging === null) {
        // Not judged here: no lock and no badge on the sidebar row. Fails OPEN on
        // purpose — the conversation's own view (getChatAgent) and the dispatch
        // still judge it on the owner's grants when it is opened or written to.
        resolvedById.set(String(c._id), { agent: null, readOnly: false });
        continue;
      }
      const inSet =
        c.instanceName && c.agentId
          ? judging.some(
              (a) => a.instanceName === c.instanceName && a.agentId === c.agentId,
            )
          : true;
      const boundAgentExists =
        c.instanceName && c.agentId && !inSet
          ? await boundExists(c.instanceName, c.agentId)
          : false;
      const base = resolveAgentForChat(judging, c, boundAgentExists);
      // A GUEST row is judged on the ROOM alone, as the header judges it
      // (agents.guestRoomView): never the owner's fallback, and another room agent
      // keeps it writable. The roster is read only when the primary is unreachable.
      const primaryReachable =
        !base.readOnly &&
        base.agent !== null &&
        base.agent.instanceName === c.instanceName &&
        base.agent.agentId === c.agentId;
      if (isGuest(c) && !primaryReachable) {
        const view = guestRoomView(base, judging, c, await chatAgentRows(ctx, c._id));
        resolvedById.set(String(c._id), {
          agent: view.primary ?? view.roomAgent,
          readOnly: view.readOnly,
        });
        continue;
      }
      resolvedById.set(String(c._id), base);
    }

    return active.map((c) => {
      // ONE resolution per chat (above): the provider kind for the bridge badge AND
      // whether the chat is READ-ONLY. A guest who is a VIEWER is read-only too:
      // they follow the conversation, they do not write in it.
      const resolved = resolvedById.get(String(c._id))!;
      return {
        _id: c._id as Id<"chats">,
        title: c.title,
        updatedAt: c.updatedAt,
        // Arrival signal (stamped by stream.finalize on COMPLETE replies) — the
        // sidebar crosses it with chatReads.lastSeenAt for the unread dot/flash.
        lastAssistantAt: c.lastAssistantAt ?? null,
        projectId: isGuest(c) ? null : (c.projectId ?? null),
        sortKey: sortKeyFor(c),
        pinned: pinnedFor(c),
        color: isGuest(c) ? null : (c.color ?? null),
        providerKind: resolved.agent?.kind ?? null,
        readOnly:
          resolved.readOnly ||
          guestViewer.has(c._id) ||
          (isGuest(c) && inactiveOwners.has(String(c.userId))),
        /** "participant": somebody else's conversation this user was added to. */
        role: isGuest(c) ? ("participant" as const) : ("owner" as const),
        /** A guest row the reader hid from their sidebar (kept, to be shown again). */
        ...(guestHidden.has(c._id) ? { sidebarHidden: true as const } : {}),
        /** Whose conversation it is — set on guest rows only. */
        ownerName: isGuest(c) ? (ownerNames.get(String(c.userId)) ?? null) : null,
        /** Has other people or other agents in it (either role). */
        group: isGuest(c) || groupIds.has(String(c._id)),
      };
    });
  },
});

// Delete a message (owner-scoped) with the TRUNCATE-FORWARD semantics the product
// requires, PLUS the gateway realignment the trust requirement demands:
//   - User message deleted      -> delete it + ALL following turns (rewind).
//   - Assistant message deleted -> delete it + ALL following, then RE-RUN the
//     now-last user message (regenerate). For the LAST assistant turn (the common
//     case) this is exactly "delete + regenerate"; for a mid-thread one it rewinds
//     to that point then regenerates (a coherent superset of the literal ask).
// CRITICAL (advisor): deleting in Convex does NOT remove the turn from the OpenClaw
// SESSION context. So on every truncating delete we schedule a `sessions.reset`
// (bridge): reset -> systemSent=false -> the next turn re-hydrates from the
// TRUNCATED Convex state, realigning the gateway. Without it the model would keep
// reasoning over turns the user deleted and no longer sees — a trust violation.
// (docs/SESSION_CONTINUITY_DESIGN.md; OUTCOME proof gated on NAS #62.)
// The user's STOP button: end the chat's active turn NOW (optimistic — the
// same internal finalize the gateway path uses, so text streamed so far is
// kept, the queue drains, chunks GC) and best-effort KILL the run at the
// gateway (bridge POST /abort -> chat.abort). Without the kill the gateway
// keeps generating for minutes and its late frames are dropped as stale; with
// it, the gateway's own chat:aborted frame finalizes idempotently after ours.
/** The user message a reply was DISPATCHED for (its outbox row's message), or null. */
async function turnMessageOf(
  ctx: MutationCtx,
  replyId: Id<"messages">,
): Promise<Id<"messages"> | null> {
  const reply = await ctx.db.get(replyId);
  if (reply === null || reply.dispatchOutboxId === undefined) return null;
  const rowId = ctx.db.normalizeId("outbox", reply.dispatchOutboxId);
  const row = rowId === null ? null : await ctx.db.get(rowId);
  return row?.messageId ?? null;
}

/** Withdraw the chained replies still waiting for these messages: the agents after
 *  the one the user stopped are not started one after the other once it settles. */
async function withdrawChainsOf(
  ctx: MutationCtx,
  chatId: Id<"chats">,
  turns: ReadonlySet<Id<"messages">>,
): Promise<void> {
  if (turns.size === 0) return;
  const waiting = await ctx.db
    .query("outbox")
    .withIndex("by_chat_status", (q) => q.eq("chatId", chatId).eq("status", "queued"))
    .take(MAX_QUEUED_PER_CHAT);
  for (const row of waiting) {
    if (row.messageId !== undefined && turns.has(row.messageId) && row.chainStep !== undefined) {
      await ctx.db.delete(row._id);
    }
  }
}

export const abortTurn = mutation({
  args: { chatId: v.id("chats") },
  handler: async (ctx, { chatId }) => {
    const { userId } = await requireActive(ctx);
    await requireOwnedChat(ctx, userId, chatId);
    const streaming = await ctx.db
      .query("messages")
      .withIndex("by_chat_status", (q) =>
        q.eq("chatId", chatId).eq("status", "streaming"),
      )
      .order("desc")
      .first();
    // STOP MEANS THE WHOLE CONVERSATION, not just the turn that is streaming.
    //
    // A parent that delegated has SETTLED — it wrote its sentence and finished —
    // while its children go on working, sometimes for hours. Keyed on the
    // streaming message alone this returned `no_active_turn` and killed nothing:
    // the button vanished, the work continued, and the user who pressed Stop to
    // SAVE TIME had no way to stop anything (user report 2026-08-03).
    const runningRows = await ctx.db
      .query("subAgents")
      .withIndex("by_chat_status", (q) =>
        q.eq("chatId", chatId).eq("status", "running"),
      )
      .collect();
    // ONLY WHAT WE CAN ACTUALLY KILL. A spawned child owns a provider SESSION,
    // and `chat.abort` names sessions — so naming its `childSessionKey` stops
    // it. A background TASK row does not: its key (`task:<id>`) is a registry
    // correlator, and passing it as a session key would abort nothing while we
    // marked the row `aborted`. That is worse than not stopping it: the app
    // would claim the work is over and the task would go on spending and
    // deliver later. Tasks are therefore left alone and honestly keep showing
    // as running, until cancelling them has a real upstream primitive.
    const runningChildren = runningRows.filter((r) => r.kind !== "task");
    if (streaming === null && runningChildren.length === 0) {
      // THE WINDOW BETWEEN TWO AGENTS OF A CHAIN. The step before settled, the drain
      // promoted the next one, and its dispatch waits out the drain delay: nothing
      // streams, yet the chain is going on. A step whose send has not LEFT (no
      // `sentToInstance`: bridge.lastGateBeforeSend stamps it in the very transaction
      // that lets the POST go, and answers "gone" to a row no longer pending) is
      // withdrawn here, with the agents after it — atomically, so it can never be
      // deleted under a POST in flight. One already sent is the reply's to stop.
      const promoted = (
        await ctx.db
          .query("outbox")
          .withIndex("by_chat_status", (q) => q.eq("chatId", chatId).eq("status", "pending"))
          .take(MAX_QUEUED_PER_CHAT)
      ).filter(
        (r) =>
          r.chainStep !== undefined &&
          r.sentToInstance === undefined &&
          r.preemptHold !== true &&
          r.messageId !== undefined,
      );
      if (promoted.length > 0) {
        for (const row of promoted) await ctx.db.delete(row._id);
        await withdrawChainsOf(
          ctx,
          chatId,
          new Set(promoted.map((r) => r.messageId as Id<"messages">)),
        );
        // The chat is free again: any other message's queued turn goes (FIFO).
        await drainNextQueued(ctx, chatId);
        return { ok: true as const, withdrawn: promoted.length };
      }
      return { ok: false as const, reason: "no_active_turn" as const };
    }
    // TERMINAL NOW, in this mutation — never on the gateway's word.
    //
    // Whoever pressed Stop is watching the indicators. If these rows stayed
    // `running` until their kill frames came back, `subAgents.turnActivity`
    // would go on reporting live work: the elapsed clock would keep ticking and
    // the "a sub-agent is working" line would stay lit, insisting the very thing
    // the user just refused. Immediacy is not the kill's latency — it is when
    // the app stops claiming the work is alive.
    const abortedAt = Date.now();
    // THE EPOCH. Monotonic: a second Stop only ever moves it forward, so a stop
    // recorded while an older one is still being processed never rolls back the
    // protection. Every post-turn delivery is measured against it.
    const chatDoc = await ctx.db.get(chatId);
    if (chatDoc !== null && (chatDoc.stoppedAt ?? 0) < abortedAt) {
      await ctx.db.patch(chatId, { stoppedAt: abortedAt });
    }
    for (const child of runningChildren) {
      await ctx.db.patch(child._id, {
        status: "aborted" as const,
        updatedAt: abortedAt,
        // Durable, and never rewritten: the row's STATUS keeps moving after
        // this (a late terminal frame is worth recording), but the user's
        // decision must outlive it — it is what keeps the refused report out of
        // the sub-agent panel.
        stopRequestedAt: abortedAt,
        // Each Stop opens a new epoch (0.101.4): the run THIS Stop stops is not known
        // over yet, whatever an earlier Stop's run was (subAgents.applySubAgentRowStatus).
        stoppedRunEndedAt: undefined,
        stoppedRunId: undefined,
      });
    }
    // The children's kills are dispatched per row, each with ITS OWN session and
    // run: a child born on another instance is reached through that instance's
    // bridge, or the fan-out would quietly kill nothing on a multi-instance
    // chat. No `finalizeMessageId` — a child has no message of its own to
    // settle, and the drain belongs to the parent's settle alone (draining once
    // per child would dispatch a queued follow-up while the gateway is still
    // being told to stop, breaking one-turn-per-session).
    for (const child of runningChildren) {
      await ctx.scheduler.runAfter(0, internal.bridge.dispatchAbort, {
        chatId,
        userId,
        // The child's OWN session. No runId: a child session carries exactly one
        // run, so naming the session is naming the run. (The parent's abort does
        // need the run id — a queued follow-up can start a second run on the
        // same session before the kill lands.)
        sessionKey: child.childSessionKey,
        // So an undeliverable kill can hand this row back to `running` rather
        // than leave a live child hidden behind a terminal state.
        childRowId: child._id,
        ...(child.instanceName !== undefined &&
        agentIdFromChildKey(child.childSessionKey) !== null
          ? {
              routedAgent: {
                instanceName: child.instanceName,
                agentId: agentIdFromChildKey(child.childSessionKey) as string,
              },
            }
          : {}),
      });
    }
    if (streaming === null) {
      // Nothing streaming: the children were the whole of the live work, and
      // they are already terminal. Mark the block that carried them, so the
      // reader sees WHERE the interruption landed rather than a reply that
      // simply stops having a sequel.
      const anchorId = runningChildren.find(
        (c) => c.parentMessageId !== undefined,
      )?.parentMessageId;
      if (anchorId !== undefined) {
        const anchor = await ctx.db.get(anchorId);
        // Only a SETTLED block is marked, and its text is never touched: the
        // reply the agent did write stands. `interruptedAt` is the marker.
        if (anchor !== null && anchor.status !== "streaming") {
          await ctx.db.patch(anchorId, { interruptedAt: abortedAt });
        }
      }
      // STOP ENDS THE CHAIN here too. A reply that YIELDED to its sub-agents settled
      // while they work, and the agents after it in the chain wait for them: the
      // drain below would start the next one the moment the children are marked
      // stopped. Every turn whose children the user just stopped has its chain
      // withdrawn; any other message's queued turn still goes.
      const stoppedTurns = new Set<Id<"messages">>();
      for (const child of runningChildren) {
        if (child.parentMessageId === undefined) continue;
        const turn = await turnMessageOf(ctx, child.parentMessageId);
        if (turn !== null) stoppedTurns.add(turn);
      }
      await withdrawChainsOf(ctx, chatId, stoppedTurns);
      // THE HELD SEND MUST STILL GO. Every child is terminal above BEFORE this
      // runs — the same ordering the stale-row reaper uses — so `isChatBusy`
      // sees a free chat and the drain dispatches FIFO. Without it a follow-up
      // parked behind the stopped work stays `queued` for ever: this branch has
      // no message to finalize, and finalize is what normally drains. A kill
      // that never reports back would then leave the queue stuck rather than
      // visibly failed.
      await drainNextQueued(ctx, chatId);
      return { ok: true as const, aborted: runningChildren.length };
    }
    // MULTI-AGENT: per-turn routing stamps routedAgent on the USER message, not
    // the assistant row — resolve the turn's routing from the most recent user
    // message so the abort reaches the RIGHT bridge/instance (the exact
    // sessionKey alone cannot pick the bridgeUrl).
    // The ACTIVE turn's user message = the last user row created BEFORE the
    // streaming assistant row. A follow-up already QUEUED during the stream has
    // a LATER _creationTime and must not win (routed elsewhere, it would send
    // the abort to the wrong bridge/instance — codex P2).
    const lastUser = await ctx.db
      .query("messages")
      .withIndex("by_chat", (q) => q.eq("chatId", chatId))
      .order("desc")
      .filter((q) =>
        q.and(
          q.eq(q.field("role"), "user"),
          q.lt(q.field("_creationTime"), streaming._creationTime),
        ),
      )
      .first();
    // The REPLY's own stamp first: a chained reply (the 2nd..Nth agent a message was
    // addressed to) carries its agent, while the user message names only the first —
    // reading that one would send the kill to the wrong agent's instance.
    const routedAgent =
      streaming.routedAgentId && streaming.routedInstanceName
        ? {
            instanceName: streaming.routedInstanceName,
            agentId: streaming.routedAgentId,
          }
        : lastUser?.routedAgentId && lastUser.routedInstanceName
          ? {
              instanceName: lastUser.routedInstanceName,
              agentId: lastUser.routedAgentId,
            }
          : null;
    // STOP ENDS THE CHAIN. The agents still waiting to answer this message were
    // waiting on the reply the user just refused: withdrawn, not started one after
    // the other the moment it settles. Another message's queued turn is untouched.
    // The message is the one the streaming reply was DISPATCHED for — a follow-up
    // queued meanwhile is a later user row, and is not this turn.
    const dispatchedFrom =
      streaming.dispatchOutboxId !== undefined
        ? ctx.db.normalizeId("outbox", streaming.dispatchOutboxId)
        : null;
    const turnMessageId =
      (dispatchedFrom !== null ? (await ctx.db.get(dispatchedFrom))?.messageId : undefined) ??
      lastUser?._id;
    await withdrawChainsOf(
      ctx,
      chatId,
      new Set(turnMessageId !== undefined ? [turnMessageId as Id<"messages">] : []),
    );
    // ONE action does kill-THEN-finalize, in that order: finalize runs
    // drainNextQueued, and dispatching a queued follow-up while the gateway
    // still runs the old turn would break one-turn-per-session (the send gets
    // refused or interleaved — codex P1). The message stays `streaming` for the
    // ~1s the kill takes; the UI's "Interrompu" lands right after. The
    // assistant row carries the turn's EXACT gateway session key (per-turn
    // routing + session epochs included); routing derivation is the legacy
    // fallback. Finalize happens even when the kill fails (best-effort kill,
    // guaranteed settle).
    await ctx.scheduler.runAfter(0, internal.bridge.dispatchAbort, {
      chatId,
      userId,
      finalizeMessageId: streaming._id,
      // Target the EXACT run: if the reply finishes and a queued follow-up
      // starts a NEW run on the same session before the abort lands, a
      // session-only abort would kill the wrong run (codex P2).
      ...(streaming.runId ? { runId: streaming.runId } : {}),
      ...(streaming.turnSessionKey
        ? { sessionKey: streaming.turnSessionKey }
        : {}),
      ...(routedAgent ? { routedAgent } : {}),
    });
    return { ok: true as const };
  },
});

/** The chain a deleted reply belonged to: its question, the agents it was addressed to
 *  (in order, as send.ts chains them) and the reply's step — or null for a reply that
 *  was not part of a chain of several agents. */
async function chainOfReply(
  ctx: MutationCtx,
  reply: Doc<"messages">,
  deletedIds: ReadonlySet<string>,
): Promise<{
  question: Doc<"messages">;
  agents: Array<{ instanceName: string; agentId: string }>;
  from: number;
} | null> {
  if (reply.dispatchOutboxId === undefined) return null;
  const rowId = ctx.db.normalizeId("outbox", reply.dispatchOutboxId);
  const row = rowId === null ? null : await ctx.db.get(rowId);
  if (row === null || row.messageId === undefined || deletedIds.has(row.messageId)) return null;
  const question = await ctx.db.get(row.messageId);
  if (question === null || question.role !== "user") return null;
  const agents = addressedChain(question.addressedAgents ?? []);
  if (agents.length < 2) return null;
  const from = row.chainStep ?? 0;
  const at = agents[from];
  // The row must be the step it claims to be: a question edited since cannot
  // re-order its chain (send.updateQueuedMessage refuses), but never trust it blind.
  if (
    at === undefined ||
    row.routedAgent === undefined ||
    at.instanceName !== row.routedAgent.instanceName ||
    at.agentId !== row.routedAgent.agentId
  ) {
    return null;
  }
  return { question, agents, from };
}

export const deleteMessage = mutation({
  args: { messageId: v.id("messages") },
  handler: async (ctx, { messageId }) => {
    const { userId, actor } = await requireActive(ctx);
    const named = await ctx.db.get(messageId);
    if (named === null) return; // already gone (e.g. double-click)
    const chat = await requireOwnedChat(ctx, userId, named.chatId);
    // PROJECTION `on` (phase 5, codex pass 1 #4): a bubble of a delegation's display group
    // is deleted — and regenerated — from the group's FIRST bubble, the same rule the
    // client's optimistic truncation applies (lib/displayGroupHead.ts). Read only for a
    // bubble that carries a group, never for one shown alone.
    // The head is resolved from the WHOLE conversation the cascade below needs anyway, read
    // once and reused (codex phase 5 pass 8 #2: a second, partial read of the same messages
    // doubled the bytes) — and complete, so the head is never taken across a message the
    // reader sees in between. A bubble shown alone reads exactly what it read before.
    let message = named;
    let preloaded: Array<Doc<"messages">> | null = null;
    if (named.displayGroupId !== undefined && named.displayGroupId !== named._id) {
      preloaded = await ctx.db
        .query("messages")
        .withIndex("by_chat", (q) => q.eq("chatId", chat._id))
        .collect();
      message = deletionStart([...preloaded].sort(compareOrder), named);
    }

    // Do not delete a turn mid-stream — the bridge's finalize would then throw on
    // a missing message. Ask the user to wait for the reply to settle.
    if (message.status === "streaming") {
      throw new Error("Patientez la fin de la réponse avant de supprimer.");
    }

    const wasAssistant = message.role === "assistant";
    // Hybrid rehydration: deleting at-or-before the summary watermark makes the
    // rolling summary describe content that no longer exists — reset it (the engine
    // rebuilds on subsequent turns). Truncate-forward deletes everything from
    // `message` on, so ITS effectiveOrder is the earliest deleted order.
    try {
      await invalidateSummaryOnDeletion(
        ctx,
        chat._id,
        chat.userId,
        effectiveOrder(message),
      );
    } catch (e) {
      console.error("[chatsum] invalidate on delete:", (e as Error)?.message ?? e);
    }
    // Truncate-forward in LOGICAL turn order (see lib/messageOrder.compareOrder), NOT
    // raw _creationTime: a mid-turn QUEUE follow-up has an early _creationTime but a
    // later orderTime, so by _creationTime it would survive a delete of the turn it
    // logically follows — an undispatchable orphan once its outbox is purged below.
    // compareOrder tie-breaks by _creationTime, so deleting ONE of several still-queued
    // follow-ups (all sharing the SENTINEL orderTime) keeps the EARLIER queued ones.
    // This message + every LATER one in the chat (truncate forward). Bounded read.
    const chatMessages =
      preloaded ??
      (await ctx.db
        .query("messages")
        .withIndex("by_chat", (q) => q.eq("chatId", chat._id))
        .collect());
    const deletedIds = new Set<string>();
    // Projection `on`: the tombstones of this deletion — O(1) per answer here, the merges
    // and purges in ONE scheduled follow-up (lib/transcriptProjection).
    const tombs = deletionTombstones(ctx, chat);
    // The storage blobs the truncated rows named — released once every row is gone
    // (lib/blobs.releaseBlob), so a blob another message or a fork still shows stays.
    const releasedBlobs = new Set<Id<"_storage">>();
    for (const m of chatMessages) {
      if (compareOrder(m, message) < 0) continue; // strictly BEFORE → keep
      const parts = await ctx.db
        .query("messageParts")
        .withIndex("by_message", (q) => q.eq("messageId", m._id))
        .collect();
      for (const p of parts) {
        for (const blob of storageIdsOfPart(p.part)) releasedBlobs.add(blob);
        await ctx.db.delete(p._id);
      }
      // Mirror the files-row invariant on the part deletion (delete + regenerate).
      await deleteFilesByMessage(ctx, m._id);
      // L2: purge this message's documentary attachments (rows reference it; else
      // getDocumentAttachments keeps surfacing/downloading them after truncation).
      const docs = await ctx.db
        .query("documentAttachments")
        .withIndex("by_source_message", (q) => q.eq("sourceMessageId", m._id))
        .collect();
      for (const d of docs) {
        if (d.storageId !== undefined) releasedBlobs.add(d.storageId);
        await ctx.db.delete(d._id);
      }
      // Live-text row (present iff this message is mid-stream — a later streaming
      // turn truncated by deleting an earlier message): drop it with the message.
      const live = await ctx.db
        .query("streamingText")
        .withIndex("by_message", (q) => q.eq("messageId", m._id))
        .collect();
      for (const s of live) {
        await traceRegressionSummary(ctx, s, {
          runId: m.runId,
          streamStatus: "streaming",
          endedBy: "message_deleted",
        });
        await ctx.db.delete(s._id);
      }
      await clearLiveActivity(ctx, m._id);
      // SSE transport (Phase 1): a message truncated BEFORE its finalize GC ran (e.g. a
      // still-streaming later turn) leaks its stream chunks (which hold text). Schedule
      // the bounded purge. Cheap existence check first, so non-streaming messages (the
      // vast majority — their chunks were already GC'd at finalize) cost ~nothing.
      if (
        await ctx.db
          .query("streamChunks")
          .withIndex("by_message_seq", (q) => q.eq("messageId", m._id))
          .first()
      ) {
        await ctx.scheduler.runAfter(0, internal.stream.deleteStreamChunksStep, {
          messageId: m._id,
        });
      }
      // Whoever a deleted turn named is not left an entry pointing at it.
      if ((m.mentions?.length ?? 0) > 0) {
        await withdrawNotifications(ctx, `mention:${String(m._id)}`);
      }
      await tombs.add(m);
      deletedIds.add(m._id);
      await ctx.db.delete(m._id);
    }

    await tombs.finish();

    // Agent requests shown under a deleted turn go with it: the question or the
    // command they name belonged to that turn, and an open one could otherwise be
    // answered for a turn the person just threw away.
    await deleteMessageAgentRequests(
      ctx,
      [...deletedIds].map((id) => id as Id<"messages">),
    );

    // Bookmarks anchored to a deleted turn: purge them with the message
    // (labels are user content; stale rows would also eat the bounded
    // windows). Every member's, not only the owner's (bookmarks are per viewer).
    await purgeBookmarksForMessages(ctx, chat._id, deletedIds);

    // Sub-agents anchored to a deleted turn: the spawning message is gone, so on a
    // retry/regenerate the child's SESSION is considered gone too — purge the row +
    // its tool detail + interaction thread (else orphaned rows linger AND the open
    // right-panel keeps showing a stale sub-agent). The open panel self-closes when
    // its viewed child vanishes from the list. Bounded read (by_chat).
    const chatSubAgents = await ctx.db
      .query("subAgents")
      .withIndex("by_chat", (q) => q.eq("chatId", chat._id))
      .collect();
    for (const sa of chatSubAgents) {
      if (!sa.parentMessageId || !deletedIds.has(sa.parentMessageId)) continue;
      const parts = await ctx.db
        .query("subAgentToolParts")
        .withIndex("by_child", (q) =>
          q.eq("childSessionKey", sa.childSessionKey),
        )
        .collect();
      for (const p of parts) await ctx.db.delete(p._id);
      const threads = await ctx.db
        .query("subAgentInteractions")
        .withIndex("by_child", (q) =>
          q.eq("childSessionKey", sa.childSessionKey),
        )
        .collect();
      for (const t of threads) await ctx.db.delete(t._id);
      await ctx.db.delete(sa._id);
    }

    // Drop the non-terminal outbox of the TRUNCATED messages ONLY (a stale dispatch
    // or a later drainNextQueued must not resurrect a deleted turn). Scope by the
    // deleted ids — NOT every pending/queued row of the chat: deleting a `queued`
    // follow-up while an EARLIER turn is still `pending` (its message KEPT by the
    // logical-order truncation) must not wipe that in-flight turn's outbox.
    for (const status of ["pending", "queued"] as const) {
      const rows = await ctx.db
        .query("outbox")
        .withIndex("by_chat_status", (q) =>
          q.eq("chatId", chat._id).eq("status", status),
        )
        .collect();
      for (const o of rows) {
        if (o.messageId && deletedIds.has(o.messageId)) await ctx.db.delete(o._id);
      }
    }

    // L2: if the truncation removed the SOURCE of an in-flight documentary fetch,
    // release the hidden chat's lock (else future attaches throw fetch_in_flight).
    await releaseDanglingDocumentaryFetch(ctx, userId);

    // Assistant delete -> regenerate the now-last user message (if any): build a
    // fresh outbox from that user turn (text + its file attachments). dispatchReset
    // runs it AFTER the gateway reset, so it re-hydrates the truncated history.
    let regenerateOutboxId: Id<"outbox"> | undefined;
    // MULTI-AGENT: a regenerate must re-route to the SAME agent the regenerated user turn
    // was addressed to (else a Bob-routed turn would regenerate on the chat's primary, and
    // the reset would clear the wrong agent's session — codex P2). Carried to BOTH the
    // regen outbox (re-dispatch routes to it) and dispatchReset (its reset targets it).
    let regenRoutedAgent: { instanceName: string; agentId: string } | undefined;
    // A CHAINED reply (its message was addressed to several agents): the regenerate
    // re-runs the chain from THIS reply's agent on — its step again, then every agent
    // after it — from the question, as the send built it. The replies before it are
    // kept, and the rerun step is asked with them (bridge.chainedPrompt).
    let regenChain: { agents: Array<{ instanceName: string; agentId: string }>; from: number } | null =
      null;
    if (wasAssistant) {
      const chain = await chainOfReply(ctx, message, deletedIds);
      regenChain = chain === null ? null : { agents: chain.agents, from: chain.from };
      // The now-last message in LOGICAL order (reuse the already-read set, minus the
      // just-truncated tail) — same compareOrder as the truncation + display.
      const survivors = chatMessages
        .filter((m) => compareOrder(m, message) < 0)
        .sort(compareOrder);
      const lastUser = chain?.question ?? survivors[survivors.length - 1];
      if (lastUser && lastUser.role === "user") {
        const partDocs = await ctx.db
          .query("messageParts")
          .withIndex("by_message", (q) => q.eq("messageId", lastUser._id))
          .collect();
        const attachments: {
          storageId: Id<"_storage">;
          filename: string;
          mimeType: string;
        }[] = [];
        for (const d of partDocs) {
          if (d.part.kind === "file") {
            attachments.push({
              storageId: d.part.storageId,
              filename: d.part.filename,
              mimeType: d.part.mimeType,
            });
          }
        }
        regenRoutedAgent =
          regenChain !== null
            ? regenChain.agents[regenChain.from]
            : lastUser.routedInstanceName && lastUser.routedAgentId
              ? {
                  instanceName: lastUser.routedInstanceName,
                  agentId: lastUser.routedAgentId,
                }
              : undefined;
        const regenKey = `regen-${lastUser._id}-${Date.now()}`;
        const regenQuotes = outboxQuoteFieldsFor(
          quotedRefsOf(lastUser).map((q) => q.excerpt),
        );
        regenerateOutboxId = await ctx.db.insert("outbox", {
          chatId: chat._id,
          // The turn's AUTHOR, as the auto-retry keeps it (turnRetry.ts): a
          // regenerate re-sends THEIR words, so it is held to their right to send
          // them (dispatchReset → senderRefusalAtDispatch) and, on a "self"
          // instance, leaves under their gateway name — never re-attributed to the
          // owner who clicked.
          userId: lastUser.authorUserId ?? chat.userId,
          // Unique key (Date.now() is deterministic in a mutation) so the send
          // idempotency guard never dedupes a regenerate against the original.
          clientMessageId: regenKey,
          messageId: lastUser._id,
          text: lastUser.text,
          attachmentIds: attachments.map((a) => a.storageId),
          attachments,
          status: "pending",
          // Dispatched immediately → the in-flight window opens now (schema.outbox
          // .pendingSince). EVERY creator of a `pending` row must stamp it: an
          // unstamped one falls back to a far longer reconciliation bound, so the
          // conversation would stay locked much longer than necessary (codex P2).
          pendingSince: Date.now(),
          ...(regenRoutedAgent ? { routedAgent: regenRoutedAgent } : {}),
          // A LATER step of a chain stays a chained reply: asked with the answers
          // before it, and checked against the room at dispatch like any chain row.
          ...(regenChain !== null && regenChain.from > 0 ? { chainStep: regenChain.from } : {}),
          // Quote-reply: the regenerated dispatch must re-carry the excerpt,
          // or the re-sent instruction loses its targeted passage.
          ...regenQuotes,
        });
        // …and every agent after it, QUEUED behind it as the send queued them.
        if (regenChain !== null) {
          for (let index = regenChain.from + 1; index < regenChain.agents.length; index++) {
            await ctx.db.insert("outbox", {
              chatId: chat._id,
              userId: lastUser.authorUserId ?? chat.userId,
              clientMessageId: chainClientMessageId(regenKey, index),
              messageId: lastUser._id,
              text: lastUser.text,
              attachmentIds: attachments.map((a) => a.storageId),
              attachments,
              status: "queued",
              routedAgent: regenChain.agents[index]!,
              chainStep: index,
              ...regenQuotes,
            });
          }
        }
      }
    }

    // ALWAYS realign the gateway. For the regenerate case dispatchReset chains the
    // re-dispatch AFTER a successful reset (so it runs on the fresh, re-hydrating
    // session — never on the stale one).
    await ctx.scheduler.runAfter(0, internal.bridge.dispatchReset, {
      chatId: chat._id,
      userId,
      ...(regenerateOutboxId ? { regenerateOutboxId } : {}),
      // Reset the SAME agent's session the regenerate re-dispatches to (per-turn chats).
      ...(regenRoutedAgent ? { routedAgent: regenRoutedAgent } : {}),
    });

    // Last: the truncated rows are gone (parts, their files mirror, documentary
    // attachments, the non-terminal outbox), so each blob they named goes too unless
    // something else still references it — a fork's copy, an earlier message.
    for (const blob of releasedBlobs) await releaseBlob(ctx, blob, { reason: "message_deleted" });

    await ctx.db.patch(chat._id, { updatedAt: Date.now() });
    await auditImpersonated(ctx, actor, "message.delete", {
      resource: "message",
      resourceId: messageId,
    });
  },
});
