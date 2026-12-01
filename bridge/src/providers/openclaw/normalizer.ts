/**
 * Streaming normalizer for OpenClaw Gateway frames (TypeScript port).
 *
 * Faithful port of backend/app/normalizer.py. The OpenClaw Gateway is an
 * event-driven firehose: it can emit empty finals, duplicate finals, private
 * acknowledgements, follow-on runs, auto-compaction replays, legacy 5.7 deltas,
 * 5.19 message snapshots, tool deliveries and media paths -- in any
 * interleaving. This module absorbs all of that and exposes a small, stable,
 * browser-facing event vocabulary so the frontend never has to parse raw
 * OpenClaw frames.
 *
 * Design:
 *   * Pure transducer with an INJECTED clock. feed(frame, now) and tick(now)
 *     return arrays of stable events; nextTimeout(now) tells the receive loop
 *     how long to wait. All timing is expressed as ABSOLUTE deadlines stored on
 *     the instance -- never as silence-reset budgets -- so a wait cannot be
 *     reset by an unrelated frame, and every behaviour is deterministic under a
 *     mocked clock. The waits are nets only (silence, compaction, human waits):
 *     a turn ends on the gateway's terminal frame or on the transcript's fact.
 *   * One per-run text state machine (snapshot vs delta vs ack precedence) that
 *     every scenario routes through.
 *   * Isolation gate (sessionKey + runId refinement) runs before any emission,
 *     so the deprecated openclaw.frame passthrough and the normalized events
 *     share exactly one drop decision.
 *
 * MEDIA: the normalizer takes no file from the live stream. A file reaches a
 * bubble through the transcript row that carries it, copied by its identity
 * (core/artifact-copier.ts); /home/node/.openclaw paths are still stripped from
 * any VISIBLE text via sanitizeText.
 */

import { createHash } from "node:crypto";

import {
  liveStableLength,
  settledStableLength,
  MediaConfigurationError,
  sanitizeFrame,
  sanitizeText,
} from "./sanitize.js";
import { isGatewayInitiatedRunId } from "./run-families.js";
import { gatewayAtLeast } from "../../compat.js";
import { planPartFromPlanStream } from "../../core/plan-part.js";
import {
  classifyFailureText,
  classifyStructuredFailure,
  withoutOperatorData,
} from "../../core/failure-classifier.js";
import {
  bucketCompactionReason,
  compactionCompleted,
  compactionFailedForGood,
  isCompactionHookRelay,
  isCompactionRefusal,
} from "../../core/compaction-verdict.js";
import {
  EVENT_REASONING,
  EVENT_OPENCLAW_FRAME,
  EVENT_MESSAGE_DELTA,
  EVENT_MESSAGE_SNAPSHOT,
  EVENT_MESSAGE_FINAL,
  EVENT_RUN_STATUS,
  EVENT_TOOL_STATUS,
  EVENT_MEDIA,
  EVENT_MEDIA_UNDELIVERED,
  EVENT_AGENT_ACTIVITY,
  EVENT_CONTEXT_COMPACTION,
  EVENT_GATEWAY_SEQ_REPORT,
  EVENT_PLAN_ADVANCE,
  EVENT_PLAN,
  EVENT_WIDGET,
  EVENT_TURN_PHASE,
  EVENT_SESSION_OVERFULL,
  EVENT_COMPACTION_CAUSE,
  readTurnRetry,
  stampReceived,
  type BridgeEvent,
} from "../../core/events.js";
import type { FinalizeCause } from "../../core/finalize-causes.js";
import type { SnapshotSource } from "../../core/snapshot-source.js";
import { isDeliveryRunId } from "../../core/async-task.js";
import {
  isProvenanceStream,
  parseProvenanceReport,
} from "../../core/provenance.js";
import {
  MAX_WIDGET_PARTS_PER_TURN,
  SHOW_WIDGET_TOOL,
  extractCanvasShortcodes,
  previewFromChatPart,
  widgetFromPreview,
  widgetFromShowWidgetResult,
  type WidgetDescriptor,
  type WidgetOrigin,
} from "./widgets.js";
import {
  childChatTerminalStatus,
  childLifecycleStatus,
} from "./sub-agent-frames.js";
import type { RowsMark } from "./row-ledger.js";
import { isDefinitiveLifecycleError } from "./lifecycle-terminal.js";
import {
  ApprovalGenerations,
  ApprovalIdentitySet,
  type ApprovalGeneration,
} from "./approval-identity.js";

// The normalized event vocabulary now lives in core/events.ts (the shared
// provider contract). Re-export it from the OpenClaw normalizer so existing
// importers reading it off this module keep working unchanged.
export {
  EVENT_OPENCLAW_FRAME,
  EVENT_MESSAGE_DELTA,
  EVENT_MESSAGE_SNAPSHOT,
  EVENT_MESSAGE_FINAL,
  EVENT_RUN_STATUS,
  EVENT_TOOL_STATUS,
  EVENT_MEDIA,
  EVENT_PLAN,
  EVENT_TURN_PHASE,
  EVENT_SESSION_OVERFULL,
  EVENT_COMPACTION_CAUSE,
};
export type { BridgeEvent };

// --- Timing (seconds), absolute deadlines, mirror the OWUI pipe ---------------
// Max gap between own-session frames during an active turn before a recv-timeout
// finalize. Raised 180 -> 240s: a thinking:high turn on a large model with a big
// context legitimately goes silent (no deltas) for minutes while reasoning; 180s
// cut still-working turns into empty bubbles (report ms7b5j…). The 12-min Convex
// stuck-stream watchdog remains the ultimate backstop for a truly hung turn.
export const BASE_RECV_TIMEOUT = 240.0;
export const COMPACTION_RECV_TIMEOUT = 900.0; // widened gap budget while compaction is pending
// Synthetic error class when a compaction never completes within the widened
// budget (#40295 deadlock signature: compaction started, then total silence for
// COMPACTION_RECV_TIMEOUT). Finalizing this as an actionable ERROR beats the
// former silent EMPTY-COMPLETE bubble (the buffer was blanked by
// resetForCompaction) that left the user staring at ~15 min of "thinking".
export const COMPACTION_TIMEOUT_CODE = "compaction_timeout";
const COMPACTION_TIMEOUT_TEXT =
  "The gateway did not finish optimizing (compacting) the session in time.";
export /** Upstream's OWN test for "this tool frame is visible progress"
 *  (`server-chat-progress-snapshot.ts` `isTool`), transcribed rather than approximated.
 *
 *  Two earlier versions were wrong. The first accepted a raw non-empty `toolCallId`,
 *  so `"   "` counted as an id. The second added `itemId`/`id` fallbacks and read a
 *  flat `data.reviewId` — but those fallbacks belong to `preambleItemId`, a DIFFERENT
 *  variable in the same upstream function, and the review id is nested at
 *  `data.review.id` (raised in review). Transcribing from the wrong lines of the right
 *  file reads as fidelity and is not. */
function isUpstreamToolProgress(data: JsonObject): boolean {
  const toolCallId = isString(data.toolCallId) ? data.toolCallId.trim() : "";
  if (toolCallId === "") return false;
  const phase = isString(data.phase) ? data.phase.trim() : "";
  if (!UPSTREAM_RESUME_TOOL_PHASES.has(phase)) return false;
  // `review` is progress only when the frame names the review it belongs to, and that
  // id lives INSIDE the `review` object.
  if (phase === "review") {
    const review = isObject(data.review) ? data.review : null;
    const reviewId = review !== null && isString(review.id) ? review.id.trim() : "";
    if (reviewId === "") return false;
  }
  return true;
}

/** The tool phases upstream counts as a RESUME signal
 *  (`server-chat-progress-snapshot.ts` `isTool`). Deliberately NOT the same set as
 *  `TOOL_PROGRESS_PHASES` below, which answers a different question — whether a tool
 *  frame carries incremental output. Same word, two contracts. */
const UPSTREAM_RESUME_TOOL_PHASES: ReadonlySet<string> = new Set([
  "start",
  "input_delta",
  "update",
  "review",
  "result",
]);

// A tool asked for HUMAN approval — on 2026.9.36 the run that waits says so on its own
// lifecycle (`waiting-approval` / `approval-resolved`, src/agents/bash-tools.exec-host-
// gateway.ts:1313-1337); an exec that RETURNS instead of waiting, and the refusal that
// ends any wait, are said on `stream:"approval"` when the tool completes. The run is alive
// and deliberately waiting, so the 240 s silence budget is the wrong clock; the wait follows
// the REQUEST'S OWN deadline instead (`expiresAtMs` of the broadcast and of `approval.get`,
// read by the agent-request observer and handed to `noteApprovalDeadline`), because the
// gateway keeps the request answerable until then and resolves it itself at that instant
// (the expiry is broadcast `*.approval.resolved` and ends the run's `approval-resolved`).
// A deadline we could not read falls back to the gateway's default: 30 min for an exec
// approval (src/infra/exec-approvals-core.ts:296 `DEFAULT_EXEC_APPROVAL_TIMEOUT_MS`) — the
// bound we used to keep, 10 min, closed turns whose approval was still valid. The wait is
// heartbeated like a question's (HUMAN_WAIT_BEAT), so the Convex stuck-stream watchdog sees a
// live row for as long as it lasts.
export const APPROVAL_WAIT_DEFAULT = 30 * 60.0;
/** Past the request's own deadline: covers the delivery of the gateway's verdict, which is
 *  what ends the wait — this bound only names a verdict that never arrived. */
export const APPROVAL_WAIT_MARGIN = 30.0;
/** A deadline read but past belief is capped here — the longest Convex keeps a request open
 *  (convex/lib/agentRequests.ts MAX_REQUEST_TTL_MS). */
export const APPROVAL_WAIT_MAX = 24 * 60 * 60.0;
/** A question the agent put to a HUMAN (OpenClaw `ask_user`) holds the turn until the
 *  gateway's own deadline — 15 min by default (`src/infra/embedded-question-broker.ts:115`
 *  at v2026.9.5), which is LONGER than our 240 s silence budget and the 12 min Convex
 *  stuck-stream watchdog. The wait is bounded by that deadline plus a margin, capped so
 *  a deadline we cannot read never becomes an unbounded hold. */
export const QUESTION_WAIT_DEFAULT = 15 * 60.0;
export const QUESTION_WAIT_MAX = 60 * 60.0;
export const QUESTION_WAIT_MARGIN = 30.0;
/** While a human is asked, the phase is re-published this often: a phase write is the
 *  streaming row's heartbeat, and nothing else moves during the wait. */
export const HUMAN_WAIT_BEAT = 60.0;
// The turn ended while still waiting for an approval Atrium has no way to grant.
// A NAMED terminal, so the per-cause anomaly chain reports it instead of the turn
// reading as an unexplained timeout. See the `gap` entry in
// Classified in bridge/protocol/openclaw/coverage/<version>.json: the resolution
// path is NOT implemented,
// and inventing an automatic approval would be a security decision nobody made.
export const APPROVAL_PENDING_CODE = "awaiting_approval";

// Channels/providers that mean "deliver into the current chat" (vs an external
// target like Telegram). A message-tool send to one of these is the visible
// reply; anything with an explicit external target is not.
const CURRENT_CHAT_CHANNELS = new Set([
  "chat",
  "current",
  "atrium",
  "webchat",
  "owui",
  "openwebui",
  "direct",
]);
const EXTERNAL_TARGET_KEYS = ["target", "targets", "to", "accountId", "chatId"] as const;
const VISIBLE_TEXT_KEYS = ["message", "caption", "text", "body", "content", "markdown"] as const;

// A failure's stable class is read by core/failure-classifier.ts: the gateway's
// `errorKind` and `errorDetail` first (`classifyStructuredFailure`), the sentence last
// (`classifyFailureText`).
// Known gateway overflow phrasings (live capture: "Context overflow: prompt
// too large for the model. Try /reset (or /new) ...").
// Every context-overflow phrasing a supported gateway can surface as BARE TEXT
// (real 2026.6.11 never populates errorKind — live-verified). Covers the
// OpenClaw-documented provider patterns (docs/concepts/compaction:
// request_too_large, "context length exceeded", "input exceeds the maximum
// number of tokens", "input token count exceeds the maximum number of input
// tokens", "input is too long for the model", "ollama error: context length
// exceeded") PLUS Atrium's own UI phrasings, so a hard overflow ALWAYS
// classifies to context_length and shows the actionable card — never a generic
// error (report 2026-07: 4 of 6 documented phrasings were previously missed).

// The gateway's per-session OCC guard: commitReplySessionInitialization retries a
// stale snapshot ONCE, then throws this exact message when a concurrent writer
// (e.g. the previous turn's post-run memory flush churning the session entry)
// keeps invalidating the init snapshot (gateway get-reply, verified 2026.6.11;
// live incident 2026-07-09). Upstream treats it as TRANSIENT: the Telegram
// channel spool-retries on this same message with exponential backoff
// (polling-session.ts REPLY_SESSION_INIT_CONFLICT_MESSAGE_RE). Classifying it to
// a stable code lets Convex auto-retry the turn (turnRetry.ts) and the UI show
// an honest "transient, retrying" card instead of a generic error.
// Same transient-session-conflict family, embedded/PI runtime flavor: the
// gateway's per-session prompt lock detects a concurrent writer ("session file
// changed while embedded prompt lock was released") — observed live when a
// queued follow-up dispatches right as the previous run releases. A re-run
// succeeds; classify it to the SAME stable code so Convex's bounded auto-retry
// (zero-content turns only) absorbs it instead of surfacing a raw error card.
const EMBEDDED_LOCK_CONFLICT_RE =
  /session file changed while embedded prompt lock/i;

// TRANSIENT provider-internal failure (upstream 5xx / overload / malformed
// stream / network cut): the classes where an automatic re-dispatch is what
// the user would do by hand.
//
// COST/SIDE-EFFECT ARBITRATION for the NETWORK markers (codex P1, decided by
// the user 2026-07-20 — the "VPN flip" resilience he explicitly wants, same
// as Claude Code's own visible retries): a connection cut AFTER the provider
// accepted the call can mask a billed completion whose response never
// arrived. Re-dispatching then re-bills at most ONE completion — exactly the
// user's manual re-send. It can NEVER duplicate side effects: gateway tools
// only execute from RECEIVED responses, and any received tool/media/text
// leaves parts or text that the zero-content gates catch (the retry stands
// down). Bounded 2 attempts; classification stays marker-strict — live prod 2026-07-20 (fabien): OpenAI internal error killed a
// zero-content turn, the manual re-send succeeded. Classification is by
// TRANSIENT MARKER, never by envelope ("All models failed (…)" wraps the
// per-model causes — only their content proves transience), against the
// gateway's own vendored error surface (dist assistant-error-format, read
// 2026-07-20):
//   "The AI service returned an (internal) error. Please try again (in a moment)."
//   "The AI service is temporarily overloaded/unavailable (HTTP 5xx). …"
//   "The provider returned an HTML error page … (e.g. Cloudflare) blocked …"
//   "LLM streaming response contained a malformed fragment. Please try again."
//   raw OpenAI generic: "An error occurred while processing your request"
//   bare transport statuses: HTTP 5xx / 5xx status words.
// NEVER-transient guards, checked FIRST: an auth/entitlement/config failure
// matching a loose 5xx-ish marker must not auto-retry (a wrong key retried is
// wasted quota and a misleading label; a refusal must stay a refusal). The
// rate-limit family is also excluded — its correct handling is a LONGER
// backoff than the 5/15s retry curve, and real gateways classify it upstream.

// Terminal stopReason values we persist into the (metadata-only) pressure
// trace. The schema types stopReason as a FREE string — anything outside this
// allowlist buckets to "other" so a raw network string never reaches traces
// (SOC2; codex P2). Values: live captures ("stop" = natural end, "rpc" = the
// user Stop via chat.abort) + the schema-adjacent classic finish reasons +
// the CONSTANTS 2026.9.4 puts on a terminal (never free text, so naming them
// leaks nothing): "restart" (AGENT_RUN_RESTART_ABORT_STOP_REASON — gateway
// restart, chat-send-admission.ts), "superseded" (AGENT_RUN_SUPERSEDED_STOP_REASON,
// agent-run-terminal-outcome.ts), "auth-revoked" (a full-provider logout,
// models-auth-status.ts abortChatRunsForProvider) and "toolUse" (the provider
// union's own spelling, packages/llm-core/src/types.ts StopReason), "end_turn" /
// "tool_calls" (embedded-agent-runner/run/terminal-resolution.ts: a yield, a
// client tool call) and "archive" / "delete" (the closed
// SessionLifecycleParams.action, sessions-lifecycle-drain.ts, broadcast by
// chat-abort.ts on the killed run). Bucketed to "other", a trace could not tell
// a gateway restart from a revoked login or a deleted session.
// 2026.10.33 adds "aborted-partial-persistence-failed": the `chat` error that follows a
// Stop whose partial reply could not be saved (a literal in
// src/gateway/server-methods/chat-aborted-partial.ts:239-248; the Control UI keys on it,
// ui/src/pages/chat/chat-gateway.ts:81-88).
const KNOWN_STOP_REASONS = new Set([
  "stop",
  "rpc",
  "length",
  "tool_use",
  "toolUse",
  "tool_calls",
  "end_turn",
  "aborted",
  "error",
  "timeout",
  "content_filter",
  "restart",
  "superseded",
  "auth-revoked",
  "archive",
  "delete",
  "aborted-partial-persistence-failed",
]);
const bucketStopReason = (v: string): string =>
  KNOWN_STOP_REASONS.has(v) ? v : "other";

/** The stopReason upstream stamps on every run it aborts because an operator logged the
 *  provider out (src/gateway/server-methods/models-auth-status.ts:538). */
const PROVIDER_ACCESS_REMOVED_STOP_REASON = "auth-revoked";
/** The class (and error string) a turn aborted that way is stored under. */
const PROVIDER_ACCESS_REMOVED_CODE = "provider_access_removed";

/**
 * PROGRESS phases on `stream:"tool"` — a tool is still RUNNING. Enumerated from
 * every upstream emission site at v2026.7.1 (`stream: "tool"` → `phase:` is one
 * of start ×62, result ×28, update ×3, chunk ×1), so `result` is the only
 * completion on this stream; the tool's terminal ALSO rides the `item` stream as
 * `phase:"end"` (handlers.tools.ts emitTrackedItemEvent), consumed separately.
 *
 * The list is an ALLOWLIST of non-terminals rather than of terminals on purpose
 * (multi-version safety, supported range 2026.5.19+): an UNKNOWN phase carrying
 * a result payload must still be able to close the card — a stuck spinner is a
 * worse failure than a card closed by an unrecognized name. `delta` is included
 * defensively: it is emitted on sibling streams by the same handler file and
 * would mean progress here too.
 */
const TOOL_PROGRESS_PHASES: ReadonlySet<string> = new Set([
  "update",
  "chunk",
  "delta",
]);

function isToolProgressPhase(phase: unknown): boolean {
  return isString(phase) && TOOL_PROGRESS_PHASES.has(phase);
}

/**
 * Phases on `stream:"tool"` that REPORT ON a call without being its start, its output or
 * its result (v2026.9.36, present on every validated tag):
 *  - `input_delta` — the model is still writing the arguments of a file-mutation call
 *    (embedded-agent-subscribe.handlers.messages.update.ts `handleMessageUpdate`); it
 *    carries a diff counter, no `args`, and PRECEDES the call's `start`;
 *  - `review` — an approval reviewer started on, or ruled on, the call
 *    (bash-tools.exec-host-gateway.ts `publishGatewayGuardianReview`; the Codex harness's
 *    `handleGuardianReview`, which names no tool).
 * Neither ends a tool, and neither says the tool runs: a call whose arguments are being
 * written may never start. They are kept apart from the progress phases for that reason —
 * a progress frame restates a running card, these state nothing about the card.
 */
const TOOL_OBSERVATION_PHASES: ReadonlySet<string> = new Set([
  "input_delta",
  "review",
]);

export function isToolObservationPhase(phase: unknown): boolean {
  return isString(phase) && TOOL_OBSERVATION_PHASES.has(phase);
}

/**
 * WHERE a run's timeout struck, bucketed to the values the gateway actually
 * emits (enumerated from the deployed 2026.7.1 build: `provider`, `queue`,
 * `gateway_draining`).
 *
 * Bucketed for the SAME reason `stopReason` is: this rides `chat.gateway_pressure`,
 * a metadata-only trace exposed through the observability/MCP surface. The field
 * is typed as a free string on the wire, so forwarding it verbatim would open a
 * path for arbitrary gateway text — possibly carrying request content — into
 * records whose whole contract is that they never hold any (codex P1, SOC2).
 */
const TIMEOUT_PHASES: ReadonlySet<string> = new Set([
  "provider",
  "queue",
  "gateway_draining",
]);

function bucketTimeoutPhase(phase: string): string {
  return TIMEOUT_PHASES.has(phase) ? phase : "other";
}

/**
 * The normalizer's clock is epoch SECONDS (`Date.now() / 1000`); the reset fence
 * compares milliseconds. Converted here so a verdict carries the instant its
 * FRAME arrived, not the instant its write happens to go out.
 */
function observedAtMs(nowSeconds: number): number {
  return Math.round(nowSeconds * 1000);
}

// --- Event & frame typing ----------------------------------------------------
// (BridgeEvent is imported from core/events.ts and re-exported above.)

type Json = unknown;
type JsonObject = Record<string, Json>;

function isObject(v: Json): v is JsonObject {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function isString(v: Json): v is string {
  return typeof v === "string";
}

// --- Pure helpers (ports of the module-level Python functions) ---------------

/**
 * A content part whose `text` is ANSWER text. Upstream reads text only from `text` /
 * `input_text` / `output_text` blocks (`isTextContentBlockType`, ui/src/lib/chat/
 * message-extract.ts:15-21 at v2026.9.33); a part without a `type` is the legacy shape and
 * stays text. Anything else that happens to carry a `text` — a `reasoning` / `thinking`
 * block of some provider, a `redacted_thinking`, a tool block — is never the reply: a
 * model's reasoning must never reach the answer (0.103.0).
 */
export function isAnswerTextPart(part: unknown): part is { text: string } {
  if (typeof part !== "object" || part === null || Array.isArray(part)) return false;
  const p = part as { type?: unknown; text?: unknown };
  if (typeof p.text !== "string") return false;
  return p.type === undefined || p.type === "text" || p.type === "input_text" || p.type === "output_text";
}

/** The key of a preamble item — a digest of its `itemId`, the same one the stream segment
 *  that later persists it is keyed by (transcript-rows.ts `streamSegmentEntryId`). */
export function streamSegmentItemKey(itemId: string): string {
  return createHash("sha256").update(itemId).digest("hex").slice(0, 32);
}

/** Inline reply/voice markers (`[[reply_to_current]]`, `[[reply_to:<id>]]`,
 *  `[[audio_as_voice]]`) — delivery directives, never text a reader is shown
 *  (`stripInlineDirectiveTagsForDelivery`, src/utils/directive-tags.ts at v2026.9.33). */
const INLINE_DIRECTIVE_TAG_RE = /\[\[\s*(?:audio_as_voice|reply_to_current|reply_to\s*:[^\]]*)\s*\]\]/gi;

/**
 * THE AGENT'S WORK NOTE, LIVE (0.103.0) — a `stream:"item"` preamble, as the Control UI
 * reads it (ui/src/pages/chat/tool-stream-preamble.ts at v2026.9.33): shown only once the
 * item is COMPLETE (`isCompleteAgentPreamble`, src/agents/agent-activity-presentation.ts:66:
 * no text, or a phase other than `start`/`update`), its `progressText` stripped of inline
 * directive tags and dropped when it is `NO_REPLY` (`normalizePreambleProgressText`), keyed
 * by its `itemId`. Null when there is nothing to show. The text is sanitized like any
 * visible text (no server path, no `MEDIA:` directive).
 */
export function completedPreamble(
  data: { kind?: unknown; phase?: unknown; progressText?: unknown; itemId?: unknown; id?: unknown },
  sessionKey: string,
): { itemKey: string; text: string } | null {
  if (data.kind !== "preamble") return null;
  const raw = typeof data.progressText === "string" ? data.progressText : "";
  if (raw.trim() !== "" && (data.phase === "start" || data.phase === "update")) return null;
  const itemId =
    typeof data.itemId === "string" && data.itemId.trim() !== ""
      ? data.itemId.trim()
      : typeof data.id === "string" && data.id.trim() !== ""
        ? data.id.trim()
        : null;
  if (itemId === null) return null;
  const stripped = raw.replace(INLINE_DIRECTIVE_TAG_RE, "").trim();
  if (/^NO_REPLY$/i.test(stripped.replace(/^[\s*_`~]+|[\s*_`~]+$/gu, "").trim())) return null;
  const text = sanitizeDisplay(stripped, sessionKey).trim();
  return text === "" ? null : { itemKey: streamSegmentItemKey(itemId), text };
}

/** Extract human-visible text from a string or a list of content parts. */
function textFromContent(content: Json): string {
  if (isString(content)) {
    return content;
  }
  if (Array.isArray(content)) {
    const parts: string[] = [];
    for (const part of content) {
      if (isString(part)) {
        parts.push(part);
      } else if (isAnswerTextPart(part)) {
        parts.push(part.text);
      }
    }
    return parts.filter((p) => p).join("\n");
  }
  return "";
}

/** Extract visible text from a chat `message` snapshot (content or text). */
function textFromMessage(message: Json): string {
  if (!isObject(message)) {
    return "";
  }
  const text = textFromContent(message.content);
  if (text) {
    return text;
  }
  return textFromContent(message.text);
}

/** The first gateway that withdraws a recorded item from a run's live stream while the run
 *  goes on (src/gateway/server-chat-transcript-publication.ts `retireTranscript`,
 *  src/gateway/server-chat-buffer.ts `bufferVisibleText` at v2026.10.33). From it, a run's
 *  stream — every delta's `message`, `chat.history`'s `inFlightRun.text`, a terminal's
 *  display content — carries only the text its transcript has not recorded yet. */
const RETIRES_RECORDED_TEXT_SINCE = "2026.10.33";

/**
 * QUEUE MODE: the connected gateway's live stream is the TAIL of the run's text, never its
 * whole text (see above). The bubble's live text is then the stream exactly as given, and
 * Convex shows the run's recorded rows before it (every live-text write says so: `tail`).
 * Nothing is composed here: the Control UI keeps the same two carriers and replaces its
 * stream on every `replace` (ui/src/pages/chat/chat-gateway.ts `replaceChatStream`).
 * An unknown version says no: the bubble stays cumulative, as on every earlier gateway.
 */
export function liveTextIsTail(gatewayVersion: string | null): boolean {
  return gatewayAtLeast(gatewayVersion, RETIRES_RECORDED_TEXT_SINCE) === true;
}

/** What a terminal's `message` shows in queue mode, as the Control UI reads it
 *  (src/shared/assistant-display-content.ts `projectAssistantDisplayContent`): the display
 *  tail when the gateway retired part of the run (`openclawDisplayContent`, set only then:
 *  src/gateway/server-chat.ts `emitChatTerminal`), else its content. `complete`: the
 *  run's whole text (`content`). */
function terminalDisplay(message: Json): { text: string; retired: boolean; complete: string } {
  const complete = textFromMessage(message);
  if (isObject(message) && message.role === "assistant" && Array.isArray(message.openclawDisplayContent)) {
    return { text: textFromContent(message.openclawDisplayContent), retired: true, complete };
  }
  return { text: complete, retired: false, complete };
}

/**
 * The text a durable transcript row SHOWS, extracted and sanitized exactly as the live
 * stream's (`textFromMessage` + `safeSanitizeText`): the projection (redesign phase 4)
 * recomposes a settled bubble from these, so they must read as the live text does.
 */
export function messageDisplayText(message: unknown, sessionKey: string): string {
  return sanitizeDisplay(textFromMessage(message as Json), sessionKey);
}

