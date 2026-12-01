// THE DISPLAY GROUPS OF A PROJECTED CONVERSATION (transcript redesign, phase 5 — design
// §14). `regroup` recomputes the cache `messages.displayGroupId` of a conversation's most
// recent bubbles from identities only (convex/lib/delegationChain.ts holds the rules), and
// anchors the sub-agents a launch row names to the bubble of the run that launched them.
// Idempotent: running it twice, or after any order of arrival of the facts, gives the same
// groups.
//
// `on` only, checked when it RUNS (a task planned before a rollback to `shadow` writes
// nothing). It never reads a row text.
//
// SCOPED (codex phase 5 pass 1 #1): a launch fact is a proof only inside the instance and
// the session whose bridge read it. It never moves a sub-agent row another instance wrote,
// nor one whose child run is not the one the fact names; it never groups bubbles of two
// instances.
//
// BOUNDED (pass 1 #2, #5): ONE read meter for the whole call — anchoring, fact loading and
// the window share it. Anchoring stops before the meter reaches ANCHOR_STOP_BYTES and hands
// the remaining ids to an id-only continuation; grouping starts only under GROUP_START_BYTES
// and its window stops at REGROUP_READ_BYTES. Every list read as a proof is read with one
// element MORE than it may hold: a fuller list is never a proof.

import { v } from "convex/values";
import { internal } from "./_generated/api";
import type { Doc, Id } from "./_generated/dataModel";
import { internalMutation, type MutationCtx } from "./_generated/server";
import {
  ChainResolver,
  deliveryParentRef,
  groupMessages,
  MAX_CHAIN_DEPTH,
  type ChainFacts,
  type GroupUnit,
  type LaunchFact,
  type RecoveryFact,
  type TaskStart,
} from "./lib/delegationChain";
import { docBytes } from "./lib/bubbleProjectionStore";
import { projectionModeOfChat } from "./lib/followUp";
import { compareOrder, effectiveOrder } from "./lib/messageOrder";
import { bubbleInScope, type BubbleScope } from "./lib/projectedRuns";
import { rowSegment, steerSeqsOf, transcriptStoredText, type ReadMeter } from "./lib/transcriptProjection";

/** Most recent messages a regroup considers. A chain is recent by nature; an older bubble
 *  keeps its cached group. */
export const REGROUP_WINDOW = 24;
/** Bytes the whole call may read before the recent read stops (a message can carry
 *  ~800 KiB of text; Convex reads at most 16 MiB per transaction — PATCH_STOP_BYTES gives
 *  the whole chain of bounds). */
export const REGROUP_READ_BYTES = 6 * 1024 * 1024;
/** Bytes the read of the display span past the recent messages may add to the meter (the
 *  fact walk keeps its room under FACT_READ_BYTES). */
export const SPAN_READ_BYTES = 1024 * 1024;
/** Messages a regroup reads past the recent ones; a span cut there goes on in a
 *  continuation. With the recent ones and the predecessor, at most 2 × REGROUP_WINDOW + 1
 *  units: the fact walk's probes stay under REGROUP_FACT_PROBES for MAX_CHAIN_DEPTH levels. */
export const SPAN_READ = REGROUP_WINDOW;
/** The writes of a regroup stop before the meter passes this: a write reads its document
 *  again, and Convex reads at most 16 MiB per transaction. The chain of bounds, D a
 *  document (1 MiB at most): the recent read stops past REGROUP_READ_BYTES (≤ 6 MiB + D);
 *  the predecessor reads at most 3 D (≤ 10); the span, its two index heads and its first
 *  message whatever the meter says, then stops past REGROUP_READ_BYTES + SPAN_READ_BYTES
 *  (≤ 13); the fact walk reads nothing past FACT_READ_BYTES but one document (≤ 13); the
 *  first write, made whatever the meter says so that every pass moves forward, reads one
 *  (≤ 14); the others stop here (≤ 15 MiB). From a meter under GROUP_START_BYTES, where
 *  grouping starts; the anchoring phase before it is bounded by ANCHOR_STOP_BYTES per
 *  anchor started, its own worst case (one anchor and its writes) aside. */
export const PATCH_STOP_BYTES = 15 * 1024 * 1024;
/** Anchoring stops before this many bytes were read (one anchor reads at most ~6.5 MiB:
 *  eight bubble documents), and hands the rest on. */
export const ANCHOR_STOP_BYTES = 4 * 1024 * 1024;
/** Grouping runs in the same call only under this; otherwise in a continuation. */
export const GROUP_START_BYTES = 4 * 1024 * 1024;
/** Fact loading reads as unknown past this (each fact is a few hundred bytes; a task row
 *  may carry a child's answer). */
