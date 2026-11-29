import type { ThreadMessageLike } from "@assistant-ui/react";
import {
  ConvexMessagePartView,
  ConvexMessageView,
  isCompactionPart,
  isModelFallbackPart,
  isGatewayNoticePart,
  isFilePart,
  isMediaPart,
  isWidgetPart,
  isReasoningPart,
  isToolPart,
  type ProvenancePartView,
  isCronPart,
  type CronPartView,
  isPlanPart,
  type PlanPartView,
} from "./convexTypes";
import type { ToolActivityPart } from "./toolActivityView";
import type { ModelFallbackMeta } from "./modelFallbackView";
import {
  buildTurnFlow,
  type AnchoredActivity,
  type FlowSegment,
} from "./turnFlowView";
import { activeToolFromParts } from "./runStatusView";
import type { DelegatedSlot } from "./assistantEmptyState";
import { stripGatewayMediaId } from "../../convex/lib/mediaName";
import { renderablePieces, renderableText } from "./widgets/shortcodes";
import type { GroupPlace } from "./displayGroups";
import { m } from "@/paraglide/messages.js";
import { cardOwnership, hiddenPartStorageIds, layoutFileIds, rowSegments, type RowSegment } from "./rowLayoutView";
import { handOffFactsOf, type ResumeIndex } from "./handOffFacts";
import { activeBubbleTail } from "./streamTail";
import { markWorkZones } from "./workZoneView";

// A localized "(N KB, not shown here)" note for a part field ELIDED from the window
// read (loadChatView PART_FIELD_CAP) — shown in place of the omitted output/input/
// reasoning so the card reads honestly instead of appearing empty.
/** One file a row names, as an assistant-ui file part (lib/viewReconcile.ts decides which). */
function rowFileContent(seg: Extract<RowSegment, { kind: "file" }>): ContentPart {
  return (seg.file.kind === "copied"
    ? {
        type: "file",
        mimeType: seg.file.mimeType,
        data: seg.file.url,
        filename: displayFilename(seg.file.filename),
        storageId: seg.file.storageId,
      }
    : seg.file.kind === "remote"
      ? {
          // As is: the reader's browser loads the remote reference (never copied).
          type: "file",
          mimeType: seg.file.mimeType,
          data: seg.file.url,
          filename: displayFilename(seg.file.filename),
          remote: true,
        }
      : {
          type: "file",
          mimeType: seg.file.mimeType,
          data: "",
          filename: displayFilename(seg.file.filename),
          unavailable: seg.file.state,
          ...(seg.file.reason !== undefined ? { reason: seg.file.reason } : {}),
        }) as unknown as ContentPart;
}

/** An active bubble with rows: the rows' composition as its text, and the live tail (what
 *  the live cumulative text says past the rows' prefix). A QUEUE-mode bubble with rows,
 *  streaming or settled: the rows, then its own text AS IS — the gateway already withdrew
 *  what the rows hold, and Convex moves the rows with that text (convex/lib/liveTail.ts).
 *  Any other bubble as it is. */
function withActiveRows(message: ConvexMessageView): {
  message: ConvexMessageView;
  liveTail: string | null;
  lead: string | null;
  /** The whole answer as the reader sees it, for the verbatim Source view and a citation:
   *  the view's text is only what the row layout indexes (codex 0.106.0 pass 8). */
  rawText: string;
} {
  const active = message.activeRows;
  if (message.liveTail === true && active !== undefined) {
    const own = active.tail ?? "";
    const lead = active.lead ?? "";
    return {
      rawText: [lead, active.text, own].filter((p) => p.trim() !== "").join("\n\n"),
      message: {
        ...message,
        text: active.text,
        // A settled bubble's row layout rides inside `activeRows` (convex/messages.ts).
        ...(active.rowLayout !== undefined ? { rowLayout: active.rowLayout, rowFiles: active.rowFiles } : {}),
      },
      liveTail: own.trim() !== "" ? own : null,
      lead: lead.trim() !== "" ? lead : null,
    };
  }
  if (message.status !== "streaming" || active === undefined) return { message, liveTail: null, lead: null, rawText: message.text };
  const live = message.text ?? "";
  // No live text overlaid (the view's own text is the composition): nothing in progress.
  // The rows are named under the bubble's own run, a late-linked one's included
  // (convex/messages.ts `activeRowLayout`).
  const tail = live === active.text || message.runId === undefined ? null : activeBubbleTail(active.persisted, live, message.runId);
  // Exactly as the resolver returns it (codex review 8): its leading spaces can be Markdown
  // (an indented code block); `trim` only decides whether there is anything to show.
  return {
    message: { ...message, text: active.text },
    liveTail: tail !== null && tail.trim() !== "" ? tail : null,
    lead: null,
    // The live cumulative text IS the whole answer.
    rawText: live,
  };
}

/** The whole answer a bubble shows, as its verbatim Source view takes it (`withActiveRows`
 *  `rawText`): for a queue-mode bubble, its lead, its rows and its own text — its view's text
 *  is a copy that may be cut. What a display group's Copy, Read aloud and quote take (codex
 *  0.106.0 pass 20). */
export function answerTextOf(message: ConvexMessageView): string {
  return withActiveRows(message).rawText;
}

/** What a download (Markdown, JSON) takes of a bubble: its live text laid over it while it
 *  streams, then — a queue-mode bubble — its whole answer as the thread shows it (its view's
 *  `text` may be a cut copy, or miss a row: codex 0.106.0 pass 35). */
export function exportTextOf(message: ConvexMessageView, live: string | undefined): string {
  const shown = live !== undefined ? overlayLiveText(message, live) : message;
  return shown.liveTail === true ? answerTextOf(shown) : shown.text;
}