/** `safeSanitizeText` without an instance (same media session, same fallback). */
export function sanitizeDisplay(text: string, sessionKey: string): string {
  try {
    return sanitizeText(text, { mediaSessionKey: sessionKey });
  } catch (err) {
    if (err instanceof MediaConfigurationError) return text;
    throw err;
  }
}

/**
 * Content fingerprint of a message snapshot. The Python version uses a SHA-256
 * hex digest of the visible text; here we use the visible text itself, which is
 * an equally valid (collision-free) fingerprint for dedup-key equality and
 * avoids pulling in a hash dependency. Equal text -> equal fingerprint; the
 * private-ack -> visible transition has DIFFERENT text and so is not deduped,
 * exactly as in Python.
 */
function contentFingerprint(message: Json): string {
  const text = textFromMessage(message);
  if (!text) {
    return "";
  }
  return text;
}

/** Collect every string found anywhere inside a nested structure. */
function flattenStrings(value: Json): string[] {
  const out: string[] = [];
  if (isString(value)) {
    out.push(value);
  } else if (isObject(value)) {
    for (const item of Object.values(value)) {
      out.push(...flattenStrings(item));
    }
  } else if (Array.isArray(value)) {
    for (const item of value) {
      out.push(...flattenStrings(item));
    }
  }
  return out;
}

// OpenClaw flags a SUCCESSFUL `sessions_spawn` result with isError:true (the child IS
// created — its childSessionKey sits inside the result payload — yet the tool is marked
// errored). Treat a spawn whose result carries a childSessionKey as SUCCESS so the tool
// card doesn't falsely read "error" (mirrors the sub-agent observer's extractChildSession
// Key: childSessionKey presence — not isError — is the real success signal).
function spawnResultAccepted(name: unknown, result: unknown): boolean {
  if (name !== "sessions_spawn") return false;
  return flattenStrings(result as Json).some((s) =>
    s.includes("childSessionKey"),
  );
}

function extractLifecycleError(error: Json): string {
  if (isString(error) && error.trim()) {
    return error.trim();
  }
  if (isObject(error)) {
    for (const key of ["message", "error", "detail", "reason", "code"]) {
      const value = error[key];
      if (isString(value) && value.trim()) {
        return value.trim();
      }
    }
  }
  return "OpenClaw stopped the run";
}

// --- The transducer ----------------------------------------------------------

/** A media-generation task's DELIVERY run: `<tool>:<taskId>:ok[:<suffix>]`.
 *
 *  Anchored on the three tool names upstream lists as background media tasks, and on `:ok` —
 *  the `:error` sibling is a failure the turn already reports as one. Live shape:
 *  `image_generate:f21f0360-…:ok:agent-loop`. */
const MEDIA_TASK_DELIVERY_RUN_RE =
  /^(?:image_generate|music_generate|video_generate):[^:]+:ok(?::|$)/;

/** A run's cumulative text minus `prefix`, what its earlier segments (steer cuts) already
 *  show. `lead`: the whitespace found between the two, null when the prefix was not. */
function stripLeadingSegments(
  candidate: string,
  prefix: string | null,
): { text: string; lead: string | null } {
  if (prefix === null || prefix === "") return { text: candidate, lead: null };
  const end = candidate.startsWith(prefix)
    ? prefix.length
    : prefixEndIgnoringSpace(candidate, prefix);
  if (end !== null) {
    const rest = candidate.slice(end);
    const lead = /^\s*/.exec(rest)?.[0] ?? "";
    return { text: rest.slice(lead.length), lead };
  }
  // A stale, shorter view of the text before the cut: nothing new.
  return { text: prefix.startsWith(candidate) ? "" : candidate, lead: null };
}

/** What decides whether a `chat` frame of a run was already read (see
 *  `Normalizer.chatFrameRepeats`). */
interface ChatDedupMemory {
  seenDedupKeys: Set<string>;
  lastDedupKey: string | null;
}

/**
 * A run whose bubble settled BEFORE the run's `chat` terminal (see
 * `Normalizer.settledCompletion`): what the bubble holds, and the state its chat frames
 * were judged with while the turn was open — the window judges the later ones with the
 * SAME state, whatever turn has begun since.
 */
interface SettledWindow extends ChatDedupMemory {
  runId: string;
  /** The raw text the bubble is KNOWN to hold: it advances only when Convex accepted a
   *  completion. */
  text: string;
  /** The whole raw text at the close, when the bubble settled on less (see `finalize`);
   *  null once it was handed over as a completion. */
  held: string | null;
  /** The close was the run's own definitive `lifecycle` error, which the gateway follows
   *  with the flush of its chat buffer. */
  deltas: boolean;
  /** The run's earlier segments (steer cuts) as its cumulative buffer starts with them,
   *  and as their bubbles show them. */
  segmentPrefix: string | null;
  earlier: string | null;
  /** The run's freshness mark (see `chatSeqFresh`), as the turn left it. */
  seqHigh: number | undefined;
  /** QUEUE MODE: the last tail OFFERED to the bubble — ahead of `text` while its write is
   *  unanswered; a terminal with nothing of its own states this one (codex 0.106.0 pass 12). */
  offeredTail?: string;
  /** QUEUE MODE: the turn was resumed and never read a tail of its own: `text` ("") is not
   *  what the bubble holds (codex 0.106.0 pass 38). */
  tailUnknown?: true;
}

/** A text offered to a settled bubble: `text` is what is written, `raw` what it was read
 *  from; `earlier`: the run's earlier segments, which other bubbles show. */
export interface SettledCompletion {
  runId: string;
  text: string;
  raw: string;
  earlier: string | null;
  window: SettledWindow;
  /** QUEUE MODE: the bubble's own text REPLACED by the gateway's tail (never an extension:
   *  the gateway withdrew what its transcript recorded), with the repère of the frame that
   *  carried it (run-manager.ts `feedPipeline`). */
  tail?: true;
  rows?: RowsMark;
}

export class Normalizer {
  readonly sessionKey: string;

  /** The run's generation ENDED (lifecycle `end`), as a fact rather than a window: a
   *  `chat:error` after it is a post-reply failure. */
  private lifecycleEnded = false;

  // Session-level run tracking.
  ownRunIds: Set<string>;
  turnActive: boolean;
  finalized: boolean;
  compactionPending: boolean;
  currentRunId: string | null;

  // Per-turn visible-text state.
  text: string;
  /** PROJECTION `on`, after a STEER SPLIT (phase 3, CU-20): the run's visible text
   *  as it stood at the cut. The gateway keeps one cumulative buffer per run
   *  (src/gateway/server-chat.ts `emitChatDelta` → `chatRunState.updateBuffer`, at
   *  v2026.9.8), so every later snapshot still starts with what the settled segment
   *  shows: it is stripped, and the new segment carries only what came after. */
  private segmentPrefix: string | null = null;
  /** The whitespace the gateway's buffer carries between the cut and the current
   *  segment's text (stripped from the segment, kept for the NEXT cut's prefix). */
  private segmentLead = "";
  /** Per run, the highest run `seq` of a `chat` frame whose text was APPLIED: the
   *  freshness mark no shrink may be at or below (see `chatSeqFresh`). Emptied with
   *  the bubble: a new turn, a compaction reset — a run that settled early took its
   *  mark with it (`SettledWindow.seqHigh`). */
  private chatSeqHigh = new Map<string, number>();
  /** The frame being read: its position in its run (payload `seq`). Null when the frame
   *  carries none — the in-flight text the bridge re-reads after a gap is such a frame. */
  private frameRunSeq: number | null = null;
  /** Which frame wrote the text the bubble holds (see `chatRewriteInOrder`). */
  private textOrigin: { runId: string; runSeq: number } | null = null;
  /** The runs whose bubble settled BEFORE their `chat` terminal, by run — each until
   *  that terminal is read (see `settledCompletion`). PER RUN, not per turn: a turn
   *  beginning or closing leaves the other runs' windows as they are. Bounded, the
   *  oldest first. */
  private readonly settledWindows = new Map<string, SettledWindow>();
  private static readonly MAX_SETTLED_WINDOWS = 16;
  /** The frame being read is a `chat` terminal (`final`, `error`, `aborted`). */
  private frameChatTerminal = false;
  /** The connected gateway's version (`setGatewayVersionSource`): the live-text mode
   *  (`liveTextIsTail`). */
  private gatewayVersion: () => string | null = () => null;
  /** QUEUE MODE, a turn resumed on a bubble another process wrote (CU-22): what Convex
   *  holds is not known here, so the turn's first live-text write replaces it whole. */
  private tailUnknown = false;
  /** QUEUE MODE: the turn's terminal said the gateway retired part of the run, and gave
   *  its whole text (`terminalDisplay`). */
  private terminalRetired: { complete: string } | null = null;
  /** CUMULATIVE MODE (0.105.1's reading, kept as is): a rewrite to the empty text, held
   *  unwritten — `text` is what the bubble still shows, while the text held here is
   *  already empty. Written by what replaces the text shown, the run's next text
   *  (`applyVisible`) or the terminal (`finalize`), never on its own: a recorded text and
   *  a text taken back are the same frame, and an emptying written alone blanked the
   *  answer until the terminal. Never set in queue mode, which writes every rewrite. */
  private unshownEmptying: { text: string } | null = null;
  hasSnapshot: boolean;
  /** QUEUE MODE: the repère source of the session's conversation socket (row-ledger.ts),
   *  read at each `replace` and at the terminal. Null: no ledger (a test, an older gateway). */
  rowsMarkSource: ((frame: object | null) => RowsMark | undefined) | null = null;
  hasVisibleToolText: boolean;
  /** QUEUE MODE: the turn showed text the gateway then withdrew because its transcript
   *  recorded it — the reply was delivered, though the live text is empty now (codex
   *  0.106.0 pass 9: `hasRealContent` read the live text alone). */
  private recordedContent = false;
  /** The `message`-tool calls whose text this turn's bubble already received. */
  private messageToolSends = new Set<string>();
  // Chat-frame dedup keys ALREADY seen this turn. A single scalar slot only
  // caught ADJACENT repeats: an upstream replay (`meta:{cached:true}`) that
  // re-sends A after B (A,B,A) slipped straight through and duplicated content.
  // Insertion-ordered Set = LRU: at the cap the oldest key is evicted, which at
  // worst re-admits a very old duplicate — it never decides a turn, so unlike
  // the per-turn caps of W8 this eviction is deliberately SILENT (a loud log
  // here would fire on every long turn and devalue the pattern).
  seenDedupKeys: Set<string>;
  /** The immediately preceding chat dedup key — the ADJACENT-only rule, kept for
   *  frames with no `seq` to identify them by. */
  lastDedupKey: string | null;
  /** The delivery-run items whose `end` already wrote a card, by `<runId>\0<itemId>`.
   *  Upstream re-emits the `end` of every completed wrapper (a code-mode `exec` that ran
   *  nested tools) when the run finishes, marked `hideFromChannelProgress`
   *  (`finalizeToolActivity`, src/agents/embedded-agent-subscribe.handlers.tools.start.ts:
   *  285-322 at v2026.9.33): the same item again, never a new call. The Control UI keeps one
   *  activity per item — it replaces the item's previous activity
   *  (ui/src/pages/chat/tool-stream.ts:536-547) and counts operations by `toolCallId ??
   *  itemId` (src/agents/agent-activity-presentation.ts:83-86). Bounded. */
  deliveryItemEnds: Set<string>;
  // Message-tool calls this turn whose `args` we could not read at all (G-16): a
  // count the turn's terminal carries, so a reply that went out through a call we
  // could not read is named as such rather than read as an empty response.
  msgtoolUnreadableArgs: number;
  // Runs the gateway flagged `isHeartbeat` on an `agent` frame. The discriminant
  // exists ONLY there (the `chat` payload has no such field — verified in the
  // deployed 2026.7.1 build), so it must be LEARNED from agent traffic and then
  // applied when a chat frame of that run shows up. Bounded, session-scoped:
  // heartbeats outlive a turn, so this is deliberately NOT reset per turn.
  private heartbeatRunIds = new Set<string>();
  // A replay of THIS turn is expected on a NEW runId — set the moment the
  // gateway tells us so (an abandoned lifecycle end we reset for, or an explicit
  // `compaction end willRetry:true`). Positive proof of filiation: without it,
  // `compactionPending` alone is a 900-second door held open for any run.
  private replayExpected = false;
  /** The announced replay is expected to CONTINUE on the current runId (the
   *  explicit `compaction end willRetry:true` path). The proof is then only a
   *  hedge for a gateway that rotates instead, and the first frame of the
   *  resumed run consumes it — leaving it standing would keep admitting any run
   *  of the session for as long as the turn ran (codex P1). */
  private replaySameRun = false;
  // Runs adopted through a grace window. ADDITIVE ONLY: an adopted run may add
  // text, never finalize the turn — the harm G-12 names is a stranger becoming
  // the answer AND closing the turn on it.
  private adoptedRunIds = new Set<string>();
  /** Foreign-run frames refused this turn, by reason. This counter is also the
   *  instrument that measures the real exposure — before it, the rate at which
   *  strangers reached a live turn was simply unknown. */
  foreignRunRejections: Map<string, number>;
  // Assistant-stream frames tagged `phase:"commentary"` this turn (G-17). Count
  // only — the preamble text is conversational content.
  commentaryFrames: number;
  /** The frame being processed belongs to a run adopted through a grace window. */
  private frameRunAdopted = false;
  /** Adopted runs that still owe a boundary before their first additive write.
   *  PER RUN (codex P2): two runs can be admitted in the same grace window, and a
   *  single flag let the first consume the separator while the second's reply was
   *  then glued onto it. Bounded by the same LRU rule as the other per-run sets. */
  private adoptedSeparatorOwed = new Set<string>();
  /** The runId of the frame being processed (empty when it carries none). */
  private frameRunId = "";
  // The agent ran NATIVE media generation this turn (a codex `imageGeneration`
  // item). It carries no path/url/bytes — if the turn then delivers no media
  // (no MEDIA:/mediaUrls), finalize emits a diagnostic so the gap is visible.
  sawMediaGeneration: boolean;
  /** This conversation's socket declared `inline-widgets` (session.ts decides it per
   *  handshake). Only then are widget carriers turned into `widget` events: a
   *  conversation with widgets off shows none, even when another client of the same
   *  session produced one (the canvas part is broadcast to every operator socket).
   *  The text is never rewritten either way; `[embed]` shortcodes are hidden by the SPA
   *  beside the widget they name. */
  widgetsEnabled = false;
  /** View ids already emitted as `widget` events THIS turn, with the carrier that named
   *  them. One event per view — except that the AUTHORITATIVE carrier (the `show_widget`
   *  result) is always emitted once, even after a non-authoritative one named the view
   *  first: only it can register the view to this conversation (widgets.ts
   *  `WidgetOrigin`). */
  private widgetViewIds = new Map<string, WidgetOrigin>();
  /** Widgets THIS turn proved it produced (tool origin). A widget-only turn closes on
   *  them; they are deliberately NOT `hasRealContent()`, which gates the transcript
   *  recovery of a message-tool reply — a widget beside it must not cost the text. */
  private toolWidgets = 0;
  /** Widget events from the other carriers THIS turn (their own per-turn budget). */
  private otherWidgets = 0;
  /** This turn IS the delivery run of a media-generation background task.
   *
   *  Upstream runs `image_generate` / `music_generate` / `video_generate` as background
   *  tasks (media-generation-task-status.ts @ v2026.9.4): the asking turn gets an ACK
   *  (`details.async:true`, a `taskId`) and the artifact arrives later, in a run the gateway
   *  names `<tool>:<taskId>:ok`. That name IS the contract — the run exists for nothing else,
   *  and `:ok` is the gateway's own word that the task succeeded — so finalizing it with no
   *  media is a promise broken by construction. No prose is read to know it.
   *
   *  Both shapes were captured live on the SAME build, hours apart (bench 2026-09-18,
   *  scenario async-task): one delivery run carried
   *  `mediaUrls:["…/media/tool-image-generation/…png"]`, the next carried none and said
   *  "l'image arrivera automatiquement dès qu'elle sera prête". Five production reports
   *  describe the second — and nothing saw it: the turn ends `complete`, so it carries no
   *  failure class at all. */
  mediaDeliveryRun = false;
  // Child session keys observed THIS turn (spawnedBy admission): the parent may
  // legitimately end SILENT while children work — its real reply arrives later
  // as an announce/spontaneous turn. A SET (not a boolean) so the sink can
  // intersect with the keys the turn's OWN sessions_spawn calls returned —
  // a stale child from a PREVIOUS turn never exempts the current one.
  observedChildKeys: Set<string>;
  /** TRUE once the per-turn cap dropped observed child keys: the set is then
   *  INCOMPLETE, and an absence in it proves nothing. The sink's empty-response
   *  guard reads that absence as "no child of this turn is working", so a parent
   *  legitimately delegating a silent reply would be finalized as an error. */
  observedChildKeysTruncated: boolean;
  // --- Gateway COMPACTION detection (pinned on live capture 2026-07-03) ------
  // A PREFLIGHT compaction (before the model call) leaves NO trace in the frame
  // stream: no phase, no notice — the ONLY observable signal is the session id
  // ROTATION (truncateAfterCompaction rotates the transcript; the checkpoint's
  // pre/postCompaction sessionIds confirm it). `expectedSessionId` is seeded per
  // turn from the pre-send `sessions.describe`; the first own frame carrying a
  // DIFFERENT id ⇒ the gateway compacted before answering. A MID-TURN compaction
  // already surfaces as livenessState "abandoned" (resetForCompaction) — it emits
  // its own signal and SUPPRESSES the follow-up rotation (same compaction, not two).
  private expectedSessionId: string | null = null;
  private suppressNextRotation = false;
  private compactionSignaled = false;
  // EXPLICIT gateway compaction signals ({stream:"compaction"} agent events,
  // upstream embedded-agent-subscribe.handlers.compaction.ts, v2026.7.1): the
  // authoritative mid-turn signal. "active" between phase:start and phase:end,
  // "ended" once an end was seen this turn. When present it is PREFERRED over
  // the livenessState:"abandoned" heuristic — upstream, "abandoned" is ANY
  // replayInvalid terminal without visible text (e.g. an interrupted tool
  // chain), NOT compaction. The heuristic stays as the multi-version fallback
  // (2026.5.19+ gateways emit no compaction stream; Hermes never does).
  private explicitCompaction: "none" | "active" | "ended" = "none";
  // Whether an OWN frame of this turn proved (or may have proved) that a run reached
  // generation — see provesGeneration. Never reset inside a turn: a replay or a
  // follow-on run cannot undo work an earlier run of the same turn did.
  private generationEvidence = false;
  // Frames of this turn may have been LOST (socket closed mid-turn, pre-ack buffer
  // overflowed): an absence read from the stream proves nothing after that.
  private streamGap = false;
  // Diagnostic captures for the per-turn pressure trace (never classification):
  // the terminal frame's optional stopReason, and the REAL post-turn usage the
  // gateway flattens onto agent events on live deployments (dev 2026-07-04).
  private diagStopReason: string | null = null;
  /** Terminal diagnostics the gateway ships and we used to drop (G-20). */
  private diagTimeoutPhase: string | null = null;
  private diagProviderStarted: boolean | null = null;
  private diagAborted = false;
  /** The gateway's OWN hand-off signal (`lifecycle.yielded`). */
  sawYielded = false;
  /** Whether this normalizer published a provider back-off that nothing has closed yet.
   *
   *  It is NOT "the last published phase is still the back-off" — something else can
   *  publish a phase in between, which is why the clear this flag triggers names what
   *  it may remove (`onlyIfRetrying`).
   *
   *  An earlier version of this comment said a bare `status` frame must clear it. That
   *  was wrong and the code followed it: upstream projects the `overloaded`,
   *  `server_error` and `timeout` retries as `starting_model` with no `retry` field, so
   *  a bare status can equally mean "still backing off, for another cause". The label
   *  is closed by a real resume signal instead — see `clearRetryingPhase`. */
  private inRetryingPhase = false;
  /** A `finishing` the gateway announced while a holder (a compaction, a human wait)
   *  had the turn. No timer rides on it any more — the turn ends on the gateway's
   *  terminal or on the transcript's fact — but it still decides the phase label:
   *  the work that resumes after it says `generating` again. The "60 s promise" the
   *  comments below discuss is that former timer; their ordering rules still govern
   *  the flag and the label. */
  private finishingSuspended = false;
  /** The phase this normalizer last published for the turn (`stamp` records it).
   *  After an ORDINARY `finishing` — no holder — nothing else remembers that the
   *  label says `post_processing`: the 60 s timer that did was removed with the
   *  terminal timers, and with it the only thing a resumption could cancel, so the
   *  turn kept saying "Finishing up…" while the gateway went back to work. */
  private publishedPhase: string | null = null;
  /** A tool is waiting on a human approval this app cannot grant (G-21). */
  /** The approvals awaiting a human, BY ID.
   *
   *  One boolean for all of them said "someone is waiting" and nothing more, so the
   *  first `resolved` released every pending request. That was survivable while its
   *  only effect was restoring the silence clock early; it stopped being survivable
   *  when a release also gives the 60 s finishing promise back — one answered
   *  approval would then close the turn as a SUCCESS while another command was still
   *  waiting for someone to authorise it, and could still run afterwards.
   *
   *  Upstream names the request, but NOT with one stable field: the emitter
   *  (`embedded-agent-subscribe.handlers.tools.completion.ts`, v2026.9.5) puts
   *  `toolCallId` on BOTH frames and `approvalId` only on a `requested` whose status
   *  is `approval-pending` — the `resolved` carries no `approvalId` at all. Keying on
   *  `approvalId` therefore missed on every single resolution. Both ids are stored as
   *  ALIASES of one record so either frame finds it; a frame naming nothing falls
   *  back to a count, because a generation that names nothing must not silently
   *  become "nothing is pending". */
  private readonly approvalAliases = new Map<string, string>();
  /** Questions this turn's run put to a human (OpenClaw `ask_user`), by question id.
   *  Fed from OUTSIDE the frame stream (`question.requested` is a broadcast, not an
   *  agent frame — see RunManager.noteHumanQuestion). A holder like an approval: while
   *  one is pending no grace may close the turn and the silence clock is suspended. */
  private readonly pendingQuestionIds = new Set<string>();
  /** How many approvals this TURN has requested, resolved ones included. Content can
   *  stand in for a resolution only on a turn that asked exactly once: after a second
   *  request, text is far more likely to be the first command's output than an answer
   *  to the one still waiting. */
  private approvalsRequested = 0;
  private readonly pendingApprovalIds = new Set<string>();
  private anonymousApprovals = 0;
  /** Each approval's OWN deadline on this clock, by approval id (`noteApprovalDeadline`).
   *  Kept apart from the pending set on purpose: the request's broadcast may reach us
   *  before or after the run's `waiting-approval`, and whichever comes second must find
   *  the other's fact. Bounded; per session, like the ids it is keyed by. */
  private readonly approvalDeadlines = new Map<string, number>();
  private static readonly MAX_APPROVAL_DEADLINES = 64;
  /** A lifecycle `error` the gateway may still retry (not definitive by upstream's rule,
   *  lifecycle-terminal.ts): the run it named, or null. Nothing is closed on it — the
   *  gateway's own terminal decides — and a later lifecycle phase of the run clears it,
   *  as the gateway's grace is cancelled by one (server-chat.ts:1398-1400). */
  private retryableLifecycleErrorRun: string | null = null;
  // WHY the current turn finalized (set by finalize()); shipped in the pressure
  // trace so the exact close path is unambiguous on the next live repro.
  private finalizeCause: string | null = null;
  // Set when a PURE recv-silence deadline elapsed on a live turn (no finalize):
  // the session consumes it to trigger an active gateway status query instead of
  // closing the turn. One-shot per elapse (the recv wait is cleared).
  private recvSilence = false;
  private diagUsage: {
    totalTokens: number | null;
    inputTokens: number | null;
    outputTokens: number | null;
    estimatedCostUsd: number | null;
  } | null = null;
  /** The run's cumulative output tokens (`stream:"usage"`): what the gateway reports for
   *  EVERY run, deliveries included — carried by a pressure trace whose counters are
   *  missing (core/pressure-telemetry.ts). Trace-only, reset per turn. */
  private diagOutputTokens: number | null = null;
  // Buffered tool args by toolCallId: a real tool's start(args) + result(result)
  // coalesce into ONE `completed` tool.status carrying input+output, so the UI
  // shows a single clean card per tool instead of a start card + a result card.
  private readonly toolArgs = new Map<string, unknown>();
  /** Per-turn collection caps. A turn is bounded work; these are not. A runaway
   *  agent (a tool loop, a path-spraying prose reply, a spawn storm) grew them for
   *  the whole turn, and the memory it cost was invisible. Overflow is LOUD and
   *  logged ONCE per episode — the pattern `stashAnnounceFrame` already sets in the
   *  run-manager — because a silent truncation reads as "nothing was dropped". */
  private static readonly MAX_TOOL_ARGS = 2_000;
  /** Delivery items remembered per turn for the `end` dedupe (claimDeliveryItemEnd). */
  private static readonly MAX_DELIVERY_ITEM_ENDS = 2_000;
  private static readonly MAX_OBSERVED_CHILDREN = 1_000;
  /** Chat dedup memory (G-15). NOT one of the caps above: eviction here is an
   *  LRU, silent, and decides nothing — see `seenDedupKeys`. */
  private static readonly MAX_DEDUP_KEYS = 64;
  /** Heartbeat runIds remembered per session (G-12). Same LRU rationale. */
  private static readonly MAX_HEARTBEAT_RUNS = 64;
  private overflowLogged = new Set<string>();

  /** TRUE when the cap is reached (caller skips the write); logs once. */
  private capReached(label: string, size: number, cap: number): boolean {
    if (size < cap) return false;
    if (!this.overflowLogged.has(label)) {
      this.overflowLogged.add(label);
      console.error(
        `[normalizer] ${label} cap reached (${cap}) — further entries are DROPPED for this turn`,
      );
    }
    return true;
  }


  // Absolute deadlines: name -> time. "recv" is the silence budget; the others
  // are wall-clock graces armed from a specific event.
  private deadlines: Map<string, number>;

  /** The provider session Convex has STORED for this chat, when it has one.
   *
   *  Carried so a terminal `session_gone` can name it: the clear is guarded by an exact
   *  match on the Convex side, so an unnamed clear could wipe a binding a newer turn
   *  had already made. Null when the chat has no stored session — there is then nothing to
   *  name, and no directive is emitted. The CLASS still arises there: the conversation the
   *  gateway cannot find is its own, not necessarily one Atrium recorded (see where the
   *  directive is set, which says the same thing — an earlier version of this sentence
   *  claimed the opposite, codex). */
  private readonly providerSessionId: string | null;

  constructor(sessionKey: string, providerSessionId: string | null = null) {
    this.sessionKey = sessionKey;
    this.providerSessionId = providerSessionId;
    this.ownRunIds = new Set();
    this.turnActive = false;
    this.finalized = true; // no turn in progress until beginTurn
    this.compactionPending = false;
    this.currentRunId = null;
    this.text = "";
    this.segmentPrefix = null;
    this.segmentLead = "";
    this.hasSnapshot = false;
    this.hasVisibleToolText = false;
    this.recordedContent = false;
    this.seenDedupKeys = new Set();
    this.lastDedupKey = null;
    this.deliveryItemEnds = new Set();
    this.msgtoolUnreadableArgs = 0;
    this.replayExpected = false;
    this.replaySameRun = false;
    this.adoptedRunIds = new Set();
    this.adoptedSeparatorOwed = new Set();
    this.foreignRunRejections = new Map();
    this.commentaryFrames = 0;
    this.sawMediaGeneration = false;
    this.observedChildKeys = new Set();
    this.observedChildKeysTruncated = false;
    this.deadlines = new Map();
  }

  // -- turn lifecycle (called from the browser->gateway task) ---------------

