/**
 * THE REPÈRE (0.106.0, OpenClaw ≥ 2026.10.33) — the rows the gateway recorded before a frame.
 *
 * The gateway publishes a recorded row before the `replace` that withdraws its text, and
 * only one connection keeps that order (src/gateway/server-chat.ts `holdDelta`/`holdTerminal`,
 * server-broadcast.ts per-connection `seq` at v2026.10.33). The session subscribes its rows
 * on its own conversation socket; the ledger (providers/openclaw/row-ledger.ts) records them,
 * and every `replace` and terminal is written with the repère read when its frame was:
 * `through`, the highest `seq` before it; `needed`, the turn's assistant rows among them.
 * Pinned here: the ledger itself, the repère of each captured 2026.10.33 frame as the
 * normalizer reads it, and the writer's wire.
 */

import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

import {
  HttpConvexWriter,
  type FinalTextOpts,
  type FinalizeStatus,
  type LiveTextOpts,
  type RowsMark,
} from "../src/convex-writer.js";
import type { SnapshotSource } from "../src/core/snapshot-source.js";
import { LiveTextBaselines } from "../src/providers/openclaw/live-text-baseline.js";
import type { GatewayFrame } from "../src/providers/openclaw/openclaw-client.js";
import { RowLedger } from "../src/providers/openclaw/row-ledger.js";
import { toTranscriptRow } from "../src/providers/openclaw/transcript-rows.js";
import { RunManager } from "../src/providers/openclaw/run-manager.js";
import { drainDeadlines, RecordingWriter } from "./helpers/golden-corpus.js";

const __dirname = dirname(fileURLToPath(import.meta.url));

const row = (seq: number, runId: string, role = "assistant", sessionId = "s-1") => ({
  sessionKey: "k",
  sessionId,
  message: { role, content: [{ type: "text", text: `t${seq}` }], __openclaw: { seq, runId, id: `e${seq}` } },
});

