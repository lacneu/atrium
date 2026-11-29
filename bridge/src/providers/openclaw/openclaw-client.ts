// OpenClaw Gateway WebSocket client.
//
// Faithful TS port of backend/app/openclaw_client.py (verified against the
// production Open WebUI pipe). Load-bearing details, do NOT "simplify":
//   - connect.challenge -> Ed25519-sign the payload
//       v2|deviceId|clientId|clientMode|role|scopes|ts|token|nonce
//     with clientId="cli" AND clientMode="cli" (these classify the connection
//     as channel=webchat; "web" lands elsewhere) and `ts` used VERBATIM as the
//     gateway issued it (fabricating ts yields an unverifiable signature).
//   - signature is base64url, '=' padding stripped.
//   - WS ping disabled (the gateway drives keepalive; a client ping it never
//     answers tears the socket down). The keepalive the gateway does drive is its
//     `tick` event: a socket silent for twice the advertised interval is closed
//     (inbound-silence.ts), as the gateway's own Control UI does.
//   - request/response correlation by `id`; res frames are {type:res,id,ok,
//     payload|error}. Non-res frames are pushed to an inbound queue.
//   - clean close on gateway close/error/timeout: reject all pending requests,
//     signal the inbound consumer, and terminate the socket (no zombie).

import { createHash, createPrivateKey, sign as cryptoSign } from "node:crypto";
import { readSessionSharingKey } from "./session-access.js";
import {
  RECEIVED_PROVIDER_TEXT,
  type ReceivedProviderText,
} from "../../core/gateway-text-error.js";
import { appendFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { URL } from "node:url";
import WebSocket, { type RawData } from "ws";

import type { DeviceIdentity } from "../../config.js";
import { readAttachmentCeilings, type AttachmentCeilings } from "../../core/attachment-limits.js";
import { createSeqTracker, type SeqGap } from "./frame-seq.js";
import {
  eventPayload,
  classifyConnectionEnd,
  readShutdownNotice,
  type ConnectionEnd,
  type ShutdownNotice,
} from "./connection-end.js";
import { readConfigChanged, type ConfigChangedNotice } from "./config-changed.js";
import { readChatMetadataChanged } from "./chat-metadata-changed.js";
import {
  SILENCE_PROBE_DEADLINE_MS,
  createSilenceWatch,
  readTickIntervalMs,
  type SilenceWatch,
} from "./inbound-silence.js";
import { redactToolPayloadText } from "../../vendor/upstream-redact/ui/src/lib/browser-redact.js";
import { buildIdentityHeaders, type GatewayIdentity } from "./gateway-identity.js";
import type { RosterEntry } from "./models-roster.js";
import { decodeInboundFrame, protocolDrift } from "./protocol-drift.js";
import { restartWindows } from "./restart-window.js";
import { LiveTextBaselines, type LiveTextGap } from "./live-text-baseline.js";
import { liveTextIsTail } from "./normalizer.js";
import { chatHistoryParams } from "../../core/rpc-params.js";
import {
  SecretAnswerRedactor,
  redactAllQuestionAnswers,
} from "../../core/secret-answer-redaction.js";

// DEV-ONLY raw-frame capture. When OPENCLAW_CAPTURE_FRAMES holds a file path, every
// inbound gateway frame is appended (full, untruncated) as one JSON line — the
// ground-truth material for building version-accurate fixtures + diagnosing how a
// given OpenClaw version (e.g. 6.5) actually transports media. Best-effort and
// LOCAL-ONLY: never set in prod, since raw frames can carry message content.
//
// ENVELOPED, not bare. The frame alone cannot be replayed faithfully: the normalizer
// takes an injected clock, and every timeout and grace it implements (recv timeout,
// empty-final grace, lifecycle-end grace, private-ack grace) is a function of the delay
// BETWEEN frames. A capture without arrival times can only be replayed on a synthetic
// clock, which never reaches any of those thresholds — a golden corpus built from one is
// born blind to exactly the paths that decide whether a turn ends. `receivedAt` is the
// bridge's own wall clock, not gateway data: no frame field is added or modified.
//
// ONE SOCKET PER LINE. `connection` names the bridge socket that read the frame. The
// gateway fans every event out to every operator connection, each numbered by its own
// seq (server-broadcast.ts), and sends a run's tool events only to the connection that
// started it (server-chat.ts, toolEventRecipients). A turn reads ONE socket, so a capture
// that cannot say which socket a frame arrived on mixes copies that turn never read: the
// other socket's final, without the tool events, ends the replayed turn early (defect 19).
// The id is minted by the bridge, not read from the hello-ok: it exists before the first
// frame whatever the gateway announces.
const CAPTURE_FRAMES_PATH =
  typeof process !== "undefined"
    ? process.env?.OPENCLAW_CAPTURE_FRAMES
    : undefined;
/** One capture line. The redactor is not optional: a question's secret answer travels
 *  in clear in `question.resolved`, and this file is corpus material (the repository). */
export function captureLine(
  connection: string,
  frame: unknown,
  redactor: SecretAnswerRedactor,
  receivedAt: number = Date.now(),
): string {
  return JSON.stringify({ receivedAt, connection, frame: redactor.redact(frame) }) + "\n";
}
function captureFrame(connection: string, frame: unknown, redactor: SecretAnswerRedactor): void {
  if (!CAPTURE_FRAMES_PATH) return;
  try {
    appendFileSync(CAPTURE_FRAMES_PATH, captureLine(connection, frame, redactor));
  } catch {
    /* best-effort dev capture — never disturb the read loop */
  }
}

// Operator scopes the bridge requests at connect. `operator.admin` IS required by
// some of what the bridge does: `sessions.patch` is scoped from its FIELDS, and
// `verboseLevel` (which every send sets once per connection) falls outside the
// write set, as do `sessions.compact` and `sessions.reset` — see
// providers/openclaw/session-patch-scope.ts for the upstream rule.
//
// This is what the DEVICE asks for. In trusted-proxy mode a person's socket then
// caps itself BELOW this with `x-openclaw-scopes` (HUMAN_SCOPE_CAP), because on the
// gateway `operator.admin` bypasses the whole session-visibility boundary; the
// admin-scoped calls above ride the bridge's system socket instead.
// `read`/`write` cover chat.send + event streaming. NOTE (#61): the auth model is
// transport-trust based, NOT scope based — requesting admin only fails over an
// UNTRUSTED transport (plain ws from a non-loopback peer), which is why the local
// harness routes the host bridge through the oc-loopback socat sidecar
// (loopback = trusted) and production uses wss (also trusted). Over a trusted
// transport the gateway grants admin to the paired device normally.
const DEFAULT_SCOPES = [
  "operator.read",
  "operator.write",
  "operator.admin",
  "operator.approvals",
  // `question.requested/resolved` are delivered only to this scope (or admin), and
  // `question.resolve` requires it (core-descriptors.ts:74-78 at v2026.9.5). Asking
  // for it is NOT a scope upgrade for a device paired with admin: a granted admin
  // satisfies every `operator.*` request (shared/operator-scope-compat.ts:9-15).
  "operator.questions",
  "operator.pairing",
] as const;

// Load-bearing client identity (see file header / backend/app/openclaw_client.py).
const CLIENT_ID = "cli";
const CLIENT_MODE = "cli";
const CLIENT_VERSION = "1.0.0";
const CLIENT_PLATFORM = "linux";
const CLIENT_ROLE = "operator";

// 30s (was 10s): a cold-start gateway — especially the emulated amd64 image on
// arm64 finishing plugin/codex init — can take >10s to complete the WS device
// handshake; 10s dropped the first message right after a (re)start. A real
// production cold start benefits too.
const CONNECT_TIMEOUT_MS = 30_000;
const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;

/** An error of this client. The base class is for failures the BRIDGE describes itself — a
 *  refused URL scheme, a local signing failure, a timeout, a closed socket — whose message
 *  holds no gateway text and is logged as is. The subclasses built FROM a gateway's text
 *  (`GatewayAnsweredError`, `GatewayConnectRefusedError`) carry the received-text mark, so
 *  the log helper withholds their message (core/log-safe-error.ts). */
export class OpenClawError extends Error {}

/** The gateway REFUSED the connect handshake: its message is `<code>: <gateway message>`. */
export class GatewayConnectRefusedError extends OpenClawError implements ReceivedProviderText {
  readonly [RECEIVED_PROVIDER_TEXT] = true as const;
}

/**
 * A request the gateway ANSWERED with an error (`res` with `ok: false`) — as
 * opposed to one that got no answer (the socket closed, the request timed out, the
 * frame could not be written). The distinction is whether the gateway definitely
 * did NOT act on it: a refusal is final, a missing answer is not.
 */
export class GatewayAnsweredError extends OpenClawError implements ReceivedProviderText {
  readonly [RECEIVED_PROVIDER_TEXT] = true as const;
  /** The refusal's structured `ErrorShape.details`, verbatim (packages/gateway-protocol/src/
   *  schema/frames.ts:180-186 at v2026.9.6: `details: Type.Unknown()`). Kept so a classifier
   *  can read a CODE the gateway attached instead of pattern-matching the prose beside it —
   *  e.g. an agent-database admission refusal (`AgentDatabaseAdmissionRefusal.code`,
   *  src/gateway/session-request-agent.ts:29-38). Unknown by contract: every reader
   *  narrows it itself. */
  readonly details: unknown;
  /** The refusal's `ErrorShape.code` as the gateway sent it (`INVALID_REQUEST`,
   *  `UNAVAILABLE`, …), or null when the answer carried none. Read STRUCTURALLY by
   *  the dispatch classifier and the trace shape (core/dispatch-errors.ts), which do
   *  not import this client. */
  readonly gatewayCode: string | null;
  constructor(message: string, details?: unknown, gatewayCode?: string | null) {
    super(message);
    this.details = details;
    this.gatewayCode = typeof gatewayCode === "string" ? gatewayCode : null;
  }
}

// Debug instrumentation, gated by BRIDGE_DEBUG=1. Logs the handshake (incl. the
// gateway `server.version` — the version oracle the live harness keys on), every
// outgoing request (method + sessionKey ONLY — never the message text, no PHI),
// every correlated `res`/ack, and every raw inbound frame (the diagnosis +
// fixture material for the auto-adjust loop). Off by default; verbose at our
// scale only when explicitly enabled.
function debugOn(): boolean {
  return process.env.BRIDGE_DEBUG === "1";
}

function dbg(...args: unknown[]): void {
  if (debugOn()) {
    console.log("[oc]", ...args);
  }
}

/** A value as debug text. Every `dbg` of a frame or a response goes through here, so a
 *  question's answers — a secret may be among them — are replaced first, and the text is
 *  then masked as the Control UI masks a tool detail (ui/src/lib/browser-redact.ts,
 *  vendored; codex reviews 12-15): a raw frame carries tool arguments and results — a
 *  `chat.history` page carries whole transcript rows. A gateway's own
 *  `logging.redactPatterns` are already applied to what it stores and sends
 *  (src/agents/transcript-redact.ts:721). */
export function clip(value: unknown, max = 1200): string {
  if (value === undefined) return "undefined";
  let s: string;
  if (typeof value === "string") s = value;
  else {
    const j = JSON.stringify(redactAllQuestionAnswers(value));
    // JSON.stringify returns undefined for undefined/functions/symbols.
    s = typeof j === "string" ? j : String(value);
  }
  s = redactToolPayloadText(s);
  return s.length > max ? s.slice(0, max) + `…(+${s.length - max})` : s;
}

/** A raw inbound gateway frame (anything that is not a request/response ack). */
export type GatewayFrame = Record<string, unknown> & { type?: unknown };

interface ResponseFrame {
  type: "res";
  id: string;
  ok?: boolean;
  payload?: Record<string, unknown>;
  error?: { code?: string; message?: string; details?: unknown };
}

/** Normalize a gateway URL to a ws:// or wss:// scheme. */
export function normalizeWsUrl(url: string): string {
  if (!url.includes("://")) {
    return `ws://${url}`;
  }
  const parsed = new URL(url);
  const scheme = parsed.protocol.replace(/:$/, "");
  if (scheme === "ws" || scheme === "wss") {
    return url;
  }
  if (scheme === "http") {
    return "ws://" + url.slice("http://".length);
  }
  if (scheme === "https") {
    return "wss://" + url.slice("https://".length);
  }
  throw new OpenClawError(`Unsupported OpenClaw Gateway URL scheme: ${scheme}`);
}

/** Build the signed device object for the connect request. */
export function signChallenge(
  device: DeviceIdentity,
  nonce: string,
  ts: unknown,
  token: string,
): Record<string, unknown> {
  const payload = [
    "v2",
    device.id,
    CLIENT_ID,
    CLIENT_MODE,
    CLIENT_ROLE,
    DEFAULT_SCOPES.join(","),
    String(ts),
    token,
    nonce,
  ].join("|");
  const key = createPrivateKey(device.privateKey);
  // Ed25519: the algorithm is null (the key type fixes it); pass the message
  // directly. Output base64url without '=' padding (mirrors the Python rstrip).
  const signature = cryptoSign(null, Buffer.from(payload, "utf8"), key);
  return {
    id: device.id,
    publicKey: device.publicKey,
    signature: signature.toString("base64url").replace(/=+$/, ""),
    signedAt: ts,
    nonce,
  };
}

interface PendingRequest {
  resolve: (frame: ResponseFrame) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
}

/**
 * A live, authenticated connection to the OpenClaw Gateway.
 *
 * Construct via `OpenClawConnection.connect(...)`. Inbound (non-ack) frames are
 * delivered through `frames()` (an async generator) which terminates cleanly
 * when the socket closes. Request/response is `request(method, params)`.
 */
export class OpenClawConnection {
  private readonly ws: WebSocket;
  private readonly pending = new Map<string, PendingRequest>();
  /** Buffered inbound frames, each carrying its WIRE size so the byte ceiling
   *  measures the CURRENT backlog. Tracking only a running total would never come
   *  back down, and a healthy long-lived connection would be closed as overflowing
   *  after 128 MiB of ordinary traffic (codex P1). */
  private readonly queue: { frame: GatewayFrame; bytes: number }[] = [];
  private waiter: ((frame: GatewayFrame | null) => void) | null = null;
  private closed = false;
  private closeError: Error | null = null;
  /** The socket id this connection's frames carry in a dev capture (see captureFrame). */
  private readonly captureConnection = CAPTURE_FRAMES_PATH ? randomUUID() : "";

  // The gateway applies verboseLevel=full once per connection (sticky); we
  // track it so chat.send does not re-patch every turn.
  verboseFullApplied = false;
  /**
   * TRUSTED-PROXY only: has this socket already CLAIMED its session?
   *
   * The first call to touch a session key creates the session, and the identity
   * that creates it is the one the gateway records as `createdActor` — the fact
   * its whole visibility boundary reads. The bridge's first call used to be the
   * admin-scoped `verboseLevel` patch, which rides the SYSTEM socket, so every
   * conversation was created by `atrium-bridge:<instance>` instead of by the
   * person having it (observed on the bench: `createdActor.label` named the
   * bridge on every session). Claiming the session from the person's own socket
   * first fixes the attribution at its source.
   */
  sessionClaimed = false;
  /**
   * The ownership claim CREATED the gateway session rather than adopting one. Read
   * by the freshness rule: a session this connection just brought into existence
   * is fresh, and must re-hydrate, whatever the later describe reports.
   */
  claimCreatedSession = false;
  /**
   * The claim sent a create into a key the probe saw empty, and could not read the
   * outcome back. Settled (then cleared) by the send's own describe: a session that
   * names this socket's profile as its creator is the one the claim made.
   */
  claimMayHaveCreated = false;
  /** The claimed session was replaced under its key: the next send re-hydrates
   *  (consumed by the send that carries the thread, like claimCreatedSession). */
  sessionReplaced = false;
  /** This socket's gateway profile id (`users.self`), read once when a claim needs
   *  to be proven against a session's `createdActor`. */
  selfProfileId: string | null = null;

  // Cached `models.list` (deduped {id,label}), mirrored into sessionMeta so the
  // header's model picker has a stable list.
  //
  // Keyed by OWNER, not per connection: from 2026.8.1 the request carries an
  // `agentId` and the answer is that agent's VISIBILITY scope, so one cache for a
  // multi-agent connection served the first agent's catalogue to every other chat
  // (codex). The key is the agent id, or `""` on the generations whose answer is
  // connection-wide.
  //
  // A FAILURE is cached too, but with an expiry: caching it forever left an empty
  // model picker with no message until the bridge restarted (the 2026-08-04 symptom),
  // while not caching it at all would pay an 8s timeout on every turn.
  modelsByOwner = new Map<string, RosterEntry>(); // the entry is documented at its type
  /** Roster epoch: incremented on each invalidation, all HERE — a frame gap at the
   *  sequence tracker, a `config.changed` or a `chat.metadata.changed` that names a
   *  stale catalogue at intake, before the notice is reported. An
   *  ordering, not a clock: two events in one millisecond are still ordered. */
  rosterEpoch = 0;
  private readonly configChangedListeners = new Set<(notice: ConfigChangedNotice) => void>();
  private readonly closedListeners = new Set<() => void>();
  private readonly sessionSharingListeners = new Set<(sessionKey: string) => void>();
  /** Raw signal: a `session.sharing(.evidence)` notice named this session key
   *  (session-access.ts). The refresh lives with the session meta (models-roster.ts);
   *  this class only reads the frame and reports it. Returns the unsubscribe. */
  onSessionSharing(listener: (sessionKey: string) => void): () => void {
    this.sessionSharingListeners.add(listener);
    return () => {
      this.sessionSharingListeners.delete(listener);
    };
  }
  /** Raw signal: a `config.changed` notice arrived (config-changed.ts) — or a
   *  `chat.metadata.changed` naming a stale model catalogue, marked by its `origin` — the
   *  epoch already moved. The policy — coalescing, the refresh that pushes the roster to Convex — lives
   *  with the roster (models-roster.ts); this class only reads the frame and reports it.
   *  Returns the unsubscribe. */
  onConfigChanged(listener: (notice: ConfigChangedNotice) => void): () => void {
    this.configChangedListeners.add(listener);
    return () => {
      this.configChangedListeners.delete(listener);
    };
  }
  /** The connection's end — by `close()` or by the gateway side — fired ONCE, the single
   *  choke point a per-connection policy disposes itself on. A listener added after the
   *  end hears it at once. Returns the unsubscribe. */
  onClosed(listener: () => void): () => void {
    if (this.closed) {
      listener();
      return () => {};
    }
    this.closedListeners.add(listener);
    return () => {
      this.closedListeners.delete(listener);
    };
  }

  // Gateway server version captured from the connect hello-ok payload
  // (`payload.server.version`, verified live — the same field the harness'
  // version oracle keys on). `null` when the handshake does not carry it; the
  // compat manifest then applies its CONSERVATIVE capability policy.
  gatewayVersion: string | null = null;
  /** Keeps a secret answer out of the dev capture (core/secret-answer-redaction.ts). */
  private readonly captureRedactor = new SecretAnswerRedactor();

  // Max WS frame the gateway accepts, captured live from the hello-ok
  // `payload.policy.maxPayload` (observed 26214400 = 25 MiB). This is the ONE
  // authoritative limit for inbound attachments: they ride the JSON WS as inline
  // base64, so the whole chat.send frame (base64 ≈ raw×4/3 + envelope) must fit
  // here. The bridge enforces it (frame guard) and reports it so the composer +
  // Convex derive the same raw cap instead of hardcoding one. `null` until the
  // first connect (the server enforces regardless).
  maxPayload: number | null = null;

  // The gateway's PER-ATTACHMENT decoded-size ceilings, from the hello-ok
  // `payload.policy.attachments` (2026.8.1+; core/attachment-limits.ts). The frame
  // limit above bounds the whole send; these bound each file, and an image more
  // tightly. `null` when the gateway advertises none: nothing is refused on it here.
  //
  // A HANDSHAKE FACT THAT CAN GO STALE: `agents.defaults.mediaMaxMb` reloads hot — no
  // restart, no reconnect (src/gateway/config-reload-plan.ts) — and `chat.send` reads
  // the limit from the current config on every send (chat-send-attachments.ts), while
  // the hello-ok is sent once. So the first `config.changed` this socket hears — or a
  // frame gap that may hide one — makes them UNKNOWN for the rest of its life (null,
  // `attachmentCeilingsVouched` false): a ceiling raised since must not keep refusing.
  // A later handshake learns the current ones.
  attachmentCeilings: AttachmentCeilings | null = null;
  /** True while nothing this socket heard can have changed the ceilings since its
   *  handshake — what lets `/health` publish them as the instance's current ones. */
  attachmentCeilingsVouched = false;
  /** When this socket's hello-ok was read (ms): the newest vouching socket speaks. */
  handshakeAt = 0;
  private forgetAttachmentCeilings(): void {
    this.attachmentCeilings = null;
    this.attachmentCeilingsVouched = false;
  }

  // Per-connection send-buffer ceiling, from the hello-ok
  // `payload.policy.maxBufferedBytes` (50 MiB upstream). Past it the gateway
  // either DROPS our frames or closes us with `1008 "slow consumer"` — so this
  // is the number that makes that condition observable BEFORE it bites, instead
  // of being reconstructed after the fact from a hole in the seq counter.
  maxBufferedBytes: number | null = null;

  // NAMED CONNECTION END. A `shutdown` notice seen on this connection (the
  // gateway announcing its own restart), and the classification of how the
  // connection actually ended. `connectionEnd` stays null while the socket is
  // alive; the session reads it to attribute an HONEST cause to a turn that was
  // in flight instead of a blanket "connection lost".
  private shutdownNotice: ShutdownNotice | null = null;
  /** Set when WE closed for inbound overflow — the close that follows is ours. */
  private overflowClosing = false;
  /** Set when WE closed a silent socket (the watch below) — likewise ours. */
  private silenceClosing = false;

  // CONNECTION-SILENCE WATCH (inbound-silence.ts). The interval the gateway
  // advertised in `hello-ok.policy.tickIntervalMs`, clamped; null when it advertised
  // none, and then nothing watches this socket. Every inbound frame resets the watch,
  // so only a socket that carries NOTHING — not even the gateway's `tick` — for twice
  // the interval is closed, through the same end as any other close.
  tickIntervalMs: number | null = null;
  private silenceWatch: SilenceWatch | null = null;
  private silenceTimer: NodeJS.Timeout | null = null;
  private silenceConfirmTimer: NodeJS.Timeout | null = null;
  /** The TCP socket under the WebSocket (from its upgrade), for `bytesRead` only. */
  private rawSocket: { readonly bytesRead: number } | null = null;
  private rawBytesSeen = 0;

  /**
   * A frame still ARRIVING is proof of life too. `message` fires once a frame is
   * complete, and the gateway's ticks queue behind it: a 25 MiB frame on a link under
   * about 3 Mbit/s takes longer than the whole silence budget, and a watch that counted
   * finished frames only would close the socket in the middle of it (the gateway's own
   * clients do). Bytes that keep coming say the peer is there.
   */
  private noteArrivingBytes(watch: SilenceWatch): void {
    const bytes = this.rawSocket?.bytesRead;
    if (typeof bytes !== "number" || bytes === this.rawBytesSeen) return;
    this.rawBytesSeen = bytes;
    watch.noteInbound();
  }

  private startSilenceWatch(policy: unknown): void {
    this.tickIntervalMs = readTickIntervalMs(policy);
    if (this.tickIntervalMs === null) return;
    const intervalMs = this.tickIntervalMs;
    const watch = createSilenceWatch(intervalMs, () => performance.now());
    this.silenceWatch = watch;
    this.rawBytesSeen = this.rawSocket?.bytesRead ?? 0;
    this.silenceTimer = setInterval(() => {
      if (this.closed || this.silenceConfirmTimer !== null) return;
      this.noteArrivingBytes(watch);
      if (watch.check() === "alive") return;
      // PROBED before it is acted on. Silence is not proof of a dead transport: from
      // 2026.9.6 a gateway that begins a restart stops its ticks at once
      // (server-maintenance.ts, on the restart-drain signal) and announces `shutdown`
      // only after its active work has drained — up to five minutes
      // (infra/restart-budget.ts) during which a turn on this socket may still finish.
      // One read-only request settles it: ANYTHING that arrives before the probe's
      // deadline — its answer, an error answer, any other frame, bytes of a frame in
      // flight — keeps the socket; only a transport that delivers nothing is closed.
      // (The gateway's own clients close without asking; a turn is at stake here.)
      //
      // `last-heartbeat`, not `health`: its handler answers from memory, synchronously
      // (server-methods/system.ts, every validated version), whereas `health` waits for
      // a collection of up to seven seconds once its cache — refreshed by the very
      // maintenance a drain stops — has expired.
      //
      // ONE probe at a time: while this timer is armed the interval above returns
      // early, so no second verdict can be reached, nor a second probe sent, before
      // this one's deadline.
      const inboundAtProbe = watch.inboundCount;
      const probedAt = performance.now();
      void this.request("last-heartbeat", {}, SILENCE_PROBE_DEADLINE_MS).catch(() => {
        /* an error answer already counted as a frame; no answer is the verdict below */
      });
      this.silenceConfirmTimer = setTimeout(() => {
        // A TIMER NEVER JUDGES. Timers run BEFORE the I/O that queued behind them: if
        // this process was blocked while the probe was pending, its answer is sitting
        // unread in the socket when this fires. The verdict is taken in the CHECK phase
        // (`setImmediate`), which the loop reaches only after a full POLL phase — and
        // the poll phase reads every socket that has data, so by then `bytesRead` has
        // moved for a socket that received anything at all, whether or not a whole
        // frame has been parsed. One phase is enough by construction, not by tuning.
        // The timer handle stays set until the verdict, so no second probe starts.
        const lateBy = performance.now() - probedAt - SILENCE_PROBE_DEADLINE_MS;
        setImmediate(() => {
          this.silenceConfirmTimer = null;
          if (this.closed) return;
          this.noteArrivingBytes(watch);
          // Judged on what arrived SINCE THE QUESTION, not on the silence budget: an
          // answer six seconds in is an answer, however short the tick interval.
          if (watch.inboundCount !== inboundAtProbe) return;
          // The deadline itself fired far too late: this process was not running, and
          // the probe never had its fifteen seconds of being listened to. Nothing is
          // charged to the gateway — the window starts again, and a transport that is
          // really mute is asked once more.
          if (lateBy > SILENCE_PROBE_DEADLINE_MS) {
            watch.restart();
            return;
          }
          console.warn(
            `[openclaw] no inbound frame for more than ${watch.maxSilenceMs} ms (tick interval ${intervalMs} ms), and no answer within ${SILENCE_PROBE_DEADLINE_MS} ms — closing the silent connection`,
          );
          this.silenceClosing = true;
          try {
            // The code and reason the gateway's own clients close a silent socket with.
            this.ws.close(4000, "tick timeout");
          } catch {
            /* the socket may already be gone; onClose still runs below */
          }
          this.onClose(new OpenClawError("OpenClaw Gateway connection closed"));
        });
      }, SILENCE_PROBE_DEADLINE_MS);
      this.silenceConfirmTimer.unref?.();
    }, intervalMs);
    // Never the reason the process stays alive.
    this.silenceTimer.unref?.();
  }

  private stopSilenceWatch(): void {
    if (this.silenceTimer !== null) clearInterval(this.silenceTimer);
    if (this.silenceConfirmTimer !== null) clearTimeout(this.silenceConfirmTimer);
    this.silenceTimer = null;
    this.silenceConfirmTimer = null;
    this.silenceWatch = null;
  }
  connectionEnd: ConnectionEnd | null = null;
  /**
   * Carry over a `shutdown` notice seen DURING the handshake.
   *
   * The frame is broadcast to every connection, including one still shaking hands —
   * and it is consumed there, before this object exists. If the handshake then
   * SUCCEEDS, the installed reader will never see that frame again, so without this
   * hand-off the close that follows reads as an unexplained drop instead of the
   * restart the gateway announced (codex P2).
   */
  adoptShutdownNotice(notice: ShutdownNotice): void {
    this.noteShutdown(notice);
  }

  /** The gateway this socket is connected to (its normalized URL); null on a
   *  connection built outside `connect`. */
  private gateway: string | null = null;

  private noteShutdown(notice: ShutdownNotice): void {
    this.shutdownNotice = notice;
    if (notice.restartAnnounced && this.gateway !== null) {
      restartWindows.announce(this.gateway, notice.restartExpectedMs, Date.now());
    }
  }

  /** True once the gateway announced a shutdown/restart on this connection. */
  get shutdownAnnounced(): boolean {
    return this.shutdownNotice !== null;
  }
  /** The delay the gateway gave when it announced a RESTART on this connection
   *  (`shutdown.restartExpectedMs`), or null: no restart announced, or no usable delay. */
  get announcedRestartMs(): number | null {
    return this.shutdownNotice?.restartExpectedMs ?? null;
  }
  /** What the gateway announced on this connection before it closed: a RESTART (its
   *  notice gave `restartExpectedMs`), a plain STOP, or nothing. */
  get announcedShutdown(): "restart" | "stop" | null {
    if (this.shutdownNotice === null) return null;
    return this.shutdownNotice.restartAnnounced ? "restart" : "stop";
  }
  /** Inbound frames buffered but not yet consumed (drop-pressure witness). */
  get inboundQueueLen(): number {
    return this.queue.length;
  }

  /** …and their BYTES — the measure the ceiling actually enforces, and the one that
   *  says whether a connection is falling behind. Published (G-27) so the condition
   *  is observable before it bites, instead of reconstructed after a close. */
  get inboundQueueBytes(): number {
    return this.queuedBytes;
  }

  // ENVELOPE-SEQ CONTINUITY (frame-loss detection) — the contract and the
  // false-positive trap (targeted frames carry no seq) live in the pure
  // `frame-seq.ts` module so they are unit-testable without a socket.
  private readonly seq = createSeqTracker();
  /** Total frames the gateway is known to have dropped on this connection. */
  get gapsObserved(): number {
    return this.seq.missingTotal;
  }
  /** Set by the owner (session) to receive loss reports. */
  onFrameGap: ((gap: SeqGap) => void) | null = null;

  private constructor(ws: WebSocket) {
    this.ws = ws;
  }

  /**
   * Connect and complete the Ed25519 handshake. Resolves once connect ok.
   *
   * A connection that cannot be made while the gateway's ANNOUNCED restart is still
   * awaited (restart-window.ts) is named for it: the refusal itself says nothing, and the
   * dispatch classifier reads the same marker a socket closed by the restart carries.
   */
  static connect(
    ...args: Parameters<typeof OpenClawConnection.connectOnce>
  ): Promise<OpenClawConnection> {
    return OpenClawConnection.connectOnce(...args).then(
      (connection) => {
        // A notice read during this very handshake keeps the window it opened.
        if (connection.gateway !== null && !connection.shutdownAnnounced) {
          restartWindows.connected(connection.gateway);
        }
        return connection;
      },
      (err: unknown) => {
        let awaited = false;
        try {
          awaited = restartWindows.pending(normalizeWsUrl(args[0]), Date.now());
        } catch {
          awaited = false;
        }
        // A handshake the gateway ANSWERED is not a gateway that is away: it keeps its
        // own text. The marker is read after the auth, scope and timeout rules
        // (core/dispatch-errors.ts), so it names only what would have been a disconnect
        // or nothing at all.
        if (awaited && err instanceof Error && !(err instanceof GatewayConnectRefusedError)) {
          throw new OpenClawError(`${err.message} [gateway_restarting]`);
        }
        throw err;
      },
    );
  }

  private static connectOnce(
    gatewayUrl: string,
    token: string,
    device: DeviceIdentity,
    promoteDeviceToken?: (
      token: string,
      issuedAtMs?: number,
    ) => Promise<"stored" | "unchanged" | "superseded">,
    /**
     * How many promotions this chain has already performed. 0 = a re-issued token
     * is persisted AND reconnected with; 1 = it is persisted ONLY, and this socket
     * is kept.
     *
     * Both halves matter. Without the cap a gateway that mints a fresh token on
     * every connect drives an unbounded connect->promote->connect chain. Without
     * the persist-at-depth-1 half, the second handshake's token was DROPPED: the
     * live socket worked, but Convex and `config.openclawToken` still held the
     * first one, so the next reconnect — and every media request, which reads the
     * operator token per call — used a superseded credential.
     */
    promotionDepth = 0,
    /**
     * TRUSTED-PROXY mode only. Present ⇒ this socket states WHO it acts for in the
     * upgrade headers, and the gateway resolves a per-identity user profile instead
     * of attributing everything to the single shared-token owner. Absent ⇒ token
     * mode, byte-for-byte the previous handshake.
     */
    identity?: GatewayIdentity,
    /** Gateway-side `gateway.auth.trustedProxy.userHeader`, when it is not the default. */
    userHeader?: string,
    /** Client capabilities beyond the defaults. `approvals` makes this socket a
     *  reviewer surface the gateway routes approvals to — see gateway-version-hint.ts
     *  for when a conversation's socket declares it. */
    extraCaps: readonly string[] = [],
  ): Promise<OpenClawConnection> {
    return new Promise((resolve, reject) => {
      let settled = false;
      // The identity headers are built BEFORE the socket so an unrepresentable value
      // rejects the promise instead of opening a socket that the gateway will refuse
      // with an opaque 403.
      let identityHeaders: Record<string, string>;
      try {
        identityHeaders = buildIdentityHeaders(identity, userHeader);
      } catch (err) {
        reject(
          err instanceof OpenClawError
            ? err
            : new OpenClawError((err as Error).message),
        );
        return;
      }
      // ping_interval=None equivalent: ws does not auto-ping unless we ask.
      const ws = new WebSocket(
        normalizeWsUrl(gatewayUrl),
        identity === undefined ? undefined : { headers: identityHeaders },
      );

      // The socket the upgrade ran on — `ws`'s public way to it. Read for `bytesRead`
      // alone (the silence watch), never written to.
      let upgradedSocket: { readonly bytesRead: number } | null = null;
      ws.once("upgrade", (response) => {
        upgradedSocket = response.socket;
      });

      const fail = (err: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(connectTimer);
        try {
          ws.terminate();
        } catch {
          /* socket may already be gone */
        }
        reject(
          err instanceof OpenClawError ? err : new OpenClawError(err.message),
        );
      };

      const connectTimer = setTimeout(
        () => fail(new OpenClawError("OpenClaw connect handshake timed out")),
        CONNECT_TIMEOUT_MS,
      );

      ws.once("error", (err: Error) => fail(err));
      // A shutdown ANNOUNCED while we are still connecting. The connection object
      // does not exist yet (it is built at hello-ok), so the notice has nowhere to
      // live but here — and without it a send that coincides with a restart reports
      // a generic disconnect instead of the restart the gateway just announced
      // (codex P2).
      let handshakeShutdown: ShutdownNotice | null = null;
      // A clean socket close DURING the handshake (a 'close' with no preceding
      // 'error') would otherwise wait out the 30s connect timer before /send fails.
      // Fail fast. After a successful connect, attachReader removeAllListeners drops
      // this, and `fail` is a no-op once settled — so it can only fire mid-handshake.
      ws.once("close", (code: number, reason: Buffer) => {
        // A refusal can land AFTER our connect request and BEFORE hello-ok, i.e.
        // before the steady-state reader (and its classifier) is installed. Name it
        // here too, or an auth rejection reads as a plain disconnect and sends the
        // operator hunting for a network fault (codex P2). Same rule as the
        // steady-state path: the reason is matched, never propagated.
        const end = classifyConnectionEnd({
          code,
          reasonText: reason?.toString?.() ?? "",
          shutdown: handshakeShutdown,
        });
        fail(
          new OpenClawError(
            "OpenClaw closed the socket during connect" +
              (end.kind === "connection_closed" ? "" : ` [${end.kind}]`),
          ),
        );
      });

      // Phase 1: await connect.challenge. Phase 2: await the connect response.
      // Promotion persists the server-issued device token before reconnecting.
      let phase: "challenge" | "connect" | "promotion" = "challenge";
      let droppedAfterHello = false;
      let connection: OpenClawConnection | null = null;
      let reqId = "";

      ws.on("message", (raw: RawData) => {
        // One decoder for every transport (W9/C4). Parsing here meant a frame that
        // parses to `null` flowed on to the first property read and threw out of this
        // callback — during the handshake, before any session exists to absorb it.
        const frame = decodeInboundFrame(raw, "openclaw-handshake-parse");
        // AFTER the hello-ok, BEFORE the reader exists (a device-token promotion is
        // awaited in between): whatever arrives now is dropped below, unseen by the
        // sequence tracker — whose first frame will then set its baseline past it. It
        // may be the `config.changed` that makes the hello-ok's own facts stale, so
        // the connection must not start by vouching for them.
        if (phase === "promotion") droppedAfterHello = true;
        if (frame === null) return; // unreadable frame: reported inside, then ignored
        // Read a shutdown notice in EITHER phase, before anything else can reject
        // the frame: the gateway broadcasts it to every connection, including one
        // still shaking hands, and the close that follows must be named for what it
        // is. Recorded, never consumed — the phase logic below runs unchanged.
        const handshakeNotice = readShutdownNotice(frame);
        if (handshakeNotice) {
          handshakeShutdown = handshakeNotice;
          console.log(
            `[openclaw] gateway announced a ${handshakeNotice.restartAnnounced ? "restart" : "stop"} DURING connect (restartExpectedMs=${
              handshakeNotice.restartExpectedMs ?? "none"
            })`,
          );
          return; // not the challenge nor our connect ack; keep waiting (or the close wins)
        }
        if (phase === "challenge") {
          const challenge = eventPayload(frame, "connect.challenge");
          if (challenge === null) {
            fail(new OpenClawError("OpenClaw did not send connect.challenge"));
            return;
          }
          const nonce = challenge.nonce;
          const ts = challenge.ts;
          if (
            typeof nonce !== "string" ||
            !nonce ||
            ts === undefined ||
            ts === null
          ) {
            fail(new OpenClawError("connect.challenge missing nonce or ts"));
            return;
          }
          let signedDevice: Record<string, unknown>;
          try {
            signedDevice = signChallenge(device, nonce, ts, token);
          } catch (err) {
            fail(
              new OpenClawError(
                `device signing failed: ${(err as Error).message}`,
              ),
            );
            return;
          }
          reqId = randomUUID();
          phase = "connect";
          ws.send(
            JSON.stringify({
              type: "req",
              id: reqId,
              method: "connect",
              params: {
                minProtocol: 3,
                maxProtocol: 4,
                client: {
                  id: CLIENT_ID,
                  version: CLIENT_VERSION,
                  platform: CLIENT_PLATFORM,
                  mode: CLIENT_MODE,
                },
                role: CLIENT_ROLE,
                scopes: DEFAULT_SCOPES,
                // OpenClaw token mode reads `token`; the hardened trusted-proxy
                // machine path reads `password`. Sending the same operator
                // credential in both protocol fields keeps old gateways compatible
                // without introducing a second stored secret.
                auth: { token, password: token },
                device: signedDevice,
                locale: "en-US",
                userAgent: "atrium-bridge/0.1.0",
                caps: ["agent-events", "tool-events", ...extraCaps],
              },
            }),
          );
          return;
        }
        if (phase !== "connect") return;
        // phase === "connect": expect the res for our connect request.
        if (frame.type !== "res" || frame.id !== reqId) {
          return; // ignore unrelated frames until our connect ack lands
        }
        if (frame.ok) {
          // hello-ok: server info is under `payload` (verified live: frame.payload
          // = {type:"hello-ok", protocol, server:{version,connId}, features,...}).
          const payload = (frame.payload ?? frame.result ?? {}) as Record<
            string,
            unknown
          >;
          const server = (payload.server ?? {}) as Record<string, unknown>;
          dbg(
            "connect hello-ok | server.version=",
            server.version ?? "?",
            "| connId=",
            server.connId ?? "?",
            "| role/scopes=",
            clip({ role: payload.role, scopes: payload.scopes }, 200),
          );
          const auth = (payload.auth ?? {}) as Record<string, unknown>;
          dbg("connect hello-ok metadata:", {
            payloadKeys: Object.keys(payload).sort(),
            authKeys: Object.keys(auth).sort(),
          });
          /**
           * Adopt THIS socket as the live connection. Extracted because the
           * handshake now has TWO ways of reaching it: the ordinary path, and a
           * device-token promotion that failed to persist. The hello-ok is already
           * in hand at both — the socket is authenticated and usable — so nothing
           * below may throw it away over a side-effect.
           */
          const finishConnection = (): void => {
            settled = true;
            clearTimeout(connectTimer);
            connection = new OpenClawConnection(ws);
            connection.rawSocket = upgradedSocket;
            connection.gateway = normalizeWsUrl(gatewayUrl);
            if (handshakeShutdown !== null) {
              connection.adoptShutdownNotice(handshakeShutdown);
            }
            // Capture the gateway version for the compat manifest (defensive:
            // an absent/non-string field leaves null -> conservative policy).
            connection.gatewayVersion =
              typeof server.version === "string" && server.version.length > 0
                ? server.version
                : null;
            // Capture the WS frame limit (policy.maxPayload) — the authoritative
            // inbound-attachment ceiling. Defensive: a non-number leaves null.
            const policy = (payload.policy ?? {}) as Record<string, unknown>;
            connection.maxPayload =
              typeof policy.maxPayload === "number" && policy.maxPayload > 0
                ? policy.maxPayload
                : null;
            connection.attachmentCeilings = readAttachmentCeilings(policy);
            connection.attachmentCeilingsVouched = true;
            connection.handshakeAt = Date.now();
            // A frame was dropped between the hello-ok and here: treated like a frame
            // gap — the ceilings are unknown, the roster epoch moves.
            if (droppedAfterHello) {
              connection.forgetAttachmentCeilings();
              connection.rosterEpoch += 1;
            }
            connection.maxBufferedBytes =
              typeof policy.maxBufferedBytes === "number" &&
              policy.maxBufferedBytes > 0
                ? policy.maxBufferedBytes
                : null;
            // The gateway ANNOUNCES what it emits (G-70). Read before the reader is
            // attached, and read defensively: `features` is a closed object upstream, but
            // this is the connect path and a diagnostic must never be able to fail it.
            // The sensor itself total-catches; this guard only keeps a malformed payload
            // from throwing on property access.
            const features = (payload.features ?? {}) as Record<string, unknown>;
            protocolDrift.observeAnnouncedEvents(features.events);
            connection.attachReader();
            // After the reader: the watch counts from the moment frames can be read.
            connection.startSilenceWatch(policy);
            resolve(connection);
          };

          // DEVICE-TOKEN PROMOTION. `auth.deviceToken` is the gateway handing back a
          // durable per-device token to replace the bootstrap one. It is NOT declared
          // by the pinned contract (2026.7.1 vendors no frames.ts at all; the field
          // appears first in 2026.7.2-beta.5), so against an older gateway it simply
          // never arrives and this whole path stays dormant — which is why the dormant
          // case is LOGGED rather than left silent: a promoter that is configured and
          // never fires is indistinguishable from a broken one otherwise.
          const issuedDeviceToken = auth.deviceToken;
          // Promote even when the value EQUALS the token we connected with, as long
          // as this chain has not promoted yet. The gateway handing back the same
          // string still means "this is now your device token", and only the
          // promotion records that PROVENANCE. Skipping it left the row marked
          // `provisioner`, so a later enrollment was free to replace a token the
          // gateway had actually paired — locking the bridge out. At depth >= 1 an
          // equal value is simply the one we just stored, so there is nothing left
          // to record.
          // TRUSTED-PROXY mode never promotes. The credential that authenticates
          // such a socket is the upgrade header, not a token: `auth.token` is not
          // even read, and the gateway refuses to be configured with a shared token
          // in this mode at all. Persisting the handed-back device token would still
          // be harmless, but RECONNECTING with it would open a second socket
          // presenting a credential the mode does not use — a reconnect bought for
          // nothing, on the one path where a failure costs a live turn. The device
          // token stays what it is: the token-mode credential, promoted in token mode.
          const promotable =
            identity === undefined &&
            promoteDeviceToken !== undefined &&
            typeof issuedDeviceToken === "string" &&
            issuedDeviceToken.length > 0 &&
            (promotionDepth === 0 || issuedDeviceToken !== token);
          if (promotable && typeof issuedDeviceToken === "string") {
            // The handshake is OVER — hello-ok is in hand — so its deadline has
            // done its job. Left armed, it can fire DURING the promotion (which
            // carries its own, shorter timeout), terminate a socket that is already
            // authenticated, and reject the connection before the promotion has
            // even answered; the tolerant catch below would then find `settled` and
            // be unable to keep anything.
            clearTimeout(connectTimer);
            phase = "promotion";
            // The gateway states WHEN it issued this token. Carried through so a
            // slower handshake cannot overwrite a newer token with an older one —
            // concurrent connections to the same gateway are each handed their own.
            const issuedAtMs =
              typeof auth.issuedAtMs === "number" ? auth.issuedAtMs : undefined;
            void promoteDeviceToken(issuedDeviceToken, issuedAtMs)
              .then((outcome) => {
                if (settled) return;
                // A SUPERSEDED promotion means a concurrent handshake already
                // stored a newer token. Reconnecting with ours would walk backwards
                // to a credential Convex has deliberately replaced; keep the socket
                // we have, which the gateway itself just authenticated.
                if (outcome === "superseded") {
                  finishConnection();
                  return;
                }
                // AT DEPTH 1 the token is now persisted and in memory; keep THIS
                // socket. Reconnecting again is what would be unbounded, and there
                // is nothing left to gain: we are already authenticated with the
                // very token we just stored.
                // Nothing to reconnect for when the token did not change, or when
                // this chain has already spent its one reconnect.
                if (promotionDepth >= 1 || issuedDeviceToken === token) {
                  finishConnection();
                  return;
                }
                settled = true;
                ws.removeAllListeners();
                ws.close(1000, "device token promoted");
                // Exactly TWO sockets at most: this reconnect may still persist a
                // token the gateway re-issues, but it can no longer reconnect.
                resolve(
                  OpenClawConnection.connect(
                    gatewayUrl,
                    issuedDeviceToken,
                    device,
                    promoteDeviceToken,
                    promotionDepth + 1,
                    identity,
                    userHeader,
                    extraCaps,
                  ),
                );
              })
              .catch((err: unknown) => {
                if (settled) return;
                // The hello-ok already succeeded: this socket is authenticated and
                // usable RIGHT NOW. Persisting the token is a side-effect on a
                // DIFFERENT system (Convex), and the write it performs is idempotent,
                // so it costs nothing to retry on the next connect. Failing the
                // connection here would trade a working gateway for a transient
                // outage of the credential store — the bridge must never do that.
                console.log(
                  "[openclaw] device token promotion failed; keeping the " +
                    "authenticated connection and retrying on the next connect: " +
                    (err instanceof Error ? err.message : String(err)),
                );
                finishConnection();
              });
            return;
          }
          if (promoteDeviceToken !== undefined) {
            dbg(
              "device token promotion configured but the gateway issued none",
              "| gatewayVersion=",
              server.version ?? "?",
              "| authKeys=",
              Object.keys(auth).sort(),
            );
          }
          finishConnection();
          return;
        }
        const error = (frame.error ?? {}) as Record<string, unknown>;
        dbg("connect FAILED (raw):", clip(frame, 1500));
        fail(
          new GatewayConnectRefusedError(
            `${(error.code as string) ?? "CONNECT_FAILED"}: ` +
              `${(error.message as string) ?? "OpenClaw connect failed"}`,
          ),
        );
      });
    });
  }

  /**
   * Swap the handshake listeners for the steady-state reader. Called once the
   * connect ack lands. The handshake `message` listener stays attached but is a
   * no-op afterwards (phase is "connect" and ids no longer match); we add the
   * authoritative reader here.
   */
  private attachReader(): void {
    this.ws.removeAllListeners("message");
    this.ws.removeAllListeners("error");
    this.ws.on("message", (raw: RawData) => this.onMessage(raw));
    this.ws.on("error", (err: Error) =>
      this.onClose(new OpenClawError(err.message)),
    );
    this.ws.on("close", (code: number, reason: Buffer) =>
      this.onClose(new OpenClawError("OpenClaw Gateway connection closed"), {
        code,
        // Decoded HERE and consumed HERE: the classification needs the text
        // (`1008` alone cannot tell a slow consumer from a refused device), and
        // only the derived code leaves this call.
        reasonText: reason?.toString?.() ?? "",
      }),
    );
  }

  private onMessage(raw: RawData): void {
    let frame: Record<string, unknown>;
    // The WIRE size, measured before parsing: what the queue actually costs in
    // memory is the frame's bytes, not the fact that it is one frame.
    const wireBytes =
      typeof (raw as { length?: unknown }).length === "number"
        ? (raw as unknown as { length: number }).length
        : 0;
    // THE SHARED SOCKET. Every chat rides this connection, so an unreadable frame that
    // threw out of the callback took all of them with it — and said nothing.
    const decoded = decodeInboundFrame(raw, "openclaw-ws-parse");
    if (decoded === null) {
      // Unreadable frame: reported inside, then dropped. It may have been an append of a
      // live reply, and nothing in it says which run: every baseline of this socket is
      // retired, so the next append re-reads instead of extending a prefix with a hole.
      this.liveText.invalidate();
      // …and it may as well have been a `config.changed`: what a frame gap forgets.
      this.rosterEpoch += 1;
      this.forgetAttachmentCeilings();
      return;
    }
    frame = decoded;
    // Proof of life for the silence watch: any event or response frame, the gateway's
    // `tick` included — what its own clients count (protocol-client.ts handleMessage).
    if (frame.type === "event" || frame.type === "res") {
      this.silenceWatch?.noteInbound();
      // Its bytes are accounted for: only bytes read AFTER it are a frame in flight.
      this.rawBytesSeen = this.rawSocket?.bytesRead ?? this.rawBytesSeen;
    }
    // DEV-ONLY ground-truth frame capture (see captureFrame): the FULL untruncated
    // frame exactly as received — fixture + version-diagnosis material. No-op unless
    // OPENCLAW_CAPTURE_FRAMES is set (never in prod: frames may carry content).
    captureFrame(this.captureConnection, frame, this.captureRedactor);
    // ANNOUNCED SHUTDOWN — recorded here, at connection scope, because that is
    // what it describes: every session on this socket is about to lose it. The
    // frame is then queued UNCHANGED like any other (observe-only: the normalizer
    // still ignores it, and the drift detector still sees it), so this adds a
    // reading without removing one.
    const notice = readShutdownNotice(frame);
    if (notice) {
      this.noteShutdown(notice);
      console.log(
        `[openclaw] gateway announced a ${notice.restartAnnounced ? "restart" : "stop"} (restartExpectedMs=${
          notice.restartExpectedMs ?? "none"
        })`,
      );
    }
    if (frame.type === "res") {
      const id = String(frame.id);
      // Guarded: `clip` serializes and redacts the whole response, so it only runs when
      // the line is actually written.
      if (debugOn()) {
        dbg(
          "res <-",
          id,
          frame.ok ? "ok" : "ERR " + clip(frame.error, 300),
          frame.ok ? clip(frame.result, 400) : "",
        );
      }
      const pending = this.pending.get(id);
      if (pending) {
        this.pending.delete(id);
        clearTimeout(pending.timer);
        pending.resolve(frame as unknown as ResponseFrame);
      }
      return; // acks are correlated, never forwarded to the inbound consumer
    }
    // Envelope-seq continuity: a hole means the gateway dropped frames destined
    // for US (slow-consumer protection). Report and keep going — the frames that
    // DID arrive are valid, so a loss must never interrupt the stream.
    const gap = this.seq.observe(frame);
    if (gap !== null) {
      console.warn(
        `[openclaw] frame gap: ${gap.missing} frame(s) lost (expected ${gap.expected}, received ${gap.received})`,
      );
      try {
        this.onFrameGap?.(gap);
      } catch {
        /* a loss report must never break the receive loop */
      }
      // The roster cached here is a projection of the gateway's config, and the frame
      // lost may have been its `config.changed` (sent `dropIfSlow`): the epoch moves,
      // here where both the sequence tracker and the epoch live. Free — no request.
      this.rosterEpoch += 1;
      // …and the per-attachment ceilings, for the same reason.
      this.forgetAttachmentCeilings();
      // The frame lost may have been an APPEND of a live reply (2026.9.7): a hole in the
      // envelope says nothing about which run, so every baseline is retired BEFORE this
      // frame is projected — an append now re-reads rather than skipping the lost text.
      this.liveText.invalidate();
    }
    // APPEND-ONLY LIVE TEXT (OpenClaw 2026.9.7+): restore the cumulative `message` /
    // `data.text` the gateway now sends once per socket, BEFORE any reader — the
    // capture above keeps the raw wire. Identity on a gateway that sends it every time.
    const projected = this.liveText.project(frame);
    frame = projected.frame;
    if (projected.gap !== null) this.onLiveTextGap(projected.gap);
    // The queue holds the REBUILT frame, so it is weighed as one: a small append that came
    // in as a few bytes leaves carrying the whole reply so far. Counting the wire bytes
    // alone let a stalled consumer of a long reply hold many cumulative snapshots while
    // MAX_INBOUND_BYTES saw only the fragments. The projection reports the text it added,
    // carried forward per delta (O(delta), no re-serialisation). Queued snapshots of one
    // run are NOT coalesced: the normalizer reads each frame as an event in its own right
    // (seq dedup, the finishing grace that slides on every write, the recovery revocation
    // in applyVisible), so dropping intermediates would change a reading, not just its
    // cost — and overflow already has its safe failure, the close plus transcript recovery.
    const queuedBytes = wireBytes + projected.addedBytes;
    // `config.changed` (config-changed.ts) is reported to the roster policy, then queued
    // UNCHANGED like any other frame (observe-only: the normalizer drops it, the drift
    // sensor sees it) — the same treatment as the shutdown notice above.
    // `chat.metadata.changed` saying the model catalogue may have changed
    // (chat-metadata-changed.ts) invalidates the same projection: it is reported to the
    // same policy as a `config.changed`, under its own name, and queued unchanged too.
    const configRevision = readConfigChanged(frame);
    // A persisted config revision may have moved the attachment limit (see the field).
    if (configRevision !== null) this.forgetAttachmentCeilings();
    const metadataChanged = configRevision === null ? readChatMetadataChanged(frame) : null;
    const configChanged: ConfigChangedNotice | null =
      configRevision ??
      (metadataChanged?.modelCatalogStale === true
        ? { hash: null, origin: "chat.metadata.changed" }
        : null);
    if (configChanged !== null) {
      // The roster is a projection of the config that just changed: invalidated here,
      // with the frame-gap case above, so every invalidation lives in one place.
      this.rosterEpoch += 1;
      for (const listener of [...this.configChangedListeners]) {
        try {
          listener(configChanged);
        } catch {
          /* a notification must never break the receive loop */
        }
      }
    }
    // A session's visibility or members changed (session.sharing): reported, then queued
    // unchanged like the notices above.
    const sharedKey = readSessionSharingKey(frame);
    if (sharedKey !== null) {
      for (const listener of [...this.sessionSharingListeners]) {
        try {
          listener(sharedKey);
        } catch {
          /* a notification must never break the receive loop */
        }
      }
    }
    // Raw inbound frame: the diagnosis + first-fixture material for the harness.
    if (debugOn()) dbg("frame <-", clip(frame));
    // A run another socket carries in full (a participant's, speaker-pool.ts): its
    // frames come through injectFrame, in THAT socket's order. The copies arriving
    // here natively are dropped — AFTER the sequence tracker, which counts them —
    // or the consumer would see the run twice, and the two sockets' orders mixed.
    const foreignRun = eventRunId(frame as GatewayFrame);
    if (foreignRun !== null && this.runsCarriedElsewhere.has(foreignRun)) return;
    this.push(frame as GatewayFrame, queuedBytes);
  }

  /** Runs whose frames reach this connection's consumer only via injectFrame. */
  private readonly runsCarriedElsewhere = new Set<string>();

  /** This socket's live-text baselines (live-text-baseline.ts). Socket-owned on
   *  purpose: the gateway keeps one receipt chain per socket, so a baseline is only
   *  meaningful on the socket that received it. */
  private readonly liveText = new LiveTextBaselines();
  /** Re-reads of a run's in-flight text after a missing baseline, bounded per run. */
  private readonly liveTextRereads = new Map<
    string,
    { inFlight: boolean; count: number; lastAt: number }
  >();

  /**
   * A delta arrived with no baseline: this side lost a frame the gateway sent. The
   * Control UI reconnects (ui/src/api/gateway-chat-events.ts:59-74); a conversation
   * socket cannot be dropped mid-turn for that, so the run's in-flight text is RE-READ
   * instead (`chat.history` → `inFlightRun`, src/gateway/chat-abort.ts:335-405 at
   * v2026.9.7) and handed to the consumer as a snapshot of that run.
   *
   * The re-read never becomes a baseline to append to: a delta still queued on the
   * gateway when it answered would be counted twice, and a reply grown by a duplicated
   * fragment is a shrink Convex refuses when the true final arrives. Until the gateway
   * sends a real snapshot (the final always is one), each further gap re-reads again —
   * one at a time, spaced, and a bounded number of times per run.
   */
  private onLiveTextGap(gap: LiveTextGap): void {
    const now = Date.now();
    const state = this.liveTextRereads.get(gap.runId) ?? {
      inFlight: false,
      count: 0,
      lastAt: 0,
    };
    if (state.count === 0 && !state.inFlight) {
      console.warn(
        `[openclaw] live-text baseline missing (stream=${gap.stream}, run=${gap.runId}) — re-reading the in-flight text`,
      );
    }
    if (
      gap.stream !== "chat" ||
      state.inFlight ||
      state.count >= OpenClawConnection.LIVE_TEXT_REREAD_MAX ||
      now - state.lastAt < OpenClawConnection.LIVE_TEXT_REREAD_SPACING_MS
    ) {
      this.liveTextRereads.set(gap.runId, state);
      return;
    }
    state.inFlight = true;
    state.count += 1;
    state.lastAt = now;
    this.liveTextRereads.set(gap.runId, state);
    if (this.liveTextRereads.size > 64) {
      const oldest = this.liveTextRereads.keys().next().value;
      if (oldest !== undefined && oldest !== gap.runId) this.liveTextRereads.delete(oldest);
    }
    this.request(
      "chat.history",
      chatHistoryParams({ sessionKey: gap.sessionKey, limit: 1 }, this.gatewayVersion),
      10_000,
    )
      .then((res) => {
        const run = (res.payload as { inFlightRun?: unknown } | undefined)?.inFlightRun;
        if (typeof run !== "object" || run === null) return;
        const { runId, text } = run as { runId?: unknown; text?: unknown };
        // An empty tail is the stream's too: everything said so far is recorded.
        const tail = liveTextIsTail(this.gatewayVersion);
        if (runId !== gap.runId || typeof text !== "string" || (text === "" && !tail)) return;
        // A real snapshot that arrived meanwhile is newer than this read.
        if (this.liveText.hasChatBaseline(gap.runId)) return;
        // …and a run that ended meanwhile is over: its in-flight text is history, and a
        // `delta` after its terminal would reopen a turn that is closing.
        if (this.liveText.hasEnded(gap.runId)) return;
        if (this.runsCarriedElsewhere.has(gap.runId)) return;
        const snapshot: GatewayFrame = {
          type: "event",
          event: "chat",
          payload: {
            runId: gap.runId,
            sessionKey: gap.sessionKey,
            state: "delta",
            deltaText: "",
            message: { role: "assistant", content: [{ type: "text", text }] },
            // From 2026.10.33 `inFlightRun.text` is the stream's tail
            // (src/gateway/chat-inflight-snapshot.ts `projectInFlightRunSnapshot`), and the
            // Control UI replaces its stream with it (ui/src/pages/chat/chat-history-stream.ts
            // `replaceChatStream`): the text it relays replaces the bubble's, shorter or not.
            ...(tail ? { replace: true } : {}),
          },
        };
        // Weighed like any frame: an in-flight text can be large, and several runs'
        // re-reads must not grow the queue past MAX_INBOUND_BYTES unseen.
        this.push(snapshot, Buffer.byteLength(JSON.stringify(snapshot), "utf8"));
      })
      .catch(() => {
        /* best effort: the run's final frame carries the whole text anyway */
      })
      .finally(() => {
        state.inFlight = false;
      });
  }

  private static readonly LIVE_TEXT_REREAD_MAX = 8;
  private static readonly LIVE_TEXT_REREAD_SPACING_MS = 2_000;

  /** From now on, `runId`'s native frames are dropped: another socket carries it. */
  carryRunElsewhere(runId: string): void {
    this.runsCarriedElsewhere.add(runId);
  }

  /** `runId`'s native frames are this connection's own again. */
  releaseRun(runId: string): void {
    this.runsCarriedElsewhere.delete(runId);
  }

  /**
   * Ceiling on frames buffered but not yet consumed.
   *
   * Unbounded, this queue is the bridge's own version of the gateway's slow-consumer
   * problem: a consumer that falls behind grows it until the process dies, taking
   * every session with it. Closing instead is the SAFE failure — the reconnect plus
   * transcript recovery already exist and are exercised, whereas an out-of-memory
   * kill loses everything in flight.
   */
  private static readonly MAX_INBOUND_QUEUE = 10_000;
  /**
   * …and a BYTE ceiling, which is the one that actually protects the process
   * (codex P1). A frame cap alone is not a memory bound: the gateway admits frames
   * up to `maxPayload` (25 MiB live), so ten thousand large ones are gigabytes of
   * retained JSON — an out-of-memory kill in exactly the scenario this guard exists
   * for. Whichever ceiling is reached first closes the connection.
   */
  private static readonly MAX_INBOUND_BYTES = 128 * 1024 * 1024;
  private queuedBytes = 0;

  private push(frame: GatewayFrame, wireBytes = 0): void {
    // A CLOSED connection accumulates nothing. Frames keep arriving for a moment
    // after we close (the socket takes time to tear down), and queueing them would
    // quietly rebuild the backlog we just dropped.
    if (this.closed) return;
    if (this.waiter) {
      const w = this.waiter;
      this.waiter = null;
      w(frame);
      return;
    }
    if (
      this.queue.length >= OpenClawConnection.MAX_INBOUND_QUEUE ||
      this.queuedBytes + wireBytes >= OpenClawConnection.MAX_INBOUND_BYTES
    ) {
      console.error(
        `[openclaw] inbound queue overflow (${this.queue.length} frames, ${this.queuedBytes} bytes) — closing the connection; recovery re-reads the transcript`,
      );
      this.overflowClosing = true;
      // DROP what is queued before closing (codex P2): `frames()` shifts from this
      // queue before it checks `closed`, so leaving it full means the consumer keeps
      // normalizing and writing for a long time instead of ending the turn and
      // letting transcript recovery take over — the very thing the close is for.
      this.queue.length = 0;
      this.queuedBytes = 0;
      try {
        this.ws.close(1013, "inbound overflow");
      } catch {
        /* the socket may already be gone; onClose still runs below */
      }
      this.onClose(new OpenClawError("inbound queue overflow"));
      return;
    }
    this.queuedBytes += wireBytes;
    this.queue.push({ frame, bytes: wireBytes });
  }

  private onClose(
    err: Error,
    socket?: { code?: number; reasonText?: string },
  ): void {
    if (this.closed) {
      return;
    }
    this.closed = true;
    // The one exit of every close: the watch never outlives its socket.
    this.stopSilenceWatch();
    const closedListeners = [...this.closedListeners];
    this.closedListeners.clear();
    this.configChangedListeners.clear();
    this.sessionSharingListeners.clear();
    for (const listener of closedListeners) {
      try {
        listener();
      } catch {
        /* a disposal must never break the close path */
      }
    }
    // Name the end ONCE, at the moment it happens: the announced-shutdown notice
    // and the close code are both gone afterwards, and a turn still in flight is
    // about to be attributed a cause.
    this.connectionEnd = this.overflowClosing
      ? {
          kind: "inbound_overflow" as const,
          restartExpectedMs: null,
          reasonPresent: true,
        }
      : // An ANNOUNCED end keeps its name even when the socket then went quiet instead
        // of closing: the gateway said what it was doing.
        this.silenceClosing && this.shutdownNotice === null
        ? {
            kind: "inbound_silence" as const,
            restartExpectedMs: null,
            reasonPresent: false,
          }
        : classifyConnectionEnd({
            code: socket?.code ?? null,
            reasonText: socket?.reasonText ?? null,
            shutdown: this.shutdownNotice,
          });
    // The name must survive EVERY exit, not just a turn already streaming: a close
    // landing while we await the `chat.send` ack rejects the pending request, and
    // that rejection is what the dispatch path classifies. Appending the kind to
    // the message (the generic phrase kept intact, so the existing classifier still
    // recognizes a disconnect) is how the name reaches it — codex P2.
    this.closeError =
      this.connectionEnd.kind === "connection_closed"
        ? err
        : new OpenClawError(`${err.message} [${this.connectionEnd.kind}]`);
    if (this.connectionEnd.kind !== "connection_closed") {
      // Operator line, SOC2-safe: the derived KIND and counters, never the
      // gateway's reason text. The buffer ceiling rides along on a slow-consumer
      // close because that is the number the condition is measured against.
      console.log(
        `[openclaw] connection ended: ${this.connectionEnd.kind}` +
          ` (wsCode=${socket?.code ?? "?"}` +
          `${
            this.connectionEnd.kind === "slow_consumer"
              ? `, maxBufferedBytes=${this.maxBufferedBytes ?? "unknown"}, inboundQueueLen=${this.queue.length}`
              : ""
          }` +
          `${
            this.connectionEnd.restartExpectedMs !== null
              ? `, restartExpectedMs=${this.connectionEnd.restartExpectedMs}`
              : ""
          })`,
      );
    }
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(this.closeError);
    }
    this.pending.clear();
    if (this.waiter) {
      const w = this.waiter;
      this.waiter = null;
      w(null); // unblock the inbound consumer so frames() terminates
    }
    try {
      this.ws.terminate();
    } catch {
      /* already gone */
    }
  }

  /**
   * Async iterator over inbound (non-ack) gateway frames. Terminates when the
   * socket closes. Consume in a `for await` loop in the run-manager.
   */
  async *frames(): AsyncGenerator<GatewayFrame> {
    while (true) {
      const buffered = this.queue.shift();
      if (buffered !== undefined) {
        // Consumed: it no longer counts against the backlog ceiling.
        this.queuedBytes -= buffered.bytes;
        if (this.queuedBytes < 0) this.queuedBytes = 0;
        yield buffered.frame;
        continue;
      }
      if (this.closed) {
        return;
      }
      const next = await new Promise<GatewayFrame | null>((resolve) => {
        this.waiter = resolve;
      });
      if (next === null) {
        return; // closed while waiting
      }
      yield next;
    }
  }

  /** Send a request and await its correlated response (rejects on error/!ok). */
  request(
    method: string,
    params: Record<string, unknown>,
    timeoutMs: number = DEFAULT_REQUEST_TIMEOUT_MS,
  ): Promise<ResponseFrame> {
    if (this.closed) {
      return Promise.reject(
        this.closeError ?? new OpenClawError("connection is closed"),
      );
    }
    // Log method + sessionKey ONLY — never params.message (the user text = PHI).
    dbg(
      "req ->",
      method,
      "| key=",
      clip(params.sessionKey ?? params.key ?? "", 90),
    );
    return new Promise<ResponseFrame>((resolve, reject) => {
      const id = randomUUID();
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new OpenClawError(`${method} timed out`));
      }, timeoutMs);
      this.pending.set(id, {
        resolve: (frame) => {
          if (frame.ok === false) {
            const error = frame.error ?? {};
            reject(
              new GatewayAnsweredError(
                `${error.code ?? "REQUEST_FAILED"}: ${error.message ?? method + " failed"}`,
                error.details,
                error.code ?? null,
              ),
            );
            return;
          }
          resolve(frame);
        },
        reject,
        timer,
      });
      try {
        this.ws.send(JSON.stringify({ type: "req", id, method, params }));
      } catch (err) {
        this.pending.delete(id);
        clearTimeout(timer);
        reject(new OpenClawError((err as Error).message));
      }
    });
  }

  /**
   * Hand this connection's consumer a frame that arrived on ANOTHER socket.
   *
   * One use: a participant's turn sent from their own socket in trusted-proxy mode
   * (speaker-pool.ts). Upstream delivers a run's tool-stream frames only to the
   * socket that called chat.send, so that socket carries the WHOLE run here, in its
   * own order, and this socket drops its native copies (carryRunElsewhere). Bypasses
   * the sequence tracker on purpose: the frame's envelope seq belongs to the other
   * socket's sequence and would read as a gap here.
   *
   * Counted against MAX_INBOUND_BYTES like any frame read off this socket: a tool
   * result can be as large as the gateway's maxPayload, and a forward that weighed
   * nothing would let a few of them grow this queue past the ceiling unseen.
   */
  injectFrame(frame: GatewayFrame): void {
    this.push(frame, Buffer.byteLength(JSON.stringify(frame), "utf8"));
  }

  get isClosed(): boolean {
    return this.closed;
  }

  /** Cleanly close the socket and reject any in-flight requests. */
  close(): void {
    this.onClose(new OpenClawError("connection closed by bridge"));
  }
}