  /** Reset per-turn state when the user sends a message (before chat.send). */
  beginTurn(now: number): void {
    // Per-turn diagnostics reset (codex P2: without this, a turn without
    // stopReason/usage frames would inherit the PREVIOUS turn's values in its
    // pressure trace).
    this.diagStopReason = null;
    this.diagTimeoutPhase = null;
    this.diagProviderStarted = null;
    this.diagAborted = false;
    this.sawYielded = false;
    this.lifecycleEnded = false;
    this.inRetryingPhase = false;
    this.finishingSuspended = false;
    this.publishedPhase = null;
    this.clearApprovals();
    this.pendingQuestionIds.clear();
    // Per TURN, not per release: `clearApprovals` also runs when the turn ends and
    // when content answers one, and zeroing the count there would let the NEXT
    // request on the same turn look like the turn's first.
    this.approvalsRequested = 0;
    this.retryableLifecycleErrorRun = null;
    this.finalizeCause = null;
    this.recvSilence = false;
    this.diagUsage = null;
    this.diagOutputTokens = null;
    this.turnActive = true;
    this.finalized = false;
    this.compactionPending = false;
    this.currentRunId = null;
    this.text = "";
    // The earlier segments of a cut run are that run's cumulative buffer: another turn
    // is another run. A RESUMED later segment is given its own (`restoreSegmentPrefix`).
    // (`segmentLead` is read only beside a prefix, and set whenever one is.)
    this.segmentPrefix = null;
    this.chatSeqHigh.clear();
    this.textOrigin = null;
    this.tailUnknown = false;
    this.terminalRetired = null;
    this.unshownEmptying = null;
    this.hasSnapshot = false;
    this.hasVisibleToolText = false;
    this.recordedContent = false;
    this.messageToolSends.clear();
    this.widgetViewIds = new Map();
    this.toolWidgets = 0;
    this.otherWidgets = 0;
    this.seenDedupKeys = new Set();
    this.lastDedupKey = null;
    this.deliveryItemEnds = new Set();
    this.msgtoolUnreadableArgs = 0;
    this.replayExpected = false;
    this.replaySameRun = false;
    this.adoptedRunIds = new Set();
    this.adoptedSeparatorOwed = new Set();
    this.foreignRunRejections = new Map();
    this.commentaryFrames = 0;
    this.sawMediaGeneration = false;
    // A delivery run is ONE run and ends at its own terminal; this object outlives it.
    // Cleared here and set again by `noteRunStarted`, which every caller invokes after.
    this.mediaDeliveryRun = false;
    this.observedChildKeys = new Set();
    // …and its completeness flag: left set, ONE capped turn would make every later
    // turn declare an incomplete list, quietly disabling the empty-response guard
    // for the rest of the session (codex P2).
    this.observedChildKeysTruncated = false;
    this.generationEvidence = false;
    this.streamGap = false;
    this.suppressNextRotation = false;
    this.compactionSignaled = false;
    this.explicitCompaction = "none";
    this.toolArgs.clear();
    this.overflowLogged.clear();
    // A fresh turn invalidates the previous run ids: frames arriving before the
    // new ack are admitted on sessionKey alone (ownRunIds empty), then the ack
    // seeds the new run id for foreign-run filtering.
    this.ownRunIds = new Set();
    this.deadlines = new Map();
    this.armRecv(now);
  }

  /**
   * Seed the session id the pre-send `sessions.describe` reported, per turn.
   * Rotation detection compares own frames against it (see the field comment).
   * `null` (no describe / no session yet) ⇒ adopt the first id seen silently —
   * a brand-new session must never read as "compacted".
   */
  /**
   * The pre-send guard compacted THIS session, on purpose, before the turn (W2).
   *
   * WHY this exists: `session.operation` is the gateway's own account of a
   * compaction and the only carrier of a cause it computed itself — and it is
   * unreachable without a dedicated connection (see session.ts). Without this, the
   * marker's cause sentence and the pressure trace's `compactionReason` would be
   * permanently absent, i.e. two projections shipped in this same lot carrying
   * nothing. For the compactions ATRIUM causes we do not need the gateway to tell
   * us why: we asked, pre-emptively, before assembling the prompt — which is
   * exactly the `pre_compaction` class.
   *
   * Consumed ONCE, by the rotation that our own compaction produces — and it belongs to
   * the turn of the send the guard compacted for: the run manager states it at every turn
   * it begins — the send's cause, or none (`RunManager.beginTurn`). Left standing
   * by a compaction that rotated nothing, it named the gateway's own compaction of a
   * later turn.
   */
  notePresendCompactionCause(reasonClass: string | null): void {
    this.presendCompactionCause = reasonClass;
  }

  /** One-shot cause class of THIS turn's guard compaction (see above). */
  private presendCompactionCause: string | null = null;

  noteExpectedSessionId(sessionId: string | null): void {
    this.expectedSessionId = sessionId;
  }

  /**
   * STEER SPLIT (projection `on`): the turn's bubble settled at a steered input; what
   * the run writes from now on belongs to a new segment (TurnSink.splitSegment).
   */
  splitSegment(): BridgeEvent[] {
    this.hasSnapshot = false;
    if (this.liveTextIsTail()) {
      // QUEUE MODE: nothing of the stream is the settled segment's — what it showed is
      // its rows, and the stream not recorded yet goes after the steer
      // (ui/src/pages/chat/chat-thread-build.ts, "Unsaved answer text follows accepted
      // steers at the run's live tail"). The new segment opens on the stream as it is,
      // written whole.
      if (this.text === "") return [];
      return this.stamp(
        [
          {
            type: EVENT_MESSAGE_SNAPSHOT,
            text: this.safeSanitizeText(this.text.slice(0, liveStableLength(this.text))),
            replace: true,
            snapshotSource: "chat_delta_replace" satisfies SnapshotSource,
          },
        ],
        null,
      );
    }
    // The prefix must stay the EXACT head of the cumulative buffer: a second cut keeps
    // the separators the first one stripped, or no later snapshot would match it.
    const lead = this.segmentPrefix !== null && this.text !== "" ? this.segmentLead : "";
    this.segmentPrefix = (this.segmentPrefix ?? "") + lead + this.text;
    this.segmentLead = "";
    this.text = "";
    // The cut settled the bubble with the text held here: nothing is left to write for it.
    this.unshownEmptying = null;
    return [];
  }

  /** The CURRENT segment's whole visible text (what a cut settles it with). Empty in
   *  queue mode: the settled segment shows its rows. */
  get currentSegmentText(): string {
    return this.liveTextIsTail() ? "" : this.text;
  }

  /** Where the gateway's version is read from (the connection's handshake). */
  setGatewayVersionSource(source: () => string | null): void {
    this.gatewayVersion = source;
  }

  /** QUEUE MODE (`liveTextIsTail`) for the connected gateway. */
  liveTextIsTail(): boolean {
    return liveTextIsTail(this.gatewayVersion());
  }

  /** QUEUE MODE, CU-22: the turn resumes a bubble whose live text this process never
   *  wrote. Its first write is a declared replacement of whatever Convex holds — the
   *  stream it carries is the tail (`chat.history` `inFlightRun.text` is too:
   *  src/gateway/chat-inflight-snapshot.ts `projectInFlightRunSnapshot`). */
  noteResumedTail(): void {
    if (this.liveTextIsTail()) this.tailUnknown = true;
  }

  /** The events a producer hands out: received at `now`, and in queue mode every
   *  live-text write marked `tail` — Convex reads a write without it as cumulative. */
  private stamp(events: BridgeEvent[], now: number | null): BridgeEvent[] {
    for (const e of events) {
      if (e.type !== EVENT_TURN_PHASE || typeof e.phase !== "string") continue;
      // A conditional clear only replaces a back-off label (turn-sink `onlyIfRetrying`).
      if (e.onlyIfRetrying === true && this.publishedPhase !== "retrying") continue;
      this.publishedPhase = e.phase;
    }
    if (this.liveTextIsTail()) {
      for (const e of events) {
        if (e.type === EVENT_MESSAGE_DELTA || e.type === EVENT_MESSAGE_SNAPSHOT || e.type === EVENT_MESSAGE_FINAL) {
          e.tail = true;
        }
      }
    }
    return now === null ? events : stampReceived(events, now);
  }

  /** The text of the earlier segments of the current run (null: never cut). */
  get segmentPrefixText(): string | null {
    return this.segmentPrefix === null || this.segmentPrefix.trim() === ""
      ? null
      : this.segmentPrefix.trim();
  }

  /**
   * RESUME of a later segment (CU-22 after a cut): the earlier segments' text, as
   * Convex stores it. Their exact separators are the gateway's and are not stored, so
   * this prefix is matched whitespace-insensitively (stripSegmentPrefix).
   */
  restoreSegmentPrefix(prefix: string): void {
    // Queue mode: the stream never carries the earlier segments.
    if (prefix.trim() === "" || this.liveTextIsTail()) return;
    this.segmentPrefix = prefix;
    this.segmentLead = "";
  }

  /** A cumulative candidate, minus what earlier segments already show. */
  private stripSegmentPrefix(candidate: string): string {
    const { text, lead } = stripLeadingSegments(candidate, this.segmentPrefix);
    if (lead !== null) this.segmentLead = lead;
    return text;
  }

  /** Seed ownRunIds from the chat.send ack so foreign runs are filtered. */
  noteRunStarted(runId: string | null | undefined, now: number): void {
    if (isString(runId) && runId) {
      this.ownRunIds.add(runId);
      if (this.currentRunId === null) {
        this.currentRunId = runId;
      }
      if (MEDIA_TASK_DELIVERY_RUN_RE.test(runId)) this.mediaDeliveryRun = true;
    }
    this.armRecv(now);
  }

  /** TRUE when the recv deadline is currently armed — i.e. an OWN frame arrived
   *  since the last silence elapse (armRecv re-arms on every own frame). The
   *  silence-recovery poll uses it to self-cancel when the live stream RESUMES. */
  get recvDeadlineArmed(): boolean {
    return this.deadlines.has("recv");
  }

  /** Consume the pure-recv-silence signal (returns true once per elapse). The
   *  session reacts by querying the gateway, NOT by closing the turn. */
  takeRecvSilence(): boolean {
    if (!this.recvSilence) return false;
    this.recvSilence = false;
    return true;
  }

  /** PROJECTED (phase 4): the silence was answered by a transcript read; the budget
   *  restarts. Never a terminal. */
  rearmSilence(now: number): void {
    if (this.turnActive && !this.finalized) this.armRecv(now);
  }

  /** Finalize the active turn explicitly (e.g. on chat.abort or a send error). */
  endTurn(
    now: number,
    status = "final",
    error: string | null = null,
    cause: FinalizeCause = "external",
    // A caller that ALREADY knows the failure class states it (a NAMED connection
    // end). Without this the kind stayed null on every forced finalize, the text
    // fallback below could not classify a bare code, and the operator telemetry
    // reported a generic `gateway_error` for an end we had just identified.
    errorKind: string | null = null,
  ): BridgeEvent[] {
    return this.stamp(
      this.finalize(now, status, error, errorKind, cause),
      now,
    );
  }

  /** Finalize the active turn as failed after a per-message upstream error. */
  failTurn(now: number, message: string): BridgeEvent[] {
    return this.stamp(this.failTurnAt(now, message), now);
  }

  private failTurnAt(now: number, message: string): BridgeEvent[] {
    return this.finalize(now, "error", message, null, "upstream_error");
  }

  // -- receive-loop timing --------------------------------------------------

  /** Seconds until the nearest deadline, or null when idle (wait forever). */
  nextTimeout(now: number): number | null {
    if (this.deadlines.size === 0) {
      return null;
    }
    const nearest = Math.min(...this.deadlines.values());
    return Math.max(0.0, nearest - now);
  }

  /** Resolve expired deadlines. Guarantees an armed wait always finalizes. */
  tick(now: number): BridgeEvent[] {
    return this.stamp(this.tickAt(now), now);
  }

  private tickAt(now: number): BridgeEvent[] {
    if (this.finalized) {
      this.deadlines = new Map();
      return [];
    }
    const expired = new Set<string>();
    for (const [name, dl] of this.deadlines) {
      if (dl <= now) {
        expired.add(name);
      }
    }
    if (expired.size === 0) {
      return [];
    }
    const events: BridgeEvent[] = [];
    if (expired.has("human_beat")) {
      // The heartbeat of a turn a human is holding: nothing else moves while someone
      // decides, and the Convex watchdog would otherwise orphan it at 12 min — before
      // a 15 min question has even expired.
      this.clearWait("human_beat");
      if (this.humanWaitPending()) {
        this.arm("human_beat", now + HUMAN_WAIT_BEAT);
        events.push({
          type: EVENT_TURN_PHASE,
          phase: this.approvalPending() ? "awaiting_approval" : "awaiting_input",
        });
      }
      if (expired.size === 1) return events;
    }
    if (expired.has("question_wait")) {
      // The gateway's own deadline passed with no answer. It unblocks `ask_user` with
      // "no answer — proceed with best judgment" and the agent carries on: this is not
      // a verdict on the turn, so the ORDINARY budget restarts rather than a close.
      this.clearWait("question_wait");
      this.pendingQuestionIds.clear();
      if (!this.approvalPending()) {
        this.clearWait("human_beat");
        this.armRecv(now);
        this.rearmFinishingIfReleased();
        events.push({ type: EVENT_TURN_PHASE, phase: "generating" });
      }
      return events;
    }
    if (expired.has("approval_wait")) {
      // Nobody answered within the budget. NAMED, never a silent timeout: the
      // turn is blocked on a decision this app cannot make.
      //
      // The gateway run is deliberately NOT cancelled — same contract as every
      // other synthetic terminal here: we stop waiting, we do not kill work the
      // user may still receive, and cancelling *because we gave up* would also
      // kill a command a human is about to approve in the Control UI. Declared,
      // with its consequences, in bridge/protocol/openclaw/coverage/<version>.json.
      this.clearWait("approval_wait");
      this.clearApprovals();
      // The CODE is persisted as the error string too (codex P2): the UI shows
      // the localized headline for the code and suppresses a detail identical to
      // it, so a hardcoded English sentence here would be printed underneath the
      // French label, untranslated and saying the same thing twice.
      events.push(
        ...this.finalize(
          now,
          "error",
          APPROVAL_PENDING_CODE,
          APPROVAL_PENDING_CODE,
          "approval_timeout",
        ),
      );
    } else if (expired.has("recv")) {
      if (this.compactionPending) {
        // #40295 DEADLOCK: a compaction started, then the gateway went silent for
        // the FULL widened budget. Settle an actionable error (not an empty
        // COMPLETE bubble) so the user knows to reset/retry rather than wait.
        events.push(
          ...this.finalize(
            now,
            "error",
            COMPACTION_TIMEOUT_TEXT,
            COMPACTION_TIMEOUT_CODE,
            "compaction_timeout",
          ),
        );
      } else {
        // PURE silence gap on a still-live turn. The gateway is reasoning silently
        // (confirmed live: a thinking turn stays silent for minutes while tick/health
        // frames prove the socket alive). Never a self-close: the wait is cleared and
        // the session asks the transcript (`takeRecvSilence` → a reconciler read); the
        // run's durable rows or its live terminal end the turn.
        this.clearWait("recv");
        this.recvSilence = true;
      }
    }
    return events;
  }

  // -- main transducer ------------------------------------------------------

  /** Transduce one raw gateway frame into stable bridge events. */
  /** Every produced event carries the instant this frame ARRIVED (see
   *  core/events.ts `stampReceived`) — including a replayed announce frame,
   *  which the run manager re-feeds with its original `now`. */
  feed(frame: Json, now: number): BridgeEvent[] {
    // The frame being read names the repère its writes carry (`rowsMark`): held for this
    // SYNCHRONOUS read only, so no other read can interleave (codex 0.106.0 pass 3).
    const outer = this.readingFrame;
    this.readingFrame = isObject(frame) ? frame : null;
    try {
      return this.stamp(this.feedFrame(frame, now), now);
    } finally {
      this.readingFrame = outer;
    }
  }
  private readingFrame: object | null = null;

  private feedFrame(frame: Json, now: number): BridgeEvent[] {
    if (!isObject(frame)) {
      return [];
    }
    if (frame.type === "res") {
      // Request/response frames are matched by the connection's request();
      // the ack runId is seeded via noteRunStarted, not forwarded here.
      return [];
    }
    const eventType = frame.event;
    if (
      eventType !== "agent" &&
      eventType !== "chat" &&
      eventType !== "chat.side_result" &&
      eventType !== "session.operation"
    ) {
      // Anything that is not a session content stream is unattributable and is
      // never forwarded to the browser (isolation requirement).
      return [];
    }
    const payload = frame.payload;
    if (!isObject(payload)) {
      return [];
    }

    // --- SUB-AGENT observation gate (admitted BEFORE the isolation drop) ----
    // A child run spawned by THIS chat's agent (`sessions_spawn`) emits on its OWN session
    // `agent:<id>:subagent:<uuid>`, but every child frame carries `spawnedBy` = the PARENT
    // sessionKey. Admit it for OBSERVATION ONLY when spawnedBy matches THIS session —
    // contamination-proof, because the parent sessionKey embeds the chatId (a child of any
    // other chat carries a different spawnedBy, so it is dropped by the isolation gate below).
    // CRITICAL: route to handleSubAgent and RETURN here, never falling through to the run-state
    // tracking — the child owns its OWN runId; admitting it into ownRunIds/currentRunId would
    // corrupt the PARENT turn's finalization. The child's text NEVER becomes parent reply text.
    if (
      isString(payload.spawnedBy) &&
      payload.spawnedBy === this.sessionKey &&
      payload.sessionKey !== this.sessionKey
    ) {
      if (isString(payload.sessionKey)) {
        // A key ALREADY recorded costs nothing and rejects nothing — at exactly the
        // cap, re-seeing a known child would otherwise mark the list incomplete and
        // disable the empty-response guard for a turn that lost nothing (codex P2).
        if (!this.observedChildKeys.has(payload.sessionKey)) {
          if (
            this.capReached(
              "observedChildKeys",
              this.observedChildKeys.size,
              Normalizer.MAX_OBSERVED_CHILDREN,
            )
          ) {
            // A NEW key was dropped: the sink must not read an absence from this
            // list as "no child of this turn is working".
            this.observedChildKeysTruncated = true;
          } else {
            this.observedChildKeys.add(payload.sessionKey);
          }
        }
      }
      return this.handleSubAgent(
        eventType,
        payload,
        isObject(payload.data) ? payload.data : {},
      );
    }

    // --- isolation gate (one decision for passthrough + normalized) -------
    if (payload.sessionKey !== this.sessionKey) {
      return []; // foreign session OR sessionless -> drop
    }
    // LEARN the heartbeat discriminant BEFORE the admission check below. It rides
    // the `agent` payload only, so if we waited for admission we would refuse the
    // very frames that identify the run and never learn anything (the flag would
    // be dead code). Bounded LRU: heartbeats recur for the life of the session.
    if (payload.isHeartbeat === true && isString(payload.runId) && payload.runId) {
      Normalizer.touch(
        this.heartbeatRunIds,
        payload.runId,
        Normalizer.MAX_HEARTBEAT_RUNS,
      );
    }
    const frameRunId = payload.runId;
    if (isString(frameRunId) && frameRunId && this.ownRunIds.size > 0 && !this.ownRunIds.has(frameRunId)) {
      const refusal = this.foreignRunRefusal(frameRunId);
      if (refusal !== null) {
        this.noteForeignRunRejection(refusal);
        return [];
      }
      this.ownRunIds.add(frameRunId);
      this.adoptedRunIds.add(frameRunId);
      this.replaySameRun = false;
      if (this.text !== "") {
        Normalizer.touch(
          this.adoptedSeparatorOwed,
          frameRunId,
          Normalizer.MAX_HEARTBEAT_RUNS,
        );
      }
      // One replay per signal: a second unknown run needs its own proof.
      this.replayExpected = false;
    this.replaySameRun = false;
    }
    // ADDITIVE ONLY (G-12). A run admitted through a grace window may ADD to the
    // turn and close it — a legitimate follow-on or compaction replay does both —
    // but it may never OVERWRITE text another run already delivered. That is the
    // corruption the lot is about: an answer the user has read, replaced by
    // something else. Evaluated per frame, from the frame's own run.
    // The announced replay RESUMED on the run we already own: the hedge for a
    // rotating gateway is spent, and holding it open would admit any run of the
    // session for the rest of the turn (codex P1).
    if (
      this.replayExpected &&
      this.replaySameRun &&
      isString(frameRunId) &&
      frameRunId &&
      this.ownRunIds.has(frameRunId)
    ) {
      this.replayExpected = false;
      this.replaySameRun = false;
    }
    this.frameRunId = isString(frameRunId) && frameRunId ? frameRunId : "";
    this.frameRunSeq = Number.isSafeInteger(payload.seq) ? (payload.seq as number) : null;
    this.frameRunAdopted =
      this.frameRunId !== "" && this.adoptedRunIds.has(this.frameRunId);
    if (isString(frameRunId) && frameRunId) {
      this.currentRunId = frameRunId;
    }

    // Own frame: refresh the silence budget and emit the deprecated passthrough
    // first, then the normalized interpretation.
    this.armRecv(now);
    if (!this.generationEvidence && Normalizer.provesGeneration(eventType, payload)) {
      this.generationEvidence = true;
    }
    const events: BridgeEvent[] = [
      { type: EVENT_OPENCLAW_FRAME, frame: this.safeSanitizeFrame(frame) },
    ];
    // Compaction-by-rotation: an own frame carrying a session id that differs
    // from the pre-send describe means the gateway compacted (and rotated the
    // transcript) before/while answering. Adopt-silently cases: no expectation
    // seeded (fresh session), or a mid-turn compaction already signaled this
    // rotation (suppressNextRotation). One signal per turn.
    const frameSessionId = payload.sessionId;
    if (isString(frameSessionId) && frameSessionId) {
      if (this.expectedSessionId === null || this.suppressNextRotation) {
        this.expectedSessionId = frameSessionId;
        this.suppressNextRotation = false;
      } else if (frameSessionId !== this.expectedSessionId) {
        this.expectedSessionId = frameSessionId;
        if (!this.compactionSignaled) {
          this.compactionSignaled = true;
          events.push({ type: EVENT_CONTEXT_COMPACTION, phase: "preflight" });
          // The cause, when WE are the cause: the pre-send guard compacted this
          // session moments ago and this rotation is that compaction's footprint.
          // One-shot — a later rotation we did not ask for stays cause-less rather
          // than inheriting this one.
          if (this.presendCompactionCause !== null) {
            events.push({
              type: EVENT_COMPACTION_CAUSE,
              reason: this.presendCompactionCause,
              completed: true,
              refusal: false,
            });
            this.presendCompactionCause = null;
          }
          // A session-id ROTATION is proof a compaction completed: clear any
          // standing overfull verdict.
          events.push({
            type: EVENT_SESSION_OVERFULL,
            overfull: false,
            observedAt: observedAtMs(now),
          });
        }
      }
    }
    const data = isObject(payload.data) ? payload.data : {};
    if (eventType === "session.operation") {
      this.handleSessionOperation(payload, events);
      return events;
    }
    if (eventType === "chat.side_result") {
      this.handleSideResult(payload, now, events);
    } else if (eventType === "chat") {
      const state = payload.state;
      this.frameChatTerminal = state === "final" || state === "error" || state === "aborted";
      try {
        this.handleChat(payload, data, now, events);
      } finally {
        this.frameChatTerminal = false;
      }
    } else {
      this.handleAgent(payload, data, now, events);
    }
    return events;
  }

  /**
   * `session.operation` — the gateway's OWN account of a compaction (W2 / G-09).
   *
   * It carries `{operationId, operation:"compact", phase:"start"|"end", completed?,
   * reason?}`. The `reason` is what Atrium never had: until now the cause was
   * inferred (a session-id rotation ⇒ "preflight"), and the marker shown to the
   * user implied a pre-emptive threshold compaction even when the real cause was
   * an OVERFLOW the session had already hit.
   *
   * This is now the PRIMARY source, with the rotation heuristic as the fallback —
   * the pattern the explicit compaction stream already established. It has to
   * stay a fallback: the event is broadcast with `dropIfSlow: true`, so a slow
   * consumer simply does not receive it, and its ABSENCE proves nothing.
   */
  // NOT CURRENTLY FED (2026-07-26). `session.operation` is delivered only to
  // connections that called `sessions.subscribe`, and subscribing on the
  // turn-serving socket cost conversation frames — proven by bisect on the live
  // bench (see the comment in session.ts). This handler stays because it is the
  // correct reader for the event and is covered by tests; it will be fed by the
  // dedicated session-events connection when that is built. Until then a
  // GATEWAY-decided compaction has no observable cause (that stream carries phase
  // and verdict only); the compactions ATRIUM performs label themselves through
  // `notePresendCompactionCause`.
  private handleSessionOperation(
    payload: JsonObject,
    events: BridgeEvent[],
  ): void {
    if (payload.operation !== "compact") return;
    if (payload.phase !== "end") return; // `start` says nothing about the cause
    const reason = bucketCompactionReason(payload.reason);
    if (reason === null) return;
    events.push({
      type: EVENT_COMPACTION_CAUSE,
      reason,
      completed: payload.completed === true,
      refusal: isCompactionRefusal(reason),
    });
  }

  /**
   * `chat.side_result` — content the AGENT produced, thrown away until now (G-18).
   *
   * The gateway emits it when a message is answered WITHOUT starting an agent run
   * (`!agentRunStarted && !queuedFollowupEnqueued`, verified in the deployed
   * 2026.7.1 build): the "by the way" reply goes out on this event, and the
   * `chat` final that immediately follows carries NO message. We dropped the
   * event at the type gate, so the turn saw only the empty final — 90 seconds of
   * grace, then `empty_response_silent` on a turn that HAD an answer.
   *
   * Admitted under the SAME barriers as `chat` (sessionKey above, runId above —
   * upstream sends the caller's own `clientRunId`) and applied ADDITIVELY: the
   * empty final that follows must be able to close the turn on this text.
   */
  private handleSideResult(
    payload: JsonObject,
    now: number,
    events: BridgeEvent[],
  ): void {
    const text = isString(payload.text) ? payload.text : "";
    if (!text.trim()) return;
    // Re-broadcasts reach this event too, and it bypasses the chat dedup: an
    // identical retransmission would deliver the same paragraph twice (codex P2).
    // Same memory, same LRU — keyed on the event's own identity.
    const dedupKey = JSON.stringify([
      "side_result",
      payload.runId ?? null,
      payload.kind ?? null,
      payload.ts ?? null,
      text,
    ]);
    if (this.seenDedupKeys.has(dedupKey)) {
      this.noteDedupKey(dedupKey);
      return;
    }
    this.noteDedupKey(dedupKey);
    if (payload.isError === true) {
      // A failure notice, NOT the reply. Applying it as reply text would close
      // the turn `complete` on an explicit upstream error (codex P2): the user
      // would read a failure as the agent's answer. Finalize as an error with
      // the notice as its message — the empty final that follows is then a no-op.
      events.push(
        ...this.finalize(
          now,
          "error",
          this.safeSanitizeText(text) || "The agent reported a failure.",
          null,
          "side_result_error",
        ),
      );
      return;
    }
    this.applyVisible(text, false, false, now, events, null);
  }

  // -- chat (5.19 official path) -------------------------------------------