describe("the row ledger", () => {
  it("knows nothing before a row is read on its socket", () => {
    expect(new RowLedger().markFor(() => true)).toBeUndefined();
  });

  it("the highest seq read so far, and the turn's own assistant rows among them", () => {
    const l = new RowLedger();
    l.note(row(3, "r1", "user"));
    l.note(row(4, "r1"));
    l.note(row(5, "other"));
    l.note(row(6, "r1", "toolResult"));
    expect(l.markFor((r) => r === "r1")).toEqual({ through: 6, needed: [{ runId: "r1", seq: 4 }] });
    // A row read twice (the steered user row is broadcast twice) counts once.
    l.note(row(4, "r1"));
    expect(l.markFor((r) => r === "r1")?.needed).toEqual([{ runId: "r1", seq: 4 }]);
  });

  it("another gateway session (a reset) starts it again: its seq count anew", () => {
    const l = new RowLedger();
    l.note(row(40, "r1"));
    l.note(row(2, "r2", "assistant", "s-2"));
    expect(l.markFor(() => true)).toEqual({ through: 2, needed: [{ runId: "r2", seq: 2 }] });
  });

  it("an assistant row with no text (tool calls alone) is not needed: no `replace` withdrew it", () => {
    const l = new RowLedger();
    l.note({ sessionKey: "k", sessionId: "s-1", message: { role: "assistant", content: [{ type: "toolCall", id: "c1" }], __openclaw: { seq: 4, runId: "r1" } } });
    l.note({ sessionKey: "k", sessionId: "s-1", message: { role: "assistant", content: [{ type: "text", text: "  " }], __openclaw: { seq: 5, runId: "r1" } } });
    expect(l.markFor(() => true)).toEqual({ through: 5, needed: [] });
    l.note({ sessionKey: "k", sessionId: "s-1", message: { role: "assistant", content: "Bonjour.", __openclaw: { seq: 6, runId: "r1" } } });
    expect(l.markFor(() => true)?.needed).toEqual([{ runId: "r1", seq: 6 }]);
  });

  // CODEX 0.106.0 PASS 2 [high]: a participant's run is carried from its own socket while
  // rows of no run (a user's) and of other runs reach the owner's socket natively — no order
  // between the two. The repère of a run is told by ITS rows only.
  it("the repère of a run is its own rows': a later row of another run or of no run moves nothing", () => {
    const l = new RowLedger();
    l.note(row(99, "A"));
    l.note(row(100, "u", "user"));
    l.note({ sessionKey: "k", sessionId: "s-1", message: { role: "user", content: "q", __openclaw: { seq: 101, id: "u101" } } });
    l.note(row(102, "B"));
    expect(l.markFor((r) => r === "A")).toEqual({ through: 99, needed: [{ runId: "A", seq: 99 }] });
    // No row of C read: what the gateway recorded for it is not known (codex 0.106.0 pass 19).
    expect(l.markFor((r) => r === "C")).toBeUndefined();
  });

  // CODEX 0.106.0 PASS 19: after a restart, a resumed run's rows were recorded before the
  // subscription; a row of no run read since proves nothing about them.
  it("a resumed run with no row read on the socket, a user's row read since: the repère is unknown", () => {
    const l = new RowLedger();
    l.note({ sessionKey: "k", sessionId: "s-1", message: { role: "user", content: "q", __openclaw: { seq: 2, id: "u2" } } });
    expect(l.markFor((r) => r === "A")).toBeUndefined();
  });

  // CODEX 0.106.0 PASS 3 [medium]: a row the reader hides stores no text — needed, it would
  // hold every later write forever. Read with the reconciler's display rules.
  it("a row the reader hides (a silent NO_REPLY beside a tool call) is not needed; a shown one is", () => {
    const l = new RowLedger();
    const silent = {
      sessionKey: "k",
      sessionId: "s-1",
      message: {
        role: "assistant",
        content: [
          { type: "text", text: "NO_REPLY" },
          { type: "toolCall", id: "c1", name: "exec", arguments: {} },
        ],
        __openclaw: { seq: 4, runId: "r1", id: "e4" },
      },
    };
    const shownSilent = toTranscriptRow(silent.message, silent as never, { sessionKey: "k" });
    l.note(silent, shownSilent);
    expect(l.markFor(() => true)).toEqual({ through: 4, needed: [] });
    const said = row(5, "r1");
    l.note(said, toTranscriptRow(said.message, said as never, { sessionKey: "k" }));
    expect(l.markFor(() => true)).toEqual({ through: 5, needed: [{ runId: "r1", seq: 5 }] });
  });

  it("an unreadable row records nothing", () => {
    const l = new RowLedger();
    l.note({ message: { role: "assistant" } });
    l.note({ message: { role: "assistant", __openclaw: { seq: "7", runId: "r1" } } });
    expect(l.markFor(() => true)).toBeUndefined();
  });

  it("bounded: the most recent assistant rows only", () => {
    const l = new RowLedger();
    for (let s = 1; s <= 100; s++) l.note(row(s, "r1"));
    const mark = l.markFor(() => true)!;
    expect(mark.through).toBe(100);
    expect(mark.needed).toHaveLength(64);
    expect(mark.needed[0]).toEqual({ runId: "r1", seq: 37 });
  });
});

// --- The repère of each captured frame, as the normalizer reads it ------------------------

interface CapturedEntry {
  receivedAt: number;
  socket: "conversation" | "session-events";
  frame: GatewayFrame;
}
interface CapturedTurn {
  gatewayVersion: string;
  sessionKey: string;
  runId: string;
  entries: CapturedEntry[];
}
const CAPTURED = JSON.parse(
  readFileSync(resolve(__dirname, "./fixtures/retired-live-text-frames.json"), "utf-8"),
) as Record<string, CapturedTurn>;

/** The writes of the turn: each replacement and the terminal, with its options. */
class MarkWire extends RecordingWriter {
  readonly marked: Array<{ call: string; replace?: boolean; rows?: RowsMark }> = [];
  override async setSnapshot(
    m: string,
    text: string,
    replace?: boolean,
    _source?: SnapshotSource,
    opts?: LiveTextOpts,
  ): Promise<boolean> {
    this.marked.push({ call: "setSnapshot", ...(replace === true ? { replace } : {}), ...(opts?.rows ? { rows: opts.rows } : {}) });
    return super.setSnapshot(m, text);
  }
  override async finalize(
    m: string,
    status: FinalizeStatus,
    text: string,
    error?: string | null,
    kind?: string | null,
    opts?: FinalTextOpts & Record<string, unknown>,
  ): Promise<void> {
    this.marked.push({ call: "finalize", ...(opts?.rows ? { rows: opts.rows } : {}) });
    void error;
    void kind;
    return super.finalize(m, status, text);
  }
}

