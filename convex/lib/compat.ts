// Bridge version/compat helpers (pure, ctx-free).
//
// The bridge's unauthenticated GET /capabilities gained ADDITIVE fields
// (protocolVersion 2): `bridgeVersion`, `protocolVersion`, a CompatManifest
// (per-provider supportedRange / validatedVersions / capability->minVersion)
// and per-live-session capability `targets`. These helpers defensively
// normalize that NETWORK body (every field validated; an OLD bridge without
// the new fields normalizes to compat:null — the frontend has a legacy policy
// for that) and derive the /api/v1/compat summary. Pure + ctx-free so the
// poller, the queries, the HTTP route and the unit tests share one
// implementation (same idiom as bridgeHealth.normalizeTarget).

/** One stored capability target (per instance, deduped from the bridge's
 *  per-session entries). Non-secret: names, versions, capability booleans. */
export type CompatTarget = {
  instanceName: string;
  provider: string; // "openclaw" | "hermes" | future — free string (fwd-compat)
  gatewayVersion: string | null;
  capabilities: Record<string, boolean>;
  versionBeyondValidated: boolean;
  /** The operator attests THIS instance's gateway image carries the attachment fix.
   *  Absent on a pre-this-release bridge, read as NOT attested (fail closed). */
  attachmentFixAttested?: boolean;
  /** The serving bridge's env rehydration default (stamped by the poller). */
  rehydrationDefault?: boolean | null;
  turnSessionEcho?: boolean | null;
};

/** The normalized, storable projection of a /capabilities response body. */
export type NormalizedCapabilities = {
  bridgeVersion: string | null;
  /** Build-time truths (image env, frozen by CI): the stamped version + git sha.
   *  null on a pre-0.19.3 bridge. A buildVersion differing from bridgeVersion
   *  means the deployed container is not the build it claims. */
  buildVersion: string | null;
  buildRevision: string | null;
  /** The bridge's env-level rehydration default (OPENCLAW_REHYDRATION kill-switch;
   *  null on pre-feature bridges = assume enabled). */
  rehydrationDefault: boolean | null;
  /** The bridge echoes turn session keys (deterministic summarize correlation).
   *  null = pre-feature bridge. */
  turnSessionEcho: boolean | null;
  protocolVersion: number | null;
  /** CompatManifest verbatim (bounded), or null = legacy bridge / bad shape. */
  compat: unknown;
  /** Protocol-contract section (vendored schema version + coverage matrix +
   *  runtime drift), bounded; null = pre-0.23 bridge. */
  protocol: BridgeProtocolInfo | null;
  targets: CompatTarget[];
}

/** One drift shape: how often the bridge saw it and, from a bridge that reports them, when
 *  it FIRST and LAST did (epoch ms, the bridge's clock) — what tells a live sample from a
 *  leftover. The two times travel together or not at all. */
export type DriftShape = {
  shape: string;
  count: number;
  firstAt?: number;
  lastAt?: number;
};

/** The bridge's protocol-contract self-description (see the bridge's
 *  protocol-drift.ts): all fields defensive-parsed + size-bounded here. */
export type BridgeProtocolInfo = {
  vendoredVersion: string;
  coverage: {
    handled: number;
    ignored: number;
    gaps: number;
    gapList: string[];
  } | null;
  drift: DriftShape[];
  /** Drift observations the BRIDGE could not name (its tracked-shape cap). 0 on a bridge
   *  that predates the field — absence is not zero drift, but it is all we can say. */
  driftOverflow: number;
  /** Named shapes THIS boundary refused to store (its own list cap). */
  driftTruncated: number;
};

/** A provider's support window as read from the CompatManifest. */
export type ProviderSupport = {
  range: { min: string; maxValidated: string } | null;
  validatedVersions: string[];
  /** Versions inside the range the manifest marks DEFECTIVE, mapped to the reason
   *  (bridge/src/compat.ts `knownBrokenVersions`). Absent on a legacy manifest. */
  knownBrokenVersions?: Record<string, string>;
  /** The CONTINUOUS defect window `[from, fixedIn)` the bridge quarantines on. The
   *  named list above is the published releases; this is what makes the verdict agree
   *  with the bridge for the pre-releases and the versions between them (codex). */
  brokenVersionWindow?: { from: string; fixedIn: string; why: string };
  /** Intervals UNDER the ceiling that no bench run covers, `(after, before)` with both
   *  ends exclusive (bridge/src/compat.ts `unvalidatedWindows`). A version inside one is
   *  judged as it was while beyond the ceiling: frozen at `after`, flagged not validated.
   *  Absent on a manifest from a bridge that predates the field. */
  unvalidatedWindows?: UnvalidatedWindow[];
};

export type UnvalidatedWindow = { after: string; before: string; why: string };

/** How many windows this boundary will read off a manifest. The shipped manifest has
 *  one; the bound is for a body that came over the network. */
const UNVALIDATED_WINDOWS_MAX = 16;

/** Read `unvalidatedWindows` defensively: an entry is kept only when both bounds PARSE
 *  and are ordered, so a malformed one can neither widen nor fake an interval. */
function readUnvalidatedWindows(raw: unknown): UnvalidatedWindow[] {
  if (!Array.isArray(raw)) return [];
  const out: UnvalidatedWindow[] = [];
  for (const entry of raw.slice(0, UNVALIDATED_WINDOWS_MAX)) {
    const o = entry as { after?: unknown; before?: unknown; why?: unknown } | null;
    if (typeof o?.after !== "string" || typeof o.before !== "string") continue;
    const order = compareVersions(o.after, o.before);
    if (order === null || order >= 0) continue;
    out.push({
      after: o.after,
      before: o.before,
      why: typeof o.why === "string" ? o.why.slice(0, 300) : "",
    });
  }
  return out;
}

/** The never-benched interval this version falls in, or null (both bounds exclusive).
 *  The bridge's `unvalidatedWindowFor`, over a manifest read off the network. */
export function unvalidatedWindowFor(
  support: Pick<ProviderSupport, "unvalidatedWindows">,
  version: string | null,
): UnvalidatedWindow | null {
  if (version === null || parseVersion(version) === null) return null;
  for (const w of support.unvalidatedWindows ?? []) {
    const low = compareVersions(version, w.after);
    const high = compareVersions(version, w.before);
    if (low !== null && high !== null && low > 0 && high < 0) return w;
  }
  return null;
}

/** The /api/v1/compat response payload (minus the `ok` envelope). */
export type CompatSummary = {
  bridge: {
    version: string | null;
    protocolVersion: number | null;
    supported: { openclaw: ProviderSupport };
  };
  // Snapshot freshness/health — so a key-authed reader (the observer API) can
  // tell a FRESH poll from a stale last-good one, and a successful poll from a
  // preserved-on-failure one, WITHOUT UI access. `reachable:false` keeps the
  // last-good `instances`; `fetchedAt` is the timestamp of the LAST poll attempt
  // (success or failure). Null only when no poll has ever run.
  reachable: boolean | null;
  lastError: string | null;
  fetchedAt: number | null;
  instances: Array<{
    instanceName: string;
    provider: string;
    gatewayVersion: string | null;
    withinSupport: boolean;
    versionBeyondValidated: boolean;
    /** The CONFIGURED media transport for this instance — `gateway-http`, `shared-fs`,
     *  `off` — read from its own configuration, which is what a dispatch carries.
     *
     *  Named `configured` because it is not a promise about a given turn: the media
     *  quarantine can force `off` for a dispatch, and a bridge can withhold the media
     *  instruction on a gateway version it distrusts (codex). What an operator needs to
     *  answer "can this instance deliver a file at all" is this value; what happened on
     *  one turn is a trace question.
     *
     *  Null when nothing is configured: UNKNOWN, never a default. Reading an absence as a
     *  default is how an operator answer becomes a guess — the guess that kept two
     *  production reports open for eleven days. */
    configuredMediaMode: string | null;
  }>;
  /** Protocol-contract section: the bridge's vendored schema surface + the LIVE
   *  drift (payload field names the gateway emits that this bridge build does
   *  not know, with occurrence counts). Field NAMES only — never values, never
   *  conversation content (SOC2). Null on a legacy bridge that reports none.
   *  Exposed so the observer API / MCP can diagnose "N unknown field(s)"
   *  without UI access. */
  protocol: BridgeProtocolInfo | null;
};

