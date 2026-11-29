// QUEUE MODE OF A LIVE BUBBLE (OpenClaw ≥ 2026.10.33).
//
// From 10.33 the gateway retires from its live stream the text it has just recorded
// (src/gateway/server-chat-buffer.ts `bufferVisibleText`, `retireBuffer`) and says so with
// a `replace` (server-chat-state.ts `takeBufferDelta`). The Control UI holds two carriers —
// the durable rows, and the stream it REPLACES at each `replace` — and never composes the
// two (ui/src/pages/chat/chat-gateway.ts:450-453, chat-thread-build.ts:738). On its one
// socket the row always precedes its `replace` (server-chat.ts `holdDelta`/`holdTerminal`).
//
// Atrium reads the row and the `replace` on the SAME socket (the conversation's, subscribed per
// key with `sessions.messages.subscribe` — bridge/src/session.ts), in the gateway's order: the
// bridge knows, at each `replace` and at the terminal, every row recorded before it. It writes
// the stream as it comes (`tail: true`) with that REPÈRE (`rows`, `RowsMark`): `through`, the
// highest `seq` of the run's rows received before the frame, and `needed`, its assistant rows with text.
// No text is compared: a withdrawal may take any item, not only the head
// (src/gateway/server-chat-state.projection.test.ts:195-226 at v2026.10.33), and nothing on the
// wire names the item withdrawn (openclaw-notes instruction-0.106.0-identite.md).
//
// - a queue bubble shows its rows up to its MARK (`messages.liveRowsSeq`), then its text as it
//   is; its assistant rows past the mark are still in its text (not shown);
// - a write with a repère whose `needed` rows are all stored moves the mark to `through` and
//   replaces the text, together; otherwise it WAITS (one level: `pendingText` with its repère):
//   the text shown does not move, and a later write replaces the wait (its repère grows);
// - a write without a repère (an append, an older bridge) extends the text, or the wait;
// - a row stored now releases the wait whose `needed` it completes (`pairStoredRows`), in the
//   transaction that stores it; E6 (a late link), E7 (`splitSegment`), E8 (`finalize`), E9 (the
//   projection's `rowLayout`) in stream.ts and bubbleProjectionStore.ts.
//
// A row that never reaches Convex (a live post lost, its read not come yet) keeps the wait; the
// terminal's read brings it, else the projection's `rowLayout` replaces the bubble's text (E9).
//
// Once SETTLED, a queue bubble's `messages.text` is MATERIALIZED: its shown rows' composition
// then its own text (`liveTailText`), so every reader of the stored text — export, fork,
// search, rehydration, summaries — reads what the reader sees (`materializeQueueText`).
// A bubble written without `tail` (a gateway older than 10.33, or an older bridge) never enters
// this mode, and a write without `tail` leaves it.

import type { Doc, Id } from "../_generated/dataModel";
import type { MutationCtx, QueryCtx } from "../_generated/server";
import { composeBubble, isExplicitTerminal, LAYOUT_MAX_ROWS, MAX_COMPOSED_TEXT_BYTES, utf8Bytes, type LayoutRow, type PlanRow } from "./bubbleProjection";
import { toPlanRow } from "./bubbleProjectionStore";
import { linkedClientRunOf } from "./projectedRuns";
import { docReadBytes, segmentOfRow, steerSeqsOf, TEXT_PURGED_SIG, tombstonedSegments } from "./transcriptProjection";

/** The mark that shows every row of the bubble's segment: a segment a steer cut closed (E7),
 *  a `retired` terminal with no level left (E8). */
export const ALL_ROWS_SHOWN = Number.MAX_SAFE_INTEGER;

/** Bubbles of one run read per lookup (its steer segments, newest first) — under each name the
 *  run's bubbles carry. TWO: each is a whole document (up to 1 MiB), read beside the rows'
 *  texts (MUTATION_ROWS_READ_BYTES) within one transaction's 16 MiB (codex 0.106.0 pass 17). A
 *  stored row belongs to the run's newest segments; an older segment's copy is composed by
 *  the projection that settles the run. */
const RUN_BUBBLES_READ = 2;
/** Between the rows' composition and the bubble's own text, as `composeBubble` joins rows. */
const COMPOSE_SEP = "\n\n";

/** Does `next` extend `shown`? A `replace` that does cannot have withdrawn anything from
 *  the head (server-chat-state.ts `takeBufferDelta` also refreshes a stream with nothing
 *  pending); one that does not MAY have. */
export function extendsShown(shown: string, next: string): boolean {
  return next.startsWith(shown);
}

/** The run whose rows a bubble shows: the execution run of a late-linked bubble
 *  (stream.ts `linkRunBubble`), else its own. */
export function rowsRunOf(m: { transcriptRunId?: string; runId?: string }): string | undefined {
  return m.transcriptRunId ?? m.runId;
}

/** A RECORDING row by its identity: an assistant row the reader sees, written by the run
 *  itself — not by the gateway on its behalf (a delivery mirror retires nothing, lot 0
 *  §3.1), not a keyed stream segment (commentary), not shown with a presentation owner
 *  (it named no run, so no run's stream held it), not retracted. Its text is checked
 *  apart (`hasText`): a row of tool calls alone records no stream text. */
export function recordingIdentity(d: Doc<"transcriptRows">): boolean {
  return (
    d.role.toLowerCase() === "assistant" &&
    d.visible &&
    !d.hidden &&
    d.deliveryMirror !== true &&
    d.streamSegment !== true &&
    d.presentationOwner !== true &&
    d.retracted !== true &&
    d.textSig !== undefined
  );
}

export const hasText = (text: string | undefined): boolean => text !== undefined && text.trim() !== "";

async function rowText(ctx: QueryCtx, rowId: Id<"transcriptRows">): Promise<string | undefined> {
  const doc = await ctx.db
    .query("transcriptRowTexts")
    .withIndex("by_row", (q) => q.eq("rowId", rowId))
    .first();
  return doc?.text;
}

/** A row the bubble may show: of its session, not placed in another bubble. */
function rowOfBubble(d: Doc<"transcriptRows">, m: Doc<"messages">): boolean {
  return d.sessionKey === m.turnSessionKey && (d.messageId === undefined || d.messageId === m._id);
}

/** What the texts of one bubble's rows may weigh when read (`bubbleRowsOf`), far under
 *  Convex's 16 MiB read limit for the transaction that reads them. */
// As much as one mutation's rows budget (MUTATION_ROWS_READ_BYTES): a bubble's rows within
// it compose whole (codex 0.106.0 pass 27).
const ROWS_READ_BYTES = 6 * 1024 * 1024;
/** What ALL the row texts one mutation reads for its queue bubbles may weigh together
 *  (`pairStoredRows` composes every queue segment of a run — codex 0.106.0 pass 5). */