/** The live text of a STREAMING bubble laid over its view (src/chat/useConvexChatRuntime.ts):
 *  in its text — or, for a queue-mode bubble whose rows speak, as the text shown after them
 *  (`activeRows.tail`), the view's text being the composition its row layout indexes. */
export function overlayLiveText<M extends ConvexMessageView>(message: M, live: string): M {
  if (message.liveTail === true && message.activeRows !== undefined) {
    return { ...message, activeRows: { ...message.activeRows, tail: live } };
  }
  // A queue-mode merge: its parent reply stays at the head (never in the live text).
  if (message.liveTail === true && message.queueLead !== undefined && message.queueLead !== "") {
    return { ...message, text: live.trim() === "" ? message.queueLead : `${message.queueLead}\n\n${live}` };
  }
  return { ...message, text: live };
}

/** A queue-mode segment a steer cut left with nothing of its own (no row, no text, no part,
 *  no error): not shown — what it streamed moved to the next segment (design Q3). */
export function isEmptyQueueSegment(message: ConvexMessageView): boolean {
  return (
    message.role === "assistant" &&
    message.liveTail === true &&
    message.status === "complete" &&
    message.text.trim() === "" &&
    (message.rowLayout ?? []).length === 0 &&
    (message.activeRows?.rowLayout ?? []).length === 0 &&
    message.parts.length === 0 &&
    (message.error ?? "") === "" &&
    // Nothing of its own anywhere it can say it (codex 0.106.0 pass 1): a text after its
    // rows, a lead before them.
    (message.activeRows?.tail ?? "").trim() === "" &&
    (message.activeRows?.lead ?? "").trim() === "" &&
    (message.queueLead ?? "").trim() === ""
  );
}

/** 0.103.0 — the model's reasoning, as a data part rendered by `ThinkingBlock`. `live` is
 *  decided once the bubble's content is known (`settleThinkingBlocks`). A row's reasoning
 *  carries no text: `row` names where the block reads it while on view. */
function thinkingContent(
  key: string,
  source: { text: string; capped?: boolean } | { row: { messageId: string; entryId: string } },
): ContentPart {
  return { type: "data-thinking", data: { key, ...source, live: false } } as unknown as ContentPart;
}

/** 0.103.0 — the agent's work note, as a data part rendered by `CommentaryNote`. */
/** One assistant body text as it renders (widgets/shortcodes.ts): its Markdown, and a
 *  `data-youtube` part where the agent embedded a video — in the BODY like a widget, at
 *  the place the shortcode held. A text the cards leave blank is dropped (it would only
 *  be an empty paragraph); a text without a card is pushed as it is, blank or not. */
function pushBodyText(
  content: ContentPart[],
  text: string,
  renderedViewIds: ReadonlySet<string>,
  streamingTail: boolean,
): void {
  const pieces = renderablePieces(text, renderedViewIds, streamingTail);
  for (const piece of pieces) {
    if (piece.kind === "text") {
      if (pieces.length === 1 || piece.text.trim() !== "") content.push({ type: "text", text: piece.text });
    } else {
      const { kind: _kind, ...data } = piece;
      content.push({ type: "data-youtube", data } as unknown as ContentPart);
    }
  }
}

function commentaryContent(key: string, text: string, capped = false): ContentPart {
  return { type: "data-commentary", data: { key, text, ...(capped ? { capped: true } : {}) } } as unknown as ContentPart;
}

/** Mark LIVE each reasoning block of a RUNNING bubble that no answer text follows yet (it
 *  may still be being written, and is titled so); every other one is settled. Work notes,
 *  tool groups and files are not the answer: they do not settle it. Whether it is on view
 *  is not decided here (workZoneView.ts `zoneExpanded`). */
export function settleThinkingBlocks(content: ContentPart[], streaming: boolean): void {
  let answerAfter = false;
  for (let i = content.length - 1; i >= 0; i--) {
    const c = content[i] as { type: string; text?: string; data?: { text: string; key: string; live: boolean } };
    if (c.type === "text" && (c.text ?? "").trim() !== "") answerAfter = true;
    else if (c.type === "data-thinking" && c.data !== undefined) {
      content[i] = { ...c, data: { ...c.data, live: streaming && !answerAfter } } as unknown as ContentPart;
    }
  }
}

function omittedNote(bytes: number | undefined): string {
  return m.tools_field_omitted({ size: String(Math.round((bytes ?? 0) / 1024)) });
}

// Maps a Convex `messages` document (joined with its ordered `messageParts`)
// into the assistant-ui `ThreadMessageLike` shape consumed by
// useExternalStoreRuntime's `convertMessage`.
//
// Content parts produced (CHRONOLOGICAL: reasoning precedes the text — it
// happens first — and media/file attachments follow it; the old text-first
// order made the late-arriving final text insert ABOVE the stacked tool cards,
// out of view of the bottom-following auto-scroll):
//   - { type: "reasoning", text }                    (reasoning parts)
//   - { type: "text", text }                         (assistant/user/system body)
//   - { type: "file", mimeType, data: <url> }        (media + file parts)
//
// TOOL parts split on their ANCHOR: a part carrying `textOffset` (lot B
// bridges) becomes an INLINE activity group content part (`tool-call`
// __turn_flow__, rendered by InlineTurnActivity at its true position in the
// narrative — the ChatGPT-style interleaved flow); a part WITHOUT an offset
// (history, delivery/announce merges) keeps the legacy path: extracted into
// `metadata.custom.toolParts` and rendered by the grouped ToolActivity block
// at the top of the assistant message (summary line + collapsible ToolCards).
//
// Streaming works WITHOUT any HTTP transport: the Convex bridge worker patches
// the message doc (text/status) and appends messageParts as OpenClaw frames
// arrive; useQuery re-runs reactively; this converter re-runs; assistant-ui
// re-renders. There is no per-turn POST+SSE connection that could close and
// drop post-turn OpenClaw events (the Open WebUI failure mode this project
// exists to kill).

