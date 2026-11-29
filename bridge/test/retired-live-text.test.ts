/**
 * QUEUE MODE — from OpenClaw 2026.10.33 a run's live stream is its TAIL.
 *
 * The gateway withdraws from a run's chat buffer the text it has just recorded in the
 * transcript (src/gateway/server-chat-transcript-publication.ts `retireTranscript`,
 * src/gateway/server-chat-buffer.ts `bufferVisibleText`): the `chat` delta that follows is
 * `replace: true` and carries the tail not recorded yet — nothing, on every turn of the
 * bench. A terminal states that tail in `openclawDisplayContent` beside the run's complete
 * `content` (src/gateway/server-chat.ts `emitChatTerminal`), and `chat.history`'s
 * `inFlightRun.text` is the tail too (src/gateway/chat-inflight-snapshot.ts).
 *
 * The Control UI keeps two carriers — its durable rows and its stream — and replaces the
 * stream on every `replace` (ui/src/pages/chat/chat-gateway.ts:442-457). The bridge does
 * the same and composes nothing: the bubble's live text is the stream as given, every
 * write says so (`tail: true`), and Convex shows the run's rows before it. What is pinned
 * here, link by link:
 *  - the four turns captured on that gateway (fixtures/retired-live-text-frames.json),
 *    replayed in their real arrival order across the two sockets, with and without the
 *    transcript's rows: the writer receives exactly the stream, and the same writes either
 *    way;
 *  - the terminal: the tail as its text, `retired` and `complete` when the gateway retired
 *    part of the run, and a replacement the socket lost covered by it;
 *  - the steer cut: written only once the rows received before the steer's row are applied,
 *    on the copy of that row that names its target (the row is broadcast twice), then the
 *    stream opens the new segment;
 *  - a restart and a re-read of `inFlightRun`: written as replacements;
 *  - the writer's wire: the fields ride a queue-mode write only;
 *  - every gateway before 2026.10.33, and an unknown one: cumulative, unchanged.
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
} from "../src/convex-writer.js";
import type { SnapshotSource } from "../src/core/snapshot-source.js";
import { LiveTextBaselines } from "../src/providers/openclaw/live-text-baseline.js";
import {
  Normalizer,
  liveTextIsTail,
  sanitizeDisplay,
  type BridgeEvent,
} from "../src/providers/openclaw/normalizer.js";
import { OpenClawConnection, type GatewayFrame } from "../src/providers/openclaw/openclaw-client.js";
import { RunManager } from "../src/providers/openclaw/run-manager.js";
import { liveStableLength } from "../src/providers/openclaw/sanitize.js";
import {
  TranscriptShadow,
  type SessionEventListener,
  type TranscriptApply,
} from "../src/providers/openclaw/transcript-shadow.js";
import { drainDeadlines, loadCorpus, replay, RecordingWriter } from "./helpers/golden-corpus.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
/** The gateway these turns are read from: the first whose stream is the tail. */
const GATEWAY = "2026.10.33";

// --- What the writer is asked, call by call --------------------------------------------

type Write =
  | { call: "appendDelta"; messageId: string; text: string; opts?: LiveTextOpts }
  | {
      call: "setSnapshot";
      messageId: string;
      text: string;
      replace?: boolean;
      source?: SnapshotSource;
      opts?: LiveTextOpts;
    }
  | { call: "finalize"; messageId: string; status: FinalizeStatus; text: string; opts?: FinalTextOpts }
  | { call: "splitSegment"; messageId: string; afterMessageId: string | null; text?: string; opts?: LiveTextOpts };

/** Every live-text write, with its arguments, and the live text each bubble then holds
 *  (a delta appends, a snapshot replaces — what Convex holds before its own rules). */
class Wire extends RecordingWriter {
  readonly writes: Write[] = [];
  readonly live = new Map<string, string>();
  constructor(readonly log: string[] = []) {
    super();
  }
  override async startAssistant(chatId: string, runId: string | null): Promise<string> {
    const id = await super.startAssistant(chatId, runId);
    this.live.set(id, "");
    return id;
  }
  override async appendDelta(messageId: string, text: string, opts?: LiveTextOpts): Promise<void> {
    this.writes.push({ call: "appendDelta", messageId, text, ...(opts ? { opts } : {}) });
    this.live.set(messageId, (this.live.get(messageId) ?? "") + text);
    this.log.push(`delta:${text}`);
  }
  override async setSnapshot(
    messageId: string,
    text: string,
    replace?: boolean,
    source?: SnapshotSource,
    opts?: LiveTextOpts,
  ): Promise<boolean> {
    this.writes.push({ call: "setSnapshot", messageId, text, replace, source, ...(opts ? { opts } : {}) });
    this.live.set(messageId, text);
    this.log.push(`snapshot:${messageId}:${text}`);
    return true;
  }
  override async finalize(
    messageId: string,
    status: FinalizeStatus,
    text: string,
    _error?: string | null,
    _kind?: string | null,
    opts?: FinalTextOpts & Record<string, unknown>,
  ): Promise<void> {
    const { tail, retired, complete, keepText } = opts ?? {};
    const queue: FinalTextOpts = {
      ...(tail ? { tail } : {}),
      ...(retired ? { retired } : {}),
      ...(complete !== undefined ? { complete } : {}),
      ...(keepText ? { keepText } : {}),
    };
    this.writes.push({
      call: "finalize",
      messageId,
      status,
      text,
      ...(Object.keys(queue).length > 0 ? { opts: queue } : {}),
    });
    this.log.push(`finalize:${messageId}:${text}`);
  }
  /** The writes to one bubble. */
  of(messageId: string): Write[] {
    return this.writes.filter((w) => w.messageId === messageId);
  }
}

/** A writer that also cuts (convex/stream.ts `splitSegment`): the next segment is a new
 *  bubble. */
class CuttingWire extends Wire {
  async splitSegment(
    messageId: string,
    afterMessageId: string | null,
    text?: string,
    opts?: LiveTextOpts,
  ): Promise<string | null> {
    this.writes.push({ call: "splitSegment", messageId, afterMessageId, text, ...(opts ? { opts } : {}) });
    this.log.push(`split:${messageId}:${JSON.stringify(text)}`);
    return this.startAssistant("chat-1", null);
  }
}

// --- The captured turns ---------------------------------------------------------------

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
) as Record<"longReply" | "toolsThenReply" | "rowAfterEmptying" | "messageToolRows", CapturedTurn>;
const TURNS = ["longReply", "toolsThenReply", "rowAfterEmptying", "messageToolRows"] as const;
/** The turns a chat.send of this conversation opened: replayed through the whole chain.
 *  `messageToolRows` is a requester-settle run, which the run manager only opens in the
 *  wake of the turn that yielded (not captured here): it is replayed at the normalizer. */