const MUTATION_ROWS_READ_BYTES = 6 * 1024 * 1024;
/** A read budget shared by the reads of one mutation. */
export type RowsReadBudget = {
  bytes: number;
  limit: number;
  /** The index reads made (one per row text), against Convex's 4 096 per transaction (codex
   *  0.106.0 pass 24): absent, not bounded. */
  queries?: number;
  queryLimit?: number;
  /** The rows' documents scanned (their metadata), against Convex's 32 000 documents read per
   *  transaction (codex 0.106.0 pass 25): absent, not bounded. */
  scanned?: number;
  scanLimit?: number;
};
/** Index reads the rows' texts of one mutation may take (beside the rest of its reads): a run's
 *  ROWS_SCANNED rows, whole. */
const MUTATION_ROWS_QUERIES = 1_700;
/** Rows' documents one mutation's compositions may scan (beside the rest of its reads). */
const MUTATION_ROWS_SCANNED = 12_000;
export const newRowsReadBudget = (): RowsReadBudget => ({
  bytes: 0,
  limit: MUTATION_ROWS_READ_BYTES,
  queries: 0,
  queryLimit: MUTATION_ROWS_QUERIES,
  scanned: 0,
  scanLimit: MUTATION_ROWS_SCANNED,
});
/** Whether a budget is spent, in bytes, index reads or documents scanned. */
export const budgetSpent = (b: RowsReadBudget | undefined): boolean =>
  b !== undefined &&
  (b.bytes >= b.limit ||
    (b.queryLimit !== undefined && (b.queries ?? 0) >= b.queryLimit) ||
    (b.scanLimit !== undefined && (b.scanned ?? 0) >= b.scanLimit));

/** A run's rows scanned for the ones a bubble shows (their metadata: small documents). */
const ROWS_SCANNED = 4 * LAYOUT_MAX_ROWS;


/** A due row as the pairing reads it: its place and its recorded text. */
export type DueRow = { seq: number; text: string };

/** The bubble's DUE rows — recording rows of its run past its mark — in transcript order, at
 *  most `limit`; `complete` false when the scan stopped at its bound with rows left unread —
 *  a resumed bubble then shows the rows read so far (stream.ts `lastDue`).
 *  Any segment: a row of the segment a cut closed can still be in the text the stream
 *  carried over to the next one (codex pass 10 H1). */
export async function dueRows(
  ctx: QueryCtx,
  m: Doc<"messages">,
  limit: number,
  cache?: RunRowsCache,
): Promise<{ rows: DueRow[]; complete: boolean }> {
  const runId = rowsRunOf(m);
  const mark = m.liveRowsSeq ?? 0;
  if (runId === undefined || m.turnSessionKey === undefined || mark >= ALL_ROWS_SHOWN) return { rows: [], complete: true };
  const out: DueRow[] = [];
  let read = 0;
  // The run's rows read ONCE (`RunRowsCache`), in transcript order, never paged by `seq`: rows
  // that share one `seq` (a stream segment and its owner) straddled a page's edge, and the
  // second was skipped (codex 0.106.0 pass 33).
  const scan = await runRowsOf(ctx, m.chatId, runId, cache ?? newRunRowsCache());
  const ordered = scan.rows
    .filter((d) => d.seq > mark)
    .sort((a, b) => a.seq - b.seq || (b.streamSegment === true ? 1 : 0) - (a.streamSegment === true ? 1 : 0) || (a.segmentOrder ?? 0) - (b.segmentOrder ?? 0));
  for (const d of ordered) {
    if (out.length >= limit) return { rows: out, complete: true };
    if (!rowOfBubble(d, m) || !recordingIdentity(d)) continue;
    // Bounded by what the texts weigh (codex 0.106.0 pass 5): past it, the scan stops
    // incomplete — a resumed bubble then shows the rows read so far.
    if (read >= ROWS_READ_BYTES) return { rows: out, complete: false };
    const text = await rowText(ctx, d._id);
    read += utf8Bytes(text ?? "");
    if (hasText(text)) out.push({ seq: d.seq, text: text! });
  }
  return { rows: out, complete: scan.whole };
}

/** The rows of a run read ONCE per mutation and shared by its readers (`dueRows`,
 *  `bubbleRowsOf`, `rowsSpeak`): a run's rows' metadata can weigh megabytes, and three scans of
 *  it in one terminal passed a transaction's reads (codex 0.106.0 pass 32). Only for a mutation
 *  that writes no row of the run after it reads them. */
export type RunRowsCache = Map<string, { rows: Doc<"transcriptRows">[]; whole: boolean }>;
export const newRunRowsCache = (): RunRowsCache => new Map();
async function runRowsOf(
  ctx: QueryCtx,
  chatId: Id<"chats">,
  runId: string,
  cache: RunRowsCache,
): Promise<{ rows: Doc<"transcriptRows">[]; whole: boolean }> {
  const key = `${chatId}\u0000${runId}`;
  const hit = cache.get(key);
  if (hit !== undefined) return hit;
  const docs = await ctx.db
    .query("transcriptRows")
    .withIndex("by_chat_run", (q) => q.eq("chatId", chatId).eq("runId", runId))
    .take(ROWS_SCANNED + 1);
  const whole = docs.length <= ROWS_SCANNED;
  const entry = { rows: whole ? docs : docs.slice(0, ROWS_SCANNED), whole };
  cache.set(key, entry);
  return entry;
}

/** Whether the bubble's run has any row the reader sees in this bubble (a queue bubble whose
 *  terminal brings no text is not empty when its rows speak). */
export async function rowsSpeak(ctx: QueryCtx, m: Doc<"messages">, cache?: RunRowsCache): Promise<boolean> {
  const runId = rowsRunOf(m);
  if (runId === undefined || m.turnSessionKey === undefined) return false;
  const speaks = (d: Doc<"transcriptRows">) =>
    rowOfBubble(d, m) && d.role.toLowerCase() !== "user" && d.visible && !d.hidden && d.retracted !== true;
  if (cache !== undefined) return (await runRowsOf(ctx, m.chatId, runId, cache)).rows.some(speaks);
  // Every row a bubble's scan reads (metadata only): a reply of a file alone, behind 64 hidden
  // rows, still speaks (codex 0.106.0 pass 30).
  const docs = await ctx.db
    .query("transcriptRows")
    .withIndex("by_chat_run_seq", (q) => q.eq("chatId", m.chatId).eq("runId", runId))
    .order("desc")
    .take(ROWS_SCANNED + 1);
  return docs.some((d) => rowOfBubble(d, m) && d.role.toLowerCase() !== "user" && d.visible && !d.hidden && d.retracted !== true);
}

/** One row a repère needs stored: its run (under the name its row carries) and its `seq`. */
export type RowRef = { runId: string; seq: number };
/** What the bridge knew when it read a `replace` or a terminal (lib header): `through`, the
 *  highest `seq` of the run's rows received before it; `needed`, its assistant rows with text. */
export type RowsMark = { through: number; needed: RowRef[] };
/** At most this many rows a wait tracks (the most recent): an older one is long stored. */
export const MAX_ROWS_NEEDED = 64;

/** The bubble's wait: `pending` the text a write with a repère is waiting to show, with its
 *  repère. None: `pending` absent. */
export type Holds = { pending?: string; through?: number; needed: RowRef[] };
export const NO_HOLD: Holds = { needed: [] };
export const holdsOfRow = (r: Doc<"streamingText"> | null): Holds =>
  r?.pendingText === undefined
    ? NO_HOLD
    : { pending: r.pendingText, ...(r.pendingRowsThrough !== undefined ? { through: r.pendingRowsThrough } : {}), needed: r.pendingRowsNeeded ?? [] };
