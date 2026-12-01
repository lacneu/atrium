/// <reference types="vite/client" />
//
// THE REGROUP WINDOW IS A SPAN OF THE DISPLAY, NOT OF CREATION (convex/displayGroups.ts
// `windowOf`). A regroup groups in display order, and only the window's first unit keeps
// the group it is cached in. The messages written since the last regroup are the most
// recent by creation, but a message is displayed at its `orderTime` when it has one: a
// bubble born late from the transcript rows is placed early, a follow-up dispatched late at
// the end. The span therefore starts right before the recent message displayed FIRST, and
// reads every message displayed from there on, whenever created; cut by its bounds, it goes
// on in a continuation.
//
// Regressions it closes: a late bubble standing first in the window cut one chain in two
// (bench 2026-11-25, spawn-chain-merge, at the 46th message); a span starting at a creation
// time left late bubbles ungrouped and kept a cache an excluded separator had invalidated
// (codex 0.106.1 pass 1). The model test below is the proof: after every write, once the
// continuations ran, the cache equals a full recompute of the whole conversation.
//
// Premise, the regroup's own: every message written since the last regroup is among the
// REGROUP_WINDOW most recent by creation (those a read cut by bytes leaves out are read by
// another regroup); a message moves once written only when the outbox drain dispatches it
// to the end of the display (lib/outboxQueue.ts) — from QUEUED_ORDER_SENTINEL, or, a send
// re-queued once displayed, from inside the display, the drain then planning a regroup
// from the place it leaves. The tests that move messages otherwise check that a cursor or
// a first unit stays right; they do not widen the premise.

import { convexTest, type TestConvex } from "convex-test";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { internal } from "./_generated/api";
import type { Doc, Id } from "./_generated/dataModel";
import schema from "./schema";
import { FACT_READ_BYTES, PATCH_STOP_BYTES, regroupChat, REGROUP_WINDOW, SPAN_READ } from "./displayGroups";
import { groupMessages, type GroupUnit } from "./lib/delegationChain";
import { docBytes } from "./lib/bubbleProjectionStore";
import { deletionStart } from "./lib/displayGroupHead";
import { compareOrder, effectiveOrder, QUEUED_ORDER_SENTINEL } from "./lib/messageOrder";
import { drainNextQueued } from "./lib/outboxQueue";

const modules = import.meta.glob("./**/*.ts");
type T = TestConvex<typeof schema>;

let prevAnon: string | undefined;
beforeEach(() => {
  prevAnon = process.env.OPENCLAW_ENABLE_ANON_AUTH;
  process.env.OPENCLAW_ENABLE_ANON_AUTH = "1";
  // The continuations a cut span plans run on the scheduler (drained by `settle`).
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
});
afterEach(() => {
  vi.useRealTimers();
  if (prevAnon === undefined) delete process.env.OPENCLAW_ENABLE_ANON_AUTH;
  else process.env.OPENCLAW_ENABLE_ANON_AUTH = prevAnon;
});

const SK = "agent:main:atrium:chat:u:c1";
const ROOT = "turn-root";
const childKey = (i: number) => `agent:files:subagent:child-${i}`;
const childRun = (i: number) => `run-child-${i}`;
const announce = (i: number) => `announce:v1:${childKey(i)}:${childRun(i)}`;

type Ctx = { t: T; chatId: Id<"chats">; userId: Id<"users"> };

async function seed(): Promise<Ctx> {
  // Convex's own per-transaction limits (16 MiB read among them): a regroup that passes
  // them fails here as it would in production.
  const t = convexTest({ schema, modules, transactionLimits: true });
  const { chatId, userId } = await t.run(async (ctx) => {
    const userId = await ctx.db.insert("users", {});
    await ctx.db.insert("instances", { name: "prod", gatewayUrl: "ws://gw" });
    // A projected conversation (`transcriptSeenAt`): the scheduled regroup runs on it.
    const chatId = await ctx.db.insert("chats", {
      userId,
      updatedAt: 1,
      instanceName: "prod",
      agentId: "main",
      transcriptSeenAt: 1,
    });
    return { chatId, userId };
  });
  return { t, chatId, userId };
}