/** Replay a captured turn as ONE socket delivers it: its rows read into the ledger, its
 *  conversation frames fed — each in the captured order. Returns the writes and, for each,
 *  the repère the ledger held when the frame that wrote it was read. */
async function replayOnOneSocket(turn: CapturedTurn) {
  const writer = new MarkWire();
  const manager = new RunManager("chat-ledger", turn.sessionKey, writer);
  manager.setGatewayVersionSource(() => turn.gatewayVersion);
  const ledger = new RowLedger();
  manager.setRowLedger(ledger);
  const baselines = new LiveTextBaselines();
  const base = turn.entries[0]!.receivedAt;
  const at = (e: CapturedEntry): number => 1000 + (e.receivedAt - base) / 1000;
  manager.armReplayBuffer();
  await manager.beginTurn(at(turn.entries[0]!), turn.runId);
  const expected: Array<RowsMark | undefined> = [];
  let now = at(turn.entries[0]!);
  for (const entry of turn.entries) {
    now = await drainDeadlines(manager, now, 64, at(entry));
    now = at(entry);
    if (entry.socket === "session-events") {
      ledger.note(entry.frame.payload as Record<string, unknown>);
      continue;
    }
    const before = writer.marked.length;
    const mark = ledger.markFor((r) => manager.sameRun(r, turn.runId));
    await manager.feed(baselines.project(entry.frame).frame, now);
    for (let i = before; i < writer.marked.length; i++) expected[i] = mark;
  }
  await drainDeadlines(manager, now);
  await manager.completionsIdle();
  return { writer, expected };
}

/** The turns that write a reply of their own (the fourth answers through the message tool:
 *  no reply text, nothing to mark — retired-live-text.test.ts `SENT`). */
const SENT = ["longReply", "toolsThenReply", "rowAfterEmptying"] as const;

describe("every `replace` and the terminal carry the repère of their frame (captured 2026.10.33 turns)", () => {
  for (const name of SENT) {
    it(name, async () => {
      const { writer, expected } = await replayOnOneSocket(CAPTURED[name]!);
      const marked = writer.marked.filter((w) => w.replace === true || w.call === "finalize");
      expect(marked.length).toBeGreaterThan(0);
      for (const [i, w] of writer.marked.entries()) {
        if (w.replace !== true && w.call !== "finalize") {
          // An extension carries none: it only adds to the text.
          expect(w.rows, `write ${i}`).toBeUndefined();
          continue;
        }
        expect(w.rows, `write ${i} (${w.call})`).toEqual(expected[i]);
      }
      // The terminal of a turn whose rows were read names them.
      const fin = writer.marked.find((w) => w.call === "finalize");
      expect(fin?.rows?.needed.length ?? 0).toBeGreaterThan(0);
    });
  }

  it("no ledger (a gateway before 2026.10.33, a test): no repère on any write", async () => {
    const turn = CAPTURED.longReply!;
    const writer = new MarkWire();
    const manager = new RunManager("chat-ledger", turn.sessionKey, writer);
    manager.setGatewayVersionSource(() => turn.gatewayVersion);
    const baselines = new LiveTextBaselines();
    manager.armReplayBuffer();
    await manager.beginTurn(1000, turn.runId);
    for (const entry of turn.entries) {
      if (entry.socket === "conversation") await manager.feed(baselines.project(entry.frame).frame, 1000);
    }
    await drainDeadlines(manager, 1000);
    expect(writer.marked.every((w) => w.rows === undefined)).toBe(true);
  });
});

// --- The writer's wire ------------------------------------------------------------------

describe("HttpConvexWriter — the repère rides a queue-mode replacement and terminal only", () => {
  function wire() {
    const sent: Array<Record<string, unknown>> = [];
    const fetchImpl = (async (_url: unknown, init: { body: string }) => {
      sent.push(JSON.parse(init.body) as Record<string, unknown>);
      return { ok: true, json: async () => ({ ok: true, applied: true }) } as unknown as Response;
    }) as unknown as typeof fetch;
    const w = new HttpConvexWriter({ convexHttpActionsUrl: "http://test.invalid", ingestSecret: "s", deltaFlushMs: 1, fetchImpl });
    return { w, sent };
  }
  const rows: RowsMark = { through: 7, needed: [{ runId: "r1", seq: 7 }] };

  it("queue mode: on the replacement and the finalize", async () => {
    const { w, sent } = wire();
    await w.setSnapshot("m1", "Hello", false, "chat_delta", { tail: true });
    await w.setSnapshot("m1", "", true, "chat_delta_replace", { tail: true, rows });
    await w.finalize("m1", "complete", "", null, null, { tail: true, rows });
    expect(sent.map((o) => [o.op, o.rows])).toEqual([
      ["appendDelta", undefined],
      ["setSnapshot", rows],
      ["finalize", rows],
    ]);
  });

  it("cumulative: never, whatever the caller passes", async () => {
    const { w, sent } = wire();
    await w.setSnapshot("m1", "Hello", true, "chat_delta_replace", { rows });
    await w.finalize("m1", "complete", "Hello", null, null, { rows });
    expect(sent.every((o) => o.rows === undefined)).toBe(true);
  });
});

