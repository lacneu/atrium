// HTTP router. @convex-dev/auth requires its OAuth callback / sign-in routes to
// be registered here. This is standard boilerplate; project-specific logic is
// in messages.ts / send.ts / stream.ts / bridge.ts.
//
// REQUIRES A LIVE DEPLOYMENT to serve these routes.

import { httpRouter } from "convex/server";
import { ConvexError } from "convex/values";
import { parseReference } from "./feedback";
import { httpAction } from "./_generated/server";
import { internal } from "./_generated/api";
import { Id } from "./_generated/dataModel";
import { auth } from "./auth";
import { ingest } from "./bridge_ingest";
import {
  instanceCredentials,
  promoteDeviceToken,
} from "./bridge_credentials";
import { authenticateApiKey, principalHasPermission } from "./lib/apiAuth";
import { PERMISSIONS } from "./lib/rbac";
import { SYNC_STATUS_DETAIL } from "./instanceSync";
import { parseRange } from "./lib/timeRange";
import type { Filter } from "./lib/filters";
import { enrichTraceByCorrelation } from "./integrations/enrich";
import { langfuseConfig, opikConfig } from "./integrations/config";
import { assessChat } from "./lib/diagnose";
import { projectionForDiagnose } from "./lib/transcriptProjection";
import { listSchemas, getSchema } from "./lib/schemaRegistry";
import { DEPLOYED_VERSION } from "./version";
import type { WidgetViewAuthorization } from "./widgets";
import {
  WIDGET_VIEW_DOCUMENT_HEADERS,
  WIDGET_VIEW_RATE_PER_MINUTE,
  relayWidgetView,
} from "./lib/widgetView";

const http = httpRouter();

// ---------------------------------------------------------------------------
// /api/v1 filter parsing (shared by the GET list routes).
//
// The advanced predicate DSL is NOT exposed over HTTP — only the structured
// params + `q` + the relative-time range. A bad/unparseable `from`/`to` token is
// simply DROPPED (parseRange never throws), mirroring the L3 limit-clamp: the
// route degrades silently and still returns 200, never a 400/500 on input.
// ---------------------------------------------------------------------------

/** Trim a query param to a non-empty string, or undefined. */
function strParam(url: URL, name: string): string | undefined {
  const raw = url.searchParams.get(name);
  if (raw === null) return undefined;
  const t = raw.trim();
  return t === "" ? undefined : t;
}

/** Parse the shared `q` + `from`/`to` range into the base of a Filter. */
function baseFilter(url: URL, nowMs: number): Filter {
  const filter: Filter = {};
  const q = strParam(url, "q");
  if (q !== undefined) filter.q = q;
  const range = parseRange(
    { from: strParam(url, "from"), to: strParam(url, "to") },
    nowMs,
  );
  if (range.from !== undefined) filter.from = range.from;
  if (range.to !== undefined) filter.to = range.to;
  return filter;
}

/** Is the filter empty (no clauses set)? Then we pass `undefined` downstream. */
function emptyFilter(f: Filter): boolean {
  return Object.keys(f).length === 0;
}

// Registers /api/auth/* routes (OAuth start/callback, token exchange).
auth.addHttpRoutes(http);

// Bridge -> Convex ingest. The bridge worker POSTs normalized OpenClaw events
// here (Bearer BRIDGE_INGEST_SECRET) and the httpAction runs internal.stream.*.
// Served at the deployment `.site` origin.
// docref: atrium#convex.bridge-ingest
http.route({
  path: "/bridge/ingest",
  method: "POST",
  handler: ingest,
});

// Bridge -> Convex credential fetch (step 3b). The bridge presents its PER-BRIDGE
// secret (Bearer) and receives ONLY its instance's decrypted gateway credentials.
// Served at the `.site` origin, like ingest.
http.route({
  path: "/bridge/credentials",
  method: "GET",
  handler: instanceCredentials,
});

http.route({
  path: "/bridge/device-token",
  method: "POST",
  handler: promoteDeviceToken,
});

// ===========================================================================
// /api/v1 — the key-authed observability API surface.
//
// D4: this surface can only CHECK permissions; roles/keys/service accounts are
// managed by admin-only Convex functions (apiKeys.ts), never here.
//
// docref: atrium#api.v1-observability
// ===========================================================================

/** Small JSON helper for the /api/v1 routes. SOC2 CC6.7: responses may carry
 *  non-PHI metadata that must never be cached by an intermediary/browser, and
 *  must not be MIME-sniffed. `no-store` + `nosniff` on every API response. */
function apiJson(value: unknown, status = 200): Response {
  return new Response(JSON.stringify(value), {
    status,
    headers: {
      "Content-Type": "application/json",
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
    },
  });
}

/** PUBLIC, cacheable JSON for the published-contract routes (/api/v1/schemas). Unlike
 *  the observability `apiJson` (no-store), these carry no PHI/secrets and are versioned
 *  public docs, so a CDN/ReDoc/browser may cache them. Still nosniff. */
function publicJson(value: unknown, status = 200): Response {
  return new Response(JSON.stringify(value), {
    status,
    headers: {
      "Content-Type": "application/json",
      "Cache-Control": "public, max-age=300",
      "X-Content-Type-Options": "nosniff",
    },
  });
}

// Liveness probe. No auth, no PHI — just confirms the deployment serves the API.
http.route({
  path: "/api/v1/health",
  method: "GET",
  handler: httpAction(async () => {
    return apiJson({ ok: true, ts: Date.now() });
  }),
});

// Deployed-functions VERSION. PUBLIC (no auth, no PHI) — self-reports the version of
// the Convex functions bundled by the last `npx convex deploy`. The bridge/frontend
// ship their version in their Docker image, but the Convex functions are pushed by a
// SEPARATE manual step; this route makes that otherwise-invisible version checkable
// (`curl <convex-site>/api/v1/version`), so a forgotten `convex deploy` surfaces as a
// mismatch with the image versions instead of a silent failure. NO-STORE (apiJson, like
// /health): a deployment-verification check must never read a stale cached value right
// after a deploy, so it is deliberately not cacheable.
http.route({
  path: "/api/v1/version",
  method: "GET",
  handler: httpAction(async () =>
    apiJson({ ok: true, version: DEPLOYED_VERSION }),
  ),
});

// Published CONTRACT schemas (provenance/v1 + future). PUBLIC (no auth): these are the
// machine-readable contracts an integration author validates against — served like
// public API docs (a future ReDoc surface lives next to them). No PHI, no secrets, and
// versioned/immutable, so the response is CACHEABLE (unlike the no-store observability
// routes). The MCP/CLI surface them too (they send a key; it is simply ignored here).
http.route({
  path: "/api/v1/schemas",
  method: "GET",
  handler: httpAction(async () =>
    publicJson({ ok: true, schemas: listSchemas() }),
  ),
});

http.route({
  pathPrefix: "/api/v1/schemas/",
  method: "GET",
  handler: httpAction(async (_ctx, request) => {
    const id = decodeURIComponent(
      new URL(request.url).pathname.slice("/api/v1/schemas/".length),
    );
    const entry = getSchema(id);
    if (!entry)
      return publicJson({ ok: false, error: `unknown schema: ${id}` }, 404);
    return publicJson({
      ok: true,
      id: entry.id,
      version: entry.version,
      schema: entry.schema,
    });
  }),
});

// Recent trace events for a key-authed principal. The increment-1 proof route:
// authenticate -> require traces.read -> record an `api.call` trace -> return
// recent events. 401 on a bad/disabled/expired key, 403 when the role lacks
// traces.read.
http.route({
  path: "/api/v1/traces",
  method: "GET",
  handler: httpAction(async (ctx, request) => {
    const startedAt = Date.now();
    const url = new URL(request.url);

    const authResult = await authenticateApiKey(ctx, request);
    if (!authResult.ok) {
      return apiJson({ ok: false, error: authResult.error }, authResult.status);
    }
    const { principal } = authResult;

    if (!principalHasPermission(principal, PERMISSIONS.TRACES_READ)) {
      // Attribute the denied attempt (no PHI) before returning 403.
      await ctx.runMutation(internal.observability.recordEvent, {
        kind: "api.call",
        direction: "inbound",
        principalType: "service",
        principalId: principal.id,
        roleKey: principal.roleKey,
        route: "/api/v1/traces",
        method: "GET",
        status: 403,
        latencyMs: Date.now() - startedAt,
      });
      return apiJson(
        { ok: false, error: "missing permission: traces.read" },
        403,
      );
    }

    // Optional bounded paging (?limit=, ?kind=, ?correlationId=) + the shared
    // filter (?q=, ?from=, ?to=, ?status=, ?statusClass=, ?direction=,
    // ?principalType=, ?roleKey=). The internal query is called only AFTER the
    // permission check (httpActions cannot run the check itself). The fetch
    // helper clamps a negative/non-integer limit (L3) so it returns [] instead
    // of 500. M7: correlationId follows a chain. The advanced DSL is NOT exposed.
    const limitParam = url.searchParams.get("limit");
    const kindParam = strParam(url, "kind");
    const correlationId = strParam(url, "correlationId");
    const limit = limitParam ? Number(limitParam) : undefined;

    const filter = baseFilter(url, startedAt);
    if (kindParam !== undefined) filter.kind = kindParam;
    const statusParam = strParam(url, "status");
    const status = statusParam !== undefined ? Number(statusParam) : undefined;
    if (status !== undefined && Number.isFinite(status)) filter.status = status;
    const statusClass = strParam(url, "statusClass");
    if (
      statusClass === "2xx" ||
      statusClass === "4xx" ||
      statusClass === "5xx"
    ) {
      filter.statusClass = statusClass;
    }
    const direction = strParam(url, "direction");
    if (direction !== undefined) filter.direction = direction;
    const principalType = strParam(url, "principalType");
    if (principalType !== undefined) filter.principalType = principalType;
    const roleKey = strParam(url, "roleKey");
    if (roleKey !== undefined) filter.roleKey = roleKey;

    const events = await ctx.runQuery(
      internal.observability.recentEventsInternal,
      {
        limit: Number.isFinite(limit) ? limit : undefined,
        kind: kindParam,
        correlationId,
        filter: emptyFilter(filter) ? undefined : filter,
      },
    );

    // Record the successful call (metadata only -> redacted by the writer).
    await ctx.runMutation(internal.observability.recordEvent, {
      kind: "api.call",
      direction: "inbound",
      principalType: "service",
      principalId: principal.id,
      roleKey: principal.roleKey,
      route: "/api/v1/traces",
      method: "GET",
      status: 200,
      latencyMs: Date.now() - startedAt,
    });

    return apiJson({ ok: true, events });
  }),
});

// Platform-activity snapshot — the deploy go/no-go read ("can I redeploy
// bridge/Convex without cutting a live turn?"). Mirrors /api/v1/traces EXACTLY:
// authenticate -> require traces.read -> record an `api.call` trace -> return.
// SOC2: counts/ages/timestamps only — never a chatId, email or content.
http.route({
  path: "/api/v1/activity",
  method: "GET",
  handler: httpAction(async (ctx, request) => {
    const startedAt = Date.now();

    const authResult = await authenticateApiKey(ctx, request);
    if (!authResult.ok) {
      return apiJson({ ok: false, error: authResult.error }, authResult.status);
    }
    const { principal } = authResult;

    if (!principalHasPermission(principal, PERMISSIONS.TRACES_READ)) {
      await ctx.runMutation(internal.observability.recordEvent, {
        kind: "api.call",
        direction: "inbound",
        principalType: "service",
        principalId: principal.id,
        roleKey: principal.roleKey,
        route: "/api/v1/activity",
        method: "GET",
        status: 403,
        latencyMs: Date.now() - startedAt,
      });
      return apiJson(
        { ok: false, error: "missing permission: traces.read" },
        403,
      );
    }

    const activity = await ctx.runQuery(internal.activity.activityInternal, {});

    await ctx.runMutation(internal.observability.recordEvent, {
      kind: "api.call",
      direction: "inbound",
      principalType: "service",
      principalId: principal.id,
      roleKey: principal.roleKey,
      route: "/api/v1/activity",
      method: "GET",
      status: 200,
      latencyMs: Date.now() - startedAt,
    });

    return apiJson({ ok: true, activity });
  }),
});

// Recent KPI rollups for a key-authed principal (increment 4). Mirrors the
// /api/v1/traces route exactly: authenticate -> require kpi.read -> record an
// `api.call` trace -> return recent rollups. 401 on a bad/disabled/expired key,
// 403 when the role lacks kpi.read.
http.route({
  path: "/api/v1/kpi",
  method: "GET",
  handler: httpAction(async (ctx, request) => {
    const startedAt = Date.now();
    const url = new URL(request.url);

    const authResult = await authenticateApiKey(ctx, request);
    if (!authResult.ok) {
      return apiJson({ ok: false, error: authResult.error }, authResult.status);
    }
    const { principal } = authResult;

    if (!principalHasPermission(principal, PERMISSIONS.KPI_READ)) {
      // Attribute the denied attempt (no PHI) before returning 403.
      await ctx.runMutation(internal.observability.recordEvent, {
        kind: "api.call",
        direction: "inbound",
        principalType: "service",
        principalId: principal.id,
        roleKey: principal.roleKey,
        route: "/api/v1/kpi",
        method: "GET",
        status: 403,
        latencyMs: Date.now() - startedAt,
      });
      return apiJson({ ok: false, error: "missing permission: kpi.read" }, 403);
    }

    // Optional bounded filtering (?limit=, ?metric=, ?since=) + the shared time
    // range (?from=, ?to= as epoch-ms OR relative tokens). The internal query is
    // called only AFTER the permission check (httpActions cannot run it). KPI's
    // time field is the STRING hour bucket, so the internal query converts the
    // filter's epoch-ms from/to into buckets. `?metric=` stays the dedicated arg
    // (KPI's only quick filter). `?since=` is the existing bucket-string lower
    // bound. `?q=` has no search fields for KPI and is ignored downstream.
    const limitParam = url.searchParams.get("limit");
    const metricParam = strParam(url, "metric");
    const sinceParam = strParam(url, "since");
    const limit = limitParam ? Number(limitParam) : undefined;

    const filter = baseFilter(url, startedAt);
    const rollups = await ctx.runQuery(internal.kpi.kpisInternal, {
      limit: Number.isFinite(limit) ? limit : undefined,
      metric: metricParam,
      since: sinceParam,
      filter: emptyFilter(filter) ? undefined : filter,
    });

    // Record the successful call (metadata only -> redacted by the writer).
    await ctx.runMutation(internal.observability.recordEvent, {
      kind: "api.call",
      direction: "inbound",
      principalType: "service",
      principalId: principal.id,
      roleKey: principal.roleKey,
      route: "/api/v1/kpi",
      method: "GET",
      status: 200,
      latencyMs: Date.now() - startedAt,
    });

    return apiJson({ ok: true, rollups });
  }),
});