const str = (x: unknown): string | null => (typeof x === "string" ? x : null);

// The manifest is stored verbatim under v.any(); bound it so a drifted/bloated
// bridge response can never balloon the singleton doc toward the 1MB doc limit.
const COMPAT_MANIFEST_MAX_CHARS = 64 * 1024;

/** STRICT parse of a gateway version ("2026.6.5", or a pre-release like
 *  "2026.7.1-beta.2"): EXACTLY three dot-separated non-negative integers with
 *  an optional semver-style `-<tag>` suffix; null otherwise. Mirrors the
 *  bridge's parseVersion (src/compat.ts) so the BridgeTab support badge can
 *  never contradict the capabilities the bridge actually resolved — both sides
 *  fail CLOSED on the same inputs. */
export function parseVersion(
  version: string,
): { nums: number[]; pre: string | null } | null {
  // Pre-release tag = dot-separated NON-EMPTY alphanumeric identifiers
  // (semver); mirrors the bridge parser exactly.
  const m =
    /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/.exec(version);
  if (!m) return null;
  return {
    nums: [m[1], m[2], m[3]].map((p) => Number.parseInt(p as string, 10)),
    pre: m[4] ?? null,
  };
}

/** Semver-style pre-release tag comparison (dot-separated identifiers:
 *  numeric compare when both numeric, numeric < alphanumeric, shorter wins). */
function comparePrerelease(a: string, b: string): number {
  const as = a.split(".");
  const bs = b.split(".");
  for (let i = 0; i < Math.max(as.length, bs.length); i++) {
    const x = as[i];
    const y = bs[i];
    if (x === undefined) return -1;
    if (y === undefined) return 1;
    const nx = /^\d+$/.test(x) ? Number.parseInt(x, 10) : null;
    const ny = /^\d+$/.test(y) ? Number.parseInt(y, 10) : null;
    if (nx !== null && ny !== null) {
      if (nx !== ny) return nx - ny;
    } else if (nx !== null) {
      return -1;
    } else if (ny !== null) {
      return 1;
    } else {
      const c = x < y ? -1 : x > y ? 1 : 0;
      if (c !== 0) return c;
    }
  }
  return 0;
}

/** Version comparison: numeric on the three parts; on a tie a PRE-RELEASE
 *  orders BEFORE its release (2026.7.1-beta.2 < 2026.7.1), semver-style.
 *  Returns null when either side is unparseable (fail closed). */
export function compareVersions(a: string, b: string): number | null {
  const pa = parseVersion(a);
  const pb = parseVersion(b);
  if (pa === null || pb === null) return null;
  for (let i = 0; i < 3; i++) {
    const d = (pa.nums[i] as number) - (pb.nums[i] as number);
    if (d !== 0) return d;
  }
  if (pa.pre === null && pb.pre === null) return 0;
  if (pa.pre === null) return 1;
  if (pb.pre === null) return -1;
  return comparePrerelease(pa.pre, pb.pre);
}

/** Is `gatewayVersion` within the provider's support window? Fail CLOSED: an
 *  unknown version, an unparseable version, or a provider with no published
 *  range (e.g. hermes today) is NOT "within support". Versions ABOVE
 *  maxValidated are still within support (supported-but-unvalidated — that
 *  nuance rides on the separate `versionBeyondValidated` flag). */
/** The support verdict for ONE version: inside the range AND not a version the
 *  manifest marks defective. Raising the ceiling over a broken release put it back
 *  inside the interval, and the interval alone then answered "supported" on the API
 *  and the MCP while the admin badge said "defective" — two surfaces, two verdicts
 *  (codex P2). One function now answers for both. */
export function supportedVersion(
  support: Pick<ProviderSupport, "range" | "knownBrokenVersions" | "brokenVersionWindow">,
  version: string | null | undefined,
): boolean {
  if (typeof version === "string" && brokenVersionReason(support, version) !== null) {
    return false;
  }
  return withinSupport(support.range, version ?? null);
}

/** WHY this version is defective, or null. The named releases first (their own wording
 *  reaches the operator), then the CONTINUOUS window — which is the predicate the bridge
 *  enforces, so an exact list here answered "supported" for `2026.9.1-beta.1` while the
 *  bridge was withholding file delivery on it (codex). Same bounds as
 *  `mediaDeliveryPoisonReason`: numeric triple at the low end so a pre-release of the
 *  first affected version counts, full comparison at the high end so pre-releases of the
 *  fixed version do too. */
/** Fold a second bridge's manifest into the first: defects UNION, range NEWEST.
 *
 *  The poller keeps the first non-null manifest it meets. During a rollout that can be
 *  the OLD bridge, whose manifest predates `brokenVersionWindow` — and every target,
 *  including those reported by the NEW bridge, is then judged without it: the API says
 *  "supported" for a version the new bridge is quarantining, decided by nothing but the
 *  order the URLs were polled (codex). Merging is one-directional on purpose: a defect
 *  ANY reachable bridge knows about is kept, never dropped, and nothing else is copied.
 *  Two things merge, for the same reason — the answer must not depend on which URL
 *  answered first. Defect knowledge is UNIONED (a defect any bridge knows about is
 *  kept), and `supportedRange` takes the HIGHEST `maxValidated`: keeping the first
 *  bridge's ceiling meant an old one polled first badged a 2026.9.1 target "beyond
 *  validated" while the API called it validated — the same target, two verdicts
 *  (codex). Nothing else is copied. */
/** Must the media-delivery instruction be WITHHELD for this instance?
 *
 *  The bridge already refuses it, but only a bridge carrying that guard. During a
 *  rollout the dispatch can still land on an older one, which would inject the contract
 *  on a stock 2026.8.x gateway and destroy the session (codex). Deciding here — before
 *  the endpoint is chosen — closes that: the dispatch config goes out with
 *  `mediaMode: "off"`, which EVERY bridge generation already honours.
 *
 *  Fail closed on absence: a target with no version, or from a bridge too old to
 *  publish the attestation, is quarantined rather than assumed safe. */