const SENT = ["longReply", "toolsThenReply", "rowAfterEmptying"] as const;

const payloadOf = (e: CapturedEntry): Record<string, unknown> =>
  (e.frame as { payload: Record<string, unknown> }).payload;

function textOf(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .filter((b): b is { type: "text"; text?: string } => b?.type === "text")
    .map((b) => b.text ?? "")
    .join("");
}
const messageText = (message: unknown): string =>
  textOf((message as { content?: unknown } | null | undefined)?.content);

/** What the Control UI's stream holds after each entry (`chatStream`): a delta's
 *  `message`, whatever its length; a terminal's display message
 *  (src/shared/assistant-display-content.ts `projectAssistantDisplayContent`). The
 *  frames are projected by the connection's baselines first, as the bridge's are. */
function controlUiStream(turn: CapturedTurn): string[] {
  const baselines = new LiveTextBaselines();
  let stream = "";
  return turn.entries.map((entry) => {
    if (entry.socket !== "conversation" || entry.frame.event !== "chat") return stream;
    const p = (baselines.project(entry.frame).frame as { payload: Record<string, unknown> }).payload;
    const m = p.message as Record<string, unknown> | undefined;
    if (p.state === "delta" && m !== undefined) stream = messageText(m);
    if (p.state === "final") {
      stream =
        m === undefined
          ? ""
          : Array.isArray(m.openclawDisplayContent)
            ? textOf(m.openclawDisplayContent)
            : messageText(m);
    }
    return stream;
  });
}

/** The live text a write of `stream` shows (normalizer.ts `applyVisible`: sanitized, cut
 *  before a tail the sanitizer may still rewrite). */
const liveOf = (stream: string, sessionKey: string): string =>
  sanitizeDisplay(stream.slice(0, liveStableLength(stream)), sessionKey);

/** The reconciler of the turn's session, as session.ts wires it. `apply` is Convex. */
function shadowFor(
  sessionKey: string,
  manager: RunManager,
  apply: (report: TranscriptApply) => Promise<void> = async () => {},
  foreground: string | null = null,
) {
  let listener: SessionEventListener | null = null;
  const cuts: Promise<void>[] = [];
  const shadow = new TranscriptShadow({
    chatId: "c1",
    sessionKey,
    readHistory: async () => ({ kind: "delta", messages: [], deltaCursor: "c:1", sessionInfo: {} }),
    apply,
    events: {
      attach: (_key, l) => {
        listener = l;
        return () => {
          listener = null;
        };
      },
    },
    ...(foreground === null
      ? {}
      : { foregroundRunId: () => foreground, foregroundRunIds: () => [foreground] }),
    onUserRow: (row, rowsBefore) => {
      cuts.push(manager.onUserRow(row, rowsBefore));
    },
    sleep: async () => {},
    now: () => 1000,
    log: () => {},
  });
  shadow.configure({});
  return {
    shadow,
    cuts,
    message: (payload: Record<string, unknown>) => listener!.onSessionMessage(payload),
  };
}

/** Replay one captured turn through the connection's live-text baselines, the run
 *  manager, the normalizer and the sink, on the captured clock and in the captured order
 *  of the two sockets. `rows: false` is the bridge that never hears the transcript (the
 *  first turn after a bridge restart: lot-0 bench, 4 catalogues out of 4). */
async function replayTurn(turn: CapturedTurn, opts: { rows: boolean }) {
  const writer = new Wire();
  const manager = new RunManager("chat-retired", turn.sessionKey, writer);
  manager.setGatewayVersionSource(() => turn.gatewayVersion);
  const baselines = new LiveTextBaselines();
  const shadow = shadowFor(turn.sessionKey, manager, async () => {}, turn.runId);
  const base = turn.entries[0]!.receivedAt;
  const at = (e: CapturedEntry): number => 1000 + (e.receivedAt - base) / 1000;
  manager.armReplayBuffer();
  await manager.beginTurn(at(turn.entries[0]!), turn.runId);
  /** The live text shown right after each captured entry was read. */
  const afterEntry: string[] = [];
  let now = at(turn.entries[0]!);
  for (const entry of turn.entries) {
    now = await drainDeadlines(manager, now, 64, at(entry));
    now = at(entry);
    if (entry.socket === "conversation") {
      await manager.feed(baselines.project(entry.frame).frame, now);
    } else if (opts.rows) {
      shadow.message(payloadOf(entry));
      await shadow.shadow.idle();
    }
    afterEntry.push([...writer.live.values()].at(-1) ?? "");
  }
  await drainDeadlines(manager, now);
  await manager.completionsIdle();
  shadow.shadow.close();
  return { writer, afterEntry };
}

/** Index of the turn's emptying delta and of its final among the entries. */
function landmarks(turn: CapturedTurn): { emptying: number; final: number; complete: string } {
  const emptying = turn.entries.findIndex(
    (e) =>
      e.socket === "conversation" &&
      e.frame.event === "chat" &&
      payloadOf(e).state === "delta" &&
      payloadOf(e).replace === true &&
      messageText(payloadOf(e).message) === "",
  );
  const final = turn.entries.findIndex(
    (e) => e.socket === "conversation" && e.frame.event === "chat" && payloadOf(e).state === "final",
  );
  return { emptying, final, complete: messageText(payloadOf(turn.entries[final]!).message) };
}