// Integration status (Opik / Langfuse) for a key-authed principal — so an AI agent
// can discover whether each observability tool is wired + shipping is healthy
// before it asks for enriched trace data (the self-correction loop's first step).
// Mirrors /api/v1/traces. NON-SECRET: configured/enabled + the effective endpoints
// + shipping cursors (vendor/lastAt/failureCount/error code), NEVER a key. Gated on
// traces.read.
http.route({
  path: "/api/v1/integrations",
  method: "GET",
  handler: httpAction(async (ctx, request) => {
    const startedAt = Date.now();
    const authResult = await authenticateApiKey(ctx, request);
    if (!authResult.ok) {
      return apiJson({ ok: false, error: authResult.error }, authResult.status);
    }
    const { principal } = authResult;
    if (!principalHasPermission(principal, PERMISSIONS.TRACES_READ)) {
      await ctx.runMutation(internal.observability.recordEvent, {
        kind: "api.call",
        direction: "inbound",
        principalType: "service",
        principalId: principal.id,
        roleKey: principal.roleKey,
        route: "/api/v1/integrations",
        method: "GET",
        status: 403,
        latencyMs: Date.now() - startedAt,
      });
      return apiJson(
        { ok: false, error: "missing permission: traces.read" },
        403,
      );
    }
    const integrations = await ctx.runQuery(
      internal.integrations.status.statusInternal,
      {},
    );
    await ctx.runMutation(internal.observability.recordEvent, {
      kind: "api.call",
      direction: "inbound",
      principalType: "service",
      principalId: principal.id,
      roleKey: principal.roleKey,
      route: "/api/v1/integrations",
      method: "GET",
      status: 200,
      latencyMs: Date.now() - startedAt,
    });
    return apiJson({ ok: true, integrations });
  }),
});

// Trace ENRICHMENT — fetch the SOC2-safe STRUCTURE of a chat's traces from the
// configured Opik/Langfuse (span names/types/lifecycle/timing/tree — NEVER
// input/output/text/metadata). The self-correction loop reads this to see the
// REAL OpenClaw message structure behind an anomaly without seeing regulated data.
// `?chatId=` (required) drives the Langfuse session query; `?correlationId=` +
// optional `?at=` (epoch ms) add the deterministic vendor-trace-id lookup (the
// Opik link). Gated on traces.read. Configs (incl. keys) stay in the action's env.
http.route({
  path: "/api/v1/trace-enrichment",
  method: "GET",
  handler: httpAction(async (ctx, request) => {
    const startedAt = Date.now();
    const url = new URL(request.url);
    const authResult = await authenticateApiKey(ctx, request);
    if (!authResult.ok) {
      return apiJson({ ok: false, error: authResult.error }, authResult.status);
    }
    const { principal } = authResult;
    if (!principalHasPermission(principal, PERMISSIONS.TRACES_READ)) {
      await ctx.runMutation(internal.observability.recordEvent, {
        kind: "api.call",
        direction: "inbound",
        principalType: "service",
        principalId: principal.id,
        roleKey: principal.roleKey,
        route: "/api/v1/trace-enrichment",
        method: "GET",
        status: 403,
        latencyMs: Date.now() - startedAt,
      });
      return apiJson(
        { ok: false, error: "missing permission: traces.read" },
        403,
      );
    }
    const correlationId = strParam(url, "correlationId");
    if (!correlationId) {
      return apiJson({ ok: false, error: "correlationId is required" }, 400);
    }
    // `at` is the ORIGINAL ship-time trace timestamp (Opik's UUIDv7 bakes it in).
    // Pass it through ONLY when explicitly provided + finite — never default to now,
    // which would derive a wrong Opik id and silently return zero spans for a
    // historic trace. Absent => enrichTraceByCorrelation reports Opik needs_timestamp.
    const atParam = strParam(url, "at");
    const atNum =
      atParam !== undefined && Number.isFinite(Number(atParam))
        ? Number(atParam)
        : undefined;
    // Optional: enables the Langfuse content-free `sessionId` augmentation AND the
    // Opik thread-search (reconstructed gateway session key) so OpenClaw's OWN traces
    // for this chat surface — not just this turn's deterministic one.
    const chatId = strParam(url, "chatId");
    const openclawThreadId = chatId
      ? ((await ctx.runQuery(internal.bridge.openclawThreadForChat, {
          chatId,
        })) ?? undefined)
      : undefined;
    const ov = await ctx.runQuery(
      internal.integrations.ship.vendorOverrides,
      {},
    );
    const enrichment = await enrichTraceByCorrelation({
      correlationId,
      chatId,
      openclawThreadId,
      atMs: atNum,
      langfuse: langfuseConfig(ov.langfuse),
      opik: opikConfig(ov.opik),
    });
    await ctx.runMutation(internal.observability.recordEvent, {
      kind: "api.call",
      direction: "inbound",
      principalType: "service",
      principalId: principal.id,
      roleKey: principal.roleKey,
      route: "/api/v1/trace-enrichment",
      method: "GET",
      status: 200,
      latencyMs: Date.now() - startedAt,
    });
    return apiJson({ ok: true, enrichment });
  }),
});

// DIAGNOSE — one actionable assessment of a chat for the self-correction loop:
// aggregates the SOC2-safe chat-state + bridge availability and classifies the
// problem (stuck_stream / dispatch_error / attachment_problem / bridge_unavailable
// / bridge_degraded / healthy) with a `suggestedAction` and, when a safe corrective
// exists, a `suggestedTool` (e.g. reconcile_chat). Gated on traces.read. Read-only.
http.route({
  path: "/api/v1/diagnose",
  method: "GET",
  handler: httpAction(async (ctx, request) => {
    const startedAt = Date.now();
    const url = new URL(request.url);
    const authResult = await authenticateApiKey(ctx, request);
    if (!authResult.ok) {
      return apiJson({ ok: false, error: authResult.error }, authResult.status);
    }
    const { principal } = authResult;
    if (!principalHasPermission(principal, PERMISSIONS.TRACES_READ)) {
      await ctx.runMutation(internal.observability.recordEvent, {
        kind: "api.call",
        direction: "inbound",
        principalType: "service",
        principalId: principal.id,
        roleKey: principal.roleKey,
        route: "/api/v1/diagnose",
        method: "GET",
        status: 403,
        latencyMs: Date.now() - startedAt,
      });
      return apiJson(
        { ok: false, error: "missing permission: traces.read" },
        403,
      );
    }
    const chatId = strParam(url, "chatId");
    if (!chatId) {
      return apiJson({ ok: false, error: "chatId is required" }, 400);
    }
    const chatState = await ctx.runQuery(internal.messages.chatStateInternal, {
      chatId,
      // The assessment reads a SUBSET of the state (lib/diagnose's own input
      // type) and has never looked at the per-part list — so it stopped being
      // shipped. On a long conversation that list is the whole payload.
      includeParts: false,
    });
    const availability = await ctx.runQuery(
      internal.bridgeHealth.availabilityInternal,
      {},
    );
    const assessment = assessChat(chatState, availability);
    // THE TRANSCRIPT PROJECTION (redesign phase 1): the projection ↔ bubble gaps
    // (invariants I1–I3) for a chat whose instance reads the transcript back (OpenClaw).
    // Identities and counts only — never content. Reported BESIDE the assessment, not
    // folded into it: the measurement decides nothing here.
    // Its OWN query (own read budget) and never fatal: a projection that cannot be
    // computed is reported `unavailable`; the diagnosis stands.
    const projection = await projectionForDiagnose(ctx, chatId);
    // SOC2 access log (CC6.1/CC7.2), mirroring /chat-state: WHO diagnosed WHICH chat
    // + the structural verdict (class/severity only — never content). Attributes the
    // read to the chat so a key enumerating chatIds is detectable.
    await ctx.runMutation(internal.observability.recordEvent, {
      kind: "api.call",
      direction: "inbound",
      principalType: "service",
      principalId: principal.id,
      roleKey: principal.roleKey,
      route: "/api/v1/diagnose",
      method: "GET",
      status: 200,
      chatId,
      latencyMs: Date.now() - startedAt,
      meta: JSON.stringify({
        class: assessment.class,
        severity: assessment.severity,
      }),
    });
    return apiJson({ ok: true, assessment, chatState, availability, projection });
  }),
});

// RECONCILE-CHAT — the BOUNDED corrective the diagnose may recommend: flip this
// chat's stuck 'streaming' message(s) to error (preserving text), releasing the
// hung UI. Sensitive WRITE -> requires `selfheal`. POST { chatId }. Audited.
http.route({
  path: "/api/v1/reconcile-chat",
  method: "POST",
  handler: httpAction(async (ctx, request) => {
    const startedAt = Date.now();
    const authResult = await authenticateApiKey(ctx, request);
    if (!authResult.ok) {
      return apiJson({ ok: false, error: authResult.error }, authResult.status);
    }
    const { principal } = authResult;
    if (!principalHasPermission(principal, PERMISSIONS.SELF_HEAL)) {
      await ctx.runMutation(internal.observability.recordEvent, {
        kind: "api.call",
        direction: "inbound",
        principalType: "service",
        principalId: principal.id,
        roleKey: principal.roleKey,
        route: "/api/v1/reconcile-chat",
        method: "POST",
        status: 403,
        latencyMs: Date.now() - startedAt,
      });
      return apiJson({ ok: false, error: "missing permission: selfheal" }, 403);
    }
    let body: { chatId?: unknown };
    try {
      body = (await request.json()) as { chatId?: unknown };
    } catch {
      return apiJson({ ok: false, error: "invalid JSON body" }, 400);
    }
    const chatId = typeof body.chatId === "string" ? body.chatId : "";
    if (!chatId) {
      return apiJson({ ok: false, error: "chatId is required" }, 400);
    }
    const result = await ctx.runMutation(
      internal.stuckStreams.reconcileChatStuckStreams,
      { chatId, principalId: principal.id },
    );
    await ctx.runMutation(internal.observability.recordEvent, {
      kind: "api.call",
      direction: "inbound",
      principalType: "service",
      principalId: principal.id,
      roleKey: principal.roleKey,
      route: "/api/v1/reconcile-chat",
      method: "POST",
      status: result.ok ? 200 : 400,
      latencyMs: Date.now() - startedAt,
    });
    return apiJson(
      { ok: result.ok, reconciled: result.reconciled },
      result.ok ? 200 : 400,
    );
  }),
});

// OPERATOR REPAIR: attach outbound files an agent produced but that never reached
// the conversation (convex/mediaRepair.ts). A privileged WRITE that ADDS CONTENT
// to a settled message, so it gates on its OWN `media.repair` — NOT on `selfheal`
// like reconcile-chat: the `agent` service role holds selfheal (its bounded
// self-correction), and reusing it here would let any agent key inject the
// outbound directory's contents into any conversation, with no ownership check
// after the gate. Audited the same way. The response says which files landed and which the host
// no longer has: this route is also the only way to ask that question, because
// the bridge is the one process that can read that directory.
http.route({
  path: "/api/v1/deliver-media",
  method: "POST",
  handler: httpAction(async (ctx, request) => {
    const startedAt = Date.now();
    const authResult = await authenticateApiKey(ctx, request);
    if (!authResult.ok) {
      return apiJson({ ok: false, error: authResult.error }, authResult.status);
    }
    const { principal } = authResult;
    if (!principalHasPermission(principal, PERMISSIONS.MEDIA_REPAIR)) {
      await ctx.runMutation(internal.observability.recordEvent, {
        kind: "api.call",
        direction: "inbound",
        principalType: "service",
        principalId: principal.id,
        roleKey: principal.roleKey,
        route: "/api/v1/deliver-media",
        method: "POST",
        status: 403,
        latencyMs: Date.now() - startedAt,
      });
      return apiJson(
        { ok: false, error: "missing permission: media.repair" },
        403,
      );
    }
    // EVERY authenticated call is audited, the malformed ones included. Returning
    // early on a bad body skipped both the `api.call` trace and its durable
    // accessLog row, so a key probing this route left no trail at all.
    const reject = async (error: string, code = 400) => {
      await ctx.runMutation(internal.observability.recordEvent, {
        kind: "api.call",
        direction: "inbound",
        principalType: "service",
        principalId: principal.id,
        roleKey: principal.roleKey,
        route: "/api/v1/deliver-media",
        method: "POST",
        status: code,
        latencyMs: Date.now() - startedAt,
      });
      return apiJson({ ok: false, error }, code);
    };
    let body: { chatId?: unknown; messageId?: unknown; filenames?: unknown };
    try {
      // `JSON.parse("null")` SUCCEEDS, and a cast does not change the value: the
      // next property read then threw, turning a malformed body into an
      // unaudited 500 — past the audited 400 this route promises for every
      // authenticated call.
      const parsed: unknown = await request.json();
      if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
        return await reject("the JSON body must be an object");
      }
      body = parsed as typeof body;
    } catch {
      return await reject("invalid JSON body");
    }
    const chatId = typeof body.chatId === "string" ? body.chatId : "";
    const messageId = typeof body.messageId === "string" ? body.messageId : "";
    if (!chatId || !messageId) {
      return await reject("chatId and messageId are required");
    }
    // REFUSE the whole array rather than repair it. Filtering out a bad entry
    // answered 200 while silently doing nothing for it, and letting a path or an
    // oversized batch through meant the bridge's own 400 came back as a 502 —
    // a caller's mistake filed as a server fault. Same constraints as the bridge
    // route, applied at the boundary where the caller can be told.
    const MAX_REPAIR_FILES = 16;
    if (!Array.isArray(body.filenames) || body.filenames.length === 0) {
      return await reject("filenames must be a non-empty array");
    }
    if (body.filenames.length > MAX_REPAIR_FILES) {
      return await reject(`filenames holds at most ${MAX_REPAIR_FILES} entries`);
    }
    const badName = body.filenames.find(
      (n) =>
        typeof n !== "string" ||
        n === "" ||
        n.length > 512 ||
        n.includes("/") ||
        n.includes("\\") ||
        n.includes("..") ||
        n.startsWith("."),
    );
    if (badName !== undefined) {
      return await reject(
        "every filename must be a plain basename (no path, no '..')",
      );
    }
    const filenames = body.filenames as string[];
    // DUPLICATES are refused, not folded. The bridge would answer about the same
    // name twice, the response's partition check would reject it for
    // non-uniqueness, and the API would return 502 — a server fault — AFTER the
    // file had actually been attached. Refusing keeps the caller's mistake the
    // caller's, and keeps the answer true.
    if (new Set(filenames).size !== filenames.length) {
      return await reject("filenames must not repeat a name");
    }
    const result = await ctx.runAction(internal.mediaRepair.deliverOutboundFiles, {
      chatId,
      messageId,
      filenames,
      principalId: principal.id,
    });
    // A TRANSIENT SERVER FAULT IS NOT A BAD REQUEST. Returning 400 for a bridge
    // timeout or an unreachable bridge told the caller its request was wrong —
    // so a client that retries 5xx and gives up on 4xx would abandon a repair
    // that would have worked, and the audit would file an outage as user error.
    // 4xx stays for what IS the caller's: an unknown target, a message that is
    // not a settled reply, a provider this cannot serve.
    const status = result.ok
      ? 200
      : result.error === "bridge_timeout"
        ? 504
        : result.error === "bridge_unreachable" ||
            result.error.startsWith("bridge_")
          ? 502
          : 400;
    await ctx.runMutation(internal.observability.recordEvent, {
      kind: "api.call",
      direction: "inbound",
      principalType: "service",
      principalId: principal.id,
      roleKey: principal.roleKey,
      route: "/api/v1/deliver-media",
      method: "POST",
      chatId,
      // WHICH message was repaired, in the 90-day access log — the audit
      // promise this route makes. The richer `media.repair` event carries the
      // counts, but it lives in traceEvents and is purged after 14 days.
      messageId,
      status,
      latencyMs: Date.now() - startedAt,
    });
    return apiJson(result, status);
  }),
});