export const holdsOfMessage = (m: Doc<"messages">): Holds =>
  m.pendingTail === undefined
    ? NO_HOLD
    : { pending: m.pendingTail, ...(m.pendingRowsThrough !== undefined ? { through: m.pendingRowsThrough } : {}), needed: m.pendingRowsNeeded ?? [] };
export const levelsOf = (h: Holds): number => (h.pending === undefined ? 0 : 1);

/** What a queue write leaves on the bubble: the text shown, its wait, the mark when it moved. */
export type TailStep = { text: string; holds: Holds; mark?: number };

/** Two repères as one: the later `through`, every row either needs (the most recent kept). */
/** A wait's repère joined with a later one's. The bound keeps the rows STILL MISSING, oldest
 *  first: the rows already stored are left out first, and a row never stored keeps the wait —
 *  a bound that kept the newest dropped it, and the wait was released without it (codex
 *  0.106.0 pass 20). */
async function mergeMarks(ctx: QueryCtx, m: Doc<"messages">, h: Holds, mark: RowsMark): Promise<{ through: number; needed: RowRef[] }> {
  const byKey = new Map<string, RowRef>();
  for (const r of [...h.needed, ...mark.needed]) byKey.set(`${r.runId}\u0000${r.seq}`, r);
  let needed = [...byKey.values()].sort((x, y) => x.seq - y.seq);
  if (needed.length > MAX_ROWS_NEEDED) {
    const missing: RowRef[] = [];
    for (const r of needed) if (r.runId !== OVERFLOW_REF.runId && !(await rowsStored(ctx, m, [r]))) missing.push(r);
    // More rows still missing than the wait can name: the ones left out cannot be checked, so
    // no row releases this wait any more (codex 0.106.0 pass 21) — the projection that settles
    // the run composes the bubble from its rows (E9), or a wait past its texts' bound shows the
    // next text (`stepTail`).
    needed =
      missing.length > MAX_ROWS_NEEDED || needed.some((r) => r.runId === OVERFLOW_REF.runId)
        ? [...missing.slice(0, MAX_ROWS_NEEDED - 1), OVERFLOW_REF]
        : missing;
  }
  return { through: Math.max(h.through ?? 0, mark.through), needed };
}

/** Whether the transcript read the explicit terminal of the run whose rows `m` shows, and its
 *  rows up to `through`: a terminal joined to an older read covers only the rows that read
 *  brought (codex 0.106.0 pass 23). */
async function runSettledInTranscript(ctx: QueryCtx, m: Doc<"messages">, through: number): Promise<boolean> {
  const runId = rowsRunOf(m);
  if (runId === undefined || m.turnSessionKey === undefined) return false;
  const run = await ctx.db
    .query("transcriptRuns")
    .withIndex("by_chat_session_run", (q) => q.eq("chatId", m.chatId).eq("sessionKey", m.turnSessionKey!).eq("runId", runId))
    .first();
  return run !== null && isExplicitTerminal(run.status) && (run.lastSeq ?? 0) >= through;
}

/** The ref a wait carries once more rows were missing than it can name (`mergeMarks`): never
 *  stored, it keeps the wait until something else than a row ends it. */
export const OVERFLOW_REF: RowRef = { runId: "\u0000overflow", seq: 0 };

/** Rows read at one `(run, seq)`: an owner row and its stream segments. */
const ROWS_AT_ONE_SEQ = 16;

/** Whether every row `needed` is stored WITH ITS TEXT and is one the bubble reads — under
 *  the run its rows carry (`rowsRunOf`: before a late link, an execution run's row is not its
 *  yet). A row stored without its text (one over the bridge's text bound, whose text it
 *  omits) never releases the live text that still holds it (codex 0.106.0 pass 1). One point
 *  read each. */
export async function rowsStored(
  ctx: QueryCtx,
  m: Doc<"messages">,
  needed: readonly RowRef[],
  /** The wait's repère: an OVERFLOW_REF is satisfied only by a read that saw the run's rows up
   *  to it. */
  through = 0,
  /** The run's rows already read by this mutation (`RunRowsCache`). */
  cache?: RunRowsCache,
): Promise<boolean> {
  const runId = rowsRunOf(m);
  for (const r of needed) {
    // The rows a wait could not name are all stored once the transcript read the run's
    // explicit terminal — that read brings every row before it (codex 0.106.0 pass 22),
    // whatever the projection can compose of the run.
    if (r.runId === OVERFLOW_REF.runId) {
      if (!(await runSettledInTranscript(ctx, m, through))) return false;
      continue;
    }
    if (r.runId !== runId) return false;
    // EVERY row at that place: a tool owner and its text segment share one `seq` (codex
    // 0.106.0 pass 3) — the text is stored once one of them holds it (`textStored`, set
    // where the text is written), or the place was deleted by the reader (purged).
    const at =
      cache !== undefined
        ? (await runRowsOf(ctx, m.chatId, r.runId, cache)).rows.filter((d) => d.seq === r.seq).slice(0, ROWS_AT_ONE_SEQ)
        : await ctx.db
            .query("transcriptRows")
            .withIndex("by_chat_run_seq", (q) => q.eq("chatId", m.chatId).eq("runId", r.runId).eq("seq", r.seq))
            .take(ROWS_AT_ONE_SEQ);
    const holds = (d: Doc<"transcriptRows">) => d.textStored === true || d.textSig === TEXT_PURGED_SIG;
    if (!at.some(holds)) return false;
    // The place's OWNER row (not a stream segment split from it: chat.history gives both the
    // row's id and seq) stored too — a stored segment never stands for its owner still on its
    // way, when a post split them (codex 0.106.0 pass 36). A row's texts are posted before the
    // row (transcript-shadow.ts `post`): an owner stored has its text stored, if it has one; a
    // tool owner with none is satisfied by its segment's (pass 3).
    if (!at.some((d) => d.streamSegment !== true)) return false;
  }
  return true;
}

/**
 * A write of `next` onto a queue bubble showing `shown`, waiting `holds`. `mark`: the repère the
 * bridge read the frame with (a `replace`, a terminal). With one, it is shown — the mark moving to
 * its `through` — once every row it needs is stored; until then it waits. Without one, the write
 * extends the wait when there is one, else replaces the text; a `replace` that withdraws text
 * with no repère (the row subscription not active yet) shows every row stored so far, as a
 * resumed bubble does — a row is recorded before the `replace` that withdraws it.
 */
