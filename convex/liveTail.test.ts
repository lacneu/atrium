/// <reference types="vite/client" />
//
// QUEUE MODE OF A LIVE BUBBLE (OpenClaw ≥ 2026.10.33) — the Convex half.
//
// From 10.33 the gateway RETIRES from its live stream the text it has just recorded
// (src/gateway/server-chat-buffer.ts `bufferVisibleText`, server-chat-state.ts
// `takeBufferDelta` → `replace`), and publishes the recorded row BEFORE that `replace`. The
// bridge reads both on the conversation socket and writes each `replace` and terminal with its
// REPÈRE — the rows recorded before it (bridge row-ledger.ts); Convex shows the text with the
// rows up to the repère once those rows are stored, in one transaction (lib/liveTail.ts).
// The rows reach Convex by another write path than the text: either may come first.
//
// The invariant each case checks at EVERY step: the bubble shows its rows up to its mark,
// then its live text as it is — the withdrawn text exactly once, never twice, never zero
// times. Each case goes through the real doors: `startAssistant`, the stream writes,
// `applyTranscript`, `splitSegment`, `linkRunBubble`, `finalize`, `listByChat`.

import { convexTest, type TestConvex } from "convex-test";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { api, internal } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import schema from "./schema";
import { bubbleRowsOf, composeQueueTextFull, materializeQueueText, newRowsReadBudget, OVERFLOW_REF, releaseHolds, rowsStored, wholeQueueLayout } from "./lib/liveTail";

const modules = import.meta.glob("./**/*.ts");
type T = TestConvex<typeof schema>;
type Row = Record<string, unknown>;
type Ids = { userId: Id<"users">; chatId: Id<"chats"> };

let prevAnon: string | undefined;
beforeEach(() => {
  prevAnon = process.env.OPENCLAW_ENABLE_ANON_AUTH;
  process.env.OPENCLAW_ENABLE_ANON_AUTH = "1";
});
afterEach(() => {
  if (prevAnon === undefined) delete process.env.OPENCLAW_ENABLE_ANON_AUTH;
  else process.env.OPENCLAW_ENABLE_ANON_AUTH = prevAnon;
});

const SK = "agent:main:atrium:chat:u:c1";
const R = "run-r";
let clock = 1_000;

async function seed(t: T, opts: { transcript?: boolean } = {}): Promise<Ids> {
  const ids = await t.run(async (ctx) => {
    const userId = await ctx.db.insert("users", {});
    await ctx.db.insert("profiles", { userId, role: "user" as const, canonical: "u" });
    await ctx.db.insert("instances", { name: "prod", gatewayUrl: "ws://gw", config: { transcriptProjection: "on" } as never });
    const chatId = await ctx.db.insert("chats", { userId, updatedAt: 1, instanceName: "prod", agentId: "main" });
    return { userId, chatId };
  });
  if (opts.transcript !== false) await apply(t, ids.chatId, [], { kind: "page" });
  return ids;
}
async function apply(t: T, chatId: Id<"chats">, rows: Row[], extra: Row = {}) {
  clock += 10;
  await t.mutation(internal.transcriptProjection.applyTranscript, {
    chatId,
    boundInstanceName: "prod",
    sessionKey: SK,
    sessionId: "s-1",
    kind: "delta",
    deltaCursor: `c:${clock}`,
    readAt: clock,
    rows: rows as never,
    terminals: [],
    unidentified: 0,
    hasActiveRun: true,
    activeRunIds: [R],
    ...extra,
  } as never);
}
const assistantRow = (entryId: string, seq: number, text: string, runId = R): Row => ({
  entryId,
  seq,
  role: "assistant",
  runId,
  hidden: false,
  visible: true,
  text,
  blocks: [{ type: "text", text }],
});
const steerRow = (seq: number, sendId: string, target = R): Row => ({
  entryId: `${sendId}:user`,
  seq,
  role: "user",
  runId: sendId,
  sendId,
  steerTargetRunId: target,
  hidden: false,
  visible: true,
  text: "et aussi ?",
});

async function startLive(t: T, chatId: Id<"chats">, runId = R): Promise<Id<"messages">> {
  return (await t.mutation(internal.stream.startAssistant, {
    chatId,
    runId,
    turnSessionKey: SK,
    boundInstanceName: "prod",
    projectedTurn: true,
  } as never)) as Id<"messages">;
}
/** A delta without `replace`, queue mode. */
const delta = (t: T, m: Id<"messages">, text: string, runId = R) =>
  t.mutation(internal.stream.appendDelta, { messageId: m, text, expectedRunId: runId, boundInstanceName: "prod", tail: true } as never);
type Mark = { through: number; needed: Array<{ runId: string; seq: number }> };
/** A repère: `through`, and the run's assistant rows it needs, as `[runId, seq]`. */
const mk = (through: number, ...needed: Array<[string, number]>): Mark => ({
  through,
  needed: needed.map(([runId, seq]) => ({ runId, seq })),
});
/** A gateway `replace` (or a plain snapshot), queue mode, with the repère it was read with. */
const snap = (t: T, m: Id<"messages">, text: string, rows?: Mark, opts: { replace?: boolean; runId?: string } = {}) =>
  t.mutation(internal.stream.setSnapshot, {
    messageId: m,
    text,
    expectedRunId: opts.runId ?? R,
    boundInstanceName: "prod",
    ...((opts.replace ?? true) ? { replace: true } : {}),
    tail: true,
    ...(rows !== undefined ? { rows } : {}),
  } as never);
const final = (
  t: T,
  m: Id<"messages">,
  a: { text: string; retired?: boolean; complete?: string; dropIfEmpty?: boolean; rows?: Mark },
  runId = R,
) =>
  t.mutation(internal.stream.finalize, {
    messageId: m,
    status: "complete",
    text: a.text,
    expectedRunId: runId,
    boundInstanceName: "prod",
    tail: true,
    ...(a.retired === true ? { retired: true } : {}),
    ...(a.complete !== undefined ? { complete: a.complete } : {}),
    ...(a.dropIfEmpty === true ? { dropIfEmpty: true } : {}),
    ...(a.rows !== undefined ? { rows: a.rows } : {}),
  } as never);

async function steeredInput(t: T, ids: Ids, sendId: string): Promise<Id<"messages">> {
  return await t.run((ctx) =>
    ctx.db.insert("messages", {
      chatId: ids.chatId,
      userId: ids.userId,
      role: "user" as const,
      status: "complete" as const,
      text: "et aussi ?",
      sendId,
      updatedAt: 2,
    }),
  );
}
const cut = async (t: T, m: Id<"messages">, after: Id<"messages">) =>
  (await t.mutation(internal.stream.splitSegment, {
    messageId: m,
    afterMessageId: after,
    text: "",
    boundInstanceName: "prod",
    tail: true,
  } as never)) as Id<"messages">;

type View = {
  _id: Id<"messages">;
  role: string;
  status: string;
  text: string;
  liveTail?: boolean;
  rowLayout?: Array<{ entryId: string; start: number; end: number }>;
  activeRows?: {
    text: string;
    tail?: string;
    lead?: string;
    persisted?: unknown[];
    rowLayout?: Array<{ entryId: string; start: number; end: number }>;
  };
  queueLead?: string;
};
/** What a reader sees of one bubble, in order: the texts of its rows, then its own text
 *  (the live one while it streams). Empty pieces dropped. */
async function shown(t: T, ids: Ids, m: Id<"messages">): Promise<string[] | null> {
  const as = t.withIdentity({ subject: ids.userId });
  const all = (await as.query(api.messages.listByChat, { chatId: ids.chatId as string })) as unknown as View[];
  const live = (await as.query(api.messages.getStreamingText, { chatId: ids.chatId as string })) as Array<{ messageId: string; text: string }>;
  const v = all.find((x) => x._id === m);
  if (v === undefined) return null;
  const liveText = v.status === "streaming" ? (live.find((r) => r.messageId === m)?.text ?? "") : null;
  let pieces: string[];
  if (v.activeRows !== undefined) {
    // Without a row layout (a settled queue bubble), the SPA shows the rows' composition as
    // one text (src/chat/convertMessage.ts `withActiveRows`).
    const rows =
      v.rowLayout !== undefined
        ? v.rowLayout.map((r) => v.text.slice(r.start, r.end))
        : v.activeRows.rowLayout !== undefined
          ? v.activeRows.rowLayout.map((r) => v.activeRows!.text.slice(r.start, r.end))
          : v.activeRows.text.split("\n\n");
    pieces = [v.activeRows.lead ?? "", ...rows, liveText ?? v.activeRows.tail ?? ""];
  } else if (v.rowLayout !== undefined && v.status !== "streaming") {
    pieces = v.rowLayout.map((r) => v.text.slice(r.start, r.end));
  } else if (v.liveTail === true && v.status !== "streaming") {
    // A SETTLED queue bubble the projection has not composed yet is served as its stored
    // text: its rows, then its own text, joined as `composeBubble` joins them.
    pieces = v.text.split("\n\n");
  } else if (liveText !== null && v.liveTail === true && v.queueLead !== undefined) {
    // The SPA's overlay of a queue-mode merge (src/chat/convertMessage.ts `overlayLiveText`).
    pieces = [v.queueLead, liveText];
  } else {
    pieces = [liveText ?? v.text];
  }
  return pieces.map((p) => p.trim()).filter((p) => p !== "");
}
const doc = (t: T, m: Id<"messages">) => t.run((ctx) => ctx.db.get(m));
const liveRow = (t: T, m: Id<"messages">) =>
  t.run((ctx) => ctx.db.query("streamingText").withIndex("by_message", (q) => q.eq("messageId", m)).first());

describe("a `replace` and the rows it was read after", () => {
  test("the row stored first: the `replace` swaps the row and the text in one step", async () => {
    const t = convexTest(schema, modules);
    const ids = await seed(t);
    const m = await startLive(t, ids.chatId);
    await delta(t, m, "Premier message.");
    expect(await shown(t, ids, m)).toEqual(["Premier message."]);
    // The row is past the mark: the stream still holds its text, it is not shown twice.
    await apply(t, ids.chatId, [assistantRow("a3", 3, "Premier message.")]);
    expect(await shown(t, ids, m)).toEqual(["Premier message."]);
    await snap(t, m, "", mk(3, [R, 3]));
    expect(await shown(t, ids, m)).toEqual(["Premier message."]);
    expect((await doc(t, m))?.liveRowsSeq).toBe(3);
    await delta(t, m, "Second message en cours");
    expect(await shown(t, ids, m)).toEqual(["Premier message.", "Second message en cours"]);
  });

  test("the `replace` first: it waits, the text shown stays; the row lands with the swap", async () => {
    const t = convexTest(schema, modules);
    const ids = await seed(t);
    const m = await startLive(t, ids.chatId);
    await delta(t, m, "Premier message.");
    await snap(t, m, "", mk(3, [R, 3]));
    expect(await shown(t, ids, m)).toEqual(["Premier message."]);
    expect(await liveRow(t, m)).toMatchObject({ pendingText: "", pendingRowsThrough: 3, pendingRowsNeeded: [{ runId: R, seq: 3 }] });
    await apply(t, ids.chatId, [assistantRow("a3", 3, "Premier message.")]);
    expect(await shown(t, ids, m)).toEqual(["Premier message."]);
    const row = await liveRow(t, m);
    expect(row?.pendingText).toBeUndefined();
    expect(row?.pendingRowsNeeded).toBeUndefined();
    expect(row?.text).toBe("");
    expect((await doc(t, m))?.liveRowsSeq).toBe(3);
  });

  test("what streams during a wait extends the wait, then shows after the row", async () => {
    const t = convexTest(schema, modules);
    const ids = await seed(t);
    const m = await startLive(t, ids.chatId);
    await delta(t, m, "A.");
    await snap(t, m, "", mk(3, [R, 3]));
    await delta(t, m, "B");
    await snap(t, m, "B en cours", undefined, { replace: false });
    expect(await shown(t, ids, m)).toEqual(["A."]);
    expect((await liveRow(t, m))?.pendingText).toBe("B en cours");
    await apply(t, ids.chatId, [assistantRow("a3", 3, "A.")]);
    expect(await shown(t, ids, m)).toEqual(["A.", "B en cours"]);
  });

  test("a later `replace` while waiting replaces the wait; its repère grows", async () => {
    const t = convexTest(schema, modules);
    const ids = await seed(t);
    const m = await startLive(t, ids.chatId);
    await delta(t, m, "A.\n\nB.\n\nC");
    await snap(t, m, "B.\n\nC", mk(3, [R, 3]));
    await snap(t, m, "C", mk(4, [R, 4]));
    expect(await liveRow(t, m)).toMatchObject({ pendingText: "C", pendingRowsThrough: 4 });
    expect((await liveRow(t, m))?.pendingRowsNeeded).toEqual([{ runId: R, seq: 3 }, { runId: R, seq: 4 }]);
    // One row of the two: still waiting.
    await apply(t, ids.chatId, [assistantRow("a3", 3, "A.")]);
    expect(await shown(t, ids, m)).toEqual(["A.\n\nB.\n\nC"]);
    await apply(t, ids.chatId, [assistantRow("a4", 4, "B.")]);
    expect(await shown(t, ids, m)).toEqual(["A.", "B.", "C"]);
  });

  // CODEX 0.105.2 PASS 13 [high]: a withdrawal is not always the head. Upstream keeps an
  // earlier unsaved item while a later one commits (src/gateway/server-chat-state.projection.test.ts
  // :195-226 at v2026.10.33): the repère names the row, no text is compared.
  test("a later item recorded while an earlier one is not: the row, then the text that stays", async () => {
    const t = convexTest(schema, modules);
    const ids = await seed(t);
    const m = await startLive(t, ids.chatId);
    await delta(t, m, "Unsaved.\n\nCommitted.");
    await apply(t, ids.chatId, [assistantRow("a4", 4, "Committed.")]);
    await snap(t, m, "Unsaved.", mk(4, [R, 4]));
    const pieces = (await shown(t, ids, m))!;
    expect(pieces).toEqual(["Committed.", "Unsaved."]);
    expect(pieces.join("\n").split("Committed.").length - 1).toBe(1);
  });

  test("a gateway rewrite (a `replace` no new row came before): applied at once", async () => {
    const t = convexTest(schema, modules);
    const ids = await seed(t);
    const m = await startLive(t, ids.chatId);
    await delta(t, m, "Brouillon");
    await snap(t, m, "Réécrit", mk(2));
    expect(await shown(t, ids, m)).toEqual(["Réécrit"]);
    expect((await liveRow(t, m))?.pendingText).toBeUndefined();
  });

  test("a row that records no stream text (a tool row) shows at once", async () => {
    const t = convexTest(schema, modules);
    const ids = await seed(t);
    const m = await startLive(t, ids.chatId);
    await delta(t, m, "Je regarde.");
    await apply(t, ids.chatId, [
      {
        entryId: "t3",
        seq: 3,
        role: "toolresult",
        runId: R,
        hidden: false,
        visible: true,
        toolCallIds: ["c1"],
        blocks: [{ type: "tool", toolCallId: "c1", name: "exec", status: "result" }],
      },
    ]);
    const v = ((await t.withIdentity({ subject: ids.userId }).query(api.messages.listByChat, { chatId: ids.chatId as string })) as unknown as View[]).find(
      (x) => x._id === m,
    )!;
    expect(v.rowLayout?.map((r) => r.entryId)).toEqual(["t3"]);
  });

  // The bridge writes after each commit a `replace` with its repère; the row and the text
  // reach Convex by two write paths. Every order of the two, for three items: at every step
  // each item is shown exactly once — before its commit in the text, after it as a row or in
  // the text, never both, never neither.
  test("PROPERTY: three items, every order of the rows and the `replace`s reaching Convex", async () => {
    const ITEMS = ["Un.", "Deux.", "Trois."];
    type Ev = { kind: "row" | "replace"; i: number };
    const orders: Ev[][] = [];
    const walk = (rows: number, reps: number, acc: Ev[]) => {
      if (rows === 3 && reps === 3) return void orders.push(acc);
      if (rows < 3) walk(rows + 1, reps, [...acc, { kind: "row", i: rows }]);
      if (reps < 3) walk(rows, reps + 1, [...acc, { kind: "replace", i: reps }]);
    };
    walk(0, 0, []);
    expect(orders).toHaveLength(20);
    for (const order of orders) {
      const t = convexTest(schema, modules);
      const ids = await seed(t);
      const m = await startLive(t, ids.chatId);
      await delta(t, m, ITEMS.join("\n\n"));
      for (const ev of order) {
        if (ev.kind === "row") await apply(t, ids.chatId, [assistantRow(`a${ev.i}`, 10 + ev.i, ITEMS[ev.i]!)]);
        else {
          const needed = Array.from({ length: ev.i + 1 }, (_, k): [string, number] => [R, 10 + k]);
          await snap(t, m, ITEMS.slice(ev.i + 1).join("\n\n"), mk(10 + ev.i, ...needed));
        }
        const joined = (await shown(t, ids, m))!.join("\n\n");
        for (const item of ITEMS) {
          expect(joined.split(item).length - 1, `${JSON.stringify(order)} → ${JSON.stringify(joined)}`).toBe(1);
        }
      }
      expect(await shown(t, ids, m)).toEqual(ITEMS);
    }
  });

  test("a malformed repère past the bound keeps its most recent rows", async () => {
    const t = convexTest(schema, modules);
    const ids = await seed(t);
    const m = await startLive(t, ids.chatId);
    await delta(t, m, "A.");
    const many = Array.from({ length: 100 }, (_, k): [string, number] => [R, 1 + k]);
    await snap(t, m, "", mk(100, ...many));
    expect((await liveRow(t, m))?.pendingRowsNeeded).toHaveLength(64);
    expect((await liveRow(t, m))?.pendingRowsNeeded?.[0]).toEqual({ runId: R, seq: 37 });
  });
});

describe("a `replace` without a repère (the row subscription not active yet)", () => {
  test("every row stored so far shows, the text after them — nothing lost", async () => {
    const t = convexTest(schema, modules);
    const ids = await seed(t);
    const m = await startLive(t, ids.chatId);
    await delta(t, m, "Un.\n\nDeux.");
    await apply(t, ids.chatId, [assistantRow("a3", 3, "Un.")]);
    await snap(t, m, "Deux.");
    expect(await shown(t, ids, m)).toEqual(["Un.", "Deux."]);
    expect((await doc(t, m))?.liveRowsSeq).toBe(3);
  });

  test("an extension without a repère only adds", async () => {
    const t = convexTest(schema, modules);
    const ids = await seed(t);
    const m = await startLive(t, ids.chatId);
    await delta(t, m, "Un.");
    await apply(t, ids.chatId, [assistantRow("a3", 3, "Un.")]);
    await snap(t, m, "Un. Deux", undefined, { replace: true });
    expect(await shown(t, ids, m)).toEqual(["Un. Deux"]);
    expect((await doc(t, m))?.liveRowsSeq).toBeUndefined();
  });
});