/** Insert a message, then regroup as every write of the projection does (the cache of one
 *  regroup is what the next one starts from). */
async function add(c: Ctx, fields: Partial<Doc<"messages">>, regroup = true): Promise<Id<"messages">> {
  return c.t.run(async (ctx) => {
    const id = await ctx.db.insert("messages", {
      chatId: c.chatId,
      userId: c.userId,
      status: "complete" as const,
      text: "x",
      updatedAt: 1,
      role: "assistant" as const,
      ...fields,
    } as never);
    if (regroup) await regroupChat(ctx, c.chatId);
    return id;
  });
}
const bubble = (c: Ctx, runId: string, extra: Partial<Doc<"messages">> = {}) =>
  add(c, { role: "assistant", runId, turnSessionKey: SK, boundInstance: "prod", ...extra });
const userMsg = (c: Ctx, extra: Partial<Doc<"messages">> = {}) => add(c, { role: "user", text: "q", ...extra });

/** The announce of child `i` is a delivery of a child ROOT launched (the launch row). */
async function launched(c: Ctx, i: number): Promise<void> {
  await c.t.run((ctx) =>
    ctx.db.insert("transcriptSpawns", {
      chatId: c.chatId,
      instanceName: "prod",
      sessionKey: SK,
      parentRunId: ROOT,
      childSessionKey: childKey(i),
      childRunId: childRun(i),
      entryId: `n${i}`,
      seq: i,
      createdAt: 1,
    }),
  );
}

/** The cached group, `null` when the bubble is shown alone. */
const groupOf = (c: Ctx, id: Id<"messages">) =>
  c.t.run(async (ctx) => (await ctx.db.get(id))!.displayGroupId ?? null);
const created = (c: Ctx, id: Id<"messages">) => c.t.run(async (ctx) => (await ctx.db.get(id))!._creationTime);

/** Run every continuation the regroups planned. */
const settle = (c: Ctx) => c.t.finishAllScheduledFunctions(vi.runAllTimers);

/** Every message of the conversation, in display order. */
const displayed = (c: Ctx) =>
  c.t.run(async (ctx) =>
    (
      await ctx.db
        .query("messages")
        .withIndex("by_chat", (q) => q.eq("chatId", c.chatId))
        .collect()
    ).sort(compareOrder),
  );

/** A chain of `n` bubbles: ROOT, then the announces of n − 1 children it launched. */
async function chain(c: Ctx, n: number): Promise<Id<"messages">[]> {
  const out = [await bubble(c, ROOT)];
  for (let i = 1; i < n; i++) {
    await launched(c, i);
    out.push(await bubble(c, announce(i)));
  }
  return out;
}

/** An `orderTime` displaying a new message between `a` and `b` (created before it). */
const between = async (c: Ctx, a: Id<"messages">, b: Id<"messages">) => ((await created(c, a)) + (await created(c, b))) / 2;