export function mediaQuarantineReason(
  compat: unknown,
  provider: string,
  target: { gatewayVersion: string | null } | null,
  /** From the INSTANCE row (`config.attachmentFixAttested`), never from the poll: the
   *  attestation is an AUTHORIZATION, and /capabilities is unauthenticated. */
  attested?: boolean,
): string | null {
  if (provider !== "openclaw") return null;
  // The admin's own decision, first.
  if (attested === true) return null;
  // Everything else is quarantined — and the answer is an ENVELOPE, not a refusal
  // (`withMediaQuarantine`): `mediaMode: "off"` for whoever cannot check, plus the real
  // mode for a bridge that can. Convex therefore never has to know which generation, or
  // which POD behind a Service, will answer this POST; it also never has to trust a
  // version reading from the previous poll, which a rollback invalidates instantly
  // (codex). The bridge that CAN check does so against the live connection.
  return (
    "the serving bridge is asked to prove, at send time, that its gateway is not one " +
    "where a delivered file poisons the session"
  );
}

/** The releases on which a DELIVERED FILE poisons the session, as `[from, fixedIn)`.
 *
 *  Mirrors `ATTACHMENT_POISON_WINDOW` in bridge/src/compat.ts, and `compat.test.ts`
 *  pins the two together by reading that file — Convex must be able to answer without a
 *  manifest at all (before the first poll, or from a bridge that predates the field),
 *  and a value it cannot state itself is a value it cannot fail closed on. */
export const ATTACHMENT_POISON_WINDOW = {
  from: "2026.8.1",
  fixedIn: "2026.9.1",
  why: "a delivered file poisons the session: every later turn fails in transcript-transform (upstream #135747)",
} as const;

/** Does `next` validate FURTHER than `base`? Unparseable or missing ceilings never
 *  win — an unreadable range must not raise the bar. */
/** The union of two `validatedVersions` lists, sorted, or undefined when neither is a
 *  list. A version benched by ANY reachable bridge was benched. */
function unionValidated(
  a: unknown,
  b: unknown,
): { validatedVersions: string[] } | undefined {
  const list = (x: unknown) =>
    Array.isArray(x) ? x.filter((v): v is string => typeof v === "string") : null;
  const la = list(a);
  const lb = list(b);
  if (la === null && lb === null) return undefined;
  const merged = [...new Set([...(la ?? []), ...(lb ?? [])])].sort(
    (x, y) => compareVersions(x, y) ?? x.localeCompare(y),
  );
  return { validatedVersions: merged };
}

/** The UNION of two defect windows: lowest `from`, highest `fixedIn`.
 *
 *  Copying the incoming one only when the base had none left the FIRST polled bridge
 *  deciding between two windows that both exist — a narrower one could then hide a
 *  wider one, and 2026.9.1 kept its media because of URL order (codex). A window is a
 *  claim about which releases are broken; two claims merge by taking the widest, and an
 *  unparseable bound never narrows anything. */
function unionWindow(
  a: unknown,
  b: unknown,
): { from: string; fixedIn: string; why: string } | undefined {
  const norm = (w: unknown) => {
    const o = w as { from?: unknown; fixedIn?: unknown; why?: unknown } | undefined;
    return typeof o?.from === "string" &&
      typeof o.fixedIn === "string" &&
      typeof o.why === "string" &&
      parseVersion(o.from) !== null &&
      parseVersion(o.fixedIn) !== null
      ? { from: o.from, fixedIn: o.fixedIn, why: o.why }
      : undefined;
  };
  const x = norm(a);
  const y = norm(b);
  if (x === undefined) return y;
  if (y === undefined) return x;
  const from = (compareVersions(y.from, x.from) ?? 0) < 0 ? y.from : x.from;
  const fixedIn = (compareVersions(y.fixedIn, x.fixedIn) ?? 0) > 0 ? y.fixedIn : x.fixedIn;
  return { from, fixedIn, why: x.why };
}

function higherCeiling(base: unknown, next: unknown): boolean {
  const b = (base as { maxValidated?: unknown } | undefined)?.maxValidated;
  const n = (next as { maxValidated?: unknown } | undefined)?.maxValidated;
  // PARSE both before choosing. Testing only the type let an unreadable ceiling win
  // over a missing one, and made a valid ceiling lose to an unreadable base — the
  // outcome then depended on polling order again, on input that comes off the network
  // (codex). A readable ceiling always beats an unreadable or absent one; an unreadable
  // one never wins; two readable ones compare.
  const pn = typeof n === "string" ? parseVersion(n) : null;
  if (pn === null) return false;
  const pb = typeof b === "string" ? parseVersion(b) : null;
  if (pb === null) return true;
  const cmp = compareVersions(n as string, b as string);
  return cmp !== null && cmp > 0;
}

export function mergeDefectAwareness(base: unknown, next: unknown): unknown {
  if (typeof base !== "object" || base === null) return next;
  if (typeof next !== "object" || next === null) return base;
  const bp = (base as { providers?: unknown }).providers;
  const np = (next as { providers?: unknown }).providers;
  if (typeof bp !== "object" || bp === null || typeof np !== "object" || np === null) {
    return base;
  }
  const providers: Record<string, unknown> = { ...(bp as Record<string, unknown>) };
  for (const [name, entry] of Object.entries(np as Record<string, unknown>)) {
    if (typeof entry !== "object" || entry === null) continue;
    const e = entry as { knownBrokenVersions?: unknown; brokenVersionWindow?: unknown };
    const existing = providers[name];
    const b = (typeof existing === "object" && existing !== null ? existing : {}) as {
      knownBrokenVersions?: Record<string, unknown>;
      brokenVersionWindow?: unknown;
    };
    const mergedNames = {
      ...(typeof e.knownBrokenVersions === "object" && e.knownBrokenVersions !== null
        ? (e.knownBrokenVersions as Record<string, unknown>)
        : {}),
      // The base wins on a version BOTH name: same defect, its own wording.
      ...(typeof b.knownBrokenVersions === "object" && b.knownBrokenVersions !== null
        ? b.knownBrokenVersions
        : {}),
    };
    const baseRange = (b as { supportedRange?: unknown }).supportedRange;
    const nextRange = (entry as { supportedRange?: unknown }).supportedRange;
    // A provider absent from the base is copied WHOLE: dropping it lost its
    // capabilities entirely when it appeared only on the second-polled bridge (codex).
    if (typeof existing !== "object" || existing === null) {
      providers[name] = entry;
      continue;
    }
    const window = unionWindow(b.brokenVersionWindow, e.brokenVersionWindow);
    // When the incoming bridge validates FURTHER, its range AND the evidence that goes
    // with it win together: keeping the old `validatedVersions` and `capabilities`
    // beside a raised ceiling announced support the old reading never earned.
    const takeNext = higherCeiling(baseRange, nextRange);
    // The never-benched intervals describe ONE ceiling and travel with it: a raised
    // ceiling kept without its intervals would call validated the very versions its
    // bridge excludes, and intervals kept under another bridge's ceiling would describe
    // a range nobody published. So they come from whichever side's range is kept.
    const { unvalidatedWindows: baseWindows, ...existingRest } = existing as {
      unvalidatedWindows?: unknown;
    } & Record<string, unknown>;
    const keptWindows = takeNext
      ? (entry as { unvalidatedWindows?: unknown }).unvalidatedWindows
      : baseWindows;
    providers[name] = {
      ...existingRest,
      ...(Array.isArray(keptWindows) ? { unvalidatedWindows: keptWindows } : {}),
      ...(takeNext
        ? {
            supportedRange: nextRange,
            ...((entry as { capabilities?: unknown }).capabilities !== undefined
              ? { capabilities: (entry as { capabilities?: unknown }).capabilities }
              : {}),
          }
        : {}),
      // `validatedVersions` is evidence, so it UNIONS: every version either bridge
      // benched really was benched, whichever answered the poll first.
      ...(unionValidated(
        (b as { validatedVersions?: unknown }).validatedVersions,
        (entry as { validatedVersions?: unknown }).validatedVersions,
      ) ?? {}),
      ...(Object.keys(mergedNames).length > 0
        ? { knownBrokenVersions: mergedNames }
        : {}),
      ...(window !== undefined ? { brokenVersionWindow: window } : {}),
    };
  }
  return { ...(base as Record<string, unknown>), providers };
}