// ThreadMessageLike["content"] is `string | readonly Part[]` in 0.14, so the
// `extends Array<infer T>` trick resolves to `never`. Take the array element
// type directly via indexed access on the array branch.
type MessageContent = NonNullable<ThreadMessageLike["content"]>;
type ContentPart = Extract<MessageContent, readonly unknown[]>[number];

/** Stable synthetic toolCallId; OpenClaw tool frames are keyed by run + name + order. */
function toolCallId(message: ConvexMessageView, order: number): string {
  const run = message.runId ?? "norun";
  return `${message._id}:${run}:${order}`;
}

function toolPartToActivity(
  message: ConvexMessageView,
  order: number,
  part: Extract<ConvexMessagePartView, { kind: "tool" }>,
): ToolActivityPart {
  return {
    // Prefer the PROVIDER id (stable across the start->completed upsert patch);
    // legacy parts keep the synthetic message+run+order key.
    toolCallId: part.toolCallId ?? toolCallId(message, order),
    toolName: part.name,
    // Same structural fields ToolCard consumed when assistant-ui routed
    // tool-call content parts to it: `args` (parsed input), `result` (output).
    args: (part.input ?? {}) as Record<string, unknown>,
    // Oversized output/input are elided from the window read; show the size note in
    // place of the payload (the full value stays in the DB, not on the hot path).
    result: part.outputOmitted ? omittedNote(part.outputBytes) : part.output,
    // Carried BESIDE the display value, never in place of it: the card keeps
    // showing "output elided (N bytes)", and a reader that needs the structured
    // fact — which child was spawned — stops going blind on the big payloads.
    ...(part.outputDetails !== undefined
      ? { resultDetails: part.outputDetails }
      : {}),
    // `argsText` keeps the JSON form available so a tool card can show inputs
    // while the tool is still running.
    argsText: part.inputOmitted
      ? omittedNote(part.inputBytes)
      : part.input === undefined
        ? undefined
        : safeStringify(part.input),
    phase: typeof part.phase === "string" ? part.phase : undefined,
    ...(part.inputFromTranscript === true ? { inputFromTranscript: true } : {}),
    // The live nesting key (a code-mode `exec`'s nested call). A rows block overrides it
    // with the row's own record, which is the same fact.
    ...(part.parentToolCallId !== undefined ? { parentToolCallId: part.parentToolCallId } : {}),
  };
}

// Strip the gateway media-store `---<uuid>` id for DISPLAY (and the download
// filename) so an agent-generated file reads `…-report.pdf`. The strip lives in the
// SHARED lib/mediaName so the backend documentary correlation uses the EXACT same
// normalization (a returned `…---<uuid>.pdf` must match a `….pdf` reference).
export function displayFilename(name: string | undefined): string | undefined {
  if (!name) return name;
  return stripGatewayMediaId(name);
}

function filePartToContent(
  part:
    | Extract<ConvexMessagePartView, { kind: "media" }>
    | Extract<ConvexMessagePartView, { kind: "file" }>,
): ContentPart | null {
  // Without a resolved URL there is nothing renderable; skip rather than leak
  // a storageId (which is an opaque key, never a path) into the DOM as data.
  if (!part.url) return null;
  return {
    type: "file",
    mimeType: part.mimeType,
    data: part.url,
    // `filename` + `storageId` are non-standard on the file content part but
    // assistant-ui tolerates extra fields and our MediaPart renderer reads them
    // (storageId keys the Document Viewer's PDF-rendition request for Office files).
    filename: displayFilename(part.filename),
    storageId: part.storageId,
  } as ContentPart;
}

/** Where the delegated replies of ONE continuation (or of none yet) are placed. */
export type ContinuationSlot = {
  /** Text offset of the slot. `Infinity` = after everything the body holds. */
  at: number;
  /** Stable part identity across re-conversions. */
  key: string;
  /** Which replies (assistantEmptyState.ts `DelegatedSlot`); absent = all. */
  slot?: DelegatedSlot;
};

type BodySegment =
  | FlowSegment
  | { kind: "delegated"; key: string; slot?: DelegatedSlot };

function flowOf(
  text: string,
  anchored: AnchoredActivity[],
  settled: boolean,
): FlowSegment[] {
  if (anchored.length > 0) return buildTurnFlow(text, anchored, { settled });
  return text.length > 0 ? [{ kind: "text", text }] : [];
}

/**
 * The body of a bubble holding merged hand-off continuations, with a
 * delegated-replies marker at each slot's text offset.
 *
 * Built as ONE FLOW PER PIECE between slots, not one flow with insertions:
 * `buildTurnFlow` merges activity groups separated by whitespace only, and the
 * merge separator IS whitespace — a single flow would fold a continuation's first
 * tool call into the previous generation's last activity group, above the replies.
 * Everything a generation wrote is anchored before the next slot (its offsets
 * never exceed its own text), everything the next continuation wrote at or past it
 * (stream.addPart rebases them), so each split is exact. Every piece's cuts are
 * shifted back to absolute offsets, which keeps each group's id stable across
 * re-conversions. Slots are applied in offset order (a slot list is append-only in
 * merge order, and each merge starts at the end of the text so far). Pure; exported
 * for the ordering tests.
 */
