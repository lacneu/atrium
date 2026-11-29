// Convex schema for the Atrium bridge.
//
// Design invariants (load-bearing):
//   - Convex stores non-secret metadata in the clear. Gateway CREDENTIALS
//     (operator token, Ed25519 device identity, Hermes API key) are stored
//     ENCRYPTED at rest (AES-256-GCM, lib/crypto) in the `instanceSecrets`
//     table — NEVER as plaintext, and NEVER returned to the browser (only the
//     bridge fetches the decrypted form server-side). The master key lives in
//     the Convex deployment env (`ATRIUM_SECRET_KEY`), not the DB. The
//     bridge↔Convex shared secret and OpenClaw filesystem paths still never
//     live in any table here.
//   - Reactivity is driven entirely by this DB: the bridge writes normalized
//     events into `messages` / `messageParts` and assistant-ui re-renders.
//   - Per-user access control is enforced in functions (queries/mutations),
//     not by the schema; the indexes below exist so those scoped queries are
//     cheap (e.g. `by_user`, `by_chat`).

import { defineSchema, defineTable } from "convex/server";
import { v } from "convex/values";
import { authTables } from "@convex-dev/auth/server";
import { instanceConfigValidator } from "./lib/instanceConfig";
import { snapshotRegressionValidator } from "./lib/snapshotRegression";
import { rowBlockValidator, transcriptPositionValidator } from "./lib/transcriptContent";
import {
  agentRequestAnswerValidator,
  agentRequestApprovalValidator,
  agentRequestCredentialValidator,
  agentRequestKindValidator,
  agentRequestQuestionValidator,
  agentRequestSourceValidator,
  agentRequestStatusValidator,
  approvalDecisionValidator,
} from "./lib/agentRequests";
import {
  encryptedSecretValidator,
  secretFieldValidator,
  secretSourceValidator,
} from "./lib/crypto/convexValidator";

// A single normalized message part. assistant-ui's `convertMessage` maps these
// onto ThreadMessageLike content parts:
//   - tool      -> { type: "tool-call", toolName, args, result }
//   - media     -> { type: "file"/"image", mimeType, data: <storage url> }
//   - file      -> { type: "file", mimeType, data: <storage url> }
//   - reasoning -> { type: "reasoning", text }
export const messagePart = v.union(
  v.object({
    kind: v.literal("tool"),
    name: v.string(),
    // Lifecycle phase emitted by the normalizer (e.g. "start", "running",
    // "done"). Free-form string to stay forward-compatible with OpenClaw.
    phase: v.string(),
    input: v.optional(v.any()),
    output: v.optional(v.any()),
    // PROJECTION `on`: a card rebuilt from transcript rows whose arguments / result the row's
    // content budget left out — the size they had, shown like a live part over the read cap
    // (convex/messages.ts `inputOmitted`/`outputOmitted`; codex review 11).
    inputOmittedBytes: v.optional(v.number()),
    outputOmittedBytes: v.optional(v.number()),
    // PROJECTION `on`: the arguments came from a transcript row, not the live stream. The
    // tool card then masks them AT DISPLAY exactly as the Control UI masks history
    // (ui/src/lib/browser-redact.ts; src/chat/toolActivityView.ts `toolCardDisplay`, codex
    // review 15). A live part never carries it: it shows as the gateway sent it.
    inputFromTranscript: v.optional(v.boolean()),
    // Provider tool-call id (OpenClaw native; Hermes synthetic) — the addPart
    // UPSERT key, so a start and its completed collapse into ONE part. Absent
    // on legacy parts and the `message` pseudo-tool (append-only path).
    toolCallId: v.optional(v.string()),
    // The call this one ran INSIDE (a tool called from a code-mode `exec`'s code): the live
    // frame's `parentToolCallId`, the Control UI's nesting key (src/chat/tool-call-grouping.ts
    // `groupToolCalls`). Optional: an older bridge sends none.
    parentToolCallId: v.optional(v.string()),
    // UTF-16 offset into the message's visible text at the moment the sink
    // emitted this part — anchors the tool inside the narrative flow (the
    // ChatGPT-style interleaved rendering). Absent = un-anchored (legacy /
    // delivery runs) -> grouped-block rendering.
    textOffset: v.optional(v.number()),
    // THE GATEWAY'S RISK VERDICT on this tool's OUTPUT (Hermes `tool.output_risk`).
    // Attached to the card the verdict is ABOUT rather than to a notice of its own, so a
    // reader who looks at the tool sees what was found in its result.
    //
    // Content-free BY CONSTRUCTION, and verified rather than assumed: a "finding" is a
    // pattern IDENTIFIER or an `invisible_unicode_U+XXXX` label — upstream's scanner
    // appends `pid`, never the matched text. `redacted` says the gateway itself removed
    // something before the model saw it.
    risk: v.optional(
      v.object({
        level: v.string(),
        findings: v.array(v.string()),
        redacted: v.boolean(),
      }),
    ),
  }),
  v.object({
    kind: v.literal("media"),
    storageId: v.id("_storage"),
    filename: v.string(),
    mimeType: v.string(),
  }),
  v.object({
    kind: v.literal("file"),
    storageId: v.id("_storage"),
    filename: v.string(),
    mimeType: v.string(),
  }),
  // Prose that is NOT the reply, of two natures (0.103.0 — `nature`, the explicit
  // discriminant; ABSENT on every part written before it, and those parts were all
  // `commentary`: Hermes `message.interim`):
  //   - `commentary`: the agent's WORK NOTES between its actions (Hermes `message.interim`,
  //     OpenClaw's live preamble items) — always shown, as the Control UI shows them;
  //   - `thinking`: the MODEL's reasoning (Hermes `message.complete.reasoning`; OpenClaw's
  //     lives in its transcript rows, `transcriptRowReasoning`, read one row at a time —
  //     messages.ts `getRowReasoning`) — stored ONLY for a conversation that shows its
  //     reasoning (lib/reasoningDisplay.ts), never in an export, a fork, the API, a search,
  //     a notification or a spoken reply.
  v.object({
    kind: v.literal("reasoning"),
    text: v.string(),
    nature: v.optional(v.union(v.literal("thinking"), v.literal("commentary"))),
    // A LIVE work note (an OpenClaw preamble item): a digest of its item id, the upsert
    // key, and the identity the row that later persists it carries (bridge
    // transcript-rows.ts `streamSegmentEntryId`).
    itemKey: v.optional(v.string()),
    // Its place in the narrative (like a tool part's): the reply's length when it landed.
    textOffset: v.optional(v.number()),
    // A reasoning cut at write to the message's reasoning budget (convex/stream.ts
    // `MESSAGE_THINKING_BYTES`): only its first part is kept, and the reader is told so.
    textCapped: v.optional(v.literal(true)),
  }),
  // A work-plan update (the builtin `update_plan` tool of GPT-5-family runs):
  // the model's ordered step list with per-step status. One part PER update —
  // the CURRENT one is the part of greatest `stamp` (lib/planOrder.ts), not the
  // last row written, and the sequence lets the UI stream progress live.
  // Compact + bounded at write time (core/plan-part.ts).
  v.object({
    kind: v.literal("plan"),
    steps: v.array(
      v.object({
        step: v.string(),
        status: v.union(
          v.literal("pending"),
          v.literal("in_progress"),
          v.literal("completed"),
        ),
      }),
    ),
    explanation: v.optional(v.string()),
    // TRUE when this update was INFERRED, not read from the wire: delivery
    // runs (sub-agent announce / task delivery) carry no tool frames, so an
    // update_plan there only proves "the plan moved" — the bridge advances
    // the last known plan one step per call (stream.advancePlanPart) and the
    // UI labels the progression as estimated.
    estimated: v.optional(v.boolean()),
    // WHEN THE CAUSE HAPPENED: the bridge's clock (SECONDS, wall clock — bridge
    // session.ts `Clock`) at the moment it received the gateway frame behind
    // this update, NOT when the write landed. A retried write re-posts its
    // original stamp, so a clear whose first POST was lost and which replays
    // after a newer run posted a plan arrives last while being older, and the
    // reader keeps the newer plan (lib/planOrder.ts). Ordering only compares two
    // of them; `usablePlanStamp` is the one place it is read as a Unix time, to
    // catch a stamp posted in the wrong unit. Absent on rows written before this
    // existed, and on an older bridge's — on their own those order by arrival,
    // and mixed with stamped rows they inherit the greatest stamp before them.
    stamp: v.optional(v.number()),
  }),
  // A gateway cron job the agent CREATED/UPDATED/REMOVED during this turn (a
  // successful `cron` tool mutation, parsed by the bridge — core/cron-part.ts).
  // Compact + bounded by construction: enough for the thread's "Crons" section
  // and the right-panel detail header; the LIVE job state is re-fetched from
  // the gateway on demand (Settings actions), never from this snapshot.
  v.object({
    kind: v.literal("cron"),
    op: v.union(
      v.literal("created"),
      v.literal("updated"),
      v.literal("removed"),
      // The scheduler converged and changed NOTHING: a declarative `add` whose
      // job already matched, or a `remove` that found none. Upstream does not
      // throw for either, so without this the card claimed a creation or a
      // deletion that never happened.
      v.literal("unchanged"),
    ),
    jobId: v.optional(v.string()),
    name: v.optional(v.string()),
    enabled: v.optional(v.boolean()),
    schedule: v.optional(v.string()),
    message: v.optional(v.string()),
    deliveryMode: v.optional(v.string()),
    agentId: v.optional(v.string()),
    nextRunAtMs: v.optional(v.number()),
  }),
  // The GATEWAY compacted this session's context during the turn (older history
  // summarized to fit the model window). Provider-neutral, content-free: the
  // detection phase ("preflight" = before the model call, detected by session-id
  // rotation; "midturn" = the run was abandoned + replayed for compaction) and
  // the detection timestamp — never the summary text. Rendered as the user-facing
  // "context was optimized" marker on the message (always visible, not a tool
  // detail — it explains why the agent may have lost older conversation detail).
  v.object({
    kind: v.literal("compaction"),
    phase: v.string(),
    at: v.number(),
    // WHY the gateway compacted, from its own `session.operation` account
    // (W2 / G-09) — ALLOWLISTED by the bridge before it gets here (the upstream
    // failure path carries arbitrary error text). ABSENT means the cause is
    // UNKNOWN: the event is broadcast `dropIfSlow`, so a slow consumer simply
    // never receives it — and the marker must then say nothing about the cause
    // rather than imply a pre-emptive threshold compaction.
    reason: v.optional(v.string()),
  }),
  // The run behind this bubble was answered by ANOTHER MODEL than the one selected
  // (`active`), or the session is back on its selected one (`cleared`) — the gateway's
  // own statement, made after the run's work. `model` is the name the marker prints
  // (the active model, or the selected one once cleared), `selected` the model that was
  // asked for while a fallback holds. Model names only — a config-class `provider/model`
  // slug, bounded at write — never the provider's reasons. At most one per bubble.
  v.object({
    kind: v.literal("model_fallback"),
    state: v.union(v.literal("active"), v.literal("cleared")),
    model: v.string(),
    selected: v.optional(v.string()),
    at: v.number(),
  }),
  // A STATUS NOTICE the gateway sent beside this bubble's answer (a `chat` final whose
  // blocks are all marked `openclawStatusNotice`: a usage line, a diagnostic). The
  // gateway's own sentence, shown as a notice line — never part of the answer's text.
  // Sanitized and bounded by the bridge, bounded again at write; a few per bubble.
  v.object({
    kind: v.literal("gateway_notice"),
    text: v.string(),
    at: v.number(),
  }),
  // Provenance report (provenance/v1, docs/PROVENANCE_CONTRACT.md): what a
  // gateway context-injecting plugin (conversational memory / document RAG)
  // fed the LLM for THIS turn. Emitted by the plugin on its gateway-scoped
  // agent-event stream, validated + bounded by the bridge before ingest
  // (bridge core/provenance.ts), re-validated by this union. `pluginId` is
  // stamped by the GATEWAY (authenticated emitter), never plugin-declared.
  v.object({
    kind: v.literal("provenance"),
    v: v.number(),
    pluginId: v.string(),
    source: v.string(),
    group: v.union(v.literal("memory"), v.literal("documents")),
    injected: v.optional(
      v.object({
        chars: v.optional(v.number()),
        position: v.optional(v.string()),
        truncated: v.optional(v.boolean()),
      }),
    ),
    retrieval: v.optional(
      v.object({
        route: v.optional(v.string()),
        bank: v.optional(v.string()),
        collections: v.optional(v.array(v.string())),
        lightragMode: v.optional(v.string()),
      }),
    ),
    items: v.array(
      v.object({
        id: v.optional(v.string()),
        type: v.optional(v.string()),
        date: v.optional(v.string()),
        score: v.optional(v.number()),
        text: v.optional(v.string()),
        file_name: v.optional(v.string()),
        // Human DISPLAY name for a document item (provenance/v1, additive). The UI shows
        // it instead of file_name; file_name stays the stable retrieval/attach key.
        title: v.optional(v.string()),
        collection: v.optional(v.string()),
        // Additive (provenance/v1): a documents-group item declaring itself a
        // synthesized CONTEXT excerpt (no openable source) — see convex/lib/provenance.
        context: v.optional(v.boolean()),
      }),
    ),
  }),
  // Inline widget (OpenClaw `show_widget`): a DESCRIPTOR of a document the gateway
  // stores — never its bytes (a widget may weigh 10 MiB from 2026.9.7, ten times a
  // document). The bytes are fetched per view by the reader (convex/widgets.ts), after
  // checking that the view id is one of THIS chat's widget parts. Assistant-only
  // (stream.addPart). Validated by the bridge (providers/openclaw/widgets.ts) and
  // re-bounded here: `viewId` follows the gateway's managed-document grammar.
  v.object({
    kind: v.literal("widget"),
    provider: v.literal("openclaw"),
    // Which carrier named it, on the WAY IN only (bridge `WidgetOrigin`): addPart
    // registers a view from `tool` and strips the field before storing.
    origin: v.optional(v.union(v.literal("tool"), v.literal("canvas"), v.literal("shortcode"))),
    viewId: v.string(),
    title: v.optional(v.string()),
    preferredHeight: v.optional(v.number()),
    sandbox: v.literal("scripts"),
  }),
);

// One target's health, flattened from the bridge's /health snapshot. Non-PHI:
// curated state + last error CODE + non-secret host only — never tokens. Shared
// by the `bridgeHealth` table and the poller's upsert args (one source of truth).
export const bridgeHealthTarget = v.object({
  key: v.string(),
  instanceName: v.union(v.string(), v.null()),
  canonical: v.string(),
  agentId: v.string(), // the agent the bridge ACTUALLY uses (env), not a body claim
  gatewayHost: v.string(),
  state: v.string(), // idle | connected | error
  lastOkAt: v.union(v.number(), v.null()),
  lastErrorCode: v.union(v.string(), v.null()),
  lastErrorAt: v.union(v.number(), v.null()),
  attempts: v.number(),
  okCount: v.number(),
  errorCount: v.number(),
  // Last DOWNSTREAM rejection (the gateway received + refused the request): the
  // bridge worked, so it is NOT a bridge-health error — surfaced as a neutral
  // note, never the red `error` state. Optional: a pre-this-release bridge image
  // omits them (the poller defaults them to null/0).
  lastDownstreamRejectCode: v.optional(v.union(v.string(), v.null())),
  lastDownstreamRejectAt: v.optional(v.union(v.number(), v.null())),
  downstreamRejectCount: v.optional(v.number()),
  // Last LOCAL refusal: the bridge declined the request ITSELF, before sending
  // (an inbound file it could not place). Kept apart from the downstream note
  // because the card renders that one as "rejected by the gateway", which would
  // be a statement about a gateway that never saw the request. Optional for the
  // same version-skew reason.
  lastLocalRefusalCode: v.optional(v.union(v.string(), v.null())),
  lastLocalRefusalAt: v.optional(v.union(v.number(), v.null())),
  localRefusalCount: v.optional(v.number()),
  // Per-instance gateway WS frame limit (Model M): the maxPayload reported by THIS
  // instance's bridge, so the inbound-attachment cap is derived per routed instance
  // (maxPayloadInternal). Optional: a pre-this-release bridge / unreached instance
  // omits it (the dispatch falls back to the doc-level value, then the default).
  maxPayload: v.optional(v.union(v.number(), v.null())),
  // This instance's gateway PER-ATTACHMENT decoded-size ceilings (hello-ok
  // policy.attachments, OpenClaw 2026.8.1+): any file, and an image — published by the
  // bridge only while a live socket of that instance vouches for them. Optional/null:
  // unknown, and an unknown ceiling refuses nothing. Per instance ONLY: there is no
  // document-level value, a limit must never reach an instance it was not read from.
  attachmentMaxBytes: v.optional(v.union(v.number(), v.null())),
  attachmentMaxImageBytes: v.optional(v.union(v.number(), v.null())),
  // Per-instance gateway VERSION reported by THIS instance's bridge /health, shown
  // on the connection row. Optional: a pre-this-release bridge / unreached instance
  // omits it.
  gatewayVersion: v.optional(v.union(v.string(), v.null())),
});

// One capability target from the bridge /capabilities snapshot, deduped to ONE
// row per instance (lib/compat.dedupeTargetsByInstance). Non-secret: instance/
// provider names, gateway version string, capability booleans. Shared by the
// `bridgeCompat` table and the poller's upsert args (one source of truth, same
// idiom as bridgeHealthTarget).
export const bridgeCompatTarget = v.object({
  instanceName: v.string(),
  provider: v.string(), // "openclaw" | "hermes" | future — free string (fwd-compat)
  gatewayVersion: v.union(v.string(), v.null()),
  capabilities: v.record(v.string(), v.boolean()), // capability -> enabled
  versionBeyondValidated: v.boolean(), // gateway newer than the validated max
  // The operator attests THIS instance's gateway image carries the attachment fix
  // (2026.8.x). Absent on a pre-this-release bridge, which reads as NOT attested —
  // the media quarantine then applies, which is the safe reading (codex).
  attachmentFixAttested: v.optional(v.boolean()),
  // The SERVING bridge's env-level rehydration default, stamped per target at
  // poll time (multi-bridge: each instance follows ITS OWN bridge's kill-switch,
  // not the first-reachable one). Optional/null = pre-feature.
  rehydrationDefault: v.optional(v.union(v.boolean(), v.null())),
  turnSessionEcho: v.optional(v.union(v.boolean(), v.null())),
});

/** The gateway's queue modes (packages/gateway-protocol/src/schema/logs-chat.ts
 *  `QUEUE_MODES`, identical at v2026.8.2, v2026.9.6 and v2026.9.8). */
const queueModeValidator = v.union(
  v.literal("steer"),
  v.literal("followup"),
  v.literal("collect"),
  v.literal("interrupt"),
);

