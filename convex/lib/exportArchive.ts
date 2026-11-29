// What an exported conversation contains — and, just as deliberately, what it
// does not.
//
// An export that is silent about its omissions reads as complete. Whoever opens
// one months later has no way to tell a conversation that carried no attachments
// from one whose attachments were dropped, so the manifest states the omissions
// as plainly as the contents.

/**
 * Bumped when the archive's shape changes in a way a reader must notice.
 *
 * 2 — messages carry `archiveOrder`, the order the source displays them in. A
 * version-1 reader would accept such an archive and ignore the field, silently
 * keeping an inversion that crosses a page boundary; refusing what it cannot
 * read is the point of the number.
 *
 * 3 — messages carry `quotedRefs`, the SEVERAL passages a turn replies to. The
 * field holds a NESTED reference (`messageId`) that a version-2 reader does not
 * know to remap: it would accept the manifest as compatible, then try to insert
 * an unknown field into its own schema and fail partway through the import.
 * Refusing at the manifest is the whole point of the number.
 *
 * 4 — a bubble the transcript rows composed travels AS SHOWN (codex review 17): its
 * `rowLayout` (rows, their text spans and order, files, remote references, cards,
 * widgets, cut notices), its `displayGroupId` (a message id, remapped — what the R4
 * display decisions group by), a `transcriptFiles` section (each terminal copy's state,
 * reason and bytes), and `messageParts.transcriptFileId` (remapped — what ties a derived
 * file part to its row). A version-3 reader would drop the layout silently and show a
 * remote attachment as a bare name; versions 1-3 are still read (they carry none of it).
 */
import { maskCredentialId } from "./chatRenderState";
export const ARCHIVE_FORMAT_VERSION = 4;

/** Rows read per bounded page. Small enough that any single call stays well
 *  inside a Convex read, large enough that a long conversation does not take
 *  hundreds of round trips. */
export const EXPORT_PAGE_SIZE = 200;

/** Folders walked per bounded page while resolving a subtree. */
export const FOLDER_PAGE_SIZE = 100;

/**
 * Folders one subtree may contain.
 *
 * The per-parent bound alone does not bound the WALK: a tree where every folder
 * has ninety-nine children stays under it at each step while reading tens of
 * thousands of rows in one Convex transaction, which fails as a limit error
 * rather than as an answer. A budget turns that into a reported incompleteness.
 */
export const MAX_FOLDERS = 2_000;

/**
 * Keys that name bytes in THIS deployment's storage.
 *
 * They are removed wherever they appear, at any depth. A message part carries one
 * for every attachment, nested inside free-form JSON, so a strip that only looked
 * at top-level keys let the pointer travel even while the `files` section was
 * carefully removing its own.
 */
export const STORAGE_POINTER_KEYS: ReadonlyArray<string> = [
  "storageId",
  "sourceStorageId",
  "pdfStorageId",
];

/**
 * Keys that name a PERSON, at any depth.
 *
 * `subAgentReports.thread[].authorUserId` is the one that made this recursive: an
 * exchange with an administrator put their identifier in the archive while the
 * manifest claimed no owner identities travel.
 */
export const IDENTITY_KEYS: ReadonlyArray<string> = [
  "userId",
  "realUserId",
  "authorUserId",
];

/**
 * Message fields that are dispatch or session state rather than the exchange.
 *
 * `turnSessionKey` and `dispatchOutboxId` are the ones worth naming: they are
 * exactly the session and queue state the manifest promises to leave behind, and
 * a modern assistant reply carries both.
 */