// Delivery-latency recorder control (convex/deliveryTiming.ts). Activation is a
// privileged WRITE -> `selfheal` (the agent's control permission); the report is
// read-only -> `traces.read`. Mirrors the /api/v1/traces auth + audit spine.
http.route({
  path: "/api/v1/delivery-record/start",
  method: "POST",
  handler: httpAction(async (ctx, request) => {
    const startedAt = Date.now();
    const authResult = await authenticateApiKey(ctx, request);
    if (!authResult.ok) {
      return apiJson({ ok: false, error: authResult.error }, authResult.status);
    }
    const { principal } = authResult;
    if (!principalHasPermission(principal, PERMISSIONS.SELF_HEAL)) {
      await ctx.runMutation(internal.observability.recordEvent, {
        kind: "api.call",
        direction: "inbound",
        principalType: "service",
        principalId: principal.id,
        roleKey: principal.roleKey,
        route: "/api/v1/delivery-record/start",
        method: "POST",
        status: 403,
        latencyMs: Date.now() - startedAt,
      });
      return apiJson({ ok: false, error: "missing permission: selfheal" }, 403);
    }
    const res = await ctx.runMutation(
      internal.deliveryTiming.startDeliveryRecordForAgent,
      { principalId: principal.id },
    );
    await ctx.runMutation(internal.observability.recordEvent, {
      kind: "api.call",
      direction: "inbound",
      principalType: "service",
      principalId: principal.id,
      roleKey: principal.roleKey,
      route: "/api/v1/delivery-record/start",
      method: "POST",
      status: 200,
      latencyMs: Date.now() - startedAt,
    });
    return apiJson(
      { ok: true, sessionId: res.sessionId, autoStopAt: res.autoStopAt },
      200,
    );
  }),
});

http.route({
  path: "/api/v1/delivery-record/stop",
  method: "POST",
  handler: httpAction(async (ctx, request) => {
    const startedAt = Date.now();
    const authResult = await authenticateApiKey(ctx, request);
    if (!authResult.ok) {
      return apiJson({ ok: false, error: authResult.error }, authResult.status);
    }
    const { principal } = authResult;
    if (!principalHasPermission(principal, PERMISSIONS.SELF_HEAL)) {
      await ctx.runMutation(internal.observability.recordEvent, {
        kind: "api.call",
        direction: "inbound",
        principalType: "service",
        principalId: principal.id,
        roleKey: principal.roleKey,
        route: "/api/v1/delivery-record/stop",
        method: "POST",
        status: 403,
        latencyMs: Date.now() - startedAt,
      });
      return apiJson({ ok: false, error: "missing permission: selfheal" }, 403);
    }
    const res = await ctx.runMutation(
      internal.deliveryTiming.stopDeliveryRecordForAgent,
      {},
    );
    await ctx.runMutation(internal.observability.recordEvent, {
      kind: "api.call",
      direction: "inbound",
      principalType: "service",
      principalId: principal.id,
      roleKey: principal.roleKey,
      route: "/api/v1/delivery-record/stop",
      method: "POST",
      status: 200,
      latencyMs: Date.now() - startedAt,
    });
    return apiJson({ ok: true, stopped: res.stopped }, 200);
  }),
});

http.route({
  path: "/api/v1/delivery-report",
  method: "GET",
  handler: httpAction(async (ctx, request) => {
    const startedAt = Date.now();
    const url = new URL(request.url);
    const authResult = await authenticateApiKey(ctx, request);
    if (!authResult.ok) {
      return apiJson({ ok: false, error: authResult.error }, authResult.status);
    }
    const { principal } = authResult;
    if (!principalHasPermission(principal, PERMISSIONS.TRACES_READ)) {
      await ctx.runMutation(internal.observability.recordEvent, {
        kind: "api.call",
        direction: "inbound",
        principalType: "service",
        principalId: principal.id,
        roleKey: principal.roleKey,
        route: "/api/v1/delivery-report",
        method: "GET",
        status: 403,
        latencyMs: Date.now() - startedAt,
      });
      return apiJson(
        { ok: false, error: "missing permission: traces.read" },
        403,
      );
    }
    const report = await ctx.runQuery(
      internal.deliveryTiming.getDeliveryReportInternal,
      { sessionId: strParam(url, "sessionId") },
    );
    await ctx.runMutation(internal.observability.recordEvent, {
      kind: "api.call",
      direction: "inbound",
      principalType: "service",
      principalId: principal.id,
      roleKey: principal.roleKey,
      route: "/api/v1/delivery-report",
      method: "GET",
      status: 200,
      latencyMs: Date.now() - startedAt,
    });
    return apiJson({ ok: true, report }, 200);
  }),
});

http.route({
  path: "/api/v1/delivery-sessions",
  method: "GET",
  handler: httpAction(async (ctx, request) => {
    const startedAt = Date.now();
    const authResult = await authenticateApiKey(ctx, request);
    if (!authResult.ok) {
      return apiJson({ ok: false, error: authResult.error }, authResult.status);
    }
    const { principal } = authResult;
    if (!principalHasPermission(principal, PERMISSIONS.TRACES_READ)) {
      await ctx.runMutation(internal.observability.recordEvent, {
        kind: "api.call",
        direction: "inbound",
        principalType: "service",
        principalId: principal.id,
        roleKey: principal.roleKey,
        route: "/api/v1/delivery-sessions",
        method: "GET",
        status: 403,
        latencyMs: Date.now() - startedAt,
      });
      return apiJson(
        { ok: false, error: "missing permission: traces.read" },
        403,
      );
    }
    const sessions = await ctx.runQuery(
      internal.deliveryTiming.listDeliverySessionsInternal,
      {},
    );
    await ctx.runMutation(internal.observability.recordEvent, {
      kind: "api.call",
      direction: "inbound",
      principalType: "service",
      principalId: principal.id,
      roleKey: principal.roleKey,
      route: "/api/v1/delivery-sessions",
      method: "GET",
      status: 200,
      latencyMs: Date.now() - startedAt,
    });
    return apiJson({ ok: true, sessions }, 200);
  }),
});

http.route({
  path: "/api/v1/delivery-record/delete",
  method: "POST",
  handler: httpAction(async (ctx, request) => {
    const startedAt = Date.now();
    const authResult = await authenticateApiKey(ctx, request);
    if (!authResult.ok) {
      return apiJson({ ok: false, error: authResult.error }, authResult.status);
    }
    const { principal } = authResult;
    if (!principalHasPermission(principal, PERMISSIONS.SELF_HEAL)) {
      await ctx.runMutation(internal.observability.recordEvent, {
        kind: "api.call",
        direction: "inbound",
        principalType: "service",
        principalId: principal.id,
        roleKey: principal.roleKey,
        route: "/api/v1/delivery-record/delete",
        method: "POST",
        status: 403,
        latencyMs: Date.now() - startedAt,
      });
      return apiJson({ ok: false, error: "missing permission: selfheal" }, 403);
    }
    let body: unknown;
    try {
      body = await request.json();
    } catch {
      return apiJson({ ok: false, error: "invalid JSON body" }, 400);
    }
    // Guard a non-object body (valid JSON like null/[]/"x") so reading sessionIds
    // can't throw into a 500 (Codex review).
    if (typeof body !== "object" || body === null || Array.isArray(body)) {
      return apiJson({ ok: false, error: "invalid JSON body" }, 400);
    }
    const raw = (body as { sessionIds?: unknown }).sessionIds;
    const sessionIds = Array.isArray(raw)
      ? raw.filter((x): x is string => typeof x === "string")
      : [];
    if (sessionIds.length === 0) {
      return apiJson({ ok: false, error: "sessionIds is required" }, 400);
    }
    const res = await ctx.runMutation(
      internal.deliveryTiming.deleteDeliverySessionsForAgent,
      { sessionIds },
    );
    await ctx.runMutation(internal.observability.recordEvent, {
      kind: "api.call",
      direction: "inbound",
      principalType: "service",
      principalId: principal.id,
      roleKey: principal.roleKey,
      route: "/api/v1/delivery-record/delete",
      method: "POST",
      status: 200,
      latencyMs: Date.now() - startedAt,
    });
    return apiJson({ ok: true, scheduled: res.scheduled }, 200);
  }),
});

// ===========================================================================
// Increment 6 — anomalies + heartbeat + OpenClaw query.
//
// All four routes copy the /api/v1/traces spine EXACTLY: authenticate (401 on a
// bad/disabled/expired key) -> require a permission (403 + an attributed deny
// trace) -> record a successful `api.call` trace -> return. POST routes parse +
// validate the body AFTER the permission check (400 on a bad body) so an invalid
// payload can never reach an internal mutation's validator (which would 500).
// ===========================================================================

// Recent anomalies for a key-authed principal. Mirrors /api/v1/traces:
// authenticate -> require anomalies.read -> record an `api.call` trace -> return.
http.route({
  path: "/api/v1/anomalies",
  method: "GET",
  handler: httpAction(async (ctx, request) => {
    const startedAt = Date.now();
    const url = new URL(request.url);

    const authResult = await authenticateApiKey(ctx, request);
    if (!authResult.ok) {
      return apiJson({ ok: false, error: authResult.error }, authResult.status);
    }
    const { principal } = authResult;

    if (!principalHasPermission(principal, PERMISSIONS.ANOMALIES_READ)) {
      await ctx.runMutation(internal.observability.recordEvent, {
        kind: "api.call",
        direction: "inbound",
        principalType: "service",
        principalId: principal.id,
        roleKey: principal.roleKey,
        route: "/api/v1/anomalies",
        method: "GET",
        status: 403,
        latencyMs: Date.now() - startedAt,
      });
      return apiJson(
        { ok: false, error: "missing permission: anomalies.read" },
        403,
      );
    }

    // Optional bounded filtering (?status=, ?limit=, ?since=) + the shared
    // filter (?q=, ?from=, ?to=, ?severity=, ?source=, ?kind=). The internal
    // query runs only AFTER the permission check (httpActions cannot run it).
    // `?status=` maps to the lifecycle status (= anomalyStatus) and drives the
    // by_status index path; we also fold it into the filter (idempotent). L8:
    // `since` is a numeric ms watermark (keeps at >= since). L3: a negative/
    // non-integer ?limit is clamped by the fetch helper (returns [] not 500).
    const statusParam = url.searchParams.get("status");
    const status =
      statusParam === "open" ||
      statusParam === "acknowledged" ||
      statusParam === "resolved"
        ? statusParam
        : undefined;
    const limitParam = url.searchParams.get("limit");
    const limit = limitParam ? Number(limitParam) : undefined;
    const sinceParam = url.searchParams.get("since");
    const since = sinceParam !== null ? Number(sinceParam) : undefined;

    const filter = baseFilter(url, startedAt);
    if (status !== undefined) filter.anomalyStatus = status;
    const severity = strParam(url, "severity");
    if (severity !== undefined) filter.severity = severity;
    const source = strParam(url, "source");
    if (source !== undefined) filter.source = source;
    const kindParam = strParam(url, "kind");
    if (kindParam !== undefined) filter.kind = kindParam;

    const anomalies = await ctx.runQuery(internal.anomalies.anomaliesInternal, {
      status,
      limit: Number.isFinite(limit) ? limit : undefined,
      since: since !== undefined && Number.isFinite(since) ? since : undefined,
      filter: emptyFilter(filter) ? undefined : filter,
    });

    await ctx.runMutation(internal.observability.recordEvent, {
      kind: "api.call",
      direction: "inbound",
      principalType: "service",
      principalId: principal.id,
      roleKey: principal.roleKey,
      route: "/api/v1/anomalies",
      method: "GET",
      status: 200,
      latencyMs: Date.now() - startedAt,
    });

    return apiJson({ ok: true, anomalies });
  }),
});