describe("captured on 2026.10.33 — the turn replayed in its arrival order", () => {
  it("the capture holds what it is replayed for: an emptying delta, then a final whose display tail is empty", () => {
    for (const name of TURNS) {
      const turn = CAPTURED[name];
      expect(turn.gatewayVersion, name).toBe(GATEWAY);
      const { emptying, final, complete } = landmarks(turn);
      expect(emptying, name).toBeGreaterThan(0);
      expect(final, name).toBeGreaterThan(emptying);
      expect(complete.trim(), name).not.toBe("");
      expect(payloadOf(turn.entries[emptying]!).deltaText, name).toBe("");
      // The terminal says so itself: a complete `content`, and a display tail that holds
      // no text (a widget turn keeps its canvas block there).
      const display = (payloadOf(turn.entries[final]!).message as { openclawDisplayContent?: unknown })
        .openclawDisplayContent;
      expect(Array.isArray(display), name).toBe(true);
      expect(textOf(display), name).toBe("");
    }
  });

  it("the visible text row of the run arrives on the other socket, before the delta or just after", () => {
    const order = (name: (typeof TURNS)[number]): number => {
      const turn = CAPTURED[name];
      const { emptying } = landmarks(turn);
      const row = turn.entries.findLastIndex(
        (e) =>
          e.socket === "session-events" &&
          messageText(payloadOf(e).message).trim() !== "" &&
          (payloadOf(e).message as { role?: string }).role === "assistant",
      );
      return row - emptying;
    };
    expect(order("longReply")).toBeLessThan(0);
    expect(order("toolsThenReply")).toBeLessThan(0);
    expect(order("rowAfterEmptying")).toBeGreaterThan(0);
  });

  for (const rows of [true, false]) {
    const mode = rows ? "with the transcript's rows" : "without the transcript's rows";
    for (const name of SENT) {
      it(`${name}, ${mode}: the writer receives exactly the stream, every write in queue mode`, async () => {
        const turn = CAPTURED[name];
        const { emptying, final, complete } = landmarks(turn);
        const ui = controlUiStream(turn);
        const { writer, afterEntry } = await replayTurn(turn, { rows });
        expect(writer.live.size, "one bubble").toBe(1);
        const [id] = [...writer.live.keys()] as [string];
        // After every frame up to the terminal, the bubble's live text is the Control
        // UI's stream — nothing added to it, nothing cut from it.
        for (let i = 0; i < final; i++) {
          expect(afterEntry[i], `after entry ${i} of ${name}`).toBe(liveOf(ui[i]!, turn.sessionKey));
        }
        // The bubble enters queue mode as it opens — before any row of its run can be
        // stored — with an empty, undeclared live text; then the emptying is written as it
        // comes: declared, empty, in queue mode.
        expect(afterEntry[emptying - 1]!.trim()).not.toBe("");
        expect(writer.of(id).filter((w) => w.call === "setSnapshot" && w.text === "")).toEqual([
          { call: "setSnapshot", messageId: id, text: "", replace: false, source: undefined, opts: { tail: true } },
          {
            call: "setSnapshot",
            messageId: id,
            text: "",
            replace: true,
            source: "chat_delta_replace",
            opts: { tail: true },
          },
        ]);
        // The terminal: its display tail, and the run's whole text beside it.
        expect(writer.of(id).at(-1)).toEqual({
          call: "finalize",
          messageId: id,
          status: "complete",
          text: "",
          opts: { tail: true, retired: true, complete: sanitizeDisplay(complete, turn.sessionKey) },
        });
        // …the opening first of all.
        expect(writer.of(id)[0]).toMatchObject({ call: "setSnapshot", text: "", replace: false });
        // Every write says it is a tail.
        for (const w of writer.writes) expect(w.opts?.tail, `${w.call} of ${name}`).toBe(true);
      });
    }
  }

  for (const name of SENT) {
    it(`${name}: the rows change nothing the bridge writes (no text is composed from them)`, async () => {
      const turn = CAPTURED[name];
      const withRows = await replayTurn(turn, { rows: true });
      const without = await replayTurn(turn, { rows: false });
      expect(withRows.writer.writes).toEqual(without.writer.writes);
    });
  }

  // Two `message`-tool sends are recorded mid-run as VISIBLE rows of the run (delivery
  // mirrors, seq 150 and 156) and withdraw nothing from the stream; the run's own answer
  // streams after them, is recorded (158), and only then is the stream emptied.
  it("messageToolRows, at the normalizer: the stream as given, the mirrors withdraw nothing", () => {
    const turn = CAPTURED.messageToolRows;
    const { emptying, final, complete } = landmarks(turn);
    const ui = controlUiStream(turn);
    const n = new Normalizer(turn.sessionKey, null);
    n.setGatewayVersionSource(() => turn.gatewayVersion);
    const baselines = new LiveTextBaselines();
    const base = turn.entries[0]!.receivedAt;
    n.beginTurn(1000);
    n.noteRunStarted(turn.runId, 1000);
    const writes: Array<{ i: number; e: BridgeEvent }> = [];
    turn.entries.forEach((entry, i) => {
      if (entry.socket !== "conversation") return;
      const events = n.feed(baselines.project(entry.frame).frame, 1000 + (entry.receivedAt - base) / 1000);
      for (const e of events) {
        if (e.type === "message.snapshot" || e.type === "message.delta" || e.type === "message.final") {
          writes.push({ i, e });
        }
      }
    });
    const mirrors = turn.entries
      .filter((e) => e.socket === "session-events")
      .map((e) => payloadOf(e))
      .filter((p) => (p.message as { model?: string }).model === "delivery-mirror")
      .map((p) => p.messageSeq);
    expect(mirrors).toEqual([150, 156]);
    expect(writes.length).toBeGreaterThan(3);
    for (const { i, e } of writes) {
      expect(e.tail, `write after entry ${i}`).toBe(true);
      if (e.type === "message.snapshot") expect(e.text, `after entry ${i}`).toBe(liveOf(ui[i]!, turn.sessionKey));
    }
    expect(writes.filter(({ e }) => e.type === "message.snapshot" && e.text === "").map(({ i }) => i)).toEqual([
      emptying,
    ]);
    const end = writes.at(-1)!;
    expect(end.i).toBe(final);
    expect(end.e).toMatchObject({ type: "message.final", text: "", retired: true, complete });
  });
});

describe("golden corpora — the mode follows the gateway", () => {
  const corpus = loadCorpus();
  const queue = corpus.filter((fx) => fx.version === GATEWAY);
  const cumulative = corpus.filter((fx) => fx.version !== GATEWAY);

  it("non-vacuity: 2026.10.33 holds the emptying delta in most scenarios; every older version is cumulative", () => {
    const withEmptying = queue.filter((fx) =>
      fx.entries.some((e) => {
        const f = e.frame as { event?: string; payload?: Record<string, unknown> };
        return (
          f.event === "chat" &&
          f.payload?.state === "delta" &&
          f.payload.replace === true &&
          messageText(f.payload.message) === ""
        );
      }),
    );
    expect(queue.length).toBeGreaterThan(20);
    expect(withEmptying.length).toBeGreaterThan(20);
    expect(cumulative.length).toBeGreaterThan(100);
    for (const fx of cumulative) expect(liveTextIsTail(fx.header.gatewayVersion), fx.version).toBe(false);
  });

  for (const fx of queue) {
    it(`2026.10.33/${fx.header.scenario}: every live-text write is a tail, and only a replacement shortens one`, async () => {
      const writer = await replay(fx, new Wire());
      expect(writer.writes.length).toBeGreaterThan(0);
      const shown = new Map<string, string>();
      for (const w of writer.writes) {
        expect(w.opts?.tail, w.call).toBe(true);
        if (w.call === "setSnapshot") {
          if (w.text.length < (shown.get(w.messageId) ?? "").length) {
            expect(w.replace, "a shrink is declared").toBe(true);
          }
          shown.set(w.messageId, w.text);
        }
      }
    });
  }

  it("every version before 2026.10.33: not one write carries a queue-mode field", async () => {
    for (const fx of cumulative) {
      const writer = await replay(fx, new Wire());
      for (const w of writer.writes) {
        expect(w.opts, `${fx.version}/${fx.header.scenario} ${w.call}`).toBeUndefined();
      }
    }
  });
});