describe("the span starts before the recent message displayed first", () => {
  test("bubbles created late, each placed before the last: the whole chain stays one group (codex pass 1, finding 1)", async () => {
    const c = await seed();
    await userMsg(c);
    // Each new bubble of the chain is created after the previous one but displayed at a tiny
    // `orderTime`, before every message created so far: past REGROUP_WINDOW of them, the
    // recent ones are all displayed before the oldest recent creation.
    const members = [await bubble(c, ROOT, { orderTime: 1 })];
    for (let i = 1; i <= 30; i++) {
      await launched(c, i);
      members.push(await bubble(c, announce(i), { orderTime: 1 + i }));
    }
    await settle(c);
    for (const m of members) expect(await groupOf(c, m)).toBe(members[0]);
  });

  test("an independent bubble placed inside a grouped chain splits it there, and the tail is headed by its first bubble (codex pass 1, finding 2)", async () => {
    const c = await seed();
    await userMsg(c);
    const a = await chain(c, 31);
    for (const m of a) expect(await groupOf(c, m)).toBe(a[0]);
    const x = await bubble(c, "turn-unrelated", { orderTime: await between(c, a[7]!, a[8]!) });
    await settle(c);
    for (let i = 0; i <= 7; i++) expect(await groupOf(c, a[i]!)).toBe(a[0]);
    expect(await groupOf(c, x)).toBeNull();
    for (let i = 8; i <= 30; i++) expect(await groupOf(c, a[i]!)).toBe(a[8]);
    // Deleting / regenerating from inside the tail starts at the tail's first bubble.
    const ordered = await displayed(c);
    const a9 = ordered.find((m) => m._id === a[9])!;
    expect(deletionStart(ordered, a9)._id).toBe(a[8]);
  });

  test("a chain member born late inside its own chain joins it: one group, never two (bench 2026-11-25)", async () => {
    const c = await seed();
    await userMsg(c);
    const a = await chain(c, 31);
    await launched(c, 99);
    const late = await bubble(c, announce(99), { orderTime: await between(c, a[7]!, a[8]!) });
    await settle(c);
    for (const m of [...a, late]) expect(await groupOf(c, m)).toBe(a[0]);
  });

  test("ties: a message placed exactly at another one's instant is displayed after it (creation breaks the tie)", async () => {
    // Placed at a8's instant: after a8, before a9.
    const c1 = await seed();
    await userMsg(c1);
    const a = await chain(c1, 31);
    const x = await bubble(c1, "turn-unrelated", { orderTime: await created(c1, a[8]!) });
    await settle(c1);
    for (let i = 0; i <= 8; i++) expect(await groupOf(c1, a[i]!)).toBe(a[0]);
    expect(await groupOf(c1, x)).toBeNull();
    for (let i = 9; i <= 30; i++) expect(await groupOf(c1, a[i]!)).toBe(a[9]);
    // Placed at the instant of the message right before the span: the predecessor is a7
    // (displayed before it), not one placed at the same instant after it.
    const c2 = await seed();
    await userMsg(c2);
    const b = await chain(c2, 31);
    const y = await bubble(c2, "turn-unrelated", { orderTime: await created(c2, b[7]!) });
    const z = await bubble(c2, "turn-unrelated-2", { orderTime: await created(c2, b[7]!) });
    await settle(c2);
    for (let i = 0; i <= 7; i++) expect(await groupOf(c2, b[i]!)).toBe(b[0]);
    expect([await groupOf(c2, y), await groupOf(c2, z)]).toEqual([null, null]);
    for (let i = 8; i <= 30; i++) expect(await groupOf(c2, b[i]!)).toBe(b[8]);
  });

  test("a message created before the window but displayed inside it still separates two bubbles", async () => {
    const c = await seed();
    await userMsg(c);
    // A follow-up parked early, dispatched (placed) between the two announces below.
    const followUp = await userMsg(c);
    const root = await bubble(c, ROOT);
    await launched(c, 1);
    const a1 = await bubble(c, announce(1));
    await launched(c, 2);
    const turns: Id<"messages">[] = [];
    for (let i = 0; i < REGROUP_WINDOW; i++) {
      await launched(c, 100 + i);
      turns.push(await bubble(c, announce(100 + i)));
    }
    const a2 = await bubble(c, announce(2));
    await c.t.run(async (ctx) => {
      await ctx.db.patch(followUp, { orderTime: (await ctx.db.get(turns[turns.length - 1]!))!._creationTime + 0.0001 });
      await regroupChat(ctx, c.chatId);
    });
    await settle(c);
    expect(await groupOf(c, a1)).toBe(root);
    // a2 is displayed AFTER the follow-up: it cannot be the same answer as the bubbles above it.
    expect(await groupOf(c, a2)).not.toBe(root);
  });

  test("the recent messages are read once: the span holds them from memory, and reads only the predecessor besides", async () => {
    const c = await seed();
    const big = "y".repeat(20_000);
    for (let i = 0; i < 3 * REGROUP_WINDOW; i++) await add(c, { role: "user", text: big }, false);
    const { bytes, expected } = await c.t.run(async (ctx) => {
      const meter = { bytes: 0 };
      await regroupChat(ctx, c.chatId, meter);
      const newest = await ctx.db
        .query("messages")
        .withIndex("by_chat", (q) => q.eq("chatId", c.chatId))
        .order("desc")
        .take(REGROUP_WINDOW + 1);
      return { bytes: meter.bytes, expected: newest.reduce((n, m) => n + docBytes(m), 0) };
    });
    // The recent ones and their predecessor, each read once.
    expect(bytes).toBe(expected);
  });

  test("recent PLACED bubbles read again from the placed half stay under the read budget (codex pass 2)", async () => {
    const c = await seed();
    const big = "z".repeat(800 * 1024);
    const members = [await bubble(c, ROOT, { orderTime: 1, text: big })];
    for (let i = 1; i < 15; i++) {
      await launched(c, i);
      members.push(await add(c, { runId: announce(i), turnSessionKey: SK, boundInstance: "prod", orderTime: 1 + i, text: big }, i < 14));
    }
    const bytes = await c.t.run(async (ctx) => {
      const meter = { bytes: 0 };
      await regroupChat(ctx, c.chatId, meter);
      return meter.bytes;
    });
    // The chain of bounds (PATCH_STOP_BYTES): writes included, under it — not 18.8 MB.
    expect(bytes).toBeLessThan(PATCH_STOP_BYTES);
    await settle(c);
    for (const m of members) expect(await groupOf(c, m)).toBe(members[0]);
  }, 60_000);

  test("over budget at once, a span with no predecessor still moves forward (its first message is read)", async () => {
    const c = await seed();
    const big = "z".repeat(800 * 1024);
    const members = [await bubble(c, ROOT, { orderTime: 10, text: big })];
    for (let i = 1; i < 14; i++) {
      await launched(c, i);
      members.push(await bubble(c, announce(i), { orderTime: 10 + i, text: big }));
    }
    // A member born late and displayed FIRST of the conversation: it heads the chain now.
    await launched(c, 99);
    const head = await bubble(c, announce(99), { orderTime: 1, text: big });
    await settle(c);
    for (const m of [head, ...members]) expect(await groupOf(c, m)).toBe(head);
  }, 60_000);

  test(`a span longer than SPAN_READ (${SPAN_READ}) is regrouped to its end by continuations`, async () => {
    const c = await seed();
    await userMsg(c);
    const a = await chain(c, 3 * REGROUP_WINDOW);
    const x = await bubble(c, "turn-unrelated", { orderTime: await between(c, a[2]!, a[3]!) });
    // Before the continuations: the end of the chain still reads the cache of before.
    expect(await groupOf(c, a[a.length - 1]!)).toBe(a[0]);
    await settle(c);
    for (let i = 0; i <= 2; i++) expect(await groupOf(c, a[i]!)).toBe(a[0]);
    expect(await groupOf(c, x)).toBeNull();
    for (let i = 3; i < a.length; i++) expect(await groupOf(c, a[i]!)).toBe(a[3]);
  }, 60_000);
});