// Sanctioned lossless-claw doctor (key-authed): dispatch ONE allowlisted
// maintenance command (status / doctor / safe rollover repair) to an
// instance's gateway via its bridge. Sensitive WRITE (the repair mutates the
// plugin's db, with its own automatic backup) -> requires `selfheal`, the
// watcher agent's control permission. Audited.
http.route({
  path: "/api/v1/lossless",
  method: "POST",
  handler: httpAction(async (ctx, request) => {
    const startedAt = Date.now();
    const authResult = await authenticateApiKey(ctx, request);
    if (!authResult.ok) {
      return apiJson({ ok: false, error: authResult.error }, authResult.status);
    }
    const { principal } = authResult;
    const trace = async (status: number) =>
      ctx.runMutation(internal.observability.recordEvent, {
        kind: "api.call",
        direction: "inbound",
        principalType: "service",
        principalId: principal.id,
        roleKey: principal.roleKey,
        route: "/api/v1/lossless",
        method: "POST",
        status,
        latencyMs: Date.now() - startedAt,
      });
    if (!principalHasPermission(principal, PERMISSIONS.SELF_HEAL)) {
      await trace(403);
      return apiJson({ ok: false, error: "missing permission: selfheal" }, 403);
    }
    let body: { instanceName?: unknown; action?: unknown; agentId?: unknown };
    try {
      const parsed: unknown = await request.json();
      // `null`/arrays are valid JSON but not a body (codex P2: reading a
      // field off null threw a 500 where a 400 belongs).
      if (
        typeof parsed !== "object" ||
        parsed === null ||
        Array.isArray(parsed)
      ) {
        await trace(400);
        return apiJson({ ok: false, error: "invalid JSON body" }, 400);
      }
      body = parsed as typeof body;
    } catch {
      // Audited like every other rejection on this route (codex P2): a
      // malformed request from a selfheal key still belongs in the trail.
      await trace(400);
      return apiJson({ ok: false, error: "invalid JSON body" }, 400);
    }
    const instanceName =
      typeof body.instanceName === "string" ? body.instanceName : "";
    const action = typeof body.action === "string" ? body.action : "";
    if (
      !instanceName ||
      !["status", "doctor", "repair_rollover_splits"].includes(action)
    ) {
      await trace(400);
      return apiJson(
        {
          ok: false,
          error:
            "requires instanceName and action in {status, doctor, repair_rollover_splits}",
        },
        400,
      );
    }
    const result = await ctx.runAction(internal.openclaw.losslessDoctor, {
      instanceName,
      action: action as "status" | "doctor" | "repair_rollover_splits",
      ...(typeof body.agentId === "string" && body.agentId
        ? { agentId: body.agentId }
        : {}),
    });
    // The top-level `ok` follows the BRIDGE outcome (codex P1): a failed
    // repair must never read as success to a caller honoring the API's ok
    // contract (the MCP wrapper does). 502 for a bridge/gateway failure.
    const bridgeOk = (result as { ok?: unknown }).ok === true;
    await trace(bridgeOk ? 200 : 502);
    return apiJson({ ok: bridgeOk, result }, bridgeOk ? 200 : 502);
  }),
});

// Attachments of ONE anomaly (key-authed): the agent-authored documents shipped
// with report_anomaly (e.g. a Guetteur proposal markdown). list_anomalies shows
// only their metadata — this serves the CONTENT so the obs MCP can read a
// proposal without UI access (diagnostic-gap fill, 2026-07-20).
http.route({
  path: "/api/v1/anomaly-attachments",
  method: "GET",
  handler: httpAction(async (ctx, request) => {
    const startedAt = Date.now();
    const url = new URL(request.url);
    const authResult = await authenticateApiKey(ctx, request);
    if (!authResult.ok) {
      return apiJson({ ok: false, error: authResult.error }, authResult.status);
    }
    const { principal } = authResult;
    const trace = async (status: number) =>
      ctx.runMutation(internal.observability.recordEvent, {
        kind: "api.call",
        direction: "inbound",
        principalType: "service",
        principalId: principal.id,
        roleKey: principal.roleKey,
        route: "/api/v1/anomaly-attachments",
        method: "GET",
        status,
        latencyMs: Date.now() - startedAt,
      });
    if (!principalHasPermission(principal, PERMISSIONS.ANOMALIES_READ)) {
      await trace(403);
      return apiJson(
        { ok: false, error: "missing permission: anomalies.read" },
        403,
      );
    }
    const id = url.searchParams.get("anomalyId");
    if (!id) {
      await trace(400);
      return apiJson({ ok: false, error: "missing anomalyId" }, 400);
    }
    let attachments: { name: string; content: string }[];
    try {
      attachments = await ctx.runQuery(internal.anomalies.attachmentsInternal, {
        anomalyId: id as Id<"anomalies">,
      });
    } catch {
      await trace(404);
      return apiJson({ ok: false, error: "unknown anomalyId" }, 404);
    }
    await trace(200);
    return apiJson({ ok: true, attachments });
  }),
});

// The append-only OCCURRENCE history of an anomaly (key-authed). The anomalies
// list gives the CURRENT state and its counters; this answers "when, and how many
// times" — the question a single patched row could never answer. Accepts either an
// `anomalyId` or a `kind` (a cause's history across successive open rows).
http.route({
  path: "/api/v1/anomaly-occurrences",
  method: "GET",
  handler: httpAction(async (ctx, request) => {
    const startedAt = Date.now();
    const url = new URL(request.url);
    const authResult = await authenticateApiKey(ctx, request);
    if (!authResult.ok) {
      return apiJson({ ok: false, error: authResult.error }, authResult.status);
    }
    const { principal } = authResult;
    const trace = async (status: number) =>
      ctx.runMutation(internal.observability.recordEvent, {
        kind: "api.call",
        direction: "inbound",
        principalType: "service",
        principalId: principal.id,
        roleKey: principal.roleKey,
        route: "/api/v1/anomaly-occurrences",
        method: "GET",
        status,
        latencyMs: Date.now() - startedAt,
      });
    if (!principalHasPermission(principal, PERMISSIONS.ANOMALIES_READ)) {
      await trace(403);
      return apiJson(
        { ok: false, error: "missing permission: anomalies.read" },
        403,
      );
    }
    const anomalyId = url.searchParams.get("anomalyId");
    const kind = url.searchParams.get("kind");
    if (!anomalyId && !kind) {
      await trace(400);
      return apiJson({ ok: false, error: "missing anomalyId or kind" }, 400);
    }
    if (anomalyId && kind) {
      await trace(400);
      return apiJson(
        { ok: false, error: "provide exactly one of anomalyId or kind" },
        400,
      );
    }
    const limitRaw = url.searchParams.get("limit");
    const limit = limitRaw !== null ? Number(limitRaw) : undefined;
    let history;
    try {
      history = await ctx.runQuery(internal.anomalies.occurrencesInternal, {
        ...(anomalyId ? { anomalyId: anomalyId as Id<"anomalies"> } : {}),
        ...(kind ? { kind } : {}),
        ...(limit !== undefined && Number.isFinite(limit) ? { limit } : {}),
      });
    } catch {
      await trace(404);
      return apiJson({ ok: false, error: "unknown anomalyId" }, 404);
    }
    if (!history.found) {
      // A well-formed id that matches nothing is an ABSENT resource — reporting an
      // empty history as if the anomaly existed would mislead the caller.
      await trace(404);
      return apiJson({ ok: false, error: "unknown anomalyId" }, 404);
    }
    await trace(200);
    // `historyComplete: false` = the row predates this history (opened before the
    // table existed), so its own first-seen is older than anything listed here.
    return apiJson({ ok: true, ...history });
  }),
});

// Report an anomaly OR a self-repair action taken (key-authed). Mirrors the
// /api/v1/traces spine: authenticate -> require anomalies.report -> validate
// body -> record an `api.call` trace -> insert the source:"agent" anomaly.
http.route({
  path: "/api/v1/anomalies",
  method: "POST",
  handler: httpAction(async (ctx, request) => {
    const startedAt = Date.now();

    const authResult = await authenticateApiKey(ctx, request);
    if (!authResult.ok) {
      return apiJson({ ok: false, error: authResult.error }, authResult.status);
    }
    const { principal } = authResult;

    if (!principalHasPermission(principal, PERMISSIONS.ANOMALIES_REPORT)) {
      await ctx.runMutation(internal.observability.recordEvent, {
        kind: "api.call",
        direction: "inbound",
        principalType: "service",
        principalId: principal.id,
        roleKey: principal.roleKey,
        route: "/api/v1/anomalies",
        method: "POST",
        status: 403,
        latencyMs: Date.now() - startedAt,
      });
      return apiJson(
        { ok: false, error: "missing permission: anomalies.report" },
        403,
      );
    }

    // Parse + validate the body AFTER the permission check so a bad payload can
    // never reach the internal mutation's validator (which would 500).
    let body: unknown;
    try {
      body = await request.json();
    } catch {
      return apiJson({ ok: false, error: "invalid JSON body" }, 400);
    }
    const b = (body ?? {}) as Record<string, unknown>;
    const kind = typeof b.kind === "string" ? b.kind : undefined;
    const severity =
      b.severity === "info" ||
      b.severity === "warn" ||
      b.severity === "critical"
        ? b.severity
        : undefined;
    const message = typeof b.message === "string" ? b.message : undefined;
    if (!kind || !severity || !message) {
      return apiJson(
        {
          ok: false,
          error:
            "body requires kind:string, severity:info|warn|critical, message:string",
        },
        400,
      );
    }
    const correlationId =
      typeof b.correlationId === "string" ? b.correlationId : undefined;
    // `evidence` must be a JSON STRING (D2: non-PHI). Accept a provided string by
    // parsing it back to an object (so we can fold in attribution), or take an
    // object directly; reject other types. Reporter attribution (the calling
    // service account's non-PHI id) is merged into `evidence.reportedBy` — NOT
    // into `resolvedBy`, which is reserved for resolution-time attribution.
    let evidenceObj: Record<string, unknown> = {};
    if (typeof b.evidence === "string") {
      try {
        const parsed = JSON.parse(b.evidence);
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          evidenceObj = parsed as Record<string, unknown>;
        } else {
          evidenceObj = { value: parsed };
        }
      } catch {
        // Not JSON: keep the raw string under a stable key (still non-PHI bound).
        evidenceObj = { value: b.evidence };
      }
    } else if (
      b.evidence !== undefined &&
      b.evidence !== null &&
      typeof b.evidence === "object" &&
      !Array.isArray(b.evidence)
    ) {
      evidenceObj = b.evidence as Record<string, unknown>;
    } else if (b.evidence !== undefined && b.evidence !== null) {
      return apiJson(
        { ok: false, error: "evidence must be a JSON object/string" },
        400,
      );
    }
    evidenceObj.reportedBy = principal.id;
    let evidence: string | undefined;
    try {
      evidence = JSON.stringify(evidenceObj);
    } catch {
      return apiJson({ ok: false, error: "evidence not serializable" }, 400);
    }

    // Optional agent-authored proposal attachments ([{name, content}]): the
    // reporting agent ships its full proposal text so admins read it in the
    // Anomalies tab instead of on the gateway host. Hard bounds keep the row
    // (and the reactive list payloads) sane; anything out of bounds is a 400 —
    // never silently truncated (a cut proposal would mislead the reader).
    const MAX_ATTACHMENTS = 4;
    const MAX_ATTACHMENT_NAME_CHARS = 200;
    const MAX_ATTACHMENT_CONTENT_CHARS = 48_000;
    let attachments: { name: string; content: string }[] | undefined;
    if (b.attachments !== undefined && b.attachments !== null) {
      if (!Array.isArray(b.attachments)) {
        return apiJson(
          {
            ok: false,
            error: "attachments must be an array of {name, content}",
          },
          400,
        );
      }
      if (b.attachments.length > MAX_ATTACHMENTS) {
        return apiJson(
          { ok: false, error: `attachments: at most ${MAX_ATTACHMENTS} items` },
          400,
        );
      }
      const parsed: { name: string; content: string }[] = [];
      for (const item of b.attachments as unknown[]) {
        const a = (item ?? {}) as Record<string, unknown>;
        if (typeof a.name !== "string" || typeof a.content !== "string") {
          return apiJson(
            {
              ok: false,
              error: "attachments items require name:string and content:string",
            },
            400,
          );
        }
        const name = a.name.trim();
        if (name.length === 0 || name.length > MAX_ATTACHMENT_NAME_CHARS) {
          return apiJson(
            {
              ok: false,
              error: `attachments: name must be 1-${MAX_ATTACHMENT_NAME_CHARS} chars`,
            },
            400,
          );
        }
        if (a.content.length > MAX_ATTACHMENT_CONTENT_CHARS) {
          return apiJson(
            {
              ok: false,
              error: `attachments: content exceeds ${MAX_ATTACHMENT_CONTENT_CHARS} chars (attach a summary instead)`,
            },
            400,
          );
        }
        parsed.push({ name, content: a.content });
      }
      if (parsed.length > 0) attachments = parsed;
    }

    const result = await ctx.runMutation(
      internal.anomalies.reportAnomalyInternal,
      {
        kind,
        severity,
        message,
        correlationId,
        evidence,
        attachments,
      },
    );

    await ctx.runMutation(internal.observability.recordEvent, {
      kind: "api.call",
      direction: "inbound",
      principalType: "service",
      principalId: principal.id,
      roleKey: principal.roleKey,
      route: "/api/v1/anomalies",
      method: "POST",
      status: 200,
      latencyMs: Date.now() - startedAt,
    });

    return apiJson({ ok: true, id: result.id });
  }),
});

