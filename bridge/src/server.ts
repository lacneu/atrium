// Inbound HTTP endpoint: Convex -> bridge.
//
// `convex/bridge.ts` dispatch POSTs a pending user turn to `POST /send`. The
// request shape and auth are DICTATED by convex/bridge.ts (source of truth):
//   headers: { Authorization: <BRIDGE_SHARED_SECRET> }   // raw, NO "Bearer "
//   body:    { chatId, openclawChatId, text, clientMessageId, attachments }
//
// On a valid request we:
//   1. resolve (or lazily create) the per-session OpenClaw connection + run
//      manager for `openclawChatId`,
//   2. patch verboseLevel=full once per connection (sticky server-side),
//   3. chat.send with an idempotencyKey derived from clientMessageId,
//   4. learn the ack runId and beginTurn() so the normalizer admits this run.
//
// SECURITY: the shared secret is compared in CONSTANT TIME; the body is size-
// limited before parsing. We never echo gateway/filesystem detail to the caller.

import type { PresendDescribeOutcome } from "./core/pressure-telemetry.js";
import { assertSupportedGateway } from "./providers/openclaw/version-floor.js";
import {
  CanvasViewCache,
  fetchCanvasView,
  isWidgetViewId,
} from "./providers/openclaw/canvas-view.js";

import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";
import { randomUUID, timingSafeEqual } from "node:crypto";

import type { BridgeConfig, SharedConfig } from "./config.js";
import { deviceTokenPromotion } from "./core/device-token-promotion.js";
import {
  connectUserHeader,
  humanConnectIdentity,
  systemConnectIdentity,
} from "./providers/openclaw/connect-identity.js";
import { SpeakerPool } from "./providers/openclaw/speaker-pool.js";
import { presentedIdentity } from "./providers/openclaw/gateway-identity.js";
import {
  isSessionPermissionMode,
  readSessionAccess,
  type SessionPermissionMode,
} from "./providers/openclaw/session-access.js";
import {
  PermissionModeNotAppliedError,
  enforcePermissionMode,
  parsePermissionModeChoice,
  type PermissionEnforcement,
  type PermissionModeChoice,
} from "./providers/openclaw/permission-mode.js";
import {
  KnowledgePolicyNotAppliedError,
  enforceKnowledgePolicy,
  desiredOverride,
  knowledgeChatSendGate,
  knowledgeGuard,
  KNOWLEDGE_DISCOVERY_BUDGET_MS,
  KNOWLEDGE_PROBE_BUDGET_MS,
  readKnowledgeBaseline,
  readSessionPolicy,
  choiceSelection,
  noteAppliedKnowledgeRevision,
  noteKnowledgeRevision,
  parseKnowledgeChoice,
  withKnowledgeLock,
  type SessionKnowledgeGuard,
  parseKnowledgeDefaultBody,
  performKnowledgeDefaultOp,
  probeKnowledgeForAgents,
  readKnowledgeOverride,
  type KnowledgeChoice,
  type KnowledgeEnforcement,
  type KnowledgeOverride,
  type KnowledgeProbe,
  type KnowledgePolicyFailure,
  type PolicySnapshotView,
} from "./providers/openclaw/knowledge-policy.js";
import {
  NO_CONVERSATION_CHOICE,
  chatSendFrameBytes,
  issueChatSend,
  wasWithheldBeforeSend,
  type ChatSendGate,
} from "./providers/openclaw/chat-send.js";
import { settleHeldInputAck } from "./providers/openclaw/chat-send-ack.js";
import { isSessionVisibilityRefusedText } from "./core/failure-classifier.js";
import { sessionPatchNeedsAdmin } from "./providers/openclaw/session-patch-scope.js";
import {
  GatewayAnsweredError,
  idempotencyKey,
  OpenClawConnection,
} from "./providers/openclaw/openclaw-client.js";
import { buildMediaFetcher } from "./core/media-fetcher-provider.js";
import {
  chatAbortParams,
  projectedAbortTarget,
  projectedStopRun,
  sessionsAbortParams,
  chatHistoryParams,
  sessionsGetParams,
  talkClientCloseParams,
  talkClientCreateParams,
  talkToolCallParams,
  taskGetParams,
  taskListParams,
  ttsParams,
} from "./core/rpc-params.js";
import {
  TALK_CALL_HOLD_MS,
  TALK_DIRECT_HOLD_MS,
  TALK_OFFER_MAX_SDP_BYTES,
  TALK_PENDING_HOLD_MS,
  TalkRelayRegistry,
  isGatewayRelativeOffer,
  relayTalkOffer,
} from "./core/talk-relay.js";
import {
  REHYDRATION_MAX_FILL,
  composedPromptFits,
  historyCharsThatFit,
  sessionFill,
  sessionFillDetail,
  type SessionFillSource,
} from "./core/context-budget.js";
import {
  COMPACT_TIMEOUT_MS,
  ContextBlockedError,
  compactBudget,
  presendAction,
  requiresCompaction,
  sendAfterCompaction,
  type PresendAction,
} from "./core/presend-guard.js";
import {
  bucketCompactionReason,
  compactRefusalFromAnswer,
  isPermanentCompactionRefusal,
  isTransientCompactionRefusal,
} from "./core/compaction-verdict.js";

/**
 * What the pre-send guard did, for the bridge log + the (content-free) rehydrate
 * trace. Enums and one integer percent — no gateway string ever reaches it.
 */
interface PresendReport {
  action: PresendAction;
  fillPct: number | null;
  fillSource: SessionFillSource | null;
  compactOutcome:
    | "not_needed"
    | "compacted"
    | "refused"
    | "error"
    | "unknown"
    | "skipped_busy"
    | "skipped_known_refusal"
    | "skipped_no_budget";
  /** Bucketed class of the gateway's refusal reason (never its text). */
  compactReasonClass?: string;
  /** The send was WITHHELD. The only value in this report that changes an outcome. */
  blocked: boolean;
}
import {
  PRE_SEND_DEADLINE_MS,
  assertBeforeSendDeadline,
} from "./core/dispatch-deadline.js";
import {
  answeredRefusalShape,
  classifyGatewayError,
  LOST_RESPONSE_CODES,
  faultDomain,
} from "./core/dispatch-errors.js";
import { claimTalkRun, observeFinalize } from "./core/talk-consult.js";
import { RunManager } from "./providers/openclaw/run-manager.js";
import {
  explicitQueueMode,
  isFollowUpChoice,
  liveRunIds,
  runProvenOver,
  readSessionRunFacts,
  resolveFollowUpMode,
  resolveServerQueueMode,
  type FollowUpChoice,
  type GatewayQueueMode,
  type SessionRunFacts,
} from "./providers/openclaw/follow-up-mode.js";
import {
  FRAME_ENVELOPE_OVERHEAD_BYTES,
  base64FitsFrame,
  firstOversizedAttachment,
  type AttachmentCeilings,
} from "./core/attachment-limits.js";
import {
  parseInboundConfig,
  type InboundInstanceConfig,
  type MediaMode,
} from "./core/instance-config.js";
import {
  buildFilesReceivedBlock,
  logInboundRefusal,
  stageInboundReferences,
  type InboundMediaConfig,
  type InboundReference,
} from "./core/inbound-media.js";
import { applyMediaDeliveryInjection } from "./core/outbound-delivery.js";
import { isGatewayCommandText } from "./core/gateway-command.js";
import {
  buildSessionKey,
  talkSessionOwner,
  safeSessionPart,
  sessionSegmentOf,
} from "./providers/openclaw/session-keys.js";
import {
  transcriptEntryCount,
  extractLatestAssistantReply,
} from "./providers/openclaw/history-recovery.js";
import { summarizeLosslessReply } from "./core/lossless-summary.js";
import {
  HermesTurnRegistry,
  performHermesSend,
  performHermesAbort,
  applyDurableSessionDrop,
  hermesAbortResponseBody,
  performHermesReset,
  performHermesAgentFilesOp,
  performHermesCronList,
  performHermesCronManage,
  discoverHermesAgents,
} from "./providers/hermes/dispatch.js";
import { readHermesGatewayVersion } from "./providers/hermes/ws-turn.js";
import {
  buildGatewayCronPatch,
  normalizeCronJobDetail,
  normalizeCronRunEntries,
  parseCronManagePatch,
  RUNS_LIMIT_MAX,
  type CronJobDetail,
  type CronManagePatch,
  type CronRunEntry,
} from "./core/cron-manage.js";

import { validateSharedFs } from "./core/media-validate.js";
import {
  gatewayHostOf,
  type HealthRegistry,
  type HealthSnapshot,
  type TargetHealth,
  type TargetRef,
} from "./core/health.js";
import {
  hermesCapabilitiesFor,
  BRIDGE_VERSION,
  COMPAT_MANIFEST,
  PROTOCOL_VERSION,
  mediaDeliveryPoisonReason,
  resolveCapabilities,
  resolveCapabilitiesFor,
  HERMES_RANGE,
  parseVersion,
  EXPECTED_PERMISSION_MODE_SINCE,
  gatewayAtLeast,
  COMPACTION_CHECKPOINTS_RETIRED_IN,
  TASKS_RPC_RETIRED_IN,
  REHYDRATE_WITH_ATTACHMENTS_SINCE,
  TRANSCRIPT_PROJECTION_SINCE,
  DISCARD_PENDING_INPUT_SINCE,
  openClawInlineWidgetsEnabled,
} from "./compat.js";
import { INLINE_WIDGETS_CAP } from "./providers/openclaw/widgets.js";
import {
  COVERAGE_SUMMARY,
  DRIFT_VENDORED_VERSION,
  protocolDrift,
} from "./providers/openclaw/protocol-drift.js";
import type { ConvexWriter, RehydrateTraceArgs } from "./convex-writer.js";
import type { ConfigIssue } from "./core/credential-resolver.js";
import type {
  BridgeSession,
  SessionRouting,
  LiveTarget,
  InstanceBundle,
} from "./session.js";
import {
  artifactCopyEnvOf,
  buildArtifactCopier,
  gatewayNameFor,
  SessionDisplaceRefusedError,
  SessionRegistry,
  transcriptReaders,
} from "./session.js";
import { readFilesToCopy, TranscriptShadow, type TranscriptCursor } from "./providers/openclaw/transcript-shadow.js";
import {
  describeSession,
  describeSessionAnswer,
  publishDescribedSession,
  publishSessionMeta,
  selectBudgetAssessment,
} from "./providers/openclaw/models-roster.js";
import {
  ensureSessionRestored,
  readArchiveState,
} from "./core/session-archive.js";
import {
  AGENT_FILE_NAMES,
  defaultsApplied,
  extractAgentDefaults,
  parseAgentFilesBody,
  parseConfigDefaultsBody,
  performAgentFilesOp,
  performConfigDefaultsOp,
  type ConfigDefaultsBody,
  type GatewayRequester,
} from "./conf.js";
import {
  parseRespondBody,
  respondHermes,
  respondOpenClaw,
  respondPayload,
  type RespondOutcome,
} from "./agent-request-respond.js";
import { errForLog } from "./core/log-safe-error.js";
import { liveTextIsTail } from "./providers/openclaw/normalizer.js";

/** The widget-document relay's cache and concurrency bound (one per bridge process). */
const canvasViewCache = new CanvasViewCache();

/** Per-chat OpenClaw knob intent (reasoning/model/speed). Non-secret. */
interface SessionSettings {
  thinkingLevel?: string | null;
  model?: string | null;
  /**
   * Speed knob (`sessions.patch {fastMode}`; OpenAI serviceTier under the
   * hood). ⚠ `false` is a VALID value to apply — presence is checked with
   * `!== undefined`, NEVER a falsy check like the string knobs above.
   */
  fastMode?: boolean;
  /**
   * The session's reasoning VISIBILITY (`sessions.patch {reasoningLevel}`, 0.103.0):
   * whether the conversation shows the model's reasoning, decided by Convex
   * (convex/lib/reasoningDisplay.ts) and applied before every turn like the other knobs.
   * Admin-scoped upstream (session-patch-scope.ts: not in the write set).
   */
  reasoningLevel?: "on" | "off";
  /**
   * Overrides to UNSET on the gateway (`sessions.patch {<field>: null}` —
   * verified 6.5: null REMOVES the override from the session store). Persisted
   * INSIDE the intent by the app (P2-4) so an unset survives a bridge outage
   * exactly like a set: the per-turn re-apply repairs it. STRICT allowlist.
   */
  clears?: ClearableField[];
}

/**
 * Per-chat overrides `/patch` can UNSET (sessions.patch `{<field>: null}` —
 * verified 6.5: null REMOVES the override from the session store). STRICT
 * allowlist: a clears entry outside this list rejects the whole body.
 */
const CLEARABLE_FIELDS = ["thinkingLevel", "model", "fastMode"] as const;
type ClearableField = (typeof CLEARABLE_FIELDS)[number];

/**
 * Per-turn routing resolved by Convex and carried in EVERY body. `agentId` and
 * `canonical` are REQUIRED — there is deliberately NO env fallback (a fallback to
 * a static agent id is exactly the "Agent <env-id> no longer exists" prod bug).
 * `instanceName` (optional) is checked against the bridge's declared instance.
 */
interface BodyRouting {
  agentId: string;
  canonical: string;
  /**
   * The string that NAMES this person to the gateway, when it differs from the
   * routing key. Convex resolves it from the instance's `identitySource`.
   *
   * Separate from `canonical` on purpose: the canonical is a SEGMENT of the gateway
   * session key, so it must never move — an operator changing how people are named
   * would otherwise give every conversation a brand-new gateway session and lose its
   * history. Absent ⇒ the canonical, which is what every instance sent before this
   * existed and what a token-mode instance never uses at all.
   */
  gatewayUser?: string;
  instanceName: string | null;
  /**
   * The conversation's inline-widget wish as Convex decided it for this route
   * (`getChatRouting.inlineWidgets`). On a route other than `/send` it only says what
   * the socket must declare IF this route has to open it — it never re-keys an open
   * socket (see SessionRouting.widgetsAtCreate). Absent ⇒ an older Convex: creation
   * inherits the wish of the chat's previous socket.
   */
  widgetsWish?: boolean;
}

interface SendBody extends BodyRouting {
  chatId: string;
  /**
   * People this turn names, by CANONICAL — Atrium's stable key for a person.
   * The gateway wants its own profile ids, which only this process can resolve
   * (`users.mentionable`), so the mapping happens here and nowhere else.
   * Offsets are UTF-16 code units into `text`, already shifted past anything
   * Convex composed ahead of it.
   */
  mentions?: Array<{ canonical: string; start: number; end: number }>;
  /**
   * A group conversation's PARTICIPANT, by gateway name, when their turn is to
   * reach the gateway as theirs (trusted-proxy, `participantIdentity: "self"`).
   * Absent ⇒ the conversation's socket (the owner's) sends, as always.
   */
  speakerGatewayUser?: string;
  /**
   * That participant's Atrium key (routing canonical): the name their speaker
   * socket presents instead when `speakerGatewayUser` cannot travel in the identity
   * header — the same fallback as the conversation's own socket (gatewayNameFor).
   */
  speakerCanonical?: string;
  /**
   * The session permission mode the READER was shown when they sent — `null` for
   * "none set on the session", absent for "not known" (no guard). Forwarded as
   * `chat.send.expectedPermissionMode`: a mode changed on the gateway since (the
   * Control UI, another client) makes the send fail before anything runs, instead of
   * a turn going out under permissions the person did not see.
   */
  expectedPermissionMode?: SessionPermissionMode | null;
  /**
   * The conversation OWNER's permission-mode choice (Convex `chats.permissionModeChoice`),
   * put on this turn's session before `chat.send` (permission-mode.ts). When present, the
   * guard is the mode APPLIED, not `expectedPermissionMode` (Convex sends none then).
   * Absent ⇒ nobody chose: nothing is applied, exactly as before.
   */
  permissionModeChoice?: PermissionModeChoice;
  /** Convex's authorization for a `full` choice: the owner is an Atrium administrator.
   *  Anything but `true` refuses `full` here, whichever socket could carry it. */
  permissionModeFullAuthorized?: boolean;
  /** The instance has Atrium manage execution permissions (`instances.managePermissionModes`,
   *  re-read by Convex at THIS dispatch). Anything but `true`: nothing is applied — the
   *  gateway's operator decides, and the guard is Convex's, exactly as before. */
  permissionModesManaged?: boolean;
  /** Inline widgets for THIS turn: the instance switch AND the conversation override,
   *  decided by Convex at dispatch (`lastGateBeforeSend`). `true`/`false` only; absent
   *  (an older Convex) ⇒ `false` — the socket then declares no `inline-widgets`, which
   *  is the behaviour before widgets existed. */
  inlineWidgets?: boolean;
  /**
   * The conversation OWNER's knowledge choice for THIS turn's agent (Convex
   * `chatKnowledgeChoices`), put on the session before `chat.send`
   * (providers/openclaw/knowledge-policy.ts). Absent ⇒ nobody chose: nothing is touched.
   */
  knowledgeChoice?: KnowledgeChoice;
  /** The choice's revision, echoed back so Convex records the outcome for it only. */
  knowledgeRevision?: number;
  openclawChatId: string | null;
  /** A session this chat LOST a reply on, for ONE read-only harvest (G-47). Parsed here or
   *  it never crosses the HTTP boundary — the whole feature ran only in tests until a review
   *  pass noticed this hop rebuilt the body without it. */
  recoverableSession: {
    session: string;
    messageId: string;
    instanceName?: string | null;
  } | null;
  text: string;
  clientMessageId: string;
  /** THE SEND IDENTITY Convex computed for this dispatch (convex/lib/sendIdentity.ts):
   *  used as the gateway `idempotencyKey` when this bridge's own derivation from the
   *  session it actually sends to agrees. Absent on an older Convex. */
  sendId?: string;
  /** Where this session's last transcript read stopped (redesign phase 1, shadow). */
  transcriptCursor?: { sessionId: string; deltaCursor: string };
  /** TRANSCRIPT PROJECTION `on` (phase 3): the person's explicit choice for a send made
   *  while the agent works (`steer` | `interrupt`; `queue` never reaches the bridge — it
   *  waits in Convex). Absent = the gateway's own mode. */
  followUpMode?: FollowUpChoice;
  /** TRANSCRIPT PROJECTION `on`: the conversation's assistant bubble Convex still shows
   *  STREAMING on this session, and its run — what a restarted bridge resumes when the
   *  gateway still runs it (CU-22). */
  liveBubble?: LiveBubble;
  /** The user message id for this turn (excluded from re-hydration history). */
  messageId: string | null;
  /** Provider-session reset epoch (chats.providerResetCount at dispatch) —
   *  echoed by the Hermes post-ACK session bind so Convex refuses a bind that
   *  raced a /reset. Null on an old Convex (bind stays unguarded). */
  providerResetCount: number | null;
  /** The OUTBOX id of this dispatch — echoed as the `openclaw.rehydrate` trace's
   *  correlationId (`chatId:outboxId`), the obs-MCP join key. Null on an old Convex. */
  outboxId: string | null;
  /** How long this dispatch had ALREADY been pending when Convex sent the POST (a
   *  DURATION — no shared clock). Added to our own elapsed time by the pre-send
   *  deadline. 0 on an old Convex that does not report it. */
  dispatchAgeMs: number;
  /** The agent this turn SWITCHED AWAY FROM (null = not an agent switch) — non-secret
   *  names, echoed into the rehydrate trace + anomaly. From Convex's beginTurnRouting. */
  switchedFromAgentId: string | null;
  switchedFromInstanceName: string | null;
  /** The user's reasoning/model overrides, re-applied before chat.send. */
  sessionSettings: SessionSettings | null;
  /** INLINE (model-native / non-shared-fs) attachments: base64 in the WS frame. */
  attachments?: unknown;
  /**
   * REFERENCE (tool-read, shared-fs) attachments: a short-lived getUrl the bridge
   * STREAMS to the shared inbound dir, then path-references in `[FICHIERS REÇUS]`.
   */
  referenceAttachments: InboundReference[];
  /**
   * Per-instance NON-secret config (Convex resolves it from `instances.config`).
   * Hot-consumed: mediaMode/mediaMaxMb feed the MediaFetcherProvider, rehydration
   * gates re-hydration. `null` (old Convex / absent) → bridge env defaults.
   */
  config: InboundInstanceConfig | null;
}

/** Inbound body for the immediate knob write-back (`POST /patch`). */
interface PatchBody extends BodyRouting {
  chatId: string;
  openclawChatId: string | null;
  /**
   * The COMPLETE per-chat intent (sets + `clears`), nested exactly like the
   * `/send` body carries it — never flat partial fields, never a top-level
   * `clears` (one source of truth, P2-4).
   */
  sessionSettings: SessionSettings;
}

/** Inbound body for applying the conversation's permission-mode choice NOW
 *  (`POST /permission-mode`). Routed like `/patch`: the session the next turn uses. */
interface PermissionModeBody extends BodyRouting {
  chatId: string;
  openclawChatId: string | null;
  choice: PermissionModeChoice;
  /** Convex's authorization for `full` (the owner is an Atrium administrator). */
  fullAuthorized: boolean;
  /** The instance has Atrium manage permissions (re-read by Convex for this call). */
  managed: boolean;
}

/** Inbound body for a session reset (`POST /reset`). */
interface ResetBody extends BodyRouting {
  chatId: string;
  openclawChatId: string | null;
  /** PANEL resets only (never a regenerate's chained reset): refuse with 409
   *  turn_active when a turn is LIVE on this chat at execution time — the
   *  bridge is the only place that knows atomically; the Convex-side busy
   *  checks are schedule-time and race the send path (codex P1, pass 8). */
  refuseIfActive: boolean;
}

/** Constant-time string compare that does not leak length via early return. */
function constantTimeEqual(a: string, b: string): boolean {
  const ab = Buffer.from(a, "utf8");
  const bb = Buffer.from(b, "utf8");
  if (ab.length !== bb.length) {
    // Still run a comparison to avoid trivially leaking the length difference.
    timingSafeEqual(ab, ab);
    return false;
  }
  return timingSafeEqual(ab, bb);
}

/** Thrown by `readBody` when the body exceeds the cap (mapped to a clean 413). */
export class BodyTooLargeError extends Error {
  constructor() {
    super("payload too large");
    this.name = "BodyTooLargeError";
  }
}

/**
 * Read the request body up to `maxBytes`, rejecting anything larger. On
 * overflow we STOP buffering and reject, but deliberately do NOT `destroy()` the
 * socket: tearing it down before the handler writes the 413 made the client
 * (Convex `fetch`) see an ECONNRESET — surfaced as a misleading
 * `BRIDGE_UNREACHABLE` instead of an honest "too large". We drain the rest with
 * `resume()` so the response flushes cleanly; the cap itself bounds memory.
 */
function readBody(req: IncomingMessage, maxBytes: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let over = false;
    req.on("data", (chunk: Buffer) => {
      if (over) return;
      total += chunk.length;
      if (total > maxBytes) {
        over = true;
        chunks.length = 0; // release the buffered prefix
        req.resume(); // drain remaining bytes without buffering
        reject(new BodyTooLargeError());
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (!over) resolve(Buffer.concat(chunks).toString("utf8"));
    });
    req.on("error", reject);
  });
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, { "Content-Type": "application/json" });
  res.end(payload);
}

/**
 * Extract the per-turn routing. `agentId` + `canonical` are REQUIRED (returns
 * null if absent) — no env fallback, by design (see BodyRouting). `instanceName`
 * is optional. Exported for tests.
 */
export function parseBodyRouting(
  obj: Record<string, unknown>,
): BodyRouting | null {
  const str = (v: unknown): string | null =>
    typeof v === "string" && v.length > 0 ? v : null;
  const agentId = str(obj.agentId);
  const canonical = str(obj.canonical);
  if (!agentId || !canonical) return null;
  // Named explicitly, because this function REBUILDS the routing field by field: a
  // field it does not name is dropped in silence — the exact way `mentions` was
  // lost for every turn until 2026-09-12.
  const gatewayUser = str(obj.gatewayUser);
  return {
    agentId,
    canonical,
    ...(gatewayUser === null ? {} : { gatewayUser }),
    instanceName: str(obj.instanceName),
    ...(typeof obj.inlineWidgets === "boolean" ? { widgetsWish: obj.inlineWidgets } : {}),
  };
}

/**
 * M2 guard: when the bridge DECLARES the instance it serves
 * (OPENCLAW_INSTANCE_NAME), refuse a body that claims a DIFFERENT one — a Convex
 * routing misconfig must fail LOUDLY rather than answer from the wrong gateway.
 * Skipped (returns false) when the bridge declares no instance, or the body omits
 * one (cannot compare). Exported for tests.
 */
export function isInstanceMismatch(
  servedInstance: string | null,
  bodyInstanceName: string | null,
): boolean {
  return (
    servedInstance !== null &&
    bodyInstanceName !== null &&
    bodyInstanceName !== servedInstance
  );
}

/** What /resume needs to know about the chat's live socket (null: none, or closed). */
export interface ResumeLiveView {
  sessionKey: string;
  instanceName: string;
  turnActive: boolean;
  turnFinalizing: boolean;
  activeRunIds: string[];
  currentMessageId: string | null;
  /** The socket carries other work (a send awaiting its ACK, a stash, a call…). */
  busy: boolean;
  /** The session's reconciler is on, with its session-event subscription (Codex pass 5).
   *  Not a proof that it will see the run's end — its reads may have failed meanwhile
   *  (Codex pass 6): a listening socket gets a coalesced read on each cycle. */
  listening: boolean;
}

function liveSessionView(
  s:
    | {
        sessionKey: string;
        instanceName: string;
        connection: { isClosed: boolean };
        runManager: ResumeRunView;
        busyReason(now: number): string | null;
        transcriptShadow?: { active: boolean };
      }
    | undefined,
): ResumeLiveView | null {
  if (s === undefined || s.connection.isClosed) return null;
  return {
    listening: s.transcriptShadow?.active === true,
    sessionKey: s.sessionKey,
    instanceName: s.instanceName,
    turnActive: s.runManager.turnActive,
    turnFinalizing: s.runManager.turnFinalizing,
    activeRunIds: s.runManager.activeRunIds,
    currentMessageId: s.runManager.currentMessageId,
    busy: s.busyReason(Date.now()) !== null,
  };
}

interface ResumeRunView {
  turnActive: boolean;
  turnFinalizing: boolean;
  activeRunIds: string[];
  currentMessageId: string | null;
}

/** The turn this process drives IS the orphaned bubble's: same run, or same bubble. */
function driveTheBubble(rm: ResumeRunView, bubble: { messageId: string; runId: string }): boolean {
  return rm.activeRunIds.includes(bubble.runId) || rm.currentMessageId === bubble.messageId;
}

/**
 * CU-22 /resume, decided before any acquire. "stale": the request no longer names the
 * chat's session (Convex's key differs from the routing's, or the live socket is bound
 * to another session/instance, or drives another run, or carries other work) — answer
 * not-resumed and touch nothing. "resumed": this process already drives that very
 * bubble. "proceed": no live socket, or an idle one on exactly that session. Exported
 * for tests.
 */
/**
 * A FOLLOWED bubble (a listening reconciler, no turn driving it) on a reconciliation cycle
 * (Codex pass 6): ask that reconciler for ONE read of the gateway's state. Coalesced — a
 * read in flight takes it as its next one — and off the turn's lane (the reconciler never
 * writes a bubble directly; its read goes through the projection). Its failure is retried by
 * the reconciler, then by the next cycle. Exported for tests.
 */
export function followWithRead(session: { transcriptShadow?: { requestRead(reason: string): void } } | undefined): void {
  session?.transcriptShadow?.requestRead("cycle");
}

/**
 * What the chat's live socket already says about the bubble, before anything is acquired
 * or read (Codex pass 5 — the periodic reconciliation asks about every projected bubble
 * still streaming, so a bubble someone already follows must cost nothing):
 *   - `resumed`: the socket's turn drives this bubble — live frames are its proof;
 *   - `followed`: the socket is on the bubble's session with its reconciler listening, but
 *     no turn here drives it: the caller asks that reconciler for ONE coalesced read of the
 *     gateway's state (`followWithRead`) — never "nothing to do", since a listener whose
 *     reads failed would otherwise hold the bubble for ever (Codex pass 6);
 *   - `busy`: the socket carries other work right now — a TEMPORARY refusal, asked again;
 *   - `foreign`: the chat's socket serves another session or instance — the bubble's own
 *     session is read apart (`readBubbleSessionApart`);
 *   - `stale`: the request no longer matches the routing (another session key);
 *   - `proceed`: nobody follows it here — acquire and read the gateway's state.
 */
export function resumePreflight(
  live: ResumeLiveView | null,
  want: { sessionKey: string; instanceName: string; requestedSessionKey: string | null },
  bubble: { messageId: string; runId: string },
): "stale" | "busy" | "followed" | "resumed" | "foreign" | "proceed" {
  if (want.requestedSessionKey !== null && want.requestedSessionKey !== want.sessionKey) {
    return "stale";
  }
  if (live === null) return "proceed";
  // The chat's socket serves ANOTHER session or instance (a per-turn routed conversation
  // moved on): the bubble's own session is read apart, never through — nor by moving —
  // that socket (Codex pass 7).
  if (live.sessionKey !== want.sessionKey || live.instanceName !== want.instanceName) {
    return "foreign";
  }
  if (live.turnActive || live.turnFinalizing) {
    if (driveTheBubble(live, bubble)) return "resumed";
    return live.listening ? "followed" : "busy";
  }
  if (live.listening) return "followed";
  return live.busy ? "busy" : "proceed";
}

/** How long a /resume whose run the gateway no longer runs waits for the transcript read
 *  that settles its bubble before answering (Convex's request waits 30 s). */
export const RESUME_SETTLE_READ_BUDGET_MS = 15_000;

/** What a /resume found (0.102.1): the gateway still runs the bubble's run (`resumed`),
 *  it said it no longer does (`not_running`), or nothing could be read (`unknown`). */
export type ResumeOutcome = "resumed" | "not_running" | "unknown";

/** The /resume answer Convex reads (stuckStreams.resumeVerdict). Without asking the
 *  gateway: `followed` (a live socket already listens), `busy` (the chat's socket or its
 *  send gate is taken right now — temporary), `stale` (the request no longer matches).
 *  Exported for tests. */
export function resumeAnswerBody(
  outcome: ResumeOutcome | "stale" | "busy" | "followed",
): {
  ok: true;
  resumed: true;
} | { ok: true; resumed: false; reason: Exclude<ResumeOutcome, "resumed"> | "stale" | "busy" | "followed" } {
  return outcome === "resumed" ? { ok: true, resumed: true } : { ok: true, resumed: false, reason: outcome };
}

/**
 * The CU-22 resume itself, once admitted — the Control UI's reconnect hydration
 * (ui/src/pages/chat/chat-history-hydration.ts:195-243 at v2026.9.33): the gateway's
 * state decides. Still running (`inFlightRun` / `activeRunIds`) on a socket that is still
 * the chat's: the turn is picked up on the bubble and the reconciler switched on. No
 * longer running — PROVEN over by the session's facts, `runProvenOver`: the reconciler is
 * switched on too and ONE read of the transcript is
 * awaited (bounded) — its idle fact settles the bubble from the run's rows, the path every
 * run end takes — before answering; Convex closes only what that read left streaming.
 * No proof either way, or unreadable state: `unknown` — Convex leaves the bubble streaming,
 * and the session's reconciler is switched on so the gateway's later proof ends it (Codex
 * pass 3). A socket that moved on: `unknown`, the session left as it was. Exported for tests.
 */
export async function admitResume(
  session: Pick<BridgeSession, "runManager" | "transcriptShadow" | "clock"> &
    Parameters<typeof planProjectedSend>[0],
  chatId: string,
  bubble: { messageId: string; runId: string },
  stillTheChatsSocket: () => boolean,
  settleReadBudgetMs: number = RESUME_SETTLE_READ_BUDGET_MS,
  cursor: TranscriptCursor | null = null,
): Promise<ResumeOutcome> {
  const rm = session.runManager;
  const plan = await planProjectedSend(
    session,
    { chatId, liveBubble: bubble } as SendBody,
    session.clock,
  );
  if (!stillTheChatsSocket()) return "unknown";
  if (rm.turnActive && liveRunIds(plan.facts).includes(bubble.runId)) {
    session.transcriptShadow?.configure({ cursor });
    return "resumed";
  }
  // `not_running` only on a PROOF the run is over (`runProvenOver`): an active session
  // whose exact run set the gateway withheld may be running this very run, and closing it
  // would lose the answer it is about to give (Codex pass 1).
  if (plan.facts === null || rm.turnActive || !runProvenOver(plan.facts, bubble.runId)) {
    // …and the session is LISTENED to before that answer (Codex pass 3): the socket is the
    // chat's, on the bubble's session, so its reconciler goes on with its session-event
    // subscription — the run's terminal frame, a session message, any later read that finds
    // it over then settles the bubble through the projection when the gateway says so, even
    // after Convex has stopped asking. Listening is what ends it; no delay is added.
    session.transcriptShadow?.configure({ cursor });
    return "unknown";
  }
  const shadow = session.transcriptShadow;
  if (shadow === undefined) return "unknown";
  shadow.configure({ cursor });
  // Over by the session's facts — but Convex closes only on the gateway's proof APPLIED
  // (Codex pass 7): one read of the transcript must be read AND posted, which settles the
  // bubble from the run's rows. A read that failed is `unknown`: the bubble stays streaming
  // and the next cycle tries again (the reconciler stays on, listening). The reconciler
  // starts from the store's cursor of the bubble's session when this process holds none
  // (Codex pass 10): a delta, as the Control UI's hydration resumes at its cursor; a
  // `reset` there is answered by the newest page, as it is upstream (Codex pass 11).
  return (await settledRead(shadow, "resume", settleReadBudgetMs)) ? "not_running" : "unknown";
}

/** One transcript read of `shadow`, read and applied within `budgetMs` (false otherwise). */
async function settledRead(
  shadow: Pick<TranscriptShadow, "readNow">,
  reason: string,
  budgetMs: number,
): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return await Promise.race([
    shadow.readNow(reason),
    new Promise<boolean>((resolve) => {
      timer = setTimeout(() => resolve(false), budgetMs);
    }),
  ]).finally(() => clearTimeout(timer));
}

/**
 * Read a bubble's OWN session through a connection of its own, without touching the
 * chat's socket (Codex pass 7). A per-turn routed conversation moves its single socket to
 * the next turn's session (agent A → B) while A's run goes on; when A's run ends, nobody
 * listens to A's session any more. The bubble's session is immutable: the gateway's state
 * of it is read through a connection of the bubble's instance, as the conversation's
 * person (the identity its own socket presents), and applied exactly as a resume would —
 * still running: `unknown` (the next cycle reads again); proven over: one transcript read,
 * read AND applied, settles it (`not_running`); anything else: `unknown`. The connection
 * is closed after; B's socket and lane are never touched. Exported for tests.
 */
export async function readBubbleSessionApart(params: {
  config: BridgeConfig;
  writer: Pick<ConvexWriter, "applyTranscript">;
  chatId: string;
  instanceName: string;
  sessionKey: string;
  gatewayName: string;
  runId: string;
  budgetMs?: number;
  /** The store's cursor of the bubble's session (Codex pass 10): this reader resumes from
   *  it by a delta, never from nothing when the store has read the session before. */
  cursor?: TranscriptCursor | null;
}): Promise<ResumeOutcome> {
  const { config } = params;
  let conn: OpenClawConnection;
  try {
    conn = await OpenClawConnection.connect(
      config.openclawGatewayUrl,
      config.openclawToken ?? "",
      config.deviceIdentity!,
      deviceTokenPromotion(config),
      0,
      humanConnectIdentity(config, params.gatewayName),
      connectUserHeader(config),
    );
  } catch (err) {
    console.error(`[resume] chat=${params.chatId} apart read: no connection:`, errForLog(err));
    return "unknown";
  }
  const shadow = new TranscriptShadow({
    chatId: params.chatId,
    sessionKey: params.sessionKey,
    instanceName: params.instanceName,
    ...transcriptReaders(conn, params.sessionKey),
    apply: async (report) => (await params.writer.applyTranscript?.(report)) ?? undefined,
  });
  try {
    let facts: SessionRunFacts | null = null;
    try {
      const res = await conn.request(
        "chat.history",
        chatHistoryParams({ sessionKey: params.sessionKey, limit: 1, maxChars: 1 }, conn.gatewayVersion),
        SESSION_FACTS_RPC_TIMEOUT_MS,
      );
      facts = readSessionRunFacts((res as { payload?: unknown }).payload);
    } catch (err) {
      console.error(`[resume] chat=${params.chatId} apart read: facts unreadable:`, errForLog(err));
    }
    if (facts === null || !runProvenOver(facts, params.runId)) return "unknown";
    shadow.configure({ cursor: params.cursor ?? null });
    return (await settledRead(shadow, "apart", params.budgetMs ?? RESUME_SETTLE_READ_BUDGET_MS))
      ? "not_running"
      : "unknown";
  } finally {
    shadow.close();
    conn.close();
  }
}

/** Project any inbound body onto the session registry's routing shape. */
function toRouting(
  b: BodyRouting & { chatId: string; openclawChatId: string | null },
  instanceName: string,
): SessionRouting {
  return {
    chatId: b.chatId,
    openclawChatId: b.openclawChatId,
    agentId: b.agentId,
    canonical: b.canonical,
    ...(b.gatewayUser === undefined ? {} : { gatewayUser: b.gatewayUser }),
    instanceName,
    // Creation only: a session operation never re-keys the socket for widgets, but a
    // socket it has to OPEN must declare what the conversation wants (prod 0.91.0).
    ...(b.widgetsWish === undefined ? {} : { widgetsAtCreate: b.widgetsWish }),
  };
}

/**
 * People a turn names, as Convex resolved them: a CANONICAL plus the span it was
 * computed against. Returns undefined when there is nothing usable, so the caller
 * reads "no mentions" rather than an empty list it has to interpret.
 */
function parseSendMentions(
  raw: unknown,
): Array<{ canonical: string; start: number; end: number }> | undefined {
  if (!Array.isArray(raw)) return undefined;
  const out: Array<{ canonical: string; start: number; end: number }> = [];
  for (const entry of raw) {
    if (typeof entry !== "object" || entry === null) continue;
    const m = entry as { canonical?: unknown; start?: unknown; end?: unknown };
    if (typeof m.canonical !== "string" || m.canonical.length === 0) continue;
    if (!Number.isInteger(m.start) || !Number.isInteger(m.end)) continue;
    if ((m.start as number) < 0 || (m.end as number) <= (m.start as number))
      continue;
    out.push({
      canonical: m.canonical,
      start: m.start as number,
      end: m.end as number,
    });
  }
  return out.length > 0 ? out : undefined;
}

export function parseSendBody(raw: string): SendBody | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (typeof parsed !== "object" || parsed === null) {
    return null;
  }
  const obj = parsed as Record<string, unknown>;
  if (typeof obj.chatId !== "string" || typeof obj.text !== "string") {
    return null;
  }
  if (typeof obj.clientMessageId !== "string") {
    return null;
  }
  const routing = parseBodyRouting(obj);
  if (routing === null) return null;
  const sessionSettings = parseSessionSettings(obj.sessionSettings);
  // A malformed clears list poisons the whole body (never silently drop an
  // unset); a missing/empty intent is fine for a send.
  if (sessionSettings === "invalid") return null;
  // Same rule for the knowledge choice: carried but malformed refuses the body — the
  // turn never runs as if nobody had chosen.
  const knowledgeChoice = parseKnowledgeChoice(obj.knowledgeChoice);
  if (knowledgeChoice === "invalid") return null;
  return {
    ...routing,
    chatId: obj.chatId,
    // Named explicitly: this function rebuilds the body field by field.
    ...(typeof obj.speakerGatewayUser === "string" &&
    obj.speakerGatewayUser.length > 0
      ? { speakerGatewayUser: obj.speakerGatewayUser }
      : {}),
    ...(typeof obj.speakerCanonical === "string" && obj.speakerCanonical.length > 0
      ? { speakerCanonical: obj.speakerCanonical }
      : {}),
    // Only a value the gateway accepts: anything else is dropped (no guard) rather
    // than sent, since a malformed guard would refuse the whole turn.
    ...(obj.expectedPermissionMode === null
      ? { expectedPermissionMode: null }
      : isSessionPermissionMode(obj.expectedPermissionMode)
        ? { expectedPermissionMode: obj.expectedPermissionMode }
        : {}),
    // Named explicitly (this parser rebuilds the body): an unknown value is dropped, so
    // the send behaves as if nobody chose — never as a mode nobody chose.
    ...((choice) => (choice === undefined ? {} : { permissionModeChoice: choice }))(
      parsePermissionModeChoice(obj.permissionModeChoice),
    ),
    ...(obj.permissionModeFullAuthorized === true
      ? { permissionModeFullAuthorized: true }
      : {}),
    ...(obj.permissionModesManaged === true ? { permissionModesManaged: true } : {}),
    inlineWidgets: obj.inlineWidgets === true,
    ...(knowledgeChoice === undefined ? {} : { knowledgeChoice }),
    ...(typeof obj.knowledgeRevision === "number" && Number.isInteger(obj.knowledgeRevision)
      ? { knowledgeRevision: obj.knowledgeRevision }
      : {}),
    openclawChatId:
      typeof obj.openclawChatId === "string" ? obj.openclawChatId : null,
    // Both ids REQUIRED and non-empty: a half-formed handle would send the bridge reading a
    // session it cannot attribute, or writing back to a message it cannot name. Malformed →
    // null, and the turn proceeds exactly as it would have.
    recoverableSession: (() => {
      const r = obj.recoverableSession;
      if (typeof r !== "object" || r === null) return null;
      const h = r as {
        session?: unknown;
        messageId?: unknown;
        instanceName?: unknown;
      };
      if (typeof h.session !== "string" || h.session === "") return null;
      if (typeof h.messageId !== "string" || h.messageId === "") return null;
      return {
        session: h.session,
        messageId: h.messageId,
        instanceName:
          typeof h.instanceName === "string" ? h.instanceName : null,
      };
    })(),
    text: obj.text,
    clientMessageId: obj.clientMessageId,
    // Named explicitly (this parser rebuilds the body). Bounded like an upstream run id
    // (`chat-send-request.ts` caps `idempotencyKey` at 128 for goal starts; 256 in
    // `inputRunIds`); anything else is dropped and the key is derived as before.
    ...(typeof obj.sendId === "string" && obj.sendId.length > 0 && obj.sendId.length <= 128
      ? { sendId: obj.sendId }
      : {}),
    ...((c) =>
      c === null ? {} : { transcriptCursor: c })(parseTranscriptCursor(obj.transcriptCursor)),
    // Named explicitly (this parser rebuilds the body): an unknown mode is dropped, so
    // the send follows the gateway's own mode rather than one nobody chose.
    ...(isFollowUpChoice(obj.followUpMode) ? { followUpMode: obj.followUpMode } : {}),
    ...((b) => (b === null ? {} : { liveBubble: b }))(parseLiveBubble(obj.liveBubble)),
    messageId: typeof obj.messageId === "string" ? obj.messageId : null,
    providerResetCount:
      typeof obj.providerResetCount === "number"
        ? obj.providerResetCount
        : null,
    outboxId: typeof obj.outboxId === "string" ? obj.outboxId : null,
    dispatchAgeMs:
      typeof obj.dispatchAgeMs === "number" &&
      Number.isFinite(obj.dispatchAgeMs) &&
      obj.dispatchAgeMs >= 0
        ? obj.dispatchAgeMs
        : 0,
    switchedFromAgentId:
      typeof obj.switchedFromAgentId === "string"
        ? obj.switchedFromAgentId
        : null,
    switchedFromInstanceName:
      typeof obj.switchedFromInstanceName === "string"
        ? obj.switchedFromInstanceName
        : null,
    sessionSettings,
    // WHO THE TURN NAMES. Reconstructed here like every other field, which is
    // exactly why it has to be listed: this parser builds the body key by key, so
    // a field it does not name is dropped SILENTLY. `mentions` was missing, so
    // `body.mentions` was always undefined and the forward returned "nothing to
    // carry" on every turn — the capability was declared, gated and unit-tested
    // against a fake gateway whose body never went through this parser, and dead
    // everywhere else. Malformed entries are dropped rather than failing the send:
    // losing a mention costs a convenience, losing the turn costs the message.
    mentions: parseSendMentions(obj.mentions),
    attachments: obj.attachments,
    referenceAttachments: parseReferenceAttachments(obj.referenceAttachments),
    // Defensive parse: a bad/absent config yields null → env defaults; a malformed
    // field is dropped, never fails the send (parseInboundConfig never throws).
    config: parseInboundConfig(obj.config),
  };
}

/** Defensive parse of `liveBubble` (both ids bounded and present); null otherwise. */
/** The bubble Convex still shows streaming on the session (CU-22), and the inputs the
 *  gateway accepted while it streamed (a restarted bridge must know them again). */
export interface LiveBubble {
  messageId: string;
  runId: string;
  heldInputs?: Array<{ sendId: string; messageId: string }>;
  /** A later segment of a cut run: the earlier segments' text. */
  segmentPrefix?: string;
  /** A run linked late (OpenClaw 2026.10.33, run-manager `linkLate`): the name its
   *  transcript rows carry, as Convex recorded it on the bubble. */
  transcriptRunId?: string;
}

export function parseLiveBubble(raw: unknown): LiveBubble | null {
  if (typeof raw !== "object" || raw === null) return null;
  const b = raw as {
    messageId?: unknown;
    runId?: unknown;
    heldInputs?: unknown;
    segmentPrefix?: unknown;
    transcriptRunId?: unknown;
  };
  if (typeof b.messageId !== "string" || b.messageId === "" || b.messageId.length > 64) return null;
  if (typeof b.runId !== "string" || b.runId === "" || b.runId.length > 256) return null;
  const held: Array<{ sendId: string; messageId: string }> = [];
  if (Array.isArray(b.heldInputs)) {
    for (const h of b.heldInputs.slice(0, 20)) {
      const e = h as { sendId?: unknown; messageId?: unknown } | null;
      if (
        typeof e?.sendId === "string" &&
        e.sendId !== "" &&
        e.sendId.length <= 256 &&
        typeof e.messageId === "string" &&
        e.messageId !== "" &&
        e.messageId.length <= 64
      ) {
        held.push({ sendId: e.sendId, messageId: e.messageId });
      }
    }
  }
  return {
    messageId: b.messageId,
    runId: b.runId,
    ...(held.length > 0 ? { heldInputs: held } : {}),
    ...(typeof b.segmentPrefix === "string" && b.segmentPrefix.length <= 200_000
      ? { segmentPrefix: b.segmentPrefix }
      : {}),
    ...(typeof b.transcriptRunId === "string" &&
    b.transcriptRunId !== "" &&
    b.transcriptRunId.length <= 256 &&
    b.transcriptRunId !== b.runId
      ? { transcriptRunId: b.transcriptRunId }
      : {}),
  };
}

/** Defensive parse of the transcript cursor Convex stored (bounded strings, both
 *  present); null otherwise — the reconciler then starts from a fresh tail page. */
export function parseTranscriptCursor(
  raw: unknown,
): { sessionId: string; deltaCursor: string } | null {
  if (typeof raw !== "object" || raw === null) return null;
  const c = raw as { sessionId?: unknown; deltaCursor?: unknown };
  if (typeof c.sessionId !== "string" || c.sessionId.length > 128) return null;
  if (typeof c.deltaCursor !== "string" || c.deltaCursor === "" || c.deltaCursor.length > 1024) {
    return null;
  }
  return { sessionId: c.sessionId, deltaCursor: c.deltaCursor };
}

/** Defensive parse of the optional `referenceAttachments` array (Phase 3). A
 *  malformed entry is dropped; a non-array yields []. Never throws. */
export function parseReferenceAttachments(raw: unknown): InboundReference[] {
  if (!Array.isArray(raw)) return [];
  const out: InboundReference[] = [];
  for (const item of raw) {
    if (typeof item !== "object" || item === null) continue;
    const o = item as Record<string, unknown>;
    if (typeof o.url !== "string" || o.url.length === 0) continue;
    out.push({
      url: o.url,
      mimeType:
        typeof o.mimeType === "string" && o.mimeType.length > 0
          ? o.mimeType
          : "application/octet-stream",
      fileName:
        typeof o.fileName === "string" && o.fileName.length > 0
          ? o.fileName
          : "file",
    });
  }
  return out;
}

/** The tasks-probe projection of ONE gateway task, as a pure (testable) function.
 *
 *  WHERE A RUNNING TASK IS. `terminalSummary` only exists once the task is over, so
 *  while the user waits — the one moment he is actually asking — Atrium had nothing
 *  to say and showed a bare spinner. A user watching a multi-hour job asked three
 *  times "où ça en est ?" and got silence (production report, 2026-07-30).
 *  `progressSummary` fills that window. Same 600-char cap as the terminal summary:
 *  this is model-authored prose reaching chat chrome, and one cap is easier to trust
 *  than two. Extracted from the probe's connection closure so the projection — the
 *  bridge hop of this field's chain — is testable without a gateway.
 */
/** How many session keys the task probe asks about.
 *
 *  Tied to `SessionRegistry.MAX_RECENT_CHAT_KEYS`, and a test pins the two together:
 *  asking for fewer than the registry keeps left the OLDEST retained key unqueried, and
 *  after that many re-keys it is exactly where a chain still producing invisible links
 *  lives — its next link was never adopted, the indicator went dark, and the delivery
 *  lost its anchor (codex). */
export const MAX_DISCOVERY_KEYS = SessionRegistry.MAX_RECENT_CHAT_KEYS;

export function projectTaskProbe(task: Record<string, unknown> | undefined): {
  status: string | null;
  /** This bridge KNOWS about the two dimensions below. A bridge that predates them
   *  omits the flag entirely, which is how Convex tells "the registry said nothing"
   *  from "nobody asked" — without it, a rolling upgrade closed a blocked or still
   *  delivering task as a success (codex). */
  ledgerDimensions: true;
  terminalOutcome: string | null;
  deliveryStatus: string | null;
  summary: string | null;
  progressSummary: string | null;
  error: string | null;
} {
  return {
    status: typeof task?.status === "string" ? task.status.slice(0, 40) : null,
    ledgerDimensions: true,
    // The ledger says THREE things about a finished task, and `status` is only the
    // first: `terminalOutcome` (succeeded | blocked) is whether the work succeeded, and
    // `deliveryStatus` says whether its report has reached the chat yet. Dropping them
    // left Convex to read `completed` as "done, delivered, fine" — settling a BLOCKED
    // task as a success, and draining the next queued message while the report was
    // still on its way (codex).
    terminalOutcome:
      typeof task?.terminalOutcome === "string"
        ? task.terminalOutcome.slice(0, 40)
        : null,
    deliveryStatus:
      typeof task?.deliveryStatus === "string"
        ? task.deliveryStatus.slice(0, 40)
        : null,
    summary:
      typeof task?.terminalSummary === "string"
        ? task.terminalSummary.slice(0, 600)
        : null,
    progressSummary:
      typeof task?.progressSummary === "string"
        ? task.progressSummary.slice(0, 600)
        : null,
    error: typeof task?.error === "string" ? task.error.slice(0, 400) : null,
  };
}

/**
 * Whether to re-hydrate prior turns onto a chat.send, as a pure (testable)
 * decision. Off entirely under `OPENCLAW_REHYDRATION=off`; otherwise needed only on
 * a fresh/rolled session:
 *   - `skip_disabled`   — operator kill-switch (no re-hydration, so no crash risk).
 *   - `skip_warm`       — warm session already holds the context.
 *   - `skip_attachment` — fresh session, the turn carries an inline attachment, AND
 *     the gateway is not known to take both (`attachmentsSafe` false): up to
 *     2026.6.11 its regex base64 check stack-overflowed on prepended-history +
 *     attachment (prod 2026.6.5), so we ship the bare message. From
 *     REHYDRATE_WITH_ATTACHMENTS_SINCE (2026.7.1, a linear scan upstream, proven
 *     live on 2026.9.6) the history rides with the file. An UNKNOWN version is
 *     unsafe (fail closed). KNOWN GAP on those gateways only: that turn (and that
 *     chat, until the session next rolls) lacks pre-attachment context.
 *   - `rehydrate`       — fresh, enabled, and attachment-free or attachment-safe.
 *   - `skip_command`    — the turn is a GATEWAY COMMAND (`/…`, core/gateway-command.ts):
 *     history in front of it would make it arguments, or no command at all. The
 *     freshness flags are left unconsumed, so the next ordinary turn re-hydrates.
 */
export type RehydrationDecision =
  | "rehydrate"
  | "skip_command"
  | "skip_attachment"
  | "skip_disabled"
  | "skip_warm"
  /** The session is already too full to take an injection (G-10). */
  | "skip_full";
export function rehydrationDecision(opts: {
  freshSession: boolean;
  hasAttachments: boolean;
  enabled: boolean;
  /** The gateway takes re-hydrated history together with an inline attachment
   *  (`gatewayAtLeast(version, REHYDRATE_WITH_ATTACHMENTS_SINCE) === true`). Absent
   *  or false keeps the bare-message guard — an unknown version is never proof. */
  attachmentsSafe?: boolean;
  /** LIVE fill of the session, 0..1+, or null when unknown. Beyond
   *  REHYDRATION_MAX_FILL the injection is REFUSED: the gateway already holds
   *  this history, so adding it is the one action guaranteed to make an
   *  almost-full session worse. `null` never refuses — a guard must not cost a
   *  turn on an absent measure (P6). */
  fill?: number | null;
  /** The turn is a gateway command, sent exactly as typed. */
  command?: boolean;
}): RehydrationDecision {
  if (opts.command === true) return "skip_command";
  if (!opts.enabled) return "skip_disabled";
  if (!opts.freshSession) return "skip_warm";
  if (opts.hasAttachments && opts.attachmentsSafe !== true) {
    return "skip_attachment"; // this gateway can't take history + attachment
  }
  if (
    opts.fill != null &&
    Number.isFinite(opts.fill) &&
    opts.fill > REHYDRATION_MAX_FILL
  ) {
    return "skip_full";
  }
  return "rehydrate";
}

/** The separator between prepended history and the user's text (`"\n\n"`), as it
 *  rides the frame: each newline is escaped to two bytes. */
const HISTORY_SEPARATOR_FRAME_BYTES = 4;
/** Worst-case frame bytes of ONE UTF-16 code unit after JSON escaping + UTF-8: a
 *  control character or a lone surrogate becomes `\uXXXX`. A pair of surrogates is
 *  four bytes for two units, a BMP character at most three, so six bounds them all. */
const MAX_FRAME_BYTES_PER_CHAR = 6;

/** Bytes a string occupies INSIDE a JSON frame: UTF-8 after escaping, quotes not
 *  counted. What `JSON.stringify` puts on the wire, not `.length`. */
export function jsonStringFrameBytes(text: string): number {
  return Buffer.byteLength(JSON.stringify(text), "utf8") - 2;
}

/** Room the frame leaves for re-hydrated history beside inline attachments. The
 *  attachments' base64 and the fixed envelope (which already carries the user's own
 *  text, the session key and the JSON structure — `FRAME_ENVELOPE_OVERHEAD_BYTES`)
 *  are what the frame guard sizes; the history is the one term re-hydration adds.
 *  An unknown `maxPayload` proves no room at all (0): the turn then goes bare. */
export function historyFrameRoomBytes(opts: {
  maxPayload: number | null;
  base64Bytes: number;
}): number {
  if (opts.maxPayload === null || !Number.isFinite(opts.maxPayload)) return 0;
  return Math.max(
    0,
    opts.maxPayload - FRAME_ENVELOPE_OVERHEAD_BYTES - opts.base64Bytes,
  );
}

/** Does `history` (plus its separator) fit `roomBytes` on the frame? */
export function historyFitsFrame(history: string, roomBytes: number): boolean {
  return (
    jsonStringFrameBytes(history) + HISTORY_SEPARATOR_FRAME_BYTES <= roomBytes
  );
}

/** A character ceiling that is guaranteed to fit `roomBytes` whatever the text —
 *  for the re-ask, which bounds the history in characters. Re-measured after the
 *  re-ask anyway: the ceiling is an upper bound, never the proof. */
export function historyCharsForFrameRoom(roomBytes: number): number {
  return Math.max(
    0,
    Math.floor(
      (roomBytes - HISTORY_SEPARATOR_FRAME_BYTES) / MAX_FRAME_BYTES_PER_CHAR,
    ),
  );
}

/**
 * Is this turn's gateway session "fresh" for re-hydration? TWO independent signals,
 * either suffices:
 *   (1) `sess` absent, OR `sess.systemSent === false` — a RESET/rolled gateway
 *       session (daily/idle reset, redeploy). The original single-agent trigger.
 *   (2) `firstSendPending && routedSwitch` — this bridge has NEVER run a turn on this
 *       sessionKey AND Convex marked the turn a per-turn ROUTED dispatch. An agent
 *       SWITCH re-keys the session (epoch segment + new agentId) → a NEW Session
 *       (firstSendPending), and the per-turn router sets `config.routedSwitch:true` —
 *       so together they catch "a freshly-routed agent."
 * (1) ALONE misses the multi-agent switch: empirically the gateway returns a session
 * row for the freshly-patched key whose `systemSent` is NOT false, so a freshly-routed
 * agent looks "warm" and skips re-hydration → the new agent answers with NO
 * conversation context (live-reproduced: confirmed `skip_warm` on a novel cross-agent
 * key). `routedSwitch` is a DISTINCT signal from the generic `rehydration` enable knob
 * (codex P2): an instance whose admin config sets `rehydration:true` does NOT thereby
 * make an ordinary single-agent send fresh-on-restart — only an actual per-turn routed
 * dispatch sets `routedSwitch`. So a plain BRIDGE RESTART of a single-agent chat keeps
 * its still-warm gateway session (no redundant re-prepend). A warm SAME-agent follow-up
 * keeps its key → the Session is REUSED → firstSendPending already false → no re-prepend.
 * Pure + exported for the locking test (the freshness rule is the bug surface, not
 * `rehydrationDecision`).
 */
export function computeFreshSession(
  sess: { systemSent?: unknown } | undefined,
  firstSendPending: boolean,
  routedSwitch: boolean,
  /**
   * The trusted-proxy ownership claim CREATED this gateway session on this send
   * (it probed first and found none). Without this the claim would hide the very
   * absence the first clause reads: the describe below now returns a row, and a
   * pruned session would answer with no history while the thread still shows it.
   */
  claimCreatedSession = false,
): boolean {
  return (
    !sess ||
    claimCreatedSession ||
    sess.systemSent === false ||
    (firstSendPending && routedSwitch)
  );
}

/** Defensive parse of the session-reset body. Exported for tests. */
export function parseResetBody(raw: string): ResetBody | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (typeof parsed !== "object" || parsed === null) return null;
  const obj = parsed as Record<string, unknown>;
  if (typeof obj.chatId !== "string") return null;
  const routing = parseBodyRouting(obj);
  if (routing === null) return null;
  return {
    ...routing,
    chatId: obj.chatId,
    openclawChatId:
      typeof obj.openclawChatId === "string" ? obj.openclawChatId : null,
    refuseIfActive: obj.refuseIfActive === true,
  };
}

/**
 * Defensive parse of the (optional) per-chat knob intent. Returns `null` for
 * "no intent" (absent/shapeless/empty), the literal string `"invalid"` when
 * `clears` is malformed or contains an entry outside CLEARABLE_FIELDS — the
 * caller must reject the WHOLE body (400) rather than silently dropping an
 * unset. Exported for tests.
 */
export function parseSessionSettings(
  raw: unknown,
): SessionSettings | null | "invalid" {
  if (typeof raw !== "object" || raw === null) return null;
  const o = raw as Record<string, unknown>;
  const str = (v: unknown): string | null =>
    typeof v === "string" && v.length > 0 ? v : null;
  const clears = parseClears(o.clears);
  if (clears === null) return "invalid";
  const settings: SessionSettings = {
    thinkingLevel: str(o.thinkingLevel),
    model: str(o.model),
  };
  // fastMode: only a real boolean is an intent (false included) — anything
  // else means "no intent" and the key stays absent.
  if (typeof o.fastMode === "boolean") settings.fastMode = o.fastMode;
  // reasoningLevel: exactly the two values Atrium decides; anything else is no intent.
  if (o.reasoningLevel === "on" || o.reasoningLevel === "off") settings.reasoningLevel = o.reasoningLevel;
  // clears ride in the intent (P2-4); an empty list is the same as absent.
  if (clears.length > 0) settings.clears = clears;
  return settings.thinkingLevel ||
    settings.model ||
    settings.fastMode !== undefined ||
    settings.reasoningLevel !== undefined ||
    settings.clears !== undefined
    ? settings
    : null;
}

/**
 * Validate an optional `clears` field against the STRICT allowlist. Returns
 * the (possibly empty) list, or null when the field is malformed or contains
 * ANY entry outside CLEARABLE_FIELDS (reject the whole body — 400).
 */
function parseClears(raw: unknown): ClearableField[] | null {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) return null;
  for (const entry of raw) {
    if (
      typeof entry !== "string" ||
      !(CLEARABLE_FIELDS as readonly string[]).includes(entry)
    ) {
      return null;
    }
  }
  return raw as ClearableField[];
}

/**
 * Defensive parse of the immediate write-back body. The knob intent (sets +
 * clears) rides COMPLETE under `sessionSettings` — the same nested shape the
 * `/send` body carries (one source of truth, P2-4); flat knob fields and a
 * top-level `clears` are no longer part of the contract. Exported for tests.
 */
export function parsePatchBody(raw: string): PatchBody | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (typeof parsed !== "object" || parsed === null) return null;
  const obj = parsed as Record<string, unknown>;
  if (typeof obj.chatId !== "string") return null;
  const sessionSettings = parseSessionSettings(obj.sessionSettings);
  // Malformed clears (allowlist violation) OR no intent at all (at least one
  // knob or one clear must be present) -> nothing to patch -> 400.
  if (sessionSettings === "invalid" || sessionSettings === null) return null;
  const routing = parseBodyRouting(obj);
  if (routing === null) return null;
  return {
    ...routing,
    chatId: obj.chatId,
    openclawChatId:
      typeof obj.openclawChatId === "string" ? obj.openclawChatId : null,
    sessionSettings,
  };
}

/** Defensive parse of `/permission-mode`. A choice outside the vocabulary rejects the
 *  body (400): unlike a send, there is nothing else to do with it. Exported for tests. */
export function parsePermissionModeBody(raw: string): PermissionModeBody | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (typeof parsed !== "object" || parsed === null) return null;
  const obj = parsed as Record<string, unknown>;
  if (typeof obj.chatId !== "string") return null;
  const choice = parsePermissionModeChoice(obj.choice);
  if (choice === undefined) return null;
  const routing = parseBodyRouting(obj);
  if (routing === null) return null;
  return {
    ...routing,
    chatId: obj.chatId,
    openclawChatId: typeof obj.openclawChatId === "string" ? obj.openclawChatId : null,
    choice,
    fullAuthorized: obj.fullAuthorized === true,
    managed: obj.managed === true,
  };
}

/** Inbound body for applying the owner's knowledge choice NOW (`POST /knowledge`,
 *  op "apply"). */
export interface KnowledgeApplyBody extends BodyRouting {
  op: "apply";
  chatId: string;
  openclawChatId: string | null;
  choice: KnowledgeChoice;
  revision: number | null;
}

/** Defensive parse of the `/knowledge` body: the owner's apply, or an admin op on the
 *  agent default. Null for anything else. Exported for tests. */
export function parseKnowledgeBody(
  raw: string,
): KnowledgeApplyBody | ReturnType<typeof parseKnowledgeDefaultBody> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (typeof parsed !== "object" || parsed === null) return null;
  const obj = parsed as Record<string, unknown>;
  if (obj.op !== "apply") return parseKnowledgeDefaultBody(obj);
  if (typeof obj.chatId !== "string") return null;
  const choice = parseKnowledgeChoice(obj.choice);
  if (choice === undefined || choice === "invalid") return null;
  const routing = parseBodyRouting(obj);
  if (routing === null) return null;
  return {
    ...routing,
    op: "apply",
    chatId: obj.chatId,
    openclawChatId: typeof obj.openclawChatId === "string" ? obj.openclawChatId : null,
    choice,
    revision:
      typeof obj.revision === "number" && Number.isInteger(obj.revision) ? obj.revision : null,
  };
}

function extractRunId(response: {
  payload?: Record<string, unknown>;
  runId?: unknown;
}): string | null {
  const payload = response.payload;
  if (payload && typeof payload.runId === "string" && payload.runId) {
    return payload.runId;
  }
  if (typeof response.runId === "string" && response.runId) {
    return response.runId;
  }
  return null;
}

/**
 * Apply the user's per-chat knob intent to the gateway via `sessions.patch`.
 * Idempotent (patching to the current value is a no-op server-side). Used by BOTH
 * the immediate write-back (`/patch`) and the per-turn re-apply in `performSend`
 * (so a reset/rolled session keeps the user's reasoning/model — AND its unsets:
 * `settings.clears` is applied here too, so an unset lost to a bridge outage is
 * repaired on the next turn, P2-4). Non-fatal: a patch failure is logged and the
 * turn proceeds with whatever the session already had. Exported for tests.
 */
export async function applySessionSettings(
  conn: GatewayRequester,
  sessionKey: string,
  settings: SessionSettings | null,
  /** The served instance's config, so an admin-scoped field can take the socket
   *  that carries the scope. Absent ⇒ everything rides `conn`, as before. */
  config?: BridgeConfig,
): Promise<void> {
  if (!settings) return;
  try {
    // Built as ONE ordered list, then applied together: in trusted-proxy mode the
    // admin-scoped fields share a single administrative socket instead of opening
    // one each (see patchSessionBatch). The ORDER is the user's intent.
    const patches: Array<{
      params: Record<string, unknown>;
      timeoutMs: number;
    }> = [];
    // UNSETS first: `{<field>: null}` removes the stored override (verified
    // 6.5); clearing an already-cleared field is an idempotent no-op.
    for (const field of settings.clears ?? []) {
      patches.push({
        params: { key: sessionKey, [field]: null },
        timeoutMs: 10_000,
      });
    }
    if (settings.thinkingLevel) {
      patches.push({
        params: { key: sessionKey, thinkingLevel: settings.thinkingLevel },
        timeoutMs: 10_000,
      });
    }
    if (settings.model) {
      patches.push({
        params: { key: sessionKey, model: settings.model },
        timeoutMs: 10_000,
      });
    }
    // fastMode: `false` is a real value to apply — presence check MUST be
    // `!== undefined` (a falsy check would silently drop "Standard speed").
    if (settings.fastMode !== undefined) {
      patches.push({
        params: { key: sessionKey, fastMode: settings.fastMode },
        timeoutMs: 10_000,
      });
    }
    if (settings.reasoningLevel !== undefined) {
      patches.push({
        params: { key: sessionKey, reasoningLevel: settings.reasoningLevel },
        timeoutMs: 10_000,
      });
    }
    await patchSessionBatch(conn, config, patches);
  } catch (err) {
    console.error(
      "[sessionSettings] patch skipped (non-fatal):",
      errForLog(err),
    );
  }
}

/**
 * `/patch` worker: UNSET the cleared overrides FIRST (`sessions.patch
 * {<field>: null}` — verified 6.5: null removes the override from the session
 * store), then apply the remaining knob intent. A failed CLEAR throws (the
 * route maps it to 502) so the user sees the unset did not land NOW; the app
 * keeps the field in the persisted `sessionSettings.clears` regardless, so the
 * per-turn re-apply (applySessionSettings in performSend) repairs it on a later
 * turn anyway (P2-4). Exported for tests.
 */
export async function applyPatchIntent(
  conn: GatewayRequester,
  sessionKey: string,
  settings: SessionSettings,
  /** The served instance's config, so an admin-scoped clear takes the socket that
   *  carries the scope. Absent ⇒ everything rides `conn`, as before. */
  config?: BridgeConfig,
): Promise<void> {
  for (const field of settings.clears ?? []) {
    // A clear names the SAME fields a set does, so it is scoped the same way:
    // clearing `thinkingLevel` is admin, clearing `model` is write.
    await patchSession(
      conn,
      config,
      { key: sessionKey, [field]: null },
      10_000,
    );
  }
  // Remaining sets stay non-fatal (UI-3 contract). `clears` is stripped: it was
  // just applied strictly above; applySessionSettings must not re-send it.
  await applySessionSettings(
    conn,
    sessionKey,
    { ...settings, clears: undefined },
    config,
  );
}

/**
 * The `chat.send` body for a SUB-AGENT interaction (`/subagent-send`).
 *
 * A pure builder, EXPORTED, for one reason: the outbound ratchet validates every body
 * the bridge sends against the vendored gateway schemas, and a body built inline in an
 * HTTP handler cannot be reached by a test. Review found that the inventory of call
 * sites pinned their COUNT and not their CONTENT — a field added here would have
 * sailed past while breaking every sub-agent send on an older gateway.
 */
export function subAgentSendParams(
  childSessionKey: string,
  message: string,
  interactionId: string,
  /** Inline base64 attachments, when the interaction carries any. Part of the BUILDER
   *  rather than assigned afterwards (raised in review): appended outside, the
   *  attachment-bearing shape of this body was never validated against the vendored
   *  schemas, even though `performSend`'s equivalent branch was. The caller still owns
   *  the frame guard — it can refuse the request before building anything. */
  attachments?: unknown,
): Record<string, unknown> {
  return {
    sessionKey: childSessionKey,
    message,
    // Stable per interaction so a dispatch retry dedupes at the gateway.
    idempotencyKey: `interaction-${interactionId}`,
    ...(Array.isArray(attachments) && attachments.length > 0
      ? { attachments }
      : {}),
  };
}

/**
 * The `chat.send` body for a lossless-claw command (`/lossless`). Pure and exported
 * for the same reason as `subAgentSendParams`. `now` is a parameter so the body is
 * deterministic under test.
 */
export function lcmSendParams(
  sessionKey: string,
  command: string,
  now: number,
): Record<string, unknown> {
  return { sessionKey, message: command, idempotencyKey: `lcm-${now}` };
}

/**
 * EXPORTED for the pre-send confinement tests (W2). Four lots in a row shipped a
 * hardening with no failing test because nothing in the suite could answer the
 * gateway's RPCs; the guard here DECIDES THE FATE OF A SEND from a
 * `sessions.describe` answer, and "a successful compaction lets the send through"
 * is only expressible against the real send path.
 */
/** One line per distinct condition, not one per turn: a withheld instruction repeats on
 *  every message of every chat, and a log that scrolls is a log nobody reads. */
const WARNED_ONCE = new Set<string>();
function warnOnce(key: string, message: string): void {
  if (WARNED_ONCE.has(key)) return;
  WARNED_ONCE.add(key);
  console.warn(message);
}

export async function performSend(
  session: BridgeSession,
  body: SendBody,
  writer: ConvexWriter,
  inbound: InboundMediaConfig | null,
  deliveryDir: string | null,
  mediaGuard: {
    gatewayVersionFallback?: string | null;
    attachmentFixAttested?: boolean;
  } | null = null,
  sendReceivedMs: number = Date.now(),
  presendConfig?: BridgeConfig,
  speakers: SpeakerSource = defaultSpeakers,
  report: SendReport = {},
): Promise<void> {
  // A send may arrive while another is being prepared on the same session (Convex does
  // not park a steer). ONE at a time per session: the first one's turn begins (or its
  // custody is recorded) before the next decides whether a run is in the foreground.
  const prev = SEND_LOCKS.get(session) ?? Promise.resolve();
  let release!: () => void;
  const mine = new Promise<void>((r) => (release = r));
  const chained = prev.then(() => mine);
  SEND_LOCKS.set(session, chained);
  await prev;
  try {
    await performSendUnlocked(
      session, body, writer, inbound, deliveryDir, mediaGuard, sendReceivedMs,
      presendConfig, speakers, report,
    );
  } finally {
    release();
    if (SEND_LOCKS.get(session) === chained) SEND_LOCKS.delete(session);
  }
}

/**
 * The resume TRANSITION (CU-22), serialized with /send in EVERY mode, per chat (codex
 * pass 5). A /resume flips the session's projection on and may open a turn; a /send
 * prepared at the same moment could otherwise start under that switch — an `off` send
 * whose empty terminal then carried `dropIfEmpty` and deleted its bubble. A resume runs
 * only when no send is being prepared for the chat (else it answers not-resumed: the
 * sweep closes as before, and an `on` send adopts the run itself); a send arriving
 * during a resume waits for it to settle. Exported for tests.
 */
export class ChatTransitionGate {
  private readonly preparing = new Map<string, number>();
  private readonly resuming = new Map<string, Promise<void>>();

  /** Enter a send: waits out a resume in progress, then counts the send as preparing.
   *  Returns the release, to call when the send has left (in a `finally`). */
  async enterSend(chatId: string): Promise<() => void> {
    for (let r = this.resuming.get(chatId); r !== undefined; r = this.resuming.get(chatId)) {
      await r;
    }
    this.preparing.set(chatId, (this.preparing.get(chatId) ?? 0) + 1);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const n = (this.preparing.get(chatId) ?? 1) - 1;
      if (n <= 0) this.preparing.delete(chatId);
      else this.preparing.set(chatId, n);
    };
  }

  /** Begin a resume: null when a send is being prepared or another resume runs for
   *  the chat. Otherwise the release, to call when the resume has decided. */
  tryBeginResume(chatId: string): (() => void) | null {
    if ((this.preparing.get(chatId) ?? 0) > 0 || this.resuming.has(chatId)) return null;
    let release!: () => void;
    const done = new Promise<void>((r) => (release = r));
    this.resuming.set(chatId, done);
    return () => {
      if (this.resuming.get(chatId) === done) this.resuming.delete(chatId);
      release();
    };
  }
}

/** The process-wide gate the HTTP routes share. */
export const chatTransitions = new ChatTransitionGate();

/** Per-session send serialization (see performSend). */
const SEND_LOCKS = new WeakMap<BridgeSession, Promise<void>>();

async function performSendUnlocked(
  session: BridgeSession,
  body: SendBody,
  writer: ConvexWriter,
  inbound: InboundMediaConfig | null,
  deliveryDir: string | null,
  mediaGuard: {
    gatewayVersionFallback?: string | null;
    attachmentFixAttested?: boolean;
  } | null,
  sendReceivedMs: number,
  presendConfig: BridgeConfig | undefined,
  speakers: SpeakerSource,
  report: SendReport,
): Promise<void> {
  // The re-hydration trace may have to wait for the FINAL frame check (history beside
  // inline attachments can still be withdrawn there); whatever path leaves the send,
  // the trace is written exactly once.
  const rehydrateTrace = new DeferredRehydrateTrace(writer);
  try {
    await performSendComposed(
      session,
      body,
      writer,
      inbound,
      deliveryDir,
      mediaGuard,
      sendReceivedMs,
      presendConfig,
      speakers,
      report,
      rehydrateTrace,
    );
  } finally {
    rehydrateTrace.flush();
  }
}

/** The `openclaw.rehydrate` trace of one dispatch, held until its facts are final. */
class DeferredRehydrateTrace {
  private args: RehydrateTraceArgs | null = null;
  constructor(private readonly writer: ConvexWriter) {}
  hold(args: RehydrateTraceArgs): void {
    this.args = args;
  }
  /** The history was taken back off the frame after the trace was composed. */
  historyWithdrawn(reason: "frame"): void {
    if (this.args === null) return;
    const { summaryUsed: _used, summaryChars: _chars, ...rest } = this.args;
    this.args = { ...rest, prependedTurns: 0, historyWithheld: reason };
  }
  flush(): void {
    if (this.args === null) return;
    const args = this.args;
    this.args = null;
    this.writer.emitRehydrateTrace(args);
  }
}

async function performSendComposed(
  session: BridgeSession,
  body: SendBody,
  writer: ConvexWriter,
  inbound: InboundMediaConfig | null,
  // Outbound media dir for the delivery instruction (how the agent makes a
  // generated file downloadable: write it here + emit `MEDIA:<path>`). Null when
  // outbound media is disabled (mode "off") — then no instruction is injected.
  deliveryDir: string | null,
  /** The instance's own view of its gateway, for the media quarantine: the configured
   *  version fallback when the handshake carried none, and whether THIS instance's
   *  image is attested to carry the attachment fix. Optional so the many tests that
   *  drive `performSend` directly keep working; absent means "no fallback, nothing
   *  attested", which is the safe reading. */
  mediaGuard: {
    gatewayVersionFallback?: string | null;
    attachmentFixAttested?: boolean;
  } | null = null,
  /** When the /send HTTP handler received the request (its own entry, NOT this
   *  call): the pre-send deadline is measured from there so time lost acquiring
   *  the session counts too. */
  sendReceivedMs: number = Date.now(),
  /** The served instance's config, for the admin-scoped pre-send compaction. */
  presendConfig?: BridgeConfig,
  /** Where a participant's own socket comes from (speaker-pool.ts). Injectable for
   *  tests; the process-wide pool otherwise. */
  speakers: SpeakerSource = defaultSpeakers,
  /** Filled with what this send did that Convex records (the knowledge choice's
   *  outcome). The route answers it; tests read it. */
  report: SendReport = {},
  rehydrateTrace: DeferredRehydrateTrace = new DeferredRehydrateTrace(writer),
): Promise<void> {
  const conn = session.connection;
  const sessionKey = session.sessionKey;
  // BEFORE EVERYTHING: a gateway known to be below the supported floor (2026.8.2) is
  // not driven at all — no hold, no describe, no patch, no send (version-floor.ts).
  assertSupportedGateway(conn.gatewayVersion);
  // THE TRANSCRIPT PROJECTION: the cursor Convex stored, applied to this session's
  // reconciler (the first send of a session switches it on and reads the transcript in
  // the background — nothing here waits on it). Every OpenClaw session runs it: the
  // send goes like the Control UI's — an explicit `queueMode` while a run is active, its
  // ACK recorded as custody — and nothing holds it: a send landing while the gateway
  // still holds a run is a follow-up the transcript places, not a race to wait out.
  session.transcriptShadow?.configure({ cursor: body.transcriptCursor ?? null });
  // Nothing administrative touches a session whose existence the claim could not
  // establish: an admin `sessions.patch` into an empty key CREATES it — under the
  // bridge's identity, for good, and already reading `systemSent` (so the next turn
  // would skip re-hydration). The turn itself still goes out from the owner's
  // socket, which creates the session as theirs; the knobs follow on the next turn.
  const sessionEstablished =
    (await claimSessionForOwner(conn, sessionKey, body.agentId, presendConfig)) ===
    "exists";
  if (sessionEstablished && !conn.verboseFullApplied) {
    // Admin-scoped upstream (`verboseLevel` is not in the write-scope set), and
    // sticky server-side — so applying it from the administrative socket sets it
    // for the session whichever socket then talks to it.
    await patchSession(
      conn,
      presendConfig,
      { key: sessionKey, verboseLevel: "full" },
      10_000,
    );
    conn.verboseFullApplied = true;
  }

  // RE-APPLY the user's per-chat knob intent (reasoning/model) BEFORE the describe
  // below, so a reset/rolled session keeps the user's choice AND the meta we mirror
  // reflects it within THIS turn (not the next). Idempotent + non-fatal.
  if (sessionEstablished) {
    await applySessionSettings(
      conn,
      sessionKey,
      body.sessionSettings,
      presendConfig,
    );
  }

  // SESSION RE-HYDRATION (docs/SESSION_CONTINUITY_DESIGN.md). OpenClaw sessions are
  // ephemeral (daily/idle reset, pruning); our webchat displays the FULL thread.
  // If the gateway session is FRESH/rolled (no session row, or `systemSent` is
  // false — verified: it flips true after the first turn, false on reset) it no
  // longer holds the conversation the user still sees. Detect that and PREPEND our
  // stored prior turns so the model's context matches the display. The visible
  // message in Convex stays `body.text` (we only enrich what the gateway sees), so
  // re-hydration never leaks into the UI. NON-FATAL: any failure falls back to the
  // bare message — re-hydration must never break a send.
  // A turn carrying an inline attachment is re-hydrated only on a gateway known to
  // take both: up to 2026.6.11 the gateway's regex base64 check stack-overflowed
  // (RangeError -> INVALID_REQUEST, prod 2026.6.5) on a prepended-history message
  // TOGETHER with an attachment. From REHYDRATE_WITH_ATTACHMENTS_SINCE the check is
  // a linear scan and the combination is proven live (compat.ts); below it, or on an
  // unknown version, the attachment turn ships bare. Without the history a fork's
  // (or a routed switch's) first turn answered with no context at all. The history
  // then also has to fit the frame beside the base64 (the frame guard below).
  // `OPENCLAW_REHYDRATION=off` is a kill-switch to disable re-hydration entirely.
  // D-D two-axis: ONLY inline base64 attachments trip the frame guard + the
  // rehydration crash-guard. Reference (shared-fs) files carry no base64 and ride
  // as injected PATH text, so they must NOT count here.
  const hasInlineAttachments =
    Array.isArray(body.attachments) && body.attachments.length > 0;
  // The base64 these attachments put on the frame: what the frame guard sizes, and
  // what re-hydrated history has to share the frame with.
  const inlineBase64Bytes = hasInlineAttachments
    ? (body.attachments as Array<{ content?: unknown }>).reduce(
        (sum, a) =>
          sum + (typeof a?.content === "string" ? a.content.length : 0),
        0,
      )
    : 0;
  // Per-instance `rehydration` (in-band, hot) wins; absent (old Convex / no config)
  // → the OPENCLAW_REHYDRATION env kill-switch. Either source can disable it.
  const rehydrationEnabled =
    body.config?.rehydration ?? process.env.OPENCLAW_REHYDRATION !== "off";
  let message = body.text;
  // A GATEWAY COMMAND (`/knowledge once graph`, `/new`, …) leaves EXACTLY as typed: no
  // re-hydrated history in front, no received-files block or delivery instruction behind
  // — each became the command's arguments (prod 2026-09-27: "unknown subcommand:
  // [livraison]"). See core/gateway-command.ts. Inline attachments still ride
  // `params.attachments`, which is not the text; what a command does with them is the
  // gateway's to decide.
  const verbatimCommand = isGatewayCommandText(body.text);
  // How much was PREPENDED to the user's own text, so mention offsets can follow
  // it. Only re-hydration prepends here (the received-files block and the media
  // delivery instruction are appended), and Convex has already accounted for the
  // quoted-reply preamble it composes on its side.
  let mentionPrefix = 0;
  // Pre-send session snapshot for the turn's context-pressure signal (Inc 2) and
  // the compaction-by-rotation detector (Inc 1): the describe below is ALREADY
  // made every turn — capturing these three fields adds zero gateway calls.
  let preSendSessionId: string | null = null;
  let preTurnTotalTokens: number | null = null;
  let preTurnContextTokens: number | null = null;
  let preTurnCostUsd: number | null = null;
  // The gateway's OWN pre-prompt assessment (W2): the only figures that account
  // for what the counters miss (tool schemas, injected context), and the ones the
  // pre-send guard measures against. Absent when its pre-prompt check did not run
  // (notably under a context engine that owns compaction) — then the fill is
  // UNKNOWN and every guard built on it falls open.
  let preTurnEstimatedPromptTokens: number | null = null;
  let preTurnPromptBudget: number | null = null;
  let preTurnOverflowTokens: number | null = null;
  let preTurnTotalTokensFresh: boolean | null = null;
  // WHICH MODEL the window belongs to. Three are in play on a single instance —
  // a primary, a fallback, and a distinct sub-agent model — and their windows
  // differ. A `contextTokens` recorded without its model cannot be interpreted at
  // all: reading 372000 on some turns and 272000 on others of the same chat looks
  // like a contradiction until you know they were different models (prod
  // 2026-08-08, diagnosing a mid-turn overflow). Declared upstream, so this is
  // not a new undeclared dependency.
  let preTurnModel: string | null = null;
  // How the pre-send describe went, carried WITH the reading (codex phase 6 pass 1): a
  // describe that threw leaves every counter null, and the pressure trace must name THAT
  // (`presend_describe_unavailable`), not a session with no usage yet. Failed until a
  // describe answers.
  let presendDescribeOutcome: PresendDescribeOutcome = "failed";
  // Whether THIS send prepended rehydration history (function-scope: read by
  // the post-ack beginTurn in the LATER try block for the processing_history phase).
  let turnWasRehydrated = false;
  // The instant the session boundary is observed: captured BEFORE the describe,
  // so a FRESH-session clear can never be dated after the snapshot that describes
  // the NEW session (codex P2). Dated later, the clear would either wipe that
  // snapshot or make the fence reject it, and the fresh session would show no
  // gauge and no cost for a whole turn.
  // `- 1` so the boundary is strictly BEFORE the describe even when both land in
  // the same millisecond: the fence and the keep-rule both compare on equality,
  // and a tie would classify the new session's own snapshot as pre-reset.
  const sessionObservedAt = Date.now() - 1;
  // Stamped when THIS describe's answer is in hand, strictly after the boundary
  // above so the fresh session's own snapshot is never classified as pre-reset.
  let describeObservedAt = sessionObservedAt + 1;
  // The gateway STATED that no session exists under this key (`{ session: null }`) —
  // not a failed ask, not an unreadable answer. The session this send creates holds
  // no permission mode, which decides both what is published and the guard sent.
  let sessionAbsent = false;
  // The permission mode the describe below finds on the session (`null` = none set,
  // undefined = not known) — what the owner's choice is compared with, OUTSIDE the
  // fail-open block that reads it (see the enforcement after it).
  let describedPermission: SessionPermissionMode | null | undefined = undefined;
  // The describe ANSWERED with a session (its existence established).
  let sessionDescribed = false;
  // The knowledge override the describe finds on the session (`null` = none, undefined =
  // not known) — what the owner's knowledge choice is compared with.
  let describedKnowledge: KnowledgeOverride | null | undefined = undefined;
  // THIS send's knowledge revision is noted BEFORE the describe: an older on-the-spot
  // apply arriving from now on is refused instead of landing under this turn, and one
  // already writing is detected by the counter and re-read under the lock (codex P1).
  const knowledgeLockGuard = knowledgeGuard(body.instanceName ?? "", sessionKey);
  noteKnowledgeRevision(knowledgeLockGuard, body.knowledgeRevision);
  const knowledgeWritesAtDescribe = knowledgeLockGuard.writes;
  // Pre-send guard outcome (W2). Set inside the try below — whose catch makes EVERY
  // failure fall open — and acted upon after it. `blocked` is the only value that
  // stops a send, and nothing but an explicit, positive measurement can set it.
  let presend: PresendReport = {
    action: "send",
    fillPct: null,
    fillSource: null,
    compactOutcome: "not_needed",
    blocked: false,
  };
  try {
    const answer = await describeSessionAnswer(conn, sessionKey);
    let described =
      answer.kind === "session" ? { sess: answer.sess, observedAt: answer.observedAt } : null;
    sessionAbsent = answer.kind === "absent";
    presendDescribeOutcome =
      answer.kind === "session" ? "answered" : answer.kind === "absent" ? "absent" : "failed";
    // The gateway ANSWERED that there is no session: whatever the claim proved
    // earlier on this socket no longer holds (the session was pruned since). The
    // proof is dropped, so this turn goes out from the OWNER's socket — which
    // re-creates the session as theirs — and the next send claims it again. A
    // participant sending into the empty key would otherwise become its owner.
    if (described === null) {
      conn.sessionClaimed = false;
      // `verboseLevel` lives on the SESSION: a session that is gone took it with it.
      conn.verboseFullApplied = false;
      // One identity in token mode, so nothing stops re-applying it right away (the
      // very first turn on a key does exactly this). In trusted-proxy mode an admin
      // patch into the empty key would create the session under the bridge's
      // identity: the owner's send creates it, and the next turn re-applies.
      if (presendConfig?.openclawAuthMode !== "trusted-proxy") {
        try {
          await patchSession(
            conn,
            presendConfig,
            { key: sessionKey, verboseLevel: "full" },
            10_000,
          );
          conn.verboseFullApplied = true;
        } catch (err) {
          console.error(
            `[verbose] chat=${body.chatId} could not re-apply verboseLevel on a session that was gone: ${
              errForLog(err)
            }`,
          );
        }
      }
    }
    // THE SEVEN-DAY WALL. Upstream auto-archives an idle dashboard session, and an
    // archived session refuses `chat.send` outright — which reached the user as a
    // conversation that had simply stopped answering (prod 2026-09-20). Restored
    // HERE, on the describe this path already makes, so an unarchived session pays
    // nothing: `readArchiveState` reads the answer in hand, and only an archived one
    // costs the patch + the re-read below.
    //
    // Before `chat.send` and AFTER the holds above, so the session we restore is the
    // one this turn will run on. Fail-open throughout: if the restore does not take,
    // the send goes anyway and the gateway's own refusal is classified
    // (`session_archived`) rather than swallowed.
    const archiveState = readArchiveState({ session: described?.sess });
    if (archiveState?.archived === true) {
      const restored = await ensureSessionRestored(
        conn,
        sessionKey,
        { key: sessionKey, agentId: body.agentId },
        (params) => patchSession(conn, presendConfig, params, 10_000),
        // The read we already hold: describing again here would cost a second RPC
        // AND could answer "live" on a row that moved, silently skipping the patch.
        { known: archiveState },
      );
      console.log(
        `[archive] chat=${body.chatId} session was archived — restore ${restored.kind}` +
          ("reason" in restored ? `: ${restored.reason}` : ""),
      );
      if (restored.kind === "restored") {
        // RE-READ: the row we measured describes an archived session, and every
        // figure below (the fill, the freshness verdict, the mirrored meta) must
        // describe the session the turn actually runs on.
        try {
          // ONLY ON AN ANSWER. `describeSession` RESOLVES `null` when the payload
          // carries no session (models-roster.ts:493) — it does not throw, so the
          // catch below never covered that case and the assignment happily
          // replaced a good read with nothing. The session we JUST restored then
          // looked brand new: `preSendSessionId` null, the freshness verdict
          // "fresh", the whole history re-injected and re-billed, the state
          // cleared, and the turn dispatched with `expectedSessionId: null` — the
          // exact loss the restore exists to prevent, caused by the restore.
          //
          // A describe that answers nothing is never evidence that the session is
          // gone: it is one unlucky RPC. The pre-restore read is stale about the
          // archive flag and correct about everything else, so it stands.
          const after = await describeSession(conn, sessionKey);
          if (after !== null) described = after;
        } catch {
          /* the pre-restore read stands; the guards below fall open on it */
        }
      }
    }
    describeObservedAt =
      described?.observedAt ?? (answer.kind === "absent" ? answer.observedAt : Date.now());
    let sess = described?.sess;
    // Capture the pre-turn figures from a describe answer. A FUNCTION because the
    // pre-send guard can compact and RE-describe: the rehydration decision and the
    // mirrored meter must then read the POST-compaction session, not the one we
    // measured before shrinking it.
    const captureDescribe = (s: Record<string, unknown>): void => {
      preSendSessionId =
        typeof s.sessionId === "string" && s.sessionId ? s.sessionId : null;
      preTurnTotalTokens =
        typeof s.totalTokens === "number" && Number.isFinite(s.totalTokens)
          ? s.totalTokens
          : null;
      preTurnContextTokens =
        typeof s.contextTokens === "number" && Number.isFinite(s.contextTokens)
          ? s.contextTokens
          : null;
      // Session-cumulative cost from the SAME describe (the gateway never
      // emits `usage` on chat events — live capture 2026-07-03 — so this is
      // the real per-turn cost source: consecutive traces' deltas).
      preTurnCostUsd =
        typeof s.estimatedCostUsd === "number" &&
        Number.isFinite(s.estimatedCostUsd)
          ? s.estimatedCostUsd
          : null;
      const num = (v: unknown): number | null =>
        typeof v === "number" && Number.isFinite(v) ? v : null;
      // ONE selection, shared with the gauge and the pressure trace (see
      // selectBudgetAssessment): both shapes read, the most alarming one kept.
      const budget = selectBudgetAssessment(s, preTurnContextTokens);
      preTurnEstimatedPromptTokens = budget.estimatedPromptTokens ?? null;
      preTurnPromptBudget = budget.promptBudgetBeforeReserve ?? null;
      preTurnOverflowTokens = budget.overflowTokens ?? null;
      preTurnTotalTokensFresh =
        typeof s.totalTokensFresh === "boolean" ? s.totalTokensFresh : null;
      preTurnModel = typeof s.model === "string" && s.model ? s.model : null;
    };
    if (sess) captureDescribe(sess);
    if (sess) {
      describedPermission = readSessionAccess(sess).permissionMode;
      describedKnowledge = readKnowledgeOverride(sess);
      sessionDescribed = true;
    }

    // ── PRE-SEND GUARD (W2 / G-04, G-06) ─────────────────────────────────────
    // Four times in three days in production, a turn was spent, the user waited,
    // and the answer was a hard `context_length`. The figures that would have said
    // so were already on this describe. Graduated: inform, then compact
    // pre-emptively, then — past 95 % — compact and, if the compaction did not
    // happen, withhold the send rather than buy a failure.
    {
      const fill0 = sessionFillDetail({
        estimatedPromptTokens: preTurnEstimatedPromptTokens,
        promptBudgetBeforeReserve: preTurnPromptBudget,
        totalTokens: preTurnTotalTokens,
        contextTokens: preTurnContextTokens,
        totalTokensFresh: preTurnTotalTokensFresh,
      });
      // A GATEWAY COMMAND is neither compacted before nor withheld: `/compact` and
      // `/new` are precisely what a full session needs, and a command is run by the
      // gateway, not submitted to the model as this prompt.
      const action = verbatimCommand
        ? "send"
        : presendAction({
            fill: fill0.fill,
            overflowTokens: preTurnOverflowTokens,
            alreadyCompacted: false,
          });
      presend = {
        action,
        fillPct: fill0.fill === null ? null : Math.round(fill0.fill * 100),
        fillSource: fill0.source,
        compactOutcome: "not_needed",
        blocked: false,
      };
      // A compaction INTERRUPTS an active run (the gateway's own handler calls
      // interruptSessionRunIfActive). A delivery/announce run can be live on this
      // session even though Convex considers the chat idle — compacting under it
      // would destroy a reply the user is owed. Busy ⇒ do nothing, send as before.
      // No turn here does not mean no run there — a run that outlived a bridge restart
      // (not resumed yet), a wake. The gateway is asked before compacting.
      const busy =
        session.runManager.turnActive ||
        session.runManager.dispatchInFlight ||
        (requiresCompaction(action) && (await gatewayRunsOn(session, body.chatId)));
      // What is LEFT of this dispatch's pre-send deadline. Measured, not assumed:
      // Convex tells us how long the row was already pending, and everything above
      // (patch, describe, rehydration reads) has already spent some of it.
      const compactMs = compactBudget(
        PRE_SEND_DEADLINE_MS -
          (body.dispatchAgeMs + (Date.now() - sendReceivedMs)),
      );
      // A compaction ALREADY known not to work on THIS gateway session (a
      // structural refusal remembered from an earlier turn): skip the call. Waiting
      // 60 s per send for the same answer is the kind of thing that makes a product
      // feel broken; the user gets the named cause and the two wired actions now.
      const knownRefusal =
        preSendSessionId !== null &&
        session.presendCompactRefusedFor === preSendSessionId;
      if (requiresCompaction(action) && busy) {
        presend.compactOutcome = "skipped_busy";
        console.error(
          `[presend] chat=${body.chatId} ${action} SKIPPED — a run is active on this session`,
        );
      } else if (requiresCompaction(action) && knownRefusal) {
        // BEFORE the budget check: a refusal we have already observed is knowledge,
        // and acting on it immediately is both faster and more accurate than
        // discovering there is no time to re-ask.
        presend.compactOutcome = "skipped_known_refusal";
        // Same verdict as a fresh refusal, and ordered BEFORE the budget check on
        // purpose: this session's harness cannot compact at all, so the remedy is
        // not "unattempted for lack of time" — it is unavailable, whatever time
        // remains. Blocking here also gives the user a named card with two working
        // exits, where letting the send run out the deadline gives them a generic
        // "dispatch deadline exceeded".
        presend.blocked = !sendAfterCompaction({
          action,
          compacted: false,
          attemptFailed: false,
        });
      } else if (requiresCompaction(action) && compactMs === null) {
        // Not enough of the dispatch deadline left to run a summarization and still
        // send. The send goes out UNTOUCHED: a remedy we did not attempt is not
        // evidence the prompt does not fit, and losing a turn to our own guard is
        // the one failure this module exists to prevent.
        presend.compactOutcome = "skipped_no_budget";
        console.error(
          `[presend] chat=${body.chatId} ${action} SKIPPED — not enough dispatch budget left to compact`,
        );
      } else if (requiresCompaction(action) && compactMs !== null) {
        try {
          // Admin-scoped upstream, so it cannot ride a person's socket in
          // trusted-proxy mode (see withSessionAdminConnection). Token mode is
          // unchanged: same socket, same call.
          const r = await withSessionAdminConnection(
            session,
            presendConfig,
            (adminConn) =>
              adminConn.request(
                "sessions.compact",
                { key: sessionKey },
                // CLAMPED to what the deadline still allows (never more than the
                // gateway-sized budget).
                compactMs,
              ),
          );
          const p = r.payload as
            | { compacted?: unknown; reason?: unknown }
            | undefined;
          // THREE outcomes, not two. `compacted:false` is an OBSERVED refusal and
          // may withhold the send; `compacted:true` is a shrink; anything else — a
          // truncated answer, an older gateway that does not report the field — is
          // UNKNOWN, and an unknown must never cost a turn (P6). Reading the
          // absence as a refusal is the same mistake the Convex side already
          // avoids in `compactSession`.
          presend.compactOutcome =
            p?.compacted === true
              ? "compacted"
              : p?.compacted === false
                ? "refused"
                : "unknown";
          // `reason` is FREE TEXT on the wire and this report rides a trace —
          // bucket it (SOC2: metadata only, never a gateway string).
          if (p?.compacted === false) {
            // `?? undefined`: an ABSENT reason must stay absent in the report, not
            // become a null that reads as "measured, and it was nothing".
            presend.compactReasonClass =
              bucketCompactionReason(
                typeof p?.reason === "string" ? p.reason : undefined,
              ) ?? undefined;
            // REMEMBER only a refusal that will hold next turn, and only against the
            // sessionId it was observed on: a reset or rollover mints a new session
            // that deserves its own attempt.
            if (
              preSendSessionId !== null &&
              isPermanentCompactionRefusal(presend.compactReasonClass ?? null)
            ) {
              session.presendCompactRefusedFor = preSendSessionId;
            }
          }
        } catch (e) {
          // 2026.9.9 REFUSES a session it has no record of, where 2026.9.8 answered
          // `compacted:false, reason:"no sessionId"` — the same fact, so the same
          // outcome (compactRefusalFromAnswer). Only an ANSWERED refusal qualifies:
          // a timeout or a dropped socket says nothing about the session.
          const refusal =
            e instanceof GatewayAnsweredError
              ? compactRefusalFromAnswer(e.message, sessionKey)
              : null;
          if (refusal !== null) {
            presend.compactOutcome = "refused";
            presend.compactReasonClass = refusal;
          } else {
            // The RPC threw (UNAVAILABLE "still active", a lifecycle change, a
            // timeout): we do NOT know the session did not shrink, so the send goes.
            presend.compactOutcome = "error";
            console.error(
              `[presend] chat=${body.chatId} compaction attempt failed (non-fatal):`,
              errForLog(e),
            );
          }
        }
        // Re-describe so everything downstream (rehydration, the header meter, the
        // pressure snapshot) reads the session as it is AFTER the compaction.
        if (presend.compactOutcome === "compacted") {
          try {
            const d2 = await describeSession(conn, sessionKey);
            if (d2) {
              sess = d2.sess;
              describeObservedAt = d2.observedAt;
              captureDescribe(d2.sess);
            }
          } catch (e) {
            console.error(
              `[presend] chat=${body.chatId} re-describe after compaction failed (non-fatal):`,
              errForLog(e),
            );
          }
        }
        presend.blocked = !sendAfterCompaction({
          action,
          compacted: presend.compactOutcome === "compacted",
          // An UNKNOWN answer is treated exactly like a thrown RPC: we cannot say
          // the session did not shrink, so the send goes.
          attemptFailed:
            presend.compactOutcome === "error" ||
            presend.compactOutcome === "unknown",
          // "Already active" says a run or a compaction was live on this session —
          // the busy-check above can miss one that started during its own await.
          // Blocking on that would withhold a turn for a reason about to expire.
          transientRefusal: isTransientCompactionRefusal(
            presend.compactReasonClass ?? null,
          ),
        });
      }
      if (presend.action !== "send") {
        console.error(
          `[presend] chat=${body.chatId} action=${presend.action} fill=${presend.fillPct ?? "?"}% source=${presend.fillSource ?? "unknown"} overflow=${preTurnOverflowTokens ?? "none"} compaction=${presend.compactOutcome}${presend.compactReasonClass ? `/${presend.compactReasonClass}` : ""} blocked=${presend.blocked}`,
        );
      }
    }

    // (a) Mirror LIVE session meta onto the chat for the header strip (model +
    // reasoning chips + context meter). Fire-and-forget — never blocks/fails the
    // send. NOTE: this `describe` runs BEFORE the turn's reply, so the meter
    // reflects the session as of the LAST COMPLETED turn (a one-turn lag). A v2
    // could re-describe after finalize for during-turn accuracy.
    if (sess) {
      // Published AT ONCE with the roster in hand; the roster's own re-ask runs off this
      // path and reports alone (models-roster.ts) — a slow `models.list` never delays
      // `chat.send` nor holds the describe's figures behind it.
      void publishSessionMeta(
        { chatId: body.chatId, connection: conn, agentId: body.agentId, sessionKey },
        writer,
        { sess, observedAt: describeObservedAt },
      ).catch((e) =>
        console.error(
          "[sessionMeta] skipped (non-fatal):",
          errForLog(e),
        ),
      );
    } else if (
      sessionAbsent &&
      gatewayAtLeast(conn.gatewayVersion, EXPECTED_PERMISSION_MODE_SINCE) === true
    ) {
      // NO SESSION under the key (pruned, deleted, or a key this chat never used): the
      // one this send creates sets no mode. Left alone, the meta kept describing the
      // session that is gone — its visibility, its role, its mode shown as the guard of
      // every later send. Reported as what it is, under this describe's clock: the
      // mode `null`, and with it (one ordered group in setSessionMeta) the rest of the
      // access facts dropped. A newer describe still wins.
      void writer
        .reportSessionMeta(body.chatId, {
          permissionMode: null,
          observedAt: describeObservedAt,
        })
        .catch((e) =>
          console.error(
            "[sessionMeta] absent-session access skipped (non-fatal):",
            errForLog(e),
          ),
        );
    }

    // (b) Re-hydration on a fresh/rolled session (systemSent flips true after the
    // first turn, false on reset; absent session row -> also fresh). The decision is
    // a pure helper (tested).
    // FRESHNESS for re-hydration is TWO signals OR'd:
    //  (1) the gateway's `systemSent === false` — a RESET/rolled session (the
    //      original single-agent trigger: daily/idle reset re-grounds from our store);
    //  (2) `session.firstSendPending` — this bridge has NEVER run a turn on THIS
    //      sessionKey. An agent SWITCH re-keys the gateway session (epoch segment +
    //      new agentId) → acquire() builds a NEW Session → firstSendPending is true.
    // (1) ALONE is insufficient for a switch: the gateway creates a brand-new webchat
    // session with `systemSent` TRUTHY, so a freshly-routed agent's session is
    // misread as "warm" → rehydration is skipped and the new agent answers with ZERO
    // conversation context (the multi-agent context-carryover bug). A warm SAME-agent
    // follow-up keeps its key (segment unchanged) → acquire() REUSES the Session →
    // firstSendPending is already false → no wasteful re-prepend. Capture+clear here.
    // READ firstSendPending for the freshness decision but do NOT consume it yet
    // (codex P2.A): if THIS first send of a freshly-routed session FAILS before the
    // gateway accepts it (oversized attachment / chat.send reject-or-timeout / a
    // beginTurn relaunch), the SAME in-memory Session persists — the retry must still
    // see firstSendPending=true and re-hydrate. It is consumed only AFTER a successful
    // chat.send (below).
    const firstTurnOnSession = session.firstSendPending;
    // `routedSwitch` = Convex marked this a per-turn ROUTED dispatch (the multi-agent
    // path) — a DISTINCT signal from the generic `rehydration` enable knob (codex P2:
    // an admin `rehydration:true` instance must NOT make a NON-routed send's brand-new
    // session re-inject after a bridge restart). Gates the new-session freshness to the
    // multi-agent switch only (see computeFreshSession).
    const routedSwitch = body.config?.routedSwitch === true;
    await settleUnconfirmedClaim(conn, sess);
    const freshSession = computeFreshSession(
      sess,
      firstTurnOnSession,
      routedSwitch,
      // A session replaced under the key since it was claimed holds none of the
      // thread either, however warm it reads.
      conn.claimCreatedSession || conn.sessionReplaced,
    );
    if (freshSession) {
      // A gateway session the bridge considers FRESH (a daily/idle rollover, a
      // redeploy, a per-turn agent switch) is a new session even though no user
      // reset it. The compaction VERDICT describes the OLD one and is preserved
      // across every meta refresh, so without this a failed compaction would go
      // on telling the user their brand-new session cannot answer (codex P2).
      // The WHOLE session-scoped context state, not just the verdict (codex P2):
      // when `sessions.describe` returned no session at all, nothing replaces the
      // old measures either, and an estimate that exceeded its budget would keep
      // warning about a session that no longer exists.
      void writer
        .clearSessionState?.(body.chatId, sessionObservedAt)
        .catch((e) =>
          console.error(
            "[rehydrate] session-state clear skipped (non-fatal):",
            errForLog(e),
          ),
        );
    }
    // LIVE fill from the describe we just did (null when nothing trustworthy is
    // available — the guards below then fall open, P6).
    const liveFill = sess
      ? sessionFill({
          estimatedPromptTokens: preTurnEstimatedPromptTokens,
          promptBudgetBeforeReserve: preTurnPromptBudget,
          totalTokens: preTurnTotalTokens,
          contextTokens: preTurnContextTokens,
          totalTokensFresh: preTurnTotalTokensFresh,
        })
      : null;
    const decision = rehydrationDecision({
      freshSession,
      hasAttachments: hasInlineAttachments,
      attachmentsSafe:
        gatewayAtLeast(conn.gatewayVersion, REHYDRATE_WITH_ATTACHMENTS_SINCE) ===
        true,
      enabled: rehydrationEnabled,
      fill: liveFill,
      command: verbatimCommand,
    });
    let prependedTurns = 0;
    let summaryUsed = false;
    let summaryChars = 0;
    // History that existed but did NOT ride this fresh turn, and why — the one
    // `rehydrate` outcome that leaves the agent as context-less as a skip.
    let historyWithheld: "window" | "frame" | undefined;
    if (decision === "skip_full") {
      // REFUSED, and said so: a chat that silently gets no context is
      // indistinguishable from a rehydration bug. Counts + chatId only (no PHI).
      console.error(
        `[rehydrate] chat=${body.chatId} SKIPPED — session already ${Math.round((liveFill ?? 0) * 100)}% full (>${Math.round(REHYDRATION_MAX_FILL * 100)}%); the gateway already holds this history`,
      );
    } else if (decision === "skip_attachment") {
      // Ship the bare message — on a gateway before REHYDRATE_WITH_ATTACHMENTS_SINCE
      // (or an unidentified one) prepending history to an attachment turn crashes it.
      // KNOWN GAP there (best-effort, strictly better than crashing): this chat lacks
      // pre-attachment context until the session next rolls. Counts/chatId only.
      console.error(
        `[rehydrate] chat=${body.chatId} SKIPPED — attachment present on gateway ${conn.gatewayVersion ?? "<unknown>"} (gateway-crash guard)`,
      );
    } else if (decision === "rehydrate") {
      // FOR this agent: in a room several agents answer, and each reply must say who
      // wrote it — the agent must not take another's answer for its own.
      const forAgent =
        body.instanceName !== undefined && body.instanceName !== null && body.agentId
          ? { instanceName: body.instanceName, agentId: body.agentId }
          : undefined;
      let ctx = await writer.getRehydrationContext(
        body.chatId,
        body.messageId,
        forAgent ? { forAgent } : {},
      );
      // Too long for THIS session: asked again, CUT to what fits, rather than the
      // agent getting no history at all (an agent switch can land on a narrower
      // window than the one the history was budgeted for).
      let askedWithin: number | undefined;
      // The composer answers `null` below its floor (MIN_REHYDRATION_CHARS): a re-ask
      // that comes back empty WITHHELD the history the first answer had.
      if (
        ctx.history &&
        !composedPromptFits({
          historyChars: ctx.history.length,
          userChars: String(body.text ?? "").length,
          separatorChars: 2,
          windowTokens: preTurnContextTokens,
        })
      ) {
        const room = historyCharsThatFit({
          userChars: String(body.text ?? "").length,
          separatorChars: 2,
          windowTokens: preTurnContextTokens,
        });
        if (room !== null && room > 0) {
          console.error(
            `[rehydrate] chat=${body.chatId} history ${ctx.history.length}c over the live window — asked again within ${room}c`,
          );
          askedWithin = room;
          ctx = await writer.getRehydrationContext(body.chatId, body.messageId, {
            ...(forAgent ? { forAgent } : {}),
            maxChars: room,
          });
        }
        if (!ctx.history) historyWithheld = "window";
      }
      // The FRAME, beside inline attachments: the history rides the same chat.send
      // as the base64, and an oversized frame makes the gateway close the socket.
      // The guard below sizes the base64 against what the envelope leaves; the
      // history is the term this adds, measured in the bytes it takes ON the frame
      // (UTF-8 after JSON escaping — a character can cost up to six). Too big: asked
      // again within what the frame leaves, and if even that does not fit, the turn
      // goes bare rather than over the limit. An unknown maxPayload leaves no proven
      // room, so it goes bare too.
      if (ctx.history && hasInlineAttachments) {
        const roomBytes = historyFrameRoomBytes({
          maxPayload: conn.maxPayload,
          base64Bytes: inlineBase64Bytes,
        });
        if (!historyFitsFrame(ctx.history, roomBytes)) {
          const roomChars = historyCharsForFrameRoom(roomBytes);
          const within =
            askedWithin === undefined ? roomChars : Math.min(askedWithin, roomChars);
          if (within > 0) {
            console.error(
              `[rehydrate] chat=${body.chatId} history over the frame beside ${inlineBase64Bytes}B of attachments — asked again within ${within}c`,
            );
            ctx = await writer.getRehydrationContext(body.chatId, body.messageId, {
              ...(forAgent ? { forAgent } : {}),
              maxChars: within,
            });
          }
          if (!ctx.history) {
            console.error(
              `[rehydrate] chat=${body.chatId} SKIPPED — the history asked within the frame came back empty (below the composer's floor)`,
            );
            historyWithheld = "frame";
          } else if (!historyFitsFrame(ctx.history, roomBytes)) {
            console.error(
              `[rehydrate] chat=${body.chatId} SKIPPED — no history fits the frame beside ${inlineBase64Bytes}B of attachments (maxPayload ${conn.maxPayload ?? "unknown"})`,
            );
            ctx = { ...ctx, history: null, turnCount: 0 };
            historyWithheld = "frame";
          }
        }
      }
      // The COMPOSED prompt — history + separator + the user's own text — bounded
      // in TOKENS against the live window (G-10). The composer bounds the history
      // block alone, in characters, so a long message on top of a full-budget
      // history composed a prompt the session could not take. The SMALLEST window
      // decides: an agent switch can narrow the context under the history.
      const composedFits =
        !ctx.history ||
        composedPromptFits({
          historyChars: ctx.history.length,
          userChars: String(body.text ?? "").length,
          separatorChars: 2,
          windowTokens: preTurnContextTokens,
        });
      if (ctx.history && !composedFits) {
        historyWithheld = "window";
        console.error(
          `[rehydrate] chat=${body.chatId} SKIPPED — composed prompt exceeds the live window (history=${ctx.history.length}c + text=${String(body.text ?? "").length}c vs window=${preTurnContextTokens ?? "?"}tok)`,
        );
      }
      if (ctx.history && composedFits) {
        // The history is PREPENDED, so every mention offset computed on the
        // user's own text now points into the history. Shifted by exactly what
        // was put in front — upstream refuses the WHOLE send on a span that does
        // not re-anchor, so a mention left unshifted would cost the turn.
        mentionPrefix = ctx.history.length + 2; // the history plus "\n\n"
        message = `${ctx.history}\n\n${body.text}`;
        prependedTurns = ctx.turnCount;
        // History was INJECTED (verbatim turns OR a summary-only rehydration
        // where turnCount is 0): the gateway will chew it silently either way,
        // so the processing_history phase applies to both (codex P3).
        turnWasRehydrated = true;
        summaryUsed = ctx.summaryUsed ?? false;
        summaryChars = ctx.summaryChars ?? 0;
        // Decision log (no PHI — counts + chatId only).
        console.error(
          `[rehydrate] chat=${body.chatId} fresh session -> prepended ${ctx.turnCount} prior turn(s)`,
        );
      }
    } else {
      // skip_warm / skip_disabled were SILENT — which is exactly why the multi-agent
      // "switched agent has no context" bug needed a live bench to diagnose. Log the
      // decision (content-free: chatId + decision + the freshness inputs) so a future
      // rehydration miss is visible in the bridge log without a repro. Loud ONLY when
      // rehydration was ENABLED (a routed/forced turn that still skipped is the signal);
      // a plain disabled-by-config turn stays quiet at debug level.
      const line = `[rehydrate] chat=${body.chatId} ${decision} (firstSend=${firstTurnOnSession} systemSent=${JSON.stringify((sess as { systemSent?: unknown } | undefined)?.systemSent)} enabled=${rehydrationEnabled})`;
      if (decision === "skip_warm" && rehydrationEnabled) console.error(line);
      else if (process.env.BRIDGE_DEBUG) console.error(line);
    }
    // Content-free reconstruction trace of the decision (keyed chatId:outboxId in
    // Convex) so the obs MCP can show WHY a (cross-agent) turn re-injected history or
    // not — no local repro needed next time. Fire-and-forget; routed agent NAMES only.
    // Prepended history can still be taken back by the FINAL frame check below, so
    // that trace waits for it (performSend flushes it on every exit); a trace with no
    // history riding leaves now, as before.
    rehydrateTrace.hold({
      chatId: body.chatId,
      outboxId: body.outboxId,
      decision,
      freshSession,
      routedSwitch,
      prependedTurns,
      routedAgentId: body.agentId,
      routedInstanceName: body.instanceName,
      switchedFromAgentId: body.switchedFromAgentId,
      switchedFromInstanceName: body.switchedFromInstanceName,
      ...(summaryUsed ? { summaryUsed, summaryChars } : {}),
      ...(historyWithheld !== undefined ? { historyWithheld } : {}),
      // Pre-send guard (W2): WHY this turn was informed / compacted / withheld.
      // Enums + one integer percent — the reason class is bucketed, never raw.
      presendAction: presend.action,
      presendFillPct: presend.fillPct,
      presendFillSource: presend.fillSource,
      presendCompaction: presend.compactOutcome,
      presendBlocked: presend.blocked,
      ...(presend.compactReasonClass !== undefined
        ? { presendCompactReasonClass: presend.compactReasonClass }
        : {}),
    });
    if (mentionPrefix === 0) rehydrateTrace.flush();
  } catch (err) {
    console.error(
      "[rehydrate] skipped (non-fatal):",
      errForLog(err),
    );
  }

  // The ONE outcome of the guard that stops a send. OUTSIDE the try above on
  // purpose: that catch makes every failure of the guard fall open, so a block can
  // only ever come from the explicit assignment above — never from a thrown
  // anything. The turn ends immediately as `context_length`, with no provider
  // spend, and its card carries the two wired actions (compact / branch).
  if (presend.blocked) {
    throw new ContextBlockedError(presend.fillPct);
  }

  // THE OWNER'S PERMISSION MODE, put on THIS session before the turn
  // (providers/openclaw/permission-mode.ts). A per-turn switch, a rotated segment and a
  // session recreated after it was pruned each open a session that holds no mode; a mode
  // changed elsewhere (the Control UI) is brought back to the conversation's. Compared
  // with the describe in hand, so an unchanged mode costs no RPC. OUTSIDE the fail-open
  // block above on purpose: a refusal withholds the turn (`permission_mode_not_applied`)
  // — a turn never runs under permissions nobody chose.
  let enforcedPermission: PermissionEnforcement | null = null;
  if (body.permissionModesManaged === true && body.permissionModeChoice !== undefined) {
    enforcedPermission = await enforcePermissionMode({
      choice: body.permissionModeChoice,
      fullAuthorized: body.permissionModeFullAuthorized === true,
      gatewayVersion: conn.gatewayVersion,
      sessionKey,
      described: sessionAbsent ? null : describedPermission,
      sessionAbsent,
      sessionConfirmed: sessionDescribed,
      // A write-scoped mode rides the owner's own socket, so the session it creates is
      // theirs; `full` rides the administrative socket in trusted-proxy mode, and a
      // session created there would be the bridge's for life (claimSessionForOwner).
      // Undecidable read + `full` in trusted-proxy ⇒ the turn is withheld, named.
      mayCreateSession:
        presendConfig?.openclawAuthMode !== "trusted-proxy" ||
        body.permissionModeChoice !== "full",
      patch: (params) => patchSession(conn, presendConfig, params, 10_000),
    });
    if (enforcedPermission.patched) {
      console.log(
        `[permissions] chat=${body.chatId} session set to ${enforcedPermission.mode ?? "default"} before the turn${
          enforcedPermission.savedNotApplied ? " (a live run on it was stopped)" : ""
        }`,
      );
      // The header's facts described the session BEFORE the patch; re-described so the
      // reader sees the mode the turn runs under. Fire-and-forget, newer describe wins.
      void publishDescribedSession(
        { connection: conn, sessionKey, chatId: body.chatId, agentId: body.agentId },
        writer,
      ).catch((e) =>
        console.error(
          "[sessionMeta] post-permission describe skipped (non-fatal):",
          errForLog(e),
        ),
      );
    }
  }

  // THE OWNER'S KNOWLEDGE CHOICE for this turn's agent, put on THIS session before the
  // turn (providers/openclaw/knowledge-policy.ts) — same rule as the permission mode: a
  // per-turn switch, a rotated segment or a recreated session each start with the agent's
  // default, so the conversation's choice is (re)applied to every session Atrium uses.
  // Compared with the describe in hand: an unchanged choice costs no RPC. A refusal
  // withholds the turn (`knowledge_policy_not_applied`) — never a turn searching
  // sources the owner turned off.
  // The override the session was brought to (codex pass 13: a `sources` choice over an
  // `off` default carries `auto`); undefined until known — the choice's own then.
  let knowledgeDesired: KnowledgeOverride | null | undefined;
  if (body.knowledgeChoice !== undefined) {
    const knowledgeChoice = body.knowledgeChoice;
    let enforcedKnowledge: KnowledgeEnforcement | "superseded";
    // What the last check compares with: the override the enforcement brought the session to.
    try {
      // Under the session's knowledge lock: no on-the-spot apply can write between this
      // comparison and the write, and one that wrote since our describe is seen.
      enforcedKnowledge = await withKnowledgeLock(knowledgeLockGuard, async () => {
        // A NEWER choice already reached this session (an apply made after the last
        // gate decided this turn): it is the owner's latest intent — never overwritten
        // with this turn's older one.
        if (
          body.knowledgeRevision !== undefined &&
          body.knowledgeRevision < knowledgeLockGuard.revision
        ) {
          return "superseded" as const;
        }
        let stored = sessionAbsent ? null : describedKnowledge;
        let absent = sessionAbsent;
        if (knowledgeLockGuard.writes !== knowledgeWritesAtDescribe) {
          // Our describe predates a write: what the session holds NOW is compared.
          const fresh = await describeSessionAnswer(conn, sessionKey).catch(
            () => ({ kind: "unreadable" }) as const,
          );
          absent = fresh.kind === "absent";
          stored =
            fresh.kind === "session"
              ? readKnowledgeOverride(fresh.sess)
              : fresh.kind === "absent"
                ? null
                : undefined;
        }
        try {
          const enforced = await enforceKnowledgePolicy({
            choice: knowledgeChoice,
            sessionKey,
            agentId: body.agentId,
            stored,
            sessionAbsent: absent,
            conn,
            // The conversation's own socket: in trusted-proxy mode the owner's, so the
            // session it creates is theirs (the same call the claim makes).
            createSession: () =>
              conn.request("sessions.create", { key: sessionKey, agentId: body.agentId }, 10_000),
          });
          noteAppliedKnowledgeRevision(
            knowledgeLockGuard,
            body.knowledgeRevision,
            enforced.desired,
            choiceSelection(knowledgeChoice),
          );
          return enforced;
        } finally {
          knowledgeLockGuard.writes += 1;
        }
      });
    } catch (err) {
      if (err instanceof KnowledgePolicyNotAppliedError) {
        report.knowledge = {
          status: "failed",
          reason: err.reason,
          ...(body.knowledgeRevision === undefined ? {} : { revision: body.knowledgeRevision }),
        };
      }
      throw err;
    }
    report.knowledge =
      enforcedKnowledge === "superseded"
        ? {
            status: "superseded",
            ...(body.knowledgeRevision === undefined ? {} : { revision: body.knowledgeRevision }),
          }
        : {
            status: enforcedKnowledge.inert === true
              ? "inert"
              : enforcedKnowledge.dropped !== undefined
                ? "clamped"
                : enforcedKnowledge.changed
                  ? "applied"
                  : "unchanged",
            ...(enforcedKnowledge.dropped === undefined ? {} : { dropped: enforcedKnowledge.dropped }),
            ...(enforcedKnowledge.snapshot === null ? {} : { snapshot: enforcedKnowledge.snapshot }),
            ...(body.knowledgeRevision === undefined ? {} : { revision: body.knowledgeRevision }),
          };
    if (enforcedKnowledge !== "superseded") knowledgeDesired = enforcedKnowledge.desired;
    if (enforcedKnowledge !== "superseded" && enforcedKnowledge.changed) {
      console.log(
        `[knowledge] chat=${body.chatId} session set to ${body.knowledgeChoice.kind} before the turn`,
      );
    }
  }

  // Shared-fs INBOUND (Phase 3): stream each tool-read reference to the shared
  // volume and APPEND a `[FICHIERS REÇUS]` block with the gateway-visible paths to
  // the message (the agent reads the files BY PATH). Fetch/size/collision failures
  // drop one file; an unsafe path or uncertain cleanup rolls back the batch and
  // fails the turn. Reference files do
  // NOT set hasInlineAttachments, so they bypass the frame guard + rehydration guard.
  if (body.referenceAttachments.length > 0 && inbound !== null && verbatimCommand) {
    // A shared-fs file reaches the agent only as PATH TEXT appended to the message, and
    // a command's text is never extended. Convex refuses a command with files at the
    // send (convex/send.ts), so only an older Convex or a direct caller gets here: the
    // command goes out as typed, the files are not staged, and the log says so.
    console.error(
      `[inbound-media] chat=${body.chatId} ${body.referenceAttachments.length} file(s) NOT staged — the message is a gateway command, sent exactly as typed`,
    );
  } else if (body.referenceAttachments.length > 0 && inbound !== null) {
    const staged = await stageInboundReferences(
      body.referenceAttachments,
      body.clientMessageId,
      inbound,
      (name, reason) =>
        console.error(`[inbound-media] dropped ${name}: ${reason}`),
    );
    const block = buildFilesReceivedBlock(
      staged,
      body.config?.injections?.inbound_files,
    );
    if (block.length > 0) message = message ? `${message}\n${block}` : block;
  }

  // Outbound delivery contract (gateway-visible only): tell the agent how to make
  // a generated file DOWNLOADABLE in this webchat (write to the outbound dir + emit
  // `MEDIA:<path>`). Without it the agent writes a markdown link to a local path
  // that the webchat can't host → "I couldn't attach it" (the reported bug). Mirror
  // of the proven OpenWebUI pipe. Skipped when outbound media is off.
  // A gateway generation on which a DELIVERED FILE poisons the session is never asked
  // to deliver one. The instruction below is what talks the agent into it, and Atrium
  // owns that instruction — so this is the one place the known-broken list can act
  // without guessing at capabilities (see `mediaDeliveryPoisonReason`). An operator
  // running a patched image re-enables it with OPENCLAW_ATTACHMENT_FIX_ATTESTED.
  // The EFFECTIVE version, not just the live one: a degraded hello leaves
  // `gatewayVersion` null on a gateway the operator has configured as 2026.8.x, and
  // reading only the live field silently disarmed the quarantine (codex). The
  // attestation is PER INSTANCE for the same reason — one bridge serves several
  // gateways, and attesting a patched image must not re-arm the instruction beside it.
  // "openclaw" is not a guess: `performSend` takes a session whose connection is an
  // OpenClawConnection, and the Hermes leg returns before reaching it.
  // The LIVE version, or nothing. A configured fallback may only ever CONFIRM the
  // quarantine, never lift it: after a rollback to 2026.8.x with a degraded hello, a
  // config still reading 2026.9.1 was answering "safe" for a gateway that poisons —
  // exactly the skew this guard exists for (codex). An unreadable live version is an
  // unidentified gateway, and the fallback cannot make it identified.
  const liveVersion = session.connection.gatewayVersion;
  const liveParsed =
    liveVersion !== null &&
    liveVersion !== undefined &&
    parseVersion(liveVersion) !== null
      ? liveVersion
      : null;
  const configured = mediaGuard?.gatewayVersionFallback ?? null;
  const effectiveGatewayVersion = liveParsed ?? configured;
  const unidentified = liveParsed === null;
  const poisonReason = mediaGuard?.attachmentFixAttested
    ? null
    : unidentified
      ? // FAIL CLOSED on an unidentified gateway. The instruction is the one thing that
        // can destroy a session outright, and "no version" is not evidence of safety —
        // a degraded hello on a stock 2026.8.x reaches exactly this branch. The way out
        // is positive: attest the instance. The turn still goes through either way.
        "the gateway version is unknown, so a delivered file cannot be proven safe"
      : mediaDeliveryPoisonReason("openclaw", effectiveGatewayVersion);
  if (verbatimCommand) {
    // A command is never extended (see `verbatimCommand`): the instruction would become
    // its arguments.
  } else if (deliveryDir !== null && poisonReason === null) {
    // `media_delivery` injection: the admin's resolved text, the bridge's own default
    // (pre-feature Convex), or NOTHING when the admin disabled it. See the function.
    message = applyMediaDeliveryInjection(
      message,
      deliveryDir,
      body.config?.injections?.media_delivery,
    );
  } else if (deliveryDir !== null) {
    warnOnce(
      // PER INSTANCE, because the attestation and the fix are per instance: one bridge
      // serving several instances of the same version logged the first one only, and
      // the message never said which target was quarantined (codex).
      `media-delivery-poison:${body.instanceName ?? "<none>"}:${effectiveGatewayVersion}`,
      `[media] outbound delivery instruction WITHHELD for instance ` +
        `${body.instanceName ?? "<unnamed>"} on gateway ` +
        `${effectiveGatewayVersion ?? "<unknown>"}: ${poisonReason}. A session that ` +
        "already ran a " +
        "turn BEFORE this bridge version still carries the old instruction in its " +
        "gateway history — open a new chat there. Set OPENCLAW_ATTACHMENT_FIX_ATTESTED " +
        "to this instance name (or *) if the image carries the fix.",
    );
  }

  const sendKey = await resolveSendIdentity(sessionKey, body.clientMessageId, body.sendId, body.chatId);
  report.sendId = sendKey;
  const params: Record<string, unknown> = {
    sessionKey,
    message,
    idempotencyKey: sendKey,
  };
  // THE PERMISSIONS THE READER SAW. The gateway compares this with the mode STORED
  // on the session (`entry.permissionMode ?? null`, chat-send-session-settings.ts)
  // and refuses before anything starts when they differ — a mode changed in the
  // Control UI never runs a turn the person sent under another. Only to a gateway
  // that knows the field: its params object is closed, and an older one would
  // refuse the whole send over an unknown key.
  //
  // …except the mode of a session that no longer EXISTS. The guard was read in Convex
  // before this send reached us, so it still carries the mode of the session that is
  // gone, while the one this send creates holds none: the gateway compares
  // `entry?.permissionMode ?? null` with the guard (chat-send-session-settings.ts) and
  // would refuse the person's turn for a change they never made. Sent as `null`, not
  // omitted: identical while the key stays empty (null === null), and still a refusal
  // if a session carrying a mode appeared under the key since our describe — omitted,
  // that turn would run under a mode nobody was shown.
  //
  // A conversation whose owner CHOSE a mode carries that mode, as applied just above:
  // the guard then says "run only under the mode this conversation holds", and a change
  // slipped in between the patch and the send refuses the turn instead of running it.
  if (
    enforcedPermission !== null &&
    gatewayAtLeast(conn.gatewayVersion, EXPECTED_PERMISSION_MODE_SINCE) === true
  ) {
    params.expectedPermissionMode = enforcedPermission.mode;
  } else if (
    body.expectedPermissionMode !== undefined &&
    gatewayAtLeast(conn.gatewayVersion, EXPECTED_PERMISSION_MODE_SINCE) === true
  ) {
    params.expectedPermissionMode = sessionAbsent ? null : body.expectedPermissionMode;
  }
  // MENTIONS for the gateway's own inbox. Best-effort by construction: the
  // person has ALREADY been told by Atrium, so a gateway that cannot carry the
  // mention costs nothing anybody depends on — while a malformed span would cost
  // the whole turn. Every reason to drop is named in the log.
  //
  // NOT ATTEMPTED. Measured live on 2026-09-12 against gateway 2026.9.2, in
  // trusted-proxy mode, with a real gateway profile on both sides: the mapping
  // works and the send is then refused outright —
  //
  //   INVALID_REQUEST: Human mentions require a signed-in Control UI chat.
  //   Remove the selected mentions to use this mode.
  //
  // The bridge is an operator client, not a signed-in Control UI chat, so nothing
  // we configure reaches that condition. And the refusal costs the WHOLE TURN, not
  // the mention: the person's message never runs. So the forward is not attempted
  // at all, rather than declared and refused.
  //
  // `resolveGatewayMentions` is kept: the canonical → profile mapping is correct
  // and proven where people are named by canonical (it forwards nobody where they
  // are named by email), and the day upstream admits another client class this
  // call is the one line to restore. Until then it stays unwired on purpose.
  void resolveGatewayMentions;
  if (hasInlineAttachments) {
    // Frame guard: inbound attachments ride THIS chat.send as inline base64, so
    // the whole frame must fit the gateway's maxPayload — an oversized frame makes
    // the gateway CLOSE the connection (live-verified: a 20.9 MiB pptx → base64
    // ≈ 27.9 MiB > maxPayload 25 MiB → GATEWAY_DISCONNECTED). Reject with a
    // classified, non-fatal ATTACHMENT_TOO_LARGE BEFORE sending, so one oversized
    // file never drops the socket. We size by the SUM of attachment base64 only;
    // the message + JSON structure ride the fixed envelope reserved inside
    // base64FitsFrame — same accounting as the Convex dispatch + composer cap, so a
    // file at the advertised cap plus a normal prompt is never rejected here.
    // Derived from the gateway-announced maxPayload (no hardcoded size); only
    // skipped when maxPayload is not yet known (the composer + Convex are the
    // earlier gates).
    // Re-hydrated history, when it rides, was sized against what this check leaves
    // (`historyFrameRoomBytes` above): it is the one term added to what the
    // envelope already reserves.
    const base64Bytes = inlineBase64Bytes;
    if (
      conn.maxPayload !== null &&
      !base64FitsFrame(base64Bytes, conn.maxPayload)
    ) {
      throw new Error(
        `attachment too large for the gateway frame ` +
          `(base64 ${base64Bytes} > maxPayload ${conn.maxPayload})`,
      );
    }
    // Per-attachment guard: the gateway ALSO bounds each attachment's decoded size
    // (`policy.attachments`), an image more tightly, and refuses the whole send for
    // one file over it — after the frame was written. Same classified refusal, before
    // sending; nothing is refused when the gateway advertised no ceiling.
    const oversized = firstOversizedAttachment(body.attachments, conn.attachmentCeilings);
    if (oversized !== null) {
      throw new Error(
        `attachment too large for the gateway ` +
          `(${oversized.image ? "image" : "file"} of ${oversized.decodedBytes} bytes > ${oversized.ceiling})`,
      );
    }
    params.attachments = body.attachments;
  }
  // THE FINAL FRAME, measured exactly as the client will write it. The checks above
  // size parts of it — the base64 against the envelope, the history against what the
  // envelope leaves — and the user's text is bounded by none of them: a file at the
  // composer's cap plus a long pasted text overflows even bare, and the received-files
  // block and the delivery instruction were appended after the history was sized. A
  // frame over `maxPayload` makes the gateway CLOSE the socket. History is taken back
  // off here (never the user's message); a frame that still does not fit is refused
  // by name at the one door every chat.send goes through (issueChatSend), against the
  // limit of the socket that actually carries it.
  if (conn.maxPayload !== null && mentionPrefix > 0) {
    const frameBytes = chatSendFrameBytes(params);
    if (frameBytes > conn.maxPayload) {
      console.error(
        `[rehydrate] chat=${body.chatId} history WITHDRAWN — the composed frame (${frameBytes}B) would exceed maxPayload ${conn.maxPayload}`,
      );
      message = message.slice(mentionPrefix);
      params.message = message;
      mentionPrefix = 0;
      turnWasRehydrated = false;
      rehydrateTrace.historyWithdrawn("frame");
    }
  }
  rehydrateTrace.flush();
  // Response frames can race ahead of the chat.send `res` ack on the shared
  // socket. ARM the pre-ack buffer just before the request so the RunManager
  // captures any such frame while the sink is inactive and REPLAYS it in
  // beginTurn (after seeding ownRunIds from the ack runId) — the start of a
  // streaming response is never dropped. Arming is scoped to THIS send→ack
  // window, so a stray frame between turns is never buffered or replayed.
  // LAST CHECK before the gateway sees anything (codex P1): everything above may
  // have blocked for minutes, and past the deadline this dispatch is no longer ours
  // to send — Convex has settled the row and moved the conversation on.
  // Read HERE, after the waits above (codex P1): beginTurn arms the new turn's silence
  // budget from this instant, and a clock read before a minutes-long hold would hand
  // the turn a deadline already spent.
  const now = session.clock();
  assertBeforeSendDeadline(sendReceivedMs, Date.now(), body.dispatchAgeMs);
  // THE LAST KNOWLEDGE CHECK, run by issueChatSend SYNCHRONOUSLY right before the
  // request — whichever socket sends, after every wait (the participant's socket
  // opening, its ownership proof, a fallback): between the choice being put on the
  // session above and the send, the owner may have made a newer choice whose apply
  // failed or has not run. Then this turn would go out under a choice the owner
  // replaced: withheld by name, the outcome reported. A newer choice CONFIRMED on the
  // session lets the turn go (it runs under the newest choice). (codex passes 3 and 6)
  const knowledgeGate: ChatSendGate =
    body.knowledgeChoice === undefined
      ? NO_CONVERSATION_CHOICE
      : knowledgeChatSendGate(
          knowledgeLockGuard,
          body.knowledgeRevision,
          (reason) => {
            report.knowledge = {
              status: "failed",
              reason,
              ...(body.knowledgeRevision === undefined ? {} : { revision: body.knowledgeRevision }),
            };
          },
          {
            desired: knowledgeDesired !== undefined ? knowledgeDesired : desiredOverride(body.knowledgeChoice),
            // The last await before the request: what the session holds NOW, read by
            // the PLUGIN (policy.get) — its answer also proves it is still loaded to
            // process the choice (codex pass 10). Same single round-trip as a describe.
            read: () => readSessionPolicy(conn, sessionKey, body.agentId),
            // The ORIGINAL selection bounds what the turn may search (codex pass 21).
            selection: choiceSelection(body.knowledgeChoice),
            onClamped: (dropped) => {
              report.knowledge = {
                status: "clamped",
                dropped,
                ...(body.knowledgeRevision === undefined ? {} : { revision: body.knowledgeRevision }),
              };
            },
          },
        );
  // How this send lands, decided like the Control UI's submit.
  const plan = await planProjectedSend(session, body, session.clock);
  if (plan.queueMode !== undefined) params.queueMode = plan.queueMode;
  if (plan.path === "input") {
    await sendHeldInput(session, conn, params, body, presendConfig, speakers, knowledgeGate, {
      sendKey,
      verbatimCommand,
      queueMode: plan.queueMode,
      predatingRunIds: plan.predatingRunIds,
    });
    return;
  }
  session.runManager.armReplayBuffer();
  // The send enters the reconciler's input guard: until the gateway settles it, every
  // read asks about it (`inputRunIds`). Shadow-only — nothing here decides the send.
  session.transcriptShadow?.noteSend(sendKey);
  // The ACK's status, for the transcript reconciler (`ok` ⇒ read the transcript back).
  let ackStatus: unknown = undefined;
  try {
    // WHO SENDS. The conversation's socket (the owner's), unless this turn is a
    // participant's on an instance that lets them speak as themselves — then their
    // own socket sends, and only sends: the owner's socket stays the one consumer.
    const sent = await sendRecoveringTimeout({
      send: () =>
        sendAsSpeaker(
          conn,
          params,
          // The widget declaration a participant's socket makes is the one the
          // conversation's socket ACTUALLY holds, not the wish this body carries: a switch
          // deferred by a live call (or a turn still streaming) keeps the conversation
          // socket — and its normalizer — on the old declaration, and a participant's
          // socket declaring otherwise would make the gateway answer with widgets the
          // receiving normalizer drops.
          { ...body, inlineWidgets: session.runManager.widgetsEnabled },
          presendConfig,
          speakers,
          knowledgeGate,
        ),
      ask: () => askGatewayForInput(session.connection, sessionKey, sendKey),
      closed: () => session.connection.isClosed,
      log: (line) => console.warn(`[send] chat=${body.chatId} ${line}`),
    });
    // Received without an ACK: the gateway holds it; its run is this send's (the client
    // run id is the idempotency key) — the answer a repeated key gets, `in_flight`.
    const response = sent.kind === "acked" ? sent.response : { payload: { status: "in_flight", runId: sendKey } };
    // The gateway ACCEPTED the message (with any prepended re-hydration history) — only
    // now consume firstSendPending (codex P2.A). A failed send above leaves it true so a
    // retry of this freshly-routed session re-hydrates again; a post-ack beginTurn throw
    // is fine to consume past (the gateway already has the re-grounded message).
    // …EXCEPT for a gateway command, which carried no history (`skip_command`): the
    // flags stay set, so the next ordinary turn on this session is still re-grounded.
    if (!verbatimCommand) session.firstSendPending = false;
    // CONSUMED with the send that carried the history, like firstSendPending. Left
    // set, the claim's "I created this session" verdict made EVERY later turn on this
    // socket read as fresh and re-prepend the whole thread (measured live on the
    // trusted-proxy bench, 2026-09-25: a second turn logged `fresh session ->
    // prepended 2 prior turn(s)`). A failed send above keeps it, so a retry of that
    // first turn still re-hydrates.
    if (!verbatimCommand) {
      conn.claimCreatedSession = false;
      conn.sessionReplaced = false;
    }
    // An ACK that names no run never leaves the turn open to ANY run of the session: the
    // send's identity IS the run the gateway starts for it (the
    // `chat.send` idempotency key — `const clientRunId = p.idempotencyKey`, upstream
    // src/gateway/server-methods/chat-send-session.ts:103 at v2026.9.8 — is the ACK's runId).
    const ackRunId = extractRunId(response) ?? (sendKey !== "" ? sendKey : null);
    ackStatus = (response as { payload?: { status?: unknown } } | undefined)?.payload?.status;
    // Anchor the RAW user text for orphan-recovery boundary validation — NOT
    // params.message: the enriched message can END with static injections (the
    // [LIVRAISON] media-delivery block) identical on every turn, which would
    // make a stale previous-turn transcript pass the endsWith check (codex P1).
    // The transcript's user entry CONTAINS the raw text even when wrapped.
    await session.runManager.beginTurn(now, ackRunId, {
      expectedSessionId: preSendSessionId,
      pressure: (() => {
        // THE fill, derived ONCE, here, from the describe as it stands at send
        // time (post-compaction when the guard shrank the session) — and carried
        // WITH ITS SOURCE all the way into the trace.
        //
        // The pressure trace used to recompute its own `totalTokens/contextTokens`
        // in Convex, so the same session had THREE readings of "how full is it":
        // the guard's, the trace's, and the header meter's. They agreed only by
        // accident, and when a turn died of `context_length` at a displayed 51 %
        // nothing said which figure had decided — the counter branch (blind to
        // tool schemas and injected context) is indistinguishable from the
        // gateway's own estimate once the label is dropped (live prod 2026-08-05).
        const detail = sessionFillDetail({
          estimatedPromptTokens: preTurnEstimatedPromptTokens,
          promptBudgetBeforeReserve: preTurnPromptBudget,
          totalTokens: preTurnTotalTokens,
          contextTokens: preTurnContextTokens,
          totalTokensFresh: preTurnTotalTokensFresh,
        });
        return {
          totalTokens: preTurnTotalTokens,
          contextTokens: preTurnContextTokens,
          costUsd: preTurnCostUsd,
          fillPct: detail.fill === null ? null : Math.round(detail.fill * 100),
          fillSource: detail.source,
          // The window's OWNER (see preTurnModel): without it a fill percentage
          // cannot be checked against the model that actually had to hold it.
          model: preTurnModel,
          // Never sent as such: it names the cause of a missing reading.
          describe: presendDescribeOutcome,
        };
      })(),
      rehydrated: turnWasRehydrated,
      // Correlation for outboxReconcile: the assistant row this turn opens carries
      // the id of the send that caused it, so "this dispatch never ran" becomes a
      // fact instead of a guess.
      dispatchOutboxId: body.outboxId,
      // The guard shrank the session for THIS send: a `context_length` answer is
      // then transient, and Convex may re-dispatch it once.
      compactedBeforeSend: presend.compactOutcome === "compacted",
      // OUR compaction rotates the session id, which is how the normalizer detects a
      // preflight compaction. Its cause travels with THIS send's turn, or the marker
      // would say a compaction happened and stay silent on why — `session.operation`,
      // the only source of the gateway's own reason, is unreachable from this
      // connection (see session.ts).
      ...(presend.compactOutcome === "compacted" ? { presendCompactionCause: "pre_compaction" } : {}),
      interruptActive: plan.queueMode === "interrupt",
    });
  } catch (err) {
    // ANY failure in the armed send→turn-start window: chat.send rejected (e.g. the
    // gateway refused the attachment), OR beginTurn threw AFTER the ack (e.g. its
    // startAssistant write hit the Convex write timeout). The buffer is still armed
    // either way — disarm it (idempotent) so no armed window lingers buffering stray
    // frames until the next send. Then re-throw for the /send handler to classify +
    // report — a failed turn must NEVER wedge the session (bridge robustness #1).
    // The disarm may open a SPONTANEOUS announce turn (frames stashed during
    // the failed send window) — the wake fires AFTER that async open settles
    // (its recv deadline is armed by then), so the consume loop re-evaluates
    // with the fresh deadline instead of racing back to a null-timeout park.
    session.runManager.disarmReplayBuffer(session.clock(), () =>
      session.wake(),
    );
    // A refused send stays in the guard as FAILED: whether the gateway holds it anyway
    // is what the guard measure checks (a post-ACK failure keeps its ACK status).
    session.transcriptShadow?.noteAck(ackStatus ?? "error", sendKey);
    throw err;
  }
  // beginTurn armed the recv/grace deadline from OUTSIDE the consume loop. If
  // that loop is already blocked on a null-timeout frame wait (idle session, or
  // the whole reply arrived in the pre-ack buffer), it would never re-evaluate
  // its deadline and the turn would hang in "streaming" forever — wake it so the
  // recv guard is installed and fires.
  session.wake();
  session.transcriptShadow?.noteAck(ackStatus, sendKey);
}

/** The timeout of a one-row `chat.history` read of the session's run facts. */
const SESSION_FACTS_RPC_TIMEOUT_MS = 8_000;

/** Does the gateway report a run active on this session (chat.history
 *  `sessionInfo.hasActiveRun` / `activeRunIds` / `inFlightRun`)? An unreadable answer
 *  counts as active: a compaction interrupts the run it would land on. */
export async function gatewayRunsOn(session: BridgeSession, chatId: string): Promise<boolean> {
  try {
    const res = await session.connection.request(
      "chat.history",
      chatHistoryParams({ sessionKey: session.sessionKey, limit: 1, maxChars: 1 }, null),
      SESSION_FACTS_RPC_TIMEOUT_MS,
    );
    const facts = readSessionRunFacts((res as { payload?: unknown }).payload);
    return facts === null || facts.hasActiveRun === true || liveRunIds(facts).length > 0;
  } catch (err) {
    console.error(
      `[presend] chat=${chatId} session read before compaction failed (treated as busy):`,
      errForLog(err),
    );
    return true;
  }
}

/** What a projected stop needs of the chat's live session (`/abort`). */
export interface ProjectedStopLive {
  sessionKey: string;
  runManager: { foregroundRunId: string | null; noteUserAbort(): void };
}

/**
 * THE CONTROL UI'S STOP, planned (projection `on`, design §3.4): which run it names
 * (`projectedStopRun` — only the targeted session's own), and the user-abort flag set on
 * the live session ONLY when that session is the target: flagging the parent for a
 * sub-agent's stop would repaint the parent's next frames as the user's stop. Null: a
 * discard without the input's run (invalid body).
 */
export function planProjectedStop(
  peeked: ProjectedStopLive | undefined,
  sessionKey: string,
  bodyRunId: string | null,
  discardPendingInput: boolean,
): ReturnType<typeof projectedAbortTarget> | null {
  const stop = projectedStopRun({
    targetSessionKey: sessionKey,
    live:
      peeked === undefined
        ? null
        : {
            sessionKey: peeked.sessionKey,
            foregroundRunId: peeked.runManager.foregroundRunId,
          },
    bodyRunId,
    discardPendingInput,
  });
  if (discardPendingInput && stop.runId === null) return null;
  if (!discardPendingInput && stop.ownsLive) peeked?.runManager.noteUserAbort();
  return projectedAbortTarget({ runId: stop.runId, discardPendingInput });
}

/** The planned stop, on the wire (requestChatAbort, chat-abort-request.ts:58-84). */
export async function sendProjectedStop(
  conn: Pick<OpenClawConnection, "request" | "gatewayVersion">,
  sessionKey: string,
  aim: ReturnType<typeof projectedAbortTarget>,
): Promise<unknown> {
  if (aim.kind === "session") {
    return conn.request("sessions.abort", sessionsAbortParams(sessionKey));
  }
  if (
    aim.discardPendingInput &&
    gatewayAtLeast(conn.gatewayVersion, DISCARD_PENDING_INPUT_SINCE) !== true
  ) {
    throw new Error("discardPendingInput needs gateway 2026.9.7+");
  }
  return conn.request(
    "chat.abort",
    chatAbortParams(
      sessionKey,
      aim.runId,
      aim.discardPendingInput ? { discardPendingInput: true } : undefined,
    ),
  );
}

/** How a projected send lands (planProjectedSend). */
export interface ProjectedSendPlan {
  /** `turn`: a turn begins on its ACK (the legacy bubble, until phase 4). `input`: a
   *  run is in the foreground — the ACK is custody only, no turn, no bubble. */
  path: "turn" | "input";
  /** The explicit `chat.send.queueMode`, when the run policy applies. */
  queueMode?: GatewayQueueMode;
  /** Runs live when the input is accepted: never the run that answers a held input
   *  (a followup's answer starts after it; a steer target is proven by the transcript). */
  predatingRunIds: string[];
  /** The facts read (null: the read failed — the run policy then applies, as the
   *  Control UI applies it when history is unavailable). */
  facts: SessionRunFacts | null;
}

/**
 * THE CONTROL UI'S SUBMIT, for a projected session (design §3.1, follow-up-mode.ts):
 *   1. read the gateway's own view of the session (`chat.history` limit 1:
 *      `sessionInfo.queueMode/effectiveQueueMode/hasActiveRun/activeRunIds`,
 *      `inFlightRun`) — fields present at v2026.8.2, v2026.9.6 and v2026.9.8
 *      (chat-history-handler.ts; session-utils-row.ts `queueMode`/`effectiveQueueMode`);
 *   2. RESUME (CU-22): no turn here, but the bubble Convex shows streaming belongs to a
 *      run the gateway still runs — the turn is picked up on that bubble;
 *   3. the run policy (chat-send-submit.ts:548-562): `hasDirectSessionRun` = a run in
 *      the foreground here ∨ a run active on the session, or history unavailable;
 *   4. the path (chat-send-delivery.ts:497-502): with a run in the foreground the ACK
 *      only identifies the input — except `interrupt`, which replaces the run.
 */
export async function planProjectedSend(
  session: BridgeSession,
  body: SendBody,
  clock: () => number,
): Promise<ProjectedSendPlan> {
  const rm = session.runManager;
  let facts: SessionRunFacts | null = null;
  try {
    const res = await session.connection.request(
      "chat.history",
      chatHistoryParams({ sessionKey: session.sessionKey, limit: 1, maxChars: 1 }, null),
      SESSION_FACTS_RPC_TIMEOUT_MS,
    );
    facts = readSessionRunFacts((res as { payload?: unknown }).payload);
  } catch (err) {
    console.error(
      `[send] chat=${body.chatId} session read before send failed (run policy applies):`,
      errForLog(err),
    );
  }
  const live = liveRunIds(facts);
  let foregroundLive = rm.turnActive || rm.turnFinalizing;
  if (
    !foregroundLive &&
    body.liveBubble !== undefined &&
    live.includes(body.liveBubble.runId)
  ) {
    await rm.resumeTurn(
      clock(),
      body.liveBubble.messageId,
      body.liveBubble.runId,
      body.liveBubble.segmentPrefix,
      body.liveBubble.transcriptRunId,
    );
    // The inputs accepted while that bubble streamed, known again BEFORE any frame of
    // the run that answers them is consumed (their bookkeeping died with the process).
    rm.rehydrateHeldInputs(body.liveBubble.heldInputs ?? []);
    session.wake();
    foregroundLive = rm.turnActive;
    console.log(
      `[send] chat=${body.chatId} resumed the streaming bubble of a run the gateway still runs (CU-22)`,
    );
  }
  const applyRunPolicy = foregroundLive || facts === null || facts.hasActiveRun === true;
  const queueMode = explicitQueueMode({
    followUpMode: resolveFollowUpMode(body.followUpMode, resolveServerQueueMode(facts)),
    applyRunPolicy,
  });
  // A run the gateway runs that no turn holds here (a run started before a bridge
  // restart, a wake): the send is an input to a busy session all the same. Its ACK is
  // custody (CU-4) and that run is never this send's bubble — the run that answers it
  // is the one the transcript proves (a steer target, or a run that starts after it).
  const sessionBusy = foregroundLive || live.length > 0;
  return {
    path: sessionBusy && queueMode !== "interrupt" ? "input" : "turn",
    ...(queueMode !== undefined ? { queueMode } : {}),
    predatingRunIds: live,
    facts,
  };
}

/**
 * A FOLLOW-UP INPUT (projection `on`): a run is in the foreground, so the send's ACK is
 * custody, not a turn (CU-4): no replay buffer, no bubble. The input is recorded as held
 * by the gateway — its answer is placed by the facts that follow (a steer cuts the
 * foreground run's bubble at the steered row; a queued follow-up's run opens its own).
 */
async function sendHeldInput(
  session: BridgeSession,
  conn: OpenClawConnection,
  params: Record<string, unknown>,
  body: SendBody,
  presendConfig: BridgeConfig | undefined,
  speakers: SpeakerSource,
  gate: ChatSendGate,
  opts: {
    sendKey: string;
    verbatimCommand: boolean;
    queueMode: GatewayQueueMode | undefined;
    predatingRunIds: readonly string[];
  },
): Promise<void> {
  session.transcriptShadow?.noteSend(opts.sendKey);
  // Registered BEFORE the send: the steered `<sendId>:user` row (and its read) can
  // arrive before the ACK returns, and an input unknown at that moment would never cut
  // the run's bubble. Its custody run is the send identity until the ACK names another
  // (the gateway's client run id is the idempotency key).
  session.runManager.noteHeldInput(
    opts.sendKey,
    opts.sendKey,
    body.messageId,
    opts.predatingRunIds,
  );
  let ackStatus: unknown = undefined;
  try {
    const sent = await sendRecoveringTimeout({
      send: () =>
        sendAsSpeaker(
          conn,
          params,
          { ...body, inlineWidgets: session.runManager.widgetsEnabled },
          presendConfig,
          speakers,
          gate,
        ),
      ask: () => askGatewayForInput(session.connection, session.sessionKey, opts.sendKey),
      closed: () => session.connection.isClosed,
      log: (line) => console.warn(`[send] chat=${body.chatId} ${line}`),
    });
    const response =
      sent.kind === "acked" ? sent.response : { payload: { status: "in_flight", runId: opts.sendKey } };
    if (!opts.verbatimCommand) {
      session.firstSendPending = false;
      conn.claimCreatedSession = false;
      conn.sessionReplaced = false;
    }
    ackStatus = (response as { payload?: { status?: unknown } } | undefined)?.payload?.status;
    settleHeldInputAck(session.runManager, opts.sendKey, ackStatus, extractRunId(response));
    console.log(
      `[send] chat=${body.chatId} follow-up input accepted while a run works (queueMode=${opts.queueMode ?? "gateway"}, ack=${String(ackStatus)})`,
    );
  } catch (err) {
    if (err instanceof GatewayAnsweredError || wasWithheldBeforeSend(err)) {
      // The gateway ANSWERED with a refusal, or the send never left (withheld by the
      // gate): it holds nothing. Forgotten at once.
      session.runManager.forgetHeldInput(opts.sendKey);
    } else {
      // No answer (timeout, socket closed, a frame not written): the gateway may have
      // accepted the input. Forgetting it now would refuse its answer as foreign when it
      // comes (codex pass 6) — it is kept, and the gateway is asked about it, bounded.
      void reconcileUncertainInput(session, opts.sendKey).catch((e) =>
        console.error(
          `[send] chat=${body.chatId} uncertain input reconciliation failed (non-fatal):`,
          errForLog(e),
        ),
      );
    }
    session.transcriptShadow?.noteAck(ackStatus ?? "error", opts.sendKey);
    throw err;
  }
  session.wake();
  session.transcriptShadow?.noteAck(ackStatus, opts.sendKey);
}

/** When the gateway is asked about an input whose send got no answer (ms after the
 *  failure, cumulative). Bounded: after the last one an input still unproven is
 *  forgotten, as a refused one is. */
export const UNCERTAIN_INPUT_RECHECK_MS: readonly number[] = [2_000, 5_000, 10_000];

/**
 * An input whose `chat.send` got NO answer (projection `on`): did the gateway receive
 * it? Asked through `chat.history` with `inputRunIds` (its receipt, or its pending
 * item). A receipt ⇒ kept (its answer will be adopted, CU-9); a cancelled one ⇒ no run
 * will answer it; a reply that reports receipts and names none for it ⇒ never received,
 * forgotten. An unreadable or failed read is asked again, at most
 * `UNCERTAIN_INPUT_RECHECK_MS.length` times; then the input is forgotten. Exported for
 * tests. Returns what it concluded.
 */
export async function reconcileUncertainInput(
  session: Pick<BridgeSession, "sessionKey" | "runManager"> & {
    connection: Pick<OpenClawConnection, "request" | "gatewayVersion" | "isClosed">;
  },
  sendKey: string,
  delaysMs: readonly number[] = UNCERTAIN_INPUT_RECHECK_MS,
  sleep: (ms: number) => Promise<void> = (ms) =>
    new Promise((r) => setTimeout(r, ms).unref?.()),
): Promise<"received" | "cancelled" | "absent" | "unproven"> {
  // A reply that cannot say (`unknown`) is asked again here, as an unreadable one always was.
  const verdict = await askGatewayForInputBounded(
    async () => {
      const v = await askGatewayForInput(session.connection, session.sessionKey, sendKey);
      return v === "unknown" ? null : v;
    },
    () => session.connection.isClosed,
    delaysMs,
    sleep,
  );
  if (verdict === "cancelled") session.runManager.noteInputDropped(sendKey);
  else if (verdict !== "received") session.runManager.forgetHeldInput(sendKey);
  return verdict;
}

/**
 * ONE question to the gateway about an input it may hold — the Control UI's
 * (`readChatInputRunIds`, ui/src/pages/chat/chat-pending-inputs.ts:215 at v2026.9.33): a
 * `chat.history` with `inputRunIds`, whose reply carries the receipt (`inputReceipts`) or
 * the pending item (`pendingInputs`) of the send. A receipt or an item ⇒ `received` (a
 * cancelled one ⇒ `cancelled`); a reply that reports receipts and names none for it ⇒
 * `absent` (the exact queried absence, chat-pending-inputs.ts:73-80). `null`: the question
 * failed (worth asking again); `unknown`: it was answered without receipts (a gateway that
 * keeps none — asking again will not change that).
 */
export async function askGatewayForInput(
  connection: Pick<OpenClawConnection, "request" | "gatewayVersion">,
  sessionKey: string,
  sendKey: string,
): Promise<"received" | "cancelled" | "absent" | "unknown" | null> {
  let payload: unknown;
  try {
    const res = await connection.request(
      "chat.history",
      chatHistoryParams(
        { sessionKey, limit: 1, maxChars: 1, inputRunIds: [sendKey] },
        connection.gatewayVersion,
      ),
      SESSION_FACTS_RPC_TIMEOUT_MS,
    );
    payload = (res as { payload?: unknown }).payload;
  } catch {
    return null;
  }
  const p = (payload ?? {}) as {
    inputReceipts?: unknown;
    pendingInputs?: { items?: unknown };
  };
  const receipts = Array.isArray(p.inputReceipts)
    ? (p.inputReceipts as Array<{ runId?: unknown; state?: unknown; cancelled?: unknown }>)
    : null;
  const pending = Array.isArray(p.pendingInputs?.items)
    ? (p.pendingInputs!.items as Array<{ runId?: unknown; state?: unknown }>)
    : [];
  const receipt = receipts?.find((r) => r.runId === sendKey);
  const item = pending.find((i) => i.runId === sendKey);
  if (receipt?.cancelled === true || item?.state === "cancelled") return "cancelled";
  if (receipt !== undefined || item !== undefined) return "received";
  return receipts !== null ? "absent" : "unknown";
}

/** `askGatewayForInput`, asked at each delay until it can say — `unproven` if it never
 *  could (bounded by `delaysMs`, stopped early by a closed socket, or at once by a gateway
 *  that answered without receipts). */
export async function askGatewayForInputBounded(
  ask: () => Promise<"received" | "cancelled" | "absent" | "unknown" | null>,
  closed: () => boolean,
  delaysMs: readonly number[],
  sleep: (ms: number) => Promise<void>,
): Promise<"received" | "cancelled" | "absent" | "unproven"> {
  let waited = 0;
  for (const at of delaysMs) {
    await sleep(Math.max(0, at - waited));
    waited = at;
    if (closed()) break;
    const verdict = await ask();
    if (verdict === "unknown") return "unproven";
    if (verdict !== null) return verdict;
  }
  return "unproven";
}

/** How a send that met a gateway timeout ended (`sendRecoveringTimeout`). */
export type RecoveredSend<T> =
  | { kind: "acked"; response: T; resent: boolean }
  | { kind: "received" };

/**
 * A `chat.send` — or the control request that precedes it (`issueChatSend`'s gate) — that
 * got NO answer in time (0.101.2, prod feedback prod-ms7c46hw…, 2026-10-19: a turn lost to
 * a 20 s `GATEWAY_TIMEOUT`, the reader had to send it again in an emergency).
 *
 * Asked first: did the gateway receive it (`askGatewayForInput`, the Control UI's receipt
 * question)? Received ⇒ no resend: the run is followed as if acknowledged. Absent ⇒ ONE
 * resend of the SAME params — the same `idempotencyKey`, the attachments with them; the
 * gateway answers a repeated key with the run it already holds (`status: "in_flight"`,
 * src/gateway/server-methods/chat-send-pending-inputs.test.ts:199-205 at v2026.9.33), so
 * even a receipt that lands after the question cannot make it run twice. A control
 * request that timed out withheld the send (`wasWithheldBeforeSend`): nothing was written,
 * the absence is proven locally. The question fails, the input was cancelled, or the
 * resend times out too and is not proven received ⇒ the timeout stands, visible, for the
 * reader's own resend. Any other failure is not this function's: thrown as it came.
 */
export async function sendRecoveringTimeout<T>(deps: {
  send: () => Promise<T>;
  ask: () => Promise<"received" | "cancelled" | "absent" | "unknown" | null>;
  closed: () => boolean;
  log: (line: string) => void;
  delaysMs?: readonly number[];
  sleep?: (ms: number) => Promise<void>;
}): Promise<RecoveredSend<T>> {
  const delaysMs = deps.delaysMs ?? UNCERTAIN_INPUT_RECHECK_MS;
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms).unref?.()));
  const noAnswer = (err: unknown): boolean =>
    !(err instanceof GatewayAnsweredError) && classifyGatewayError(err) === "GATEWAY_TIMEOUT";
  const verdictOf = (err: unknown) =>
    wasWithheldBeforeSend(err)
      ? Promise.resolve("absent" as const)
      : askGatewayForInputBounded(deps.ask, deps.closed, delaysMs, sleep);
  try {
    return { kind: "acked", response: await deps.send(), resent: false };
  } catch (first) {
    if (!noAnswer(first)) throw first;
    const verdict = await verdictOf(first);
    if (verdict === "received") {
      deps.log("the gateway received the send it did not acknowledge in time — following its run");
      return { kind: "received" };
    }
    if (verdict !== "absent") {
      deps.log(`no answer to the send, and its receipt is ${verdict} — not resent`);
      throw first;
    }
    deps.log("the gateway did not receive the send — resending it once, same idempotency key");
    try {
      return { kind: "acked", response: await deps.send(), resent: true };
    } catch (second) {
      if (noAnswer(second) && !wasWithheldBeforeSend(second)) {
        const again = await askGatewayForInputBounded(deps.ask, deps.closed, delaysMs, sleep);
        if (again === "received") {
          deps.log("the resend was received though not acknowledged in time — following its run");
          return { kind: "received" };
        }
      }
      throw second;
    }
  }
}

/**
 * Immediate knob write-back (`POST /patch`). Applies the user's reasoning/model
 * choice via `sessions.patch`, then re-describes and reports the CONFIRMED live
 * `sessionMeta` back to Convex — so the header chip reflects the gateway's actual
 * state, not an optimistic guess. The describe reflects the patch immediately
 * (verified live, 6.1: a patch is visible in the very next describe). Does NOT
 * begin a turn (no chat.send): patching a knob must never look like a message.
 */
export async function performPatch(
  session: BridgeSession,
  body: PatchBody,
  writer: ConvexWriter,
  config?: BridgeConfig,
): Promise<void> {
  const conn = session.connection;
  const sessionKey = session.sessionKey;
  // A knob set BEFORE the first message would otherwise create the session on the
  // administrative socket, and upstream does not restamp provenance when a later
  // call adopts an existing key — the attribution would be wrong for its whole life.
  if ((await claimSessionForOwner(conn, sessionKey, body.agentId, config)) !== "exists") {
    // The patch would CREATE the session under the bridge's identity. The intent is
    // kept in Convex and re-applied by the next send, once the session is the owner's.
    console.error(
      `[identity] chat=${body.chatId} knob not applied: the session's existence is not established`,
    );
    return;
  }

  await applyPatchIntent(conn, sessionKey, body.sessionSettings, config);

  // Confirm + mirror the live state so the chip converges to the truth — the same
  // describe-and-publish unit the roster refresh performs, fence stamp included.
  await publishDescribedSession(
    {
      connection: conn,
      sessionKey,
      chatId: body.chatId,
      agentId: body.agentId,
    },
    writer,
  );
}

/**
 * THE SEND IDENTITY this turn's `chat.send` carries. The bridge's derivation
 * (`webchat-` + sha256 of the session key it ACTUALLY sends to and the dispatch key) is
 * the truth the gateway will see; Convex computes the same value to know it in advance
 * (convex/lib/sendIdentity.ts). Agreement ⇒ Convex's string is used verbatim. A
 * disagreement means Convex derived another session key: the bridge keeps its own (a key
 * bound to the wrong session could be answered from another session's dedupe entry —
 * upstream `chat-send-pre-admission.ts` keys it `chat:${clientRunId}`, process-wide),
 * says so, and reports the key it used so Convex corrects its record.
 */
export async function resolveSendIdentity(
  sessionKey: string,
  clientMessageId: string,
  convexSendId: string | undefined,
  chatId: string,
): Promise<string> {
  const derived = await idempotencyKey(sessionKey, clientMessageId);
  if (convexSendId !== undefined && convexSendId !== derived) {
    console.error(
      `[identity] chat=${chatId} Convex named send ${convexSendId.slice(0, 20)}…, the session derives ${derived.slice(0, 20)}… — sending the derived key`,
    );
  }
  return derived;
}

/** What a send reports back beside its acceptance (see performSend `report`). */
export interface SendReport {
  /** The `idempotencyKey` this send carried (the send identity), answered to Convex. */
  sendId?: string;
  knowledge?: {
    /** `clamped`: sent, but searching fewer of the chosen sources — the operator took
     *  `dropped` out of the agent's allowlist since (codex pass 15). */
    /** `inert`: a `default` sent over an override the plugin would not reset (overrides
     *  disabled — it ignores session state then); the override is still stored. */
    status: "applied" | "unchanged" | "superseded" | "failed" | "clamped" | "inert";
    reason?: KnowledgePolicyFailure;
    snapshot?: PolicySnapshotView;
    revision?: number;
    dropped?: string[];
  };
}

/** What applying a permission-mode choice NOW did. `deferred` = no session exists yet
 *  under the key: the choice is put on the session the next turn creates, before its
 *  `chat.send` (performSend) — creating it here would make the first turn read a warm,
 *  empty session and skip re-hydrating the thread. */
export type PermissionModeOutcome =
  | {
      ok: true;
      result: "applied" | "unchanged" | "deferred";
      mode: SessionPermissionMode | null;
      savedNotApplied?: true;
    }
  | { ok: false; reason: PermissionModeNotAppliedError["reason"] };

/**
 * `/permission-mode` worker: bring the session the next turn uses to the owner's choice
 * now, re-describe it and publish what it holds (the header and the composer read that).
 * A refusal is RETURNED, never swallowed: the owner is told the mode did not change.
 * Exported for tests.
 */
export async function performPermissionModeChange(
  session: BridgeSession,
  body: PermissionModeBody,
  writer: ConvexWriter,
  config?: BridgeConfig,
): Promise<PermissionModeOutcome> {
  const conn = session.connection;
  const sessionKey = session.sessionKey;
  // The gateway's operator manages permissions on this instance: nothing is patched.
  if (!body.managed) return { ok: false, reason: "not_managed" };
  // Same rule as a knob set before the first message (performPatch): nothing touches a
  // session whose ownership the claim could not establish.
  if ((await claimSessionForOwner(conn, sessionKey, body.agentId, config)) !== "exists") {
    return { ok: true, result: "deferred", mode: null };
  }
  const answer = await describeSessionAnswer(conn, sessionKey);
  if (answer.kind === "absent") return { ok: true, result: "deferred", mode: null };
  const described =
    answer.kind === "session" ? readSessionAccess(answer.sess).permissionMode : undefined;
  let enforced: PermissionEnforcement;
  try {
    enforced = await enforcePermissionMode({
      choice: body.choice,
      fullAuthorized: body.fullAuthorized,
      gatewayVersion: conn.gatewayVersion,
      sessionKey,
      described,
      sessionAbsent: false,
      // An unreadable answer is no proof the session exists: the apply is refused
      // (`session_not_established`) rather than risk creating it here.
      sessionConfirmed: answer.kind === "session",
      mayCreateSession: false,
      patch: (params) => patchSession(conn, config, params, 10_000),
    });
  } catch (err) {
    if (err instanceof PermissionModeNotAppliedError) {
      console.error(`[permissions] chat=${body.chatId} ${errForLog(err)}`);
      return { ok: false, reason: err.reason };
    }
    throw err;
  }
  await publishDescribedSession(
    { connection: conn, sessionKey, chatId: body.chatId, agentId: body.agentId },
    writer,
  );
  return {
    ok: true,
    result: enforced.patched ? "applied" : "unchanged",
    mode: enforced.mode,
    ...(enforced.savedNotApplied ? { savedNotApplied: true as const } : {}),
  };
}

/** What applying a knowledge choice NOW did. `deferred` = no session exists yet under
 *  the key: the choice is put on the session the next turn creates, before its
 *  `chat.send` (performSend) — creating it here would make the first turn read a warm,
 *  empty session and skip re-hydrating the thread. */
export type KnowledgeApplyOutcome =
  | {
      ok: true;
      result: "applied" | "unchanged" | "deferred" | "inert" | "clamped";
      snapshot?: PolicySnapshotView;
      /** `clamped`: the chosen ids the agent's allowlist no longer holds (codex pass 19). */
      dropped?: string[];
    }
  | { ok: false; reason: KnowledgePolicyFailure };

/**
 * `/knowledge` apply worker: bring the session the next turn uses to the owner's choice
 * now. A refusal is RETURNED, never swallowed: the owner is told the choice did not land.
 * Exported for tests.
 */
/**
 * ANNOUNCE an on-the-spot apply to its session's guard, SYNCHRONOUSLY — before any await
 * (the session acquire, the ownership claim): a send prepared under an older revision
 * must see it at its last check before chat.send (codex pass 5). The key is the one the
 * registry derives for this routing (session.ts acquire). An apply older than what the
 * guard already knows is refused here. Exported for tests.
 */
export function announceKnowledgeApply(body: KnowledgeApplyBody): {
  guard: SessionKnowledgeGuard;
  superseded: boolean;
} {
  const sessionKey = buildSessionKey(
    body.openclawChatId ?? body.chatId,
    body.agentId,
    body.canonical,
  );
  const guard = knowledgeGuard(body.instanceName ?? "", sessionKey);
  if (body.revision !== null && body.revision < guard.revision) {
    return { guard, superseded: true };
  }
  noteKnowledgeRevision(guard, body.revision);
  return { guard, superseded: false };
}

export async function performKnowledgeApply(
  session: BridgeSession,
  body: KnowledgeApplyBody,
  config?: BridgeConfig,
): Promise<KnowledgeApplyOutcome> {
  const conn = session.connection;
  const sessionKey = session.sessionKey;
  // Announced FIRST, before the claim's await (the route already did it before the
  // acquire; doing it again here is idempotent and covers direct callers).
  const guard = knowledgeGuard(body.instanceName ?? "", sessionKey);
  if (body.revision !== null && body.revision < guard.revision) {
    return { ok: false, reason: "superseded" };
  }
  noteKnowledgeRevision(guard, body.revision);
  // Same rule as the permission mode (performPermissionModeChange): nothing touches a
  // session whose ownership the claim could not establish.
  if ((await claimSessionForOwner(conn, sessionKey, body.agentId, config)) !== "exists") {
    return { ok: true, result: "deferred" };
  }
  // Checked and written UNDER the session's knowledge lock, against the highest revision
  // this session was told about: an apply that arrives after a newer choice (another
  // apply, or a send that carried it) is refused, never landed (codex P1). The describe
  // is taken inside the lock, so it sees every earlier write.
  return await withKnowledgeLock(guard, async (): Promise<KnowledgeApplyOutcome> => {
    if (body.revision !== null && body.revision < guard.revision) {
      return { ok: false, reason: "superseded" };
    }
    const answer = await describeSessionAnswer(conn, sessionKey);
    if (answer.kind === "absent") return { ok: true, result: "deferred" };
    try {
      const enforced = await enforceKnowledgePolicy({
        choice: body.choice,
        sessionKey,
        agentId: body.agentId,
        stored: answer.kind === "session" ? readKnowledgeOverride(answer.sess) : undefined,
        // An unreadable answer: the write is attempted (the plugin refuses a key with no
        // session by itself, `write_failed`), but nothing is created here.
        sessionAbsent: false,
        conn,
      });
      noteAppliedKnowledgeRevision(guard, body.revision, enforced.desired, choiceSelection(body.choice));
      return {
        ok: true,
        result:
          enforced.inert === true
            ? "inert"
            : enforced.dropped !== undefined
              ? "clamped"
              : enforced.changed
                ? "applied"
                : "unchanged",
        ...(enforced.dropped === undefined ? {} : { dropped: enforced.dropped }),
        ...(enforced.snapshot === null ? {} : { snapshot: enforced.snapshot }),
      };
    } catch (err) {
      if (err instanceof KnowledgePolicyNotAppliedError) {
        console.error(`[knowledge] chat=${body.chatId} ${errForLog(err)}`);
        return { ok: false, reason: err.reason };
      }
      throw err;
    } finally {
      guard.writes += 1;
    }
  });
}

/**
 * Reset the OpenClaw session (`sessions.reset`). Called after a message DELETE in
 * Convex so the gateway's session context stops diverging from the (now-truncated)
 * webchat: a reset flips `systemSent` to false, so the NEXT turn re-hydrates from
 * the truncated Convex state (docs/SESSION_CONTINUITY_DESIGN.md). Without this, a
 * warm session would keep deleted turns in the model's context — the user would
 * see a truncated thread while the model still reasons over what they removed.
 * We also clear `verboseFullApplied` so the next send re-applies verboseLevel.
 */
/**
 * Run an ADMIN-SCOPED session operation.
 *
 * `sessions.compact` and `sessions.reset` are gated behind `operator.admin`
 * upstream. A person's socket deliberately does NOT carry that scope in
 * trusted-proxy mode — on the gateway it bypasses the whole session-visibility
 * boundary — and an isolating role removes it from the connection anyway, so
 * these two calls cannot ride the conversation's own socket there. They are
 * administrative operations on a session, so they run under the bridge's SYSTEM
 * identity instead, on a socket opened for the call and closed after it.
 *
 * In TOKEN mode nothing changes: there is one identity, the conversation socket
 * already carries admin, and the extra socket would be pure cost on a hot path.
 */
/**
 * Send one `sessions.patch` on the socket whose scope upstream requires.
 *
 * A patch of `model` is the person's own choice and rides their socket; a patch
 * of `verboseLevel` / `thinkingLevel` / `fastMode` is admin-scoped upstream and
 * cannot, because a person's socket carries no admin in trusted-proxy mode. Token
 * mode routes everything to the socket it already used.
 */
/** Where a participant's own socket comes from. */
export interface SpeakerSource {
  /** The socket that acts for `speaker` on this instance (opened on demand). With
   *  `inlineWidgets`, a socket that declared `inline-widgets` — the gateway offers
   *  `show_widget` on a turn only to the socket that SENT it. One socket per (instance,
   *  person, widget declaration): a conversation that changes its choice gets the
   *  other socket, and the one it leaves keeps any run it carries until it idles out. */
  acquire(
    config: BridgeConfig,
    speaker: string,
    opts?: { inlineWidgets?: boolean },
  ): Promise<OpenClawConnection>;
  /** Carry `runId` — about to be started on `from` — to `to`, in full, from `from`
   *  alone: `to` stops consuming its own native copies of that run. False when
   *  `from` is no longer held and open: nothing was routed. */
  route(from: OpenClawConnection, runId: string, to: OpenClawConnection): boolean;
  /** QUEUE MODE (OpenClaw ≥ 2026.10.33): subscribe `sessionKey`'s transcript rows on
   *  `from`, per key, before a run it carries starts — so the rows of that run reach the
   *  owner's socket in the run's own order, with its frames (row-ledger.ts). Best-effort. */
  subscribeRows?(from: OpenClawConnection, sessionKey: string): Promise<void>;
  /** Undo `route`: the gateway REFUSED the send, so the run never started. */
  unroute(from: OpenClawConnection, runId: string): void;
  /** The send got NO answer (socket closed, timeout): hand the run back to `to`
   *  WITH the loss signal — it may have started, its native copies were dropped. */
  abandon(from: OpenClawConnection, runId: string): void;
}

const speakerPool = new SpeakerPool();

/** The speaker pool's key: instance, person — and what the socket declared, since a
 *  declaration is fixed at the handshake. */
export function speakerPoolKey(
  config: BridgeConfig,
  speaker: string,
  inlineWidgets: boolean,
): string {
  return `${config.instanceName ?? ""}\u0000${speaker}\u0000${inlineWidgets ? "widgets" : "plain"}`;
}

/** The client caps a speaker socket declares. */
export function speakerCaps(inlineWidgets: boolean): string[] {
  return inlineWidgets ? [INLINE_WIDGETS_CAP] : [];
}

/** The process-wide speaker sockets: one per (instance, person). */
export const defaultSpeakers: SpeakerSource = {
  acquire: (config, speaker, opts) =>
    speakerPool.acquire(speakerPoolKey(config, speaker, opts?.inlineWidgets === true), () =>
      OpenClawConnection.connect(
        config.openclawGatewayUrl,
        // "" in trusted-proxy mode, the only mode a speaker socket is opened in.
        config.openclawToken ?? "",
        config.deviceIdentity!,
        deviceTokenPromotion(config),
        0,
        humanConnectIdentity(config, speaker),
        connectUserHeader(config),
        // NOT `approvals`: approvals are routed by device, and the conversation's
        // socket (same device) is the one Atrium shows them from. Declaring it here
        // would make this socket a second reviewer surface nobody reads.
        // `inline-widgets` WHEN the conversation's effective choice wants them (the
        // caller has already applied the version gate): upstream offers `show_widget`
        // only to the socket that sent the turn, so a participant's turn on a socket
        // without it never had widgets.
        speakerCaps(opts?.inlineWidgets === true),
      ),
    ),
  route: (from, runId, to) => speakerPool.route(from, runId, to),
  subscribeRows: (from, sessionKey) => speakerPool.subscribeRows(from, sessionKey),
  unroute: (from, runId) => speakerPool.unroute(from, runId),
  abandon: (from, runId) => speakerPool.abandon(from, runId),
};

/**
 * Refusals that mean "this gateway will not take a turn from that person in this
 * session" — its sharing rules, not the turn. Measured and read upstream (2026.9.6):
 * `sessions.others: "none"` answers not-found, `view`/`suggest` without membership
 * and read-only sessions answer SESSION_PARTICIPATION_REQUIRED (message "…for this
 * connection"), a role's agent list or scope answers FORBIDDEN. Anything else is
 * about the turn itself and would fail the same way from the owner's socket.
 */
export function isSpeakerRefusal(err: unknown): boolean {
  const text = (err as Error)?.message ?? "";
  // A gateway answer's CODE leads the message ("FORBIDDEN: …"): any FORBIDDEN on
  // a participant's chat.send is a refusal of THAT person (their role, their agent
  // list), whatever the prose after it — the owner's socket may still send.
  if (/^FORBIDDEN:/.test(text)) return true;
  return /was not found|for this connection|SESSION_PARTICIPATION_REQUIRED|missing scope|cannot create sessions for agent|Session-scoped writes|trusted_proxy|NOT_PAIRED|pairing required/i.test(
    text,
  );
}

/**
 * Send one turn's chat.send — from the participant's own socket when the body names
 * a speaker, else from the conversation's socket.
 *
 * ATTRIBUTION NEVER COSTS THE TURN. A speaker socket that cannot open, or a gateway
 * that refuses the participant (its roles isolate sessions), sends the turn from the
 * owner's socket instead — the turn then reads as the owner's, exactly as it did
 * before this existed — and says so in the log. The idempotency key is the same on
 * both attempts, so a refusal that did reach the gateway can never become two turns.
 *
 * The conversation's socket has already CLAIMED the session for its owner
 * (claimSessionForOwner, earlier in the send), so a participant speaking first can
 * never become the session's creator — measured: whoever sends first into a fresh
 * key does.
 */
export async function sendAsSpeaker(
  conn: OpenClawConnection,
  params: Record<string, unknown>,
  body: {
    speakerGatewayUser?: string;
    speakerCanonical?: string;
    chatId: string;
    agentId?: string;
    /** The conversation's effective widget choice (instance switch + conversation
     *  override), as Convex sent it with the turn. */
    inlineWidgets?: boolean;
  },
  config: BridgeConfig | undefined,
  speakers: SpeakerSource,
  /** Re-checked synchronously right before EVERY attempt, whichever socket sends
   *  (providers/openclaw/chat-send.ts). */
  gate: ChatSendGate = NO_CONVERSATION_CHOICE,
): Promise<{ payload?: Record<string, unknown> }> {
  // ONE call site for the send, whichever socket carries it: the outbound ratchet
  // inventories chat.send call sites, and every body must stay the one
  // performSend built and the ratchet captures.
  const send = (via: OpenClawConnection) => issueChatSend(via, params, 20_000, gate);
  if (
    body.speakerGatewayUser === undefined ||
    config === undefined ||
    config.openclawAuthMode !== "trusted-proxy"
  ) {
    return await send(conn);
  }
  // The name the participant's socket presents — by the SAME rule as the
  // conversation's socket (gatewayNameFor): an address the identity header cannot
  // carry (`josé@example.com`) falls back to their Atrium key, rather than the
  // socket failing to open and the turn silently going out as the owner's.
  const speaker = presentedIdentity(body.speakerGatewayUser, body.speakerCanonical);
  if (speaker !== body.speakerGatewayUser) {
    console.warn(
      `[identity] chat=${body.chatId} ${speaker}: this instance names people by an address, ` +
        `but theirs cannot be sent in the identity header — naming them by their Atrium key instead.`,
    );
  }
  // NOT BEFORE THE OWNER HOLDS THE SESSION. The conversation's socket claims it
  // for the owner earlier in the send; if that could not be proven (the session
  // neither seen to exist nor created), a participant sending now could be the one
  // who creates it — and would own it on the gateway. The owner's socket sends.
  if (conn.sessionClaimed !== true) {
    console.error(
      `[identity] chat=${body.chatId} the owner's claim on the session is not proven — sent as the owner`,
    );
    return await send(conn);
  }
  const runSessionKey = String(params.sessionKey ?? "");
  // The socket FIRST, the proof AFTER: opening it can take the whole connect
  // timeout, and a proof taken before that wait says nothing about the session the
  // participant's send then lands in — pruned meanwhile, their send would create a
  // new one, theirs, with no history in it.
  let speakerConn: OpenClawConnection;
  try {
    // The participant's socket declares widgets exactly when the conversation's own
    // socket would: the choice, under the same version gate (the owner's socket has
    // just proven the gateway's version).
    speakerConn = await speakers.acquire(config, speaker, {
      inlineWidgets:
        body.inlineWidgets === true && openClawInlineWidgetsEnabled(conn.gatewayVersion),
    });
  } catch (err) {
    // The owner's socket takes the turn — but only into the session the send was
    // prepared for: the failed open may have taken as long as a successful one.
    if ((await ownerCreatedSession(conn, runSessionKey, body.agentId)) === "absent") {
      conn.sessionClaimed = false;
      throw new SessionVanishedBeforeSend(body.chatId);
    }
    console.error(
      `[identity] chat=${body.chatId} participant socket unavailable — sent as the owner: ${
        errForLog(err)
      }`,
    );
    return await send(conn);
  }
  // …AND STILL HOLDS IT NOW. The proof was taken at the start of the send; the
  // compaction, the attachment preparation, the holds and the socket's opening
  // since can take minutes, and a session pruned or re-created in that window is no
  // longer the owner's. Re-read from the owner's socket, right before the send.
  const hold = await ownerCreatedSession(conn, runSessionKey, body.agentId);
  if (hold !== "owned") {
    conn.sessionClaimed = false;
    // GONE since the send was prepared: the message in hand was built for the old
    // session (no history re-hydrated), and sending it — from either socket — would
    // start a cold session holding only this turn. Nothing reached the gateway yet,
    // so the whole send is prepared again (claim, describe, freshness, history).
    if (hold === "absent") throw new SessionVanishedBeforeSend(body.chatId);
    console.error(
      `[identity] chat=${body.chatId} the session is no longer proven the owner's — sent as the owner`,
    );
    return await send(conn);
  }
  // The run's id is the send's idempotencyKey (upstream chat-send-session.ts
  // `clientRunId = p.idempotencyKey`): routed BEFORE the send, so no frame of the
  // run can reach either socket ahead of its route.
  const runId = typeof params.idempotencyKey === "string" ? params.idempotencyKey : "";
  if (runId === "") return await send(conn);
  // Queue mode: the run's rows on the socket that carries it, before it starts.
  if (liveTextIsTail(speakerConn.gatewayVersion) && runSessionKey !== "") {
    await speakers.subscribeRows?.(speakerConn, runSessionKey);
  }
  if (!speakers.route(speakerConn, runId, conn)) {
    // The participant's socket closed after it was acquired (during the proof
    // above): nothing was routed, nothing sent. The hold was JUST proven, so the
    // owner's socket takes the turn — once — instead of a send that could only fail.
    console.error(
      `[identity] chat=${body.chatId} participant socket closed before the send — sent as the owner`,
    );
    return await send(conn);
  }
  let response: { payload?: Record<string, unknown> };
  try {
    response = await send(speakerConn);
  } catch (err) {
    // WITHHELD by the gate: no request was issued — the route simply goes, and the
    // refusal is the turn's (never re-sent from the owner's socket).
    if (wasWithheldBeforeSend(err)) {
      speakers.unroute(speakerConn, runId);
      throw err;
    }
    // ANSWERED by the gateway: the run never started — the route simply goes.
    // UNANSWERED (the socket closed before the ack — its close rejects this request
    // before the pool's reader sees the end — or a timeout): the run may be live and
    // its native copies were dropped; handed back with the loss signal, or the owner
    // never hears of what it missed.
    const answered =
      !speakerConn.isClosed && (err instanceof GatewayAnsweredError || isSpeakerRefusal(err));
    if (answered) speakers.unroute(speakerConn, runId);
    else speakers.abandon(speakerConn, runId);
    if (!isSpeakerRefusal(err)) throw err;
    // A VISIBILITY the session's owner chose on the gateway (read-only, suggest,
    // draft) is a decision about THIS PERSON's turns: re-sending it under the owner's
    // name would walk straight through it. The turn fails, named
    // (`session_visibility_refused`), and the person is told why.
    if (isSessionVisibilityRefusedText((err as Error)?.message)) throw err;
    // "Not found" is ambiguous: the sharing rules hiding the session, OR the session
    // gone since the re-proof above. Asked again from the owner's socket before it
    // takes the turn: gone ⇒ the message in hand has no history for the new session,
    // so the send is prepared again rather than starting a cold one.
    if ((await ownerCreatedSession(conn, runSessionKey, body.agentId)) === "absent") {
      conn.sessionClaimed = false;
      throw new SessionVanishedBeforeSend(body.chatId);
    }
    console.error(
      `[identity] chat=${body.chatId} the gateway refused the participant in this session — sent as the owner: ${
        errForLog(err)
      }`,
    );
    return await send(conn);
  }
  const acked = extractRunId(response as Parameters<typeof extractRunId>[0]);
  if (acked !== null && acked !== undefined && acked !== runId) {
    // Not the contract read upstream: carry the run the gateway named instead, and
    // say so — its first frames may have reached the owner's socket natively.
    console.error(
      `[identity] chat=${body.chatId} the gateway named run ${acked}, not the idempotencyKey — re-routed`,
    );
    speakers.unroute(speakerConn, runId);
    speakers.route(speakerConn, acked, conn);
  }
  return response;
}

/**
 * CLAIM the conversation's gateway session for the PERSON, before anything else
 * touches it.
 *
 * Whoever first names a session key creates the session, and the gateway keeps that
 * identity as `createdActor` — the fact its entire visibility boundary is built on.
 * Several bridge calls are admin-scoped and ride the SYSTEM socket, so without this
 * the bridge would own every conversation instead of the person having it (measured
 * on the bench: `createdActor.label` read `atrium-bridge:<instance>` on every
 * session). Called from BOTH entry points that can be the first to touch a session:
 * a send, and a `/patch` from someone setting a knob before typing anything.
 *
 * PROBES FIRST, remembers the answer, and creates only a session the probe did not
 * see. `sessions.create` PERSISTS a row, so a
 * claim sent blindly re-creates a session the gateway had pruned — and the freshness
 * rule, which reads "no session" as "re-hydrate", would then see a brand-new empty
 * session and call it warm. The user would keep their whole thread on screen while
 * the model answered with none of it.
 *
 * Best-effort by design: a refusal costs attribution, and attribution must never
 * cost a turn. No-op outside trusted-proxy mode, and once per connection.
 *
 * Returns whether the session is known to EXIST now ("exists") — the condition for
 * any administrative write to it, since an admin patch into an empty key creates
 * the session under the bridge's identity. "unsettled" = absent, or unknown.
 */
async function claimSessionForOwner(
  conn: OpenClawConnection,
  sessionKey: string,
  agentId: string,
  config: BridgeConfig | undefined,
): Promise<"exists" | "unsettled"> {
  if (config?.openclawAuthMode !== "trusted-proxy") return "exists";
  if (conn.sessionClaimed) {
    // PROVEN ONCE is not "exists now": the gateway prunes sessions while the socket
    // stays open, and an admin write into the emptied key would re-create it under
    // the bridge's identity, reading `systemSent` (no re-hydration). Asked again
    // before anything writes: present ⇒ as proven; unknown ⇒ nothing administrative
    // this time; absent ⇒ the proof is dropped and the claim starts over (the new
    // session is then the claim's, and fresh).
    let again: unknown = undefined;
    try {
      const res = await conn.request("sessions.describe", { key: sessionKey, agentId }, 10_000);
      again = (res.payload as { session?: unknown } | undefined)?.session ?? null;
    } catch {
      again = undefined;
    }
    if (again === undefined) return "unsettled";
    if (again !== null) {
      // Present — but the SAME session? One deleted and re-created under the key
      // (by a participant's socket, say) is somebody else's and holds none of the
      // thread. The CREATOR tells it: `createdActor` never changes for a session's
      // life, and this socket proved it was its own — so any other creator (none
      // shown included) is another session. NOT the session id: upstream rotates it
      // on a compaction of the very same conversation, which must stay warm.
      const self = await ownProfileId(conn);
      const replaced = self !== null && createdByProfile(again) !== self;
      if (!replaced) return "exists";
      console.error(
        `[identity] session ${sessionKey}: replaced since it was claimed — proof dropped, thread re-hydrated`,
      );
      // Whatever this socket knew of the old session goes with it; the new one
      // gets the thread (fresh) and is claimed again only on proof.
      conn.sessionReplaced = true;
    }
    conn.sessionClaimed = false;
    conn.verboseFullApplied = false;
  }
  let existedBeforeClaim = true;
  // PROVEN = the gateway itself names THIS socket's profile as the session's
  // creator. Only a proven claim marks the socket as claimed — a participant's
  // socket (sendAsSpeaker) is allowed to send only then, because whoever sends first
  // into a key that does not exist yet CREATES the session and owns it (measured,
  // 2026.9.6). Existence proves nothing: a session a participant or the system
  // created is just as describable, and `createdActor` never changes afterwards.
  // An unproven claim is retried next send; meanwhile only the owner's socket sends.
  let described: unknown = null;
  // THREE STATES, not two: present, absent, or UNKNOWN (the describe failed). A
  // create sent on "unknown" could bring a session into existence that the claim
  // would then take for an old one — no "created" verdict, so the first turn goes
  // out warm and the model gets none of the thread. One retry; still unknown, no
  // claim at all this time (nothing created, nothing proven): the next send asks
  // again, and meanwhile only the owner's socket sends.
  let probed = false;
  for (let attempt = 0; attempt < 2 && !probed; attempt += 1) {
    try {
      const probe = await conn.request(
        "sessions.describe",
        { key: sessionKey, agentId },
        10_000,
      );
      described = (probe.payload as { session?: unknown } | undefined)?.session ?? null;
      existedBeforeClaim = described !== null;
      // No session: whatever this socket applied to the last one is gone with it.
      if (!existedBeforeClaim) conn.verboseFullApplied = false;
      probed = true;
    } catch {
      /* retried once below */
    }
  }
  if (!probed) {
    console.error(
      `[identity] session ${sessionKey}: its state could not be read — not claimed this time`,
    );
    return "unsettled";
  }
  let created = false;
  // A "created" verdict still set here belongs to a first send that FAILED before
  // the gateway accepted it (a successful send consumes it): the retry must still
  // re-hydrate the session that claim made. Kept below unless this probe finds the
  // session gone, or created by a profile explicitly not ours.
  const carried = conn.claimCreatedSession;
  conn.claimCreatedSession = false;
  // NOT reset: a doubt raised by an earlier claim on this socket (a `/patch` before
  // the first send) stays until a send's describe settles it — a probe that now
  // SEES the session is exactly the case where only its creator can say it is new.
  //
  // CREATED ONLY WHEN THE PROBE DID NOT SEE IT. On a key that exists, `sessions.create`
  // adopts it — no new row, no creator re-stamped (upstream
  // src/gateway/session-create-service.ts:765-767 at v2026.9.36) — so it can prove
  // nothing the probe's own read of `createdActor` does not. But it still publishes
  // an uncertified `create` (server-methods/sessions-create.ts:670-674), which
  // advances the gateway-wide access revision (session-change-event.ts:409-410), and
  // every approval pending on the gateway then fails `approval-request-failed` after
  // the person allowed it (approval-request-authority.ts:116-118). It went out on the
  // first send of every connection: after the idle-socket eviction, a bridge restart,
  // any reconnection.
  if (!existedBeforeClaim) {
    try {
      await conn.request("sessions.create", { key: sessionKey, agentId }, 10_000);
      created = true;
    } catch (err) {
      console.error(
        `[identity] could not claim session ${sessionKey} for its owner: ${
          errForLog(err)
        }`,
      );
    }
  }
  // What the probe saw predates the create: a session it did not see (absent, or
  // hidden from this socket) is read again — whether or not the create ANSWERED. A
  // create whose answer was lost (a timeout) may still have reached the gateway,
  // and the session it made reads `systemSent: true` like any warm one: only its
  // creator tells it apart.
  if (described === null) {
    try {
      const after = await conn.request(
        "sessions.describe",
        { key: sessionKey, agentId },
        10_000,
      );
      described = (after.payload as { session?: unknown } | undefined)?.session ?? null;
    } catch {
      described = null;
    }
  }
  if (described === null) {
    // Neither confirmed nor ruled out: the send's own describe settles it
    // (`settleUnconfirmedClaim`), before the freshness verdict is taken.
    if (!existedBeforeClaim) conn.claimMayHaveCreated = true;
    return "unsettled";
  }
  const self = await ownProfileId(conn);
  const creator = createdByProfile(described);
  // "The claim created it" — the verdict that makes this turn re-hydrate the whole
  // thread into the session — only for a session the probe saw ABSENT, the create
  // answered, the read-back SEES, and that no other known profile created: a create
  // that answered on somebody else's session (hidden from the probe) must not have
  // the conversation poured into it. An unreadable own profile does not block it:
  // the probe saw nothing and the session now exists, and losing the thread in a
  // brand-new session is the failure this verdict exists to prevent — but only
  // while no creator is known: a session a known profile created is somebody's,
  // and without our own id nothing says it is ours.
  // A create whose answer was lost counts only on proof: the gateway naming THIS
  // socket's profile as the creator of a session the probe saw absent.
  conn.claimCreatedSession =
    (!existedBeforeClaim &&
      ((created && creator === null) || (self !== null && creator === self))) ||
    (carried && existedBeforeClaim && (creator === null || (self !== null && creator === self)));
  if (self !== null && creator === self) conn.sessionClaimed = true;
  return "exists";
}

/**
 * A claim that could not tell whether its create landed (the probe saw no session,
 * the create went out, the read-back failed) is settled on the send's own describe:
 * a session that now exists and names THIS socket's profile as its creator is the
 * one the claim made — fresh (the thread is re-hydrated into it) and claimed.
 * Anything else leaves both verdicts as they are. One-shot: the doubt belongs to
 * the send that raised it.
 */
export async function settleUnconfirmedClaim(
  conn: OpenClawConnection,
  session: unknown,
): Promise<void> {
  if (!conn.claimMayHaveCreated) return;
  conn.claimMayHaveCreated = false;
  if (session === null || session === undefined) return;
  const self = await ownProfileId(conn);
  if (self !== null && createdByProfile(session) === self) {
    conn.claimCreatedSession = true;
    conn.sessionClaimed = true;
  }
}

/**
 * Does the gateway still name THIS socket's profile as the creator of `sessionKey`?
 * One describe (plus `users.self` the first time). "owned" only on a positive
 * answer; "absent" when the gateway ANSWERED that there is no session; "unproven"
 * for everything else — another creator, an unreadable profile, a failed read.
 */
async function ownerCreatedSession(
  conn: OpenClawConnection,
  sessionKey: string,
  agentId: string | undefined,
): Promise<"owned" | "absent" | "unproven"> {
  if (sessionKey === "") return "unproven";
  let session: unknown = null;
  try {
    const res = await conn.request(
      "sessions.describe",
      { key: sessionKey, ...(agentId ? { agentId } : {}) },
      10_000,
    );
    session = (res.payload as { session?: unknown } | undefined)?.session ?? null;
  } catch {
    return "unproven";
  }
  if (session === null) return "absent";
  const self = await ownProfileId(conn);
  return self !== null && createdByProfile(session) === self ? "owned" : "unproven";
}

/**
 * The session a participant's send was prepared for disappeared before it left.
 * Thrown BEFORE any chat.send: the caller prepares the whole send again, once.
 */
export class SessionVanishedBeforeSend extends Error {
  constructor(chatId: string) {
    super(`session of chat ${chatId} vanished before the participant's send`);
    this.name = "SessionVanishedBeforeSend";
  }
}

/**
 * Run a send; when it was prepared for a session that vanished before it left
 * (SessionVanishedBeforeSend — nothing reached the gateway), prepare it again, ONCE:
 * the second preparation finds the session absent, re-claims it and re-hydrates.
 * Any other failure, and a second vanishing, propagate unchanged.
 */
export async function withOneRePreparation(
  sendOnce: () => Promise<void>,
  chatId: string,
): Promise<void> {
  try {
    await sendOnce();
  } catch (err) {
    // The session lost what the send prepared: gone under the key, or its knowledge
    // choice dropped by a reset from another client (codex pass 7). Nothing reached
    // the gateway yet, so the whole send is prepared again — once.
    const replaced =
      err instanceof KnowledgePolicyNotAppliedError && err.reason === "session_replaced";
    if (!(err instanceof SessionVanishedBeforeSend) && !replaced) throw err;
    console.error(`[identity] chat=${chatId} ${errForLog(err)} — preparing it again`);
    await sendOnce();
  }
}

/**
 * The profile id the gateway knows this socket by (`users.self`, upstream
 * server-methods/users.ts: `{ profile: { id, … } }`), asked once per connection.
 * Null when it cannot be read — the claim then stays unproven, never assumed.
 */
async function ownProfileId(conn: OpenClawConnection): Promise<string | null> {
  if (typeof conn.selfProfileId === "string") return conn.selfProfileId;
  try {
    const res = await conn.request("users.self", {}, 10_000);
    const profile = (res.payload as { profile?: { id?: unknown } } | undefined)?.profile;
    const id = typeof profile?.id === "string" && profile.id.length > 0 ? profile.id : null;
    if (id !== null) conn.selfProfileId = id;
    return id;
  } catch {
    return null;
  }
}

/**
 * The profile that CREATED a described session, or null when a profile did not
 * (the system, an agent, a channel identity, or no creator recorded). Shape as
 * projected on the session row (upstream session-utils-row.ts `createdActor`,
 * session-identity-projection.ts projectSessionActor) and captured live on
 * 2026.9.6: `{ type: "human", id, identity: { type: "profile", id } }`.
 */
export function createdByProfile(session: unknown): string | null {
  const actor = (session as { createdActor?: unknown } | null)?.createdActor as
    | { type?: unknown; identity?: { type?: unknown; id?: unknown } }
    | undefined;
  if (actor?.type !== "human" || actor.identity?.type !== "profile") return null;
  const id = actor.identity.id;
  return typeof id === "string" && id.length > 0 ? id : null;
}

/**
 * Map Atrium's canonicals to the gateway's own profile ids, and shift the spans
 * past anything prepended since they were computed.
 *
 * WHY A MAPPING IS NEEDED AT ALL. Atrium knows a person by their canonical; the
 * gateway knows them by a profile id it minted the first time that identity
 * connected. Nothing else in the system sees both, so the translation lives on
 * this hop. `users.mentionable` is asked for THIS session, which also makes the
 * gateway's own answer the authority on who may be named here.
 *
 * Returns an EMPTY list rather than throwing, on every failure: the mentioned
 * person has already been notified inside Atrium, so a gateway that cannot carry
 * the mention loses a convenience — while a span the gateway refuses loses the
 * turn (upstream rejects the whole send on `INVALID_MENTIONS`).
 */
async function resolveGatewayMentions(
  conn: GatewayRequester,
  sessionKey: string,
  body: SendBody,
  prefixLength: number,
  config: BridgeConfig | undefined,
): Promise<Array<{ profileId: string; start: number; end: number }>> {
  const asked = body.mentions ?? [];
  if (asked.length === 0) return [];
  // A shared-token gateway has ONE profile for everybody: there is nobody to
  // name, and asking would only produce a refusal.
  if (config?.openclawAuthMode !== "trusted-proxy") return [];
  // An instance that names people by EMAIL (Convex then sends `gatewayUser`) gives
  // each profile the address's LOCAL PART as its label (upstream
  // state/user-profile-email.kernel.ts ensureProfileForEmailInDatabase), and the
  // mentionable listing carries labels only. `alice@a.org` and `alice@b.org` both
  // read "alice": a label match could name the wrong person — worse still when the
  // one meant has no profile yet. Nothing is forwarded there.
  if (body.gatewayUser !== undefined) {
    console.log(
      `[mentions] chat=${body.chatId} not forwarded — this instance names people by email, which a label cannot tell apart`,
    );
    return [];
  }
  let mentionable: unknown;
  try {
    const res = await conn.request("users.mentionable", { sessionKey }, 10_000);
    mentionable = (res as { payload?: unknown }).payload;
  } catch (err) {
    console.error(
      `[mentions] chat=${body.chatId} not forwarded — the gateway would not list ` +
        `who may be named: ${errForLog(err)}`,
    );
    return [];
  }
  const users = Array.isArray((mentionable as { users?: unknown })?.users)
    ? ((mentionable as { users: Array<Record<string, unknown>> }).users ?? [])
    : [];
  // The gateway derives a profile's display name from the identity it was
  // created with, and Atrium creates them by presenting the canonical — so the
  // canonical is what the display name holds. Matched exactly, never fuzzily: a
  // near-match would name the wrong person.
  const byName = new Map<string, string>();
  for (const user of users) {
    const name = typeof user.displayName === "string" ? user.displayName : null;
    const profileId =
      typeof user.profileId === "string" ? user.profileId : null;
    if (name !== null && profileId !== null) byName.set(name, profileId);
  }
  const out: Array<{ profileId: string; start: number; end: number }> = [];
  for (const mention of asked) {
    const profileId = byName.get(mention.canonical);
    if (profileId === undefined) {
      // Everyone in the room has an Atrium account; not everyone has connected
      // to this gateway yet, and a profile only exists once they have.
      console.log(
        `[mentions] chat=${body.chatId} skipped ${mention.canonical} — no gateway profile yet`,
      );
      continue;
    }
    out.push({
      profileId,
      start: mention.start + prefixLength,
      end: mention.end + prefixLength,
    });
  }
  // Ordered and disjoint is what upstream walks the list expecting; Convex sorts
  // them, and a prefix shift preserves order, but a dropped middle entry must not
  // leave the rest mis-ordered. Sorting here costs nothing and cannot be wrong.
  const forwarded = out.sort((a, b) => a.start - b.start);
  // Say the SUCCESS too. Both failure paths above are logged, so silence used to
  // mean either "carried" or "there was nothing to carry" — indistinguishable
  // exactly when someone asks whether the feature works at all. A count, never a
  // name: who was named is already the message's business, not the log's.
  if (forwarded.length > 0) {
    console.log(
      `[mentions] chat=${body.chatId} forwarded ${forwarded.length}/${asked.length} to the gateway`,
    );
  }
  return forwarded;
}

/** Test seam: the mention resolver is module-private, and its behaviour is the
 *  difference between a lost convenience and a lost turn. */
export const __testing = { resolveGatewayMentions };

async function patchSession(
  // A minimal requester, not the full connection: this is also called with the
  // narrow `GatewayRequester` the session-settings path receives.
  conn: GatewayRequester,
  config: BridgeConfig | undefined,
  params: Record<string, unknown>,
  timeoutMs: number,
): Promise<unknown> {
  return (await patchSessionBatch(conn, config, [{ params, timeoutMs }]))[0];
}

/**
 * Apply SEVERAL `sessions.patch` calls, each on the socket its scope requires,
 * opening AT MOST ONE administrative connection for the whole batch.
 *
 * The batching is the point. An administrative socket is a full WebSocket plus an
 * Ed25519 challenge/response, and the knob re-apply runs on EVERY send: patching
 * one at a time made a chat with a reasoning level and a speed setting pay two
 * complete handshakes per turn, serialized inside the pre-send deadline. One
 * handshake covers them all, and a batch with no admin-scoped patch opens none.
 *
 * Order is preserved across both sockets — the caller's sequence is the user's
 * intent (unsets before sets), and interleaving it would apply a clear after the
 * set it was meant to precede.
 */
async function patchSessionBatch(
  conn: GatewayRequester,
  config: BridgeConfig | undefined,
  patches: Array<{ params: Record<string, unknown>; timeoutMs: number }>,
): Promise<unknown[]> {
  const needsAdmin =
    config?.openclawAuthMode === "trusted-proxy"
      ? patches.map((p) => sessionPatchNeedsAdmin(p.params))
      : patches.map(() => false);
  if (!needsAdmin.some(Boolean)) {
    const out: unknown[] = [];
    for (const p of patches) {
      out.push(await conn.request("sessions.patch", p.params, p.timeoutMs));
    }
    return out;
  }
  // `config` is non-null here: needsAdmin can only be true in trusted-proxy mode.
  return await withOperatorConnection(config!, async (adminConn) => {
    const out: unknown[] = [];
    for (const [i, p] of patches.entries()) {
      const target = needsAdmin[i] === true ? adminConn : conn;
      out.push(await target.request("sessions.patch", p.params, p.timeoutMs));
    }
    return out;
  });
}

async function withSessionAdminConnection<T>(
  session: BridgeSession,
  config: BridgeConfig | undefined,
  fn: (conn: OpenClawConnection) => Promise<T>,
): Promise<T> {
  if (config === undefined || config.openclawAuthMode !== "trusted-proxy") {
    return await fn(session.connection);
  }
  return await withOperatorConnection(config, fn);
}

async function performReset(
  session: BridgeSession,
  config?: BridgeConfig,
): Promise<void> {
  // `sessions.reset` is "starting work" too (upstream session-reset-service.ts:1048),
  // so an archived conversation refused the very action a user reaches for when a
  // conversation stops answering — the one way out was closed by the same wall.
  // Restored first, on the CONVERSATION's socket: `archived` is a write-scoped field
  // upstream, so it needs no administrative socket.
  const restored = await ensureSessionRestored(
    session.connection,
    session.sessionKey,
    { key: session.sessionKey },
    (params) => patchSession(session.connection, config, params, 10_000),
  );
  if (restored.kind !== "not_archived" && restored.kind !== "absent") {
    console.log(
      `[archive] chat=${session.chatId} /reset on an archived session — restore ${restored.kind}` +
        ("reason" in restored ? `: ${restored.reason}` : ""),
    );
  }
  await withSessionAdminConnection(session, config, (conn) =>
    conn.request("sessions.reset", { key: session.sessionKey }, 10_000),
  );
  // The flag belongs to the CONVERSATION's socket whichever socket did the reset:
  // it records that this connection must re-apply verboseLevel on its next send.
  session.connection.verboseFullApplied = false;
}

/**
 * Manual context compaction (`sessions.compact`). Unlike reset it PRESERVES the
 * session (summarized context), so verboseFullApplied stays as-is. Longer
 * timeout: the gateway summarizes with the model, which can take well beyond
 * the default RPC budget.
 */
export async function performCompact(
  session: BridgeSession,
  config?: BridgeConfig,
): Promise<{ compacted: boolean; reasonClass: string | null }> {
  let payload: unknown;
  try {
    const r = await withSessionAdminConnection(session, config, (conn) =>
      conn.request(
        "sessions.compact",
        { key: session.sessionKey },
        COMPACT_TIMEOUT_MS,
      ),
    );
    payload = r.payload;
  } catch (err) {
    // 2026.9.9 refuses a session it has no record of; 2026.9.8 answered it as a
    // `no sessionId` refusal with a 200. Same fact, same answer to the caller — a
    // conversation that has not sent its first turn yet is not a gateway failure.
    const refusal =
      err instanceof GatewayAnsweredError
        ? compactRefusalFromAnswer(err.message, session.sessionKey)
        : null;
    if (refusal === null) throw err;
    return { compacted: false, reasonClass: refusal };
  }
  // The gateway answers `{ok, compacted, reason?}` and REFUSES with a 200 (no
  // transcript, one already running, an unsupported harness). Returning void here
  // made every refusal look like a success: the user pressed "Compact the session",
  // was told nothing was wrong, and nothing had changed. Report the outcome so the
  // caller can say what actually happened.
  const p = payload as { compacted?: unknown; reason?: unknown } | undefined;
  return {
    compacted: p?.compacted === true,
    reasonClass:
      p?.compacted === true
        ? null
        : bucketCompactionReason(
            typeof p?.reason === "string" ? p.reason : undefined,
          ),
  };
}

/**
 * LAZY compaction history for one chat's gateway session (Inc 3 — never called
 * on the turn path): `sessions.compaction.list`, shaped CONTENT-FREE. Each
 * checkpoint's stored `summary` (real conversation content) is deliberately
 * DROPPED here — only structural facts cross this API: when, why, and how many
 * tokens the compaction condensed. Checkpoint shape pinned on live capture
 * 2026-07-03 (reason "auto-threshold", tokensBefore 19698 → tokensAfter 1050).
 */
/** The gateway keeps no compaction history at all (see COMPACTION_CHECKPOINTS_RETIRED_IN). */
export class CompactionHistoryRetiredError extends Error {
  constructor(readonly gatewayVersion: string) {
    super(`gateway ${gatewayVersion} keeps no compaction checkpoints`);
    this.name = "CompactionHistoryRetiredError";
  }
}

/** The gateway half of `/tasks-probe`: the per-id `tasks.get` batch plus the
 *  session-scoped `tasks.list` discovery, over one operator connection. Exported so
 *  the outbound ratchet captures what it really sends to each vendored version.
 *
 *  Nothing is sent to a gateway that retired the `tasks.*` RPCs
 *  (TASKS_RPC_RETIRED_IN): the honest answer there is the empty one, the same as a
 *  provider with no task registry, and the caller keeps its local expiry. */
export async function probeOpenClawTasks(
  conn: Pick<OpenClawConnection, "request" | "gatewayVersion">,
  pIds: readonly string[],
  discoverKeys: readonly string[],
): Promise<{
  tasks: ({ taskId: string } & Record<string, unknown>)[];
  discovered: { taskId: string; status: string; toolName: string | null }[];
  discoveryMeta: { sessions: number; listed: number } | null;
}> {
  if (gatewayAtLeast(conn.gatewayVersion, TASKS_RPC_RETIRED_IN) === true) {
    return { tasks: [], discovered: [], discoveryMeta: null };
  }

  // PARALLEL lookups on the multiplexed socket: a sequential batch
  // (10 ids x 10s worst case + a cold 30s connect) would blow past
  // the Convex client's 50s budget and lose EVERY already-fetched
  // status. Worst case here: connect + one 8s window.
  const settled = await Promise.all(
    pIds.map(async (taskId) => {
      try {
        const r = await conn.request(
          "tasks.get",
          taskGetParams(taskId),
          8_000,
        );
        const task = (
          r.payload as { task?: Record<string, unknown> }
        )?.task;
        return { taskId, ...projectTaskProbe(task) };
      } catch (err) {
        // DISTINGUISH the registry's explicit "task not found"
        // (pinned: INVALID_REQUEST `task not found: <id>`) from a
        // transient failure (timeout, drop, missing RPC on an old
        // gateway): only the former may ever settle a row as lost —
        // a transient error must leave the local state untouched,
        // so the entry is OMITTED from the batch.
        const msg = (err as Error)?.message ?? "";
        if (/task not found/i.test(msg)) {
          return {
            taskId,
            status: "not_found",
            summary: null,
            error: null,
          };
        }
        return null;
      }
    }),
  );
  const gets = settled.filter(
    (t): t is NonNullable<typeof t> => t !== null,
  );
  // Session-scoped discovery (best-effort: a gateway without the
  // RPC, or a transient failure, yields an empty list — the local
  // state stays untouched).
  let found: {
    taskId: string;
    status: string;
    toolName: string | null;
  }[] = [];
  // COUNTS-only diagnostics (no keys/content — SOC2): how many live
  // sessions matched the chat and how many records the registry
  // listed. A persistent {sessions:0} explains an empty discovery.
  let discoveryMeta: { sessions: number; listed: number } | null =
    null;
  if (discoverKeys.length > 0) {
    try {
      // SERVER-side filters (TasksListParamsSchema, pinned from the
      // gateway dist: sessionKey + status[] + limit): an unfiltered
      // list is paginated (~100 oldest records) and NEVER contains
      // the live link — the very task this discovery exists for.
      // One request per live session key (normally exactly one).
      let listedTotal = 0;
      const records: Record<string, unknown>[] = [];
      // FOUR, matching what the registry keeps (`recentChatKeys`, capped
      // at 4 in session.ts): asking three left the oldest retained key
      // unqueried, and after four re-keys that is exactly where a chain
      // still producing invisible links can live — its next link was never
      // adopted, so the indicator went dark and the delivery lost its
      // anchor (codex). The cap belongs to the registry; this only has to
      // agree with it.
      // IN PARALLEL, each key isolated. Sequentially, four 10s lookups
      // plus the connect and the per-task gets could exceed the 50s budget
      // Convex gives this probe — and one failing key aborted the loop, so
      // the very key this widening was for was never asked (codex).
      const settled = await Promise.allSettled(
        discoverKeys
          .slice(0, MAX_DISCOVERY_KEYS)
          .map((key) =>
            conn.request("tasks.list", taskListParams(key), 10_000),
          ),
      );
      for (const outcome of settled) {
        if (outcome.status !== "fulfilled") continue; // one key's failure is its own
        const payload = outcome.value.payload as {
          tasks?: unknown[];
        } | null;
        const list = Array.isArray(payload?.tasks)
          ? payload.tasks
          : [];
        listedTotal += list.length;
        for (const t of list) {
          if (typeof t === "object" && t !== null) {
            records.push(t as Record<string, unknown>);
          }
        }
      }
      discoveryMeta = {
        sessions: discoverKeys.length,
        listed: listedTotal,
      };
      // Known ids are excluded BEFORE the cap: with 10+ live tasks
      // a stable-ordered list would otherwise return the same known
      // entries forever and starve the new invisible link behind
      // them (the gets batch already refreshes the known ones).
      const known = new Set(pIds);
      found = records
        .filter((rec) => {
          const id = rec.taskId ?? rec.id;
          return (
            (rec.status === "queued" || rec.status === "running") &&
            typeof id === "string" &&
            id !== "" &&
            !known.has(id)
          );
        })
        .slice(0, 10)
        .map((rec) => ({
          taskId: ((rec.taskId ?? rec.id) as string).slice(0, 80),
          status: (rec.status as string).slice(0, 40),
          // The chain key: the tool family. Pinned live shape:
          // sourceId "image_generate:openai" (tool before ':'),
          // summary `kind` ("image_generation") as the fallback.
          toolName:
            typeof rec.sourceId === "string" && rec.sourceId !== ""
              ? rec.sourceId.split(":")[0]!.slice(0, 60)
              : typeof rec.kind === "string" && rec.kind !== ""
                ? rec.kind.slice(0, 60)
                : null,
        }));
    } catch (err) {
      console.error(
        "tasks-probe discovery failed (non-fatal):",
        errForLog(err),
      );
    }
  }
  return { tasks: gets, discovered: found, discoveryMeta };
}

export async function fetchCompactionHistory(
  conn: OpenClawConnection,
  sessionKey: string,
): Promise<{
  count: number;
  checkpoints: {
    checkpointId: string | null;
    createdAt: number | null;
    reason: string | null;
    tokensBefore: number | null;
    tokensAfter: number | null;
    /** Are `tokensBefore`/`tokensAfter` TRUSTWORTHY for this checkpoint?
     *
     *  `true` only when the gateway stamped `tokensVersion: 1` (new at
     *  2026.8.1). Upstream itself gates on exactly that
     *  (`checkpointTokensTrusted = checkpoint.tokensVersion === SESSION_TOTAL_TOKENS_VERSION`,
     *  session-compaction-checkpoints.ts), so a checkpoint without it carries
     *  counts upstream does NOT trust — written before the accounting was fixed.
     *  `null`, never `false`, when the field is absent: on a pre-2026.8.1
     *  gateway nothing is stamped, and reporting "untrusted" there would be a
     *  claim about a gateway that never made one. Consumers must render an
     *  unknown as unknown rather than as a fact. */
    tokensTrusted: boolean | null;
  }[];
}> {
  if (gatewayAtLeast(conn.gatewayVersion, COMPACTION_CHECKPOINTS_RETIRED_IN) === true) {
    throw new CompactionHistoryRetiredError(conn.gatewayVersion!);
  }
  const res = await conn.request(
    "sessions.compaction.list",
    { key: sessionKey },
    15_000,
  );
  const payload = res.payload as Record<string, unknown> | undefined;
  const rawList = Array.isArray(payload?.checkpoints)
    ? (payload.checkpoints as unknown[])
    : Array.isArray(payload?.compactions)
      ? (payload.compactions as unknown[])
      : Array.isArray(payload)
        ? (payload as unknown[])
        : [];
  const num = (v: unknown): number | null =>
    typeof v === "number" && Number.isFinite(v) ? v : null;
  const str = (v: unknown): string | null =>
    typeof v === "string" && v ? v : null;
  const checkpoints = rawList
    .filter(
      (c): c is Record<string, unknown> => typeof c === "object" && c !== null,
    )
    .map((c) => ({
      checkpointId: str(c.checkpointId),
      createdAt: num(c.createdAt),
      // BUCKETED, not passed through (found 2026-07-27 while classifying the vendored
      // sessions schema — the manifest claimed this was already bucketed and it was
      // not). `reason` is FREE TEXT on the wire and this list is served by a
      // metadata-only surface (/api/v1/compaction-history and the obs MCP), so an
      // unrecognised value must collapse to "other" rather than travel verbatim —
      // exactly the treatment `timeoutPhase` and the pre-send guard's own reason
      // already get.
      reason: bucketCompactionReason(c.reason),
      tokensBefore: num(c.tokensBefore),
      tokensAfter: num(c.tokensAfter),
      tokensTrusted: c.tokensVersion === 1 ? true : null,
    }));
  return { count: checkpoints.length, checkpoints };
}

/** One normalized scheduled job (the /cron-list wire shape — provider-neutral). */
export interface CronJobSummary {
  id: string | null;
  name: string | null;
  enabled: boolean | null;
  schedule: string | null;
  nextRunAtMs: number | null;
  lastRunStatus: string | null;
  /** Did the LAST report reach anyone? A run can be `lastRunStatus: "ok"` and have
   *  been delivered NOWHERE — that pair is exactly how a weekly cycle failed in
   *  silence. `null` = the gateway said nothing, never "it failed". */
  lastDelivered: boolean | null;
  /** The gateway's own reason, when stated. */
  lastDeliveryError: string | null;
  /** The job's pinned agent id; null = the gateway's default agent (OpenClaw)
   *  or the instance's single agent (Hermes). Convex applies the policy. */
  agentId: string | null;
  /** Did the SCHEDULER disable this job by itself, and why?
   *
   *  NEW at gateway 2026.8.1 (`CronJobState.autoDisabled`: `consecutive-failures`
   *  or `schedule-errors`). Before that version the gateway never disabled a job
   *  on its own, so `enabled` alone told the whole story. It no longer does:
   *  `enabled` is the CONFIGURED flag and stays `true` after an auto-disable, so a
   *  job that will never run again would render as running — the same class of
   *  silent failure as `lastRunStatus: "ok"` with the report delivered nowhere.
   *  `null` = the gateway said nothing (a pre-2026.8.1 gateway says nothing at
   *  all), never "it is fine". */
  autoDisabledReason: string | null;
  /** When the scheduler auto-disabled it. Paired with the reason; null alone. */
  autoDisabledAtMs: number | null;
}

/** OpenClaw `cron.list` → normalized summaries. FULL (non-compact) response so
 *  each job's agentId is present — the compact projection drops it. Read-only,
 *  never on the turn path. */
export async function fetchCronJobs(
  conn: OpenClawConnection,
): Promise<CronJobSummary[]> {
  // includeDisabled: the tab renders a "Paused" state — the default listing
  // omits disabled jobs, which would make every paused job invisible.
  const res = await conn.request(
    "cron.list",
    { includeDisabled: true },
    15_000,
  );
  const payload = res.payload as Record<string, unknown> | undefined;
  const rawList = Array.isArray(payload?.jobs)
    ? (payload.jobs as unknown[])
    : Array.isArray(payload)
      ? (payload as unknown[])
      : [];
  const num = (v: unknown): number | null =>
    typeof v === "number" && Number.isFinite(v) ? v : null;
  const str = (v: unknown): string | null =>
    typeof v === "string" && v ? v : null;
  // Interval cadence in a human-scannable unit — "every 3600000" tells a user
  // nothing; "every 1h" does. Falls through to ms only for odd intervals.
  const everyLabel = (ms: number): string => {
    if (ms % 3_600_000 === 0) return `every ${ms / 3_600_000}h`;
    if (ms % 60_000 === 0) return `every ${ms / 60_000}min`;
    if (ms % 1_000 === 0) return `every ${ms / 1_000}s`;
    return `every ${ms}ms`;
  };
  const jobs: CronJobSummary[] = [];
  for (const j of rawList) {
    if (typeof j !== "object" || j === null) continue;
    const job = j as Record<string, unknown>;
    // The schedule lives either as a cron expression, an --at timestamp, or a
    // structured {kind, expr|at|everyMs} — surface a printable string either
    // way (an "every" kind must keep its cadence, not just the word "every").
    const sched = job.schedule;
    let schedule = str(sched) ?? str(job.scheduleKind);
    if (schedule === null && typeof sched === "object" && sched !== null) {
      const s = sched as Record<string, unknown>;
      const every = num(s.everyMs) ?? num(s.every);
      schedule =
        str(s.expr) ??
        str(s.at) ??
        (every !== null ? everyLabel(every) : str(s.kind));
    }
    // Fail CLOSED on a malformed agent pin: agentId semantics downstream are
    // "null = the gateway default agent", so coercing a present-but-wrong-typed
    // value to null would silently re-attribute the job to the default agent's
    // users. Only true absence may mean "default"; anything else drops the job.
    const rawAgent = job.agentId ?? job.agent;
    let agentId: string | null;
    if (rawAgent === undefined || rawAgent === null) {
      agentId = null;
    } else if (typeof rawAgent === "string" && rawAgent !== "") {
      agentId = rawAgent;
    } else {
      continue; // protocol drift — never guess an owner
    }
    // Scheduler-maintained fields (nextRunAtMs, lastRunStatus) live in the
    // job's nested `state` object; older shapes carried them top-level.
    const state =
      typeof job.state === "object" && job.state !== null
        ? (job.state as Record<string, unknown>)
        : {};
    const rawAutoDisabled = state.autoDisabled ?? job.autoDisabled;
    const autoDisabled =
      typeof rawAutoDisabled === "object" && rawAutoDisabled !== null
        ? (rawAutoDisabled as Record<string, unknown>)
        : undefined;
    jobs.push({
      id: str(job.id) ?? str(job.jobId),
      name: str(job.name),
      enabled: typeof job.enabled === "boolean" ? job.enabled : null,
      schedule,
      nextRunAtMs:
        num(state.nextRunAtMs) ?? num(job.nextRunAtMs) ?? num(job.nextRunAt),
      lastRunStatus:
        str(state.lastRunStatus) ??
        str(state.lastStatus) ??
        str(job.lastRunStatus) ??
        str(job.lastStatus),
      // Did the LAST report reach anyone? The LIST is the supervision surface —
      // stopping the verdict at the detail panel left a job whose report was lost
      // reading "OK" in the one place an operator actually scans (codex).
      // STRICT boolean with the SAME state→job fallback the fields above use, since
      // older shapes carry these top-level too; silence stays null, never false.
      lastDelivered:
        typeof state.lastDelivered === "boolean"
          ? state.lastDelivered
          : typeof job.lastDelivered === "boolean"
            ? job.lastDelivered
            : null,
      lastDeliveryError:
        str(state.lastDeliveryError) ?? str(job.lastDeliveryError),
      agentId,
      // Same state->job fallback as the fields above. The gateway nests it as
      // `{reason, atMs, consecutiveErrors}`; only the two facts an operator acts
      // on cross this API, and a malformed shape stays null rather than
      // inventing an auto-disable that did not happen.
      autoDisabledReason: str(autoDisabled?.reason),
      autoDisabledAtMs: num(autoDisabled?.atMs),
    });
  }
  return jobs;
}

/** OpenClaw cron management on a short-lived operator connection. `get` is
 *  also the OWNERSHIP probe Convex runs before every mutation (the job's
 *  agentId decides whose job it is), so its detail shape is normalized and
 *  fail-closed on a malformed agent pin (see normalizeCronJobDetail). */
export async function performOpenClawCronManage(
  conn: OpenClawConnection,
  body: {
    op: string;
    jobId: string;
    patch?: CronManagePatch;
    limit?: number;
  },
): Promise<
  | { ok: true; job?: CronJobDetail; entries?: CronRunEntry[]; run?: unknown }
  | { ok: false; code: string; message?: string }
> {
  const id = body.jobId;
  switch (body.op) {
    case "get": {
      try {
        const res = await conn.request("cron.get", { id }, 15_000);
        return { ok: true, job: normalizeCronJobDetail(res.payload) };
      } catch (err) {
        // The gateway answers a missing id with INVALID_REQUEST "...not found";
        // surface it as a distinct code so the UI can say "this cron is gone"
        // instead of a generic gateway error.
        if (/not found/i.test((err as Error)?.message ?? "")) {
          return { ok: false, code: "not_found" };
        }
        throw err;
      }
    }
    case "runs": {
      const limit = Math.max(
        1,
        Math.min(RUNS_LIMIT_MAX, Math.floor(body.limit ?? 20)),
      );
      const res = await conn.request("cron.runs", { id, limit }, 15_000);
      return { ok: true, entries: normalizeCronRunEntries(res.payload) };
    }
    case "update": {
      if (!body.patch) return { ok: false, code: "invalid_patch" };
      // The message maps onto the job's CURRENT payload kind — read it first.
      let payloadKind: string | null = null;
      if (body.patch.message !== undefined) {
        const cur = await conn.request("cron.get", { id }, 15_000);
        payloadKind = normalizeCronJobDetail(cur.payload).payloadKind;
      }
      const patch = buildGatewayCronPatch(body.patch, payloadKind);
      if (patch === null) return { ok: false, code: "unsupported_payload" };
      const res = await conn.request("cron.update", { id, patch }, 15_000);
      return { ok: true, job: normalizeCronJobDetail(res.payload) };
    }
    case "remove": {
      await conn.request("cron.remove", { id }, 15_000);
      return { ok: true };
    }
    case "run": {
      const res = await conn.request("cron.run", { id, mode: "force" }, 30_000);
      // Response shape: {ok?, ran?, runId?, reason?}. A payload-level
      // `ok:false` is a BUSINESS failure the RPC transport still acks —
      // surface it as ran:false so no client toasts a false "started".
      const p = res.payload as Record<string, unknown> | undefined;
      const payloadOk = typeof p?.ok === "boolean" ? p.ok : null;
      const ranRaw = typeof p?.ran === "boolean" ? p.ran : null;
      return {
        ok: true,
        run: {
          ran: payloadOk === false ? false : ranRaw,
          runId: typeof p?.runId === "string" ? p.runId.slice(0, 200) : null,
          reason: typeof p?.reason === "string" ? p.reason.slice(0, 200) : null,
        },
      };
    }
    default:
      return { ok: false, code: "unsupported" };
  }
}

/**
 * Open a SHORT-LIVED operator connection for a non-chat-scoped op (same
 * pattern as `discoverAgents`): dedicated — never a registry session, so no
 * normalizer consumer starts and the per-chat session map stays clean.
 * Mono-tenant: the single configured gateway IS the routed instance.
 */
async function withOperatorConnection<T>(
  config: BridgeConfig,
  fn: (conn: OpenClawConnection) => Promise<T>,
  // Called with the connection right after the hello-ok, so the caller can capture
  // BOTH the gateway version AND maxPayload from a SHORT discovery handshake (not
  // just a live chat session) — needed so an idle bridge still publishes the
  // inbound-attachment cap.
  onHandshake?: (conn: OpenClawConnection) => void,
): Promise<T> {
  const conn = await OpenClawConnection.connect(
    config.openclawGatewayUrl,
    // Boot-resolved (index.ts) — non-null by construction, and "" in trusted-proxy
    // mode where the gateway refuses to hold a shared token at all.
    config.openclawToken ?? "",
    config.deviceIdentity!,
    deviceTokenPromotion(config),
    0,
    systemConnectIdentity(config),
    connectUserHeader(config),
  );
  onHandshake?.(conn);
  try {
    return await fn(conn);
  } finally {
    conn.close();
  }
}

/**
 * GATEWAY-RESTART recovery for `/config-defaults` set (live-protocol finding,
 * 2026.6.5): `config.patch` can make the gateway restart in-process
 * (`restartReason=config.patch`), killing the operator socket before the
 * response is read EVEN THOUGH THE WRITE APPLIED — without this, the admin
 * sees an error for a save that succeeded. Reconnect on a bounded backoff and
 * CONFIRM by read-back; only a confirmed match is reported as success.
 */
async function confirmDefaultsAfterRestart(
  config: BridgeConfig,
  body: Extract<ConfigDefaultsBody, { op: "set" | "clear" }>,
): Promise<{
  thinkingDefault: string | null;
  fastModeDefault: boolean | null;
} | null> {
  for (let attempt = 0; attempt < 8; attempt++) {
    await new Promise((r) => setTimeout(r, 2_000));
    try {
      const defaults = await withOperatorConnection(config, async (conn) => {
        const res = await conn.request("config.get", {}, 8_000);
        return extractAgentDefaults(res.payload);
      });
      // The gateway is back: the read-back is authoritative either way.
      return defaultsApplied(body, defaults) ? defaults : null;
    } catch {
      // Still restarting — keep polling within the bound (~16s).
    }
  }
  return null;
}

// --- Agent discovery (provider-agnostic, normalized for the app) -------------

/** A normalized, provider-agnostic agent descriptor for the `/agents` API. The
 *  bridge absorbs OpenClaw/Hermes + version field-name drift HERE so the app (and
 *  the `agents` Convex cache) depend on ONE stable shape. */
export interface NormalizedAgent {
  agentId: string;
  displayName: string | null;
  emoji: string | null;
  model: string | null;
  isDefaultOnInstance: boolean;
  /** OpenClaw only; absent for a provider without session permission modes. */
  defaultPermissionMode?: SessionPermissionMode | null;
  raw: unknown;
}

function asNonEmptyString(v: unknown): string | null {
  return typeof v === "string" && v.length > 0 ? v : null;
}

/** Flatten one OpenClaw `agents.list` entry. Tolerant of 5.19/6.1 + CLI/RPC drift
 *  (LIVE-captured 6.1 RPC shape: `id`, `name`, `identity.{name,emoji}`,
 *  `model.primary`, default via the LIST-level `defaultId` — NOT a per-agent flag).
 *  Handles: id|agentId, identityName|name|identity.name, identityEmoji|identity.emoji,
 *  model string|{primary}, per-agent isDefault|default OR list-level `defaultId`.
 *  Returns null on an idless/shapeless entry. */
export function normalizeOpenClawAgent(
  raw: unknown,
  defaultId?: string | null,
): NormalizedAgent | null {
  if (typeof raw !== "object" || raw === null) return null;
  const o = raw as Record<string, unknown>;
  const agentId = asNonEmptyString(o.id) ?? asNonEmptyString(o.agentId);
  if (!agentId) return null;
  const identity =
    typeof o.identity === "object" && o.identity !== null
      ? (o.identity as Record<string, unknown>)
      : null;
  const displayName =
    asNonEmptyString(o.identityName) ??
    asNonEmptyString(o.name) ??
    (identity ? asNonEmptyString(identity.name) : null);
  const emoji =
    asNonEmptyString(o.identityEmoji) ??
    (identity ? asNonEmptyString(identity.emoji) : null);
  const model =
    asNonEmptyString(o.model) ??
    (typeof o.model === "object" && o.model !== null
      ? asNonEmptyString((o.model as Record<string, unknown>).primary)
      : null);
  const isDefaultOnInstance =
    o.isDefault === true ||
    o.default === true ||
    (defaultId != null && agentId === defaultId);
  // The mode a session of this agent runs with when it sets none (`agents.list[].
  // defaultPermissionMode`, 2026.8.1+). Upstream states it ONLY when it can: omitted
  // under a sandbox or a non-canonical exec policy (session-utils-store.ts) — null
  // here, which the reader sees as "unknown", never as a mode.
  const defaultPermissionMode = isSessionPermissionMode(o.defaultPermissionMode)
    ? o.defaultPermissionMode
    : null;
  return { agentId, displayName, emoji, model, isDefaultOnInstance, defaultPermissionMode, raw };
}

/** Open a SHORT-LIVED operator connection, call `agents.list`, normalize, close.
 *  Dedicated (not a registry session) so it never starts a normalizer consumer or
 *  pollutes the per-chat session map. Mono-tenant: uses the configured gateway. */
// The Hermes WS discovery needs the server's per-instance WS clients; set at
// createBridgeServer time (module-level so the free function can reach it).
let hermesTurnsRef: HermesTurnRegistry | undefined;

/** The knowledge-discovery cursor of one INSTANCE (probeKnowledgeForAgents `cursorKey`). */
export function knowledgeDiscoveryCursorKey(config: Pick<BridgeConfig, "instanceName" | "openclawGatewayUrl">): string {
  return `${config.instanceName ?? ""}\u0000${config.openclawGatewayUrl}`;
}

export async function discoverAgents(
  config: BridgeConfig,
  onHandshake?: (conn: OpenClawConnection) => void,
  onHermesVersion?: (version: string) => void,
): Promise<{
  agents: NormalizedAgent[];
  rawCount: number;
  usage: ProviderUsage[] | null;
  /** Per discovered agent, what the `openclaw-knowledge` plugin says (feature detection +
   *  the agent's default). Absent on Hermes, and when the probe itself could not run. */
  knowledge?: Record<string, KnowledgeProbe>;
}> {
  if (config.kind === "hermes") {
    // Hermes: REST discovery (GET /v1/models → one agent). No operator socket,
    // no usage RPC. The gateway version (from /health) is noted so the compat
    // poll's synthetic target exposes Hermes capabilities even when idle (codex
    // P2). Same return shape so every caller is provider-agnostic.
    const d = await discoverHermesAgents(config, hermesTurnsRef);
    // An ANSWER about the version — including "one arrived and we refuse it" — is recorded
    // on the Hermes observer, which is the single source `/capabilities` consults for this
    // provider. Forwarding only a truthy version left a stale entry standing when a gateway
    // came back at a version we cannot read, and the poll then declined to refresh it
    // because it already had one (raised in review).
    if (d.versionObserved && config.instanceName) {
      hermesTurnsRef?.noteGatewayVersion(config.instanceName, d.gatewayVersion);
    }
    if (d.gatewayVersion) onHermesVersion?.(d.gatewayVersion);
    return { agents: d.agents, rawCount: d.rawCount, usage: null };
  }
  const conn = await OpenClawConnection.connect(
    config.openclawGatewayUrl,
    // Boot-resolved (index.ts) — non-null by construction, and "" in trusted-proxy
    // mode where the gateway refuses to hold a shared token at all.
    config.openclawToken ?? "",
    config.deviceIdentity!,
    deviceTokenPromotion(config),
    0,
    systemConnectIdentity(config),
    connectUserHeader(config),
  );
  onHandshake?.(conn);
  try {
    const res = (await conn.request("agents.list", {}, 10_000)) as {
      payload?: unknown;
    };
    const payload = res?.payload ?? res;
    const list = Array.isArray(payload)
      ? payload
      : Array.isArray((payload as { agents?: unknown })?.agents)
        ? (payload as { agents: unknown[] }).agents
        : [];
    // 6.1 RPC marks the default via a LIST-level `defaultId`, not a per-agent flag.
    const defaultId = asNonEmptyString(
      (payload as { defaultId?: unknown })?.defaultId,
    );
    const agents = list
      .map((raw) => normalizeOpenClawAgent(raw, defaultId))
      .filter((a): a is NormalizedAgent => a !== null);
    // `rawCount` = how many entries the gateway returned BEFORE normalization. The
    // Convex poller uses it to tell a GENUINELY empty gateway (rawCount 0 → a real
    // "all agents deleted", apply it) from shape-drift (rawCount > 0 but all
    // dropped by the normalizer → fail-closed, keep last-good). See agents cache.
    // Subscription usage rides the SAME short-lived connection (one extra RPC,
    // zero extra sockets). Best-effort: a gateway without the method (or with an
    // empty snapshot) yields null — discovery itself is NEVER failed by usage.
    let usage: ProviderUsage[] | null = null;
    try {
      const ures = (await conn.request("usage.status", {}, 8_000)) as {
        payload?: unknown;
      };
      usage = normalizeUsagePayload(ures?.payload ?? ures);
    } catch {
      usage = null;
    }
    // KNOWLEDGE SOURCES ride the same short-lived connection: one `knowledge.sources`
    // per agent (feature detection + the agent's default, contract §5 "call once per
    // connection"), stopping at the first `unknown method` — the plugin is gateway-wide.
    // Refreshed on every discovery (the Convex poll, a manual sync), never per keystroke.
    // Best-effort: discovery itself is never failed by it.
    let knowledge: Record<string, KnowledgeProbe> | undefined;
    try {
      // With the RAW default each agent has in the config — the baseline an admin's
      // write is later checked against — attached only as a coherent pair with the
      // effective view (knowledge-policy.ts readKnowledgeBaseline, codex pass 9: one
      // config read on each side of the probes, same hash, plugin reflecting it).
      // Unpaired: nothing attached, Convex drops its baseline.
      const deadline = Date.now() + KNOWLEDGE_DISCOVERY_BUDGET_MS;
      knowledge = await readKnowledgeBaseline(
        conn,
        () =>
          probeKnowledgeForAgents(
            conn,
            agents.map((a) => a.agentId),
            {
              budgetMs: Math.max(1, Math.min(KNOWLEDGE_PROBE_BUDGET_MS, deadline - Date.now())),
              // One cursor per INSTANCE (codex pass 22): rows are stored per instance, and
              // two instances on one gateway syncing in step would each probe the same
              // window forever under a per-gateway key. The URL is part of the key so an
              // instance re-pointed at another gateway (the instance's gateway URL is
              // editable) starts that roster from its beginning rather than at an offset
              // taken on another list — harmless either way, the offset wraps modulo the
              // roster.
              cursorKey: knowledgeDiscoveryCursorKey(config),
            },
          ),
        { deadline },
      );
    } catch {
      knowledge = undefined;
    }
    return {
      agents,
      rawCount: list.length,
      usage,
      ...(knowledge === undefined ? {} : { knowledge }),
    };
  } finally {
    conn.close();
  }
}

/** Subscription-usage snapshot from the gateway's `usage.status` RPC (the same
 *  data the Control UI's "Utilisation N%" and `openclaw models status` show):
 *  per provider, rate-limit WINDOWS {label, usedPercent, resetAt}. Normalized +
 *  bounded here; `null` when the gateway has no snapshot (observed on an idle
 *  bench) — callers treat that as "unknown", never an error. */
export interface UsageWindow {
  label: string;
  usedPercent: number;
  resetAt: number | null;
}
export interface ProviderUsage {
  provider: string;
  windows: UsageWindow[];
}
function normalizeUsagePayload(payload: unknown): ProviderUsage[] | null {
  const providers = (payload as { providers?: unknown })?.providers;
  if (!Array.isArray(providers)) return null;
  const out: ProviderUsage[] = [];
  for (const p of providers.slice(0, 8)) {
    if (typeof p !== "object" || p === null) continue;
    const provider = (p as { provider?: unknown }).provider;
    const windows = (p as { windows?: unknown }).windows;
    if (typeof provider !== "string" || !Array.isArray(windows)) continue;
    const normWindows: UsageWindow[] = [];
    for (const w of windows.slice(0, 6)) {
      if (typeof w !== "object" || w === null) continue;
      const label = (w as { label?: unknown }).label;
      const usedPercent = (w as { usedPercent?: unknown }).usedPercent;
      const resetAt = (w as { resetAt?: unknown }).resetAt;
      if (typeof label !== "string" || typeof usedPercent !== "number")
        continue;
      normWindows.push({
        label: label.slice(0, 24),
        usedPercent: Math.min(100, Math.max(0, usedPercent)),
        resetAt: typeof resetAt === "number" ? resetAt : null,
      });
    }
    if (normWindows.length > 0) {
      out.push({ provider: provider.slice(0, 32), windows: normWindows });
    }
  }
  return out.length > 0 ? out : null;
}

/** Static provider capabilities for a mono-tenant OpenClaw bridge. Mirrors the
 *  ground truth in docs/OPENCLAW_RESEARCH.md (no chat.history for HISTORY — the bridge
 *  calls it only for `sessionInfo.hasActiveRun`, the post-delivery release check). abort is REAL:
 *  POST /abort -> gateway chat.abort kills the session's active run.
 *  Phase 2 sources this per-instance from the provider abstraction. */
function openclawCapabilities() {
  return {
    kind: "openclaw" as const,
    agentDiscovery: true,
    abort: true,
    history: false,
    attachments: true,
    media: true,
    streaming: "both" as const,
  };
}

/**
 * One `/capabilities` target: a live session's resolved compat view. `key` is
 * the operator canonical (same bounded keying as /health targets — never a
 * chat id: the endpoint is unauthenticated).
 */
export interface CapabilityTarget {
  key: string;
  instanceName: string | null;
  provider: "openclaw" | "hermes";
  agentId: string;
  gatewayVersion: string | null;
  /** How this instance authenticates to its gateway. NON-secret, and the one fact
   *  that says whether the gateway sees one profile per person or a single shared
   *  operator — so a capability answer, a bench attestation and a trace can all
   *  name the mode they describe instead of leaving a reader to guess. */
  authMode: "token" | "trusted-proxy";
  capabilities: Record<string, boolean>;
  versionBeyondValidated?: true;
  /** THIS instance's operator attests its gateway image carries the attachment fix.
   *  Descriptive only: Convex reads its own attestation from the instance row, because
   *  /capabilities is unauthenticated and cannot AUTHORIZE lifting a protection. */
  attachmentFixAttested?: true;
}

/**
 * Project the registry's live sessions onto `/capabilities` targets. Deduped
 * by canonical (mono-gateway: every session shares the same gateway version
 * anyway; last live session wins). Pure — exported for tests.
 */
/** Transport-aware overlay for Hermes: the WS surface adds capabilities the REST API
 *  server does not have. Applied ONLY when the base resolution passed the version gate
 *  (or no version is known → range floor) — a gateway BELOW the validated range must keep
 *  its capabilities off (codex P2).
 *
 *  Shared by BOTH target paths. It used to live only in the no-session branch, so a live
 *  Hermes session silently got a different capability set from an idle one.
 *
 *  Each capability answers to its OWN `minVersion`, resolved against the manifest's own
 *  Hermes range. It used to grant the whole set with a flat `true`, which — combined with
 *  `abort` standing in as the version proxy, whose minimum IS the range floor — meant no
 *  capability minimum decided anything on this provider. Nothing was mis-gated, because
 *  every shipped Hermes minimum equals the floor; the mechanism was simply inert, and would
 *  have kept granting the moment a capability was given a higher minimum. `table` is
 *  injectable for the same reason `resolveCapabilitiesFor` is: only a table the shipped
 *  manifest cannot express can tell flat-grant and per-minimum apart. */
export function applyHermesTransportOverlay(
  resolved: { capabilities: Record<string, boolean> },
  version: string | null,
  transport: "ws" | "rest",
  table: Record<string, string> = hermesCapabilitiesFor(transport),
): void {
  const versionGatePassed =
    version === null || resolved.capabilities.abort === true;
  if (!versionGatePassed) return;
  const overlay = resolveCapabilitiesFor(HERMES_RANGE, table, version);
  for (const [key, granted] of Object.entries(overlay.capabilities)) {
    resolved.capabilities[key] = granted;
  }
  if (transport === "rest") delete resolved.capabilities.inboundAttachments;
}

/** The precedence between an instance's version sources, extracted so it has ONE
 *  definition and can be exercised: the live observation, then the discovery snapshot, then
 *  what the operator configured. See `versionForInstance` for why the order matters. */
export function resolveInstanceVersion(
  observed: { seen: boolean; version: string | null },
  snapshot: string | null,
  configured: string | null,
): string | null {
  // A turn that LOOKED is authoritative, including when it looked and could not read what
  // it found: falling through to the older sources there would undo the retirement the live
  // observation just decided (raised in review).
  if (observed.seen) return observed.version;
  return snapshot ?? configured ?? null;
}

export function buildCapabilityTargets(
  live: LiveTarget[],
  instanceName: string | null,
  fallbackVersion: string | null = null,
  provider: "openclaw" | "hermes" = "openclaw",
  transport: "ws" | "rest" = "ws",
  attachmentFixAttested = false,
  authMode: "token" | "trusted-proxy" = "token",
): CapabilityTarget[] {
  const byKey = new Map<string, LiveTarget>();
  for (const t of live) byKey.set(t.canonical, t);
  const targets = [...byKey.values()].map((t) => {
    // A live session's REAL captured version wins; but when it is null — the
    // gateway never reported `server.version` at the handshake (observed in
    // prod: a live session connects yet carries no version) — fall back to the
    // configured version so the live target is NOT resolved to "unknown" and
    // gate AgentFiles/ChatDefaults off. (Precedence: real live > configured >
    // null.) This is what makes the fix hold even WITH a session live at the
    // poll, not just the no-session synthetic case below.
    const effectiveVersion = t.gatewayVersion ?? fallbackVersion;
    // The instance's OWN provider, not a hardcoded "openclaw". A Hermes instance WITH a
    // live session took this path and had its 0.18.x version resolved against the
    // OpenClaw support window — every capability off, the panels gated shut, and the
    // synthetic Hermes target below suppressed because a live target already covered the
    // instance. The `provider` argument existed and only the no-session branch used it.
    // The MODE is part of the answer, not a footnote: a capability the version
    // grants can still be impossible for this instance (see
    // CAPABILITIES_REQUIRING_AUTH_MODE).
    const resolved = resolveCapabilities(provider, effectiveVersion, authMode);
    if (provider === "hermes")
      applyHermesTransportOverlay(resolved, effectiveVersion, transport);
    const target: CapabilityTarget = {
      authMode,
      key: t.canonical,
      instanceName,
      provider,
      agentId: t.agentId,
      gatewayVersion: effectiveVersion,
      capabilities: resolved.capabilities,
    };
    if (resolved.versionBeyondValidated) target.versionBeyondValidated = true;
    if (attachmentFixAttested) target.attachmentFixAttested = true;
    return target;
  });
  // ALWAYS surface the SERVED instance, even with NO live chat session (BUG-1):
  // the per-session targets above are empty whenever no chat is open at the
  // compat poll (lazy bridge / process restart / idle), which made a perfectly
  // supported gateway resolve to "unknown version" → AgentFiles/ChatDefaults
  // gated off. The bridge contacts this same gateway on every discovery poll
  // and captures `server.version` at handshake, so `fallbackVersion` is a
  // reliable last-known version for the served instance. Only added when no
  // live target already covers it (a live session is always more specific).
  if (
    instanceName &&
    // Hermes: emit the target EVEN with a null version — its /health may return
    // plain "ok" (no version), but its capabilities pin at the range floor
    // regardless, and dropping the target would make the UI fall back to legacy
    // OpenClaw controls on a Hermes instance (codex P2). OpenClaw keeps the
    // honest "no version -> no target -> unknown" behavior.
    (fallbackVersion || provider === "hermes") &&
    !targets.some((t) => t.instanceName === instanceName)
  ) {
    const resolved = resolveCapabilities(provider, fallbackVersion, authMode);
    if (provider === "hermes")
      applyHermesTransportOverlay(resolved, fallbackVersion, transport);
    const synthetic: CapabilityTarget = {
      authMode,
      key: instanceName,
      instanceName,
      provider,
      agentId: "",
      gatewayVersion: fallbackVersion,
      capabilities: resolved.capabilities,
    };
    if (resolved.versionBeyondValidated)
      synthetic.versionBeyondValidated = true;
    // …and the attestation, exactly as on the live branch. Omitting it here published a
    // PATCHED, explicitly attested image as unattested during an idle poll, and Convex
    // then quarantined its media until a session opened (codex).
    if (attachmentFixAttested) synthetic.attachmentFixAttested = true;
    targets.push(synthetic);
  }
  return targets;
}

/**
 * Enrich the `/health` snapshot with the compat versions — STRICTLY additive
 * (every pre-existing field is preserved verbatim; the Convex poller's parser
 * must keep working unchanged). Each target gains `gatewayVersion`, looked up
 * from the live session sharing its canonical (null when none is live — the
 * bridge is lazy, a drained target keeps its history but has no socket to ask).
 * Pure — exported for tests.
 */
export interface EnrichedHealthSnapshot extends Omit<
  HealthSnapshot,
  "targets"
> {
  bridgeVersion: string;
  protocolVersion: number;
  /** Gateway WS frame limit (policy.maxPayload) — the authoritative inbound-
   *  attachment ceiling, so Convex + the composer derive the same cap instead of
   *  hardcoding one. From a live session, else the last-seen fallback, else null. */
  maxPayload: number | null;
  targets: (TargetHealth & {
    /** This INSTANCE's per-attachment ceilings (policy.attachments), as its newest live
     *  socket that has heard no config change since its handshake read them. null when
     *  no such socket vouches for them, or when its gateway enforces none beyond the
     *  frame: an unknown ceiling refuses nothing, and never another instance's. There
     *  is deliberately no top-level value — a reader that names no instance must not
     *  be handed a limit that belongs to one. */
    attachmentMaxBytes: number | null;
    attachmentMaxImageBytes: number | null;
    gatewayVersion: string | null;
    /** This instance's OWN gateway frame limit (capped at the body cap) — so a bridge
     *  serving instances with DIFFERENT maxPayloads publishes each per target, and the
     *  Convex poller keeps them distinct instead of copying one URL-level value. */
    maxPayload: number | null;
  })[];
}

export function enrichHealthSnapshot(
  snapshot: HealthSnapshot,
  live: LiveTarget[],
  // PER-INSTANCE last-seen frame limits (instanceName -> maxPayload), so an IDLE
  // target (no live session) falls back to ITS OWN gateway's cap — NOT a global value
  // (which would publish another instance's limit on a multi-instance bridge).
  fallbackByInstance: Map<string, number> = new Map(),
  httpBodyCap: number | null = null,
): EnrichedHealthSnapshot {
  // Key live sessions by instanceName:canonical (two instances may share a canonical,
  // so canonical alone is ambiguous on a multi-instance bridge).
  const liveKey = (instanceName: string | null, canonical: string): string =>
    `${instanceName ?? ""}:${canonical}`;
  const versionByKey = new Map<string, string | null>();
  const payloadByKey = new Map<string, number | null>();
  // The ceilings are the GATEWAY's, so they are kept per instance: the newest socket
  // that still vouches for them speaks for every target of that instance. No fallback
  // to a value last seen — `mediaMaxMb` reloads hot, and a socket that is gone cannot
  // say the limit has not been raised since.
  const ceilingsByInstance = new Map<string, { at: number; ceilings: AttachmentCeilings | null }>();
  for (const t of live) {
    versionByKey.set(liveKey(t.instanceName, t.canonical), t.gatewayVersion);
    payloadByKey.set(liveKey(t.instanceName, t.canonical), t.maxPayload);
    if (t.attachmentCeilingsVouched !== true) continue;
    const at = t.handshakeAt ?? 0;
    const known = ceilingsByInstance.get(t.instanceName);
    if (known === undefined || at >= known.at) {
      ceilingsByInstance.set(t.instanceName, { at, ceilings: t.attachmentCeilings ?? null });
    }
  }
  // Cap a gateway frame at the bridge's OWN HTTP body cap (the Convex->bridge /send
  // POST carries the base64-inflated payload): publish the binding MINIMUM so consumers
  // never advertise a size the POST can't carry (413 at readBody before the frame guard).
  const capToBody = (gw: number | null): number | null =>
    gw === null ? null : httpBodyCap === null ? gw : Math.min(gw, httpBodyCap);
  // Top-level cap (consumers WITHOUT per-target context, e.g. the global composer
  // gate): the CONSERVATIVE MIN across every known per-instance frame (live sessions +
  // last-seen caches). Taking the first live frame would let a big-limit instance's
  // size sail past while a smaller-limit instance is idle, and the small gateway then
  // refuses the file at dispatch. Per-target precision lives on each target below.
  const allCaps = [
    ...live
      .map((t) => t.maxPayload)
      .filter((n): n is number => typeof n === "number"),
    ...fallbackByInstance.values(),
  ];
  const maxPayload = capToBody(allCaps.length ? Math.min(...allCaps) : null);
  return {
    ...snapshot,
    bridgeVersion: BRIDGE_VERSION,
    protocolVersion: PROTOCOL_VERSION,
    maxPayload,
    targets: snapshot.targets.map((t) => {
      const k = liveKey(t.instanceName, t.canonical);
      // This instance's own live frame, else its OWN last-seen cap, else null (capped).
      const own =
        payloadByKey.get(k) ??
        (t.instanceName !== null
          ? (fallbackByInstance.get(t.instanceName) ?? null)
          : null);
      const ownCeilings =
        t.instanceName !== null ? (ceilingsByInstance.get(t.instanceName)?.ceilings ?? null) : null;
      return {
        ...t,
        gatewayVersion: versionByKey.get(k) ?? null,
        maxPayload: capToBody(own),
        attachmentMaxBytes: ownCeilings?.maxBytes ?? null,
        attachmentMaxImageBytes: ownCeilings?.maxImageBytes ?? null,
      };
    }),
  };
}

/** Max time /capabilities waits on a per-instance one-shot version discovery before
 *  returning with the cached/fallback version — so a slow/down gateway can't delay the
 *  shared endpoint for the healthy instances (the discovery keeps running in the bg). */
const CAPABILITIES_DISCOVERY_BUDGET_MS = 4000;

export interface BridgeServerDeps {
  /** Gateway-agnostic shared config (auth secret, body cap). */
  shared: SharedConfig;
  /** The instances this bridge serves, keyed by instanceName (one bridge, N gateways).
   *  Each bundle carries its instance's config + writer + hot media provider. */
  served: Map<string, InstanceBundle>;
  registry: SessionRegistry;
  /** Tracks per-target connection health for the /health endpoint. */
  health: HealthRegistry;
  /** Live per-instance config problems (unresolved/misconfigured secrets) surfaced on
   *  /health so an operator sees WHY an instance is not served WITHOUT reading bridge
   *  logs. Additive + non-secret (reason + instance name, never the secret/token). */
  getConfigIssues?: () => ConfigIssue[];
  /** Run an immediate credential-resolution pass (the boot self-heal loop's tick). Used
   *  by `POST /refresh-credentials` so Convex can make the bridge pick up a just-saved
   *  credential NOW instead of waiting for the poll. No-op when no loop is running. */
  triggerRefresh?: () => Promise<void>;
  /** Injectable gateway discovery used by authenticated operational proofs. */
  discoverGatewayAgents?: typeof discoverAgents;
  /** Read an instance's PERSISTED credential from Convex, by the per-bridge secret
   *  that resolves it. `null` when it cannot be read — no secret, no resolver yet,
   *  or Convex unreachable — which a rotation proof must treat as unprovable. */
  readPersistedCredential?: (
    instanceSecret: string | null,
  ) => Promise<{ token: string; source: string | null } | null>;
}

/**
 * Create (but do not start) the inbound HTTP server. Call `.listen(port)`.
 *
 * Routes:
 *   GET  /health          -> liveness probe (no auth)
 *   POST /send            -> authenticated turn dispatch from Convex
 *   POST /patch           -> authenticated knob write-back (reasoning/model/
 *                            speed + per-field clears) from Convex
 *   POST /reset           -> authenticated session reset
 *   POST /compact         -> authenticated manual context compaction
 *   POST /agent-files     -> authenticated agent workspace file list/get/set
 *   POST /config-defaults -> authenticated gateway chat-defaults get/set
 */
export function createBridgeServer(deps: BridgeServerDeps): Server {
  const {
    shared,
    served,
    registry,
    health,
    getConfigIssues,
    triggerRefresh,
    discoverGatewayAgents = discoverAgents,
    readPersistedCredential,
  } = deps;
  // Rotation proofs IN FLIGHT, per instance. This route opens gateway connections
  // AND can promote a credential; concurrent callers would multiply sockets and
  // interleave promotions on the same live config, so a second caller is told the
  // proof is already running rather than starting another one.
  const rotationProofsInFlight = new Set<string>();
  /** How many times a rotation proof re-connects after finding the credential has
   *  moved. Counts DISCOVERIES, not sockets: one discovery may itself reconnect
   *  once inside the promotion chain, so the real ceiling is three discoveries and
   *  six connections. Small and finite is what matters — a credential still moving
   *  after that belongs to another writer, and no number of retries would settle
   *  it. */
  const MAX_PROOF_RECONNECTS = 2;
  // PER-INSTANCE caches (one bridge, N gateways): the last gateway version +
  // maxPayload seen for EACH served instance, so /health and /capabilities report
  // each gateway honestly even when no chat session is live (lazy bridge / restart).
  // Keyed by instanceName (NOT a single closure — instance B being down must not
  // strand instance A's version/cap). Per-server (test isolation).
  const lastGatewayVersion = new Map<string, string>();
  const lastMaxPayload = new Map<string, number>();
  // In-flight Hermes turns (per chat) for /abort — Hermes has no persistent
  // session registry, so this tracks the one live SSE turn per chat.
  const hermesTurns = new HermesTurnRegistry();
  hermesTurnsRef = hermesTurns;
  // Pending SDP offers for gateway-owned (GPT Live) voice calls: the ephemeral
  // secret stays HERE, keyed by the opaque id the browser holds (talk-relay.ts).
  const talkRelay = new TalkRelayRegistry();
  const noteGatewayVersion = (instanceName: string, v: string | null): void => {
    if (typeof v === "string" && v.length > 0)
      lastGatewayVersion.set(instanceName, v);
  };
  /**
   * The gateway version to resolve an instance's capabilities against — ONE answer, from
   * the freshest source that has one.
   *
   * A Hermes instance has TWO observers and they are not equally current: `session.info`
   * updates the turn registry the moment a turn runs, while `lastGatewayVersion` is only a
   * SNAPSHOT taken by the `/agents` discovery poll. Reading the snapshot alone meant that
   * after a gateway restart at a different version, `/capabilities` kept serving the old
   * one — and its banner and gates with it — until the next poll happened to come round
   * (raised in review). The live observation wins; the snapshot and the configured fallback
   * remain for the cold start, when no turn has run yet.
   *
   * NOT invalidated when the socket closes: the last version observed is still the best
   * information there is until a new turn reports otherwise, and dropping it would send
   * `/capabilities` back to "unknown" — and to the range floor — on every reconnect.
   */
  const versionForInstance = (
    instanceName: string,
    bundle: InstanceBundle,
  ): string | null => {
    const isHermes = bundle.config.kind === "hermes";
    const configured = bundle.config.gatewayVersionFallback ?? null;
    return resolveInstanceVersion(
      isHermes
        ? hermesTurns.observedVersionFor(instanceName)
        : { seen: false, version: null },
      lastGatewayVersion.get(instanceName) ?? null,
      // THE THIRD DOOR, and the one an operator is most likely to get wrong: the configured
      // fallback takes the generic three-number grammar, so `2026.7.20` — the git TAG of
      // 0.19.0, and the version anyone reads off the upstream repo — is accepted. On a cold
      // Hermes instance that value went straight to `/capabilities`, lit the beyond-validated
      // banner and resolved every gate against a scheme the manifest is not written in
      // (raised in review). Same rule as `session.info` and `/health`.
      isHermes && configured
        ? readHermesGatewayVersion(configured, "config.gatewayVersionFallback")
        : configured,
    );
  };

  const noteMaxPayload = (instanceName: string, n: number | null): void => {
    if (typeof n === "number" && n > 0) lastMaxPayload.set(instanceName, n);
  };
  // Capture BOTH from any operator handshake for a SPECIFIC instance (incl. a short
  // /agents or /capabilities discovery), so an idle/just-restarted bridge publishes
  // that instance's version + inbound cap without waiting for a live chat session.
  const noteHandshakeFor =
    (instanceName: string) =>
    (conn: OpenClawConnection): void => {
      noteGatewayVersion(instanceName, conn.gatewayVersion);
      noteMaxPayload(instanceName, conn.maxPayload);
    };
  const gatewayHostFor = (instanceName: string): string => {
    const bundle = served.get(instanceName);
    return bundle ? gatewayHostOf(bundle.config.openclawGatewayUrl) : "";
  };
  // In-flight memo for the /capabilities one-shot version discovery, PER INSTANCE:
  // concurrent unauthenticated polls share one discovery per gateway, never piling
  // up connections; a slow/down gateway B never blocks A's discovery.
  const versionDiscoveryInFlight = new Map<string, Promise<void>>();
  const targetRef = (
    agentId: string,
    canonical: string,
    instanceName: string,
  ): TargetRef => ({
    key: `${instanceName}:${canonical}`,
    canonical,
    agentId,
    gatewayHost: gatewayHostFor(instanceName),
    instanceName,
  });
  return createServer((req: IncomingMessage, res: ServerResponse) => {
    void handle(req, res).catch((err: unknown) => {
      // Never leave the dispatcher hanging; never leak gateway detail.
      console.error("bridge server error:", errForLog(err));
      if (!res.headersSent) {
        sendJson(res, 500, { ok: false, error: "internal error" });
      }
    });
  });

  async function handle(
    req: IncomingMessage,
    res: ServerResponse,
  ): Promise<void> {
    if (req.method === "GET" && req.url === "/health") {
      // Health is UNAUTHENTICATED on purpose (liveness + a non-secret state
      // snapshot — codes + host only, never tokens). The Convex poller reads it.
      // Additive compat fields: bridgeVersion + protocolVersion + maxPayload at
      // the top, gatewayVersion per target (from the live session's handshake).
      const live = registry.listLive();
      for (const t of live) noteMaxPayload(t.instanceName, t.maxPayload); // keep the idle fallback fresh
      // Pass the PER-INSTANCE last-seen caps so an idle target falls back to its OWN
      // gateway's frame (not a global value). The top-level maxPayload is derived
      // inside (live frame, else the min across instances) for context-free consumers.
      sendJson(res, 200, {
        ...enrichHealthSnapshot(
          health.snapshot(),
          live,
          lastMaxPayload,
          shared.maxBodyBytes,
        ),
        // Additive, non-secret: instances configured but not (yet) served + WHY. Lets the
        // admin UI / a curl show "olivier: bad_device" instead of needing docker logs.
        configIssues: getConfigIssues?.() ?? [],
        // BUILD-time truths (image env, frozen by CI) beside the RUNTIME truth
        // (bridgeVersion = package.json): a divergence means the deployed
        // container is NOT the build you think — surfaced in the Settings banner.
        buildVersion: process.env.ATRIUM_VERSION ?? null,
        buildRevision: process.env.ATRIUM_REVISION ?? null,
      });
      return;
    }

    if (req.method === "GET" && req.url === "/capabilities") {
      // Non-secret provider capability descriptor (incl. agentDiscovery). The app
      // caches this to adapt its UI per provider. Unauthenticated like /health.

      // Refresh each instance's version + maxPayload from its currently-live sessions.
      const live = registry.listLive();
      for (const t of live) {
        noteGatewayVersion(t.instanceName, t.gatewayVersion);
        noteMaxPayload(t.instanceName, t.maxPayload);
      }
      // SELF-SUFFICIENT version capture (BUG-1), PER SERVED INSTANCE: if an instance's
      // version is still unknown AND it has no live session, one-shot discover it
      // (deduped per instance) so its target carries a real version instead of being
      // gated "unknown". A slow/down gateway B never blocks A — discoveries run
      // concurrently, each BOUNDED by a budget so a down gateway's connect timeout
      // cannot delay /capabilities for the healthy instances. A bounded-out discovery
      // keeps running in the background (it settles + populates the cache for the next
      // poll); a failure is non-fatal for that instance only.
      await Promise.all(
        [...served.entries()].map(async ([name, bundle]) => {
          if (
            lastGatewayVersion.has(name) ||
            live.some((t) => t.instanceName === name)
          )
            return;
          let inflight = versionDiscoveryInFlight.get(name);
          if (!inflight) {
            inflight = discoverAgents(
              bundle.config,
              noteHandshakeFor(name),
              (v) => noteGatewayVersion(name, v),
            )
              .then(() => undefined)
              .catch((err) => {
                console.error(
                  `[capabilities] one-shot version discovery failed for ${name} (non-fatal):`,
                  errForLog(err),
                );
              })
              .finally(() => versionDiscoveryInFlight.delete(name));
            versionDiscoveryInFlight.set(name, inflight);
          }
          // Bound the await: return with the cached/fallback version rather than wait
          // out a down gateway's connect timeout (the inflight keeps running).
          await Promise.race([
            inflight,
            new Promise<void>((resolve) => {
              const timer = setTimeout(
                resolve,
                CAPABILITIES_DISCOVERY_BUDGET_MS,
              );
              if (typeof timer.unref === "function") timer.unref();
            }),
          ]);
        }),
      );

      // One target set per served instance (live wins; per-instance fallback fills the
      // no-session gap). Convex resolves version-gated capabilities per instance from
      // these targets (capabilitiesForInstance), so the top-level instanceName/version
      // are only meaningful for a single-instance bridge (null when serving many).
      const targets = [...served.entries()].flatMap(([name, bundle]) =>
        buildCapabilityTargets(
          live.filter((t) => t.instanceName === name),
          name,
          versionForInstance(name, bundle),
          bundle.config.kind ?? "openclaw",
          bundle.config.transport ?? "ws",
          bundle.config.attachmentFixAttested === true,
          bundle.config.openclawAuthMode ?? "token",
        ),
      );
      const names = [...served.keys()];
      const soleName = names.length === 1 ? names[0] : null;
      const soleVersion = soleName
        ? versionForInstance(soleName, served.get(soleName)!)
        : null;
      sendJson(res, 200, {
        instanceName: soleName,
        gatewayVersion: soleVersion,
        capabilities: openclawCapabilities(),
        bridgeVersion: BRIDGE_VERSION,
        // Build-time truths (image env) beside the runtime bridgeVersion — the
        // compat poller persists them so the banner can flag a divergence.
        buildVersion: process.env.ATRIUM_VERSION ?? null,
        buildRevision: process.env.ATRIUM_REVISION ?? null,
        // The env-level rehydration KILL-SWITCH state (OPENCLAW_REHYDRATION=off).
        // Convex aligns the summarize engine on it: when this bridge would never
        // consume a summary, no summarize job should burn model turns.
        rehydrationDefault: process.env.OPENCLAW_REHYDRATION !== "off",
        // This bridge echoes the turn's session key into startAssistant — the
        // DETERMINISTIC reply-to-send join the summarize correlate requires. The
        // engine refuses to dispatch against a bridge without it (a time-based
        // fallback can settle the wrong job during a rolling upgrade).
        turnSessionEcho: true,
        // This bridge requires a distinct, same-filesystem staging directory and
        // publishes only complete inbound files into the gateway-visible mount.
        inboundPrivateStaging: true,
        protocolVersion: PROTOCOL_VERSION,
        compat: COMPAT_MANIFEST,
        // Protocol-contract Inc 2 (additive; the Convex poller picks known
        // fields, so older consumers ignore it): the vendored schema version
        // this build understands + the runtime DRIFT observed against it
        // (unknown chat/agent payload fields — names only, never values).
        protocol: {
          vendoredVersion: DRIFT_VENDORED_VERSION,
          coverage: COVERAGE_SUMMARY,
          drift: protocolDrift.report(),
          // ADDITIVE field: how many drift observations fell past the tracked-shape cap.
          // Older consumers ignore it; without it the bound was invisible downstream.
          driftOverflow: protocolDrift.overflowCount(),
        },
        targets,
      });
      return;
    }

    if (
      req.method === "GET" &&
      (req.url === "/rotation-readiness" ||
        req.url?.startsWith("/rotation-readiness?"))
    ) {
      // This endpoint is deliberately stronger than `/agents`: it attests that the
      // gateway issued a per-device token, that the token's VALUE is not the shared
      // enrollment credential, and it proves that value against the gateway now.
      // The response is metadata-only and authenticated with the same internal
      // bridge secret as every connection-opening route.
      const provided = req.headers["authorization"];
      if (
        typeof provided !== "string" ||
        !constantTimeEqual(provided, shared.bridgeSharedSecret)
      ) {
        sendJson(res, 401, { ok: false, error: "unauthorized" });
        return;
      }
      const instanceName = new URL(
        req.url ?? "/rotation-readiness",
        "http://bridge",
      ).searchParams.get("instance");
      const bundle = instanceName ? served.get(instanceName) : undefined;
      if (!bundle) {
        sendJson(res, 409, {
          ok: false,
          error: { code: "instance_not_served" },
        });
        return;
      }
      if (bundle.config.kind === "hermes") {
        sendJson(res, 409, {
          ok: false,
          error: { code: "instance_not_openclaw" },
        });
        return;
      }
      if (rotationProofsInFlight.has(instanceName!)) {
        sendJson(res, 409, {
          ok: false,
          error: { code: "proof_in_progress" },
        });
        return;
      }
      rotationProofsInFlight.add(instanceName!);
      try {
        // The credential this bridge is about to present. If a promotion follows,
        // this is the value the proof must be shown to have LEFT — comparing
        // against it is the only thing that separates a real per-device token from
        // a gateway echoing the enrollment secret back.
        const enrollmentCredential = bundle.config.openclawEnrollmentCredential;
        // PROVE A FIXED POINT, not just a successful connection: the credential the
        // connection PRESENTED must still be the one held when it returns.
        //
        // Reading the provenance back is not enough. A promotion chain at depth 1
        // can receive a second, different token, persist it, and deliberately keep
        // the socket it already has — so the stored credential was never
        // authenticated with. A session or an `/agents` call promoting at the same
        // moment does the same thing from outside, which this route's lock cannot
        // prevent. Either way the value moved under the proof.
        //
        // So: connect, and if the credential is no longer the one we presented,
        // connect again with the new value. Bounded — a credential that keeps
        // moving is another writer's, and is refused rather than chased.
        let presented: string | null = null;
        let reconnects = 0;
        for (;;) {
          presented = bundle.config.openclawToken;
          await discoverGatewayAgents(
            bundle.config,
            noteHandshakeFor(instanceName!),
            (v) => noteGatewayVersion(instanceName!, v),
          );
          if (bundle.config.openclawToken === presented) break;
          if (++reconnects > MAX_PROOF_RECONNECTS) {
            sendJson(res, 409, {
              ok: false,
              error: { code: "credential_moved_during_proof" },
            });
            return;
          }
        }
        // ATTEST FROM THE PERSISTED STATE, not from this process's memory. Several
        // bridge processes can serve one instance — replicas, or simply the overlap
        // of a rolling update — and each holds its own copy of the credential. What
        // survives a restart is what Convex holds, so a proof that only ever looked
        // at local memory could report ready while another process had already put
        // the enrollment secret back: the rotation would then lock the instance out
        // at its next start.
        //
        // This is the LAST await. Everything below runs without an interruption
        // point, so no concurrent promotion can slip between a check and the answer.
        const persisted =
          readPersistedCredential === undefined
            ? null
            : await readPersistedCredential(
                bundle.config.bridgeInstanceSecret ?? null,
              );
        if (persisted === null) {
          sendJson(res, 409, {
            ok: false,
            error: { code: "persisted_credential_unreadable" },
          });
          return;
        }
        if (bundle.config.openclawToken !== presented) {
          // The credential moved while the persisted state was being read.
          sendJson(res, 409, {
            ok: false,
            error: { code: "credential_moved_during_proof" },
          });
          return;
        }
        if (persisted.token !== presented) {
          // Convex holds a credential this connection never authenticated with —
          // another process promoted, and it is that value a restart would read.
          sendJson(res, 409, {
            ok: false,
            error: { code: "persisted_credential_differs" },
          });
          return;
        }
        if (persisted.source !== "device") {
          // THE PLATFORM MUST AGREE. This process believing the credential is a
          // device token is not enough: what the platform records is what governs a
          // rotation, and it still files this value as an enrollment credential.
          sendJson(res, 409, {
            ok: false,
            error: { code: "persisted_credential_not_device" },
          });
          return;
        }
        if (bundle.config.openclawCredentialSource !== "device") {
          sendJson(res, 409, {
            ok: false,
            error: { code: "device_credential_unavailable" },
          });
          return;
        }
        if (
          enrollmentCredential === null ||
          enrollmentCredential === undefined
        ) {
          // This instance was registered already holding a device token, so the
          // enrollment value is not knowable here — only the platform holds both.
          // Nothing about the credential in use can be compared to it, and a proof
          // that cannot compare must not attest.
          sendJson(res, 409, {
            ok: false,
            error: { code: "device_credential_unproven" },
          });
          return;
        }
        if (presented === null || presented === enrollmentCredential) {
          // The credential the proven connection presented IS the enrollment
          // secret. That happens when the gateway echoes it back as this device's
          // token, and equally when a later re-issue brings the old value round
          // again — which is why this is a comparison and not a remembered flag.
          // Rotating it would lock this bridge out.
          sendJson(res, 409, {
            ok: false,
            error: { code: "device_credential_shared_with_enrollment" },
          });
          return;
        }
        // READ BACK, never a literal: the response states what the config holds
        // after the last proven connection, so a value that moved during the proof
        // cannot be reported as something it is not.
        const credentialSource = bundle.config.openclawCredentialSource;
        if (credentialSource !== "device") {
          sendJson(res, 409, {
            ok: false,
            error: { code: "device_credential_unavailable" },
          });
          return;
        }
        sendJson(res, 200, {
          ok: true,
          instanceName,
          credentialSource,
        });
      } catch (err) {
        const code = classifyGatewayError(err);
        // The CLASSIFIED code only. An upstream failure message is gateway-authored
        // text (the client builds it from `frame.error.message`), so echoing it into
        // the log hands whatever the gateway put there — a credential included — to
        // the log sink.
        console.error(
          `bridge /rotation-readiness failed [${code}] instance=${instanceName}`,
        );
        sendJson(res, 502, { ok: false, error: { code } });
      } finally {
        rotationProofsInFlight.delete(instanceName!);
      }
      return;
    }

    if (
      req.method === "GET" &&
      (req.url === "/agents" || req.url?.startsWith("/agents?"))
    ) {
      // Bridge-driven agent discovery. Authenticated (it opens a gateway
      // connection) with the shared secret, like /send. Returns NORMALIZED,
      // non-secret agent descriptors; the app caches them as the bind whitelist.
      const provided = req.headers["authorization"];
      if (
        typeof provided !== "string" ||
        !constantTimeEqual(provided, shared.bridgeSharedSecret)
      ) {
        sendJson(res, 401, { ok: false, error: "unauthorized" });
        return;
      }
      // `?instance` SELECTS which served gateway to discover (one bridge, N gateways).
      const instanceName = new URL(
        req.url ?? "/agents",
        "http://bridge",
      ).searchParams.get("instance");
      const bundle = instanceName ? served.get(instanceName) : undefined;
      if (!bundle) {
        // The poller asked for an instance this bridge does not serve (or omitted it):
        // refuse rather than discover the wrong gateway.
        sendJson(res, 409, {
          ok: false,
          error: { code: "instance_not_served" },
        });
        return;
      }
      try {
        const { agents, rawCount, usage, knowledge } = await discoverGatewayAgents(
          bundle.config,
          noteHandshakeFor(instanceName!),
          (v) => noteGatewayVersion(instanceName!, v),
        );
        // `count` (raw gateway agent count) lets the Convex poller distinguish a
        // genuinely empty gateway from normalizer shape-drift (agents cache P2).
        sendJson(res, 200, {
          ok: true,
          instanceName,
          agents,
          count: rawCount,
          // Subscription-usage windows (null when the gateway has no snapshot):
          // per provider, {label, usedPercent, resetAt} — the chat gauge + the
          // Settings ▸ Bridge detail read the stored copy of this.
          usage,
          // Per agent: the knowledge plugin's answer (absent on an older bridge — Convex
          // then keeps what it had).
          ...(knowledge === undefined ? {} : { knowledge }),
          capturedAt: Date.now(),
        });
      } catch (err) {
        // Classify into a stable non-PHI code; raw detail stays in this log only.
        const code = classifyGatewayError(err);
        console.error(
          `bridge /agents failed [${code}]:`,
          errForLog(err),
        );
        sendJson(res, 502, { ok: false, error: { code } });
      }
      return;
    }

    if (
      req.method === "POST" &&
      (req.url === "/refresh-credentials" ||
        req.url?.startsWith("/refresh-credentials?"))
    ) {
      // On-demand uptake: Convex pokes this right after an admin sets/generates a
      // credential, so the bridge resolves the (now-configured) instance and connects to
      // its gateway NOW — triggering the operator pairing request (or warming an
      // already-paired instance) instead of waiting for the self-heal poll. Authenticated
      // like /send (it can open a gateway connection).
      const provided = req.headers["authorization"];
      if (
        typeof provided !== "string" ||
        !constantTimeEqual(provided, shared.bridgeSharedSecret)
      ) {
        sendJson(res, 401, { ok: false, error: "unauthorized" });
        return;
      }
      const instanceName = new URL(
        req.url ?? "/refresh-credentials",
        "http://bridge",
      ).searchParams.get("instance");
      // Resolve any not-yet-served secrets NOW (serialized with the loop), so a
      // just-configured instance becomes served + connectable immediately.
      await triggerRefresh?.();
      const bundle = instanceName ? served.get(instanceName) : undefined;
      // If the instance is now served AND has no live session, open a discovery
      // connection to trigger the operator handshake (pairing) immediately. FIRE-AND-
      // FORGET so the poke returns fast; a NOT_PAIRED here is EXPECTED (the operator must
      // approve on the gateway) and must never surface as an error.
      if (
        bundle &&
        !registry.listLive().some((t) => t.instanceName === instanceName)
      ) {
        void discoverAgents(
          bundle.config,
          noteHandshakeFor(instanceName!),
          (v) => noteGatewayVersion(instanceName!, v),
        ).catch((err) => {
          console.log(
            `[refresh] discovery connect for ${instanceName} (non-fatal):`,
            errForLog(err),
          );
        });
      }
      sendJson(res, 200, { ok: true, served: bundle !== undefined });
      return;
    }

    const POST_ROUTES = [
      "/send",
      "/patch",
      // The conversation owner's execution-permission choice, applied NOW to the
      // session the next turn uses. Convex owns who may choose (the owner) and whether
      // `full` is authorized (an Atrium administrator).
      "/permission-mode",
      // Knowledge sources: the owner's conversation choice applied NOW, and the admin's
      // agent default (config.patch). Convex owns who may do either.
      "/knowledge",
      "/reset",
      "/abort",
      // Transcript projection `on` (phase 3, CU-22): before the boot sweep closes a
      // bubble left streaming by a previous bridge life, Convex asks whether the gateway
      // still runs it — and the turn is resumed on that bubble if so.
      "/resume",
      "/compact",
      "/compaction-history",
      "/agent-files",
      "/config-defaults",
      "/tts",
      "/validate-media",
      // OPERATOR REPAIR: attach outbound files an agent PRODUCED but that never
      // reached the conversation. The delivery path serves the live case; this
      // one exists because a delivery that was lost is lost — the `MEDIA:`
      // directive lives on a frame, and no frame is replayed (prod 2026-09-09:
      // a delegated agent wrote a DOCX and a PDF, both verified on the host,
      // and the bubble stayed empty). Deliberate, named, audited by Convex.
      "/deliver-media",
      // Phase 2c: dispatch a user's message to a SUB-AGENT session (chat.send to the
      // child key), arming the observer to capture the reply. Convex verifies IDOR.
      "/subagent-send",
      // Scheduled gateway jobs (crons) for the Settings › Scheduled tab. Convex
      // owns the user→agent policy; the bridge returns the instance's raw list.
      "/cron-list",
      // Scheduled-job management (get/runs/update/remove/run) — Convex owns
      // the ownership decision (op:"get" probe against the user's agents).
      "/cron-manage",
      // Background-task reconciliation (tasks.get by id) — the thread's
      // activity indicator verifies with the GATEWAY before expiring an
      // engagement instead of a blind timeout.
      "/tasks-probe",
      // Realtime voice: gateway-minted ephemeral browser session
      // (talk.client.create). Convex owns the user/chat authorization.
      "/talk-session",
      // Realtime voice, GPT Live lane: relay the browser's SDP offer to the
      // gateway's own offer route with the secret this bridge kept (talk-relay.ts).
      "/talk-offer",
      // Realtime voice, GPT Live lane: end the gateway-owned logical call
      // (talk.client.close) on the socket that owns it.
      "/talk-hangup",
      // Realtime voice: relay the voice model's agent-consult tool call to a
      // REAL agent run (talk.client.toolCall) and wait (bounded) for its final.
      "/talk-toolcall",
      // Sanctioned lossless-claw doctor dispatch (allowlisted commands only).
      "/lossless",
      // A person ANSWERS what an agent asked (question / approval / credential).
      // Convex owns who may answer and what is well formed (agentRequests.ts).
      "/agent-request/respond",
      // Inline widgets: the document bytes of ONE widget view (canvas.document.view).
      // Convex owns the authorization — the reader may read the chat AND the view is
      // one of that chat's own widget parts (convex/widgets.ts).
      "/canvas-view",
      // Transcript files (projection `on`, final design step 2): Convex's resume cron
      // hands over files still `pending` that no read of their session picked up.
      "/transcript-files/copy",
    ];
    if (req.method !== "POST" || !POST_ROUTES.includes(req.url ?? "")) {
      sendJson(res, 404, { ok: false, error: "not found" });
      return;
    }

    // Auth: convex/bridge.ts sends the secret RAW in Authorization (no Bearer).
    const provided = req.headers["authorization"];
    if (
      typeof provided !== "string" ||
      !constantTimeEqual(provided, shared.bridgeSharedSecret)
    ) {
      sendJson(res, 401, { ok: false, error: "unauthorized" });
      return;
    }

    // REQUEST-ENTRY wall clock, taken BEFORE the body is read: a slow upload (or a
    // POST delayed while the Convex action was paused) is time the dispatch has been
    // in flight too, and the pre-send deadline must count it (codex P1).
    const requestReceivedMs = Date.now();
    let raw: string;
    try {
      raw = await readBody(req, shared.maxBodyBytes);
    } catch {
      // Structured `{error:{code}}` (like the 502 path) so Convex's readErrorCode
      // surfaces an honest cause instead of a generic failed dispatch. Normally
      // unreachable: the cap (32 MiB) clears Convex's 20 MiB-raw attachment ceiling.
      sendJson(res, 413, { ok: false, error: { code: "payload_too_large" } });
      return;
    }

    if (req.url === "/deliver-media") {
      // BASENAMES ONLY, and the path is built HERE. The caller never supplies a
      // path: that is what makes traversal impossible by construction rather
      // than by a filter someone has to keep correct. A name carrying a
      // separator or a parent reference is refused, not sanitised — silently
      // repairing a suspicious input is how a filter gets bypassed.
      const MAX_DELIVER_FILES = 16;
      let dm: {
        instanceName?: unknown;
        chatId?: unknown;
        messageId?: unknown;
        filenames?: unknown;
        runId?: unknown;
        config?: unknown;
      };
      try {
        // `JSON.parse("null")` SUCCEEDS and a cast does not change the value:
        // the next property read threw, and the global handler turned this
        // route's announced 400 into a 500.
        const parsed: unknown = JSON.parse(raw);
        if (
          typeof parsed !== "object" ||
          parsed === null ||
          Array.isArray(parsed)
        ) {
          sendJson(res, 400, { ok: false, error: "invalid body" });
          return;
        }
        dm = parsed as typeof dm;
      } catch {
        sendJson(res, 400, { ok: false, error: "invalid body" });
        return;
      }
      const dmInstance =
        typeof dm.instanceName === "string" ? dm.instanceName : "";
      const dmChatId = typeof dm.chatId === "string" ? dm.chatId : "";
      const dmMessageId = typeof dm.messageId === "string" ? dm.messageId : "";
      const dmNames = Array.isArray(dm.filenames) ? dm.filenames : null;
      if (!dmInstance || !dmChatId || !dmMessageId || dmNames === null) {
        sendJson(res, 400, {
          ok: false,
          error: "instanceName, chatId, messageId and filenames are required",
        });
        return;
      }
      if (dmNames.length === 0 || dmNames.length > MAX_DELIVER_FILES) {
        sendJson(res, 400, {
          ok: false,
          error: `filenames must hold 1..${MAX_DELIVER_FILES} entries`,
        });
        return;
      }
      const bad = dmNames.find(
        (n) =>
          typeof n !== "string" ||
          n === "" ||
          n.length > 512 ||
          n.includes("/") ||
          n.includes("\\") ||
          n.includes("..") ||
          n.startsWith("."),
      );
      if (bad !== undefined) {
        sendJson(res, 400, {
          ok: false,
          error: "filenames must be plain basenames (no path, no '..')",
        });
        return;
      }
      const dmBundle = served.get(dmInstance);
      if (!dmBundle) {
        sendJson(res, 409, {
          ok: false,
          error: { code: "instance_not_served" },
        });
        return;
      }
      // The GATEWAY-visible outbound root: the same path the agent writes to and
      // names in its directive, which is what the media fetcher resolves (the
      // bridge's own mount is a different point — see config.mediaOutboundDir).
      // APPLY the instance's current media configuration first. The provider
      // otherwise keeps whatever it booted with — its only other refresh is on
      // `/send` — so a repair that is the first call after a restart would read
      // the directory in the wrong mode and report a present file as not
      // delivered. Same call the send path makes, same shape.
      // PARSED, not cast (codex P2). `applyConfig` replaces a provider SHARED with
      // this instance's live deliveries, so an out-of-range `mediaMode` or a
      // negative cap arriving here would not just fail this repair — it would keep
      // failing the ordinary deliveries until the next `/send` restored a valid
      // config. `/send` has always gone through this parser; so does this route.
      const dmConfig = parseInboundConfig(dm.config);
      dmBundle.mediaProvider.applyConfig(
        dmConfig as Parameters<typeof dmBundle.mediaProvider.applyConfig>[0],
      );
      // The instance's OWN outbound mount when it overrides the bridge's, exactly
      // as the dispatch path carries it: the fetcher hands the gateway this path
      // verbatim, so a repair composed from the boot value would ask for a file
      // that exists under a different one and be told it is not there.
      const dmMountOverride = dmConfig?.outboundAgentMount;
      const dmRoot = (
        typeof dmMountOverride === "string" && dmMountOverride !== ""
          ? dmMountOverride
          : dmBundle.config.mediaOutboundAgentMount
      ).replace(/\/+$/, "");
      // The generation to write under, when the caller states one. Convex reads
      // the message's CURRENT runId and passes it: `addPart` then refuses a part
      // whose generation no longer owns the message, which is what stops this
      // repair from landing inside a turn that reopened while it transferred.
      // PRESENCE decides — a stated `null` is a real generation (a turn opened
      // without an ack runId), so the key is only forwarded when it was sent.
      const dmHasRunId = "runId" in dm;
      const dmRunId = typeof dm.runId === "string" ? dm.runId : null;
      const attached: string[] = [];
      // NOT "missing": `addMedia` answers false for an absent file AND for a
      // transfer it could not complete (media mode off, over the size cap,
      // upload error, a generation that moved). Calling all of that "missing"
      // told the operator a document was gone when it was sitting there — the
      // reason is in the `openclaw.media` trace the attach emits.
      const notDelivered: string[] = [];
      for (const name of dmNames as string[]) {
        try {
          // NO `runId`: a repair names its target message explicitly, so it must
          // not be filtered by a generation. Omitting the key (rather than
          // passing null) leaves addPart's generation check switched off — a
          // stated `null` would be a REAL generation and reject the part on any
          // message that owns a runId.
          const ok = await dmBundle.writer.addMedia(dmMessageId, {
            chatId: dmChatId,
            filename: name,
            path: `${dmRoot}/${name}`,
            // An operator asking for this file IS the delivery intent: never
            // freshness-gated, exactly like an agent's own `MEDIA:` directive.
            explicit: true,
            // The guarantees only the insert can hold atomically: a settled
            // target (an announce reopen keeps the same runId, so the generation
            // guard would not notice it) and one copy per file (two overlapping
            // repairs can both pass every pre-check).
            repair: true,
            ...(dmHasRunId ? { runId: dmRunId } : {}),
          });
          (ok ? attached : notDelivered).push(name);
        } catch (err) {
          console.error(
            "bridge /deliver-media failed for one file:",
            errForLog(err),
          );
          notDelivered.push(name);
        }
      }
      // 200 even when nothing attached: the CALL succeeded, and its result is
      // what the caller asked for — which files reached the bubble. A 5xx would
      // hide which of them landed.
      sendJson(res, 200, { ok: true, attached, notDelivered });
      return;
    }

    if (req.url === "/patch") {
      const patch = parsePatchBody(raw);
      if (patch === null) {
        sendJson(res, 400, { ok: false, error: "invalid body" });
        return;
      }
      const patchInstance = patch.instanceName;
      const patchBundle = patchInstance ? served.get(patchInstance) : undefined;
      if (!patchInstance || !patchBundle) {
        sendJson(res, 409, {
          ok: false,
          error: { code: "instance_not_served" },
        });
        return;
      }
      try {
        const session = await registry.acquire(toRouting(patch, patchInstance));
        await performPatch(
          session,
          patch,
          patchBundle.writer,
          patchBundle.config,
        );
        sendJson(res, 200, { ok: true });
      } catch (err) {
        console.error("bridge /patch failed:", errForLog(err));
        sendJson(res, 502, { ok: false, error: "upstream patch failed" });
      }
      return;
    }

    if (req.url === "/permission-mode") {
      const pm = parsePermissionModeBody(raw);
      if (pm === null) {
        sendJson(res, 400, { ok: false, error: "invalid body" });
        return;
      }
      const pmBundle = pm.instanceName ? served.get(pm.instanceName) : undefined;
      if (!pm.instanceName || !pmBundle) {
        sendJson(res, 409, { ok: false, error: { code: "instance_not_served" } });
        return;
      }
      if (pmBundle.config.kind === "hermes") {
        // Hermes has no permission modes: said, not silently accepted.
        sendJson(res, 409, {
          ok: false,
          error: { code: "permission_mode_not_applied", reason: "unsupported_gateway" },
        });
        return;
      }
      try {
        const session = await registry.acquire(toRouting(pm, pm.instanceName));
        const outcome = await performPermissionModeChange(
          session,
          pm,
          pmBundle.writer,
          pmBundle.config,
        );
        if (outcome.ok) sendJson(res, 200, outcome);
        else
          sendJson(res, 409, {
            ok: false,
            error: { code: "permission_mode_not_applied", reason: outcome.reason },
          });
      } catch (err) {
        console.error("bridge /permission-mode failed:", errForLog(err));
        sendJson(res, 502, { ok: false, error: { code: "upstream_failed" } });
      }
      return;
    }

    if (req.url === "/knowledge") {
      const kb = parseKnowledgeBody(raw);
      if (kb === null) {
        sendJson(res, 400, { ok: false, error: "invalid body" });
        return;
      }
      const kbBundle = kb.instanceName ? served.get(kb.instanceName) : undefined;
      if (!kb.instanceName || !kbBundle) {
        sendJson(res, 409, { ok: false, error: { code: "instance_not_served" } });
        return;
      }
      if (kbBundle.config.kind === "hermes") {
        // Hermes has no knowledge plugin surface: said, not silently accepted.
        sendJson(res, 409, {
          ok: false,
          error: { code: "knowledge_unavailable", reason: "unsupported_gateway" },
        });
        return;
      }
      if (kb.op === "apply") {
        // Announced before ANY await (codex pass 5): see announceKnowledgeApply.
        if (announceKnowledgeApply(kb).superseded) {
          sendJson(res, 409, {
            ok: false,
            error: { code: "knowledge_policy_not_applied", reason: "superseded" },
          });
          return;
        }
        try {
          const session = await registry.acquire(toRouting(kb, kb.instanceName));
          const outcome = await performKnowledgeApply(session, kb, kbBundle.config);
          if (outcome.ok) sendJson(res, 200, outcome);
          else
            sendJson(res, 409, {
              ok: false,
              error: { code: "knowledge_policy_not_applied", reason: outcome.reason },
            });
        } catch (err) {
          console.error("bridge /knowledge apply failed:", errForLog(err));
          sendJson(res, 502, { ok: false, error: { code: "upstream_failed" } });
        }
        return;
      }
      // The agent default: the bridge's operator (system) socket, like /config-defaults.
      try {
        const result = await withOperatorConnection(
          kbBundle.config,
          // A lost answer is confirmed on a FRESH operator connection (the write may
          // have restarted the gateway) before anything is concluded.
          (conn) =>
            performKnowledgeDefaultOp(conn, kb, {
              readFresh: (fn) => withOperatorConnection(kbBundle.config, fn),
            }),
          noteHandshakeFor(kb.instanceName),
        );
        sendJson(res, result.status, result.body);
      } catch (err) {
        const code = classifyGatewayError(err);
        console.error(
          `bridge /knowledge ${kb.op} failed [${code}]:`,
          errForLog(err),
        );
        sendJson(res, 502, { ok: false, error: { code } });
      }
      return;
    }

    if (req.url === "/reset") {
      const reset = parseResetBody(raw);
      if (reset === null) {
        sendJson(res, 400, { ok: false, error: "invalid body" });
        return;
      }
      const resetInstance = reset.instanceName;
      const resetBundle = resetInstance ? served.get(resetInstance) : undefined;
      if (!resetInstance || !resetBundle) {
        sendJson(res, 409, {
          ok: false,
          error: { code: "instance_not_served" },
        });
        return;
      }
      // PANEL reset execution-time guard: the Convex busy checks (resetSession
      // + dispatchReset's probe) are schedule-time — a send racing them can
      // start a turn this /reset would kill. THIS is the atomic point: the
      // bridge holds the live per-chat turn state. Refuse; the panel's greyed
      // button + server refusal already cover the visible states, this closes
      // the last millisecond window. Regenerate resets never set the flag
      // (their turn is already terminal by construction). Hermes turns live in
      // hermesTurns (both transports), never in the SessionRegistry — check
      // all three surfaces (codex P1, pass 9).
      if (reset.refuseIfActive) {
        const live = registry.peekByChat(reset.chatId);
        if (
          (live !== undefined &&
            (live.runManager.turnActive || live.runManager.dispatchInFlight)) ||
          hermesTurns.peek(reset.chatId) !== undefined ||
          hermesTurns.peekWsTurn(reset.chatId) !== undefined
        ) {
          sendJson(res, 409, { ok: false, error: { code: "turn_active" } });
          return;
        }
      }
      if (resetBundle.config.kind === "hermes") {
        // Hermes: cancel any in-flight turn + forget the persisted session so
        // the next turn mints a fresh Hermes conversation. No operator socket.
        // A FAILED clear (Convex ingest down) must NOT report success — else
        // the regenerate would resume the old server context (codex P2).
        try {
          await performHermesReset(
            resetBundle.config,
            reset.chatId,
            hermesTurns,
            resetBundle.writer,
          );
          sendJson(res, 200, { ok: true });
        } catch (err) {
          console.error(
            "bridge /reset (hermes) failed:",
            errForLog(err),
          );
          sendJson(res, 502, { ok: false, error: "upstream reset failed" });
        }
        return;
      }
      try {
        const session = await registry.acquire(toRouting(reset, resetInstance));
        // RE-CHECK after the acquire (codex P1, pass 12): a /send handled
        // concurrently can start a turn during the `await` above — the
        // pre-acquire peek missed it. From here to performReset there is no
        // further await before the abort flag, so this check is event-loop
        // atomic with the refusal decision.
        if (
          reset.refuseIfActive &&
          (session.runManager.turnActive || session.runManager.dispatchInFlight)
        ) {
          sendJson(res, 409, { ok: false, error: { code: "turn_active" } });
          return;
        }
        // A reset mid-delivery aborts the run too: flag it as USER-initiated
        // so the sink's delivery-run fold never repaints the interruption as
        // a completed merge (same contract as /abort — codex P2).
        session.runManager.noteUserAbort();
        await performReset(session, resetBundle?.config);
        sendJson(res, 200, { ok: true });
      } catch (err) {
        console.error("bridge /reset failed:", errForLog(err));
        sendJson(res, 502, { ok: false, error: "upstream reset failed" });
      }
      return;
    }

    if (req.url === "/canvas-view") {
      let parsed: unknown;
      try {
        parsed = JSON.parse(raw || "{}");
      } catch {
        parsed = null;
      }
      const obj = typeof parsed === "object" && parsed !== null ? (parsed as Record<string, unknown>) : null;
      const instanceName = typeof obj?.instanceName === "string" ? obj.instanceName : null;
      if (obj === null || instanceName === null) {
        sendJson(res, 400, { ok: false, error: { code: "invalid_body" } });
        return;
      }
      const bundle = served.get(instanceName);
      if (!bundle) {
        sendJson(res, 409, { ok: false, error: { code: "instance_not_served" } });
        return;
      }
      if (bundle.config.kind === "hermes") {
        sendJson(res, 400, { ok: false, error: { code: "provider_mismatch" } });
        return;
      }
      const viewId = obj.viewId;
      if (!isWidgetViewId(viewId)) {
        sendJson(res, 400, { ok: false, error: { code: "invalid_view_id" } });
        return;
      }
      const outcome = await canvasViewCache.get(`${instanceName}\u0000${viewId}`, async () => {
        try {
          return await withOperatorConnection(
            bundle.config,
            (conn) => fetchCanvasView(conn, viewId),
            noteHandshakeFor(instanceName),
          );
        } catch (err) {
          console.error(
            `bridge /canvas-view connect failed [${classifyGatewayError(err)}]:`,
            errForLog(err),
          );
          return { ok: false as const, httpStatus: 502, code: "gateway_error" as const };
        }
      });
      // Structural only: never the document.
      console.log(`[widget] view instance=${instanceName} -> ${outcome.ok ? "ok" : outcome.code}`);
      if (outcome.ok) sendJson(res, 200, { ok: true, html: outcome.html });
      else sendJson(res, outcome.httpStatus, { ok: false, error: { code: outcome.code } });
      return;
    }

    if (req.url === "/agent-request/respond") {
      const body = parseRespondBody(raw);
      if (body === null) {
        sendJson(res, 400, { ok: false, error: { code: "invalid_body" } });
        return;
      }
      const bundle = served.get(body.instanceName);
      if (!bundle) {
        sendJson(res, 409, { ok: false, error: { code: "instance_not_served" } });
        return;
      }
      const isHermes = bundle.config.kind === "hermes";
      if ((body.provider === "hermes") !== isHermes) {
        sendJson(res, 400, { ok: false, error: { code: "provider_mismatch" } });
        return;
      }
      let outcome: RespondOutcome;
      if (isHermes) {
        const client = hermesTurns.wsClientFor(bundle.config);
        const hermesInstance = bundle.config.instanceName ?? "";
        const live = hermesTurns.peekWsTurnOn(body.chatId, hermesInstance)?.run;
        outcome = await respondHermes(
          body,
          (method, params) => client.call(method, params),
          live
            ? {
                head: () => live.approvalHead(),
                ambiguity: () => live.approvalAmbiguity(),
                answered: (id) => live.noteApprovalAnswered(id),
                uncertain: () => live.noteApprovalOrderUnknown(),
                served: (id, verdict) => {
                  live.noteServerRequestAnswered(id);
                  if (verdict !== undefined) {
                    hermesTurns.noteAnswered(hermesInstance, body.chatId, id, verdict);
                  }
                },
                held: (id) => live.heldServerRequest(id),
                holds: (id) => live.holdsRequest(id),
              }
            : undefined,
          (id) => hermesTurns.answeredAs(hermesInstance, body.chatId, id),
        );
      } else {
        try {
          outcome = await withOperatorConnection(
            bundle.config,
            (conn) =>
              respondOpenClaw(
                body,
                conn,
                registry.peekByChat(body.chatId)?.routedApproval(body.providerRequestId, body.providerCreatedAt) === true,
                registry.peekByChat(body.chatId),
              ),
            noteHandshakeFor(body.instanceName),
          );
        } catch (err) {
          const code = classifyGatewayError(err);
          console.error(
            `bridge /agent-request/respond connect failed [${code}]:`,
            errForLog(err),
          );
          outcome = { ok: false, httpStatus: 502, code: "gateway_unreachable" };
        }
      }
      // An approval answered HERE releases the live turn's hold at once: an exec
      // approval's allow is carried by a follow-up run, not by a `resolved` frame on
      // the run that asked, so without this the turn would wait out its bound.
      if (outcome.ok && !isHermes && body.approvalKind !== undefined) {
        registry.peekByChat(body.chatId)?.noteApprovalAnswered(body.providerRequestId, body.providerCreatedAt);
      }
      // Structural only — never an answer, a decision's subject or a secret.
      console.log(
        `[agent-request] respond chat=${body.chatId} source=${body.source} skip=${body.skip} -> ${outcome.ok ? "ok" : outcome.code}`,
      );
      sendJson(res, outcome.ok ? 200 : outcome.httpStatus, respondPayload(outcome));
      return;
    }

    if (req.url === "/abort") {
      // KILL the chat's active gateway run (the user's stop button). Same body
      // shape + session-key derivation as /reset. Like /compaction-history this
      // must NOT go through registry.acquire() (it re-keys/closes a live
      // session — the very turn being aborted); `chat.abort` is routed by
      // sessionKey server-side, so a SHORT dedicated operator connection kills
      // the run without touching the streaming session. Convex has already
      // finalized the message as aborted (optimistic stop); the gateway's
      // chat:aborted frame that follows finalizes idempotently.
      const abort = parseResetBody(raw);
      if (abort === null) {
        sendJson(res, 400, { ok: false, error: "invalid body" });
        return;
      }
      const abortInstance = abort.instanceName;
      const abortBundle = abortInstance ? served.get(abortInstance) : undefined;
      if (!abortInstance || !abortBundle) {
        sendJson(res, 409, {
          ok: false,
          error: { code: "instance_not_served" },
        });
        return;
      }
      if (abortBundle.config.kind === "hermes") {
        // Hermes: cancel the in-flight SSE turn + POST the server-side run stop.
        // Target THIS turn by the abort's runId (the assistant message carries
        // the Hermes run id) so a fast Stop→resend does not abort the new turn.
        let abortRunId: string | null = null;
        try {
          const o = JSON.parse(raw) as { runId?: unknown };
          if (typeof o.runId === "string" && o.runId) abortRunId = o.runId;
        } catch {
          /* best-effort: fall back to chat-only abort */
        }
        const stopped = await performHermesAbort(
          abortBundle.config,
          abort.chatId,
          hermesTurns,
          abortRunId,
        );
        // DURABLE FALLBACK, before the answer. The verdict's primary carrier is the
        // response — it rides Convex's guaranteed settle, which makes the drop atomic with
        // the aborted terminal (lot 31). But it is the ONLY carrier, and a response that
        // never arrives takes the drop with it: the bridge has already interrupted (or
        // failed to), the run may still be writing to the session, and Convex settles the
        // bubble without ever hearing about it (raised in review). So the bridge also
        // writes the clear itself.
        //
        // Applying twice is safe: the second clear finds an empty slot and only bumps the
        // epoch. Unconditional is safe HERE specifically because a turn was found live,
        // which means the message is still streaming and the chat still busy — the exact
        // premise `providerSessionClearPatch` states for its unconditional callers.
        await applyDurableSessionDrop(
          abortBundle.writer,
          abort.chatId,
          stopped,
        );
        sendJson(res, 200, hermesAbortResponseBody(stopped));
        return;
      }
      try {
        // Prefer the EXACT session key of the streaming turn (Convex reads it
        // off the assistant row — per-turn routing/epoch included); derive from
        // the chat routing only for legacy rows without one.
        let explicitKey: string | null = null;
        let runId: string | null = null;
        try {
          const o = JSON.parse(raw) as Record<string, unknown>;
          if (typeof o.sessionKey === "string" && o.sessionKey) {
            explicitKey = o.sessionKey;
          }
          if (typeof o.runId === "string" && o.runId) {
            runId = o.runId;
          }
        } catch {
          /* parseResetBody already validated the body shape */
        }
        const sessionKey =
          explicitKey ??
          buildSessionKey(
            abort.openclawChatId ?? abort.chatId,
            abort.agentId,
            abort.canonical,
          );
        // Flag the live session BEFORE the kill: the gateway's chat:aborted
        // frame that follows is the USER'S stop — the sink's delivery-run
        // fold must not repaint it as complete (dispatchAbort is kill-THEN-
        // finalize, so Convex has not settled the message yet — codex P2).
        // PROJECTION `on` (phase 3, design §3.4): the Control UI's stop. `projection`
        // and `discardPendingInput` are named explicitly; anything else keeps the
        // legacy kill below.
        let projected = false;
        let discardPendingInput = false;
        try {
          const o = JSON.parse(raw) as Record<string, unknown>;
          projected = o.projection === "on";
          discardPendingInput = o.discardPendingInput === true;
        } catch {
          /* parseResetBody already validated the body shape */
        }
        const peeked = registry.peekByChat(abort.chatId);
        if (projected) {
          const aim = planProjectedStop(peeked, sessionKey, runId, discardPendingInput);
          if (aim === null) {
            sendJson(res, 400, { ok: false, error: { code: "invalid_body" } });
            return;
          }
          await withOperatorConnection(
            abortBundle.config,
            (conn) => sendProjectedStop(conn, sessionKey, aim),
            noteHandshakeFor(abortInstance),
          );
          sendJson(res, 200, { ok: true });
          return;
        }
        peeked?.runManager.noteUserAbort();
        await withOperatorConnection(
          abortBundle.config,
          // With runId, the gateway cancels the NAMED run (immune to a newer
          // run having started on the session); without, the active one.
          (conn) =>
            conn.request("chat.abort", chatAbortParams(sessionKey, runId)),
          noteHandshakeFor(abortInstance),
        );
        sendJson(res, 200, { ok: true });
      } catch (err) {
        const code = classifyGatewayError(err);
        console.error(
          `bridge /abort failed [${code}]:`,
          errForLog(err),
        );
        sendJson(res, 502, { ok: false, error: { code } });
      }
      return;
    }

    if (req.url === "/transcript-files/copy") {
      // THE RESUME OF PENDING TRANSCRIPT FILES (convex/transcriptFiles.ts resumePending):
      // files a row carries that no read of their session copied (the session was not
      // reopened after a restart, the in-process retries failed). Copied over a SHORT
      // operator connection, never a conversation socket — like every out-of-band read
      // here. Answered at once: the copies report their own outcome to Convex.
      let body: { instanceName?: unknown; files?: unknown };
      try {
        body = JSON.parse(raw) as typeof body;
      } catch {
        sendJson(res, 400, { ok: false, error: "invalid body" });
        return;
      }
      const copyInstance = typeof body.instanceName === "string" ? body.instanceName : "";
      const copyBundle = copyInstance ? served.get(copyInstance) : undefined;
      if (!copyBundle) {
        sendJson(res, 409, { ok: false, error: { code: "instance_not_served" } });
        return;
      }
      const files = readFilesToCopy(body.files);
      sendJson(res, 202, { ok: true, accepted: files.length });
      if (files.length === 0) return;
      void withOperatorConnection(
        copyBundle.config,
        async (conn) => {
          const copier = buildArtifactCopier(artifactCopyEnvOf(copyBundle), copyBundle.writer, conn);
          if (copier === null) return;
          copier.enqueue(files);
          await copier.idle();
        },
        noteHandshakeFor(copyInstance),
      ).catch((err) =>
        console.error(`bridge /transcript-files/copy failed [${classifyGatewayError(err)}]:`, errForLog(err)),
      );
      return;
    }

    if (req.url === "/compaction-history") {
      // LAZY read (Inc 3): same body shape as /reset, hence the shared parser.
      // Never on the turn path — called on demand by the Convex /api/v1 route
      // (MCP debug). READ-ONLY, so it must NOT go through registry.acquire():
      // acquire re-keys (closes) an existing session whose key/instance differs
      // (the per-turn-routing epoch path) — a diagnostic read arriving MID-STREAM
      // would kill the in-flight turn (codex P2). Instead derive the session key
      // directly (the same derivation acquire uses) and read it over a SHORT
      // dedicated operator connection — zero interaction with live sessions.
      const hist = parseResetBody(raw);
      if (hist === null) {
        sendJson(res, 400, { ok: false, error: "invalid body" });
        return;
      }
      const histInstance = hist.instanceName;
      const histBundle = histInstance ? served.get(histInstance) : undefined;
      if (!histInstance || !histBundle) {
        sendJson(res, 409, {
          ok: false,
          error: { code: "instance_not_served" },
        });
        return;
      }
      try {
        const sessionKey = buildSessionKey(
          hist.openclawChatId ?? hist.chatId,
          hist.agentId,
          hist.canonical,
        );
        const history = await withOperatorConnection(
          histBundle.config,
          (conn) => fetchCompactionHistory(conn, sessionKey),
          noteHandshakeFor(histInstance),
        );
        sendJson(res, 200, { ok: true, ...history });
      } catch (err) {
        if (err instanceof CompactionHistoryRetiredError) {
          // Not a failure to retry: this gateway generation has no such history.
          sendJson(res, 410, { ok: false, error: { code: "compaction_history_retired" } });
          return;
        }
        const code = classifyGatewayError(err);
        console.error(
          `bridge /compaction-history failed [${code}]:`,
          errForLog(err),
        );
        sendJson(res, 502, { ok: false, error: { code } });
      }
      return;
    }

    if (req.url === "/lossless") {
      // SANCTIONED lossless-claw doctor dispatch (the watcher agent's bounded
      // self-repair channel, 2026-07-20). The /lossless family is RUNTIME
      // slash-command only (no CLI — verified on 2026.7.1), and the gateway's
      // command layer DOES process commands arriving via chat.send (verified
      // live) — so this route sends ONE ALLOWLISTED command on a dedicated
      // maintenance session over a short operator connection, then polls the
      // session transcript for the command's reply. STRICT server-side
      // allowlist: the three read/safe-repair commands only (the doctor takes
      // its own backup before a repair and never touches needs-review lanes);
      // arbitrary command dispatch is deliberately impossible here.
      let lcmBody: {
        instanceName?: unknown;
        action?: unknown;
        agentId?: unknown;
      } = {};
      try {
        const parsed: unknown = JSON.parse(raw || "{}");
        // `null`/arrays are valid JSON but not a body (codex P2).
        if (
          typeof parsed !== "object" ||
          parsed === null ||
          Array.isArray(parsed)
        ) {
          sendJson(res, 400, { ok: false, error: "invalid body" });
          return;
        }
        lcmBody = parsed as typeof lcmBody;
      } catch {
        sendJson(res, 400, { ok: false, error: "invalid body" });
        return;
      }
      const LCM_COMMANDS: Record<string, string> = {
        status: "/lossless status",
        doctor: "/lossless doctor",
        repair_rollover_splits:
          "/lossless doctor apply rollover-splits confirm",
      };
      const lcmInstance =
        typeof lcmBody.instanceName === "string" ? lcmBody.instanceName : null;
      const lcmAction =
        typeof lcmBody.action === "string" ? lcmBody.action : null;
      // Own-property check: a bare index would resolve inherited names like
      // "constructor" to prototype members and slip past the allowlist (codex).
      const lcmCommand =
        lcmAction !== null &&
        Object.prototype.hasOwnProperty.call(LCM_COMMANDS, lcmAction)
          ? LCM_COMMANDS[lcmAction]
          : undefined;
      const lcmBundle = lcmInstance ? served.get(lcmInstance) : undefined;
      if (!lcmInstance || !lcmBundle) {
        sendJson(res, 409, {
          ok: false,
          error: { code: "instance_not_served" },
        });
        return;
      }
      if (lcmCommand === undefined) {
        sendJson(res, 400, {
          ok: false,
          error:
            "action must be one of: status | doctor | repair_rollover_splits",
        });
        return;
      }
      if (lcmBundle.config.kind === "hermes") {
        sendJson(res, 409, {
          ok: false,
          error: { code: "openclaw_only" },
        });
        return;
      }
      // Sanitized like every other session-key segment (safeSessionPart —
      // codex P2: a raw "team/foo" would target a malformed key).
      const lcmAgent = safeSessionPart(
        typeof lcmBody.agentId === "string" && lcmBody.agentId
          ? lcmBody.agentId
          : "meta",
      );
      // Dedicated maintenance session, UNIQUE PER INVOCATION (never an Atrium
      // chat's session): each command gets a fresh transcript holding exactly
      // one exchange, so concurrent calls can never read each other's reply
      // and no serialization is needed (codex P1). The gateway's idle-session
      // reaping collects these (a handful per day at the heartbeat cadence).
      const lcmSessionKey = `agent:${lcmAgent}:lossless:doctor-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
      try {
        const result = await withOperatorConnection(
          lcmBundle.config,
          async (conn) => {
            // EXPLICIT budget so the whole route's worst case stays WELL
            // under the Convex caller's 150s timeout (codex P1): handshake
            // ≤30s + initial get ≤8s + send ≤15s + 6 polls ×(1.5s+8s) ≈110s.
            const countEntries = async (): Promise<number> => {
              try {
                const rawT = await conn.request(
                  "sessions.get",
                  sessionsGetParams(lcmSessionKey),
                  8_000,
                );
                const payload =
                  rawT && typeof rawT === "object" && "payload" in rawT
                    ? (rawT as { payload: unknown }).payload
                    : rawT;
                return transcriptEntryCount(payload);
              } catch {
                return 0; // fresh session — no transcript yet
              }
            };
            const before = await countEntries();
            await issueChatSend(
              conn,
              lcmSendParams(lcmSessionKey, lcmCommand, Date.now()),
              15_000,
              // A lossless-claw command session, not the conversation's.
              NO_CONVERSATION_CHOICE,
            );
            // The command layer answers synchronously gateway-side; poll the
            // transcript until the reply lands (bounded ~12s).
            for (let i = 0; i < 6; i++) {
              await new Promise((r) => setTimeout(r, 1_500));
              const rawT = await conn.request(
                "sessions.get",
                sessionsGetParams(lcmSessionKey),
                8_000,
              );
              const payload =
                rawT && typeof rawT === "object" && "payload" in rawT
                  ? (rawT as { payload: unknown }).payload
                  : rawT;
              if (transcriptEntryCount(payload) > before) {
                const reply = extractLatestAssistantReply(payload);
                if (reply) return reply;
              }
            }
            return null;
          },
          noteHandshakeFor(lcmInstance),
        );
        if (result === null) {
          sendJson(res, 504, { ok: false, error: { code: "reply_timeout" } });
          return;
        }
        // METADATA-ONLY out (codex P1): the raw reply can carry lane/session
        // excerpts (conversation-derived text) and the consuming API/MCP keys
        // hold selfheal without chat-content read — project to counters+flags.
        sendJson(res, 200, {
          ok: true,
          action: lcmAction,
          summary: summarizeLosslessReply(result),
        });
      } catch (err) {
        const code = classifyGatewayError(err);
        console.error(
          `bridge /lossless failed [${code}]:`,
          errForLog(err),
        );
        sendJson(res, 502, { ok: false, error: { code } });
      }
      return;
    }

    if (req.url === "/cron-list") {
      // LAZY read (Settings ▸ Personal ▸ Scheduled): the instance's cron jobs,
      // provider-neutral summaries. READ-ONLY — dedicated short operator
      // connection (OpenClaw) / the persistent ws client (Hermes); never the
      // per-chat session registry, never the turn path. Agent-level FILTERING
      // is Convex's job (it owns the instance-default knowledge).
      let cronBody: { instanceName?: unknown } = {};
      try {
        cronBody = JSON.parse(raw || "{}") as { instanceName?: unknown };
      } catch {
        sendJson(res, 400, { ok: false, error: "invalid body" });
        return;
      }
      const cronInstance =
        typeof cronBody.instanceName === "string"
          ? cronBody.instanceName
          : null;
      const cronBundle = cronInstance ? served.get(cronInstance) : undefined;
      if (!cronInstance || !cronBundle) {
        sendJson(res, 409, {
          ok: false,
          error: { code: "instance_not_served" },
        });
        return;
      }
      try {
        const jobs =
          cronBundle.config.kind === "hermes"
            ? await performHermesCronList(cronBundle.config, hermesTurns)
            : await withOperatorConnection(
                cronBundle.config,
                (conn) => fetchCronJobs(conn),
                noteHandshakeFor(cronInstance),
              );
        sendJson(res, 200, { ok: true, jobs });
      } catch (err) {
        const code = classifyGatewayError(err);
        console.error(
          `bridge /cron-list failed [${code}]:`,
          errForLog(err),
        );
        sendJson(res, 502, { ok: false, error: { code } });
      }
      return;
    }

    if (req.url === "/tasks-probe") {
      // Verify background-task engagements against the gateway's task
      // registry (`tasks.get`). READ-ONLY, short operator connection; a
      // gateway without the RPC (older version) fails soft — the caller
      // falls back to its local expiry.
      let probeBody: Record<string, unknown> = {};
      try {
        probeBody = JSON.parse(raw || "{}") as Record<string, unknown>;
      } catch {
        sendJson(res, 400, { ok: false, error: "invalid body" });
        return;
      }
      const pInstance =
        typeof probeBody.instanceName === "string"
          ? probeBody.instanceName
          : null;
      const pBundle = pInstance ? served.get(pInstance) : undefined;
      const pIds = Array.isArray(probeBody.taskIds)
        ? probeBody.taskIds
            .filter((t): t is string => typeof t === "string" && t !== "")
            // Matches the Convex sender's cap (pendingTaskEngagements take(20))
            // — a smaller cap here would starve tasks beyond it forever.
            .slice(0, 20)
        : [];
      if (!pInstance || !pBundle) {
        sendJson(res, 409, {
          ok: false,
          error: { code: "instance_not_served" },
        });
        return;
      }
      // DISCOVERY: list the registry's live tasks whose requesterSessionKey
      // is one of this chat's LIVE sessions — the only way to see a chain
      // link's next task (the gateway emits no tool frames on delivery runs,
      // so its ack never reaches the bridge). Registry truth, zero guessing:
      // no live session (e.g. bridge restarted) → honest empty answer.
      const discoverForChat =
        typeof probeBody.discoverForChat === "string" &&
        probeBody.discoverForChat !== ""
          ? probeBody.discoverForChat
          : null;
      const discoverKeys =
        discoverForChat !== null
          ? registry.sessionKeysForChat(discoverForChat)
          : [];
      if (
        pBundle.config.kind === "hermes" ||
        (pIds.length === 0 && discoverKeys.length === 0)
      ) {
        // No Hermes task registry — honest empty answer (caller keeps its cap).
        sendJson(res, 200, { ok: true, tasks: [], discovered: [] });
        return;
      }
      try {
        const { tasks, discovered, discoveryMeta } =
          await withOperatorConnection(
            pBundle.config,
            (conn) => probeOpenClawTasks(conn, pIds, discoverKeys),
            noteHandshakeFor(pInstance),
          );
        sendJson(res, 200, { ok: true, tasks, discovered, discoveryMeta });
      } catch (err) {
        const code = classifyGatewayError(err);
        console.error(
          `bridge /tasks-probe failed [${code}]:`,
          errForLog(err),
        );
        sendJson(res, 502, { ok: false, error: { code } });
      }
      return;
    }

    if (req.url === "/cron-manage") {
      // Scheduled-job MANAGEMENT (get/runs/update/remove/run). The caller is
      // Convex (shared-secret auth like every endpoint here); the OWNERSHIP
      // decision is Convex's (it probes op:"get" first and checks the job's
      // agent against the user's effective agents). The client patch is a
      // CLOSED field set (parseCronManagePatch) — never a raw gateway patch,
      // which could re-attribute the job via agentId/sessionKey.
      let manageBody: Record<string, unknown> = {};
      try {
        manageBody = JSON.parse(raw || "{}") as Record<string, unknown>;
      } catch {
        sendJson(res, 400, { ok: false, error: "invalid body" });
        return;
      }
      const mInstance =
        typeof manageBody.instanceName === "string"
          ? manageBody.instanceName
          : null;
      const mBundle = mInstance ? served.get(mInstance) : undefined;
      const mOp = typeof manageBody.op === "string" ? manageBody.op : null;
      const mJobId =
        typeof manageBody.jobId === "string" && manageBody.jobId !== ""
          ? manageBody.jobId
          : null;
      if (!mInstance || !mBundle) {
        sendJson(res, 409, {
          ok: false,
          error: { code: "instance_not_served" },
        });
        return;
      }
      if (!mOp || !mJobId) {
        sendJson(res, 400, { ok: false, error: { code: "invalid_request" } });
        return;
      }
      let mPatch: CronManagePatch | undefined;
      if (mOp === "update") {
        const parsed = parseCronManagePatch(manageBody.patch);
        if (parsed === null) {
          sendJson(res, 400, { ok: false, error: { code: "invalid_patch" } });
          return;
        }
        mPatch = parsed;
      }
      try {
        if (mBundle.config.kind === "hermes") {
          const r = await performHermesCronManage(mBundle.config, hermesTurns, {
            op: mOp,
            jobId: mJobId,
            ...(mPatch !== undefined ? { patch: mPatch } : {}),
          });
          if (r.ok) sendJson(res, 200, { ok: true });
          else if (r.code === "unsupported")
            sendJson(res, 501, { ok: false, error: { code: "unsupported" } });
          else sendJson(res, 502, { ok: false, error: { code: r.code } });
          return;
        }
        const result = await withOperatorConnection(
          mBundle.config,
          (conn) =>
            performOpenClawCronManage(conn, {
              op: mOp,
              jobId: mJobId,
              ...(mPatch !== undefined ? { patch: mPatch } : {}),
              ...(typeof manageBody.limit === "number"
                ? { limit: manageBody.limit }
                : {}),
            }),
          noteHandshakeFor(mInstance),
        );
        if (result.ok) sendJson(res, 200, result);
        else if (result.code === "not_found")
          sendJson(res, 404, { ok: false, error: { code: "not_found" } });
        else if (
          result.code === "unsupported" ||
          result.code === "invalid_patch"
        )
          sendJson(res, 400, { ok: false, error: { code: result.code } });
        else sendJson(res, 502, { ok: false, error: { code: result.code } });
      } catch (err) {
        const code = classifyGatewayError(err);
        console.error(
          `bridge /cron-manage failed [${code}]:`,
          errForLog(err),
        );
        sendJson(res, 502, { ok: false, error: { code } });
      }
      return;
    }

    if (req.url === "/resume") {
      // TRANSCRIPT PROJECTION `on` (phase 3, CU-22): a restarted bridge lost the turn,
      // not the run. Convex asks, before closing a bubble left streaming by the previous
      // bridge life, whether the gateway still runs it: if so the turn is picked up on
      // that bubble (the Control UI adopts `inFlightRun` on reconnect,
      // ui/src/pages/chat/chat-history-stream.ts at v2026.9.8); if not, Convex closes it
      // as before. Same body shape and routing as /compact, plus the bubble and its run.
      const resume = parseResetBody(raw);
      let bubble: { messageId: string; runId: string } | null = null;
      try {
        bubble = parseLiveBubble((JSON.parse(raw) as { liveBubble?: unknown }).liveBubble);
      } catch {
        bubble = null;
      }
      if (resume === null || bubble === null) {
        sendJson(res, 400, { ok: false, error: "invalid body" });
        return;
      }
      const resumeInstance = resume.instanceName;
      if (!resumeInstance || !served.has(resumeInstance)) {
        sendJson(res, 409, { ok: false, error: { code: "instance_not_served" } });
        return;
      }
      let requestedSessionKey: string | null = null;
      let resumeCursor: TranscriptCursor | null = null;
      try {
        const parsed = JSON.parse(raw) as { sessionKey?: unknown; resumeCursor?: unknown };
        const k = parsed.sessionKey;
        requestedSessionKey = typeof k === "string" && k.length > 0 ? k : null;
        resumeCursor = parseTranscriptCursor(parsed.resumeCursor);
      } catch {
        requestedSessionKey = null;
      }
      // The bubble's session is IMMUTABLE (Codex pass 8): the key it ran under — stamped by
      // the owning bridge when it opened, sent back by Convex — names it, whatever segment a
      // per-turn routed conversation uses NOW (agent A → B moves it). Taken only when it is a
      // key of THIS agent and person (the routing Convex authorized for the bubble's own
      // agent); any other key is not the bubble's to resume here.
      const bubbleSegment =
        requestedSessionKey === null
          ? null
          : sessionSegmentOf(requestedSessionKey, resume.agentId, resume.canonical);
      const routing = toRouting(
        bubbleSegment === null ? resume : { ...resume, openclawChatId: bubbleSegment },
        resumeInstance,
      );
      const want = {
        sessionKey: buildSessionKey(
          routing.openclawChatId ?? routing.chatId,
          routing.agentId,
          routing.canonical,
        ),
        instanceName: resumeInstance,
        requestedSessionKey,
      };
      // Nothing asked of the gateway (0.102.1): Convex leaves the bubble as it is, and the
      // next reconciliation cycle looks again. `busy` (a send or another session holds the
      // chat right now) is told apart from `stale` (the request no longer matches).
      const refuse = (reason: "stale" | "busy" | "followed", why: string): void => {
        console.log(`[resume] chat=${resume.chatId} not resumed: ${reason} (${why})`);
        sendJson(res, 200, resumeAnswerBody(reason));
      };
      // Decided BEFORE anything is acquired: the request is automatic and may be late —
      // prepared for run A, delivered after A ended and B started on another agent or
      // instance, possibly one whose projection is off. Acquiring first would re-key
      // the chat's socket and close B's live turn (codex pass 4).
      const pre = resumePreflight(liveSessionView(registry.peekByChat(resume.chatId)), want, bubble);
      if (pre === "foreign") {
        const writer = served.get(resumeInstance)?.writer;
        const config = served.get(resumeInstance)?.config;
        const outcome =
          writer === undefined || config === undefined
            ? "unknown"
            : await readBubbleSessionApart({
                config,
                writer,
                chatId: resume.chatId,
                instanceName: resumeInstance,
                sessionKey: want.sessionKey,
                gatewayName: gatewayNameFor(routing),
                runId: bubble.runId,
                cursor: resumeCursor,
              });
        console.log(`[resume] chat=${resume.chatId} the chat's socket serves another session: read apart -> ${outcome}`);
        sendJson(res, 200, resumeAnswerBody(outcome));
        return;
      }
      if (pre !== "proceed") {
        if (pre === "resumed") sendJson(res, 200, resumeAnswerBody("resumed"));
        else {
          if (pre === "followed") followWithRead(registry.peekByChat(resume.chatId));
          refuse(pre, "the chat's live socket answered");
        }
        return;
      }
      // Serialized with the chat's sends (ChatTransitionGate): never decided while one
      // is being prepared, and none starts until this one has decided.
      const leaveResume = chatTransitions.tryBeginResume(resume.chatId);
      if (leaveResume === null) {
        refuse("busy", "a send to the chat is being prepared");
        return;
      }
      try {
        let session: BridgeSession;
        try {
          session = await registry.acquire(routing, { displace: false });
        } catch (err) {
          if (err instanceof SessionDisplaceRefusedError) {
            refuse("busy", "another session holds the chat's socket");
            return;
          }
          throw err;
        }
        if (
          gatewayAtLeast(session.connection.gatewayVersion, TRANSCRIPT_PROJECTION_SINCE) !== true
        ) {
          // A gateway without the transcript facts: nothing proves the run over — Convex
          // reads a refusal without reason as `unknown` (Codex pass 10).
          sendJson(res, 200, { ok: true, resumed: false });
          return;
        }
        // Re-validated after the acquire's network await: the socket is still the
        // chat's, on the bubble's session, and carries no other work.
        const after = resumePreflight(liveSessionView(registry.peekByChat(resume.chatId)), want, bubble);
        if (registry.peekByChat(resume.chatId) !== session) {
          refuse("busy", "the chat's socket changed while it was opened");
          return;
        }
        if (after === "stale" || after === "busy" || after === "followed" || after === "foreign") {
          if (after === "followed") followWithRead(session);
          // `foreign` once opened: the socket moved while it opened — asked next cycle.
          refuse(after === "foreign" ? "busy" : after, "the chat's socket answered once opened");
          return;
        }
        if (after === "resumed") {
          sendJson(res, 200, resumeAnswerBody("resumed"));
          return;
        }
        const outcome = await admitResume(
          session,
          resume.chatId,
          bubble,
          () => registry.peekByChat(resume.chatId) === session && !session.connection.isClosed,
          RESUME_SETTLE_READ_BUDGET_MS,
          resumeCursor,
        );
        console.log(
          `[resume] chat=${resume.chatId} ${
            outcome === "resumed"
              ? "resumed: the gateway still runs the bubble's run"
              : outcome === "not_running"
                ? "not resumed: the gateway no longer runs it (transcript read)"
                : "not resumed: the gateway's state could not be read (or the socket moved on)"
          }`,
        );
        sendJson(res, 200, resumeAnswerBody(outcome));
      } catch (err) {
        const code = classifyGatewayError(err);
        console.error(`bridge /resume failed [${code}]:`, errForLog(err));
        sendJson(res, 502, { ok: false, error: { code } });
      } finally {
        leaveResume();
      }
      return;
    }

    if (req.url === "/compact") {
      // EXACT same body shape + session routing as /reset (chatId + per-turn
      // routing -> registry session key), hence the shared parser.
      const compact = parseResetBody(raw);
      if (compact === null) {
        sendJson(res, 400, { ok: false, error: "invalid body" });
        return;
      }
      const compactInstance = compact.instanceName;
      if (!compactInstance || !served.has(compactInstance)) {
        sendJson(res, 409, {
          ok: false,
          error: { code: "instance_not_served" },
        });
        return;
      }
      try {
        const session = await registry.acquire(
          toRouting(compact, compactInstance),
        );
        const outcome = await performCompact(
          session,
          served.get(compactInstance)?.config,
        );
        // A REFUSAL is not a server error (nothing broke) but it is not a success
        // either: 200 with the fact, and the caller decides what to tell the user.
        sendJson(res, 200, {
          ok: true,
          compacted: outcome.compacted,
          ...(outcome.reasonClass !== null
            ? { reasonClass: outcome.reasonClass }
            : {}),
        });
      } catch (err) {
        const code = classifyGatewayError(err);
        console.error(
          `bridge /compact failed [${code}]:`,
          errForLog(err),
        );
        sendJson(res, 502, { ok: false, error: { code } });
      }
      return;
    }

    // Phase 2c: the user's "Interagir" message -> a chat.send addressed to the CHILD
    // session key (verified live: the gateway routes it + the reply streams back on
    // the child lane). Convex's sendToSubAgent already re-derived + IDOR-checked the
    // target (child MUST belong to the owned chat); here we acquire the parent's
    // operator connection (which can address any sessionKey), ARM the observer to
    // capture the reply, then dispatch. The reply is recorded async by the observer.
    if (req.url === "/subagent-send") {
      let body: {
        instanceName?: string;
        agentId?: string;
        canonical?: string;
        // The NAME the owner is presented under, when the instance asks for one
        // other than the routing key. Read by `parseBodyRouting` below, with every
        // other routing field, so this door cannot drift from /send's.
        gatewayUser?: string;
        chatId?: string;
        openclawChatId?: string | null;
        childSessionKey?: string;
        interactionId?: string;
        message?: string;
        // INLINE base64 attachments ({type,mimeType,fileName,content}) — same shape as
        // the main /send path. The child is WARM/resumed (context server-side), so the
        // frame is just {message + attachment}: NO rehydration, only the base64 guard.
        attachments?: unknown;
      };
      try {
        body = JSON.parse(raw) as typeof body;
      } catch {
        sendJson(res, 400, { ok: false, error: "invalid json" });
        return;
      }
      const saInstance = body.instanceName;
      if (!saInstance || !served.has(saInstance)) {
        sendJson(res, 409, {
          ok: false,
          error: { code: "instance_not_served" },
        });
        return;
      }
      if (!body.childSessionKey || !body.interactionId || !body.message) {
        sendJson(res, 400, {
          ok: false,
          error: "childSessionKey + interactionId + message required",
        });
        return;
      }
      // Routing through the SHARED parse rather than a literal rebuilt here: this
      // door opens the OWNER's socket exactly as /send does, and a field this site
      // forgot to name would be dropped in silence — how `mentions` was lost for
      // every turn, and how the gateway name would have been lost for every
      // interaction. A body missing agentId/canonical is now refused instead of
      // connecting under empty segments (a session key naming "unknown").
      const saRouting = parseBodyRouting(body as Record<string, unknown>);
      if (saRouting === null) {
        sendJson(res, 400, {
          ok: false,
          error: "agentId + canonical required",
        });
        return;
      }
      let armed: { session: BridgeSession; childKey: string; interactionId: string } | null =
        null;
      try {
        const session = await registry.acquire(
          toRouting(
            {
              ...saRouting,
              chatId: body.chatId ?? "",
              openclawChatId: body.openclawChatId ?? null,
            },
            saInstance,
          ),
        );
        // This session may be BRAND NEW (the original was reaped after 15 min of
        // idleness), and then it knows no mount: a reply naming a file under a
        // custom one showed the reader an absolute server path instead of the
        // filename. This lane deliberately attaches nothing — that is a stated
        // limit — but the path must still be stripped.
        session.noteOutboundMount(
          served.get(saInstance)?.config.mediaOutboundAgentMount ?? null,
        );
        const saAtts = body.attachments;
        if (Array.isArray(saAtts) && saAtts.length > 0) {
          // Frame guard (mirror the main /send path): the attachment rides THIS
          // chat.send as inline base64 — reject an oversized frame BEFORE sending so
          // it never closes the gateway socket. Size by the SUM of base64 only.
          const base64Bytes = (saAtts as Array<{ content?: unknown }>).reduce(
            (sum, a) =>
              sum + (typeof a?.content === "string" ? a.content.length : 0),
            0,
          );
          const conn = session.connection;
          if (
            (conn.maxPayload !== null &&
              !base64FitsFrame(base64Bytes, conn.maxPayload)) ||
            // …and the gateway's own per-attachment ceiling, like the main path.
            firstOversizedAttachment(saAtts, conn.attachmentCeilings) !== null
          ) {
            sendJson(res, 502, {
              ok: false,
              error: { code: "attachment_too_large" },
            });
            return;
          }
        }
        // The text and the files together are measured by issueChatSend, exactly,
        // against this socket's limit: over it, `message_too_large` below.
        const saParams = subAgentSendParams(
          body.childSessionKey,
          body.message,
          body.interactionId,
          saAtts,
        );
        // Arm RIGHT BEFORE the send — after every check that can refuse it here — so a
        // re-woken child's terminal is recognized as this interaction's reply (the child
        // is usually already reaped after its spawn). Armed earlier, a refused send left
        // the observation `running` until its TTL (codex pass 11).
        session.armSubAgentInteraction(body.childSessionKey, body.interactionId);
        armed = { session, childKey: body.childSessionKey, interactionId: body.interactionId };
        // A sub-agent's CHILD session: the conversation's knowledge choice governs the
        // conversation's own sessions, not a child the agent spawned.
        await issueChatSend(session.connection, saParams, 20_000, NO_CONVERSATION_CHOICE);
        sendJson(res, 200, { ok: true });
      } catch (err) {
        // CERTAINLY never reached the child — withheld before the request (its size,
        // measured by issueChatSend) or refused by the gateway: the arming goes. An
        // UNANSWERED send may have started the run: it stays armed (TTL-bounded).
        if (armed !== null && (wasWithheldBeforeSend(err) || err instanceof GatewayAnsweredError)) {
          armed.session.disarmSubAgentInteraction(armed.childKey, armed.interactionId);
        }
        const code = classifyGatewayError(err);
        console.error(
          `bridge /subagent-send failed [${code}]:`,
          errForLog(err),
        );
        sendJson(res, 502, { ok: false, error: { code } });
      }
      return;
    }

    if (req.url === "/tts") {
      // Gateway TTS passthrough (OpenClaw tts.* RPC surface). Guarded like
      // /agent-files: only an instance THIS bridge serves, operator connection
      // per call. Body: {instanceName, method: "status"|"providers"|"convert",
      // text?} — convert returns whatever the gateway returns (shape probed
      // live; the Convex action normalizes).
      let parsedTts: {
        instanceName?: unknown;
        method?: unknown;
        text?: unknown;
      } = {};
      try {
        parsedTts = JSON.parse(raw) as typeof parsedTts;
      } catch {
        parsedTts = {};
      }
      const ttsInstance =
        typeof parsedTts.instanceName === "string"
          ? parsedTts.instanceName
          : "";
      const method =
        typeof parsedTts.method === "string" ? parsedTts.method : "";
      const ttsText = typeof parsedTts.text === "string" ? parsedTts.text : "";
      if (
        !ttsInstance ||
        !["status", "providers", "convert"].includes(method) ||
        (method === "convert" &&
          (ttsText.length === 0 || ttsText.length > 20_000))
      ) {
        sendJson(res, 400, { ok: false, error: "invalid body" });
        return;
      }
      const ttsBundle = served.get(ttsInstance);
      if (!ttsBundle) {
        sendJson(res, 409, {
          ok: false,
          error: { code: "instance_not_served" },
        });
        return;
      }
      if (ttsBundle.config.kind !== "openclaw") {
        // Hermes has no direct synthesize-and-return RPC (its voice.tts plays
        // on the gateway host) — state it instead of failing opaquely.
        sendJson(res, 400, {
          ok: false,
          error: { code: "provider_unsupported" },
        });
        return;
      }
      try {
        const result = await withOperatorConnection(
          ttsBundle.config,
          (conn) =>
            conn.request(
              `tts.${method}`,
              ttsParams(method, ttsText),
              method === "convert" ? 60_000 : 10_000,
            ),
          noteHandshakeFor(ttsInstance),
        );
        if (method !== "convert") {
          sendJson(res, 200, { ok: true, payload: result.payload ?? null });
          return;
        }
        // convert returns {audioPath} ON THE GATEWAY HOST (probed live) — pull
        // the bytes through the same gateway-http media channel the outbound
        // pipeline uses (probe → path-scoped ticket → stream), then answer
        // with base64 audio (TTS clips are small; no storage round-trip).
        const audioPath = (result.payload as { audioPath?: string } | undefined)
          ?.audioPath;
        if (!audioPath) {
          sendJson(res, 502, { ok: false, error: { code: "NO_AUDIO_PATH" } });
          return;
        }
        const fetcher = buildMediaFetcher(
          ttsBundle.config,
          "gateway-http",
          16 * 1024 * 1024,
        );
        const opened = fetcher ? await fetcher.open(audioPath) : null;
        if (!opened || !opened.ok) {
          sendJson(res, 502, {
            ok: false,
            error: { code: "AUDIO_FETCH_FAILED" },
          });
          return;
        }
        const chunks: Buffer[] = [];
        for await (const chunk of opened.stream) {
          chunks.push(chunk as Buffer);
        }
        sendJson(res, 200, {
          ok: true,
          payload: {
            mime: opened.mimeType || "audio/mpeg",
            provider:
              (result.payload as { provider?: string }).provider ?? null,
            audioBase64: Buffer.concat(chunks).toString("base64"),
          },
        });
      } catch (err) {
        const code = classifyGatewayError(err);
        console.error(
          `bridge /tts ${method} failed [${code}]:`,
          errForLog(err),
        );
        sendJson(res, 502, { ok: false, error: { code } });
      }
      return;
    }

    if (req.url === "/talk-session") {
      // Realtime voice: mint an EPHEMERAL browser session on the gateway
      // (talk.client.create -> {clientSecret, offerUrl, model, voice,
      // expiresAt} — shape probed LIVE on 2026.7.1). The gateway holds the
      // provider key and mints the short-lived clientSecret; the bridge
      // relays the payload VERBATIM to Convex and NEVER logs it (it is a
      // provider credential, ephemeral but a credential). Convex owns the
      // user/chat authorization + the admin talk.enabled gate.
      let talkBody: {
        instanceName?: unknown;
        transport?: unknown;
        voice?: unknown;
        vadThreshold?: unknown;
        // The SESSION-KEY ingredients, re-derived by Convex from OWNED state (same
        // three fields `/talk-toolcall` already takes, same reason): the gateway
        // reads the owning agent OFF the key, and without one falls back to
        // `config.talk.agentId` — refusing only when several agents exist with no
        // such fallback. All optional — an older Convex deploy, or a single-agent
        // gateway, keeps the previous unscoped behaviour.
        chatId?: unknown;
        openclawChatId?: unknown;
        canonical?: unknown;
        agentId?: unknown;
        // What the gateway calls this person (instances.identitySource), the SAME
        // value `/send` routes with — the conversation's socket presents it.
        gatewayUser?: unknown;
        // The conversation's inline-widget wish (Convex conversationWantsWidgets).
        inlineWidgets?: unknown;
      } = {};
      try {
        talkBody = JSON.parse(raw || "{}") as typeof talkBody;
      } catch {
        sendJson(res, 400, { ok: false, error: "invalid body" });
        return;
      }
      const talkInstance =
        typeof talkBody.instanceName === "string"
          ? talkBody.instanceName
          : null;
      const talkBundle = talkInstance ? served.get(talkInstance) : undefined;
      if (!talkInstance || !talkBundle) {
        sendJson(res, 409, {
          ok: false,
          error: { code: "instance_not_served" },
        });
        return;
      }
      if (talkBundle.config.kind === "hermes") {
        // No talk surface on Hermes — honest code instead of an opaque RPC error.
        sendJson(res, 400, {
          ok: false,
          error: { code: "provider_unsupported" },
        });
        return;
      }
      // Only transports the gateway advertises; webrtc is the live-verified
      // default (the mint response shape was probed on it).
      const talkTransport =
        typeof talkBody.transport === "string" &&
        ["webrtc", "provider-websocket", "gateway-relay"].includes(
          talkBody.transport,
        )
          ? talkBody.transport
          : "webrtc";
      // Optional per-session VOICE (the composer's picker): forwarded verbatim
      // — the gateway normalizes against ITS voice allowlist (unknown values
      // fall back to the configured default, measured 2026.7.1).
      const talkVoice =
        typeof talkBody.voice === "string" && talkBody.voice !== ""
          ? talkBody.voice.slice(0, 60)
          : null;
      // Mic sensitivity (server_vad threshold, 0..1 exclusive) — the gateway
      // normalizes (asUnitInterval) and the provider defaults when absent.
      const talkVad =
        typeof talkBody.vadThreshold === "number" &&
        Number.isFinite(talkBody.vadThreshold) &&
        talkBody.vadThreshold > 0 &&
        talkBody.vadThreshold < 1
          ? talkBody.vadThreshold
          : null;
      // SCOPE the session on the chat's agent when Convex named it, with the same
      // construction a TYPED turn uses (buildSessionKey) — which is also how
      // `talk.client.toolCall` addresses its consult. Convex decides WHICH
      // conversation; when it names one, the voice session lands in the thread's
      // own gateway session. A blank is normalized to
      // ABSENT here so the owner decision sees the same values the typed-turn path
      // sees (never an empty segment). See `talkSessionOwner` for what the gateway
      // does without a key — it is NOT always a refusal.
      const talkStr = (v: unknown): string | null =>
        typeof v === "string" && v.trim() !== "" ? v.trim() : null;
      // RAW presence, taken BEFORE normalization: `{chatId: 123}`, `{chatId: ""}`
      // and `{chatId: null}` all normalize to null, and treating them as "the caller
      // named nothing" would send the create out unowned on the strength of a
      // malformed body. PRESENCE of the key, not its value — an explicit `null` is
      // a field the caller wrote.
      const talkNamedAnOwner = (
        ["chatId", "openclawChatId", "canonical", "agentId"] as const
      ).some((k) => Object.hasOwn(talkBody, k));
      const talkOwner = talkSessionOwner(
        {
          chatId: talkStr(talkBody.chatId),
          openclawChatId: talkStr(talkBody.openclawChatId),
          // `null` reads as ABSENT (Convex omits the field rather than sending null
          // when a chat has no conversation). Anything else that survives to here
          // and normalizes away — a number, a blank string — is a conversation the
          // caller meant and we cannot use.
          openclawChatIdInvalid:
            talkBody.openclawChatId !== undefined &&
            talkBody.openclawChatId !== null &&
            talkStr(talkBody.openclawChatId) === null,
          canonical: talkStr(talkBody.canonical),
          agentId: talkStr(talkBody.agentId),
        },
        talkNamedAnOwner,
      );
      if (talkOwner.kind === "incomplete") {
        // A PARTIALLY named owner is a bug in the caller, not a gateway matter:
        // minting a key from what is left would name a different session. Refuse
        // under Atrium's own code — the gateway never sees this request.
        console.error(
          `bridge /talk-session refused [talk_owner_incomplete]: missing ${talkOwner.missing.join(", ")}`,
        );
        sendJson(res, 400, {
          ok: false,
          error: { code: "talk_owner_incomplete" },
        });
        return;
      }
      if (talkOwner.kind === "unscoped") {
        // A caller that named no owner at all: an older Convex. The create still
        // goes out (a single-agent gateway is fine unscoped), but the skew is
        // NAMED here — on a multi-agent gateway this either fails outright or,
        // worse, succeeds as whatever `talk.agentId` points at.
        console.warn(
          "bridge /talk-session: no session owner named — Convex predates the scoped-Talk contract; the gateway will pick the owner",
        );
      }
      const talkSessionKey =
        talkOwner.kind === "scoped" ? talkOwner.sessionKey : null;
      // The provisional reservation held across `talk.client.create` (see below).
      // Released in the `finally` on EVERY exit: a mint that produced a call has
      // already replaced it with the real hold, under the gateway's own id.
      let talkReservation: { session: BridgeSession; id: string } | null = null;
      try {
        // WHICH SOCKET CREATES THE SESSION DECIDES WHO OWNS THE CALL. On OpenClaw
        // >= 2026.9.5 the default realtime model is GPT Live, and a GPT Live browser
        // session is GATEWAY-OWNED: the gateway binds it to the connection that
        // called `talk.client.create`, runs the agent consult itself under THAT
        // connection's identity and scopes, and closes the call when that connection
        // closes (upstream `talk/handlers/client-create.ts:229-250`,
        // `talk/client-gateway-control.ts:612-625`). A short-lived operator socket —
        // what this route used until 2026-09-19 — therefore minted a call that was
        // dead before the browser could send its offer, and would have consulted the
        // agent as the bridge's SYSTEM identity rather than the person speaking.
        //
        // So a SCOPED create goes out on the CONVERSATION's own socket: long-lived,
        // acting as the person who owns the chat (humanConnectIdentity), keyed by the
        // same session key a typed turn uses. `acquire` builds that key from the same
        // ingredients `talkSessionOwner` did; the equality below is a guard against
        // the two derivations drifting apart, not a decision.
        let ownerSession: BridgeSession | null = null;
        let created: { payload?: unknown };
        if (talkOwner.kind === "scoped") {
          ownerSession = await registry.acquire({
            chatId: talkStr(talkBody.chatId)!,
            openclawChatId: talkStr(talkBody.openclawChatId),
            agentId: talkStr(talkBody.agentId)!,
            canonical: talkStr(talkBody.canonical)!,
            ...(talkStr(talkBody.gatewayUser) !== null
              ? { gatewayUser: talkStr(talkBody.gatewayUser)! }
              : {}),
            instanceName: talkInstance,
            // The call lives on THIS socket for its whole duration, and the gateway
            // runs the call's agent consults with this socket's capabilities
            // (upstream resolveTalkAgentConsultAuthority): it must declare what a
            // typed turn would. Without it a mint on a chat with no socket opened
            // one WITHOUT inline-widgets, and every typed turn during the call then
            // ran without show_widget — the deferral below keeps the call alive by
            // keeping the socket (prod 0.91.0, chat mh77m9e7). Same semantics as
            // /send: an idle socket with another wish is re-opened before the mint.
            ...(typeof talkBody.inlineWidgets === "boolean"
              ? { inlineWidgets: talkBody.inlineWidgets }
              : {}),
          });
          if (ownerSession.sessionKey !== talkSessionKey) {
            console.error(
              `bridge /talk-session refused [talk_owner_mismatch]: acquire keyed ${ownerSession.sessionKey}, owner decided ${talkSessionKey}`,
            );
            sendJson(res, 500, {
              ok: false,
              error: { code: "talk_owner_mismatch" },
            });
            return;
          }
          noteHandshakeFor(talkInstance)(ownerSession.connection);
          // RESERVE THE SOCKET BEFORE ASKING FOR THE CALL.
          //
          // The real hold needs the gateway's voiceSessionId, which only exists once
          // the RPC answers — and the RPC takes up to 15 s. A concurrent acquire for
          // another agent landing in that window saw no hold and re-keyed, closing the
          // very socket the gateway was about to bind the call to (codex P1, pass 4).
          // So the reservation is taken FIRST, under a provisional id, and released on
          // every exit that does not produce a call. It is bounded by the same pending
          // window as a minted call, so a bridge that dies mid-mint cannot pin the
          // chat's socket for longer than an unanswered offer would.
          const reservationId = `pending:${randomUUID()}`;
          ownerSession.holdForVoiceCall(reservationId, TALK_PENDING_HOLD_MS);
          talkReservation = { session: ownerSession, id: reservationId };
          // …AND BEFORE THE RESTORE, not after it.
          //
          // THE VOICE LANE HITS THE SAME WALL as a typed turn. The gateway runs its
          // agent consult on THIS session key (`openclaw_agent_consult` →
          // reply-turn-admission.ts:388), so on an archived conversation every
          // question needing the agent came back as "my attempt did not succeed" —
          // spoken aloud, with nothing in the thread to explain it (prod
          // 2026-09-20). Restored on the conversation's own socket, exactly as a
          // typed turn does.
          //
          // The restore is up to two describe+patch round trips, 10 s each. Run
          // BEFORE the reservation it reopened precisely the window the reservation
          // was built to close: a concurrent acquire for another agent landing in
          // it saw no hold, re-keyed, and closed the socket the gateway was about
          // to bind the call to. The reservation is released on every exit that
          // produces no call (the `finally` below), including one where the restore
          // itself throws.
          //
          // The cost is REAL and worth stating, because the next reader will weigh
          // it: the reservation is what makes a re-key of this chat's socket refuse
          // (TalkCallActiveError). It used to span the mint RPC alone, ~15 s. It now
          // also spans the restore — up to two describe+patch round trips at 10 s
          // each — so worst case ~55 s during which a `/send` that switches agent on
          // this conversation is refused, even if no call is ever minted. Still the
          // right trade: the alternative is cutting the socket the gateway is about
          // to bind. TALK_PENDING_HOLD_MS (120 s) bounds it, so the hold cannot
          // expire mid-restore and reopen the race.
          const talkRestored = await ensureSessionRestored(
            ownerSession.connection,
            talkSessionKey!,
            { key: talkSessionKey!, agentId: talkStr(talkBody.agentId)! },
            (params) =>
              patchSession(
                ownerSession!.connection,
                talkBundle.config,
                params,
                10_000,
              ),
          );
          if (
            talkRestored.kind !== "not_archived" &&
            talkRestored.kind !== "absent"
          ) {
            console.log(
              `[archive] talk session was archived — restore ${talkRestored.kind}` +
                ("reason" in talkRestored ? `: ${talkRestored.reason}` : ""),
            );
          }
          created = await ownerSession.connection.request(
            "talk.client.create",
            talkClientCreateParams(
              talkTransport,
              talkVoice,
              talkVad,
              talkSessionKey,
            ),
            15_000,
          );
        } else {
          // A caller that named no owner (an older Convex): the unscoped create keeps
          // its short operator socket. It cannot own a gateway-owned call — that case
          // is refused below by name rather than minted dead.
          created = await withOperatorConnection(
            talkBundle.config,
            (conn) =>
              conn.request(
                "talk.client.create",
                talkClientCreateParams(
                  talkTransport,
                  talkVoice,
                  talkVad,
                  talkSessionKey,
                ),
                15_000,
              ),
            noteHandshakeFor(talkInstance),
          );
        }
        const session = created.payload ?? null;
        if (session === null || typeof session !== "object") {
          sendJson(res, 502, { ok: false, error: { code: "talk_malformed" } });
          return;
        }
        const minted = session as Record<string, unknown>;
        if (isGatewayRelativeOffer(minted.offerUrl)) {
          // GPT Live: the offer goes to the GATEWAY, which the browser cannot reach.
          // Keep the secret here, hand the browser an id, hold the socket for the
          // call's lifetime (the gateway ends the call when the socket ends).
          if (ownerSession === null) {
            console.error(
              "bridge /talk-session refused [talk_owner_required]: the gateway minted a gateway-owned call for an unscoped create",
            );
            sendJson(res, 502, {
              ok: false,
              error: { code: "talk_owner_required" },
            });
            return;
          }
          // The contract requires a non-empty `voiceSessionId` on a WebRTC mint
          // (vendored channels.ts, BrowserRealtimeWebRtcSdpSessionSchema): it is
          // what the hangup closes by. A gateway-owned call with no way to close it
          // is refused rather than minted (codex P2, pass 2).
          if (
            typeof minted.clientSecret !== "string" ||
            minted.clientSecret === "" ||
            typeof minted.voiceSessionId !== "string" ||
            minted.voiceSessionId === ""
          ) {
            sendJson(res, 502, { ok: false, error: { code: "talk_malformed" } });
            return;
          }
          const relay = talkRelay.issue({
            instanceName: talkInstance,
            chatId: ownerSession.chatId,
            sessionKey: ownerSession.sessionKey,
            voiceSessionId: minted.voiceSessionId,
            clientSecret: minted.clientSecret,
            offerPath: minted.offerUrl,
            gatewayHttpBase: talkBundle.config.gatewayHttpBase,
            ...(typeof minted.expiresAt === "number"
              ? { expiresAtMs: minted.expiresAt }
              : {}),
          });
          // Held for the OFFER window only; the call TTL is armed when the offer is spent.
          ownerSession.holdForVoiceCall(minted.voiceSessionId, TALK_PENDING_HOLD_MS);
          // NEVER the secret, NEVER the gateway-relative path (it names nothing a
          // browser can use); the rest of the mint is descriptive and rides along.
          const {
            clientSecret: _secret,
            offerUrl: _path,
            offerHeaders: _headers,
            ...descriptive
          } = minted;
          sendJson(res, 200, {
            ok: true,
            session: {
              ...descriptive,
              offerRelay: { relayId: relay.relayId, expiresAt: relay.expiresAtMs },
            },
            ownerScoped: true,
            relayed: true,
          });
          return;
        }
        // THE DIRECT LANE HOLDS THE SOCKET TOO.
        //
        // Its call is the browser's own — the gateway does not bind it to this socket,
        // so a re-key does not END it. But the chat's agent is still pinned: the
        // consult addresses the agent the call was minted for, and a typed turn that
        // re-keys the socket reaches ANOTHER one while the person is speaking. Convex
        // refuses that on every door, but each of those is a read taken before the
        // POST — a dispatch that passed the check just before the mint landed still
        // went out (codex P1, pass 10). The relayed lane was already covered; this is
        // the same window on the other lane.
        //
        // SIZED TO THE HAZARD, not to the call. This hold closes a race measured in
        // milliseconds — a dispatch that read Convex just before the mint landed —
        // and Convex's own freeze covers the call from there on, which is the right
        // division of labour on a lane whose media the gateway does not hold.
        //
        // Sizing it to the call instead made every failure expensive: a mint whose
        // HTTP response was lost writes no row, so nothing can ever release it, and
        // a hangup whose POST fails leaves it standing — in both cases the chat
        // refused every agent switch for THIRTY MINUTES with no call visible anywhere
        // (codex P2, pass 11). `hangupTalkSession` releases this one on the way out.
        //
        // The hazard is measured by the SEND's own deadline, not by a round number:
        // Convex allows a POST four minutes, and its clock starts before the request
        // leaves, so a dispatch that read "no call" just before this mint can still
        // arrive minutes later. See TALK_DIRECT_HOLD_MS.
        //
        // AN OLD GATEWAY MINTS NO `voiceSessionId` AT ALL. Talk is supported from
        // 2026.7.1, whose WebRTC session schema has no such field — so keying the hold
        // on it left those gateways with no hold whatsoever, which is the one case
        // with no second line of defence (codex P1, pass 12). The provisional
        // reservation already covers the same window under its own id: rather than
        // releasing it, the mint KEEPS it. Nothing can name it to release it early,
        // which is exactly right — there is no session id to hang up by either, so
        // Convex skips the POST and the window is all the hold was ever for.
        if (ownerSession !== null) {
          if (
            typeof minted.voiceSessionId === "string" &&
            minted.voiceSessionId !== ""
          ) {
            ownerSession.holdForVoiceCall(
              minted.voiceSessionId,
              TALK_DIRECT_HOLD_MS,
            );
          } else if (talkReservation !== null) {
            // Kept, not released: it IS the hold now — re-held for the same window a
            // named direct hold gets, since it guards the same arrival.
            ownerSession.holdForVoiceCall(
              talkReservation.id,
              TALK_DIRECT_HOLD_MS,
            );
            talkReservation = null;
          }
        }
        // ACKNOWLEDGE what we did with the owner. A bridge that predates this
        // contract answers the SAME `{ok, session}` shape while silently dropping
        // the ownership fields — the gateway then opens the session under its own
        // `talk.agentId` fallback while Convex records the handle under the agent it
        // asked for, and voice and consult end up on two different agents. Convex
        // refuses a session it cannot prove is scoped; this field is that proof.
        sendJson(res, 200, {
          ok: true,
          session,
          ownerScoped: talkSessionKey !== null,
        });
      } catch (err) {
        // A gateway without a CONFIGURED realtime provider errors here — the
        // classified code is the graceful "not ready" answer (the capability
        // gate is static/version-level by design). Message only: the error
        // never carries the secret, but keep the log minimal regardless.
        const code = classifyGatewayError(err);
        console.error(
          `bridge /talk-session failed [${code}]:`,
          errForLog(err),
        );
        sendJson(res, 502, { ok: false, error: { code } });
      } finally {
        talkReservation?.session.releaseVoiceCall(talkReservation.id);
      }
      return;
    }

    if (req.url === "/talk-offer") {
      // GPT Live lane, step two: the browser's SDP offer, relayed to the gateway's
      // own offer route with the secret `/talk-session` kept. Convex authorized the
      // caller against the `talkSessions` row; here the id is the whole credential —
      // single-use and 60 s, like the gateway's token behind it (talk-relay.ts).
      let offerBody: {
        instanceName?: unknown;
        chatId?: unknown;
        openclawChatId?: unknown;
        canonical?: unknown;
        agentId?: unknown;
        relayId?: unknown;
        sdp?: unknown;
      } = {};
      try {
        // `JSON.parse("null")` SUCCEEDS: the object check is the real guard.
        const parsed: unknown = JSON.parse(raw || "{}");
        if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
          sendJson(res, 400, { ok: false, error: "invalid body" });
          return;
        }
        offerBody = parsed as typeof offerBody;
      } catch {
        sendJson(res, 400, { ok: false, error: "invalid body" });
        return;
      }
      const offerInstance =
        typeof offerBody.instanceName === "string" ? offerBody.instanceName : null;
      // The chat Convex authorized the caller on — the handle is spendable for THAT
      // chat only, never for another person's on the same gateway.
      const offerChat =
        typeof offerBody.chatId === "string" && offerBody.chatId.trim() !== ""
          ? offerBody.chatId.trim()
          : null;
      const offerStr = (v: unknown): string | null =>
        typeof v === "string" && v.trim() !== "" ? v.trim() : null;
      const offerAgent = offerStr(offerBody.agentId);
      const offerCanonical = offerStr(offerBody.canonical);
      const relayId = typeof offerBody.relayId === "string" ? offerBody.relayId : null;
      const offerSdp = typeof offerBody.sdp === "string" ? offerBody.sdp : null;
      if (!offerInstance || !served.has(offerInstance)) {
        sendJson(res, 409, { ok: false, error: { code: "instance_not_served" } });
        return;
      }
      if (
        relayId === null ||
        offerSdp === null ||
        offerChat === null ||
        offerAgent === null ||
        offerCanonical === null
      ) {
        sendJson(res, 400, { ok: false, error: "invalid body" });
        return;
      }
      // Deterministic, LOCAL refusals come BEFORE the handle is spent: an offer the
      // relay would refuse anyway (blank, or over the gateway's byte cap — Convex
      // bounds UTF-16 units, and a multibyte SDP can pass there and fail here) must
      // leave the single-use handle usable for a corrected retry (codex P3, pass 5).
      if (
        offerSdp.trim() === "" ||
        Buffer.byteLength(offerSdp, "utf8") > TALK_OFFER_MAX_SDP_BYTES
      ) {
        sendJson(res, 413, { ok: false, error: { code: "sdp_too_large" } });
        return;
      }
      // The row Convex authorized names the agent and the conversation; the handle
      // is spendable for THAT session and no other of the same chat.
      const offerKey = buildSessionKey(
        offerStr(offerBody.openclawChatId) ?? offerChat,
        offerAgent,
        offerCanonical,
      );
      const entry = talkRelay.take(relayId, offerInstance, offerChat, offerKey);
      if (entry === null) {
        // Unknown, spent, expired, or another instance's/session's: ONE answer.
        sendJson(res, 404, { ok: false, error: { code: "talk_relay_unknown" } });
        return;
      }
      const relayed = await relayTalkOffer(entry, offerSdp);
      if (relayed.ok) {
        // The call is allocated NOW (the gateway arms its own TTL at allocation):
        // lengthen the owning socket's hold to the call's lifetime from here, not
        // from the mint. EXTEND, never create: a hangup that landed during the HTTP
        // round trip above released the pending hold, and the gateway closed that
        // call with it — re-creating a hold would pin the socket for nothing.
        const owning = registry.peekByChat(entry.chatId);
        if (owning && !owning.connection.isClosed && owning.sessionKey === entry.sessionKey) {
          owning.extendVoiceCall(entry.voiceSessionId ?? relayId, TALK_CALL_HOLD_MS);
        }
      }
      if (!relayed.ok) {
        console.error(
          `bridge /talk-offer failed [${relayed.code}]${relayed.status ? ` gateway ${relayed.status}` : ""}`,
        );
        sendJson(res, relayed.code === "sdp_too_large" ? 413 : 502, {
          ok: false,
          error: { code: relayed.code, ...(relayed.status ? { status: relayed.status } : {}) },
        });
        return;
      }
      sendJson(res, 200, { ok: true, answerSdp: relayed.answerSdp, status: relayed.status });
      return;
    }

    if (req.url === "/talk-hangup") {
      // GPT Live lane, last step: close the LOGICAL call the gateway owns, on the
      // socket that owns it. Read-only on the registry: a session that is gone was
      // reaped or dropped, and the gateway closed the call with its socket — there
      // is nothing left to close and no reason to open a socket to say so.
      let hangBody: {
        instanceName?: unknown;
        chatId?: unknown;
        openclawChatId?: unknown;
        canonical?: unknown;
        agentId?: unknown;
        voiceSessionId?: unknown;
      } = {};
      try {
        const parsed: unknown = JSON.parse(raw || "{}");
        if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
          sendJson(res, 400, { ok: false, error: "invalid body" });
          return;
        }
        hangBody = parsed as typeof hangBody;
      } catch {
        sendJson(res, 400, { ok: false, error: "invalid body" });
        return;
      }
      const str = (v: unknown): string | null =>
        typeof v === "string" && v.trim() !== "" ? v.trim() : null;
      const hangInstance = str(hangBody.instanceName);
      const hangChat = str(hangBody.chatId);
      const hangAgent = str(hangBody.agentId);
      const hangCanonical = str(hangBody.canonical);
      const hangVoice = str(hangBody.voiceSessionId);
      if (!hangInstance || !served.has(hangInstance)) {
        sendJson(res, 409, { ok: false, error: { code: "instance_not_served" } });
        return;
      }
      if (!hangChat || !hangAgent || !hangCanonical || !hangVoice) {
        sendJson(res, 400, { ok: false, error: "invalid body" });
        return;
      }
      const hangKey = buildSessionKey(
        str(hangBody.openclawChatId) ?? hangChat,
        hangAgent,
        hangCanonical,
      );
      const owner = registry.peekByChat(hangChat);
      if (
        !owner ||
        owner.connection.isClosed ||
        owner.instanceName !== hangInstance ||
        owner.sessionKey !== hangKey
      ) {
        // Not "not found": the call cannot be live without its socket, so from the
        // caller's point of view it IS closed. A key mismatch reads the same way —
        // the socket that owns THAT key is not this chat's, and we do not close a
        // call on someone else's socket.
        sendJson(res, 200, { ok: true, closed: "gone" });
        return;
      }
      try {
        await owner.connection.request(
          "talk.client.close",
          talkClientCloseParams(hangKey, hangVoice),
          10_000,
        );
        sendJson(res, 200, { ok: true, closed: "closed" });
      } catch (err) {
        const code = classifyGatewayError(err);
        console.error(`bridge /talk-hangup failed [${code}]:`, errForLog(err));
        sendJson(res, 502, { ok: false, error: { code } });
      } finally {
        // Whatever the gateway said, the bridge no longer holds the socket for THIS
        // call. Another call the gateway allows on the same socket (two per owner)
        // keeps its own hold.
        owner.releaseVoiceCall(hangVoice);
      }
      return;
    }

    if (req.url === "/talk-toolcall") {
      // Realtime voice AGENT-CONSULT relay: the voice model asked (via the
      // browser's data channel) to delegate work to the chat's agent. The
      // gateway starts a REAL agent run on the chat's session
      // (talk.client.toolCall -> {runId}); this route then HOLDS its operator
      // connection open, feeding inbound frames through consultFrameOutcome
      // until the run's final/error or the deadline — the browser hands the
      // returned text back to the voice model (function_call_output) so it
      // SPEAKS the real result. Convex owns the user/chat authorization and
      // passes the resolved routing (never client-supplied).
      let tcBody: {
        instanceName?: unknown;
        chatId?: unknown;
        openclawChatId?: unknown;
        canonical?: unknown;
        agentId?: unknown;
        callId?: unknown;
        args?: unknown;
      } = {};
      try {
        tcBody = JSON.parse(raw || "{}") as typeof tcBody;
      } catch {
        sendJson(res, 400, { ok: false, error: "invalid body" });
        return;
      }
      // SAME normalization as /talk-session: trim, and a blank counts as absent.
      // The two routes must agree, because they address the SAME gateway session —
      // a whitespace-only conversation that one of them kept and the other dropped
      // would build two different keys for one conversation.
      const tcStr = (v: unknown): string | null =>
        typeof v === "string" && v.trim() !== "" ? v.trim() : null;
      const tcInstance = tcStr(tcBody.instanceName);
      const tcChatId = tcStr(tcBody.chatId);
      const tcCanonical = tcStr(tcBody.canonical);
      const tcAgentId = tcStr(tcBody.agentId);
      const tcCallId = tcStr(tcBody.callId);
      const tcArgs =
        tcBody.args !== null && typeof tcBody.args === "object"
          ? (tcBody.args as Record<string, unknown>)
          : null;
      const tcBundle = tcInstance ? served.get(tcInstance) : undefined;
      if (!tcInstance || !tcBundle) {
        sendJson(res, 409, {
          ok: false,
          error: { code: "instance_not_served" },
        });
        return;
      }
      if (tcBundle.config.kind === "hermes") {
        sendJson(res, 400, {
          ok: false,
          error: { code: "provider_unsupported" },
        });
        return;
      }
      if (!tcChatId || !tcCanonical || !tcAgentId || !tcCallId || !tcArgs) {
        sendJson(res, 400, { ok: false, error: "invalid body" });
        return;
      }
      const tcSessionKey = buildSessionKey(
        tcStr(tcBody.openclawChatId) ?? tcChatId,
        tcAgentId,
        tcCanonical,
      );
      // A CONSULT PROVES A CALL IS HAPPENING — so it extends the hold on this chat's
      // socket. The relayed lane extends when the offer is spent; the direct lane has
      // no such moment, because the browser talks to the provider and the bridge never
      // hears about it. Without this, a direct call outlived its hold after two
      // minutes and a typed turn could re-key the socket out from under the agent the
      // voice model is consulting (codex P1, pass 12). No-op when this socket holds
      // nothing: the extension can only prolong a hold that already exists.
      registry.peekByChat(tcChatId)?.extendLiveVoiceCalls(TALK_CALL_HOLD_MS);
      // The consult is a real agent turn: it can run long. The VOICE hold is
      // bounded (on deadline the caller reports "still working" to the voice
      // model); the THREAD writer below is DETACHED from this response and
      // keeps streaming the turn to its true terminal.
      const CONSULT_HOLD_MS = 90_000;
      const CONSULT_THREAD_MS = 10 * 60_000;
      // started: the toolCall RPC settled (runId or error) — gates the HTTP
      // status. terminal: the run's true outcome — raced against the voice
      // hold; the detached writer keeps going after a "pending" response.
      let resolveStarted!: (
        v: { ok: true; runId: string } | { ok: false; code: string },
      ) => void;
      let resolveTerminal!: (v: {
        resultText?: string;
        errorText?: string;
      }) => void;
      const started = new Promise<
        { ok: true; runId: string } | { ok: false; code: string }
      >((r) => (resolveStarted = r));
      const terminal = new Promise<{ resultText?: string; errorText?: string }>(
        (r) => (resolveTerminal = r),
      );
      // DETACHED consult driver: relays the tool call, then owns the thread
      // bubble end-to-end — created IMMEDIATELY (the user sees an in-progress
      // turn while the voice says "checking" — user feedback 2026-07-16),
      // deltas streamed, finalized at the true terminal. Never throws.
      void (async () => {
        try {
          await withOperatorConnection(
            tcBundle.config,
            async (conn) => {
              const created = await conn.request(
                "talk.client.toolCall",
                talkToolCallParams(tcSessionKey, tcCallId, tcArgs),
                15_000,
              );
              const runId = (created.payload as { runId?: unknown } | undefined)
                ?.runId;
              if (typeof runId !== "string" || runId === "") {
                resolveStarted({ ok: false, code: "talk_malformed" });
                return;
              }
              // The relay owns this run's thread bubble (a voice-first chat
              // has no warm session consumer). Claimed for the run's LIFETIME
              // — a warm session never double-writes, and a gateway retransmit
              // after the final stays inert (the claim set is size-bounded).
              claimTalkRun(runId);
              resolveStarted({ ok: true, runId });
              // SAME IMPLEMENTATION as a typed turn (user requirement: a
              // change to tool/media/reasoning handling must apply to voice
              // consults automatically): a relay-local RunManager drives the
              // full normalizer/sink pipeline. beginTurn(runId) opens the
              // bubble IMMEDIATELY (in-progress indicator) and seeds
              // ownRunIds so the consult streams first-class. The finalize
              // observer captures the terminal for the VOICE reply.
              let settled = false;
              const facade = observeFinalize(
                tcBundle.writer,
                (status, text, error) => {
                  settled = true;
                  if (status === "complete") {
                    resolveTerminal({ resultText: text });
                  } else {
                    resolveTerminal({ errorText: error ?? status });
                  }
                },
              );
              const manager = new RunManager(tcChatId, tcSessionKey, facade);
              const nowSec = () => Date.now() / 1000;
              await manager.beginTurn(nowSec(), runId);
              const deadline = Date.now() + CONSULT_THREAD_MS;
              const it = conn.frames()[Symbol.asyncIterator]();
              while (!settled && Date.now() < deadline) {
                const remaining = deadline - Date.now();
                const raced = await Promise.race([
                  it.next(),
                  new Promise<"timeout">((r) =>
                    setTimeout(() => r("timeout"), remaining),
                  ),
                ]);
                if (raced === "timeout") break;
                if (raced.done) break; // connection closed under us
                await manager.feed(raced.value, nowSec());
              }
              if (!settled) {
                // Deadline / connection closed with no terminal: the message
                // (if opened) is reconciled by the stuck-stream watchdog; the
                // voice reports the work as still running.
                resolveTerminal({ errorText: "timeout" });
              }
            },
            noteHandshakeFor(tcInstance),
          );
        } catch (err) {
          const code = classifyGatewayError(err);
          console.error(
            `bridge /talk-toolcall failed [${code}]:`,
            errForLog(err),
          );
          resolveStarted({ ok: false, code });
          resolveTerminal({ errorText: code });
        }
      })();
      const startRes = await started;
      if (!startRes.ok) {
        sendJson(res, 502, { ok: false, error: { code: startRes.code } });
        return;
      }
      const voiceRaced = await Promise.race([
        terminal,
        new Promise<"pending">((r) =>
          setTimeout(() => r("pending"), CONSULT_HOLD_MS),
        ),
      ]);
      if (voiceRaced === "pending") {
        // The voice tells the user the work continues; the DETACHED writer
        // keeps streaming the thread bubble to its real terminal.
        sendJson(res, 200, { ok: true, pending: true, runId: startRes.runId });
        return;
      }
      sendJson(res, 200, { ok: true, ...voiceRaced, runId: startRes.runId });
      return;
    }
    if (req.url === "/agent-files") {
      const body = parseAgentFilesBody(raw);
      if (body === null) {
        sendJson(res, 400, { ok: false, error: "invalid body" });
        return;
      }
      const afInstance = body.instanceName;
      const afBundle = afInstance ? served.get(afInstance) : undefined;
      if (!afInstance || !afBundle) {
        // Never answer for an instance this bridge does not serve.
        sendJson(res, 409, {
          ok: false,
          error: { code: "instance_not_served" },
        });
        return;
      }
      try {
        // Hermes: the identity files live at the agent home root, served by the
        // gateway's managed-files API (no operator socket).
        const result =
          afBundle.config.kind === "hermes"
            ? await performHermesAgentFilesOp(
                afBundle.config,
                hermesTurns,
                body,
                AGENT_FILE_NAMES,
              )
            : await withOperatorConnection(
                afBundle.config,
                (conn) => performAgentFilesOp(conn, body),
                noteHandshakeFor(afInstance),
              );
        sendJson(res, result.status, result.body);
      } catch (err) {
        const code = classifyGatewayError(err);
        console.error(
          `bridge /agent-files ${body.op} failed [${code}]:`,
          errForLog(err),
        );
        sendJson(res, 502, { ok: false, error: { code } });
      }
      return;
    }

    if (req.url === "/config-defaults") {
      const body = parseConfigDefaultsBody(raw);
      if (body === null) {
        sendJson(res, 400, { ok: false, error: "invalid body" });
        return;
      }
      const cdInstance = body.instanceName;
      const cdBundle = cdInstance ? served.get(cdInstance) : undefined;
      if (!cdInstance || !cdBundle) {
        // Refuse a body that claims an instance this bridge does not serve.
        sendJson(res, 409, {
          ok: false,
          error: { code: "instance_not_served" },
        });
        return;
      }
      try {
        const result = await withOperatorConnection(
          cdBundle.config,
          (conn) => performConfigDefaultsOp(conn, body),
          noteHandshakeFor(cdInstance),
        );
        sendJson(res, result.status, result.body);
      } catch (err) {
        const code = classifyGatewayError(err);
        if (
          LOST_RESPONSE_CODES.has(code) &&
          (body.op === "set" || body.op === "clear")
        ) {
          // The patch may have APPLIED and only the response was lost to a
          // config-triggered gateway restart — reconnect and confirm before
          // reporting failure (see confirmDefaultsAfterRestart).
          const confirmed = await confirmDefaultsAfterRestart(
            cdBundle.config,
            body,
          );
          if (confirmed !== null) {
            console.error(
              "bridge /config-defaults: write confirmed after gateway restart",
            );
            sendJson(res, 200, {
              ok: true,
              defaults: confirmed,
              gatewayRestarted: true,
            });
            return;
          }
        }
        if (
          code === "INVALID_REQUEST" &&
          (body.op === "set" || body.op === "clear")
        ) {
          // The config.patch params shape ({raw, baseHash}) is bench-verified
          // on 2026.6.5 — an INVALID_REQUEST here most likely means the shape
          // drifted on a NEWER gateway version. Precise operator hint, non-PHI.
          console.error(
            "bridge /config-defaults: gateway rejected config.patch — " +
              "re-verify the {raw, baseHash} params shape against this gateway version",
          );
        }
        console.error(
          `bridge /config-defaults ${body.op} failed [${code}]:`,
          errForLog(err),
        );
        sendJson(res, 502, { ok: false, error: { code } });
      }
      return;
    }

    if (req.url === "/validate-media") {
      // Bridge-side shared-fs access check (the "Valider" button). Confirms the
      // bridge can WRITE its inbound dir + READ its outbound dir for the legs in
      // shared-fs mode. There is no gateway fs API, so the AGENT-side container
      // mount is NOT checked here (the response notes this). NON-secret.
      let mvBody: {
        instanceName?: unknown;
        inboundMediaMode?: unknown;
        mediaMode?: unknown;
      };
      try {
        mvBody = JSON.parse(raw) as typeof mvBody;
      } catch {
        sendJson(res, 400, { ok: false, error: "invalid body" });
        return;
      }
      const mvInstance =
        typeof mvBody.instanceName === "string" ? mvBody.instanceName : null;
      const mvBundle = mvInstance ? served.get(mvInstance) : undefined;
      if (!mvBundle) {
        // The dirs to check are per-instance — refuse without a served instance.
        sendJson(res, 409, {
          ok: false,
          error: { code: "instance_not_served" },
        });
        return;
      }
      const result = await validateSharedFs({
        inboundDir: mvBundle.config.inboundMediaDir,
        inboundStagingDir: mvBundle.config.inboundMediaStagingDir,
        outboundDir: mvBundle.config.mediaOutboundDir,
        inboundSharedFs: mvBody.inboundMediaMode === "shared-fs",
        outboundSharedFs: mvBody.mediaMode === "shared-fs",
        now: Date.now(),
      });
      sendJson(res, 200, { ok: true, ...result });
      return;
    }

    // The pre-send deadline is measured from REQUEST ENTRY (above), which precedes
    // both the body read and any provider/session work — every one of those can be
    // where a paused or blocked bridge loses its minutes.
    const sendReceivedMs = requestReceivedMs;
    const sendReport: SendReport = {};
    const body = parseSendBody(raw);
    if (body === null) {
      sendJson(res, 400, { ok: false, error: "invalid body" });
      return;
    }
    const sendInstance = body.instanceName;
    const bundle = sendInstance ? served.get(sendInstance) : undefined;
    if (!sendInstance || !bundle) {
      // A Convex routing misconfig (claims an instance this bridge does not
      // serve, or none) — refuse loudly with a curated code, never answer from the
      // wrong gateway. Convex surfaces it as a failed dispatch (errorCode).
      sendJson(res, 409, { ok: false, error: { code: "instance_not_served" } });
      return;
    }
    const cfg = bundle.config;

    // Non-PHI routed-target record (agent/instance/canonical/chat are non-secret
    // names — never the text/token): the operational "which agent did this turn
    // route to" line, and the live-e2e discriminator for the body-routing fix.
    console.log(
      `bridge /send routed instance=${sendInstance} ` +
        `agent=${body.agentId} canonical=${body.canonical} chat=${body.chatId}`,
    );

    try {
      // Apply the per-instance config IN-BAND before the turn runs (D-B: per-instance
      // last-write-wins). Rebuilds THIS instance's outbound media fetcher only if the
      // mode/cap changed; the rehydration knob is read inside performSend.
      bundle.mediaProvider.applyConfig(body.config);
      // Shared-fs inbound config: dirs are derived per-instance, the cap is hot
      // (body.config.mediaMaxMb → mediaMaxBytes, else the per-instance default).
      const inboundCfg: InboundMediaConfig = {
        // The bridge WRITES to its own mount; the agent READS at the agent-mount
        // (per-instance override, else the instance default). These differ when
        // bridge + gateway mount the shared volume at different points.
        inboundDir: cfg.inboundMediaDir,
        stagingDir: cfg.inboundMediaStagingDir,
        agentMount: body.config?.inboundAgentMount ?? cfg.inboundAgentMount,
        maxBytes: body.config?.mediaMaxBytes ?? cfg.mediaMaxBytes,
      };
      // Inject the outbound delivery instruction unless outbound media is OFF (then
      // a generated file could not be hosted anyway). Effective mode = the in-band
      // per-instance config, else this instance's default. The delivery path is the
      // AGENT-visible outbound mount (where the agent WRITES) — NOT the bridge's read
      // dir (which may be a host path the container can't write).
      // `parseInboundConfig` already folded Convex's fail-closed envelope into
      // `mediaMode`, so every consumer — this one included — reads one resolved value.
      const effectiveMediaMode = body.config?.mediaMode ?? cfg.mediaMode;
      const deliveryDir =
        effectiveMediaMode === "off"
          ? null
          : (body.config?.outboundAgentMount ?? cfg.mediaOutboundAgentMount);
      if (cfg.kind === "hermes") {
        // Hermes: the WS transport STAGES inline attachments via the gateway's
        // file.attach / image.attach_bytes RPCs before the prompt; the REST
        // transport has no upload channel — refuse there with an actionable
        // code rather than silently dropping the file (codex P2). Shared-fs
        // reference attachments have no Hermes leg on either transport.
        const isWs = (cfg.transport ?? "ws") === "ws";
        const inline = Array.isArray(body.attachments)
          ? (body.attachments as Array<Record<string, unknown>>)
              .map((a) => ({
                mimeType: typeof a.mimeType === "string" ? a.mimeType : "",
                fileName:
                  typeof a.fileName === "string" && a.fileName
                    ? a.fileName
                    : "fichier",
                content: typeof a.content === "string" ? a.content : "",
              }))
              .filter((a) => a.content !== "")
          : [];
        if (
          (!isWs && inline.length > 0) ||
          body.referenceAttachments.length > 0
        ) {
          sendJson(res, 502, {
            ok: false,
            error: { code: "ATTACHMENT_REJECTED" },
          });
          return;
        }
        // A turn erroring AFTER acceptance (the background drain) counts as a
        // downstream failure on this target's stats. An error that lands BEFORE
        // this handler's recordOk below (a microtask race: accepted resolves,
        // the drain fails immediately) is DEFERRED past it — recordOk clears
        // lastDownstreamReject by design (a clean send makes a PRIOR note
        // stale), which would wipe this concurrent error's detail (codex P3).
        let ackRecorded = false;
        let earlyTurnError: string | null = null;
        const reportTurnError = (code: string) => {
          if (ackRecorded) {
            health.recordTurnError(
              targetRef(body.agentId, body.canonical, sendInstance),
              code,
            );
          } else {
            earlyTurnError = code;
          }
        };
        await performHermesSend(
          cfg,
          bundle.writer,
          { ...body, attachments: inline },
          hermesTurns,
          reportTurnError,
          sendReceivedMs,
        );
        // A real send proves connection + the ROUTED agent answered.
        health.recordOk(targetRef(body.agentId, body.canonical, sendInstance));
        ackRecorded = true;
        if (earlyTurnError !== null) reportTurnError(earlyTurnError);
        sendJson(res, 200, { ok: true });
        return;
      }
      // Serialized with a resume of this chat (CU-22), in every mode: see ChatTransitionGate.
      const leaveSendGate = await chatTransitions.enterSend(body.chatId);
      try {
        const session = await registry.acquire({
          ...toRouting(body, sendInstance),
          inlineWidgets: body.inlineWidgets === true,
        });
        // The mount the AGENT is being told to write to on THIS turn. A delegated
        // child's `MEDIA:` directive names a path under it, and its frames are
        // observation-only — so the observer has to be told, or an instance with a
        // custom `outboundAgentMount` loses every child delivery (the exact defect
        // the child lane exists to fix, on any non-default mount).
        session.noteOutboundMount(deliveryDir);
        const sendOnce = () =>
          performSend(
            session,
            body,
            bundle.writer,
            inboundCfg,
            deliveryDir,
            {
              gatewayVersionFallback: bundle.config.gatewayVersionFallback ?? null,
              attachmentFixAttested: bundle.config.attachmentFixAttested === true,
            },
            sendReceivedMs,
            bundle.config,
            defaultSpeakers,
            sendReport,
          );
        await withOneRePreparation(sendOnce, body.chatId);
      } finally {
        leaveSendGate();
      }
      // A real send proves connection + the ROUTED agent answered.
      health.recordOk(targetRef(body.agentId, body.canonical, sendInstance));
      // The knowledge choice's outcome rides the answer: Convex records it for the
      // composer (an old Convex ignores the field).
      sendJson(res, 200, {
        ok: true,
        ...(sendReport.knowledge === undefined ? {} : { knowledge: sendReport.knowledge }),
        // The send identity actually used (Convex corrects its record if it differs).
        ...(sendReport.sendId === undefined ? {} : { sendId: sendReport.sendId }),
      });
    } catch (err) {
      // A per-send upstream failure is reported but does not crash the bridge.
      // Classify into a stable, non-PHI code: the RAW message stays in this log
      // only; only `error.code` crosses to Convex (the platform forbids shipping
      // raw message text). Convex maps the code to the user/admin surfaces.
      // Pass hasAttachments so an attachment-turn failure is classified as an
      // ATTACHMENT_* cause (the gateway's parse/stage overflow surfaces only as a
      // generic INVALID_REQUEST otherwise).
      const code = classifyGatewayError(err, {
        hasAttachments:
          Array.isArray(body.attachments) && body.attachments.length > 0,
      });
      // Route by fault domain (see dispatch-errors.faultDomain): a DOWNSTREAM
      // rejection (the gateway received + refused the request — e.g. an
      // attachment it could not parse) proves the bridge reached its gateway, so
      // it must NOT mark the bridge unhealthy. Only a BRIDGE-domain failure
      // (can't reach/auth the gateway) flips the target to `error`. Either way the
      // 502 + code below still drive the per-chat failDispatch bubble, the trace,
      // and the anomaly — the detail/alert path is unchanged.
      const ref = targetRef(body.agentId, body.canonical, sendInstance);
      const domain = faultDomain(code);
      if (domain === "downstream") {
        health.recordDownstreamReject(ref, code);
      } else if (domain === "local") {
        // The bridge refused this send ITSELF and the TURN never went out —
        // `chat.send` was never called, though the session RPCs before it may
        // well have reached the gateway. Record it without touching the target's
        // connectivity state, which this failure neither proves nor disproves.
        health.recordLocalRefusal(ref, code);
      } else {
        health.recordError(ref, code);
      }
      console.error(
        `bridge /send failed [${code}]:`,
        errForLog(err),
      );
      // WHICH rule refused, when the refusal knows. The code is the wire contract
      // and does not change; this line is for whoever has to fix the deployment.
      // `inbound_media_path_refused` alone cost a live incident two hours, because
      // the path contract has a dozen clauses and the message named none of them.
      // Structural only — the reason never carries a filename.
      logInboundRefusal(err);
      // The SHAPE of a refusal the gateway answered (its code, the names of its
      // `details` keys) — what survives of an unrecognized refusal once this log is
      // gone. Never its text (dispatch-errors.ts `answeredRefusalShape`).
      const answered = answeredRefusalShape(err);
      sendJson(res, 502, {
        ok: false,
        error: {
          code,
          // WHY the knowledge choice could not be applied — a closed vocabulary
          // (knowledge-policy.ts), never gateway text.
          ...(err instanceof KnowledgePolicyNotAppliedError ? { reason: err.reason } : {}),
          ...(answered === null ? {} : { answered }),
        },
        ...(sendReport.knowledge === undefined ? {} : { knowledge: sendReport.knowledge }),
      });
    }
  }
}