export const FACT_READ_BYTES = 12 * 1024 * 1024;
/** Index probes the fact walk may take (the rest of the walk reads as unknown: no chain). */
export const REGROUP_FACT_PROBES = 400;
/** Sub-agents anchored per call; the rest in a continuation. */
export const REGROUP_ANCHORS = 32;
/** How many times a launch waits for its launching run's bubble before it gives up. */
export const MAX_ANCHOR_TRIES = 16;
/** Facts read per child run (and rows per child key): one more makes the list unprovable. */
export const LAUNCHES_PER_CHILD = 4;

type Meter = ReadMeter;
const metered = <T>(meter: Meter, doc: T): T => {
  meter.bytes += docBytes(doc);
  return doc;
};
/** A write reads its document again (Convex charges it): charged before it is made (codex
 *  0.106.1 pass 5: the anchoring writes went uncounted). */
async function patchMetered<T extends "subAgents" | "transcriptSpawns" | "messages">(
  ctx: MutationCtx,
  meter: Meter,
  doc: Doc<T>,
  fields: Partial<Doc<T>>,
): Promise<void> {
  metered(meter, doc);
  await ctx.db.patch(doc._id as Id<T>, fields as never);
}

type Message = Doc<"messages">;

/** The UNPLACED messages displayed after `start` (compareOrder): `by_chat_order_time` with
 *  no `orderTime`, by creation — their display order. `below`: the read stops there (the
 *  caller holds every unplaced message created from it on, `start` among them when it is
 *  one). */
async function* unplacedAfter(
  ctx: MutationCtx,
  chatId: Id<"chats">,
  start: Message,
  below?: number,
): AsyncGenerator<Message> {
  for await (const m of ctx.db
    .query("messages")
    .withIndex("by_chat_order_time", (q) => {
      const from = q.eq("chatId", chatId).eq("orderTime", undefined).gte("_creationTime", effectiveOrder(start));
      return below === undefined ? from : from.lt("_creationTime", below);
    })) {
    if (compareOrder(m, start) > 0) yield m;
  }
}

/** The PLACED messages displayed after `start` (`start` itself too if `inclusive`):
 *  `by_chat_order_time` by `orderTime`, then creation — their display order. */
async function* placedFrom(
  ctx: MutationCtx,
  chatId: Id<"chats">,
  start: Message,
  inclusive: boolean,
): AsyncGenerator<Message> {
  const at = effectiveOrder(start);
  // The messages placed at the same instant as `start`, displayed after it by creation
  // (queued follow-ups share QUEUED_ORDER_SENTINEL), then every later placement.
  for await (const m of ctx.db
    .query("messages")
    .withIndex("by_chat_order_time", (q) =>
      inclusive
        ? q.eq("chatId", chatId).eq("orderTime", at).gte("_creationTime", start._creationTime)
        : q.eq("chatId", chatId).eq("orderTime", at).gt("_creationTime", start._creationTime),
    )) {
    yield m;
  }
  for await (const m of ctx.db
    .query("messages")
    .withIndex("by_chat_order_time", (q) => q.eq("chatId", chatId).gt("orderTime", at))) {
    yield m;
  }
}

/** The message displayed right before `start`, or null (it is the first). The display
 *  predecessor of the span's first message: its cached group is the one the span continues. */
async function predecessorOf(ctx: MutationCtx, chatId: Id<"chats">, start: Message, meter: Meter): Promise<Message | null> {
  const at = effectiveOrder(start);
  const tie = await ctx.db
    .query("messages")
    .withIndex("by_chat_order_time", (q) =>
      q.eq("chatId", chatId).eq("orderTime", at).lt("_creationTime", start._creationTime),
    )
    .order("desc")
    .first();
  // A range below a number also holds the documents with no `orderTime` (they sort first):
  // bounded below, it holds placed ones only.
  const probe =
    tie ??
    (await ctx.db
      .query("messages")
      .withIndex("by_chat_order_time", (q) =>
        q.eq("chatId", chatId).gte("orderTime", -Number.MAX_VALUE).lt("orderTime", at),
      )
      .order("desc")
      .first());
  if (probe !== null) metered(meter, probe);
  const placed = probe !== null && probe.orderTime !== undefined ? probe : null;
  // Unplaced: created before `start`'s instant — or AT it, by a message `start` (placed
  // there) was created after.
  const unplaced = (
    await ctx.db
      .query("messages")
      .withIndex("by_chat_order_time", (q) => {
        const half = q.eq("chatId", chatId).eq("orderTime", undefined);
        return start.orderTime === undefined ? half.lt("_creationTime", at) : half.lte("_creationTime", at);
      })
      .order("desc")
      .take(start.orderTime === undefined ? 1 : 2)
  )
    .map((m) => metered(meter, m))
    .find((m) => compareOrder(m, start) < 0);
  if (placed === null) return unplaced ?? null;
  if (unplaced === undefined) return placed;
  return compareOrder(placed, unplaced) > 0 ? placed : unplaced;
}