// Resolve / acknowledge an anomaly (key-authed) — a self-repair surface so an
// OpenClaw agent can clear an anomaly it has handled, bounding the open set.
// Mirrors the /api/v1/traces spine: authenticate -> require anomalies.report ->
// validate body -> record an `api.call` trace -> resolve. The runMutation is
// wrapped in try/catch so a garbage anomalyId (which v.id() would reject -> 500)
// returns a 400 instead, mirroring the body-validation discipline.
http.route({
  path: "/api/v1/anomalies/resolve",
  method: "POST",
  handler: httpAction(async (ctx, request) => {
    const startedAt = Date.now();

    const authResult = await authenticateApiKey(ctx, request);
    if (!authResult.ok) {
      return apiJson({ ok: false, error: authResult.error }, authResult.status);
    }
    const { principal } = authResult;

    if (!principalHasPermission(principal, PERMISSIONS.ANOMALIES_REPORT)) {
      await ctx.runMutation(internal.observability.recordEvent, {
        kind: "api.call",
        direction: "inbound",
        principalType: "service",
        principalId: principal.id,
        roleKey: principal.roleKey,
        route: "/api/v1/anomalies/resolve",
        method: "POST",
        status: 403,
        latencyMs: Date.now() - startedAt,
      });
      return apiJson(
        { ok: false, error: "missing permission: anomalies.report" },
        403,
      );
    }

    // Parse + validate the body AFTER the permission check.
    let body: unknown;
    try {
      body = await request.json();
    } catch {
      return apiJson({ ok: false, error: "invalid JSON body" }, 400);
    }
    const b = (body ?? {}) as Record<string, unknown>;
    const anomalyId = typeof b.anomalyId === "string" ? b.anomalyId : undefined;
    const status =
      b.status === "resolved" || b.status === "acknowledged"
        ? b.status
        : undefined;
    if (b.status !== undefined && status === undefined) {
      return apiJson(
        { ok: false, error: "status must be resolved|acknowledged" },
        400,
      );
    }
    if (!anomalyId) {
      return apiJson(
        { ok: false, error: "body requires anomalyId:string" },
        400,
      );
    }

    // Resolve; a malformed id makes v.id() reject inside the mutation, which
    // would 500 — contain it and return 400 (the route never 500s on input).
    let result: { ok: boolean };
    try {
      result = await ctx.runMutation(
        internal.anomalies.resolveAnomalyInternal,
        {
          anomalyId: anomalyId as Id<"anomalies">,
          status,
          // Non-PHI resolution attribution: the calling service account's id.
          resolvedBy: principal.id,
        },
      );
    } catch {
      return apiJson({ ok: false, error: "invalid anomalyId" }, 400);
    }

    await ctx.runMutation(internal.observability.recordEvent, {
      kind: "api.call",
      direction: "inbound",
      principalType: "service",
      principalId: principal.id,
      roleKey: principal.roleKey,
      route: "/api/v1/anomalies/resolve",
      method: "POST",
      status: 200,
      latencyMs: Date.now() - startedAt,
    });

    return apiJson({ ok: result.ok });
  }),
});

// Bridge version & compatibility summary (key-authed): "what does the bridge
// support, what are my instances running". Mirrors /api/v1/traces EXACTLY:
// authenticate -> require bridge.read -> record an `api.call` trace -> return.
// 401 on a bad/disabled/expired key, 403 when the role lacks bridge.read.
http.route({
  path: "/api/v1/compat",
  method: "GET",
  handler: httpAction(async (ctx, request) => {
    const startedAt = Date.now();

    const authResult = await authenticateApiKey(ctx, request);
    if (!authResult.ok) {
      return apiJson({ ok: false, error: authResult.error }, authResult.status);
    }
    const { principal } = authResult;

    if (!principalHasPermission(principal, PERMISSIONS.BRIDGE_READ)) {
      // Attribute the denied attempt (no PHI) before returning 403.
      await ctx.runMutation(internal.observability.recordEvent, {
        kind: "api.call",
        direction: "inbound",
        principalType: "service",
        principalId: principal.id,
        roleKey: principal.roleKey,
        route: "/api/v1/compat",
        method: "GET",
        status: 403,
        latencyMs: Date.now() - startedAt,
      });
      return apiJson(
        { ok: false, error: "missing permission: bridge.read" },
        403,
      );
    }

    // The internal query is called only AFTER the permission check (httpActions
    // cannot run the check themselves). Pure summary of the singleton snapshot.
    const summary = await ctx.runQuery(internal.compat.compatInternal, {});

    // Record the successful call (metadata only -> redacted by the writer).
    await ctx.runMutation(internal.observability.recordEvent, {
      kind: "api.call",
      direction: "inbound",
      principalType: "service",
      principalId: principal.id,
      roleKey: principal.roleKey,
      route: "/api/v1/compat",
      method: "GET",
      status: 200,
      latencyMs: Date.now() - startedAt,
    });

    return apiJson({ ok: true, ...summary });
  }),
});

// Per-instance bridge<->gateway health (key-authed). A CLEAR status view for an operator
// or an agent's self-supervision: is a bridge configured for the instance, available /
// degraded + why, gateway version + last error, agent-discovery freshness. Mirrors
// /api/v1/compat: authenticate -> require bridge.read -> record an api.call trace -> return.
http.route({
  path: "/api/v1/bridge-status",
  method: "GET",
  handler: httpAction(async (ctx, request) => {
    const startedAt = Date.now();
    const authResult = await authenticateApiKey(ctx, request);
    if (!authResult.ok) {
      return apiJson({ ok: false, error: authResult.error }, authResult.status);
    }
    const { principal } = authResult;
    if (!principalHasPermission(principal, PERMISSIONS.BRIDGE_READ)) {
      await ctx.runMutation(internal.observability.recordEvent, {
        kind: "api.call",
        direction: "inbound",
        principalType: "service",
        principalId: principal.id,
        roleKey: principal.roleKey,
        route: "/api/v1/bridge-status",
        method: "GET",
        status: 403,
        latencyMs: Date.now() - startedAt,
      });
      return apiJson(
        { ok: false, error: "missing permission: bridge.read" },
        403,
      );
    }
    const instances = await ctx.runQuery(
      internal.bridgeHealth.bridgeStatusInternal,
      {},
    );
    await ctx.runMutation(internal.observability.recordEvent, {
      kind: "api.call",
      direction: "inbound",
      principalType: "service",
      principalId: principal.id,
      roleKey: principal.roleKey,
      route: "/api/v1/bridge-status",
      method: "GET",
      status: 200,
      latencyMs: Date.now() - startedAt,
    });
    return apiJson({ ok: true, instances });
  }),
});

// Force an instance sync (key-authed; selfheal = admin + the agent service-account role,
// NOT observer). The API/MCP twin of the admin "Synchroniser" button: poke the bridge
// (resolve + connect -> pairing) + pull the instance's agents NOW. Mirrors
// /api/v1/reconcile-chat (the other selfheal-gated bounded-corrective WRITE). Returns the
// SPECIFIC status + an English `detail` (the MCP consumer has no i18n) so an agent can act.
//
// `instances.provision` ALSO passes, so a scripted install can verify the binding it
// just made. Without this the installer had to carry a SECOND, far broader key —
// `selfheal` is otherwise only in `agent`, which also grants openclaw.query, trace
// and KPI reads, feedback.respond (writes reaching a user's notification bell) and
// reconcile-chat. Putting that on a VPS installer to poke a bridge it just created
// is a workaround, not a design. It widens nothing: a provisioning key can already
// create and update ANY instance by name and mint its bridge secret, so syncing one
// reaches strictly less than it already commands.
http.route({
  path: "/api/v1/instances/sync",
  method: "POST",
  handler: httpAction(async (ctx, request) => {
    const startedAt = Date.now();
    const authResult = await authenticateApiKey(ctx, request);
    if (!authResult.ok) {
      return apiJson({ ok: false, error: authResult.error }, authResult.status);
    }
    const { principal } = authResult;
    if (
      !principalHasPermission(principal, PERMISSIONS.SELF_HEAL) &&
      !principalHasPermission(principal, PERMISSIONS.INSTANCES_PROVISION)
    ) {
      await ctx.runMutation(internal.observability.recordEvent, {
        kind: "api.call",
        direction: "inbound",
        principalType: "service",
        principalId: principal.id,
        roleKey: principal.roleKey,
        route: "/api/v1/instances/sync",
        method: "POST",
        status: 403,
        latencyMs: Date.now() - startedAt,
      });
      return apiJson(
        {
          ok: false,
          error: "missing permission: selfheal or instances.provision",
        },
        403,
      );
    }
    // Instance NAME via ?instance= (API-friendly) or a JSON body { instance }.
    const url = new URL(request.url);
    let name = strParam(url, "instance");
    if (name === undefined) {
      try {
        const body = (await request.json()) as { instance?: unknown };
        if (typeof body.instance === "string") name = body.instance;
      } catch {
        /* no/invalid body — fall through to the required-arg check */
      }
    }
    if (!name) {
      return apiJson({ ok: false, error: "instance is required" }, 400);
    }
    // .first() (name not schema-unique); unknown name -> clean 404, never run on null.
    const instanceId = await ctx.runQuery(
      internal.instanceSync.instanceIdByName,
      { name },
    );
    if (instanceId === null) {
      return apiJson({ ok: false, error: `unknown instance: ${name}` }, 404);
    }
    const result = await ctx.runAction(internal.instanceSync.runInstanceSync, {
      instanceId,
    });
    await ctx.runMutation(internal.observability.recordEvent, {
      kind: "api.call",
      direction: "inbound",
      principalType: "service",
      principalId: principal.id,
      roleKey: principal.roleKey,
      route: "/api/v1/instances/sync",
      method: "POST",
      status: 200, // the API call + action ran; the sync outcome is in `status` below
      latencyMs: Date.now() - startedAt,
    });
    return apiJson({
      ok: true,
      status: result.status,
      agents: result.agents,
      detail: SYNC_STATUS_DETAIL[result.status],
    });
  }),
});

// NON-INTERACTIVE instance provisioning (key-authed; instances.provision — the
// `provisioner` service role, plus admin through the wildcard). The scripted twin
// of the admin "Ajouter une instance" form, for a control plane that orders a new
// gateway and has its installer bind it to Atrium with no admin at a browser.
//
// It registers the instance and hands back its per-bridge secret ONCE — the only
// thing the installer must place on the new host, since the bridge then
// self-configures from Convex (bridgeAuth.resolveBridgeInstanceBySecretHash
// returns the gateway config against that secret).
//
// It grants NOTHING: no agent enabled, no user or group access. A provisioned
// instance is invisible until an admin curates it, exactly like a hand-created
// one — see instanceProvision.ts for why that parity is the isolation contract.
//
// REPLAY-SAFE by construction: the instance is resolved BY NAME and patched (never
// blind-inserted, which is how a retried create would fork the routing key), and
// the bridge secret is minted only when ABSENT (a replayed mint would lock out the
// bridge already installed with the old one). A second pass therefore reports
// `unchanged` / `existing` and writes nothing.
http.route({
  path: "/api/v1/instances/provision",
  method: "POST",
  handler: httpAction(async (ctx, request) => {
    const startedAt = Date.now();
    const authResult = await authenticateApiKey(ctx, request);
    if (!authResult.ok) {
      return apiJson({ ok: false, error: authResult.error }, authResult.status);
    }
    const { principal } = authResult;
    const trace = async (status: number, meta?: string): Promise<void> => {
      await ctx.runMutation(internal.observability.recordEvent, {
        kind: "api.call",
        direction: "inbound",
        principalType: "service",
        principalId: principal.id,
        roleKey: principal.roleKey,
        route: "/api/v1/instances/provision",
        method: "POST",
        status,
        latencyMs: Date.now() - startedAt,
        meta,
      });
    };
    if (!principalHasPermission(principal, PERMISSIONS.INSTANCES_PROVISION)) {
      await trace(403);
      return apiJson(
        { ok: false, error: "missing permission: instances.provision" },
        403,
      );
    }

    let body: Record<string, unknown>;
    try {
      body = (await request.json()) as Record<string, unknown>;
    } catch {
      await trace(400);
      return apiJson({ ok: false, error: "invalid JSON body" }, 400);
    }
    const reject = async (error: string) => {
      await trace(400);
      return apiJson({ ok: false, error }, 400);
    };
    if (body === null || typeof body !== "object" || Array.isArray(body)) {
      return await reject("body must be an object");
    }
    // A field the caller sends and we silently ignore is how a control plane
    // ships a bug that survives for months — every one is rejected loudly.
    const allowed = new Set([
      "name",
      "gatewayUrl",
      "kind",
      "displayName",
      "bridgeUrl",
      "gatewayVersion",
      "gatewayHttpUrl",
      "transport",
      "authMode",
      "personScopes",
      "rotateBridgeSecret",
      "stageBridgeSecret",
    ]);
    const unknown = Object.keys(body)
      .filter((key) => !allowed.has(key))
      .sort();
    if (unknown.length > 0) {
      return await reject(`unsupported field: ${unknown[0]}`);
    }
    const str = (key: string): string | null | undefined | "bad" => {
      const raw = body[key];
      if (raw === undefined) return undefined;
      if (raw === null) return null;
      return typeof raw === "string" ? raw : "bad";
    };
    const name = body.name;
    const gatewayUrl = body.gatewayUrl;
    if (typeof name !== "string" || name.trim().length === 0) {
      return await reject("name is required");
    }
    if (typeof gatewayUrl !== "string" || gatewayUrl.trim().length === 0) {
      return await reject("gatewayUrl is required");
    }
    const kind = body.kind === undefined ? "openclaw" : body.kind;
    if (kind !== "openclaw" && kind !== "hermes") {
      return await reject("kind must be 'openclaw' or 'hermes'");
    }
    const optional: Record<string, string | null | undefined> = {};
    for (const key of [
      "displayName",
      "bridgeUrl",
      "gatewayVersion",
      "gatewayHttpUrl",
    ]) {
      const value = str(key);
      if (value === "bad")
        return await reject(`${key} must be a string or null`);
      optional[key] = value;
    }
    // Kind-discriminated: `transport` is meaningless for OpenClaw (the schema says
    // it is ignored), and the gateway-version/media overrides are OpenClaw's.
    // Accepting them for the wrong kind would have the caller believe a setting
    // took effect when nothing reads it.
    let transport: "ws" | "rest" | null | undefined;
    if (body.transport !== undefined && body.transport !== null) {
      if (kind !== "hermes") {
        return await reject("transport applies to kind 'hermes' only");
      }
      if (body.transport !== "ws" && body.transport !== "rest") {
        return await reject("transport must be 'ws' or 'rest'");
      }
      transport = body.transport;
    } else if (body.transport === null) {
      transport = null;
    }
    if (kind === "hermes") {
      for (const key of ["gatewayVersion", "gatewayHttpUrl"]) {
        if (body[key] !== undefined && body[key] !== null) {
          return await reject(`${key} applies to kind 'openclaw' only`);
        }
      }
    }
    let authMode: "token" | "trusted-proxy" | undefined;
    if (body.authMode !== undefined) {
      if (body.authMode !== "token" && body.authMode !== "trusted-proxy") {
        return await reject("authMode must be 'token' or 'trusted-proxy'");
      }
      authMode = body.authMode;
    }
    let personScopes: "capped" | "full" | undefined;
    if (body.personScopes !== undefined) {
      if (body.personScopes !== "capped" && body.personScopes !== "full") {
        return await reject("personScopes must be 'capped' or 'full'");
      }
      personScopes = body.personScopes;
    }
    if (
      kind === "hermes" &&
      (authMode !== undefined || personScopes !== undefined)
    ) {
      return await reject("authMode and personScopes apply to kind 'openclaw' only");
    }
    if (personScopes !== undefined && authMode !== "trusted-proxy") {
      return await reject("personScopes requires authMode 'trusted-proxy'");
    }
    const rotate = body.rotateBridgeSecret;
    if (rotate !== undefined && typeof rotate !== "boolean") {
      return await reject("rotateBridgeSecret must be a boolean");
    }
    const stage = body.stageBridgeSecret;
    if (stage !== undefined && typeof stage !== "boolean") {
      return await reject("stageBridgeSecret must be a boolean");
    }
    if (stage === true && rotate === true) {
      return await reject("bridge_rotation_modes_conflict");
    }

    let result;
    try {
      result = await ctx.runAction(
        internal.instanceProvision.provisionInstance,
        {
          name,
          gatewayUrl,
          displayName: optional.displayName,
          bridgeUrl: optional.bridgeUrl,
          gatewayVersion: optional.gatewayVersion,
          gatewayHttpUrl: optional.gatewayHttpUrl,
          kind,
          transport,
          authMode,
          personScopes,
          rotateBridgeSecret: rotate,
          stageBridgeSecret: stage,
          principalId: principal.id,
        },
      );
    } catch (err) {
      // The named refusals are the caller's fault (4xx); anything else is ours.
      const known: Record<string, number> = {
        instance_name_ambiguous: 409,
        instance_name_sweeping: 409,
        invalid_instance_name: 400,
        gatewayUrl_required: 400,
        bridge_rotation_requires_existing_instance: 409,
        bridge_rotation_requires_one_secret: 409,
        bridge_rotation_pending: 409,
        bridge_rotation_secret_collision: 409,
        bridge_rotation_modes_conflict: 400,
      };
      // Convex decorates/redacts messages across function calls, but preserves
      // application error data. Only allowlisted codes may cross this boundary.
      const code = err instanceof ConvexError ? err.data : err instanceof Error ? err.message : undefined;
      const message = typeof code === "string" && Object.hasOwn(known, code)
        ? code : "provision_failed";
      const status = known[message] ?? 500;
      await trace(status, JSON.stringify({ error: message }));
      return apiJson({ ok: false, error: message }, status);
    }
    // The trace carries the OUTCOME, not just "200": this is the attribution
    // trail for a minted bridge secret, which `auditLog` cannot hold (it requires
    // a signed-in user). Names and verdicts only — never the plaintext.
    await trace(
      200,
      JSON.stringify({
        instance: result.name,
        outcome: result.outcome,
        bridgeSecret: result.bridgeSecret,
      }),
    );
    return apiJson({
      ok: true,
      instance: result.name,
      outcome: result.outcome,
      bridgeSecret: result.bridgeSecret,
      ...(result.rotationId !== undefined ? { rotationId: result.rotationId } : {}),
      // Returned ONCE, at the call that mints it. A replay gets `existing` and no
      // plaintext — correct, because the installed bridge already holds it.
      ...(result.plaintext !== undefined
        ? {
            secret: result.plaintext,
            prefix: result.prefix,
            lastFour: result.lastFour,
          }
        : {}),
    });
  }),
});

