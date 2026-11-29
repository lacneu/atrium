// THE ROW LEDGER of one conversation socket (OpenClaw ≥ 2026.10.33, queue mode).
//
// From 2026.10.33 the gateway withdraws the text it records from the live stream, and it
// publishes the recorded row (`session.message`) BEFORE the `replace` that withdraws it: the
// delta and the terminal are held until the row's broadcast resolves
// (src/gateway/server-chat.ts `holdDelta` / `holdTerminal`, server-runtime-subscriptions.ts
// :643-673 at v2026.10.33). That order holds on ONE connection only (`seq` per connection,
// server-broadcast.ts:431,640). The session subscribes its rows on its own conversation
// socket, per key (`sessions.messages.subscribe`, session.ts), and records here every row
// read on it — so at each `replace` and at the terminal, it knows exactly the rows the
// gateway recorded before the frame. That is the REPÈRE the bubble's text is written with
// (`RowsMark`); Convex shows the rows up to it, then the text as it is
// (convex/lib/liveTail.ts). No text is compared: a withdrawal may take any item, and nothing
// on the wire names the item withdrawn (openclaw-notes instruction-0.106.0-identite.md).
//
// Only rows read on THIS socket: a copy from another connection (the session-events hub)
// may arrive before frames the gateway sent earlier, and would put rows in the repère of a
// frame that still carries their text.

import type { RowRef, RowsMark } from "../../convex-writer.js";

export type { RowRef, RowsMark };

/** A row of a run read on the socket: whether it holds text (only those are NEEDED). */
type LedgerRow = RowRef & { text: boolean };
/** The ledger at one frame's arrival (`RowLedger.snapshot`). */
export type LedgerSnapshot = { rows: LedgerRow[] };

/** Rows of runs kept per ledger (the most recent). A repère NEEDS at most 64 of them —
 *  Convex bounds the wait alike (convex/lib/liveTail.ts MAX_ROWS_NEEDED). */
const MAX_ROWS_KEPT = 256;
const MAX_ROWS_NEEDED = 64;

/** What the ledger reads of a row stored with the reconciler's display rules. */
export type ShownRow = { visible: boolean; hidden: boolean; text?: string; blocks?: ReadonlyArray<{ type: string; omitted?: boolean }> };

/** A text block the reader kept as `omitted` (over the bound). */
function omittedText(blocks: ShownRow["blocks"]): boolean {
  return (blocks ?? []).some((b) => b.type === "text" && b.omitted === true);
}

/** Whether a message's content holds any text (a string, or a text block). */
function hasText(content: unknown): boolean {
  if (typeof content === "string") return content.trim() !== "";
  if (!Array.isArray(content)) return false;
  return content.some(
    (b) =>
      typeof b === "object" &&
      b !== null &&
      (b as { type?: unknown }).type === "text" &&
      typeof (b as { text?: unknown }).text === "string" &&
      ((b as { text: string }).text).trim() !== "",
  );
}

export class RowLedger {
  private sessionId: string | null = null;
  /** Any row read on this socket: the subscription is live (else nothing is known). */
  private readAny = false;
  private readonly rows: LedgerRow[] = [];

  /** A `session.message` read on the conversation socket, for this session. Rows of another
   *  gateway session (a reset) start the ledger again: their `seq` count anew. */
  note(payload: Record<string, unknown>, shown?: ShownRow | null): void {
    const message = payload.message;
    if (typeof message !== "object" || message === null) return;
    const meta = (message as { __openclaw?: unknown }).__openclaw;
    if (typeof meta !== "object" || meta === null) return;
    const seq = (meta as { seq?: unknown }).seq;
    if (typeof seq !== "number" || !Number.isSafeInteger(seq) || seq < 0) return;
    const sessionId = typeof payload.sessionId === "string" ? payload.sessionId : null;
    if (sessionId !== null && this.sessionId !== null && sessionId !== this.sessionId) this.reset();
    if (sessionId !== null) this.sessionId = sessionId;
    this.readAny = true;
    // Only a row of a RUN counts: a run's rows reach the socket that carries its frames, in
    // their order (a participant's are forwarded with its run — speaker-pool.ts); a row of no
    // run (a user's) may come from another connection, and never names what a run withdrew.
    const runId = (meta as { runId?: unknown }).runId;
    if (typeof runId !== "string" || runId === "") return;
    if (this.rows.some((r) => r.seq === seq && r.runId === runId)) return;
    const role = (message as { role?: unknown }).role;
    // Only an assistant row with text can be what a `replace` withdrew (a row of tool calls
    // alone records no stream text): Convex waits for THAT text to be stored. Read with the
    // reconciler's own display rules when given (`shown`, transcript-shadow.ts
    // `displayRowOf`): a row the reader hides (a silent `NO_REPLY`) stores no text, and would
    // hold every later write forever (codex 0.106.0 pass 3). A row whose text is OMITTED over
    // the bound stays needed: its live text is kept rather than withdrawn with nothing shown.
    const text =
      typeof role === "string" &&
      role.toLowerCase() === "assistant" &&
      (shown === undefined
        ? hasText((message as { content?: unknown }).content)
        : shown !== null && shown.visible && !shown.hidden && (hasText(shown.text) || omittedText(shown.blocks)));
    this.rows.push({ runId, seq, text });
    if (this.rows.length > MAX_ROWS_KEPT) this.rows.splice(0, this.rows.length - MAX_ROWS_KEPT);
  }

  /** The repère of a frame read now, for the turn whose runs `isOwn` names. Undefined while
   *  no row was read on this socket: then nothing is known (a socket just opened). */
  markFor(isOwn: (runId: string) => boolean): RowsMark | undefined {
    return RowLedger.markOf(this.snapshot(), isOwn);
  }

  /** What the ledger holds NOW, kept with a frame read now: a frame may be worked later
   *  (the pre-ack buffer, an announce stash), and its repère is what the gateway had
   *  recorded when it SENT the frame — never the rows read since. */
  snapshot(): LedgerSnapshot | undefined {
    return this.readAny ? { rows: this.rows.map((r) => ({ ...r })) } : undefined;
  }

  /** The repère a snapshot gives a turn whose runs `isOwn` names (told when the frame is
   *  worked: a turn may learn its run's names after the frame arrived): `through`, the
   *  highest `seq` among ITS rows — never another run's, which another connection may have
   *  brought ahead of this frame (codex 0.106.0 pass 2); `needed`, those with text. */
  static markOf(snap: LedgerSnapshot | undefined, isOwn: (runId: string) => boolean): RowsMark | undefined {
    if (snap === undefined) return undefined;
    const own = snap.rows.filter((r) => isOwn(r.runId));
    // No row of the turn's runs read on this socket: what the gateway recorded for them is
    // NOT known (a resumed run's rows were recorded before the subscription), never "none" —
    // a row of another run, or of no run, proves nothing (codex 0.106.0 pass 19). Convex
    // then shows every row stored, as for a frame read with no repère.
    if (own.length === 0) return undefined;
    return {
      through: own.reduce((m, r) => Math.max(m, r.seq), 0),
      needed: own.filter((r) => r.text).map(({ runId, seq }) => ({ runId, seq })).slice(-MAX_ROWS_NEEDED),
    };
  }

  reset(): void {
    this.sessionId = null;
    this.readAny = false;
    this.rows.length = 0;
  }
}