/** The runId an EVENT frame belongs to, or null (acks, run-less events). */
export function eventRunId(frame: GatewayFrame): string | null {
  if (frame.type !== "event") return null;
  const payload = frame.payload as { runId?: unknown; message?: { __openclaw?: { runId?: unknown } } } | undefined;
  // A transcript row may carry its run only in its own metadata (a tool row,
  // `message.__openclaw.runId`): it belongs to that run all the same — forwarded with it from
  // a participant's socket, its native copy dropped here (codex 0.106.0 pass 5).
  const runId =
    payload?.runId ?? (frame.event === "session.message" ? payload?.message?.__openclaw?.runId : undefined);
  return typeof runId === "string" && runId.length > 0 ? runId : null;
}

/**
 * Build the OpenClaw idempotencyKey for a send (mirror of the Python helper):
 * sha256("<sessionKey>|<clientMessageId>") so an at-least-once dispatch from
 * Convex never produces a duplicate gateway send.
 */
export async function idempotencyKey(
  sessionKey: string,
  clientMessageId: string | null | undefined,
): Promise<string> {
  if (!clientMessageId) {
    return `webchat-${randomUUID()}`;
  }
  const digest = createHash("sha256")
    .update(`${sessionKey}|${clientMessageId}`)
    .digest("hex");
  return `webchat-${digest}`;
}