  /**
   * OBSERVATION-ONLY handling of a CHILD sub-agent frame (admitted by `spawnedBy` in feed()).
   * Emits a STRUCTURAL `agent.activity` signal — the child session key, a STATUS
   * (running/done/error/aborted), a lifecycle phase, the child's FINAL result text, and (on
   * failure) the error message — and NOTHING ELSE: never a `message.*` (so the parent reply is
   * untouched), and it never reads/mutates `this.ownRunIds`/`this.currentRunId` (the child owns
   * its runId). Status mapping is the SHARED classifier (sub-agent-frames.ts), so this live
   * per-turn signal and the persisted store status can never diverge. Intermediate child
   * streams (assistant deltas + plugin provenance, which carries the child's RETRIEVED content —
   * SOC2) are deliberately NOT surfaced for the MVP.
   */
  private handleSubAgent(
    eventType: string,
    payload: JsonObject,
    data: JsonObject,
  ): BridgeEvent[] {
    // FULLY ISOLATED from the parent's state machine: never touches this.ownRunIds/currentRunId
    // NOR the parent's recv silence timer. `spawnedBy` is CHAT-level (not run-level), so a
    // sub-agent from a PRIOR turn can still emit during a later turn; re-arming the parent recv
    // on it would push the WRONG turn's timeout (codex P2). The turn-correlated keep-alive
    // (admit only the CURRENT turn's children, learned from the `sessions_spawn` tool result's
    // childSessionKey) is consumer-half work; until then a long sub-agent under a silent parent
    // is covered by the stuck-stream watchdog. KNOWN MVP limitation.
    const childSessionKey = isString(payload.sessionKey) ? payload.sessionKey : "";
    if (!childSessionKey) return [];
    // The child's TERMINAL chat frame is the PRIMARY discriminator: final=done (the answer),
    // error=failed/timed-out (+ a top-level `errorMessage`), aborted=stopped. Reuse the parent's
    // `textFromMessage` + `safeSanitizeText` (a child final/error can carry `MEDIA:` lines /
    // server paths the normalizer strips from every other emitted text — SOC2). A non-terminal
    // chat frame (delta) is intentionally not surfaced (the child is already running).
    if (eventType === "chat") {
      const term = childChatTerminalStatus(payload.state);
      if (term === null) return [];
      const event: BridgeEvent = {
        type: EVENT_AGENT_ACTIVITY,
        childSessionKey,
        status: term,
        done: true,
      };
      if (term === "done") {
        event.text = this.safeSanitizeText(textFromMessage(payload.message));
      } else {
        // error/aborted: capture the failure reason (top-level errorMessage when present,
        // else the "Error: <msg>" message text). Never gate on the string (mode-dependent).
        const reason = isString(payload.errorMessage)
          ? payload.errorMessage
          : textFromMessage(payload.message);
        event.errorMessage = this.safeSanitizeText(reason);
      }
      return [event];
    }
    // A real lifecycle phase only — gate on the lifecycle STREAM, because tool/item child
    // frames ALSO carry a `data.phase` (start/result/completed) that would otherwise surface
    // as a bogus lifecycle signal (codex P3). Maps end=done / error=failed / else=running.
    if (
      eventType === "agent" &&
      isString(payload.stream) &&
      payload.stream.endsWith("lifecycle") &&
      isString(data.phase)
    ) {
      const ls = childLifecycleStatus(data.phase);
      if (ls === null) return [];
      const event: BridgeEvent = {
        type: EVENT_AGENT_ACTIVITY,
        childSessionKey,
        status: ls,
        phase: data.phase,
      };
      if (ls !== "running") event.done = true;
      if (ls === "error") {
        event.errorMessage = this.safeSanitizeText(isString(data.error) ? data.error : "");
      }
      return [event];
    }
    return [];
  }

  private handleChat(payload: JsonObject, _data: JsonObject, now: number, events: BridgeEvent[]): void {
    const state = payload.state;
    const isFinal = state === "final";
    // The hand-off signal ALSO rides the terminal itself since 2026.9.1
    // (`ChatFinalEvent.yielded`, protocol/openclaw/2026.9.1/logs-chat.ts). Reading it
    // only off the lifecycle event meant that losing that one frame turned a legitimate
    // hand-off into an EMPTY response — and the empty-response guard retries, which can
    // repeat a sub-agent's work and its external effects (codex). Two carriers, one
    // meaning: whichever arrives is believed.
    if (isFinal && payload.yielded === true) this.sawYielded = true;
    const message = payload.message;
    const deltaText = payload.deltaText;
    if (Normalizer.chatFrameRepeats(payload, this)) {
      return; // exact re-broadcast: passthrough only, no normalized dup
    }

    // Inline widgets ride `message.content` of every delta and of the terminal
    // (chat-display-projection.canvas.ts). Emitted BEFORE any terminal handling below
    // so a widget carried only by the final is stored before the turn closes.
    if (
      state === "delta" ||
      state === "final" ||
      state === "error" ||
      state === "aborted"
    ) {
      this.collectCanvasParts(message, events);
    }

    // PROVIDER BACK-OFF (2026.9.4 `ChatStatusEvent.retry`). The run loop
    // re-enters the attempt (upstream run-loop.ts `while (true)`), and each
    // attempt's terminal re-emits lifecycle `finishing` — which this normalizer
    // turns into `post_processing`. So a rate-limited turn repeated
    // "post-processing" while the gateway's own UI showed "Retrying... 2/10":
    // a terminal-ish label for a turn that has not even reached the model.
    //
    // WHICH back-offs carry `retry` depends on the gateway. Up to 2026.9.36 the schema
    // declares `reason: "rate_limit"` alone and server-chat.ts gates on it, so any other
    // back-off arrives as a bare `starting_model`. From 2026.10.33 it is a union of five
    // (packages/gateway-protocol/src/schema/logs-chat.ts:432-438; projection
    // src/gateway/server-chat.ts:1288-1305), with an optional `retryAt`. Four of them are
    // a provider being waited on; `output_limit` is the run continuing a reply cut at its
    // output limit, and says nothing here — as on the `run_status` stream (handleRunStatus).
    //
    // Best-effort by construction: the frame is sent with `dropIfSlow`, so an
    // attempt CAN be missed under backpressure. The label must therefore never
    // be treated as a count of what happened — only as what is happening now.
    if (state === "status") {
      const retry = payload.retry;
      if (isObject(retry)) {
        // The contract is INTEGERS in 1..10 (logs-chat.ts ChatStatusEventSchema), and
        // `typeof === "number"` admitted -1, 0 and 2.5 straight to the label (raised in
        // review). A counter that reads "2.5/1" is worse than no counter: it makes the
        // reader doubt the turn rather than the frame.
        const backoff = readTurnRetry(retry);
        // The DISCRIMINANT is part of the contract: on this carrier the reason is
        // required and closed. Accepting any object with two plausible counters let a
        // divergent frame say "the provider is being waited on" when it never claimed
        // that (raised in review). `output_limit` is refused by the same test: it is not
        // one of the reasons `readTurnRetry` keeps.
        if (backoff !== undefined && backoff.reason !== undefined) {
          // A BACK-OFF IS NOT SILENCE. The gateway may emit `finishing` before the
          // retry status, and this branch published the label and returned without
          // touching the 60 s promise — so a back-off longer than a minute closed the
          // turn as a SUCCESS while the provider was still retrying. Cancelled
          // WITHOUT the helper: the label belongs to the back-off, and a bare
          // `generating` would wipe the very counter this branch just published.
          this.cancelFinishingGrace();
          events.push({ type: EVENT_TURN_PHASE, phase: "retrying", retry: backoff });
          this.inRetryingPhase = true;
          return;
        }
        // The frame CLAIMS a back-off but does not satisfy the contract. That is a
        // divergent frame, not a resume: falling through to the clear made
        // `valid retry -> malformed retry` read as "the run resumed" (raised in
        // review). Ignore it and leave the label where it was.
        return;
      }
      // A BARE status is NOT proof of resume, and treating it as one was wrong.
      // Up to 2026.9.36 upstream projects the retries whose reason is `overloaded`,
      // `server_error` or `timeout` as `starting_model` with NO `retry` field
      // (server-chat.ts), and a retry of the Codex harness carries none on any version — so
      // a bare status can equally mean "still backing off, for another cause". Clearing
      // on it told the reader the wait was over while the provider was still refusing
      // (raised in review). The back-off ends on a real resume signal instead.
      // Every other status frame stays deliberately eventless: the startup
      // phases describe work Atrium does not render, and inventing a label for
      // them would replace the turn's real activity with gateway bookkeeping.
      return;
    }

    // TERMINAL error/abort on the MAIN chat stream (ChatErrorEventSchema /
    // ChatAbortedEventSchema). Previously unhandled: the turn hung until the
    // 180s recv timeout and the failure class was lost. `errorKind`
    // (refusal|timeout|rate_limit|context_length|unknown) classifies it —
    // `context_length` = a HARD un-recovered overflow (distinct from the
    // silently-handled compaction this normalizer detects via session-id
    // rotation). The message text here is an error description, never the
    // reply — do NOT let it fall through to applyVisible.
    if (state === "error" || state === "aborted") {
      if (state === "aborted") {
        // HEURISTIC path only: an abort while the abandoned-derived compaction
        // is pending is the gateway abandoning the run to compact (it resumes
        // after the replay) — terminalizing it here froze real turns as
        // "Interrompu" (live report 2026-07-04). Let the widened compaction
        // grace keep the turn open instead. Its stopReason belongs to the
        // ABANDONED attempt — never captured (codex P2: it would pollute the
        // successful replay's trace).
        // EXPLICIT path: that rationale does NOT transfer. Upstream (v2026.7.1)
        // never aborts a run to compact mid-turn — overflow PAUSES the run (no
        // abort), threshold runs between requests, and manual aborts BEFORE
        // any compaction event is emitted. A chat:aborted while an explicit
        // compaction is active OR its overflow replay is still pending content
        // is therefore a REAL abort (user Stop / operator / timeout):
        // swallowing it would hold the turn on "compacting" until the 900s
        // compaction_timeout backstop. Terminalize it normally.
        if (this.compactionPending && this.explicitCompaction === "none") {
          return;
        }
      }
      if (isString(payload.stopReason)) {
        this.diagStopReason = bucketStopReason(payload.stopReason);
      }
      if (state === "aborted" && payload.stopReason === PROVIDER_ACCESS_REMOVED_STOP_REASON) {
        // The ONE stopReason that is not a Stop: an operator logged the provider out on the
        // gateway (`models.auth.logout` of a whole provider), which aborts every run using it
        // with `stopReason: "auth-revoked"` (src/gateway/server-methods/models-auth-status.ts:
        // 528-539 → abortChatRunsForProvider). Upstream's own UI rewrites exactly this frame
        // to "provider access removed" (ui/src/pages/chat/chat-gateway.ts:150-153). Shown as
        // "Interrompu" it read as if the reader had pressed Stop. A labelled error instead,
        // never retried: the provider stays logged out until an operator reconnects it.
        // The abort carries the buffered answer (the logout cancels the pending flush).
        this.applyTerminalMessage(message, null, now, events);
        events.push(
          ...this.finalize(
            now,
            "error",
            PROVIDER_ACCESS_REMOVED_CODE,
            PROVIDER_ACCESS_REMOVED_CODE,
            "gateway_abort",
          ),
        );
        return;
      }
      if (state === "aborted") {
        // A chat:aborted terminalizes as aborted ("Interrompu"). We do NOT try to
        // reclassify it by stopReason: the field is optional in the protocol
        // schema, and the user Stop (chat.abort RPC) is a chat:aborted on the
        // SAME socket (verified live) — keying "Interrompu" off a stopReason
        // value would risk showing a real Stop as a connection error (codex P2).
        // The DISTINCT gateway-side infrastructure end — a socket DROP mid-turn
        // (e.g. a large-session self-compact recreating the session) — is caught
        // unambiguously by the session close path (connection_lost), which never
        // fires for a user Stop (that keeps the socket open).
        this.applyTerminalMessage(message, null, now, events);
        events.push(...this.finalize(now, "aborted", null, null, "gateway_abort"));
        return;
      }
      const reason = isString(payload.errorMessage)
        ? payload.errorMessage
        : textFromMessage(message);
      if (isString(payload.errorMessage)) {
        this.applyTerminalMessage(message, payload.errorMessage, now, events);
      }
      // A chat:error arriving AFTER the run finished generating is a
      // POST-reply failure (observed live 2026-07-04: 78 tool calls, full
      // answer streamed, run ended, then the gateway's post-turn compaction
      // timed out and emitted a context overflow on the same run). The Control
      // UI shows the answer + a separate warning banner; painting the
      // DELIVERED answer as a failed turn misled the user. Discriminator
      // (codex P1, structural not temporal): real visible content AND the
      // lifecycle-end grace is armed — the run's generation had ENDED and we
      // were only waiting for a possible follow-on. A mid-generation or
      // mid-tool failure (no lifecycle end yet) keeps the honest error card —
      // a truncated reply is never silently marked complete. The error CLASS
      // still reaches the diagnostic trace via diagnosticErrorKind (a
      // trace-only channel — never the message's errorCode, which would paint
      // an error card on a successful reply).
      if (
        this.hasRealContent() &&
        this.lifecycleEnded
      ) {
        const diagKind =
          classifyStructuredFailure({
            errorKind: payload.errorKind,
            errorDetail: payload.errorDetail,
          }) ??
          // The SHARED classifier (W2 / G-11) — the same one the sub-agent
          // path now uses. `provider_internal` is deliberately possible here
          // too: this is a DIAGNOSTIC field on a turn already closing
          // `complete`, so it cannot trigger a retry.
          classifyFailureText(reason ?? null);
        console.log(
          "[normalizer] chat:error AFTER the run ended — finalizing complete (post-reply gateway failure, see gateway_pressure trace)",
        );
        const evs = this.finalize(now, "complete", null, null, "gateway_terminal");
        for (const e of evs) {
          if (e.type === "message.final") {
            (e as { diagnosticErrorKind?: string | null }).diagnosticErrorKind =
              diagKind;
          }
        }
        events.push(...evs);
        return;
      }
      // STRUCTURED FIRST: the gateway's `errorKind` (allowlisted against the schema enum,
      // never a raw network string as errorCode) and the provider observation it ships
      // beside it, `errorDetail` (logs-chat.ts ChatErrorDetailSchema, projected from the
      // lifecycle `errorObservation` by server-chat.ts:1219-1245). The prose is read only
      // when neither names a class — inside finalize, as before.
      const kind = this.projectedFailureClass(
        classifyStructuredFailure({
          errorKind: payload.errorKind,
          errorDetail: payload.errorDetail,
        }),
        payload.errorKind,
      );
      const errorText = this.safeSanitizeText(reason) || "gateway error";
      events.push(...this.finalize(now, "error", errorText, kind, "gateway_error"));
      return;
    }

    if (isFinal && isString(payload.stopReason)) {
      this.diagStopReason = bucketStopReason(payload.stopReason);
    }
    const snapshotText = textFromMessage(message);
    this.collectShortcodeWidgets(snapshotText, events);
    if (this.liveTextIsTail()) {
      const from = events.length;
      this.applyTailChat(payload, message, deltaText, isFinal, now, events);
      // The repère of this frame (row-ledger.ts): the rows recorded before a `replace`.
      const mark = this.rowsMark();
      if (mark !== undefined) {
        for (const e of events.slice(from)) {
          if (e.type === EVENT_MESSAGE_SNAPSHOT && e.replace === true) e.rows = mark;
        }
      }
      return;
    }
    // `replace` on a delta: the gateway REWROTE the live text instead of extending it
    // (src/gateway/server-chat-state.ts `takeBufferDelta`; every command snapshot,
    // src/gateway/server-methods/chat-broadcast.ts `broadcastChatFrame`), and such a
    // frame always carries `message` — the wire never strips it from a replacement
    // (src/gateway/server-chat-live-text.ts `chatWireProjection`, `snapshot`). The
    // Control UI shows a delta's `message` whatever its length (ui/src/pages/chat/
    // chat-gateway.ts, `state.chatStream = next`), so the shrink is declared: on the
    // gateway's own mark, or when the frame is PROVEN to follow the one that wrote the
    // bubble (`chatRewriteInOrder`). Never for an adopted run: what it would shorten may
    // be another run's delivered text.
    const rewrite = payload.replace === true;
    const mayShrink =
      !isFinal &&
      !this.frameRunAdopted &&
      this.chatFrameIsFresh() &&
      (rewrite || (snapshotText.length < this.text.length && this.chatRewriteInOrder()));
    if (snapshotText) {
      // BEHIND, not different: an unmarked text the bubble already starts with is an
      // older view of it (a late copy, a re-read that lost the race). Nothing to write —
      // sent, it would be a shrink Convex refuses. (The gateway marks a real cut back to
      // a prefix `replace`: `takeBufferDelta`, `text.startsWith(previous)`.)
      if (
        !isFinal &&
        !mayShrink &&
        this.segmentPrefix === null &&
        snapshotText.length < this.text.length &&
        this.text.startsWith(snapshotText)
      ) {
        return;
      }
      this.applyVisible(
        snapshotText,
        true,
        isFinal,
        now,
        events,
        isFinal ? "chat_final" : rewrite ? "chat_delta_replace" : "chat_delta",
        mayShrink,
      );
      return;
    }
    // THE STREAM EMPTIED: a rewrite to the empty text (a silent reply recognised late, an
    // errored message withdrawn — `flushBufferedChatDeltaIfNeeded`, `emitChatDelta` with
    // an emptied buffer). The Control UI clears its stream; the text held here is emptied
    // too, and the bubble is told by what replaces its text (`unshownEmptying`).
    if (
      rewrite &&
      mayShrink &&
      deltaText === "" &&
      isObject(message) &&
      !this.finalized &&
      this.text !== ""
    ) {
      this.hasSnapshot = false;
      this.noteTextOrigin(true);
      this.unshownEmptying = { text: this.text };
      this.text = "";
      return;
    }
    if (isString(deltaText) && deltaText) {
      // ChatDeltaEventSchema.replace: a non-prefix replacement delta must
      // REPLACE the accumulated text (appending corrupts the reply) — via the
      // snapshot path so the UI resyncs — but WITHOUT flipping the snapshot
      // precedence: a mid-stream refresh is followed by MORE deltas, which a
      // locked hasSnapshot would silently drop (stream stuck to timeout).
      if (payload.replace === true) {
        this.applyVisible(deltaText, true, isFinal, now, events, "chat_delta_replace", true);
        this.hasSnapshot = false; // stay in delta mode; the stream continues
        return;
      }
      this.applyVisible(deltaText, false, isFinal, now, events, null);
      return;
    }
    // No usable text. The run's terminal arrived all the same: a final with no message
    // is the Control UI's recovery case (CU-13) — the reconciler reads the transcript back
    // (100/400/1500/3000 ms) and the run's durable rows make its bubble; the turn waits
    // for nothing here.
    if (isFinal && !this.finalized) {
      this.finalizeSuccess(now, "gateway_final", events);
    }
  }

  /**
   * QUEUE MODE (`liveTextIsTail`): a `delta` or `final` of the run, its text written as the
   * stream gives it — the Control UI's `chatStream` (ui/src/pages/chat/chat-gateway.ts:442-457).
   * Nothing is added to it and nothing is cut from it: the text the gateway retired is in
   * the transcript, and Convex shows the rows before the stream. A `replace` replaces the
   * text whatever it carries, the empty text included ("ignoring it would keep
   * already-saved text visible beside its durable row", ibid.).
   */
  /** The repère of the frame being read (row-ledger.ts), in queue mode only. */
  private rowsMark(): RowsMark | undefined {
    return this.liveTextIsTail() ? (this.rowsMarkSource?.(this.readingFrame) ?? undefined) : undefined;
  }

  private applyTailChat(
    payload: JsonObject,
    message: Json,
    deltaText: Json,
    isFinal: boolean,
    now: number,
    events: BridgeEvent[],
  ): void {
    if (this.finalized) return;
    if (isFinal) {
      // The terminal states the tail itself, so it also covers a replacement this side
      // never received (a frame the gateway dropped for a slow socket, `dropIfSlow`:
      // src/gateway/server-chat.ts:645-648). Without a message, the bubble keeps the
      // stream as last given, as the Control UI materializes it
      // (ui/src/pages/chat/chat-gateway.ts:458-468); a silent reply is the sink's.
      if (isObject(message)) {
        const shown = terminalDisplay(message);
        if (shown.retired) this.terminalRetired = { complete: shown.complete };
        this.text = shown.text;
        this.tailUnknown = false;
      }
      this.finalizeSuccess(now, "gateway_final", events);
      return;
    }
    // A frame older than the text shown is a copy (another socket), never the stream now.
    // The same position is not older: a rewrite is numbered with the seq of the run's last
    // `agent` event (src/gateway/server-chat-transcript-publication.ts:228), and a re-read
    // of `inFlightRun` carries none (openclaw-client.ts `onLiveTextGap`).
    const high = this.chatSeqHigh.get(this.frameRunId);
    if (this.frameRunSeq !== null && high !== undefined && this.frameRunSeq < high) return;
    const rewrite = payload.replace === true;
    // Never for an adopted run: what it would shorten may be another run's text.
    const replaces = !this.frameRunAdopted && (rewrite || this.tailUnknown);
    if (isObject(message)) {
      const text = textFromMessage(message);
      if (text === "") {
        if (!replaces) return;
        this.tailUnknown = false;
        // Withdrawn BECAUSE recorded: the repère names a recorded text row of the turn (a
        // late `NO_REPLY` retraction names none, and stays what it was).
        if (rewrite && this.text.trim() !== "" && (this.rowsMark()?.needed.length ?? 0) > 0) this.recordedContent = true;
        this.text = "";
        this.hasSnapshot = false;
        this.noteTextOrigin(true);
        events.push({
          type: EVENT_MESSAGE_SNAPSHOT,
          text: "",
          replace: true,
          snapshotSource: "chat_delta_replace" satisfies SnapshotSource,
        });
        return;
      }
      // BEHIND, as in cumulative mode: an unmarked text the bubble already starts with is
      // an older view of it.
      if (!replaces && text.length < this.text.length && this.text.startsWith(text)) return;
      const shrinks =
        replaces ||
        (!this.frameRunAdopted && text.length < this.text.length && this.chatRewriteInOrder());
      this.tailUnknown = false;
      this.applyVisible(text, true, false, now, events, rewrite ? "chat_delta_replace" : "chat_delta", shrinks, true);
      return;
    }
    if (isString(deltaText) && deltaText) {
      if (rewrite) {
        this.tailUnknown = false;
        this.applyVisible(deltaText, true, false, now, events, "chat_delta_replace", true, true);
        this.hasSnapshot = false;
        return;
      }
      this.applyVisible(deltaText, false, false, now, events, null);
    }
  }

  // -- agent (5.7 legacy + tool/lifecycle streams) --------------------------

  /** End the provider back-off on ANY sign the run resumed.
   *
   *  It used to fire on a bare `status` or on visible text only, and both can be
   *  absent: upstream treats `assistant`, `tool` and `item` as three equivalent
   *  resume signals, and the next attempt does NOT necessarily re-emit the startup
   *  statuses — `startupStagesEmitted` survives the retry `continue` upstream. A run
   *  that resumed by calling a tool therefore kept showing "retrying 2/10" (raised in
   *  review). Idempotent: the flag is consumed, so only the FIRST signal speaks. */
  /**
   * PHASE 6 — the turn the gateway interrupted on STATE CONTENTION (`errorKind:
   * "state_contention"`, 2026.9.7+) is, on a projected conversation, a status the reader
   * checks — not a failure to resend. Upstream's own words: "Execution may have occurred;
   * check the recorded outcome before resending" (src/sessions/session-run-error-presentation.ts:3-7
   * at v2026.9.8); the Control UI shows it in a warning tone with "Check status"
   * (ui/src/pages/chat/chat-view-notices.ts:203-218). On `on`, the read that follows every
   * terminal re-reads the transcript and the bubble shows what was recorded, so the class
   * says so (`gateway_state_contention`). Off/shadow keep 0.97.0's `gateway_storage_busy`.
   */
  private projectedFailureClass(kind: string | null, rawErrorKind: unknown): string | null {
    return rawErrorKind === "state_contention" ? "gateway_state_contention" : kind;
  }

  // --- THE ACCEPTANCE OF A RUN'S CHAT FRAME -------------------------------------------
  //
  // Two questions, asked the same way while the turn is open (`handleChat`) and after it
  // closed early (`settledCompletion`), against the same per-run state: was this frame
  // already read (`chatFrameRepeats`), and is it newer than every chat text applied for
  // its run (`chatSeqFresh`). A frame the open turn would have dropped as a repeat, or
  // denied the right to rewrite as stale, never completes a settled bubble.

  /**
   * Was this `chat` frame already read? Noted when not.
   *
   * The key includes the message-content fingerprint: an exact re-broadcast (same
   * runId/seq/state/deltaText/content) is a repeat, but a same-runId/seq final with
   * DIFFERENT content (private-ack -> visible) is NOT, so the real answer is never
   * swallowed.
   *
   * A key is REMEMBERED only when the frame carries a reliable identifier. Without `seq`
   * (documented for targeted broadcasts) the key is content alone, so a legitimately
   * repeated delta — "ha", "!", "ha" — would have its second occurrence deleted as a
   * re-broadcast (codex P1). Those frames keep the ADJACENT-only rule the scalar slot
   * always had; only seq-bearing frames get the memory that closes the A,B,A replay.
   */
  private static chatFrameRepeats(payload: JsonObject, memory: ChatDedupMemory): boolean {
    const deltaText = payload.deltaText;
    const dedupKey = JSON.stringify([
      "chat",
      payload.runId ?? null,
      payload.seq ?? null,
      payload.state ?? null,
      isString(deltaText) ? deltaText : null,
      contentFingerprint(payload.message),
    ]);
    if (typeof payload.seq === "number") {
      const seen = memory.seenDedupKeys.has(dedupKey);
      // Refreshed on a HIT too: a key that keeps being replayed is the most recently
      // seen, and letting it age out would re-admit it as new text.
      Normalizer.touch(memory.seenDedupKeys, dedupKey, Normalizer.MAX_DEDUP_KEYS);
      memory.lastDedupKey = dedupKey;
      return seen;
    }
    if (dedupKey === memory.lastDedupKey) return true;
    memory.lastDedupKey = dedupKey;
    return false;
  }

  /**
   * Is a `chat` frame at run position `seq` newer than every `chat` text already applied
   * for its run (`high`, the run's freshness mark)?
   *
   * The payload `seq` is one counter per run for its agent events and its chat frames
   * (`agentRunSeq` in src/gateway/server-chat.ts; `nextChatSeq` in
   * server-methods/chat-broadcast.ts), whatever socket carries the frame — and the same
   * run can reach this normalizer from two sockets (speaker-pool.ts hands a run back to
   * the owner's socket, whose queued copies then follow). A chat frame takes the `seq`
   * of the agent event that produced it, so:
   *  - a DELTA at the mark cannot be told from such a copy: only one strictly above it
   *    is fresh;
   *  - a TERMINAL is the run's last chat frame and shares its `seq` with the one delta
   *    the gateway flushes just before it, in the same synchronous call
   *    (`emitChatTerminal`: `flushBufferedChatDeltaIfNeeded(…, seq, …)` then the terminal
   *    payload with that `seq`); an abort's terminal is one above the run's last event
   *    (src/gateway/chat-abort.ts, `agentRunSeq.get(runId) + 1`). No chat frame of the
   *    run is above its terminal, so a terminal AT the mark is fresh too — and its own
   *    copy is a repeat (`chatFrameRepeats`).
   * The envelope `seq` is per socket and proves nothing here. A frame with no `seq` (the
   * in-flight text re-read after a gap) is never fresh.
   *
   * KNOWN COST: upstream deletes the counter when a run id is reused under a new claim,
   * and the new frames restart below the mark. They are written without the permission —
   * what the guard did before — until the turn ends; nothing in a frame tells a reused
   * id from a late copy. After an early close they complete nothing, for the same reason.
   */
  private static chatSeqFresh(seq: number | null, high: number | undefined, terminal: boolean): boolean {
    if (seq === null) return false;
    if (high === undefined) return true;
    return terminal ? seq >= high : seq > high;
  }

  /** `chatSeqFresh` for the frame being read, a delta of the open turn. */
  private chatFrameIsFresh(): boolean {
    return Normalizer.chatSeqFresh(this.frameRunSeq, this.chatSeqHigh.get(this.frameRunId), false);
  }