/** A user message dispatched by the real outbox drain (lib/outboxQueue.ts), which places it
 *  at the end of the display; the dispatch it plans for a gateway is dropped, the regroups
 *  it plans run at the next `settle`. */
async function dispatchThroughDrain(c: Ctx, messageId: Id<"messages">): Promise<void> {
  await c.t.run(async (ctx) => {
    const row = await ctx.db.insert("outbox", {
      chatId: c.chatId,
      userId: c.userId,
      clientMessageId: `drain-${messageId}`,
      messageId,
      text: "q",
      attachmentIds: [],
      status: "queued" as const,
    });
    await drainNextQueued(ctx, c.chatId);
    // Sent: the next drain finds the chat idle.
    await ctx.db.patch(row, { status: "sent" as const });
    for (const f of await ctx.db.system.query("_scheduled_functions").collect()) {
      if (f.state.kind === "pending" && !f.name.includes("displayGroups")) await ctx.scheduler.cancel(f._id);
    }
  });
}

/** Mulberry32: a seeded generator (the model test replays exactly). */
function rng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** The groups a full recompute gives: every message, in display order, no cache. Runs carry
 *  no delivery reference here: each is its own root. */
function reference(all: readonly Doc<"messages">[]): Map<string, string | undefined> {
  const units: GroupUnit[] = all.map((m) => ({
    id: m._id,
    role: m.role,
    ...(m.role === "assistant" && m.runId !== undefined ? { runId: m.runId } : {}),
    ...(m.role === "assistant" && m.turnSessionKey !== undefined ? { sessionKey: m.turnSessionKey } : {}),
    ...(m.role === "assistant" && m.boundInstance !== undefined ? { instanceName: m.boundInstance } : {}),
  }));
  return groupMessages(units, (runId) => runId);
}

