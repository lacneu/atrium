// BRANCH a conversation (ChatGPT's "branch in a new chat"): from any assistant
// reply, fork a NEW chat carrying the same visible history up to (and including)
// that message — so the user explores a tangent while the original continues.
//
// Everything downstream already exists:
//   - the fork's messages are REAL copies in the new chat (loadChatView, search,
//     export, the viewer all just work);
//   - the fork has NO gateway binding (`openclawChatId` unset) → its first send
//     opens a FRESH gateway session → the existing hybrid rehydration re-grounds
//     the agent with the copied history (rolling summary + verbatim tail). The
//     agent-side context carryover costs zero new bridge code, on BOTH providers.
//
// Copy semantics (deliberate):
//   - messages: terminal ones only (complete/error/aborted), text + error fields;
//     `orderTime` is stamped to the SOURCE's effectiveOrder so the logical order
//     is preserved exactly (fresh `_creationTime` keeps the newest-N windowing
//     invariant — see lib/messageOrder);
//   - parts: file + media only (the attachments you keep working with — the
//     viewer/renditions follow since the storageId is shared); tool/provenance/
//     reasoning parts stay in the original (analysis metadata, not conversation);
//   - the rolling summary row is carried over IFF its watermark does not cover
//     content BEYOND the branch point (a branch must never "know" about later
//     turns through the summary);
//   - correlation fields (runId, turnSessionKey, attachedDocCount) are NOT
//     copied — they belong to the source's live sessions.

import { quoteFieldsFor, quotedRefsOf } from "./lib/quoteReply";
import { maskCredentialId } from "./lib/chatRenderState";
import { ConvexError, v } from "convex/values";
import { mutation, type MutationCtx } from "./_generated/server";
import { Doc, Id } from "./_generated/dataModel";
import { requireActive } from "./lib/access";
import { writtenAtOf } from "./lib/chatAccess";
import { auditImpersonated } from "./lib/audit";
import { compareOrder, effectiveOrder } from "./lib/messageOrder";
import { recordFileForPart, isFilePart } from "./lib/files";
import { partStorageField } from "./lib/blobs";
import { minChatSortKey } from "./chats";
import { MAX_KNOWLEDGE_CHOICES_PER_CHAT } from "./lib/knowledge";
import { isTrashed } from "./lib/trash";
import { wholeQueueLayout, wholeQueueText, type RowsReadBudget } from "./lib/liveTail";

/** What recomposing the cut queue copies of a fork may read (lib/liveTail.ts `wholeQueueText`),
 *  beside the window it copies, in one transaction (codex 0.106.0 pass 23). */
const FORK_RECOMPOSE_READ_BYTES = 1024 * 1024;
import { widgetInstanceForViews } from "./widgets";
import { partWidgetField } from "./lib/widgetDescriptor";
import { fileOfLayout } from "./lib/rowParts";
import { layoutWithoutReasoning } from "./lib/reasoningDisplay";
import { meteredCtx, ReadBudgetExceeded, type ArmedReadMeter } from "./lib/meteredReads";
import { docReadBytes } from "./lib/transcriptProjection";

/** Copy bound = the visible window (loadChatView's MESSAGE_WINDOW): the fork
 *  shows exactly what the user sees in the source. Older context still reaches
 *  the AGENT through the carried rolling summary when one covers it. */
export const FORK_MESSAGE_CAP = 200;

/** The bytes a fork may read of the messages it copies and their parts — roughly what it
 *  then WRITES, since a rows-composed bubble's parts are copied whole. A branch of a long
 *  conversation of heavy turns read past Convex's 16 MiB per-function limit, and the
 *  mutation threw (the same conversation that no longer opened, 0.103.4). Kept well under
 *  it: the fork also reads its anchored window of message documents and the file rows. */
export const FORK_COPY_BUDGET_BYTES = 6 * 1024 * 1024;

/**
 * The messages a fork copies, NEWEST FIRST within FORK_COPY_BUDGET_BYTES (a message's own
 * document plus its parts, metered as read), with those parts — read once, here; the copy
 * reuses them. The window keeps the newest messages whole and stops at the first that does
 * not fit. The BRANCH POINT (the newest) is always copied: when it alone does not fit, it
 * is copied `bare` — its text and fields, without its parts or rows.
 */