export async function stepTail(
  ctx: QueryCtx,
  m: Doc<"messages">,
  shown: string,
  holds: Holds,
  next: string,
  mark: RowsMark | undefined,
  replace: boolean,
  cache?: RunRowsCache,
): Promise<TailStep> {
  if (mark === undefined) {
    if (holds.pending !== undefined) return { text: shown, holds: { ...holds, pending: next } };
    if (replace && !extendsShown(shown, next)) {
      const due = await dueRows(ctx, m, Number.POSITIVE_INFINITY, cache);
      // A scan that could not read every row may miss the one that holds what this replacement
      // withdrew: the text shown stays (codex 0.106.0 pass 20).
      if (!due.complete) return { text: shown, holds };
      const last = due.rows.at(-1);
      return { text: next, holds: NO_HOLD, ...(last !== undefined ? { mark: last.seq } : {}) };
    }
    return { text: next, holds: NO_HOLD };
  }
  const merged = await mergeMarks(ctx, m, holds, mark);
  // A wait keeps two texts in one document — the one shown and the next: past the bound, the
  // next is shown at once (a text twice for a moment, never a write refused — codex 0.106.0
  // pass 3).
  if ((await rowsStored(ctx, m, merged.needed, merged.through)) || utf8Bytes(shown) + utf8Bytes(next) > MAX_WAIT_TEXTS_BYTES) {
    return { text: next, holds: NO_HOLD, mark: Math.max(m.liveRowsSeq ?? 0, merged.through) };
  }
  return { text: shown, holds: { pending: next, through: merged.through, needed: merged.needed } };
}

/** E8 — the terminal's display queue `queue`, with the repère the terminal was read with. */
export async function stepTerminal(
  ctx: QueryCtx,
  m: Doc<"messages">,
  shown: string,
  holds: Holds,
  queue: string,
  mark: RowsMark | undefined,
  cache?: RunRowsCache,
): Promise<TailStep> {
  return await stepTail(ctx, m, shown, holds, queue, mark, true, cache);
}

/** The patch of a live row's hold fields. */
export const rowHoldPatch = (h: Holds): Partial<Doc<"streamingText">> => ({
  pendingText: h.pending,
  pendingRowsThrough: h.through,
  pendingRowsNeeded: h.needed.length > 0 ? h.needed : undefined,
});
/** …and of a settled bubble's. */
export const messageHoldPatch = (h: Holds): Partial<Doc<"messages">> => ({
  pendingTail: h.pending,
  pendingRowsThrough: h.through,
  pendingRowsNeeded: h.needed.length > 0 ? h.needed : undefined,
});

/** The queue fields a bubble leaving the mode drops (a write without `tail`, E9). */
export const QUEUE_FIELDS_CLEARED = {
  liveTail: undefined,
  liveRowsSeq: undefined,
  pendingTail: undefined,
  pendingRowsThrough: undefined,
  pendingRowsNeeded: undefined,
  liveTailText: undefined,
  queueLead: undefined,
  queueTextCut: undefined,
} as const;

/** The text a queue bubble shows BEFORE its rows: an announce merge's parked parent reply —
 *  `announcePrefix` while the merge streams, `queueLead` once its terminal consumed it. The
 *  cumulative mode composes it at the head of the live text; the queue mode keeps it out of
 *  the live text, so the rows come between it and the stream. */
export function queueLeadOf(m: { announcePrefix?: string; queueLead?: string }): string {
  return m.queueLead ?? m.announcePrefix ?? "";
}

/** The bubble's text without a lead seeded at its head (stream.ts `reopenParentForAnnounce`
 *  seeds the live row with `prefix + "\n\n"`). */
export function withoutLead(text: string, lead: string): string {
  if (lead === "") return text;
  if (text.startsWith(lead + COMPOSE_SEP)) return text.slice(lead.length + COMPOSE_SEP.length);
  return text === lead ? "" : text;
}

/** One live write of the SSE log (stream.ts writes the others): the text a level released. */
async function insertReplaceChunk(ctx: MutationCtx, row: Doc<"streamingText">, text: string): Promise<void> {
  const seq = row.chunkSeq ?? 1;
  await ctx.db.patch(row._id, { chunkSeq: seq + 1 });
  await ctx.db.insert("streamChunks", { messageId: row.messageId, chatId: row.chatId, seq, kind: "replace", text });
}

/**
 * E4/E6 — the bubble's wait is shown once every row its repère needs is stored: the text it
 * waited with replaces the one shown and the mark moves to its `through`, in this
 * transaction. Returns whether anything moved.
 */
export async function releaseHolds(
  ctx: MutationCtx,
  messageId: Id<"messages">,
  budget?: RowsReadBudget,
  /** The bubble as the caller just read it: not read again (a whole document each time). */
  read?: Doc<"messages">,
  /** Counts the live row read here (whole documents: `pairQueueRuns`). */
  docs?: RowsReadBudget,
  /** The run's rows already read by this mutation (`RunRowsCache`). */
  cache?: RunRowsCache,
): Promise<boolean> {
  const m = read ?? (await ctx.db.get(messageId));
  if (m === null || m.liveTail !== true || m.rowLayout !== undefined) return false;
  const streaming = m.status === "streaming";
  const row = streaming
    ? await ctx.db.query("streamingText").withIndex("by_message", (q) => q.eq("messageId", messageId)).first()
    : null;
  if (row !== null && docs !== undefined) docs.bytes += documentReadBytes(row);
  if (streaming && row === null) return false;
  const holds = streaming ? holdsOfRow(row) : holdsOfMessage(m);
  if (holds.pending === undefined || !(await rowsStored(ctx, m, holds.needed, holds.through ?? 0, cache))) return false;
  const mark = Math.max(m.liveRowsSeq ?? 0, holds.through ?? 0);
  if (streaming) {
    await ctx.db.patch(row!._id, { text: holds.pending, ...rowHoldPatch(NO_HOLD), updatedAt: Date.now() });
    await insertReplaceChunk(ctx, row!, holds.pending);
    await ctx.db.patch(messageId, { liveRowsSeq: mark });
    return true;
  }
  // A settled bubble's wait and its stored text change TOGETHER (codex 0.106.0 pass 6): its
  // text is composed first, and when this mutation's reads are spent — the composition may be
  // partial — nothing is released (the next row, or the projection, does it).
  if (budgetSpent(budget)) return false;
  const composed = await composeQueueTextFull(ctx, { ...m, liveRowsSeq: mark }, holds.pending, budget, undefined, cache);
  // A composition the budget CUT short is not released; one the budget merely reached is whole
  // (codex 0.106.0 pass 25).
  if (!composed.complete && budgetSpent(budget)) return false;
  await ctx.db.patch(messageId, {
    liveRowsSeq: mark,
    ...messageHoldPatch(NO_HOLD),
    ...settledQueueFields(composed.text, holds.pending, utf8Bytes(queueLeadOf(m)), composed.complete),
    updatedAt: Date.now(),
  });
  return true;
}

/**
 * A LATE write onto a settled queue bubble's own text (a late final, a completion): `edit`
 * gives its next text. A wait still open is edited the same way — it is what the bubble shows
 * once its rows are stored, and released unedited it would drop what this write added (codex
 * 0.106.0 pass 8). When the two texts would no longer fit beside the lead, the wait is applied
 * now (`settledWaitWithinBound`). The stored text is then composed again.
 */