  /**
   * Does this FRESH `chat` delta follow the frame that wrote the bubble?
   *
   * Convex refuses a shorter snapshot because it may be stale or out of order. A `chat`
   * delta is neither when the text it would shorten was written by a frame of the SAME
   * run that is not later in the run. The gateway does not always mark such a rewrite
   * `replace`: the answer that follows a command snapshot is published as the buffer's
   * first delta (`takeBufferDelta`, `previous === undefined ? text`).
   */
  private chatRewriteInOrder(): boolean {
    const origin = this.textOrigin;
    return (
      origin !== null &&
      this.frameRunSeq !== null &&
      origin.runId === this.frameRunId &&
      this.frameRunSeq >= origin.runSeq
    );
  }

  /** Remember which frame wrote the bubble's text (null when it carries no order), and
   *  raise the run's freshness mark on a `chat` write. Called for APPLIED writes only: a
   *  write Convex will refuse moves no reference. */
  private noteTextOrigin(chat: boolean): void {
    const run = this.frameRunId;
    this.textOrigin = this.frameRunSeq === null ? null : { runId: run, runSeq: this.frameRunSeq };
    if (!chat || this.frameRunSeq === null) return;
    if (this.frameRunSeq > (this.chatSeqHigh.get(run) ?? -1)) {
      this.chatSeqHigh.delete(run);
      this.chatSeqHigh.set(run, this.frameRunSeq);
      if (this.chatSeqHigh.size > Normalizer.MAX_HEARTBEAT_RUNS) {
        const oldest = this.chatSeqHigh.keys().next().value;
        if (oldest !== undefined) this.chatSeqHigh.delete(oldest);
      }
    }
  }

  /**
   * The text an `error` or `aborted` terminal carries, as the bubble's text.
   *
   * Upstream puts the run's buffered text on those terminals (`emitChatTerminal` in
   * src/gateway/server-chat.ts; `broadcastChatFrame` for an aborted one), and the Control
   * UI shows it (ui/src/pages/chat/chat-gateway.ts, `visiblePayloadMessage`) unless it
   * only restates the error (`isSessionProjectionErrorMessage`). It is the gateway's
   * whole view of the run, like a final's: it goes through the same snapshot path (a
   * settled segment is stripped), and it may complete an emptied bubble. It carries no
   * shrink permission: a shorter one leaves the text shown as it is.
   */
  private applyTerminalMessage(
    message: Json,
    errorMessage: string | null,
    now: number,
    events: BridgeEvent[],
  ): void {
    const text = this.terminalMessageText(message, errorMessage);
    if (this.liveTextIsTail()) {
      // QUEUE MODE: the tail the terminal states is the bubble's text, the empty one of a
      // run the gateway retired whole included (it covers a replacement never received).
      if (this.finalized || !isObject(message)) return;
      const shown = terminalDisplay(message);
      if (shown.retired) this.terminalRetired = { complete: shown.complete };
      if (shown.retired && shown.complete.trim() !== "") this.recordedContent = true;
      if (text !== "" || shown.retired) {
        this.text = text;
        this.tailUnknown = false;
      }
      return;
    }
    if (text) this.applyVisible(text, true, false, now, events, "chat_final");
  }

  /** The answer text of a terminal's `message` — empty when it only restates the error.
   *  In queue mode, its tail (`terminalDisplay`). */
  private terminalMessageText(message: Json, errorMessage: string | null): string {
    const text = this.liveTextIsTail() ? terminalDisplay(message).text : textFromMessage(message);
    if (!text || errorMessage === null) return text;
    const plain = (t: string): string =>
      t.replace(/^⚠️\s*/u, "").replace(/^Error:\s*/iu, "").replace(/\s+/gu, " ").trim();
    return plain(text) === plain(errorMessage) ? "" : text;
  }

  /**
   * The text a `chat` frame adds to the bubble its run ALREADY settled, or null.
   *
   * A turn can close before its run's `chat` terminal: on the run's definitive
   * `lifecycle` error, on a net, on an end decided outside the stream. The gateway may
   * still send that run's text afterwards. For a lifecycle error it does so in the same
   * synchronous call: the `agent` frame leaves, then `finalizeLifecycleEvent` →
   * `emitChatTerminal` flushes the paced chat buffer (`flushBufferedChatDeltaIfNeeded`)
   * and sends the terminal, which carries the buffered text for `aborted` and, from
   * 2026.9.5, for `error` (src/gateway/server-chat.ts). Before 2026.9.4 that flush always
   * follows the lifecycle frame; from 2026.9.4 it precedes it except for
   * `completionSource: "reply-dispatch"`.
   *
   * Nothing here reopens a turn, and nothing here depends on which turn is open: the
   * window is the RUN's (`settledWindows`), from its early close to its chat terminal —
   * upstream forgets the run's buffer right there (`chatRunState.clearRun`). The frame
   * is judged as it would have been while the turn was open (`chatFrameRepeats`,
   * `chatSeqFresh`, on the state the turn left): a repeat or a stale copy offers nothing
   * and ends nothing. A fresh frame's text is offered as a COMPLETION only when it
   * strictly extends what the bubble holds. Same run only, never an adopted one (its
   * bubble may hold another run's text). A delta counts only after the lifecycle close,
   * where at most that one flush follows; any other early close takes the terminal's
   * text alone. A terminal that does not extend the bubble is left to the caller — a
   * DISTINCT late final is the run manager's (`lateFinalFor`).
   */
  settledCompletion(frame: Json): SettledCompletion | null {
    if (this.settledWindows.size === 0) return null;
    if (!isObject(frame) || frame.event !== "chat" || !isObject(frame.payload)) return null;
    const payload = frame.payload;
    if (payload.sessionKey !== this.sessionKey || !isString(payload.runId)) return null;
    const window = this.settledWindows.get(payload.runId);
    if (window === undefined) return null;
    // A turn that owns the run again reads its frames itself.
    if (!this.finalized && this.ownRunIds.has(window.runId)) {
      this.settledWindows.delete(window.runId);
      return null;
    }
    const state = payload.state;
    const terminal = state === "final" || state === "error" || state === "aborted";
    if (!terminal && !(state === "delta" && window.deltas)) return null;
    if (Normalizer.chatFrameRepeats(payload, window)) return null;
    const seq = Number.isSafeInteger(payload.seq) ? (payload.seq as number) : null;
    // QUEUE MODE: a withdrawal reuses the run's last agent seq (src/gateway/server-chat-
    // transcript-publication.ts:228 at v2026.10.33), so a `replace` at the same position is
    // fresh, as on the open turn's path (`applyTailChat`) — a copy of it is a repeat above
    // (codex 0.106.0 pass 14).
    const inclusive = terminal || (this.liveTextIsTail() && payload.replace === true);
    if (!Normalizer.chatSeqFresh(seq, window.seqHigh, inclusive)) return null;
    window.seqHigh = seq as number;
    let text = "";
    if (terminal) {
      this.settledWindows.delete(window.runId);
      // An error terminal with no `errorMessage` uses `message` for the reason itself.
      if (state !== "error" || isString(payload.errorMessage)) {
        text = this.terminalMessageText(
          payload.message,
          state === "error" ? (payload.errorMessage as string) : null,
        );
      }
    } else {
      text = textFromMessage(payload.message);
    }
    if (this.liveTextIsTail()) {
      // QUEUE MODE (codex 0.106.0 pass 9): the frame states the run's TAIL — a delta its
      // stream as it is now, a terminal its display (empty: the gateway retired it whole).
      // It REPLACES the bubble's own text, with the repère the caller reads off the frame;
      // an extension rule would refuse it, and the last text never recorded was lost.
      if (/^\s*(?:NO_REPLY|HEARTBEAT_OK)\s*$/.test(text)) return null;
      if (terminal) {
        // The terminal ends the window: it always states the queue, with its repère — the
        // rows recorded since show only once a write moves the bubble's mark (codex 0.106.0
        // pass 11). A display that retired part of the run is that queue, the empty one
        // included (the text held back at the close is in a row then); a terminal with no
        // displayable text and nothing retired says nothing of it, and the bubble gets the
        // text held back at its close (pass 10), else keeps its own.
        const retired = isObject(payload.message) && terminalDisplay(payload.message).retired;
        // Nothing stated, nothing known: a resumed bubble's text is not replaced by "" (pass 38).
        if (!retired && text === "" && window.held === null && window.offeredTail === undefined && window.tailUnknown === true) {
          return null;
        }
        const queue = retired || text !== "" ? text : (window.held ?? window.offeredTail ?? window.text);
        window.held = null;
        window.offeredTail = queue;
        return { ...this.completionOf(window, queue), tail: true };
      }
      // The stream as it is now: the text held back at the close is no longer the queue,
      // whether or not this one differs from the last offered (codex 0.106.0 pass 13).
      if (text !== "") window.tailUnknown = undefined;
      if (text === (window.offeredTail ?? window.text)) {
        window.held = null;
        window.offeredTail = text;
        return null;
      }
      window.held = null;
      window.offeredTail = text;
      return { ...this.completionOf(window, text), tail: true };
    }
    text = stripLeadingSegments(text, window.segmentPrefix).text;
    const held = window.held;
    if (
      text.length > window.text.length &&
      text.startsWith(window.text) &&
      // Never short of the text held back, never the silence sentinel.
      (held === null || (text.length >= held.length && text.startsWith(held))) &&
      !/^\s*(?:NO_REPLY|HEARTBEAT_OK)\s*$/.test(text)
    ) {
      window.held = null;
      return this.completionOf(window, text);
    }
    // The terminal brought nothing more: the bubble still owes the text held back.
    if (!terminal || held === null) return null;
    window.held = null;
    return this.completionOf(window, held);
  }

  /**
   * The texts settled bubbles were closed WITHOUT, once a frame shows the gateway has
   * moved on: any frame but one of the settled run (its flush and its terminal leave in
   * the same synchronous call as the lifecycle frame, so nothing else comes between).
   * Handed over ONCE: whoever takes the completion keeps it until it is written.
   */
  settledRemainders(frame: Json): SettledCompletion[] {
    if (this.settledWindows.size === 0) return [];
    const p = isObject(frame) && isObject(frame.payload) ? frame.payload : null;
    const runFrame = isObject(frame) && (frame.event === "chat" || frame.event === "agent");
    const out: SettledCompletion[] = [];
    for (const window of this.settledWindows.values()) {
      if (window.held === null) continue;
      if (runFrame && p !== null && p.runId === window.runId) continue;
      const held = window.held;
      window.held = null;
      out.push(this.completionOf(window, held));
    }
    return out;
  }

  /** The window `runId` holds open, as an identity: one early close, one bubble. A later
   *  early close of the same run id is another window. */
  settledWindowOf(runId: string): object | undefined {
    return this.settledWindows.get(runId);
  }

  /** Convex took a completion: only an ACCEPTED text moves what the bubble is known to
   *  hold, so what a failed or refused write did not land can still be offered. */
  noteCompletionWritten(offer: SettledCompletion): void {
    // A queue-mode completion replaces the text (`tail`): what the bubble holds now.
    if (offer.tail === true || offer.raw.length > offer.window.text.length) offer.window.text = offer.raw;
  }

  private completionOf(window: SettledWindow, raw: string): SettledCompletion {
    return {
      runId: window.runId,
      text: this.safeSanitizeText(raw).trimEnd(),
      raw,
      earlier: window.earlier,
      window,
    };
  }

  /**
   * `stream:"run_status"` — only its `retrying` phase is read.
   *
   * The gateway projects a provider retry onto `chat` as a status frame and, up to
   * 2026.9.36, names it a retry there ONLY when its reason is `rate_limit` (server-chat.ts);
   * an overloaded provider, a server error, a timeout arrive there as a bare
   * `starting_model` — as does every retry of the Codex harness, on any version. The agent
   * stream says all of them:
   * `{phase:"retrying", attempt?, maxAttempts?, reason?, message}` (the embedded
   * runner's `onRetry`, attempt-recovery.ts; the Codex harness's `handleRetry`, which
   * carries `message` alone). It is not droppable, unlike the `chat` projection.
   *
   * Published as the same back-off phase the `chat` path publishes, closed by the same
   * resume signals — and with the SAME facts (`readTurnRetry`): both carriers describe one
   * back-off, and two readings of it would make the label alternate between them. `reason`
   * is on this stream at 2026.9.36 already; `retryAt` from 2026.10.33
   * (attempt-recovery.ts:463-480). The counter rides only when it satisfies the label's contract;
   * `message` is the gateway's sentence and never leaves this method. `output_limit` is
   * the run continuing a reply cut at its output limit — not a provider being waited on
   * — and says nothing here. The startup phases of this stream are not read.
   */
  private handleRunStatus(data: JsonObject, events: BridgeEvent[]): void {
    if (this.finalized || data.phase !== "retrying") return;
    if (data.reason === "output_limit") return;
    const backoff = readTurnRetry(data);
    events.push({
      type: EVENT_TURN_PHASE,
      phase: "retrying",
      ...(backoff !== undefined ? { retry: backoff } : {}),
    });
    this.inRetryingPhase = true;
  }

  private clearRetryingPhase(events: BridgeEvent[]): void {
    if (!this.inRetryingPhase) return;
    this.inRetryingPhase = false;
    // `onlyIfRetrying` matters: this flag means "a back-off was seen", not "the last
    // published phase is still the back-off". Something else can legitimately have
    // published `awaiting_approval` in between, and the bare `generating` clear —
    // shared with Hermes' resume signal — wipes whatever phase is stored. So the
    // clear names what it is allowed to remove (raised in review).
    events.push({ type: EVENT_TURN_PHASE, phase: "generating", onlyIfRetrying: true });
  }

  private handleAgent(payload: JsonObject, data: JsonObject, now: number, events: BridgeEvent[]): void {
    // Defensive usage sniff: live gateways flatten session metadata onto agent
    // events (dev 2026-07-04: inputTokens/outputTokens/totalTokens/
    // estimatedCostUsd x248). Latest-wins per turn; absent fields stay null —
    // a gateway that never stamps them (local bench) costs nothing here.
    const num = (v: unknown): number | null =>
      typeof v === "number" && Number.isFinite(v) ? v : null;
    if (
      num(payload.totalTokens) !== null ||
      num(payload.estimatedCostUsd) !== null
    ) {
      this.diagUsage = {
        totalTokens: num(payload.totalTokens),
        inputTokens: num(payload.inputTokens),
        outputTokens: num(payload.outputTokens),
        estimatedCostUsd: num(payload.estimatedCostUsd),
      };
    }
    // The run's output tokens (trace-only, latest wins: the value is cumulative).
    if (
      payload.stream === "usage" &&
      Number.isSafeInteger(data.outputTokens) &&
      (data.outputTokens as number) >= 0
    ) {
      this.diagOutputTokens = data.outputTokens as number;
    }
    const stream = payload.stream;
    // Codex NATIVE media generation (e.g. an `imageGeneration` item, stream
    // "codex_app_server.item") is a lifecycle marker with NO path/url/bytes — there
    // is no handle for the bridge to fetch. Flag it (keyed on data.type, robust to
    // the stream label) so finalize can surface a diagnostic when the turn delivers
    // no media (the agent omitted the MEDIA:/mediaUrls delivery directive).
    if (data.type === "imageGeneration" && data.phase === "completed") {
      this.sawMediaGeneration = true;
      return;
    }
    if (stream === "assistant") {
      // ANY assistant frame is a resume upstream, including the ones that never reach
      // `applyVisible`: commentary returns early, and a media-only or empty-activity
      // frame carries no text at all. The clear lived in `applyVisible` alone, so a
      // run that came back speaking anything but final text kept the back-off label
      // (raised in review).
      this.clearRetryingPhase(events);
      // PHASE (G-17). The gateway tags every assistant-stream payload
      // `commentary` | `final_answer` (`AssistantPhaseSchema`), and it emits the
      // model's PREAMBLE as `{text: <commentary>, replace: true,
      // phase: "commentary"}` — verified in the deployed 2026.7.1 build
      // (`buildAssistantStreamData` / `emitAssistantStreamDataSafely`).
      // We read neither field, so a preamble became the reply text AND locked
      // `hasSnapshot`, after which every delta of the REAL answer was dropped in
      // silence. A commentary is progress, never the answer: it is already
      // surfaced as a `stream:"item"` preamble, so it leaves the reply buffer
      // untouched here.
      const phase = isString(data.phase) ? data.phase : null;
      if (phase === "commentary") {
        this.commentaryFrames++;
        if (this.commentaryFrames === 1) {
          console.log(
            `[normalizer] assistant commentary kept OUT of the reply buffer (session=${this.sessionKey})`,
          );
        }
        return;
      }
      // NOT THE BUBBLE'S TEXT. The answer's live text is read from the `chat` stream
      // alone, as the gateway's own UI reads it (it declares `chat-only-assistant-text`,
      // ui/src/api/gateway-connect-plan.ts, and is not even sent this one). This stream
      // carries the RAW text, per item; the `chat` one carries the run's text, joined
      // and projected for display by the gateway — directive tags and the internal
      // runtime context removed (src/gateway/live-chat-projector.ts
      // `normalizeLiveAssistantBufferedText`). Written as a bubble, this text printed
      // what that projection exists to keep out, and raced the other stream for the
      // same message. It stays what the Control UI makes of it: a sign of activity.
      return;
    }
    if (stream === "approval") {
      // G-21. The gateway asks a HUMAN to approve a command; Atrium has no
      // surface to answer, so the turn used to sit silent until the 240 s recv
      // timeout and settle as an unexplained empty response. Say what it is
      // waiting for, suspend the silence clock, and BOUND the wait.
      // Kept beside the lifecycle phases a run that waits IN PLACE uses
      // (handleLifecycle). This stream is written when the exec tool COMPLETES
      // (embedded-agent-subscribe.handlers.tools.completion.ts `handleToolExecutionEnd`,
      // every supported version): `requested` when the exec returned instead of
      // waiting, `resolved` when its result is an approval refusal — which is also how
      // an in-place wait that ends refused finishes, so a `resolved` here commonly
      // FOLLOWS the run's own `approval-resolved` and then finds nothing left to release.
      const phase = data.phase;
      if (phase === "requested") {
        // `status:"unavailable"`: the exec returned because NOBODY can be asked (it
        // carries no `approvalId`). No request is waiting on a person — holding the turn
        // for it stopped the silence clock and counted a request nothing would answer.
        if (data.status === "unavailable") return;
        // `toolCallId` first: it is the one id the resolution is guaranteed to carry.
        const aliases = [data.toolCallId, data.approvalId].filter(isString);
        this.holdForApproval(aliases, now, events, this.frameGeneration(aliases));
      } else if (phase === "resolved") {
        // Explicitly released by the gateway (approved, denied or failed) — the
        // run resumes its normal cadence. `generating` CLEARS the stored phase.
        // THIS request, not every request. A second command can be waiting on its
        // own authorisation, and releasing it here would re-arm the finishing promise
        // and close the turn while a human still had a decision to make.
        const aliases = [data.toolCallId, data.approvalId].filter(isString);
        // A `resolved` that NAMES a request this turn does not hold releases nothing
        // and says nothing: after an in-place wait the run's `approval-resolved` got
        // there first, and publishing a phase for it would wipe whatever label stands.
        // (One naming nothing still pairs with an unnamed request, by count.)
        if (aliases.length > 0 && !aliases.some((alias) => this.approvalAliases.has(alias))) {
          return;
        }
        this.releaseApproval(aliases, now, events);
      }
      return;
    }
    if (stream === "plan") {
      // NATIVE work plan (G-22). The gateway emits it on its own stream — we had
      // no branch, so a plan the model maintained was invisible unless it also
      // went through the `update_plan` TOOL. Same PlanPart either way (shared
      // reader), and never a tool call: the turn's tool counters, and the
      // spawn/yield gates that read them, stay untouched.
      const planPart = planPartFromPlanStream(data);
      if (planPart !== null) {
        events.push({ type: EVENT_PLAN, plan: planPart, runId: this.currentRunId });
      }
      return;
    }
    if (stream === "error") {
      // The gateway's report about ITS OWN per-run numbering (see core/events
      // EVENT_GATEWAY_SEQ_REPORT): not a frame lost on the way here, and never a turn
      // failure. Named by the run the FRAME carries — the broadcast is scoped to the
      // session, and a turn may hold more than one run.
      if (data.reason === "seq gap") {
        events.push({
          type: EVENT_GATEWAY_SEQ_REPORT,
          expected: typeof data.expected === "number" ? data.expected : null,
          received: typeof data.received === "number" ? data.received : null,
          runId: this.frameRunId !== "" ? this.frameRunId : null,
        });
      }
      // Any OTHER `stream:"error"` payload stays observe-only too: it is a
      // diagnostic channel, and an unknown shape must not be able to fail a turn.
      return;
    }
    if (stream === "compaction") {
      this.handleCompaction(data, now, events);
      return;
    }
    if (stream === "run_status") {
      this.handleRunStatus(data, events);
      return;
    }
    if (stream === "tool") {
      // Upstream's rule, not "any tool frame": a tool counts as progress only with a
      // call id and a recognised phase (server-chat-progress-snapshot.ts). A frame
      // that is not a resume must not end the back-off — `onlyIfRetrying` protects
      // OTHER phases from this clear, never the back-off itself (raised in review).
      if (isUpstreamToolProgress(data)) this.clearRetryingPhase(events);
      this.handleTool(payload, data, now, events);
      return;
    }
    if (stream === "lifecycle") {
      this.handleLifecycle(payload, data, now, events);
      return;
    }
    if (stream === "item") {
      // Same rule: only a PREAMBLE item is upstream's progress signal.
      if (data.kind === "preamble") {
        this.clearRetryingPhase(events);
        // A preamble is the gateway narrating work it is about to do — this file
        // already treats it as a progress signal, which is why it clears the
        // retrying phase. After a `finishing` it is therefore resumption too, on the
        // same footing as a tool start.
        //
        // NOT the `assistant` stream, deliberately, and the corpus says why: 461
        // assistant frames follow a `finishing` across the captures. That IS the
        // answer being written — the exact case where the grace's premise ("the
        // answer is already written") holds — so cancelling there would fire on
        // nearly every turn and give back the G-20 defect the 60 s bound exists to
        // fix. No capture exercises a preamble after a finishing; this branch is
        // reasoned from the signal's meaning here, not from an observed frame.
        this.noteGatewayResumedWork(events, now);
        // …and the work note it carries, once complete (0.103.0): the agent's commentary
        // between its actions, shown as the Control UI shows it while the run goes on.
        const note = completedPreamble(data, this.sessionKey);
        if (note !== null) {
          events.push({ type: EVENT_REASONING, text: note.text, nature: "commentary", itemKey: note.itemKey, runId: this.currentRunId });
        }
      }
      // 6.5 (bench-verified): the gateway-run message-tool surfaces ONLY as an
      // item frame {itemId, phase, kind:"tool", name:"message", title, status} —
      // no args, no result. The delivered text is the run's own transcript row.
      if (data.kind === "tool" && data.name === "message") {
        // A `start` here is the tool BEGINNING to deliver, not proof it delivered:
        // the same reading every other tool start gets (see handleTool), and the
        // reason it matters is that this branch returns before the generic start
        // handling below. Without it, `finishing -> message start` kept the 60 s
        // promise armed over a tool that was still running.
        if (data.phase === "start") this.noteGatewayResumedWork(events, now);
        return;
      }
      // DELIVERY runs (sub-agent announce / task delivery) carry NO `tool`
      // stream frames — item frames are the only tool telemetry on the wire
      // (measured live, 2026.7.1 bench capture 2026-07-14). Derive the tool
      // card from the item's terminal frame (name + outcome; args/result do
      // not exist on these runs) so the turn's work is user-visible: the
      // deferred announce open then triggers and merges into the anchored
      // bubble instead of the whole tool-only turn being discarded as silent.
      // A DELIVERY RUN'S ONLY TOOL TELEMETRY IS THIS LANE — starts included.
      //
      // The branch below reads `phase === "end"` because that is where the card is
      // written. But a `start` here is still the gateway beginning new work, and it
      // is the ONLY such signal a delivery run emits: the production incident that
      // motivated the finishing-grace repair ran on exactly this lane, and a repair
      // placed only on the `tool` lane could never have caught it.
      if (
        (data.kind === "tool" || data.kind === "command") &&
        isString(data.name) &&
        data.name !== "" &&
        data.phase === "start"
      ) {
        this.noteGatewayResumedWork(events, now);
      }
      // `update` is the third phase of an item (AgentActivityItemSchema: start | update |
      // end): the PROGRESS of a tool still running, `status:"running"`, emitted by
      // upstream's tool progress handler on delivery runs as on any other
      // (src/agents/embedded-agent-subscribe.handlers.tools.progress.ts:115-144 at
      // v2026.9.33). Upstream counts only `start` and `end` as the item's life
      // (`emitTrackedItemEvent`, ...tools.start.ts:223-246) and the Control UI only
      // refreshes the running item with it (ui/src/pages/chat/tool-stream.ts:521-551).
      // Read the same here, deliberately: it writes no card (the card is the `end`'s),
      // closes nothing, and is not resumed work — the tool lane's rule (START only), since
      // the progress of a tool begun before a `finishing` is the tail of the turn.
      // Ordinary runs keep their exact tool-frame pipeline — never both.
      if (
        (data.kind === "tool" || data.kind === "command") &&
        isString(data.name) &&
        data.name !== "" &&
        isDeliveryRunId(this.currentRunId) &&
        data.phase === "end" &&
        this.claimDeliveryItemEnd(data)
      ) {
        const itemStatus = isString(data.status) ? data.status : null;
        // `progress_card` (2026.8.1+) is NOT a tool card here: the gateway
        // already emits the native `plan` stream for every successful call, on
        // delivery runs too (measured 2026-09-02), so the card would only
        // duplicate it — and, worse, make a card-clearing call (plan stream
        // `steps: []`, deliberately invisible) reopen the bubble with a bare
        // tool card (codex P2). `update_plan` (<= 2026.7.x) keeps its card: on
        // that generation the card IS the only visible trace of the plan work.
        // Only a SUCCESSFUL progress_card is represented by a plan: the gateway
        // emits the plan stream under `!isToolError`, so a failed call has this
        // item as its only telemetry — its error card must surface (codex P2).
        if (!(data.name === "progress_card" && itemStatus === "completed")) {
          // THE REASON THE GATEWAY SENT, AND WE DROPPED.
          //
          // On a delivery run the item stream is the ONLY telemetry a tool gets —
          // there is no `tool` frame with its result — and this branch kept the
          // name and the phase and nothing else. So a failed tool showed a card
          // saying `sessions_yield — error` with no reason anywhere, on the one
          // lane where no other frame could supply it.
          //
          // The frame HAS the reason: `data.error`, captured in
          // golden/2026.9.1/spawn-parallel-merge.jsonl on a refused
          // `sessions_yield`. Production, 2026-09-21: an agent's yield was refused
          // twice, it carried on working, and neither the reader nor the diagnosis
          // could see why — the sentence was on the wire the whole time.
          //
          // Shaped like the payload an ordinary run carries (`jsonResult({status,
          // error})`, upstream tool-results.ts) so both lanes produce the SAME
          // thing: the card renders it the same way, and the readers that decide on
          // a tool's structured status (core/private-tool-args.ts,
          // convex/lib/toolOutcome.ts) work on a delivery run too instead of
          // falling back on the phase.
          //
          // SANITIZED TO PARITY, NOT BETTER — said plainly because the file's
          // header claims "never leak server paths to the browser" and that claim is
          // already imperfect here. `safeSanitizeText` returns text VERBATIM unless
          // it names `/home/node/.openclaw/` or a deliverable media root
          // (providers/openclaw/sanitize.ts), so an absolute path under any other
          // root — a real one seen in production: `Local media path is not under an
          // allowed directory: /tmp/…` — survives. The ordinary tool lane is wider
          // still: it persists `data.result` with no sanitization at all. So this
          // reaches the same exposure the other lane already has, and no more.
          // Closing it properly means sanitizing every tool payload, which is a lot
          // of its own and would destroy useful error text if done bluntly.
          const itemError = isString(data.error)
            ? this.safeSanitizeText(data.error)
            : null;
          // THE CALL'S IDENTITY, carried like the tool lane's (Codex review 1 of 0.101.1):
          // without it this card is anonymous, and when the transcript brings the same call
          // under its id the reconciliation cannot fold them — an `exec` too many while the
          // run is still being written. `toolCallId` is in AgentActivityItemSchema
          // (packages/gateway-protocol/src/schema/logs-chat.ts:133 at v2026.9.33);
          // `parentToolCallId` is not (closed schema), so `parentOf` reads it only if a
          // frame ever carries it.
          const itemToolCallId =
            isString(data.toolCallId) && data.toolCallId.trim() !== ""
              ? data.toolCallId.trim().slice(0, 512)
              : undefined;
          events.push({
            type: EVENT_TOOL_STATUS,
            name: data.name,
            phase: itemStatus === "completed" ? "completed" : "error",
            ...(itemToolCallId !== undefined ? { toolCallId: itemToolCallId } : {}),
            ...this.parentOf(data, itemToolCallId),
            ...(itemError !== null && itemError !== ""
              ? { output: { details: { status: "error", error: itemError } } }
              : {}),
            runId: this.currentRunId,
          });
        }
        // update_plan: the plan CONTENT never reaches a delivery run's wire
        // (the item meta only names the plan's first step) — emit the bare
        // "plan moved" signal; the sink counts them and Convex advances the
        // last known plan at turn end.
        // `update_plan` ONLY (<= 2026.7.x). Its successor `progress_card`
        // (2026.8.1+) also accepts markdown-only and clearing calls, which an
        // item frame — no args — cannot tell from a checklist update, so an
        // inferred advance could fake progress; and on 2026.8.x the gateway
        // emits the native `plan` stream on delivery runs too (measured live,
        // bench 2026-09-02: `stream:"plan"` on announce runs), so the real plan
        // reaches the wire through planPartFromPlanStream — inferring here
        // would advance it twice (codex P2).
        if (data.name === "update_plan" && itemStatus === "completed") {
          events.push({
            type: EVENT_PLAN_ADVANCE,
            runId: this.currentRunId,
          });
        }
      }
      return;
    }
    if (isProvenanceStream(stream)) {
      // Provenance contract (atrium docs/PROVENANCE_CONTRACT.md):
      // a context-injecting plugin reports what it fed the LLM on
      // `<pluginId>.provenance` (gateway-scoped stream, emitter identity
      // stamped into data). Valid reports become kind:"provenance" parts on
      // this turn's message; anything off-contract drops HERE — bounded,
      // never able to break a turn.
      const part = parseProvenanceReport(data);
      if (part !== null) {
        events.push({ type: "provenance", part });
      }
    }
  }