export function brokenVersionReason(
  support: Pick<ProviderSupport, "knownBrokenVersions" | "brokenVersionWindow">,
  version: string,
): string | null {
  const named = support.knownBrokenVersions?.[version];
  if (named !== undefined) return named;
  const w = support.brokenVersionWindow;
  if (w === undefined) return null;
  const v = parseVersion(version);
  const from = parseVersion(w.from);
  if (v === null || from === null) return null;
  // Low end on the numeric triple ONLY, so a pre-release of the first affected version
  // counts as inside; high end on the full comparison, so pre-releases of the fixed
  // version do too. Identical bounds to the bridge's `mediaDeliveryPoisonReason`.
  let belowWindow = false;
  for (let i = 0; i < 3; i++) {
    const d = (v.nums[i] as number) - (from.nums[i] as number);
    if (d !== 0) {
      belowWindow = d < 0;
      break;
    }
  }
  const high = compareVersions(version, w.fixedIn);
  if (high === null || belowWindow || high >= 0) return null;
  return w.why;
}

export function withinSupport(
  range: { min: string; maxValidated: string } | null,
  gatewayVersion: string | null,
): boolean {
  if (range === null || gatewayVersion === null) return false;
  const cmp = compareVersions(gatewayVersion, range.min);
  return cmp !== null && cmp >= 0;
}

/** A storable capability-record key (Convex record keys must be non-empty
 *  ASCII not starting with "$" or "_"). */
function storableKey(key: string): boolean {
  if (key.length === 0) return false;
  if (key.startsWith("$") || key.startsWith("_")) return false;
  // eslint-disable-next-line no-control-regex
  return /^[\x20-\x7e]+$/.test(key);
}

/** Flatten ONE target from the bridge /capabilities JSON. Defensive: the body
 *  came over the network, so validate every field; null on a bad shape. Drops
 *  the per-session fields (key/agentId) we do not store. */
export function normalizeCompatTarget(raw: unknown): CompatTarget | null {
  if (typeof raw !== "object" || raw === null) return null;
  const o = raw as Record<string, unknown>;
  const instanceName = str(o.instanceName);
  const provider = str(o.provider);
  if (instanceName === null || provider === null) return null;
  const capabilities: Record<string, boolean> = {};
  if (typeof o.capabilities === "object" && o.capabilities !== null) {
    for (const [k, val] of Object.entries(
      o.capabilities as Record<string, unknown>,
    )) {
      if (typeof val === "boolean" && storableKey(k)) capabilities[k] = val;
    }
  }
  return {
    instanceName,
    provider,
    gatewayVersion: str(o.gatewayVersion),
    capabilities,
    versionBeyondValidated: o.versionBeyondValidated === true,
    ...(o.attachmentFixAttested === true ? { attachmentFixAttested: true } : {}),

  };
}

/** Dedupe per-session targets down to ONE per instance. The bridge emits one
 *  entry per live session (deduped by canonical), but gatewayVersion +
 *  capabilities are per-INSTANCE facts: keep the first entry, upgrading to a
 *  later one only when it carries a gatewayVersion the kept one lacks. */
export function dedupeTargetsByInstance(
  targets: CompatTarget[],
): CompatTarget[] {
  const byInstance = new Map<string, CompatTarget>();
  for (const t of targets) {
    const cur = byInstance.get(t.instanceName);
    if (cur === undefined || (cur.gatewayVersion === null && t.gatewayVersion !== null)) {
      byInstance.set(t.instanceName, t);
    }
  }
  return [...byInstance.values()];
}

/** Bound the CompatManifest for storage: must be a plain JSON object and small
 *  enough that the singleton doc stays far from the 1MB limit; null otherwise.
 *  The JSON round-trip also strips non-Convex values (undefined/functions). */
export function boundCompatManifest(raw: unknown): unknown {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return null;
  try {
    const json = JSON.stringify(raw);
    if (typeof json !== "string" || json.length > COMPAT_MANIFEST_MAX_CHARS) {
      return null;
    }
    return JSON.parse(json) as unknown;
  } catch {
    return null;
  }
}

/** Normalize a whole /capabilities response body. BACKWARD SKEW: an old bridge
 *  (no bridgeVersion/protocolVersion/compat/targets) normalizes to nulls + an
 *  empty target list — the reader treats compat:null as "legacy bridge".
 *
 *  `servedInstance` (= the deployment's BRIDGE_INSTANCE_NAME) makes Convex the
 *  AUTHORITY on instance identity: the bridge reports the raw `gatewayVersion`
 *  of the single gateway it serves at the TOP LEVEL, and when no per-session
 *  target already covers the served instance, we SYNTHESIZE its target here —
 *  resolving capabilities from the manifest ourselves. This removes the bridge's
 *  need to echo OPENCLAW_INSTANCE_NAME for the version-gated UI to resolve (an
 *  idle bridge with no live session still yields the served instance's caps). */
// Bounds for the protocol section (a hostile/buggy bridge must not bloat the
// singleton doc): short strings, capped lists. The bridge's reserved budgets
// (protocol-drift.ts SENSOR_KINDS) sum to LESS than this cap, so every reserved row
// survives even with all of them saturated at once — a test there holds that sum
// against this number. The tier sort then keeps the sensor rows and truncates field
// drift, which is the intended precedence.
export const PROTOCOL_MAX_LIST = 100;
const PROTOCOL_MAX_STR = 120;
/** How many RAW drift entries this parse will even look at.
 *
 *  The stored list was capped, but the WORK was not: a bridge answering with a million
 *  entries had every one of them mapped, string-sliced and indexed into a Map before the
 *  cap applied, so the bound protected the document and not the poll that builds it.
 *  A bound that only applies after the expensive part is not a bound.
 *
 *  Larger than the stored cap on purpose: the fold hands this function the union of every
 *  polled bridge (up to PROTOCOL_MAX_LIST per bridge), and both the bridge's report and
 *  the fold arrive sorted by count, so the first entries are the loudest ones. The margin
 *  keeps deduplication from costing a stored slot in any realistic deployment. */
const PROTOCOL_MAX_RAW_DRIFT = 8 * PROTOCOL_MAX_LIST;

/** FNV-1a, 32 bits, hex. A DISAMBIGUATOR, not a security primitive: it only has to make
 *  two different names that share a long prefix land on different keys. */
function shortHash(s: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(16).padStart(8, "0");
}

/** Bound a shape name to PROTOCOL_MAX_STR **without merging distinct names**.
 *
 *  A plain `slice` made two different field names sharing their first 120 characters into
 *  one key. That was accounted for as a collision INSIDE a single parse — but the fold
 *  across bridges only ever sees keys, never originals, so two bridges each reporting one
 *  of the pair produced a single summed entry and `driftTruncated: 0`: a distinct unknown
 *  shape lost, silently, in the exact multi-bridge case the fold exists to preserve
 *  (raised in review). A suffix derived from the WHOLE name keeps them apart everywhere.
 *  The suffix is derived from a field NAME, which is already what this surface displays —
 *  no value, no content (SOC2). */