export async function editSettledOwnText(
  ctx: MutationCtx,
  messageId: Id<"messages">,
  edit: (text: string) => string,
): Promise<void> {
  const m = await ctx.db.get(messageId);
  if (m === null || m.liveTail !== true || m.rowLayout !== undefined || m.status === "streaming") return;
  const own = edit(m.liveTailText ?? m.text);
  const holds = holdsOfMessage(m);
  if (holds.pending === undefined) {
    await materializeQueueText(ctx, messageId, own);
    return;
  }
  const step = settledWaitWithinBound({ text: own, holds: { ...holds, pending: edit(holds.pending) } }, queueLeadOf(m), m.liveRowsSeq);
  await materializeQueueText(ctx, messageId, step.text, undefined, { holds: step.holds, ...(step.mark !== undefined ? { mark: step.mark } : {}) });
}

/** E6 — a bubble that now names the run its rows carry (a late link). */
export async function releaseHoldOnDueRows(ctx: MutationCtx, messageId: Id<"messages">, budget?: RowsReadBudget): Promise<boolean> {
  const m = await ctx.db.get(messageId);
  if (m === null || m.liveTail !== true || m.rowLayout !== undefined) return false;
  // The run's rows read ONCE for the check, the release and the composition (codex 0.106.0
  // pass 38): the link writes no row.
  const cache = newRunRowsCache();
  const moved = await releaseHolds(ctx, messageId, budget, m, undefined, cache);
  // A release that moved composed the stored text already: read the run once (codex 0.106.0
  // pass 37).
  if (!moved) await materializeQueueText(ctx, messageId, undefined, budget, undefined, m, cache);
  return moved;
}

/**
 * The rows a bubble shows from its run, in the planner's display order (`composeBubble`):
 * of its session and segment, not placed in another bubble, at most `LAYOUT_MAX_ROWS` —
 * with their text documents. QUEUE MODE adds two rules: its due rows are not shown (still
 * in its text), and, as the projection holds them (bubbleProjectionStore.ts `heldFrom`), a
 * deleted later segment whose cut is not read yet makes the rows past the last cut known
 * ambiguous — none is shown (codex 0.105.1 pass 7). Undefined: no row.
 */
export async function bubbleRowsOf(
  ctx: QueryCtx,
  message: Doc<"messages">,
  budget?: RowsReadBudget,
  /** The composition's reading (`composeQueueTextFull`): a hidden row's text is not read —
   *  the planner shows nothing of a hidden row (`composeBubble`), and reading it spent the
   *  bound on nothing (codex 0.106.0 pass 14). */
  opts: { skipHiddenTexts?: boolean; cache?: RunRowsCache } = {},
): Promise<
  | {
      runId: string;
      rows: Array<{ d: Doc<"transcriptRows">; doc: Doc<"transcriptRowTexts"> | null }>;
      complete: boolean;
      overflow: Array<{ d: Doc<"transcriptRows">; doc: Doc<"transcriptRowTexts"> | null }>;
    }
  | undefined
> {
  if (message.runId === undefined || message.turnSessionKey === undefined) return undefined;
  const runId = rowsRunOf(message)!;
  // The run's rows, past its hidden ones: a run of many tool results hides its reply behind
  // them, and a bound counted before the filter left the reply out (codex 0.106.0 pass 18). Its
  // rows' metadata only (their texts are read below, bounded); the layout's bound applies to
  // the rows the bubble SHOWS.
  // One past the bound tells a run of exactly ROWS_SCANNED rows from a longer one (codex
  // 0.106.0 pass 19).
  const scan =
    opts.cache !== undefined
      ? await runRowsOf(ctx, message.chatId, runId, opts.cache)
      : await (async () => {
          const all = await ctx.db
            .query("transcriptRows")
            .withIndex("by_chat_run", (q) => q.eq("chatId", message.chatId).eq("runId", runId))
            .take(ROWS_SCANNED + 1);
          const whole = all.length <= ROWS_SCANNED;
          return { rows: whole ? all : all.slice(0, ROWS_SCANNED), whole };
        })();
  const docs = scan.rows;
  const scannedAll = scan.whole;
  const cuts = await steerSeqsOf(ctx, message.chatId, message.turnSessionKey, runId);
  // The rows' metadata, the cuts and the tombstones read here: counted (codex 0.106.0 pass 25).
  if (budget !== undefined) budget.scanned = (budget.scanned ?? 0) + docs.length + cuts.seqs.length + 16;
  const queue = message.liveTail === true;
  const mark = message.liveRowsSeq ?? 0;
  // While a deleted segment of the run awaits its cut, no unassigned row of it is shown: which
  // segment such a row belongs to cannot be told yet (0.105.2, messages.ts `unassignedRowsHeld`).
  const held = (await tombstonedSegments(ctx, message.chatId, message.turnSessionKey, runId)).awaiting.length > 0;
  const own = docs.filter(
    (d) =>
      d.sessionKey === message.turnSessionKey &&
      d.role.toLowerCase() !== "user" &&
      d.retracted !== true &&
      (d.messageId === undefined ? !held : d.messageId === message._id) &&
      (segmentOfRow(d.seq, cuts) ?? 0) === (message.runSegment ?? 0),
  );
  if (own.length === 0) return undefined;
  // Rows past the scan's bound may belong to the bubble: what it composes is then not whole.
  let complete = scannedAll;
  const sorted = [...own].sort(
    (a, b) =>
      a.seq - b.seq ||
      (b.streamSegment === true ? 1 : 0) - (a.streamSegment === true ? 1 : 0) ||
      (a.segmentOrder ?? 0) - (b.segmentOrder ?? 0),
  );
  // The rows the bubble may show, in order: at most LAYOUT_MAX_ROWS shown ones laid out; the
  // shown rows past that bound are its OVERFLOW — their texts end the composition (the
  // layout's last row carries them): in queue mode the stream no longer holds what they
  // record, and dropping them lost a finalized reply (codex 0.106.0 pass 21).
  const included: Array<Doc<"transcriptRows">> = [];
  const overflowRows: Array<Doc<"transcriptRows">> = [];
  let shown = 0;
  for (const d of sorted) {
    if (!d.hidden && ++shown > LAYOUT_MAX_ROWS) {
      overflowRows.push(d);
      continue;
    }
    // A hidden row past the bound stays in the overflow too, its metadata only: the planner
    // reads it as a causal barrier (codex 0.106.0 pass 31).
    if (overflowRows.length === 0) included.push(d);
    else overflowRows.push(d);
  }
  // Their texts, bounded by what they weigh (codex 0.106.0 pass 1) — the SHOWN rows' first:
  // a hidden row's text (a tool result) feeds no displayed text, and read first it spent the
  // bound a reply needs (codex 0.106.0 pass 20). A shown row past the bound ends the bubble's
  // rows there; a hidden one past it is kept without its text.
  const docOf = new Map<Id<"transcriptRows">, Doc<"transcriptRowTexts"> | null>();
  let read = 0;
  const spent = () => read >= ROWS_READ_BYTES || budgetSpent(budget);
  const readText = async (d: Doc<"transcriptRows">) => {
    const doc = d.textSig === undefined ? null : await ctx.db.query("transcriptRowTexts").withIndex("by_row", (q) => q.eq("rowId", d._id)).first();
    read += docReadBytes(doc);
    if (budget !== undefined) {
      budget.bytes += docReadBytes(doc);
      if (d.textSig !== undefined) budget.queries = (budget.queries ?? 0) + 1;
    }
    docOf.set(d._id, doc);
  };
  let shownEnd = included.length;
  for (let i = 0; i < included.length; i++) {
    const d = included[i]!;
    if (d.hidden) continue;
    if (spent()) {
      complete = false;
      shownEnd = i;
      break;
    }
    await readText(d);
  }
  // The overflow's texts, after the laid-out rows' (a row past the bound ends it there).
  const overflow: Array<{ d: Doc<"transcriptRows">; doc: Doc<"transcriptRowTexts"> | null }> = [];
  if (shownEnd === included.length) {
    for (const d of overflowRows) {
      // A hidden overflow row: its metadata, never its text (the planner shows nothing of it).
      if (d.hidden) {
        overflow.push({ d, doc: null });
        continue;
      }
      if (spent()) {
        complete = false;
        break;
      }
      await readText(d);
      const doc = docOf.get(d._id) ?? null;
      if (queue && d.seq > mark && recordingIdentity(d) && hasText(doc?.text)) continue;
      overflow.push({ d, doc });
    }
  } else if (overflowRows.length > 0) complete = false;
  if (opts.skipHiddenTexts !== true) {
    for (let i = 0; i < shownEnd; i++) {
      const d = included[i]!;
      if (!d.hidden) continue;
      if (spent()) break;
      await readText(d);
    }
  }
  const rows: Array<{ d: Doc<"transcriptRows">; doc: Doc<"transcriptRowTexts"> | null }> = [];
  for (let i = 0; i < shownEnd; i++) {
    const d = included[i]!;
    const doc = docOf.get(d._id) ?? null;
    if (queue && d.seq > mark && recordingIdentity(d) && hasText(doc?.text)) continue;
    rows.push({ d, doc });
  }
  return { runId, rows, complete, overflow };
}

