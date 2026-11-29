/// <reference types="vite/client" />
//
// QUEUE MODE (lib/liveTail.ts): after a resume whose tail is unknown, the bridge closes the
// turn with a `finalize` carrying `tail: true` and NO `text` — "keep what the bubble shows"
// (`finalizeMessageCore`: an absent text keeps the shown text and its hold levels). Driven
// through the real `POST /bridge/ingest` route: accepted ONCE (200, one trace), and refused
// (400, nothing written) without `tail` — a cumulative terminal always states its text.

import { convexTest, type TestConvex } from "convex-test";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { api, internal } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import schema from "./schema";

const modules = import.meta.glob("./**/*.ts");
type T = TestConvex<typeof schema>;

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

async function seed(t: T) {
  const seeded = await t.run(async (ctx) => {
    const admin = await ctx.db.insert("users", {});
    await ctx.db.insert("profiles", { userId: admin, role: "admin" as const });
    const instanceId = await ctx.db.insert("instances", { name: "prod", gatewayUrl: "ws://gw", config: { transcriptProjection: "on" } as never });
    const userId = await ctx.db.insert("users", {});
    await ctx.db.insert("profiles", { userId, role: "user" as const, canonical: "u" });
    const chatId = await ctx.db.insert("chats", { userId, updatedAt: 1, instanceName: "prod", agentId: "main" });
    return { admin, instanceId, userId, chatId };
  });
  const minted = await t.withIdentity({ subject: `${seeded.admin}|session` }).action(api.bridgeAuth.mintBridgeSecret, { instanceId: seeded.instanceId });
  await apply(t, seeded.chatId, [], { kind: "page" });
  const m = (await t.mutation(internal.stream.startAssistant, {
    chatId: seeded.chatId,
    runId: R,
    turnSessionKey: SK,
    boundInstanceName: "prod",
    projectedTurn: true,
  } as never)) as Id<"messages">;
  return { ...seeded, m, secret: minted.plaintext };
}
async function apply(t: T, chatId: Id<"chats">, rows: unknown[], extra: Record<string, unknown> = {}) {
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
const row = (entryId: string, seq: number, text: string) => ({
  entryId,
  seq,
  role: "assistant",
  runId: R,
  hidden: false,
  visible: true,
  text,
  blocks: [{ type: "text", text }],
});
const w = { expectedRunId: R, boundInstanceName: "prod", tail: true };
const delta = (t: T, m: Id<"messages">, text: string) => t.mutation(internal.stream.appendDelta, { messageId: m, text, ...w } as never);
const replace = (t: T, m: Id<"messages">, text: string) =>
  t.mutation(internal.stream.setSnapshot, { messageId: m, text, replace: true, ...w } as never);
const post = (t: T, secret: string, body: unknown) =>
  t.fetch("/bridge/ingest", {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${secret}` },
    body: JSON.stringify(body),
  });
const finalizeTraces = (t: T) =>
  t.run(async (ctx) =>
    (await ctx.db.query("traceEvents").collect())
      .filter((e) => e.kind === "openclaw.ingest")
      .map((e) => ({ ...e, meta: JSON.parse(String(e.meta ?? "{}")) as { op?: string; textLen?: number } }))
      .filter((e) => e.meta.op === "finalize"),
  );
const doc = (t: T, m: Id<"messages">) => t.run((ctx) => ctx.db.get(m));
async function shown(t: T, userId: Id<"users">, chatId: Id<"chats">, m: Id<"messages">) {
  const all = (await t.withIdentity({ subject: userId }).query(api.messages.listByChat, { chatId: chatId as string })) as unknown as Array<{
    _id: string;
    text: string;
    rowLayout?: Array<{ start: number; end: number }>;
    activeRows?: { text: string; tail?: string; rowLayout?: Array<{ start: number; end: number }> };
  }>;
  const v = all.find((x) => x._id === m)!;
  // A settled queue bubble is served as its stored text, its rows then its own text, joined
  // as `composeBubble` joins them (convex/messages.ts, codex 0.106.0 pass 1).
  const pieces =
    v.activeRows !== undefined
      ? [
          ...(v.rowLayout !== undefined
            ? v.rowLayout.map((r) => v.text.slice(r.start, r.end))
            : v.activeRows.rowLayout !== undefined
              ? v.activeRows.rowLayout.map((r) => v.activeRows!.text.slice(r.start, r.end))
              : v.activeRows.text.split("\n\n")),
          v.activeRows.tail ?? "",
        ]
      : v.text.split("\n\n");
  return pieces.map((p) => p.trim()).filter((p) => p !== "");
}

describe("ingest finalize without text, queue mode: keep what the bubble shows", () => {
  const keep = (m: Id<"messages">) => ({ op: "finalize", messageId: m, status: "complete", error: null, runId: R, tail: true });

  test("without rows: the live text stays — 200, once", async () => {
    const t = convexTest(schema, modules);
    const s = await seed(t);
    await delta(t, s.m, "Partiel");
    const res = await post(t, s.secret, keep(s.m));
    expect(res.status).toBe(200);
    // Its own text IS the composition (no row): kept once, never a second copy.
    expect(await doc(t, s.m)).toMatchObject({ status: "complete", text: "Partiel" });
    expect((await doc(t, s.m))?.liveTailText).toBeUndefined();
    expect(await finalizeTraces(t)).toHaveLength(1);
    expect((await finalizeTraces(t))[0]!.meta).toMatchObject({ textLen: 0 });
  });

  test("with rows: the rows, then the live text", async () => {
    const t = convexTest(schema, modules);
    const s = await seed(t);
    await delta(t, s.m, "Un.");
    await apply(t, s.chatId, [row("a3", 3, "Un.")]);
    await replace(t, s.m, "");
    await delta(t, s.m, "Suite");
    expect((await post(t, s.secret, keep(s.m))).status).toBe(200);
    expect(await doc(t, s.m)).toMatchObject({ status: "complete", text: "Un.\n\nSuite", liveTailText: "Suite", liveRowsSeq: 3 });
    expect(await shown(t, s.userId, s.chatId, s.m)).toEqual(["Un.", "Suite"]);
    expect(await finalizeTraces(t)).toHaveLength(1);
  });

  test("with a hold level waiting for its row: kept, released when the row lands", async () => {
    const t = convexTest(schema, modules);
    const s = await seed(t);
    await delta(t, s.m, "A.");
    // The `replace` that withdrew `A.`, read after its row (its repère): it waits for that row.
    await t.mutation(internal.stream.setSnapshot, {
      messageId: s.m,
      text: "",
      replace: true,
      rows: { through: 3, needed: [{ runId: R, seq: 3 }] },
      ...w,
    } as never);
    await delta(t, s.m, "B");
    expect((await post(t, s.secret, keep(s.m))).status).toBe(200);
    expect(await doc(t, s.m)).toMatchObject({ status: "complete", text: "A.", pendingTail: "B" });
    expect(await shown(t, s.userId, s.chatId, s.m)).toEqual(["A."]);
    await apply(t, s.chatId, [row("a3", 3, "A.")]);
    expect(await shown(t, s.userId, s.chatId, s.m)).toEqual(["A.", "B"]);
    expect((await doc(t, s.m))?.text).toBe("A.\n\nB");
  });

  test("without `tail`: refused as an invalid body, nothing written", async () => {
    const t = convexTest(schema, modules);
    const s = await seed(t);
    await t.mutation(internal.stream.setSnapshot, { messageId: s.m, text: "Cumulatif", expectedRunId: R, boundInstanceName: "prod" } as never);
    const { tail: _tail, ...cumulative } = keep(s.m);
    const res = await post(t, s.secret, cumulative);
    expect(res.status).toBe(400);
    expect((await doc(t, s.m))?.status).toBe("streaming");
    expect(await finalizeTraces(t)).toHaveLength(0);
    // …and a non-string text is refused even with `tail`.
    expect((await post(t, s.secret, { ...keep(s.m), text: 42 })).status).toBe(400);
    expect((await doc(t, s.m))?.status).toBe("streaming");
  });
});

// THE REPÈRE over the wire (0.106.0): the bridge sends it on a queue-mode `replace` and
// terminal (bridge row-ledger.ts); the ingest relays a well-formed one and drops any other —
// a malformed repère costs the pairing of that write, never the write.
describe("ingest of a queue-mode write's repère", () => {
  const snapshot = (m: Id<"messages">, rows: unknown) => ({ op: "setSnapshot", messageId: m, text: "", replace: true, runId: R, tail: true, rows });
  const liveRowOf = (t: T, m: Id<"messages">) =>
    t.run((ctx) => ctx.db.query("streamingText").withIndex("by_message", (q) => q.eq("messageId", m)).first());

  test("a well-formed repère is relayed: the write waits for its row", async () => {
    const t = convexTest(schema, modules);
    const s = await seed(t);
    await delta(t, s.m, "A.");
    expect((await post(t, s.secret, snapshot(s.m, { through: 3, needed: [{ runId: R, seq: 3 }] }))).status).toBe(200);
    expect(await liveRowOf(t, s.m)).toMatchObject({ text: "A.", pendingText: "", pendingRowsThrough: 3, pendingRowsNeeded: [{ runId: R, seq: 3 }] });
  });

  test.each([
    ["a negative through", { through: -1, needed: [] }],
    ["a needed row without a run", { through: 3, needed: [{ seq: 3 }] }],
    ["a non-integer seq", { through: 3, needed: [{ runId: R, seq: 2.5 }] }],
    ["not an object", "3"],
  ])("%s: dropped, the write applied as one without a repère", async (_name, rows) => {
    const t = convexTest(schema, modules);
    const s = await seed(t);
    await delta(t, s.m, "A.");
    expect((await post(t, s.secret, snapshot(s.m, rows))).status).toBe(200);
    const row = await liveRowOf(t, s.m);
    expect(row?.pendingText).toBeUndefined();
    expect(row?.pendingRowsNeeded).toBeUndefined();
  });
});
