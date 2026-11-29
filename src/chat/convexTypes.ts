// Shared client-side types mirroring the Convex schema documents that the
// chat UI consumes. These intentionally describe ONLY the fields the browser
// is allowed to see. Server filesystem paths, gateway tokens, device
// identities and Convex service keys live in the bridge env and MUST NEVER be
// part of any document shipped to the browser (security invariant).
//
// The shapes here match the Convex `messages` / `messageParts` schema:
//
//   messages(chatId, userId, role, runId?, status, text, error?, updatedAt)
//   messageParts(messageId, order, part = union{
//       {kind:"tool", name, phase, input?, output?}
//     | {kind:"media", storageId, filename, mimeType}
//     | {kind:"file",  storageId, filename, mimeType}
//     | {kind:"reasoning", text}
//   })
//
// The Convex query `api.messages.listByChat` is expected to return each message
// already joined with its ordered parts AND with resolved storage URLs for
// media/file parts (ctx.storage.getUrl on the server), because the browser
// cannot turn a storageId into a URL on its own and must never receive raw
// storage internals. See `ConvexMessagePartView` below for the resolved shape.

export type ConvexId<TableName extends string> = string & {
  readonly __tableName?: TableName;
};

export type MessageRole = "user" | "assistant" | "system";

export type MessageStatus = "streaming" | "complete" | "error" | "aborted";

export type ToolPhase = "started" | "running" | "completed" | "error";

/**
 * A message part as the *client* sees it.
 *
 * Note the difference from the stored schema: media/file parts carry a resolved
 * `url` (produced server-side via ctx.storage.getUrl) instead of the raw
 * `storageId`. `storageId` is kept only as an opaque key for React list keys /
 * dedupe; it is never a filesystem path.
 */
export type ConvexMessagePartView =
  | {
      kind: "tool";
      name: string;
      phase: ToolPhase | string;
      /** Provider tool-call id (upsert key) — stable across start->completed. */
      toolCallId?: string;
      /** Anchor into the message text (UTF-16 offset at emission) — drives the
       *  interleaved narrative rendering; absent = legacy grouped block. */
      textOffset?: number;
      // input/output are ELIDED from the window read when oversized (loadChatView,
      // PART_FIELD_CAP) — `*Omitted` + `*Bytes` let the card show a size note.
      input?: unknown;
      inputOmitted?: boolean;
      /** The input came from a transcript row: masked at display (toolCardDisplay). */
      inputFromTranscript?: boolean;
      /** The call this one ran inside (the Control UI's nesting key). */
      parentToolCallId?: string;
      inputBytes?: number;
      output?: unknown;
      outputOmitted?: boolean;
      /** Structured `details` kept when the bulk of the output was elided. */
      outputDetails?: unknown;
      outputBytes?: number;
    }
  | {
      kind: "media";
      storageId: string;
      filename: string;
      mimeType: string;
      /** Resolved download URL (server-side ctx.storage.getUrl). */
      url: string | null;
      /** Projection `on` (final design step 3): the transcript file this part shows. */
      transcriptFileId?: string;
    }
  | {
      kind: "file";
      storageId: string;
      filename: string;
      mimeType: string;
      url: string | null;
      transcriptFileId?: string;
    }
  | {
      kind: "reasoning";
      // `text` elided when oversized (same rationale as tool fields).
      text?: string;
      textOmitted?: boolean;
      textBytes?: number;
      /** 0.103.0: `thinking` = the model's reasoning; `commentary` (or absent, every part
       *  written before) = the agent's work note. */
      nature?: "thinking" | "commentary";
      /** A live work note's key (its preamble item). */
      itemKey?: string;
      /** Its place in the narrative (like a tool card's). */
      textOffset?: number;
      /** A reasoning cut at write to the message's budget: only its first part is kept. */
      textCapped?: true;
    }
  // Model fallback marker: the run behind this bubble was answered by another model
  // than the one selected (`active`), or the session is back on its selected one
  // (`cleared`). `model` is the name the notice prints. Model names only.
  | {
      kind: "model_fallback";
      state: "active" | "cleared";
      model: string;
      /** The model that was asked for, while a fallback holds. */
      selected?: string;
      at: number;
    }
  // A status notice the gateway sent beside the answer (a usage line, a diagnostic): its
  // own sentence, shown as a notice line under the reply — never part of the answer.
  | { kind: "gateway_notice"; text: string; at: number }
  // Gateway context-compaction marker: the gateway summarized this session's
  // older context during the turn (content-free — phase + timestamp only).
  // Rendered as the always-visible "context optimized" note on the message.
  | {
      kind: "compaction";
      /** "preflight" (before the model call) | "midturn" (run restarted). */
      phase: string;
      at: number;
      /** WHY the gateway compacted, from its own `session.operation` account
       *  (W2 / G-09), allowlisted by the bridge. ABSENT = UNKNOWN: the event is
       *  broadcast `dropIfSlow`, so silence is not evidence of a pre-emptive
       *  compaction — the notice must then say nothing about the cause. */
      reason?: string;
    }
  | CronPartView
  | PlanPartView
  | ProvenancePartView
  | WidgetPartView;