/**
 * The composition of a bubble's rows AND its overflow (`bubbleRowsOf`), by the planner in ONE
 * pass laying out up to the whole scan (ROWS_SCANNED): each row keeps its spans, files and tool
 * cards, and a call's card is placed once over the whole bubble (codex 0.106.0 passes 28-30 —
 * a reply past 400 rows lost its attachment as a bare span, then a chunked pass placed a call's
 * card twice).
 */
export function composeWithOverflow(rows: readonly PlanRow[], overflow: readonly PlanRow[]): { text: string; layout: LayoutRow[] } {
  return composeBubble([...rows, ...overflow], overflow.length === 0 ? LAYOUT_MAX_ROWS : ROWS_SCANNED);
}

/** A row's display content, as the planner reads it (`toPlanRow`). */
export function shownOfDoc(doc: Doc<"transcriptRowTexts"> | null) {
  return doc === null
    ? undefined
    : {
        ...(doc.text !== undefined ? { text: doc.text } : {}),
        ...(doc.yieldAck !== undefined ? { yieldAck: doc.yieldAck } : {}),
        ...(doc.errorMessage !== undefined ? { errorMessage: doc.errorMessage } : {}),
        ...(doc.blocksTruncated === true ? { blocksTruncated: true } : {}),
        ...(doc.blocks !== undefined ? { blocks: doc.blocks } : {}),
      };
}

/** What a queue bubble SAYS as one text: its lead (a merge's parent reply), its shown rows'
 *  composition, then `own` (its own text — the live one while it streams). For every reader
 *  of the text outside the view. */
export async function composeQueueText(ctx: QueryCtx, m: Doc<"messages">, own: string, budget?: RowsReadBudget): Promise<string> {
  return (await composeQueueTextFull(ctx, m, own, budget)).text;
}

/** `composeQueueText`, saying whether the text is the WHOLE composition: every row read, and
 *  nothing cut to the bound (`complete`). */
export async function composeQueueTextFull(
  ctx: QueryCtx,
  m: Doc<"messages">,
  own: string,
  budget?: RowsReadBudget,
  /** The bound of the text composed: the stored copy's (beside the texts it duplicates), or
   *  a copy's that is alone in its document (`wholeQueueText`). */
  cap: number = MAX_COMPOSED_TEXT_BYTES,
  cache?: RunRowsCache,
): Promise<{ text: string; complete: boolean }> {
  const selected = await bubbleRowsOf(ctx, m, budget, { skipHiddenTexts: true, ...(cache !== undefined ? { cache } : {}) });
  const rowsText =
    selected === undefined
      ? ""
      : composeWithOverflow(
          selected.rows.map((r) => toPlanRow(r.d, shownOfDoc(r.doc))),
          selected.overflow.map((r) => toPlanRow(r.d, shownOfDoc(r.doc))),
        ).text;
  const text = [queueLeadOf(m), rowsText, own].filter((p) => p.trim() !== "").join(COMPOSE_SEP);
  // A stored text stays inside one document's bound (codex 0.106.0 pass 1): the view shows the
  // rows and the text apart; what is cut here is only the copy every other reader gets.
  if (utf8Bytes(text) <= cap) return { text, complete: selected?.complete ?? true };
  return { text: cutToBytes(text, cap), complete: false };
}

/**
 * The whole answer of a SETTLED queue bubble no projection laid out yet, AS SHOWN: its text
 * and a row layout over it — its lead, its rows (their files, cards and spans), its own text —
 * for a copy that carries a layout (a fork, an archive row): a reply of an image alone has no
 * text to copy (codex 0.106.0 pass 37). Null: not such a bubble, or its rows not all read
 * within `budget` (the copy keeps its text then).
 */
export async function wholeQueueLayout(
  ctx: QueryCtx,
  m: Doc<"messages">,
  budget?: RowsReadBudget,
): Promise<{ text: string; layout: LayoutRow[] } | null> {
  if (m.liveTail !== true || m.rowLayout !== undefined || m.status === "streaming") return null;
  if (budgetSpent(budget)) return null;
  const selected = await bubbleRowsOf(ctx, m, budget, { skipHiddenTexts: true });
  if (selected !== undefined && !selected.complete) return null;
  const rows =
    selected === undefined
      ? { text: "", layout: [] as LayoutRow[] }
      : composeWithOverflow(
          selected.rows.map((r) => toPlanRow(r.d, shownOfDoc(r.doc))),
          selected.overflow.map((r) => toPlanRow(r.d, shownOfDoc(r.doc))),
        );
  const lead = queueLeadOf(m);
  // The own text: kept apart — absent, the stored text IS it (`settledQueueFields` keeps none
  // apart when the composition was the own text alone).
  const own = m.liveTailText ?? m.text;
  let text = "";
  const layout: LayoutRow[] = [];
  const add = (piece: string, entries: (start: number) => LayoutRow[]) => {
    if (piece.trim() === "" && entries(0).length === 0) return;
    const start = text === "" ? 0 : text.length + COMPOSE_SEP.length;
    if (piece !== "") text = text === "" ? piece : text + COMPOSE_SEP + piece;
    layout.push(...entries(piece === "" ? text.length : start));
  };
  add(lead, (start) => (lead.trim() === "" ? [] : [{ entryId: "queue:lead", start, end: start + lead.length }]));
  add(rows.text, (start) =>
    rows.layout.map((r) => ({
      ...r,
      start: r.start + start,
      end: r.end + start,
      ...(r.items !== undefined
        ? { items: r.items.map((it) => (it.kind === "text" ? { ...it, start: it.start + start, end: it.end + start } : it)) }
        : {}),
    })),
  );
  add(own, (start) => (own.trim() === "" ? [] : [{ entryId: "queue:own", start, end: start + own.length }]));
  // Within what a projected bubble's layout holds — the rows a copy carries elsewhere (an
  // archive's import bounds a layout by it) — and one document's bound, layout included
  // (codex 0.106.0 pass 38). Past either, the copy keeps the text.
  if (layout.length > LAYOUT_MAX_ROWS + 2) return null;
  if (utf8Bytes(text) + utf8Bytes(JSON.stringify(layout)) > WHOLE_COPY_MAX_BYTES) return null;
  return { text, layout };
}