  /** Frames of THIS turn may have been lost (the socket closed mid-turn, the pre-ack
   *  buffer refused a frame). Absences read from the stream stop proving anything. */
  noteStreamGap(): void {
    this.streamGap = true;
  }

  get streamGapNoted(): boolean {
    return this.streamGap;
  }

  /**
   * Whether an own frame shows that a run of this turn reached generation, or MAY have.
   *
   * Only the frames upstream sends while a run is still being PREPARED are excluded:
   * `chat` `state:"status"` and `agent` `stream:"run_status"` (measured on every run of
   * a full bench capture: nothing else precedes `lifecycle start`), plus the failure's
   * own terminals — a `chat` error and a `lifecycle` `error`/`end`, which a
   * pre-generation failure emits too. Everything else counts, unknown shapes included:
   * a wrong "yes" only costs an automatic retry, a wrong "no" could repeat work.
   */
  private static provesGeneration(eventType: string, payload: Record<string, unknown>): boolean {
    if (eventType === "chat") {
      return payload.state !== "status" && payload.state !== "error";
    }
    if (eventType !== "agent") return true;
    if (payload.stream === "run_status") return false;
    if (payload.stream === "lifecycle") {
      const phase = isObject(payload.data) ? payload.data.phase : undefined;
      return phase !== "error" && phase !== "end";
    }
    return true;
  }

  /** A writer-claim rebound on this turn struck before any run generated: no frame
   *  proving generation, on a stream with no known loss, no own-looking frame refused
   *  as foreign (it could have been this run's start), and no transcript recovery
   *  standing in for frames. Any doubt keeps the conservative class. */
  private writeReboundBeforeGeneration(): boolean {
    return (
      !this.generationEvidence &&
      !this.streamGap &&
      this.foreignRunRejections.size === 0
    );
  }

  private handleTool(_payload: JsonObject, data: JsonObject, now: number, events: BridgeEvent[]): void {
    const name = data.name;
    const phase = data.phase;
    const toolCallId = isString(data.toolCallId) ? data.toolCallId : undefined;

    if (name === "message") {
      // The message-tool is the VISIBLE-reply mechanism, not a UI tool card:
      // emit on every phase (unchanged) and extract the visible text on start.
      events.push({
        type: EVENT_TOOL_STATUS,
        name,
        phase: phase ?? null,
        runId: this.currentRunId,
        ...this.parentOf(data, toolCallId),
      });
      if (phase === "start") {
        // Same reading as every other tool start (see the `else` branch below): the
        // gateway BEGINNING to send is work, and this branch returns before that
        // one. A no-op on the ordinary order, where the message precedes the
        // `finishing` and there is no promise to cancel.
        this.noteGatewayResumedWork(events, now);
        const { text: visible, unreadable } = this.messageToolText(data.args);
        if (visible) {
          this.hasVisibleToolText = true;
          // Each send is an outbound message of its OWN: the gateway appends one
          // assistant message per send to the transcript (src/gateway/
          // internal-source-reply-persistence.ts `persistInternalSourceReply`). So a
          // send is ADDED to what the bubble shows and never stands in for it — written
          // as a replacement, a send shorter than the text held was a shrink Convex
          // refused, and the send stayed unseen until the turn closed. The run's own
          // text remains the chat stream's to state (`handleChat`).
          const repeated = toolCallId !== undefined && this.messageToolSends.has(toolCallId);
          // QUEUE MODE: the send is shown by its own transcript row (a delivery mirror,
          // which Convex shows at once — it retires nothing from the stream), as the
          // Control UI shows it; the gateway's stream never carries it. Added to the live
          // text too, it showed twice and was stored twice (codex 0.106.0 pass 7).
          if (!repeated && toolCallId !== undefined) this.messageToolSends.add(toolCallId);
          if (!repeated && !this.liveTextIsTail()) {
            const shown = this.text;
            this.applyVisible(
              shown === "" ? visible : `${shown}\n\n${visible}`,
              true,
              false,
              now,
              events,
              "message_tool",
              false,
              true,
            );
          }
        } else if (unreadable) {
          // The reply mechanism ran and we cannot read what it sent. LOUD, once
          // per turn: silence here is exactly how a turn ended blank with no
          // trace of why. Recovery from the transcript is the same path the
          // gateway-run message tool already uses.
          this.msgtoolUnreadableArgs++;
          if (this.msgtoolUnreadableArgs === 1) {
            console.warn(
              `[normalizer] message-tool args UNREADABLE (session=${this.sessionKey}) — the reply text may be lost; falling back to transcript recovery`,
            );
          }
        }
      }
    } else {
      // Real tools (web_search, web_fetch, …): the start(args) and the
      // result(result) share the provider toolCallId, which is Convex's addPart
      // UPSERT key — so emitting the start yields a LIVE "running" card that the
      // completed then patches in place (still one card per tool; the historical
      // coalescing survives as the defensive path when the frame carries no id).
      // The start also anchors the card's textOffset at its true position in
      // the narrative flow (the completed would anchor too late).
      if (phase === "start") {
        // A TOOL START AFTER "FINISHING" IS PROOF THE GATEWAY WENT BACK TO WORK.
        //
        // The same reasoning the compaction branch already states — "a compaction in
        // flight is proof the gateway is not silent" — and it was never applied to
        // ordinary work. `lifecycle_finishing` promises a terminal within 60 s and,
        // on expiry, closes the turn as `final`: a SUCCESS, on the premise written
        // there that "the answer is already written". That premise fails outright
        // when the gateway resumes: production, 2026-09-21 — the agent's
        // `sessions_yield` was REFUSED, so it carried on with forty more `exec` and
        // `sessions_history` calls. A single `exec` longer than the grace looks
        // exactly like silence, the 60 s fired, and Atrium settled the bubble as
        // finished — with no text — while the gateway worked another seventeen
        // minutes and the Control UI showed the run plainly still going.
        //
        // Cleared on the START only, never on a result: a straggler result for a
        // tool that began BEFORE the finishing is the tail of the turn, and dropping
        // the bound for it would give back the very defect the 60 s grace exists to
        // fix (G-20). A start is new work, and unambiguous. The turn then falls back
        // to the ordinary silence budget, which activity refreshes and whose expiry
        // opens recovery instead of declaring success.
        this.noteGatewayResumedWork(events, now);
        if (toolCallId) {
          if (
            !this.capReached(
              "toolArgs",
              this.toolArgs.size,
              Normalizer.MAX_TOOL_ARGS,
            )
          ) {
            this.toolArgs.set(toolCallId, data.args);
          }
          events.push({
            type: EVENT_TOOL_STATUS,
            name: name ?? null,
            phase: "start",
            toolCallId,
            ...this.parentOf(data, toolCallId),
            // Sanitized on EVERY phase, not just the terminal one. The sink writes
            // a card for `start` too, so an acknowledgment carrying a `MEDIA:`
            // directive or an absolute `/home/node/.openclaw/...` path reached the
            // database and the screen on the start frame, to be replaced only when
            // the result landed — and if the turn died first, or the anti-spinner
            // guard re-wrote the open card, the raw value was what stayed.
            input:
              name === "sessions_yield"
                ? (this.sanitizeYieldAcknowledgment(data.args) ?? undefined)
                : (data.args ?? undefined),
            runId: this.currentRunId,
          });
        }
        // No toolCallId: keep the coalesced single-card behavior (no orphan).
      } else if (isToolProgressPhase(phase)) {
        // PROGRESS, not completion. The pre-1.0 code treated EVERY non-start
        // phase as terminal, so a mid-execution `update` closed the card as
        // "completed" AND consumed the buffered args — the real `result` then
        // landed without its input, and the turn's tool count was inflated
        // (which in turn defeated the spawn/yield gates in turn-sink). Proved by
        // execution against this normalizer. Upstream v2026.7.1 emits exactly
        // four phases on `stream:"tool"` (enumerated from every emission site:
        // start ×62, result ×28, update ×3, chunk ×1) and the completion ALSO
        // rides the `item` stream as `phase:"end"`, which we consume separately.
        // Keep the card LIVE and the args buffered; a progress frame is a
        // keep-alive, so refresh the silence budget like any other activity.
        this.armRecv(now);
        if (toolCallId) {
          events.push({
            type: EVENT_TOOL_STATUS,
            name: name ?? null,
            phase: "start", // the card stays in its running state
            toolCallId,
            ...this.parentOf(data, toolCallId),
            // Same rule on a progress frame — it re-emits the buffered args.
            input:
              name === "sessions_yield"
                ? (this.sanitizeYieldAcknowledgment(
                    this.toolArgs.get(toolCallId) ?? data.args,
                  ) ?? undefined)
                : (this.toolArgs.get(toolCallId) ?? data.args ?? undefined),
            runId: this.currentRunId,
          });
        }
      } else if (isToolObservationPhase(phase)) {
        // Nothing is closed, counted or opened, and the buffered args stay for the
        // result. No card is written either: before the `start` there is no call to show
        // (one opened here would be closed "completed" at the terminal for a tool that
        // never ran), after it the card is already running.
        this.armRecv(now);
      } else {
        const input =
          toolCallId && this.toolArgs.has(toolCallId)
            ? this.toolArgs.get(toolCallId)
            : data.args;
        if (toolCallId) this.toolArgs.delete(toolCallId);
        // OpenClaw flags a SUCCESSFUL `sessions_spawn` result with isError:true (the
        // child IS created — its childSessionKey is in the result — yet the tool is
        // marked errored). Treat a spawn whose result carries a childSessionKey as
        // SUCCESS so the card doesn't falsely read "error" (mirrors the observer's
        // extractChildSessionKey: childSessionKey presence is the real success signal).
        const errored =
          data.isError === true && !spawnResultAccepted(name, data.result);
        events.push({
          type: EVENT_TOOL_STATUS,
          name: name ?? null,
          phase: errored ? "error" : "completed",
          ...(toolCallId ? { toolCallId } : {}),
          ...this.parentOf(data, toolCallId),
          // The hand-off's waiting reply becomes visible text downstream, so it is
          // sanitized like text. `sessions_yield` only — see the method's note.
          input:
            name === "sessions_yield"
              ? (this.sanitizeYieldAcknowledgment(input) ?? undefined)
              : (input ?? undefined),
          output: data.result ?? undefined,
          runId: this.currentRunId,
        });
      }
    }

    // An inline widget from the `show_widget` RESULT — also when the tool ran nested in
    // code mode: the frame then carries the inner tool's own name, with a
    // `tool_search_code:…:show_widget:<n>` call id (captured live on 2026.9.6). Only the
    // socket that sent the turn receives these frames; the chat part covers the others.
    if (name === SHOW_WIDGET_TOOL && phase === "result" && data.isError !== true) {
      const verdict = widgetFromShowWidgetResult(data.result);
      if (verdict?.ok) this.noteWidget(verdict.widget, "tool", events);
    }
  }

  // -- explicit gateway compaction stream ({stream:"compaction"}) ------------

  /**
   * EXPLICIT compaction agent events (v2026.7.1
   * embedded-agent-subscribe.handlers.compaction.ts): {phase:"start"} then
   * {phase:"end", willRetry, completed}. The mid-turn OVERFLOW compaction
   * emits NO lifecycle end at all — the run pauses and continues on the SAME
   * runId — so the accumulated text stays valid and is NEVER reset here
   * (unlike the abandoned-replay heuristic, whose restart invalidates it;
   * pinned by the upstream fixture scenario compaction-explicit-stream-signals).
   * `willRetry:true` = the failed LLM request is being replayed inside the
   * same run (the Control UI's "retrying" state): keep the widened silence
   * budget until content resumes (applyVisible clears it — there is no
   * lifecycle start on this path). One persisted marker per turn
   * (compactionSignaled guard, shared with the heuristic and the rotation
   * detector).
   */
  private handleCompaction(data: JsonObject, now: number, events: BridgeEvent[]): void {
    if (this.finalized) {
      // Between-turns (threshold) compaction: nothing to guard on a finished
      // turn — the next turn's preflight rotation detector reports a SUCCESS on
      // its own message. But a FAILURE has no such fallback (the rotation only
      // happens when the compaction worked), and it is exactly the state the
      // next turn inherits: record the verdict, which is chat-scoped and needs
      // no active turn (codex P2).
      // (Between turns the RUN MANAGER routes this — the frame's background run
      // is foreign to the admission policy, so it never reaches us here. Kept
      // for the case where our own run is finalized but its frames still flow.)
      if (compactionFailedForGood(data)) {
        events.push({
          type: EVENT_SESSION_OVERFULL,
          overfull: true,
          observedAt: observedAtMs(now),
        });
      }
      return;
    }
    // A HOOK RELAY IS NOT A COMPACTION EVENT — not for the verdict, and not for the state
    // machine either. Upstream reuses this stream to forward whatever a
    // `before_compaction`/`after_compaction` hook printed, as `{phase:"start"|"end",
    // messages}`. Left to fall through, a plugin's text STARTED a compaction here (widening
    // the silence budget and suspending the finishing grace) or ENDED one (closing that
    // budget and re-arming the grace) — state changes nothing in the gateway had made.
    // Found by grepping for every place a compaction decision is recomposed, after a review
    // showed the verdict itself had two copies.
    if (isCompactionHookRelay(data)) return;
    const phase = data.phase;
    if (phase === "start") {
      this.explicitCompaction = "active";
      // A NEW compaction attempt must earn its own admission proof.
      this.replayExpected = false;
    this.replaySameRun = false;
      this.compactionPending = true; // widened recv budget while the gateway summarizes
      this.armRecv(now);
      // A COMPACTION IN FLIGHT IS PROOF THE GATEWAY IS NOT SILENT.
      //
      // `lifecycle_finishing` bounds one thing: the gateway said it was finishing and
      // then said nothing more. It fires after 60 s and closes the turn as `final`.
      // But a compaction gets a 900-second door (`compactionPending`, right above), so
      // the two deadlines disagree by a factor of fifteen — and the shorter one wins,
      // closing the turn as finished while the gateway is demonstrably still
      // summarizing. Nothing else cleared this wait: only the real terminal and a new
      // run did.
      //
      // SUSPENDED, not disarmed. Clearing it outright looked safe because the recv
      // deadline just armed is wider — but when the compaction SETTLES without a replay,
      // `compactionPending` goes back to false and the recv budget narrows to normal,
      // and a recv expiry does not finalize: it opens the recovery path and leaves the
      // turn running. So `finishing -> start -> end -> silence` silently lost the 60 s
      // bound that `finishing` had explicitly established (raised in review). The wait is
      // remembered here and re-armed at the real end.
      this.suspendFinishingGrace(now);
      events.push({ type: EVENT_RUN_STATUS, status: "compacting", runId: this.currentRunId });
      if (!this.compactionSignaled) {
        this.compactionSignaled = true;
        events.push({ type: EVENT_CONTEXT_COMPACTION, phase: "midturn" });
      }
      // A session-id rotation following this compaction (truncateAfterCompaction)
      // is THIS same compaction — never a second signal.
      this.suppressNextRotation = true;
      return;
    }
    if (phase === "end") {
      this.explicitCompaction = "ended";
      // `completed` is the gateway's own verdict on whether the compaction
      // actually produced a result (upstream: `completed: hasResult &&
      // !wasAborted`). It was ignored, so a FAILED compaction was indistinguishable
      // from a successful one — the run went back to its normal silence budget with
      // a session that had not shrunk, and the next turn hit the context wall with
      // no prior signal (the recurring production symptom). A failure that will NOT
      // be retried is the actionable one: name it.
      // THE SHARED RULE, not a second copy of it. This line used to recompute
      // `completed === false && willRetry !== true` inline while the between-turns path
      // called `compactionFailedForGood` — so the hook-relay guard added to that function
      // simply did not exist here, and a relay carrying `completed:false` still raised
      // `session.overfull` on the active path. The verdict file says in its own header
      // that two copies would drift; there were two (raised in review).
      //
      // NOT provable by a test any more, and that is worth saying: the hook-relay
      // short-circuit above now intercepts the only frames on which the two formulations
      // differ, so putting the rule back inline here would keep every test green. The
      // delegation is kept because one rule with one home is how the next divergence is
      // avoided — not because a red test is holding it in place.
      const failedForGood = compactionFailedForGood(data);
      if (failedForGood) {
        events.push({ type: EVENT_CONTEXT_COMPACTION, phase: "failed" });
      }
      // The VERDICT the NEXT turn inherits (G-08). Emitted on BOTH outcomes: a
      // later compaction that actually completed has to be able to clear a
      // warning an earlier failure raised, and the success path deliberately
      // adds no thread marker of its own (codex P2).
      // Stamped from the FRAME's own receipt (codex P2): the sink would
      // otherwise substitute its later write time, and a verdict observed before
      // a session reset would slip past the reset fence and warn the fresh one.
      if (compactionCompleted(data)) {
        events.push({
          type: EVENT_SESSION_OVERFULL,
          overfull: false,
          observedAt: observedAtMs(now),
        });
      } else if (failedForGood) {
        events.push({
          type: EVENT_SESSION_OVERFULL,
          overfull: true,
          observedAt: observedAtMs(now),
        });
      }
      if (data.willRetry === true) {
        // Overflow replay in flight on the same run: stay in the widened
        // budget; resumed content restores the normal one. The gateway has now
        // ANNOUNCED a replay, so a new runId carrying it is admissible (G-12) —
        // this path normally keeps the same run, but the announcement is exactly
        // the proof the policy asks for and older gateways may rotate.
        this.replayExpected = true;
        this.replaySameRun = true; // upstream continues on the SAME run
        this.armRecv(now);
        // The replay SUPERSEDES the deferred terminal: the run is producing again, so
        // the `finishing` promise this compaction suspended no longer stands and must
        // not be re-armed by a LATER compaction. Leaving the flag set did exactly that —
        // a 60 s grace resurrected for a turn that had gone back to work.
        this.finishingSuspended = false;
      } else {
        // Compaction settled with no replay (threshold/manual): the run
        // resumes its normal cadence.
        this.compactionPending = false;
        this.armRecv(now);
        // …and the finishing bound this compaction suspended comes back with it. The
        // gateway said it was finishing before it compacted; having finished compacting
        // it owes a terminal, and that promise is what the 60 s grace holds it to.
        this.rearmFinishingIfReleased();
      }
    }
  }

  /**
   * The gateway said it was FINISHING and then started new work.
   *
   * `lifecycle_finishing` promises a terminal within 60 s and, on expiry, closes the
   * turn as `final` — a SUCCESS — on the premise stated there that "the answer is
   * already written". A tool STARTING after that says the gateway went back to work,
   * so the premise is void and the bound must go: the turn falls back to the ordinary
   * silence budget, which activity refreshes and whose expiry opens recovery instead
   * of declaring success.
   *
   * BOTH LANES. The first version of this lived in the tool-frame handler alone — and
   * a DELIVERY run receives no `tool` frames at all, only `item` ones. That is exactly
   * the lane the production incident ran on (an `announce:requester-settle:` turn), so
   * the repair missed the case that produced it, and the test that "proved" it used the
   * ordinary lane.
   *
   * The SUSPENDED flag is cleared too: while a compaction holds the grace,
   * `deadlines` no longer carries it, and leaving the flag set let the compaction's
   * exit re-arm a 60 s bound for a turn that had demonstrably gone back to work.
   */
  /**
   * Give the finishing promise back — but only once NOBODY still holds it.
   *
   * `finishingSuspended` is one boolean standing for two holders: a compaction in
   * flight and an approval awaiting a human. Each release site used to consume it on
   * its own, so with `approval requested -> compaction start -> finishing` the FIRST
   * holder to let go armed a 60 s deadline while the other was demonstrably still
   * working — closing the turn as a success mid-compaction or mid-approval. A shared
   * flag needs a shared release.
   */
  private rearmFinishingIfReleased(): void {
    if (!this.finishingSuspended) return;
    if (this.humanWaitPending() || this.compactionPending) return;
    this.finishingSuspended = false;
  }

  /** Consume the finishing promise, saying whether there was one. PURE — it never
   *  touches the label, because the callers disagree about what the turn should then
   *  be called: a resumption says `generating`, an approval says `awaiting_approval`,
   *  a provider back-off says `retrying`. */
  private cancelFinishingGrace(): boolean {
    if (!this.finishingSuspended) return false;
    this.finishingSuspended = false;
    return true;
  }

  /**
   * A human is asked to authorise something for THIS turn's run, named by `aliases`
   * (`toolCallId` / `approvalId`, the first one being the record). Shared by the run's
   * `waiting-approval` lifecycle phase (2026.9.36) and the older `approval:requested`
   * stream. A request already held under one of its names is the SAME request seen
   * again — it is not counted twice, or "content answers the one approval this turn
   * asked" would stop applying to a turn that asked once.
   */
  private holdForApproval(
    aliases: string[],
    now: number,
    events: BridgeEvent[],
    generation: ApprovalGeneration,
  ): void {
    // A request already decided — THIS identity, its id and generation — is not waiting
    // for anyone (a stale sighting of it). Another generation of the id is another request.
    if (aliases.some((alias) => this.approvalsOver.has(alias, generation))) return;
    const known = aliases
      .map((alias) => this.approvalAliases.get(alias))
      .find((record) => record !== undefined);
    if (known !== undefined) {
      for (const alias of aliases) this.approvalAliases.set(alias, known);
      if (generation !== null && (this.recordGenerations.get(known) ?? null) === null) {
        this.recordGenerations.set(known, generation);
      }
      this.rearmApprovalWait(now);
      return;
    }
    this.approvalsRequested += 1;
    if (aliases.length > 0) {
      const record = aliases[0]!;
      this.pendingApprovalIds.add(record);
      for (const alias of aliases) this.approvalAliases.set(alias, record);
      this.recordGenerations.set(record, generation);
    } else this.anonymousApprovals += 1;
    this.clearWait("recv");
    // …AND THE FINISHING GRACE, for the same reason every other resumption
    // clears it: an approval request is proof the gateway is not silent. It
    // suspended the 240 s recv clock and bounded the wait, but left the
    // 60 s finishing promise armed — so `finishing -> approval requested`
    // finalized the turn as a SUCCESS one minute later, while a human was still
    // being asked to authorise a command the gateway had not cancelled. Ordered
    // AFTER `approvalPending` is set so the helper keeps `awaiting_approval` and
    // does not publish `generating` over it.
    this.suspendFinishingGrace(now);
    this.rearmApprovalWait(now);
    // The streaming row's heartbeat while a person decides: nothing else moves.
    this.arm("human_beat", now + HUMAN_WAIT_BEAT);
    events.push({ type: EVENT_TURN_PHASE, phase: "awaiting_approval" });
  }

  /**
   * The wait bound for the approvals still pending: the LAST of their own deadlines, a
   * request whose deadline we do not know counting for the gateway's default, plus the
   * delivery margin. Recomputed whenever the set or a deadline changes, so an approval's
   * real (often shorter) deadline replaces the default it was first held under.
   */
  private rearmApprovalWait(now: number): void {
    if (!this.approvalPending()) {
      this.clearWait("approval_wait");
      return;
    }
    let last = Number.NEGATIVE_INFINITY;
    const unknownDeadline = now + APPROVAL_WAIT_DEFAULT;
    for (const record of this.pendingApprovalIds) {
      let deadline: number | undefined;
      for (const [alias, target] of this.approvalAliases) {
        if (target !== record) continue;
        const own = this.approvalDeadlines.get(alias);
        if (own !== undefined) deadline = Math.max(deadline ?? own, own);
      }
      last = Math.max(last, deadline ?? unknownDeadline);
    }
    if (this.anonymousApprovals > 0) last = Math.max(last, unknownDeadline);
    this.arm("approval_wait", last + APPROVAL_WAIT_MARGIN);
  }

  /**
   * An approval request of THIS session, read off its broadcast or the pending list by
   * the agent-request observer (the run's `waiting-approval` frame carries no deadline):
   *   - its OWN deadline (`expiresInSec`, time left — this clock is not an epoch) is kept,
   *     and takes effect at once when the approval is held, or when the
   *     `waiting-approval` that may follow arrives;
   *   - an EXEC approval naming this turn's own run holds the turn even without that
   *     frame — the Control UI derives the same "waiting for approval" state from its
   *     approval queue for an exec request of its session whose run it knows
   *     (ui/src/pages/chat/tool-stream-status.ts:119-162). That is what keeps the label
   *     on a turn picked up after a reconnection, whose `waiting-approval` went to the
   *     socket that closed.
   */
  noteApprovalRequested(
    approvalId: string,
    facts: {
      kind: "exec" | "plugin" | "system-agent";
      runId: string | null;
      toolCallId: string | null;
      expiresInSec: number | null;
      /** False: a deadline update only (the record's snapshot, read later) — never a
       *  reason to hold a turn the request may have stopped holding since. */
      hold?: boolean;
      /** With the id, the request's identity (approval-identity.ts); null: not known. */
      generation?: ApprovalGeneration;
    },
    now: number,
  ): BridgeEvent[] {
    const generation = facts.generation ?? null;
    this.approvalGenerations.announce(approvalId, generation);
    if (facts.toolCallId !== null) this.approvalGenerations.announce(facts.toolCallId, generation);
    const left = facts.expiresInSec;
    if (left !== null && Number.isFinite(left) && left >= 0) {
      this.approvalDeadlines.delete(approvalId);
      this.approvalDeadlines.set(approvalId, now + Math.min(left, APPROVAL_WAIT_MAX));
      while (this.approvalDeadlines.size > Normalizer.MAX_APPROVAL_DEADLINES) {
        const oldest = this.approvalDeadlines.keys().next().value;
        if (oldest === undefined) break;
        this.approvalDeadlines.delete(oldest);
      }
    }
    if (this.finalized) return [];
    const events: BridgeEvent[] = [];
    const aliases = [approvalId, ...(facts.toolCallId !== null ? [facts.toolCallId] : [])];
    if (
      facts.hold !== false &&
      facts.kind === "exec" &&
      facts.runId !== null &&
      this.ownRunIds.has(facts.runId)
    ) {
      this.holdForApproval(aliases, now, events, generation);
    } else if (this.approvalAliases.has(approvalId)) {
      this.rearmApprovalWait(now);
    }
    return this.stamp(events, now);
  }