async function forkPartsWithinBudget(
  ctx: MutationCtx,
  capped: readonly Doc<"messages">[],
  budget: number = FORK_COPY_BUDGET_BYTES,
): Promise<{
  slice: Doc<"messages">[];
  partsOf: Map<string, Doc<"messageParts">[]>;
  bare: Set<string>;
}> {
  const meter: ArmedReadMeter = { bytes: 0, ceiling: budget };
  const mctx = meteredCtx(ctx, meter);
  const partsOf = new Map<string, Doc<"messageParts">[]>();
  const bare = new Set<string>();
  let from = capped.length;
  for (let i = capped.length - 1; i >= 0; i--) {
    const msg = capped[i]!;
    const isBranch = i === capped.length - 1;
    // Its document was read with the window; its copy is written.
    meter.bytes += docReadBytes(msg);
    if (!isBranch && meter.bytes > budget) break;
    try {
      const parts: Doc<"messageParts">[] = [];
      for await (const d of mctx.db
        .query("messageParts")
        .withIndex("by_message", (q) => q.eq("messageId", msg._id))) {
        parts.push(d);
      }
      partsOf.set(String(msg._id), parts);
      from = i;
    } catch (e) {
      if (!(e instanceof ReadBudgetExceeded)) throw e;
      if (isBranch) {
        partsOf.set(String(msg._id), []);
        bare.add(String(msg._id));
        from = i;
      }
      break;
    }
  }
  return { slice: capped.slice(from), partsOf, bare };
}

/** The transcript-file records a rows-composed bubble's layout names, copied into the fork
 *  (same blob: a copied record holds it, lib/blobs.ts). A pending one is copied WITHOUT a
 *  due time: shown as pending, never leased (the fork's own session copies its own files).
 *  Returns old id -> copy. */
async function copyRowFileRecords(
  ctx: MutationCtx,
  msg: Doc<"messages">,
  forkId: Id<"chats">,
  instanceName: string,
): Promise<Map<string, Id<"transcriptFiles">>> {
  const out = new Map<string, Id<"transcriptFiles">>();
  for (const row of msg.rowLayout ?? []) {
    for (const f of row.files ?? []) {
      if (f.remoteUrl !== undefined) continue;
      const record = await fileOfLayout(ctx, msg, row.entryId, f);
      if (record === null || out.has(String(record._id))) continue;
      const copy = await ctx.db.insert("transcriptFiles", {
        chatId: forkId,
        // No gateway session of the fork's: found by its row (chat, entry, block).
        instanceName,
        sessionKey: "",
        entryId: record.entryId,
        blockIndex: record.blockIndex,
        ...(record.artifactId !== undefined ? { artifactId: record.artifactId } : {}),
        kind: record.kind,
        ...(record.mimeType !== undefined ? { mimeType: record.mimeType } : {}),
        ...(record.sizeBytes !== undefined ? { sizeBytes: record.sizeBytes } : {}),
        ...(record.label !== undefined ? { label: record.label } : {}),
        state: record.state,
        ...(record.reason !== undefined ? { reason: record.reason } : {}),
        ...(record.storageId !== undefined ? { storageId: record.storageId } : {}),
        ...(record.sha256 !== undefined ? { sha256: record.sha256 } : {}),
        attempts: 0,
        updatedAt: record.updatedAt,
      });
      out.set(String(record._id), copy);
    }
  }
  return out;
}

/** Delegation MARKER tool names (mirror of the frontend's SPAWN_TOOL_NAMES in
 *  assistantEmptyState.ts): the ONLY tool parts the fork copies — the
 *  in-context sub-agent cards (MessageSubAgents) gate their subscription on a
 *  spawn part being PRESENT on the message, so without the marker the copied
 *  subAgents rows below would never render in the branch. */
const SPAWN_TOOL_NAMES = new Set([
  "sessions_spawn",
  "delegate_task",
  "mixture_of_agents",
]);