/** The bridge's reserved shape prefixes and their rank at this boundary — ONE table,
 *  read by the grammar (compat.ts, KNOWN_SHAPE_GRAMMAR) and by the sort below. Tier 0:
 *  a reader exception or a detector failure (a count of one on the day it matters);
 *  tier 1: what the gateway announces, or sends, that nobody classified; tier 2: field
 *  drift. A prefix present in the bridge (protocol-drift.ts, SENSOR_KINDS) and absent
 *  here ends in the blind `unnamedLast` counter — the failure this chain has produced
 *  before at exactly this hop. A test reads the bridge's table and holds this one to it. */
export const SENSOR_PREFIX_TIERS: readonly { prefix: string; tier: 0 | 1; suffix: "segment" | "exception" | "name" }[] = [
  // `suffix` names the grammar of what follows the prefix (compat.ts builds the regexes):
  // an error class (segment), an error class + site (exception), or a contained
  // wire name (name).
  { prefix: "«exception».", tier: 0, suffix: "exception" },
  { prefix: "«detector-failure».", tier: 0, suffix: "segment" },
  { prefix: "«unanticipated-event».", tier: 1, suffix: "name" },
  { prefix: "«unanticipated-capability».", tier: 1, suffix: "name" },
  { prefix: "«unanticipated-broadcast».", tier: 1, suffix: "name" },
];

function sensorFirst(shape: string): number {
  for (const { prefix, tier } of SENSOR_PREFIX_TIERS) if (shape.startsWith(prefix)) return tier;
  return 2;
}

function boundShapeName(shape: string): string {
  if (shape.length <= PROTOCOL_MAX_STR) return shape;
  return `${shape.slice(0, PROTOCOL_MAX_STR - 9)}…${shortHash(shape)}`;
}

/** Defensive parse of the /capabilities `protocol` section. null on any
 *  missing/foreign shape (pre-0.23 bridge). */
export function boundProtocolInfo(raw: unknown): BridgeProtocolInfo | null {
  if (typeof raw !== "object" || raw === null) return null;
  const o = raw as Record<string, unknown>;
  const vendored = str(o.vendoredVersion);
  if (vendored === null) return null;
  let coverage: BridgeProtocolInfo["coverage"] = null;
  if (typeof o.coverage === "object" && o.coverage !== null) {
    const c = o.coverage as Record<string, unknown>;
    // INTEGER, not merely finite. These are observation counts; `1.5 handled` is a
    // malformed payload, and accepting it printed a fractional tally in the operator
    // badge. Same rule as the drift counts below.
    const n = (v: unknown): number | null =>
      typeof v === "number" && Number.isInteger(v) && v >= 0 ? v : null;
    const handled = n(c.handled);
    const ignored = n(c.ignored);
    const gaps = n(c.gaps);
    if (handled !== null && ignored !== null && gaps !== null) {
      const gapList = (Array.isArray(c.gapList) ? c.gapList : [])
        .filter((g): g is string => typeof g === "string")
        .slice(0, PROTOCOL_MAX_LIST)
        .map((g) => g.slice(0, PROTOCOL_MAX_STR));
      coverage = { handled, ignored, gaps, gapList };
    }
  }
  const allRawDrift = Array.isArray(o.drift) ? o.drift : [];
  // BOUNDED BEFORE THE WALK (see PROTOCOL_MAX_RAW_DRIFT): the cap used to apply to the
  // stored list only, so a bridge could still make every poll map and index a million
  // entries. What is skipped here is counted as truncation like anything else.
  // A PLAIN PREFIX here, deliberately, and it was challenged: a bridge sending 800
  // ordinary drifts before its `«exception».` loses it at this cap, before `sensorFirst`
  // ever runs. Scanning further to rescue it was implemented and then REVERTED, because
  // it trades a real guard for a property that does not exist. The real guard is the one
  // the test below pins: a hostile bridge must not make every poll walk a million
  // entries, and finding a sensor shape at position 5000 means reading 5000 entries.
  // The property that does not exist: against a hostile bridge, priority buys nothing —
  // one that wants to hide a reader exception simply omits it. Priority protects an
  // HONEST bridge's scarce signal from its own noise, and an honest bridge sends at most
  // MAX_TRACKED_SHAPES + MAX_TRACKED_SENSOR_SHAPES entries, sensor-first, far inside this
  // cap. What is skipped here is counted as truncation like anything else.
  const rawDrift = allRawDrift.slice(0, PROTOCOL_MAX_RAW_DRIFT);
  const unread = allRawDrift.length - rawDrift.length;
  // The ORIGINAL name is kept alongside the truncated one. Truncating first and then
  // looking for duplicates made two IDENTICAL names look like a collision — the same
  // phantom loss as at the merge, one layer up. Only two DIFFERENT originals converging on
  // one key is a lost distinction.
  const drift = rawDrift
    .map((d): { shape: string; original: string; count: number; seen: Seen | null } | null => {
      if (typeof d !== "object" || d === null) return null;
      const e = d as Record<string, unknown>;
      const shape = typeof e.shape === "string" ? e.shape : null;
      // A NEGATIVE count is malformed, not zero. Clamping it to 0 kept the shape with an
      // "× 0" that reads as "observed never" — a claim the payload never made — and it
      // escaped the rejected tally too.
      // A FRACTIONAL count is malformed for the same reason and used to fail the same way:
      // accepted here as finite, then floored by `clampCount`, so `0.5` became the very
      // "× 0" the negative branch above exists to prevent — and, being kept, it never
      // reached the rejected tally either. An observation count is an integer.
      const count =
        typeof e.count === "number" && Number.isInteger(e.count) && e.count >= 0
          ? e.count
          : null;
      return shape !== null && count !== null
        ? { shape: boundShapeName(shape), original: shape, count, seen: seenOf(e) }
        : null;
    })
    .filter(
      (d): d is { shape: string; original: string; count: number; seen: Seen | null } =>
        d !== null,
    );
  // The SECOND half of a double silent loss. The bridge caps its tracked shapes and
  // reports how many it dropped; this side then sliced the list again and said nothing, so
  // an operator reading the badge saw a number that was short twice over for two different
  // reasons. Both are now named: `driftOverflow` is what the BRIDGE could not name,
  // `driftTruncated` is what THIS boundary refused to store.
  // The INCOMING count is carried, not recomputed from scratch. `boundProtocolInfo` runs
  // again on an already-merged document (summarizeCompat re-bounds it), and recomputing
  // from `drift.length` alone reset a merge's truncation to zero — the third loss became
  // silent again one function later, which is the whole defect this lot is about.
  // NO `isFinite` pre-filter. It ran BEFORE the clamp, so `Infinity` was rejected and
  // replaced by 0 — the clamp could never do the one thing it was added for (raised in
  // review, after I had already made this mistake once inside clampCount itself).
  const incomingTruncated =
    typeof o.driftTruncated === "number" ? clampCount(o.driftTruncated) : 0;
  // Re-clamped: a capped value plus the newly dropped entries can exceed the cap again.
  // A named shape DROPPED by this parse (malformed, or a non-finite count) is a loss like
  // any other: it counts, rather than disappearing between two green numbers.
  // Two DISTINCT shapes collapsing into one key is now prevented rather than accounted
  // for (`boundShapeName` disambiguates a truncated name by a suffix of the whole
  // original). The counter stays as the fail-safe for the residual case a 32-bit
  // disambiguator allows, and is counted here, at the only place the originals are still
  // visible — the fold downstream sees keys only.
  // …and their COUNTS are summed, not dropped with the duplicate. Keeping only the first
  // entry warned the operator of a collision and then under-reported the drift volume
  // behind it (raised in review): the distinction is what was lost, not the observations.
  const byShape = new Map<
    string,
    { count: number; originals: Set<string>; seen: Seen | null }
  >();
  for (const d of drift) {
    const entry = byShape.get(d.shape) ?? {
      count: 0,
      originals: new Set<string>(),
      seen: null,
    };
    entry.count = clampCount(entry.count + d.count);
    entry.originals.add(d.original);
    entry.seen = widenSeen(entry.seen, d.seen);
    byShape.set(d.shape, entry);
  }
  // A collision is a lost DISTINCTION: two different names now indistinguishable. The same
  // name twice is just the same shape twice, and reporting it as a loss would be the
  // phantom the merge layer was already corrected for.
  let collided = 0;
  for (const entry of byShape.values()) {
    collided += entry.originals.size - 1;
  }
  const deduped = [...byShape.entries()]
    .map(([shape, e]): DriftShape => ({ shape, count: e.count, ...(e.seen ?? {}) }))
    // …ordered BEFORE the slice below, and not left to the order the bridge happened to
    // send: a well-behaved bridge puts its sensor findings first, but this side does not
    // get to assume that, and a hundred ordinary drifts ahead of one `«exception».` used
    // to drop it here — before the fold's sort ever ran (raised in review).
    .sort(
      (x, y) =>
        sensorFirst(x.shape) - sensorFirst(y.shape) ||
        y.count - x.count ||
        (x.shape < y.shape ? -1 : x.shape > y.shape ? 1 : 0),
    );
  const rejected = Math.max(0, rawDrift.length - drift.length) + collided;
  const driftTruncated = clampCount(
    incomingTruncated +
      rejected +
      unread +
      Math.max(0, deduped.length - PROTOCOL_MAX_LIST),
  );
  const driftOverflow =
    typeof o.driftOverflow === "number" ? clampCount(o.driftOverflow) : 0;
  return {
    vendoredVersion: vendored.slice(0, PROTOCOL_MAX_STR),
    coverage,
    drift: deduped.slice(0, PROTOCOL_MAX_LIST),
    driftOverflow,
    driftTruncated,
  };
}