export default defineSchema({
  // @convex-dev/auth's own tables (authAccounts, authSessions, authRefreshTokens,
  // authVerificationCodes, ... AND its own `users` table). Spreading this is
  // MANDATORY: without it the auth flow has nowhere to persist accounts/sessions.
  // We intentionally do NOT redefine `users` ourselves — authTables owns it, and
  // `getAuthUserId(ctx)` returns an Id<"users"> from this table. Our extra
  // project fields live in `profiles` (1:1 with a users row) so we never collide
  // with the columns @convex-dev/auth writes.
  ...authTables,

  // Project-specific, non-secret profile data for an authenticated user. Keyed
  // 1:1 to the authTables `users` row via `userId` (the value getAuthUserId
  // returns). NO secrets (gateway URL lives in `instances`, tokens in bridge).
  profiles: defineTable({
    userId: v.id("users"), // -> authTables users (getAuthUserId result)

    // RBAC role (Open WebUI style). OPTIONAL so adding this field does not
    // reject pre-existing role-less rows on schema push; the single role-writer
    // (lib/access.ensureProfile) backfills it. Semantics:
    //   - "pending": authenticated but NOT yet approved -> blocked from the app
    //   - "user":    approved, full chat access
    //   - "admin":   approved + can manage users/roles/agents/instances
    // A row with no role is treated as "pending" by the access helpers.
    role: v.optional(
      v.union(v.literal("pending"), v.literal("user"), v.literal("admin")),
    ),
    // Display fields (non-secret) for the admin user list.
    email: v.optional(v.string()),
    // The SAME address, lowercased — the key the duplicate-account guard reads.
    // A separate field rather than normalizing `email` in place: `email` is what
    // the identity provider stated and what the admin list shows, and rewriting it
    // would change what an operator sees for reasons that have nothing to do with
    // display. Optional because rows written before it exist; `ensureProfile`
    // backfills each one on its owner's next sign-in, and until then the guard's
    // second, exact read on `email` behaves exactly as it did before.
    emailLower: v.optional(v.string()),
    name: v.optional(v.string()),

    // Per-user theme preference (identity-level: even a pending user controls
    // it). OPTIONAL: when unset, the resolver falls back to the admin default,
    // then "system".
    themeMode: v.optional(
      v.union(v.literal("light"), v.literal("dark"), v.literal("system")),
    ),
    // The user's SELECTED chart (charte graphique) key (P3). A builtin key from
    // convex/lib/charts.BUILTIN_CHART_KEYS, or unset = the app default (resolved
    // to the admin default, then the native index.css look). Written ONLY via
    // charts.setMyChart, which rejects a key not available to the user.
    themeName: v.optional(v.string()),

    // Per-user text-size preference (identity-level, like themeMode): scales the
    // root font-size so every rem-based measure follows (reading comfort /
    // accessibility). OPTIONAL: unset => the code default "md" (100%). No admin
    // default — comfort is personal, there is no fleet-wide "right" size.
    fontScale: v.optional(
      v.union(
        v.literal("sm"),
        v.literal("md"),
        v.literal("lg"),
        v.literal("xl"),
        v.literal("2xl"),
        v.literal("3xl"),
      ),
    ),

    // Per-user UI language preference (identity-level, like themeMode). OPTIONAL:
    // unset => resolver falls back to the admin default, then BASE_LOCALE.
    // Stored as a PLAIN string: membership is validated at the setter against
    // lib/locales.SUPPORTED_LOCALES (single source), so adding a language never
    // needs a schema migration; a stored value that becomes unsupported narrows
    // to the next fallback tier at read (lib/locales.resolveLocale).
    locale: v.optional(v.string()),

    // The user's preferred IANA time zone (unset = follow the browser).
    // Plain string, validated at the setter (Intl round-trip) — the zone
    // database evolves, so membership is a setter concern, not a schema one.
    timezone: v.optional(v.string()),

    // What a message sent WHILE THE AGENT WORKS does by default (redesign phase 3): the
    // Control UI's `chatFollowUpMode` override (ui/src/app/settings.ts:123-130 at
    // v2026.9.8) — `queue` (held until the agent is free) or `steer` (injected into the
    // turn in progress). Unset = the gateway's own mode for the session.
    followUpMode: v.optional(v.union(v.literal("queue"), v.literal("steer"))),

    // DEPRECATED — superseded by `uiPrefs.showTools`. No longer READ by the
    // resolver (it shadowed the admin default + mislabeled as "default"); kept as
    // a column only so existing rows validate. Safe to ignore / GC later.
    showTools: v.optional(v.boolean()),

    // DEPRECATED — superseded by `uiPrefs.voiceInput`. No longer READ by the
    // resolver; kept as a column only so existing rows validate. Safe to GC later.
    voiceInput: v.optional(v.boolean()),

    // Unified per-user UI preferences (the interface-config module). Each toggle
    // is OPTIONAL → undefined means "inherit the admin default / code default".
    // The SINGLE write path is `me.setUiPref`; `getMe` resolves via resolveUiPrefs
    // (user override -> legacy field -> admin default -> code default, with a
    // system gate). Keys MUST match convex/lib/uiPrefs.UI_PREF_KEYS.
    uiPrefs: v.optional(
      v.object({
        showSource: v.optional(v.boolean()),
        showReport: v.optional(v.boolean()),
        copyAssistant: v.optional(v.boolean()),
        copyUser: v.optional(v.boolean()),
        showDelete: v.optional(v.boolean()),
        showTools: v.optional(v.boolean()),
        voiceInput: v.optional(v.boolean()),
        showChatAge: v.optional(v.boolean()),
        // Legacy (pref retired with the sidebar provider badge) — kept so
        // existing documents still validate; ignored by the resolver.
        showChatProvider: v.optional(v.boolean()),
        showUsage: v.optional(v.boolean()),
        autoReadAloud: v.optional(v.boolean()),
        notifSound: v.optional(v.boolean()),
        notifSystem: v.optional(v.boolean()),
        replySound: v.optional(v.boolean()),
      }),
    ),

    // Per-user ordering of the Settings tabs (drag-and-drop in SettingsNav). A
    // list of tab keys; tabs absent from it (e.g. a newly added tab) fall back to
    // their code order AFTER the saved ones. Unknown/stale keys are ignored on
    // read. OPTIONAL → unset means the default code order.
    settingsTabOrder: v.optional(v.array(v.string())),
    // User-defined keyboard shortcut that toggles composer dictation. Requires
    // at least one of mod/alt (a bare letter would swallow normal typing);
    // absent = no shortcut. Shape mirrors src/lib/shortcuts.Shortcut.
    dictationShortcut: v.optional(
      v.object({
        mod: v.optional(v.boolean()),
        shift: v.optional(v.boolean()),
        alt: v.optional(v.boolean()),
        key: v.string(),
      }),
    ),

    // Per-user GRANTED permissions on top of the role (per-tab RBAC). An admin
    // grants read-only observability perms here to open specific Settings tabs to
    // a non-admin. The write path (admin.setUserPermissions) enforces the
    // GRANTABLE_USER_PERMISSIONS whitelist server-side, so admin.manage / sensitive
    // perms can NEVER land here. Effective perms = role ∪ this (see access.ts).
    extraPermissions: v.optional(v.array(v.string())),

    // Stable per-user key used to derive a per-user agent / session namespace
    // (OpenClaw `canonical`). Defaults to a slug of the email when unset.
    canonical: v.optional(v.string()),

    // Admin impersonation target. When an admin starts "view/act as a user",
    // the target's userId is recorded HERE, on the ADMIN's own profile. The
    // access layer resolves the EFFECTIVE user from it (real admin identity +
    // this target); cleared on stop. ONLY honored when this profile's role is
    // "admin" (a non-admin row carrying it would be ignored), so it can never
    // be used to escalate. OPTIONAL (additive on existing rows).
    impersonatingUserId: v.optional(v.id("users")),
  })
    .index("by_user", ["userId"])
    .index("by_role", ["role"])
    // Email-collision lookup at provisioning: ensureProfile refuses to AUTO-create
    // a SECOND profile for a NEW identity (provider+subject) whose email already
    // belongs to an existing profile — cross-provider account linking must be an
    // explicit, signed-in action, never an implicit merge. See lib/access.
    .index("by_email", ["email"])
    .index("by_email_lower", ["emailLower"]),

  // OpenClaw / Hermes instances the deployment knows about. NO secrets (gateway
  // tokens and device identities are bridge-env only — the bridge maps `name` ->
  // secrets). See docs/MULTI_AGENT_REDESIGN.md.
  instances: defineTable({
    name: v.string(),
    gatewayUrl: v.string(),
    displayName: v.optional(v.string()),
    // Non-secret gateway config moving from the bridge env to the UI (consumed by
    // the bridge in a later step). `gatewayVersion` = the compat fallback
    // (OPENCLAW_GATEWAY_VERSION); `gatewayHttpUrl` = the media HTTP override
    // (OPENCLAW_GATEWAY_HTTP_URL). The SECRET credentials live in `instanceSecrets`.
    gatewayVersion: v.optional(v.string()),
    gatewayHttpUrl: v.optional(v.string()),
    // Per-instance bridge endpoint (Model M: one bridge process per gateway).
    // Convex dispatch POSTs here; UNSET → fall back to the deployment `BRIDGE_URL`
    // env (the single-bridge path). NON-secret URL — the shared secret stays env.
    bridgeUrl: v.optional(v.string()),
    // Per-instance NON-SECRET bridge config, hot-reloaded in-band on dispatch
    // (mediaMode / inboundMediaMode / rehydration / mediaMaxMb). Secrets are NEVER
    // here. Validator shared with admin.upsertInstanceConfig (lib/instanceConfig).
    config: v.optional(instanceConfigValidator),
    // FRONTEND live-stream transport for this instance's chats (reactive push | SSE).
    // A frontend↔Convex DISPLAY choice — deliberately a top-level instance PROPERTY (edited
    // in "Modifier l'instance"), NOT in the bridge `config` blob: it is never dispatched to
    // the bridge. Absent => reactive (the default). See lib/instanceConfig STREAM_TRANSPORTS.
    streamTransport: v.optional(v.union(v.literal("reactive"), v.literal("sse"))),
    // Does a conversation on this instance SHOW the model's reasoning when neither it
    // (`chats.sessionSettings.showReasoning`) nor its agent (`agents.showReasoningDefault`,
    // an exception) decides? 0.103.0 — Atrium's display default, set in Settings ▸ chat
    // defaults. A top-level instance PROPERTY like `streamTransport`, NOT in the bridge
    // `config` blob: it is never dispatched to the bridge (the bridge is told the decided
    // `reasoningLevel`, lib/reasoningDisplay.ts). Absent => hidden.
    showReasoningDefault: v.optional(v.boolean()),
    // Which provider technology backs this instance. OPTIONAL (additive) →
    // unset legacy rows are treated as "openclaw". The bridge adapts API calls
    // by kind; the app stays standardized.
    kind: v.optional(v.union(v.literal("openclaw"), v.literal("hermes"))),
    // How the bridge AUTHENTICATES to this gateway.
    //  - unset / "token": one shared operator credential (every deployment so far).
    //    The gateway attributes every session to a single owner profile, so any
    //    holder of that token sees all of them.
    //  - "trusted-proxy": the bridge states WHO each socket acts for in the upgrade
    //    headers and the gateway resolves one user profile per person. The gateway
    //    must be configured for the same mode — upstream the two are mutually
    //    exclusive (a trusted-proxy gateway refuses to hold a token at all), which
    //    is why this is per instance and never a deployment-wide switch.
    // OpenClaw only; ignored for Hermes, which has no profile model.
    authMode: v.optional(v.union(v.literal("token"), v.literal("trusted-proxy"))),
    // Scopes a CONVERSATION's socket carries, in "trusted-proxy" mode only.
    // "capped" (default, and the behaviour of every row written before this
    // existed) keeps a person's socket below `operator.admin`, because a client
    // holding that scope reads every session on the gateway. "full" hands the
    // socket the device's whole grant.
    //
    // The trade-off is real and measured (2026-09-07, gateway 2026.9.2): the
    // gateway derives the AGENT's tool list from the scopes of the connection that
    // asked for the turn, so the ceiling also removes admin-scoped tools from the
    // MODEL — `automations` (crons from inside a conversation) and `computer`.
    // And it only BUYS something once `gateway.roles` defines a boundary for admin
    // to bypass: without roles every profile already sees every session, so on such
    // a deployment the ceiling costs those tools and protects nothing. Which side
    // of that is right belongs to the operator, which is why it is a setting.
    personScopes: v.optional(v.union(v.literal("capped"), v.literal("full"))),
    // WHICH STRING names a person to this gateway, in "trusted-proxy" mode.
    //
    // The gateway keys a durable user profile by the exact string it is given, so
    // this is what decides whether Atrium and something ELSE in front of the same
    // gateway — an identity proxy serving its Control UI — are talking about the
    // same person or two of them. A proxy names people the way its directory does;
    // Atrium's own key is a slug. They only meet if an operator makes them meet,
    // which is why this is a setting and not a constant.
    //
    //   "canonical" (default): `profiles.canonical`, Atrium's own stable key, and
    //     what every instance sent before this existed.
    //   "email": the verified address. Choose it when the proxy in front of the
    //     same gateway injects the email too — then one person is one profile.
    //
    // NEVER the session key. `canonical` is a segment of the gateway session key
    // (`agent:<agent>:atrium:chat:<canonical>:<chat>`), and moving that would give
    // every conversation a new gateway session. This names the CONNECTION only.
    identitySource: v.optional(v.union(v.literal("canonical"), v.literal("email"))),
    // WHOSE NAME a group conversation's PARTICIPANT speaks under, in "trusted-proxy"
    // mode. The conversation's gateway session is always the owner's (it is keyed
    // on the owner and created by them); this only decides which identity SENDS a
    // participant's turn into it.
    //   "owner" (default): the owner's — every turn reads as the owner's on the
    //     gateway, the behaviour of every instance before this existed.
    //   "self": the participant's own profile — the gateway records them as the
    //     author and lists them among the session's participants. Proven on a live
    //     gateway (2026.9.6) with no `gateway.roles`; a gateway whose roles set
    //     `sessions.others: "none"` refuses it (upstream session-sharing-policy.ts),
    //     and the bridge then sends as the owner rather than lose the turn.
    participantIdentity: v.optional(v.union(v.literal("owner"), v.literal("self"))),
    // DOES ATRIUM MANAGE EXECUTION PERMISSIONS on this gateway (convex/permissionMode.ts)?
    //   true: Atrium is authoritative — every turn's OpenClaw session gets the
    //     conversation's choice (absent = "default" = the override cleared), the owner
    //     changes it, and the send is guarded with the mode applied.
    //   absent/false (default): Atrium never sets a mode here — the gateway's operator
    //     does — and only SHOWS it; the send carries the mode the reader was shown as
    //     its guard, the behaviour of every instance before this existed.
    managePermissionModes: v.optional(v.boolean()),
    // Identity the bridge presents on sockets that serve no single person (agent
    // discovery, transcript recovery, config defaults). Unset → derived from the
    // instance name. Only meaningful in "trusted-proxy" mode.
    systemIdentity: v.optional(v.string()),
    // Hermes transport: "ws" (default — the JSON-RPC WebSocket `hermes serve`
    // surface, richer features) or "rest" (the OpenAI-compatible API server).
    // Ignored for OpenClaw instances.
    transport: v.optional(v.union(v.literal("ws"), v.literal("rest"))),
    // Admin-chosen DEFAULT agent for this instance (agentId). Overrides the
    // gateway-discovered `agents.isDefaultOnInstance` in the routing default tier
    // — but ONLY once Phase 2/3 consume it (set-but-INERT in Phase 1). Cleared when
    // that agent is disabled/removed (set-time + resolve-time guard).
    defaultAgentId: v.optional(v.string()),
    // Cached provider capabilities from the bridge `/capabilities` (incl.
    // agentDiscovery). Non-secret. OPTIONAL → unknown until first poll.
    capabilities: v.optional(
      v.object({
        agentDiscovery: v.optional(v.boolean()),
        abort: v.optional(v.boolean()),
        history: v.optional(v.boolean()),
        attachments: v.optional(v.boolean()),
        media: v.optional(v.boolean()),
        streaming: v.optional(v.string()), // "delta" | "snapshot" | "both"
      }),
    ),
  }).index("by_name", ["name"]),

  // Encrypted gateway CREDENTIALS — one row per (instance, field). SEPARATE from
  // `instances` ON PURPOSE (mirrors apiKeys-vs-serviceAccounts): the ciphertext
  // never rides a client-facing `instances` read, and per-field rows avoid the
  // nested-merge clobber. `secret` is the AES-256-GCM envelope (lib/crypto); the
  // plaintext is never stored and never returned to the browser — only the bridge
  // fetches the decrypted form server-side. Encryption binds AAD `<instanceId>:
  // <field>` so a ciphertext can't be relocated to another instance/field.
  // An instance deletion still owing its name-bound sweep. Present ONLY between
  // the moment the instance row disappears and the moment the last grant/agent/
  // discovery row for that name is gone. The row exists so a dropped scheduler
  // chain is recoverable: `updatedAt` is the progress stamp a cron watches, and
  // an absent row means the sweep completed.
  instanceCascades: defineTable({
    instanceName: v.string(),
    startedAt: v.number(),
    updatedAt: v.number(),
  })
    .index("by_name", ["instanceName"])
    .index("by_updated", ["updatedAt"]),

  // THE BLOB QUARANTINE (lib/blobs.releaseBlob, convex/blobQuarantine.ts). A blob
  // nothing references any more is not deleted: it is recorded here and kept whole
  // for BLOB_QUARANTINE_DAYS (default 7). The daily purge re-tests its references
  // and deletes it only then — a blob referenced again, or all along by a row a
  // reference-counting bug missed, is spared. One entry per blob; the first
  // release's date is the one that counts.
  blobReleases: defineTable({
    storageId: v.id("_storage"),
    releasedAt: v.number(),
    // A closed vocabulary naming the path that released it (never content).
    reason: v.string(),
  })
    .index("by_storage", ["storageId"])
    .index("by_released_at", ["releasedAt"]),

  // Progress and completion of a data migration, by key. `completedAt` is what a
  // reader gates on (e.g. the quarantine purge deletes nothing before the
  // messageParts.storageId backfill has completed); `cursor` + `updatedAt` let a
  // chain that died be resumed where it stopped.
  migrationMarkers: defineTable({
    key: v.string(),
    cursor: v.union(v.string(), v.null()),
    updatedAt: v.number(),
    completedAt: v.optional(v.number()),
  }).index("by_key", ["key"]),

  // A conversation purge still owing its batched sweep (chats.cascadeDeleteChat).
  // The chat row goes first, so without this nothing would name the unfinished
  // work: `updatedAt` is the progress stamp the trash cron watches to re-arm a
  // chain that died (trash.purgeTrash), and an absent row means the purge ended.
  chatPurges: defineTable({
    chatId: v.id("chats"),
    ownerId: v.id("users"),
    startedAt: v.number(),
    updatedAt: v.number(),
  })
    .index("by_chat", ["chatId"])
    .index("by_updated", ["updatedAt"]),

  // One run of the LOGICAL orphan sweep (blobSweep.ts): a dry run's report, or an
  // apply's record of what it deleted. Counters only — ids of blobs, never content.
  // `cursor` + `phase` make the run resumable in bounded batches; `updatedAt` is its
  // progress stamp (a run whose stamp stops moving is taken for stalled).
  blobSweeps: defineTable({
    mode: v.union(v.literal("dryRun"), v.literal("apply")),
    status: v.union(
      v.literal("running"),
      v.literal("done"),
      // Apply refused before deleting anything (see `refusal`).
      v.literal("refused"),
      // Its chain died; a new run replaced it.
      v.literal("stalled"),
    ),
    // "mirror": checking every file part has its `files` row (the references
    // the blob test reads); "blobs": walking `_storage`, oldest first.
    phase: v.union(v.literal("mirror"), v.literal("blobs")),
    cursor: v.union(v.string(), v.null()),
    minAgeDays: v.number(),
    // Blobs created after this are too young to judge (fixed at the start).
    cutoff: v.number(),
    startedBy: v.id("users"),
    startedAt: v.number(),
    updatedAt: v.number(),
    finishedAt: v.optional(v.number()),
    // The dry run an apply carries out (the report the admin confirmed).
    confirms: v.optional(v.id("blobSweeps")),
    partsChecked: v.number(),
    // File parts whose message exists but which have no `files` row: blobs they
    // hold would read as unreferenced, so an apply refuses while any is found.
    mirrorMissing: v.number(),
    blobsScanned: v.number(),
    referenced: v.number(),
    importing: v.number(),
    orphans: v.object({ count: v.number(), bytes: v.number() }),
    byOrigin: v.record(v.string(), v.object({ count: v.number(), bytes: v.number() })),
    byType: v.record(v.string(), v.object({ count: v.number(), bytes: v.number() })),
    deleted: v.object({ count: v.number(), bytes: v.number() }),
    sampleIds: v.array(v.id("_storage")),
    refusal: v.optional(v.string()),
  })
    .index("by_started", ["startedAt"])
    .index("by_status", ["status"]),

  instanceSecrets: defineTable({
    instanceId: v.id("instances"),
    field: secretFieldValidator, // "token" | "deviceIdentity" | "apiKey"
    secret: encryptedSecretValidator,
    source: v.optional(secretSourceValidator),
    // Gateway-declared issuance time of a PROMOTED device token (`auth.issuedAtMs`
    // on the connect hello-ok). Two handshakes to the same gateway can overlap and
    // be handed DIFFERENT tokens; without an order, the one that happens to write
    // last wins, which can be the older. Absent for anything not promoted.
    issuedAtMs: v.optional(v.number()),
    updatedAt: v.number(),
  })
    .index("by_instance", ["instanceId"]) // status list + cascade delete
    .index("by_instance_field", ["instanceId", "field"]), // upsert one per field

  // PER-BRIDGE authentication secret (bridge -> Convex). Mirrors apiKeys: only the
  // SHA-256 hash is stored, the plaintext is shown ONCE at mint. The point is
  // ISOLATION: a presented secret RESOLVES to exactly ONE instance (by_hash), so a
  // bridge proves WHICH instance it is — the credential-decrypt endpoint (step 3b)
  // can then return ONLY that instance's gateway secrets, instead of trusting a
  // self-asserted instanceName under a single shared BRIDGE_INGEST_SECRET (which
  // would let any bridge decrypt every gateway's private key). Normally one active
  // secret, or two during an explicitly sealed rotation. `by_instance` serves status + the
  // deleteInstance cascade; `by_hash` is the O(1) verification lookup.
  bridgeAuth: defineTable({
    instanceId: v.id("instances"),
    hashedSecret: v.string(), // SHA-256 hex of the plaintext (the only stored form)
    prefix: v.string(), // non-secret leading segment for display
    lastFour: v.string(), // non-secret trailing 4 chars for disambiguation
    createdAt: v.number(),
    // The signed-in operator who minted it — ABSENT when a service principal did,
    // through the non-interactive provisioning route (an API key has no user
    // identity, which is also why that path cannot write `auditLog`). Exactly one
    // of these two is set; `createdByPrincipal` carries the API-key principal id
    // so a minted secret is always attributable to someone.
    createdBy: v.optional(v.id("users")),
    createdByPrincipal: v.optional(v.string()),
    lastUsedAt: v.optional(v.number()),
    // When this bridge's last `unchanged` device-token promotion was TRACED: an unchanged
    // promotion is traced at most once an hour per instance (bridgeAuth.ts
    // `recordDeviceTokenPromotion`); a change or a failure always is.
    promoteUnchangedTracedAt: v.optional(v.number()),
  })
    .index("by_hash", ["hashedSecret"]) // O(1) verification -> resolves the instance
    .index("by_instance", ["instanceId"]), // status + explicit rotation overlap

  // One bounded lifecycle receipt per instance. Staged candidates are NOT auth
  // rows: only sealing makes them valid, and retirement removes the exact old row.
  bridgeSecretRotations: defineTable({
    instanceId: v.id("instances"),
    rotationId: v.string(),
    principalId: v.string(),
    phase: v.union(v.literal("staged"), v.literal("sealed"), v.literal("retired")),
    predecessorId: v.id("bridgeAuth"),
    predecessorHash: v.string(),
    candidateHash: v.string(),
    prefix: v.string(),
    lastFour: v.string(),
    candidateId: v.optional(v.id("bridgeAuth")),
    createdAt: v.number(),
  })
    .index("by_instanceId", ["instanceId"])
    .index("by_candidateHash", ["candidateHash"]),

  // Per-instance discovery OUTCOME (the truth dispatch keys on). Distinct from
  // the `agents` cache: a single boolean cannot tell "agent absent in a
  // SUCCESSFUL poll" (=> deleted on gateway => re-bind) from "unknown because the
  // poll FAILED" (=> serve last-good, never hard-fail on a blip). Poll outcome
  // lives here; per-agent presence on `agents.presentInLastOk` (red-team B2).
  instanceDiscovery: defineTable({
    instanceName: v.string(), // -> instances.name
    lastPollAt: v.number(),
    lastPollOk: v.boolean(), // last discovery succeeded? (down/error => false)
    lastOkAt: v.optional(v.number()), // last time it succeeded (staleness window)
    error: v.optional(v.string()), // non-secret reason code when !lastPollOk
  }).index("by_instance", ["instanceName"]),

  // Subscription-usage snapshot per instance (gateway `usage.status` via the
  // bridge /agents ride-along): per provider, rate-limit windows {label,
  // usedPercent, resetAt}. Content-free. A DEDICATED table (NOT a field on
  // instanceDiscovery): discovery is deliberately cache-stable — it is read by
  // the per-grant chat queries, and a per-poll usage write there would
  // invalidate every chat query on every poll (the listChats-saturation
  // lesson). Only the usage queries read THIS table, so its churn is cheap.
  instanceUsage: defineTable({
    instanceName: v.string(), // -> instances.name
    usage: v.array(
      v.object({
        provider: v.string(),
        windows: v.array(
          v.object({
            label: v.string(),
            usedPercent: v.number(),
            resetAt: v.union(v.number(), v.null()),
          }),
        ),
      }),
    ),
    updatedAt: v.number(),
  }).index("by_instance", ["instanceName"]),

  // Resilient cache of bridge-discovered agents (last-good, NEVER emptied by a
  // failed poll). Source of truth is the bridge `/agents` (which calls the
  // provider, e.g. OpenClaw `agents.list`). The app binds/assigns ONLY agents
  // present here — this is what makes "Agent X no longer exists" structurally
  // impossible for discovery-capable instances.
  agents: defineTable({
    instanceName: v.string(), // -> instances.name
    agentId: v.string(), // provider-defined id (e.g. "alice")
    displayName: v.optional(v.string()), // identityName
    emoji: v.optional(v.string()),
    model: v.optional(v.string()),
    isDefaultOnInstance: v.optional(v.boolean()),
    // The permission mode a session of this agent runs with when it sets none
    // (`agents.list[].defaultPermissionMode`, OpenClaw). Upstream states it only when it
    // can (no sandbox, canonical exec policy): absent = unknown, never "no mode".
    defaultPermissionMode: v.optional(v.string()),
    // ADMIN curation: is this discovered agent made available downstream (assignable
    // to groups/users, usable in chats)? Admin-managed, PRESERVED across discovery
    // polls (applyDiscovery never writes it). OPTIONAL → unset/false = NOT enabled
    // (opt-in: the admin explicitly enables). ENFORCEMENT lands in Phase 2 — in
    // Phase 1 this is set-but-not-read (inert), so no existing assignment breaks.
    enabled: v.optional(v.boolean()),
    // When an enable/disable DECISION was last made on this agent: an admin toggle
    // (either way), the enablement backfill, a group manager's claim, or — for a row
    // re-created by discovery after an admin purge — the purge tombstone it inherits
    // (agentDecisionTombstones). The
    // durable marker that separates "never enabled, never looked at" (a freshly
    // discovered agent — CLAIMABLE by a group manager) from "an admin decided"
    // (disabled on purpose — never claimable). Absent on every row that predates
    // it, which is why claimability ALSO requires the row to postdate
    // appMeta.agentClaimEpoch: an older disabled row cannot be proven untouched.
    enablementDecidedAt: v.optional(v.number()),
    // RESERVATION: the agent was claimed by (or reserved by an admin for) this
    // group. A reserved agent is NEVER part of the no-group all-pool and never the
    // instance default; it is OFFERED only to the members of the groups it is
    // assigned to (groupAgents) and to admin-made direct grants. Guests of a
    // member's conversation reach it THROUGH that member (a room turn is authorized
    // on the owner's grants — send.ts), which is the delegation, not an offer.
    // Only an admin lifts or moves
    // it (agents.setAgentReservation). Kept when the group is deleted (fail-closed:
    // the agent then reaches nobody THROUGH that group and stays out of the all-pool
    // until an admin decides; an admin's shares with other groups and direct grants
    // still apply).
    reservedForGroupId: v.optional(v.id("groups")),
    reservedAt: v.optional(v.number()),
    // ADMIN curation: the agent's TYPE(s) — a fixed code-defined catalogue
    // (convex/lib/agentTypes.ts: "conversational" | "documentary"). Tells Atrium HOW
    // the agent may be used (normal chat vs a dedicated documentary-source action).
    // Admin-managed + PRESERVED across discovery polls (applyDiscovery never writes
    // it). OPTIONAL/empty => CONVERSATIONAL by default (resolveAgentTypes). An agent
    // may hold several types.
    types: v.optional(v.array(v.string())),
    // ADMIN curation: a one-or-two-sentence SPECIALTY blurb shown to users in
    // the agent pickers (what this agent is for, when to pick it). Admin-managed
    // + PRESERVED across discovery polls (the gateway exposes no such field).
    description: v.optional(v.string()),
    // ADMIN curation (0.103.0): this agent's EXCEPTION to its instance's reasoning default
    // (`instances.showReasoningDefault`) — does a conversation with it SHOW the model's
    // reasoning when it sets nothing itself (`chats.sessionSettings.showReasoning`)?
    // true = shown, false = hidden, absent = no exception (the instance decides).
    // Atrium's display default — deliberately NOT the gateway's `reasoningDefault`, which
    // applies to every channel of the agent and which Hermes does not have. Admin-managed +
    // PRESERVED across discovery polls.
    showReasoningDefault: v.optional(v.boolean()),
    // "discovered" = from a real provider enumeration; "manual" = admin fallback
    // when the provider cannot enumerate (agentDiscovery:false) => UNVERIFIED.
    source: v.union(v.literal("discovered"), v.literal("manual")),
    // Was this agent present in the most recent SUCCESSFUL poll? false +
    // instanceDiscovery.lastPollOk === true => deleted on the gateway. A FAILED
    // poll never flips this (serve last-good). Manual rows: always true.
    presentInLastOk: v.boolean(),
    firstSeenAt: v.number(),
    lastSeenAt: v.number(), // last successful poll that INCLUDED it
  })
    .index("by_instance", ["instanceName"])
    .index("by_instance_agent", ["instanceName", "agentId"])
    // Bounded scan of the no-group all-pool: only DISCOVERED (assignable) +
    // PRESENT (not gateway-deleted) rows, capped, on the listChats/getChatAgent hot
    // paths (see loadAllAgentsPool) -- so deleted/manual rows never consume the cap.
    .index("by_source_present", ["source", "presentInLastOk"])
    // Point lookup "does this instance still have a PRESENT discovered agent"
    // (ingestAuthz all-pool re-validation) — indexed on all three eq fields so
    // deleted/manual rows of a large instance never inflate the read.
    .index("by_instance_source_present", [
      "instanceName",
      "source",
      "presentInLastOk",
    ])
    // The agents reserved for one group (the manager's re-add list).
    .index("by_reserved_group", ["reservedForGroupId"]),

  // The M:N join: which agents a user may use. user↔instance is DERIVED from this
  // (no second grant table). INVARIANT: exactly one isDefault === true WHENEVER
  // the user has >=1 row (enforced in the mutations via a by_user range read —
  // red-team H3). Authorization for chat binding + dispatch checks membership
  // here (red-team B / IDOR).
  userAgents: defineTable({
    userId: v.id("users"),
    instanceName: v.string(),
    agentId: v.string(),
    isDefault: v.boolean(),
    // "manual" = admin-assigned; "auto" = best-effort convention prefill.
    source: v.union(v.literal("manual"), v.literal("auto")),
    createdAt: v.number(),
  })
    .index("by_user", ["userId"])
    .index("by_user_instance_agent", ["userId", "instanceName", "agentId"])
    // Targeted read for the instance-deletion cascade (admin.deleteInstance) so it
    // never has to scan the whole table — Convex read/write doc limits (Codex P2).
    .index("by_instance", ["instanceName"])
    // Scale-safe paginated delete of ALL users' grants for one removed agent
    // (admin removeInstanceAgent cascade).
    .index("by_instance_agent", ["instanceName", "agentId"]),

  // ===========================================================================
  // GROUPS (P2). Regroup users + share agents by group. Admin-managed only (no
  // intra-group RBAC, no soft-delete — see docs/GROUPS_CHARTS_P2_SPEC.md). Group
  // agents are NOT materialized into `userAgents`: the user↔agent union is
  // computed at READ time (enrichUserAgents / resolveTargetForChat), so there is
  // no drift and the "exactly one isDefault per user" invariant stays on DIRECT
  // userAgents only.
  // ===========================================================================

  // A named group of users. `key` is a stable slug derived from `name` at
  // creation (collision-safe), used as the provenance token in resolvers
  // (`via: { group: key }`). Renaming never changes the key.
  groups: defineTable({
    key: v.string(), // stable slug, unique
    name: v.string(),
    description: v.optional(v.string()),
    createdBy: v.id("users"),
    createdAt: v.number(),
  }).index("by_key", ["key"]),

  // M:N membership user↔group (multi-membership allowed). `by_user_group` serves
  // both the dedup-on-add check and the per-user membership lookup feeding the
  // agents union; `by_user` powers listMyGroups (and is ready to back a
  // groupMembers purge WHEN a user-deletion path is added — none exists today).
  groupMembers: defineTable({
    groupId: v.id("groups"),
    userId: v.id("users"),
    joinedAt: v.number(),
    // ADMIN-set delegation: a member promoted to MANAGER of THIS group may
    // administer it (membership + agents + charts of this group ONLY) when they
    // also hold the grantable `groups.manage` permission. Admin-only to set
    // (promote/demote); create/delete-group + this promotion stay admin-only.
    // OPTIONAL → unset/false = a plain member (consumes the group, doesn't manage).
    manager: v.optional(v.boolean()),
    // PER-MEMBER restriction WITHIN this group (set by the group's manager or an
    // admin): when true, this member receives from THIS group only the agents
    // listed in groupMemberAgents for (groupId, userId) — an empty list gives them
    // nothing from this group (fail-closed: removing the last allowed agent never
    // widens the member back to the whole group). Unset = the whole group's agents.
    // Scoped to ONE group on purpose: a member of several groups keeps every other
    // group's agents untouched (the global userAgents restriction cannot say that).
    agentsRestricted: v.optional(v.boolean()),
    // The restriction above was set by an ADMIN: a group manager may narrow it
    // further but never widen or lift it (groups.setMemberAgents).
    agentsRestrictedByAdmin: v.optional(v.boolean()),
    // This member's default agent AMONG this group's agents (overrides the group's
    // own default for this member). Ignored at read time when it is no longer in
    // the member's share of the group.
    defaultAgent: v.optional(
      v.object({ instanceName: v.string(), agentId: v.string() }),
    ),
  })
    .index("by_group", ["groupId"])
    .index("by_user", ["userId"])
    .index("by_user_group", ["userId", "groupId"])
    // The members whose default names a given agent — so a cleanup reads exactly the
    // rows it changes, in bounded batches, never the whole group
    // (lib/groupMembers.memberCleanupBatch).
    .index("by_group_and_default", ["groupId", "defaultAgent.instanceName", "defaultAgent.agentId"])
    .index("by_default", ["defaultAgent.instanceName", "defaultAgent.agentId"]),

  // A per-member cleanup still owing batches after an agent left a group (its members'
  // defaults and allowances naming it): the durable continuation of
  // lib/groupMembers.scheduleMemberCleanup. `agentId` absent = every agent of the
  // instance. A share of that agent with that group is refused while a row is here, so
  // re-sharing never brings an old per-member choice back.
  groupMemberCleanups: defineTable({
    groupId: v.id("groups"),
    instanceName: v.string(),
    agentId: v.optional(v.string()),
    createdAt: v.number(),
  }).index("by_group_instance_agent", ["groupId", "instanceName", "agentId"]),

  // The agents a RESTRICTED member (groupMembers.agentsRestricted) receives from
  // one group. Read only in combination with the group's own groupAgents (an entry
  // for an agent the group no longer shares grants nothing).
  groupMemberAgents: defineTable({
    groupId: v.id("groups"),
    userId: v.id("users"),
    instanceName: v.string(),
    agentId: v.string(),
    createdAt: v.number(),
  })
    .index("by_group_user", ["groupId", "userId"])
    .index("by_group_instance_agent", ["groupId", "instanceName", "agentId"])
    .index("by_user", ["userId"])
    .index("by_instance_agent", ["instanceName", "agentId"]),

  // The enablement DECISION of an agent an admin purged (agents.removeInstanceAgent):
  // a re-discovery under the same (instance, agentId) inherits it, so a purged
  // decided agent never comes back looking "never decided" — i.e. claimable by a
  // group manager. Consumed (deleted) by that re-discovery; swept with the instance.
  agentDecisionTombstones: defineTable({
    instanceName: v.string(),
    agentId: v.string(),
    enablementDecidedAt: v.number(),
  }).index("by_instance_agent", ["instanceName", "agentId"]),

  // A PENDING agent purge (agents.removeInstanceAgent → sweepAgentAccess and
  // sweepRoomDelegations): each access table's generation boundary. While it exists, every access row of the
  // agent at or below its table's boundary grants nothing (lib/agentPurge), and
  // access changes for the agent are refused (retryable). Deleted by the sweep once
  // no such row is left. A tombstone (agentDecisionTombstones) is a different
  // fact — the enablement decision, kept until a re-discovery consumes it.
  agentPurges: defineTable({
    instanceName: v.string(),
    agentId: v.string(),
    grantsCutoff: v.union(v.number(), v.null()),
    sharesCutoff: v.union(v.number(), v.null()),
    allowancesCutoff: v.union(v.number(), v.null()),
    // Room delegations (chatAgents). Optional: markers written before it existed.
    roomsCutoff: v.optional(v.union(v.number(), v.null())),
    purgedAt: v.number(),
  }).index("by_instance_agent", ["instanceName", "agentId"]),

  // A group manager's REQUEST that a person (by exact email) join their group.
  // Managers never see the user directory and never add anyone themselves: an
  // admin approves (the account must exist and be approved) or rejects. `email`
  // is normalized (lib/authDomains.normalizeEmail).
  groupInviteRequests: defineTable({
    groupId: v.id("groups"),
    email: v.string(),
    requestedBy: v.id("users"),
    status: v.union(
      v.literal("pending"),
      v.literal("approved"),
      v.literal("rejected"),
    ),
    createdAt: v.number(),
    decidedBy: v.optional(v.id("users")),
    decidedAt: v.optional(v.number()),
    // The account the approval added (for the audit trail and the manager's list).
    approvedUserId: v.optional(v.id("users")),
  })
    .index("by_group_status", ["groupId", "status"])
    .index("by_group_email_status", ["groupId", "email", "status"])
    .index("by_status", ["status"])
    // Account deletion (admin.deleteUser) drops the rows naming the account.
    .index("by_requested_by", ["requestedBy"])
    .index("by_approved_user", ["approvedUserId"]),

  // Agents shared with a group (M:N group↔agent). `isDefault` is an OPTIONAL
  // per-group default with NO "exactly one per group" invariant (unlike
  // userAgents) — the read-time precedence simply picks the lowest deterministic
  // one when several are set. `by_instance` serves the deleteInstance cascade.
  groupAgents: defineTable({
    groupId: v.id("groups"),
    instanceName: v.string(),
    agentId: v.string(),
    isDefault: v.optional(v.boolean()),
    createdAt: v.number(),
  })
    .index("by_group", ["groupId"])
    .index("by_instance", ["instanceName"])
    .index("by_group_instance_agent", ["groupId", "instanceName", "agentId"])
    // "Is this agent shared with ANY group?" (claimability) — a point range.
    .index("by_instance_agent", ["instanceName", "agentId"]),

  // Charts (charte graphique) shared with a group (M:N group<->builtin chart).
  // Parallel to groupAgents. P3 stores ONLY this join (the `charts` custom table
  // arrives in P4). Availability convention (no scope column on builtins): a
  // builtin is COMMON (available to ALL users) UNLESS it has >=1 groupCharts row,
  // in which case it is RESTRICTED to members of those groups. `chartKey` is a
  // builtin key (convex/lib/charts.BUILTIN_CHART_KEYS); the assign mutation
  // rejects an unknown key. `by_group` serves the deleteGroup cascade; `by_chart`
  // powers the availability computation; `by_group_chart` serves the
  // assign/remove unique() dedup (mirrors groupAgents' by_group_instance_agent).
  //
  // 3-TIER charts model: this table is the GROUP MANAGER's SELECTION (Tier 2 —
  // "the group DOES offer this chart to its members"), constrained by the admin
  // POOL (Tier 1, groupChartPool). `isDefault` is the group's default chart
  // (Tier-2 default) — OPTIONAL; the selection/election logic (Phase B step 2)
  // keeps it consistent. ENFORCEMENT (resolveChart group tier) lands in step 3 —
  // until then `isDefault` is set-but-not-read (inert), like the agent curation.
  groupCharts: defineTable({
    groupId: v.id("groups"),
    chartKey: v.string(),
    isDefault: v.optional(v.boolean()),
    createdAt: v.number(),
  })
    .index("by_group", ["groupId"])
    .index("by_chart", ["chartKey"])
    .index("by_group_chart", ["groupId", "chartKey"]),

  // Tier 1 of the 3-tier charts model: the admin-defined POOL of charts a group
  // MAY offer ("applicable au groupe"). A group MANAGER may then SELECT a subset
  // into groupCharts (Tier 2). Admin-managed ONLY (CHARTS_MANAGE); a manager can
  // never widen their own pool. `chartKey` is a builtin OR custom key (the pool
  // mutation rejects an unknown key). INERT in step 1 (nothing reads it for
  // availability yet — the manager-selection gate that consults it lands in step
  // 2). `by_group` serves the deleteGroup cascade + the pool listing; `by_chart`
  // serves the deleteChart cascade; `by_group_chart` serves the add/remove
  // unique() dedup (mirrors groupCharts' by_group_chart).
  groupChartPool: defineTable({
    groupId: v.id("groups"),
    chartKey: v.string(),
    createdAt: v.number(),
  })
    .index("by_group", ["groupId"])
    .index("by_chart", ["chartKey"])
    .index("by_group_chart", ["groupId", "chartKey"]),

  // Custom charts (charte graphique) IMPORTED by users (P4) -- builtins stay in
  // code (convex/lib/charts.ts). `key` is a server-minted unique slug, DISJOINT
  // from BUILTIN_CHART_KEYS (importChart rejects/retries a collision) so the
  // key -> tokens dispatch in getMe/listMyCharts is unambiguous. `tokens` holds
  // the SERVER-RE-SERIALIZED tokens (validateChartTokens output) -- NEVER the raw
  // client string (the typed-token allowlist closes the injection surface). The
  // color-token map is stored as a free string->string record (the closed set of
  // keys is enforced at WRITE time by the validator, not by the column shape --
  // the schema cannot express "only COLOR_TOKENS keys").
  //   - scope "personal": ownerUserId REQUIRED; available to the owner + members
  //     of the groups it is assigned to (groupCharts).
  //   - scope "common":   ownerUserId ABSENT; available to ALL (promoteChartToCommon
  //     clears ownerUserId). Admin-managed only.
  // groupCharts.chartKey already references a chart key (builtin OR custom); the
  // assign gate (admin OR owner+member) governs which keys a non-admin may join.
  charts: defineTable({
    key: v.string(), // unique slug, disjoint from builtins
    name: v.string(),
    scope: v.union(v.literal("personal"), v.literal("common")),
    ownerUserId: v.optional(v.id("users")), // REQUIRED for personal, absent for common
    tokens: v.object({
      colors: v.object({
        light: v.record(v.string(), v.string()),
        dark: v.record(v.string(), v.string()),
      }),
      radius: v.optional(v.string()),
      fontSans: v.optional(v.string()),
      fontMono: v.optional(v.string()),
      bpm: v.optional(v.number()), // heartbeat ambient pulse (0/absent = static)
    }),
    // Brand logos shown in the top bar when this chart is active (label = chart
    // `name`), one per theme mode. Uploaded images are normalized to WebP and
    // served via <img src> only — never inlined — so they carry no script. Absent
    // => the bundled Atrium mark (default chart) or the other mode's logo / label
    // alone (custom). See convex/charts.ts (setChartLogo / resolveChartView).
    logoLightStorageId: v.optional(v.id("_storage")),
    logoDarkStorageId: v.optional(v.id("_storage")),
    // Whether each uploaded logo is ALPHA-defined (a transparent-background
    // silhouette) vs an opaque rectangle. Computed at upload (processLogoImage).
    // The chat avatar masks an alpha logo in `--primary-foreground` (guaranteed
    // contrast on the `--primary` tile, both modes); an opaque logo can't be
    // silhouetted, so it falls back to a plain <img>. Absent => treated as opaque.
    logoLightHasAlpha: v.optional(v.boolean()),
    logoDarkHasAlpha: v.optional(v.boolean()),
    createdBy: v.id("users"),
    createdAt: v.number(),
  })
    .index("by_key", ["key"])
    .index("by_owner", ["ownerUserId"])
    .index("by_scope", ["scope"])
    // "Is this blob still referenced?" (lib/blobs.blobReference) — a logo is a
    // storage reference like any other, answered by a point read.
    .index("by_logo_light", ["logoLightStorageId"])
    .index("by_logo_dark", ["logoDarkStorageId"]),

  // Domain -> chart mapping ("charte par domaine"): when Atrium is accessed at a
  // matching host, that chart becomes the DEFAULT (login + app), subject to the
  // group junction at resolution. `domain` is the canonical pattern from
  // convex/lib/domains.ts (exact host OR "*.base" wildcard, base >= 2 labels).
  // `by_domain` is UNIQUE per domain (enforced at write) so resolution can do a
  // bounded point-read per host candidate — never a scan. Admin-managed.
  chartDomains: defineTable({
    chartKey: v.string(),
    domain: v.string(),
    createdBy: v.id("users"),
    createdAt: v.number(),
  })
    .index("by_domain", ["domain"])
    .index("by_chart", ["chartKey"]),

  // Singleton app metadata. Exactly one row (key === "singleton"). Acts as the
  // serialization point for first-admin bootstrap: the first sign-in that finds
  // `adminAssigned === false` claims admin AND flips the flag in one
  // transaction; concurrent first sign-ins collide on THIS doc (OCC) and the
  // loser retries, sees the flag set, and becomes "pending".
  // One archive being imported.
  //
  // An import is not a request: an archive holds more rows than a single Convex
  // transaction may write, so it is applied in batches and this row is what the
  // batches agree on. It also makes ABANDONING possible — a half-applied import
  // that could not be identified afterwards would leave a folder of orphaned
  // conversations nobody could name, let alone remove.
  archiveImports: defineTable({
    // Everything imported belongs to whoever performed the import. The owner
    // recorded IN the archive is never honoured: it is a value from a file.
    userId: v.id("users"),
    status: v.union(
      v.literal("applying"),
      v.literal("done"),
      // Being undone (archiveImport.abandonImport): set by the undo's FIRST call,
      // atomically, so no batch or blob registration is accepted while its later
      // calls clean up — a batch landing in between would use bytes the cleanup is
      // about to discard.
      v.literal("abandoning"),
      v.literal("abandoned"),
    ),
    formatVersion: v.number(),
    // What the archive SAYS about where it came from. Compared against this
    // deployment's own identity to decide whether agents may be reattached —
    // never used to decide whether the caller may do anything.
    origin: v.union(v.string(), v.null()),
    // Whether that origin matched, resolved ONCE at the start so every batch
    // applies the same rule even if the identity were to change mid-import.
    fromThisDeployment: v.boolean(),
    // Where the imported conversations land. Null = at the root.
    targetProjectId: v.union(v.id("projects"), v.null()),
    startedAt: v.number(),
    updatedAt: v.number(),
    // Next display position to hand an imported message. Monotonic across the
    // whole import: the source's clock and this one must never interleave inside
    // one conversation, or a queued follow-up sorts ahead of the reply it came
    // after — an answer shown before its question.
    orderCursor: v.optional(v.number()),
    // Where the undo has got to, and whether it has finished with the ROWS.
    //
    // Two phases, because a blob the import's own file row still references
    // cannot be discarded yet: attempting it early and dropping its mapping left
    // nothing able to name those bytes afterwards. Deciding "no rows left" from
    // one page was wrong — a hundred attachments registered before any row fill
    // it entirely — so the phase is carried, not inferred.
    abandonCursor: v.optional(v.union(v.string(), v.null())),
    rowsCleared: v.optional(v.boolean()),
  })
    .index("by_user", ["userId"])
    .index("by_user_status", ["userId", "status"]),

  // What an archive-local identifier became here.
  //
  // An archive references its own rows by the identifiers of the deployment it
  // came from. None of them mean anything here, so each is re-minted and the
  // mapping recorded — batches span calls, so the mapping cannot live in memory.
  archiveImportIds: defineTable({
    importId: v.id("archiveImports"),
    /** The table the identifier belonged to, so two tables cannot collide. */
    kind: v.string(),
    /** The identifier as written in the archive. Opaque; never used as an id. */
    archiveId: v.string(),
    /** What it became here. */
    mappedId: v.string(),
  })
    .index("by_import_kind_archive", ["importId", "kind", "archiveId"])
    .index("by_import", ["importId"])
    // "Does an import in progress hold this blob?" (lib/blobs.blobReference): the
    // blob mappings (kind IMPORT_BLOB_KIND, archiveId = the storage id) by blob.
    .index("by_kind_archive", ["kind", "archiveId"]),

  // This deployment's identity, in a table OF ITS OWN.
  //
  // Deliberately not a field on `appMeta`: that row also carries `adminAssigned`,
  // the first-admin bootstrap lock, and anything that creates it defensively has to
  // pick a value for that lock. `false` re-opens bootstrap and hands admin to the
  // next sign-in; `true` closes it before any admin exists. Neither is a decision
  // the identity has any business making, so it does not share the row.
  deploymentIdentity: defineTable({
    // `atr_` + 32 hex. See lib/deploymentIdentity for what it means, and — more
    // importantly — for the fact that it authorises nothing.
    deploymentId: v.string(),
    // WHICH deployment this identity was minted for, as the backend reported itself
    // at the time. A database restored into a second deployment carries this row
    // with it, and the two would then share one identity: a foreign archive would
    // read as local and reattach against identifiers that mean something else
    // there. Comparing the origin is what lets the clone notice and mint its own.
    // Null when the backend does not report one — no detection is then possible,
    // and the identity is kept rather than churned.
    mintedForOrigin: v.union(v.string(), v.null()),
    mintedAt: v.number(),
  }),

  appMeta: defineTable({
    key: v.string(),
    // One-time rollout flag: has the opt-in agent-enablement backfill run? Set
    // by internal.agents.backfillEnabledOnce so it grandfathers existing present
    // agents to `enabled:true` EXACTLY once (a later new agent stays opt-in).
    agentEnabledBackfillDone: v.optional(v.boolean()),
    // Pagination cursor for the batched enablement backfill (unbounded-safe).
    agentEnabledBackfillCursor: v.optional(v.union(v.string(), v.null())),
    // Rollout start time: the backfill grandfathers ONLY agents that existed
    // before this (a new agent discovered mid-rollout stays opt-in).
    agentEnabledBackfillStartedAt: v.optional(v.number()),
    // Group-manager CLAIM epoch (stamped once by internal.agents.stampAgentClaimEpoch):
    // only an agent row created AFTER it can be claimable. A row that predates it
    // has no enablementDecidedAt history, so "disabled" there may be an admin's
    // decision — never claimable (fail-closed). Absent = nothing is claimable yet.
    agentClaimEpoch: v.optional(v.number()),
    adminAssigned: v.boolean(),
    // Global toggle reserved for future "require admin approval" policy; the
    // pending->user approval flow is always on for now.
    requireApproval: v.optional(v.boolean()),
    // Admin-defined default theme mode, used when a user has no preference.
    // OPTIONAL: when unset, the resolver falls back to "system".
    defaultThemeMode: v.optional(
      v.union(v.literal("light"), v.literal("dark"), v.literal("system")),
    ),
    // Admin-defined GLOBAL default chart (charte graphique) key (P3). Used when a
    // user has no pick (or their pick is no longer available). A builtin key, or
    // unset = the native index.css look. Written ONLY via charts.setDefaultChart
    // (CHARTS_MANAGE), which rejects a key not in BUILTIN_CHART_KEYS.
    defaultThemeName: v.optional(v.string()),
    // Admin-defined default UI language, used when a user has no `locale` pref.
    // OPTIONAL: unset => resolver falls back to BASE_LOCALE. Plain string like
    // profiles.locale — validated at the setter against SUPPORTED_LOCALES.
    defaultLocale: v.optional(v.string()),
    // Admin-defined DEFAULTS for the UI preferences module (inherited by users
    // who have no override). Same keys as profiles.uiPrefs / UI_PREF_KEYS.
    uiPrefDefaults: v.optional(
      v.object({
        showSource: v.optional(v.boolean()),
        showReport: v.optional(v.boolean()),
        copyAssistant: v.optional(v.boolean()),
        copyUser: v.optional(v.boolean()),
        showDelete: v.optional(v.boolean()),
        showTools: v.optional(v.boolean()),
        voiceInput: v.optional(v.boolean()),
        showChatAge: v.optional(v.boolean()),
        // Legacy (pref retired with the sidebar provider badge) — kept so
        // existing documents still validate; ignored by the resolver.
        showChatProvider: v.optional(v.boolean()),
        showUsage: v.optional(v.boolean()),
        autoReadAloud: v.optional(v.boolean()),
        notifSound: v.optional(v.boolean()),
        notifSystem: v.optional(v.boolean()),
        replySound: v.optional(v.boolean()),
      }),
    ),
    // System-level feature enablement. A gated UI pref (e.g. voiceInput) stays
    // locked/greyed and cannot be turned on by users until the admin enables the
    // underlying system here. Absent => not enabled.
    featuresEnabled: v.optional(
      v.object({
        voiceInput: v.optional(v.boolean()),
      }),
    ),
  }).index("by_key", ["key"]),

  // Append-only audit trail for cross-identity (impersonation) actions. Records
  // WHO really acted (`realUserId` = the admin) and AS WHOM (`effectiveUserId` =
  // the impersonated target), so every create / delete / send performed "in
  // place of" a user is attributable to the real operator — the traceability
  // requirement for the impersonation module. This is a NEW table (no existing
  // rows) so its fields are required. NEVER stores message content or other PHI:
  // only the action verb + the resource kind/id that was touched.
  //
  // APPEND-ONLY (SOC2 CC7.3): rows are only ever INSERTED (lib/audit.recordAudit
  // — the sole writer). There is intentionally NO mutation anywhere that patches
  // or deletes an auditLog row (enforced by code review + grep, see
  // compliance/API_CONTROLS.md §7). It is NOT retention-purged (unlike traceEvents)
  // so the trail survives the full audit period.
  auditLog: defineTable({
    at: v.number(),
    action: v.string(), // e.g. "chat.create", "chat.delete", "impersonation.start"
    realUserId: v.id("users"), // the actual signed-in operator
    effectiveUserId: v.id("users"), // the identity the action ran as
    impersonated: v.boolean(), // realUserId !== effectiveUserId
    resource: v.optional(v.string()), // resource kind, e.g. "chat", "project", "message"
    resourceId: v.optional(v.string()),
    // WHAT changed, as references only (never conversation content): the agents a
    // member's restriction added or removed, and a member default before/after.
    // Bounded by the mutation's own cap (BULK_CAP agents).
    details: v.optional(
      v.object({
        agentsAdded: v.optional(
          v.array(v.object({ instanceName: v.string(), agentId: v.string() })),
        ),
        agentsRemoved: v.optional(
          v.array(v.object({ instanceName: v.string(), agentId: v.string() })),
        ),
        defaultAgent: v.optional(
          v.union(v.null(), v.object({ instanceName: v.string(), agentId: v.string() })),
        ),
        previousDefaultAgent: v.optional(
          v.union(v.null(), v.object({ instanceName: v.string(), agentId: v.string() })),
        ),
        // A change naming more agents than one row carries is split across several
        // rows of the same action: this is row `index` of `of` (1-based).
        chunk: v.optional(v.object({ index: v.number(), of: v.number() })),
      }),
    ),
  })
    .index("by_time", ["at"])
    .index("by_real", ["realUserId"]),

  // Full before/after revision log for agent workspace-file writes (CONF-4c,
  // amendment A4: audit with COMPLETE before/after content + rollback source).
  // One row per successful `agentFiles.setAgentFile`; content is bounded by the
  // 64k write cap, so full copies are cheap. Writes are admin-only, so this
  // table stays small. NON-PHI by policy: these are agent RULE files — MEMORY/
  // USER files are admin-only even in read (A3), and their writes land here too,
  // visible only through admin-gated surfaces.
  agentFileRevisions: defineTable({
    instanceName: v.string(), // -> instances.name
    agentId: v.string(), // -> agents.agentId (on instanceName)
    name: v.string(), // workspace file name, e.g. "AGENTS.md"
    before: v.string(), // full content as read by the bridge BEFORE the write
    after: v.string(), // full content AFTER the write
    // Whether `after` is the gateway's CONFIRMED re-read or merely what we asked for.
    // Absent on rows written before the bridge reported a confirmation. A revision
    // that cannot say which of the two it holds is a claim about our intent dressed
    // as a claim about the file.
    afterVerified: v.optional(v.boolean()),
    // The gateway's post-write read said the file was STILL ABSENT. A distinct fact from
    // "unverified": recording the requested content with only `afterVerified: false`
    // conflated a read we could not check with a read that PROVED the write had not
    // landed, and an audit that cannot tell those apart cannot be used to answer
    // "did this change happen".
    afterMissing: v.optional(v.boolean()),
    byUserId: v.id("users"), // the REAL operator (impersonation-aware audit)
    at: v.number(),
  }).index("by_agent_file", ["instanceName", "agentId", "name"]),

  // Agent-file CURATION jobs (auto-management of over-budget agent files). A
  // specialist rationalizes an over-budget file into a PROPOSED revision an admin
  // reviews + approves — the file is NEVER auto-written (silent semantic data
  // loss is the #1 risk). PII HYGIENE: `beforeContent`/`proposedContent` are
  // copies of file content (MEMORY.md holds other users' data) — they are PURGED
  // when the job resolves (applied/rejected/failed), the durable before/after
  // living only in agentFileRevisions on apply.
  agentFileCurations: defineTable({
    instanceName: v.string(),
    agentId: v.string(),
    name: v.string(), // the agent workspace file, e.g. "MEMORY.md"
    // Lifecycle: dispatched -> proposed (specialist replied) -> applied | rejected
    //            | failed (dispatch/validation/stuck). Only "proposed" holds content.
    status: v.union(
      v.literal("dispatched"),
      v.literal("proposed"),
      // Transient: an approve CLAIMED the proposal (transactional lock) and is
      // mid bridge-write. A reject can no longer touch it (race guard).
      v.literal("applying"),
      v.literal("applied"),
      v.literal("rejected"),
      v.literal("failed"),
    ),
    // The file's updatedAtMs when the job READ it — the CAS base for the apply
    // (a concurrent edit since then -> 409, re-curate needed, never a clobber).
    baseUpdatedAtMs: v.union(v.number(), v.null()),
    beforeSize: v.number(), // bytes of the source (for the UI + the never-grow guard)
    // TRANSIENT content (purged on resolve): the source + the specialist proposal.
    beforeContent: v.optional(v.string()),
    proposedContent: v.optional(v.string()),
    proposedSize: v.optional(v.number()),
    budgetChars: v.number(), // the target budget this job curated toward
    requestedByUserId: v.id("users"),
    // "auto" (cron) vs "manual" (admin button) — drives the notification copy.
    trigger: v.union(v.literal("auto"), v.literal("manual")),
    // Admin guidance THIS job was seeded with (the rejection comment of the
    // previous proposal, woven into the curator prompt on a relaunch).
    feedback: v.optional(v.string()),
    // What the admin said when rejecting THIS row (kept for the loop's audit).
    rejectionComment: v.optional(v.string()),
    failureReason: v.optional(v.string()), // stable code on status "failed"
    appliedRevisionAt: v.optional(v.number()), // links to agentFileRevisions on apply
    createdAt: v.number(),
    updatedAt: v.number(),
  })
    .index("by_target", ["instanceName", "agentId", "name"])
    // For the admin list: newest-first ACROSS files (a fresh proposal for one
    // file must not be masked by many rows of another under a name-first sort).
    .index("by_target_updated", ["instanceName", "agentId", "updatedAt"])
    .index("by_status", ["status", "updatedAt"]),

  // A user's project: a named grouping of chats in the sidebar. Per-user.
  projects: defineTable({
    userId: v.id("users"),
    name: v.string(),
    sortKey: v.optional(v.number()), // fractional order key (among siblings)
    color: v.optional(v.string()), // preset token name
    collapsed: v.optional(v.boolean()),
    // Folder nesting (absent = root). Depth is UNLIMITED; cycles are refused
    // server-side (lib/folderTree.canNest) — readers stay defensive anyway
    // (a dangling parent behaves as a root, never loops).
    parentId: v.optional(v.id("projects")),
    // WORKING-SET opt-out for a ROOT folder: true = the user took it out of the
    // left sidebar. It is not hidden anywhere else — it keeps its conversations,
    // still opens by its own page, and is still a destination when moving
    // something. Absent/false = visible (retro-compatible default).
    //
    // ROOT ONLY, deliberately: a nested folder already disappears when its
    // parent is collapsed, and one whose parent is hidden would be reachable
    // from nowhere.
    sidebarHidden: v.optional(v.boolean()),
  })
    .index("by_user", ["userId"])
    .index("by_parent", ["parentId"]),

  // A chat thread owned by exactly one user.
  // WHO ELSE may take part in a chat. A chat has exactly ONE owner
  // (`chats.userId`); every other person who can read it and post to it has a row
  // here. Deliberately a separate table, not an array on the chat: membership is
  // queried from BOTH directions (the chat's roster, and "which group chats am I
  // in" for the sidebar), and an array would make the second one a full scan.
  //
  // WHY ATRIUM OWNS THIS AND THE GATEWAY DOES NOT. OpenClaw 2026.9.2 has no
  // multi-human session: a session has one creator, and everything else is a
  // history association. `session.members.add` does not grant visibility under a
  // role whose `sessions.others` is "none", and a mention is refused unless the
  // recipient can ALREADY read the session. So the gateway keeps seeing ONE human
  // per chat — the owner — and Atrium is the layer that knows about the others.
  // Consequence, load-bearing in routing: a participant's turn must resolve the
  // OWNER's canonical, or it would open a different gateway session and split the
  // conversation in two.
  chatParticipants: defineTable({
    chatId: v.id("chats"),
    userId: v.id("users"),
    /** Who added them — the owner or a manager (provenance). */
    addedBy: v.id("users"),
    addedAt: v.number(),
    /** THIS participant's working-set opt-out. The owner's own preference lives on
     *  `chats.sidebarHidden`, which is per CHAT: applying it to everyone in the
     *  room would let one person's tidying remove the conversation from three
     *  other sidebars. A participant's belongs to their membership. */
    sidebarHidden: v.optional(v.boolean()),
    /** What this person may do in the room. Absent = "member" (every row written
     *  before roles existed was a full participant).
     *   - "viewer"  reads, and may leave;
     *   - "member"  also posts and addresses the room's agents;
     *   - "manager" also invites people and adds agents, like the owner, but never
     *     administers the chat itself (rename, reset, delete stay the owner's). */
    role: v.optional(
      v.union(v.literal("viewer"), v.literal("member"), v.literal("manager")),
    ),
    /** THIS participant's pin. Same reasoning as `sidebarHidden`: `chats.pinned` is
     *  the OWNER's, and a guest who pins a conversation they were invited into must
     *  not reorder the owner's sidebar, nor inherit the owner's pins. */
    pinned: v.optional(v.boolean()),
  })
    .index("by_chat", ["chatId"])
    .index("by_user", ["userId"])
    // Membership test and idempotent add both read this one.
    .index("by_chat_user", ["chatId", "userId"]),

  // The OTHER agents of a conversation. The primary agent is the chat's binding
  // (`chats.instanceName`/`agentId`) and is never a row here.
  //
  // WHY ATRIUM OWNS THIS TOO. OpenClaw (2026.9.6 included) has no agent membership
  // for a session: a session key names exactly one agent, and an agentId that does
  // not match it is refused (session-request-agent.ts). What a gateway CAN do is
  // run another agent on the same history in its own session — which is exactly
  // Atrium's per-turn routing (`perTurnRouting` + `routingSegment`, rehydrated on
  // each switch). This table is therefore not a new transport: it is the list of
  // agents the OWNER has put in the room, which is what everyone in it may address
  // and what the composer offers first.
  chatAgents: defineTable({
    chatId: v.id("chats"),
    instanceName: v.string(),
    agentId: v.string(),
    /** Who added it — the owner or a manager (provenance). */
    addedBy: v.id("users"),
    addedAt: v.number(),
  })
    .index("by_chat", ["chatId"])
    .index("by_chat_instance_agent", ["chatId", "instanceName", "agentId"])
    // The cascades: an instance deleted (prefix) or one agent purged. A room's
    // delegation must not outlive the agent — re-created under the same name, it
    // would come back into rooms nobody added it to. The implicit trailing
    // `_creationTime` bounds the purge's sweep to the rows that predate it
    // (agents.sweepRoomDelegations).
    .index("by_instance_agent", ["instanceName", "agentId"]),

  // KNOWLEDGE SOURCES an agent may search (the `openclaw-knowledge` plugin, >= 4.0), as
  // the bridge's discovery last read them (`knowledge.sources`, one row per instance +
  // agent): feature detection, the operator's allowlist (labels and descriptions only —
  // never a URL, a key or a collection) and the agent's DEFAULT. Written by discovery
  // and by an admin's confirmed write (convex/knowledge.ts); name-bound (swept with the
  // instance). `available: false` + `reason` = the plugin is absent, unreadable, or out
  // of scope for the bridge's socket.
  agentKnowledge: defineTable({
    instanceName: v.string(),
    agentId: v.string(),
    available: v.boolean(),
    reason: v.optional(v.string()),
    configured: v.optional(v.boolean()),
    injection: v.optional(v.string()),
    defaultSources: v.optional(v.array(v.string())),
    overridesAllowed: v.optional(v.boolean()),
    sources: v.optional(
      v.array(
        v.object({
          id: v.string(),
          type: v.string(),
          label: v.string(),
          description: v.string(),
          default: v.boolean(),
        }),
      ),
    ),
    fetchedAt: v.number(),
    // When the BRIDGE sent the read this row holds (its own clock — never compared with
    // Convex's): a reading sent earlier never replaces it, so a discovery started before
    // an admin's confirmed save cannot bring the old default back.
    observedAt: v.optional(v.number()),
    // The agent's default AS WRITTEN in the gateway config (unfiltered; null = key
    // absent): the baseline an admin's write is checked against, so an edit the plugin's
    // effective view hides (a disabled id added) still reads as a change.
    config: v.optional(
      v.object({
        injection: v.union(v.string(), v.null()),
        sources: v.union(v.array(v.string()), v.null()),
      }),
    ),
    // The plugin's contract level (`knowledge.sources.contract`; absent = 1, the 4.0.x
    // contract) and whether the agent has its OWN `allowedSources` in the config (rides
    // with `config`, same snapshot): on a 4.0.x plugin an agent without one cannot have
    // its default written from Atrium — it would narrow its allowlist (codex pass 18).
    contract: v.optional(v.number()),
    ownAllowlist: v.optional(v.boolean()),
    // The last admin write of the default was refused for want of scope on the
    // bridge's socket: the default is shown read-only with that reason until a write
    // succeeds.
    defaultWriteRefused: v.optional(v.string()),
  })
    .index("by_instance_agent", ["instanceName", "agentId"])
    .index("by_instance", ["instanceName"])
    // The admin card pages through the agents that HAVE the plugin (codex pass 22).
    .index("by_instance_and_available", ["instanceName", "available"]),

  // The conversation OWNER's knowledge choice, PER AGENT (a multi-agent room routes turns
  // to agents with different sources, and each per-turn switch opens a fresh gateway
  // session): the bridge puts it on every OpenClaw session this conversation uses with
  // that agent, before the session's first turn (convex/knowledge.ts → /send
  // `knowledgeChoice`). ABSENT = never chosen: the agent's default applies and Atrium
  // touches nothing. `revision` is bumped by every choice; an outcome is only ever
  // recorded for the revision it was made for.
  chatKnowledgeChoices: defineTable({
    chatId: v.id("chats"),
    instanceName: v.string(),
    agentId: v.string(),
    choice: v.union(
      v.object({ kind: v.literal("default") }),
      v.object({ kind: v.literal("off") }),
      v.object({
        kind: v.literal("sources"),
        sources: v.array(v.string()),
        injection: v.optional(
          v.union(v.literal("auto"), v.literal("hybrid"), v.literal("tool")),
        ),
      }),
    ),
    revision: v.number(),
    // An OVERRIDE may still sit on one of this conversation's sessions with this agent:
    // set when a non-default choice is stored, cleared only when a `default` is CONFIRMED
    // on a session (an apply or a turn reports it). Absent on a legacy row = unknown =
    // true. Without it, a `default` turn to a bridge that can no longer reset a session
    // (a rollback) would run under whatever override was left there.
    overrideEver: v.optional(v.boolean()),
    setBy: v.id("users"),
    setAt: v.number(),
    // What happened the last time the choice was put on a session (applied now or by a
    // turn): the composer's pending / error state.
    apply: v.object({
      revision: v.number(),
      status: v.union(
        v.literal("pending"),
        v.literal("applied"),
        v.literal("deferred"),
        v.literal("failed"),
        // The turn went, searching fewer of the chosen sources: the operator took
        // `dropped` out of the agent's allowlist since (codex pass 15).
        v.literal("clamped"),
      ),
      reason: v.optional(v.string()),
      effectiveSources: v.optional(v.array(v.string())),
      // `clamped` only: the chosen source ids no longer searched (ids, never labels).
      dropped: v.optional(v.array(v.string())),
      at: v.number(),
    }),
  })
    .index("by_chat_agent", ["chatId", "instanceName", "agentId"])
    .index("by_instance_agent", ["instanceName", "agentId"]),

  chats: defineTable({
    // THE INTERRUPTION EPOCH: when the user last pressed Stop on this chat.
    //
    // "Stopped" is an INTENTION, and an intention has to be durable. Carried as
    // a status on rows it was overwritten by whatever the gateway said next, and
    // every delivery path had to remember it independently — a parent still
    // streaming at Stop time never got marked, a child whose spawn was never
    // anchored had no block to mark, a late `done` frame restored the result.
    // One epoch, consulted at the single door every post-turn delivery walks
    // through, answers all of them: work that STARTED before this timestamp does
    // not get to deliver afterwards.
    //
    // Monotonic — a second Stop only ever moves it forward.
    stoppedAt: v.optional(v.number()),
    // Projection `on` (phase 4): a queued send is held by a gateway FACT (a run active
    // at the last read, or a run admitted with no bubble yet), which only a read or its
    // expiry ends. A drain re-check is scheduled at that expiry — this is when, so one
    // hold arms one re-check, not one per drain attempt. Absent everywhere else.
    projectedHoldRecheckAt: v.optional(v.number()),
    // …and the ONE scheduled re-check itself: while it is pending no other is armed; when
    // it runs it reads the hold's CURRENT end and re-arms only if still held (each read
    // moves the end — codex phase 4 pass 2 counted 100 rechecks for 100 reads).
    projectedHoldRecheckId: v.optional(v.id("_scheduled_functions")),
    // The transcript projection (phase 4) wrote something for this conversation — set by
    // the very first transcript write, BEFORE any row text is stored. A deletion asks it
    // (`deletionTombstones`): a conversation never projected does no transcript work at
    // all; one that was — even by a texts-only chunk that ran before any read created a
    // cursor — gets its tombstones (codex phase 4 pass 8).
    transcriptSeenAt: v.optional(v.number()),
    userId: v.id("users"),
    title: v.optional(v.string()),
    // The OpenClaw-side chat identifier (used to route sends). Non-secret.
    openclawChatId: v.optional(v.string()),
    // The agent this chat is BOUND to (chosen at creation; auto when the user has
    // exactly one agent, else via the picker). WRITE-ONCE after first dispatch
    // (the sessionKey embeds agentId+canonical → a silent swap forks the gateway
    // session AND changes the idempotencyKey → red-team H1). Non-secret names.
    // OPTIONAL + additive: legacy chats (both null) resolve to the user's default
    // agent at dispatch (docs/MULTI_AGENT_REDESIGN.md §3.3).
    instanceName: v.optional(v.string()), // -> instances.name
    agentId: v.optional(v.string()), // -> agents.agentId (on instanceName)
    // MULTI-AGENT per-turn router (additive). A chat starts SINGLE-agent (the binding
    // above). It flips to `perTurnRouting` the first time a turn is routed to an agent
    // other than the primary; thereafter every turn carries an explicit agent. To keep
    // the locked "the called agent sees the FULL thread" guarantee without re-shipping
    // history every turn, the gateway session is re-keyed ONLY on an agent SWITCH
    // (epoch-on-switch): `routingSegment` (= `turn:<turnId>`) is the openclawChatId the
    // bridge keys on; it changes on a switch (so the fresh-session gate rehydrates the
    // newly-routed agent) and stays stable within a same-agent run (warm, no re-ship).
    // `lastRouted*` is the previous turn's agent, used to detect the switch. Distinct
    // from getChatAgent's `multiAgent` (= "the USER has >1 agent available").
    perTurnRouting: v.optional(v.boolean()),
    lastRoutedInstanceName: v.optional(v.string()),
    lastRoutedAgentId: v.optional(v.string()),
    routingSegment: v.optional(v.string()),
    // How far the history is PINNED to the agents that answered it
    // (chatAgents.pinUnroutedBatch): every message before `through` (_creationTime),
    // and those AT `through` listed in `atThrough`, carries its attribution
    // explicitly, so a primary change stamps only what came after. `_creationTime` is
    // not unique (two documents can share it), hence the ids at the boundary — the
    // messages sharing one creation time, a handful at most. `sawUser`: a user turn
    // lies within the pinned part (the pin rule's state). A long thread is pinned in
    // scheduled batches to the CURRENT primary — which changes no reader's
    // attribution — and the primary changes only once the whole thread is pinned, in
    // the same transaction as the last batch.
    historyPin: v.optional(
      v.object({
        through: v.number(),
        atThrough: v.optional(v.array(v.id("messages"))),
        sawUser: v.boolean(),
      }),
    ),
    // HIDDEN per-user utility chats (absent = a normal conversational chat):
    //  - "documentary": hosts L2 document-fetch turns (own gateway session so the
    //    conversational chats are never re-keyed);
    //  - "summarizer": hosts hybrid-rehydration rolling-summary turns (same hidden
    //    pattern; see docs/HYBRID_REHYDRATION.md).
    // Both are excluded from the sidebar/search.
    kind: v.optional(
      v.union(
        v.literal("documentary"),
        v.literal("summarizer"),
        // "curator": hosts agent-file curation turns — a specialist rationalizes
        // an over-budget agent file (MEMORY.md, rules) into a PROPOSED revision an
        // admin reviews + approves. Same hidden per-user pattern.
        v.literal("curator"),
        // "converter": hosts document-rendition turns — the instance-designated
        // converter agent turns an uploaded/delivered Office file (pptx/docx/xlsx)
        // into a faithful PDF the right-column viewer renders. Same hidden per-user
        // pattern; the file rides the turn as an ATTACHMENT (both providers).
        v.literal("converter"),
      ),
    ),
    // The in-flight documentary fetch this hidden chat is serving — its CONVERSATIONAL
    // source message. Set at dispatch, read at finalize to correlate returned files to
    // the source's references, then cleared. Only meaningful on a `kind:"documentary"`
    // chat. Fetches serialize (one in flight per hidden chat).
    pendingFetch: v.optional(
      v.object({ sourceMessageId: v.id("messages"), createdAt: v.number() }),
    ),
    // Hybrid rehydration: the in-flight SUMMARIZE job this hidden chat is serving.
    // Set at dispatch, read at finalize to store the reply as the target chat's new
    // rolling summary, then cleared. Only meaningful on a `kind:"summarizer"` chat;
    // jobs serialize (one in flight per hidden chat, i.e. per user).
    pendingSummarize: v.optional(
      v.object({
        targetChatId: v.id("chats"),
        // The effectiveOrder of the LAST message the dispatched chunk covers — the
        // summary watermark to advance to on success.
        watermarkTarget: v.number(),
        coveredCountTarget: v.number(),
        createdAt: v.number(),
      }),
    ),
    // Agent-file curation: the in-flight CURATION job this hidden chat is serving.
    // Set at dispatch, read at finalize to store the specialist's reply as a
    // PROPOSED revision (never written live — an admin approves). Only meaningful
    // on a `kind:"curator"` chat; jobs serialize (one in flight per hidden chat).
    pendingCurate: v.optional(
      v.object({
        curationId: v.id("agentFileCurations"),
        createdAt: v.number(),
      }),
    ),
    // Document conversion: the in-flight RENDITION job this hidden chat is serving.
    // Set at dispatch, read at finalize to store the delivered PDF as the source
    // file's rendition, then cleared. Only meaningful on a `kind:"converter"` chat;
    // jobs serialize (one in flight per hidden chat, i.e. per user).
    pendingConvert: v.optional(
      v.object({
        renditionId: v.id("fileRenditions"),
        createdAt: v.number(),
      }),
    ),
    // The last time this converter chat's conversion turn was deliberately HELD (the
    // utility hold, lib/utilityHold.ts). ONE stamp for the user's whole queue: every
    // rendition still pending counts its timeout from the later of this and its own
    // request (fileRenditions.renditionClockStart) — none is left out, however many wait.
    convertHeldAt: v.optional(v.number()),
    archived: v.optional(v.boolean()),
    updatedAt: v.number(),
    // Sidebar organization (all optional — additive on existing rows):
    projectId: v.optional(v.id("projects")), // 0-or-1 project membership
    // When this conversation was imported, and from which deployment.
    //
    // A copy imported back into the deployment it came from is otherwise
    // indistinguishable from its original — same title, same content, same
    // agent. Recording it is what lets a reader tell them apart, and what makes
    // a mistaken import findable afterwards.
    importedAt: v.optional(v.number()),
    importedFromOrigin: v.optional(v.union(v.string(), v.null())),
    // IMPORTED history: the agent this conversation was bound to elsewhere, as a
    // name only. DISTINCT from the per-message label: a message's own label is
    // the agent that answered THAT turn, and a conversation-wide fallback stored
    // per message would override the turn's real agent on a multi-agent chat.
    importedAgentLabel: v.optional(v.string()),
    // BRANCHED chat (chatFork.forkChat): the conversation this one was forked
    // from — provenance only (a badge/affordance later); the fork is otherwise a
    // fully independent chat. Optional/additive; survives the source's deletion
    // as a dangling reference (readers must ctx.db.get and tolerate null).
    forkedFromChatId: v.optional(v.id("chats")),
    // One-shot: set at fork creation, consumed by the dispatch at the OPENCLAW
    // gateway ACK (bridge.consumeForkRehydration — the true acceptance point;
    // never consumed on Hermes, whose bridge-side freshness makes a lingering
    // flag harmlessly inert). While set, getChatRouting marks dispatches with
    // the explicit re-key signal (`routedSwitch`) so the bridge treats the
    // fork's brand-new gateway session as FRESH — the gateway auto-creates the
    // session row (systemSent truthy) during the pre-describe sessions.patch,
    // so without this signal the fork's first OpenClaw turn would be misread
    // as warm and start COLD. The rehydration ENABLE knob is deliberately NOT
    // forced: operator kill-switches still win (a fork on a rehydration-
    // disabled instance starts cold by configuration). An inline-ATTACHMENT
    // first send carries the history beside the file on a gateway from
    // 2026.7.1. KNOWN GAP (same as the post-reset one): the first send ships
    // bare and still consumes — that fork carries no history until its session
    // next rolls — on an older or unidentified gateway (gateway-crash guard),
    // when no history fits the frame beside the base64 or the gateway announced
    // no maxPayload, and when the history does not fit the live window.
    forkPendingRehydration: v.optional(v.boolean()),
    // Provider-session RESET epoch: bumped by clearProviderChat (the Hermes
    // reset path) even when the slot was already empty. A turn's post-ACK
    // session bind carries the epoch it started under; bindProviderChat
    // refuses a mismatch — the ATOMIC close of the "bind lands after a
    // concurrent /reset and resurrects the discarded session" race (Convex
    // mutations serialize; in-bridge clock comparisons cannot).
    providerResetCount: v.optional(v.number()),
    /** A provider session this chat LOST a reply on, kept READ-ONLY so it can be harvested
     *  once — never resumed (G-47).
     *
     *  Recorded by the same terminal that CLEARS the session, and only for the causes where
     *  the gateway may well have finished the turn we stopped seeing: a dead transport, a
     *  silent provider. A user Stop and a `/reset` clear too, and deliberately record
     *  nothing — the user cancelled, so bringing their reply back would be the opposite of
     *  the feature.
     *
     *  DISTINCT from `openclawChatId` on purpose: `selectPriorSession` reads that slot to
     *  decide what to RESUME, and this session is precisely one nobody may resume. It names
     *  the message that lost the reply, so the harvest lands by id rather than by a
     *  "last message" guess — the heuristic that made the first attempt at this lot
     *  impossible, `send` inserting the user row before dispatch. */
    recoverableSession: v.optional(
      v.object({
        session: v.string(),
        messageId: v.id("messages"),
        at: v.number(),
        /** The instance that PRODUCED the session. Session ids are gateway-LOCAL, so a
         *  handle must never be replayed against another one: a rebind, or a per-turn
         *  routing switch A→B, would otherwise ask B to resume A's id — leaking it to the
         *  wrong target and, on a collision, attributing another conversation's text to
         *  this message (raised in review). Optional for rows written before this field. */
        instanceName: v.optional(v.string()),
        /** The reset EPOCH this handle was written under. Any later bump — a `/reset`, a
         *  second untrusted clear — retires it, so no future clearing path can forget to
         *  revoke it and a reset can never bring back a reply the user discarded (raised in
         *  review). Optional for rows written before this field. */
        resetCount: v.optional(v.number()),
      }),
    ),

    sortKey: v.optional(v.number()), // fractional manual order (lower = higher)
    pinned: v.optional(v.boolean()), // pinned chats sort above unpinned
    color: v.optional(v.string()), // preset token name, list display only
    // WORKING-SET opt-out: true = the user removed this chat from the left
    // sidebar (it stays organized in its folder, reachable via the folder
    // page / search). Absent/false = visible (retro-compatible default).
    // A PINNED chat always shows regardless (pinning is the stronger intent).
    sidebarHidden: v.optional(v.boolean()),
    // OpenClaw session meta, mirrored from the gateway's self-describing
    // `sessions.describe({ key })` so the chat header can surface the model,
    // reasoning (thinking) level, verbosity, and the context-usage meter without
    // the frontend hardcoding any enum. The bridge refreshes this per turn; it is
    // READ-ONLY here (write-back via a later `sessions.patch` increment). Fully
    // OPTIONAL + every inner field optional → additive on existing rows AND
    // forward-compatible (a new thinking level / model surfaces with no schema
    // change). NEVER holds secrets — model/level names are non-sensitive.
    sessionMeta: v.optional(
      v.object({
        model: v.optional(v.string()), // e.g. "gpt-5.5"
        modelProvider: v.optional(v.string()), // e.g. "openai-codex"
        agentRuntime: v.optional(v.string()), // e.g. "codex"
        thinkingLevel: v.optional(v.string()), // current effective level
        thinkingDefault: v.optional(v.string()), // agent default (inheritance src)
        thinkingLevels: v.optional(
          v.array(v.object({ id: v.string(), label: v.string() })),
        ),
        // The session's reasoning VISIBILITY on the gateway (OpenClaw `reasoningLevel`,
        // off|on|stream) as last described — 0.103.0, lib/reasoningDisplay.ts.
        reasoningLevel: v.optional(v.string()),
        // WHICH session the describe-sourced facts above describe: a digest of its instance
        // and session key (lib/reasoningDisplay.ts sessionDigest — the key itself embeds the
        // owner's canonical and the chat id). One meta, several possible sessions.
        describedSession: v.optional(v.string()),
        // Available models for the write-back picker, mirrored once from the
        // gateway's `models.list` (deduped by id). Non-secret labels only.
        availableModels: v.optional(
          v.array(v.object({ id: v.string(), label: v.string() })),
        ),
        verboseLevel: v.optional(v.string()), // e.g. "full"
        // Watermark of the KNOB fields (model, levels, verbose): a describe stamped
        // older than it does not overwrite them — a knob patched while a slower
        // describe was in flight stays patched.
        knobsAt: v.optional(v.number()),
        // The roster's OWN watermark (the publish's `rosterObservedAt`): a roster is
        // ordered by when the gateway ANSWERED it, not by the describe it rode with —
        // a describe held across a slow `models.list` is older than its roster.
        rosterAt: v.optional(v.number()),
        // The owner (agent id; "" = connection-wide) the roster on record was asked
        // for: an omitted roster is kept for the SAME owner only.
        availableModelsOwner: v.optional(v.string()),
        // The gateway's session token counter, read from `sessions.describe`.
        totalTokens: v.optional(v.number()),
        // The SAME upstream counter, read from the per-turn usage stamp instead.
        // CORRECTION (established by reading the gateway sources): these two are
        // NOT "cumulative vs real window fill" as this comment used to claim —
        // they are one field sampled at two moments, and its derivation can fall
        // back to a RUN-CUMULATIVE accumulator. Neither is a dependable window
        // fill, which is why the gauge guards BOTH against absurd values and
        // prefers `estimatedPromptTokens` when the gateway provides it.
        activeTokens: v.optional(v.number()),
        // The gateway's OWN pre-prompt estimate of the assembled prompt and its
        // budget — the numbers it uses for its own display, and the only ones
        // that account for what the counters above miss (tool schemas, injected
        // context). Absent when its pre-prompt check did not run (notably under a
        // context engine that owns compaction), which is exactly when the gauge
        // must say "unknown" rather than show a counter.
        estimatedPromptTokens: v.optional(v.number()),
        promptBudgetBeforeReserve: v.optional(v.number()),
        overflowTokens: v.optional(v.number()),
        // The last compaction FAILED and will not be retried (G-08): the session
        // did NOT shrink, so the next turn is very likely to hit the context
        // wall. A VERDICT, not a number — the gauge's counters can look
        // comfortable while this is true, which is exactly the production
        // symptom. Cleared by a compaction that actually completed.
        sessionOverfull: v.optional(v.boolean()),
        sessionOverfullAt: v.optional(v.number()),
        // When the user RESET this conversation's gateway session. A fence, not
        // a display value: a compaction event of the PREVIOUS session can still
        // be in flight when the reset lands, and applying its verdict afterwards
        // would leave a brand-new session permanently warned (the verdict is
        // preserved across every later meta refresh, so nothing would clear it).
        sessionResetAt: v.optional(v.number()),
        // Observation time of the three fields above. The bridge's meta and
        // usage writes are BOTH fire-and-forget and can arrive out of order, so
        // this watermark decides who wins: a late post-turn stamp must not erase
        // a NEWER estimate, and a late pre-turn snapshot must not resurrect an
        // older one. Same role `activeTokensAt` plays for the usage stamp.
        estimateAt: v.optional(v.number()),
        // The gateway's freshness flag for its token counter: false = the number
        // is stale. Upstream leaves the reading unknown in that case; so do we,
        // rather than freeze a percentage that no longer reflects the session.
        totalTokensFresh: v.optional(v.boolean()),
        // Bridge observation time of activeTokens: fire-and-forget POSTs can
        // arrive out of order — Convex rejects stale writes by this stamp.
        activeTokensAt: v.optional(v.number()),
        contextTokens: v.optional(v.number()), // context window size
        estimatedCostUsd: v.optional(v.number()),
        // Facts the HERMES gateway reports on its terminal and Atrium used to drop
        // (G-50). `compactionCount` is the one that matters most: the gateway counts its
        // own compactions, and that count rides the terminal — whereas the `status.update`
        // marker is broadcast `dropIfSlow` upstream and a slow consumer simply never sees
        // it. A count also distinguishes one compaction from five, which a marker cannot.
        compactionCount: v.optional(v.number()),
        // The gateway's OWN occupancy reading, kept BESIDE the two token counts the gauge
        // is derived from rather than replacing them: when the two disagree, that is the
        // finding, and overwriting one with the other would erase it.
        contextPercent: v.optional(v.number()),
        activeSubagents: v.optional(v.number()),
        apiCalls: v.optional(v.number()),
        // Observation watermark for the four fields above. They ride a turn's TERMINAL,
        // off the ordered chain, so two reports can land inverted; the POINT-IN-TIME pair
        // is ordered by this stamp (the two CUMULATIVE counters need none — they can only
        // grow, so their own previous value is the floor).
        terminalFactsAt: v.optional(v.number()),
        // WHO MAY ACT on the gateway session, and with what permissions (OpenClaw
        // 2026.9.6, convex/lib/sessionAccess.ts): its visibility, Atrium's connection's
        // sharing role on it, its permission mode (`null` = the session sets none, so
        // the agent's or the gateway's default applies; absent = not reported), whether
        // a mode change is being applied, and the working root that goes with a mode.
        // Shown to every reader of the conversation; the mode is also sent back as the
        // send guard. Strings, not literals: the bridge validates against the vendored
        // enums and a future value must not fail the whole meta write.
        visibility: v.optional(v.string()),
        sharingRole: v.optional(v.string()),
        permissionMode: v.optional(v.union(v.string(), v.null())),
        permissionModePending: v.optional(v.boolean()),
        sessionRoot: v.optional(v.string()),
        // Watermark of the five fields above — the describe's clock, like `knobsAt`.
        accessAt: v.optional(v.number()),
        updatedAt: v.optional(v.number()),
      }),
    ),
    // User-chosen per-chat OpenClaw overrides (write-back via `sessions.patch`).
    // INTENT, distinct from `sessionMeta` (the gateway's confirmed live TRUTH):
    // the bridge applies these immediately when changed AND re-applies them
    // before each turn so they survive a session reset/roll. Optional + additive
    // + every inner field optional → forward-compatible. NEVER holds secrets.
    sessionSettings: v.optional(
      v.object({
        thinkingLevel: v.optional(v.string()), // reasoning level id
        model: v.optional(v.string()), // model id
        fastMode: v.optional(v.boolean()), // CONF-4a "Vitesse" (bench: true/false/null patchable)
        // 0.103.0 — "Afficher le raisonnement" for THIS conversation. Absent = inherited:
        // the agent's exception (`agents.showReasoningDefault`), else the instance's
        // default (`instances.showReasoningDefault`). Atrium's own display decision, never a
        // gateway unset: the bridge is told the effective value (lib/reasoningDisplay.ts).
        showReasoning: v.optional(v.boolean()),
        // Field names UNSET by the user (per-line ↺). Persisted IN the intent so
        // an unset survives a bridge outage exactly like a set: the bridge
        // re-applies `{<field>: null}` per turn (idempotent). A field is removed
        // from `clears` when it is set again. (Red-team P2-4.)
        clears: v.optional(v.array(v.string())),
      }),
    ),
    // The OWNER's execution-permission choice for this conversation (see
    // convex/permissionMode.ts): "default" = the agent's configured policy (the
    // gateway override cleared), else one OpenClaw mode. The bridge puts it on every
    // OpenClaw session the conversation uses, before that session's first turn.
    // ABSENT = never chosen: the gateway is left alone, exactly as before.
    // Bumped by every choice: an on-the-spot apply carries the revision it was made
    // for, and an outcome of an older one is never recorded as the current one's.
    permissionModeRevision: v.optional(v.number()),
    // The conversation's inline-widget override (convex/widgets.ts setChatWidgets):
    // `true` = widgets OFF in this conversation even where the instance allows them.
    // ABSENT = follow the instance (on by default). Read at dispatch
    // (bridge.ts lastGateBeforeSend), so a change applies from the next turn.
    widgetsDisabled: v.optional(v.boolean()),
    permissionModeChoice: v.optional(
      v.union(
        v.literal("default"),
        v.literal("read-only"),
        v.literal("guarded"),
        v.literal("workspace"),
        v.literal("full"),
      ),
    ),
    // What happened the last time the choice was applied on the spot (the composer's
    // pending / error state). `mode` is the choice this outcome is for, so an outcome
    // of an older choice never reads as the current one's.
    permissionModeApply: v.optional(
      v.object({
        mode: v.string(),
        // The choice revision this outcome is for (absent on rows written before it).
        revision: v.optional(v.number()),
        // Re-applies of THIS revision triggered by an older apply that may have landed
        // after it (bounded: see recordPermissionModeApply).
        repairs: v.optional(v.number()),
        status: v.union(
          v.literal("pending"),
          v.literal("applied"),
          v.literal("deferred"),
          v.literal("failed"),
        ),
        // A closed vocabulary (bridge permission-mode.ts PERMISSION_MODE_FAILURES, plus
        // the transport's own `bridge_unreachable` / `no_agent`) — never gateway prose.
        reason: v.optional(v.string()),
        at: v.number(),
      }),
    ),
    // Timestamp of the last COMPLETED assistant reply (stamped by stream.finalize,
    // status "complete" only — never error/aborted). The single arrival signal the
    // sidebar consumes for the flash / unread dot / reply sound: compared against
    // the user's chatReads.lastSeenAt. Distinct from `updatedAt`, which bumps at
    // turn START (ordering) — this one flips when the answer has fully LANDED.
    lastAssistantAt: v.optional(v.number()),
    // THE TRASH (convex/trash.ts). A deleted conversation is not removed at once: it
    // is set aside here, hidden everywhere (every access check reads it —
    // lib/chatAccess.isTrashed) and restorable by its owner, until `purgeAfter`, when
    // the daily purge removes it and everything it holds for good. The three are set
    // and cleared together. `trashedBy` is the REAL account that pressed the button
    // (an admin acting as the owner is named, not hidden behind the owner).
    // Distinct from `archived`, a flag every reader already filters but nothing sets.
    trashedAt: v.optional(v.number()),
    purgeAfter: v.optional(v.number()),
    trashedBy: v.optional(v.id("users")),
  })
    .index("by_user", ["userId"])
    // The owner's trash, newest first; an absent `trashedAt` sorts before every
    // number, so a lower bound selects the trashed rows only.
    .index("by_user_trashed", ["userId", "trashedAt"])
    // The purge cron's range (due rows first) and the admin's trash listing.
    .index("by_purge_after", ["purgeAfter"])
    // Hidden-utility-chat lookups (the summarizer engine checks per turn-finalize):
    // point-read instead of scanning all the user's chats (codex P2).
    .index("by_user_kind", ["userId", "kind"])
    // Bounded sidebar read (listChats): most-recent window by updatedAt + the
    // pinned set of ANY age, so a user's chat list can grow without listChats
    // ever doing an unbounded .collect() (which busts Convex's per-function op
    // budget on a heavy account — observed in prod).
    .index("by_user_updated", ["userId", "updatedAt"])
    .index("by_user_pinned", ["userId", "pinned"])
    .index("by_project", ["projectId"]),

  // Per-user per-chat read state (multi-chat UX). One row per (user, chat),
  // upserted when the user OPENS/VIEWS the chat. The sidebar derives the
  // unread dot client-side: chat.lastAssistantAt > lastSeenAt. Rows only exist
  // for chats visited since the feature shipped — a chat with NO row shows no
  // dot (quiet adoption: no wall of stale dots on first deploy). Kept OUT of
  // listChats (its own light query) so the hottest sidebar query gains no
  // extra reads (prod listChats saturation lesson).
  chatReads: defineTable({
    userId: v.id("users"),
    chatId: v.id("chats"),
    lastSeenAt: v.number(),
    // The bookmark this user last placed or jumped to in this chat (their
    // "working position"). Opening the chat auto-scrolls to it; cleared when
    // that bookmark is deleted. Absent = open at the bottom as usual.
    activeBookmarkId: v.optional(v.id("chatBookmarks")),
  })
    .index("by_user_chat", ["userId", "chatId"]) // upsert point-read
    // Sidebar map: read DESC on lastSeenAt so the bounded window keeps the
    // MOST RECENTLY seen chats (a plain by_user take() would return the 500
    // oldest-created rows and silently drop current chats — codex P2).
    .index("by_user_seen", ["userId", "lastSeenAt"]),

  // PER-USER conversation bookmarks (IntelliJ-style): a named anchor into a
  // chat, at message granularity or at one top-level markdown block inside a
  // long message (blockIndex = index of the direct child in the rendered
  // markdown container; a finished message only ever APPENDS blocks, so the
  // index is stable; jump falls back to the top of the message if it is gone).
  // The anchor triple (chatId, messageId, blockIndex) is deliberately a
  // standalone concept: the upcoming cross-conversation references reuse it.
  // Kept OUT of listChats (own light queries — prod saturation lesson).
  chatBookmarks: defineTable({
    userId: v.id("users"),
    chatId: v.id("chats"),
    messageId: v.id("messages"),
    // Absent = the whole message (anchor at its top).
    blockIndex: v.optional(v.number()),
    // Optional user-given name (IntelliJ "Rename Bookmark").
    label: v.optional(v.string()),
    createdAt: v.number(),
  })
    // Per-chat list (the nav rail + markers) + toggle point-lookup.
    .index("by_user_chat", ["userId", "chatId"])
    // Sidebar "has bookmarks" map, bounded read across the user's chats.
    .index("by_user", ["userId"]),

  // Individual messages within a chat. Streaming assistant text is patched in
  // place on `text` (reactivity -> assistant-ui re-render).
  messages: defineTable({
    // The gateway session key this ASSISTANT turn ran under (bridge echo via
    // startAssistant; absent on user rows + pre-feature turns). Internal join key
    // (deterministic reply-to-send correlation for the summarize engine); never
    // projected to clients.
    turnSessionKey: v.optional(v.string()),
    // 0.102.1 (Codex pass 2): the bridge opened this bubble for a turn of the transcript
    // projection (an OpenClaw session) — its end is the gateway's, never the stuck-stream
    // watchdog's (stuckStreams `projectedOpenClawBubble`). Stated by the run's own bridge at
    // the opening, so the watchdog decides on the message it already read: no read of the
    // conversation's instance, nothing for a Hermes bubble (never set there). Absent on
    // bubbles opened before 0.102.1 (the conversation's transcript facts decide then).
    projectedTurn: v.optional(v.boolean()),
    // The agent an IMPORTED message was answered by, as a name only.
    //
    // Inert by construction: no routing path reads it. It exists because absence
    // of `routedAgentId` already MEANS something — "inherit the turn's agent, else
    // the chat's" — so leaving an imported message unrouted would attribute it to
    // whichever agent the reader later binds the conversation to. The archive
    // would appear to say something it does not.
    importedAgentLabel: v.optional(v.string()),
    chatId: v.id("chats"),
    userId: v.id("users"), // owner (denormalized for cheap access checks)
    // WHO IS NAMED in this message. The SPAN is stored, not just the person:
    // re-finding "@Name" later would be wrong the moment two people share a
    // display name, one name contains another, or somebody is renamed — none of
    // which may change what a message meant when it was sent. Offsets are UTF-16
    // code units into `text`, the unit the gateway's own normalizer counts in.
    // Absent on every message that names nobody, which is nearly all of them.
    mentions: v.optional(
      v.array(
        v.object({
          userId: v.id("users"),
          start: v.number(),
          end: v.number(),
        }),
      ),
    ),
    // WHICH AGENTS this user turn is ADDRESSED to, in the order their "@Name"
    // tokens appear in `text` — each one answers in turn (send.ts chains one
    // outbox row per agent). Spans like `mentions`, disjoint from them. Atrium-
    // side routing only: never forwarded to the gateway as a human mention.
    // Absent on every turn that names no agent (it then goes to the primary).
    addressedAgents: v.optional(
      v.array(
        v.object({
          instanceName: v.string(),
          agentId: v.string(),
          start: v.number(),
          end: v.number(),
        }),
      ),
    ),
    // WHO WROTE this message, when it is not the owner. Only set on user messages
    // in a chat with participants (and on their copies in a branch of one);
    // absent everywhere else, which keeps every existing row valid and means "the
    // owner wrote it". Never used for access — `userId` stays the owner precisely
    // so the cheap access checks keep working.
    authorUserId: v.optional(v.id("users")),
    // WHEN the words were WRITTEN, on a COPY (a branch, chatFork): the copy's own
    // `_creationTime` is the copy's, and every check that asks "was this written
    // by its author's CURRENT account" (lib/chatAccess.writtenAtOf) must judge the
    // original writing. Absent = `_creationTime`.
    writtenAt: v.optional(v.number()),
    role: v.union(
      v.literal("user"),
      v.literal("assistant"),
      v.literal("system"),
    ),
    runId: v.optional(v.string()),
    // ASSISTANT rows: the run's name IN THE TRANSCRIPT when the live stream opened the
    // bubble under another one. From OpenClaw 2026.10.33 a queued input's execution is
    // broadcast under the input's client run while its rows keep the execution run; when
    // the gateway's statement of that link reaches the bridge after the bubble opened,
    // `runId` stays the name the bridge writes with (its generation) and this is the run
    // whose rows the bubble shows (stream.ts `linkRunBubble`). Absent everywhere else.
    transcriptRunId: v.optional(v.string()),
    // A LATER SEGMENT of a run (`runSegment` > 0) opened by a steer cut (stream.ts
    // `splitSegment`): the send of the steered user message that opened it — the cut in the
    // transcript that starts the segment is the user row of THAT send (OpenClaw counts every
    // steer, Atrium splits only on its own). Absent everywhere else, and on segments opened
    // before 0.105.2.
    segmentSendId: v.optional(v.string()),
    // ASSISTANT rows, QUEUE MODE (OpenClaw ≥ 2026.10.33, lib/liveTail.ts): the gateway
    // retires recorded text from its live stream, so the bubble's text is only what is not
    // recorded yet, shown after its rows. Set by the first stream write carrying `tail`;
    // a stream write without it (an older bridge) clears it. Absent = cumulative mode.
    liveTail: v.optional(v.literal(true)),
    // …the MARK: the bubble shows its rows up to this `seq`; its later assistant rows are
    // still in its text. Moves only with that text, in one transaction. Absent = 0.
    liveRowsSeq: v.optional(v.number()),
    // …QUEUE MODE LEFT for good: a live text over QUEUE_MAX_TEXT_BYTES (lib/liveTail.ts) — the
    // bubble ends the turn in the cumulative mode, `tail` or not.
    liveTailOff: v.optional(v.literal(true)),
    // …a SETTLED bubble's wait (lib/liveTail.ts): the terminal's text, waiting for the rows
    // its repère needs; the text shown stays until they are stored.
    pendingTail: v.optional(v.string()),
    // …that repère: the mark it moves to, and the rows it needs stored.
    pendingRowsThrough: v.optional(v.number()),
    pendingRowsNeeded: v.optional(v.array(v.object({ runId: v.string(), seq: v.number() }))),
    // …a SETTLED queue bubble's own text, kept apart: `text` is then materialized as its
    // shown rows' composition followed by this, for every reader of the stored text.
    liveTailText: v.optional(v.string()),
    // …the text a settled queue bubble shows BEFORE its rows: an announce merge's parked
    // parent reply (`announcePrefix`, consumed by the terminal), kept for the composition.
    queueLead: v.optional(v.string()),
    // A settled queue bubble whose stored `text` is NOT its whole answer (cut to fit beside
    // its own text and lead, or composed from rows not all read): a reader of `text` alone —
    // an export, a fork — composes it again (lib/liveTail.ts `wholeQueueText`).
    queueTextCut: v.optional(v.literal(true)),
    // USER rows only: the send identity of the dispatch that carried this message (the
    // outbox row's `sendId`, see there) — the key the transcript's `"<sendId>:user"` row
    // is reconciled on (invariant I3). The LAST dispatch wins (a regenerate re-sends the
    // same message under a new key). Absent before 0.92.0 and on Hermes targets.
    sendId: v.optional(v.string()),
    // USER rows: the send identities this message carried BEFORE its current `sendId`
    // (newest last, at most MAX_PRIOR_SEND_IDS — lib/sendIdentity `sendIdChange`). Each
    // may have run at the gateway: deleting the message tombstones their runs too, with
    // no read (codex phase 4 pass 13). Written in the patch that changes `sendId`.
    priorSendIds: v.optional(v.array(v.string())),
    // ASSISTANT rows of a projected conversation (phase 4, codex pass 22): an upload into
    // this message is under way until this time (the bridge's own window per upload,
    // capped — stream.noteUploadStarted). A file job the transcript settled waits for it;
    // cleared by the run's live terminal, else it simply expires.
    uploadsInFlightUntil: v.optional(v.number()),
    // ASSISTANT rows the TRANSCRIPT settled from an INFERRED outcome (an idle read, no
    // terminal of the run's own — codex phase 4 pass 24): the run's live terminal may
    // still correct it (complete → error). Absent once confirmed or corrected, and on
    // every bubble an explicit terminal settled — that outcome is never overridden.
    closeInferred: v.optional(v.boolean()),
    // ASSISTANT rows of a projected conversation, while STREAMING with no socket of the
    // bridge on them: the retry chain a socket close started (stuckStreams.
    // continueResumeChain holds its state table). `at`: when the gateway is asked next —
    // it names the one link in charge; `since`: the latest close; `closes`: the closes
    // noted, so that an answer to a question asked before a newer close does not end the
    // chain. Absent: no chain in flight.
    resumeChain: v.optional(
      v.object({ at: v.number(), since: v.number(), closes: v.number() }),
    ),
    // ASSISTANT rows of a projected conversation: what is KNOWN of a turn the gateway cut
    // (a restart, a stop), as facts — never an error of the reader's making. `shutdown`:
    // the gateway announced it on the turn's socket before that socket closed (the
    // bridge's report, stuckStreams.resumeChatStreams). `recoveryRunId`: the gateway's own
    // restart recovery resumed the turn — its entry (`provenance.sourceTool:
    // "main_session_restart_recovery"`) follows this run's rows, and that run answers
    // (lib/restartRecovery.ts), read from the rows at every projection pass.
    // `cutCallIds`: the tool calls the cut left without a result, proven by the rows
    // right before the entry (`cutCallsBefore`) — set and removed with `recoveryRunId`.
    // `shutdown` is removed when the turn resumes live. The reader is told of the
    // interruption when `recoveryRunId` is set, and only then: `shutdown` chooses the
    // words (a restart, a stop), it never states an interruption by itself.
    interruption: v.optional(
      v.object({
        shutdown: v.optional(v.union(v.literal("restart"), v.literal("stop"))),
        recoveryRunId: v.optional(v.string()),
        cutCallIds: v.optional(v.array(v.string())),
      }),
    ),
    // ASSISTANT rows of a projected conversation (phase 5, design §14): the DISPLAY GROUP
    // this bubble belongs to — the id of the group's first message — when consecutive
    // bubbles of one delegation chain show as one (convex/lib/delegationChain.ts). A
    // recomputable CACHE (displayGroups.regroup), never a decision: absent = shown alone.
    displayGroupId: v.optional(v.string()),
    // PROJECTION `on` (final design §3.4, step 3): how this bubble shows its transcript rows
    // — each row's span in `text`, then its files (by block index / artifact id, resolved
    // through `transcriptFiles`), then its tool blocks — in the gateway's display order
    // (lib/bubbleProjection.ts `composeBubble`). Written with the composed text; absent on
    // every bubble the rows never composed (they keep the text + parts rendering).
    rowLayout: v.optional(
      v.array(
        v.object({
          entryId: v.string(),
          start: v.number(),
          end: v.number(),
          files: v.optional(
            v.array(
              v.object({
                blockIndex: v.number(),
                artifactId: v.optional(v.string()),
                // A remote https reference, shown as is (never copied): its URL and facts.
                remoteUrl: v.optional(v.string()),
                label: v.optional(v.string()),
                mimeType: v.optional(v.string()),
              }),
            ),
          ),
          // The row's blocks are known (a bridge that sends them): its tool cards are the
          // row's own. Absent: an older bridge sent text only — the live cards stay shown.
          blocks: v.optional(v.boolean()),
          // 0.103.0: the row carries the model's reasoning, shown above it — its text read
          // from the row when the reader opens it (messages.ts `getRowReasoning`), never in
          // the bubble's text nor in the window.
          thinking: v.optional(v.boolean()),
          // 0.103.0: the row is the agent's work note: its text is shown as such.
          commentary: v.optional(v.boolean()),
          // The row as its blocks, in order: text spans of the bubble's text and file block
          // indexes ("Intro", image, "Outro", audio). Absent: the span, then the files.
          items: v.optional(
            v.array(
              v.union(
                // `capped` (0.101.3): the span is a text the gateway's display cap cut.
                v.object({ kind: v.literal("text"), start: v.number(), end: v.number(), capped: v.optional(v.boolean()) }),
                v.object({ kind: v.literal("file"), blockIndex: v.number() }),
              ),
            ),
          ),
          tools: v.optional(
            v.array(
              v.object({
                toolCallId: v.string(),
                name: v.optional(v.string()),
                status: v.union(v.literal("call"), v.literal("result"), v.literal("error")),
                // The call this card ran inside (the Control UI's nesting key,
                // ui/src/lib/chat/tool-cards.ts:383): the card is ranked under its parent.
                parentToolCallId: v.optional(v.string()),
              }),
            ),
          ),
          // The inline widgets the row names (a managed canvas document), with the carrier
          // that named it: `tool` (the session's own `show_widget` result) registers the
          // view to the conversation; the others are shown only for a registered view
          // (lib/rowParts.ts `syncBubbleRowParts`).
          widgets: v.optional(
            v.array(
              v.object({
                viewId: v.string(),
                title: v.optional(v.string()),
                preferredHeight: v.optional(v.number()),
                origin: v.union(v.literal("tool"), v.literal("canvas"), v.literal("shortcode")),
              }),
            ),
          ),
          // On the LAST row only: what the layout left out past its bounds (lib/
          // bubbleProjection.ts `LAYOUT_MAX_*`), counted — shown as such, never laid out
          // without its facts.
          cut: v.optional(
            v.object({
              rows: v.optional(v.number()),
              files: v.optional(v.number()),
              tools: v.optional(v.number()),
              widgets: v.optional(v.number()),
            }),
          ),
        }),
      ),
    ),
    // ASSISTANT rows a DELIVERY run (announce / requester-settle / background task)
    // opened as its OWN bubble on a projected instance, instead of reopening its parent
    // (phase 5): the empty-delivery verdict of the merge path does not apply to it.
    deliveryOwnBubble: v.optional(v.boolean()),
    // …and the identity of that delivery (lib/deliveryRuns `deliveryIdentityKey`: a settle
    // wake's batch, whatever its yield/retry suffix; else the run id) — what a replay or a
    // `:retry-N` finds its bubble by (codex phase 5 pass 6 #1).
    deliveryKey: v.optional(v.string()),
    // ASSISTANT rows of a service job whose status-dependent correlates (summarizer,
    // curator) wait for the run's live terminal, the outcome being only inferred (codex
    // phase 4 pass 25 — stream.settleStatusJobs). Removed when they run, once.
    statusJobsDeferred: v.optional(v.boolean()),
    // USER rows of a conversation whose instance runs the transcript projection `on`
    // (redesign phase 3, design §3.2): what the GATEWAY says it does with this input —
    // the ACK is a guard, not a reply. `accepted` (ACK started/in_flight), `queued`
    // (the gateway's own queue, 9.7+ explicit flag), `steered` (injected into the run
    // in progress: its `<sendId>:user` row names a `steerTargetRunId`), `persisted`
    // (its row is in the transcript), `cancelled` / `interrupted` (pendingInputs).
    // Absent = legacy path, or no fact yet. Display only: no decision reads it.
    custody: v.optional(
      v.union(
        v.literal("accepted"),
        v.literal("queued"),
        v.literal("steered"),
        v.literal("persisted"),
        v.literal("cancelled"),
        v.literal("interrupted"),
      ),
    ),
    // ASSISTANT rows: the run's bubble was SPLIT at a steered input (phase 3, CU-20 —
    // the Control UI cuts the run's stream at the steered user row). 1, 2, … for the
    // segments after the first, which keeps the field absent. Same `runId` on every
    // segment: the projection measure counts one run, not one duplicate per segment.
    runSegment: v.optional(v.number()),
    // The OUTBOX row whose dispatch produced this turn — the only CORRELATION

    // between a queued send and the assistant reply it caused. Written by

    // `startAssistant` from the id the bridge received in its `/send` body.

    // Without it, "did this send ever run?" is unanswerable: a delivery run, a

    // spontaneous talk turn and this row's own reply are indistinguishable, and

    // outboxReconcile would have to choose between swallowing a message and

    // showing a card next to a real reply. Absent on gateway-initiated turns

    // (announce/task deliveries, talk) — which is itself the signal.

    dispatchOutboxId: v.optional(v.string()),
    // ANNOUNCE MERGE (sub-agent result lands in the SAME bubble): when a
    // gateway announce-run reopens this finished message, the pre-announce
    // text is parked here so finalize can recompose `prefix + separator +
    // announce text` (the run's final frame carries ONLY the announce text).
    // Set on reopen, cleared by finalize. Absent on every normal turn.
    announcePrefix: v.optional(v.string()),
    // Every announce run already MERGED into this message (bounded), so a
    // rebroadcast of an older announce (bridge restart) can be recognized even
    // after a NEWER announce overwrote `runId` — without it, replaying A after
    // merging A then B would re-append A's result.
    mergedAnnounceRuns: v.optional(v.array(v.string())),
    // Was this bubble a user TURN before any delivery merged into it? Stamped
    // ONCE, at the first reopen, and never cleared — because the reopen rotates
    // `runId` to the delivery run and never restores it, so afterwards nothing
    // else can answer the question. `mergedAnnounceRuns` cannot: a STANDALONE
    // delivery bubble (created when no engagement row resolved) can itself
    // become the parent of the next same-tool delivery through the chain
    // fallback, and would then look exactly like a reopened turn. ABSENT on rows
    // written before this field existed — readers fall back to the old inference,
    // which errs toward "a turn" and therefore toward surfacing.
    mergedIntoTurn: v.optional(v.boolean()),
    // HAND-OFF CONTINUATION: the text offset at which a yielded turn's
    // continuation (the gateway's `announce:requester-settle:…:yield-N` run,
    // merged back into this bubble by stream.startAssistant) begins. Stamped
    // ONCE, at the first such merge; never rewritten. The reader renders the
    // delegated children's own replies AT this offset — after what the turn
    // itself said, before the conclusion the continuation writes — whatever order
    // the two actually arrived in. Absent on every other bubble.
    continuationAt: v.optional(v.number()),
    // ONE ENTRY PER MERGED HAND-OFF CONTINUATION, in merge order: where that
    // continuation's text begins (`at`) and which settled children it answered for
    // (`childRunIds`, the ids its `announce:requester-settle:…` run named). A
    // continuation can delegate and yield AGAIN (`:yield-2`), and its children's
    // replies belong before ITS conclusion, not before the first one — a single
    // offset put them above the very text that asked for them. Supersedes
    // `continuationAt` for every merge made since; rows holding only
    // `continuationAt` keep rendering as before. Bounded in stream.ts.
    continuations: v.optional(
      v.array(
        v.object({
          at: v.number(),
          childRunIds: v.array(v.string()),
        }),
      ),
    ),
    // TRANSIENT replay window: the DEADLINE (epoch ms) until which addPart
    // dedupes media by filename (a replay re-uploads the bytes, so storageIds
    // never match). A deadline — not a boolean — so it self-expires and an
    // older armer's cleanup timer can never shorten a newer window; outside
    // it, dedup stays exact so a legitimate late file with a reused name is
    // never swallowed. Set on rebroadcast/resume, cleared on merge/expiry.
    announceReplayArmed: v.optional(v.number()),
    // WHICH announce run the armed window replays — the dedup must compare
    // against THAT run's parts, not `runId` (which a newer merge may have
    // rotated to a different announce). Set/cleared with the window.
    announceReplayRun: v.optional(v.string()), // OpenClaw runId for assistant turns
    // INGEST AUTHORIZATION stamp (durable twin of streamingText.boundInstance):
    // the instance whose bridge STARTED this assistant turn, validated
    // atomically at startAssistant/announce-reopen. Message-scoped ingest
    // writes (addPart/advancePlan/finalize/updateRunId) compare against it —
    // so per-turn ownership SURVIVES finalize (the live row is deleted then,
    // and the chat-level check alone would let another routed instance write
    // into the terminal message). Absent = pre-isolation message → chat check.
    boundInstance: v.optional(v.string()),
    // MULTI-AGENT per-turn routing: which agent THIS turn was routed to — the user
    // message the user addressed to a specialist, and the assistant reply that answered
    // it. One visible thread can route different turns to different agents; these record
    // the per-turn agent so the thread attributes each reply and the composer can default
    // to the last-used agent. ABSENT/undefined = the chat's primary agent (chat.agentId) —
    // backward-compatible with every existing single-agent message.
    routedInstanceName: v.optional(v.string()),
    routedAgentId: v.optional(v.string()),
    // LOGICAL turn-order key (see lib/messageOrder). Set ONLY on a mid-turn QUEUE
    // follow-up: a SENTINEL while parked (sorts last), re-stamped to the real dispatch
    // time on drain. Unset for idle sends + assistant messages (their _creationTime IS
    // their order). Consumers order by `effectiveOrder` (orderTime ?? _creationTime).
    orderTime: v.optional(v.number()),
    status: v.union(
      v.literal("streaming"),
      v.literal("complete"),
      v.literal("error"),
      v.literal("aborted"),
    ),
    // The FIRST terminal transition's timestamp (stamped once by stream.finalize,
    // never rewritten by re-finalize/late part writes) — the stable end of the
    // generation window for the reply-duration UI. OPTIONAL (additive).
    finalizedAt: v.optional(v.number()),
    // The user STOPPED the conversation while this block's delegated work was
    // still running. The block itself had already SETTLED — it wrote its reply
    // and finished — so `status` cannot carry the fact and its text must not be
    // rewritten: what the agent did say stands. This marks the block whose work
    // was cut short, which is the one the reader is looking at when they press
    // Stop. OPTIONAL (additive).
    interruptedAt: v.optional(v.number()),
    // VISIBLE auto-retry state (the Claude-Code-style "retrying (N/2)…"
    // countdown): stamped by turnRetry when a bounded re-dispatch of this
    // errored zero-content turn is SCHEDULED; cleared when it fires (the
    // message is deleted on redispatch, patched clear on stand-down). The
    // error card renders the attempt + countdown from it.
    autoRetry: v.optional(
      v.object({ attempt: v.number(), maxAttempts: v.number(), firesAt: v.number() }),
    ),
    // What became of that retry when the card SURVIVES it — the only cases a reader
    // sees (a retry that ran deletes this card). `stood_down`: it fired and did not
    // run, for `reason` (turnRetry's stand-down vocabulary). `exhausted`: this card
    // is itself the result of the last allowed attempt. Absent = no retry was ever
    // attempted for this card (or it predates this field), and the card claims none.
    // OPTIONAL (additive).
    autoRetryOutcome: v.optional(
      v.object({
        outcome: v.union(v.literal("stood_down"), v.literal("exhausted")),
        reason: v.optional(v.string()),
        attempt: v.number(),
        maxAttempts: v.number(),
        at: v.number(),
      }),
    ),
    text: v.string(),
    // A2 streaming (decision A2): during a turn, token deltas are patched into
    // this UN-INDEXED live field — NOT into `text` — so each ~50ms flush does NOT
    // re-index the search index (the per-flush reindex amplifier). At finalize the
    // authoritative text is written ONCE into the searchable `text` and `liveText`
    // is cleared. `listByChat` returns `liveText` while streaming, `text` when done,
    // so the browser streams token-by-token with no frontend change and `text`
    // stays the single searchable/durable copy. OPTIONAL (additive on existing rows).
    liveText: v.optional(v.string()),
    // QUOTE-REPLY anchor (user messages): the assistant message + block this
    // turn replies to, with the excerpt captured AT CLICK TIME (the display +
    // prompt truth even if the quoted message is later edited/deleted). All
    // additive; blockIndex absent = the whole message. The prompt PREAMBLE is
    // composed at dispatch/rehydration from these (never stored in `text`).
    quotedMessageId: v.optional(v.id("messages")),
    quotedBlockIndex: v.optional(v.number()),
    quotedExcerpt: v.optional(v.string()),
    // SEVERAL passages in one turn. New rows write ONLY this array and leave the
    // three singular fields above absent; rows predating it keep them. Nothing
    // is backfilled — `quotedRefsOf` (convex/lib/quoteReply.ts) is the single
    // place that reads either vintage, so no caller has to know which it holds.
    quotedRefs: v.optional(
      v.array(
        v.object({
          // OPTIONAL like the singular anchor: a fork or an import can carry a
          // passage whose quoted message did not come along. The excerpt is the
          // display truth; the anchor only adds the jump-to-source.
          messageId: v.optional(v.id("messages")),
          blockIndex: v.union(v.number(), v.null()),
          excerpt: v.string(),
        }),
      ),
    ),
    error: v.optional(v.string()),
    // The STABLE, curated dispatch error CODE (non-PHI: AGENT_NOT_FOUND,
    // ATTACHMENT_TOO_LARGE, …), stored alongside the user-facing `error` text so a
    // diagnosis can read the code without parsing a localized phrase. OPTIONAL.
    errorCode: v.optional(v.string()),
    // WHY this turn closed (gateway_final | recv_timeout | lifecycle_finishing_timeout
    // | …), from the bridge's own account, allowlisted at the ingest boundary
    // (convex/lib/finalizeCause.ts). Diagnosis only — no path reads it to decide
    // anything, and it is content-free by construction (our own enum).
    //
    // It lived on the `chat.gateway_pressure` TRACE alone, and traces expire while
    // the message they explain does not: prod triage 2026-09-21 found an
    // `empty_response` from the previous day, still red, whose traces were already
    // out of retention — seven tool calls, no text, and no way left to say why. The
    // trace also fired conditionally, so an ordinary terminal was often computed and
    // never written at all. The verdict now lives on the object it explains.
    finalizeCause: v.optional(v.string()),
    /** The verdicts of the generations this bubble had BEFORE the current one.
     *
     *  A merged bubble is several turns in one row: an announce reopens it and the
     *  reopen clears `finalizeCause`, because a value left there would be read as
     *  the NEW generation's — a false verdict, which is worse than none. But simply
     *  dropping it lost the first turn's ending the moment a delegated report came
     *  back, and a merged bubble is exactly what the triage that motivated this
     *  field was looking at. Kept per generation, bounded, oldest first. */
    priorFinalizeCauses: v.optional(
      v.array(v.object({ runId: v.optional(v.string()), cause: v.string() })),
    ),
    // L2: count of READY downloadable document attachments fetched for THIS
    // assistant message (denormalized by correlateDocumentaryFetch). Drives the
    // subtle "joints" badge on the Sources chip without a per-message query.
    // OPTIONAL (additive; absent/undefined = none).
    attachedDocCount: v.optional(v.number()),
    updatedAt: v.number(),
  })
    .index("by_chat", ["chatId"])
    // (chatId, status): exact "does this chat have a streaming turn?" check for the
    // mid-turn send serialization (lib/outboxQueue.isChatBusy) — .first() on the
    // (chat, "streaming") point range, no per-chat scan.
    .index("by_chat_status", ["chatId", "status"])
    // (chatId, runId): "which bubble did THIS run write to?" — the requester-settle
    // join resolves a child's CARRIER run (the continuation it was spawned in) to its
    // bubble in one point read (stream.ts `bubbleWrittenByRun`), whether the run
    // merged into a turn's bubble or opened its own.
    .index("by_chat_run", ["chatId", "runId"])
    // (chatId, runId, runSegment): ONE segment of a run cut at steered inputs (phase 3,
    // CU-20) — the successor a repeated steer cut hands back, and a run's first segment
    // (runSegment absent), as point reads however many times the run was cut.
    .index("by_chat_run_segment", ["chatId", "runId", "runSegment"])
    // A delivery's own bubble by its identity (phase 5, codex pass 6 #1).
    .index("by_chat_delivery_key", ["chatId", "deliveryKey", "runSegment"])
    // The members of a display group, whatever their creation times (codex phase 5 pass 7 #2).
    .index("by_chat_display_group", ["chatId", "displayGroupId"])
    // The messages PLACED (orderTime) inside a display span — with by_chat on creation time,
    // a read of everything a reader sees between two bubbles (codex phase 5 pass 8 #3).
    .index("by_chat_order_time", ["chatId", "orderTime"])
    // (chatId, sendId): "how many bubbles carry THIS send?" — the transcript projection's
    // invariant I3 (exactly one user bubble per `<sendId>:user` row), one point range.
    .index("by_chat_send_id", ["chatId", "sendId"])
    // Bounded scan for the stuck-stream watchdog: a message left `status:
    // "streaming"` whose `updatedAt` is far in the past = the bridge lost the
    // run's WS subscription and never relayed the finalize frame (the UI then
    // shows "Réflexion…" forever AND hides the per-message actions, since a
    // streaming message keeps the runtime `isRunning`). The reconciler ranges
    // exactly the streaming set ordered by updatedAt and flips the stale ones.
    .index("by_status_updated", ["status", "updatedAt"])
    // Point lookup "did THIS dispatch produce a turn?" — outboxReconcile asks it
    // once per stalled row. A per-chat scan would read the whole conversation.
    .index("by_dispatch_outbox", ["dispatchOutboxId"])
    // (boundInstance, dispatchOutboxId): "has the bridge serving THIS INSTANCE ever
    // written a dispatch correlation?" — outboxReconcile's deployment guard. Scoped
    // to the instance, not the chat: the per-turn router can send consecutive turns
    // of ONE chat to different instances, so an upgraded bridge on instance A must
    // not vouch for an older one on instance B.
    .index("by_bound_instance_dispatch", ["boundInstance", "dispatchOutboxId"])
    // INGEST AUTHORIZATION: "was a turn in this chat routed to instance X?" —
    // the per-bridge cross-gateway write barrier's per-turn allow check. Indexed
    // (chatId, routedInstanceName) so it is an O(log n) point lookup, never a
    // by_chat scan that could exceed Convex read limits on a long chat (codex P1).
    .index("by_chat_routed_instance", ["chatId", "routedInstanceName"])
    // INGEST AUTHORIZATION: "did the bridge serving instance X ever OPEN a reply in
    // this chat?" (lib/ingestAuthz.chatAllowsInstance) — the durable proof that a turn
    // really reached X, unlike a routing stamp written when the turn was only asked for.
    .index("by_chat_bound_instance", ["chatId", "boundInstance"])
    // "Where did THIS agent last answer in this chat?" beyond the tail a history is
    // built from (stream.rehydrationContext, sinceLastReplyOf): the turns stamped with
    // the agent, newest first — and, with both fields absent, the unstamped ones (the
    // current primary's, see chatAgents.pinUnroutedBatch). Bounded reads, never a
    // by_chat scan of a long thread.
    .index("by_chat_routed_instance_agent", ["chatId", "routedInstanceName", "routedAgentId"])
    // Full-text search over message bodies for the global conversation search
    // (topbar palette). `userId` is a filter field so a single index serves the
    // owner-scoped query directly: q.search("text", term).eq("userId", userId).
    // This is THE access boundary for message hits — never search without it.
    // Note: `text` is patched in place during streaming, so this index re-indexes
    // on each token patch; acceptable at our scale (metadata-only platform).
    .searchIndex("search_text", {
      searchField: "text",
      filterFields: ["userId"],
    }),

  // Which bubble each post-turn DELIVERY run wrote to (stream.ts `recordRunBubble`):
  // the message it opened, or the one it merged into. The bubble's own `runId` names
  // only the LAST run that wrote there, so without this record a requester-settle
  // join could not find where an earlier continuation wrote once a later wave took
  // the bubble over. Ids only; purged with the chat (chats.cascadeDeleteChat).
  // Projection `on` also records an ADOPTED (non-delivery) run when a merge rotates
  // its id off the bubble it opened (stream.ts `recordRotatedRunBubble`).
  // PROJECTION `on` (phase 5, codex pass 18, design §14.29): an own delivery bubble the
  // SYSTEM dropped empty (`finalize … dropIfEmpty`). Its references are released with it
  // (§14.25), so this is the durable fact that the run's bubble WAS an own one — read when
  // the run's late final is born after a rollback, so it keeps the delivery's identity.
  // Ids only; written only for a conversation that stored text; purged with the chat.
  ownBubbleReleases: defineTable({
    chatId: v.id("chats"),
    runId: v.string(),
    messageId: v.id("messages"),
    releasedAt: v.number(),
  }).index("by_chat_run", ["chatId", "runId"]),

  // THE BUBBLE A LATE FINAL'S WRITE OPENED, BY THE KEY OF THAT WRITE (stream.ts
  // `appendLateFinal`). A late final of a run that left no bubble opens one, and a repeat
  // of that write (its answer lost) cannot be told from another turn's late final by its
  // run id or its text — the bridge names the WRITE, and this says which bubble that
  // write opened. Ids only. Bounded: a key serves the retries of one write (seconds to
  // minutes), so the chat's keys older than `LATE_FINAL_KEY_TTL_MS` are deleted when a
  // later one is recorded. Recording one marks the conversation (`transcriptSeenAt`) in
  // the same transaction, which is what its deletion reads to purge them
  // (transcriptProjection.purgeChatRowTexts).
  lateFinalWrites: defineTable({
    chatId: v.id("chats"),
    writeKey: v.string(),
    messageId: v.id("messages"),
    createdAt: v.number(),
  })
    // The chat's keys, oldest first (creation order): the retention sweep and the purge.
    .index("by_chat", ["chatId"])
    .index("by_chat_key", ["chatId", "writeKey"]),

  runBubbles: defineTable({
    chatId: v.id("chats"),
    runId: v.string(),
    messageId: v.id("messages"),
    createdAt: v.number(),
  })
    .index("by_chat", ["chatId"])
    .index("by_chat_run", ["chatId", "runId"])
    // Projection `on` (phase 4): the runs a merged bubble shows — every run whose rows a
    // recomposition of that bubble must cover (convex/lib/bubbleProjection.ts).
    .index("by_message", ["messageId"]),

  // THE SESSION TRANSCRIPT, AS IDENTITIES (transcript redesign, phase 1 — SHADOW).
  //
  // One row per durable transcript entry the bridge read back from the gateway's
  // `chat.history` (convex/transcriptProjection.ts). IDENTITY ONLY: no text, no content —
  // the display source stays `messages.text`/`messageParts`. In shadow mode nothing reads
  // these rows to build a bubble; they exist so the projection can be compared with the
  // bubbles (invariants I1–I3, `diagnose_chat`) before any phase lets it decide.
  // Upserted by (chatId, sessionKey, entryId): a replayed read or a bridge restart
  // re-writes nothing. `seq` is per gateway SESSION (sessionId): a reset restarts it.
  transcriptRows: defineTable({
    chatId: v.id("chats"),
    instanceName: v.string(),
    sessionKey: v.string(),
    // The gateway transcript this row belongs to ("" when the reply did not say).
    sessionId: v.string(),
    // `__openclaw.id` (upstream session-transcript-entry-message.ts).
    entryId: v.string(),
    // `__openclaw.seq`: transcript order within `sessionId` (positive integer).
    seq: v.number(),
    role: v.string(),
    // The run that PRODUCED the row (`__openclaw.runId`; for a user row, its send key).
    runId: v.optional(v.string()),
    // User rows: the send identity (`idempotencyKey` minus the `:user` suffix).
    sendId: v.optional(v.string()),
    // User rows injected into a running turn (`__openclaw.steerTargetRunId`).
    steerTargetRunId: v.optional(v.string()),
    mirrorOrigin: v.optional(v.string()),
    runTerminal: v.optional(v.boolean()),
    // Hidden by the Control UI's display rules (exact `NO_REPLY`, heartbeat ack).
    hidden: v.boolean(),
    // Carries something a reader sees (text or a non-tool, non-thinking block), or is a
    // tool result — the rows a bubble must exist for (I1).
    visible: v.boolean(),
    // The bubble this row is projected into (projection `on`, phase 4): STICKY once set —
    // a replayed read never moves a row to another bubble. UNSET in shadow mode.
    messageId: v.optional(v.id("messages")),
    // Tool calls/results the row carries (bounded), for the tool-card join of later phases.
    toolCallIds: v.optional(v.array(v.string())),
    // Projection `on` (phase 4): the row's display text is KNOWN, and this is its
    // signature (UTF-8 size + hash of text and acknowledgment). The text itself lives in
    // `transcriptRowTexts`, so every identity read stays small in every mode — a row with
    // 32 KiB of text read back by a replay in `shadow` rolled the whole read back past
    // 16 MiB (codex phase 4 pass 3). Absent: the text is not known (an older bridge, a
    // read in shadow) — the projection then never recomposes from the row.
    textSig: v.optional(v.string()),
    // DEPRECATED — never written or read since the text moved to `transcriptRowTexts`.
    // Only pre-release 0.96.0 development builds wrote them, before the split; kept
    // optional so such a deployment still validates, and emptied by
    // `migrations.moveTranscriptRowTexts`. Remove once no deployment holds them.
    text: v.optional(v.string()),
    yieldAck: v.optional(v.string()),
    // PROJECTION `on` (final design step 1, lib/transcriptContent.ts): display facts the
    // row states beside its identity — never written for an `off`/`shadow` conversation,
    // and none of them decides where the row is placed. The gateway's display position
    // (`__openclaw.transcriptPosition`, the order the Control UI shows rows in); what its
    // idempotency key names (`message-tool`, `internal-source-reply`, `user`, …); a row
    // the gateway wrote on behalf of a run (`model: "delivery-mirror"`); its stop reason;
    // and its provenance (`kind`/`sourceTool`, read-only diagnostics).
    transcriptPosition: v.optional(transcriptPositionValidator),
    idempotencyKind: v.optional(v.string()),
    deliveryMirror: v.optional(v.boolean()),
    stopReason: v.optional(v.string()),
    provenanceKind: v.optional(v.string()),
    provenanceSourceTool: v.optional(v.string()),
    // Set by Convex (`on`) on the gateway's restart-recovery entry (a `user` row of the
    // RECOVERY run): the run it resumes — the run of the row right before it in the
    // transcript (lib/restartRecovery.ts; upstream keeps that link in its session store
    // only). Absent until that row is stored.
    recoversRunId: v.optional(v.string()),
    // A stream segment `chat.history` split out of its transcript row (same id and seq,
    // `openclawStreamFallback.source: "segment"`): keyed apart, shown before its owner.
    streamSegment: v.optional(v.boolean()),
    // Its place among the segments of the same row (`chat.history`'s order, else arrival):
    // what orders segments of one `seq` (codex review 10).
    segmentOrder: v.optional(v.number()),
    // Set by Convex (`on`): the row named no run, and `runId` is its PRESENTATION OWNER —
    // the run it is shown with (convex/transcriptProjection.ts `presentationOwnerOf`).
    presentationOwner: v.optional(v.boolean()),
    // PROJECTION `on` (final design §3.3, step 4): a row so far seen ONLY live
    // (`session.message`), never by a durable read — and, once a durable read that covers
    // its position (a tail page or a delta spanning its `seq`) did not return it, RETRACTED:
    // never rendered (`hidden` set with it), as the Control UI drops it when it reloads the
    // history (the ephemeral `aborted` row of a yielded run, seq reused by the durable
    // entry). A durable read of the same `entryId` always replaces it (both cleared).
    liveOnly: v.optional(v.literal(true)),
    retracted: v.optional(v.literal(true)),
    // 0.103.0: the row is the agent's work note, not its answer (bridge transcript-rows.ts
    // `rowIsCommentary`, the Control UI's `resolveAssistantReplyPhase`). Display only.
    commentary: v.optional(v.boolean()),
    // 0.103.0: the signature of the model's reasoning stored for the row
    // (`transcriptRowReasoning`, lib/transcriptProjection.ts `rowReasoningSignature`) — the
    // mark that the row carries one, compared by a read instead of loading the text.
    thinkingSig: v.optional(v.string()),
    // The row's TEXT is stored (`transcriptRowTexts.text` non-empty) — not only its identity
    // or blocks whose text was omitted over the bridge's bound. What a queue-mode wait needs
    // before it shows the text that row withdrew (lib/liveTail.ts `rowsStored`).
    textStored: v.optional(v.literal(true)),
    updatedAt: v.number(),
  })
    .index("by_chat_session_entry", ["chatId", "sessionKey", "entryId"])
    // …the rows still seen only live, by position: what a covering durable read checks.
    .index("by_chat_session_live", ["chatId", "sessionKey", "liveOnly", "sessionId", "seq"])
    .index("by_chat_session_seq", ["chatId", "sessionKey", "sessionId", "seq"])
    .index("by_chat_run", ["chatId", "runId"])
    // …in transcript order: the queue mode's DUE rows (lib/liveTail.ts `maxDueSeq`), a
    // run's rows past a bubble's mark read from the newest — bounded whatever the run's
    // length, where `by_chat_run` reads in insertion order from the oldest.
    .index("by_chat_run_seq", ["chatId", "runId", "seq"])
    .index("by_chat_send", ["chatId", "sendId"])
    // Projection `on` (phase 4): the user rows that STEERED into a run cut its bubble
    // into segments (CU-20) — one bounded range per run.
    .index("by_chat_steer_target", ["chatId", "steerTargetRunId", "seq"])
    // …and the recovery entry that resumed a run, if any (one probe per projected run).
    .index("by_chat_recovers", ["chatId", "recoversRunId"])
    // …and the rows a bubble shows, in transcript order (its text is recomposed from them).
    .index("by_message_seq", ["messageId", "seq"]),

  // WHAT A TRANSCRIPT ROW SAYS (projection `on`, phase 4) — kept apart from its identity
  // (`transcriptRows`) so that identity reads (every mode: replays, measures, custody) never
  // load text. One document per row whose display text is known (`transcriptRows.textSig`):
  // an assistant row's text blocks, extracted and sanitized exactly as the live stream is
  // (bridge normalizer), bounded at 32 KiB; and a `sessions_yield` row's acknowledgment,
  // shown only when its run wrote no text of its own (TurnSink's rule). A settled bubble's
  // text is recomposed from these. User content, like `messages.text`: never in a metadata
  // report, purged with the chat.
  transcriptRowTexts: defineTable({
    chatId: v.id("chats"),
    rowId: v.id("transcriptRows"),
    text: v.optional(v.string()),
    yieldAck: v.optional(v.string()),
    // PROJECTION `on` (final design step 1): the rest of what the row SHOWS, under the
    // same 768 KiB budget as its text (lib/transcriptContent.ts `boundRowContent`) — its
    // ordered blocks (text segments, files, tool blocks, as the Control UI's
    // `normalizeMessage` reads the row) and its own error text. The design names this
    // document "transcriptRowContent"; the table keeps its name (a rename is a data
    // migration of every `on` deployment, out of this step).
    blocks: v.optional(v.array(rowBlockValidator)),
    blocksTruncated: v.optional(v.boolean()),
    errorMessage: v.optional(v.string()),
    updatedAt: v.number(),
  })
    // The text of one row (the projection reads it only for the rows it composes).
    .index("by_row", ["rowId"])
    // The chat purge.
    .index("by_chat", ["chatId"]),

  // THE MODEL'S REASONING A TRANSCRIPT ROW CARRIES (0.103.0, projection `on`): one document
  // per row, apart from its text so that no reader of texts — a bubble being composed, an
  // active bubble's rows, the diagnostic state — ever loads it (codex pass 2: 260 rows of
  // 64 KiB read past Convex's 16 MiB). Read one row at a time, when the reader opens its
  // block (messages.ts `getRowReasoning`). Stored ONLY for a conversation that shows its
  // reasoning (lib/reasoningDisplay.ts); purged with the row's text (lib/transcriptProjection
  // `purgeRowText`, transcriptProjection.ts `purgeChatRowTexts`). `truncated`: the gateway
  // served only its first 8 000 characters and the full row could not be read.
  transcriptRowReasoning: defineTable({
    chatId: v.id("chats"),
    rowId: v.id("transcriptRows"),
    text: v.string(),
    truncated: v.optional(v.literal(true)),
    updatedAt: v.number(),
  })
    .index("by_row", ["rowId"])
    .index("by_chat", ["chatId"]),

  // THE FILES TRANSCRIPT ROWS CARRY, COPIED ONCE (projection `on`, final design §3.5,
  // step 2 — convex/transcriptFiles.ts). One document per file block of a stored row,
  // identified as the Control UI identifies it — never by name, path or content:
  //   - a gateway-managed file by (instance, session, artifactId): a replay with the same
  //     idempotency key keeps the same artifact id upstream, so it is ONE copy;
  //   - any other reference (a `MEDIA:` line) by (row, block index).
  // Two rows carrying the same file are two documents and two copies, like the Control UI
  // shows two attachments. `pending` until the bridge copies the bytes into storage
  // (`copied`, with the sha256 of what streamed), or the gateway says it no longer has it
  // (`gone`), or it can never be copied (`refused`: over the size cap, media disabled, a
  // remote or unsupported source). `mediaSource` is a gateway-side reference: never
  // returned to a browser. Written only for an `on` conversation; purged with the chat.
  transcriptFiles: defineTable({
    chatId: v.id("chats"),
    instanceName: v.string(),
    sessionKey: v.string(),
    entryId: v.string(),
    blockIndex: v.number(),
    artifactId: v.optional(v.string()),
    mediaSource: v.optional(v.string()),
    kind: v.string(),
    mimeType: v.optional(v.string()),
    sizeBytes: v.optional(v.number()),
    label: v.optional(v.string()),
    state: v.union(v.literal("pending"), v.literal("copied"), v.literal("gone"), v.literal("refused")),
    // Why a file is `gone` or `refused`, or why its last attempt failed (a closed code).
    reason: v.optional(v.string()),
    storageId: v.optional(v.id("_storage")),
    sha256: v.optional(v.string()),
    attempts: v.number(),
    // A `pending` file is handed to the bridge again from this time (resume).
    nextAttemptAt: v.optional(v.number()),
    updatedAt: v.number(),
  })
    // The logical uniqueness of a managed file (and its chat, so a purge never reaches
    // another conversation's copy).
    .index("by_instance_session_artifact", ["instanceName", "sessionKey", "artifactId", "chatId"])
    // A row's files, in block order (the identity of a non-managed reference).
    .index("by_chat_entry", ["chatId", "entryId", "blockIndex"])
    // The resume sweep, PER INSTANCE and by due time (codex review 17): an instance whose
    // copies keep failing never holds back another's. A record with no due time (a copy
    // carried by an import or a fork, which no gateway here can make) is never due.
    .index("by_instance_state_next", ["instanceName", "state", "nextAttemptAt"])
    // A session's files still to copy, handed back by each read of that session.
    .index("by_chat_session_state", ["chatId", "sessionKey", "state", "nextAttemptAt"])
    // A blob's holder (lib/blobs.blobReference).
    .index("by_storage", ["storageId"]),

  // DELETED BUBBLES, by what the transcript knows them as (projection `on`, phase 4): the
  // run and steer segment a bubble showed, in its session. Written when a person deletes a
  // bubble (or a retry replaces its card); read before ANY row text is stored and before
  // any segment is projected — so a row of that segment, early (received while streaming,
  // not yet assigned) or late (a replayed read), never keeps its text nor makes a bubble
  // again (codex phase 4 pass 5). Identity only. Purged with the chat.
  // RUN ADMISSIONS (projection `on`, phase 4): the gateway ACCEPTED a send (ACK) and its
  // run has not shown anything yet — a projected send's bubble is born from the run's
  // first content, so until then nothing else says the agent works. Holds the chat busy
  // (a QUEUED send waits) and the composer "working", bounded in time; removed when the
  // run's bubble opens, or when a read finds the session idle with this send's user row
  // persisted, or when its run is over, or once stale. A record of its OWN, apart from
  // the outbox row and its prompt (up to a document's 1 MiB): every reader of admissions
  // reads identities only (codex phase 4 pass 15). Purged with the chat.
  runAdmissions: defineTable({
    chatId: v.id("chats"),
    outboxId: v.id("outbox"),
    // The send's identity (its run id) and the instance it went to, as the ACK knew them.
    sendId: v.optional(v.string()),
    sentToInstance: v.optional(v.string()),
    routedInstanceName: v.optional(v.string()),
    admittedAt: v.number(),
  })
    // The admissions of a chat by age: the freshest is the busy check's point range; the
    // release walk reads them oldest first, identities only.
    .index("by_chat_admitted", ["chatId", "admittedAt"])
    // The admission of one send (cleared when its bubble opens).
    .index("by_outbox", ["outboxId"]),

  // PROJECTION `on` (phase 5, design §14.1): a sub-agent the transcript shows a run
  // LAUNCHED — read from the `sessions_spawn` result row (direct, or the nested-tool row
  // of a code-mode call), status `accepted`. Identities only; the proof `chainRoot` joins
  // a delivery run to its launcher by. Written only for an `on` conversation; purged with
  // the chat.
  transcriptSpawns: defineTable({
    chatId: v.id("chats"),
    instanceName: v.string(),
    sessionKey: v.string(),
    // The run that made the call (the row's `__openclaw.runId`).
    parentRunId: v.string(),
    childSessionKey: v.string(),
    childRunId: v.string(),
    // The row that says it, and where it sits in the transcript.
    entryId: v.string(),
    seq: v.number(),
    createdAt: v.number(),
    // The launch could not anchor its sub-agent yet: the launching run had no bubble when
    // it was read (codex phase 5 pass 1 #6). Re-tried when a bubble of that run opens and at
    // every regroup, at most MAX_ANCHOR_TRIES times. Absent once anchored or given up.
    anchorPending: v.optional(v.boolean()),
    anchorTries: v.optional(v.number()),
  })
    // Who launched this child run (an announce names it; a settle wake names several).
    .index("by_chat_child_run", ["chatId", "childRunId"])
    // Idempotence of a replayed row.
    .index("by_chat_entry", ["chatId", "entryId"])
    // The launches of a run still waiting for that run's bubble.
    .index("by_chat_pending_parent", ["chatId", "anchorPending", "parentRunId"]),

  transcriptTombstones: defineTable({
    chatId: v.id("chats"),
    sessionKey: v.string(),
    runId: v.string(),
    // The steer segment (0: the run's first; `messages.runSegment`) — an ORDINAL, as known
    // when the tombstone was written: informational once `fromSeq` is set.
    segment: v.number(),
    // THE STABLE BOUNDARY (codex phase 4 pass 27): the deleted span starts after this row
    // `seq` of the run (a cut row's; -1: the run's start) and is open-ended. A late cut —
    // earlier or inside — never moves it. Absent: an answer's own tombstone not yet
    // resolved by its deletion's follow-up (read conservatively from its ordinal meanwhile).
    fromSeq: v.optional(v.number()),
    // A LATE-LINKED answer's later segment (OpenClaw 2026.10.33, `messages.transcriptRunId`):
    // its ordinal counts the live splits, while its rows — under the execution run — usually
    // arrive after the deletion. Until the run's cuts show the cut that starts it, the span
    // takes NOTHING for deleted (read as the run's start, it purged the kept segment's rows
    // for good); the live door still refuses the segment. Absent on every other tombstone.
    awaitsCut: v.optional(v.literal(true)),
    // …the send whose cut starts that segment (`messages.segmentSendId`): the span is told by
    // THAT cut, never by the k-th one — a steer sent from elsewhere counts among the run's
    // cuts and not among Atrium's splits (codex 0.105.2 pass 7). Absent: never told, so the
    // span takes nothing for deleted (the deleted text stays unshown, nothing is purged).
    cutSendId: v.optional(v.string()),
    // The bubble that was deleted (gone — kept as the rows' sticky tombstone target).
    messageId: v.optional(v.id("messages")),
    createdAt: v.number(),
  })
    // Is this run (any segment) tombstoned? One bounded range per run, every session —
    // the reader keeps its own session's and the session-less ones (`sessionKey` "": a
    // deleted USER message's run, whose session no read had told yet — codex phase 4
    // pass 12).
    .index("by_chat_run", ["chatId", "runId", "segment"])
    // The tombstones one deleted bubble left, walked one by one by its purge.
    .index("by_message", ["messageId", "runId", "segment"])
    // The chat purge.
    .index("by_chat", ["chatId"]),

  // Per-run state of the projected sessions (design §10.1): the Control UI's run table
  // (`streaming/completed/error/aborted/timeout/yielded`), plus `persisted` for a run
  // known only from its durable rows (no terminal frame observed, not active). A terminal
  // status never returns to `streaming` (upstream session-projection.ts run reducer).
  transcriptRuns: defineTable({
    chatId: v.id("chats"),
    sessionKey: v.string(),
    runId: v.string(),
    status: v.union(
      v.literal("streaming"),
      v.literal("completed"),
      v.literal("error"),
      v.literal("aborted"),
      v.literal("timeout"),
      v.literal("yielded"),
      v.literal("persisted"),
    ),
    // A terminal frame came for this run carrying no message (Control UI recovery case).
    emptyFinal: v.optional(v.boolean()),
    terminalAt: v.optional(v.number()),
    // Projection `on` (final design step 4): the error the gateway recorded for this run
    // when it ended failed / timed out (`sessionInfo.lastRunError` of a durable read) —
    // the terminal error the Control UI shows when no failure row exists.
    errorText: v.optional(v.string()),
    // Proof of the delegation chain (later phases); unset in phase 1.
    parentRunId: v.optional(v.string()),
    firstSeq: v.optional(v.number()),
    lastSeq: v.optional(v.number()),
    // Projection `on` (phase 4): when the run was known to be OVER — a terminal frame was
    // observed, or a fresh read found the session idle (`hasActiveRun:false`, which the
    // gateway reports only once the terminal row is queryable) or its complete
    // `activeRunIds` list no longer named a run whose rows were read. Never cleared — a
    // settled run never streams again (the run table's sticky terminal) — except for an
    // owned delivery that ended in error and that its replay resumes (stream.startAssistant,
    // lib/projectedRuns `reopenTranscriptRun`, codex phase 4 pass 12).
    settledAt: v.optional(v.number()),
    updatedAt: v.number(),
  })
    .index("by_chat_session_run", ["chatId", "sessionKey", "runId"])
    .index("by_chat_run", ["chatId", "runId"])
    // The runs of a session NOT yet known over (`settledAt` absent), bounded per read.
    .index("by_chat_session_settled", ["chatId", "sessionKey", "settledAt"]),

  // Where the bridge's next `chat.history` read resumes, per (chat, gateway session key),
  // and the FLOOR under which transcript rows predate the projection (design §10.2:
  // rows at or below `floorSeq` are already shown by legacy bubbles and are never
  // compared). A new gateway `sessionId` (reset, rotation) drops the cursor and sets the
  // floor of the new transcript to 0 — it was written entirely under the projection.
  transcriptCursors: defineTable({
    chatId: v.id("chats"),
    instanceName: v.string(),
    sessionKey: v.string(),
    sessionId: v.string(),
    deltaCursor: v.optional(v.string()),
    floorSeq: v.number(),
    // When the floor was set (epoch ms): bubbles older than this are legacy (I2).
    floorAt: v.number(),
    // `floorAt` comes from a dispatch PROVEN in the session's rows (the outbox row of a
    // send whose `<sendId>:user` row was read). False ⇒ only the read time was known: the
    // bubble boundary is a guess, and the report qualifies its verdict until a proven
    // send replaces it. Absent on cursors written before this field (read as proven).
    floorAtProven: v.optional(v.boolean()),
    // COVERAGE GAPS: seq ranges of the current gateway session that no read returned. A
    // `reset` (more than 200 events, or the byte budget, since the cursor —
    // gateway-protocol logs-chat.ts `ChatHistoryDeltaResultSchema`) is answered by a
    // fresh TAIL page, exactly as the Control UI does, so whatever lay between the last
    // delta and that page was never read. Recorded, never guessed; the report qualifies
    // its verdict and suspends I2 for bubbles written while the gap was open. Bounded
    // (newest kept); `gapsDropped` counts the evicted ones.
    gaps: v.optional(
      v.array(
        v.object({
          fromSeq: v.number(),
          toSeq: v.number(),
          // The previous read (epoch ms) and the read that found the hole.
          sinceAt: v.number(),
          detectedAt: v.number(),
        }),
      ),
    ),
    gapsDropped: v.optional(v.number()),
    // When the last read that RETURNED rows (a page or a delta, never a reset) landed:
    // the start of whatever hole the next page may reveal.
    coveredAt: v.optional(v.number()),
    // The bridge's issue time of the newest read this cursor reflects. An older read that
    // lands later merges its rows and changes nothing else; `staleReads` counts them.
    lastReadAt: v.optional(v.number()),
    staleReads: v.optional(v.number()),
    // Live-only rows a covering durable read retracted (`on`, final design step 4).
    retractedRows: v.optional(v.number()),
    lastSeq: v.optional(v.number()),
    lastKind: v.union(v.literal("page"), v.literal("delta"), v.literal("reset")),
    // The gateway's active runs at the last read (`sessionInfo.activeRunIds`, bounded).
    activeRunIds: v.optional(v.array(v.string())),
    hasActiveRun: v.optional(v.boolean()),
    // PHASE 3 — the session's queue modes at the last read (`sessionInfo.queueMode`, the
    // session's own override, and `effectiveQueueMode`, the gateway's resolution): what
    // the composer says a message sent while the agent works will do.
    sessionQueueMode: v.optional(queueModeValidator),
    effectiveQueueMode: v.optional(queueModeValidator),
    reads: v.number(),
    resets: v.number(),
    // Durable rows the reads could not identify (no `__openclaw.id` or `seq`).
    unidentified: v.number(),
    // PHASE 2 — the gateway's input custody at the last read (`pendingInputs.total` and,
    // 2026.9.7+, `queuedCount`), and the rows applied directly from `session.message`
    // (CU-16): how many posts, and the last one. Absent on cursors written before.
    pendingInputsTotal: v.optional(v.number()),
    pendingQueuedCount: v.optional(v.number()),
    // PHASE 6 (codex pass 1) — the issue time of the read that SUPPLIED each fact a
    // freshness bound is derived from. `updatedAt` moves with every write (a reset, a read
    // that omits the field), so a bound computed from it was renewed by reads that said
    // nothing. Written on `on` only (shadow keeps 0.97.0's bytes); absent ⇒ no claim.
    pendingQueuedAt: v.optional(v.number()),
    hasActiveRunAt: v.optional(v.number()),
    // The last read's pending-input list was the WHOLE list (no older page): only then
    // does an input's absence from it clear its current pending state.
    pendingInputsComplete: v.optional(v.boolean()),
    // A complete list's cleanup is still running in scheduled batches: until it ends, the
    // current custody of this session is not yet what the list says (report qualified).
    pendingCleanupInProgress: v.optional(v.boolean()),
    // The read (`readAt`) whose complete list started the current cleanup: a scheduled
    // continuation of an older one stands down.
    pendingCleanupEpoch: v.optional(v.number()),
    liveApplies: v.optional(v.number()),
    lastLiveAt: v.optional(v.number()),
    updatedAt: v.number(),
  })
    .index("by_chat_session", ["chatId", "sessionKey"])
    .index("by_chat", ["chatId"])
    // The MOST RECENTLY read sessions of a chat first (the report's bounded window).
    .index("by_chat_updated", ["chatId", "updatedAt"]),

  // THE INPUT GUARD, AS THE GATEWAY STATES IT (transcript redesign, phase 2 — SHADOW).
  //
  // One row per send identity a read asked about (`chat.history` `inputRunIds`) or that
  // the gateway listed in `pendingInputs`: what the gateway said it holds — a receipt
  // (`pending`/`consumed`, 9.7+ `queued`/`cancelled` flags), a pending-input state
  // (`queued`/`cancelled`/`interrupted`), or NOTHING when asked after the ACK
  // (`absentAt`). Identity only (never the input's text). Compared with Atrium's own
  // outbox state by the projection report (the guard measure); nothing reads it to
  // decide anything in shadow mode. Bounded per read (50 receipts, 20 items, 50 ids).
  transcriptInputs: defineTable({
    chatId: v.id("chats"),
    sessionKey: v.string(),
    sendId: v.string(),
    receipt: v.optional(v.union(v.literal("pending"), v.literal("consumed"))),
    receiptQueued: v.optional(v.boolean()),
    receiptCancelled: v.optional(v.boolean()),
    pendingState: v.optional(
      v.union(v.literal("queued"), v.literal("cancelled"), v.literal("interrupted")),
    ),
    pendingQueued: v.optional(v.boolean()),
    // The first read that asked about this send.
    askedAt: v.optional(v.number()),
    // A read asked about it after its ACK and the gateway answered no receipt at all.
    absentAt: v.optional(v.number()),
    // HISTORICAL proof the gateway received it (first receipt or pending entry). Never
    // cleared: `pendingState` is the CURRENT custody, replaced by each authoritative read.
    heldAt: v.optional(v.number()),
    // The issue time of the last read that CONFIRMED this input (a receipt or a pending
    // item naming it), even with nothing else changed.
    confirmedAt: v.optional(v.number()),
    // CURRENT: the last read's receipt for it carried a state Atrium does not know.
    receiptUnreadable: v.optional(v.boolean()),
    updatedAt: v.number(),
  })
    .index("by_chat_session_send", ["chatId", "sessionKey", "sendId"])
    // One send's facts whatever its session (the guard measure's retry evidence).
    .index("by_chat_send", ["chatId", "sendId"])
    // The inputs a session's queue currently holds (cleared by a complete pending list).
    .index("by_chat_session_pending", ["chatId", "sessionKey", "pendingState"])
    // …and the receipt-only queued flag (a receipt seen without its pending item).
    .index("by_chat_session_receipt_queued", ["chatId", "sessionKey", "receiptQueued"])
    .index("by_chat_updated", ["chatId", "updatedAt"]),

  // Structured non-text content attached to a message, ordered for rendering.
  // DURABLE protocol drift — the shapes a gateway emits that this build does not know.
  //
  // The bridge already detects them, but only IN MEMORY: the counters die with the
  // process, and the compat poller stored the whole report as one `protocol` snapshot,
  // OVERWRITTEN every five minutes. Nothing therefore recorded that a shape had ever been
  // seen, when it first appeared, or whether a human had looked at it — so the programme's
  // own exit indicator ("shapes still `new` after a week ⇒ 0") was not measurable at all.
  //
  // Content-free by construction: a shape is a FIELD NAME (`agent.lastTo`) or a sensor
  // signature (`«exception».TypeError@site`). Never a value, never a payload.
  protocolShapes: defineTable({
    /** `chat.<field>` / `agent.<field>`, or a sensor signature. The identity. */
    shape: v.string(),
    /** How many times the CURRENT bridge process has seen it. Deliberately not a running
     *  total: the bridge's counter resets on restart, so summing across polls would
     *  invent traffic. This is "what the live bridge reports", and the pair of timestamps
     *  below is what carries history. */
    lastCount: v.number(),
    firstSeenAt: v.number(),
    lastSeenAt: v.number(),
    /** Triage state. `new` until a human says otherwise — the whole point of persisting:
     *  `handled` (the build now reads it), `ignored` (deliberately not read, with a note),
     *  `new` (nobody has looked). */
    status: v.union(
      v.literal("new"),
      v.literal("handled"),
      v.literal("ignored"),
    ),
    /** Why it was classified that way. Operator prose, never gateway content. */
    note: v.optional(v.string()),
  }).index("by_shape", ["shape"]),

  // How BLIND the ledger currently is. Separate from `bridgeCompat` on purpose: that
  // singleton is fully overwritten on every poll, and the one thing this must survive is
  // exactly that overwrite — "we could not name everything we saw" has to persist until
  // a poll proves otherwise, or the exit indicator reads a clean table as clean truth.
  protocolLedgerState: defineTable({
    key: v.literal("singleton"),
    /** Observations the LAST poll could not name (unknown grammar, or truncated away). */
    unnamedLast: v.number(),
    /** When the ledger first became incomplete and has stayed so. Cleared by a poll that
     *  names everything — so a reader can say "complete since", not merely "complete". */
    unnamedSince: v.optional(v.number()),
    /** Did the last poll's bridge actually carry a readable `protocol` section? A legacy
     *  or malformed bridge is UNOBSERVED, not clean, and the indicator must say so. */
    reporting: v.optional(v.boolean()),
  }).index("by_key", ["key"]),

  // INLINE WIDGET OWNERSHIP (convex/widgets.ts). A gateway serves any widget document
  // to any operator connection by id, so which CONVERSATION a document belongs to is
  // recorded here — written when the conversation's own `show_widget` result reports it
  // (first writer wins), inherited by forks. A widget part alone proves nothing: model
  // text and imported archives can name any id. The reader's fetch is authorized
  // against this row, never against the part.
  widgetViews: defineTable({
    instanceName: v.string(),
    viewId: v.string(),
    chatId: v.id("chats"),
    messageId: v.id("messages"),
    source: v.union(v.literal("gateway"), v.literal("fork")),
    createdAt: v.number(),
  })
    .index("by_instanceName_and_viewId", ["instanceName", "viewId"])
    // The exact (instance, view, conversation) answer: one row or none, however
    // many forks inherited the view.
    .index("by_instanceName_and_viewId_and_chatId", ["instanceName", "viewId", "chatId"])
    .index("by_chatId", ["chatId"])
    // A conversation's own row(s) for one view, WHATEVER the instance: how a copy that
    // names no instance (a fork's copy of a per-turn routed reply) finds the instance
    // its registration was made for (widgets.ts widgetInstanceForViews).
    .index("by_chatId_and_viewId", ["chatId", "viewId"]),

  messageParts: defineTable({
    messageId: v.id("messages"),
    order: v.number(),
    part: messagePart,
    // Provenance stamp for parts born during an ANNOUNCE merge (the run id).
    // The replay dedup compares an incoming part ONLY against parts of the
    // SAME announce run — never against the parent reply's own attachments
    // (a same-named parent file must survive a replay). Absent elsewhere.
    announceRun: v.optional(v.string()),
    // The blob a file/media part shows, DENORMALIZED from `part.storageId` (inside a
    // union, not indexable) so a part is found by its blob (lib/blobs.blobReference)
    // — whether or not its files mirror exists. Written by every part writer
    // (lib/blobs.partStorageField); older rows are backfilled
    // (blobQuarantine.backfillPartStorage). Absent on every other kind of part.
    storageId: v.optional(v.id("_storage")),
    // The view a WIDGET part shows, DENORMALIZED from `part.viewId` (inside a union,
    // not indexable) so a message's widget is found by its view directly — however
    // many other parts the message carries (lib/widgetDescriptor.partWidgetField).
    // Written by every widget-part writer; older rows are backfilled from the widget
    // registry (widgets.backfillWidgetPartViewIds). Absent on every other kind.
    widgetViewId: v.optional(v.string()),
    // PROJECTION `on` (final design step 3): the transcript file this file/media part shows
    // — a part DERIVED from a `transcriptFiles` copy for the bubble of the row that carries
    // it (lib/rowParts.ts), so the viewer, the files list, the archive and the trash keep
    // reading parts. Absent on every other part.
    transcriptFileId: v.optional(v.id("transcriptFiles")),
    // PROJECTION `on`: a WIDGET part derived from the bubble's transcript rows (not posted
    // live) — it exists only while the current rows name its view (lib/rowParts.ts).
    transcriptWidget: v.optional(v.boolean()),
    // PROJECTION `on`: a PLAN part derived from a work-plan call of the bubble's transcript
    // rows — the id of that call (lib/rowParts.ts). The identity that derives each call's
    // plan once, whether the call's card came from the rows or from the live stream.
    transcriptPlanCall: v.optional(v.string()),
  })
    .index("by_message", ["messageId"])
    .index("by_storage", ["storageId"])
    .index("by_messageId_and_widgetViewId", ["messageId", "widgetViewId"])
    .index("by_transcript_file", ["transcriptFileId", "messageId"]),

  // SUB-AGENT observation store (increment 1 of the sub-agent monitor). A chat's
  // agent can spawn an isolated child via the gateway `sessions_spawn` tool; the
  // child runs on its OWN lane and OUTLIVES the parent turn (the parent often ends
  // before the child finishes). The bridge OBSERVES those child frames — inbound
  // only, never altering what Atrium sends — and upserts one row per child here so
  // the chat can later surface "a delegation is running / finished" + its result.
  //
  // INVARIANT: at most one row per `childSessionKey` (the upsert key). `status`
  // tracks the child lifecycle (from the child-lane frame, the reliable signal):
  // `running` (spawn observed / lifecycle phase), `done` (child `chat:final`),
  // `error` (child `chat:state==="error"` / lifecycle `phase==="error"` — failed or
  // timed-out — OR the observer's own TTL watchdog firing on a silent hang),
  // `aborted` (child `chat:state==="aborted"` — user /stop / cancel). CONTENT NOTE:
  // `resultText` is the child's own answer and `errorMessage` the failure reason
  // (the user's chat data, owner-scoped like `messages`), server-paths stripped by
  // the bridge before they land here.
  subAgents: defineTable({
    chatId: v.id("chats"),
    // Chat owner — lets the sidebar's busy signal (chatReads.myBusyChats) read
    // ONE per-user index range instead of probing every owned chat (the same
    // idiom as streamingText.userId). Stamped from the chat at insert; a legacy
    // row lacking it is backfilled fill-only on the next observer patch and
    // simply doesn't pulse until then.
    userId: v.optional(v.id("users")),
    // The served instance the child/task runs on (stamped by the per-instance
    // bridge writer). The task reconcile probes THIS registry — chat-level
    // state cannot answer it on multi-agent per-turn chats.
    instanceName: v.optional(v.string()),
    // The parent assistant message the spawn happened under. The observer is fed the
    // run's current streaming messageId (session.ts -> runManager.currentMessageId),
    // so a spawn registered DURING the parent turn carries it -> the per-message card
    // correlation + the panel's "jump to the spawning message" use it. Still OPTIONAL:
    // a child lazily registered from its own later frames (spawn result missed) can
    // land without it. by_chat is the load-bearing index.
    parentMessageId: v.optional(v.id("messages")),
    // TRUE when the anchor is CORRELATED (spawn result / task engagement /
    // chain adoption): only these may merge a delivery into a NON-last
    // bubble. Absent (bridge last-known-message fallback, or any row written
    // before this flag existed) keeps the conservative positional gate — a
    // stale plausible anchor fails closed to two bubbles, never merges wrong.
    anchorExact: v.optional(v.boolean()),
    childSessionKey: v.string(), // `agent:<id>:subagent:<uuid>` — the upsert key
    // The child's RUN id, as the `sessions_spawn` result returned it
    // (`details.runId`). It is what the gateway's requester-settle wake names —
    // not the session key — so without it the continuation of a yielded turn has
    // no exact join back to the bubble that spawned the child. Fill-only: a later
    // run of the same child session (steer, restart recovery) does not replace
    // it, and the settle join then fails closed. A child spawned inside a
    // delivery run (no tool frames reach the bridge there) takes it from its own
    // `lifecycle start` frame, whose runId is the same id by upstream
    // construction. Absent on every pre-field row.
    childRunId: v.optional(v.string()),
    // The per-run limit the `sessions_spawn` call DECLARED, in seconds (0 = none).
    // Only a spawn seen as a tool call carries it. Lets a child cut off by that
    // limit be told as such, with its figure, instead of the gateway's generic
    // advice to raise a config value that was not the one in force. Fill-only.
    runTimeoutSeconds: v.optional(v.number()),
    // The run whose OWN terminal the gateway classed as a timeout: the `runId` of the
    // child's `chat` error frame carrying `errorKind:"timeout"` (a protocol enum, never
    // the sentence). On OpenClaw 2026.10.33 a child cut off while a tool was executing
    // leaves a session row that reads `interrupted`, the word a gateway restart also
    // leaves; when the row speaks for THIS run (`gatewayRow.runId`), the child ran out
    // of time (convex/lib/sessionRowStatus.ts `rowRunTimedOut`). Replaced by a later
    // run's own timeout; never cleared, an id that matches no row is inert.
    timedOutRunId: v.optional(v.string()),
    // The user stopped THIS child. Distinct from `status`, which legitimately
    // keeps moving afterwards: a late terminal frame turns the row `done` and
    // carries the child's `resultText`, and without a stamp that survives it the
    // report the user refused reappears in the sub-agent panel. Never rewritten
    // once set.
    stopRequestedAt: v.optional(v.number()),
    // The run the reader STOPPED, once a terminal session-row read after the stop proved
    // it over (0.101.4): the "stopped" protection holds for that run only, never for a
    // later one ("Interagir"). `stoppedRunId` is that read's `lastRunId` when it had one.
    stoppedRunEndedAt: v.optional(v.number()),
    stoppedRunId: v.optional(v.string()),
    // Row family: absent/"subagent" = a spawned child session; "task" = a
    // gateway BACKGROUND-TASK engagement (`task:<taskId>` key, born from an
    // async tool ack {async:true, taskId}) — same lifecycle/anchor semantics,
    // rendered distinctly by the monitor.
    kind: v.optional(v.union(v.literal("subagent"), v.literal("task"))),
    // The delivery run this child was spawned INSIDE (`<tool>:<taskId>:ok`):
    // when that run never opened a message, the announce merge resolves the
    // anchor through the ENGAGEMENT row this points to.
    bornOfRun: v.optional(v.string()),
    // TASK rows of a projected turn (phase 5, design §14.1): the run whose tool frame
    // STARTED the task (`payload.runId` beside the structured `details.taskId`) — the
    // proof a `<tool>:<taskId>:ok|error` delivery joins its launcher by. The transcript
    // row cannot carry it (chat.history strips tool-result details). Fill-only.
    startRunId: v.optional(v.string()),
    // PROJECTION `on` (phase 5, codex pass 1 #6): the transcript names this child's launch
    // but the launching run's bubble did not exist yet — the next observation of the child
    // (or the bubble's opening) re-tries the anchor. Absent everywhere else.
    anchorPending: v.optional(v.boolean()),
    taskName: v.optional(v.string()), // best-effort, parsed from the spawn tool meta
    /** The bound the TOOL ITSELF declared for this background task, in ms.
     *
     *  Received from the async-start details and previously discarded. A task
     *  whose own call said `timeoutMs: 300000` ran for 47 HOURS in production
     *  (2026-08-08): the only limit on the row was a 24 h net keyed on
     *  `updatedAt`, and the liveness poll refreshed that every 30 s, so it never
     *  fired. A deadline a task publishes about itself outranks any horizon we
     *  could guess — and it can only TIGHTEN the net, never loosen it (capped at
     *  the net's own 24 h where it is parsed). Absent on tasks that declare none,
     *  and on every row written before this field existed. */
    declaredTimeoutMs: v.optional(v.number()),
    /** The ABSOLUTE moment this task stops being given the benefit of the doubt:
     *  `createdAt + declaredTimeoutMs + the delivery window`. Stored, not derived,
     *  so the reaper can RANGE on it — a filter applied after a bounded `take()`
     *  let fifty deadline-less tasks, kept fresh by the reconciliation, starve
     *  every declared one behind them (codex P1). Absent when the task declared
     *  no deadline: those keep the generous updatedAt-keyed net. */
    taskDeadlineAt: v.optional(v.number()),
    /** WHERE a running task currently is, in the agent's own words. Refreshed by the
     *  task probe (~30s) while the task runs; the terminal summary replaces it when the
     *  task ends.
     *
     *  NOT in the observability projection on purpose (`dev.ts` names its fields one by
     *  one, so a new column is not exposed by default): this is model-authored prose
     *  about the conversation, legitimate on the user's own thread and out of bounds for
     *  a trace surface. */
    progressSummary: v.optional(v.string()),
    status: v.union(
      v.literal("running"),
      v.literal("done"),
      v.literal("error"),
      v.literal("aborted"),
    ),
    // The gateway's OWN terminal word, when the four states above cannot hold the
    // distinction: `timeout` and `failed` both map to `error`, and a reader who cannot tell
    // them apart cannot act on either. Enum-checked by the bridge, never free text.
    providerStatus: v.optional(v.string()),
    // The child's SESSION ROW as the gateway last stated it (0.101.4): the source of the
    // status once present (convex/lib/sessionRowStatus.ts). `status` is the row's own word,
    // `display` what the Control UI's badge says of it, `runId` the row's `lastRunId` (the
    // run its terminal projection belongs to), `snapshotAt` the gateway's sampling time —
    // the clock that orders two reads (an older one is ignored). Absent until the bridge
    // first reads the row; frame-derived writes then no longer move the status.
    gatewayRow: v.optional(
      v.object({
        status: v.optional(v.string()),
        hasActiveRun: v.optional(v.boolean()),
        display: v.string(),
        runId: v.optional(v.string()),
        snapshotAt: v.optional(v.number()),
        readAt: v.number(),
        // The row's parent (`spawnedBy`): which complete child list may report it gone.
        parentKey: v.optional(v.string()),
      }),
    ),
    // When the gateway reported the child's session GONE (0.101.4). Sub-agent keys are a
    // fresh UUID per spawn (src/agents/spawn-plan.ts:51-57 at v2026.9.33), so a deleted
    // session never comes back under its key: every later row write is refused (a stale
    // live read landing after the absence must not bring the child back to running).
    rowAbsentAt: v.optional(v.number()),
    // "absent-fallback": the status is a `done` standing in for a deleted child's UNKNOWN
    // end (no end reported yet) — provisional, the child's own reported end replaces it.
    terminalSource: v.optional(v.literal("absent-fallback")),
    // The last TERMINAL the child's frames reported (0.101.4), kept even while the row
    // holds the status: when the row disappears (the gateway deleted the session, e.g.
    // `cleanup: "delete"`), it is the end Atrium knows of.
    frameTerminal: v.optional(
      v.object({
        status: v.string(),
        providerStatus: v.optional(v.string()),
        errorCode: v.optional(v.string()),
      }),
    ),
    // Per-branch ROLLUPS reported when a child ends: what it cost and how long it took.
    // NUMBERS ONLY, and that is a decision rather than an omission — the same payload also
    // carries `files_read`/`files_written` (server PATHS) and `output_tail` (fragments of
    // the child's output). Those are content by any reading, and the child's answer already
    // reaches the thread through `resultText`, so taking them here would duplicate content
    // into a place that exists to hold measurements.
    rollup: v.optional(
      v.object({
        inputTokens: v.optional(v.number()),
        outputTokens: v.optional(v.number()),
        reasoningTokens: v.optional(v.number()),
        apiCalls: v.optional(v.number()),
        durationSeconds: v.optional(v.number()),
      }),
    ),
    resultText: v.optional(v.string()), // the child's final answer (server-paths stripped)
    errorMessage: v.optional(v.string()), // failure reason on error (paths stripped)
    // The STABLE failure class of that reason (W2 / G-11), from the shared
    // classifier — the same allowlist the parent message's `errorCode` uses. A
    // child that died of a context overflow used to show raw prose and was
    // invisible to the observability surface: nothing could count "how many
    // sub-agents died of overflow this week". Optional and allowlisted at the
    // ingest boundary: an unknown value normalizes to "unknown", never raw text.
    errorCode: v.optional(v.string()),
    phase: v.optional(v.string()), // last observed lifecycle phase (e.g. "startup")
    // The tools the CHILD called — NAME + lifecycle status ONLY (SOC2: never the
    // args/results, which are the child's retrieved/produced CONTENT). Lets a
    // sub-agent surface the SAME tool detail as a main-agent turn. Deduped by
    // toolCallId by the observer; "done" wins over "running" on a reordered merge.
    tools: v.optional(
      v.array(
        v.object({
          name: v.string(),
          status: v.union(v.literal("running"), v.literal("done")),
          toolCallId: v.optional(v.string()),
        }),
      ),
    ),
    // The child's STATIC session config (captured from `payload.session` on the child
    // frames, merged last-known). Drives the panel's session bar (model / reasoning /
    // speed / scope) + the Advanced popover. These are CONFIG, not content -- SOC2-safe,
    // so the obs MCP may surface them too (unlike resultText/tool args). Deliberately
    // NO live telemetry (tokens/cost/runtime) here: those change every frame and would
    // turn this into a write-per-tick. parentSessionKey is NOT stored raw (it embeds
    // the canonical+chatId); the parent AGENT is resolved to a display name in-app.
    sessionMeta: v.optional(
      v.object({
        model: v.optional(v.string()),
        modelProvider: v.optional(v.string()),
        thinkingLevel: v.optional(v.string()),
        fastMode: v.optional(v.boolean()),
        controlScope: v.optional(v.string()),
        subagentRole: v.optional(v.string()),
        spawnDepth: v.optional(v.number()),
        // Spawn-time config (from the sessions_spawn ARGS, correlated by toolCallId).
        // ALL optional + rendered only when present — `context` in particular is
        // usually ABSENT (gateway-defaulted), so never fabricate "isolated". `context:
        // "fork"` branches the parent transcript into the child (a HIGHER-SENSITIVITY
        // signal for the child's captured content — still config, never widens MCP).
        context: v.optional(v.string()), // "isolated" | "fork"
        runtime: v.optional(v.string()), // "subagent" | "acp"
        mode: v.optional(v.string()), // "run" | "session"
        cleanup: v.optional(v.string()), // "delete" | "keep"
        sandbox: v.optional(v.string()), // "inherit" | "require"
        // The SOURCE gateway kind (from session.agentRuntime.id, e.g. "openclaw") — the
        // provider SEAM so a Hermes mapping can slot in later; the field NAMES above are
        // OpenClaw-specific, captured by the OpenClaw observer.
        gatewayKind: v.optional(v.string()),
        // Extended spawn args (label / cwd / target agentId / lightContext) + child
        // session statics (sessionId = the gateway `/subagents log` join key,
        // spawnedWorkspaceDir = the child's effective working directory). Same
        // sensitivity class as taskName (config; sanitized/capped bridge-side).
        label: v.optional(v.string()),
        cwd: v.optional(v.string()),
        agentId: v.optional(v.string()),
        lightContext: v.optional(v.boolean()),
        sessionId: v.optional(v.string()),
        spawnedWorkspaceDir: v.optional(v.string()),
      }),
    ),
    // Run TELEMETRY (runtime / tokens / estimated cost) — content-free numbers. The
    // bridge attaches the last-known values ONLY to upserts it already writes
    // (heartbeat + terminal), so observation never becomes a write-per-tick; once
    // terminal the final numbers stand (no backwards rolls from straggler frames).
    telemetry: v.optional(
      v.object({
        runtimeMs: v.optional(v.number()),
        totalTokens: v.optional(v.number()),
        estimatedCostUsd: v.optional(v.number()),
        startedAt: v.optional(v.number()),
      }),
    ),
    createdAt: v.number(),
    updatedAt: v.number(),
  })
    .index("by_chat", ["chatId"])
    .index("by_child", ["childSessionKey"])
    // Point-range for the send-hold busy check (lib/outboxQueue.isChatBusy): read ONLY
    // the (chat, "running") slice with .first(), so the hot send/drain path is bounded
    // regardless of how many TERMINATED sub-agents a long-lived chat has accumulated
    // (a by_chat scan + JS status filter would read the whole per-chat history).
    .index("by_chat_status", ["chatId", "status"])
    // (chatId, status, updatedAt): the chat-state diagnostic summary
    // (messages.loadSubAgentSummary) reads each per-chat status slice ORDERED BY
    // updatedAt — the staleness signal the detectors key on — so a capped sample
    // surfaces the right rows: running ASC (stalest-updated first => the stuck child
    // is always in the cap, so the subagent_stuck detector is never blind to it),
    // error/aborted DESC (most-recently-updated first => a recent failure is in the
    // cap). by_chat_status only orders by _creationTime, which can drop exactly the
    // stale running rows the stuck check needs (Codex P2).
    .index("by_chat_status_updated", ["chatId", "status", "updatedAt"])
    // Busy-check point lookups: "does a RUNNING row of THIS kind exist?"
    // (kind=undefined covers legacy sub-agent rows written before the field).
    .index("by_chat_status_kind", ["chatId", "status", "kind"])
    // (chatId, kind, _creationTime): the auto-retry's delegation check reads the
    // SUB-AGENT rows born since a card was created, without background-task rows
    // (kind:"task") filling its bounded window (turnRetry.delegationBlocksRetry).
    .index("by_chat_kind", ["chatId", "kind"])
    // Sidebar busy signal (chatReads.myBusyChats): the caller's (user, "running")
    // slice in ONE bounded range — never a probe-per-owned-chat on the listChats
    // path. Mirrors streamingText.by_user.
    .index("by_user_status", ["userId", "status"])
    // Bounded scan for the stale-sub-agent reaper (subAgents.reapStaleSubAgents):
    // a `running` row is a best-effort observer write, and since a running row gates
    // isChatBusy, a dead observer (dropped terminal / bridge restart / connection-
    // close killing its in-memory TTL watchdog) would hold the chat forever. The
    // reaper ranges the (status="running", updatedAt < cutoff) slice and terminalizes
    // those rows. Mirrors messages.by_status_updated: a live child has a fresh
    // updatedAt → outside the range → never read (no full scan).
    .index("by_status_updated", ["status", "updatedAt"])
    // (status, kind): the GLOBAL slice of running background tasks. The reaper
    // bounds those by the deadline they declared for themselves, which lives on
    // `createdAt` — not on `updatedAt`, because the liveness poll rewrites that
    // every ~30 s and can therefore hold the updatedAt-keyed net off forever (a
    // five-minute task reached 47 h in production, 2026-08-08). Ranging on
    // (running, task) reads only live tasks, never a full scan.
    // (status, kind): the GLOBAL slice of running background tasks — the input to
    // the generous net, which is applied on `createdAt` (a refreshable clock
    // cannot bound anything, the whole lesson of this lot).
    .index("by_status_kind", ["status", "kind"])
    // (status, taskDeadlineAt): the EXPIRED slice, read directly. Ranging beats
    // filtering after a take(): the bounded window could be entirely occupied by
    // deadline-less tasks the reconciliation keeps fresh, and a declared task
    // behind them would never be examined at all (codex P1).
    .index("by_status_deadline", ["status", "taskDeadlineAt"])
    // (parentMessageId): the auto-retry gate + cascade read ONLY this turn's
    // children (an unbounded by_chat walk on long chats could exceed the
    // finalize transaction — codex P2).
    .index("by_parent_message", ["parentMessageId"])
    // (chatId, childRunId): the requester-settle merge resolves each settled
    // child RUN id named by the wake to its row — within the chat, bounded.
    .index("by_chat_child_run", ["chatId", "childRunId"]),

  // In-app DETAIL for a sub-agent's tool calls (args + result), kept OFF the
  // `subAgents` doc on purpose: a 67-tool child would O(n^2)-re-push the whole
  // tools[] array on every per-tool upsert (the same write-amplification reason
  // `streamingText` is its own table). ONE row per (childSessionKey, toolCallId),
  // upserted per tool; the panel fetches them on demand when it opens (the
  // Sources-panel pattern). This is the user's OWN data shown IN-APP, so full
  // args/results are fine here -- the SOC2 content-free floor applies only to the
  // observability surfaces (MCP / KPI / traces), which never read this table.
  // Server PATHS are still stripped by the observer (infra-leakage scrub, orthogonal
  // to the content line). Bounded: <=100 parts/child (the observer's tool cap) and
  // each args/result capped, so a row stays small and the table stays per-child tiny.
  subAgentToolParts: defineTable({
    chatId: v.id("chats"),
    childSessionKey: v.string(),
    toolCallId: v.string(), // the dedupe key within a child (with childSessionKey)
    name: v.string(),
    status: v.union(
      v.literal("running"),
      v.literal("done"),
      v.literal("error"),
    ),
    argsText: v.optional(v.string()), // the call input (stringified, sanitized, capped)
    resultText: v.optional(v.string()), // the call output text (sanitized, capped)
    updatedAt: v.number(),
  })
    // Cascade delete with the chat (cascadeDeleteChat ranges this).
    .index("by_chat", ["chatId"])
    // Panel fetch: all parts for the open sub-agent.
    .index("by_child", ["childSessionKey"])
    // Upsert dedupe: the (child, toolCallId) point key.
    .index("by_child_tool", ["childSessionKey", "toolCallId"]),

  // Phase 2c — the user's DIRECT interaction with a sub-agent ("Interagir"): one row
  // per user message + the child's reply. The user's message is dispatched to the
  // CHILD session key via chat.send (verified live: the gateway routes it + the reply
  // streams back on the child lane); the bridge records the reply here. This is the
  // user's OWN conversation (in-app), so the reply text is stored in full; server
  // PATHS are stripped by the bridge. Keyed by chat (cascade) + child (panel thread).
  subAgentInteractions: defineTable({
    chatId: v.id("chats"),
    childSessionKey: v.string(),
    /** The instance this interaction RESOLVED to when it was prepared — captured, not
     *  re-derived. The child key names an agent and nothing more, so the Talk mirror
     *  could only compare ids: a child on one gateway and a call on another, both
     *  called `alice`, read as the same agent and the call was allowed while the
     *  message went to the other gateway (codex P1, pass 21). Optional for rows
     *  written before this field existed; those compare on the agent alone, as before. */
    instanceName: v.optional(v.string()),
    userText: v.string(), // the message the user sent to the sub-agent
    // Files the user attached to THIS message — METADATA ONLY (name + type), for the
    // thread to show "sent X"; the bytes ride the dispatch (resolved to base64), never
    // stored on the row.
    attachments: v.optional(
      v.array(v.object({ filename: v.string(), mimeType: v.string() })),
    ),
    replyText: v.optional(v.string()), // the sub-agent's answer (paths stripped)
    // The answer carried a widget the sub-agent panel cannot show (its shortcode is
    // removed from replyText); the panel says a widget was shown.
    widgetOmitted: v.optional(v.boolean()),
    // An `error` the gateway may still recover (its overflow recovery resumes the same
    // run): no new interaction with this child before this instant (ms).
    recoveringUntil: v.optional(v.number()),
    status: v.union(
      v.literal("pending"),
      v.literal("done"),
      v.literal("error"),
    ),
    errorMessage: v.optional(v.string()),
    createdAt: v.number(),
    updatedAt: v.number(),
  })
    .index("by_chat", ["chatId"]) // cascade delete with the chat
    // "Is a message already on its way to one of this chat's sub-agents?" — the Talk
    // mirror's fourth shape. A `pending` row is written before the POST leaves, so a
    // call minted in that gap has to conflict with it: reading THIS range is what
    // makes `recordTalkSession` serialize against the interaction that created it
    // (codex P1, pass 20).
    .index("by_chat_status", ["chatId", "status"])
    // The reaper's range: a `pending` row that nothing will ever settle. The bridge
    // arms the reply correlation IN MEMORY, so a restart between the ACK and the
    // child's final loses it and no Convex path terminalizes the row — which then
    // blocks the panel AND every call to another agent, with no reconciler
    // (codex P2, pass 22).
    .index("by_status_updated", ["status", "updatedAt"])
    .index("by_child", ["childSessionKey"]), // the panel's interaction thread

  // What an AGENT asks the person while it works — a question (OpenClaw `ask_user`,
  // Hermes `clarify`), an approval (a command, a plugin action, a system change) or a
  // credential — and how it was answered. Each one BLOCKS the agent until someone
  // answers or the provider's own deadline passes, so the row is the conversation's
  // record of both the ask and the outcome. See convex/lib/agentRequests.ts.
  //
  // Written by the bridge (ingest `upsertAgentRequest` / `settleAgentRequest`) and by
  // the person's answer (agentRequests.answer). A SECRET never reaches this table:
  // the credential travels browser → action → bridge and only "provided" is kept.
  agentRequests: defineTable({
    chatId: v.id("chats"),
    /** The chat OWNER at insert — the index behind "which of my conversations is
     *  waiting on me". Participants reach a row through its chat. */
    userId: v.id("users"),
    /** The assistant bubble of the turn that asked; absent when the ask arrived
     *  outside a turn this bridge was driving. */
    messageId: v.optional(v.id("messages")),
    /** The PROVEN instance (per-bridge auth), never the body's word. */
    instanceName: v.string(),
    agentId: v.optional(v.string()),
    source: agentRequestSourceValidator,
    kind: agentRequestKindValidator,
    /** The provider's own address for the request: OpenClaw question/approval id,
     *  Hermes `request_id`, or the bridge-minted id of a Hermes approval (those are
     *  addressed by SESSION, oldest first — see `seq`). */
    providerRequestId: v.string(),
    /** OpenClaw's unified approval kind, which `approval.resolve` requires. */
    approvalKind: v.optional(
      v.union(v.literal("exec"), v.literal("plugin"), v.literal("system-agent")),
    ),
    /** The gateway session the request belongs to (OpenClaw session key / Hermes
     *  runtime session id). The bridge re-checks it against the gateway before
     *  answering. */
    sessionKey: v.optional(v.string()),
    runId: v.optional(v.string()),
    /** Hermes answers approvals oldest-first per session: the order they arrived. */
    seq: v.optional(v.number()),
    /** When the PROVIDER created the request: tells a reused provider id's new request
     *  from a replay of the settled one (OpenClaw forgets a settled question in 15 s and
     *  accepts caller-chosen ids). */
    providerCreatedAt: v.optional(v.number()),
    /** Answered by its own id (a Hermes server→client request), not by session order. */
    answerById: v.optional(v.boolean()),
    /** When the bridge saw it: its wall clock (µs), strictly increasing per process
     *  (tie-break for a reused id whose provider creation time did not advance). */
    providerSeenSeq: v.optional(v.number()),
    /** The bridge process that saw it — provenance only, never an order. */
    providerSeenEpoch: v.optional(v.string()),
    questions: v.optional(v.array(agentRequestQuestionValidator)),
    approval: v.optional(agentRequestApprovalValidator),
    credential: v.optional(agentRequestCredentialValidator),
    status: agentRequestStatusValidator,
    createdAt: v.number(),
    expiresAt: v.number(),
    updatedAt: v.number(),
    resolvedAt: v.optional(v.number()),
    /** Who answered from Atrium. Absent with `resolvedElsewhere` = another client
     *  (the gateway's own UI, a channel) settled it. */
    resolvedByUserId: v.optional(v.id("users")),
    resolvedElsewhere: v.optional(v.boolean()),
    /** The answer as shown back — a secret question keeps its id with no values. */
    answers: v.optional(v.array(agentRequestAnswerValidator)),
    decision: v.optional(approvalDecisionValidator),
    /** A curated code when the provider refused the answer, or the last transport
     *  failure while the row went back to `pending`. Never provider prose. */
    failureCode: v.optional(v.string()),
    /** Closed `expired` by Atrium's own clock (its deadline passed here: the sweep, an
     *  answer that failed past it), never by the gateway. Not a verdict: a sighting of the
     *  same request the gateway says still waits reopens it (upsertFromBridge). */
    expiredLocally: v.optional(v.boolean()),
    /** Closed on the GATEWAY's word in answer to ours: a `request_gone` the bridge read from
     *  or was refused by the gateway (`saidBy: "gateway"`, every OpenClaw one since 0.103.5).
     *  A verdict, never reopened as a closure of Atrium's. */
    closedByGateway: v.optional(v.boolean()),
    /** The GATEWAY said this exec approval's request FAILED: the exec was refused and its
     *  command did not run, whatever was decided (OpenClaw `agent` event, stream `approval`,
     *  `resolved` / `failed` — agentRequests.markGatewayFailedFromBridge). Beside `allowed`,
     *  the card says the authorisation was not honoured; beside any other status it changes
     *  nothing shown. A structured fact only: no error text ever sets it. */
    gatewayFailed: v.optional(v.boolean()),
  })
    .index("by_chat_and_created", ["chatId", "createdAt"])
    .index("by_chat_and_status", ["chatId", "status"])
    // A request's identity is (chat, INSTANCE, id): a per-turn-routed chat talks to
    // several gateways, and another's rows must never crowd this one's out of a page.
    .index("by_chat_instance_provider_request", ["chatId", "instanceName", "providerRequestId"])
    .index("by_user_and_status", ["userId", "status"])
    .index("by_message", ["messageId"])
    // Hermes answers approvals by SESSION, oldest first: "is an earlier one of this
    // session still open?" must be ONE exact range, never a page filtered afterwards
    // (a page of other rows hid the earlier approval — codex P1).
    .index("by_chat_instance_source_session_status_seq", [
      "chatId",
      "instanceName",
      "source",
      "sessionKey",
      "status",
      "seq",
    ])
    // The expiry sweep's range: open rows past their deadline.
    .index("by_status_and_expires", ["status", "expiresAt"])
    // "Is a person deciding an approval on this gateway right now?" — the utility
    // hold (lib/utilityHold.ts) asks it before a background job creates a session: ONE
    // exact range per open status, straight to the earliest approval still within its
    // deadline. Never a page filtered afterwards: expired rows the sweep has not closed
    // yet, or questions, ahead of it hid an open approval (codex pass 3 of lot A+B).
    .index("by_instanceName_and_status_and_kind_and_expiresAt", [
      "instanceName",
      "status",
      "kind",
      "expiresAt",
    ]),

  // The provider's VERDICT on an approval whose card this chat does not hold yet. The
  // bridge's settle can reach Convex before the card's own creation (an older socket's
  // write still in flight after a reconnection, while the new socket reads the request
  // already decided): kept here, so that creation records the card settled, never
  // `pending` (agentRequests.upsertFromBridge). One per (chat, instance, id, generation),
  // the first verdict kept; a bounded life (`expiresAt`), purged by
  // agentRequests.reapExpired.
  agentRequestResolutions: defineTable({
    chatId: v.id("chats"),
    instanceName: v.string(),
    providerRequestId: v.string(),
    /** The generation settled (the provider's creation time): another one is not touched. */
    providerCreatedAt: v.number(),
    status: v.union(
      v.literal("allowed"),
      v.literal("denied"),
      v.literal("expired"),
      v.literal("cancelled"),
    ),
    decision: v.optional(approvalDecisionValidator),
    createdAt: v.number(),
    expiresAt: v.number(),
  })
    .index("by_chat_instance_provider_request", ["chatId", "instanceName", "providerRequestId"])
    .index("by_expiresAt", ["expiresAt"]),

  // LIVE streaming text for an in-flight assistant turn, kept OFF the `messages`
  // doc on purpose. The per-delta append/snapshot writes land here; the heavy
  // `loadChatView` reads the `messages` docs (NOT this table), so it no longer
  // re-runs + re-ships the whole window on every streaming delta — the dominant
  // backend cost when many users stream concurrently (O(streamers × window ×
  // deltas)). A cheap `getStreamingText` query reads this per delta instead.
  //
  // INVARIANT (transactional): a row exists for a message IFF that message is
  // `status:"streaming"`. startAssistant creates it (empty) WITH the message;
  // finalize deletes it WITH the lifecycle flip; the watchdog reap deletes it WITH
  // the error flip — all in one atomic mutation each, so the two tables never
  // desync. `updatedAt` is the streaming HEARTBEAT (the watchdog + chat-state read
  // it here, since the message's own updatedAt no longer moves during a turn).
  streamingText: defineTable({
    messageId: v.id("messages"),
    chatId: v.id("chats"),
    // Turn owner — lets the sidebar's busy signal (chatReads.myBusyChats) read
    // ONE per-user index range instead of probing every owned chat per token.
    // Optional: rows created mid-deploy by an older writer lack it and simply
    // don't pulse (they finalize within seconds).
    userId: v.optional(v.id("users")),
    // The GENERATION this live row belongs to (the owning run's id, null for a
    // runId-less legacy turn). Stream writes carrying an expectedRunId compare
    // against it so a late/retried write from a PREVIOUS generation (the
    // message was reopened by an announce merge) drops instead of corrupting
    // the new stream. Absent = written by an older bridge → not enforced.
    generation: v.optional(v.union(v.string(), v.null())),
    // INGEST AUTHORIZATION stamp: the instance whose bridge STARTED this turn
    // (proven per-bridge identity, validated atomically at startAssistant).
    // Hot-path delta/snapshot/phase writes compare against it on the row they
    // already read — the atomic cross-gateway barrier at ZERO extra reads. A
    // rebind mid-turn cannot retarget it (the stamp is generational, like
    // `generation`). Absent = row created by a pre-isolation writer.
    boundInstance: v.optional(v.string()),
    text: v.string(),
    // The LAST snapshot this row REFUSED as a regression (anti-regression guard,
    // G-14). A refused write is not forgotten: the same stale text routinely
    // comes back as the turn's final, and the terminal write is where the reply
    // the user keeps is decided. Comparing there — instead of guessing from
    // lengths — lets an authoritative RE-RENDER (a different, possibly shorter
    // text the guard never refused) still win, which an existing abort test
    // proves is a real case. Transient: the row dies with the turn.
    refusedText: v.optional(v.string()),
    // QUEUE MODE: mirrors `messages.liveTail`, so the hot path reads it at no extra cost.
    liveTail: v.optional(v.literal(true)),
    // QUEUE MODE LEFT for good by this stream (its text passed QUEUE_MAX_TEXT_BYTES, lib/liveTail.ts):
    // its later writes are read as cumulative ones, `tail` or not. Mirrors `messages.liveTailOff`.
    liveTailOff: v.optional(v.literal(true)),
    // …a write whose repère needs rows not stored yet: its text, waiting for them
    // (lib/liveTail.ts). `text` (shown) does not move meanwhile.
    pendingText: v.optional(v.string()),
    // …that repère: the mark it moves to, and the rows it needs stored.
    pendingRowsThrough: v.optional(v.number()),
    pendingRowsNeeded: v.optional(v.array(v.object({ runId: v.string(), seq: v.number() }))),
    // The guard's REFUSAL COUNTERS for this stream (lib/snapshotRegression.ts): the
    // first refusal is traced in full, the rest only count here, and the path that
    // ends the row traces ONE summary when there was more than one. Diagnostic only;
    // absent on a stream that never had a refusal.
    snapshotRegression: v.optional(snapshotRegressionValidator),
    updatedAt: v.number(),
    // Live PROCESSING PHASE of the in-flight turn (processing_history /
    // compacting / querying_gateway / awaiting_subagents) — shown by the
    // thinking placeholder when the user has Tools ON. Values validated at the
    // setPhase ingest op (allowlist); absent on plain turns.
    phase: v.optional(v.string()),
    // The provider back-off counter that belongs to `phase: "retrying"` ONLY
    // (OpenClaw 2026.9.4 `ChatStatusEvent.retry`). Carried rather than
    // re-derived: the label must say 2/10, and recomposing it downstream from a
    // second source is how a fact goes stale. Cleared whenever the phase is.
    // `reason` and `retryAt` (OpenClaw 2026.10.33): why the provider is waited on, and the
    // gateway's own time for the next attempt — absent when the gateway gave neither.
    phaseRetry: v.optional(
      v.object({
        attempt: v.number(),
        maxAttempts: v.number(),
        reason: v.optional(
          v.union(
            v.literal("rate_limit"),
            v.literal("overloaded"),
            v.literal("server_error"),
            v.literal("timeout"),
          ),
        ),
        retryAt: v.optional(v.number()),
      }),
    ),
    // Delivery-latency recorder (OFF by default): when a recording session is
    // active, appendDelta/setSnapshot stamp the deliveryTimings row id (the unique
    // correlator) + server commit time of the last write here, so getStreamingText
    // echoes them in-band (~40B) and the frontend can close segment C (Convex->
    // frontend). Absent when not recording -> zero hot-path payload cost. See
    // convex/deliveryTiming.ts.
    recTimingId: v.optional(v.string()),
    recCommittedAt: v.optional(v.number()),
    // SSE transport (wire-streaming): the NEXT per-message chunk seq to assign — the
    // monotonic cursor for streamChunks (Last-Event-ID). Server-side state, so it's
    // restart-safe (unlike a bridge-held counter). See streamChunks below.
    chunkSeq: v.optional(v.number()),
    // THROTTLE CURSOR for `liveTurnActivity` (below): when this row last stamped it.
    // Absent = never stamped (a row written before the field, or a turn with no
    // text/phase activity yet).
    activityStampedAt: v.optional(v.number()),
  })
    .index("by_message", ["messageId"])
    .index("by_chat", ["chatId"])
    .index("by_user", ["userId"])
    // The stuck-stream watchdog ranges by heartbeat (updatedAt < cutoff) — every
    // row here is by definition a streaming message, so no status column is needed.
    .index("by_updated", ["updatedAt"])
    // Boot-time sweep: bounded per-instance scan (legacy rows without the
    // stamp are read via eq(undefined) — never a full-table collect).
    .index("by_bound_instance", ["boundInstance"]),

  // A live turn's LAST ACTIVITY at a bounded cadence — one tiny row per streaming
  // message, stamped by the stream path (text, snapshot, heartbeat) at most once per
  // LIVE_ACTIVITY_STAMP_MS, and written on each phase change (rare), carrying the
  // phase (convex/lib/liveTurnDifficulty.ts).
  //
  // Why not `streamingText.updatedAt`: that row is rewritten on EVERY token, so any
  // query reading it re-runs on every token. The live-turn difficulty (rule 3: a
  // failure followed by silence) needs "did anything happen since", not each token;
  // reading this row instead keeps its subscribers to one re-run per stamp. Deleted
  // with the streaming row (finalize, the stuck-stream sweeps, a message deletion).
  liveTurnActivity: defineTable({
    messageId: v.id("messages"),
    // Last stamped activity (absent until the turn did something stamp-worthy).
    at: v.optional(v.number()),
    // The live row's phase as of the last write here — written on every phase
    // change, refreshed on every stamp — so a reader can tell a declared wait from a
    // silence without reading the per-token row.
    phase: v.optional(v.string()),
  }).index("by_message", ["messageId"]),

  // Append-only per-message log of streamed text chunks, for the SSE / streamable-HTTP
  // transport (openclaw-notes/docs/atrium/convex-http-streaming-transport.md). One row per stream
  // write: appendDelta -> kind "append" (incremental text); setSnapshot -> kind
  // "replace" (full text — a gateway revision the consumer resets to). `seq` is the
  // per-message monotonic cursor (from streamingText.chunkSeq). GC'd at finalize.
  // Holds the message text itself (content), not a trace -> no SOC2 concern.
  streamChunks: defineTable({
    messageId: v.id("messages"),
    chatId: v.id("chats"),
    seq: v.number(),
    kind: v.union(v.literal("append"), v.literal("replace")),
    text: v.string(),
    // Delivery-latency recorder correlator (the deliveryTimings row id), present ONLY on a
    // chunk written during an active recording. It lets the SSE leg close segment C at the
    // ACTUAL displayed receipt (the frontend stamps t4 when this chunk arrives over SSE),
    // mirroring streamingText.recTimingId for the reactive leg. Absent = no recording.
    recTimingId: v.optional(v.string()),
  }).index("by_message_seq", ["messageId", "seq"]),

  // --- Delivery-latency recorder (convex/deliveryTiming.ts) -------------------
  // A controllable, content-free measurement of the bridge -> Convex -> frontend
  // delivery pipeline. OFF by default (zero hot-path cost). Started/stopped from
  // Settings>Traces or via MCP; correlated per delta by `seq`; reported skew-
  // corrected (segments A=bridge->Convex, B=Convex exec, C=Convex->frontend).

  // Singleton switch (key "singleton"). `sessionId` points at the active
  // deliverySessions row; `autoStopAt` is the safety cutoff (treated as OFF past it).
  deliveryRecording: defineTable({
    key: v.string(), // "singleton"
    enabled: v.boolean(),
    sessionId: v.optional(v.string()), // active deliverySessions _id (string), or undefined
    autoStopAt: v.optional(v.number()), // safety auto-stop epoch (now > this => OFF)
  }).index("by_key", ["key"]),

  // One row per record session (its _id is the sessionId stamped on every timing).
  deliverySessions: defineTable({
    startedAt: v.number(),
    startedBy: v.string(), // "admin:<userId>" | "agent:<serviceAccount>"
    autoStopAt: v.number(),
    stoppedAt: v.optional(v.number()),
    // Total recorded deltas (the "samples" column). Incremented per delta in
    // recordDelta so the sessions list reads it cheaply (no per-session row scan).
    count: v.optional(v.number()),
    // Per-session segment p50 summary (ms), computed ONCE shortly after the session stops
    // (computeSessionRollup) so the list + the evolution KPI read it cheaply — no per-session
    // timing scan on every list load. Absent until rolled up (active / legacy session);
    // each p50 is null when that segment had no samples.
    rollup: v.optional(
      v.object({
        bridgeP50: v.union(v.number(), v.null()),
        aP50: v.union(v.number(), v.null()),
        cP50: v.union(v.number(), v.null()),
      }),
    ),
  }),

  // One row per recorded delta. CONTENT-FREE: only timestamps + size. The row's
  // own `_id` IS the end-to-end correlator (echoed in-band as streamingText
  // .recTimingId) — unique by construction, so it survives a bridge restart / many
  // bridge processes where an in-memory counter would collide. Timestamps are raw
  // per-clock epochs; the report applies the skews. t4/clientSkew filled by the
  // frontend (batched, keyed by this _id).
  deliveryTimings: defineTable({
    sessionId: v.string(),
    t0: v.optional(v.number()), // bridge RECEIVED the first delta of this flush (bridge clock)
    chatId: v.id("chats"),
    t1: v.number(), // bridge sent (bridge clock)
    t2: v.number(), // Convex received (server clock)
    // t3 == t2: Convex freezes Date.now() within a mutation, so the exec gap t3-t2 is
    // structurally 0 — Convex exec time comes from Convex's own telemetry, not here.
    // Kept as the C-segment server anchor (= the mutation timestamp).
    t3: v.number(),
    t4: v.optional(v.number()), // frontend received (browser clock)
    bridgeSkew: v.optional(v.number()), // serverClock - bridgeClock offset
    clientSkew: v.optional(v.number()), // serverClock - browserClock offset
    sizeBytes: v.optional(v.number()),
  })
    .index("by_session", ["sessionId"])
    // The complete purge of a conversation (chats.sweepChatDependents).
    .index("by_chat", ["chatId"]),

  // Owner-scoped DENORMALIZATION of every file/media `messagePart`, so a user's
  // files are listable (Settings → Fichiers) WITHOUT iterating chats → messages →
  // parts (`messageParts` is only indexed `by_message`, and `part.kind` can't be
  // indexed inside the union). Same idiom as `messages.userId` / the `uploads`
  // ownership record. INVARIANT: a `files` row exists IFF a file/media part
  // exists for that message — enforced by routing every part insert/delete
  // through the paired helpers in lib/files (recordFileForPart / deleteFilesByMessage).
  //   - direction: "inbound" = user-uploaded (user message), "outbound" = agent-
  //     produced (assistant message). Derived from the message role at creation.
  //   - instanceName: the chat's bound bridge SNAPSHOT at creation (frozen so a
  //     later rebind can't mislabel it); undefined for an unbound chat. Degenerate
  //     today (single provider) — the filter self-hides like the sidebar badge.
  // PER-USER document drafts (collaborative documents v1): the edited text of
  // a delivered file, keyed by (user, chat, filename) — the filename is the
  // stable identity of a document ACROSS agent-delivered versions. The
  // delivered storage objects stay immutable (chat history integrity); the
  // draft is what "use in next prompt" sends back to the agent (attachment
  // when the instance supports them, inline fenced text otherwise — the
  // full-compliance path that works on every gateway incl. Hermes). Content
  // lives IN the row (text kinds only, capped well under the 1MiB doc limit).
  documentDrafts: defineTable({
    userId: v.id("users"),
    chatId: v.id("chats"),
    filename: v.string(),
    // The delivered version (STABLE storage id — signed URLs rotate) this
    // edit started from: a NEWER delivery with the same filename flags the
    // draft as diverged in the UI.
    sourceStorageId: v.optional(v.string()),
    text: v.string(),
    updatedAt: v.number(),
    createdAt: v.number(),
  })
    // Point lookup + per-chat cascade.
    .index("by_user_chat_filename", ["userId", "chatId", "filename"])
    // A deleted account's drafts, swept in batches under its generation bound
    // (admin.sweepDeletedUserRoomState): `_creationTime` follows the user here.
    .index("by_user", ["userId"]),

  files: defineTable({
    userId: v.id("users"), // owner (denormalized)
    chatId: v.id("chats"),
    messageId: v.id("messages"),
    storageId: v.id("_storage"),
    filename: v.string(),
    mimeType: v.string(),
    kind: v.union(v.literal("file"), v.literal("media")),
    direction: v.union(v.literal("inbound"), v.literal("outbound")),
    instanceName: v.optional(v.string()),
    // Coarse mimeType bucket, DENORMALIZED at creation so the listing can filter
    // by category SERVER-SIDE (before the cap) instead of post-cap in memory —
    // otherwise a category present only in files older than the cap window would
    // wrongly show "no results". OPTIONAL: legacy rows fall back to mimeCategory().
    category: v.optional(
      v.union(
        v.literal("image"),
        v.literal("audio"),
        v.literal("video"),
        v.literal("pdf"),
        v.literal("document"),
        v.literal("archive"),
        v.literal("other"),
      ),
    ),
    createdAt: v.number(),
    // Provenance of the file. "pasted" = auto-generated from a large composer
    // paste (the paste-as-file guard) — Settings › Fichiers hides those by
    // default behind a toggle, so the listing shows REAL user/agent files.
    // Absent = a real file. Additive; extensible (future: "dictated", ...).
    origin: v.optional(v.literal("pasted")),
    // SOFT DELETE: owner hides a file from their Settings › Fichiers listing
    // (files.softDelete). The row is KEPT (so the table invariant "a files row
    // exists iff a file/media part exists" still holds — the part is untouched)
    // and listMine + the facet window filter out rows with a `deletedAt`. Absent
    // = visible. Recoverable (clear the field); the storage blob is not GC'd here.
    deletedAt: v.optional(v.number()),
  })
    // `deletedAt` sits BEFORE `createdAt` in every listing index: listMine eq-binds
    // it to `undefined` (a missing optional is indexed as `undefined`, like the
    // notifications `by_user_unread` pattern), so the scan ranges ONLY live rows —
    // soft-deleted tombstones are never read, no matter how many a user accumulates.
    // The trailing `createdAt` still drives the desc ordering inside that prefix.
    // (by_message / by_storage stay tombstone-inclusive: the deleteMessage cascade
    // + the admin user-delete must see ALL rows, deleted or not.)
    .index("by_user_created", ["userId", "deletedAt", "createdAt"]) // unfiltered listing + facets
    .index("by_message", ["messageId"]) // cascade-delete mirror
    // The file chip's metadata action asks about ONE BLOB IN ONE BUBBLE — as precise
    // as the chip can be, since nothing carries a part identity down to it. Reading
    // `by_message` and
    // filtering in memory meant either an unbounded read or a `.take()` that
    // TRUNCATED the domain — the 51st file of a bubble is still on screen, and its
    // chip answered "unavailable". This is the point read that question deserves.
    .index("by_message_storage", ["messageId", "storageId"])
    .index("by_storage", ["storageId"]) // GC / backfill dedup
    // WHO may read a blob (fileRenditions.readableFile): the caller's OWN row of it,
    // then a row of it in a conversation they are in — both point reads. Scanning
    // `by_storage` instead let fork copies push the caller's row out of a bounded read.
    .index("by_storage_user", ["storageId", "userId"])
    .index("by_chat_storage", ["chatId", "storageId"])
    // Filtered listings: each puts the filter dimension in the index prefix so a
    // filter on a rare/old value scans only matching rows (not the whole owner
    // set up to the cap). listMine picks the index of the most-selective active
    // filter, then `.filter()`s any remaining dimensions.
    .index("by_user_chat", ["userId", "chatId", "deletedAt", "createdAt"])
    .index("by_user_category", ["userId", "category", "deletedAt", "createdAt"])
    .index("by_user_direction", ["userId", "direction", "deletedAt", "createdAt"])
    .index("by_user_instance", [
      "userId",
      "instanceName",
      "deletedAt",
      "createdAt",
    ])
    // Two-dimension cover for the ONE multi-filter combination reachable without
    // chatId: category + direction (both low-cardinality, so neither alone bounds
    // the residual scan). chatId-bearing combos stay bounded by the conversation
    // via by_user_chat; the category×instanceName / direction×instanceName combos
    // are only reachable under multi-provider (deferred #97) and get their own
    // composite indexes then. Both prefix columns are eq-constrained by listMine
    // so the trailing createdAt still drives desc ordering.
    .index("by_user_category_direction", [
      "userId",
      "category",
      "direction",
      "deletedAt",
      "createdAt",
    ]),

  // The address a realtime-voice mint SUCCEEDED with, recorded so a mid-call consult
  // can be proven to belong to that session. It is not proof that a call is up — the
  // microphone, the SDP exchange or the connection can still fail after the mint, and
  // nothing invalidates a row on hang-up; the expiry is what bounds it.
  //
  // WHY A SERVER HANDLE AND NOT THE CONVERSATION ITSELF. The consult must reach the
  // gateway session the user is SPEAKING IN, which means naming the agent and the
  // conversation that session was minted on. Having the browser send them back and
  // re-deriving "is this one of the chat's conversations?" cannot work: the answer is
  // computed from state that MOVES while the call is up. A turn confirmed mid-call
  // advances `routingSegment`, and a newer send supersedes the row the live session's
  // conversation came from (the rows are kept, but only the newest per status is
  // consulted) — so that conversation stops being recognised and the consult leaves
  // the call. It
  // also proves the wrong thing: that the chat may name that string, not that THIS
  // session was minted with it, so a caller could pair any accepted conversation with
  // any entitled agent. The row below is the proof, and the only thing the browser
  // holds is its id.
  //
  // `conversation` is the EFFECTIVE one — `openclawChatId ?? chatId` — so a session
  // opened before any turn existed is pinned just as firmly as one that inherited a
  // segment. No secrets: the provider clientSecret is never persisted here.
  talkSessions: defineTable({
    userId: v.id("users"),
    chatId: v.id("chats"),
    instanceName: v.string(),
    agentId: v.string(),
    // The THIRD component of the gateway session key, pinned with the rest: a
    // profile whose canonical changes mid-call must not move the consult.
    canonical: v.string(),
    conversation: v.string(),
    createdAt: v.number(),
    /** The gateway's id for the LOGICAL voice session (OpenClaw >= 2026.7.2). On a
     *  gateway-owned call (GPT Live, the 2026.9.5 default) this is what the hangup
     *  closes; absent on mints from older gateways. */
    voiceSessionId: v.optional(v.string()),
    /** TRUE when the bridge kept the provider secret and the browser holds only a
     *  relay handle (GPT Live). The hangup is owed to the gateway on this lane only. */
    relayed: v.optional(v.boolean()),
    /** The bridge the mint went to. The relay handle and the owning socket live on
     *  THAT process; the offer and the hangup must reach it even if the instance's
     *  routing moves to another bridge mid-call (codex P2, pass 5). */
    bridgeUrl: v.optional(v.string()),
    /** When the caller ended this call. Set by the hangup, whatever the gateway
     *  answered — the user is done either way. Absent = the call may still be up,
     *  which is what freezes the chat's agent while someone is speaking. */
    endedAt: v.optional(v.number()),
    /** Set once a queued turn has been HELD because of this call, to arm exactly one
     *  wake-up at the end of the freeze window.
     *
     *  The mint arms that wake-up for every call it records, which covers everything
     *  minted from this version on. It does NOT cover a row that already existed when
     *  this shipped: the drain holds a turn behind it, nothing writes at 31 minutes,
     *  and the 2-hour sweep deletes the row without draining — so the message waited
     *  indefinitely while every later send queued behind it (codex P1, pass 8). The
     *  drain therefore arms its own, and this stamp is what keeps repeated holds from
     *  arming it again on every pass. */
    windowDrainScheduled: v.optional(v.boolean()),
    /** Set when the server's own hangup-retry chain has been armed for this call.
     *  The browser retries the hangup action up to three times by itself, and a second
     *  tab doubles that again: without this each rejection armed another chain, and one
     *  hangup under a lasting partition became eighteen POSTs all releasing the same
     *  hold (codex P2, pass 15). */
    hangupRetryArmed: v.optional(v.boolean()),
    /** HARD TTL, not an end-of-call boundary: nothing invalidates a row when the
     *  user hangs up, so a handle stays usable until this moment. It bounds how long
     *  a leaked id could address the session, and it is deliberately longer than a
     *  call — the gateway's own credential expiry is NOT used, since a connection
     *  already established outlives it. */
    expiresAt: v.number(),
  })
    // The sweep (opportunistic + the scheduled janitor) ranges this.
    .index("by_expires", ["expiresAt"])
    // "Is this chat on a call right now?" — asked on every routed send and every
    // rebind. A bounded scan of `by_expires` answered it until 2026-09-19 and could
    // MISS the row on a busy deployment (200 older sessions ahead of it), which
    // silently unfroze the agent mid-call (codex P1).
    //
    // `endedAt` is IN the index, not filtered after the read: ranging the chat alone
    // and taking the newest N still missed a live call once N calls had been made
    // and ended on that chat since — a bound on the read is not a bound on the
    // answer (codex P1, pass 2). Ended rows sort into their own key range, so
    // eq(chatId).eq(endedAt, undefined) reads live rows ONLY, however many closed
    // ones precede them.
    .index("by_chat_live", ["chatId", "endedAt"])
    // "Which calls are still live although their window is over?" — the janitor's
    // second job. A call minted from this version on ends itself at the window (the
    // marker armed at the mint), and one holding a queued turn is ended by the hold's
    // own arming. A row that predates this lot on a QUIET chat has neither: nothing
    // writes at 31 minutes, so a composer already subscribed keeps its selector
    // frozen until the handle's two-hour TTL (codex P2, pass 12). Keyed on
    // `endedAt` first so the unended rows are one range, `createdAt` second so the
    // sweep can take the oldest of them.
    .index("by_live_created", ["endedAt", "createdAt"]),

  // Ownership record for browser-uploaded storage blobs. There is no
  // server-side "upload completed" hook in Convex: `generateUploadUrl` returns
  // the signed URL BEFORE any storageId exists (the storageId only comes back
  // from the client's POST). So ownership is recorded register-at-confirm: the
  // attachment adapter calls `uploads.registerUpload({ storageId })` right
  // after the POST resolves, deriving the user via auth. `send.sendMessage`
  // then enforces IDOR by rejecting any attachment storageId not registered to
  // the calling user. NO secrets — just an opaque storage id keyed to a user.
  uploads: defineTable({
    storageId: v.id("_storage"),
    userId: v.id("users"),
  })
    // Single indexed lookup for the IDOR gate: (userId, storageId).
    .index("by_user_storage", ["userId", "storageId"])
    // Reverse lookup (e.g. GC / audit by blob).
    .index("by_storage", ["storageId"]),

  // Queue of outbound user messages awaiting dispatch to OpenClaw via the
  // bridge. `attachmentIds` reference Convex storage blobs uploaded by the
  // browser. The bridge is the only consumer that resolves these to the
  // gateway; the browser never sees gateway/filesystem details.
  //
  // Idempotency: a retried `sendMessage` (same `clientMessageId` from the same
  // user) MUST NOT double-insert the user message nor double-dispatch. The
  // `by_client_message` index lets `sendMessage` short-circuit on an existing
  // row; `messageId` is stored so the retry can return the original message id.
  outbox: defineTable({
    chatId: v.id("chats"),
    userId: v.id("users"),
    clientMessageId: v.string(),
    // The optimistic user message this outbox row was created for. Stored so a
    // deduped retry can return the original { messageId, outboxId } pair.
    messageId: v.optional(v.id("messages")),
    text: v.string(),
    // QUOTE-REPLY: the excerpt this turn replies to — carried on the outbox so
    // the dispatch (and any REDO re-dispatch) prefixes the outgoing text with
    // the resolved quote_reply injection. Display anchors live on the message.
    quotedExcerpt: v.optional(v.string()),
    // The SEVERAL excerpts of a multi-quote turn, same widening as `messages`.
    // The dispatch and any REDO read this through `quotedRefsOf`; widening only
    // `messages` would drop every quote but the first on a re-dispatch.
    quotedExcerpts: v.optional(v.array(v.string())),
    // WHO THE TURN NAMES, carried with the text it was computed against. On the
    // row rather than read back from the message for the same reason the text is:
    // one outbox row IS one dispatch, and the dispatch must not depend on a
    // message a delete could have taken away underneath it.
    mentions: v.optional(
      v.array(
        v.object({ userId: v.id("users"), start: v.number(), end: v.number() }),
      ),
    ),
    attachmentIds: v.array(v.id("_storage")),
    // Inbound attachments WITH the browser-supplied filename + mimeType (the
    // dispatch needs both to build OpenClaw's chat.send.attachment shape — the
    // storageId alone loses them). Optional/additive: legacy rows only have
    // `attachmentIds`. The dispatch resolves storageId -> bytes -> base64.
    attachments: v.optional(
      v.array(
        v.object({
          storageId: v.id("_storage"),
          filename: v.string(),
          mimeType: v.string(),
        }),
      ),
    ),
    // MULTI-AGENT per-turn router: the agent the user addressed THIS turn to (absent =
    // the chat's primary, the unchanged single-agent path). Carried from sendMessage so
    // the dispatch routes the turn + epochs the session on a switch. Validated at the
    // dispatch trust boundary (resolveTargetForTurn), not merely in the composer.
    routedAgent: v.optional(
      v.object({ instanceName: v.string(), agentId: v.string() }),
    ),
    // CHAINED REPLY: this row is the Nth (1-based) further agent a user turn was
    // addressed to — the turn's own row is the head and carries none. Queued
    // behind the head at send time, drained FIFO like any follow-up, but it
    // SHARES the head's user message: the drain must not move that message
    // (its order is the head's), its reply is stamped with this row's agent,
    // and its prompt carries the earlier replies (bridge.chainedPrompt).
    chainStep: v.optional(v.number()),
    // AUTO-RETRY (turnRetry.ts): >0 marks this row as the Nth automatic re-dispatch
    // of a turn the gateway failed with a TRANSIENT session-init conflict. The next
    // finalize reads it to bound the retry chain (MAX_TURN_RETRIES); absent = a
    // normal user send (attempt 0).
    autoRetryAttempt: v.optional(v.number()),
    // …and the limit of the chain that attempt belongs to, fixed by the error that
    // STARTED it. A retry can fail with a different class whose own limit differs;
    // the card then reports the attempts against the chain it actually ran in.
    autoRetryMaxAttempts: v.optional(v.number()),
    // PREEMPT-REPARK (preemptRepark.ts): the gateway killed this row's dispatched
    // turn to run a delivery on the same session (announce×queue race, inverse
    // direction) and the row was re-parked for ONE automatic re-dispatch. The
    // stamp is PERMANENT and bounds the chain: a second kill of the same row
    // keeps the honest aborted card instead of looping.
    preemptRedispatched: v.optional(v.boolean()),
    // The TRANSIENT hold companion: true only while the row is parked `pending`
    // awaiting the delayed flip. Distinguishes the hold from the re-dispatch's
    // own later `pending` (whose markOutbox ack must land normally — without
    // this, the ack guard would eat it and block the chat forever). Cleared by
    // the flip and by every stand-down.
    preemptHold: v.optional(v.boolean()),
    // GATEWAY idempotency alias, minted by the re-park flip: the killed
    // dispatch consumed the gateway key derived from clientMessageId, so the
    // re-dispatch sends THIS key instead — while `clientMessageId` itself
    // stays untouched (it is the BROWSER retry dedup key in send.sendMessage;
    // rewriting it would let a network-retried send duplicate the message).
    dispatchKey: v.optional(v.string()),
    // THE SEND IDENTITY (transcript redesign, phase 1): the exact `idempotencyKey` this
    // row's LAST dispatch carried to the gateway, which the gateway turns into the run id
    // of the send (upstream `chat-send-session.ts` `clientRunId = p.idempotencyKey`) and
    // into the user row's `__openclaw.idempotencyKey = "<sendId>:user"`. Stamped by the
    // last gate before the POST (bridge.lastGateBeforeSend). It stays bound to the gateway
    // SESSION (lib/sendIdentity.ts): the gateway's send dedupe is process-global, not
    // per session, so a key reused on another session would be answered from the first.
    // Absent on rows dispatched before 0.92.0 and on Hermes targets.
    // HOW THIS SEND LANDS IF THE AGENT IS WORKING (redesign phase 3, design §3.1): the
    // person's explicit choice for this send — `steer` or `interrupt`; absent = the
    // gateway's own mode (the Control UI's "server" default). The client-side `queue`
    // is never stored: a queued row waits here until the conversation is idle.
    followUpMode: v.optional(v.union(v.literal("steer"), v.literal("interrupt"))),
    sendId: v.optional(v.string()),
    // WHEN this row's send LEFT for the gateway (stamped with `sendId` by the last gate).
    // Not `_creationTime`: a send queued behind a running turn is created long before it
    // is dispatched, and the transcript projection bounds the bubbles of a session by the
    // dispatch its rows prove (convex/lib/transcriptProjection.ts `dispatchTimeOf`).
    dispatchedAt: v.optional(v.number()),
    // WHEN this row entered `pending` — the dispatch-in-flight window. NOT
    // derivable from `_creationTime`: a mid-turn send can sit `queued` for hours
    // before the drain promotes it, so creation time would read as "stuck for
    // hours" the instant it is dispatched. A `pending` row makes its chat BUSY
    // (lib/outboxQueue.isChatBusy), so this stamp is what lets the reconciler tell
    // a live dispatch from a lock nobody will ever release. Optional: rows written
    // before this field exists fall back to a deliberately huge age threshold.
    pendingSince: v.optional(v.number()),
    // A hidden utility job's dispatch (summary, documentary fetch, curation,
    // conversion) HELD because creating its gateway session now would break an
    // approval a person is deciding (lib/utilityHold.ts): when the hold began. Bounds
    // the hold; `pendingSince` is re-stamped at every re-check so the reconciler does
    // not read a deliberate wait as a stalled dispatch.
    utilityHoldSince: v.optional(v.number()),
    // A hidden utility job's IMMUTABLE target, fixed when the job was enqueued, and the
    // `createdAt` of the job lock it was enqueued under. Every dispatch of the row (the
    // first send, a resumption after a hold, the last gate) checks the hidden chat still
    // routes to this target: the chat is shared by the user's jobs, and one re-bound for
    // a later job must never carry this job's prompt or file to another instance.
    utilityJob: v.optional(
      v.object({ instanceName: v.string(), agentId: v.string(), lockedAt: v.number() }),
    ),
    // The EPHEMERAL routing segment this dispatch used (beginTurnRouting's returned
    // `segment`), remembered ONLY so a dispatch whose ack was lost can still be
    // CONFIRMED later: the normal path calls `confirmTurnRouting` right after the
    // gateway ack, and skipping it leaves the chat's routing tuple at the previous
    // agent — a later return to that agent then reads as same-agent and reuses its
    // session with no rehydration. Written next to `perTurnRouting`; unconfirmed by
    // itself (the chat's own tuple stays the only decision state).
    dispatchSegment: v.optional(v.string()),
    // The instance the LAST GATE let this row's send leave for (bridge.lastGateBeforeSend).
    // The ingest barrier's proof that a turn here was SENT to an instance
    // (lib/ingestAuthz.chatAllowsInstance) — together with the status, `pending` (in
    // flight) or `sent`: a row that only NAMES an instance (queued behind the reply
    // before it, promoted but not past the gate, refused) proves nothing was sent there.
    sentToInstance: v.optional(v.string()),
    status: v.union(
      // QUEUED (mid-turn send, Phase 1): inserted while the chat already has an
      // in-flight turn, held here until that turn ends. The drainer (lib/
      // outboxQueue.drainNextQueued) flips the oldest queued row of a chat to
      // `pending` + schedules dispatch once the chat is idle again — so only ONE
      // turn is ever in flight per chat (the bridge is one-turn-per-session).
      v.literal("queued"),
      v.literal("pending"),
      v.literal("sent"),
      v.literal("failed"),
    ),
  })
    .index("by_status", ["status"])
    // (status, pendingSince): the reconciler's candidate order. It MUST be the
    // dispatch START, not `_creationTime`: a row created long ago and promoted from
    // `queued` a second ago would otherwise hold a scan slot ahead of a genuinely
    // stalled row created later — starving it out of a bounded scan for as long as
    // that crowd lasts, which silently breaks the "no chat stays locked" guarantee.
    .index("by_status_pending_since", ["status", "pendingSince"])
    // (chatId, status): the busy-check reads (chat, "pending") and the FIFO drain
    // reads (chat, "queued") ordered by _creationTime — both are point ranges, no
    // scan. The single-in-flight-turn serialization is built on this index.
    .index("by_chat_status", ["chatId", "status"])
    // Idempotency key scoped per user. (userId, clientMessageId) is effectively
    // unique because clientMessageId is a client-generated UUID; scoping by
    // userId keeps one user's id space from colliding with another's.
    .index("by_client_message", ["userId", "clientMessageId"])
    // Transcript row -> send: "which outbox row sent the user row `<sendId>:user`?"
    // (convex/transcriptProjection.ts). One point read per transcript user row.
    .index("by_send_id", ["sendId"])
    // Sidebar busy signal (chatReads.myBusyChats): the caller's (user, "pending")
    // and (user, "queued") slices — the dispatch→ack window and the parked
    // follow-ups, both transient and tiny. Bounded per-user range, never a scan.
    .index("by_user_status", ["userId", "status"])
    // Reverse lookup message -> outbox row, used by forensic feedback to capture
    // the dispatched payload best-effort (the row is transient, may be gone).
    .index("by_message", ["messageId"])
    // The ingest barrier's proof that a turn was SENT to an instance
    // (lib/ingestAuthz.chatAllowsInstance): a chained reply's agent may live on an
    // instance no user message is stamped with — the user message names only the
    // first agent — so its row is the witness. BY STATUS: only a row the gateway
    // ACCEPTED (`sent`) proves the turn went there; a queued or refused one does not.
    .index("by_chat_routed_instance_status", ["chatId", "routedAgent.instanceName", "status"])
    // …and a row whose send LEFT for an instance (the last gate's stamp), in flight
    // or sent — point lookups by status, never a scan of the chat's rows.
    .index("by_chat_sent_instance_status", ["chatId", "sentToInstance", "status"])
    // A chat's sends in DISPATCH order (`dispatchedAt` is set only by lastGateBeforeSend):
    // the projection report's dispatched-send scan, bounded by the window's boundary.
    .index("by_chat_dispatched", ["chatId", "dispatchedAt"]),

  // L2 "Joindre les documents": per (source assistant message, document reference)
  // attachment lifecycle. The user asks a DOCUMENTARY agent to fetch the real file
  // behind a LightRAG/pgvector reference; the returned file (via the outbound-media
  // contract) is correlated back here BY FILENAME and surfaced in the source's
  // "Source d'origine" slot. NEW table → required fields are fine.
  documentAttachments: defineTable({
    userId: v.id("users"),
    // The CONVERSATIONAL assistant message whose Sources triggered the fetch.
    sourceMessageId: v.id("messages"),
    // The SELECTED source card's unique identity (SourceEntry.key). The fetch is
    // scoped to the exact cards the user checked, so an unchecked duplicate (same
    // file_name, different card) or a sibling chunk of the same file NEVER lights
    // up — only the checked card does. OPTIONAL for additive migration (pre-entryKey
    // rows are skipped on read); every NEW row always sets it.
    entryKey: v.optional(v.string()),
    // The document reference (file_name) requested — the AGENT fetch + media
    // correlation key (the returned file is matched back to rows by basename).
    reference: v.string(),
    status: v.union(
      v.literal("pending"), // dispatched, awaiting the documentary turn
      v.literal("ready"), // file resolved + stored (storageId set)
      v.literal("not_found"), // the documentary turn returned no matching file
      v.literal("failed"), // the fetch errored
    ),
    storageId: v.optional(v.id("_storage")), // the downloadable blob (when ready)
    filename: v.optional(v.string()),
    mimeType: v.optional(v.string()),
    createdAt: v.number(),
    updatedAt: v.number(),
  })
    // Panel read: all attachments for a source message.
    .index("by_source_message", ["sourceMessageId"])
    // Correlation: a source's still-pending references, matched by filename.
    .index("by_source_status", ["sourceMessageId", "status"])
    // Upsert: find the row for a specific selected card.
    .index("by_source_entry", ["sourceMessageId", "entryKey"])
    // Reference check before bytes are discarded: an attachment can point at
    // storage with no `files` row beside it, so checking only that table would
    // delete bytes a row still names.
    .index("by_storage", ["storageId"]),

  // Document RENDITIONS (Release B of the right-column viewer): the cached PDF the
  // instance-designated converter agent produced from an Office file (pptx/docx/
  // xlsx), so the viewer renders it with the same pdf.js path as a native PDF.
  // ONE row per SOURCE storage blob (the cache key): a source storageId is unique
  // per upload, so this never accidentally shares a rendition across users. The
  // rendition is the SAME content as the source file, so its entitlement FOLLOWS
  // the source — reads re-check the caller owns the source's chat (IDOR guard).
  fileRenditions: defineTable({
    // The cache key: the Convex storage id of the Office file being rendered.
    sourceStorageId: v.id("_storage"),
    // Entitlement anchor: the chat the source file appears in (+ its owner). A
    // rendition read re-verifies the caller owns THIS chat before serving the PDF.
    chatId: v.id("chats"),
    userId: v.id("users"),
    sourceFilename: v.string(),
    sourceMimeType: v.string(),
    status: v.union(
      v.literal("pending"), // conversion dispatched, awaiting the converter turn
      v.literal("ready"), // PDF delivered + stored (pdfStorageId set)
      v.literal("failed"), // no PDF delivered / turn errored / oversized source
    ),
    pdfStorageId: v.optional(v.id("_storage")), // the rendered PDF (when ready)
    // Non-secret failure reason code (attachment_too_large | no_pdf_delivered |
    // dispatch_failed | timeout) — the viewer maps it to an honest message.
    failureReason: v.optional(v.string()),
    // The instance + agent that ran the conversion (the file's own instance — the
    // content never crosses instances, mirroring curator).
    converterInstance: v.string(),
    converterAgentId: v.string(),
    createdAt: v.number(),
    updatedAt: v.number(),
  })
    // Read/idempotency: THE row for a source blob (the cache key).
    .index("by_source", ["sourceStorageId"])
    // Watchdog: stale `pending` rows to time out (mirrors the documentary sweep).
    .index("by_status", ["status"])
    // Queue drain: the user's next PENDING rendition to dispatch once the (serial)
    // converter chat is idle — so opening several Office files converts them
    // one-by-one instead of leaving all-but-one to time out.
    .index("by_user_status", ["userId", "status"])
    // "Is this blob still referenced?" (lib/blobs.blobReference): a rendered PDF
    // is held by its rendition row.
    .index("by_pdf_storage", ["pdfStorageId"]),

  // On-demand FORENSIC feedback (OpenRouter-style "Report Feedback"). When a user
  // flags a message (category + comment), we FREEZE a full forensic snapshot at
  // that instant — so a later UI-7 delete/regenerate cannot erase the disputed
  // evidence, and an admin can analyze "did the system alter words?" with the
  // complete context. NEW table -> required fields are fine.
  //
  // Trust model (see convex/feedback.ts):
  //   - Everything under `snapshot` EXCEPT `displayedText`/`clientInfo` is
  //     SERVER-READ from the DB inside the mutation — never accepted from the
  //     client (else the forensic proof would be forgeable).
  //   - `displayedText` is the ONLY client-declared content: it is what the
  //     BROWSER actually rendered (the byte-exact `.oc-msg__source-pre`
  //     textContent / `rawText`), captured solely so the server can compare it to
  //     the stored text (`displayedMatchesStored`) and prove browser fidelity.
  //   - `realUserId`/`impersonated` give accountability when an admin reports
  //     while impersonating. Reading feedback content back is an admin path that
  //     must be audited + gated by `traces.read.content` (increment B).
  feedback: defineTable({
    userId: v.id("users"), // effective reporter
    realUserId: v.id("users"), // who really clicked (impersonation-aware)
    impersonated: v.boolean(),
    chatId: v.id("chats"),
    messageId: v.id("messages"),
    at: v.number(),
    category: v.string(), // incoherence|incorrect|altered_words|formatting|latency|api_error|other
    comment: v.optional(v.string()),
    snapshot: v.object({
      // --- Frozen routing identity (SERVER-READ at submit time): the report is
      // forensic evidence that survives chat rerouting/deletion, so WHERE the
      // reported turn ran is captured here, never read live (codex P2). The
      // routed per-turn identity wins over the chat primary when present.
      instanceName: v.optional(v.string()),
      agentId: v.optional(v.string()),
      // --- The reported message (SERVER-READ, authoritative) ---
      messageRole: v.string(),
      messageText: v.string(),
      messageStatus: v.optional(v.string()),
      messageError: v.optional(v.string()),
      // The FINEST curated cause, captured alongside the headline `messageError`.
      // failDispatch deliberately stores two different things — `error` is the
      // localizable HEADLINE the user reads ("send_failed"), `errorCode` the root
      // cause the diagnostic flows key on ("GATEWAY_TIMEOUT") — and this snapshot
      // used to freeze only the headline. A report whose whole purpose is to be
      // diagnosable therefore answered "the send failed" and never "why", and once
      // the message is deleted (which this snapshot exists to survive) the cause
      // was gone for good. Prod prod-ms7afzxy… on 2026-08-27: snapshot said
      // `send_failed`, the surviving row said `GATEWAY_TIMEOUT`.
      messageErrorCode: v.optional(v.string()),
      messageUpdatedAt: v.optional(v.number()),
      runId: v.optional(v.string()),
      // PROJECTION `on` (phase 5): a report on a delegation's display group freezes every
      // member — their message ids and runs (ids only). Absent for a bubble shown alone.
      groupMessageIds: v.optional(v.array(v.id("messages"))),
      groupRunIds: v.optional(v.array(v.string())),
      // …and whether that snapshot had to be cut to fit one document (codex pass 3 #2).
      groupTruncated: v.optional(v.boolean()),
      isRegeneration: v.optional(v.boolean()), // derived from a regen-* outbox key
      partsJson: v.optional(v.string()), // serialized messageParts (tools/reasoning/media)
      partsCount: v.optional(v.number()),
      // --- Generating context (SERVER-READ) ---
      promptMessageId: v.optional(v.id("messages")),
      promptText: v.optional(v.string()), // immediately preceding user turn
      contextJson: v.optional(v.string()), // bounded [{role,text}] window, oldest->newest
      contextCount: v.optional(v.number()),
      contextWindowLimit: v.optional(v.number()), // the bound applied (no silent truncation)
      contextTruncated: v.optional(v.boolean()),
      // --- Session config that produced it (SERVER-READ) ---
      sessionSettings: v.optional(
        v.object({
          thinkingLevel: v.optional(v.string()),
          model: v.optional(v.string()),
        }),
      ),
      sessionMetaJson: v.optional(v.string()), // full sessionMeta at report time
      openclawModel: v.optional(v.string()),
      openclawProvider: v.optional(v.string()),
      openclawRuntime: v.optional(v.string()),
      openclawVersion: v.optional(v.string()), // bridge-side; may be absent in Convex
      // --- What was dispatched (SERVER-READ, best-effort; outbox is transient) ---
      outboxText: v.optional(v.string()),
      outboxStatus: v.optional(v.string()),
      outboxClientMessageId: v.optional(v.string()),
      outboxAttachmentsCount: v.optional(v.number()),
      outboxAvailable: v.optional(v.boolean()),
      // --- L2 "Joindre les documents" state for THIS reply (SERVER-READ). The
      // user's own forensic report, so entryKey/reference/status are included (like
      // partsJson's provenance file_names already are) — but NEVER storageId/url
      // (signed URLs leak + rot). `docFetchPendingAgeSeconds` flags a fetch still
      // stuck in flight at report time (the likely reason the user is reporting). ---
      docAttachmentsJson: v.optional(v.string()),
      docAttachmentsCount: v.optional(v.number()),
      docFetchPendingAgeSeconds: v.optional(v.number()),
      // --- Integrity (optional; snapshot itself is already the frozen proof) ---
      contentHash: v.optional(v.string()),
      // --- CLIENT DECLARATIONS (browser-fidelity comparison ONLY, not trusted) ---
      displayedText: v.optional(v.string()),
      displayedMatchesStored: v.optional(v.boolean()), // server: displayedText === messageText
      clientInfo: v.optional(
        v.object({
          userAgent: v.optional(v.string()),
          language: v.optional(v.string()),
          timezone: v.optional(v.string()),
          appVersion: v.optional(v.string()),
          theme: v.optional(v.string()),
          sourceWasOpen: v.optional(v.boolean()),
          // Browser plugins (navigator.plugins). NOTE: privacy-neutered in modern
          // Chrome (a fixed PDF-viewer list, NOT the real set) and never includes
          // extensions — kept best-effort for completeness, low signal.
          plugins: v.optional(v.array(v.string())),
          // Text-mutating extensions DETECTED via their injected DOM footprint
          // (extensions are not API-enumerable). THIS is the useful signal: it
          // names client-side tools (Grammarly/LanguageTool/…) that could alter
          // typed/displayed text.
          extensionsDetected: v.optional(v.array(v.string())),
        }),
      ),
    }),
    // Increment C — admin↔user exchange about this report. Append-list (a thread,
    // not a single field) so an admin can post follow-ups over time without a
    // migration. `authorRole` distinguishes admin responses from (future) user
    // replies; the user sees this thread in their notification zone.
    thread: v.optional(
      v.array(
        v.object({
          // OPTIONAL since the "agent" author: a service account (the gateway's
          // meta/critic agent replying via the key-authed API) has no users row.
          authorUserId: v.optional(v.id("users")),
          authorRole: v.union(
            v.literal("admin"),
            v.literal("user"),
            // A service-account reply (key-authed API, permission
            // feedback.respond) — e.g. the meta/critic gateway agent.
            v.literal("agent"),
          ),
          // Display label for authorRole "agent" (the service account's name).
          authorLabel: v.optional(v.string()),
          text: v.string(),
          at: v.number(),
        }),
      ),
    ),
    // When the OWNER last read their thread (drives the unread badge). Unread =
    // latest admin message `at` > userReadAt. NOT written under impersonation.
    userReadAt: v.optional(v.number()),
    // The OWNER withdrew/closed their own report (with an optional reason). Once
    // set, the report disappears from the user's "Mes signalements" + bell, and a
    // later admin reply does NOT resurface it (a deliberate withdrawal sticks).
    // The row is KEPT (not deleted) so the admin still sees it + the reason. NOT
    // written under impersonation.
    userClosedAt: v.optional(v.number()),
    // Support-side resolution (admin UI or the key-authed API — e.g. the
    // meta/critic agent closing a handled report). The row is KEPT; the owner
    // still sees their report + thread, with a "resolved" state. Distinct from
    // userClosedAt (the OWNER's withdrawal).
    resolvedAt: v.optional(v.number()),
    // Who resolved it: a service-account/admin display label (never a secret).
    resolvedBy: v.optional(v.string()),
    userCloseReason: v.optional(v.string()),
  })
    .index("by_chat", ["chatId"])
    .index("by_message", ["messageId"])
    .index("by_time", ["at"])
    .index("by_real", ["realUserId"])
    // The user's own reports, newest-first, for the notification zone.
    .index("by_user", ["userId"]),

  // USER-created report on a SUB-AGENT FAILURE (the plane-1, CONTENT-BEARING,
  // owner-scoped record). Mirrors the `feedback` forensic-snapshot architecture:
  // when a user flags a failed sub-agent card, `createSubAgentReport` FREEZES the
  // failing child + its failed siblings + the spawning turn, owner-scoped, so a
  // later `reapStaleSubAgents` (which OVERWRITES errorMessage) / re-spawn cannot
  // erase the real failure. The admin analyzes it via an AUDITED content read
  // (subAgentReports.readReport), the user sees their own reports + the thread.
  //
  // TWO-PLANE BOUNDARY: this table holds the raw `errorMessage`/`resultText`/
  // `taskName` (content). The CONTENT-FREE plane-2 anomaly (source:"user",
  // kind:"subagent.failure") carries only the structure + `reportId`/correlationId
  // pointer (lib/subAgentFailure.toSubAgentFailureStructure). No httpAction /
  // key-authed / MCP route reads THIS table — the reportId is an opaque pointer.
  subAgentReports: defineTable({
    userId: v.id("users"), // effective reporter
    realUserId: v.id("users"), // who really clicked (impersonation-aware)
    impersonated: v.boolean(),
    chatId: v.id("chats"),
    // The flagged sub-agent row. The `by_subagent` index backs the "already
    // reported" UI affordance (myReportedSubAgentIds).
    subAgentId: v.id("subAgents"),
    at: v.number(),
    category: v.optional(v.string()), // optional reporter-picked reason (free list)
    comment: v.optional(v.string()),
    // The emitted plane-2 anomaly (source:"user") — kept so the admin/AnomaliesTab
    // can drill from the content-free anomaly INTO this plane-1 record. The
    // anomaly itself never carries content (see lib/subAgentFailure).
    anomalyId: v.optional(v.id("anomalies")),
    // The parent turn's correlationId (`chatId:runId` when resolvable, else
    // chatId) — the deterministic key into Opik/Langfuse (get_trace_enrichment).
    // Non-PHI (an id), duplicated onto the anomaly's correlationId field.
    correlationId: v.optional(v.string()),
    // --- The FROZEN forensic snapshot (SERVER-READ, owner-scoped CONTENT) -------
    snapshot: v.object({
      flaggedChildSessionKey: v.string(),
      totalCount: v.number(), // children captured in this report's scope
      failedCount: v.number(),
      // The captured children (flagged child + failed siblings), bounded. These
      // carry CONTENT (errorMessage/resultText/taskName) and live ONLY here.
      children: v.array(
        v.object({
          childSessionKey: v.string(),
          taskName: v.optional(v.string()),
          status: v.string(),
          errorMessage: v.optional(v.string()),
          resultText: v.optional(v.string()),
          phase: v.optional(v.string()),
          createdAt: v.number(),
          updatedAt: v.number(),
        }),
      ),
      childrenTruncated: v.optional(v.boolean()), // bound applied (no silent drop)
      // ANY frozen text field (per-child errorMessage/resultText/taskName/phase,
      // parentText, or an oversized sessionMeta) was clipped to keep the document
      // under Convex's ~1MB limit. The audited admin read surfaces this so the
      // operator knows the stored text is an excerpt.
      textTruncated: v.optional(v.boolean()),
      // --- The spawning turn (SERVER-READ, best-effort; parentMessageId is often
      // absent on a subAgents row) ---
      parentMessageId: v.optional(v.id("messages")),
      parentMessageRole: v.optional(v.string()),
      parentText: v.optional(v.string()), // the spawning turn text (content)
      parentRunId: v.optional(v.string()),
      parentStatus: v.optional(v.string()),
      parentErrorCode: v.optional(v.string()), // stable code (non-PHI)
      // --- Session config that produced it (SERVER-READ) ---
      openclawModel: v.optional(v.string()),
      openclawProvider: v.optional(v.string()),
      openclawRuntime: v.optional(v.string()),
      sessionMetaJson: v.optional(v.string()),
    }),
    // Admin↔user exchange about this report (append-list, like feedback.thread).
    // Admin replies are admin-visible notes today; the owner-facing read surface
    // + its notification are a coherent follow-up (see respondToReport).
    thread: v.optional(
      v.array(
        v.object({
          authorUserId: v.id("users"),
          authorRole: v.union(v.literal("admin"), v.literal("user")),
          text: v.string(),
          at: v.number(),
        }),
      ),
    ),
  })
    .index("by_chat", ["chatId"])
    .index("by_subagent", ["subAgentId"]) // "already reported" affordance
    .index("by_time", ["at"]) // admin list, newest-first
    .index("by_real", ["realUserId"])
    .index("by_user", ["userId"]), // the owner's own reports

  // Generic per-user notification feed (the bell). The SINGLE source of truth for
  // the unread badge. Producers: anomaly open/resolved (→ every admin), feedback
  // reply (→ the report's owner). NON-PHI only — title/body are labels (e.g.
  // "Réponse à votre signalement"), NEVER message/feedback text; `href` deep-links
  // to where the detail lives. `readAt` null = unread. Rows are user-clearable.
  notifications: defineTable({
    userId: v.id("users"), // recipient (real identity)
    kind: v.union(
      v.literal("anomaly_open"),
      v.literal("anomaly_resolved"),
      v.literal("feedback_reply"),
      // Support-side resolution of the user's report (distinct rendering).
      v.literal("feedback_resolved"),
      // A user SUBMITTED a report (admin-facing fan-out) — the reactive half
      // of "un utilisateur rencontre un probleme": every admin's bell badges
      // the moment the report lands. Non-PHI: reference + category only.
      v.literal("feedback_new"),
      // Agent-file curation proposal ready / failed (admin-facing).
      v.literal("curation"),
      // Signed, informational announcement received from a configured service.
      v.literal("operator_announcement"),
      // Somebody named you in a conversation you take part in.
      v.literal("mention"),
      // An agent is waiting on you: a question, an approval or a credential.
      v.literal("agent_request"),
      // Somebody added you to a conversation.
      v.literal("chat_added"),
      // A group manager asked for a person to join their group (admin-facing),
      // or an admin decided such a request (requester-facing).
      v.literal("group_invite"),
    ),
    // LEGACY-RENDER fallback: pre-rendered labels, kept so old rows (and any
    // producer without a key) still display. New producers ALSO store a
    // messageKey + params and the client renders those through Paraglide in the
    // READER's language — a notification is never frozen in the language the
    // recipient had when it was written.
    title: v.string(),
    body: v.string(),
    // i18n message key (e.g. "notif_feedback_reply") + its fill-in parameters.
    // The client maps known keys to localized text; unknown/absent -> title/body.
    messageKey: v.optional(v.string()),
    params: v.optional(v.record(v.string(), v.string())),
    href: v.optional(v.string()), // in-app deep link (e.g. "/settings/anomalies")
    // De-dupe / correlation key so a producer never double-notifies for the same
    // event (e.g. one anomaly_open per (user, anomalyId)).
    dedupeKey: v.optional(v.string()),
    // The CONVERSATION an entry is about (chat_added, mention, agent_request), so
    // revoking someone from it revokes everything it rang them for — whatever the
    // event. Absent on every other kind, and on entries written before it existed.
    chatId: v.optional(v.id("chats")),
    createdAt: v.number(),
    // Signed announcements disappear at their verified envelope expiry.
    expiresAt: v.optional(v.number()),
    readAt: v.optional(v.number()), // unset = unread
  })
    .index("by_user", ["userId"]) // feed (most-recent page)
    .index("by_user_dedupe", ["userId", "dedupeKey"]) // idempotent producers
    // Every entry ONE event rang, whoever holds it now — an agent request rings the
    // owner and the participants who may answer, and must be cleared for all of
    // them even after one has left the room (agentRequests.requestNotifications).
    .index("by_dedupe", ["dedupeKey"])
    // One person's entries about one conversation (notifications.withdrawChatNotifications).
    .index("by_user_chat", ["userId", "chatId"])
    // …and ONE kind of it (a demotion to viewer withdraws only agent_request
    // entries): a range, never a filter over every entry of that conversation.
    .index("by_user_chat_kind", ["userId", "chatId", "kind"])
    // Every entry about one conversation, whoever holds it: withdrawn when it goes
    // to the trash and when it is purged (convex/trash.ts, chats.sweepChatDependents).
    .index("by_chat", ["chatId"])
    // Unread badge: scan ONLY the unread set (readAt === undefined), never the
    // whole per-user history. A missing optional `readAt` is indexed as
    // `undefined`, so `.eq("readAt", undefined)` ranges exactly the unread rows.
    .index("by_user_unread", ["userId", "readAt"]),

  // Durable receipt comes BEFORE acknowledgement. The remote mailbox is
  // at-least-once: a successful retry finds this row by deliveryId and never
  // creates a second notification. User-clearing the bell does not erase the
  // acknowledgement proof.
  signedAnnouncementReceipts: defineTable({
    deliveryId: v.string(),
    messageId: v.string(),
    notificationKey: v.union(
      v.literal("notif_operator_maintenance_scheduled"),
      v.literal("notif_operator_maintenance_completed"),
      v.literal("notif_operator_incident_update"),
      v.literal("notif_operator_subscription_notice"),
    ),
    params: v.record(v.string(), v.string()),
    issuedAt: v.number(),
    expiresAt: v.number(),
    receivedAt: v.number(),
    acknowledgedAt: v.optional(v.number()),
  })
    .index("by_delivery_id", ["deliveryId"])
    .index("by_acknowledged_at", ["acknowledgedAt"]),

  // ===========================================================================
  // Observability & RBAC spine (increment 1). All NEW tables -> required fields
  // are fine (no pre-existing rows to reject on schema push). See
  // docs/OBSERVABILITY_PLATFORM_PLAN.md "Schema additions".
  // ===========================================================================

  // RBAC roles. Built-in roles (pending|user|admin|observer|agent) are seeded
  // from lib/rbac.BUILTIN_ROLES; custom roles are added via the admin matrix.
  // `permissions` is a bounded list of permission-key strings; the wildcard
  // "*" (admin) means "all permissions" and is expanded by roleHasPermission.
  // This is the role->permission source of truth; lib/access keeps owning the
  // profiles.role validator (pending|user|admin) for THIS increment.
  roles: defineTable({
    key: v.string(), // stable identifier, e.g. "admin", "observer"
    name: v.string(), // human label
    description: v.optional(v.string()),
    builtin: v.boolean(), // seeded by seedBuiltinRoles (not user-deletable)
    permissions: v.array(v.string()), // permission keys, or ["*"] for all
  }).index("by_key", ["key"]),

  // A non-human principal (an OpenClaw agent / external service) that holds one
  // or more API keys. Its `roleKey` resolves to a role -> permission set at
  // auth time. NO secrets here (keys live hashed in `apiKeys`). Created/managed
  // by admin-only Convex functions (D4: never via the /api/v1 HTTP surface).
  serviceAccounts: defineTable({
    name: v.string(),
    roleKey: v.string(), // -> roles.key (e.g. "observer", "agent")
    disabled: v.boolean(),
    description: v.optional(v.string()),
    // The admin who created it. ABSENT for an account Atrium reconciled from the
    // declared-keys environment value: an automated install runs before any human
    // has ever signed in, so there is no author to record. Required-and-faked
    // would have been worse — the first admin would appear to have authorised
    // something they never saw.
    createdByUserId: v.optional(v.id("users")),
    // Set when this account exists BECAUSE of a declaration, and names what
    // declares it. Ownership must never be inferred from the account NAME: an
    // account an admin created by hand, happening to match the naming convention,
    // would otherwise be adopted — re-roled, its keys disabled, or revoked when a
    // label it never belonged to left the declaration.
    managedBy: v.optional(v.string()),
  }).index("by_name", ["name"])
    // Bounded revocation sweep. `disabled` is IN THE INDEX on purpose, and that is
    // what makes the sweep converge: `false` sorts before `true`, so every pass
    // reads the still-ACTIVE accounts first and therefore sees rows the previous
    // pass has not already handled. Indexing `managedBy` alone would have each
    // bounded read return the same first page for ever — disabling a row does not
    // remove it from that range — and the sweep would spin without reaching the
    // rest. The explicit `.eq("disabled", false)` below is belt-and-braces on top
    // of that ordering, not the mechanism.
    .index("by_managed_disabled", ["managedBy", "disabled"]),

  // API keys for service accounts. SECRET-SAFE: only the SHA-256 hash of the
  // plaintext key is stored (`hashedKey`); the plaintext (`oc_live_<base62>`)
  // is shown exactly ONCE at mint time and never persisted. `prefix`/`lastFour`
  // are non-secret display affordances for the keys list. Verification hashes
  // the presented Bearer token and looks it up via `by_hash`.
  apiKeys: defineTable({
    serviceAccountId: v.id("serviceAccounts"),
    hashedKey: v.string(), // SHA-256 hex of the plaintext (the only stored form)
    prefix: v.string(), // non-secret leading segment, e.g. "oc_live_AB12"
    lastFour: v.string(), // non-secret trailing 4 chars for disambiguation
    disabled: v.boolean(), // revoked keys are disabled, not deleted (audit)
    createdAt: v.number(),
    lastUsedAt: v.optional(v.number()),
    expiresAt: v.optional(v.number()),
  })
    .index("by_hash", ["hashedKey"]) // O(1) verification lookup
    .index("by_account", ["serviceAccountId"])
    // ACTIVE keys of one account. Reading a bounded page of `by_account` returned
    // the OLDEST rows, so past ~50 rotations the current key fell out of the window
    // and the next rotation stopped disabling it — several keys left marked active.
    // What the reconciliation needs is the active ones, and there are never many.
    .index("by_account_disabled", ["serviceAccountId", "disabled"]), // list/revoke a SA's keys

  // Bounded recent trace window (D1). Convex is NOT the log store: a daily cron
  // (observability.purgeOldTraces) deletes rows older than TRACE_RETENTION_DAYS.
  // D2 PHI: metadata only by default (route/method/status/latency/principal) —
  // never raw message text. `redacted` records whether content was stripped.
  // `meta` is a JSON string blob for forward-compatible, non-PHI extras.
  traceEvents: defineTable({
    at: v.number(),
    kind: v.string(), // e.g. "api.call"
    direction: v.optional(
      v.union(
        v.literal("inbound"),
        v.literal("outbound"),
        v.literal("internal"),
      ),
    ),
    principalType: v.union(
      v.literal("user"),
      v.literal("service"),
      v.literal("system"),
    ),
    principalId: v.optional(v.string()),
    roleKey: v.optional(v.string()),
    route: v.optional(v.string()),
    method: v.optional(v.string()),
    status: v.optional(v.number()),
    latencyMs: v.optional(v.number()),
    chatId: v.optional(v.string()),
    runId: v.optional(v.string()),
    correlationId: v.optional(v.string()),
    redacted: v.boolean(),
    meta: v.optional(v.string()), // JSON-encoded non-PHI extras
  })
    .index("by_at", ["at"]) // retention scan + recent-events listing
    // A RARE kind must stay findable. Filtering `kind` in memory over a bounded
    // recent-rows scan makes an uncommon event type read as SILENTLY EMPTY once
    // busier kinds fill the window — the same diagnostic trap the `by_at` range
    // already fixed for old time windows. Live 2026-08-04: the dispatch failure
    // behind a lost user message was returned by `correlationId` and NOT by
    // `kind`, so the recurring pattern could not be listed at all.
    .index("by_kind_at", ["kind", "at"])
    .index("by_correlation", ["correlationId"]) // follow a span chain
    .index("by_principal", ["principalType", "principalId"]),

  // Per-key API rate-limit counters (SOC2 CC6.6). One row per (principal, fixed
  // 1-min window); checkApiRateLimit upserts + counts. A purge cron drops old
  // windows so the table stays small. Anti-scraping control on the /api/v1
  // surface (a valid key enumerating chatIds is the threat — see docs/SOC2).
  apiRateLimits: defineTable({
    principalId: v.string(), // serviceAccount id (string)
    windowStart: v.number(), // epoch ms, floored to the window
    count: v.number(),
  })
    .index("by_principal_window", ["principalId", "windowStart"])
    .index("by_window", ["windowStart"]), // bounded purge of old windows

  // Durable ACCESS LOG (SOC2 CC6.1/CC7.2). A dedicated, long-retention copy of
  // every authenticated `/api/v1` access — WHO (service-account principal+role)
  // touched WHICH route/chat, WHEN, with what status. Dual-written from the
  // `api.call` trace (recordEvent) so the trace viewer is unchanged, but kept for
  // the full audit period (ACCESS_LOG_RETENTION_DAYS, default 90 — vs the 14-day
  // traceEvents purge). METADATA ONLY (no content; mirrors a redacted trace).
  // APPEND-ONLY: inserted by recordEvent, removed ONLY by the retention purge —
  // never patched (see compliance/API_CONTROLS.md §7).
  accessLog: defineTable({
    at: v.number(),
    principalId: v.optional(v.string()), // serviceAccount id (string)
    roleKey: v.optional(v.string()),
    route: v.optional(v.string()),
    method: v.optional(v.string()),
    status: v.optional(v.number()),
    chatId: v.optional(v.string()), // present on chat-state reads
    // The MESSAGE an operation targeted, when it targets one. Opaque id, never
    // content — added for the lost-delivery repair, whose whole audit promise is
    // "who repaired WHICH message" and which was previously answered only by a
    // traceEvents row purged after 14 days, well inside the audit period.
    messageId: v.optional(v.string()),
    latencyMs: v.optional(v.number()),
  })
    .index("by_at", ["at"]) // retention purge + recent listing
    .index("by_principal_at", ["principalId", "at"]), // per-key access review

  // Small, aggregated, long-lived KPI rollups (D1). STUB for increment 1 — the
  // cron aggregation bodies land in increment 4. Defined now so the schema/
  // index are stable for downstream agents.
  kpiRollups: defineTable({
    bucket: v.string(), // e.g. "2026-06-02T14" (hour granularity)
    metric: v.string(),
    value: v.number(),
    dims: v.optional(v.string()), // JSON-encoded dimension breakdown
  }).index("by_bucket_metric", ["bucket", "metric"]),

  // Detected / reported anomalies (increment 6). Two sources:
  //   - "detector": rows UPSERTED by the `anomalies.detectAnomalies` cron from
  //     the bounded recent `traceEvents` window (high API error ratio, repeated
  //     dispatch failures, assistant.stream error/aborted bursts, ingest
  //     auth-denied spikes). De-duped to ONE OPEN row per `kind` (the cron
  //     patches the existing open row instead of inserting a duplicate each run).
  //   - "agent": rows inserted via the key-authed `POST /api/v1/anomalies` route
  //     so an OpenClaw agent can report an anomaly OR a self-repair action taken.
  // D2 PHI: METADATA ONLY. `evidence` is a JSON string of NON-PHI signals
  // (counts/ratios/thresholds/window) — never message text, tokens, or paths.
  // The anomaly detector's APPLY generation (one row, key "detector"): the scan start time
  // of the newest plan applied. A plan scanned earlier that lands later (a cron overlapping
  // a manual run) is refused whole — it would auto-resolve an alert a newer scan opened, or
  // downgrade its severity. Read and written in the apply transaction (OCC serializes them).
  anomalyDetectorState: defineTable({
    key: v.string(),
    lastAppliedGeneration: v.number(),
    updatedAt: v.number(),
  }).index("by_key", ["key"]),

  anomalies: defineTable({
    at: v.number(), // first-seen (insert) / last-seen (patch) timestamp
    // AGGREGATE of the append-only `anomalyOccurrences` history: how many times
    // this open row has been observed, and when it was FIRST seen (its `at` is
    // the LAST). Without these the row said "it is happening" and never "it has
    // happened four times since Tuesday" — the difference between a blip and a
    // pattern, which is what an operator decides on.
    occurrenceCount: v.optional(v.number()),
    firstAt: v.optional(v.number()),
    // Timestamp of the NEWEST trace behind the latest observation. The detection
    // window is wider than the cron period, so the same failure is re-detected on
    // every tick: this is what tells a genuinely new observation from a re-read of
    // the same one, and keeps `occurrenceCount` honest.
    lastEventAt: v.optional(v.number()),
    // IDENTITY of that newest trace (its row id). Two failures can share a
    // millisecond — `writeTraceEvent` stamps `Date.now()` — so a timestamp alone
    // cannot tell a second real failure from a re-read of the first.
    lastEventKey: v.optional(v.string()),
    kind: v.string(), // stable detector key, e.g. "api.error_ratio"
    severity: v.union(
      v.literal("info"),
      v.literal("warn"),
      v.literal("critical"),
    ),
    status: v.union(
      v.literal("open"),
      v.literal("acknowledged"),
      v.literal("resolved"),
    ),
    message: v.string(), // human-readable, non-PHI summary
    // detector = the cron; agent = the key-authed POST /api/v1/anomalies; user =
    // a USER-flagged sub-agent failure (the content-free plane-2 of a plane-1
    // subAgentReports record — evidence carries the reportId pointer + structure
    // only, never the raw error text). All three remain non-PHI by construction.
    source: v.union(
      v.literal("detector"),
      v.literal("agent"),
      v.literal("user"),
    ),
    correlationId: v.optional(v.string()), // optional link to a span chain
    evidence: v.optional(v.string()), // JSON-encoded non-PHI signals
    // Agent-AUTHORED proposal documents attached by the reporting agent (the
    // meta/critic agent ships its full proposal markdown so admins read it in
    // Atrium instead of SSH-ing to the gateway host). METADATA ONLY here
    // (name + size): the text itself lives in `anomalyAttachments`, so the
    // bounded list scans (fetchAnomalies reads up to 500 FULL rows before
    // projecting) never carry proposal bodies — ~85 max-size inline rows would
    // have blown Convex's per-transaction read limit (codex P1).
    attachments: v.optional(
      v.array(v.object({ name: v.string(), chars: v.number() })),
    ),
    resolvedAt: v.optional(v.number()),
    resolvedBy: v.optional(v.string()), // principal/actor id (non-PHI), free-form
  })
    .index("by_status", ["status"]) // dedupe scan (open rows) + listing filter
    .index("by_at", ["at"]) // recent-first listing
    // (child content table below: anomalyAttachments, keyed by_anomaly)
    // (status, kind) — look up THE single open detector row of a kind directly
    // so de-dupe (upsertDetectorAnomaly) + auto-resolve are correct regardless
    // of how large the open set grows (no .take(500) truncation hazard).
    .index("by_status_kind", ["status", "kind"]),

  // APPEND-ONLY history of detector observations — one row per OCCURRENCE.
  //
  // WHY a second table: `anomalies` holds ONE open row per kind and its
  // `evidence` is patched on every refresh, so the second occurrence overwrote
  // the first and the table could not answer "how often did this happen?".
  // Prod proved the cost: over 14 days every detector row was auto-resolved
  // 5 minutes after opening, and the 2026-07-20 context-overflow incident
  // survived only because an AGENT re-reported it by hand — the machine channel
  // had erased its own signal. Occurrences are never patched and never deleted
  // by the detector, so the history is the record and the parent row is just the
  // current state.
  anomalyOccurrences: defineTable({
    /** The anomaly row this occurrence belongs to (the current aggregate). */
    anomalyId: v.id("anomalies"),
    /** Denormalized so a per-cause history reads without loading parents. */
    kind: v.string(),
    at: v.number(),
    severity: v.union(
      v.literal("info"),
      v.literal("warn"),
      v.literal("critical"),
    ),
    /** JSON-encoded non-PHI signals for THIS observation (counters, codes). */
    evidence: v.optional(v.string()),
    /** Optional link to the span chain that produced this observation. */
    correlationId: v.optional(v.string()),
  })
    .index("by_anomaly", ["anomalyId"])
    // (kind, at): "this cause, over time" — the question the old channel could
    // not answer. Ordered so the recent history of one cause is a bounded read.
    .index("by_kind_at", ["kind", "at"]),

  // The CONTENT of agent-attached proposal documents — one row per attachment,
  // keyed by anomaly. Kept OUT of `anomalies` on purpose: the anomaly list
  // scans (bounded 500-row reads) must never load proposal bodies; only the
  // on-demand `getAnomalyAttachments` query touches this table. Same non-PHI
  // contract as the parent's `attachments` metadata (agent-authored platform
  // content, never chat/user data). Anomalies are never deleted today; if a
  // retention/purge path is ever added, cascade these rows with the parent.
  anomalyAttachments: defineTable({
    anomalyId: v.id("anomalies"),
    name: v.string(),
    content: v.string(),
  }).index("by_anomaly", ["anomalyId"]),

  // Outbound trace-shipping cursors (increment 5). One row per vendor
  // ("langfuse"/"opik"): `lastAt` is the `traceEvents.at` watermark up to and
  // INCLUDING which that vendor has already received events. The periodic flush
  // (integrations.ship.flushToVendors) reads `traceEvents` with the COMPOSITE
  // watermark (at, _id), ships a bounded batch, then advances both ON SUCCESS
  // only. No secrets here — vendor credentials live in deployment env (D3); this
  // table holds only the watermark + secret-free failure bookkeeping.
  integrationCursors: defineTable({
    vendor: v.string(), // "langfuse" | "opik" | "otlp"
    lastAt: v.number(), // last shipped traceEvents.at (watermark)
    // M3: secondary tiebreaker so a same-millisecond batch boundary cannot drop
    // events. Paging is (at > lastAt) OR (at == lastAt AND _id > lastId).
    // OPTIONAL (additive on existing rows); absent => fall back to strict-gt.
    lastId: v.optional(v.string()), // last shipped traceEvents _id (as string)
    // L4: secret-free consecutive-failure bookkeeping for a wedged vendor. Reset
    // to 0 on a successful send; emits an anomaly once at the threshold. NEVER a
    // raw error message — only a reason CODE + optional vendor HTTP status.
    failureCount: v.optional(v.number()),
    lastError: v.optional(v.string()), // reason code (e.g. "send_failed") only
    lastErrorStatus: v.optional(v.number()), // vendor HTTP status when present
  }).index("by_vendor", ["vendor"]),

  // Admin-editable NON-SECRET integration configuration (singleton, key
  // "singleton"). SECRETS (API keys) NEVER live here — they stay in the
  // deployment env (D3); these are only the non-secret knobs an admin sets via
  // Settings › Intégrations. Resolution precedence in integrations/config.ts:
  // Convex value (here) -> env -> built-in default.
  integrationConfig: defineTable({
    key: v.string(), // "singleton"
    // Trace-shipping vendors (REAL consumer = integrations/ship flush).
    langfuse: v.optional(
      v.object({
        host: v.optional(v.string()), // overrides LANGFUSE_HOST
        enabled: v.optional(v.boolean()), // master pause switch (keys stay env)
      }),
    ),
    opik: v.optional(
      v.object({
        baseUrl: v.optional(v.string()), // overrides OPIK_BASE_URL
        workspace: v.optional(v.string()), // overrides OPIK_WORKSPACE
        enabled: v.optional(v.boolean()),
      }),
    ),
    // Generic OTLP / OpenTelemetry exporter (consumer = integrations/ship flush
    // via otlp.ts). UNLIKE langfuse/opik (creds in env), the operator configures
    // it ENTIRELY in the UI: `endpoint` = the full OTLP/HTTP traces URL
    // (non-secret); `headersSecret` = the auth headers as an ENCRYPTED envelope
    // (AES-256-GCM, AAD "integration:otlp:headers" — the ONLY encrypted secret in
    // this table, written via the setOtlpHeaders ACTION, NOT setIntegrationConfig);
    // `enabled` = master pause. `configured` = endpoint present (headers optional,
    // for an auth-less collector).
    otlp: v.optional(
      v.object({
        endpoint: v.optional(v.string()),
        enabled: v.optional(v.boolean()),
        headersSecret: v.optional(encryptedSecretValidator),
      }),
    ),
    // Voice tooling (consumer = the bridge worker — NOT built yet; stored here
    // ready for it). Minimal FLAT shape on purpose: there are no bridge fixtures
    // for these yet, so we do NOT mirror openclaw.json's deep providers/personas
    // tree (would be painful to migrate once the gateway protocol is pinned).
    tts: v.optional(
      v.object({
        auto: v.optional(v.string()), // off|always|inbound|tagged
        provider: v.optional(v.string()), // e.g. openai|elevenlabs|microsoft
        model: v.optional(v.string()),
        voice: v.optional(v.string()),
        persona: v.optional(v.string()),
      }),
    ),
    talk: v.optional(
      v.object({
        enabled: v.optional(v.boolean()),
        realtimeProvider: v.optional(v.string()), // openai|google
        realtimeModel: v.optional(v.string()), // e.g. gpt-realtime-2
        voice: v.optional(v.string()), // e.g. cedar|marin
        transport: v.optional(v.string()), // webrtc|provider-websocket|gateway-relay
        speechLocale: v.optional(v.string()), // BCP-47
        silenceTimeoutMs: v.optional(v.number()),
        interruptOnSpeech: v.optional(v.boolean()),
      }),
    ),
  }).index("by_key", ["key"]),

  // Bridge health snapshot (singleton, key "singleton"). Written by the periodic
  // poller (bridgeHealth.pollBridgeHealth) that GETs the bridge's /health. NON-
  // SECRET: reachability + per-target state + last error CODE + non-secret host.
  // This is the REAL-TIME "is the bridge OK right now" source the Settings health
  // badge and the chat availability gate read — distinct from `anomalies` (the
  // historical incident log built by the trace-scan cron).
  bridgeHealth: defineTable({
    key: v.string(), // "singleton"
    reachable: v.boolean(), // could Convex reach the bridge /health this poll?
    status: v.optional(v.string()), // bridge process status when reachable ("ok")
    startedAt: v.optional(v.number()), // bridge process start (for uptime)
    checkedAt: v.number(), // last poll time (staleness = now - checkedAt)
    lastError: v.optional(v.string()), // poll-level reason code when unreachable
    // Gateway WS frame limit (policy.maxPayload) reported by the bridge — the ONE
    // source for the inbound-attachment cap (composer + dispatch derive from it,
    // no hardcoded size). Optional: a pre-this-release bridge omits it.
    maxPayload: v.optional(v.union(v.number(), v.null())),
    targets: v.array(bridgeHealthTarget),
  }).index("by_key", ["key"]),

  // Bridge version & compatibility snapshot (singleton, key "singleton").
  // Written by the compat poller (compat.pollBridgeCompat) that GETs the
  // bridge's unauthenticated /capabilities. A SEPARATE table from
  // `bridgeHealth` on purpose: the health singleton is fully rewritten every
  // minute (explicit-set upsert clears stale fields), while compat is
  // slow-moving metadata polled at its own cadence and PRESERVED last-good
  // across failed polls (serve last-good, like agent discovery). NON-SECRET:
  // versions, provider names, capability booleans — never tokens/paths.
  bridgeCompat: defineTable({
    key: v.string(), // "singleton"
    reachable: v.boolean(), // could Convex reach the bridge /capabilities this poll?
    lastError: v.optional(v.string()), // poll-level reason code when unreachable
    bridgeVersion: v.union(v.string(), v.null()), // bridge package.json version
    // Build-time truths (image env): the CI-stamped version + exact git sha.
    // Optional (absent on pre-0.19.3 bridges). A buildVersion differing from
    // bridgeVersion = the container is not the build it claims (banner warning).
    buildVersion: v.optional(v.union(v.string(), v.null())),
    buildRevision: v.optional(v.union(v.string(), v.null())),
    // The bridge's env-level rehydration default (OPENCLAW_REHYDRATION kill-switch;
    // null = pre-feature bridge, assumed enabled). Aligns the summarize engine.
    rehydrationDefault: v.optional(v.union(v.boolean(), v.null())),
    // The bridge echoes turn session keys (deterministic summarize correlation);
    // null = pre-feature bridge (the engine refuses to dispatch against it).
    turnSessionEcho: v.optional(v.union(v.boolean(), v.null())),
    protocolVersion: v.union(v.number(), v.null()), // bridge contract version (2)
    // CompatManifest stored VERBATIM (forward-compatible), bounded at write time
    // by lib/compat.boundCompatManifest (plain JSON object, size-capped). null =
    // LEGACY bridge without the additive fields — the frontend's legacy policy.
    compat: v.any(),
    // Protocol-contract section (vendored schema version + coverage matrix +
    // runtime drift), bounded by lib/compat.boundProtocolInfo. null = pre-0.23.
    protocol: v.optional(v.any()),
    targets: v.array(bridgeCompatTarget), // one per instance (deduped)
    fetchedAt: v.number(), // last poll time (success OR failure)
  }).index("by_key", ["key"]),

  // Hybrid rehydration (docs/HYBRID_REHYDRATION.md): ONE rolling summary per
  // conversational chat, maintained asynchronously by convex/chatSummaries.ts and
  // consumed by internal.stream.rehydrationContext. The summary is USER CHAT CONTENT
  // (same sensitivity class as messages — it never leaves the chat's own agent);
  // observability traces about it stay content-free.
  chatSummaries: defineTable({
    chatId: v.id("chats"),
    // The rolling summary text (clamped to lib/rehydration.SUMMARY_MAX_CHARS).
    // Empty string = row reset (invalidated) — treated as "no summary".
    summary: v.string(),
    // Messages with effectiveOrder <= watermark are covered by the summary; the
    // rehydration verbatim tail starts strictly after it. 0 = nothing covered.
    watermarkOrderTime: v.number(),
    coveredCount: v.number(),
    updatedAt: v.number(),
    // Failure backoff for the summarize engine (dispatch/correlate failures).
    failureCount: v.number(),
    nextEligibleAt: v.number(),
    // Which agent produced the CURRENT summary (stamped at correlate; the panel's
    // "générée par" line). Optional — absent before the first success.
    lastAgentId: v.optional(v.string()),
    lastInstanceName: v.optional(v.string()),
    // Persisted paging cursor: every message with _creationTime <= this floor is
    // KNOWN fully covered/ignorable — chunk scans start here instead of re-reading
    // a dense covered region wider than one attempt's page budget (which would
    // stall the engine forever). Monotonic; reset with the watermark.
    scanFloorCreationTime: v.optional(v.number()),
  }).index("by_chat", ["chatId"]),
});