export const forkChat = mutation({
  args: {
    branchMessageId: v.id("messages"),
    // User-chosen name for the branch (the fork dialog). Blank/absent = the
    // source title is copied (untitled stays untitled).
    title: v.optional(v.string()),
  },
  handler: async (
    ctx,
    { branchMessageId, title },
  ): Promise<{ chatId: Id<"chats"> }> => {
    const { userId, actor } = await requireActive(ctx);
    // The source chat is DERIVED from the branch message (single arg, minimal
    // IDOR surface) — then ownership-gated before anything is read further.
    const branchMsg = await ctx.db.get(branchMessageId);
    if (branchMsg === null) throw new ConvexError("bad_branch_point");
    const sourceChatId = branchMsg.chatId;
    const source = await ctx.db.get(sourceChatId);
    // OWNERSHIP FIRST: every state-dependent refusal below must come after it,
    // or the distinct error codes would leak a foreign message's existence.
    if (source === null || source.userId !== userId || isTrashed(source)) {
      throw new ConvexError("forbidden");
    }
    // Only REGULAR conversations fork — the hidden utility chats (documentary/
    // summarizer/curator/converter) are machinery, not conversations.
    if (source.kind !== undefined) throw new ConvexError("not_forkable");
    // Branch points are settled ASSISTANT replies (the only place the UI
    // offers the action; enforced server-side):
    //  - a USER row can sit QUEUED with the far-future orderTime sentinel —
    //    copying it would corrupt the fork's logical order (every later send
    //    would sort BEFORE it);
    //  - a STREAMING reply has no stable content — the terminal filter below
    //    would silently drop the branch point itself.
    if (branchMsg.role !== "assistant" || branchMsg.status === "streaming") {
      throw new ConvexError("bad_branch_point");
    }

    // History up to AND INCLUDING the branch point, in logical order, terminal
    // messages only (an in-flight streaming turn has no stable content to copy).
    // BOUNDED read ANCHORED AT THE BRANCH POINT (never collect() the whole
    // chat, and never a take from the chat HEAD — messages sent after the
    // branch in another tab would crowd the window and silently amputate the
    // copied history): range down from the branch message's _creationTime, so
    // the window always holds the branch point plus a full CAP of its own
    // past. Same windowing invariant loadChatView relies on (orderTime-bearing
    // rows have a recent _creationTime; see lib/messageOrder) — accepted edge:
    // a turn REGENERATED after the branch (fresh creation, old orderTime) is
    // outside the range and stays uncopied.
    const recent = await ctx.db
      .query("messages")
      .withIndex("by_chat", (q) =>
        q
          .eq("chatId", sourceChatId)
          .lte("_creationTime", branchMsg._creationTime),
      )
      .order("desc")
      .take(FORK_MESSAGE_CAP * 2);
    const ordered = [...recent].sort(compareOrder);
    const idx = ordered.findIndex((m) => m._id === branchMessageId);
    // The anchor guarantees the branch row is in the read — this is a pure
    // defense-in-depth invariant check.
    if (idx === -1) throw new ConvexError("bad_branch_point");
    const upTo = ordered
      .slice(0, idx + 1)
      .filter((m) => m.status !== "streaming");
    const capped =
      upTo.length > FORK_MESSAGE_CAP ? upTo.slice(-FORK_MESSAGE_CAP) : upTo;
    // …and bounded in BYTES, newest first: each message's parts are read ONCE here and
    // copied from this read below (forkPartsWithinBudget).
    const { slice, partsOf, bare } = await forkPartsWithinBudget(ctx, capped);
    const truncated = slice.length < upTo.length;

    const now = Date.now();
    // New chats land at the TOP of their section, same rule as createChat.
    const minKey = await minChatSortKey(ctx, userId, source.projectId ?? null);
    // The last ROUTED turn within the copied history (composer preselection).
    const lastRoutedInSlice = [...slice]
      .reverse()
      .find(
        (m) =>
          m.routedAgentId !== undefined && m.routedInstanceName !== undefined,
      );
    const forkId = await ctx.db.insert("chats", {
      userId,
      updatedAt: now,
      archived: false,
      sortKey: minKey - 1,
      // Same binding as the source: the tangent continues with the same agent.
      ...(source.instanceName !== undefined
        ? { instanceName: source.instanceName }
        : {}),
      ...(source.agentId !== undefined ? { agentId: source.agentId } : {}),
      // The user's per-chat session knobs (model / reasoning / fast mode) ride:
      // the branch continues the SAME configured conversation, so its first
      // dispatch must re-apply the same intent, not the instance defaults.
      ...(source.sessionSettings !== undefined
        ? { sessionSettings: source.sessionSettings }
        : {}),
      // The owner's EXECUTION-PERMISSION choice rides too: a branch of a read-only
      // conversation must not escape to the agent's default (which may be full
      // access). Safe for `full`: the dispatch re-authorizes it on the FORK owner's
      // role (convex/lib/permissionMode.ts), so a non-administrator's branch of an
      // administrator's full-access conversation is refused by name, never run.
      // The source's apply outcome does not ride — it described another session.
      ...(source.permissionModeChoice !== undefined
        ? { permissionModeChoice: source.permissionModeChoice }
        : {}),
      // A branch of a conversation with widgets turned off keeps them off.
      ...(source.widgetsDisabled === true ? { widgetsDisabled: true } : {}),
      // The gateway session meta rides too — the header chips show the real
      // model immediately, and above all `sessionMeta.contextTokens` (the
      // context WINDOW size) is the BUDGET rehydrationContext sizes the
      // injected history with: without it the fork's first send would use the
      // default window and could overshoot a small-context model. The SOURCE
      // session's USAGE measures (used tokens / cost) never ride: the fork is
      // a fresh session, its meter must not show the old one's consumption.
      // SINGLE-AGENT chats only: on a per-turn-routed source the meta
      // describes whichever agent spoke LAST, which may postdate the branch
      // point and differ from the branch's preselected agent — NO meta beats
      // misleading chips and a wrong budget, so a multi-agent fork starts
      // bare (default budget) until its first turn's describe.
      ...(source.sessionMeta !== undefined && source.perTurnRouting !== true
        ? {
            sessionMeta: {
              ...source.sessionMeta,
              totalTokens: undefined,
              estimatedCostUsd: undefined,
              // Per-turn window-usage stamp: a usage measure like the two
              // above — a fresh forked session must not show the source's.
              activeTokens: undefined,
              activeTokensAt: undefined,
              // The gateway's pre-prompt budget assessment is a usage measure
              // too, and it is now the gauge's PRIMARY source: inheriting it
              // would make a brand-new fork display its parent's context fill —
              // or its parent's OVERFLOW — until the first describe (codex P2).
              estimatedPromptTokens: undefined,
              promptBudgetBeforeReserve: undefined,
              overflowTokens: undefined,
              // Freshness qualifies a counter that is not being copied either.
              totalTokensFresh: undefined,
              // …and so does the ORDERING WATERMARK of those measures. Keeping it
              // would leave the fork guarding an empty seat: the new session's
              // first `sessions.describe` is a fresh clock, and if that clock reads
              // behind the parent's watermark (another bridge replica, or a clock
              // adjustment) the snapshot is judged stale and DISCARDED — the fork
              // would then sit with no assessment at all (codex P2).
              estimateAt: undefined,
              // …and the compaction VERDICT (G-08): it describes the SOURCE
              // session, which the fork does not share. Inherited, the fork
              // would open already warned that it cannot answer, and every later
              // meta refresh preserves the flag — so it would never clear itself
              // (codex P2).
              sessionOverfull: undefined,
              sessionOverfullAt: undefined,
              sessionResetAt: undefined,
              // WHO MAY ACT and with what permissions describe the SOURCE's gateway
              // session too. The fork's is new and sets no mode: inherited, the header
              // would show permissions the fork does not have, and its first send
              // would carry the source's mode as a guard and be refused.
              visibility: undefined,
              sharingRole: undefined,
              permissionMode: undefined,
              permissionModePending: undefined,
              sessionRoot: undefined,
              accessAt: undefined,
            },
          }
        : {}),
      // Per-turn ROUTING state rides too (a multi-agent source stays
      // multi-agent, and the composer defaults to the last agent used) —
      // derived from the COPIED slice, not the source chat's current state:
      // the source may have been routed to a different agent AFTER the branch
      // point, and the branch must never preselect an agent from its own
      // future. EXCEPT `routingSegment`: that is the source's live gateway
      // session key segment; sharing it would make the fork resume the
      // ORIGINAL's agent session.
      ...(source.perTurnRouting !== undefined
        ? { perTurnRouting: source.perTurnRouting }
        : {}),
      ...(lastRoutedInSlice !== undefined
        ? {
            lastRoutedInstanceName: lastRoutedInSlice.routedInstanceName,
            lastRoutedAgentId: lastRoutedInSlice.routedAgentId,
          }
        : {}),
      // The dialog's name wins; else the title is copied as-is (user data;
      // untitled stays untitled so every surface keeps its localized
      // fallback). Provenance rides forkedFromChatId.
      ...(title?.trim()
        ? { title: title.trim() }
        : source.title !== undefined
          ? { title: source.title }
          : {}),
      ...(source.projectId !== undefined
        ? { projectId: source.projectId }
        : {}),
      forkedFromChatId: sourceChatId,
      // Deliberately NO openclawChatId: the first send opens a FRESH gateway
      // session, which is what triggers the rehydration re-grounding. The
      // one-shot flag makes that explicit for OpenClaw, whose gateway creates
      // the session row (systemSent truthy) before the bridge's freshness
      // check — see getChatRouting; consumed at the gateway ACK of the first
      // dispatch (bridge.consumeForkRehydration), attachment or not. That send
      // can still go bare (an attachment on a gateway before 2026.7.1, history
      // over the frame or the live window): see the residual cases at the
      // consumption point.
      forkPendingRehydration: true,
    });

    // A branch point copied bare is copied as its text: its rows index the parts it lacks.
    const rowLayoutOf = (m: Doc<"messages">) => (bare.has(String(m._id)) ? undefined : m.rowLayout);
    const idMap = new Map<Id<"messages">, Id<"messages">>();
    // Widget parts copied into the fork, for the ownership inheritance below.
    const copiedWidgets: Array<{ source: Doc<"messages">; copy: Id<"messages">; viewId: string }> = [];
    // A settled queue bubble's stored text may be a cut copy (lib/liveTail.ts): the branch
    // gets its whole answer — the queue fields that carry it are not copied.
    // A share of the transaction the window already read into: past it, the stored copy.
    const rowsBudget: RowsReadBudget = { bytes: 0, limit: FORK_RECOMPOSE_READ_BYTES, queries: 0, queryLimit: 600, scanned: 0, scanLimit: 8_000 };
    for (const msg of slice) {
      // A settled queue bubble no projection laid out yet: copied AS SHOWN, its text and a row
      // layout over it (lib/liveTail.ts `wholeQueueLayout`, codex 0.106.0 pass 37) — a reply of
      // an image alone has no text to copy. Else its whole text.
      const queueWhole = bare.has(String(msg._id)) ? null : await wholeQueueLayout(ctx, msg, rowsBudget);
      const layoutOf = (m: Doc<"messages">) => rowLayoutOf(m) ?? (m._id === msg._id ? queueWhole?.layout : undefined);
      const newMsgId = await ctx.db.insert("messages", {
        chatId: forkId,
        userId,
        role: msg.role,
        status: msg.status,
        text: queueWhole?.text ?? (await wholeQueueText(ctx, msg, rowsBudget)),
        // WHO wrote it and WHEN ride the copy. A guest's turn stays theirs in the
        // branch — without it the fork's owner (the forker) would be its author in
        // the thread, the summaries and the rehydrated history. The writing time
        // is the ORIGINAL's: the copy's own _creationTime would make a deleted
        // account's words look written by its re-provisioned successor to every
        // generational check (lib/chatAccess.writtenAtOf). Mentions are not copied:
        // a branch re-notifies nobody, and the names stay in the text.
        ...(msg.authorUserId !== undefined ? { authorUserId: msg.authorUserId } : {}),
        writtenAt: writtenAtOf(msg),
        // A fork COPIES history, so a row written before the masker existed would be
        // written again, fresh, still carrying the credential id (codex). Masking on
        // the copy costs nothing and stops it spreading.
        ...(msg.error !== undefined
          ? { error: maskCredentialId(msg.error) }
          : {}),
        ...(msg.errorCode !== undefined ? { errorCode: msg.errorCode } : {}),
        // Per-turn agent attribution rides (the per-message agent chip; also
        // what the composer's "last used agent" default reads through).
        ...(msg.routedInstanceName !== undefined
          ? { routedInstanceName: msg.routedInstanceName }
          : {}),
        ...(msg.routedAgentId !== undefined
          ? { routedAgentId: msg.routedAgentId }
          : {}),
        // Quote-reply anchor rides: the collapsed header + the rehydration
        // preamble both read these. quotedMessageId remaps through idMap
        // (the quoted assistant turn precedes the quoting user turn, so it
        // was copied earlier in this chronological loop); a miss keeps the
        // excerpt without an anchor — same semantics as a deleted quoted
        // message (header shows, click quietly gives up).
        ...quoteFieldsFor(
          quotedRefsOf(msg).map((q) => ({
            ...(q.messageId !== undefined && idMap.has(q.messageId)
              ? { messageId: idMap.get(q.messageId)! }
              : {}),
            blockIndex: q.blockIndex,
            excerpt: q.excerpt,
          })),
        ),
        // Preserve the SOURCE logical order exactly. Safe w.r.t. the windowing
        // invariant: these rows have a fresh _creationTime (inside the newest-N
        // window) and an orderTime strictly in the past (before any future send
        // in the fork), so they sort as the history they are.
        orderTime: effectiveOrder(msg),
        updatedAt: msg.updatedAt,
        // A bubble the transcript rows composed is copied AS SHOWN (codex review 17): its
        // rows (text spans, order, files, remote references, cards, widgets, cut notice)
        // and its display group — the head's copy, which precedes it in this loop (R4).
        // …without its reasoning marks: the reasoning stays in the original rows (0.103.0).
        ...(layoutOf(msg) !== undefined ? { rowLayout: layoutWithoutReasoning(layoutOf(msg)!) } : {}),
        ...(msg.displayGroupId !== undefined && idMap.has(msg.displayGroupId as Id<"messages">)
          ? { displayGroupId: String(idMap.get(msg.displayGroupId as Id<"messages">)) }
          : {}),
      });
      idMap.set(msg._id, newMsgId);
      // A group's HEAD names itself: its copy's own id, known only now.
      if (msg.displayGroupId === String(msg._id)) await ctx.db.patch(newMsgId, { displayGroupId: String(newMsgId) });
      // …and the state of each file its rows name (copied with the SAME blob, gone,
      // refused, pending): the view reads a row's file through its record.
      const fileRecords =
        layoutOf(msg) === undefined
          ? new Map<string, Id<"transcriptFiles">>()
          : await copyRowFileRecords(ctx, { ...msg, rowLayout: layoutOf(msg) }, forkId, source.instanceName ?? "");
      const parts = partsOf.get(String(msg._id)) ?? [];
      // Source `files` rows for this message (lazy: only when a file part
      // exists) — the copy must carry row-level metadata the part does not
      // hold, e.g. origin:"pasted" (hidden by default in Settings > Files).
      let srcFileRows: { storageId: string; origin?: "pasted" }[] | null = null;
      for (const p of parts) {
        // A rows-composed bubble: EVERY part rides — its cards (with their arguments and
        // results), its reasoning, its derived files tied to their copied records — since
        // its view is made of them (codex review 17).
        // …but never the model's reasoning, nor any other reasoning part (0.103.0): a branch is
        // a conversation, and reasoning stays in the original.
        if (p.part.kind === "reasoning") continue;
        if (layoutOf(msg) !== undefined && !isFilePart(p.part) && p.part.kind !== "widget") {
          await ctx.db.insert("messageParts", { messageId: newMsgId, order: p.order, part: p.part });
          continue;
        }
        // Delegation MARKER tool parts ride (they gate the in-context sub-agent
        // cards — see SPAWN_TOOL_NAMES); every other tool/provenance/reasoning
        // part stays in the original (analysis metadata, not conversation).
        // Inline widgets ride: they are the reply, and their registration is
        // inherited below so the branch can still open them.
        if (p.part.kind === "widget") {
          await ctx.db.insert("messageParts", {
            messageId: newMsgId,
            order: p.order,
            part: p.part,
            ...partWidgetField(p.part),
          });
          copiedWidgets.push({ source: msg, copy: newMsgId, viewId: p.part.viewId });
          continue;
        }
        if (p.part.kind === "tool" && SPAWN_TOOL_NAMES.has(p.part.name)) {
          await ctx.db.insert("messageParts", {
            messageId: newMsgId,
            order: p.order,
            part: p.part,
          });
          continue;
        }
        if (!isFilePart(p.part)) continue; // file + media only (see header)
        const part = p.part; // narrowed const (survives the closure below)
        const recordCopy = p.transcriptFileId === undefined ? undefined : fileRecords.get(String(p.transcriptFileId));
        await ctx.db.insert("messageParts", {
          messageId: newMsgId,
          order: p.order,
          part,
          ...partStorageField(part),
          ...(recordCopy !== undefined ? { transcriptFileId: recordCopy } : {}),
        });
        if (srcFileRows === null) {
          srcFileRows = await ctx.db
            .query("files")
            .withIndex("by_message", (q) => q.eq("messageId", msg._id))
            .collect();
        }
        const srcRow = srcFileRows.find((f) => f.storageId === part.storageId);
        // Keep the files-table invariant (a files row exists iff a file/media
        // part exists) — same storageId, no blob duplication.
        await recordFileForPart(ctx, {
          messageId: newMsgId,
          chatId: forkId,
          userId,
          direction: msg.role === "user" ? "inbound" : "outbound",
          ...(source.instanceName !== undefined
            ? { instanceName: source.instanceName }
            : {}),
          part,
          createdAt: now,
          ...(srcRow?.origin !== undefined ? { origin: srcRow.origin } : {}),
        });
      }
    }

    // Inline-widget OWNERSHIP rides with the copied replies (convex/widgets.ts): the
    // fork may open the documents its copied messages show, and nothing else. Read per
    // COPIED widget part, by the exact (instance, view, source conversation) row —
    // never the source's whole registry, which grows without bound. The row may have
    // been written by an earlier reply the fork does not copy: what the fork inherits
    // is the right to open what it shows.
    // The instance is resolved exactly as the reader's authorization resolves it
    // (`widgetInstanceForViews`): a reply this conversation itself COPIED from a fork
    // names no instance, and its registration — this conversation's own row for the
    // view — is what carries it. Resolved from the message alone, a fork of a fork of
    // a per-turn routed conversation inherited nothing and its widgets were unavailable.
    const inherited = new Set<string>();
    for (const w of copiedWidgets) {
      const instance = await widgetInstanceForViews(ctx, w.source, source, async () => [w.viewId]);
      if (instance === null) continue;
      const key = `${instance.name}\u0000${w.viewId}`;
      if (inherited.has(key)) continue;
      const row = await ctx.db
        .query("widgetViews")
        .withIndex("by_instanceName_and_viewId_and_chatId", (q) =>
          q.eq("instanceName", instance.name).eq("viewId", w.viewId).eq("chatId", sourceChatId),
        )
        .first();
      if (row === null) continue;
      inherited.add(key);
      await ctx.db.insert("widgetViews", {
        instanceName: row.instanceName,
        viewId: row.viewId,
        chatId: forkId,
        messageId: w.copy,
        source: "fork",
        createdAt: Date.now(),
      });
    }

    // Sub-agent result cards: a delegated turn's visible ANSWER can live in a
    // subAgents row (resultText, correlated by parentMessageId) while the
    // parent message text is EMPTY — without the rows, the fork would show a
    // blank "generic" bubble where the source shows the child's result. Copy
    // the TERMINAL rows of copied messages, re-keyed; a still-RUNNING child is
    // skipped (its observer settles the SOURCE row only — a copy would show
    // "waiting" forever). Bounded read ANCHORED to the copied era: a child row
    // is first written during its parent's turn, so rows for copied messages
    // sit at creation times >= the oldest copied message — range from that
    // floor ASCENDING, so the copied era wins the cap over children spawned by
    // turns AFTER the branch point. EXPLICIT eviction policy: beyond 2*CAP
    // observation rows since the oldest copied message, the newest cards are
    // dropped from the copy — a display-only loss, traded against an unbounded
    // read inside this mutation.
    const eraFloor = Math.min(...slice.map((m) => m._creationTime));
    const subAgentRows = await ctx.db
      .query("subAgents")
      .withIndex("by_chat", (q) =>
        q.eq("chatId", sourceChatId).gte("_creationTime", eraFloor),
      )
      .take(FORK_MESSAGE_CAP * 2);
    for (const row of subAgentRows) {
      if (row.status === "running") continue;
      const mappedParent =
        row.parentMessageId !== undefined
          ? idMap.get(row.parentMessageId)
          : undefined;
      if (mappedParent === undefined) continue; // parent not copied (post-branch)
      const { _id, _creationTime, ...rest } = row;
      await ctx.db.insert("subAgents", {
        ...rest,
        // Same reason as the message copy above.
        ...(rest.errorMessage !== undefined
          ? { errorMessage: maskCredentialId(rest.errorMessage) }
          : {}),
        chatId: forkId,
        parentMessageId: mappedParent,
        // UNIQUE key: `childSessionKey` is globally one-row-per-key (the
        // by_child index — observer upserts and the Interact panel resolve by
        // it with .first()). Reusing the source key would let a LATE update of
        // the real child patch the COPY (cross-chat corruption) and break the
        // source's own lookups. The `fork:` PREFIX keeps the display-parsed
        // tail intact (short label, MoA role suffixes) while the strict
        // `agent:...` head parsers correctly yield "unknown" on copies;
        // interactions refuse it explicitly (subAgentInteractions).
        childSessionKey: `fork:${forkId}:${row.childSessionKey}`,
      });
    }

    // Carry the rolling summary IFF it covers ONLY content up to the branch
    // point — a summary whose watermark extends past the branch would leak later
    // turns into the fork's agent context. The fork's own summarize engine
    // rebuilds coverage naturally otherwise.
    const summary = await ctx.db
      .query("chatSummaries")
      .withIndex("by_chat", (q) => q.eq("chatId", sourceChatId))
      .first();
    if (
      summary !== null &&
      summary.summary !== "" &&
      summary.watermarkOrderTime <= effectiveOrder(branchMsg)
    ) {
      await ctx.db.insert("chatSummaries", {
        chatId: forkId,
        summary: summary.summary,
        watermarkOrderTime: summary.watermarkOrderTime,
        coveredCount: summary.coveredCount,
        updatedAt: now,
        failureCount: 0,
        nextEligibleAt: 0,
        ...(summary.lastAgentId !== undefined
          ? { lastAgentId: summary.lastAgentId }
          : {}),
        ...(summary.lastInstanceName !== undefined
          ? { lastInstanceName: summary.lastInstanceName }
          : {}),
        // NOT copied: scanFloorCreationTime — it lives in the SOURCE's
        // _creationTime space; the fork's copies are all newer than that floor,
        // but resetting keeps the engine's monotonic contract clean.
      });
    }

    // The owner's KNOWLEDGE CHOICES ride too, like the permission mode: a branch of a
    // conversation whose owner turned a source off must not search it again. Only when
    // the forker owns the source (a guest's fork is theirs to configure). The source's
    // outcomes do not ride — they described other sessions: each starts "deferred",
    // applied by the branch's first turn to that agent.
    if (source.userId === userId) {
      const choices = await ctx.db
        .query("chatKnowledgeChoices")
        .withIndex("by_chat_agent", (q) => q.eq("chatId", sourceChatId))
        // EVERY choice: the write side caps a conversation at exactly this many.
        .take(MAX_KNOWLEDGE_CHOICES_PER_CHAT);
      for (const c of choices) {
        await ctx.db.insert("chatKnowledgeChoices", {
          chatId: forkId,
          instanceName: c.instanceName,
          agentId: c.agentId,
          choice: c.choice,
          revision: 1,
          // The branch's sessions are fresh: only a non-default choice will ever leave
          // an override on one.
          overrideEver: c.choice.kind !== "default",
          setBy: userId,
          setAt: now,
          apply: { revision: 1, status: "deferred", reason: "next_turn", at: now },
        });
      }
    }

    // Cross-identity attribution: an admin forking while impersonating writes
    // a chat + copied content under the user's identity — audited like
    // chats.createChat (no-op when the user acts as themselves).
    await auditImpersonated(ctx, actor, "chat.fork", {
      resource: "chat",
      resourceId: forkId,
    });

    return { chatId: forkId, ...(truncated ? { truncated: true } : {}) } as {
      chatId: Id<"chats">;
    };
  },
});