/** An inline widget the agent showed (OpenClaw `show_widget`). A descriptor: the
 *  document is fetched per view by WidgetPart (convex/widgets.ts authorizes it). */
export interface WidgetPartView {
  kind: "widget";
  provider: "openclaw";
  viewId: string;
  title?: string;
  preferredHeight?: number;
  sandbox: "scripts";
}

/** A work-plan update (update_plan). WHICH part is current is decided by cause
 *  order, not position — see convex/lib/planOrder.ts. Rendered by PlanActivity. */
export type PlanPartView = {
  kind: "plan";
  steps: { step: string; status: "pending" | "in_progress" | "completed" }[];
  explanation?: string;
  /** TRUE = inferred progression (a delivery run's update_plan carries no
   *  plan content on the wire — the server advanced the last known plan). */
  estimated?: boolean;
  /** When the BRIDGE received the frame that caused this update. Orders the
   *  parts by cause rather than by arrival — see planView.resolveCurrentPlan. */
  stamp?: number;
};

/** A cron job the agent created/updated/removed this turn (bridge-parsed
 *  snapshot of the successful `cron` tool mutation). Rendered by CronActivity
 *  as the dedicated "Crons" section; the detail panel re-fetches the LIVE
 *  job from the gateway (api.scheduled.getCronDetail). */
export type CronPartView = {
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
};

/**
 * Provenance report (provenance/v1 — docs/PROVENANCE_CONTRACT.md): what a
 * gateway context-injecting plugin fed the LLM for this turn. `pluginId` is
 * gateway-stamped (authenticated emitter). Rendered by SourcesActivity.
 *
 * The REACTIVE stream (listByChat) carries the COMPACT projection: item texts
 * stripped, `hasExcerpts` set when the on-demand detail query
 * (messages.getProvenanceParts) has more. The detail query returns the same
 * shape WITH texts.
 */
export interface ProvenancePartView {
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
  items: ProvenanceItemView[];
}

export interface ProvenanceItemView {
  id?: string;
  type?: string;
  date?: string;
  score?: number;
  text?: string;
  file_name?: string;
  /** Additive (provenance/v1): human display name for a document item. Shown as the
   *  title instead of file_name; file_name stays the retrieval/attach/search key. */
  title?: string;
  collection?: string;
  /** Additive (provenance/v1): a documents-group item declaring itself a synthesized
   *  CONTEXT excerpt (no openable source) — see convex/lib/provenance.ts. */
  context?: boolean;
}

/** The provider back-off facts of a live `retrying` phase (convex `streamingText.phaseRetry`):
 *  the bounded counter and, when the gateway gave them (OpenClaw 2026.10.33), why the
 *  provider is waited on and the gateway's own time for the next attempt (epoch ms). */
export interface PhaseRetry {
  attempt: number;
  maxAttempts: number;
  reason?: "rate_limit" | "overloaded" | "server_error" | "timeout";
  retryAt?: number;
}

/**
 * A chat message as returned by `api.messages.listByChat`.
 *
 * IMPORTANT: `listByChat` returns parts as a FLAT, already-ordered array of
 * `ConvexMessagePartView` (server-side it resolves storage URLs and sorts by
 * `order`, then drops the row wrapper). The client therefore iterates
 * `message.parts` directly — there is no `{ part, order }` row nesting.
 */