/** The messages displayed from `start` on, merged from both halves, as long as the read
 *  stays under SPAN_READ messages not in `known` and the meter under its budget. `known`:
 *  messages already read, standing in for their documents when met again; with
 *  `knownFrom`, they are EVERY unplaced message created from it on (the unplaced half stops
 *  there, and they come from memory). `cut`: the span stops before the end of the display —
 *  what it holds is still contiguous (both halves are read in display order, and the merge
 *  stops at the first message it may not read). */
async function spanFrom(
  ctx: MutationCtx,
  chatId: Id<"chats">,
  meter: Meter,
  start: Message,
  inclusive: boolean,
  known: readonly Message[] = [],
  knownFrom?: number,
): Promise<{ span: Message[]; cut: boolean }> {
  const knownById = new Map(known.map((m) => [m._id as string, m]));
  const after = (m: Message) => {
    const c = compareOrder(m, start);
    return c > 0 || (inclusive && c === 0);
  };
  // From memory: what the unplaced half does not return — the known unplaced ones from
  // `knownFrom` on, and `start` itself when it is unplaced and in the span.
  const memory = (
    knownFrom !== undefined
      ? known.filter((m) => m.orderTime === undefined && m._creationTime >= knownFrom)
      : inclusive && start.orderTime === undefined
        ? [start]
        : []
  )
    .filter(after)
    .sort(compareOrder);
  async function* fromMemory(): AsyncGenerator<Message> {
    yield* memory;
  }
  const streams = [unplacedAfter(ctx, chatId, start, knownFrom), placedFrom(ctx, chatId, start, inclusive), fromMemory()];
  const FROM_MEMORY = 2;
  // Every document an index read returns is charged when it is read, chosen or not.
  const pull = async (i: number): Promise<Message | null> => {
    const next = await streams[i]!.next();
    if (next.done === true) return null;
    return i === FROM_MEMORY ? next.value : metered(meter, next.value);
  };
  const heads: Array<Message | null> = [];
  for (let i = 0; i < streams.length; i++) heads.push(await pull(i));
  const span: Message[] = [];
  let read = 0;
  for (;;) {
    let pick = -1;
    for (let i = 0; i < heads.length; i++) {
      const h = heads[i];
      if (h != null && (pick < 0 || compareOrder(h, heads[pick]!) < 0)) pick = i;
    }
    if (pick < 0) return { span, cut: false };
    const head = heads[pick]!;
    const held = knownById.get(head._id);
    // Whatever an index read returns costs its bytes, a known message read again (a recent
    // placed one, met in the placed half) as much as a new one: the span stops at the
    // budget either way (codex 0.106.1 pass 2: recent placed bubbles of 800 KiB took the
    // transaction past 16 MiB). Never before its first message: every pass moves forward,
    // even one whose span has no predecessor to continue from.
    if (pick !== FROM_MEMORY && span.length > 0 && meter.bytes >= REGROUP_READ_BYTES + SPAN_READ_BYTES) {
      return { span, cut: true };
    }
    if (held === undefined && pick !== FROM_MEMORY) {
      if (read >= SPAN_READ) return { span, cut: true };
      read++;
      span.push(head);
    } else {
      // A known message stands for itself.
      span.push(held ?? head);
    }
    heads[pick] = await pull(pick);
  }
}

/** Where a regroup starts. `recent` (the default): the REGROUP_WINDOW most recent messages
 *  by creation — those created before `before` only, `quota` of them, when an earlier
 *  regroup read the newer ones but could not read them all. `after`: the continuation of a
 *  span cut at `at` (the display position of its last unit). */
export type RegroupFrom =
  | { kind: "recent"; before?: number; quota?: number }
  | { kind: "after"; id: Id<"messages">; at: { orderTime: number; created: number } };

type Window = {
  window: Message[];
  /** The span stops before the end of the display: it goes on from its last unit. */
  cut: boolean;
  /** The first unit is a predecessor whose cached group the span continues; false when the
   *  span starts at the conversation's first message. */
  anchored: boolean;
  /** The recent read stopped on bytes before its quota: the older ones are left to read. */
  olderRecent?: { before: number; quota: number };
};