/**
 * Merge two bridges' protocol sections (multi-bridge deployments): drift is a
 * PER-BRIDGE runtime observation, so it must UNION across bridges (counts
 * summed per shape) — first-wins would hide a drifting instance behind an
 * aligned one. vendoredVersion/coverage keep the first bridge's values (one
 * image per deployment; a rolling-upgrade divergence is transient and does not
 * change the counts' meaning).
 *
 * The RESULT IS NOT BOUNDED (see `drift` below): pass the final value of the fold
 * through `boundProtocolInfo` before storing it.
 */
/** A loss counter, bounded and finite.
 *
 *  `Infinity` clamps UP to the cap, not down to zero. The first version returned 0 for any
 *  non-finite input — which reproduced the exact failure it was written to prevent: an
 *  overflowing sum became "nothing was dropped". Only NaN and negatives are meaningless,
 *  and those are the only inputs that yield 0. */
/** A drift shape's first/last sighting, VALIDATED: two non-negative integer epoch-ms values
 *  no later than a day past this server's clock, first ≤ last. Anything else is dropped as a
 *  PAIR — half a window, or a reversed one, is a claim the bridge did not make. */
type Seen = { firstAt: number; lastAt: number };
const SEEN_MAX_SKEW_MS = 24 * 60 * 60 * 1000;
function seenOf(e: Record<string, unknown> | DriftShape): Seen | null {
  const { firstAt, lastAt } = e as { firstAt?: unknown; lastAt?: unknown };
  const ok = (v: unknown): v is number =>
    typeof v === "number" &&
    Number.isInteger(v) &&
    v >= 0 &&
    v <= Date.now() + SEEN_MAX_SKEW_MS;
  return ok(firstAt) && ok(lastAt) && firstAt <= lastAt ? { firstAt, lastAt } : null;
}
function widenSeen(a: Seen | null, b: Seen | null): Seen | null {
  if (a === null) return b;
  if (b === null) return a;
  return { firstAt: Math.min(a.firstAt, b.firstAt), lastAt: Math.max(a.lastAt, b.lastAt) };
}

function clampCount(n: number): number {
  if (Number.isNaN(n) || n <= 0) return 0;
  if (!Number.isFinite(n)) return Number.MAX_SAFE_INTEGER;
  return Math.min(Math.floor(n), Number.MAX_SAFE_INTEGER);
}

function mergeProtocolInfo(
  a: BridgeProtocolInfo | null,
  b: BridgeProtocolInfo | null,
): BridgeProtocolInfo | null {
  if (a === null) return b;
  if (b === null) return a;
  // Counts are CLAMPED as they are summed. Two valid entries at `Number.MAX_VALUE` for the
  // same shape gave Infinity, which the next parse rejects as non-finite — so the SHAPE
  // itself vanished, with no counter naming the loss (raised in review). Same failure as
  // the two loss counters had, on the list they were meant to account for.
  const merged = new Map(a.drift.map((d) => [d.shape, clampCount(d.count)]));
  // WHEN, unioned like the counts: the earliest first sighting and the latest last one.
  const seenByShape = new Map<string, Seen | null>(a.drift.map((d) => [d.shape, seenOf(d)]));
  // A shape present on BOTH sides is the normal union — the same unknown field seen by two
  // bridges — and its counts are summed. It is NOT counted as a truncation collision.
  //
  // A correction of my own fix. A previous version counted every shared key as a
  // collision, which reported a loss for the most ordinary case there is: two bridges
  // seeing the same drift. A phantom loss on an operator badge is worse than a missed one
  // — it teaches people to ignore the number.
  //
  // This layer sees keys only, never the originals, so it could never distinguish "same
  // shape" from "two long names truncated alike" — which was a real, silent loss for
  // exactly the multi-bridge case this function exists to serve (raised in review). It is
  // fixed UPSTREAM, in `boundShapeName`: two different names can no longer produce one
  // key, so summing a shared key here is unambiguously a union.
  for (const d of b.drift) {
    merged.set(d.shape, clampCount((merged.get(d.shape) ?? 0) + d.count));
    seenByShape.set(d.shape, widenSeen(seenByShape.get(d.shape) ?? null, seenOf(d)));
  }
  // TOTAL order, not just by count. Ties kept `Map` insertion order, i.e. the order the
  // bridges happened to be polled in — so with more distinct shapes than the cap, which
  // ones an operator sees changed with the poll order, and a given shape could stay
  // invisible run after run. The name breaks the tie: same input set, same 100 kept.
  // SENSOR SHAPES FIRST, then by count. The bridge already orders its own report that
  // way — a reader exception is a count of 1 on the day it matters most — but this fold
  // re-sorted the UNION by count alone and undid it: 100 field drifts at ×2 from one
  // bridge put a single `«exception»` at ×1 from another in 101st place, where the bound
  // below turns it back into an anonymous `driftTruncated` (raised in review). The
  // priority has to be re-stated wherever the order is re-decided.
  //
  const all = [...merged.entries()]
    .map(([shape, count]): DriftShape => ({ shape, count, ...(seenByShape.get(shape) ?? {}) }))
    .sort(
      (x, y) =>
        sensorFirst(x.shape) - sensorFirst(y.shape) ||
        y.count - x.count ||
        (x.shape < y.shape ? -1 : x.shape > y.shape ? 1 : 0),
    );
  return {
    ...a,
    // NOT sliced here. Callers fold bridges SEQUENTIALLY (`acc = merge(acc, next)`), so
    // truncating at every step made the fold non-associative: a shape dropped from the
    // running accumulator because it was small at step 2 came back at step 3 with only the
    // LAST bridge's count, silently under-reported next to a badge that showed no loss for
    // it. The union is therefore carried whole and bounded ONCE, by `boundProtocolInfo`, on
    // the final value — which carries `driftTruncated` forward and adds what it drops.
    // Memory stays bounded: each operand is itself a bounded parse output, so the
    // accumulator holds at most PROTOCOL_MAX_LIST × (number of polled bridges) entries.
    drift: all,
    // The THIRD place the same loss happened. Two bridges' shapes union here and the
    // result was sliced silently, so merging could shorten a list nobody was told had
    // been shortened. Everything dropped — by either bridge's cap, by either side's
    // parse, or by the final bound — lands in one number an operator can read.
    // CLAMPED. Two payloads carrying `Number.MAX_VALUE` summed to Infinity, which the next
    // `boundProtocolInfo` rejects as non-finite and replaces with 0 — so a bridge could
    // make both counters DISAPPEAR by sending absurd ones. A cap keeps the number
    // meaningless-but-present rather than silently zero.
    driftOverflow: clampCount(a.driftOverflow + b.driftOverflow),
    driftTruncated: clampCount(a.driftTruncated + b.driftTruncated),
  };
}