// CODEX 0.106.0 PASS 1 [medium]: a frame worked later than it arrived — the pre-ack buffer
// replays a turn's first frames at `beginTurn` — keeps the repère of its ARRIVAL. Read when
// worked, both replacements claimed the row read between them: the first would show the row
// and, after it, the text that still holds it.
describe("a frame worked after it arrived keeps the repère of its arrival", () => {
  it("two replacements buffered before the ack, a row read between them", async () => {
    const SK = "agent:main:atrium:chat:u:c1";
    const RUN = "webchat-run-1";
    const writer = new MarkWire();
    const manager = new RunManager("chat-ledger", SK, writer);
    manager.setGatewayVersionSource(() => "2026.10.33");
    const ledger = new RowLedger();
    manager.setRowLedger(ledger);
    const chat = (seq: number, text: string): GatewayFrame =>
      ({
        type: "event",
        event: "chat",
        payload: {
          runId: RUN,
          sessionKey: SK,
          seq,
          state: "delta",
          replace: true,
          message: { role: "assistant", content: [{ type: "text", text }] },
        },
      }) as unknown as GatewayFrame;
    ledger.note({ sessionKey: SK, sessionId: "s-1", message: { role: "user", content: "q", __openclaw: { seq: 1, id: "u1" } } });
    manager.armReplayBuffer();
    await manager.feed(chat(1, "A"), 1000);
    ledger.note({ sessionKey: SK, sessionId: "s-1", message: { role: "assistant", content: [{ type: "text", text: "A" }], __openclaw: { seq: 2, runId: RUN, id: "a2" } } });
    await manager.feed(chat(2, ""), 1001);
    await manager.beginTurn(1002, RUN);
    await drainDeadlines(manager, 1002);
    const marks = writer.marked.filter((w) => w.replace === true).map((w) => w.rows);
    expect(marks).toEqual([undefined, { through: 2, needed: [{ runId: RUN, seq: 2 }] }]);
  });
});

// CODEX 0.106.0 PASS 4 [high]: a frame stashed under its client name is renamed when it is
// worked (the link learned meanwhile) — a new object, which must keep the repère of the
// frame's ARRIVAL, `undefined` included.
describe("a frame renamed after it arrived keeps the repère of its arrival", () => {
  it("the canonical copy carries the arrival snapshot", () => {
    const SK = "agent:main:atrium:chat:u:c1";
    const manager = new RunManager("chat-ledger", SK, new MarkWire());
    manager.setGatewayVersionSource(() => "2026.10.33");
    const ledger = new RowLedger();
    manager.setRowLedger(ledger);
    type Internals = {
      noteArrivalLedger(frame: unknown): void;
      linkRuns(client: string, execution: string): boolean;
      frameLedger: WeakMap<object, unknown>;
    };
    const m = manager as unknown as Internals;
    const frame = {
      type: "event",
      event: "chat",
      payload: { runId: "client-run", sessionKey: SK, state: "delta", replace: true, message: { role: "assistant", content: "x" } },
    };
    // Arrived with nothing on the socket yet: its repère is `undefined`.
    m.noteArrivalLedger(frame);
    expect(m.frameLedger.has(frame)).toBe(true);
    // A row read after it, then the link learned: the copy must not take the ledger of now.
    ledger.note({ sessionKey: SK, sessionId: "s-1", message: { role: "assistant", content: "x", __openclaw: { seq: 5, runId: "exec-run" } } });
    expect(m.linkRuns("client-run", "exec-run")).toBe(true);
    const copy = manager.canonicalFrame(frame);
    expect(copy).not.toBe(frame);
    expect(m.frameLedger.has(copy)).toBe(true);
    expect(m.frameLedger.get(copy)).toBeUndefined();
  });
});