  /**
   * Release ONE approval named by any of its aliases (`toolCallId`, `approvalId`), and
   * the turn with it once nobody else holds it. Shared by the gateway's own
   * `approval:resolved` frame and by an answer given from Atrium — the latter because
   * an exec approval's allow is carried by a follow-up run, not by a `resolved` frame
   * on the run that asked, so without it the turn would sit until `approval_wait`.
   */
  private releaseApproval(
    aliases: string[],
    now: number,
    events: BridgeEvent[],
    generation: ApprovalGeneration = null,
  ): void {
    const record = aliases
      .map((alias) => this.approvalAliases.get(alias))
      .find((found) => found !== undefined);
    const recordGeneration = record === undefined ? null : (this.recordGenerations.get(record) ?? null);
    // The decision of ANOTHER generation of the id (an old request's late answer) does not
    // release the request held now.
    if (record !== undefined && generation !== null && recordGeneration !== null && generation !== recordGeneration) {
      return;
    }
    if (record !== undefined) {
      this.pendingApprovalIds.delete(record);
      this.recordGenerations.delete(record);
      const decided = recordGeneration ?? generation;
      for (const [alias, target] of this.approvalAliases) {
        if (target === record) {
          this.approvalAliases.delete(alias);
          this.noteApprovalOver(alias, decided);
        }
      }
    } else if (
      this.anonymousApprovals > 0 &&
      aliases.length === 0
    ) {
      // An unnamed request answered by an unnamed resolution — the only pairing
      // a count can justify. A NAMED resolution that matches no alias is a
      // request whose `requested` we never saw; spending the anonymous token on
      // it would release an approval a human is demonstrably still holding.
      this.anonymousApprovals -= 1;
    }
    // A resolution that correlates with NOTHING releases nothing: it is either a
    // request whose `requested` frame we never saw — in which case there is
    // nothing of ours to release — or a stray, and treating it as "release
    // everything" is how one answer used to close a turn over someone else's
    // still-pending authorisation. The `approval_wait` remains the bound,
    // and it ends with a NAMED cause rather than a silent success.
    if (this.approvalPending()) {
      // Someone else is still waiting: the bound is THEIRS now, not the released one's.
      this.rearmApprovalWait(now);
      return;
    }
    this.clearWait("approval_wait");
    // The last approval is answered, but a QUESTION may still hold the turn: its
    // own bound (question_wait) and label stay in charge.
    if (this.humanWaitPending()) {
      events.push({ type: EVENT_TURN_PHASE, phase: "awaiting_input" });
      return;
    }
    this.clearWait("human_beat");
    this.armRecv(now);
    // …and the finishing promise this approval suspended comes back with it: the
    // gateway said it was finishing before it asked, so having been answered it
    // owes a terminal. Only if no OTHER holder still has it.
    this.rearmFinishingIfReleased();
    events.push({ type: EVENT_TURN_PHASE, phase: "generating" });
  }

  /** An approval of this turn was settled OUTSIDE the frame stream (answered from
   *  Atrium, or its resolved broadcast): that IDENTITY — `generation` null when unknown,
   *  then the one announced and still waiting, else the only one known (approval-identity.ts
   *  `attach`). No-op for an id this turn never asked. */
  noteApprovalSettled(approvalId: string, now: number, generation: ApprovalGeneration = null): BridgeEvent[] {
    const decided = generation ?? this.approvalGenerations.attach(approvalId);
    // Remembered even when this turn does not hold it (yet): a late sighting of the same
    // request — its pending list read just before it was answered — must not hold the
    // turn for a decision already made.
    this.noteApprovalOver(approvalId, decided);
    if (this.finalized || !this.approvalAliases.has(approvalId)) return [];
    const events: BridgeEvent[] = [];
    this.releaseApproval([approvalId], now, events, decided);
    return this.stamp(events, now);
  }

  /** Approvals already decided (answered, denied, expired), by IDENTITY — each alias with
   *  the generation it was decided at (approval-identity.ts): never held again, while a new
   *  generation of the same id is. Bounded; per session, like the ids. */
  private readonly approvalsOver = new ApprovalIdentitySet(Normalizer.MAX_APPROVAL_DEADLINES);
  private noteApprovalOver(alias: string, generation: ApprovalGeneration): void {
    this.approvalsOver.add(alias, generation);
    this.approvalGenerations.resolve(alias, generation);
  }
  /** The generation each held approval record was asked at (null: not known). */
  private readonly recordGenerations = new Map<string, ApprovalGeneration>();
  /** The generations announced for each alias (the observer's sightings), each marked once
   *  decided: a frame, which names none, is about the one still waiting, else the only one
   *  known. */
  private readonly approvalGenerations = new ApprovalGenerations(Normalizer.MAX_APPROVAL_DEADLINES);
  /** The generation a run frame naming these aliases is about: the held record's, else the
   *  one announced and still waiting, else none known. */
  private frameGeneration(aliases: string[]): ApprovalGeneration {
    for (const alias of aliases) {
      const record = this.approvalAliases.get(alias);
      if (record !== undefined) return this.recordGenerations.get(record) ?? null;
    }
    for (const alias of aliases) {
      const waiting = this.approvalGenerations.attach(alias);
      if (waiting !== null) return waiting;
    }
    return null;
  }

  /** Is a human still being asked to authorise something? */
  private approvalPending(): boolean {
    return this.pendingApprovalCount() > 0;
  }

  /** Is a human being asked ANYTHING — to authorise a command, or to answer a
   *  question? Every site that asks "may this turn be closed now?" asks this, not the
   *  approval-only form: a question blocks the run exactly as an approval does. */
  private humanWaitPending(): boolean {
    return this.approvalPending() || this.pendingQuestionIds.size > 0;
  }

  /**
   * A human is being asked a question by THIS turn's run.
   *
   * `expiresInSec` is the time left before the GATEWAY gives up on it (computed by the
   * caller from the record's epoch deadline — this clock is not an epoch). Like an
   * approval it suspends the silence clock and borrows the finishing promise; unlike
   * an approval its expiry is NOT a verdict: at its deadline the gateway unblocks the
   * tool with "no answer" and the agent carries on, so the turn goes back to its
   * ordinary budget rather than ending.
   */
  noteQuestionRequested(id: string, expiresInSec: number | null, now: number): BridgeEvent[] {
    if (this.finalized) return [];
    const fresh = !this.pendingQuestionIds.has(id);
    this.pendingQuestionIds.add(id);
    this.clearWait("recv");
    if (fresh) this.suspendFinishingGrace(now);
    const wait =
      expiresInSec !== null && Number.isFinite(expiresInSec) && expiresInSec > 0
        ? Math.min(expiresInSec, QUESTION_WAIT_MAX)
        : QUESTION_WAIT_DEFAULT;
    const until = now + wait + QUESTION_WAIT_MARGIN;
    const current = this.deadlines.get("question_wait");
    // Several questions: the turn waits for the LAST deadline among them.
    this.arm("question_wait", current !== undefined && current > until ? current : until);
    this.arm("human_beat", now + HUMAN_WAIT_BEAT);
    return this.stamp([{ type: EVENT_TURN_PHASE, phase: "awaiting_input" }], now);
  }

  /** The question was answered, cancelled or expired (the gateway's own verdict). */
  noteQuestionSettled(id: string, now: number): BridgeEvent[] {
    if (!this.pendingQuestionIds.delete(id)) return [];
    if (this.finalized || this.pendingQuestionIds.size > 0) return [];
    this.clearWait("question_wait");
    if (!this.approvalPending()) this.clearWait("human_beat");
    if (this.approvalPending()) {
      return this.stamp([{ type: EVENT_TURN_PHASE, phase: "awaiting_approval" }], now);
    }
    this.armRecv(now);
    this.rearmFinishingIfReleased();
    return this.stamp([{ type: EVENT_TURN_PHASE, phase: "generating" }], now);
  }

  /** Is a question of this turn still waiting on a human? */
  get questionPending(): boolean {
    return this.pendingQuestionIds.size > 0;
  }

  /** Did this turn's run report a lifecycle error the gateway may still retry (and that
   *  therefore closed nothing)? Cleared by the run's next lifecycle phase. */
  get lifecycleRetryPending(): boolean {
    return !this.finalized && this.retryableLifecycleErrorRun !== null;
  }

  /** HOW MANY — content can stand in for a resolution only when there is exactly
   *  one request it could possibly be answering. */
  private pendingApprovalCount(): number {
    return this.pendingApprovalIds.size + this.anonymousApprovals;
  }

  /** Every pending approval is released — the turn ended, or real content proved the
   *  run resumed. A content resume cannot name WHICH request was answered, so it
   *  answers all of them; that is the same reading the compaction release makes. */
  private clearApprovals(): void {
    this.pendingApprovalIds.clear();
    this.approvalAliases.clear();
    this.recordGenerations.clear();
    this.anonymousApprovals = 0;
  }

  /**
   * HOLD the finishing promise instead of destroying it.
   *
   * A resumption CANCELS it — the gateway went back to work and owes nothing. A
   * holder (a compaction, an approval) only borrows it: when the holder lets go the
   * gateway still owes the terminal it announced. Cancelling outright at
   * `approval:requested` left `rearmFinishingIfReleased` with nothing to give back,
   * so `finishing -> requested -> resolved` dropped the 60 s bound for good and fell
   * through to the 240 s recovery.
   */
  private suspendFinishingGrace(now: number): void {
    if (this.cancelFinishingGrace()) this.finishingSuspended = true;
  }

  /** The call a tool frame ran INSIDE (`data.parentToolCallId`: a tool called from the code
   *  of a code-mode `exec`, src/agents/embedded-agent-subscribe.handlers.tools.progress.ts:
   *  131-138 and the start/result handlers at v2026.9.33), as a spread for the card's event.
   *  The Control UI ranks the card under that parent (src/chat/tool-call-grouping.ts
   *  `groupToolCalls`). Bounded; never the call's own id. */
  private parentOf(data: JsonObject, toolCallId: string | undefined): { parentToolCallId?: string } {
    const raw = data.parentToolCallId;
    if (!isString(raw)) return {};
    const parent = raw.trim().slice(0, 512);
    return parent === "" || parent === toolCallId ? {} : { parentToolCallId: parent };
  }

  /** True the FIRST time a delivery item's `end` is seen in its run: that end writes the
   *  card. A later `end` of the same item (upstream's wrapper re-emission, a replayed frame)
   *  writes nothing. An item naming neither `itemId` nor `toolCallId` cannot be matched and
   *  keeps its card. */
  private claimDeliveryItemEnd(data: JsonObject): boolean {
    const id = isString(data.itemId) && data.itemId !== "" ? data.itemId : isString(data.toolCallId) ? data.toolCallId : "";
    if (id === "") return true;
    const key = `${this.currentRunId ?? ""}\u0000${id}`;
    if (this.deliveryItemEnds.has(key)) return false;
    if (this.deliveryItemEnds.size < Normalizer.MAX_DELIVERY_ITEM_ENDS) this.deliveryItemEnds.add(key);
    return true;
  }

  private noteGatewayResumedWork(events: BridgeEvent[], now: number): void {
    // Both are consumed here, the held promise AND the published label: an ordinary
    // `finishing` leaves no promise to cancel, only the label it published.
    const promised = this.cancelFinishingGrace();
    if (!promised && this.publishedPhase !== "post_processing") return;
    // …AND THE LABEL MUST STOP SAYING "Finishing up…" — unless something with a
    // stronger claim on it is already speaking.
    //
    // A bare `generating` wipes WHATEVER phase is stored; this file learned that once
    // already and answered it with a qualifier (`clearRetryingPhase`, just above).
    // The case here is approval: the gateway is asking a human to authorise a
    // command, the turn is legitimately labelled `awaiting_approval`, and a tool
    // starting must not erase that — least of all while `approvalPending` is still
    // true and nothing has released it.
    if (this.humanWaitPending() || this.inRetryingPhase) return;
    //
    // `finishing` publishes `post_processing`, and the only thing that took it back
    // to `generating` was a new lifecycle `start` — gated on the very deadline this
    // helper removes. So cancelling the grace silently disarmed the reset too, and
    // the turn kept telling the reader it was wrapping up for the whole resumed
    // stretch. A lot whose point is to stop misreporting a turn's state cannot leave
    // its label lying; the cancellation and the label are one fact and move together.
    events.push({ type: EVENT_TURN_PHASE, phase: "generating" });
  }

  private handleLifecycle(_payload: JsonObject, data: JsonObject, now: number, events: BridgeEvent[]): void {
    const phase = data.phase;
    // TERMINAL METADATA (G-20). Upstream ships these on every deferred terminal
    // (`DEFERRED_TERMINAL_METADATA_KEYS`, verified in the deployed build) and we
    // read none of them: a run killed by the provider timeout was
    // indistinguishable from one that simply finished. Absent on a NOMINAL end —
    // `buildLifecycleTerminalMeta` returns nothing unless the run timed out or
    // was aborted — so every read is guarded.
    if (phase === "finishing" || phase === "end" || phase === "error") {
      if (isString(data.stopReason)) {
        this.diagStopReason = bucketStopReason(data.stopReason);
      }
      if (isString(data.timeoutPhase)) {
        this.diagTimeoutPhase = bucketTimeoutPhase(data.timeoutPhase);
      }
      if (typeof data.providerStarted === "boolean") {
        this.diagProviderStarted = data.providerStarted;
      }
      if (data.aborted === true) this.diagAborted = true;
      // The gateway's OWN hand-off signal, and the PRIMARY one: the
      // `sessions_yield` tool heuristic stays as the multi-version fallback
      // (same pattern as the explicit compaction stream vs `abandoned`).
      if (data.yielded === true) this.sawYielded = true;
    }
    // A later lifecycle phase of the run that reported a retryable error means the
    // gateway went on with it — upstream cancels its pending error terminal on exactly
    // this: any STRING phase but `error` (server-chat.ts:1344-1345, 1398-1400).
    if (
      typeof phase === "string" &&
      phase !== "error" &&
      this.retryableLifecycleErrorRun !== null &&
      this.retryableLifecycleErrorRun === this.currentRunId
    ) {
      this.retryableLifecycleErrorRun = null;
    }
    // THE RUN WAITS ON A HUMAN (2026.9.36). An exec that needs an approval keeps its run
    // and says so on the run's own lifecycle, `{phase:"waiting-approval", approvalId,
    // toolCallId?}` then `{phase:"approval-resolved", approvalId, toolCallId?}` around the
    // wait (src/agents/bash-tools.exec-host-gateway.ts:1313-1337). The Control UI keys its
    // "waiting for approval" state on exactly these (ui/src/pages/chat/tool-stream-status.ts:
    // 357-380). `stream:"approval"`, which Atrium listened to alone, says something else
    // (the exec tool's completion, see the approval branch of handleAgent): a run waiting
    // in place emits nothing on it until the wait is over — the turn was never labelled
    // and kept its silence clock.
    if (phase === "waiting-approval" || phase === "approval-resolved") {
      // Keyed on `approvalId`, as the Control UI keys it (a frame without one is read and
      // ignored there too); the tool call is an alias, for a release that names only it.
      // Verbatim: the same bytes the request broadcast names it by (noteApprovalSettled).
      const approvalId =
        isString(data.approvalId) && data.approvalId.trim() !== "" ? data.approvalId : null;
      if (approvalId === null) return;
      const aliases = [
        approvalId,
        ...(isString(data.toolCallId) && data.toolCallId.trim() !== "" ? [data.toolCallId] : []),
      ];
      if (phase === "waiting-approval") {
        this.holdForApproval(aliases, now, events, this.frameGeneration(aliases));
      } else if (aliases.some((alias) => this.approvalAliases.has(alias))) {
        // Released only when it names an approval this turn holds: its broadcast twin
        // (`exec.approval.resolved`, via noteApprovalSettled) may have released it first.
        this.releaseApproval(aliases, now, events);
      }
      return;
    }
    if (phase === "finishing") {
      // PRE-terminal, never a terminal: the run produced everything it will
      // produce and the real `end` follows. Say so instead of going silent, and
      // bound the wait — 240 s of nothing was the whole defect.
      //
      // SYMMETRIC with the compaction handler, and the asymmetry was a real hole: that
      // side suspends the grace when a compaction starts AFTER a `finishing`, but this
      // side armed it unconditionally, so `compaction start -> finishing -> silence`
      // closed the turn at 60 s while the gateway was still summarizing — the same
      // defect from the other end, and nothing upstream forbids that order (raised in
      // review). While a compaction is pending the promise is RECORDED, not armed; the
      // compaction's own exit arms it.
      // …AND SYMMETRIC FOR APPROVAL TOO, which is the same hole one step further.
      // The comment above records that arming unconditionally was wrong for a
      // compaction already in flight; an approval already pending is no different.
      // `requested -> finishing` armed the 60 s promise AND replaced the
      // `awaiting_approval` label with `post_processing`, so the turn settled as a
      // success one minute later while a human was still being asked. The promise is
      // RECORDED in both cases and re-armed when the holder releases.
      if (this.compactionPending || this.humanWaitPending()) {
        this.finishingSuspended = true;
      }
      // The label only moves when nothing with a stronger claim holds it.
      if (!this.humanWaitPending()) {
        events.push({ type: EVENT_TURN_PHASE, phase: "post_processing" });
      }
      return;
    }
    if (phase === "error") {
      // NOT EVERY lifecycle error ends the run. Upstream holds a non-definitive one for a
      // retry and only then emits the run's `chat` error (lifecycle-terminal.ts): closing
      // the turn here painted an error card over an answer the retried run then delivered.
      // A retryable error therefore closes nothing; the gateway's own terminal — its `chat`
      // error once its grace is spent (which carries this same error, classified:
      // server-chat.ts:599-625, 1116-1130), or the retried run's end — decides, and the
      // silence budget this frame just re-armed still asks the transcript if neither comes.
      if (!isDefinitiveLifecycleError(data)) {
        if (this.retryableLifecycleErrorRun === null) {
          console.log(
            `[normalizer] lifecycle error not definitive — left to the gateway's terminal (session=${this.sessionKey})`,
          );
        }
        this.retryableLifecycleErrorRun = this.currentRunId;
        return;
      }
      const message = extractLifecycleError(data.error);
      // A lifecycle error MAY carry a structured errorKind (like chat:error);
      // read it so an overflow whose only signal is the CODE (not the text) still
      // classifies to context_length — extractLifecycleError only sees text, and
      // a bare "context_length" code never matches the phrasing regex. Fall back
      // to the text regex inside finalize when no structured kind is present.
      const errObj =
        data.error && typeof data.error === "object" && !Array.isArray(data.error)
          ? (data.error as JsonObject)
          : null;
      const rawKind = errObj?.errorKind ?? data.errorKind;
      // …and the structured provider observation the gateway attaches to it,
      // `data.errorObservation` (src/agents/embedded-agent-subscribe.handlers.lifecycle.ts:
      // 168-174, :219; the OAuth-refresh backstop's own one, src/auto-reply/reply/
      // agent-lifecycle-terminal.ts:126-136) — the same closed shape the chat error
      // later carries as `errorDetail`, read BEFORE the text.
      const kind = this.projectedFailureClass(
        classifyStructuredFailure({
          errorKind: rawKind,
          errorDetail: data.errorObservation,
        }),
        rawKind,
      );
      events.push(...this.finalize(now, "error", message, kind, "gateway_error"));
      // The flush of the run's chat buffer follows this frame (see `settledCompletion`).
      const window = this.currentRunId === null ? undefined : this.settledWindows.get(this.currentRunId);
      if (window !== undefined) window.deltas = true;
      return;
    }
    if (phase === "end") {
      this.lifecycleEnded = true;
      // …and nothing may re-arm it — UNLESS this end is not the terminal at all. When a
      // compaction is active, the `abandoned` branch below hands the turn back to the
      // compaction machinery and returns; dropping the suspension here meant the real
      // `compaction end` could no longer restore the 60 s bound, and
      // `finishing -> start -> abandoned end -> compaction end -> silence` was left
      // holding nothing (raised in review).
      const compactionGoverns =
        data.livenessState === "abandoned" && this.explicitCompaction === "active";
      if (!compactionGoverns) this.finishingSuspended = false;
      // livenessState == "abandoned" is the multi-version compaction FALLBACK
      // heuristic (2026.5.19+ gateways emit no explicit signal). A plain
      // replayInvalid with livenessState == "working" is a normal terminal end
      // (cache invalidated, no restart) and must NOT reset buffers.
      if (data.livenessState === "abandoned") {
        // The EXPLICIT {stream:"compaction"} signal, when present this turn,
        // is preferred over the heuristic: upstream (v2026.7.1) "abandoned"
        // means ANY replayInvalid terminal without visible text — NOT
        // compaction — and the true mid-turn compaction emits no lifecycle
        // end at all.
        if (this.explicitCompaction === "active") {
          // Mid-compaction lifecycle end: the compaction machinery governs.
          // The widened wait is already armed; the compaction end (or resumed
          // content) resolves the turn — never a buffer reset on a signal
          // upstream does not tie to compaction.
          return;
        }
        if (this.explicitCompaction === "ended") {
          // This gateway proved it emits explicit compaction signals, and no
          // compaction is active: this abandoned end is a plain terminal
          // (e.g. an interrupted tool chain). Normal end handling — no reset, no
          // 900s compaction wait.
          events.push({ type: EVENT_RUN_STATUS, status: "working", runId: this.currentRunId });
          return;
        }
        // The gateway ABANDONED the run to replay it: a new runId for THIS turn
        // is now expected, which is the positive proof the admission policy
        // requires (G-12). Without it, `compactionPending` alone would hold a
        // 900-second door open for any run of the session.
        this.replayExpected = true;
        this.replaySameRun = false; // the gateway restarts on a NEW runId here
        this.resetForCompaction(now);
        // The abandoned run's deltas/snapshot are ALREADY persisted in Convex;
        // resetForCompaction only clears the normalizer's internal buffers. Emit
        // an empty snapshot so the sink CLEARS that stale liveText too — otherwise
        // a replay that yields no new text would let stream.finalize fall back to
        // the invalidated prefix. The replay refills it when real text resumes.
        events.push({
          type: EVENT_MESSAGE_SNAPSHOT,
          text: "",
          replace: true,
          snapshotSource: "compaction_reset" satisfies SnapshotSource,
        });
        events.push({ type: EVENT_RUN_STATUS, status: "compacting", runId: this.currentRunId });
        // Signal the compaction itself (persisted marker), and suppress the
        // follow-up session-id rotation — the replay's rotated id is THIS same
        // compaction, not a second one.
        if (!this.compactionSignaled) {
          this.compactionSignaled = true;
          events.push({ type: EVENT_CONTEXT_COMPACTION, phase: "midturn" });
        }
        this.suppressNextRotation = true;
      } else {
        // Not necessarily turn-final: a follow-on run may continue. The turn ends on
        // the run's chat terminal or on the transcript's own fact.
        events.push({ type: EVENT_RUN_STATUS, status: "working", runId: this.currentRunId });
      }
      return;
    }
    if (phase === "start") {
      // A new run STARTS after a deferred terminal: the "Finishing up…" label
      // belongs to the run that just ended. Nothing else clears a phase — deltas
      // do not — so without this the resumed turn keeps showing it (codex P2).
      // Through the primitive, not by hand: a direct `clearWait` reaches only the
      // 60 s promise and left the recovery window it had already handed off to —
      // `finishing -> 60 s -> window -> lifecycle:start` then closed the turn as a
      // success twelve seconds into a run that had only just begun.
      // A follow-on run after `finishing -> end` holds no promise any more (the end
      // consumed it), yet the label is still the ended run's.
      if (this.cancelFinishingGrace() || this.publishedPhase === "post_processing") {
        events.push({ type: EVENT_TURN_PHASE, phase: "generating" });
      }
      this.finishingSuspended = false; // a new run owns the turn now
      this.lifecycleEnded = false;
      if (this.compactionPending) {
        this.compactionPending = false;
        this.armRecv(now);
      }
      events.push({ type: EVENT_RUN_STATUS, status: "running", runId: this.currentRunId });
    }
  }

  // -- visible-text state machine ------------------------------------------

  /**
   * ADMISSION POLICY for a frame of an UNKNOWN run on our own session (G-12).
   *
   * Returns `null` to admit, or the REASON to refuse. Before this, any unknown
   * run was adopted as long as a grace window happened to be open — and the
   * compaction grace is 900 seconds. A frame of a foreign run then became the
   * user's answer and closed their turn; the case is reproducible.
   *
   * Three families can never be this turn's continuation, whatever window is
   * open, and each is recognized POSITIVELY rather than guessed:
   *  - heartbeat runs (`isHeartbeat` on the agent stream);
   *  - gateway-minted turns — announce / task delivery / talk consult / a
   *    `chat.inject` broadcast, which mints `inject-<messageId>` and sends a
   *    `chat` FINAL on this very session;
   *  - during a compaction, anything arriving before the gateway told us a
   *    replay was coming.
   */
  private foreignRunRefusal(runId: string): string | null {
    if (this.heartbeatRunIds.has(runId)) return "heartbeat";
    if (isGatewayInitiatedRunId(runId)) return "gateway_initiated";
    // The COMPACTION rule is tested FIRST because it is the STRICTER one and the
    // two windows overlap: a normal lifecycle end arms its 10 s grace without
    // clearing it, so a compaction starting during that grace would otherwise be
    // decided by the looser rule and admit an unannounced run (codex P1).
    if (this.compactionPending) {
      // 900 s. POSITIVE proof required: the gateway either abandoned the run for
      // a replay (heuristic path) or announced `compaction end willRetry:true`.
      return this.replayExpected ? null : "compaction_no_replay_signal";
    }
    return "no_grace";
  }

  /** Count a refused foreign-run frame; logs the first of each reason. */
  private noteForeignRunRejection(reason: string): void {
    const seen = this.foreignRunRejections.get(reason) ?? 0;
    this.foreignRunRejections.set(reason, seen + 1);
    if (seen === 0) {
      console.warn(
        `[normalizer] foreign run REFUSED (session=${this.sessionKey}, reason=${reason}) — it will not become this turn's answer`,
      );
    }
  }

  /**
   * Move `key` to the most-recent end of a bounded Set, evicting the oldest past
   * `cap`. `Set.add` on a key already present does NOT reorder it, so without the
   * delete this would be a FIFO wearing an LRU's name (codex P2) — and a still
   * ACTIVE entry could be evicted by 64 newer ones.
   */
  private static touch(set: Set<string>, key: string, cap: number): void {
    set.delete(key);
    set.add(key);
    while (set.size > cap) {
      const oldest = set.values().next().value;
      if (oldest === undefined) break;
      set.delete(oldest);
    }
  }

  /** Record (or refresh) a chat dedup key within MAX_DEDUP_KEYS. */
  private noteDedupKey(key: string): void {
    Normalizer.touch(this.seenDedupKeys, key, Normalizer.MAX_DEDUP_KEYS);
  }