export const MESSAGE_FIELDS_DROPPED: ReadonlyArray<string> = [
  "turnSessionKey",
  "dispatchOutboxId",
  // The SEND identity of the dispatch that carried a user message (the gateway's
  // idempotency key, bound to a gateway session of the SOURCE deployment). Same reason
  // as `turnSessionKey`: session state, not the exchange.
  "sendId",
  // The send identities it carried before (same reason).
  "priorSendIds",
  // An upload in flight into it (projection `on`): live delivery state.
  "uploadsInFlightUntil",
  // Whether its outcome was inferred (projection `on`): settlement state.
  "closeInferred",
  // The retry chain asking the gateway about its run (a socket closed on it): scheduling
  // state of the source deployment, meaningless anywhere else.
  "resumeChain",
  // What is known of a turn the SOURCE deployment's gateway cut, and the run that resumed
  // it there: gateway state of that deployment, named by its run ids.
  "interruption",
  // Service correlates waiting for the outcome (projection `on`): settlement state.
  "statusJobsDeferred",
  // Who ends the live turn — the gateway, never the stuck-stream watchdog (0.102.1):
  // lifecycle state of the source deployment's bridge, not the exchange.
  "projectedTurn",
  // A delivery that opened its own bubble (phase 5): settlement state…
  "deliveryOwnBubble",
  // …and that delivery's identity (a SOURCE run / batch), what its replays find it by.
  "deliveryKey",
  // The gateway's custody of that send (phase 3): a fact about a session of the SOURCE
  // deployment, display-only, meaningless once the message is copied elsewhere.
  "custody",
  // The run-segment index of a bubble cut at a steered input (phase 3): live placement
  // state tied to the source's `runId`, which stays behind for the same reason.
  "runSegment",
  // The same run under the name its transcript rows carry (a queued input's execution,
  // OpenClaw 2026.10.33): the source gateway's run identity, like `runId`.
  "transcriptRunId",
  // …and the send that opened a later segment (`runSegment`): placement state of the same
  // source run.
  "segmentSendId",
  // The queue mode of a live bubble (lib/liveTail.ts): how its text pairs with the SOURCE
  // deployment's transcript rows, which an archive does not carry; the hold is a text
  // the terminal kept back for a row that never reached the archive either.
  "liveTail",
  "liveRowsSeq",
  "pendingTail",
  "pendingRowsThrough",
  "pendingRowsNeeded",
  // The settled queue bubble's own text: `text` already carries it, after its rows.
  "liveTailText",
  "queueLead",
  // …and the mark of a bubble that LEFT the queue mode (QUEUE_MAX_TEXT_BYTES): live state of
  // the source turn, whose `text` is already the whole reply.
  "liveTailOff",
  // …and whether its stored text was cut: the archive carries the whole answer instead.
  "queueTextCut",
  // Correlation with the SOURCE deployment's live run. The fork path excludes
  // the same fields for the same reason: they belong to sessions that are not
  // ours.
  "runId",
  "mergedAnnounceRuns",
  // The in-flight buffer of a turn that had not finished. The manifest says
  // live streaming state does not travel; this is that state.
  "liveText",
  "announceReplayArmed",
  "announceReplayRun",
  "autoRetry",
  "autoRetryOutcome",
  "boundInstance",
  // WHY a turn closed on the SOURCE deployment. It names a mechanism of a run
  // that is not ours — the same reason `runId` and `boundInstance` stay behind —
  // and it is diagnosis, not conversation: an archive read back elsewhere would
  // carry a verdict about deadlines nobody there can check.
  "finalizeCause",
  // Same reasoning, same manifest entry: the earlier generations' verdicts are
  // about runs on the deployment that produced them.
  "priorFinalizeCauses",
  // GROUP CHAT authorship. A `users` id from the SOURCE deployment, and the
  // import rewrites `userId` to the importing user (see the user-scoped section
  // rule) precisely because such an id means nothing here. `authorUserId` cannot
  // be rewritten the same way — the other person may not exist in the target at
  // all — and carrying it verbatim would attribute somebody's message to whoever
  // happens to hold that id, which is worse than not naming an author.
  "authorUserId",
  // MENTIONS. The spans would survive an import; the people they name would not.
  // Each names a `users` id from the SOURCE deployment, and the import rewrites
  // only `userId` — so a mention carried verbatim would highlight a name
  // belonging to whoever happens to hold that id in the target. Same reason as
  // `authorUserId`, with a name printed on it.
  "mentions",
  // The AGENTS a turn was addressed to, by {instance, agent} of the SOURCE
  // deployment. The import turns a route into an inert label (`routedAgentId` →
  // `importedAgentLabel`) because nothing there is routable here; these pairs would
  // be highlighted as addressing whichever agent happens to bear them in the target.
  "addressedAgents",
  // The ORIGINAL writing time of a branched copy (chatFork). It only means
  // something against the source deployment's profiles, to judge whether
  // `authorUserId`'s current account wrote the words — and `authorUserId` is
  // dropped above; an imported message is its importer's.
  "writtenAt",
];