/**
 * Fold every polled bridge's protocol section into the ONE value that gets stored.
 *
 * The cap lives here and nowhere else. `mergeProtocolInfo` deliberately returns an
 * unbounded union so the fold is associative, which leaves exactly one obligation —
 * bound the final value — and a poller that merged in a loop and stored the accumulator
 * could forget it. Making the whole fold a single call removes the chance: there is no
 * intermediate value for a caller to store.
 */
export function foldProtocolInfo(
  parts: Array<BridgeProtocolInfo | null>,
): BridgeProtocolInfo | null {
  let acc: BridgeProtocolInfo | null = null;
  for (const p of parts) acc = mergeProtocolInfo(acc, p);
  // `boundProtocolInfo` carries the incoming loss counters forward and adds whatever the
  // cap drops here, so nothing the fold accumulated is lost without a number naming it.
  return acc === null ? null : boundProtocolInfo(acc);
}

// docref: atrium#bridge.compat-manifest
export function normalizeCapabilitiesBody(
  raw: unknown,
  servedInstance?: string | null,
): NormalizedCapabilities {
  const o = (
    typeof raw === "object" && raw !== null ? raw : {}
  ) as Record<string, unknown>;
  const targetsRaw = Array.isArray(o.targets) ? o.targets : [];
  let targets = dedupeTargetsByInstance(
    targetsRaw
      .map(normalizeCompatTarget)
      .filter((t): t is CompatTarget => t !== null),
  );
  const compat = boundCompatManifest(o.compat);

  // Convex owns instance identity: attribute + resolve the served instance from
  // the bridge's top-level gateway version when no per-session target covers it.
  const topGatewayVersion = str(o.gatewayVersion);
  if (
    servedInstance &&
    topGatewayVersion !== null &&
    !targets.some((t) => t.instanceName === servedInstance)
  ) {
    // Provider is hardcoded "openclaw": the bridge is openclaw-only today (one
    // gateway per bridge). When Hermes lands (Phase 3), the bridge must report a
    // top-level provider alongside gatewayVersion and this reads it instead.
    const resolved = resolveCapabilitiesFromManifest(
      compat,
      "openclaw",
      topGatewayVersion,
    );
    // Only synthesize when the manifest actually resolved a capability table — a
    // legacy bridge (compat:null) yields none, so we leave it to the legacy policy
    // instead of inventing an all-false target.
    if (Object.keys(resolved.capabilities).length > 0) {
      targets = [
        ...targets,
        {
          instanceName: servedInstance,
          provider: "openclaw",
          gatewayVersion: topGatewayVersion,
          capabilities: resolved.capabilities,
          versionBeyondValidated: resolved.versionBeyondValidated,
        },
      ];
    }
  }

  return {
    bridgeVersion: str(o.bridgeVersion),
    buildVersion: str(o.buildVersion),
    buildRevision: str(o.buildRevision),
    rehydrationDefault:
      typeof o.rehydrationDefault === "boolean" ? o.rehydrationDefault : null,
    turnSessionEcho:
      typeof o.turnSessionEcho === "boolean" ? o.turnSessionEcho : null,
    protocolVersion:
      typeof o.protocolVersion === "number" ? o.protocolVersion : null,
    compat,
    protocol: boundProtocolInfo(o.protocol),
    targets,
  };
}

/** Read one provider's support window out of a stored CompatManifest.
 *  Defensive (the manifest is stored verbatim as v.any()): any missing/odd
 *  shape degrades to { range: null, validatedVersions: [] }. */
export function providerSupport(
  compat: unknown,
  provider: string,
): ProviderSupport {
  const none: ProviderSupport = {
    range: null,
    validatedVersions: [],
    knownBrokenVersions: {},
  };
  if (typeof compat !== "object" || compat === null) return none;
  const providers = (compat as Record<string, unknown>).providers;
  if (typeof providers !== "object" || providers === null) return none;
  const entry = (providers as Record<string, unknown>)[provider];
  if (typeof entry !== "object" || entry === null) return none;
  const e = entry as Record<string, unknown>;
  let range: ProviderSupport["range"] = null;
  if (typeof e.supportedRange === "object" && e.supportedRange !== null) {
    const r = e.supportedRange as Record<string, unknown>;
    const min = str(r.min);
    const maxValidated = str(r.maxValidated);
    if (min !== null && maxValidated !== null) range = { min, maxValidated };
  }
  const validatedVersions = Array.isArray(e.validatedVersions)
    ? e.validatedVersions.filter((x): x is string => typeof x === "string")
    : [];
  // Versions the manifest marks defective INSIDE the range (see ProviderCompat).
  const knownBrokenVersions: Record<string, string> = {};
  if (typeof e.knownBrokenVersions === "object" && e.knownBrokenVersions !== null) {
    for (const [v, why] of Object.entries(e.knownBrokenVersions as Record<string, unknown>)) {
      if (typeof why === "string" && why !== "") knownBrokenVersions[v] = why;
    }
  }
  const w = e.brokenVersionWindow as
    | { from?: unknown; fixedIn?: unknown; why?: unknown }
    | undefined;
  const brokenVersionWindow =
    typeof w?.from === "string" && typeof w.fixedIn === "string" && typeof w.why === "string"
      ? { from: w.from, fixedIn: w.fixedIn, why: w.why }
      : undefined;
  const unvalidatedWindows = readUnvalidatedWindows(e.unvalidatedWindows);
  return {
    range,
    validatedVersions,
    knownBrokenVersions,
    brokenVersionWindow,
    ...(unvalidatedWindows.length > 0 ? { unvalidatedWindows } : {}),
  };
}