/** What a copy of a whole answer may weigh ALONE in its document — an archive row, a fork's
 *  message (under Convex's 1 MiB, with room for the row's other fields). */
const WHOLE_COPY_MAX_BYTES = 960 * 1024;

/** `text` cut to at most `max` UTF-8 bytes, never inside a character. */
/**
 * The whole answer a SETTLED queue bubble stands for, for a reader that copies `text` alone
 * (an export, a fork): composed again from its rows, lead and own text (codex 0.106.0 passes
 * 13-24) — its stored copy may be cut to fit beside the texts it duplicates (`queueTextCut`),
 * or miss a row of its segment stored late. The reads share `budget`; a composition the budget
 * leaves incomplete is not taken for the whole — the stored copy is given then.
 */
export async function wholeQueueText(ctx: QueryCtx, m: Doc<"messages">, budget?: RowsReadBudget): Promise<string> {
  // EVERY settled queue bubble, not only one stated cut: a row of an older segment stored late
  // is paired with the run's newest bubbles only (`pairQueueRuns`), and its copy may lack it
  // (codex 0.106.0 pass 24).
  if (m.liveTail !== true || m.rowLayout !== undefined || m.status === "streaming") return m.text;
  if (budgetSpent(budget)) return m.text;
  // Not the stored copy's bound: a copy alone in its document holds more (codex 0.106.0 pass 15).
  // The own text: kept apart, or — absent — the stored text IS it (`settledQueueFields`: the
  // composition read no row), never nothing (codex 0.106.0 pass 16).
  const whole = await composeQueueTextFull(ctx, m, m.liveTailText ?? m.text, budget, WHOLE_COPY_MAX_BYTES);
  return whole.complete ? whole.text : m.text;
}

function cutToBytes(text: string, max: number): string {
  let bytes = 0;
  let end = 0;
  for (const ch of text) {
    const b = utf8Bytes(ch);
    if (bytes + b > max) break;
    bytes += b;
    end += ch.length;
  }
  return text.slice(0, end);
}

/** Past this, a live text leaves the queue mode for the rest of its turn (Olivier's decision,
 *  2026-11-27): the queue mode keeps up to two texts and its rows' composition beside them in
 *  one document, and a reply this large cannot hold them all within Convex's bounds. The
 *  cumulative mode keeps one text; its display is the one before 0.106.0. */
export const QUEUE_MAX_TEXT_BYTES = 400 * 1024;

/** What a wait's two texts (the one shown, the next) may weigh together in one document. */
export const MAX_WAIT_TEXTS_BYTES = 800 * 1024;

/** What a settled queue bubble's two texts may weigh together in its document (under
 *  Convex's 1 MiB per document, with room for every other field). */
export const MAX_SETTLED_TEXTS_BYTES = 900 * 1024;

/** A terminal's step whose wait the settled document cannot keep: its lead, the text shown
 *  and the wait's text past MAX_SETTLED_TEXTS_BYTES — the wait is applied (its text shown,
 *  the mark at its repère), as `stepTail` does for a live wait past its bound. */
export function settledWaitWithinBound(step: TailStep, lead: string, liveRowsSeq: number | undefined): TailStep {
  const pending = step.holds.pending;
  if (pending === undefined) return step;
  if (utf8Bytes(lead) + utf8Bytes(step.text) + utf8Bytes(pending) <= MAX_SETTLED_TEXTS_BYTES) return step;
  return { text: pending, holds: NO_HOLD, mark: Math.max(step.mark ?? liveRowsSeq ?? 0, step.holds.through ?? 0) };
}

/**
 * The stored fields of a SETTLED queue bubble: `text`, the composition every other reader
 * gets (its rows then `own`); `liveTailText`, its own text kept apart — absent when the
 * composition IS that text (no row shown, no lead), never a second copy of it. Both in one
 * document's bound (codex 0.106.0 pass 2): what gives is the composed copy, never `own`.
 */
export function settledQueueFields(
  composed: string,
  own: string,
  /** What the document holds besides (its lead, a wait's text): counted in the bound. */
  besides = 0,
  /** The composition is whole (`composeQueueTextFull`). */
  complete = true,
): { text: string; liveTailText: string | undefined; queueTextCut: true | undefined } {
  if (composed === own) return { text: own, liveTailText: undefined, queueTextCut: complete ? undefined : true };
  const room = Math.max(0, MAX_SETTLED_TEXTS_BYTES - utf8Bytes(own) - besides);
  const fits = utf8Bytes(composed) <= room;
  // `queueTextCut`: the stored copy is not the whole answer — a reader of `text` alone (an
  // export, a fork) composes it again (`wholeQueueText`).
  return { text: fits ? composed : cutToBytes(composed, room), liveTailText: own, queueTextCut: fits && complete ? undefined : true };
}

/**
 * A SETTLED queue bubble's stored text, materialized: its own text kept apart
 * (`liveTailText`), `text` the composition the reader sees — so an export, a fork, a search
 * or a rehydration carries the rows too. `own`: its own text when it just changed (else
 * the one kept). Nothing for any other bubble.
 */
export async function materializeQueueText(
  ctx: MutationCtx,
  messageId: Id<"messages">,
  own?: string,
  budget?: RowsReadBudget,
  /** A new wait and mark written WITH the stored text, in ONE patch: Convex bounds every
   *  write of a document, an intermediate one included (codex 0.106.0 pass 9). */
  next?: { holds: Holds; mark?: number },
  /** The bubble as the caller just read it (unchanged since): not read again. */
  read?: Doc<"messages">,
  /** The run's rows already read by this mutation (`RunRowsCache`). */
  cache?: RunRowsCache,
): Promise<void> {
  const m = read ?? (await ctx.db.get(messageId));
  if (m === null || m.liveTail !== true || m.rowLayout !== undefined || m.status === "streaming") return;
  // The mutation's reads are spent: the stored copy waits for the next row, or the projection
  // that composes the bubble (what the reader is shown never comes from it).
  if (budgetSpent(budget) && next === undefined) return;
  const tail = own ?? m.liveTailText ?? m.text;
  const mark = next?.mark !== undefined ? Math.max(m.liveRowsSeq ?? 0, next.mark) : m.liveRowsSeq;
  const pending = next !== undefined ? next.holds.pending : m.pendingTail;
  const besides = utf8Bytes(queueLeadOf(m)) + utf8Bytes(pending ?? "");
  const composed = await composeQueueTextFull(ctx, { ...m, liveRowsSeq: mark }, tail, budget, undefined, cache);
  // Cut short by this mutation's budget: the copy stored stays as it is — a later row, a
  // continuation or the projection composes it whole (codex 0.106.0 pass 28).
  if (next === undefined && !composed.complete && budgetSpent(budget)) return;
  const fields = settledQueueFields(composed.text, tail, besides, composed.complete);
  if (next === undefined && fields.text === m.text && m.liveTailText === fields.liveTailText && m.queueTextCut === fields.queueTextCut) return;
  await ctx.db.patch(messageId, {
    ...fields,
    ...(next !== undefined ? { ...messageHoldPatch(next.holds), ...(mark !== undefined ? { liveRowsSeq: mark } : {}) } : {}),
  });
}