// --- The normalizer, on hand-built frames in upstream's wire shape ---------------------

describe("normalizer — queue mode (hand-built frames)", () => {
  const SK = "agent:main:atrium:chat:u-1:c-1";
  const RUN = "webchat-run-1";

  function turn(version: string | null = GATEWAY): { n: Normalizer; at: () => number } {
    const n = new Normalizer(SK, null);
    n.setGatewayVersionSource(() => version);
    let now = 1000;
    n.beginTurn(now);
    n.noteRunStarted(RUN, now);
    return { n, at: () => (now += 0.01) };
  }
  const delta = (text: string, seq: number, extra: Record<string, unknown> = {}) => ({
    event: "chat",
    payload: {
      sessionKey: SK,
      runId: RUN,
      seq,
      state: "delta",
      deltaText: text,
      message: { role: "assistant", content: [{ type: "text", text }] },
      ...extra,
    },
  });
  const emptying = (seq: number) => delta("", seq, { replace: true });
  const terminal = (state: "final" | "aborted", seq: number, content?: string, display?: unknown[]) => ({
    event: "chat",
    payload: {
      sessionKey: SK,
      runId: RUN,
      seq,
      state,
      ...(content === undefined
        ? {}
        : {
            message: {
              role: "assistant",
              content: [{ type: "text", text: content }],
              ...(display === undefined ? {} : { openclawDisplayContent: display }),
            },
          }),
    },
  });
  /** What the sink would write, in order. */
  const writes = (events: BridgeEvent[]) =>
    events
      .filter((e) => e.type === "message.snapshot" || e.type === "message.delta" || e.type === "message.final")
      .map((e) => ({
        type: e.type,
        text: e.text,
        ...(e.replace === true ? { replace: true } : {}),
        ...(e.tail === true ? { tail: true } : {}),
        ...(e.retired === true ? { retired: true, complete: e.complete } : {}),
      }));

  it("the emptying is written as it comes, and the terminal's display tail is the bubble's text", () => {
    const { n, at } = turn();
    expect(writes(n.feed(delta("The answer.", 5), at()))).toEqual([
      { type: "message.snapshot", text: "The answer.", tail: true },
    ]);
    expect(writes(n.feed(emptying(6), at()))).toEqual([
      { type: "message.snapshot", text: "", replace: true, tail: true },
    ]);
    expect(writes(n.feed(terminal("final", 7, "The answer.", []), at()))).toEqual([
      { type: "message.final", text: "", tail: true, retired: true, complete: "The answer." },
    ]);
  });

  it("a replacement that keeps a text shown first is written whole — never cut by what was shown (codex pass 6/7: `A\\n\\nA`)", () => {
    const { n, at } = turn();
    n.feed(delta("A\n\nA", 5), at());
    expect(writes(n.feed(delta("A\n\nA more", 6, { replace: true }), at()))).toEqual([
      { type: "message.snapshot", text: "A\n\nA more", replace: true, tail: true },
    ]);
    // …and a replacement to a tail that repeats nothing is the tail alone.
    expect(writes(n.feed(delta("Next item.", 7, { replace: true }), at()))).toEqual([
      { type: "message.snapshot", text: "Next item.", replace: true, tail: true },
    ]);
  });

  it("a rewrite numbered with the seq the text shown was read at is the stream now; an older one is a copy", () => {
    const { n, at } = turn();
    n.feed(delta("The answer.", 5), at());
    expect(writes(n.feed(emptying(4), at()))).toEqual([]);
    expect(n.text).toBe("The answer.");
    expect(writes(n.feed(emptying(5), at()))).toEqual([
      { type: "message.snapshot", text: "", replace: true, tail: true },
    ]);
  });

  it("a replacement the socket never received before the terminal is covered by the terminal", () => {
    const { n, at } = turn();
    n.feed(delta("The answer.", 5), at());
    // The emptying (seq 6) was dropped for this socket (`dropIfSlow`).
    expect(writes(n.feed(terminal("final", 8, "The answer.", []), at()))).toEqual([
      { type: "message.final", text: "", tail: true, retired: true, complete: "The answer." },
    ]);
  });

  it("nothing retired: the terminal's content is its tail, and no `retired` rides it", () => {
    const { n, at } = turn();
    n.feed(delta("Short.", 5), at());
    expect(writes(n.feed(terminal("final", 6, "Short. Done."), at()))).toEqual([
      { type: "message.final", text: "Short. Done.", tail: true },
    ]);
  });

  it("a final without a message keeps the stream as last given (the Control UI materializes it)", () => {
    const { n, at } = turn();
    n.feed(delta("Partial answer.", 5), at());
    expect(writes(n.feed(terminal("final", 6), at()))).toEqual([
      { type: "message.final", text: "Partial answer.", tail: true },
    ]);
  });

  it("an aborted terminal states its tail too", () => {
    const { n, at } = turn();
    n.feed(delta("Saved.\n\nPartial", 5), at());
    const out = writes(
      n.feed(terminal("aborted", 6, "Saved.\n\nPartial", [{ type: "text", text: "Partial" }]), at()),
    );
    expect(out).toEqual([
      { type: "message.final", text: "Partial", tail: true, retired: true, complete: "Saved.\n\nPartial" },
    ]);
  });

  it("a cut leaves the settled segment nothing of the stream, and opens the next on it, written whole", () => {
    const { n, at } = turn();
    n.feed(delta("Before.", 5), at());
    expect(n.currentSegmentText).toBe("");
    expect(writes(n.splitSegment())).toEqual([
      { type: "message.snapshot", text: "Before.", replace: true, tail: true },
    ]);
    // The stream goes on as the gateway gives it: no prefix is cut from it.
    expect(writes(n.feed(delta("Before. And after.", 6), at()))).toEqual([
      { type: "message.snapshot", text: "Before. And after.", tail: true },
    ]);
    // An empty stream opens the next segment with nothing.
    n.feed(emptying(7), at());
    expect(n.splitSegment()).toEqual([]);
  });

  it("CU-22: a resumed turn's first text replaces what Convex holds, whatever its length", () => {
    const { n, at } = turn();
    n.noteResumedTail();
    expect(writes(n.feed(delta("Tail.", 9), at()))).toEqual([
      { type: "message.snapshot", text: "Tail.", replace: true, tail: true },
    ]);
    expect(writes(n.feed(delta("Tail. More.", 10), at()))).toEqual([
      { type: "message.snapshot", text: "Tail. More.", tail: true },
    ]);
  });

  for (const version of ["2026.9.36", null] as const) {
    it(`cumulative (${version ?? "unknown version"}): the same frames are written as before 2026.10.33`, () => {
      const { n, at } = turn(version);
      expect(writes(n.feed(delta("The answer.", 5), at()))).toEqual([
        { type: "message.snapshot", text: "The answer." },
      ]);
      // 0.105.1: the emptying is held, and written by what replaces the text shown.
      expect(writes(n.feed(emptying(6), at()))).toEqual([]);
      expect(writes(n.feed(delta("Next.", 7), at()))).toEqual([
        { type: "message.snapshot", text: "Next.", replace: true },
      ]);
      const end = turn(version);
      end.n.feed(delta("The answer.", 5), end.at());
      expect(writes(end.n.feed(terminal("final", 7, "The answer.", []), end.at()))).toEqual([
        { type: "message.snapshot", text: "The answer." },
        { type: "message.final", text: "The answer." },
      ]);
      const cut = turn(version);
      cut.n.feed(delta("Before.", 5), cut.at());
      expect(cut.n.currentSegmentText).toBe("Before.");
      expect(cut.n.splitSegment()).toEqual([]);
      expect(writes(cut.n.feed(delta("Before. After.", 6), cut.at()))).toEqual([
        { type: "message.snapshot", text: "After." },
      ]);
      const resumed = turn(version);
      resumed.n.noteResumedTail();
      expect(writes(resumed.n.feed(delta("Whole.", 9), resumed.at()))).toEqual([
        { type: "message.snapshot", text: "Whole." },
      ]);
    });
  }
});