describe("E6: the late link of a queued input's run", () => {
  const C = "webchat-client";
  const X = "exec-run";
  const link = (t: T, m: Id<"messages">) =>
    t.mutation(internal.stream.linkRunBubble, { messageId: m, clientRunId: C, runId: X, boundInstanceName: "prod" });

  test("the row of the execution run and the `replace` BEFORE the link: the link shows them", async () => {
    const t = convexTest(schema, modules);
    const ids = await seed(t);
    const m = await startLive(t, ids.chatId, C);
    await delta(t, m, "RÉPONSE", C);
    await apply(t, ids.chatId, [assistantRow("a3", 3, "RÉPONSE", X)], { activeRunIds: [X] });
    await snap(t, m, "", mk(3, [X, 3]), { runId: C });
    expect(await shown(t, ids, m)).toEqual(["RÉPONSE"]);
    expect(await link(t, m)).toEqual({ linked: true });
    expect(await shown(t, ids, m)).toEqual(["RÉPONSE"]);
    expect((await liveRow(t, m))?.pendingText).toBeUndefined();
    expect((await doc(t, m))?.liveRowsSeq).toBe(3);
  });

  test("the link BEFORE the `replace`: the wait is released by the execution run's row", async () => {
    const t = convexTest(schema, modules);
    const ids = await seed(t);
    const m = await startLive(t, ids.chatId, C);
    await delta(t, m, "RÉPONSE", C);
    await link(t, m);
    await snap(t, m, "", mk(3, [X, 3]), { runId: C });
    expect((await liveRow(t, m))?.pendingText).toBe("");
    await apply(t, ids.chatId, [assistantRow("a3", 3, "RÉPONSE", X)], { activeRunIds: [X] });
    expect(await shown(t, ids, m)).toEqual(["RÉPONSE"]);
    expect((await doc(t, m))?.liveRowsSeq).toBe(3);
  });
});

describe("E7: the steer cut", () => {
  test("a wait released before the cut: the old segment shows its row, the new one the stream", async () => {
    const t = convexTest(schema, modules);
    const ids = await seed(t);
    const m = await startLive(t, ids.chatId);
    await delta(t, m, "Before.\n\nAfter.");
    await snap(t, m, "After.", mk(2, [R, 2]));
    expect(await shown(t, ids, m)).toEqual(["Before.\n\nAfter."]);
    await apply(t, ids.chatId, [assistantRow("a2", 2, "Before.")]);
    expect(await shown(t, ids, m)).toEqual(["Before.", "After."]);
    await apply(t, ids.chatId, [steerRow(3, "s1")]);
    const next = await cut(t, m, await steeredInput(t, ids, "s1"));
    expect(await shown(t, ids, m)).toEqual(["Before."]);
    expect(await shown(t, ids, next)).toEqual(["After."]);
    await delta(t, next, " More.");
    expect(await shown(t, ids, next)).toEqual(["After. More."]);
  });

  test("a wait still open at the cut: carried to the new segment; the old one shows its rows", async () => {
    const t = convexTest(schema, modules);
    const ids = await seed(t);
    const m = await startLive(t, ids.chatId);
    await delta(t, m, "Before.\n\nAfter.");
    await snap(t, m, "After.", mk(2, [R, 2]));
    await apply(t, ids.chatId, [steerRow(3, "s1")]);
    const next = await cut(t, m, await steeredInput(t, ids, "s1"));
    expect(await shown(t, ids, next)).toEqual(["After."]);
    expect((await liveRow(t, next))?.pendingText).toBeUndefined();
    // The row lands after the cut: the closed segment shows it.
    await apply(t, ids.chatId, [assistantRow("a2", 2, "Before.")]);
    expect(await shown(t, ids, m)).toEqual(["Before."]);
  });
});

describe("E8: the terminal", () => {
  test("with its row still on the way: the text shown stays, the row lands with the swap", async () => {
    const t = convexTest(schema, modules);
    const ids = await seed(t);
    const m = await startLive(t, ids.chatId);
    await delta(t, m, "Réponse finale.");
    await final(t, m, { text: "", retired: true, rows: mk(3, [R, 3]) });
    expect(await doc(t, m)).toMatchObject({ status: "complete", text: "Réponse finale.", pendingTail: "", pendingRowsThrough: 3 });
    expect(await shown(t, ids, m)).toEqual(["Réponse finale."]);
    await apply(t, ids.chatId, [assistantRow("a3", 3, "Réponse finale.")]);
    expect(await shown(t, ids, m)).toEqual(["Réponse finale."]);
    expect(await doc(t, m)).toMatchObject({ text: "Réponse finale.", liveTailText: "", liveRowsSeq: 3 });
    expect((await doc(t, m))?.pendingTail).toBeUndefined();
  });

  test("with its row already there: applied at the terminal", async () => {
    const t = convexTest(schema, modules);
    const ids = await seed(t);
    const m = await startLive(t, ids.chatId);
    await delta(t, m, "Réponse finale.");
    await apply(t, ids.chatId, [assistantRow("a3", 3, "Réponse finale.")]);
    await final(t, m, { text: "", retired: true, rows: mk(3, [R, 3]) });
    expect(await doc(t, m)).toMatchObject({ status: "complete", text: "Réponse finale.", liveTailText: "", liveRowsSeq: 3 });
    expect(await shown(t, ids, m)).toEqual(["Réponse finale."]);
  });

  test("a terminal that extends the stream: the queue as it is", async () => {
    const t = convexTest(schema, modules);
    const ids = await seed(t);
    const m = await startLive(t, ids.chatId);
    await delta(t, m, "Bonjour");
    await final(t, m, { text: "Bonjour." });
    expect(await doc(t, m)).toMatchObject({ status: "complete", text: "Bonjour." });
    expect(await shown(t, ids, m)).toEqual(["Bonjour."]);
  });

  test("no message (silence): the bubble empties; with no row at all it goes", async () => {
    const t = convexTest(schema, modules);
    const ids = await seed(t);
    const m = await startLive(t, ids.chatId);
    await delta(t, m, "NO_");
    await final(t, m, { text: "", dropIfEmpty: true });
    expect(await doc(t, m)).toBeNull();
  });

  test("an empty queue on a bubble its rows fill is NOT dropped as empty", async () => {
    const t = convexTest(schema, modules);
    const ids = await seed(t);
    const m = await startLive(t, ids.chatId);
    await delta(t, m, "Réponse.");
    await apply(t, ids.chatId, [assistantRow("a3", 3, "Réponse.")]);
    await snap(t, m, "", mk(3, [R, 3]));
    await final(t, m, { text: "", retired: true, dropIfEmpty: true, rows: mk(3, [R, 3]) });
    expect(await doc(t, m)).toMatchObject({ status: "complete", text: "Réponse.", liveTailText: "" });
    expect(await shown(t, ids, m)).toEqual(["Réponse."]);
  });

  test("a conversation without transcript: the terminal's complete text, no row will ever come", async () => {
    const t = convexTest(schema, modules);
    const ids = await seed(t, { transcript: false });
    const m = await startLive(t, ids.chatId);
    await delta(t, m, "Partie une.");
    await snap(t, m, "", mk(3, [R, 3]));
    await final(t, m, { text: "", retired: true, complete: "Partie une.\n\nPartie deux.", rows: mk(4, [R, 3], [R, 4]) });
    expect(await doc(t, m)).toMatchObject({ status: "complete", text: "Partie une.\n\nPartie deux." });
    expect(await shown(t, ids, m)).toEqual(["Partie une.\n\nPartie deux."]);
  });

  test("an error with no displayable message: the text shown stays, with the error", async () => {
    const t = convexTest(schema, modules);
    const ids = await seed(t);
    const m = await startLive(t, ids.chatId);
    await delta(t, m, "Partiel");
    await t.mutation(internal.stream.finalize, {
      messageId: m,
      status: "error",
      text: "",
      error: "provider failed",
      expectedRunId: R,
      boundInstanceName: "prod",
      tail: true,
    } as never);
    expect(await doc(t, m)).toMatchObject({ status: "error", text: "Partiel", liveTail: true });
  });

  // CODEX 0.106.0 PASS 12: an error that RETIRED the run states its (empty) queue, with its
  // repère — never the « keep » of an error with nothing to show.
  test("an error that retired the run, its row stored: the row shows, the stream goes", async () => {
    const t = convexTest(schema, modules);
    const ids = await seed(t);
    const m = await startLive(t, ids.chatId);
    await delta(t, m, "A.");
    await apply(t, ids.chatId, [assistantRow("a1", 1, "A. B.")]);
    await t.mutation(internal.stream.finalize, {
      messageId: m,
      status: "error",
      text: "",
      error: "provider failed",
      expectedRunId: R,
      boundInstanceName: "prod",
      tail: true,
      retired: true,
      rows: mk(1, [R, 1]),
    } as never);
    expect((await doc(t, m))?.liveRowsSeq).toBe(1);
    expect(await shown(t, ids, m)).toEqual(["A. B."]);
  });

  test("a final without message materializes the live text, behind a wait still open", async () => {
    const t = convexTest(schema, modules);
    const ids = await seed(t);
    const m = await startLive(t, ids.chatId);
    await delta(t, m, "Un.");
    await snap(t, m, "", mk(3, [R, 3]));
    await delta(t, m, "Deux");
    await final(t, m, { text: "Deux" });
    expect(await doc(t, m)).toMatchObject({ status: "complete", text: "Un.", pendingTail: "Deux" });
    expect(await shown(t, ids, m)).toEqual(["Un."]);
    await apply(t, ids.chatId, [assistantRow("a3", 3, "Un.")]);
    expect(await shown(t, ids, m)).toEqual(["Un.", "Deux"]);
    expect(await doc(t, m)).toMatchObject({ text: "Un.\n\nDeux", liveTailText: "Deux" });
  });
});

describe("E9 and the settled bubble", () => {
  test("a settled queue bubble without `rowLayout`: its rows, then its text", async () => {
    const t = convexTest(schema, modules);
    const ids = await seed(t);
    const m = await startLive(t, ids.chatId);
    await delta(t, m, "Un.");
    await apply(t, ids.chatId, [assistantRow("a3", 3, "Un.")]);
    await snap(t, m, "", mk(3, [R, 3]));
    await delta(t, m, "Deux.");
    await final(t, m, { text: "Deux.", rows: mk(3, [R, 3]) });
    const settled = await doc(t, m);
    expect(settled).toMatchObject({ status: "complete", text: "Un.\n\nDeux.", liveTailText: "Deux.", liveTail: true });
    expect(settled?.rowLayout).toBeUndefined();
    expect(await shown(t, ids, m)).toEqual(["Un.", "Deux."]);
  });

  test("the projection settles it: the rows' composition replaces everything, the queue state goes", async () => {
    vi.useFakeTimers();
    try {
      const t = convexTest(schema, modules);
      const ids = await seed(t);
      const m = await startLive(t, ids.chatId);
      await delta(t, m, "Un.");
      await snap(t, m, "", mk(3, [R, 3]));
      await delta(t, m, "Deux.");
      await final(t, m, { text: "Deux.", retired: true, rows: mk(4, [R, 3], [R, 4]) });
      expect((await doc(t, m))?.pendingTail).toBe("Deux.");
      await apply(t, ids.chatId, [assistantRow("a3", 3, "Un."), assistantRow("a4", 4, "Deux.")], {
        terminals: [{ runId: R, status: "completed", at: 5_000 }],
        hasActiveRun: false,
        activeRunIds: [],
      });
      await t.finishAllScheduledFunctions(vi.runAllTimers);
      const settled = await doc(t, m);
      expect(settled?.rowLayout?.map((r) => r.entryId)).toEqual(["a3", "a4"]);
      expect(settled?.liveTail).toBeUndefined();
      expect(settled?.liveRowsSeq).toBeUndefined();
      expect(settled?.pendingTail).toBeUndefined();
      expect(settled?.pendingRowsNeeded).toBeUndefined();
      expect(await shown(t, ids, m)).toEqual(["Un.", "Deux."]);
    } finally {
      vi.useRealTimers();
    }
  });

  test("its stored text is materialized at the terminal, and again as its rows land", async () => {
    const t = convexTest(schema, modules);
    const ids = await seed(t);
    const m = await startLive(t, ids.chatId);
    await delta(t, m, "Un.");
    await snap(t, m, "", mk(3, [R, 3]));
    await delta(t, m, "Deux.");
    await final(t, m, { text: "Deux.", retired: true, rows: mk(3, [R, 3]) });
    expect(await doc(t, m)).toMatchObject({ text: "Un.", pendingTail: "Deux." });
    await apply(t, ids.chatId, [assistantRow("a3", 3, "Un.")]);
    expect(await doc(t, m)).toMatchObject({ text: "Un.\n\nDeux.", liveTailText: "Deux." });
    expect(await shown(t, ids, m)).toEqual(["Un.", "Deux."]);
  });

  test("a late completion extends its own text, the stored text composed again", async () => {
    const t = convexTest(schema, modules);
    const ids = await seed(t);
    const m = await startLive(t, ids.chatId);
    await delta(t, m, "Un.");
    await apply(t, ids.chatId, [assistantRow("a3", 3, "Un.")]);
    await snap(t, m, "", mk(3, [R, 3]));
    await delta(t, m, "Deux");
    await final(t, m, { text: "Deux", rows: mk(3, [R, 3]) });
    expect(await t.mutation(internal.stream.completeSettledText, { messageId: m, runId: R, text: "Deux. Fin.", boundInstanceName: "prod" } as never)).toBe(
      true,
    );
    expect(await doc(t, m)).toMatchObject({ text: "Un.\n\nDeux. Fin.", liveTailText: "Deux. Fin." });
    expect(await shown(t, ids, m)).toEqual(["Un.", "Deux. Fin."]);
  });

  // CODEX 0.106.0 PASS 7: the repeat of a keyed late final writes the bubble's OWN text.
  test("a keyed late final repeated with a longer view: the own text grows, the stored text with it", async () => {
    const t = convexTest(schema, modules);
    const ids = await seed(t);
    const m = await startLive(t, ids.chatId);
    await delta(t, m, "Un.");
    await apply(t, ids.chatId, [assistantRow("a3", 3, "Un.")]);
    await snap(t, m, "", mk(3, [R, 3]));
    await delta(t, m, "Deux.");
    await final(t, m, { text: "Deux.", rows: mk(3, [R, 3]) });
    const late = (text: string) =>
      t.mutation(internal.stream.appendLateFinal, {
        chatId: ids.chatId,
        runId: R,
        messageId: m,
        text,
        turnSessionKey: SK,
        writeKey: "k1",
        boundInstanceName: "prod",
      } as never);
    expect(await late("Trois")).toBe(m);
    expect(await late("Trois, et quatre.")).toBe(m);
    expect(await doc(t, m)).toMatchObject({ liveTailText: "Deux.\n\nTrois, et quatre.", text: "Un.\n\nDeux.\n\nTrois, et quatre." });
    expect(await shown(t, ids, m)).toEqual(["Un.", "Deux.\n\nTrois, et quatre."]);
  });

  // CODEX 0.106.0 PASS 8: a late write lands while the terminal's wait is still open — the
  // wait's release must not drop it.
  test("a late final and a late completion during the terminal's wait survive its release", async () => {
    for (const kind of ["final", "completion"] as const) {
      const t = convexTest(schema, modules);
      const ids = await seed(t);
      const m = await startLive(t, ids.chatId);
      await delta(t, m, "Recorded.\n\nTail.");
      await final(t, m, { text: "Tail.", rows: mk(3, [R, 3]) });
      expect((await doc(t, m))?.pendingTail).toBe("Tail.");
      if (kind === "final") {
        expect(
          await t.mutation(internal.stream.appendLateFinal, {
            chatId: ids.chatId,
            runId: R,
            messageId: m,
            text: "C",
            turnSessionKey: SK,
            boundInstanceName: "prod",
          } as never),
        ).toBe(m);
      } else {
        expect(
          await t.mutation(internal.stream.completeSettledText, { messageId: m, runId: R, text: "Tail. More.", boundInstanceName: "prod" } as never),
        ).toBe(true);
      }
      await apply(t, ids.chatId, [assistantRow("a3", 3, "Recorded.")]);
      const d = await doc(t, m);
      expect(d?.pendingTail, kind).toBeUndefined();
      expect(d?.liveTailText, kind).toBe(kind === "final" ? "Tail.\n\nC" : "Tail. More.");
      expect(await shown(t, ids, m), kind).toEqual(["Recorded.", kind === "final" ? "Tail.\n\nC" : "Tail. More."]);
    }
  });

  test("a late completion before any row shown is kept, and stays kept when a row lands (codex pass 12)", async () => {
    const t = convexTest(schema, modules);
    const ids = await seed(t);
    const m = await startLive(t, ids.chatId);
    await delta(t, m, "Partiel");
    await t.mutation(internal.stream.finalize, {
      messageId: m,
      status: "error",
      text: "",
      error: "lifecycle",
      expectedRunId: R,
      boundInstanceName: "prod",
      tail: true,
    } as never);
    expect(await t.mutation(internal.stream.completeSettledText, { messageId: m, runId: R, text: "Partiel fin", boundInstanceName: "prod" } as never)).toBe(true);
    expect(await doc(t, m)).toMatchObject({ text: "Partiel fin" });
    await apply(t, ids.chatId, [assistantRow("a3", 3, "Autre.")]);
    expect((await doc(t, m))?.text).toBe("Partiel fin");
  });
});

describe("the cumulative mode stays as it was", () => {
  test("an older bridge (no `tail`): no queue state, the rows' prefix told by the SPA as before", async () => {
    const t = convexTest(schema, modules);
    const ids = await seed(t);
    const m = await startLive(t, ids.chatId);
    await t.mutation(internal.stream.setSnapshot, { messageId: m, text: "A.", expectedRunId: R, boundInstanceName: "prod" } as never);
    await apply(t, ids.chatId, [assistantRow("a3", 3, "A.")]);
    await t.mutation(internal.stream.setSnapshot, { messageId: m, text: "A.\n\nB", expectedRunId: R, boundInstanceName: "prod" } as never);
    const d = await doc(t, m);
    expect(d?.liveTail).toBeUndefined();
    expect(d?.liveRowsSeq).toBeUndefined();
    const row = await liveRow(t, m);
    expect(row?.liveTail).toBeUndefined();
    expect(row?.text).toBe("A.\n\nB");
    const view = ((await t.withIdentity({ subject: ids.userId }).query(api.messages.listByChat, { chatId: ids.chatId as string })) as unknown as View[]).find(
      (x) => x._id === m,
    )!;
    expect(view.liveTail).toBeUndefined();
    expect(view.activeRows?.text).toBe("A.");
    expect(view.activeRows?.tail).toBeUndefined();
  });

  test("a write without `tail` after queue writes (the bridge rolled back): back to cumulative, the wait applied", async () => {
    const t = convexTest(schema, modules);
    const ids = await seed(t);
    const m = await startLive(t, ids.chatId);
    await delta(t, m, "A.");
    await snap(t, m, "", mk(3, [R, 3]));
    expect((await liveRow(t, m))?.pendingText).toBe("");
    await t.mutation(internal.stream.setSnapshot, { messageId: m, text: "A.\n\nB", expectedRunId: R, boundInstanceName: "prod" } as never);
    const row = await liveRow(t, m);
    expect(row?.liveTail).toBeUndefined();
    expect(row?.pendingText).toBeUndefined();
    expect(row?.pendingRowsNeeded).toBeUndefined();
    expect(row?.text).toBe("A.\n\nB");
    const d = await doc(t, m);
    expect(d?.liveTail).toBeUndefined();
    expect(d?.liveRowsSeq).toBeUndefined();
  });
});