/** The window, oldest first in DISPLAY order (the order listByChat shows): a CONTIGUOUS
 *  span of the display whose first unit's cached group is the one the rest continues.
 *
 *  A regroup follows the writes: the messages written since the last one are among the
 *  most recent by creation. A message moves once written only when the outbox drain
 *  dispatches it to the end of the display (lib/outboxQueue.ts): from
 *  QUEUED_ORDER_SENTINEL, after every bubble, or — a send re-queued once displayed
 *  (bridge.requeueForCall) — from inside the display, and the drain then plans a regroup
 *  from the place it leaves (codex 0.106.1 pass 5). Displayed in order of placement
 *  (`orderTime`, else creation), they may stand anywhere — a bubble born late from the transcript rows is placed early,
 *  a follow-up dispatched late is placed at the end. The span starts at the one displayed
 *  first and runs to the end of the display, every message in between read, whenever
 *  created; its first unit is the message displayed right before it, whose cache nothing
 *  written since can have changed (bench 2026-11-25: a late bubble standing first cut one
 *  chain in two at the 46th message; codex 0.106.1 pass 1: a span starting at a creation
 *  time left the late bubbles out). Bounded: a span cut by SPAN_READ or the meter is
 *  `cut`, and the regroup goes on from its last unit in a continuation; a recent read cut
 *  by bytes leaves its older part to another regroup (`olderRecent`). */
async function windowOf(ctx: MutationCtx, chatId: Id<"chats">, meter: Meter, from: RegroupFrom): Promise<Window> {
  if (from.kind === "after") {
    const doc = await ctx.db.get(from.id);
    if (doc !== null) metered(meter, doc);
    const at = from.at;
    // The position, not the message: one moved since (a follow-up dispatched) or deleted
    // leaves the cursor where the span stopped.
    const stayed = doc !== null && doc.chatId === chatId && effectiveOrder(doc) === at.orderTime && doc._creationTime === at.created;
    const position = stayed
      ? doc
      : ({ _id: from.id, chatId, orderTime: at.orderTime, _creationTime: at.created } as unknown as Message);
    const first = stayed ? doc : await predecessorOf(ctx, chatId, position, meter);
    const { span, cut } = await spanFrom(ctx, chatId, meter, first ?? position, false);
    return { window: first === null ? span : [first, ...span], cut, anchored: first !== null };
  }
  const quota = from.quota ?? REGROUP_WINDOW;
  const recent: Message[] = [];
  let exhausted = true;
  let byBytes = false;
  for await (const m of ctx.db
    .query("messages")
    .withIndex("by_chat", (q) =>
      from.before === undefined ? q.eq("chatId", chatId) : q.eq("chatId", chatId).lt("_creationTime", from.before),
    )
    .order("desc")) {
    recent.push(metered(meter, m));
    if (recent.length >= quota || meter.bytes >= REGROUP_READ_BYTES) {
      exhausted = false;
      byBytes = recent.length < quota;
      break;
    }
  }
  if (recent.length === 0) return { window: [], cut: false, anchored: false };
  const older = byBytes ? { before: recent[recent.length - 1]!._creationTime, quota: quota - recent.length } : undefined;
  // The whole conversation was read: every message is in the span.
  if (exhausted && from.before === undefined) {
    return { window: recent.sort(compareOrder), cut: false, anchored: false };
  }
  const first = recent.reduce((a, b) => (compareOrder(b, a) < 0 ? b : a));
  const before = await predecessorOf(ctx, chatId, first, meter);
  // Read from the newest: `recent` holds every unplaced message created from its oldest
  // on. Read from `before`: only those of its own range.
  const { span, cut } =
    from.before === undefined
      ? await spanFrom(ctx, chatId, meter, first, true, recent, recent[recent.length - 1]!._creationTime)
      : await spanFrom(ctx, chatId, meter, first, true, recent);
  return {
    window: before === null ? span : [before, ...span],
    cut,
    anchored: before !== null,
    ...(older !== undefined ? { olderRecent: older } : {}),
  };
}

/** Up to `n` documents of `q`, each charged as it is read; null when the fact budget ran
 *  out before the list was whole (a partial list is never a proof). Past FACT_READ_BYTES at
 *  most one document is read (codex 0.106.1 pass 4: five task rows of 800 KiB read at once
 *  took the call past 16 MiB). */
async function probe<T>(q: AsyncIterable<T>, n: number, meter: Meter): Promise<T[] | null> {
  const out: T[] = [];
  const it = q[Symbol.asyncIterator]();
  while (out.length < n) {
    if (meter.bytes >= FACT_READ_BYTES) return null;
    const next = await it.next();
    if (next.done === true) return out;
    out.push(metered(meter, next.value));
  }
  return out;
}

/** Every fact the rules may ask about the runs of `runs`, walked up to MAX_CHAIN_DEPTH
 *  levels of launchers; a run whose walk ran out of probes or bytes is `unknown`, a child
 *  with more facts than read is `overflow` (no chain either way). */