// --- The steer cut, through the reconciler and the run manager --------------------------

describe("the steer cut waits for the rows received before the steer's row", () => {
  const SK = "agent:main:atrium:chat:u-1:c-1";
  const RUN = "webchat-run-1";
  const chat = (payload: Record<string, unknown>) => ({
    type: "event",
    event: "chat",
    payload: { sessionKey: SK, runId: RUN, ...payload },
  });
  const said = (t: string) => ({ role: "assistant", content: [{ type: "text", text: t }] });
  const assistantRow = (seq: number, text: string) => ({
    sessionKey: SK,
    sessionId: "s-1",
    runId: RUN,
    hasActiveRun: true,
    message: {
      role: "assistant",
      content: [{ type: "text", text }],
      __openclaw: { id: `a${seq}`, seq, runId: RUN },
    },
  });
  /** The steer's user row, as 2026.10.33 broadcasts it: twice under one seq, the second
   *  copy ~16 ms later naming the run it was steered into (lot-0 bench, S2 3/3). */
  const steerRow = (named: boolean) => ({
    sessionKey: SK,
    sessionId: "s-1",
    message: {
      role: "user",
      content: "And then?",
      __openclaw: { id: "u3", seq: 3, idempotencyKey: "send-2", ...(named ? { steerTargetRunId: RUN } : {}) },
    },
  });
  const flush = async () => {
    for (let i = 0; i < 10; i++) await new Promise((r) => setTimeout(r, 0));
  };

  async function rig(version: string) {
    const log: string[] = [];
    const writer = new CuttingWire(log);
    const manager = new RunManager("chat-1", SK, writer);
    manager.setGatewayVersionSource(() => version);
    await manager.beginTurn(1000, RUN);
    let release: () => void = () => {};
    const gate = new Promise<void>((r) => (release = r));
    const shadow = shadowFor(
      SK,
      manager,
      async (report) => {
        await gate;
        if (report.rows.length > 0) log.push(`rows:${report.rows.map((r) => r.entryId).join(",")}`);
      },
      RUN,
    );
    manager.noteHeldInput("send-2", null, "user-2");
    return { log, writer, manager, shadow, release };
  }

  it("written only once those rows are applied, on the copy that names its target, once; then the stream opens the next segment", async () => {
    const { log, writer, manager, shadow, release } = await rig(GATEWAY);
    await manager.feed(chat({ seq: 1, state: "delta", deltaText: "Before.", message: said("Before.") }), 1000.01);
    // The row before the steer (seq 2) is posted live; Convex has not answered yet.
    shadow.message(assistantRow(2, "Before."));
    await manager.feed(chat({ seq: 2, state: "delta", deltaText: "", replace: true, message: said("") }), 1000.02);
    shadow.message(steerRow(false));
    await flush();
    expect(log.filter((l) => l.startsWith("split"))).toEqual([]);
    shadow.message(steerRow(true));
    await flush();
    // Still waiting for the row before it: the cut, and the run's next frame behind it.
    const next = manager.feed(
      chat({ seq: 4, state: "delta", deltaText: "BS", replace: true, message: said("BS") }),
      1000.04,
    );
    await flush();
    expect(log.filter((l) => l.startsWith("split") || l.startsWith("snapshot:msg2"))).toEqual([]);
    release();
    await Promise.all(shadow.cuts);
    await next;
    await shadow.shadow.idle();
    const rowsAt = log.findIndex((l) => l.startsWith("rows:") && l.includes("a2"));
    const splitAt = log.findIndex((l) => l.startsWith("split"));
    expect(rowsAt).toBeGreaterThanOrEqual(0);
    expect(splitAt).toBeGreaterThan(rowsAt);
    expect(writer.writes.filter((w) => w.call === "splitSegment")).toEqual([
      { call: "splitSegment", messageId: "msg1", afterMessageId: "user-2", text: "", opts: { tail: true } },
    ]);
    // The run's next text lands in the new segment, written whole.
    expect(writer.of("msg2")).toEqual([
      {
        call: "setSnapshot",
        messageId: "msg2",
        text: "BS",
        replace: true,
        source: "chat_delta_replace",
        opts: { tail: true },
      },
    ]);
    // A read that brings the steer's row back cuts nothing more.
    await manager.onUserRow({ sendId: "send-2", steerTargetRunId: RUN });
    expect(writer.writes.filter((w) => w.call === "splitSegment")).toHaveLength(1);
  });

  it("the stream still showing at the cut opens the new segment, after the cut", async () => {
    const { log, writer, manager, shadow, release } = await rig(GATEWAY);
    await manager.feed(
      chat({ seq: 1, state: "delta", deltaText: "Not yet recorded.", message: said("Not yet recorded.") }),
      1000.01,
    );
    shadow.message(steerRow(true));
    release();
    await Promise.all(shadow.cuts);
    expect(log.slice(-2)).toEqual(['split:msg1:""', "snapshot:msg2:Not yet recorded."]);
    expect(writer.of("msg2")).toEqual([
      {
        call: "setSnapshot",
        messageId: "msg2",
        text: "Not yet recorded.",
        replace: true,
        source: "chat_delta_replace",
        opts: { tail: true },
      },
    ]);
  });

  it("cumulative (2026.9.36): the cut carries the segment's text and waits for nothing, as before", async () => {
    const { log, writer, manager, shadow } = await rig("2026.9.36");
    await manager.feed(chat({ seq: 1, state: "delta", deltaText: "Before.", message: said("Before.") }), 1000.01);
    shadow.message(assistantRow(2, "Before."));
    shadow.message(steerRow(true));
    await Promise.all(shadow.cuts);
    // The row's post is still held by Convex: the cut did not wait for it.
    expect(log.filter((l) => l.startsWith("rows:"))).toEqual([]);
    expect(writer.writes.filter((w) => w.call === "splitSegment")).toEqual([
      { call: "splitSegment", messageId: "msg1", afterMessageId: "user-2", text: "Before." },
    ]);
  });
});