/** Read a provider's capability->minVersion table out of a stored CompatManifest.
 *  Defensive (manifest is v.any()): any odd shape degrades to {}. */
export function providerCapabilityTable(
  compat: unknown,
  provider: string,
): Record<string, string> {
  if (typeof compat !== "object" || compat === null) return {};
  const providers = (compat as Record<string, unknown>).providers;
  if (typeof providers !== "object" || providers === null) return {};
  const entry = (providers as Record<string, unknown>)[provider];
  if (typeof entry !== "object" || entry === null) return {};
  const caps = (entry as Record<string, unknown>).capabilities;
  if (typeof caps !== "object" || caps === null) return {};
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(caps as Record<string, unknown>)) {
    if (typeof v === "string") out[k] = v;
  }
  return out;
}

/** Resolve a provider's capability table against a gateway version, from the
 *  stored CompatManifest. EXACT MIRROR of the bridge's resolveCapabilities
 *  (src/compat.ts) so Convex — which OWNS instance identity (BRIDGE_INSTANCE_NAME)
 *  — can attribute + resolve capabilities for the served instance itself, even
 *  when the bridge reports no per-session target. Policy (identical to the bridge):
 *   - provider with no published range: zero capabilities;
 *   - null/unparseable version: CONSERVATIVE floor — a capability is true only
 *     when its minVersion is AT OR BELOW the supported floor (`range.min`);
 *   - version below the floor: zero capabilities (unsupported as a whole);
 *   - version within range: true iff version >= its minVersion;
 *   - version beyond `maxValidated`: FROZEN at the maxValidated profile (the
 *     capabilities actually exercised, and no more) + `versionBeyondValidated`, which
 *     drives a user-visible banner;
 *   - version under the ceiling but inside an `unvalidatedWindows` interval: the same
 *     verdict, frozen at the validated version just below the interval.
 *  Both sides fail CLOSED on the same inputs (the `parseVersion` mirror guarantees it),
 *  and the agreement is now PINNED: bridge/test/fixtures/capability-policy.json is a
 *  single expectation table read by this suite and by the bridge's — the "EXACT MIRROR"
 *  claim above used to be a comment nothing checked. See bridge/src/compat.ts for why
 *  freezing replaced failing open (Olivier's decision, 2026-07-26). */
export function resolveCapabilitiesFromManifest(
  compat: unknown,
  provider: string,
  gatewayVersion: string | null,
): { capabilities: Record<string, boolean>; versionBeyondValidated: boolean } {
  const support = providerSupport(compat, provider);
  const range = support.range;
  if (range === null) return { capabilities: {}, versionBeyondValidated: false };
  const table = providerCapabilityTable(compat, provider);
  const capabilities: Record<string, boolean> = {};
  const parsed = gatewayVersion === null ? null : parseVersion(gatewayVersion);
  if (parsed === null) {
    // Conservative floor: every capability the WEAKEST supported gateway has (minVersion
    // at or below the floor) — identical to the bridge's resolveCapabilitiesFor.
    for (const [cap, minVersion] of Object.entries(table)) {
      const cmp = compareVersions(minVersion, range.min);
      capabilities[cap] = cmp !== null && cmp <= 0;
    }
    return { capabilities, versionBeyondValidated: false };
  }
  const floorCmp = compareVersions(gatewayVersion as string, range.min);
  if (floorCmp !== null && floorCmp < 0) {
    // Below the supported floor: unsupported as a whole, zero capabilities.
    for (const cap of Object.keys(table)) capabilities[cap] = false;
    return { capabilities, versionBeyondValidated: false };
  }
  const beyondCmp = compareVersions(gatewayVersion as string, range.maxValidated);
  const beyond = beyondCmp !== null && beyondCmp > 0;
  // Under the ceiling but in an interval no run covers: the same verdict as beyond it,
  // frozen at the last validated version BELOW the interval.
  const window = beyond ? null : unvalidatedWindowFor(support, gatewayVersion);
  // FROZEN: judged as the last version we exercised, never as itself.
  const effective = beyond
    ? range.maxValidated
    : window !== null
      ? window.after
      : (gatewayVersion as string);
  for (const [cap, minVersion] of Object.entries(table)) {
    const cmp = compareVersions(effective, minVersion);
    capabilities[cap] = cmp !== null && cmp >= 0;
  }
  return { capabilities, versionBeyondValidated: beyond || window !== null };
}

/** Build the /api/v1/compat summary from the stored snapshot (or null when no
 *  poll has landed yet): "what does the bridge support, what are my instances
 *  running". Pure so the answer is unit-testable without auth/HTTP. */
export function summarizeCompat(
  doc: {
    bridgeVersion: string | null;
    protocolVersion: number | null;
    compat: unknown;
    targets: CompatTarget[];
    reachable?: boolean;
    lastError?: string | null;
    fetchedAt?: number;
    protocol?: unknown;
  } | null,
  /** Per-instance CONFIGURED media transports, keyed by instance name — read from the
   *  instance rows, the only place that holds what a dispatch carries. Defaulted so every
   *  existing caller keeps its behaviour and simply reports the mode as unknown. */
  modesByInstance: ReadonlyMap<string, string> = new Map(),
): CompatSummary {
  if (doc === null) {
    return {
      bridge: {
        version: null,
        protocolVersion: null,
        supported: { openclaw: { range: null, validatedVersions: [] } },
      },
      reachable: null,
      lastError: null,
      fetchedAt: null,
      instances: [],
      protocol: null,
    };
  }
  return {
    bridge: {
      version: doc.bridgeVersion,
      protocolVersion: doc.protocolVersion,
      supported: { openclaw: providerSupport(doc.compat, "openclaw") },
    },
    reachable: doc.reachable ?? null,
    lastError: doc.lastError ?? null,
    fetchedAt: doc.fetchedAt ?? null,
    instances: doc.targets.map((t) => ({
      instanceName: t.instanceName,
      provider: t.provider,
      gatewayVersion: t.gatewayVersion,
      withinSupport: supportedVersion(
        providerSupport(doc.compat, t.provider),
        t.gatewayVersion,
      ),
      versionBeyondValidated: t.versionBeyondValidated,
      configuredMediaMode: modesByInstance.get(t.instanceName) ?? null,
    })),
    // Re-bound on the way out (the doc field is v.any()): a hand-edited or
    // legacy doc can never leak an unbounded/foreign shape to the API.
    protocol: boundProtocolInfo(doc.protocol),
  };
}

/** Per-instance capability projection ({ provider, gatewayVersion,
 *  capabilities }) or null when the instance is unknown to the compat snapshot
 *  (legacy bridge / never polled) — the frontend's legacy policy handles null. */
export function capabilitiesForInstance(
  targets: CompatTarget[],
  instanceName: string,
): {
  provider: string;
  gatewayVersion: string | null;
  capabilities: Record<string, boolean> | null;
  versionBeyondValidated: boolean;
  attachmentFixAttested?: boolean;
} | null {
  const t = targets.find((x) => x.instanceName === instanceName);
  if (t === undefined) return null;
  return {
    provider: t.provider,
    gatewayVersion: t.gatewayVersion,
    capabilities: t.capabilities,
    versionBeyondValidated: t.versionBeyondValidated,
    ...(t.attachmentFixAttested === true ? { attachmentFixAttested: true } : {}),
  };
}