async function loadFacts(
  ctx: MutationCtx,
  chatId: Id<"chats">,
  runs: readonly string[],
  meter: Meter,
): Promise<ChainFacts> {
  const launchesOfChild = new Map<string, LaunchFact[]>();
  const taskStarts = new Map<string, TaskStart[]>();
  const recoveries = new Map<string, RecoveryFact[]>();
  const unknown = new Set<string>();
  const overflow = new Set<string>();
  let probes = 0;
  const seen = new Set<string>();
  const out = () => probes >= REGROUP_FACT_PROBES || meter.bytes >= FACT_READ_BYTES;
  let level = [...new Set(runs)];
  for (let depth = 0; depth <= MAX_CHAIN_DEPTH && level.length > 0; depth++) {
    const next: string[] = [];
    for (const runId of level) {
      if (seen.has(runId)) continue;
      seen.add(runId);
      const ref = deliveryParentRef(runId);
      if (ref === null) {
        // Not a delivery: the gateway's restart recovery of another run, if its entry —
        // the `user` row of this very run (`sendId`) — says so. One bounded probe.
        if (out()) {
          unknown.add(runId);
          continue;
        }
        probes++;
        const entries = await probe(
          ctx.db.query("transcriptRows").withIndex("by_chat_send", (q) => q.eq("chatId", chatId).eq("sendId", runId)),
          LAUNCHES_PER_CHILD + 1,
          meter,
        );
        if (entries === null || entries.length > LAUNCHES_PER_CHILD) {
          unknown.add(runId);
          continue;
        }
        const facts = entries.flatMap((r) =>
          r.recoversRunId !== undefined
            ? [{ resumedRunId: r.recoversRunId, sessionKey: r.sessionKey, instanceName: r.instanceName }]
            : [],
        );
        if (facts.length === 0) continue;
        recoveries.set(runId, facts);
        next.push(...facts.map((f) => f.resumedRunId));
        continue;
      }
      if (ref.kind === "task") {
        if (!taskStarts.has(ref.taskId) && !overflow.has(ref.taskId)) {
          if (out()) {
            unknown.add(runId);
            continue;
          }
          probes++;
          const rows = await probe(
            ctx.db.query("subAgents").withIndex("by_child", (q) => q.eq("childSessionKey", `task:${ref.taskId}`)),
            LAUNCHES_PER_CHILD + 1,
            meter,
          );
          if (rows === null) {
            unknown.add(runId);
            continue;
          }
          if (rows.length > LAUNCHES_PER_CHILD) {
            overflow.add(ref.taskId);
            continue;
          }
          const starts = rows.flatMap((r) =>
            r.chatId === chatId && r.startRunId !== undefined
              ? [{ startRunId: r.startRunId, ...(r.instanceName !== undefined ? { instanceName: r.instanceName } : {}) }]
              : [],
          );
          taskStarts.set(ref.taskId, starts);
        }
        next.push(...(taskStarts.get(ref.taskId) ?? []).map((s) => s.startRunId));
        continue;
      }
      const children = ref.kind === "announce" ? [ref.childRunId] : ref.childRunIds;
      for (const child of children) {
        if (overflow.has(child)) continue;
        if (!launchesOfChild.has(child)) {
          if (out()) {
            unknown.add(runId);
            break;
          }
          probes++;
          const facts = await probe(
            ctx.db.query("transcriptSpawns").withIndex("by_chat_child_run", (q) => q.eq("chatId", chatId).eq("childRunId", child)),
            LAUNCHES_PER_CHILD + 1,
            meter,
          );
          if (facts === null) {
            unknown.add(runId);
            break;
          }
          if (facts.length > LAUNCHES_PER_CHILD) {
            overflow.add(child);
            continue;
          }
          launchesOfChild.set(
            child,
            facts.map((f) => ({
              parentRunId: f.parentRunId,
              childSessionKey: f.childSessionKey,
              sessionKey: f.sessionKey,
              instanceName: f.instanceName,
            })),
          );
        }
        next.push(...launchesOfChild.get(child)!.map((f) => f.parentRunId));
      }
    }
    level = next;
  }
  // Runs still to walk past the depth are left unread: the rules stop at the same depth.
  return { launchesOfChild, taskStarts, recoveries, unknown, overflow };
}

/** Recompute the display groups of the chat's most recent bubbles; returns how many
 *  messages changed. What it could not do within one transaction goes on in continuations:
 *  a span cut by its bounds, or whose writes would pass PATCH_STOP_BYTES, from its last
 *  settled unit; recent messages left unread by bytes, from where the read stopped. */