// --- A restart, and a re-read of the in-flight text ----------------------------------

describe("the tail read back after a restart or a lost frame is written as a replacement", () => {
  const SK = "agent:main:atrium:chat:u-1:c-1";
  const RUN = "webchat-run-1";
  const chat = (payload: Record<string, unknown>) => ({
    type: "event",
    event: "chat",
    payload: { sessionKey: SK, runId: RUN, ...payload },
  });
  const said = (t: string) => ({ role: "assistant", content: [{ type: "text", text: t }] });

  for (const version of [GATEWAY, "2026.9.36"] as const) {
    it(`CU-22 on ${version}: the resumed bubble's first text ${version === GATEWAY ? "replaces it" : "is written as before"}`, async () => {
      const writer = new Wire();
      const manager = new RunManager("chat-1", SK, writer);
      manager.setGatewayVersionSource(() => version);
      await manager.resumeTurn(1000, "bubble-1", RUN);
      // The new socket's first frame of the run: a snapshot carrying its stream.
      await manager.feed(chat({ seq: 40, state: "delta", deltaText: "Tail.", message: said("Tail.") }), 1000.01);
      expect(writer.writes).toEqual([
        version === GATEWAY
          ? {
              call: "setSnapshot",
              messageId: "bubble-1",
              text: "Tail.",
              replace: true,
              source: "chat_delta",
              opts: { tail: true },
            }
          : { call: "setSnapshot", messageId: "bubble-1", text: "Tail.", replace: false, source: "chat_delta" },
      ]);
    });
  }

  /** A connection whose receive path runs for real (live-text-baseline.test.ts). */
  function receivingConnection(version: string, inFlightText: string) {
    const conn = Object.create(OpenClawConnection.prototype) as OpenClawConnection;
    const pushed: GatewayFrame[] = [];
    Object.assign(conn, {
      runsCarriedElsewhere: new Set<string>(),
      liveText: new LiveTextBaselines(),
      liveTextRereads: new Map(),
      seq: { observe: () => null },
      configChangedListeners: new Set(),
      sessionSharingListeners: new Set(),
      rosterEpoch: 0,
      gatewayVersion: version,
      push: (f: GatewayFrame) => pushed.push(f),
      request: async () => ({ payload: { inFlightRun: { runId: RUN, text: inFlightText } } }),
    });
    const onMessage = (conn as unknown as { onMessage: (raw: Buffer) => void }).onMessage.bind(conn);
    return { pushed, receive: (frame: unknown) => onMessage(Buffer.from(JSON.stringify(frame))) };
  }
  const settle = () => new Promise((r) => setTimeout(r, 0));

  it("a delta relayed from `inFlightRun` on 2026.10.33 is a replacement, the empty tail included", async () => {
    for (const text of ["Tail.", ""]) {
      const c = receivingConnection(GATEWAY, text);
      // A compact delta with no baseline: the run's text is read back.
      c.receive(chat({ seq: 5, state: "delta", deltaText: " more" }));
      await settle();
      expect(c.pushed).toHaveLength(2);
      expect(c.pushed[1]).toMatchObject({ payload: { state: "delta", replace: true, message: said(text) } });
      // …and the normalizer writes it whole, shorter than the text shown or not, though
      // it carries no seq.
      const n = new Normalizer(SK, null);
      n.setGatewayVersionSource(() => GATEWAY);
      n.beginTurn(1000);
      n.noteRunStarted(RUN, 1000);
      n.feed(
        chat({ seq: 4, state: "delta", deltaText: "Longer text shown.", message: said("Longer text shown.") }),
        1000,
      );
      const snap = n.feed(c.pushed[1]!, 1000.01).filter((e) => e.type === "message.snapshot");
      expect(snap).toMatchObject([{ text, replace: true, tail: true }]);
    }
  });

  it("before 2026.10.33 the relayed delta is what it was: no `replace`, and an empty text not relayed", async () => {
    const c = receivingConnection("2026.9.36", "Tail.");
    c.receive(chat({ seq: 5, state: "delta", deltaText: " more" }));
    await settle();
    expect(c.pushed).toHaveLength(2);
    expect((c.pushed[1] as { payload: Record<string, unknown> }).payload.replace).toBeUndefined();
    const empty = receivingConnection("2026.9.36", "");
    empty.receive(chat({ seq: 5, state: "delta", deltaText: " more" }));
    await settle();
    expect(empty.pushed).toHaveLength(1);
  });
});

// --- The writer's wire (the contract with Convex) ----------------------------------------