/**
 * How deep a folder subtree may be walked.
 *
 * `projects.parentId` is a plain reference with nothing forbidding a cycle, so a
 * walk that trusted it would never terminate. The depth is bounded and a subtree
 * that exceeds it is REPORTED rather than silently truncated — a partial export
 * that looks whole is the failure this whole file guards against.
 */
export const MAX_FOLDER_DEPTH = 64;

/** The per-chat sections, in the order an archive lists them. */
export const CHAT_SECTIONS = [
  "messages",
  // Before the parts: a derived file part names its record (`transcriptFileId`).
  "transcriptFiles",
  "messageParts",
  "files",
  "subAgents",
  "subAgentToolParts",
  "subAgentInteractions",
  "documentDrafts",
  "chatBookmarks",
  "documentAttachments",
  "agentRequests",
] as const;

export type ChatSection = (typeof CHAT_SECTIONS)[number];

/**
 * What an archive deliberately leaves behind, with the reason. Copied into every
 * manifest so a reader is told, not left to infer.
 */
/**
 * `transcriptFiles` fields that are the SOURCE deployment's copy machinery rather than
 * what the conversation shows: the gateway session it was copied from, its media path,
 * the retry clock. A copy still pending travels as pending — what the conversation shows —
 * with no due time: it is never resumed elsewhere (transcriptFiles.leaseDueForResume).
 */
export const TRANSCRIPT_FILE_FIELDS_DROPPED: ReadonlyArray<string> = [
  "instanceName",
  "sessionKey",
  "mediaSource",
  "attempts",
  "nextAttemptAt",
];

export const NOT_EXPORTED: ReadonlyArray<{ what: string; why: string }> = [
  {
    what: "the bytes of transcript file copies still in progress",
    why: "a copy from the gateway that had not finished can never finish elsewhere; the file travels as pending, which is what the conversation shows, and is never retried",
  },
  {
    what: "live streaming buffers",
    why: "the in-flight text of a turn that had not finished; the finished message carries it",
  },
  {
    what: "dispatch queue and delivery records",
    why: "the state of sending, which means nothing once the exchange is over",
  },
  {
    what: "traces, audit log and access log",
    why: "operational records of this deployment, not of the conversation",
  },
  {
    what: "notifications and read markers",
    why: "per-reader state, which the importing reader has their own of",
  },
  {
    what: "feedback reports and the replies to them",
    why: "a report's thread carries administrator replies, which are read through a permission and an audit trail of their own; exporting a conversation must not be a way around them",
  },
  {
    what: "resumable provider session handles",
    why: "such a handle belongs to the gateway that issued it; replaying one elsewhere would present a key that gateway never handed out. Correlation keys that merely link rows to each other are kept — they are what holds the archive together",
  },
  {
    what: "why each turn ended",
    why: "a verdict about a run on the deployment that produced it — the deadlines it names cannot be checked anywhere else, and an imported message must not appear to answer a question this deployment can no longer ask. It is diagnosis, not conversation",
  },
  {
    what: "identities of who owned the rows",
    why: "an import gives every row to the importing user, so carrying the original owner would only put a person's identifier in a file",
  },
];

/**
 * What an import REWRITES rather than leaves behind.
 *
 * The manifest used to list only omissions, so a reader who trusted it believed
 * they were reading the original. These are the places where the imported
 * history deliberately says something the source did not.
 */