export async function regroupChat(
  ctx: MutationCtx,
  chatId: Id<"chats">,
  meter: Meter = { bytes: 0 },
  from: RegroupFrom = { kind: "recent" },
): Promise<number> {
  const { window, cut, anchored, olderRecent } = await windowOf(ctx, chatId, meter, from);
  const runs = window.flatMap((m) => (m.role === "assistant" && m.runId !== undefined ? [m.runId] : []));
  const facts = await loadFacts(ctx, chatId, runs, meter);
  const units: GroupUnit[] = window.map((m) => ({
    id: m._id,
    role: m.role,
    ...(m.role === "assistant" && m.runId !== undefined ? { runId: m.runId } : {}),
    ...(m.role === "assistant" && m.turnSessionKey !== undefined ? { sessionKey: m.turnSessionKey } : {}),
    ...(m.role === "assistant" && m.boundInstance !== undefined ? { instanceName: m.boundInstance } : {}),
    ...(m.displayGroupId !== undefined ? { current: m.displayGroupId } : {}),
  }));
  const resolver = new ChainResolver(facts);
  const changes = groupMessages(units, (runId, scope) => resolver.root(runId, scope), anchored);
  // In display order: a write reads its document again (Convex charges it), so the writes
  // stop at PATCH_STOP_BYTES — after the first, every pass moves forward — and the span
  // goes on from the last unit whose cache is now right (codex 0.106.1 pass 3).
  let settled = window.length - 1;
  let written = 0;
  for (let i = 0; i < window.length; i++) {
    const m = window[i]!;
    if (!changes.has(m._id)) continue;
    if (written > 0 && meter.bytes + docBytes(m) > PATCH_STOP_BYTES) {
      settled = i - 1;
      break;
    }
    await patchMetered(ctx, meter, m, { displayGroupId: changes.get(m._id) });
    written++;
  }
  const last = window[settled];
  if ((cut || settled < window.length - 1) && last !== undefined) {
    await ctx.scheduler.runAfter(0, internal.displayGroups.regroup, {
      chatId,
      groupOnly: true,
      after: last._id,
      afterAt: { orderTime: effectiveOrder(last), created: last._creationTime },
    });
  }
  if (olderRecent !== undefined) {
    await ctx.scheduler.runAfter(0, internal.displayGroups.regroup, {
      chatId,
      groupOnly: true,
      recentBefore: olderRecent.before,
      recentQuota: olderRecent.quota,
    });
  }
  return written;
}

/** `liveBubbleFor` (lib/projectedRuns.ts), every document it reads charged to the meter. */
async function bubbleOfSegment(
  ctx: MutationCtx,
  chatId: Id<"chats">,
  runId: string,
  segment: number,
  scope: BubbleScope,
  meter: Meter,
): Promise<Id<"messages"> | null> {
  if (segment === 0) {
    const recorded = (
      await ctx.db
        .query("runBubbles")
        .withIndex("by_chat_run", (q) => q.eq("chatId", chatId).eq("runId", runId))
        .take(4)
    ).map((r) => metered(meter, r));
    for (const r of recorded) {
      const m = metered(meter, await ctx.db.get(r.messageId));
      if (m !== null && m.chatId === chatId && bubbleInScope(m, scope)) return r.messageId;
    }
  }
  const own = (
    await ctx.db
      .query("messages")
      .withIndex("by_chat_run_segment", (q) =>
        q.eq("chatId", chatId).eq("runId", runId).eq("runSegment", segment === 0 ? undefined : segment),
      )
      .take(4)
  ).map((m) => metered(meter, m));
  return own.find((m) => m.role === "assistant" && bubbleInScope(m, scope))?._id ?? null;
}

/** What a launch fact proves for its own scope: the bubble of the segment of the launching
 *  run that holds the launch row ("pending" when that run has no bubble yet), or nothing —
 *  another launcher of the same child in the scope, more facts than read, cuts not all
 *  readable. */
async function launchBubble(
  ctx: MutationCtx,
  fact: Doc<"transcriptSpawns">,
  meter: Meter,
): Promise<Id<"messages"> | "pending" | null> {
  const all = (
    await ctx.db
      .query("transcriptSpawns")
      .withIndex("by_chat_child_run", (q) => q.eq("chatId", fact.chatId).eq("childRunId", fact.childRunId))
      .take(LAUNCHES_PER_CHILD + 1)
  ).map((f) => metered(meter, f));
  if (all.length > LAUNCHES_PER_CHILD) return null;
  const parents = new Set(
    all
      .filter(
        (f) =>
          f.instanceName === fact.instanceName &&
          f.sessionKey === fact.sessionKey &&
          f.childSessionKey === fact.childSessionKey,
      )
      .map((f) => f.parentRunId),
  );
  if (parents.size !== 1 || !parents.has(fact.parentRunId)) return null;
  const cuts = await steerSeqsOf(ctx, fact.chatId, fact.sessionKey, fact.parentRunId, meter);
  // Cuts not all readable: the segment is unknown — no anchor rather than a wrong one.
  if (!cuts.complete) return null;
  const bubble = await bubbleOfSegment(
    ctx,
    fact.chatId,
    fact.parentRunId,
    rowSegment(fact.seq, cuts.seqs),
    { instanceName: fact.instanceName, sessionKey: fact.sessionKey },
    meter,
  );
  return bubble ?? "pending";
}