// A staged rotation is owned by the authenticated provisioner and exact instance.
// Neither route accepts a caller-supplied principal, credential, or arbitrary phase.
for (const operation of ["seal", "retire"] as const) {
  const path = `/api/v1/instances/bridge-secret/${operation}`;
  http.route({
    path,
    method: "POST",
    handler: httpAction(async (ctx, request) => {
      const startedAt = Date.now();
      const auth = await authenticateApiKey(ctx, request);
      if (!auth.ok) return apiJson({ ok: false, error: auth.error }, auth.status);
      const { principal } = auth;
      const trace = async (status: number): Promise<void> => {
        await ctx.runMutation(internal.observability.recordEvent, {
          kind: "api.call", direction: "inbound", principalType: "service",
          principalId: principal.id, roleKey: principal.roleKey, route: path,
          method: "POST", status, latencyMs: Date.now() - startedAt,
        });
      };
      const refuse = async (error: string, status: number) => {
        await trace(status);
        return apiJson({ ok: false, error }, status);
      };
      if (!principalHasPermission(principal, PERMISSIONS.INSTANCES_PROVISION)) {
        return await refuse("missing permission: instances.provision", 403);
      }
      let body: unknown;
      try { body = await request.json(); }
      catch { return await refuse("invalid JSON body", 400); }
      if (body === null || typeof body !== "object" || Array.isArray(body)) {
        return await refuse("body must be an object", 400);
      }
      const fields = body as Record<string, unknown>;
      if (Object.keys(fields).some((key) => key !== "name" && key !== "rotationId") ||
          typeof fields.name !== "string" || fields.name.trim().length === 0 ||
          typeof fields.rotationId !== "string" || !/^[A-Za-z0-9_-]{16,128}$/.test(fields.rotationId)) {
        return await refuse("expected name and rotationId only", 400);
      }
      try {
        const status = await ctx.runMutation(internal.instanceProvision.advanceBridgeSecretRotation, {
          name: fields.name, rotationId: fields.rotationId, principalId: principal.id, operation,
        });
        await trace(200);
        return apiJson({ ok: true, status });
      } catch (error) {
        const code = error instanceof ConvexError ? error.data : undefined;
        const message = typeof code === "string" ? code : "bridge_rotation_failed";
        const known = new Set(["bridge_rotation_not_found", "bridge_rotation_not_sealed", "bridge_rotation_drift"]);
        return await refuse(known.has(message) ? message : "bridge_rotation_failed", known.has(message) ? 409 : 500);
      }
    }),
  });
}

// Enroll the gateway-side credential bundle after the instance exists and before
// its bridge is deployed. The request is key-authenticated, provider-discriminated,
// bounded, and exact: no partial bundle or unknown field can create a half-working
// bridge. Plaintext exists only in this action invocation; the called action stores
// AES-256-GCM envelopes and returns field names plus an idempotency outcome.
http.route({
  path: "/api/v1/instances/credentials",
  method: "POST",
  handler: httpAction(async (ctx, request) => {
    const startedAt = Date.now();
    const authResult = await authenticateApiKey(ctx, request);
    if (!authResult.ok) {
      return apiJson({ ok: false, error: authResult.error }, authResult.status);
    }
    const { principal } = authResult;
    const trace = async (status: number, meta?: string): Promise<void> => {
      await ctx.runMutation(internal.observability.recordEvent, {
        kind: "api.call",
        direction: "inbound",
        principalType: "service",
        principalId: principal.id,
        roleKey: principal.roleKey,
        route: "/api/v1/instances/credentials",
        method: "POST",
        status,
        latencyMs: Date.now() - startedAt,
        meta,
      });
    };
    if (!principalHasPermission(principal, PERMISSIONS.INSTANCES_PROVISION)) {
      await trace(403);
      return apiJson(
        { ok: false, error: "missing permission: instances.provision" },
        403,
      );
    }

    let raw: string;
    try {
      raw = await request.text();
    } catch {
      await trace(400);
      return apiJson({ ok: false, error: "invalid request body" }, 400);
    }
    if (new TextEncoder().encode(raw).byteLength > 128 * 1024) {
      await trace(413);
      return apiJson({ ok: false, error: "request body is too large" }, 413);
    }
    let decoded: unknown;
    try {
      decoded = JSON.parse(raw);
    } catch {
      await trace(400);
      return apiJson({ ok: false, error: "invalid JSON body" }, 400);
    }
    const reject = async (error: string) => {
      await trace(400);
      return apiJson({ ok: false, error }, 400);
    };
    if (
      typeof decoded !== "object" ||
      decoded === null ||
      Array.isArray(decoded)
    ) {
      return await reject("invalid JSON body");
    }
    const body = decoded as Record<string, unknown>;
    const unknown = Object.keys(body).filter(
      (key) => !["name", "kind", "credentials", "recoverUnpairedDeviceId"].includes(key),
    );
    if (unknown.length > 0) {
      return await reject(`unsupported field: ${unknown.sort()[0]}`);
    }
    if (
      typeof body.name !== "string" ||
      body.name.trim().length === 0 ||
      body.name.trim().length > 256
    ) {
      return await reject("name is invalid");
    }
    if (body.kind !== "openclaw" && body.kind !== "hermes") {
      return await reject("kind must be 'openclaw' or 'hermes'");
    }
    if (
      body.recoverUnpairedDeviceId !== undefined &&
      (body.kind !== "openclaw" ||
        typeof body.recoverUnpairedDeviceId !== "string" ||
        !/^[0-9a-f]{64}$/.test(body.recoverUnpairedDeviceId))
    ) {
      return await reject("recoverUnpairedDeviceId is invalid");
    }
    if (
      typeof body.credentials !== "object" ||
      body.credentials === null ||
      Array.isArray(body.credentials)
    ) {
      return await reject("credentials must be an object");
    }
    const credentials = body.credentials as Record<string, unknown>;
    const expected = body.kind === "openclaw" ? ["token"] : ["apiKey"];
    const credentialKeys = Object.keys(credentials).sort();
    if (
      credentialKeys.length !== expected.length ||
      credentialKeys.some((key, index) => key !== expected[index])
    ) {
      return await reject(
        `credentials for ${body.kind} must define exactly ${expected.join(", ")}`,
      );
    }

    let actionCredentials: { token: string } | { apiKey: string };
    if (body.kind === "openclaw") {
      const token = credentials.token;
      if (
        typeof token !== "string" ||
        token.trim().length === 0 ||
        token.length > 8192
      ) {
        return await reject("credentials.token is invalid");
      }
      actionCredentials = { token };
    } else {
      const apiKey = credentials.apiKey;
      if (
        typeof apiKey !== "string" ||
        apiKey.trim().length === 0 ||
        apiKey.length > 8192
      ) {
        return await reject("credentials.apiKey is invalid");
      }
      actionCredentials = { apiKey };
    }

    try {
      const result = await ctx.runAction(
        internal.instanceCredentialProvision.enrollInstanceCredentials,
        {
          name: body.name,
          kind: body.kind,
          credentials: actionCredentials,
          ...(body.recoverUnpairedDeviceId === undefined
            ? {}
            : { recoverUnpairedDeviceId: body.recoverUnpairedDeviceId as string }),
        },
      );
      await trace(
        200,
        JSON.stringify({
          instance: result.name,
          outcome: result.outcome,
          fields: result.fields,
          recovery: body.recoverUnpairedDeviceId !== undefined,
        }),
      );
      return apiJson({ ok: true, ...result });
    } catch (error) {
      const message = error instanceof Error ? error.message : "";
      const known: Record<string, number> = {
        instance_not_found: 404,
        instance_name_ambiguous: 409,
        credential_state_ambiguous: 409,
        credential_state_changed: 409,
        credential_state_invalid: 409,
        credential_provenance_unknown: 409,
        instance_kind_changed: 409,
        instance_kind_mismatch: 409,
        credential_fields_invalid: 400,
        credential_recovery_invalid: 409,
      };
      const status = known[message] ?? 500;
      const publicError =
        status === 500 ? "credential_enrollment_failed" : message;
      await trace(status, JSON.stringify({ error: publicError }));
      return apiJson({ ok: false, error: publicError }, status);
    }
  }),
});

// NON-INTERACTIVE instance removal for the same narrowly scoped provisioner.
// The instance name is the immutable routing key. Deletion is idempotent when
// absent and refuses duplicate names rather than choosing an arbitrary row.
http.route({
  path: "/api/v1/instances/deprovision",
  method: "POST",
  handler: httpAction(async (ctx, request) => {
    const startedAt = Date.now();
    const authResult = await authenticateApiKey(ctx, request);
    if (!authResult.ok) {
      return apiJson({ ok: false, error: authResult.error }, authResult.status);
    }
    const { principal } = authResult;
    const trace = async (status: number, meta?: string): Promise<void> => {
      await ctx.runMutation(internal.observability.recordEvent, {
        kind: "api.call",
        direction: "inbound",
        principalType: "service",
        principalId: principal.id,
        roleKey: principal.roleKey,
        route: "/api/v1/instances/deprovision",
        method: "POST",
        status,
        latencyMs: Date.now() - startedAt,
        meta,
      });
    };
    if (!principalHasPermission(principal, PERMISSIONS.INSTANCES_PROVISION)) {
      await trace(403);
      return apiJson(
        { ok: false, error: "missing permission: instances.provision" },
        403,
      );
    }

    let body: unknown;
    try {
      body = await request.json();
    } catch {
      await trace(400);
      return apiJson({ ok: false, error: "invalid JSON body" }, 400);
    }
    if (typeof body !== "object" || body === null || Array.isArray(body)) {
      await trace(400);
      return apiJson({ ok: false, error: "invalid JSON body" }, 400);
    }
    const payload = body as Record<string, unknown>;
    const unknown = Object.keys(payload).filter((key) => key !== "name");
    if (unknown.length > 0) {
      await trace(400);
      return apiJson(
        { ok: false, error: `unsupported field: ${unknown.sort()[0]}` },
        400,
      );
    }
    if (typeof payload.name !== "string" || payload.name.trim().length === 0) {
      await trace(400);
      return apiJson({ ok: false, error: "name is required" }, 400);
    }

    try {
      const result = await ctx.runMutation(
        internal.instanceProvision.deprovisionInstance,
        { name: payload.name },
      );
      await trace(
        200,
        JSON.stringify({ instance: result.name, outcome: result.outcome }),
      );
      return apiJson({
        ok: true,
        instance: result.name,
        outcome: result.outcome,
      });
    } catch (error) {
      const ambiguous =
        error instanceof Error && error.message === "instance_name_ambiguous";
      const status = ambiguous ? 409 : 500;
      const publicError = ambiguous
        ? "instance_name_ambiguous"
        : "deprovision_failed";
      await trace(status, JSON.stringify({ error: publicError }));
      return apiJson({ ok: false, error: publicError }, status);
    }
  }),
});