export const IMPORT_TRANSFORMS: ReadonlyArray<{ what: string; why: string }> = [
  {
    what: "a turn that was still live becomes terminal",
    why: "nothing here resumes it, and a running delegation would make the conversation look busy for ever",
  },
  {
    what: "display order is re-based onto the import",
    why: "the source deployment's clock would otherwise interleave with this one's, putting a queued follow-up ahead of the reply it came after",
  },
  {
    what: "one inversion can survive, on a conversation of more than a page of messages",
    why: "the export walks by creation time and sorts each page, so a follow-up that was queued mid-turn at the source and lands at the end of a page keeps its place ahead of the reply that begins the next one. Closing it needs an index on display order, which does not exist because that field is set on almost no message — a separate change, not a silent omission",
  },
  {
    what: "a sub-agent's session key is re-minted",
    why: "it links the archive's rows together, but it is also what an interaction sends to a gateway",
  },
  {
    what: "attachments are re-uploaded and renamed to something safe",
    why: "an archive names bytes in another deployment, and a filename reaches a listing and a download",
  },
  {
    what: "agents are reattached only where they exist here and this user may use them",
    why: "an identifier from another deployment means something else here, and an archive cannot grant anything",
  },
];

/**
 * Fields dropped from an exported chat, and why. Named rather than silently
 * omitted, because two of them look harmless and are not.
 */
export const CHAT_FIELDS_DROPPED: ReadonlyArray<string> = [
  // Handed to the gateway on dispatch when the instance name matches. A restored
  // chat on a deployment whose instance happens to share that name — "primary" is
  // the default everywhere — would make the bridge present a session key the
  // gateway never issued.
  "recoverableSession",
  "openclawChatId",
  // THE SAME HANDLE UNDER ANOTHER NAME. On a per-turn routed conversation this
  // is what the bridge sends as `openclawChatId` (convex/bridge.ts, convex/talk.ts),
  // so dropping only the field literally called that left the gateway session in
  // the archive regardless.
  "routingSegment",
  "providerResetCount",
  // Per-owner and per-deployment; an import re-derives them.
  "userId",
  "sortKey",
  "sidebarHidden",
  // Workspace ORGANISATION, not conversation. Importing a folder of twenty
  // pinned conversations would rearrange the sidebar of whoever imported it —
  // and on a same-deployment copy, pin the copy beside its original.
  "pinned",
  // The provider's own session accounting (token counts, overfull flags, reset
  // marks). The fork path already learned this one: inherited, a conversation
  // opens already warned that it cannot answer, and every later refresh
  // preserves the flag, so it never clears itself.
  "sessionMeta",
  // WHAT ATRIUM SENDS ITS OWN GATEWAY. Model, thinking level, fast mode and the
  // clear allow-list ride on every dispatch — so a foreign archive would be
  // dictating this deployment's requests to its own provider.
  "sessionSettings",
  // The owner's EXECUTION-PERMISSION choice, and the outcome of its last apply. The
  // same reason, sharper: the bridge puts the choice on this deployment's gateway
  // sessions — and `full` is reserved to this deployment's administrators, a gate an
  // imported field would walk straight past.
  "permissionModeChoice",
  "permissionModeRevision",
  "permissionModeApply",
  // The inline-widget override: what this deployment offers its own gateway's agent
  // (the `inline-widgets` connect capability). A deployment decides that for itself.
  "widgetsDisabled",
  // Per-turn routing with no routing history left (the segment and the last
  // routed target are dropped above) is simply false — and it also stops the
  // imported conversation from ever binding a target.
  "perTurnRouting",
  // Removed by the import as well (an imported conversation is never a hidden
  // utility one), so the manifest must say so rather than claim it travels.
  "kind",
  // Queue and lifecycle state, meaningless once exported.
  "pendingFetch",
  "pendingSummarize",
  "pendingCurate",
  "pendingConvert",
  "convertHeldAt",
  "forkPendingRehydration",
  "historyPin",
  "stoppedAt",
  "projectedHoldRecheckAt",
  "projectedHoldRecheckId",
  "transcriptSeenAt",
  "lastRoutedInstanceName",
  "lastRoutedAgentId",
  // THE TRASH is this deployment's lifecycle of the row, not the conversation: an
  // imported copy arrives live, never already on its way to a purge — and
  // `trashedBy` names an account of the source deployment.
  "trashedAt",
  "purgeAfter",
  "trashedBy",
];

/**
 * Strip a chat down to what may travel.
 *
 * Returns a NEW object rather than mutating: the row handed in is a live
 * database document, and an export must never be able to change what it reads.
 */