/** The sub-agent rows a launch fact may anchor: same chat, written by the SAME instance,
 *  for the SAME child run. Null when more rows share the child key than are read. */
async function rowsOfFact(
  ctx: MutationCtx,
  fact: Doc<"transcriptSpawns">,
  meter: Meter,
): Promise<Doc<"subAgents">[] | null> {
  const rows = (
    await ctx.db
      .query("subAgents")
      .withIndex("by_child", (q) => q.eq("childSessionKey", fact.childSessionKey))
      .take(LAUNCHES_PER_CHILD + 1)
  ).map((r) => metered(meter, r));
  if (rows.length > LAUNCHES_PER_CHILD) return null;
  // A row of this chat not yet correlated (its run id or its instance still unknown) may
  // be this child: it is marked so its next observation — the one that brings them —
  // resolves it (codex phase 5 pass 2 #2). Never anchored from here without both.
  for (const r of rows) {
    if (
      r.chatId === fact.chatId &&
      (r.childRunId === undefined || r.instanceName === undefined) &&
      (r.childRunId === undefined || r.childRunId === fact.childRunId) &&
      (r.instanceName === undefined || r.instanceName === fact.instanceName) &&
      r.kind !== "task" &&
      r.anchorPending !== true
    ) {
      await patchMetered(ctx, meter, r, { anchorPending: true });
    }
  }
  return rows.filter(
    (r) => r.chatId === fact.chatId && r.instanceName === fact.instanceName && r.childRunId === fact.childRunId,
  );
}

/** Anchor the sub-agent a launch row names. Authoritative over the bridge's anchor (a
 *  launch row is an identity, the bridge's fallback anchor a position) — inside its scope
 *  only. Returns whether the launch still waits for its run's bubble. */
async function anchorFromFact(
  ctx: MutationCtx,
  fact: Doc<"transcriptSpawns">,
  meter: Meter,
): Promise<"pending" | "done"> {
  const rows = await rowsOfFact(ctx, fact, meter);
  // No row (yet): its first observation takes the anchor (`transcriptAnchorOf`).
  if (rows === null || rows.length === 0) return "done";
  const bubble = await launchBubble(ctx, fact, meter);
  if (bubble === null) return "done";
  for (const row of rows) {
    if (bubble === "pending") {
      if (row.anchorPending !== true) await patchMetered(ctx, meter, row, { anchorPending: true });
      continue;
    }
    if (row.parentMessageId === bubble && row.anchorExact === true && row.anchorPending === undefined) continue;
    await patchMetered(ctx, meter, row, { parentMessageId: bubble, anchorExact: true, anchorPending: undefined });
  }
  return bubble === "pending" ? "pending" : "done";
}

/** Record the outcome of an anchoring attempt on the fact (bounded retries). */
async function settleFactAnchor(
  ctx: MutationCtx,
  fact: Doc<"transcriptSpawns">,
  outcome: "pending" | "done",
  meter: Meter,
): Promise<void> {
  if (outcome === "done") {
    if (fact.anchorPending !== undefined || fact.anchorTries !== undefined) {
      await patchMetered(ctx, meter, fact, { anchorPending: undefined, anchorTries: undefined });
    }
    return;
  }
  const tries = (fact.anchorTries ?? 0) + 1;
  await patchMetered(
    ctx,
    meter,
    fact,
    tries >= MAX_ANCHOR_TRIES ? { anchorPending: undefined, anchorTries: tries } : { anchorPending: true, anchorTries: tries },
  );
}

/**
 * The anchor the transcript gives a sub-agent observed by `instanceName` — for its first
 * observation, or one marked pending. The fact must be the instance's own, name this child
 * key and this child run, and be the only launcher of the child in its scope; the bubble
 * is taken inside that scope only (codex phase 5 pass 1 #1, #5). "pending": the launch is
 * known, its run has no bubble yet (the fact is marked so the bubble's opening re-tries).
 */
export async function transcriptAnchorOf(
  ctx: MutationCtx,
  chatId: Id<"chats">,
  childSessionKey: string,
  childRunId: string | undefined,
  instanceName: string | undefined,
): Promise<Id<"messages"> | "pending" | null> {
  if (childRunId === undefined || instanceName === undefined) return null;
  const meter: Meter = { bytes: 0 };
  const facts = await ctx.db
    .query("transcriptSpawns")
    .withIndex("by_chat_child_run", (q) => q.eq("chatId", chatId).eq("childRunId", childRunId))
    .take(LAUNCHES_PER_CHILD + 1);
  if (facts.length > LAUNCHES_PER_CHILD) return null;
  const fact = facts.find((f) => f.instanceName === instanceName && f.childSessionKey === childSessionKey);
  if (fact === undefined) return null;
  const bubble = await launchBubble(ctx, fact, meter);
  if (bubble === "pending" && fact.anchorPending !== true) {
    await ctx.db.patch(fact._id, { anchorPending: true, anchorTries: fact.anchorTries ?? 0 });
  }
  return bubble;
}