export function bodyWithContinuations(
  text: string,
  anchored: readonly AnchoredActivity[],
  slots: readonly ContinuationSlot[],
  settled: boolean,
): BodySegment[] {
  const ordered = [...slots].sort((a, b) => a.at - b.at);
  const out: BodySegment[] = [];
  let from = 0;
  for (let i = 0; i <= ordered.length; i++) {
    const slot = ordered[i];
    const to = slot === undefined ? Number.POSITIVE_INFINITY : slot.at;
    const lo = Math.max(0, Math.min(from, text.length));
    const hi = Math.max(lo, Math.min(to, text.length));
    out.push(
      ...flowOf(
        text.slice(lo, hi),
        anchored
          .filter((a) => a.offset >= from && a.offset < to)
          .map((a) => ({ ...a, offset: a.offset - lo })),
        settled,
      ).map((seg) =>
        seg.kind === "activity" || seg.kind === "note" ? { ...seg, cut: seg.cut + lo } : seg,
      ),
    );
    if (slot !== undefined) {
      out.push({
        kind: "delegated",
        key: slot.key,
        ...(slot.slot !== undefined ? { slot: slot.slot } : {}),
      });
      from = Math.max(from, slot.at);
    }
  }
  return out;
}

/** The delegated-reply slots of a message, or [] for an ordinary bubble.
 *
 *  - `continuations` (every merge since per-batch positions exist): one slot per
 *    continuation, holding the replies of the children ITS settle run named; plus
 *    one `rest` slot for the finished children no continuation claimed yet — at the
 *    legacy `continuationAt` when the row recorded its first merge that way,
 *    otherwise after everything written so far.
 *  - `continuationAt` alone (a row merged before): one slot with every reply, as it
 *    always rendered. */
export function continuationSlots(message: ConvexMessageView): ContinuationSlot[] {
  if (message.role !== "assistant") return [];
  const list = message.continuations ?? [];
  if (list.length === 0) {
    return message.continuationAt !== undefined
      ? [{ at: message.continuationAt, key: "" }]
      : [];
  }
  const claimed = list.flatMap((c) => c.childRunIds);
  return [
    ...list.map((c, i) => ({
      at: c.at,
      key: String(i),
      slot: { kind: "batch" as const, childRunIds: c.childRunIds },
    })),
    {
      at: message.continuationAt ?? Number.POSITIVE_INFINITY,
      key: "rest",
      slot: { kind: "rest" as const, claimed },
    },
  ];
}

function safeStringify(value: unknown): string {
  try {
    return typeof value === "string" ? value : JSON.stringify(value, null, 2);
  } catch {
    return String(value);
  }
}