// Codex 0.105.1 pass 7 (P7-H), in queue mode: a deleted later segment of a late-linked
// answer, its cut not read yet. The rows past the last cut known cannot be told apart; a queue
// segment shows nothing ambiguous until the cut is read.
describe("a closed queue segment beside a deleted one whose cut is not read", () => {
  const C = "webchat-client";
  const X = "exec-run";
  const C2 = "webchat-steer";
  const xOver = { terminals: [{ runId: X, status: "completed", at: Date.now() }], hasActiveRun: false, activeRunIds: [] };
  test("never the deleted text; the kept row once the cut is read", async () => {
    vi.useFakeTimers();
    try {
      const t = convexTest(schema, modules);
      const ids = await seed(t);
      const first = await startLive(t, ids.chatId, C);
      await delta(t, first, "avant", C);
      await t.mutation(internal.stream.linkRunBubble, { messageId: first, clientRunId: C, runId: X, boundInstanceName: "prod" });
      const second = await cut(t, first, await steeredInput(t, ids, C2));
      await delta(t, second, "après", C);
      await final(t, second, { text: "après" }, C);
      await t.withIdentity({ subject: `${ids.userId}|session` }).mutation(api.messages.deleteMessage, { messageId: second });
      await t.finishAllScheduledFunctions(vi.runAllTimers);
      await apply(t, ids.chatId, [assistantRow("a3", 3, "avant", X), assistantRow("a5", 5, "après", X)], xOver);
      await t.finishAllScheduledFunctions(vi.runAllTimers);
      expect((await shown(t, ids, first))!.join("|")).not.toContain("après");
      await apply(t, ids.chatId, [steerRow(4, C2, X)], xOver);
      await t.finishAllScheduledFunctions(vi.runAllTimers);
      expect(await shown(t, ids, first)).toEqual(["avant"]);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("a bubble the bridge resumes into the queue mode", () => {
  test("streamed cumulatively with its rows, then the resume's `replace`: every row shown, the queue after them", async () => {
    const t = convexTest(schema, modules);
    const ids = await seed(t);
    const m = await startLive(t, ids.chatId);
    await t.mutation(internal.stream.setSnapshot, { messageId: m, text: "Un.\n\nDeux.\n\nTr", expectedRunId: R, boundInstanceName: "prod" } as never);
    await apply(t, ids.chatId, [assistantRow("a3", 3, "Un."), assistantRow("a4", 4, "Deux.")]);
    await snap(t, m, "Tr");
    expect(await shown(t, ids, m)).toEqual(["Un.", "Deux.", "Tr"]);
    expect(await doc(t, m)).toMatchObject({ liveTail: true, liveRowsSeq: 4 });
  });
});

// An ANNOUNCE MERGE in queue mode (stream.ts `reopenParentForAnnounce`): the parent's reply is
// the bubble's LEAD — first, then the delivery's rows, then its live text.
describe("an announce merge in queue mode keeps the parent's reply first", () => {
  const CHILD_KEY = "agent:files:subagent:9af5b6c1-d161-4994-a5df-6e256c5b4336";
  const ANNOUNCE = `announce:v1:${CHILD_KEY}:650150d5-fa3d-4c7c-825c-e6684997f82d`;
  const PARENT = "La tâche est lancée.";
  test("resumed merge: the lead, the delivery's rows, its live text — then stored in that order", async () => {
    const t = convexTest(schema, modules);
    const ids = await seed(t);
    const parentId = await t.run(async (ctx) => {
      const id = await ctx.db.insert("messages", {
        chatId: ids.chatId,
        userId: ids.userId,
        role: "assistant" as const,
        status: "error" as const,
        text: `${PARENT}\n\nRésultat par`,
        runId: ANNOUNCE,
        mergedAnnounceRuns: [ANNOUNCE],
        mergedIntoTurn: true,
        announcePrefix: PARENT,
        turnSessionKey: SK,
        boundInstance: "prod",
        finalizedAt: 2000,
        updatedAt: 2000,
      });
      await ctx.db.insert("subAgents", {
        chatId: ids.chatId,
        parentMessageId: id,
        anchorExact: true,
        childSessionKey: CHILD_KEY,
        status: "done" as const,
        createdAt: 1500,
        updatedAt: 2500,
      });
      return id;
    });
    const reopened = await t.mutation(internal.stream.startAssistant, {
      chatId: ids.chatId,
      runId: ANNOUNCE,
      turnSessionKey: SK,
      boundInstanceName: "prod",
    } as never);
    expect(reopened).toBe(parentId);
    const active = { activeRunIds: [ANNOUNCE] };
    await delta(t, parentId, "Résultat.", ANNOUNCE);
    expect(await shown(t, ids, parentId)).toEqual([PARENT, "Résultat."]);
    await apply(t, ids.chatId, [assistantRow("d5", 5, "Résultat.", ANNOUNCE)], active);
    expect(await shown(t, ids, parentId)).toEqual([PARENT, "Résultat."]);
    await snap(t, parentId, "", mk(5, [ANNOUNCE, 5]), { runId: ANNOUNCE });
    expect(await shown(t, ids, parentId)).toEqual([PARENT, "Résultat."]);
    await delta(t, parentId, "Fin.", ANNOUNCE);
    expect(await shown(t, ids, parentId)).toEqual([PARENT, "Résultat.", "Fin."]);
    await final(t, parentId, { text: "Fin.", retired: true, rows: mk(5, [ANNOUNCE, 5]) }, ANNOUNCE);
    expect(await shown(t, ids, parentId)).toEqual([PARENT, "Résultat.", "Fin."]);
    expect(await doc(t, parentId)).toMatchObject({ status: "complete", text: `${PARENT}\n\nRésultat.\n\nFin.`, queueLead: PARENT });
  });
});

describe("the opening `tail` write", () => {
  test.each([false, true])("an empty snapshot (replace %s): the mode entered, nothing else moves", async (replace) => {
    const t = convexTest(schema, modules);
    const ids = await seed(t);
    const m = await startLive(t, ids.chatId);
    await snap(t, m, "", undefined, { replace });
    const row = await liveRow(t, m);
    expect(row).toMatchObject({ text: "", liveTail: true });
    expect(row?.pendingText).toBeUndefined();
    expect(row?.refusedText).toBeUndefined();
    const d = await doc(t, m);
    expect(d).toMatchObject({ status: "streaming", liveTail: true });
    expect(d?.liveRowsSeq).toBeUndefined();
    expect(await shown(t, ids, m)).toEqual([]);
    await delta(t, m, "Un.");
    await apply(t, ids.chatId, [assistantRow("a3", 3, "Un.")]);
    await snap(t, m, "", mk(3, [R, 3]));
    expect(await shown(t, ids, m)).toEqual(["Un."]);
    expect((await doc(t, m))?.liveRowsSeq).toBe(3);
  });
});

// CODEX 0.106.0 PASS 1 — the bounds of a queue bubble's rows and of its stored text.
describe("a queue bubble's rows and stored text stay within Convex's bounds", () => {
  /** `n` assistant rows of `bytes` characters each, stored as the projection stores them. */
  async function bigRows(t: T, chatId: Id<"chats">, n: number, chars: number) {
    for (let i = 0; i < n; i++) {
      await t.run(async (ctx) => {
        const rowId = await ctx.db.insert("transcriptRows", {
          chatId,
          instanceName: "prod",
          sessionKey: SK,
          sessionId: "s-1",
          entryId: `big${i}`,
          seq: 10 + i,
          role: "assistant",
          runId: R,
          hidden: false,
          visible: true,
          textSig: `sig${i}`,
          updatedAt: 1,
        });
        await ctx.db.insert("transcriptRowTexts", { chatId, rowId, text: String.fromCharCode(97 + (i % 26)).repeat(chars), updatedAt: 1 });
      });
    }
  }

  test("24 rows of 700 kB: the terminal settles under the real transaction limits", async () => {
    const t = convexTest({ schema, modules, transactionLimits: true });
    const ids = await seed(t);
    const m = await startLive(t, ids.chatId);
    await delta(t, m, "Fin.");
    await bigRows(t, ids.chatId, 24, 700_000);
    await final(t, m, { text: "Fin.", rows: mk(40) });
    const d = await doc(t, m);
    expect(d?.status).toBe("complete");
    expect(new TextEncoder().encode(d!.text).length).toBeLessThanOrEqual(768 * 1024);
  }, 120_000);

  test("two rows of 600 000 characters: the stored text stays inside one document", async () => {
    const t = convexTest({ schema, modules, transactionLimits: true });
    const ids = await seed(t);
    const m = await startLive(t, ids.chatId);
    await delta(t, m, "Fin.");
    await bigRows(t, ids.chatId, 2, 600_000);
    await final(t, m, { text: "Fin.", rows: mk(20) });
    const d = await doc(t, m);
    expect(d?.status).toBe("complete");
    expect(new TextEncoder().encode(d!.text).length).toBeLessThanOrEqual(768 * 1024);
  }, 120_000);

  // CODEX 0.106.0 PASS 2 [high]: the bridge's reader turns a reply over its text bound into
  // a text block marked `omitted` — the row gets a content signature, but no text.
  test("a needed row whose text block was omitted (over the bound) keeps the live text", async () => {
    const t = convexTest(schema, modules);
    const ids = await seed(t);
    const m = await startLive(t, ids.chatId);
    await delta(t, m, "Très long texte.");
    await apply(t, ids.chatId, [
      { entryId: "a3", seq: 3, role: "assistant", runId: R, hidden: false, visible: true, blocks: [{ type: "text", omitted: true }] },
    ]);
    const row = await t.run((ctx) => ctx.db.query("transcriptRows").filter((q) => q.eq(q.field("entryId"), "a3")).first());
    expect(row?.textSig).toBeDefined();
    expect(row?.textStored).toBeUndefined();
    await snap(t, m, "", mk(3, [R, 3]));
    expect(await shown(t, ids, m)).toEqual(["Très long texte."]);
    expect((await liveRow(t, m))?.pendingText).toBe("");
  });

  test("a needed row stored WITHOUT its text keeps the live text: the wait holds until the text lands", async () => {
    const t = convexTest(schema, modules);
    const ids = await seed(t);
    const m = await startLive(t, ids.chatId);
    await delta(t, m, "Long texte.");
    // The identity alone (the bridge omits a text over its bound).
    await apply(t, ids.chatId, [{ entryId: "a3", seq: 3, role: "assistant", runId: R, hidden: false, visible: true }]);
    await snap(t, m, "", mk(3, [R, 3]));
    expect(await shown(t, ids, m)).toEqual(["Long texte."]);
    expect((await liveRow(t, m))?.pendingText).toBe("");
    await apply(t, ids.chatId, [assistantRow("a3", 3, "Long texte.")]);
    expect(await shown(t, ids, m)).toEqual(["Long texte."]);
    expect((await liveRow(t, m))?.pendingText).toBeUndefined();
  });
});

describe("a bubble the bridge resumes into the queue mode WITH a repère (codex 0.106.0 pass 1)", () => {
  test("its first `replace` waits for the rows it names, then shows them before the queue", async () => {
    const t = convexTest(schema, modules);
    const ids = await seed(t);
    const m = await startLive(t, ids.chatId);
    await t.mutation(internal.stream.setSnapshot, { messageId: m, text: "Un.\n\nDeux", expectedRunId: R, boundInstanceName: "prod" } as never);
    await snap(t, m, "Deux", mk(3, [R, 3]));
    expect(await shown(t, ids, m)).toEqual(["Un.\n\nDeux"]);
    await apply(t, ids.chatId, [assistantRow("a3", 3, "Un.")]);
    expect(await shown(t, ids, m)).toEqual(["Un.", "Deux"]);
    expect((await doc(t, m))?.liveRowsSeq).toBe(3);
  });
});

describe("a settled queue bubble read by a tab on an older SPA (codex 0.106.0 pass 1)", () => {
  test("served as its stored text — its rows then its own text — with no active view an older SPA would read alone", async () => {
    const t = convexTest(schema, modules);
    const ids = await seed(t);
    const m = await startLive(t, ids.chatId);
    await delta(t, m, "Un.");
    await apply(t, ids.chatId, [assistantRow("a3", 3, "Un.")]);
    await snap(t, m, "", mk(3, [R, 3]));
    await delta(t, m, "Deux.");
    await final(t, m, { text: "Deux.", rows: mk(3, [R, 3]) });
    const v = ((await t.withIdentity({ subject: ids.userId }).query(api.messages.listByChat, { chatId: ids.chatId as string })) as unknown as View[]).find(
      (x) => x._id === m,
    )!;
    expect(v.status).toBe("complete");
    // An older SPA ignores `activeRows` on a settled bubble and reads `text`: all of it.
    expect(v.rowLayout).toBeUndefined();
    expect(v.text).toBe("Un.\n\nDeux.");
    // This SPA reads the rows — with their layout, its files and reasoning — and the bubble's
    // own text apart, whole (codex 0.106.0 pass 4).
    expect(v.activeRows).toMatchObject({ text: "Un.", tail: "Deux.", persisted: [] });
    expect(v.activeRows?.rowLayout?.map((r) => r.entryId)).toEqual(["a3"]);
  });
});

// CODEX 0.106.0 PASS 2 [high]: a settled queue bubble kept its own text twice (the composed
// `text` and `liveTailText`) — a 600 000-character reply made a document over 1 MiB, the
// terminal was refused and the bubble stayed open.
describe("a settled queue bubble's two texts fit one document", () => {
  test("a 600 000-character reply with no row: settled, its text kept once", async () => {
    const t = convexTest({ schema, modules, transactionLimits: true });
    const ids = await seed(t);
    const m = await startLive(t, ids.chatId);
    const big = "x".repeat(600_000);
    await snap(t, m, big, mk(1));
    await final(t, m, { text: big, rows: mk(1) });
    const d = await doc(t, m);
    expect(d?.status).toBe("complete");
    expect(d?.text).toBe(big);
    expect(d?.liveTailText).toBeUndefined();
  }, 120_000);

  // The own text stays under QUEUE_MAX_TEXT_BYTES (past it, the bubble leaves the queue mode).
  test("a 350 000-character reply after a 600 000-character row: its own text whole, the composed copy cut to fit", async () => {
    const t = convexTest({ schema, modules, transactionLimits: true });
    const ids = await seed(t);
    const m = await startLive(t, ids.chatId);
    const own = "y".repeat(350_000);
    await t.run(async (ctx) => {
      const rowId = await ctx.db.insert("transcriptRows", {
        chatId: ids.chatId,
        instanceName: "prod",
        sessionKey: SK,
        sessionId: "s-1",
        entryId: "big",
        seq: 3,
        role: "assistant",
        runId: R,
        hidden: false,
        visible: true,
        textSig: "sig",
        textStored: true as const,
        updatedAt: 1,
      });
      await ctx.db.insert("transcriptRowTexts", { chatId: ids.chatId, rowId, text: "z".repeat(600_000), updatedAt: 1 });
    });
    await snap(t, m, own, mk(3, [R, 3]));
    await final(t, m, { text: own, rows: mk(3, [R, 3]) });
    const d = await doc(t, m);
    expect(d?.status).toBe("complete");
    expect(d?.liveTailText).toBe(own);
    const bytes = new TextEncoder().encode(d!.text).length + new TextEncoder().encode(d!.liveTailText!).length;
    expect(bytes).toBeLessThanOrEqual(900 * 1024);
  }, 120_000);
});

// CODEX 0.106.0 PASS 3 [high]: a tool owner row and its text segment share one `seq`; the
// text is the segment's. Whichever was stored first, the wait is released by the text.
describe("an owner row and its text segment at one seq", () => {
  const owner: Row = {
    entryId: "own3",
    seq: 3,
    role: "assistant",
    runId: R,
    hidden: false,
    visible: true,
    toolCallIds: ["c1"],
    blocks: [{ type: "tool", toolCallId: "c1", name: "exec", status: "call" }],
  };
  const segment: Row = { ...assistantRow("seg3", 3, "Texte du segment."), streamSegment: true, segmentOrder: 0 };
  test.each([
    ["the owner stored first", [owner, segment]],
    ["the segment stored first", [segment, owner]],
  ])("%s: the wait is released", async (_name, rows) => {
    const t = convexTest(schema, modules);
    const ids = await seed(t);
    const m = await startLive(t, ids.chatId);
    await delta(t, m, "Texte du segment.");
    await snap(t, m, "", mk(3, [R, 3]));
    for (const r of rows as Row[]) await apply(t, ids.chatId, [r]);
    expect((await liveRow(t, m))?.pendingText).toBeUndefined();
    expect((await doc(t, m))?.liveRowsSeq).toBe(3);
  });
});

// CODEX 0.106.0 PASS 3 [high]: the bound of one document counts every text it holds.
describe("every text a queue bubble's document holds fits its bound", () => {
  async function storedRow(t: T, chatId: Id<"chats">, seq: number, text: string) {
    await t.run(async (ctx) => {
      const rowId = await ctx.db.insert("transcriptRows", {
        chatId,
        instanceName: "prod",
        sessionKey: SK,
        sessionId: "s-1",
        entryId: `r${seq}`,
        seq,
        role: "assistant",
        runId: R,
        hidden: false,
        visible: true,
        textSig: `sig${seq}`,
        textStored: true as const,
        updatedAt: 1,
      });
      await ctx.db.insert("transcriptRowTexts", { chatId, rowId, text, updatedAt: 1 });
    });
  }

  test("a live wait whose two texts would not fit: the next text is shown at once, the write accepted", async () => {
    const t = convexTest({ schema, modules, transactionLimits: true });
    const ids = await seed(t);
    const m = await startLive(t, ids.chatId);
    await snap(t, m, "a".repeat(600_000), mk(1));
    await snap(t, m, "b".repeat(500_000), mk(3, [R, 3]));
    const row = await liveRow(t, m);
    expect(row?.pendingText).toBeUndefined();
    expect(row?.text.length).toBe(500_000);
  }, 120_000);

  test("a settled bubble with rows, its own text and a wait: the terminal settles it", async () => {
    const t = convexTest({ schema, modules, transactionLimits: true });
    const ids = await seed(t);
    const m = await startLive(t, ids.chatId);
    await storedRow(t, ids.chatId, 3, "z".repeat(300_000));
    await snap(t, m, "y".repeat(300_000), mk(3, [R, 3]));
    expect((await doc(t, m))?.liveRowsSeq).toBe(3);
    await final(t, m, { text: "w".repeat(300_000), rows: mk(4, [R, 3], [R, 4]) });
    const d = await doc(t, m);
    expect(d?.status).toBe("complete");
    expect(d?.pendingTail?.length).toBe(300_000);
    const bytes = [d!.text, d!.liveTailText ?? "", d!.pendingTail ?? ""].reduce((n, s) => n + new TextEncoder().encode(s).length, 0);
    expect(bytes).toBeLessThanOrEqual(900 * 1024);
  }, 120_000);
});

describe("a delta behind a wait respects the document's bound (codex 0.106.0 pass 4)", () => {
  // Two texts of at most QUEUE_MAX_TEXT_BYTES each fit MAX_WAIT_TEXTS_BYTES: past it, the
  // bubble has left the queue mode, and its writes are cumulative ones.
  test("600 kB shown, then 150 kB, then a 300 kB delta: out of the queue mode, every write accepted", async () => {
    const t = convexTest({ schema, modules, transactionLimits: true });
    const ids = await seed(t);
    const m = await startLive(t, ids.chatId);
    await snap(t, m, "a".repeat(600_000), mk(1));
    expect((await liveRow(t, m))?.liveTailOff).toBe(true);
    await snap(t, m, "b".repeat(150_000), mk(3, [R, 3]));
    expect((await liveRow(t, m))?.pendingText).toBeUndefined();
    await delta(t, m, "c".repeat(300_000));
    const row = await liveRow(t, m);
    expect(row?.pendingText).toBeUndefined();
    expect(row?.text).toBe("b".repeat(150_000) + "c".repeat(300_000));
  }, 120_000);
});

describe("an announce merge settled in error keeps two copies of its parent reply within the bound (codex 0.106.0 pass 4)", () => {
  test("a 400 kB parent reply and a 100 kB own text: the error terminal settles it", async () => {
    const CHILD_KEY = "agent:files:subagent:9af5b6c1-d161-4994-a5df-6e256c5b4336";
    const ANNOUNCE = `announce:v1:${CHILD_KEY}:650150d5-fa3d-4c7c-825c-e6684997f82d`;
    const PARENT = "p".repeat(400_000);
    const t = convexTest({ schema, modules, transactionLimits: true });
    const ids = await seed(t);
    const parentId = await t.run(async (ctx) => {
      const id = await ctx.db.insert("messages", {
        chatId: ids.chatId,
        userId: ids.userId,
        role: "assistant" as const,
        status: "error" as const,
        text: `${PARENT}\n\nRésultat par`,
        runId: ANNOUNCE,
        mergedAnnounceRuns: [ANNOUNCE],
        mergedIntoTurn: true,
        announcePrefix: PARENT,
        turnSessionKey: SK,
        boundInstance: "prod",
        finalizedAt: 2000,
        updatedAt: 2000,
      });
      await ctx.db.insert("subAgents", {
        chatId: ids.chatId,
        parentMessageId: id,
        anchorExact: true,
        childSessionKey: CHILD_KEY,
        status: "done" as const,
        createdAt: 1500,
        updatedAt: 2500,
      });
      return id;
    });
    const reopened = await t.mutation(internal.stream.startAssistant, { chatId: ids.chatId, runId: ANNOUNCE, turnSessionKey: SK, boundInstanceName: "prod" } as never);
    expect(reopened).toBe(parentId);
    await delta(t, parentId, "Résultat.", ANNOUNCE);
    await apply(t, ids.chatId, [assistantRow("d5", 5, "Résultat.", ANNOUNCE)], { activeRunIds: [ANNOUNCE] });
    const own = "o".repeat(100_000);
    await snap(t, parentId, own, mk(5, [ANNOUNCE, 5]), { runId: ANNOUNCE });
    expect((await doc(t, parentId))?.liveTail).toBe(true);
    await t.mutation(internal.stream.finalize, {
      messageId: parentId,
      status: "error",
      text: own,
      error: "provider failed",
      expectedRunId: ANNOUNCE,
      boundInstanceName: "prod",
      tail: true,
      rows: mk(5, [ANNOUNCE, 5]),
    } as never);
    const d = await doc(t, parentId);
    expect(d?.status).toBe("error");
    const bytes = [d!.text, d!.liveTailText ?? "", d!.queueLead ?? "", d!.announcePrefix ?? "", d!.pendingTail ?? ""].reduce(
      (n, s) => n + new TextEncoder().encode(s).length,
      0,
    );
    expect(bytes).toBeLessThanOrEqual(900 * 1024);
  }, 120_000);
});

describe("a streaming queue bubble read by a tab on an older SPA (codex 0.106.0 pass 4)", () => {
  test("no row text is given to reduce the live text by: the queue is never cut", async () => {
    const t = convexTest(schema, modules);
    const ids = await seed(t);
    const m = await startLive(t, ids.chatId);
    await delta(t, m, "A");
    await apply(t, ids.chatId, [assistantRow("a3", 3, "A")]);
    await snap(t, m, "A suite", mk(3, [R, 3]));
    const v = ((await t.withIdentity({ subject: ids.userId }).query(api.messages.listByChat, { chatId: ids.chatId as string })) as unknown as View[]).find(
      (x) => x._id === m,
    )!;
    expect(v.status).toBe("streaming");
    expect(v.activeRows?.persisted).toEqual([]);
  });
});

// CODEX 0.106.0 PASS 5 — the steer cut of an announce merge in queue mode.
describe("the steer cut of a queue-mode announce merge", () => {
  const CHILD_KEY = "agent:files:subagent:9af5b6c1-d161-4994-a5df-6e256c5b4336";
  const ANNOUNCE = `announce:v1:${CHILD_KEY}:650150d5-fa3d-4c7c-825c-e6684997f82d`;
  async function reopenedMerge(t: T, ids: Ids, parent: string) {
    const parentId = await t.run(async (ctx) => {
      const id = await ctx.db.insert("messages", {
        chatId: ids.chatId,
        userId: ids.userId,
        role: "assistant" as const,
        status: "error" as const,
        text: `${parent}\n\nRésultat par`,
        runId: ANNOUNCE,
        mergedAnnounceRuns: [ANNOUNCE],
        mergedIntoTurn: true,
        announcePrefix: parent,
        turnSessionKey: SK,
        boundInstance: "prod",
        finalizedAt: 2000,
        updatedAt: 2000,
      });
      await ctx.db.insert("subAgents", {
        chatId: ids.chatId,
        parentMessageId: id,
        anchorExact: true,
        childSessionKey: CHILD_KEY,
        status: "done" as const,
        createdAt: 1500,
        updatedAt: 2500,
      });
      return id;
    });
    expect(await t.mutation(internal.stream.startAssistant, { chatId: ids.chatId, runId: ANNOUNCE, turnSessionKey: SK, boundInstanceName: "prod" } as never)).toBe(parentId);
    return parentId;
  }
  const cutMerge = async (t: T, m: Id<"messages">, after: Id<"messages">) =>
    (await t.mutation(internal.stream.splitSegment, { messageId: m, afterMessageId: after, text: "", boundInstanceName: "prod", tail: true } as never)) as Id<"messages">;

  test("a queue text that begins like the parent's reply is carried whole", async () => {
    const t = convexTest(schema, modules);
    const ids = await seed(t);
    const m = await reopenedMerge(t, ids, "OK");
    await snap(t, m, "OK\n\nDétails", mk(1), { runId: ANNOUNCE });
    await apply(t, ids.chatId, [steerRow(3, "s1", ANNOUNCE)], { activeRunIds: [ANNOUNCE] });
    const next = await cutMerge(t, m, await steeredInput(t, ids, "s1"));
    expect((await liveRow(t, next))?.text).toBe("OK\n\nDétails");
  });

  // CODEX 0.106.0 PASS 6: a Stop (a terminal with no text, outside the bridge's queue
  // terminal) keeps the live text as it is — taken off its lead when it entered the queue.
  test("a Stop on a queue text that begins like the parent's reply keeps it whole", async () => {
    const t = convexTest(schema, modules);
    const ids = await seed(t);
    const m = await reopenedMerge(t, ids, "OK");
    await snap(t, m, "OK\n\nDétails", mk(1), { runId: ANNOUNCE });
    await t.mutation(internal.stream.finalize, {
      messageId: m,
      status: "complete",
      expectedRunId: ANNOUNCE,
      boundInstanceName: "prod",
    } as never);
    const d = await doc(t, m);
    expect(d?.liveTailText).toBe("OK\n\nDétails");
  });

  // CODEX 0.106.0 PASS 7: the settled document keeps the lead, the text shown and the wait —
  // past its bound, the wait is applied at the terminal.
  test("a 400 kB parent reply, 350 kB shown and 350 kB waiting: the Stop settles within one document", async () => {
    const t = convexTest({ schema, modules, transactionLimits: true });
    const ids = await seed(t);
    const m = await reopenedMerge(t, ids, "p".repeat(400_000));
    await snap(t, m, "s".repeat(350_000), mk(1), { runId: ANNOUNCE });
    await snap(t, m, "w".repeat(350_000), mk(5, [ANNOUNCE, 5]), { runId: ANNOUNCE });
    expect((await liveRow(t, m))?.pendingText?.length).toBe(350_000);
    await t.mutation(internal.stream.finalize, { messageId: m, status: "complete", expectedRunId: ANNOUNCE, boundInstanceName: "prod" } as never);
    const d = await doc(t, m);
    expect(d?.status).toBe("complete");
    expect(d?.pendingTail).toBeUndefined();
    expect(d?.liveTailText).toBe("w".repeat(350_000));
    const bytes = [d!.text, d!.liveTailText ?? "", d!.queueLead ?? "", d!.announcePrefix ?? "", d!.pendingTail ?? ""].reduce(
      (n, x) => n + new TextEncoder().encode(x).length,
      0,
    );
    expect(bytes).toBeLessThanOrEqual(900 * 1024);
  }, 120_000);

  // CODEX 0.106.0 PASS 11: no row composes it, and its stored text is cut to fit — the view
  // gives its own text and its lead whole.
  test("a 300 KiB parent reply, no row, a 350 KiB completion: both shown whole", async () => {
    const t = convexTest({ schema, modules, transactionLimits: true });
    const ids = await seed(t);
    const parent = "p".repeat(300 * 1024);
    const m = await reopenedMerge(t, ids, parent);
    await snap(t, m, "Début.", mk(0), { runId: ANNOUNCE });
    await t.mutation(internal.stream.finalize, {
      messageId: m,
      status: "complete",
      text: "Début.",
      expectedRunId: ANNOUNCE,
      boundInstanceName: "prod",
      tail: true,
      rows: mk(0),
    } as never);
    const own = "Début." + "q".repeat(350 * 1024);
    expect(
      await t.mutation(internal.stream.completeSettledText, { messageId: m, runId: ANNOUNCE, text: own, boundInstanceName: "prod", tail: true } as never),
    ).toBe(true);
    expect(await shown(t, ids, m)).toEqual([parent, own]);
  }, 120_000);

  // CODEX 0.106.0 PASS 13: the stored copy is cut to fit beside the texts it duplicates; an
  // export (whose rows drop the queue fields) gets the whole answer.
  test("a 200 KiB parent reply, a 300 KiB queue ending « FINISH!! »: the export carries it whole", async () => {
    const t = convexTest({ schema, modules, transactionLimits: true });
    const ids = await seed(t);
    const parent = "p".repeat(200 * 1024);
    const m = await reopenedMerge(t, ids, parent);
    const own = "q".repeat(300 * 1024) + "FINISH!!";
    await snap(t, m, own, mk(0), { runId: ANNOUNCE });
    await t.mutation(internal.stream.finalize, {
      messageId: m,
      status: "complete",
      text: own,
      expectedRunId: ANNOUNCE,
      boundInstanceName: "prod",
      tail: true,
      rows: mk(0),
    } as never);
    const d = await doc(t, m);
    expect(d?.liveTailText).toBe(own);
    expect(d?.text.endsWith("FINISH!!")).toBe(false);
    const page = (await t
      .withIdentity({ subject: ids.userId })
      .query(api.archiveExport.exportChatSection, { chatId: ids.chatId, section: "messages" })) as { rows: Array<{ text?: string }> };
    const exported = page.rows.find((r) => typeof r.text === "string" && r.text.startsWith("ppp"));
    expect(exported?.text).toBe(`${parent}\n\n${own}`);
    // …and a fork branched at it: its copy is the whole answer too.
    const { chatId: forkId } = (await t.withIdentity({ subject: ids.userId }).mutation(api.chatFork.forkChat, { branchMessageId: m })) as { chatId: string };
    const copied = await t.run((ctx) =>
      ctx.db
        .query("messages")
        .withIndex("by_chat", (q) => q.eq("chatId", forkId as Id<"chats">))
        .collect(),
    );
    expect(copied.find((c) => c.role === "assistant")?.text).toBe(`${parent}\n\n${own}`);
  }, 120_000);

  // CODEX 0.106.0 PASS 14: an EMPTY own text — the cut is stated, never guessed from the text.
  test("a 300 KiB parent reply, two 225 KiB rows, no text of its own: the export carries it whole", async () => {
    const t = convexTest({ schema, modules, transactionLimits: true });
    const ids = await seed(t);
    const parent = "p".repeat(300 * 1024);
    const m = await reopenedMerge(t, ids, parent);
    const r1 = "a".repeat(225 * 1024);
    const r2 = "b".repeat(225 * 1024);
    await apply(t, ids.chatId, [assistantRow("d1", 1, r1, ANNOUNCE), assistantRow("d2", 2, r2, ANNOUNCE)], { activeRunIds: [ANNOUNCE] });
    await snap(t, m, "", mk(2, [ANNOUNCE, 1], [ANNOUNCE, 2]), { runId: ANNOUNCE });
    await t.mutation(internal.stream.finalize, {
      messageId: m,
      status: "complete",
      text: "",
      expectedRunId: ANNOUNCE,
      boundInstanceName: "prod",
      tail: true,
      rows: mk(2, [ANNOUNCE, 1], [ANNOUNCE, 2]),
    } as never);
    expect((await doc(t, m))?.queueTextCut).toBe(true);
    const page = (await t
      .withIdentity({ subject: ids.userId })
      .query(api.archiveExport.exportChatSection, { chatId: ids.chatId, section: "messages" })) as { rows: Array<{ text?: string }> };
    const exported = page.rows.find((r) => typeof r.text === "string" && r.text.startsWith("ppp"));
    expect(exported?.text).toBe(`${parent}\n\n${r1}\n\n${r2}`);
  }, 120_000);

  // CODEX 0.106.0 PASS 15: the whole answer (800 KiB) is over the STORED copy's bound, not over
  // a copy's alone in its document.
  test("two 250 KiB rows, a 300 KiB own text ending « FINISH!! »: the export and the fork carry it whole", async () => {
    const t = convexTest({ schema, modules, transactionLimits: true });
    const ids = await seed(t);
    const m = await reopenedMerge(t, ids, "OK");
    const r1 = "a".repeat(250 * 1024);
    const r2 = "b".repeat(250 * 1024);
    const own = "q".repeat(300 * 1024) + "FINISH!!";
    await apply(t, ids.chatId, [assistantRow("d1", 1, r1, ANNOUNCE), assistantRow("d2", 2, r2, ANNOUNCE)], { activeRunIds: [ANNOUNCE] });
    await snap(t, m, own, mk(2, [ANNOUNCE, 1], [ANNOUNCE, 2]), { runId: ANNOUNCE });
    await t.mutation(internal.stream.finalize, {
      messageId: m,
      status: "complete",
      text: own,
      expectedRunId: ANNOUNCE,
      boundInstanceName: "prod",
      tail: true,
      rows: mk(2, [ANNOUNCE, 1], [ANNOUNCE, 2]),
    } as never);
    expect((await doc(t, m))?.queueTextCut).toBe(true);
    const whole = `OK\n\n${r1}\n\n${r2}\n\n${own}`;
    const page = (await t
      .withIdentity({ subject: ids.userId })
      .query(api.archiveExport.exportChatSection, { chatId: ids.chatId, section: "messages" })) as { rows: Array<{ text?: string }> };
    expect(page.rows.find((r) => typeof r.text === "string" && r.text.startsWith("OK\n\naaa"))?.text).toBe(whole);
    const { chatId: forkId } = (await t.withIdentity({ subject: ids.userId }).mutation(api.chatFork.forkChat, { branchMessageId: m })) as { chatId: string };
    const copied = await t.run((ctx) =>
      ctx.db
        .query("messages")
        .withIndex("by_chat", (q) => q.eq("chatId", forkId as Id<"chats">))
        .collect(),
    );
    expect(copied.find((c) => c.role === "assistant")?.text).toBe(whole);
  }, 180_000);

  test("a 400 kB parent reply and a 350 kB delivery row: the cut fits one document", async () => {
    const t = convexTest({ schema, modules, transactionLimits: true });
    const ids = await seed(t);
    const m = await reopenedMerge(t, ids, "p".repeat(400_000));
    await delta(t, m, "Suite.", ANNOUNCE);
    await apply(t, ids.chatId, [assistantRow("d5", 5, "d".repeat(350_000), ANNOUNCE)], { activeRunIds: [ANNOUNCE] });
    await snap(t, m, "Suite.", mk(5, [ANNOUNCE, 5]), { runId: ANNOUNCE });
    await apply(t, ids.chatId, [steerRow(6, "s1", ANNOUNCE)], { activeRunIds: [ANNOUNCE] });
    const next = await cutMerge(t, m, await steeredInput(t, ids, "s1"));
    expect(next).not.toBeNull();
    const d = await doc(t, m);
    expect(d?.status).toBe("complete");
    const bytes = [d!.text, d!.liveTailText ?? "", d!.queueLead ?? ""].reduce((n, x) => n + new TextEncoder().encode(x).length, 0);
    expect(bytes).toBeLessThanOrEqual(900 * 1024);
  }, 120_000);
});

// CODEX 0.106.0 PASS 5 [high]: a new row of a run composes EVERY queue segment of it again —
// the reads of one mutation share one bound.
describe("storing a row recomposes the run's queue segments within one transaction's reads", () => {
  test("four closed segments of six 700 kB rows each: a new row of the run is stored", async () => {
    const t = convexTest({ schema, modules, transactionLimits: true });
    const ids = await seed(t);
    // Four settled queue segments of the run, each with six big rows.
    for (let k = 0; k < 4; k++) {
      await t.run(async (ctx) => {
        await ctx.db.insert("messages", {
          chatId: ids.chatId,
          userId: ids.userId,
          role: "assistant" as const,
          status: "complete" as const,
          text: "",
          runId: R,
          turnSessionKey: SK,
          boundInstance: "prod",
          liveTail: true as const,
          liveRowsSeq: Number.MAX_SAFE_INTEGER,
          liveTailText: "",
          ...(k > 0 ? { runSegment: k } : {}),
          updatedAt: 1,
        });
      });
      for (let i = 0; i < 6; i++) {
        await t.run(async (ctx) => {
          const seq = 100 * k + i + 1;
          const rowId = await ctx.db.insert("transcriptRows", {
            chatId: ids.chatId,
            instanceName: "prod",
            sessionKey: SK,
            sessionId: "s-1",
            entryId: `k${k}r${i}`,
            seq,
            role: "assistant",
            runId: R,
            hidden: false,
            visible: true,
            textSig: `s${seq}`,
            textStored: true as const,
            updatedAt: 1,
          });
          await ctx.db.insert("transcriptRowTexts", { chatId: ids.chatId, rowId, text: "x".repeat(700_000), updatedAt: 1 });
        });
      }
    }
    // The steer cuts between them: segment k holds the rows 100k+1..100k+6.
    for (const seq of [50, 150, 250]) {
      await t.run((ctx) =>
        ctx.db.insert("transcriptRows", {
          chatId: ids.chatId,
          instanceName: "prod",
          sessionKey: SK,
          sessionId: "s-1",
          entryId: `steer${seq}:user`,
          seq,
          role: "user",
          runId: `steer${seq}`,
          sendId: `steer${seq}`,
          steerTargetRunId: R,
          hidden: false,
          visible: true,
          updatedAt: 1,
        }),
      );
    }
    await apply(t, ids.chatId, [assistantRow("new", 999, "Nouvelle ligne.")]);
    const stored = await t.run((ctx) => ctx.db.query("transcriptRows").filter((q) => q.eq(q.field("entryId"), "new")).first());
    expect(stored?.textStored).toBe(true);
  }, 180_000);
});

// CODEX 0.106.0 PASS 6: the late link releases and composes EVERY segment of the run — one
// read budget for all of them, or four segments of big rows exceed one transaction's reads.
describe("the late link of a run cut into segments of big rows stays within one transaction's reads", () => {
  test("four settled segments of six 700 kB rows each under the execution run: the link is accepted", async () => {
    const C = "webchat-client";
    const X = "exec-run";
    const t = convexTest({ schema, modules, transactionLimits: true });
    const ids = await seed(t);
    const segs: Id<"messages">[] = [];
    for (let k = 0; k < 4; k++) {
      segs.push(
        await t.run((ctx) =>
          ctx.db.insert("messages", {
            chatId: ids.chatId,
            userId: ids.userId,
            role: "assistant" as const,
            status: "complete" as const,
            text: "",
            runId: C,
            turnSessionKey: SK,
            boundInstance: "prod",
            liveTail: true as const,
            liveRowsSeq: Number.MAX_SAFE_INTEGER,
            liveTailText: "",
            ...(k > 0 ? { runSegment: k } : {}),
            updatedAt: 1,
          }),
        ),
      );
      for (let i = 0; i < 6; i++) {
        await t.run(async (ctx) => {
          const seq = 100 * k + i + 1;
          const rowId = await ctx.db.insert("transcriptRows", {
            chatId: ids.chatId,
            instanceName: "prod",
            sessionKey: SK,
            sessionId: "s-1",
            entryId: `k${k}r${i}`,
            seq,
            role: "assistant",
            runId: X,
            hidden: false,
            visible: true,
            textSig: `s${seq}`,
            textStored: true as const,
            updatedAt: 1,
          });
          await ctx.db.insert("transcriptRowTexts", { chatId: ids.chatId, rowId, text: "x".repeat(700_000), updatedAt: 1 });
        });
      }
    }
    for (const seq of [50, 150, 250]) {
      await t.run((ctx) =>
        ctx.db.insert("transcriptRows", {
          chatId: ids.chatId,
          instanceName: "prod",
          sessionKey: SK,
          sessionId: "s-1",
          entryId: `steer${seq}:user`,
          seq,
          role: "user",
          runId: `steer${seq}`,
          sendId: `steer${seq}`,
          steerTargetRunId: X,
          hidden: false,
          visible: true,
          updatedAt: 1,
        }),
      );
    }
    let cursor: string | undefined;
    let pages = 0;
    do {
      const res = (await t.mutation(internal.stream.linkRunBubble, {
        messageId: segs[0]!,
        clientRunId: C,
        runId: X,
        boundInstanceName: "prod",
        ...(cursor !== undefined ? { cursor } : {}),
      })) as { linked: boolean; continueCursor?: string };
      expect(res.linked).toBe(true);
      cursor = res.continueCursor;
      pages++;
    } while (cursor !== undefined && pages < 10);
    for (const m of segs) expect((await doc(t, m))?.transcriptRunId).toBe(X);
  }, 180_000);
});

// CODEX 0.106.0 PASS 7: a refused snapshot keeps no third text on a queue row.
describe("a snapshot refused as a shrink on a queue row that waits", () => {
  test("390 kB shown, 380 kB waiting, a 370 kB snapshot: refused, nothing kept beside the two texts", async () => {
    const t = convexTest({ schema, modules, transactionLimits: true });
    const ids = await seed(t);
    const m = await startLive(t, ids.chatId);
    await snap(t, m, "a".repeat(390_000), mk(1));
    await snap(t, m, "b".repeat(380_000), mk(3, [R, 3]));
    expect((await liveRow(t, m))?.pendingText?.length).toBe(380_000);
    expect(await snap(t, m, "c".repeat(370_000), undefined, { replace: false })).toMatchObject({ applied: false });
    const row = await liveRow(t, m);
    expect(row?.refusedText).toBeUndefined();
    expect(row?.text.length).toBe(390_000);
    expect(row?.pendingText?.length).toBe(380_000);
  }, 120_000);
});

// CODEX 0.106.0 PASS 16: a stored copy that IS the own text (no row read when it was composed)
// keeps it when composed again for a copy.
describe("the whole answer of a cut copy that is its own text", () => {
  test("stored « FINISH-B » with no own text apart, its row stored since: the export carries both", async () => {
    const t = convexTest(schema, modules);
    const ids = await seed(t);
    const m = await t.run((ctx) =>
      ctx.db.insert("messages", {
        chatId: ids.chatId,
        userId: ids.userId,
        role: "assistant" as const,
        status: "complete" as const,
        text: "FINISH-B",
        runId: R,
        turnSessionKey: SK,
        boundInstance: "prod",
        liveTail: true as const,
        liveRowsSeq: 1,
        queueTextCut: true as const,
        updatedAt: 1,
      }),
    );
    // Stored without the projection's pass (which would compose the copy again): the copy stays cut.
    await t.run(async (ctx) => {
      const rowId = await ctx.db.insert("transcriptRows", {
        chatId: ids.chatId,
        instanceName: "prod",
        sessionKey: SK,
        sessionId: "s-1",
        entryId: "b1",
        seq: 1,
        role: "assistant",
        runId: R,
        hidden: false,
        visible: true,
        textSig: "s1",
        textStored: true as const,
        updatedAt: 1,
      });
      await ctx.db.insert("transcriptRowTexts", { chatId: ids.chatId, rowId, text: "Ligne.", updatedAt: 1 });
    });
    expect((await doc(t, m))?.text).toBe("FINISH-B");
    const page = (await t
      .withIdentity({ subject: ids.userId })
      .query(api.archiveExport.exportChatSection, { chatId: ids.chatId, section: "messages" })) as { rows: Array<{ _id?: string; text?: string }> };
    expect(page.rows.find((r) => typeof r.text === "string" && r.text.includes("Ligne."))?.text).toBe("Ligne.\n\nFINISH-B");
  });
});

// CODEX 0.106.0 PASS 14: a hidden row's text (a tool result) is not read by the composition —
// the planner shows nothing of it, and it spent the reads a whole answer needs.
describe("the composition reads only the rows it shows", () => {
  test("twelve hidden 350 kB rows: not read, the composition whole", async () => {
    const t = convexTest(schema, modules);
    const ids = await seed(t);
    const m = await startLive(t, ids.chatId);
    for (let i = 0; i < 12; i++) {
      await t.run(async (ctx) => {
        const rowId = await ctx.db.insert("transcriptRows", {
          chatId: ids.chatId,
          instanceName: "prod",
          sessionKey: SK,
          sessionId: "s-1",
          entryId: `h${i}`,
          seq: i + 1,
          role: "toolResult",
          runId: R,
          hidden: true,
          visible: false,
          textSig: `h${i}`,
          textStored: true as const,
          updatedAt: 1,
        });
        await ctx.db.insert("transcriptRowTexts", { chatId: ids.chatId, rowId, text: "h".repeat(350_000), updatedAt: 1 });
      });
    }
    const out = await t.run(async (ctx) => {
      const budget = newRowsReadBudget();
      const d = (await ctx.db.get(m))!;
      const full = await composeQueueTextFull(ctx as never, { ...d, liveTail: true }, "Fin.", budget);
      return { full, bytes: budget.bytes };
    });
    expect(out.full).toEqual({ text: "Fin.", complete: true });
    expect(out.bytes).toBeLessThan(10_000);
  });
});

// CODEX 0.106.0 PASS 14: the retry of a keyed late final follows the rule of the write it
// repeats — a text the bubble already shows adds nothing.
describe("a keyed late final repeated on a settled queue bubble", () => {
  test("its row says « A », its own text « B »: « A » twice adds nothing", async () => {
    const t = convexTest(schema, modules);
    const ids = await seed(t);
    const m = await startLive(t, ids.chatId);
    await delta(t, m, "A");
    await apply(t, ids.chatId, [assistantRow("a1", 1, "A")]);
    await snap(t, m, "B", mk(1, [R, 1]));
    await final(t, m, { text: "B", rows: mk(1, [R, 1]) });
    expect((await doc(t, m))?.text).toBe("A\n\nB");
    const late = () =>
      t.mutation(internal.stream.appendLateFinal, {
        chatId: ids.chatId,
        runId: R,
        messageId: m,
        text: "A",
        turnSessionKey: SK,
        writeKey: "K",
        boundInstanceName: "prod",
      } as never);
    await late();
    await late();
    expect(await doc(t, m)).toMatchObject({ text: "A\n\nB", liveTailText: "B" });
  });
});

// CODEX 0.106.0 PASS 9: the run's tail after its bubble settled REPLACES its own text, with
// its repère — it never extends it (the gateway withdrew what the transcript recorded).
describe("a queue-mode completion of a settled bubble", () => {
  const complete = (t: T, m: Id<"messages">, text: string, rows?: Mark, tail = true) =>
    t.mutation(internal.stream.completeSettledText, {
      messageId: m,
      runId: R,
      text,
      boundInstanceName: "prod",
      ...(tail ? { tail: true } : {}),
      ...(rows !== undefined ? { rows } : {}),
    } as never);

  test("settled on « A. » beside its row, the flush « B. »: the row, then « B. »", async () => {
    const t = convexTest(schema, modules);
    const ids = await seed(t);
    const m = await startLive(t, ids.chatId);
    await delta(t, m, "A.");
    await apply(t, ids.chatId, [assistantRow("a1", 1, "A.")]);
    await final(t, m, { text: "A.", rows: mk(0) });
    expect(await complete(t, m, "B.", undefined, false)).toBe(false);
    expect(await complete(t, m, "B.", mk(1, [R, 1]))).toBe(true);
    expect(await doc(t, m)).toMatchObject({ liveTailText: "B.", liveRowsSeq: 1 });
    expect(await shown(t, ids, m)).toEqual(["A.", "B."]);
  });

  // CODEX 0.106.0 PASS 10: refused, it fell back to a late final, which keeps 64 KiB.
  test("a 419 840-character completion: taken whole, within one document", async () => {
    const t = convexTest({ schema, modules, transactionLimits: true });
    const ids = await seed(t);
    const m = await startLive(t, ids.chatId);
    await delta(t, m, "A.");
    await final(t, m, { text: "A.", rows: mk(0) });
    const big = "A." + "z".repeat(419_838);
    expect(await complete(t, m, big)).toBe(true);
    expect((await doc(t, m))?.text).toBe(big);
  }, 120_000);

  test("its row not stored yet: the text shown stays, the row lands with « B. »", async () => {
    const t = convexTest(schema, modules);
    const ids = await seed(t);
    const m = await startLive(t, ids.chatId);
    await delta(t, m, "A.");
    await final(t, m, { text: "A.", rows: mk(0) });
    expect(await complete(t, m, "B.", mk(1, [R, 1]))).toBe(true);
    expect((await doc(t, m))?.pendingTail).toBe("B.");
    expect(await shown(t, ids, m)).toEqual(["A."]);
    await apply(t, ids.chatId, [assistantRow("a1", 1, "A.")]);
    expect(await shown(t, ids, m)).toEqual(["A.", "B."]);
  });
});

// CODEX 0.106.0 PASS 9: a late completion during a wait writes the wait and the stored
// text in ONE patch — an intermediate write holding the old composition beside the grown
// wait passed one document's bound.
describe("a late completion on a settled bubble with big rows and a wait", () => {
  test("three 150 KiB rows, 150 KiB own text and wait, a 160 KiB completion: accepted", async () => {
    const t = convexTest({ schema, modules, transactionLimits: true });
    const ids = await seed(t);
    const m = await startLive(t, ids.chatId);
    const K = 150 * 1024;
    await apply(t, ids.chatId, [assistantRow("a1", 1, "r".repeat(K)), assistantRow("a2", 2, "s".repeat(K)), assistantRow("a3", 3, "t".repeat(K))]);
    await snap(t, m, "o".repeat(K), mk(3, [R, 1], [R, 2], [R, 3]));
    await final(t, m, { text: "w".repeat(K), rows: mk(5, [R, 5]) });
    expect((await doc(t, m))?.pendingTail?.length).toBe(K);
    const more = "w".repeat(K) + "x".repeat(160 * 1024);
    expect(await t.mutation(internal.stream.completeSettledText, { messageId: m, runId: R, text: more, boundInstanceName: "prod" } as never)).toBe(true);
    const d = await doc(t, m);
    expect(d?.pendingTail).toBe(more);
    const bytes = [d!.text, d!.liveTailText ?? "", d!.pendingTail ?? ""].reduce((n, x) => n + new TextEncoder().encode(x).length, 0);
    expect(bytes).toBeLessThanOrEqual(900 * 1024);
  }, 120_000);
});

// CODEX 0.106.0 PASS 8: a cumulative refusal kept before the bubble enters the queue mode.
describe("a cumulative refusal, then the queue mode", () => {
  test("390 kB cumulative, a 370 kB shrink refused, then a 380 kB `replace` that waits: one document", async () => {
    const t = convexTest({ schema, modules, transactionLimits: true });
    const ids = await seed(t);
    const m = await startLive(t, ids.chatId);
    await t.mutation(internal.stream.setSnapshot, { messageId: m, text: "a".repeat(390_000), expectedRunId: R, boundInstanceName: "prod" } as never);
    await t.mutation(internal.stream.setSnapshot, { messageId: m, text: "c".repeat(370_000), expectedRunId: R, boundInstanceName: "prod" } as never);
    expect((await liveRow(t, m))?.refusedText?.length).toBe(370_000);
    await snap(t, m, "b".repeat(380_000), mk(3, [R, 3]));
    const row = await liveRow(t, m);
    expect(row?.refusedText).toBeUndefined();
    expect(row?.pendingText?.length).toBe(380_000);
  }, 120_000);
});

// CODEX 0.106.0 PASS 7: the late link reads its segments by pages a transaction can hold.
describe("the late link of a run cut into many large segments", () => {
  test("24 settled segments of 750 kB each: every page is accepted, every segment linked", async () => {
    const C = "webchat-client";
    const X = "exec-run";
    const t = convexTest({ schema, modules, transactionLimits: true });
    const ids = await seed(t);
    const segs: Id<"messages">[] = [];
    for (let k = 0; k < 24; k++) {
      segs.push(
        await t.run((ctx) =>
          ctx.db.insert("messages", {
            chatId: ids.chatId,
            userId: ids.userId,
            role: "assistant" as const,
            status: "complete" as const,
            text: "t".repeat(750_000),
            runId: C,
            turnSessionKey: SK,
            boundInstance: "prod",
            liveTail: true as const,
            liveRowsSeq: Number.MAX_SAFE_INTEGER,
            liveTailText: "",
            ...(k > 0 ? { runSegment: k } : {}),
            updatedAt: 1,
          }),
        ),
      );
    }
    let cursor: string | undefined;
    let pages = 0;
    do {
      const res = (await t.mutation(internal.stream.linkRunBubble, {
        messageId: segs[0]!,
        clientRunId: C,
        runId: X,
        boundInstanceName: "prod",
        ...(cursor !== undefined ? { cursor } : {}),
      })) as { linked: boolean; continueCursor?: string };
      expect(res.linked).toBe(true);
      cursor = res.continueCursor;
      pages++;
    } while (cursor !== undefined && pages < 60);
    for (const m of segs) expect((await doc(t, m))?.transcriptRunId).toBe(X);
  }, 300_000);
});

// CODEX 0.106.0 PASS 17: storing a row read every queue segment of the run, and again in each
// release and composition — whole documents the rows' budget never counted.
describe("storing a row of a run cut into many large segments", () => {
  test("eight settled segments of 750 kB text and two 375 kB rows each: a new row is stored", async () => {
    const t = convexTest({ schema, modules, transactionLimits: true });
    const ids = await seed(t);
    for (let k = 0; k < 8; k++) {
      await t.run((ctx) =>
        ctx.db.insert("messages", {
          chatId: ids.chatId,
          userId: ids.userId,
          role: "assistant" as const,
          status: "complete" as const,
          text: "t".repeat(750_002),
          runId: R,
          turnSessionKey: SK,
          boundInstance: "prod",
          liveTail: true as const,
          liveRowsSeq: Number.MAX_SAFE_INTEGER,
          liveTailText: "",
          ...(k > 0 ? { runSegment: k } : {}),
          updatedAt: 1,
        }),
      );
      for (let i = 0; i < 2; i++) {
        await t.run(async (ctx) => {
          const seq = 100 * k + i + 1;
          const rowId = await ctx.db.insert("transcriptRows", {
            chatId: ids.chatId,
            instanceName: "prod",
            sessionKey: SK,
            sessionId: "s-1",
            entryId: `k${k}r${i}`,
            seq,
            role: "assistant",
            runId: R,
            hidden: false,
            visible: true,
            textSig: `s${seq}`,
            textStored: true as const,
            updatedAt: 1,
          });
          await ctx.db.insert("transcriptRowTexts", { chatId: ids.chatId, rowId, text: "x".repeat(375_000), updatedAt: 1 });
        });
      }
    }
    for (const seq of [50, 150, 250, 350, 450, 550, 650]) {
      await t.run((ctx) =>
        ctx.db.insert("transcriptRows", {
          chatId: ids.chatId,
          instanceName: "prod",
          sessionKey: SK,
          sessionId: "s-1",
          entryId: `steer${seq}:user`,
          seq,
          role: "user",
          runId: `steer${seq}`,
          sendId: `steer${seq}`,
          steerTargetRunId: R,
          hidden: false,
          visible: true,
          updatedAt: 1,
        }),
      );
    }
    await apply(t, ids.chatId, [assistantRow("new", 999, "Nouvelle ligne.")]);
    const stored = await t.run((ctx) => ctx.db.query("transcriptRows").filter((q) => q.eq(q.field("entryId"), "new")).first());
    expect(stored?.textStored).toBe(true);
  }, 240_000);
});

// CODEX 0.106.0 PASS 18: the bound of the rows a bubble shows was counted before the filter —
// a run's reply behind 400 hidden tool results was left out, its text withdrawn from the stream.
describe("a run's reply behind many hidden rows", () => {
  test("400 hidden tool results, then the reply at seq 401: shown, and stored", async () => {
    const t = convexTest(schema, modules);
    const ids = await seed(t);
    const m = await startLive(t, ids.chatId);
    await delta(t, m, "FINAL REPLY");
    await t.run(async (ctx) => {
      for (let i = 1; i <= 400; i++) {
        await ctx.db.insert("transcriptRows", {
          chatId: ids.chatId,
          instanceName: "prod",
          sessionKey: SK,
          sessionId: "s-1",
          entryId: `tool${i}`,
          seq: i,
          role: "toolResult",
          runId: R,
          hidden: true,
          visible: false,
          updatedAt: 1,
        });
      }
    });
    await apply(t, ids.chatId, [assistantRow("final", 401, "FINAL REPLY")]);
    await snap(t, m, "", mk(401, [R, 401]));
    await final(t, m, { text: "", rows: mk(401, [R, 401]) });
    expect(await shown(t, ids, m)).toEqual(["FINAL REPLY"]);
    expect((await doc(t, m))?.text).toBe("FINAL REPLY");
  }, 120_000);
});

// CODEX 0.106.0 PASS 20: the replacement without a repère reads every row the bubble's scan
// reads — its reply behind 600 hidden rows is due too.
describe("a replacement without a repère, its reply behind many hidden rows", () => {
  test("600 hidden rows, the reply recorded at 601, then « Tail » with no repère: both shown", async () => {
    const t = convexTest(schema, modules);
    const ids = await seed(t);
    const m = await startLive(t, ids.chatId);
    await delta(t, m, "Recorded\n\nTail");
    await t.run(async (ctx) => {
      for (let i = 1; i <= 600; i++) {
        await ctx.db.insert("transcriptRows", {
          chatId: ids.chatId, instanceName: "prod", sessionKey: SK, sessionId: "s-1", entryId: `tool${i}`, seq: i,
          role: "toolResult", runId: R, hidden: true, visible: false, updatedAt: 1,
        });
      }
    });
    await apply(t, ids.chatId, [assistantRow("rec", 601, "Recorded")]);
    await snap(t, m, "Tail");
    expect(await shown(t, ids, m)).toEqual(["Recorded", "Tail"]);
  }, 120_000);
});

// CODEX 0.106.0 PASS 20: the view reads the shown rows' texts first — hidden tool results no
// longer spend the bound before the reply.
describe("a settled bubble whose hidden rows weigh more than the bound", () => {
  test("twelve hidden 350 kB tool results, then the reply: the view shows it", async () => {
    const t = convexTest(schema, modules);
    const ids = await seed(t);
    const m = await startLive(t, ids.chatId);
    await delta(t, m, "FINAL REPLY");
    await t.run(async (ctx) => {
      for (let i = 1; i <= 12; i++) {
        const rowId = await ctx.db.insert("transcriptRows", {
          chatId: ids.chatId, instanceName: "prod", sessionKey: SK, sessionId: "s-1", entryId: `tool${i}`, seq: i,
          role: "toolResult", runId: R, hidden: true, visible: false, textSig: `t${i}`, textStored: true as const, updatedAt: 1,
        });
        await ctx.db.insert("transcriptRowTexts", { chatId: ids.chatId, rowId, text: "h".repeat(350_000), updatedAt: 1 });
      }
    });
    await apply(t, ids.chatId, [assistantRow("final", 13, "FINAL REPLY")]);
    await snap(t, m, "", mk(13, [R, 13]));
    await final(t, m, { text: "", rows: mk(13, [R, 13]) });
    expect(await shown(t, ids, m)).toEqual(["FINAL REPLY"]);
  }, 120_000);
});

// CODEX 0.106.0 PASS 20: a row never stored keeps the wait, whatever the rows recorded after.
describe("a wait on a row never stored, past the bound of the rows it names", () => {
  test("row 1 missing, rows 2-65 stored, then a repère naming 2-65: the wait holds", async () => {
    const t = convexTest(schema, modules);
    const ids = await seed(t);
    const m = await startLive(t, ids.chatId);
    await delta(t, m, "A");
    await snap(t, m, "", mk(1, [R, 1]));
    expect((await liveRow(t, m))?.pendingText).toBe("");
    const rows = Array.from({ length: 64 }, (_, i) => assistantRow(`a${i + 2}`, i + 2, `T${i + 2}`));
    for (const r of rows) await apply(t, ids.chatId, [r]);
    const storedRows = await t.run(async (ctx) => (await ctx.db.query("transcriptRows").collect()).filter((r) => r.role === "assistant" && r.textStored === true));
    expect(storedRows.length).toBe(64);
    const later: Array<[string, number]> = rows.map((_, i) => [R, i + 2]);
    await snap(t, m, "", mk(65, ...later));
    expect((await liveRow(t, m))?.pendingText).toBe("");
    expect((await liveRow(t, m))?.text).toBe("A");
  }, 120_000);
});

// CODEX 0.106.0 PASS 21: past the layout's 400 rows, a reply's rows still show and are stored
// — the stream no longer holds what they record.
describe("a run of more shown rows than the layout holds", () => {
  test("401 short assistant rows, the last « FINAL ANSWER »: shown, stored, exported", async () => {
    const t = convexTest(schema, modules);
    const ids = await seed(t);
    const m = await startLive(t, ids.chatId);
    await delta(t, m, "FINAL ANSWER");
    await t.run(async (ctx) => {
      for (let i = 1; i <= 400; i++) {
        const rowId = await ctx.db.insert("transcriptRows", {
          chatId: ids.chatId, instanceName: "prod", sessionKey: SK, sessionId: "s-1", entryId: `a${i}`, seq: i,
          role: "assistant", runId: R, hidden: false, visible: true, textSig: `s${i}`, textStored: true as const, updatedAt: 1,
        });
        // As every stored row carries them: its blocks (the layout's spans, `items`).
        await ctx.db.insert("transcriptRowTexts", { chatId: ids.chatId, rowId, text: `r${i}`, blocks: [{ type: "text", text: `r${i}` }], updatedAt: 1 });
      }
    });
    await apply(t, ids.chatId, [assistantRow("final", 401, "FINAL ANSWER")]);
    await snap(t, m, "", mk(401, [R, 401]));
    await final(t, m, { text: "", rows: mk(401, [R, 401]) });
    const pieces = (await shown(t, ids, m))!;
    expect(pieces.at(-1)).toContain("FINAL ANSWER");
    // …in an entry of its own (codex 0.106.0 pass 22: the last row's spans, which the SPA renders
    // alone, hid it — src/chat/convertMessage.test.ts renders such a layout).
    const view = ((await t.withIdentity({ subject: ids.userId }).query(api.messages.listByChat, { chatId: ids.chatId as string })) as unknown as View[]).find(
      (x) => x._id === m,
    )!;
    const entries = view.activeRows!.rowLayout!;
    const lastEntry = entries.at(-1)!;
    expect(lastEntry.entryId).toBe("final");
    expect(view.activeRows!.text.slice(lastEntry.start, lastEntry.end)).toBe("FINAL ANSWER");
    expect(entries.at(-2)!.entryId).toBe("a400");
    expect((await doc(t, m))?.text.endsWith("FINAL ANSWER")).toBe(true);
    const page = (await t
      .withIdentity({ subject: ids.userId })
      .query(api.archiveExport.exportChatSection, { chatId: ids.chatId, section: "messages" })) as { rows: Array<{ text?: string }> };
    expect(page.rows.some((r) => typeof r.text === "string" && r.text.endsWith("FINAL ANSWER"))).toBe(true);
  }, 180_000);
});

// CODEX 0.106.0 PASS 21: more rows missing than a wait can name — no row releases it.
describe("a wait whose missing rows pass what it can name", () => {
  test("rows 1-64 awaited, the terminal adds row 65, rows 1-64 then stored: the wait holds", async () => {
    const t = convexTest(schema, modules);
    const ids = await seed(t);
    const m = await startLive(t, ids.chatId);
    await delta(t, m, "TEXT");
    const first: Array<[string, number]> = Array.from({ length: 64 }, (_, i) => [R, i + 1]);
    await snap(t, m, "", mk(64, ...first));
    await final(t, m, { text: "", rows: mk(65, [R, 65]) });
    expect((await doc(t, m))?.pendingTail).toBe("");
    for (let i = 1; i <= 64; i++) await apply(t, ids.chatId, [assistantRow(`a${i}`, i, `T${i}`)]);
    const d = await doc(t, m);
    expect(d?.pendingTail).toBe("");
    expect(d?.liveTailText ?? d?.text).toContain("TEXT");
  }, 180_000);
});

// CODEX 0.106.0 PASS 22: a wait on rows it could not name ends at the run's explicit terminal in
// the transcript — that read brings every row before it, whatever the projection composes.
describe("a wait past what it can name, on a run the projection does not cover", () => {
  test("336 hidden rows, 64 awaited, the terminal adds one: released at the transcript's terminal", async () => {
    vi.useFakeTimers();
    try {
      const t = convexTest(schema, modules);
      const ids = await seed(t);
      const m = await startLive(t, ids.chatId);
      await delta(t, m, "OLD");
      await t.run(async (ctx) => {
        for (let i = 1; i <= 336; i++) {
          await ctx.db.insert("transcriptRows", {
            chatId: ids.chatId, instanceName: "prod", sessionKey: SK, sessionId: "s-1", entryId: `tool${i}`, seq: i,
            role: "toolResult", runId: R, hidden: true, visible: false, updatedAt: 1,
          });
        }
      });
      const awaited: Array<[string, number]> = Array.from({ length: 64 }, (_, i) => [R, 337 + i]);
      await snap(t, m, "", mk(400, ...awaited));
      await final(t, m, { text: "FINAL ANSWER", rows: mk(401, [R, 401]) });
      for (let seq = 337; seq <= 401; seq++) await apply(t, ids.chatId, [assistantRow(`a${seq}`, seq, `T${seq}`)]);
      expect((await doc(t, m))?.pendingTail).toBe("FINAL ANSWER");
      await apply(t, ids.chatId, [], { terminals: [{ runId: R, status: "completed", at: 5_000 }] });
      await t.finishAllScheduledFunctions(vi.runAllTimers);
      const d = await doc(t, m);
      expect(d?.pendingTail).toBeUndefined();
      expect(d?.text.endsWith("FINAL ANSWER")).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  }, 300_000);
});

// CODEX 0.106.0 PASS 23: the rows a wait could not name are stored only once the transcript read
// the run's explicit terminal AND its rows up to the wait's repère — a terminal joined to an older
// read covers only the rows that read brought (the bridge carries a terminal with the read after
// it: transcript-shadow.ts `terminalMark`).
describe("the overflow of a wait, against the transcript's read of its run", () => {
  test("terminal recorded with rows read to 400: not stored for a repère at 401; read to 401: stored", async () => {
    const t = convexTest(schema, modules);
    const ids = await seed(t);
    const m = await startLive(t, ids.chatId);
    const runDoc = await t.run(async (ctx) => {
      const run = await ctx.db
        .query("transcriptRuns")
        .withIndex("by_chat_session_run", (q) => q.eq("chatId", ids.chatId).eq("sessionKey", SK).eq("runId", R))
        .first();
      if (run !== null) {
        await ctx.db.patch(run._id, { status: "completed", lastSeq: 400 } as never);
        return run._id;
      }
      return await ctx.db.insert("transcriptRuns", { chatId: ids.chatId, sessionKey: SK, runId: R, status: "completed", lastSeq: 400, updatedAt: 1 } as never);
    });
    const stored = () => t.run(async (ctx) => rowsStored(ctx as never, (await ctx.db.get(m))!, [OVERFLOW_REF], 401));
    expect(await stored()).toBe(false);
    await t.run((ctx) => ctx.db.patch(runDoc, { lastSeq: 401 } as never));
    expect(await stored()).toBe(true);
  });
});

// CODEX 0.106.0 PASS 23: inside an apply, the pairing reads a SHARE of the transaction — the
// projection reads in the same one; the rest of the runs go to a continuation.
describe("an apply over settled queue bubbles of large rows, beside the projection", () => {
  test("six runs, each 768 KiB stored, two 415 kB texts and 399 hidden rows: every new row is stored", async () => {
    vi.useFakeTimers();
    try {
      const t = convexTest({ schema, modules, transactionLimits: true });
      const ids = await seed(t);
      const runs = Array.from({ length: 6 }, (_, i) => `big-${i}`);
      for (const [i, run] of runs.entries()) {
        await t.run(async (ctx) => {
          await ctx.db.insert("messages", {
            chatId: ids.chatId, userId: ids.userId, role: "assistant" as const, status: "complete" as const,
            text: "t".repeat(768 * 1024), runId: run, turnSessionKey: SK, boundInstance: "prod",
            liveTail: true as const, liveRowsSeq: Number.MAX_SAFE_INTEGER, liveTailText: "", queueTextCut: true as const, updatedAt: 1,
          });
          for (let k = 0; k < 399; k++) {
            await ctx.db.insert("transcriptRows", {
              chatId: ids.chatId, instanceName: "prod", sessionKey: SK, sessionId: "s-1", entryId: `h${i}-${k}`, seq: 1000 * i + k + 1,
              role: "toolResult", runId: run, hidden: true, visible: false, updatedAt: 1,
            });
          }
          for (let k = 0; k < 2; k++) {
            const seq = 1000 * i + 500 + k;
            const rowId = await ctx.db.insert("transcriptRows", {
              chatId: ids.chatId, instanceName: "prod", sessionKey: SK, sessionId: "s-1", entryId: `x${i}-${k}`, seq,
              role: "assistant", runId: run, hidden: false, visible: true, textSig: `s${seq}`, textStored: true as const, updatedAt: 1,
            });
            await ctx.db.insert("transcriptRowTexts", { chatId: ids.chatId, rowId, text: "x".repeat(415_000), updatedAt: 1 });
          }
        });
      }
      await apply(
        t,
        ids.chatId,
        runs.map((run, i) => assistantRow(`n${i}`, 1000 * i + 900, "Court.", run)),
        { activeRunIds: runs },
      );
      await t.finishAllScheduledFunctions(vi.runAllTimers);
      const stored = await t.run((ctx) => ctx.db.query("transcriptRows").filter((q) => q.eq(q.field("entryId"), "n5")).first());
      expect(stored?.textStored).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  }, 400_000);
});

// CODEX 0.106.0 PASS 24: a row of an OLDER segment stored late is paired with the run's newest
// bubbles only — a fork of that segment composes its copy again.
describe("a late row of an older segment, then a fork of it", () => {
  test("three segments, a row of the first stored late: the fork copies it", async () => {
    const t = convexTest(schema, modules);
    const ids = await seed(t);
    const segs: Id<"messages">[] = [];
    for (let k = 0; k < 3; k++) {
      segs.push(
        await t.run((ctx) =>
          ctx.db.insert("messages", {
            chatId: ids.chatId, userId: ids.userId, role: "assistant" as const, status: "complete" as const, text: "",
            runId: R, turnSessionKey: SK, boundInstance: "prod", liveTail: true as const, liveRowsSeq: Number.MAX_SAFE_INTEGER,
            liveTailText: "", ...(k > 0 ? { runSegment: k } : {}), updatedAt: 1 + k,
          }),
        ),
      );
    }
    await apply(t, ids.chatId, [steerRow(10, "s1"), steerRow(20, "s2")]);
    await apply(t, ids.chatId, [assistantRow("late", 5, "A")]);
    expect((await doc(t, segs[0]!))?.text).toBe("");
    const { chatId: forkId } = (await t.withIdentity({ subject: ids.userId }).mutation(api.chatFork.forkChat, { branchMessageId: segs[0]! })) as { chatId: string };
    const copied = await t.run((ctx) => ctx.db.query("messages").withIndex("by_chat", (q) => q.eq("chatId", forkId as Id<"chats">)).collect());
    expect(copied.filter((c) => c.role === "assistant").map((c) => c.text)).toContain("A");
  }, 120_000);
});

// CODEX 0.106.0 PASS 24: each row text read is an index read — Convex allows 4 096 per
// transaction; the pairing counts them and hands the rest of the runs to a continuation.
describe("an apply over many runs whose bubbles show many rows", () => {
  test("twelve runs, each a settled queue bubble of 400 one-character rows: every new row is stored", async () => {
    vi.useFakeTimers();
    try {
      const t = convexTest({ schema, modules, transactionLimits: true });
      const ids = await seed(t);
      const runs = Array.from({ length: 12 }, (_, i) => `many-${i}`);
      for (const [i, run] of runs.entries()) {
        await t.run(async (ctx) => {
          await ctx.db.insert("messages", {
            chatId: ids.chatId, userId: ids.userId, role: "assistant" as const, status: "complete" as const, text: "x",
            runId: run, turnSessionKey: SK, boundInstance: "prod", liveTail: true as const, liveRowsSeq: Number.MAX_SAFE_INTEGER,
            liveTailText: "", updatedAt: 1,
          });
          for (let k = 0; k < 400; k++) {
            const seq = 1000 * i + k + 1;
            const rowId = await ctx.db.insert("transcriptRows", {
              chatId: ids.chatId, instanceName: "prod", sessionKey: SK, sessionId: "s-1", entryId: `m${i}-${k}`, seq,
              role: "assistant", runId: run, hidden: false, visible: true, textSig: `s${seq}`, textStored: true as const, updatedAt: 1,
            });
            await ctx.db.insert("transcriptRowTexts", { chatId: ids.chatId, rowId, text: "y", updatedAt: 1 });
          }
        });
      }
      await apply(
        t,
        ids.chatId,
        runs.map((run, i) => ({ entryId: `ok-${i}`, seq: 1000 * i + 900, role: "toolResult", runId: run, hidden: true, visible: false, text: "ok" })),
        { activeRunIds: runs },
      );
      await t.finishAllScheduledFunctions(vi.runAllTimers);
      const stored = await t.run((ctx) => ctx.db.query("transcriptRows").filter((q) => q.eq(q.field("role"), "toolResult")).collect());
      expect(stored.length).toBe(12);
    } finally {
      vi.useRealTimers();
    }
  }, 400_000);
});

// CODEX 0.106.0 PASS 25: the overflow's texts are kept as they are — an indented line is text.
describe("an overflow row whose text is indented", () => {
  test("401 rows, the last an indented code line: stored with its indentation", async () => {
    const t = convexTest(schema, modules);
    const ids = await seed(t);
    const m = await startLive(t, ids.chatId);
    const code = "    if enabled:\n        execute()";
    await delta(t, m, code);
    await t.run(async (ctx) => {
      for (let i = 1; i <= 400; i++) {
        const rowId = await ctx.db.insert("transcriptRows", {
          chatId: ids.chatId, instanceName: "prod", sessionKey: SK, sessionId: "s-1", entryId: `a${i}`, seq: i,
          role: "assistant", runId: R, hidden: false, visible: true, textSig: `s${i}`, textStored: true as const, updatedAt: 1,
        });
        await ctx.db.insert("transcriptRowTexts", { chatId: ids.chatId, rowId, text: `r${i}`, blocks: [{ type: "text", text: `r${i}` }], updatedAt: 1 });
      }
    });
    await apply(t, ids.chatId, [assistantRow("code", 401, code)]);
    await snap(t, m, "", mk(401, [R, 401]));
    await final(t, m, { text: "", rows: mk(401, [R, 401]) });
    expect((await doc(t, m))?.text.endsWith(`\n\n${code}`)).toBe(true);
  }, 180_000);
});

// CODEX 0.106.0 PASS 25: a composition the budget merely REACHES is whole; one an apply's share
// cannot finish goes to a continuation with a whole budget.
describe("a wait released by its last row on a run of 1 500 rows", () => {
  test("1 499 rows, the terminal waiting on row 1 500: released once it is stored", async () => {
    vi.useFakeTimers();
    try {
      const t = convexTest(schema, modules);
      const ids = await seed(t);
      const m = await startLive(t, ids.chatId);
      await delta(t, m, "OLD QUEUE");
      await t.run(async (ctx) => {
        for (let i = 1; i <= 1499; i++) {
          const rowId = await ctx.db.insert("transcriptRows", {
            chatId: ids.chatId, instanceName: "prod", sessionKey: SK, sessionId: "s-1", entryId: `a${i}`, seq: i,
            role: "assistant", runId: R, hidden: false, visible: true, textSig: `s${i}`, textStored: true as const, updatedAt: 1,
          });
          await ctx.db.insert("transcriptRowTexts", { chatId: ids.chatId, rowId, text: `r${i}`, updatedAt: 1 });
        }
      });
      await snap(t, m, "", mk(1499));
      await final(t, m, { text: "FINAL TAIL", rows: mk(1500, [R, 1500]) });
      expect((await doc(t, m))?.pendingTail).toBe("FINAL TAIL");
      await apply(t, ids.chatId, [assistantRow("a1500", 1500, "r1500")]);
      await t.finishAllScheduledFunctions(vi.runAllTimers);
      const d = await doc(t, m);
      expect(d?.pendingTail).toBeUndefined();
      expect(d?.liveTailText ?? d?.text).toContain("FINAL TAIL");
    } finally {
      vi.useRealTimers();
    }
  }, 400_000);
});

// CODEX 0.106.0 PASS 25: the rows' metadata scanned by each composition counts — an export or a
// fork of many segments of a long run keeps their stored copies past the budget, never fails.
describe("an export and a fork of a long run cut into many segments", () => {
  test("64 settled segments of 25 rows each: the archive, the Markdown export and the fork succeed", async () => {
    const t = convexTest({ schema, modules, transactionLimits: true });
    const ids = await seed(t);
    const segs: Id<"messages">[] = [];
    await t.run(async (ctx) => {
      for (let k = 0; k < 64; k++) {
        segs.push(
          await ctx.db.insert("messages", {
            chatId: ids.chatId, userId: ids.userId, role: "assistant" as const, status: "complete" as const, text: `seg${k}`,
            runId: R, turnSessionKey: SK, boundInstance: "prod", liveTail: true as const, liveRowsSeq: Number.MAX_SAFE_INTEGER,
            liveTailText: "", ...(k > 0 ? { runSegment: k } : {}), updatedAt: 1 + k,
          }),
        );
        for (let i = 0; i < 25; i++) {
          const seq = 100 * k + i + 1;
          const rowId = await ctx.db.insert("transcriptRows", {
            chatId: ids.chatId, instanceName: "prod", sessionKey: SK, sessionId: "s-1", entryId: `k${k}r${i}`, seq,
            role: "assistant", runId: R, hidden: false, visible: true, textSig: `s${seq}`, textStored: true as const, updatedAt: 1,
          });
          await ctx.db.insert("transcriptRowTexts", { chatId: ids.chatId, rowId, text: `t${seq}`, updatedAt: 1 });
        }
        if (k > 0) {
          await ctx.db.insert("transcriptRows", {
            chatId: ids.chatId, instanceName: "prod", sessionKey: SK, sessionId: "s-1", entryId: `steer${k}:user`, seq: 100 * k,
            role: "user", runId: `steer${k}`, sendId: `steer${k}`, steerTargetRunId: R, hidden: false, visible: true, updatedAt: 1,
          });
        }
      }
    });
    const as = t.withIdentity({ subject: ids.userId });
    await as.query(api.archiveExport.exportChatSection, { chatId: ids.chatId, section: "messages" });
    await as.mutation(api.chatFork.forkChat, { branchMessageId: segs[63]! });
  }, 400_000);
});

// CODEX 0.106.0 PASS 26: the chat view composes its bubbles from their rows within ONE budget of
// index reads — past it, a bubble shows its stored text; the conversation always opens.
describe("a chat view of several settled queue bubbles of many rows", () => {
  test("three bubbles of 1 500 rows each: the view opens, every bubble listed", async () => {
    const t = convexTest({ schema, modules, transactionLimits: true });
    const ids = await seed(t);
    const mids: Id<"messages">[] = [];
    for (let k = 0; k < 3; k++) {
      await t.run(async (ctx) => {
        mids.push(
          await ctx.db.insert("messages", {
            chatId: ids.chatId, userId: ids.userId, role: "assistant" as const, status: "complete" as const, text: `stored-${k}`,
            runId: `wide-${k}`, turnSessionKey: SK, boundInstance: "prod", liveTail: true as const, liveRowsSeq: Number.MAX_SAFE_INTEGER,
            liveTailText: "", updatedAt: 1 + k,
          }),
        );
        for (let i = 0; i < 1500; i++) {
          const seq = 10_000 * k + i + 1;
          const rowId = await ctx.db.insert("transcriptRows", {
            chatId: ids.chatId, instanceName: "prod", sessionKey: SK, sessionId: "s-1", entryId: `w${k}-${i}`, seq,
            role: "assistant", runId: `wide-${k}`, hidden: false, visible: true, textSig: `s${seq}`, textStored: true as const, updatedAt: 1,
          });
          await ctx.db.insert("transcriptRowTexts", { chatId: ids.chatId, rowId, text: "x", updatedAt: 1 });
        }
      });
    }
    const all = (await t.withIdentity({ subject: ids.userId }).query(api.messages.listByChat, { chatId: ids.chatId as string })) as unknown as View[];
    for (const m of mids) expect(all.some((v) => v._id === m)).toBe(true);
  }, 600_000);
});

// CODEX 0.106.0 PASS 27: rows heavy with tool payloads, then the reply — composed whole within a
// mutation's rows budget, and never shown as a partial composition when it is not.
describe("a settled bubble whose rows carry heavy tool payloads before its reply", () => {
  test("80 rows of 60 KiB tool output, then « SETTLED_REPLY »: shown and stored", async () => {
    const t = convexTest(schema, modules);
    const ids = await seed(t);
    const m = await startLive(t, ids.chatId);
    await delta(t, m, "SETTLED_REPLY");
    await t.run(async (ctx) => {
      for (let i = 1; i <= 80; i++) {
        const rowId = await ctx.db.insert("transcriptRows", {
          chatId: ids.chatId, instanceName: "prod", sessionKey: SK, sessionId: "s-1", entryId: `t${i}`, seq: i,
          role: "assistant", runId: R, hidden: false, visible: true, textSig: `s${i}`, textStored: true as const, updatedAt: 1,
        });
        await ctx.db.insert("transcriptRowTexts", {
          chatId: ids.chatId, rowId, text: `step ${i}`,
          blocks: [{ type: "text", text: `step ${i}` }, { type: "tool", toolCallId: `c${i}`, name: "exec", status: "result", output: "o".repeat(60 * 1024) }],
          updatedAt: 1,
        });
      }
    });
    await apply(t, ids.chatId, [assistantRow("reply", 81, "SETTLED_REPLY")]);
    await snap(t, m, "", mk(81, [R, 81]));
    await final(t, m, { text: "", rows: mk(81, [R, 81]) });
    expect((await doc(t, m))?.text.endsWith("SETTLED_REPLY")).toBe(true);
    expect((await shown(t, ids, m))?.at(-1)).toBe("SETTLED_REPLY");
  }, 180_000);

  test("past the bound (120 such rows): the view gives the stored text, never a partial composition", async () => {
    const t = convexTest(schema, modules);
    const ids = await seed(t);
    const m = await t.run((ctx) =>
      ctx.db.insert("messages", {
        chatId: ids.chatId, userId: ids.userId, role: "assistant" as const, status: "complete" as const, text: "STORED WHOLE",
        runId: R, turnSessionKey: SK, boundInstance: "prod", liveTail: true as const, liveRowsSeq: Number.MAX_SAFE_INTEGER,
        liveTailText: "", updatedAt: 1,
      }),
    );
    await t.run(async (ctx) => {
      for (let i = 1; i <= 120; i++) {
        const rowId = await ctx.db.insert("transcriptRows", {
          chatId: ids.chatId, instanceName: "prod", sessionKey: SK, sessionId: "s-1", entryId: `t${i}`, seq: i,
          role: "assistant", runId: R, hidden: false, visible: true, textSig: `s${i}`, textStored: true as const, updatedAt: 1,
        });
        await ctx.db.insert("transcriptRowTexts", {
          chatId: ids.chatId, rowId, text: `step ${i}`,
          blocks: [{ type: "text", text: `step ${i}` }, { type: "tool", toolCallId: `c${i}`, name: "exec", status: "result", output: "o".repeat(60 * 1024) }],
          updatedAt: 1,
        });
      }
    });
    const view = ((await t.withIdentity({ subject: ids.userId }).query(api.messages.listByChat, { chatId: ids.chatId as string })) as unknown as View[]).find(
      (x) => x._id === m,
    )!;
    expect(view.activeRows).toBeUndefined();
    expect(view.text).toBe("STORED WHOLE");
  }, 180_000);
});

// CODEX 0.106.0 PASS 28: a composition this mutation's budget cuts short never replaces a copy.
describe("a stored copy against a composition the budget cut short", () => {
  test("the budget spent mid-way: the stored copy stays whole", async () => {
    const t = convexTest(schema, modules);
    const ids = await seed(t);
    const m = await t.run((ctx) =>
      ctx.db.insert("messages", {
        chatId: ids.chatId, userId: ids.userId, role: "assistant" as const, status: "complete" as const,
        text: "r1\n\nr2\n\nr3\n\nFIN", runId: R, turnSessionKey: SK, boundInstance: "prod", liveTail: true as const,
        liveRowsSeq: Number.MAX_SAFE_INTEGER, liveTailText: "FIN", updatedAt: 1,
      }),
    );
    await t.run(async (ctx) => {
      for (let i = 1; i <= 3; i++) {
        const rowId = await ctx.db.insert("transcriptRows", {
          chatId: ids.chatId, instanceName: "prod", sessionKey: SK, sessionId: "s-1", entryId: `a${i}`, seq: i,
          role: "assistant", runId: R, hidden: false, visible: true, textSig: `s${i}`, textStored: true as const, updatedAt: 1,
        });
        await ctx.db.insert("transcriptRowTexts", { chatId: ids.chatId, rowId, text: `r${i}`, updatedAt: 1 });
      }
    });
    await t.run(async (ctx) => {
      await materializeQueueText(ctx as never, m, undefined, { bytes: 0, limit: 1_000_000, queries: 0, queryLimit: 1 });
    });
    expect((await doc(t, m))?.text).toBe("r1\n\nr2\n\nr3\n\nFIN");
  });
});

// CODEX 0.106.0 PASS 28: the overflow is composed by the planner — its rows keep their files.
describe("a reply with an attachment past the layout's 400 rows", () => {
  test("400 rows, then a reply carrying a file: its layout entry keeps the file", async () => {
    const t = convexTest(schema, modules);
    const ids = await seed(t);
    const m = await startLive(t, ids.chatId);
    await delta(t, m, "Voici l'image.");
    await t.run(async (ctx) => {
      for (let i = 1; i <= 400; i++) {
        const rowId = await ctx.db.insert("transcriptRows", {
          chatId: ids.chatId, instanceName: "prod", sessionKey: SK, sessionId: "s-1", entryId: `a${i}`, seq: i,
          role: "assistant", runId: R, hidden: false, visible: true, textSig: `s${i}`, textStored: true as const, updatedAt: 1,
        });
        await ctx.db.insert("transcriptRowTexts", { chatId: ids.chatId, rowId, text: `r${i}`, blocks: [{ type: "text", text: `r${i}` }], updatedAt: 1 });
      }
      const rowId = await ctx.db.insert("transcriptRows", {
        chatId: ids.chatId, instanceName: "prod", sessionKey: SK, sessionId: "s-1", entryId: "img", seq: 401,
        role: "assistant", runId: R, hidden: false, visible: true, textSig: "s401", textStored: true as const, updatedAt: 1,
      });
      await ctx.db.insert("transcriptRowTexts", {
        chatId: ids.chatId, rowId, text: "Voici l'image.",
        blocks: [{ type: "text", text: "Voici l'image." }, { type: "file", kind: "image", remote: true, url: "https://example.com/i.png", label: "image.png", mimeType: "image/png" }],
        updatedAt: 1,
      } as never);
    });
    await snap(t, m, "", mk(401, [R, 401]));
    const view = ((await t.withIdentity({ subject: ids.userId }).query(api.messages.listByChat, { chatId: ids.chatId as string })) as unknown as Array<View & { rowLayout?: Array<{ entryId: string; files?: unknown[] }> }>).find(
      (x) => x._id === m,
    )!;
    const last = view.rowLayout!.at(-1)! as { entryId: string; files?: unknown[] };
    expect(last.entryId).toBe("img");
    expect(last.files?.length).toBe(1);
    // …and RESOLVED, as the SPA renders it (codex 0.106.0 pass 29: the reader cut at 400 rows).
    const files = (view as unknown as { rowFiles?: Array<{ entryId: string; state: string; url?: string }> }).rowFiles ?? [];
    expect(files.find((f) => f.entryId === "img")).toMatchObject({ state: "remote", url: "https://example.com/i.png" });
  }, 180_000);
});

// CODEX 0.106.0 PASS 30: a reply of a file alone speaks, however many hidden rows follow it.
describe("a reply of a file alone, then many hidden rows", () => {
  test.each([63, 64])("%i hidden rows after it: an empty terminal keeps the bubble", async (hiddenCount) => {
    const t = convexTest(schema, modules);
    const ids = await seed(t);
    const m = await startLive(t, ids.chatId);
    await t.run(async (ctx) => {
      const rowId = await ctx.db.insert("transcriptRows", {
        chatId: ids.chatId, instanceName: "prod", sessionKey: SK, sessionId: "s-1", entryId: "file", seq: 1,
        role: "assistant", runId: R, hidden: false, visible: true, textSig: "f1", textStored: true as const, updatedAt: 1,
      });
      await ctx.db.insert("transcriptRowTexts", {
        chatId: ids.chatId, rowId, blocks: [{ type: "file", kind: "image", remote: true, url: "https://example.com/a.png" }], updatedAt: 1,
      } as never);
      for (let i = 0; i < hiddenCount; i++) {
        await ctx.db.insert("transcriptRows", {
          chatId: ids.chatId, instanceName: "prod", sessionKey: SK, sessionId: "s-1", entryId: `nr${i}`, seq: 2 + i,
          role: "assistant", runId: R, hidden: true, visible: false, updatedAt: 1,
        });
      }
    });
    await final(t, m, { text: "", dropIfEmpty: true, rows: mk(1 + hiddenCount) });
    expect(await doc(t, m)).not.toBeNull();
  });
});

// CODEX 0.106.0 PASS 30: one call's card is placed once over the whole bubble, its overflow
// included.
describe("a tool call and its result on both sides of the layout's 400 rows", () => {
  test("the call at row 1, its result at row 401: one card", async () => {
    const t = convexTest(schema, modules);
    const ids = await seed(t);
    const m = await startLive(t, ids.chatId);
    await delta(t, m, "Fin.");
    await t.run(async (ctx) => {
      for (let i = 1; i <= 401; i++) {
        const tool = i === 1 ? [{ type: "tool", toolCallId: "same", name: "exec", status: "call" }] : i === 401 ? [{ type: "tool", toolCallId: "same", name: "exec", status: "result" }] : [];
        const rowId = await ctx.db.insert("transcriptRows", {
          chatId: ids.chatId, instanceName: "prod", sessionKey: SK, sessionId: "s-1", entryId: `a${i}`, seq: i,
          role: "assistant", runId: R, hidden: false, visible: true, textSig: `s${i}`, textStored: true as const, updatedAt: 1,
        });
        await ctx.db.insert("transcriptRowTexts", { chatId: ids.chatId, rowId, text: `r${i}`, blocks: [{ type: "text", text: `r${i}` }, ...tool], updatedAt: 1 } as never);
      }
    });
    await snap(t, m, "", mk(401));
    type ToolLayout = Array<{ tools?: Array<{ toolCallId: string }> }>;
    const view = ((await t.withIdentity({ subject: ids.userId }).query(api.messages.listByChat, { chatId: ids.chatId as string })) as unknown as View[]).find(
      (x) => x._id === m,
    )!;
    const layout = (view.rowLayout ?? []) as unknown as ToolLayout;
    const cards = layout.flatMap((r) => (r.tools ?? []).filter((x: { toolCallId: string }) => x.toolCallId === "same"));
    expect(cards.length).toBe(1);
  }, 180_000);
});

// CODEX 0.106.0 PASS 31: a hidden row past the layout's bound is a causal barrier for the planner
// — it rides the overflow, its metadata only.
describe("a hidden row in the overflow", () => {
  test("400 rows, a shown one, a hidden one, a shown one: the hidden one reaches the planner, unread", async () => {
    const t = convexTest(schema, modules);
    const ids = await seed(t);
    const m = await startLive(t, ids.chatId);
    await t.run(async (ctx) => {
      for (let i = 1; i <= 403; i++) {
        const hidden = i === 402;
        const rowId = await ctx.db.insert("transcriptRows", {
          chatId: ids.chatId, instanceName: "prod", sessionKey: SK, sessionId: "s-1", entryId: `a${i}`, seq: i,
          role: "assistant", runId: R, hidden, visible: !hidden, textSig: `s${i}`, textStored: true as const, updatedAt: 1,
        });
        await ctx.db.insert("transcriptRowTexts", { chatId: ids.chatId, rowId, text: hidden ? "NO_REPLY" : `r${i}`, updatedAt: 1 });
      }
    });
    const overflow = await t.run(async (ctx) => {
      const sel = await bubbleRowsOf(ctx as never, { ...(await ctx.db.get(m))!, liveTail: true, liveRowsSeq: Number.MAX_SAFE_INTEGER }, undefined, { skipHiddenTexts: true });
      return sel!.overflow.map((r) => [r.d.entryId, r.doc === null]);
    });
    expect(overflow).toEqual([["a401", false], ["a402", true], ["a403", false]]);
  }, 180_000);
});

// CODEX 0.106.0 PASS 32: a terminal with no repère reads the run's rows ONCE for its readers
// (the due rows, the composition, whether the rows speak) — heavy row metadata read three times
// passed one transaction's reads.
describe("a terminal with no repère over rows of heavy metadata", () => {
  test("a file row and 1 499 hidden rows of 36 tool call ids each: finalized", async () => {
    const t = convexTest({ schema, modules, transactionLimits: true });
    const ids = await seed(t);
    const m = await startLive(t, ids.chatId);
    await snap(t, m, "transient", undefined, { replace: false });
    // ~4 kB of metadata per row, ~5.7 MiB for the run: within one bubble's 6 MiB.
    const callIds = Array.from({ length: 36 }, (_, k) => `${"c".repeat(106)}${k}`);
    await t.run(async (ctx) => {
      const rowId = await ctx.db.insert("transcriptRows", {
        chatId: ids.chatId, instanceName: "prod", sessionKey: SK, sessionId: "s-1", entryId: "file", seq: 1,
        role: "assistant", runId: R, hidden: false, visible: true, textSig: "f1", textStored: true as const, updatedAt: 1,
      });
      await ctx.db.insert("transcriptRowTexts", { chatId: ids.chatId, rowId, blocks: [{ type: "file", kind: "image", remote: true, url: "https://example.com/a.png" }], updatedAt: 1 } as never);
      for (let i = 0; i < 1499; i++) {
        await ctx.db.insert("transcriptRows", {
          chatId: ids.chatId, instanceName: "prod", sessionKey: SK, sessionId: "s-1", entryId: `h${i}`, seq: 2 + i,
          role: "toolResult", runId: R, hidden: true, visible: false, toolCallIds: callIds, updatedAt: 1,
        } as never);
      }
    });
    await final(t, m, { text: "", dropIfEmpty: true });
    expect((await doc(t, m))?.status).toBe("complete");
  }, 400_000);
});

// CODEX 0.106.0 PASS 33: rows sharing one seq (a stream segment, then its owner) are read
// together — paged by seq, the owner past a page's edge was skipped.
describe("a terminal without repère, a segment and its owner at one seq past 63 rows", () => {
  test("63 hidden rows, then « WORK NOTE » (segment) and « FINAL ANSWER » (owner) at seq 64: both kept", async () => {
    const t = convexTest(schema, modules);
    const ids = await seed(t);
    const m = await startLive(t, ids.chatId);
    await delta(t, m, "WORK NOTE\n\nFINAL ANSWER");
    await t.run(async (ctx) => {
      for (let i = 1; i <= 63; i++) {
        await ctx.db.insert("transcriptRows", {
          chatId: ids.chatId, instanceName: "prod", sessionKey: SK, sessionId: "s-1", entryId: `t${i}`, seq: i,
          role: "toolResult", runId: R, hidden: true, visible: false, updatedAt: 1,
        });
      }
      for (const [entryId, text, segment] of [["seg", "WORK NOTE", true], ["own", "FINAL ANSWER", false]] as const) {
        const rowId = await ctx.db.insert("transcriptRows", {
          chatId: ids.chatId, instanceName: "prod", sessionKey: SK, sessionId: "s-1", entryId, seq: 64,
          role: "assistant", runId: R, hidden: false, visible: true, textSig: `s-${entryId}`, textStored: true as const,
          ...(segment ? { streamSegment: true } : {}), updatedAt: 1,
        } as never);
        await ctx.db.insert("transcriptRowTexts", { chatId: ids.chatId, rowId, text, updatedAt: 1 });
      }
    });
    await final(t, m, { text: "", retired: true });
    expect((await doc(t, m))?.text).toContain("FINAL ANSWER");
  });
});

// CODEX 0.106.0 PASS 34: the Markdown export carries a settled bubble's whole answer — never
// marked as still streaming.
describe("the Markdown export of a settled segment whose row came late", () => {
  test("its late row is exported, and the reply is not said in progress", async () => {
    const t = convexTest(schema, modules);
    const ids = await seed(t);
    const segs: Id<"messages">[] = [];
    for (let k = 0; k < 3; k++) {
      segs.push(
        await t.run((ctx) =>
          ctx.db.insert("messages", {
            chatId: ids.chatId, userId: ids.userId, role: "assistant" as const, status: "complete" as const, text: "",
            runId: R, turnSessionKey: SK, boundInstance: "prod", liveTail: true as const, liveRowsSeq: Number.MAX_SAFE_INTEGER,
            liveTailText: "", ...(k > 0 ? { runSegment: k } : {}), updatedAt: 1 + k,
          }),
        ),
      );
    }
    await apply(t, ids.chatId, [steerRow(10, "s1"), steerRow(20, "s2")]);
    await apply(t, ids.chatId, [assistantRow("late", 5, "LATE FINAL ANSWER")]);
    const res = (await t.withIdentity({ subject: ids.userId }).query(api.chatExport.exportByReference, { reference: ids.chatId as string })) as {
      markdown: string;
    } | null;
    expect(res!.markdown).toContain("LATE FINAL ANSWER");
    expect(res!.markdown).not.toContain("réponse en cours");
    expect(res!.markdown).not.toContain("still streaming");
  }, 120_000);
});

// CODEX 0.106.0 PASS 36: a stream segment and its owner share one seq; a post can split them.
// The segment stored alone never stands for its owner's text still on its way.
describe("a segment stored before its owner at one seq", () => {
  test("« WORK NOTE » (segment) stored, « FINAL ANSWER » (owner) not yet: the terminal waits; the owner releases it", async () => {
    const t = convexTest(schema, modules);
    const ids = await seed(t);
    const m = await startLive(t, ids.chatId);
    await delta(t, m, "FINAL ANSWER");
    const insertRow = (entryId: string, text: string, segment: boolean) =>
      t.run(async (ctx) => {
        const rowId = await ctx.db.insert("transcriptRows", {
          chatId: ids.chatId, instanceName: "prod", sessionKey: SK, sessionId: "s-1", entryId, seq: 5,
          role: "assistant", runId: R, hidden: false, visible: true, textSig: `s-${entryId}`, textStored: true as const,
          ...(segment ? { streamSegment: true } : {}), updatedAt: 1,
        } as never);
        await ctx.db.insert("transcriptRowTexts", { chatId: ids.chatId, rowId, text, updatedAt: 1 });
      });
    await insertRow("row5:segment:x", "WORK NOTE", true);
    await final(t, m, { text: "", rows: mk(5, [R, 5]) });
    expect((await doc(t, m))?.pendingTail).toBe("");
    expect(await shown(t, ids, m)).toContain("FINAL ANSWER");
    await insertRow("row5", "FINAL ANSWER", false);
    await t.run((ctx) => releaseHolds(ctx as never, m));
    const d = await doc(t, m);
    expect(d?.pendingTail).toBeUndefined();
    expect(d?.text).toContain("FINAL ANSWER");
  });
});

// CODEX 0.106.0 PASS 38: a layout past what a copy can carry (rows, one document) — the fork
// copies the text, never a document Convex refuses.
describe("a fork of a settled queue bubble whose layout passes a copy's bounds", () => {
  test("450 rows of 56 one-character blocks each: the fork succeeds", async () => {
    const t = convexTest({ schema, modules, transactionLimits: true });
    const ids = await seed(t);
    const m = await t.run((ctx) =>
      ctx.db.insert("messages", {
        chatId: ids.chatId, userId: ids.userId, role: "assistant" as const, status: "complete" as const, text: "stored",
        runId: R, turnSessionKey: SK, boundInstance: "prod", liveTail: true as const, liveRowsSeq: Number.MAX_SAFE_INTEGER,
        liveTailText: "", updatedAt: 1,
      }),
    );
    await t.run(async (ctx) => {
      for (let i = 1; i <= 450; i++) {
        const rowId = await ctx.db.insert("transcriptRows", {
          chatId: ids.chatId, instanceName: "prod", sessionKey: SK, sessionId: "s-1", entryId: `${"e".repeat(30)}-${i}`, seq: i,
          role: "assistant", runId: R, hidden: false, visible: true, textSig: `s${i}`, textStored: true as const, updatedAt: 1,
        });
        await ctx.db.insert("transcriptRowTexts", {
          chatId: ids.chatId, rowId, text: "x".repeat(56), blocks: Array.from({ length: 56 }, () => ({ type: "text", text: "x" })), updatedAt: 1,
        } as never);
      }
    });
    // convex-test does not bound a document's size: the bound is checked where it is decided.
    expect(await t.run(async (ctx) => wholeQueueLayout(ctx as never, (await ctx.db.get(m))!))).toBeNull();
    const { chatId: forkId } = (await t.withIdentity({ subject: ids.userId }).mutation(api.chatFork.forkChat, { branchMessageId: m })) as { chatId: string };
    expect(forkId).toBeDefined();
  }, 300_000);
});

// CODEX 0.106.0 PASS 39: the archive carries only a layout its import takes back.
describe("an archive of a settled queue bubble whose layout passes the import's field bound", () => {
  test("250 rows of 30 one-character blocks: exported as its whole text, no layout", async () => {
    const t = convexTest(schema, modules);
    const ids = await seed(t);
    const m = await t.run((ctx) =>
      ctx.db.insert("messages", {
        chatId: ids.chatId, userId: ids.userId, role: "assistant" as const, status: "complete" as const, text: "stored",
        runId: R, turnSessionKey: SK, boundInstance: "prod", liveTail: true as const, liveRowsSeq: Number.MAX_SAFE_INTEGER,
        liveTailText: "", queueTextCut: true as const, updatedAt: 1,
      }),
    );
    await t.run(async (ctx) => {
      for (let i = 1; i <= 250; i++) {
        const rowId = await ctx.db.insert("transcriptRows", {
          chatId: ids.chatId, instanceName: "prod", sessionKey: SK, sessionId: "s-1", entryId: `r${i}`, seq: i,
          role: "assistant", runId: R, hidden: false, visible: true, textSig: `s${i}`, textStored: true as const, updatedAt: 1,
        });
        await ctx.db.insert("transcriptRowTexts", {
          chatId: ids.chatId, rowId, text: "y".repeat(30), blocks: Array.from({ length: 30 }, () => ({ type: "text", text: "y" })), updatedAt: 1,
        } as never);
      }
    });
    const page = (await t
      .withIdentity({ subject: ids.userId })
      .query(api.archiveExport.exportChatSection, { chatId: ids.chatId, section: "messages" })) as { rows: Array<{ text?: string; rowLayout?: unknown }> };
    const row = page.rows.find((r) => typeof r.text === "string" && r.text.startsWith("y"))!;
    expect(row).toBeDefined();
    expect(row.rowLayout).toBeUndefined();
  }, 300_000);
});

// CODEX 0.106.0 PASS 37: a reply of an image alone, before any projection laid it out: the fork
// and the archive copy it AS SHOWN — a layout with its file, not an empty text.
describe("a fork and an archive of a reply of an image alone", () => {
  test("the image's row is copied in a layout, with its remote reference", async () => {
    const t = convexTest(schema, modules);
    const ids = await seed(t);
    const m = await startLive(t, ids.chatId);
    await apply(t, ids.chatId, [
      { entryId: "img", seq: 3, role: "assistant", runId: R, hidden: false, visible: true, blocks: [{ type: "file", kind: "image", remote: true, url: "https://example.com/i.png" }] },
    ]);
    await snap(t, m, "", mk(3));
    await final(t, m, { text: "", retired: true, rows: mk(3) });
    const src = await doc(t, m);
    expect(src?.status).toBe("complete");
    expect(src?.rowLayout).toBeUndefined();
    const { chatId: forkId } = (await t.withIdentity({ subject: ids.userId }).mutation(api.chatFork.forkChat, { branchMessageId: m })) as { chatId: string };
    const copy = (await t.run((ctx) => ctx.db.query("messages").withIndex("by_chat", (q) => q.eq("chatId", forkId as Id<"chats">)).collect())).find(
      (c) => c.role === "assistant",
    )!;
    const files = (copy.rowLayout ?? []).flatMap((r) => r.files ?? []);
    expect(files.map((f) => f.remoteUrl)).toEqual(["https://example.com/i.png"]);
    const page = (await t
      .withIdentity({ subject: ids.userId })
      .query(api.archiveExport.exportChatSection, { chatId: ids.chatId, section: "messages" })) as { rows: Array<{ _id?: string; rowLayout?: Array<{ files?: Array<{ remoteUrl?: string }> }> }> };
    const archived = page.rows.find((r) => (r.rowLayout ?? []).some((e) => (e.files ?? []).length > 0));
    expect(archived).toBeDefined();
  }, 120_000);
});

// CODEX 0.106.0 PASS 18: one apply over many runs read whole messages per run, beside the rows'
// budget — the rest of the runs go to a continuation.
describe("an apply that stores rows of many runs", () => {
  test("twelve runs, each with a 750 kB projected bubble and its two 375 kB rows: every new row is stored", async () => {
    vi.useFakeTimers();
    try {
      const t = convexTest({ schema, modules, transactionLimits: true });
      const ids = await seed(t);
      const runs = Array.from({ length: 12 }, (_, i) => `run-${i}`);
      for (const [i, run] of runs.entries()) {
        await t.run(async (ctx) => {
          const mid = await ctx.db.insert("messages", {
            chatId: ids.chatId,
            userId: ids.userId,
            role: "assistant" as const,
            status: "complete" as const,
            text: "t".repeat(750_002),
            runId: run,
            transcriptRunId: run,
            turnSessionKey: SK,
            boundInstance: "prod",
            updatedAt: 1,
          });
          await ctx.db.insert("runBubbles", { chatId: ids.chatId, runId: run, messageId: mid, createdAt: 1 });
          for (let k = 0; k < 2; k++) {
            const seq = 100 * i + k + 1;
            const rowId = await ctx.db.insert("transcriptRows", {
              chatId: ids.chatId,
              instanceName: "prod",
              sessionKey: SK,
              sessionId: "s-1",
              entryId: `r${i}-${k}`,
              seq,
              role: "assistant",
              runId: run,
              messageId: mid,
              hidden: false,
              visible: true,
              textSig: `s${seq}`,
              textStored: true as const,
              updatedAt: 1,
            });
            await ctx.db.insert("transcriptRowTexts", { chatId: ids.chatId, rowId, text: "x".repeat(375_000), updatedAt: 1 });
          }
        });
      }
      await apply(
        t,
        ids.chatId,
        runs.map((run, i) => ({ entryId: `tool-${i}`, seq: 100 * i + 50, role: "toolResult", runId: run, hidden: true, visible: false, text: "ok" })),
        { activeRunIds: runs },
      );
      await t.finishAllScheduledFunctions(vi.runAllTimers);
      const stored = await t.run((ctx) => ctx.db.query("transcriptRows").filter((q) => q.eq(q.field("role"), "toolResult")).collect());
      expect(stored.length).toBe(12);
    } finally {
      vi.useRealTimers();
    }
  }, 300_000);
});

// CODEX 0.106.0 PASS 19: the pairing counts WHOLE documents — a live row read by a release
// weighs its two texts.
describe("an apply over many runs whose live bubbles wait", () => {
  test("24 runs, each live with 350 KiB shown and 350 KiB waiting: every new row is stored", async () => {
    vi.useFakeTimers();
    try {
      const t = convexTest({ schema, modules, transactionLimits: true });
      const ids = await seed(t);
      const runs = Array.from({ length: 24 }, (_, i) => `live-${i}`);
      for (const run of runs) {
        await t.run(async (ctx) => {
          const mid = await ctx.db.insert("messages", {
            chatId: ids.chatId,
            userId: ids.userId,
            role: "assistant" as const,
            status: "streaming" as const,
            text: "",
            runId: run,
            turnSessionKey: SK,
            boundInstance: "prod",
            liveTail: true as const,
            updatedAt: 1,
          });
          await ctx.db.insert("streamingText", {
            messageId: mid,
            chatId: ids.chatId,
            boundInstance: "prod",
            text: "s".repeat(350 * 1024),
            liveTail: true as const,
            pendingText: "w".repeat(350 * 1024),
            pendingRowsThrough: 9,
            pendingRowsNeeded: [{ runId: run, seq: 9 }],
            updatedAt: 1,
          });
        });
      }
      await apply(
        t,
        ids.chatId,
        runs.map((run, i) => ({ entryId: `ok-${i}`, seq: i + 1, role: "toolResult", runId: run, hidden: true, visible: false, text: "ok" })),
        { activeRunIds: runs },
      );
      await t.finishAllScheduledFunctions(vi.runAllTimers);
      const stored = await t.run((ctx) => ctx.db.query("transcriptRows").filter((q) => q.eq(q.field("role"), "toolResult")).collect());
      expect(stored.length).toBe(24);
    } finally {
      vi.useRealTimers();
    }
  }, 300_000);
});

// CODEX 0.106.0 PASS 19: a run of exactly ROWS_SCANNED rows is read whole.
describe("the rows of a run at the scan's bound", () => {
  async function runOf(t: T, ids: Ids, hidden: number) {
    const m = await startLive(t, ids.chatId);
    await t.run(async (ctx) => {
      for (let i = 1; i <= hidden; i++) {
        await ctx.db.insert("transcriptRows", {
          chatId: ids.chatId, instanceName: "prod", sessionKey: SK, sessionId: "s-1", entryId: `t${i}`, seq: i,
          role: "toolResult", runId: R, hidden: true, visible: false, updatedAt: 1,
        });
      }
      for (let k = 0; k < 3; k++) {
        const seq = hidden + k + 1;
        const rowId = await ctx.db.insert("transcriptRows", {
          chatId: ids.chatId, instanceName: "prod", sessionKey: SK, sessionId: "s-1", entryId: `a${k}`, seq,
          role: "assistant", runId: R, hidden: false, visible: true, textSig: `s${seq}`, textStored: true as const, updatedAt: 1,
        });
        await ctx.db.insert("transcriptRowTexts", { chatId: ids.chatId, rowId, text: `Ligne ${k}.`, updatedAt: 1 });
      }
    });
    return await t.run(async (ctx) => composeQueueTextFull(ctx as never, { ...(await ctx.db.get(m))!, liveTail: true, liveRowsSeq: Number.MAX_SAFE_INTEGER }, ""));
  }
  test("1 597 hidden rows and 3 shown: 1 600 rows, the composition whole", async () => {
    const t = convexTest(schema, modules);
    expect(await runOf(t, await seed(t), 1_597)).toEqual({ text: "Ligne 0.\n\nLigne 1.\n\nLigne 2.", complete: true });
  }, 120_000);
  test("1 598 hidden rows and 3 shown: past the bound, not whole", async () => {
    const t = convexTest(schema, modules);
    expect((await runOf(t, await seed(t), 1_598)).complete).toBe(false);
  }, 120_000);
});

describe("a `replace` without a repère before many large rows (codex 0.106.0 pass 5)", () => {
  test("24 rows of 700 kB stored: the write is accepted within one transaction's reads", async () => {
    const t = convexTest({ schema, modules, transactionLimits: true });
    const ids = await seed(t);
    const m = await startLive(t, ids.chatId);
    await delta(t, m, "Début.\n\nSuite.");
    for (let i = 0; i < 24; i++) {
      await t.run(async (ctx) => {
        const rowId = await ctx.db.insert("transcriptRows", {
          chatId: ids.chatId,
          instanceName: "prod",
          sessionKey: SK,
          sessionId: "s-1",
          entryId: `big${i}`,
          seq: 10 + i,
          role: "assistant",
          runId: R,
          hidden: false,
          visible: true,
          textSig: `s${i}`,
          textStored: true as const,
          updatedAt: 1,
        });
        await ctx.db.insert("transcriptRowTexts", { chatId: ids.chatId, rowId, text: "x".repeat(700_000), updatedAt: 1 });
      });
    }
    // Accepted within one transaction's reads. The rows past the read bound are not all read:
    // the replacement cannot be told safe, and the text shown stays (codex 0.106.0 pass 20).
    expect(await snap(t, m, "Suite.")).toMatchObject({ applied: true });
    expect((await liveRow(t, m))?.text).toBe("Début.\n\nSuite.");
  }, 180_000);
});

// Olivier's decision (2026-11-27): a live text over QUEUE_MAX_TEXT_BYTES (400 kB) leaves the
// queue mode for the rest of its turn — the cumulative mode keeps one text.
describe("a live text over 400 kB leaves the queue mode", () => {
  test("a snapshot over the bound: the bubble is cumulative from then on, its later writes too", async () => {
    const t = convexTest(schema, modules);
    const ids = await seed(t);
    const m = await startLive(t, ids.chatId);
    await snap(t, m, "Début.", mk(1));
    expect((await doc(t, m))?.liveTail).toBe(true);
    await snap(t, m, "a".repeat(410 * 1024), mk(3, [R, 3]));
    let row = await liveRow(t, m);
    expect(row?.liveTail).toBeUndefined();
    expect(row?.liveTailOff).toBe(true);
    expect(row?.pendingText).toBeUndefined();
    expect(row?.text.length).toBe(410 * 1024);
    expect(await doc(t, m)).toMatchObject({ liveTailOff: true });
    expect((await doc(t, m))?.liveTail).toBeUndefined();
    // A later queue write waits for nothing: the cumulative mode.
    await snap(t, m, "Court.", mk(4, [R, 4]));
    row = await liveRow(t, m);
    expect(row?.pendingText).toBeUndefined();
    expect(row?.text).toBe("Court.");
    // …and the terminal ends it as a cumulative bubble.
    await final(t, m, { text: "Fin.", rows: mk(4, [R, 4]) });
    const d = await doc(t, m);
    expect(d).toMatchObject({ status: "complete", text: "Fin." });
    expect(d?.liveTailText).toBeUndefined();
  });

  test("a wait the delta would take over the bound: cumulative, the waiting text shown with the delta", async () => {
    const t = convexTest(schema, modules);
    const ids = await seed(t);
    const m = await startLive(t, ids.chatId);
    await snap(t, m, "Affiché.", mk(1));
    await snap(t, m, "b".repeat(300 * 1024), mk(3, [R, 3]));
    expect((await liveRow(t, m))?.pendingText?.length).toBe(300 * 1024);
    await delta(t, m, "c".repeat(150 * 1024));
    const row = await liveRow(t, m);
    expect(row?.liveTailOff).toBe(true);
    expect(row?.pendingText).toBeUndefined();
    expect(row?.text).toBe("b".repeat(300 * 1024) + "c".repeat(150 * 1024));
  });

  test("the next turn's bubble opens in the queue mode again", async () => {
    const t = convexTest(schema, modules);
    const ids = await seed(t);
    const m = await startLive(t, ids.chatId);
    await snap(t, m, "a".repeat(410 * 1024), mk(1));
    await final(t, m, { text: "Fin." });
    const next = await startLive(t, ids.chatId, "run-next");
    await snap(t, next, "Nouveau.", mk(5), { runId: "run-next" });
    expect((await liveRow(t, next))?.liveTail).toBe(true);
  });
});

// CODEX 0.106.0 PASS 6 [high]: a settled bubble's wait is released only together with its
// stored text — never when this mutation's reads are spent before its composition.
describe("a settled wait and its stored text change together", () => {
  test("the reads spent: nothing released, nothing composed", async () => {
    const t = convexTest(schema, modules);
    const ids = await seed(t);
    const m = await startLive(t, ids.chatId);
    await delta(t, m, "Recorded.\n\nTail.");
    await final(t, m, { text: "Tail.", rows: mk(3, [R, 3]) });
    expect((await doc(t, m))?.pendingTail).toBe("Tail.");
    await t.run(async (ctx) => {
      const rowId = await ctx.db.insert("transcriptRows", {
        chatId: ids.chatId,
        instanceName: "prod",
        sessionKey: SK,
        sessionId: "s-1",
        entryId: "a3",
        seq: 3,
        role: "assistant",
        runId: R,
        hidden: false,
        visible: true,
        textSig: "sig",
        textStored: true as const,
        updatedAt: 1,
      });
      await ctx.db.insert("transcriptRowTexts", { chatId: ids.chatId, rowId, text: "Recorded.", updatedAt: 1 });
    });
    const spent = await t.run((ctx) => releaseHolds(ctx as never, m, { bytes: 10, limit: 10 }));
    expect(spent).toBe(false);
    expect(await doc(t, m)).toMatchObject({ pendingTail: "Tail.", text: "Recorded.\n\nTail." });
    const released = await t.run((ctx) => releaseHolds(ctx as never, m, { bytes: 0, limit: 1024 * 1024 }));
    expect(released).toBe(true);
    const d = await doc(t, m);
    expect(d?.pendingTail).toBeUndefined();
    expect(d?.text).toBe("Recorded.\n\nTail.");
    expect(d?.liveTailText).toBe("Tail.");
  });
});