// Diagnostic chat-state inspector (key-authed). Lets an operator debug a chat
// from the terminal: per-message lifecycle (status/runId/age/partCount) — the
// signal that exposes a stuck-streaming turn (status "streaming" + large age =
// the bridge never relayed finalize). Mirrors /api/v1/traces EXACTLY:
// authenticate -> require traces.read -> record an `api.call` trace -> return.
// METADATA ONLY (no message text) — chatStateInternal returns lengths/counts.
http.route({
  path: "/api/v1/chat-state",
  method: "GET",
  handler: httpAction(async (ctx, request) => {
    const startedAt = Date.now();
    const url = new URL(request.url);

    const authResult = await authenticateApiKey(ctx, request);
    if (!authResult.ok) {
      return apiJson({ ok: false, error: authResult.error }, authResult.status);
    }
    const { principal } = authResult;

    if (!principalHasPermission(principal, PERMISSIONS.TRACES_READ)) {
      await ctx.runMutation(internal.observability.recordEvent, {
        kind: "api.call",
        direction: "inbound",
        principalType: "service",
        principalId: principal.id,
        roleKey: principal.roleKey,
        route: "/api/v1/chat-state",
        method: "GET",
        status: 403,
        latencyMs: Date.now() - startedAt,
      });
      return apiJson(
        { ok: false, error: "missing permission: traces.read" },
        403,
      );
    }

    const chatId = strParam(url, "chatId");
    if (chatId === undefined) {
      return apiJson({ ok: false, error: "chatId required" }, 400);
    }
    // `parts=summary` returns the per-message aggregates WITHOUT the per-part
    // list. The list is what makes this route unusable on a real conversation —
    // a prod chat of 180 messages answered 414 KB, past the limits of the
    // clients that read it — while the question it is usually opened for
    // ("how much did this turn do, and did it repeat itself?") is answered by
    // `toolActivity`. Default stays FULL: a diagnostic route never quietly
    // returns less than it did yesterday.
    const partsMode = strParam(url, "parts");
    if (partsMode !== undefined && partsMode !== "full" && partsMode !== "summary") {
      return apiJson(
        { ok: false, error: "parts must be 'full' or 'summary'" },
        400,
      );
    }
    const state = await ctx.runQuery(internal.messages.chatStateInternal, {
      chatId,
      includeParts: partsMode !== "summary",
    });

    // SOC2 access log (CC6.1/CC7.2): WHO read WHICH chat + how much — non-PHI
    // counts only (detects a key scraping chatIds). No content in the trace.
    const auditMeta = state.ok
      ? JSON.stringify({
          messageCount: state.messageCount,
          stuckCount: state.stuckCount,
        })
      : JSON.stringify({ result: state.error });
    await ctx.runMutation(internal.observability.recordEvent, {
      kind: "api.call",
      direction: "inbound",
      principalType: "service",
      principalId: principal.id,
      roleKey: principal.roleKey,
      route: "/api/v1/chat-state",
      method: "GET",
      status: 200,
      chatId,
      latencyMs: Date.now() - startedAt,
      meta: auditMeta,
    });

    return apiJson(state);
  }),
});

// Feedback-report reader (key-authed): fetch one user-submitted report by its
// REFERENCE — the id the dialog shows after submit, made for sharing with
// support. Returns the FROZEN forensic snapshot (volunteered by the reporter
// for analysis) + survival flags; the report outlives its message/chat.
// Mirrors /api/v1/chat-state EXACTLY (authenticate -> traces.read -> audit ->
// return). The audit trace carries only the feedbackId, never content.
http.route({
  path: "/api/v1/feedback-report",
  method: "GET",
  handler: httpAction(async (ctx, request) => {
    const startedAt = Date.now();
    const url = new URL(request.url);
    const authResult = await authenticateApiKey(ctx, request);
    if (!authResult.ok) {
      return apiJson({ ok: false, error: authResult.error }, authResult.status);
    }
    const { principal } = authResult;
    // Readable with EITHER the metadata-read permission OR the support
    // permission: a custom support role holding only feedback.respond must be
    // able to read a report before replying (codex P3).
    if (
      !principalHasPermission(principal, PERMISSIONS.TRACES_READ) &&
      !principalHasPermission(principal, PERMISSIONS.FEEDBACK_RESPOND)
    ) {
      return apiJson(
        {
          ok: false,
          error: "missing permission: traces.read or feedback.respond",
        },
        403,
      );
    }
    const feedbackId = strParam(url, "feedbackId");
    if (feedbackId === undefined) {
      return apiJson({ ok: false, error: "feedbackId required" }, 400);
    }
    // Accept the env-tagged reference (`dev-<id>`) as well as the bare id: the
    // trailing id-like segment is authoritative (parseReference).
    const bareId = parseReference(feedbackId);
    let result;
    try {
      result = await ctx.runQuery(internal.feedback.readForApi, {
        feedbackId: (bareId ?? feedbackId) as Id<"feedback">,
      });
    } catch {
      // A malformed id must read as not-found, not a 500.
      result = { ok: false as const, error: "not_found" as const };
    }
    await ctx.runMutation(internal.observability.recordEvent, {
      kind: "api.call",
      direction: "inbound",
      principalType: "service",
      principalId: principal.id,
      roleKey: principal.roleKey,
      route: "/api/v1/feedback-report",
      method: "GET",
      status: result.ok ? 200 : 404,
      latencyMs: Date.now() - startedAt,
      meta: JSON.stringify({ feedbackId, found: result.ok }),
    });
    return apiJson(result, result.ok ? 200 : 404);
  }),
});

// Feedback-report LIST (key-authed): the meta/critic agent's inbox — open
// reports as references + metadata + the reporter's free-text comment. The
// comment is USER CONTENT, not metadata — so the whole inbox requires
// feedback.respond (the support permission), NOT the metadata-only
// traces.read (codex P1).
http.route({
  path: "/api/v1/feedback-reports",
  method: "GET",
  handler: httpAction(async (ctx, request) => {
    const startedAt = Date.now();
    const url = new URL(request.url);
    const authResult = await authenticateApiKey(ctx, request);
    if (!authResult.ok) {
      return apiJson({ ok: false, error: authResult.error }, authResult.status);
    }
    const { principal } = authResult;
    if (!principalHasPermission(principal, PERMISSIONS.FEEDBACK_RESPOND)) {
      return apiJson(
        { ok: false, error: "missing permission: feedback.respond" },
        403,
      );
    }
    const openOnly = strParam(url, "all") !== "true";
    const result = await ctx.runQuery(internal.feedback.listForApi, {
      openOnly,
    });
    await ctx.runMutation(internal.observability.recordEvent, {
      kind: "api.call",
      direction: "inbound",
      principalType: "service",
      principalId: principal.id,
      roleKey: principal.roleKey,
      route: "/api/v1/feedback-reports",
      method: "GET",
      status: 200,
      latencyMs: Date.now() - startedAt,
      meta: JSON.stringify({ count: result.reports.length, openOnly }),
    });
    return apiJson(result);
  }),
});

// Feedback-report REPLY (key-authed WRITE, permission feedback.respond): append
// a service reply to a report's thread — the owner is notified. The support
// loop of the meta/critic gateway agent.
http.route({
  path: "/api/v1/feedback-report/reply",
  method: "POST",
  handler: httpAction(async (ctx, request) => {
    const startedAt = Date.now();
    const authResult = await authenticateApiKey(ctx, request);
    if (!authResult.ok) {
      return apiJson({ ok: false, error: authResult.error }, authResult.status);
    }
    const { principal } = authResult;
    if (!principalHasPermission(principal, PERMISSIONS.FEEDBACK_RESPOND)) {
      return apiJson(
        { ok: false, error: "missing permission: feedback.respond" },
        403,
      );
    }
    let body: { feedbackId?: unknown; text?: unknown };
    try {
      const parsed: unknown = await request.json();
      // `null`/arrays/scalars are VALID JSON — reject before field access
      // turns a validation error into a 500 (codex P3).
      if (
        typeof parsed !== "object" ||
        parsed === null ||
        Array.isArray(parsed)
      ) {
        return apiJson({ ok: false, error: "invalid json body" }, 400);
      }
      body = parsed as typeof body;
    } catch {
      return apiJson({ ok: false, error: "invalid json body" }, 400);
    }
    if (
      typeof body.feedbackId !== "string" ||
      typeof body.text !== "string" ||
      body.text.trim().length === 0
    ) {
      return apiJson({ ok: false, error: "feedbackId and text required" }, 400);
    }
    let result;
    try {
      result = await ctx.runMutation(internal.feedback.replyForApi, {
        // Accept the env-tagged reference form as well as the bare id.
        feedbackId: (parseReference(body.feedbackId) ??
          body.feedbackId) as Id<"feedback">,
        text: body.text,
        // Display label: the role + a short principal id (no display name on
        // ServicePrincipal). The owner sees e.g. "agent (k7f2…)".
        authorLabel: `${principal.roleKey} (${principal.id.slice(0, 6)}…)`,
      });
    } catch {
      result = { ok: false as const, error: "not_found" as const };
    }
    await ctx.runMutation(internal.observability.recordEvent, {
      kind: "api.call",
      direction: "inbound",
      principalType: "service",
      principalId: principal.id,
      roleKey: principal.roleKey,
      route: "/api/v1/feedback-report/reply",
      method: "POST",
      status: result.ok ? 200 : 404,
      latencyMs: Date.now() - startedAt,
      // Audit: the reference + reply LENGTH only — never the text.
      meta: JSON.stringify({
        feedbackId: body.feedbackId,
        textLen: body.text.length,
        ok: result.ok,
      }),
    });
    return apiJson(result, result.ok ? 200 : 404);
  }),
});

// Feedback-report CLOSE/resolve (key-authed WRITE, permission feedback.respond).
// Idempotent; an optional note rides the thread so the owner sees why.
http.route({
  path: "/api/v1/feedback-report/close",
  method: "POST",
  handler: httpAction(async (ctx, request) => {
    const startedAt = Date.now();
    const authResult = await authenticateApiKey(ctx, request);
    if (!authResult.ok) {
      return apiJson({ ok: false, error: authResult.error }, authResult.status);
    }
    const { principal } = authResult;
    if (!principalHasPermission(principal, PERMISSIONS.FEEDBACK_RESPOND)) {
      return apiJson(
        { ok: false, error: "missing permission: feedback.respond" },
        403,
      );
    }
    let body: { feedbackId?: unknown; note?: unknown };
    try {
      const parsed: unknown = await request.json();
      if (
        typeof parsed !== "object" ||
        parsed === null ||
        Array.isArray(parsed)
      ) {
        return apiJson({ ok: false, error: "invalid json body" }, 400);
      }
      body = parsed as typeof body;
    } catch {
      return apiJson({ ok: false, error: "invalid json body" }, 400);
    }
    if (typeof body.feedbackId !== "string" || body.feedbackId.length === 0) {
      return apiJson({ ok: false, error: "feedbackId required" }, 400);
    }
    if (body.note !== undefined && typeof body.note !== "string") {
      return apiJson({ ok: false, error: "note must be a string" }, 400);
    }
    let result;
    try {
      result = await ctx.runMutation(internal.feedback.closeForApi, {
        // Accept the env-tagged reference form as well as the bare id.
        feedbackId: (parseReference(body.feedbackId) ??
          body.feedbackId) as Id<"feedback">,
        resolvedBy: `${principal.roleKey} (${principal.id.slice(0, 6)}…)`,
        note: body.note,
      });
    } catch {
      result = { ok: false as const, error: "not_found" as const };
    }
    await ctx.runMutation(internal.observability.recordEvent, {
      kind: "api.call",
      direction: "inbound",
      principalType: "service",
      principalId: principal.id,
      roleKey: principal.roleKey,
      route: "/api/v1/feedback-report/close",
      method: "POST",
      status: result.ok ? 200 : 404,
      latencyMs: Date.now() - startedAt,
      meta: JSON.stringify({ feedbackId: body.feedbackId, ok: result.ok }),
    });
    return apiJson(result, result.ok ? 200 : 404);
  }),
});

// Gateway compaction HISTORY for one chat's session (key-authed, Inc 3 of the
// gateway-observability initiative). LAZY: the ONLY caller of the gateway's
// `sessions.compaction.list` — never on the turn path. Mirrors /api/v1/chat-state
// EXACTLY (authenticate -> traces.read -> audit trace -> return). CONTENT-FREE by
// construction: the bridge drops each checkpoint's stored summary (conversation
// content); only reasons/timestamps/token counts cross this API.
http.route({
  path: "/api/v1/compaction-history",
  method: "GET",
  handler: httpAction(async (ctx, request) => {
    const startedAt = Date.now();
    const url = new URL(request.url);

    const authResult = await authenticateApiKey(ctx, request);
    if (!authResult.ok) {
      return apiJson({ ok: false, error: authResult.error }, authResult.status);
    }
    const { principal } = authResult;

    if (!principalHasPermission(principal, PERMISSIONS.TRACES_READ)) {
      await ctx.runMutation(internal.observability.recordEvent, {
        kind: "api.call",
        direction: "inbound",
        principalType: "service",
        principalId: principal.id,
        roleKey: principal.roleKey,
        route: "/api/v1/compaction-history",
        method: "GET",
        status: 403,
        latencyMs: Date.now() - startedAt,
      });
      return apiJson(
        { ok: false, error: "missing permission: traces.read" },
        403,
      );
    }

    const chatId = strParam(url, "chatId");
    if (chatId === undefined) {
      return apiJson({ ok: false, error: "chatId required" }, 400);
    }
    const history = await ctx.runAction(
      internal.agentFiles.compactionHistoryInternal,
      { chatId },
    );

    // Status mapping (codex P2: a gateway outage must never read as "chat not
    // found"): not_found -> 404, no_agent -> 409, retired (the gateway keeps no
    // such history, OpenClaw 2026.9.6+) -> 410, upstream failure -> 502.
    const status = history.ok
      ? 200
      : history.code === "not_found"
        ? 404
        : history.code === "no_agent"
          ? 409
          : history.code === "retired"
            ? 410
            : 502;

    // SOC2 access log (CC6.1/CC7.2): WHO read WHICH chat's compaction history —
    // counts only, no content in the trace.
    await ctx.runMutation(internal.observability.recordEvent, {
      kind: "api.call",
      direction: "inbound",
      principalType: "service",
      principalId: principal.id,
      roleKey: principal.roleKey,
      route: "/api/v1/compaction-history",
      method: "GET",
      status,
      chatId,
      latencyMs: Date.now() - startedAt,
      meta: JSON.stringify(
        history.ok ? { count: history.count } : { result: history.error },
      ),
    });

    return apiJson(history, status);
  }),
});