export interface ConvexMessageView {
  _id: ConvexId<"messages">;
  chatId: ConvexId<"chats">;
  _creationTime: number;
  /** Logical-order stamp (fork copies carry the SOURCE message's time here) —
   *  `orderTime ?? _creationTime` is the message's true "sent at" moment. */
  orderTime?: number;
  /** Stable end of the generation window (first terminal transition, stamped
   *  once by stream.finalize) — feeds the reply-duration line in the menu. */
  finalizedAt?: number;
  role: MessageRole;
  runId?: string;
  hasMergedRuns?: boolean;
  /** Text offset at which a yielded turn's merged continuation begins (the
   *  gateway's requester-settle run): the delegated children's replies render
   *  there. Absent on every other bubble. */
  continuationAt?: number;
  /** One entry per merged hand-off continuation: where its text begins and the
   *  settled children (by run id) whose replies belong there. Supersedes
   *  `continuationAt` on every merge made since it existed. */
  continuations?: ReadonlyArray<{ at: number; childRunIds: readonly string[] }>;
  /** The child run ids of the continuations this bubble visibly followed up
   *  (text after the batch, or a file one of its runs delivered). */
  followedUpChildRunIds?: readonly string[];
  status: MessageStatus;
  /** USER rows, transcript projection `on`: what the gateway does with the input. */
  custody?: "accepted" | "queued" | "steered" | "persisted" | "cancelled" | "interrupted";
  /** Phase 6: present only while the gateway holds this input queued (its send identity). */
  queuedSendId?: string;
  /** ASSISTANT rows, projection `on`: the run's bubble settled at a steered input. */
  steerSegment?: boolean;
  /** ASSISTANT rows, projection `on` (phase 5): the delegation chain's display group —
   *  consecutive bubbles sharing it read as one answer (src/chat/displayGroups.ts). */
  displayGroupId?: string;
  /** ASSISTANT rows, projection `on`: what is known of a turn the gateway cut — the
   *  shutdown it announced on the turn's socket, its own recovery run, the calls the cut
   *  left without a result (src/chat/turnInterruptionView.ts decides what is said). */
  interruption?: { shutdown?: "restart" | "stop"; recoveryRunId?: string; cutCallIds?: string[] };
  /** ASSISTANT rows, projection `on` (final design step 3): the transcript rows the
   *  bubble shows, in display order — each row's span of `text`, its files, its tool
   *  cards. Absent on a bubble the rows never composed (text + parts rendering). */
  rowLayout?: RowLayoutView[];
  /** The state of each file the rows name (by row and block index). */
  rowFiles?: RowFileView[];
  /** An ACTIVE bubble whose rows already speak (convex/messages.ts `activeRowLayout`): the
   *  rows' composition (`rowLayout` indexes it) and the run's own assistant row texts, in
   *  transcript order — what the live cumulative text is reduced by (src/chat/streamTail.ts). */
  activeRows?: {
    text: string;
    persisted: Array<{ role: string; runId: string | null; commentaryItemId?: string; text: string | null }>;
    /** QUEUE MODE, a SETTLED bubble only: its row layout and files (the top-level ones stay
     *  absent for an older SPA, which reads a settled bubble's `text` alone). */
    rowLayout?: RowLayoutView[];
    rowFiles?: RowFileView[];
    /** QUEUE MODE only (`liveTail`): the bubble's own text, shown AS IS after its rows — the
     *  live text while it streams (`overlayLiveText`), its stored text once settled. */
    tail?: string;
    /** QUEUE MODE only: what the bubble shows BEFORE its rows — an announce merge's parent
     *  reply (the cumulative mode composes it at the head of the live text). */
    lead?: string;
  };
  /** QUEUE MODE (OpenClaw ≥ 2026.10.33, convex/lib/liveTail.ts): the gateway retires
   *  recorded text from its stream, so the bubble's text is only what is not recorded yet —
   *  shown after its rows, never reduced by them. Absent: the cumulative mode. */
  liveTail?: true;
  /** QUEUE MODE: an announce merge's parent reply, shown before the live text of a bubble
   *  no row composes yet (`overlayLiveText`). */
  queueLead?: string;
  /** What the display withholds (Olivier's R4 decision: no visible duplicate). */
  displayHidden?: DisplayHiddenView[];
  /** On the window's FIRST row only: older messages may exist that the window does not
   *  hold (a full window, or one its read budget stopped) — see `windowIsTruncated`. */
  windowTruncated?: boolean;
  /** This bubble alone weighs more than the window's read budget: it comes WITHOUT its
   *  parts and rows (its text and fields only). */
  partsOmitted?: boolean;
  text: string;
  error?: string;
  /** Stable failure class: the gateway's own errorKind (context_length|rate_limit|
   *  timeout|refusal), a class the bridge's text classifier minted from the sentence
   *  (auth_profile_cooldown, the storage classes), or a curated dispatch code — maps
   *  to a localized headline. */
  errorCode?: string;
  /** Visible auto-retry state (turnRetry stamp): a bounded automatic
   *  re-dispatch of this errored turn is scheduled. */
  autoRetry?: { attempt: number; maxAttempts: number; firesAt: number };
  /** What became of that retry when this card survived it: it stood down (with
   *  turnRetry's reason) or this card is the last allowed attempt's own failure. */
  autoRetryOutcome?: {
    outcome: "stood_down" | "exhausted";
    reason?: string;
    attempt: number;
    maxAttempts: number;
    at: number;
  };
  /** Stamped when the user's Stop cut this block's delegated work short. The
   *  block itself settled normally, so its status cannot carry the fact. */
  interruptedAt?: number;
  /** Live processing phase of an IN-FLIGHT turn (processing_history/compacting/
   *  querying_gateway/awaiting_subagents) — merged from the streaming row; shown
   *  by the thinking placeholder when Tools is ON. Absent once text streams. */
  phase?: string;
  /** The provider back-off counter belonging to `phase: "retrying"`. Declared here
   *  because the converter copies FIELDS, not the row: an undeclared one is silently
   *  dropped, which is exactly how the counter never reached the label. */
  phaseRetry?: PhaseRetry;
  /** MULTI-AGENT per-turn routing: which agent this turn was addressed to (absent on
   *  a single-agent message). The thread attributes each reply from these (an
   *  assistant without its own inherits the preceding user turn's agent); the
   *  composer defaults to the last-used one. See src/chat/perTurnAgent.ts. */
  routedInstanceName?: string;
  routedAgentId?: string;
  /** GROUP CHAT: display name of whoever wrote this turn, when it was not the
   *  chat owner. Absent on every solo conversation — absence means "the owner". */
  authorName?: string;
  /** People this turn names: spans into `text` plus a display name. `isViewer`
   *  marks the one that concerns the reader. `isAgent` marks an AGENT the turn is
   *  addressed to (same highlight). Absent when the turn names nobody. */
  mentions?: Array<{
    start: number;
    end: number;
    name: string;
    isViewer: boolean;
    isAgent?: boolean;
  }>;
  /** IMPORTED history: the agent that answered, as a name only. Never routable. */
  importedAgentLabel?: string;
  /** IMPORTED history: the agent the CONVERSATION was bound to elsewhere. Used
   *  only where neither the message nor the turn it answers names one. */
  chatImportedAgentLabel?: string;
  /** QUOTE-REPLY: the assistant passages this user turn replies to, in the order
   *  the user picked them. The stored excerpt is the display truth (kept even if
   *  the quoted message is deleted); messageId+blockIndex drive the scroll+flash
   *  jump, and messageId is absent when the quoted message did not survive a
   *  fork or an import. Absent = this turn quotes nothing. The server derives it
   *  from either storage vintage, so the client never sees the singular fields. */
  quotedRefs?: ReadonlyArray<{
    messageId?: string;
    blockIndex: number | null;
    excerpt: string;
  }>;
  /** L2: count of ready downloadable document attachments (Sources-chip badge). */
  attachedDocCount?: number;
  /** Dispatch lifecycle (from loadChatView): the outbox row + its status
   *  (queued | pending | sent | failed). `queued` = this user turn is parked in the
   *  mid-turn QUEUE behind the in-flight turn. null when no outbox row. */
  outbox?: { outboxId: string; status: string } | null;
  updatedAt: number;
  parts: ConvexMessagePartView[];
}