describe("HttpConvexWriter — the queue-mode fields ride a queue-mode write only", () => {
  function wire() {
    const sent: Array<Record<string, unknown>> = [];
    const fetchImpl = (async (_url: unknown, init: { body: string }) => {
      const op = JSON.parse(init.body) as Record<string, unknown>;
      sent.push(op);
      const answer = op.op === "splitSegment" ? { messageId: "m2" } : { ok: true, applied: true };
      return { ok: true, json: async () => answer } as unknown as Response;
    }) as unknown as typeof fetch;
    const w = new HttpConvexWriter({
      convexHttpActionsUrl: "http://test.invalid",
      ingestSecret: "s",
      deltaFlushMs: 1,
      fetchImpl,
    });
    const ops = () =>
      sent.map(({ op, text, replace, tail, retired, complete }) => ({ op, text, replace, tail, retired, complete }));
    return { w, ops };
  }
  const queue = { tail: true } as const;

  it("queue mode: a replacement is written whole, an extension as its suffix, both marked", async () => {
    const { w, ops } = wire();
    await w.setSnapshot("m1", "Hello", false, "chat_delta", queue);
    await w.setSnapshot("m1", "Hello world", true, "chat_delta_replace", queue);
    await w.setSnapshot("m1", "Hello world!", false, "chat_delta", queue);
    await w.appendDelta("m1", " Bye.", queue);
    await w.finalize("m1", "complete", "", null, null, { tail: true, retired: true, complete: "Hello world! Bye." });
    expect(ops()).toEqual([
      { op: "appendDelta", text: "Hello", tail: true },
      { op: "setSnapshot", text: "Hello world", replace: true, tail: true },
      { op: "appendDelta", text: "!", tail: true },
      { op: "appendDelta", text: " Bye.", tail: true },
      { op: "finalize", text: "", tail: true, retired: true, complete: "Hello world! Bye." },
    ]);
  });

  it("queue mode: the cut says so, and the next segment's first text is written whole", async () => {
    const { w, ops } = wire();
    await w.setSnapshot("m1", "Before.", false, "chat_delta", queue);
    expect(await w.splitSegment("m1", "user-2", "", queue)).toBe("m2");
    await w.setSnapshot("m2", "After.", false, "chat_delta", queue);
    expect(ops().slice(1)).toEqual([
      { op: "splitSegment", text: "", tail: true },
      { op: "setSnapshot", text: "After.", tail: true },
    ]);
  });

  it("cumulative: the very same calls without the option carry none of the fields", async () => {
    const { w, ops } = wire();
    await w.setSnapshot("m1", "Hello", false, "chat_delta");
    await w.setSnapshot("m1", "Hello world", true, "chat_delta_replace");
    await w.appendDelta("m1", " Bye.");
    expect(await w.splitSegment("m1", "user-2", "Hello world Bye.")).toBe("m2");
    await w.finalize("m2", "complete", "After.", null, null, { finalizeCause: "gateway_final" });
    expect(ops().length).toBe(5);
    for (const op of ops()) {
      expect(op.tail, String(op.op)).toBeUndefined();
      expect(op.retired, String(op.op)).toBeUndefined();
      expect(op.complete, String(op.op)).toBeUndefined();
    }
    // …and an extending replacement is still sent as its suffix, as before.
    expect(ops()[1]).toEqual({ op: "appendDelta", text: " world" });
  });
});

// --- Cumulative mode is 0.105.1's, frame for frame -------------------------------------

describe("cumulative mode (before 2026.10.33, or unknown) reads every frame as 0.105.1 did", () => {
  // Generated once by the 0.105.1 normalizer (075c4b23) on the same steps: the golden
  // corpora of those versions hold no empty rewrite, so they cannot prove this alone.
  const FIXTURE = JSON.parse(
    readFileSync(resolve(__dirname, "./fixtures/cumulative-0.105.1-events.json"), "utf-8"),
  ) as {
    sequences: Record<
      string,
      {
        steps: Array<{ feed?: unknown; split?: true; endTurn?: string; tick?: number }>;
        results: Array<{ events: Array<Record<string, unknown>>; text: string; segment?: string }>;
      }
    >;
  };
  const SK = "agent:main:atrium:chat:u-1:c-1";
  const RUN = "webchat-run-1";

  it("non-vacuity: the sequences withdraw a text shown, and 0.105.1 held it", () => {
    const names = Object.keys(FIXTURE.sequences);
    expect(names.length).toBeGreaterThan(15);
    const held = names.filter((name) =>
      FIXTURE.sequences[name]!.results.some((r, i, all) => i > 0 && r.text === "" && all[i - 1]!.text !== "" && r.events.length === 0),
    );
    expect(held.length).toBeGreaterThan(10);
  });

  for (const version of ["2026.9.36", null] as const) {
    for (const [name, { steps, results }] of Object.entries(FIXTURE.sequences)) {
      it(`${version ?? "unknown version"}: ${name}`, () => {
        const n = new Normalizer(SK, null);
        n.setGatewayVersionSource(() => version);
        let now = 1000;
        n.beginTurn(now);
        n.noteRunStarted(RUN, now);
        const seen = steps.map((step) => {
          now += 0.01;
          let events: BridgeEvent[] = [];
          let segment: string | undefined;
          if (step.feed !== undefined) events = n.feed(step.feed as never, now);
          else if (step.split === true) {
            segment = n.currentSegmentText;
            expect(n.splitSegment()).toEqual([]);
          } else if (step.endTurn !== undefined) events = n.endTurn(now, step.endTurn);
          else {
            now += step.tick!;
            events = n.tick(now);
          }
          return {
            events: JSON.parse(JSON.stringify(events.filter((e) => e.type !== "openclaw.frame"))) as unknown,
            text: n.text,
            ...(segment === undefined ? {} : { segment }),
          };
        });
        expect(seen).toEqual(results);
      });
    }
  }
});

// --- A terminal read again after the turn settled -------------------------------------

describe("queue mode: a terminal read after the turn settled is compared in the stream's terms", () => {
  const SK = "agent:main:atrium:chat:u-1:c-1";
  const RUN = "webchat-run-1";
  const said = (t: string, display?: string) => ({
    role: "assistant",
    content: [{ type: "text", text: t }],
    ...(display === undefined ? {} : { openclawDisplayContent: display === "" ? [] : [{ type: "text", text: display }] }),
  });
  const chat = (payload: Record<string, unknown>) => ({
    type: "event",
    event: "chat",
    payload: { sessionKey: SK, runId: RUN, ...payload },
  });

  class LateWire extends Wire {
    readonly late: string[] = [];
    async appendLateFinal(args: { text: string; messageId: string | null }): Promise<string | null> {
      this.late.push(args.text);
      return args.messageId ?? "late-bubble";
    }
  }

  async function settledOn(version: string) {
    const writer = new LateWire();
    const manager = new RunManager("chat-1", SK, writer);
    manager.setGatewayVersionSource(() => version);
    await manager.beginTurn(1000, RUN);
    await manager.feed(chat({ seq: 1, state: "delta", deltaText: "A", message: said("A") }), 1000.01);
    const final = chat({ seq: 2, state: "final", message: said("A", "") });
    await manager.feed(final, 1000.02);
    await manager.completionsIdle();
    return { writer, manager, final };
  }

  it("the terminal repeated: nothing is added — the run's text is in its rows, not in the tail", async () => {
    const { writer, manager, final } = await settledOn(GATEWAY);
    expect(writer.writes.at(-1)).toMatchObject({ call: "finalize", text: "", opts: { retired: true, complete: "A" } });
    await manager.feed(JSON.parse(JSON.stringify(final)), 1000.5);
    await manager.completionsIdle();
    expect(writer.late).toEqual([]);
  });

  it("a distinct late terminal adds its own tail only, never the recorded text again", async () => {
    const { writer, manager } = await settledOn(GATEWAY);
    await manager.feed(chat({ seq: 9, state: "final", message: said("A\n\nB", "B") }), 1000.5);
    await manager.completionsIdle();
    expect(writer.late).toEqual(["B"]);
  });

  it("cumulative (2026.9.36): the same repeat adds nothing either, as before", async () => {
    const { writer, manager, final } = await settledOn("2026.9.36");
    await manager.feed(JSON.parse(JSON.stringify(final)), 1000.5);
    await manager.completionsIdle();
    expect(writer.late).toEqual([]);
  });
});