/** The cache equals a full recompute (runs carrying no delivery reference). */
async function expectFullRecompute(c: Ctx, step?: number): Promise<void> {
  const all = await displayed(c);
  const want = reference(all);
  const diff = all.flatMap((m, at) =>
    (m.displayGroupId ?? undefined) === want.get(m._id) ? [] : [{ step, at, got: m.displayGroupId, want: want.get(m._id) }],
  );
  expect(diff).toEqual([]);
}

describe("bounds and cursors (codex pass 3): every regroup fits one transaction, and none leaves a part behind", () => {
  const big = "w".repeat(800 * 1024);

  test("writes read their document again: a separator after the head of twelve 800 KiB bubbles rewrites them all within 16 MiB", async () => {
    const c = await seed();
    const a: Id<"messages">[] = [];
    for (let i = 0; i < 12; i++) a.push(await bubble(c, "run-big", { orderTime: 10 + i, text: big }));
    await settle(c);
    for (const m of a) expect(await groupOf(c, m)).toBe(a[0]);
    // Every bubble after the head now heads, or joins, a new group: eleven writes of 800 KiB.
    await userMsg(c, { orderTime: 10.5 });
    await settle(c);
    expect(await groupOf(c, a[0]!)).toBeNull();
    for (let i = 1; i < 12; i++) expect(await groupOf(c, a[i]!)).toBe(a[1]);
  }, 60_000);

  test("a fact probe of five 800 KiB rows near the budget: charged row by row, one row past it at most (codex pass 4)", async () => {
    const c = await seed();
    // The recovery probe of `run-heavy` (its `user` rows by sendId) reads five large rows.
    await c.t.run(async (ctx) => {
      for (let i = 0; i < 5; i++) {
        await ctx.db.insert("transcriptRows", {
          chatId: c.chatId,
          instanceName: "prod",
          sessionKey: SK,
          sessionId: "s-1",
          entryId: `heavy-${i}`,
          seq: i,
          role: "user",
          sendId: "run-heavy",
          hidden: false,
          visible: true,
          text: big,
          updatedAt: 1,
        });
      }
    });
    const a = [await bubble(c, "run-heavy"), await bubble(c, "run-heavy")];
    // The call already near the fact budget (the anchoring of the same regroup shares the
    // meter): the probe reads one row past it, never its five.
    const bytes = await c.t.run(async (ctx) => {
      const meter = { bytes: FACT_READ_BYTES - 1024 };
      await regroupChat(ctx, c.chatId, meter);
      return meter.bytes;
    });
    expect(bytes).toBeLessThan(FACT_READ_BYTES + 2 * big.length);
    expect([await groupOf(c, a[0]!), await groupOf(c, a[1]!)]).toEqual([a[0], a[0]]);
  }, 60_000);

  test("the anchoring writes of the same regroup are charged too: past GROUP_START_BYTES, grouping waits for its own transaction (codex pass 5)", async () => {
    const c = await seed();
    await bubble(c, ROOT);
    // Six launches of ROOT waiting for their anchor, each child row carrying a 360 KiB
    // answer: read then rewritten by the anchoring, ~4.2 MiB in all — ~2.1 MiB read only.
    await c.t.run(async (ctx) => {
      for (let i = 0; i < 6; i++) {
        await ctx.db.insert("transcriptSpawns", {
          chatId: c.chatId,
          instanceName: "prod",
          sessionKey: SK,
          parentRunId: ROOT,
          childSessionKey: `agent:files:subagent:heavy-${i}`,
          childRunId: `run-heavy-child-${i}`,
          entryId: `h${i}`,
          seq: 100 + i,
          createdAt: 1,
          anchorPending: true,
        });
        await ctx.db.insert("subAgents", {
          chatId: c.chatId,
          userId: c.userId,
          instanceName: "prod",
          childSessionKey: `agent:files:subagent:heavy-${i}`,
          childRunId: `run-heavy-child-${i}`,
          kind: "subagent" as const,
          status: "done" as const,
          createdAt: 1,
          updatedAt: 1,
          resultText: "r".repeat(360 * 1024),
        });
      }
    });
    const a = [await add(c, { runId: "run-w", turnSessionKey: SK, boundInstance: "prod" }, false)];
    a.push(await add(c, { runId: "run-w", turnSessionKey: SK, boundInstance: "prod" }, false));
    await c.t.mutation(internal.displayGroups.regroup, { chatId: c.chatId });
    // Not grouped yet: the anchoring took the call past GROUP_START_BYTES, writes counted.
    expect(await groupOf(c, a[1]!)).toBeNull();
    await settle(c);
    expect([await groupOf(c, a[0]!), await groupOf(c, a[1]!)]).toEqual([a[0], a[0]]);
  }, 60_000);

  test("recent messages left unread by bytes are read by another regroup: the small chain they hold is grouped", async () => {
    const c = await seed();
    for (let i = 0; i < 3; i++) await add(c, { runId: "run-small", turnSessionKey: SK, boundInstance: "prod", orderTime: 1 + i }, false);
    for (let i = 0; i < 12; i++) {
      await add(c, { runId: `run-alone-${i}`, turnSessionKey: SK, boundInstance: "prod", orderTime: 10 + i, text: big }, false);
    }
    await c.t.run((ctx) => regroupChat(ctx, c.chatId));
    await settle(c);
    await expectFullRecompute(c);
  }, 60_000);

  test("the conversation's first message keeps no group from before it: moved first, a member heads its chain", async () => {
    const c = await seed();
    const a = await bubble(c, "run-a");
    const b = await bubble(c, "run-a");
    expect([await groupOf(c, a), await groupOf(c, b)]).toEqual([a, a]);
    await c.t.run(async (ctx) => {
      await ctx.db.patch(b, { orderTime: (await ctx.db.get(a))!._creationTime - 1 });
      await regroupChat(ctx, c.chatId);
    });
    await settle(c);
    expect([await groupOf(c, b), await groupOf(c, a)]).toEqual([b, b]);
  });

  test("a continuation whose cursor message moved goes on from where the span stopped", async () => {
    const c = await seed();
    const a: Id<"messages">[] = [];
    for (let i = 0; i < 80; i++) a.push(await bubble(c, "run-long"));
    // A separator inside the chain: the first pass stops on SPAN_READ, a continuation is due.
    await add(c, { role: "user", text: "sep", orderTime: await between(c, a[2]!, a[3]!) });
    for (let i = 0; i < REGROUP_WINDOW; i++) await bubble(c, "run-later");
    // The continuation's cursor (the last unit of the first span) moves to the end.
    const pending = await c.t.run(async (ctx) => (await ctx.db.system.query("_scheduled_functions").collect()).filter((f) => f.state.kind === "pending"));
    const cursor = (pending.find((f) => (f.args[0] as { after?: string }).after !== undefined)!.args[0] as { after: Id<"messages"> }).after;
    await c.t.run(async (ctx) => {
      const all = await ctx.db.query("messages").withIndex("by_chat", (q) => q.eq("chatId", c.chatId)).collect();
      const end = Math.max(...all.map((m) => effectiveOrder(m)));
      await ctx.db.patch(cursor, { orderTime: end + 1 });
      await regroupChat(ctx, c.chatId);
    });
    await settle(c);
    await expectFullRecompute(c);
  });
});