export function isToolPart(
  p: ConvexMessagePartView,
): p is Extract<ConvexMessagePartView, { kind: "tool" }> {
  return p.kind === "tool";
}

export function isMediaPart(
  p: ConvexMessagePartView,
): p is Extract<ConvexMessagePartView, { kind: "media" }> {
  return p.kind === "media";
}

export function isFilePart(
  p: ConvexMessagePartView,
): p is Extract<ConvexMessagePartView, { kind: "file" }> {
  return p.kind === "file";
}

export function isReasoningPart(
  p: ConvexMessagePartView,
): p is Extract<ConvexMessagePartView, { kind: "reasoning" }> {
  return p.kind === "reasoning";
}

export function isPlanPart(p: ConvexMessagePartView): p is PlanPartView {
  return p.kind === "plan";
}

export function isCronPart(
  p: ConvexMessagePartView,
): p is CronPartView {
  return p.kind === "cron";
}

export function isWidgetPart(p: ConvexMessagePartView): p is WidgetPartView {
  return p.kind === "widget";
}

export function isModelFallbackPart(
  p: ConvexMessagePartView,
): p is Extract<ConvexMessagePartView, { kind: "model_fallback" }> {
  return p.kind === "model_fallback";
}

export function isGatewayNoticePart(
  p: ConvexMessagePartView,
): p is Extract<ConvexMessagePartView, { kind: "gateway_notice" }> {
  return p.kind === "gateway_notice";
}