// --- A queue-mode bubble says so as it opens ------------------------------------------

describe("queue mode: a bubble the sink opens enters queue mode before anything else is written", () => {
  const SK = "agent:main:atrium:chat:u-1:c-1";
  const RUN = "webchat-run-1";
  for (const version of [GATEWAY, "2026.9.36", null] as const) {
    it(`${version ?? "unknown version"}: ${version === GATEWAY ? "an empty tail write opens it" : "nothing is written at the opening"}`, async () => {
      const writer = new Wire();
      const manager = new RunManager("chat-1", SK, writer);
      manager.setGatewayVersionSource(() => version);
      await manager.beginTurn(1000, RUN);
      // The first visible frame opens the bubble.
      await manager.feed(
        {
          type: "event",
          event: "chat",
          payload: { sessionKey: SK, runId: RUN, seq: 1, state: "delta", deltaText: "Hi", message: { role: "assistant", content: [{ type: "text", text: "Hi" }] } },
        },
        1000.01,
      );
      const opening = { call: "setSnapshot", messageId: "msg1", text: "", replace: false, source: undefined, opts: { tail: true } };
      const first = version === GATEWAY
        ? { call: "setSnapshot", messageId: "msg1", text: "Hi", replace: false, source: "chat_delta", opts: { tail: true } }
        : { call: "setSnapshot", messageId: "msg1", text: "Hi", replace: false, source: "chat_delta" };
      expect(writer.writes).toEqual(version === GATEWAY ? [opening, first] : [first]);
    });
  }

  it("on the wire: a full, undeclared, empty snapshot marked `tail` (never a suffix)", async () => {
    const sent: Array<Record<string, unknown>> = [];
    const fetchImpl = (async (_url: unknown, init: { body: string }) => {
      sent.push(JSON.parse(init.body) as Record<string, unknown>);
      return { ok: true, json: async () => ({ ok: true, applied: true }) } as unknown as Response;
    }) as unknown as typeof fetch;
    const w = new HttpConvexWriter({ convexHttpActionsUrl: "http://test.invalid", ingestSecret: "s", deltaFlushMs: 1, fetchImpl });
    await w.setSnapshot("m1", "", false, undefined, { tail: true });
    expect(sent.map(({ op, text, replace, tail }) => ({ op, text, replace, tail }))).toEqual([
      { op: "setSnapshot", text: "", replace: undefined, tail: true },
    ]);
  });
});

// --- A resumed turn that ends before it learned its bubble's text ------------------------

describe("CU-22: a terminal that states no tail, right after a resume, keeps what the bubble holds", () => {
  const SK = "agent:main:atrium:chat:u-1:c-1";
  const RUN = "webchat-run-1";
  const chat = (payload: Record<string, unknown>) => ({
    type: "event",
    event: "chat",
    payload: { sessionKey: SK, runId: RUN, ...payload },
  });
  const said = (t: string) => ({ role: "assistant", content: [{ type: "text", text: t }] });
  const terminals: Record<string, Record<string, unknown>> = {
    "a final without message": { seq: 40, state: "final" },
    "an aborted terminal without message": { seq: 40, state: "aborted" },
    "an error without message": { seq: 40, state: "error", errorMessage: "boom" },
    "an error whose message restates it": { seq: 40, state: "error", errorMessage: "boom", message: said("Error: boom") },
  };

  async function resumed(version: string) {
    const writer = new Wire();
    const manager = new RunManager("chat-1", SK, writer);
    manager.setGatewayVersionSource(() => version);
    await manager.resumeTurn(1000, "bubble-1", RUN);
    return { writer, manager };
  }
  const end = (writer: Wire) => writer.writes.filter((w) => w.call === "finalize");

  for (const [name, payload] of Object.entries(terminals)) {
    it(`2026.10.33, ${name}: the finalize says to keep the text`, async () => {
      const { writer, manager } = await resumed(GATEWAY);
      await manager.feed(chat(payload), 1000.01);
      const [final] = end(writer);
      expect(final).toMatchObject({ messageId: "bubble-1", text: "", opts: { tail: true, keepText: true } });
      expect(writer.writes.filter((w) => w.call !== "finalize")).toEqual([]);
    });
  }

  it("2026.10.33: once the stream or the terminal stated the tail, the finalize carries it", async () => {
    const a = await resumed(GATEWAY);
    await a.manager.feed(chat({ seq: 40, state: "delta", deltaText: "Tail.", message: said("Tail.") }), 1000.01);
    await a.manager.feed(chat({ seq: 41, state: "final" }), 1000.02);
    expect(end(a.writer)[0]).toMatchObject({ text: "Tail.", opts: { tail: true } });
    expect(end(a.writer)[0]!.opts).not.toHaveProperty("keepText");
    const b = await resumed(GATEWAY);
    await b.manager.feed(chat({ seq: 40, state: "final", message: { ...said("A"), openclawDisplayContent: [] } }), 1000.01);
    expect(end(b.writer)[0]).toEqual({
      call: "finalize",
      messageId: "bubble-1",
      status: "complete",
      text: "",
      opts: { tail: true, retired: true, complete: "A" },
    });
  });

  it("2026.9.36: unchanged — the cumulative finalize carries the text held, and no option", async () => {
    const { writer, manager } = await resumed("2026.9.36");
    await manager.feed(chat({ seq: 40, state: "final" }), 1000.01);
    expect(end(writer)).toEqual([{ call: "finalize", messageId: "bubble-1", status: "complete", text: "" }]);
  });

  it("on the wire: a finalize that keeps the text is sent without `text`; any other with it", async () => {
    const sent: Array<Record<string, unknown>> = [];
    const fetchImpl = (async (_url: unknown, init: { body: string }) => {
      sent.push(JSON.parse(init.body) as Record<string, unknown>);
      return { ok: true, json: async () => ({ ok: true }) } as unknown as Response;
    }) as unknown as typeof fetch;
    const w = new HttpConvexWriter({ convexHttpActionsUrl: "http://test.invalid", ingestSecret: "s", deltaFlushMs: 1, fetchImpl });
    await w.finalize("m1", "complete", "", null, null, { tail: true, keepText: true });
    await w.finalize("m2", "complete", "", null, null, { tail: true });
    await w.finalize("m3", "complete", "", null, null, { keepText: true } as never);
    expect(sent.map((op) => ["text" in op, op.tail, "keepText" in op])).toEqual([
      [false, true, false],
      [true, true, false],
      [true, undefined, false],
    ]);
  });
});