// Heartbeat summary (key-authed) so an OpenClaw heartbeat learns whether
// anomalies appeared -> can self-repair. Mirrors /api/v1/traces:
// authenticate -> require anomalies.read -> record an `api.call` trace -> return.
http.route({
  path: "/api/v1/heartbeat",
  method: "GET",
  handler: httpAction(async (ctx, request) => {
    const startedAt = Date.now();

    const authResult = await authenticateApiKey(ctx, request);
    if (!authResult.ok) {
      return apiJson({ ok: false, error: authResult.error }, authResult.status);
    }
    const { principal } = authResult;

    if (!principalHasPermission(principal, PERMISSIONS.ANOMALIES_READ)) {
      await ctx.runMutation(internal.observability.recordEvent, {
        kind: "api.call",
        direction: "inbound",
        principalType: "service",
        principalId: principal.id,
        roleKey: principal.roleKey,
        route: "/api/v1/heartbeat",
        method: "GET",
        status: 403,
        latencyMs: Date.now() - startedAt,
      });
      return apiJson(
        { ok: false, error: "missing permission: anomalies.read" },
        403,
      );
    }

    const heartbeat = await ctx.runQuery(
      internal.anomalies.heartbeatInternal,
      {},
    );

    await ctx.runMutation(internal.observability.recordEvent, {
      kind: "api.call",
      direction: "inbound",
      principalType: "service",
      principalId: principal.id,
      roleKey: principal.roleKey,
      route: "/api/v1/heartbeat",
      method: "GET",
      status: 200,
      latencyMs: Date.now() - startedAt,
    });

    return apiJson({ ok: true, heartbeat });
  }),
});

// Query OpenClaw via the bridge (key-authed). Mirrors /api/v1/traces:
// authenticate -> require openclaw.query -> validate body -> record an
// `api.call` trace -> run the action. The trace is recorded status 200 (the
// request was authed + handled) even when the bridge is unconfigured/unreachable
// — the bridge outcome rides in the body ({ ok:false, reason }) so a no-op never
// feeds the API-error-ratio anomaly detector.
http.route({
  path: "/api/v1/openclaw/query",
  method: "POST",
  handler: httpAction(async (ctx, request) => {
    const startedAt = Date.now();

    const authResult = await authenticateApiKey(ctx, request);
    if (!authResult.ok) {
      return apiJson({ ok: false, error: authResult.error }, authResult.status);
    }
    const { principal } = authResult;

    if (!principalHasPermission(principal, PERMISSIONS.OPENCLAW_QUERY)) {
      await ctx.runMutation(internal.observability.recordEvent, {
        kind: "api.call",
        direction: "inbound",
        principalType: "service",
        principalId: principal.id,
        roleKey: principal.roleKey,
        route: "/api/v1/openclaw/query",
        method: "POST",
        status: 403,
        latencyMs: Date.now() - startedAt,
      });
      return apiJson(
        { ok: false, error: "missing permission: openclaw.query" },
        403,
      );
    }

    // Parse + validate the body AFTER the permission check.
    let body: unknown;
    try {
      body = await request.json();
    } catch {
      return apiJson({ ok: false, error: "invalid JSON body" }, 400);
    }
    const b = (body ?? {}) as Record<string, unknown>;
    const question = typeof b.question === "string" ? b.question : undefined;
    const payload = b.payload;
    if (question === undefined && payload === undefined) {
      return apiJson(
        { ok: false, error: "body requires question:string and/or payload" },
        400,
      );
    }

    // An httpAction CAN runAction. The action degrades gracefully (never throws)
    // when the bridge env is unset/unreachable -> { ok:false, reason }.
    const result = await ctx.runAction(internal.openclaw.queryOpenClaw, {
      question,
      payload,
    });

    // Record the call as handled (200) regardless of the bridge outcome (see the
    // route comment): a graceful bridge no-op must not inflate the error ratio.
    await ctx.runMutation(internal.observability.recordEvent, {
      kind: "api.call",
      direction: "inbound",
      principalType: "service",
      principalId: principal.id,
      roleKey: principal.roleKey,
      route: "/api/v1/openclaw/query",
      method: "POST",
      status: 200,
      latencyMs: Date.now() - startedAt,
    });

    // 200 envelope; the bridge result (including ok:false/reason) rides inside.
    return apiJson(result);
  }),
});

// ===========================================================================
// SSE / streamable-HTTP transport (Plan B Phase 2) — the live token stream as a
// STANDARD Server-Sent-Events response, so the frontend can consume it with a
// standard streaming runtime (Vercel AI SDK / fetch-stream). Convex stays the
// entry point + durable store; this only changes the live-delivery transport.
// See openclaw-notes/docs/atrium/convex-http-streaming-transport.md.
//
// GET /api/v1/message-stream?messageId=<id>
//   Auth: the USER's Convex identity (propagated into streamPoll's runQuery), which
//         must REACH the chat — owner or participant (IDOR enforced in streamPoll).
//         NOT the /api/v1 service key.
//   Resume: the `Last-Event-ID` request header carries the last seq seen (else 0); the
//           stream replays from there (seq is 1-based, so a fresh 0 reads the first chunk).
//   Events: `id:<seq> data:{kind,text}` per chunk; one `event:final data:{text}` with the
//           authoritative final text (immune to the chunk GC race); then `event:done`.
// ===========================================================================
const SSE_POLL_MS = 100;
// Self-imposed max lifetime of one SSE connection. A longer turn is fine: the client
// reconnects with `Last-Event-ID` and resumes from the cursor. Bounds an orphaned poller
// if the consumer-cancel signal is ever missed.
const SSE_MAX_MS = 5 * 60 * 1000;
// The frontend fetch-streams this from a DIFFERENT origin than the Convex `.site`
// host, with `Authorization` + `Last-Event-ID` headers — non-simple headers, so the
// browser sends an OPTIONS preflight and requires `Access-Control-Allow-*` on EVERY
// response (incl. 400/403, else the browser hides the error). No cookies (Bearer
// token), so reflecting the Origin without `Allow-Credentials` is safe.
function sseCors(request: Request): Record<string, string> {
  return {
    "Access-Control-Allow-Origin": request.headers.get("Origin") ?? "*",
    "Access-Control-Allow-Methods": "GET, OPTIONS",
    "Access-Control-Allow-Headers":
      "Authorization, Last-Event-ID, Content-Type",
    "Access-Control-Max-Age": "86400",
    Vary: "Origin",
  };
}
http.route({
  path: "/api/v1/message-stream",
  method: "OPTIONS",
  handler: httpAction(
    async (_ctx, request) =>
      new Response(null, { status: 204, headers: sseCors(request) }),
  ),
});
http.route({
  path: "/api/v1/message-stream",
  method: "GET",
  handler: httpAction(async (ctx, request) => {
    const cors = sseCors(request);
    const url = new URL(request.url);
    const messageIdRaw = url.searchParams.get("messageId");
    if (!messageIdRaw) {
      return new Response("messageId query param required", {
        status: 400,
        headers: cors,
      });
    }
    const messageId = messageIdRaw as Id<"messages">;
    const lastEventId = request.headers.get("Last-Event-ID");
    let cursor = lastEventId ? Number.parseInt(lastEventId, 10) : 0;
    if (!Number.isFinite(cursor) || cursor < 0) cursor = 0;

    // First poll up-front: validates auth + chat access (streamPoll throws on a
    // missing/forbidden message) BEFORE we commit to a 200 streaming response.
    let poll: {
      chunks: {
        seq: number;
        kind: "append" | "replace";
        text: string;
        recTimingId?: string;
      }[];
      status: string;
      finalText?: string;
    };
    try {
      poll = await ctx.runQuery(internal.stream.streamPoll, {
        messageId,
        afterSeq: cursor,
      });
    } catch {
      return new Response("forbidden", { status: 403, headers: cors });
    }

    const enc = new TextEncoder();
    // `cancelled` is set when the consumer disconnects/reconnects (the ReadableStream's
    // cancel() fires) — without it the poll loop would keep hitting streamPoll every
    // SSE_POLL_MS for an abandoned connection (orphaned pollers pile up on flaky
    // networks). `deadline` is the belt-and-suspenders bound (Codex review).
    let cancelled = false;
    const deadline = Date.now() + SSE_MAX_MS;
    const stream = new ReadableStream({
      async start(controller) {
        const emit = (p: typeof poll) => {
          if (cancelled) return;
          for (const c of p.chunks) {
            // recTimingId rides the chunk ONLY during a recording (Phase 5: the client
            // stamps t4 at this receipt to close segment C on the SSE leg).
            const data =
              c.recTimingId !== undefined
                ? { kind: c.kind, text: c.text, recTimingId: c.recTimingId }
                : { kind: c.kind, text: c.text };
            controller.enqueue(
              enc.encode(`id: ${c.seq}\ndata: ${JSON.stringify(data)}\n\n`),
            );
            cursor = c.seq;
          }
        };
        emit(poll);
        // Tail the chunk log until the turn is terminal AND fully drained (the final
        // chunks persist briefly past finalize until their GC runs). Stop early on
        // client disconnect (cancelled) or the max-lifetime deadline.
        while (
          !cancelled &&
          Date.now() < deadline &&
          (poll.status === "streaming" || poll.chunks.length > 0)
        ) {
          await new Promise((r) => setTimeout(r, SSE_POLL_MS));
          if (cancelled) break;
          try {
            poll = await ctx.runQuery(internal.stream.streamPoll, {
              messageId,
              afterSeq: cursor,
            });
          } catch {
            break; // message deleted / access lost mid-stream — end gracefully
          }
          emit(poll);
        }
        // Only signal a clean end (final + done) when the TURN actually ended. On a
        // disconnect or the deadline mid-stream we just close; the client reconnects
        // with Last-Event-ID and resumes.
        if (!cancelled && poll.status !== "streaming") {
          try {
            if (poll.finalText !== undefined) {
              controller.enqueue(
                enc.encode(
                  `event: final\ndata: ${JSON.stringify({ text: poll.finalText })}\n\n`,
                ),
              );
            }
            controller.enqueue(enc.encode(`event: done\ndata: {}\n\n`));
          } catch {
            /* consumer already gone */
          }
        }
        try {
          controller.close();
        } catch {
          /* already closed/cancelled */
        }
      },
      cancel() {
        cancelled = true; // consumer disconnected — stop polling
      },
    });
    return new Response(stream, {
      headers: {
        ...cors,
        "Content-Type": "text/event-stream; charset=utf-8",
        // no-STORE (not no-cache): this stream carries message TEXT (content/PHI), so no
        // browser/intermediary cache may store it — matches apiJson's no-store (Codex review).
        "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff",
        Connection: "keep-alive",
      },
    });
  }),
});

// INLINE WIDGETS — one widget document, for a reader who may read it
// (convex/widgets.ts authorizeWidgetView: the chat is reachable AND the view is one of
// that message's widget parts; the gateway's own RPC scopes nothing). Same cross-origin
// shape as the message stream: Bearer token, no cookies, preflighted.
function widgetCors(request: Request): Record<string, string> {
  return {
    "Access-Control-Allow-Origin": request.headers.get("Origin") ?? "*",
    "Access-Control-Allow-Methods": "GET, OPTIONS",
    "Access-Control-Allow-Headers": "Authorization, Content-Type",
    "Access-Control-Max-Age": "86400",
    Vary: "Origin",
  };
}
http.route({
  path: "/api/v1/widget-view",
  method: "OPTIONS",
  handler: httpAction(
    async (_ctx, request) =>
      new Response(null, { status: 204, headers: widgetCors(request) }),
  ),
});
http.route({
  path: "/api/v1/widget-view",
  method: "GET",
  handler: httpAction(async (ctx, request) => {
    const cors = widgetCors(request);
    const fail = (status: number, code: string) =>
      new Response(JSON.stringify({ error: { code } }), {
        status,
        headers: { ...cors, "Content-Type": "application/json", "Cache-Control": "no-store" },
      });
    const url = new URL(request.url);
    const chatId = url.searchParams.get("chatId");
    const messageId = url.searchParams.get("messageId");
    const viewId = url.searchParams.get("viewId");
    if (!chatId || !messageId || !viewId) return fail(400, "invalid");
    let auth: WidgetViewAuthorization;
    try {
      auth = await ctx.runQuery(internal.widgets.authorizeWidgetView, {
        chatId,
        messageId,
        viewId,
      });
    } catch {
      // Not signed in, inactive, or the chat is not theirs to read.
      return fail(403, "forbidden");
    }
    if (!auth.ok) return fail(auth.reason === "invalid" ? 400 : 404, auth.reason);
    // Per reader, per minute: every render of a conversation fetches each of its
    // widgets, and each miss costs the gateway a read (the bridge also caches and
    // bounds concurrency — providers/openclaw/canvas-view.ts).
    const rate = await ctx.runMutation(internal.apiRateLimit.checkApiRateLimit, {
      principalId: `widget-view:${auth.userId}`,
      limit: WIDGET_VIEW_RATE_PER_MINUTE,
    });
    if (!rate.allowed) return fail(429, "rate_limited");
    const out = await relayWidgetView({
      bridgeUrl: auth.bridgeUrl,
      sharedSecret: process.env.BRIDGE_SHARED_SECRET,
      instanceName: auth.instanceName,
      viewId,
      fetchImpl: fetch,
    });
    if (!out.ok) return fail(out.status, out.code);
    return new Response(out.html, {
      status: 200,
      headers: { ...cors, ...WIDGET_VIEW_DOCUMENT_HEADERS },
    });
  }),
});

export default http;