/** The queue bubbles that show the rows of `runId` in its session, newest segment first:
 *  its own, and those a late link opened under the client run. */
async function queueBubblesOfRun(
  ctx: MutationCtx,
  chatId: Id<"chats">,
  runId: string,
  sessionKey: string,
  /** Every message read here is counted (whole documents: codex 0.106.0 pass 18). */
  docs: RowsReadBudget,
): Promise<Array<Doc<"messages">>> {
  const charge = (m: Doc<"messages">) => {
    docs.bytes += messageReadBytes(m);
  };
  const own = await ctx.db
    .query("messages")
    .withIndex("by_chat_run", (q) => q.eq("chatId", chatId).eq("runId", runId))
    .order("desc")
    .take(RUN_BUBBLES_READ);
  own.forEach(charge);
  const out = own.filter((m) => m.role === "assistant" && (m.transcriptRunId === undefined || m.transcriptRunId === runId));
  const client = await linkedClientRunOf(ctx, chatId, runId, { sessionKey }, charge);
  if (client !== null) {
    const linked = await ctx.db
      .query("messages")
      .withIndex("by_chat_run", (q) => q.eq("chatId", chatId).eq("runId", client))
      .order("desc")
      .take(RUN_BUBBLES_READ);
    linked.forEach(charge);
    out.push(...linked.filter((m) => m.role === "assistant" && m.transcriptRunId === runId));
  }
  return out
    .filter((m) => m.liveTail === true && m.rowLayout === undefined && (m.turnSessionKey === undefined || m.turnSessionKey === sessionKey));
}

/**
 * E4 — rows stored by this apply (transcriptProjection.ts `upsertRows`): the queue bubbles of
 * their runs show their wait once its rows are all stored; a settled one is materialized
 * again (a row of its segment may have arrived). Returns the index reads it made, for the
 * caller's budget.
 */
export async function pairStoredRows(
  ctx: MutationCtx,
  chatId: Id<"chats">,
  stored: ReadonlyArray<{ rowId: Id<"transcriptRows">; seq: number; runId: string; text?: string }>,
): Promise<{ reads: number; rest: QueueRun[] }> {
  let reads = 0;
  const runs = new Map<string, { runId: string; sessionKey: string }>();
  for (const s of stored) {
    reads++;
    const d = await ctx.db.get(s.rowId);
    if (d === null || d.messageId !== undefined) continue;
    runs.set(`${d.sessionKey}\u0000${s.runId}`, { runId: s.runId, sessionKey: d.sessionKey });
  }
  const done = await pairQueueRuns(ctx, chatId, [...runs.values()], true);
  return { reads: reads + done.reads, rest: done.rest };
}

/** A run whose queue bubbles a stored row may complete: its name and its session. */
export type QueueRun = { runId: string; sessionKey: string };

/** What the messages read for the pairing of one mutation may weigh (whole documents, beside
 *  the rows' texts, MUTATION_ROWS_READ_BYTES), within one transaction's 16 MiB. */
const PAIR_MESSAGES_READ_BYTES = 4 * 1024 * 1024;
/** …and its share of an apply's transaction, for the rows' texts and the messages alike. */
const SHARED_PAIR_READ_BYTES = 1536 * 1024;
/** …and its share of an apply's index reads (the projection reads in the same transaction). */
const SHARED_PAIR_QUERIES = 600;
/** …and of the documents it scans. */
const SHARED_PAIR_SCANNED = 5_000;

/** What reading a document costs, as Convex counts it: the WHOLE document — a row layout or a
 *  live row weighs as much as a text (codex 0.106.0 pass 19). */
function documentReadBytes(d: object): number {
  return utf8Bytes(JSON.stringify(d)) + 256;
}
const messageReadBytes = (m: Doc<"messages">): number => documentReadBytes(m);

/**
 * The queue bubbles of `runs` show what their stored rows complete (E4) — as many runs as one
 * transaction's reads allow, the first always; the REST is handed back, for a continuation
 * (transcriptProjection.ts `pairQueueRunsLater`): a batch of many runs read whole messages
 * the rows' budget never counted (codex 0.106.0 pass 18).
 */
export async function pairQueueRuns(
  ctx: MutationCtx,
  chatId: Id<"chats">,
  runs: ReadonlyArray<QueueRun>,
  /** Inside an apply, which reads the transcript in the same transaction: a share of the
   *  bounds, the rest of the runs to a continuation of their own (codex 0.106.0 pass 23). */
  shared = false,
): Promise<{ reads: number; rest: QueueRun[] }> {
  let reads = 0;
  const budget: RowsReadBudget = shared
    ? { bytes: 0, limit: SHARED_PAIR_READ_BYTES, queries: 0, queryLimit: SHARED_PAIR_QUERIES, scanned: 0, scanLimit: SHARED_PAIR_SCANNED }
    : newRowsReadBudget();
  const docs: RowsReadBudget = { bytes: 0, limit: shared ? SHARED_PAIR_READ_BYTES : PAIR_MESSAGES_READ_BYTES };
  for (let i = 0; i < runs.length; i++) {
    if (i > 0 && (docs.bytes >= docs.limit || budgetSpent(budget))) return { reads: reads + (budget.queries ?? 0), rest: runs.slice(i) };
    const { runId, sessionKey } = runs[i]!;
    reads += 3;
    for (const m of await queueBubblesOfRun(ctx, chatId, runId, sessionKey, docs)) {
      reads += 4 + MAX_ROWS_NEEDED;
      // Each bubble read ONCE (codex 0.106.0 pass 17): a release that moved composed it too.
      if (!(await releaseHolds(ctx, m._id, budget, m, docs))) await materializeQueueText(ctx, m._id, undefined, budget, undefined, m);
    }
    // The reads ran out on this run: its work may be unfinished — done again by a continuation,
    // whose budget is whole (codex 0.106.0 pass 25). A run that spends a whole budget alone is
    // left to the projection that settles it (no continuation loops on it).
    if (budgetSpent(budget) || docs.bytes >= docs.limit) {
      const redo = shared || i > 0 ? runs.slice(i) : runs.slice(i + 1);
      return { reads: reads + (budget.queries ?? 0), rest: redo };
    }
  }
  return { reads: reads + (budget.queries ?? 0), rest: [] };
}