describe("a placed message moved by the outbox drain (codex pass 5)", () => {
  test("a send re-queued after it was displayed, then dispatched to the end: the bubbles it separated join again", async () => {
    const c = await seed();
    const question = await userMsg(c);
    const root = await bubble(c, ROOT);
    // A send displayed right after the root, then refused and re-queued (bridge.requeueForCall).
    const send = await userMsg(c, { text: "plus tard" });
    const a: Id<"messages">[] = [];
    for (let i = 1; i <= 30; i++) {
      await launched(c, i);
      a.push(await bubble(c, announce(i)));
    }
    await settle(c);
    expect(await groupOf(c, a[0]!)).not.toBe(root);
    await c.t.run(async (ctx) => {
      await ctx.db.insert("outbox", {
        chatId: c.chatId,
        userId: c.userId,
        clientMessageId: "later",
        messageId: send,
        text: "plus tard",
        attachmentIds: [],
        status: "queued" as const,
      });
      await drainNextQueued(ctx, c.chatId);
    });
    await c.t.run(async (ctx) => {
      // Only the regroups: the dispatch the drain plans talks to a gateway.
      for (const f of await ctx.db.system.query("_scheduled_functions").collect()) {
        if (f.state.kind === "pending" && !f.name.includes("displayGroups")) await ctx.scheduler.cancel(f._id);
      }
    });
    await settle(c);
    for (const m of a) expect(await groupOf(c, m)).toBe(root);
    expect(await groupOf(c, question)).toBeNull();
  });
});