/** A bubble of `runId` opens (projection `on`): a launch of that run waiting for it gets a
 *  regroup that anchors it (one index probe). */
export async function regroupIfLaunchWaits(ctx: MutationCtx, chatId: Id<"chats">, runId: string): Promise<void> {
  const waiting = await ctx.db
    .query("transcriptSpawns")
    .withIndex("by_chat_pending_parent", (q) => q.eq("chatId", chatId).eq("anchorPending", true).eq("parentRunId", runId))
    .first();
  if (waiting !== null) await scheduleRegroup(ctx, chatId);
}

export const regroup = internalMutation({
  args: {
    chatId: v.id("chats"),
    /** Launch rows stored since the last regroup: their sub-agents get their anchor. */
    spawnIds: v.optional(v.array(v.id("transcriptSpawns"))),
    /** A continuation that only regroups (the anchors were done by the call before). */
    groupOnly: v.optional(v.boolean()),
    /** With `groupOnly`: the last settled unit of a span cut by its bounds, and its display
     *  position then — the regroup goes on from that position. */
    after: v.optional(v.id("messages")),
    afterAt: v.optional(v.object({ orderTime: v.number(), created: v.number() })),
    /** With `groupOnly`: the recent messages created before this, `recentQuota` of them,
     *  an earlier regroup left unread (bytes). */
    recentBefore: v.optional(v.number()),
    recentQuota: v.optional(v.number()),
  },
  returns: v.null(),
  handler: async (ctx, { chatId, spawnIds, groupOnly, after, afterAt, recentBefore, recentQuota }) => {
    const meter: Meter = { bytes: 0 };
    const chat = metered(meter, await ctx.db.get(chatId));
    if (chat === null || !transcriptStoredText(chat)) return null;
    // Re-read when it runs: a regroup planned before a rollback writes nothing.
    if ((await projectionModeOfChat(ctx, chat)) !== "on") return null;
    if (groupOnly !== true) {
      // The launches named now, then those still waiting for their run's bubble.
      const explicit = spawnIds ?? [];
      const waiting = (
        await ctx.db
          .query("transcriptSpawns")
          .withIndex("by_chat_pending_parent", (q) => q.eq("chatId", chatId).eq("anchorPending", true))
          .take(REGROUP_ANCHORS)
      ).map((f) => metered(meter, f));
      const queue: Array<Id<"transcriptSpawns">> = [...explicit];
      for (const f of waiting) if (!queue.includes(f._id)) queue.push(f._id);
      for (let i = 0; i < queue.length; i++) {
        if (i >= REGROUP_ANCHORS || meter.bytes >= ANCHOR_STOP_BYTES) {
          // Handed on, ids only: the explicit ones left (the waiting ones are found again).
          const rest = queue.slice(i).filter((id) => explicit.includes(id));
          await ctx.scheduler.runAfter(0, internal.displayGroups.regroup, {
            chatId,
            ...(rest.length > 0 ? { spawnIds: rest } : { groupOnly: true }),
          });
          return null;
        }
        const fact = metered(meter, await ctx.db.get(queue[i]!));
        if (fact === null || fact.chatId !== chatId) continue;
        await settleFactAnchor(ctx, fact, await anchorFromFact(ctx, fact, meter), meter);
      }
    }
    if (meter.bytes >= GROUP_START_BYTES) {
      await ctx.scheduler.runAfter(0, internal.displayGroups.regroup, { chatId, groupOnly: true });
      return null;
    }
    const from: RegroupFrom =
      groupOnly === true && after !== undefined && afterAt !== undefined
        ? { kind: "after", id: after, at: afterAt }
        : groupOnly === true && recentBefore !== undefined
          ? { kind: "recent", before: recentBefore, ...(recentQuota !== undefined ? { quota: recentQuota } : {}) }
          : { kind: "recent" };
    await regroupChat(ctx, chatId, meter, from);
    return null;
  },
});

/** Plan a regroup of an `on` conversation (ids only). */
export async function scheduleRegroup(
  ctx: MutationCtx,
  chatId: Id<"chats">,
  spawnIds: readonly Id<"transcriptSpawns">[] = [],
): Promise<void> {
  await ctx.scheduler.runAfter(0, internal.displayGroups.regroup, {
    chatId,
    ...(spawnIds.length > 0 ? { spawnIds: [...spawnIds] } : {}),
  });
}