export function stripChatForExport(
  chat: Record<string, unknown>,
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(chat)) {
    if (CHAT_FIELDS_DROPPED.includes(key)) continue;
    if (value === undefined) continue;
    out[key] = value;
  }
  return out;
}

/**
 * Strip any other exported row.
 *
 * RECURSIVE, deliberately. Removing only top-level keys let two things through
 * that the manifest promises are absent: the storage pointer nested inside a
 * message part, and the author identifier nested inside a report's thread.
 *
 * `collect` is called with every storage pointer removed, so a caller that can
 * resolve one to bytes may put an archive key in its place.
 */
export function stripRowForExport(
  row: Record<string, unknown>,
  options: {
    drop?: ReadonlyArray<string>;
    collect?: (pointer: string) => void;
    /**
     * Keys whose value is the USER'S OWN data and is passed through untouched.
     *
     * A tool's `input`/`output` is free-form business content. Removing anything
     * inside it that merely SHARES A NAME with one of Atrium's structural keys —
     * a customer record with a `userId`, an external system's `storageId` —
     * would silently mangle what the conversation actually said. Nothing in
     * there is a pointer into this deployment, because an import resolves bytes
     * only through the archive's own blob map.
     */
    opaque?: ReadonlyArray<string>;
  } = {},
): Record<string, unknown> {
  const drop = options.drop ?? [];
  const opaque = options.opaque ?? [];
  const walk = (value: unknown, top: boolean): unknown => {
    if (Array.isArray(value)) return value.map((item) => walk(item, false));
    if (value === null || typeof value !== "object") return value;
    const out: Record<string, unknown> = {};
    for (const [key, inner] of Object.entries(value as Record<string, unknown>)) {
      if (inner === undefined) continue;
      if (IDENTITY_KEYS.includes(key)) continue;
      if (top && drop.includes(key)) continue;
      if (opaque.includes(key)) {
        out[key] = inner;
        continue;
      }
      if (STORAGE_POINTER_KEYS.includes(key)) {
        if (typeof inner === "string") options.collect?.(inner);
        continue;
      }
      // The credential id never leaves in a file. An export copies what is STORED, so
      // one taken while the migration is still walking the tables writes the raw id
      // permanently into an archive already handed to the reader — and masking on
      // IMPORT cannot repair a file that is already out (codex). One place, so every
      // table that carries a gateway failure sentence is covered.
      if (
        (key === "error" || key === "errorMessage" || key === "messageError") &&
        typeof inner === "string"
      ) {
        out[key] = maskCredentialId(inner);
        continue;
      }
      out[key] = walk(inner, false);
    }
    return out;
  };
  return walk(row, true) as Record<string, unknown>;
}

/** Part keys whose contents are the user's own data, never Atrium structure. */
export const OPAQUE_PART_KEYS: ReadonlyArray<string> = ["input", "output"];

/**
 * Sub-agent fields that are gateway session state rather than the exchange.
 *
 * `sessionMeta` carries the provider's own session identifiers. `childSessionKey`
 * is deliberately NOT here: it is what links a sub-agent to its tool calls and
 * its interactions, so removing it would leave the archive holding rows that no
 * longer say what they belong to — and unlike a resumable handle, nothing ever
 * replays it against a gateway.
 */
export const SUBAGENT_FIELDS_DROPPED: ReadonlyArray<string> = ["sessionMeta"];

/**
 * What an agent request leaves behind in an archive. `sessionKey`/`runId` address a
 * live gateway session (the resumable-handle rule above), `providerCreatedAt`
 * only tells that gateway's reused ids apart and `answerById` how that gateway takes an
 * answer; `resolvedByUserId` names a person of the
 * SOURCE deployment (the `authorUserId` rule); `failureCode` is a transport diagnosis
 * of this deployment. The ask and its outcome travel.
 */
export const AGENT_REQUEST_FIELDS_DROPPED: ReadonlyArray<string> = [
  "sessionKey",
  "runId",
  "providerCreatedAt",
  "answerById",
  "providerSeenSeq",
  "providerSeenEpoch",
  "resolvedByUserId",
  "failureCode",
];