describe("model: after every write, once the continuations ran, the cache equals a full recompute", () => {
  for (const seedValue of [1, 2, 3, 4]) {
    test(`seed ${seedValue}`, async () => {
      const r = rng(seedValue);
      const c = await seed();
      let runs = 0;
      let current = `run-${runs}`;
      const queued: Id<"messages">[] = [];
      for (let step = 0; step < 140; step++) {
        const roll = r();
        const all = await displayed(c);
        // Positions before the queued follow-ups (they stay displayed last).
        const placeable = all.filter((m) => m.orderTime !== QUEUED_ORDER_SENTINEL);
        if (roll < 0.15 || all.length === 0) {
          await userMsg(c);
        } else if (roll < 0.5) {
          // The current run goes on: one more bubble of the same chain (often longer than
          // 2 × REGROUP_WINDOW).
          await bubble(c, current);
        } else if (roll < 0.62) {
          current = `run-${++runs}`;
          await bubble(c, current);
        } else if (roll < 0.82 && placeable.length > 1) {
          // Born late, placed anywhere: at a message's very instant (a tie) or between two.
          const k = Math.floor(r() * (placeable.length - 1));
          const at = placeable[k]!;
          const orderTime = r() < 0.3 ? effectiveOrder(at) : (effectiveOrder(at) + effectiveOrder(placeable[k + 1]!)) / 2;
          const joins = at.role === "assistant" && at.runId !== undefined && r() < 0.6;
          await bubble(c, joins ? at.runId! : `run-${++runs}`, { orderTime });
        } else if (roll < 0.88) {
          queued.push(await userMsg(c, { orderTime: QUEUED_ORDER_SENTINEL }));
        } else if (roll < 0.94 && queued.length > 0) {
          // A queued follow-up dispatched by the real drain: placed at the end.
          await dispatchThroughDrain(c, queued.shift()!);
        } else if (roll < 0.98 && placeable.some((m) => m.role === "user")) {
          // A send displayed, refused, re-queued, then dispatched by the drain: it moves from
          // inside the display to its end.
          const users = placeable.filter((m) => m.role === "user");
          await dispatchThroughDrain(c, users[Math.floor(r() * users.length)]!._id);
        } else {
          await bubble(c, current);
        }
        // Sometimes the next write lands before the continuations ran; once they ran, the
        // cache is a full recompute — checked every time, not only at the end (a later
        // write displayed early regroups up to the end and would hide an earlier miss).
        if (r() < 0.5) {
          await settle(c);
          await expectFullRecompute(c, step);
        }
      }
      await settle(c);
      await expectFullRecompute(c, -1);
    }, 60_000);
  }
});