export function convertConvexMessage(
  incoming: ConvexMessageView,
  // Per-message attribution resolved by the runtime (resolveMessageAgents):
  // an assistant message usually carries NO routed fields of its own and
  // INHERITS the preceding user turn's agent — the cron detail panel must
  // target THAT instance, not the chat primary.
  resolvedAgent?: { instanceName: string; agentId: string } | null,
  // IMPORTED history: the name of the agent that answered, in the deployment the
  // conversation came from. Passed separately from `resolvedAgent` because that
  // one is ROUTABLE and this must never be — nothing it names exists here.
  importedAgentLabel?: string | null,
  // PHASE 5 (projection `on`): this bubble's place in its delegation chain's display group
  // (src/chat/displayGroups.ts) — null when it is shown alone.
  group?: GroupPlace | null,
  // PROJECTION `on`: the resumes the chat holds and the reader's last turn (handOffFacts.ts) —
  // what ends a hand-off note on a fact.
  resume?: ResumeIndex,
): ThreadMessageLike {
  // AN ACTIVE BUBBLE WHOSE ROWS ALREADY SPEAK (codex review 7): the rows are shown as a
  // settled bubble's, and the live text adds only the message still being written — its
  // cumulative text minus the prefix the rows hold (streamTail.ts, the Control UI's rule).
  const { message, liveTail, lead, rawText } = withActiveRows(incoming);
  const content: ContentPart[] = [];
  const toolParts: ToolActivityPart[] = [];
  const anchored: AnchoredActivity[] = [];
  // COMPLETE activity list in TRUE part order (a mixed anchored/legacy message
  // must not reorder — activeToolFromParts walks it backwards, codex P2).
  const allToolParts: ToolActivityPart[] = [];
  const provenanceParts: ProvenancePartView[] = [];
  const cronParts: CronPartView[] = [];
  const planParts: PlanPartView[] = [];
  // Gateway context-compaction marker (at most one is written per turn by the
  // bridge sink; keep the FIRST defensively). Rendered by CompactionNotice —
  // always visible (it explains the agent's shortened memory + a long wait),
  // never gated behind the tools toggle.
  let compaction: { phase: string; at: number; reason?: string } | null = null;
  // Model fallback marker (at most one per bubble, kept by Convex). Rendered by
  // ModelFallbackNotice, always visible like the compaction marker.
  let modelFallback: ModelFallbackMeta | null = null;
  // The gateway's status notices for this bubble, in arrival order (GatewayNotices).
  const gatewayNotices: string[] = [];
  // PROJECTION `on` (final design step 3): a bubble the transcript rows composed is shown
  // row by row — text, the row's files, its tool cards (rowLayoutView.ts). Null for every
  // other bubble, which keeps the rendering below unchanged.
  const segments = rowSegments(message);
  // DEPLOYMENT ORDER (Convex → frontend → bridge), decided ROW BY ROW: a row with its
  // blocks shows its cards; a row a bridge without blocks (0.100.x) wrote names none, and
  // the bubble keeps the live cards for it, as before (`cardOwnership`).
  const cards = segments === null ? null : cardOwnership(message);
  const activityById = new Map<string, ToolActivityPart>();

  // 1) Parts that PRECEDE the text chronologically (listByChat returns parts
  //    flat + sorted by order): reasoning goes into content; tool calls are
  //    diverted to metadata.custom.toolParts (rendered by ToolActivity, never
  //    interleaved with the body — fixes the text-inserted-above-cards bug).
  //    Provenance reports are likewise diverted (rendered by SourcesActivity
  //    under the reply, never inside the body).
  // 0.103.0 — the agent's live WORK NOTES on a bubble its rows already compose: shown while
  // it runs until the row that persists each one exists (the Control UI retires a live
  // segment once its keyed row is in the history, tool-stream-preamble.ts at v2026.9.33).
  const liveNotes: Array<{ key: string; text: string }> = [];
  const persistedNoteKeys = new Set(
    (message.rowLayout ?? []).flatMap((r) => {
      const at = r.entryId.lastIndexOf(":segment:");
      return at < 0 ? [] : [r.entryId.slice(at + ":segment:".length)];
    }),
  );
  message.parts.forEach((p, index) => {
    if (isReasoningPart(p)) {
      const body = p.textOmitted ? omittedNote(p.textBytes) : (p.text ?? "");
      // A reasoning cut to nothing (the message's budget was spent) still says it was there.
      if (body.trim() === "" && !(p.nature === "thinking" && p.textCapped === true)) return;
      if (p.nature === "thinking") {
        // Hermes' reasoning of the turn, above the reply (a row's reasoning is shown in its
        // row, rowSegments).
        content.push(thinkingContent(`p${index}`, { text: body, ...(p.textCapped === true ? { capped: true } : {}) }));
        return;
      }
      // The agent's work note: in the flow at its place, on a bubble its rows do not
      // compose yet; after the rows on one they do (until its row exists); above the
      // reply when it carries no place (written before 0.103.0).
      const key = p.itemKey ?? `p${index}`;
      if (segments !== null) {
        if (message.status === "streaming" && p.itemKey !== undefined && !persistedNoteKeys.has(p.itemKey)) {
          liveNotes.push({ key, text: body });
        }
      } else if (p.textOffset !== undefined) {
        anchored.push({ offset: p.textOffset, note: { key, text: body } });
      } else {
        content.push(commentaryContent(key, body));
      }
    } else if (isToolPart(p)) {
      const activity = toolPartToActivity(message, index, p);
      allToolParts.push(activity);
      if (cards !== null) {
        // A card a row with blocks names is shown under that row, and only there.
        if (p.toolCallId !== undefined && cards.cardsOfBlockRows.has(p.toolCallId)) activityById.set(p.toolCallId, activity);
        // Any other live card stays shown while a row without blocks may own it. When every
        // row carries its blocks, the rows are the whole truth (the Control UI renders tool
        // cards from transcript rows only): a live part no row names — the overlay of the
        // same call, often without an id on a delivery lane — is not shown a second time.
        // …and on an ACTIVE bubble, a card the transcript does not hold yet (the run goes on).
        else if (cards.rowsWithoutBlocks || message.status === "streaming") toolParts.push(activity);
      } else if (p.textOffset !== undefined) {
        anchored.push({ offset: p.textOffset, activity });
      } else {
        toolParts.push(activity);
      }
    } else if (p.kind === "provenance") {
      provenanceParts.push(p);
    } else if (isCronPart(p)) {
      cronParts.push(p);
    } else if (isPlanPart(p)) {
      planParts.push(p);
    } else if (isCompactionPart(p) && compaction === null) {
      // `reason` = WHY the gateway compacted (W2 / G-09), when its own account
      // reached us. Absent stays absent: the notice must not imply a pre-emptive
      // compaction on silence.
      compaction = {
        phase: p.phase,
        at: p.at,
        ...(typeof p.reason === "string" && p.reason ? { reason: p.reason } : {}),
      };
    } else if (isGatewayNoticePart(p)) {
      if (typeof p.text === "string" && p.text.trim() !== "") gatewayNotices.push(p.text);
    } else if (isModelFallbackPart(p)) {
      modelFallback = {
        state: p.state,
        model: p.model,
        ...(p.state === "active" && typeof p.selected === "string" && p.selected ? { selected: p.selected } : {}),
      };
    }
  });

  // 2) Primary body. Un-anchored history renders the plain text; anchored tool
  //    parts interleave activity groups at their true position (buildTurnFlow
  //    snaps cuts to paragraph boundaries — block indexes for bookmarks and
  //    quote-reply stay stable). The group rides a `tool-call` content part
  //    (the pre-metadata mechanism, re-purposed) rendered by InlineTurnActivity
  //    via the __turn_flow__ tools mapping. Chronological order is preserved by
  //    construction, so streaming still APPENDS at the bottom (the auto-scroll
  //    invariant that motivated the old grouped block).
  const settledBody = message.status !== "streaming";
  // A MERGED HAND-OFF CONTINUATION: the delegated children's own replies sit at
  // the stored offset where the continuation begins — after what the turn said,
  // before the conclusion (see assistantEmptyState.ts `delegatedRepliesFor` for
  // the rule). One part, rendered by DelegatedReplies, which shows nothing until
  // a child has a reply.
  const slots = continuationSlots(message);
  const withReplies: BodySegment[] =
    slots.length > 0
      ? bodyWithContinuations(message.text ?? "", anchored, slots, settledBody)
      : anchored.length > 0
        ? buildTurnFlow(message.text ?? "", anchored, { settled: settledBody })
        : message.text && message.text.length > 0
          ? [{ kind: "text", text: message.text }]
          : [];
  // `[embed]` shortcodes are stored as sent; one is hidden only beside the widget part
  // it names (widgets/shortcodes.ts). The growing end of a streaming reply also holds
  // back a half-typed tag so it never flashes.
  const renderedViewIds = new Set<string>(
    message.role === "assistant"
      ? message.parts.filter(isWidgetPart).map((p) => p.viewId)
      : [],
  );
  const streamingTailAt =
    message.role === "assistant" && !settledBody && withReplies[withReplies.length - 1]?.kind === "text"
      ? withReplies.length - 1
      : -1;
  // A queue-mode merge's parent reply, before the rows (convex/lib/liveTail.ts `queueLeadOf`).
  if (lead !== null) pushBodyText(content, lead, renderedViewIds, false);
  if (segments !== null) {
    for (const seg of segments) {
      if (seg.kind === "thinking") {
        content.push(thinkingContent(`row:${seg.entryId}`, { row: { messageId: message._id, entryId: seg.entryId } }));
      } else if (seg.kind === "text" && seg.commentary === true) {
        // A note the gateway cut, whose full version could not be read, says so — as a note.
        content.push(commentaryContent(`row:${seg.entryId}`, renderableText(seg.text, renderedViewIds, false), seg.capped === true));
      } else if (seg.kind === "text") {
        pushBodyText(content, seg.text, renderedViewIds, false);
        // The gateway cut this text and its full version could not be recovered: said so.
        if (seg.capped === true) content.push({ type: "text", text: `_${m.chat_text_capped()}_` });
      } else if (seg.kind === "cut") {
        content.push({ type: "text", text: `_${m.chat_layout_cut({ count: String(seg.count) })}_` });
      } else if (seg.kind === "file") {
        content.push(rowFileContent(seg));
      } else {
        const parts = seg.toolCallIds.flatMap((id) => {
          const a = activityById.get(id);
          if (a === undefined) return [];
          const parent = seg.parents?.[id];
          return [parent === undefined ? a : { ...a, parentToolCallId: parent }];
        });
        if (parts.length > 0) {
          content.push({
            type: "tool-call",
            toolCallId: `flow:${message._id}:row:${seg.entryId}`,
            toolName: "__turn_flow__",
            // `rows`: the block is the Control UI's activity group (one summary by families,
            // nested calls under their parent) — the legacy flow keeps its own label.
            args: { parts, rows: true },
          } as ContentPart);
        }
      }
    }
  }
  // Activity groups at the SAME cut (a work note between two of them, 0.103.0) get an
  // ordinal after the first: their ids stay unique and append-only (the useClientLookup
  // class — assistant-ui refuses two parts with one id).
  const groupsAtCut = new Map<number, number>();
  (segments === null ? withReplies : []).forEach((seg, segIndex) => {
    if (seg.kind === "text") {
      if (message.role === "assistant") {
        pushBodyText(content, seg.text, renderedViewIds, segIndex === streamingTailAt);
      } else {
        content.push({ type: "text", text: seg.text });
      }
    } else if (seg.kind === "note") {
      content.push(commentaryContent(seg.key, seg.text));
    } else if (seg.kind === "delegated") {
      content.push({
        type: "tool-call",
        // Keyed by the slot: a continuation's position is stamped once and the list
        // only grows, so each part keeps its identity across re-conversions. The
        // single-slot legacy key stays what it always was.
        toolCallId:
          seg.key === "" ? `delegated:${message._id}` : `delegated:${message._id}:${seg.key}`,
        toolName: "__delegated_reply__",
        args: seg.slot !== undefined ? { slot: seg.slot } : {},
      } as ContentPart);
    } else {
      content.push({
        type: "tool-call",
        // STABLE id: keyed by the group's FIXED cut (an index-based id
        // changed as segments shifted mid-stream — the useClientLookup
        // crash: assistant-ui lost the part it was tracking).
        toolCallId: (() => {
          const n = groupsAtCut.get(seg.cut) ?? 0;
          groupsAtCut.set(seg.cut, n + 1);
          return n === 0 ? `flow:${message._id}:${seg.cut}` : `flow:${message._id}:${seg.cut}:${n}`;
        })(),
        toolName: "__turn_flow__",
        // Projection `on`: the block reads as it will once the rows compose the bubble
        // (one summary by families, the Control UI's), while it is still being written.
        args: { parts: seg.parts, ...(resume?.projected === true ? { rows: true } : {}) },
      } as ContentPart);
    }
  });

  // The work notes the rows do not hold yet, then the message still being written.
  for (const n of liveNotes) content.push(commentaryContent(n.key, n.text));
  if (liveTail !== null) pushBodyText(content, liveTail, renderedViewIds, message.status === "streaming");
  // A reasoning block is live while the bubble runs and no answer follows it; settled as
  // soon as the answer begins, and on every settled bubble.
  settleThinkingBlocks(content, message.status === "streaming");
  // The runs of work between the pieces of the answer: one header each, one fold.
  if (message.role === "assistant") markWorkZones(content, message._id);

  // 3) Inline widgets, then media/file attachments, stay AFTER the text. A widget is
  // an assistant-ui DATA part (`data-widget`), rendered in the message BODY by
  // WidgetPart — never behind the tools toggle: it is the reply, not its work.
  if (message.role === "assistant") {
    message.parts.forEach((p) => {
      if (isWidgetPart(p)) {
        content.push({
          type: "data-widget",
          data: {
            viewId: p.viewId,
            ...(p.title !== undefined ? { title: p.title } : {}),
            ...(p.preferredHeight !== undefined ? { preferredHeight: p.preferredHeight } : {}),
          },
        } as unknown as ContentPart);
      }
    });
  }
  // A row layout already showed the files derived for its rows; the bubble's other file
  // parts (a repair, an older delivery) still follow the body. (A part derived from a file
  // the current rows no longer name does not exist: convex/lib/rowParts.ts removes it.)
  const shownByRows = segments === null ? new Set<string>() : layoutFileIds(message);
  // R4 over a mixed group: a live file part whose bytes the group already shows.
  const hiddenParts = hiddenPartStorageIds(message);
  message.parts.forEach((p) => {
    if (isMediaPart(p) || isFilePart(p)) {
      if (p.transcriptFileId !== undefined && shownByRows.has(p.transcriptFileId)) return;
      if (hiddenParts.has(String(p.storageId))) return;
      const fileContent = filePartToContent(p);
      if (fileContent) content.push(fileContent);
    }
  });

  // assistant-ui requires at least one content part to render a bubble; if a
  // message somehow has neither text nor renderable parts yet (e.g. a turn
  // that so far only produced tool calls), emit an empty text part so the
  // streaming placeholder still appears.
  if (content.length === 0) {
    content.push({ type: "text", text: "" });
  }
  // EXPLICIT assistant status: without it, assistant-ui's getAutoStatus marks
  // the LAST message "running" whenever the thread isRunning (isLast &&
  // isRunning) — so a stale/mid-thread streaming turn (orphaned run, live
  // announce) made the last COMPLETE bubble re-typewriter on every page load
  // and re-render (user report: token-by-token replay after refresh).
  const assistantStatus =
    message.role !== "assistant"
      ? undefined
      : message.status === "streaming"
        ? ({ type: "running" } as const)
        : message.status === "complete"
          ? ({ type: "complete", reason: "stop" } as const)
          : message.status === "error"
            ? ({
                type: "incomplete",
                reason: "error",
                error: message.error ?? message.errorCode ?? "error",
              } as const)
            : message.status === "aborted"
              ? ({ type: "incomplete", reason: "cancelled" } as const)
              : undefined;

  return {
    id: message._id,
    role: message.role,
    createdAt: new Date(message.updatedAt ?? message._creationTime),
    ...(assistantStatus !== undefined ? { status: assistantStatus } : {}),
    content,
    // Surface error text on the message so the Thread can style failed turns;
    // assistant-ui reads custom `metadata` for renderers that opt in.
    metadata: {
      custom: {
        // The Convex message _id — surfaced so per-message actions (delete) call
        // the mutation with the authoritative id, not assistant-ui's internal one.
        messageId: message._id,
        // GROUP CHAT: the person who wrote this turn, when it was not the chat
        // owner. Null on a solo conversation, so the bubble stays exactly as it
        // was for every chat that has one participant.
        authorName: message.authorName ?? null,
        // Spans + names, so the bubble can mark who was named without a second
        // query and without ever holding another person's id.
        mentions: message.mentions ?? null,
        // Shown in place of an agent name on imported history. Without it the
        // reply reads as coming from whichever agent the reader later binds,
        // because carrying no routed agent already MEANS "inherit".
        importedAgentLabel: importedAgentLabel ?? null,
        // The message's true moment (fork copies carry their SOURCE time in
        // orderTime) — shown in the reply's contextual menu header.
        sentAt: message.orderTime ?? message._creationTime,
        // WHEN THIS BUBBLE SETTLED — the stable terminal stamp, falling back to the
        // last write. Bounds the empty-state's unbacked "waiting" note: a delegation
        // whose sub-agent row never arrives must stop claiming to be in flight.
        settledAt: message.finalizedAt ?? message.updatedAt ?? null,
        // How long the reply took: dispatch creates the assistant placeholder,
        // the finalize is its last write — so updatedAt − _creationTime IS the
        // generation window. Only meaningful on a SETTLED assistant turn and
        // never on a fork copy (its timestamps are the copy's, not the run's).
        // Restricted to complete/aborted: an errored turn may be a dispatch
        // failure that never generated anything (failDispatch inserts a
        // terminal message directly) — showing "< 1 s" there would lie.
        // Reads the STABLE finalizedAt stamp (first terminal transition), so a
        // redelivered final / late part write can never inflate the duration;
        // rows finalized before the stamp existed simply show nothing.
        generationMs:
          message.role === "assistant" &&
          (message.status === "complete" || message.status === "aborted") &&
          message.orderTime === undefined &&
          typeof message.finalizedAt === "number"
            ? Math.max(0, message.finalizedAt - message._creationTime)
            : null,
        // The owning chat id — surfaced so per-message actions (forensic feedback)
        // can scope the mutation without threading chatId through React context.
        chatId: message.chatId,
        status: message.status,
        runId: message.runId ?? null,
        // TRUE only when a delivery/announce actually MERGED into this bubble
        // (see loadChatView) — MarkdownText skips its typewriter replay there.
        hasMergedRuns: message.hasMergedRuns ?? false,
        // Where a merged hand-off continuation begins (null = not one). The body
        // already carries the delegated-replies part there; the empty state reads
        // it so the same replies are never printed twice.
        continuationAt: message.continuationAt ?? null,
        // …and whether ANY continuation slot exists (legacy or per-batch): the empty
        // state must not print these replies a second time under the body.
        hasContinuation: continuationSlots(message).length > 0,
        // The continuations' batches the bubble visibly FOLLOWED UP: a failed child
        // among them is a result the agent received and acted on here. Received
        // alone is not enough (the continuation can end on nothing).
        answeredChildRunIds:
          message.role === "assistant" ? [...(message.followedUpChildRunIds ?? [])] : [],
        // The bubble's text is withheld as the REPEAT of one its group already shows (R4,
        // `displayHidden`): it answered — the answer is just shown once, above. Never an
        // "acted but did not answer" bubble.
        ...((message.displayHidden ?? []).some((d) => d.rule === "repeated_text_in_group") ? { repeatWithheld: true } : {}),
        ...(resume !== undefined && message.status === "complete"
          ? (() => {
              const handOff = handOffFactsOf(message, resume);
              return handOff === undefined ? {} : { handOff };
            })()
          : {}),
        error: message.error ?? null,
        // Stable failure class (gateway errorKind or dispatch code) — drives
        // the actionable localized headline on the error card.
        errorCode: message.errorCode ?? null,
        // Visible auto-retry countdown (turnRetry stamp on a retryable error).
        autoRetry: message.autoRetry ?? null,
        // What became of that retry when this card survived it (turnRetry).
        autoRetryOutcome: message.autoRetryOutcome ?? null,
        // The user's Stop landed on this block while its delegated work ran.
        // The reply itself settled normally, so nothing else can say it.
        interruptedAt: message.interruptedAt ?? null,
        // Live processing phase (in-flight turns only) — thinking-placeholder
        // detail when Tools is ON.
        phase: message.phase ?? null,
        // …and the counter that belongs to it. Copying the phase alone was a REAL
        // break, not a cosmetic one: the whole value of `retrying` is the bounded
        // "2/10", and it died here while every hop upstream carried it correctly.
        phaseRetry: message.phaseRetry ?? null,
        // UN-ANCHORED tool invocations (history / delivery merges), in part
        // order — the legacy grouped ToolActivity block. Anchored parts render
        // INLINE (content) and are excluded here (no double display).
        toolParts,
        // The COMPLETE list (anchored + legacy) in TRUE part order — for
        // consumers that DETECT rather than display (MessageSubAgents' spawn
        // gate; activeToolFromParts' backwards walk).
        allToolParts,
        // The running tool across ALL of this turn's tool parts (anchored +
        // legacy) — RunStatus's working label reads THIS, since the split
        // above means neither list alone sees every part.
        activeToolName: activeToolFromParts(allToolParts)?.name ?? null,
        // Provenance reports (what the gateway plugins fed the LLM this turn),
        // in part order — rendered by SourcesActivity as the "Sources" line.
        provenanceParts,
        // Cron jobs the agent created/updated/removed this turn — rendered by
        // CronActivity as the dedicated "Crons" section next to Tools/Sources.
        cronParts,
        // Work-plan updates (update_plan) in part order — PlanActivity renders
        // the CURRENT one as the live plan (steps + progress). Order matters:
        // planOrder.ts reads this sequence positionally for the parts that
        // carry no stamp, so it must stay in `order`.
        planParts,
        // Which instance answered this turn (per-turn routing, INHERITED
        // attribution included); null = the chat's primary. The cron detail
        // panel targets THIS gateway.
        routedInstanceName:
          resolvedAgent?.instanceName ?? message.routedInstanceName ?? null,
        // …and which agent there (same inheritance). A widget's message is sent back
        // to THIS agent (widgets/WidgetPart.tsx), never re-routed by its text.
        routedAgentId: resolvedAgent?.agentId ?? message.routedAgentId ?? null,
        // Gateway context-compaction marker for this turn (null = none) —
        // rendered by CompactionNotice above the reply body.
        compaction,
        // Model fallback marker for this bubble's run — rendered by
        // ModelFallbackNotice above the reply body. Absent on a bubble without one, so
        // what such a bubble converts to is unchanged.
        ...(modelFallback !== null ? { modelFallback } : {}),
        // The gateway's status notices — rendered by GatewayNotices under the reply,
        // never inside it. Absent on a bubble without one, for the same reason.
        ...(gatewayNotices.length > 0 ? { gatewayNotices } : {}),
        // A turn the gateway cut (a restart, a stop): what is known of it — rendered by
        // TurnInterruptionNotice under the bubble's work. Absent on every other bubble.
        ...(message.interruption !== undefined ? { interruption: message.interruption } : {}),
        // L2: count of READY downloadable document attachments for this turn —
        // drives the subtle "joints" badge on the Sources chip.
        attachedDocCount: message.attachedDocCount ?? 0,
        // Mid-turn QUEUE: this user turn was sent while the chat was BUSY, so it is
        // parked as a `queued` outbox row awaiting the in-flight turn to drain.
        // Drives the "en attente" badge; clears reactively when the drainer promotes
        // it to dispatch (status -> pending/sent). Only meaningful for user turns.
        queued: message.role === "user" && message.outbox?.status === "queued",
        // Transcript projection `on`: the gateway's custody of this input (phase 3).
        custody: message.role === "user" ? (message.custody ?? null) : null,
        // The part of a run before a steered input cut it (phase 3, CU-20).
        steerSegment: message.steerSegment === true,
        // Phase 5: one answer across consecutive bubbles of a delegation chain — a follower
        // shows no header, a non-last member no action bar, the last copies the group.
        groupFollows: group?.follows === true,
        groupContinues: group?.continues === true,
        groupText: group?.groupText ?? null,
        // …and the group's first bubble: Delete / Regenerate and Report act on the whole
        // answer, which starts there (codex phase 5 pass 1 #4).
        groupFirstId: group?.firstId ?? null,
        // …and every member, in order: the blocks the group's one ⋯ lists (lot 21).
        groupMembers: group?.members ?? null,
        // The EXACT stored text — the verbatim string for the "Source" view (no
        // markdown, no autocorrect, no transformation). For the user turn this is
        // what was typed/sent; for the assistant turn it is the gateway's final
        // text. The trust guarantee that lets a user verify a word was not
        // silently changed (see docs note in ConvexChat MessageSource).
        rawText,
        // QUOTE-REPLY: the passages this user turn replies to. The bubble renders
        // one collapsed clickable header per passage from the stored excerpt
        // (display truth even if the quoted message is deleted);
        // messageId+blockIndex feed the scroll+flash jump.
        quotedRefs: message.quotedRefs ?? null,
      },
    },
  } satisfies ThreadMessageLike;
}