  private applyVisible(
    candidate: string,
    isSnapshot: boolean,
    isFinal: boolean,
    now: number,
    events: BridgeEvent[],
    /** WHICH producer path this write comes from — carried on the snapshot event to
     *  the anti-regression guard's trace, so a refused write names its frame. `null`
     *  on a delta-only call; ignored whenever the write goes out as a delta. */
    source: SnapshotSource | null,
    /** This snapshot is ALLOWED to shorten the persisted reply. Only the
     *  upstream `ChatDeltaEventSchema.replace` refresh sets it: everything else
     *  on this path is the gateway's growing view of the same answer, and a
     *  shrink there is a stale/out-of-order frame that Convex must refuse
     *  (G-14). Never widen this without an upstream signal to point at. */
    authorizedShrink = false,
    /** The candidate is ALREADY the current segment's text (built from the text held
     *  here), not the gateway's cumulative one: the earlier segments are not in it, and
     *  reading it against their prefix would cut an answer that opens with the same
     *  words. */
    segmentLocal = false,
  ): void {
    if (this.finalized) {
      return;
    }
    if (isSnapshot && !segmentLocal && this.segmentPrefix !== null) {
      candidate = this.stripSegmentPrefix(candidate);
    }
    // The stream was emptied and the bubble not told (`unshownEmptying`): this write is
    // what replaces the text it still shows, so it carries the emptying's declaration —
    // whatever its length, and whole (an append would land on the text still shown).
    const replacesShown = this.unshownEmptying !== null;
    if (replacesShown) authorizedShrink = true;
    let emitted: string;
    let eventType: string;
    // An ADOPTED run's snapshot REPLACES the text like any other: every run has its
    // own bubble since the transcript decides, so two runs' texts are never glued by
    // position here. What an adopted run may not do is SHORTEN the text without the
    // guard's consent — its snapshots never carry the shrink permission.
    if (this.frameRunAdopted && this.adoptedSeparatorOwed.has(this.frameRunId)) {
      // FIRST write of this adopted run, whatever form it takes. Consumed here
      // either way, so the boundary is marked ONCE and never again inside the
      // run's own stream ("réponse complète" then "." must not become
      // "réponse complète\n\n." — codex P2).
      this.adoptedSeparatorOwed.delete(this.frameRunId);
      // Only an APPEND needs the boundary: two independent replies concatenated
      // raw read as one corrupted sentence. This covers the demoted snapshot AND
      // a plain delta onto text another run produced (codex P2). A continuation
      // SNAPSHOT replaces the text outright, so it has no boundary to mark.
      if (
        !isSnapshot &&
        this.text !== "" &&
        !/\s$/.test(this.text) &&
        !/^\s/.test(candidate)
      ) {
        candidate = "\n\n" + candidate;
      }
    }
    // A shorter snapshot without the permission is one Convex refuses: it moves no
    // reference (origin, freshness mark) — the text shown is still the previous one.
    const refusedShrink = isSnapshot && !authorizedShrink && candidate.length < this.text.length;
    if (isSnapshot) {
      this.hasSnapshot = true;
      // …and a live one leaves the text held here as it is, like the text Convex holds.
      if (!refusedShrink || isFinal) this.text = candidate;
      emitted = candidate;
      eventType = EVENT_MESSAGE_SNAPSHOT;
    } else {
      // …but the snapshot LOCK must not then swallow it (codex P1): when the
      // first reply itself arrived as a snapshot, dropping the demoted content
      // here would lose the follow-on entirely AND skip the finalization below,
      // leaving the turn to close on a grace timeout. A demotion is a decision
      // about the WRITE, never a reason to discard.
      if (this.hasSnapshot) {
        return; // an authoritative snapshot already won; ignore deltas
      }
      this.text += candidate;
      emitted = replacesShown ? this.text : candidate;
      eventType = replacesShown ? EVENT_MESSAGE_SNAPSHOT : EVENT_MESSAGE_DELTA;
    }
    this.unshownEmptying = null;
    const asSnapshot = eventType === EVENT_MESSAGE_SNAPSHOT;
    if (this.pendingApprovalCount() === 1 && this.approvalsRequested === 1) {
      // Real content resumed: the approval was answered somewhere (the gateway's
      // own `resolved` may not reach us on every version). Release the wait the
      // same way resumed content releases a compaction.
      //
      // ONE request, for the whole turn. Content says "an approval was answered"; it
      // cannot say WHICH — the door the id correlation had just closed on the
      // explicit `resolved` path, standing open on the implicit one. Counting only
      // the PENDING ones is not enough either: after `requested(a), requested(b),
      // resolved(a)`, b is alone, and the text that follows is far more likely to be
      // a's newly authorised output than an answer to b. A turn that asked twice
      // waits for correlated resolutions, bounded by the 900 s `approval_wait` and
      // its named cause.
      this.clearApprovals();
      this.clearWait("approval_wait");
      // The frame's own re-arm ran BEFORE this (with the flag still set, so it
      // deleted the deadline): put the normal silence budget back now.
      this.armRecv(now);
      // …and the finishing promise this approval suspended, exactly as the explicit
      // `resolved` path does. Without it `requested -> finishing -> content` lost the
      // 60 s bound altogether and fell back to the 240 s recovery — the very defect
      // the bound exists to prevent, reached through the implicit door.
      this.rearmFinishingIfReleased();
    }
    if (this.compactionPending) {
      // Real content resumed ⇒ the compaction (incl. an overflow replay on the
      // same run, which has no lifecycle start to clear this) is over: restore
      // the normal silence budget.
      this.compactionPending = false;
      // …and, like a replay, visible content SUPERSEDES the deferred terminal: the run
      // is producing again, so the `finishing` promise a compaction suspended no longer
      // stands and must not be re-armed by a later one. This exit was not consuming the
      // marker — found by enumerating the ways a compaction ends rather than reading the
      // one branch that names itself `end`.
      this.finishingSuspended = false;
      // …and the replay it announced has ARRIVED. Left standing, a second
      // compaction later in the same turn would inherit an admission proof it
      // never earned, re-opening the foreign-run path (codex P1).
      this.replayExpected = false;
    this.replaySameRun = false;
      this.armRecv(now);
    }
    // REAL OUTPUT ENDS THE BACK-OFF, whatever the status frames did. The clear used
    // to depend solely on the next bare `status`, and those are sent `dropIfSlow` — so
    // a dropped one left "retrying 2/10" on screen for the whole generation, since the
    // label is honoured even once text exists. Upstream treats visible assistant
    // activity as its authoritative resume signal (ui/.../tool-stream-status.ts maps
    // `stream:"assistant"` to `{state:"activity"}`); this is the same rule, and it is
    // the one that cannot be lost, because it rides the text itself (raised in review).
    this.clearRetryingPhase(events);
    if (!refusedShrink) {
      this.noteTextOrigin(source !== null && source.startsWith("chat_"));
    }
    events.push({
      type: eventType,
      // A live snapshot stops before a tail the sanitiser may still rewrite.
      text: this.safeSanitizeText(
        asSnapshot && !isFinal ? emitted.slice(0, liveStableLength(emitted)) : emitted,
      ),
      ...(asSnapshot && authorizedShrink ? { replace: true } : {}),
      ...(asSnapshot && (source !== null || !isSnapshot)
        ? { snapshotSource: source ?? ("chat_delta_replace" satisfies SnapshotSource) }
        : {}),
    });
    if (isFinal) {
      this.finalizeSuccess(now, "gateway_final", events);
    }
  }

  /** Close the turn as a SUCCESS on the gateway's terminal. */
  private finalizeSuccess(
    now: number,
    cause: FinalizeCause,
    events: BridgeEvent[],
  ): void {
    events.push(...this.finalize(now, "final", null, null, cause));
  }


  /**
   * Visible reply text carried by a message-tool call.
   *
   * `unreadable` separates "we COULD NOT READ these arguments" from the several
   * deliberate "this is not the visible reply" outcomes (an external target, a
   * foreign channel, another action). Only the first means the reply text may
   * have been LOST — it used to return "" like all the others, so the turn ended
   * blank with nothing to diagnose (G-16). The caller recovers the text from the
   * transcript, exactly as it already does for a gateway-run message tool.
   */
  private messageToolText(argsIn: Json): { text: string; unreadable: boolean } {
    let args: Json = argsIn;
    if (isString(args)) {
      try {
        args = JSON.parse(args);
      } catch {
        return { text: "", unreadable: true };
      }
    }
    if (!isObject(args)) {
      return { text: "", unreadable: true };
    }
    const action = args.action;
    if (action !== "send" && action !== "thread-reply" && action !== undefined && action !== null) {
      return { text: "", unreadable: false };
    }
    for (const key of EXTERNAL_TARGET_KEYS) {
      if (args[key]) {
        // Explicit external destination -> not the current reply.
        return { text: "", unreadable: false };
      }
    }
    for (const key of ["channel", "provider"]) {
      const value = args[key];
      if (value && !CURRENT_CHAT_CHANNELS.has(String(value).toLowerCase())) {
        return { text: "", unreadable: false };
      }
    }
    for (const key of VISIBLE_TEXT_KEYS) {
      const text = textFromContent(args[key]);
      if (text) {
        return { text, unreadable: false };
      }
    }
    // Readable arguments with no text under any known key: a shape question, not
    // a parse failure (a media-only send lands here legitimately). Deliberately
    // NOT flagged unreadable — a false "content lost" alarm on every such call
    // would be worse than the gap it claims to cover.
    return { text: "", unreadable: false };
  }

  // -- finalization & deadlines --------------------------------------------

  private finalize(
    now: number,
    status = "final",
    error: string | null = null,
    errorKind: string | null = null,
    // WHY the turn closed — diagnosis only (rides the pressure trace). Lets an
    // AUTO-close on a silence deadline (recv/empty_final/lifecycle_end) be told
    // apart from a real gateway terminal, WITHOUT assuming the mechanism.
    cause: FinalizeCause | null = null,
  ): BridgeEvent[] {
    if (this.finalized) {
      return [];
    }
    this.finalizeCause = cause;
    this.finalized = true;
    this.turnActive = false;
    this.compactionPending = false;
    this.deadlines = new Map();
    const text = this.text;
    // Closed before the run's `chat` terminal: that run's later chat text may still
    // complete the bubble. A run the transcript closed keeps its lane instead.
    const run = this.currentRunId;
    const early =
      run !== null &&
      !this.frameChatTerminal &&
      cause !== "transcript_settled" &&
      !this.adoptedRunIds.has(run);
    // A FAILED early close settles on the STABLE part of the text only
    // (`settledStableLength`), without its trailing blank: the sanitiser
    // may still rewrite the tail once more text arrives (a path becomes its file name, a
    // `MEDIA:` line disappears with its line break), and a completion must stay a strict
    // extension of what was persisted. The whole text is kept (`held`) and offered when
    // the gateway moves on without completing it (`settledRemainders`).
    const settled =
      early && (error !== null || status === "aborted")
        ? text.slice(0, settledStableLength(text)).trimEnd()
        : text;
    if (run !== null) this.settledWindows.delete(run);
    if (early) {
      // The window takes the run's acceptance state with it: `beginTurn` gives the next
      // turn a fresh one, and this run's later frames are still judged on this one.
      this.settledWindows.set(run, {
        runId: run,
        text: settled,
        held: settled === text ? null : text,
        deltas: false,
        segmentPrefix: this.segmentPrefix,
        earlier: this.segmentPrefixText,
        seqHigh: this.chatSeqHigh.get(run),
        seenDedupKeys: this.seenDedupKeys,
        lastDedupKey: this.lastDedupKey,
        // QUEUE MODE, a resumed turn: what the bubble holds is not this process's to know
        // (`tailUnknown`) — a terminal that states nothing never replaces it with "".
        ...(this.liveTextIsTail() && this.tailUnknown ? { tailUnknown: true } : {}),
      });
      while (this.settledWindows.size > Normalizer.MAX_SETTLED_WINDOWS) {
        this.settledWindows.delete(this.settledWindows.keys().next().value as string);
      }
    }
    const finalEvent: BridgeEvent = {
      type: EVENT_MESSAGE_FINAL,
      text: this.safeSanitizeText(settled),
      diagnosticStopReason: this.diagStopReason,
      diagnosticTimeoutPhase: this.diagTimeoutPhase,
      diagnosticProviderStarted: this.diagProviderStarted,
      diagnosticAborted: this.diagAborted,
      // The gateway said the turn HANDED OFF: the empty-response guard must
      // exempt it even when no `sessions_yield` tool frame was seen.
      gatewayYielded: this.sawYielded,
      diagnosticUsage: this.diagUsage,
      diagnosticOutputTokens: this.diagOutputTokens,
      diagnosticFinalizeCause: this.finalizeCause,
      // Native media generation with NO delivery directive (no MEDIA:/outbound):
      // the sink's empty-result guard needs this AT finalize time (the separate
      // EVENT_MEDIA_UNDELIVERED below is pushed AFTER run.status, too late).
      mediaGeneratedUndelivered:
        this.sawMediaGeneration || this.mediaDeliveryRun,
      observedChildKeys: [...this.observedChildKeys],
      // …and whether that list is COMPLETE: the sink's empty-response guard makes a
      // negative decision from it, which an incomplete list cannot support.
      observedChildKeysTruncated: this.observedChildKeysTruncated,
      // The turn's reply may have gone out through a message-tool call we could
      // not read: the empty-response verdict must name THAT instead of claiming
      // the agent produced nothing (G-16 / P8).
      msgtoolArgsUnreadable: this.msgtoolUnreadableArgs,
      // Foreign-run frames refused this turn, by reason. The exposure was never
      // measured; this counter IS the measurement (G-12).
      foreignRunRejections: Object.fromEntries(this.foreignRunRejections),
      // QUEUE MODE: the gateway retired part of the run — `text` is the tail, the rows
      // hold the rest — and the run's whole text, for a bubble no row will ever complete.
      // QUEUE MODE, a resumed turn (`tailUnknown`) whose terminal stated no tail and which
      // wrote nothing since: the text held here is not the bubble's — Convex keeps its own.
      ...(this.liveTextIsTail() && this.tailUnknown ? { keepText: true } : {}),
      ...(this.terminalRetired !== null
        ? { retired: true, complete: this.safeSanitizeText(this.terminalRetired.complete) }
        : {}),
      // …and the repère the terminal is read with (row-ledger.ts).
      ...(this.liveTextIsTail() && this.rowsMark() !== undefined ? { rows: this.rowsMark() } : {}),
    };
    const statusEvent: BridgeEvent = {
      type: EVENT_RUN_STATUS,
      status: error ? "error" : status,
      runId: this.currentRunId,
    };
    if (error) {
      finalEvent.error = error;
      statusEvent.message = error;
    }
    if (!errorKind && error) {
      // FALLBACK classification: real 2026.6.11 gateways do not populate
      // errorKind (live-verified — like `usage`), so a hard overflow arrived
      // as bare text. What this mints is NOT restricted to the gateway's own
      // `errorKind` enum — `auth_profile_cooldown` and the storage classes are
      // ours, minted from the sentence; every consumer downstream treats the field
      // as "a stable class", never as that enum, and `unknown` is excluded (codex). Pin the known overflow phrasings to context_length so
      // the actionable headline + pressure-trace marker still fire. Same for
      // the session-init OCC conflict — the stable code Convex's bounded
      // auto-retry keys on (only ever fired for a ZERO-content turn there).
      // ONE classifier, shared with the sub-agent path (W2 / G-11): a second
      // copy would drift and only one side would ever be fixed.
      errorKind = classifyFailureText(error);
      // The writer-claim rebound TEXT is thrown both before generation and at commits
      // after the model ran, so the classifier returns the class sized for the worse
      // case. The STREAM can tell them apart, and only here: every generating run emits
      // `lifecycle start` before it generates (upstream agent-core agent-loop.ts
      // `agent_start`), and only status frames precede it. A rebound on a turn that
      // provably saw none of that is a pre-generation session conflict, the class the
      // bounded auto-retry keys on. The true class stays on the trace channel.
      if (errorKind === "session_write_conflict" && this.writeReboundBeforeGeneration()) {
        (finalEvent as { diagnosticErrorKind?: string | null }).diagnosticErrorKind =
          "session_write_conflict";
        errorKind = "session_init_conflict";
      }
    }
    if (
      error !== null &&
      // Through the SAME normalization as every other decision: this downgrade clears
      // the error AND its class, and a quoted value carrying the lock phrase — in a
      // credential sentence or any other — erased its own failure (codex).
      EMBEDDED_LOCK_CONFLICT_RE.test(withoutOperatorData(error)) &&
      this.hasRealContent()
    ) {
      // The EMBEDDED-LOCK flavor ONLY (structural discriminant, codex P1).
      // What licenses the downgrade is the hasRealContent() gate, NOT a
      // post-generation guarantee: upstream (v2026.7.1) throws this at the
      // canonical post-stream reacquire, but ALSO mid-turn on transcript
      // writes between steps of a multi-tool turn (withSessionWriteLock) —
      // possibly with truncated streamed text. Either way, once content has
      // streamed, upstream itself refuses any retry (the announce path's
      // "send evidence" criterion — a retry could only duplicate the
      // delivery), so content-present + this error ⇒ close COMPLETE (live
      // prod 2026-07-21: an announce delivery streamed its full report, then
      // the follow-up turn tripped the lock — the complete reply wore an
      // error badge; see docs/UPSTREAM_INTERPRETATION.md
      // §3). The class survives on the trace-only channel. The INIT flavor
      // ("reply session initialization conflicted") is thrown PRE-generation
      // — with content it keeps the honest error card (the content cannot be
      // this turn's), and with zero content the bounded auto-retry handles
      // it (unchanged).
      console.log(
        "[normalizer] session-conflict at finalize with streamed content — closing complete (persistence conflict, see gateway_pressure trace)",
      );
      statusEvent.status = "complete";
      delete statusEvent.message;
      delete finalEvent.error;
      (finalEvent as { diagnosticErrorKind?: string | null }).diagnosticErrorKind =
        "session_init_conflict";
      error = null;
      errorKind = null;
    }
    if (errorKind) {
      // The STABLE failure class: the gateway's own `errorKind`
      // (refusal|timeout|rate_limit|context_length) when it sends one, otherwise a
      // class this build minted from the sentence (`auth_profile_cooldown`, the
      // storage classes). `unknown` is excluded above. Rides message.final
      // so the sink can persist it as the message's stable errorCode —
      // `context_length` is the hard-overflow signal the context-overflow
      // observability chain keys on.
      finalEvent.errorKind = errorKind;
    }
    // The conversation the gateway was asked to continue NO LONGER EXISTS, and upstream
    // says so definitively — its own helper calls this class a proof that "the
    // provider-side conversation can no longer be resumed". Atrium's stored session is
    // therefore worthless, and keeping it is what made every retry meet the same dead
    // conversation, leaving a non-technical reader with the gateway's own `/new` as the
    // only way out (prod-ms717cxh…, prod-ms7ctxqf…, prod-ms760bt1…).
    //
    // NAMED, not a bare flag: the Convex side matches the id before clearing, so an
    // unnamed clear could drop a binding a newer turn already made. With no stored
    // session there is nothing to drop, and the class is then carried for the card
    // alone — it CAN arise on a chat with an empty slot, because the id the gateway
    // could not find is its own, not necessarily one Atrium had recorded.
    //
    // No recovery handle is set here. `recoverableSession` is a DIFFERENT mechanism
    // (a session that lost a reply, kept for one read-only harvest); this session
    // holds nothing to harvest — the gateway says it does not exist (codex).
    if (errorKind === "session_gone" && this.providerSessionId !== null) {
      (finalEvent as { clearProviderSession?: string }).clearProviderSession =
        this.providerSessionId;
    }
    // Open tool cards close FIRST (see the flush above), then the terminal.
    const result: BridgeEvent[] = [finalEvent, statusEvent];
    // The turn ends on an emptied stream nothing replaced (`unshownEmptying`): the
    // emptying is written now, ahead of the terminal — Convex settles an empty final on
    // the live text it still holds.
    if (this.unshownEmptying !== null) {
      result.unshift({
        type: EVENT_MESSAGE_SNAPSHOT,
        text: finalEvent.text,
        replace: true,
        snapshotSource: "chat_delta_replace" satisfies SnapshotSource,
      });
      this.unshownEmptying = null;
    }
    // The agent ran native media generation this turn but delivered NO media
    // (no MEDIA:/mediaUrls/outbound path) -> emit a content-free diagnostic so the
    // gap (agent omitted the delivery directive) is visible to the #7 loop.
    if (this.sawMediaGeneration || this.mediaDeliveryRun) {
      result.push({ type: EVENT_MEDIA_UNDELIVERED, runId: this.currentRunId });
    }
    return result;
  }

  private resetForCompaction(now: number): void {
    // The abandoned run's terminal diagnostics must not leak onto the replay
    // (codex P2): its stopReason/usage belong to the aborted attempt.
    this.diagStopReason = null;
    this.diagUsage = null;
    this.diagOutputTokens = null;
    // The abandoned attempt's media-generation flag would otherwise leak into
    // the replay's mediaGeneratedUndelivered (a replay ending clean without
    // media would be misflagged empty_response — codex P2).
    this.sawMediaGeneration = false;
    // Everything the abandoned run produced is invalidated by the replay.
    this.compactionPending = true;
    this.text = "";
    this.chatSeqHigh.clear();
    this.textOrigin = null;
    // The caller clears the bubble itself, and the replay is another attempt's stream.
    this.unshownEmptying = null;
    this.hasSnapshot = false;
    this.hasVisibleToolText = false;
    this.recordedContent = false;
    this.messageToolSends.clear();
    // The replay re-emits its widgets; Convex keeps one part per view per message.
    this.widgetViewIds = new Map();
    this.toolWidgets = 0;
    this.otherWidgets = 0;
    this.seenDedupKeys = new Set();
    this.lastDedupKey = null;
    // The abandoned attempt's DIAGNOSTICS are invalidated with its content
    // (codex P2): kept, they would let an empty replay be classed
    // `msgtool_args_unreadable` with no unreadable call of its own.
    this.msgtoolUnreadableArgs = 0;
    // …and the abandoned attempt's TERMINAL metadata (codex P2): a clean replay
    // would otherwise publish the dead attempt's timeoutPhase / providerStarted /
    // aborted at its own final, describing a run the user never sees.
    this.diagTimeoutPhase = null;
    this.diagProviderStarted = null;
    this.diagAborted = false;
    this.sawYielded = false;
    this.armRecv(now);
  }

  private armRecv(now: number): void {
    if (this.finalized) {
      return;
    }
    if (this.humanWaitPending()) {
      // A tool is waiting on a HUMAN (G-21). Keep-alive traffic — heartbeats,
      // health frames — would otherwise re-arm the 240 s silence budget, which
      // then fires long before the approval wait and closes the turn as a
      // recv_timeout instead of naming what it was waiting for (codex P2).
      this.deadlines.delete("recv");
      return;
    }
    const budget = this.compactionPending ? COMPACTION_RECV_TIMEOUT : BASE_RECV_TIMEOUT;
    this.deadlines.set("recv", now + budget);
  }

  private arm(name: string, deadline: number): void {
    this.deadlines.set(name, deadline);
  }

  private clearWait(name: string): void {
    this.deadlines.delete(name);
  }

  /** Emit one `widget` event per view per turn, when this socket declared widgets. */
  private noteWidget(widget: WidgetDescriptor, origin: WidgetOrigin, events: BridgeEvent[]): void {
    if (!this.widgetsEnabled) return;
    const seen = this.widgetViewIds.get(widget.viewId);
    if (seen === "tool" || (seen !== undefined && origin !== "tool")) return;
    // Separate budgets: model-written carriers can never crowd out the turn's own
    // `show_widget` results (the only ones that register a view).
    const spent = origin === "tool" ? this.toolWidgets : this.otherWidgets;
    if (spent >= MAX_WIDGET_PARTS_PER_TURN) return;
    this.widgetViewIds.set(widget.viewId, origin);
    if (origin === "tool") this.toolWidgets++;
    else if (seen === undefined) this.otherWidgets++;
    events.push({ type: EVENT_WIDGET, widget, origin, runId: this.currentRunId });
  }

  /** The `{type:"canvas"}` parts of a chat message. MCP-App, node-panel, strict and
   *  unmanaged previews are refused by `widgetFromPreview` (named reasons, tested). */
  private collectCanvasParts(message: Json, events: BridgeEvent[]): void {
    if (!this.widgetsEnabled || !isObject(message) || !Array.isArray(message.content)) return;
    for (const part of message.content) {
      if (!isObject(part) || part.type !== "canvas") continue;
      const verdict = widgetFromPreview(previewFromChatPart(part));
      if (verdict.ok) this.noteWidget(verdict.widget, "canvas", events);
    }
  }

  /** The `[embed]` shortcodes of the reply text, as widget carriers. The TEXT is left
   *  exactly as the gateway sent it: the stored reply keeps its shortcodes, so a reply
   *  made only of one is not an empty reply, and one Atrium will not render stays
   *  readable. The SPA hides a shortcode at render time only when the message carries
   *  the widget it names (src/chat/widgets/shortcodes.ts). */
  private collectShortcodeWidgets(text: string, events: BridgeEvent[]): void {
    if (!this.widgetsEnabled || !text) return;
    for (const preview of extractCanvasShortcodes(text).previews) {
      const verdict = widgetFromPreview(preview);
      if (verdict.ok) this.noteWidget(verdict.widget, "shortcode", events);
    }
  }

  private hasRealContent(): boolean {
    return Boolean(
      // The run's text is its text — no prose rule weighs it.
      this.hasVisibleToolText || this.text || this.recordedContent,
    );
  }

  // -- sanitization wrappers (never leak server paths to the browser) -------

  private safeSanitizeText(text: string): string {
    return sanitizeDisplay(text, this.sessionKey);
  }

  /**
   * The ONE tool argument that becomes VISIBLE REPLY TEXT.
   *
   * `sessions_yield.acknowledgment` is the sentence a handing-off parent writes
   * for the reader, and the sink promotes it into the bubble when the turn is
   * otherwise silent. Every other route to the bubble passes through
   * `safeSanitizeText`; this one arrived straight from the tool call's arguments
   * and did not — so a `MEDIA:` directive or an absolute
   * `/home/node/.openclaw/...` path written into it reached the browser verbatim,
   * and a dropped directive would have printed a dead link beside a real
   * attachment.
   *
   * NARROW ON PURPOSE. Sanitizing the whole tool input would also rewrite paths
   * the sink CORRELATES on (`noteTurnArtifacts` reads the call's arguments to
   * learn which files this turn produced) — a display fix that silently changed
   * ownership detection. Only the field that is displayed as prose is treated as
   * prose.
   */
  private sanitizeYieldAcknowledgment(input: unknown): unknown {
    if (input === null || typeof input !== "object" || Array.isArray(input)) {
      return input;
    }
    const args = input as Record<string, unknown>;
    const ack = args.acknowledgment;
    if (typeof ack !== "string" || ack === "") return input;
    return { ...args, acknowledgment: this.safeSanitizeText(ack) };
  }

  private safeSanitizeFrame(frame: Json): Json {
    try {
      return sanitizeFrame(frame, { mediaSessionKey: this.sessionKey });
    } catch (err) {
      if (err instanceof MediaConfigurationError) {
        // Cannot build signed media links; forward without the raw frame's
        // content rather than leaking a server path.
        return { event: isObject(frame) ? frame.event : undefined, payload: { sanitized: false } };
      }
      throw err;
    }
  }
}

/** Where `prefix` ends inside `text` when `text` starts with it up to whitespace (runs
 *  of whitespace compare equal, as the gateway's separators may differ from a stored
 *  copy), or null. Linear; no regex. */
export function prefixEndIgnoringSpace(text: string, prefix: string): number | null {
  const isSpace = (c: string): boolean => c === " " || c === "\n" || c === "\t" || c === "\r";
  let i = 0;
  let j = 0;
  while (j < prefix.length && isSpace(prefix[j]!)) j++;
  while (i < text.length && isSpace(text[i]!)) i++;
  while (j < prefix.length) {
    const pc = prefix[j]!;
    if (isSpace(pc)) {
      while (j < prefix.length && isSpace(prefix[j]!)) j++;
      if (j === prefix.length) break;
      if (i >= text.length || !isSpace(text[i]!)) return null;
      while (i < text.length && isSpace(text[i]!)) i++;
      continue;
    }
    if (i >= text.length || text[i] !== pc) return null;
    i++;
    j++;
  }
  return i;
}