export function isCompactionPart(
  p: ConvexMessagePartView,
): p is Extract<ConvexMessagePartView, { kind: "compaction" }> {
  return p.kind === "compaction";
}


/** One row of a bubble composed from transcript rows (convex/lib/bubbleProjection.ts). */
export type RowLayoutView = {
  entryId: string;
  start: number;
  end: number;
  files?: Array<{ blockIndex: number; artifactId?: string; remoteUrl?: string; label?: string; mimeType?: string }>;
  /** `parentToolCallId`: the call this card ran inside — the Control UI's nesting key
   *  (ui/src/lib/chat/tool-cards.ts:383), ranked under its parent in the activity block. */
  tools?: Array<{ toolCallId: string; name?: string; status: "call" | "result" | "error"; parentToolCallId?: string }>;
  /** The row's blocks are known (a bridge that sends them; an older one sends text only). */
  blocks?: boolean;
  /** The row as its blocks, in order: text spans of the bubble's text and file blocks. */
  items?: Array<{ kind: "text"; start: number; end: number; capped?: boolean } | { kind: "file"; blockIndex: number }>;
  /** On the last row only: what the layout left out past its bounds (convex/lib/
   *  bubbleProjection.ts `LAYOUT_MAX_*`), counted. */
  cut?: { rows?: number; files?: number; tools?: number; widgets?: number };
  /** 0.103.0: the row carries the model's reasoning, shown above it (its text read when the
   *  reader opens it, convex/messages.ts `getRowReasoning`). */
  thinking?: boolean;
  /** 0.103.0: the row's text is the agent's work note. */
  commentary?: boolean;
};

/** A file a row names, with its copy's state (convex/messages.ts `rowFilesOf`). */
export type RowFileView = {
  entryId: string;
  blockIndex: number;
  fileId?: string;
  state: "pending" | "copied" | "gone" | "refused" | "remote";
  /** `remote`: the https URL, shown as is; `copied`: the copy's URL, read with the view. */
  url?: string;
  /** `copied`: the copy's storage id. */
  storageId?: string;
  reason?: string;
  label?: string;
  kind?: string;
  mimeType?: string;
  sizeBytes?: number;
  sha256?: string;
};

/** A display decision (convex/lib/displayDedup.ts). */
export type DisplayHiddenView =
  | { messageId: string; entryId: string; rule: "same_sha256_in_group"; blockIndex: number }
  /** A file part no row derived (the live path's), withheld in a mixed group (R4). */
  | { messageId: string; rule: "same_sha256_in_group"; storageId: string }
  | { messageId: string; entryId: string; rule: "repeated_text_in_group" };
