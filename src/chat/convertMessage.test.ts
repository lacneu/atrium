import { describe, expect, it } from "vitest";
import { answerTextOf, convertConvexMessage, displayFilename, exportTextOf, isEmptyQueueSegment, overlayLiveText } from "./convertMessage";
import type {
  ConvexMessagePartView,
  ConvexMessageView,
} from "./convexTypes";
import type { ToolActivityPart } from "./toolActivityView";

// Pins the converter's CONTENT ORDER and the tool-part diversion to
// metadata.custom.toolParts.
//
// Why the order matters (the prod bug this guards against): the old converter
// pushed the text FIRST, then the parts. During a tool-heavy turn the ToolCards
// stacked and auto-scroll followed the bottom; when the final text arrived it
// inserted ABOVE the cards — out of view. Chronological order = reasoning
// first, then the text, then media/file attachments; tool parts never enter
// content at all (rendered by the grouped ToolActivity block instead).

function makeMessage(
  overrides: Partial<ConvexMessageView> = {},
): ConvexMessageView {
  return {
    _id: "msg1" as ConvexMessageView["_id"],
    chatId: "chat1" as ConvexMessageView["chatId"],
    _creationTime: 1000,
    role: "assistant",
    status: "complete",
    text: "",
    updatedAt: 2000,
    parts: [],
    ...overrides,
  };
}

const toolPart = (
  name: string,
  extra: Partial<Extract<ConvexMessagePartView, { kind: "tool" }>> = {},
): ConvexMessagePartView => ({ kind: "tool", name, phase: "running", ...extra });

type ContentArray = ReadonlyArray<{ type: string }>;

function contentTypes(message: ConvexMessageView): string[] {
  const converted = convertConvexMessage(message);
  return (converted.content as ContentArray).map((p) => p.type);
}

function customMeta(message: ConvexMessageView): Record<string, unknown> {
  return convertConvexMessage(message).metadata?.custom as Record<
    string,
    unknown
  >;
}

describe("convertConvexMessage content order (chronological)", () => {
  it("places reasoning BEFORE the text and media/file AFTER it", () => {
    const message = makeMessage({
      text: "final answer",
      parts: [
        { kind: "reasoning", text: "thinking…" },
        toolPart("web_search"),
        {
          kind: "media",
          storageId: "s1",
          filename: "a.png",
          mimeType: "image/png",
          url: "https://example/a.png",
        },
        {
          kind: "file",
          storageId: "s2",
          filename: "b.pdf",
          mimeType: "application/pdf",
          url: "https://example/b.pdf",
        },
      ],
    });
    // A part without a nature is the agent's work note (0.103.0), rendered as such.
    expect(contentTypes(message)).toEqual([
      "data-commentary",
      "text",
      "file",
      "file",
    ]);
  });

  it("never emits tool-call content parts", () => {
    const message = makeMessage({
      text: "answer",
      parts: [toolPart("web_search"), toolPart("read_file")],
    });
    expect(contentTypes(message)).toEqual(["text"]);
  });

  it("skips media/file parts without a resolved url", () => {
    const message = makeMessage({
      text: "answer",
      parts: [
        {
          kind: "media",
          storageId: "s1",
          filename: "a.png",
          mimeType: "image/png",
          url: null,
        },
      ],
    });
    expect(contentTypes(message)).toEqual(["text"]);
  });

  it("falls back to a single empty text part when nothing is renderable", () => {
    // Includes the tool-only turn: tools moved to metadata, so content would
    // otherwise be empty and assistant-ui would render no bubble.
    expect(contentTypes(makeMessage())).toEqual(["text"]);
    const toolOnly = makeMessage({
      status: "streaming",
      parts: [toolPart("web_search")],
    });
    const converted = convertConvexMessage(toolOnly);
    expect(converted.content).toEqual([{ type: "text", text: "" }]);
  });
});

describe("convertConvexMessage metadata.custom.toolParts", () => {
  it("extracts tool parts in order with stable synthetic ids", () => {
    const message = makeMessage({
      runId: "run42",
      text: "done",
      parts: [
        toolPart("web_search", {
          input: { q: "openclaw" },
          output: { hits: 3 },
          phase: "completed",
        }),
        { kind: "reasoning", text: "…" },
        toolPart("read_file"),
      ],
    });
    const toolParts = customMeta(message).toolParts as ToolActivityPart[];
    expect(toolParts).toHaveLength(2);
    // Synthetic id = `${messageId}:${runId}:${part order index}`.
    expect(toolParts[0]).toEqual({
      toolCallId: "msg1:run42:0",
      toolName: "web_search",
      args: { q: "openclaw" },
      argsText: JSON.stringify({ q: "openclaw" }, null, 2),
      result: { hits: 3 },
      phase: "completed",
    });
    expect(toolParts[1]).toEqual({
      toolCallId: "msg1:run42:2",
      toolName: "read_file",
      args: {},
      argsText: undefined,
      result: undefined,
      phase: "running",
    });
  });

  it("emits an empty toolParts array when the turn ran no tools", () => {
    expect(customMeta(makeMessage({ text: "hi" })).toolParts).toEqual([]);
  });

  it("keeps the existing custom metadata fields intact", () => {
    const message = makeMessage({ text: "raw", status: "error", error: "boom" });
    const custom = customMeta(message);
    expect(custom.messageId).toBe("msg1");
    expect(custom.chatId).toBe("chat1");
    expect(custom.status).toBe("error");
    expect(custom.runId).toBeNull();
    expect(custom.error).toBe("boom");
    expect(custom.rawText).toBe("raw");
  });
});

describe("displayFilename (strip the gateway media-id suffix)", () => {
  it("strips `---<uuid>` before the extension on agent-generated media", () => {
    expect(
      displayFilename("openclaw-lightrag-report---4c23520c-b8a8-4533-b48b-b735dd8e1297.pdf"),
    ).toBe("openclaw-lightrag-report.pdf");
  });

  it("leaves a normal user upload untouched", () => {
    expect(displayFilename("IFOA Présentation.pptx")).toBe("IFOA Présentation.pptx");
    expect(displayFilename("report-2026.csv")).toBe("report-2026.csv");
  });

  it("does NOT strip a non-UUID `---` segment (only the gateway id pattern)", () => {
    expect(displayFilename("a---b---notauuid.txt")).toBe("a---b---notauuid.txt");
  });

  it("passes through undefined/empty", () => {
    expect(displayFilename(undefined)).toBeUndefined();
    expect(displayFilename("")).toBe("");
  });
});

describe("convertConvexMessage interleaved flow (anchored tool parts, lot C)", () => {
  const TEXT = "Premier paragraphe.\n\nSecond paragraphe.";

  it("anchored parts interleave __turn_flow__ groups at their snapped position", () => {
    const message = makeMessage({
      text: TEXT,
      parts: [
        toolPart("exec", {
          phase: "completed",
          toolCallId: "t1",
          textOffset: 21, // the paragraph boundary (exact-cut model)
        }),
      ],
    });
    const converted = convertConvexMessage(message);
    const content = converted.content as ReadonlyArray<{
      type: string;
      text?: string;
      toolName?: string;
      args?: { parts?: ToolActivityPart[] };
    }>;
    expect(content.map((c) => c.type)).toEqual(["text", "tool-call", "text"]);
    expect(content[0]!.text).toBe("Premier paragraphe.\n\n");
    expect(content[1]!.toolName).toBe("__turn_flow__");
    expect(content[1]!.args?.parts?.[0]).toMatchObject({
      toolName: "exec",
      toolCallId: "t1", // the PROVIDER id survives (stable across the upsert)
    });
    expect(content[2]!.text).toBe("Second paragraphe.");
    // Anchored parts are NOT in the legacy grouped metadata (no double render).
    expect(customMeta(message).toolParts).toEqual([]);
  });

  it("UN-anchored parts keep the legacy grouped path (history unchanged)", () => {
    const message = makeMessage({
      text: TEXT,
      parts: [toolPart("exec", { phase: "completed" })],
    });
    expect(contentTypes(message)).toEqual(["text"]);
    const meta = customMeta(message);
    expect((meta.toolParts as ToolActivityPart[])).toHaveLength(1);
  });

  it("MIXED anchored + legacy parts: each takes its own path", () => {
    const message = makeMessage({
      text: TEXT,
      parts: [
        toolPart("exec", { phase: "completed" }), // legacy
        toolPart("read", {
          phase: "completed",
          toolCallId: "t2",
          textOffset: 0,
        }), // anchored, before any text
      ],
    });
    const converted = convertConvexMessage(message);
    const types = (converted.content as ReadonlyArray<{ type: string }>).map(
      (c) => c.type,
    );
    expect(types).toEqual(["tool-call", "text"]);
    expect(
      (customMeta(message).toolParts as ToolActivityPart[]).map(
        (t) => t.toolName,
      ),
    ).toEqual(["exec"]);
  });

  it("activeToolName sees BOTH lists (a live anchored tool drives the chip)", () => {
    const message = makeMessage({
      status: "streaming",
      text: TEXT,
      parts: [
        toolPart("web_search", {
          phase: "start",
          toolCallId: "t3",
          textOffset: 0,
        }),
      ],
    });
    expect(customMeta(message).activeToolName).toBe("web_search");
  });

  it("a settled turn has a null activeToolName", () => {
    const message = makeMessage({
      text: TEXT,
      parts: [
        toolPart("web_search", {
          phase: "completed",
          toolCallId: "t3",
          textOffset: 0,
        }),
      ],
    });
    expect(customMeta(message).activeToolName).toBeNull();
  });
});

// THE HOP THAT DROPPED THE FACT.
//
// The converter copies FIELDS, not the row. `phase` was copied and `phaseRetry` was
// not, so the provider back-off counter — carried correctly by the normalizer, the
// sink, the writer, the ingest op, the mutation and the query — died one layer below
// the label that exists to show it. The UI test did not see it because it called
// `runStatusView` directly and skipped this hop; a review did.
describe("convertConvexMessage carries the live phase AND its counter", () => {
  it("copies phaseRetry, not just phase", () => {
    const meta = customMeta(
      makeMessage({
        status: "streaming",
        phase: "retrying",
        phaseRetry: { attempt: 2, maxAttempts: 10 },
      }),
    );
    expect(meta.phase).toBe("retrying");
    expect(meta.phaseRetry).toEqual({ attempt: 2, maxAttempts: 10 });
  });

  it("…with the reason and the next-attempt time the gateway gave (2026.10.33)", () => {
    const phaseRetry = {
      attempt: 2,
      maxAttempts: 10,
      reason: "overloaded" as const,
      retryAt: 1_800_000_060_000,
    };
    const meta = customMeta(makeMessage({ status: "streaming", phase: "retrying", phaseRetry }));
    expect(meta.phaseRetry).toEqual(phaseRetry);
  });

  it("a turn with no back-off carries an explicit null, never a stale counter", () => {
    const meta = customMeta(makeMessage({ status: "streaming", phase: "compacting" }));
    expect(meta.phase).toBe("compacting");
    expect(meta.phaseRetry).toBeNull();
  });
});

describe("the error card's inputs survive the conversion", () => {
  it("carries the failure CLASS and the error text to the card", () => {
    // Nothing pinned this hop. Dropping `errorCode` here left the classifier test, the
    // detector test and the view test all green — each one hands the code straight to
    // the thing it tests — while the real card lost its headline and fell back to a
    // bare sentence, which is exactly the shape of the incident this lot fixes (codex).
    const meta = customMeta(
      makeMessage({
        status: "error",
        error: 'Auth profile "…" is temporarily unavailable for openai/gpt-5.6-terra.',
        errorCode: "auth_profile_cooldown",
      }),
    );
    expect(meta.errorCode).toBe("auth_profile_cooldown");
    expect(meta.error).toBe(
      'Auth profile "…" is temporarily unavailable for openai/gpt-5.6-terra.',
    );
  });

  it("a message with no class carries null, never the string 'undefined'", () => {
    const meta = customMeta(makeMessage({ status: "error", error: "fetch failed" }));
    expect(meta.errorCode).toBeNull();
    expect(meta.error).toBe("fetch failed");
  });
});

// THE DELEGATED REPLIES OF A MERGED HAND-OFF CONTINUATION.
//
// A yielded turn's continuation (the gateway's requester-settle run) merges back
// into the turn's bubble, and `continuationAt` records where its text begins. The
// delegated agents' own replies render THERE: after what the turn said, before
// the conclusion — by stored offset, whatever arrived first. Production
// 2026-09-26 (chat mh74rj7t…): the child's reply surfaced UNDER the conclusion.
describe("hand-off continuation: delegated replies before the conclusion", () => {
  type Part = { type: string; text?: string; toolName?: string; args?: unknown };
  const parts = (m: ConvexMessageView): Part[] =>
    convertConvexMessage(m).content as unknown as Part[];
  const shape = (m: ConvexMessageView) =>
    parts(m).map((p) =>
      p.type === "text" ? `text:${p.text}` : p.type === "tool-call" ? `call:${p.toolName}` : p.type,
    );

  it("the production shape: the turn said nothing — replies first, then the conclusion", () => {
    const m = makeMessage({ text: "C'est fait.", continuationAt: 0 });
    expect(shape(m)).toEqual(["call:__delegated_reply__", "text:C'est fait."]);
  });

  it("the turn's own words stay above, the conclusion below", () => {
    const prefix = "Je délègue le renommage.";
    const m = makeMessage({
      text: `${prefix}\n\nC'est fait.`,
      continuationAt: prefix.length + 2,
    });
    expect(shape(m)).toEqual([
      `text:${prefix}\n\n`,
      "call:__delegated_reply__",
      "text:C'est fait.",
    ]);
  });

  it("before the conclusion streams, the replies already hold their place", () => {
    const m = makeMessage({ status: "streaming", text: "", continuationAt: 0 });
    expect(shape(m)).toEqual(["call:__delegated_reply__"]);
  });

  it("the continuation's first tool call stays BELOW the replies, even across the whitespace separator", () => {
    const prefix = "Je délègue.\n";
    const at = prefix.length + 2;
    const m = makeMessage({
      text: `${prefix}\n\nConclusion.`,
      continuationAt: at,
      parts: [
        // The turn's own spawn, anchored at the end of its text (line start).
        toolPart("sessions_spawn", { phase: "completed", textOffset: prefix.length }),
        // The continuation's exec, rebased by stream.addPart onto `at`.
        toolPart("exec", { phase: "completed", textOffset: at }),
      ],
    });
    const out = parts(m);
    const idx = (pred: (p: Part) => boolean) => out.findIndex(pred);
    const replies = idx((p) => p.toolName === "__delegated_reply__");
    const spawnGroup = idx(
      (p) =>
        p.toolName === "__turn_flow__" &&
        JSON.stringify(p.args).includes("sessions_spawn"),
    );
    const execGroup = idx(
      (p) => p.toolName === "__turn_flow__" && JSON.stringify(p.args).includes('"exec"'),
    );
    const conclusion = idx((p) => p.type === "text" && p.text === "Conclusion.");
    expect(spawnGroup).toBeGreaterThanOrEqual(0);
    expect(spawnGroup).toBeLessThan(replies);
    expect(replies).toBeLessThan(execGroup);
    expect(execGroup).toBeLessThan(conclusion);
  });

  it("an ordinary bubble carries no replies part", () => {
    expect(shape(makeMessage({ text: "Réponse." }))).toEqual(["text:Réponse."]);
    expect(customMeta(makeMessage({ text: "x" })).continuationAt).toBeNull();
  });
});

// ONE POSITION PER CONTINUATION (codex pass 2, P2). A continuation can delegate and
// yield again; its child's reply belongs before ITS conclusion. With a single offset
// it rendered above the very text that asked for it.
describe("several continuations: each batch's replies before its own conclusion", () => {
  type Part = { type: string; text?: string; toolName?: string; toolCallId?: string; args?: any };
  const parts = (m: ConvexMessageView): Part[] =>
    convertConvexMessage(m).content as unknown as Part[];
  const shape = (m: ConvexMessageView) =>
    parts(m).map((p) =>
      p.type === "text"
        ? `text:${p.text}`
        : p.toolName === "__delegated_reply__"
          ? `replies:${p.args?.slot?.kind === "batch" ? p.args.slot.childRunIds.join(",") : (p.args?.slot?.kind ?? "all")}`
          : `call:${p.toolName}`,
    );
  const first = "Première conclusion.";

  it("the second batch sits after the first conclusion, before the second", () => {
    const m = makeMessage({
      text: `${first}\n\nSeconde conclusion.`,
      continuations: [
        { at: 0, childRunIds: ["run-1"] },
        { at: first.length + 2, childRunIds: ["run-2"] },
      ],
    });
    expect(shape(m)).toEqual([
      "replies:run-1",
      `text:${first}\n\n`,
      "replies:run-2",
      "text:Seconde conclusion.",
      "replies:rest",
    ]);
  });

  it("children no continuation claimed yet wait AFTER the text — where the next one will start", () => {
    const m = makeMessage({
      text: first,
      continuations: [{ at: 0, childRunIds: ["run-1"] }],
    });
    const out = parts(m);
    expect(shape(m)).toEqual(["replies:run-1", `text:${first}`, "replies:rest"]);
    expect(out.at(-1)?.args?.slot).toEqual({ kind: "rest", claimed: ["run-1"] });
  });

  it("a row whose FIRST merge predates the list keeps it: unclaimed replies stay at continuationAt", () => {
    const m = makeMessage({
      text: `${first}\n\nSeconde conclusion.`,
      continuationAt: 0,
      continuations: [{ at: first.length + 2, childRunIds: ["run-2"] }],
    });
    expect(shape(m)).toEqual([
      "replies:rest",
      `text:${first}\n\n`,
      "replies:run-2",
      "text:Seconde conclusion.",
    ]);
  });

  it("each part keeps a stable identity, the legacy one unchanged", () => {
    const ids = (m: ConvexMessageView) =>
      parts(m).filter((p) => p.toolName === "__delegated_reply__").map((p) => p.toolCallId);
    expect(ids(makeMessage({ text: "x", continuationAt: 0 }))).toEqual(["delegated:msg1"]);
    expect(
      ids(makeMessage({ text: "x", continuations: [{ at: 0, childRunIds: ["a"] }] })),
    ).toEqual(["delegated:msg1:0", "delegated:msg1:rest"]);
  });

  it("each continuation's own tool call stays below its replies", () => {
    const at = first.length + 2;
    const m = makeMessage({
      text: `${first}\n\nSeconde.`,
      continuations: [
        { at: 0, childRunIds: ["run-1"] },
        { at, childRunIds: ["run-2"] },
      ],
      parts: [toolPart("exec", { phase: "completed", textOffset: at })],
    });
    const s = shape(m);
    expect(s.indexOf("replies:run-2")).toBeLessThan(s.indexOf("call:__turn_flow__"));
    expect(s.indexOf("call:__turn_flow__")).toBeLessThan(s.indexOf("text:Seconde."));
  });

  it("the empty state is told a continuation bubble holds its replies inline", () => {
    expect(customMeta(makeMessage({ text: "x" })).hasContinuation).toBe(false);
    expect(customMeta(makeMessage({ text: "x", continuationAt: 0 })).hasContinuation).toBe(true);
    expect(
      customMeta(makeMessage({ text: "x", continuations: [{ at: 0, childRunIds: ["a"] }] }))
        .hasContinuation,
    ).toBe(true);
  });

  it("the empty state is told which batches the bubble visibly followed up", () => {
    expect(customMeta(makeMessage({ text: "x" })).answeredChildRunIds).toEqual([]);
    expect(
      customMeta(makeMessage({ text: "x", followedUpChildRunIds: ["run-c1"] }))
        .answeredChildRunIds,
    ).toEqual(["run-c1"]);
  });
});

describe("inline widgets", () => {
  const widget: ConvexMessagePartView = {
    kind: "widget",
    provider: "openclaw",
    viewId: "cv_87c3b1326a2c47028d93b4c38e242832",
    title: "Counter",
    sandbox: "scripts",
  };

  it("an assistant widget is a BODY data part after the text, before media", () => {
    const message = makeMessage({
      text: "Tiny counter:",
      parts: [
        { kind: "media", url: "https://x/y.png", storageId: "s1", filename: "y.png", mimeType: "image/png" },
        widget,
      ],
    });
    expect(contentTypes(message)).toEqual(["text", "data-widget", "file"]);
    const part = (convertConvexMessage(message).content as ReadonlyArray<{ type: string; data?: unknown }>)[1]!;
    expect(part.data).toEqual({ viewId: widget.kind === "widget" ? widget.viewId : "", title: "Counter" });
  });

  it("a widget-only turn still renders (no empty-text placeholder needed)", () => {
    expect(contentTypes(makeMessage({ parts: [widget] }))).toEqual(["data-widget"]);
  });

  it("never on a user message", () => {
    expect(contentTypes(makeMessage({ role: "user", text: "hi", parts: [widget] }))).toEqual(["text"]);
  });
});

describe("convertConvexMessage — display group place (phase 5)", () => {
  it("carries the bubble's place in its delegation chain's group to the renderer", () => {
    const meta = convertConvexMessage(makeMessage({ text: "Fini." }), null, null, {
      follows: true,
      continues: false,
      firstId: "p",
      groupText: "Je délègue.\n\nFini.",
      members: [
        { id: "p", live: false },
        { id: "msg1", live: false },
      ],
    }).metadata?.custom as Record<string, unknown>;
    expect(meta.groupFollows).toBe(true);
    expect(meta.groupContinues).toBe(false);
    expect(meta.groupText).toBe("Je délègue.\n\nFini.");
    expect(meta.groupFirstId).toBe("p");
    // Every member, in order: the blocks the group's one ⋯ lists (lot 21).
    expect(meta.groupMembers).toEqual([
      { id: "p", live: false },
      { id: "msg1", live: false },
    ]);
  });

  it("a bubble shown alone carries no group", () => {
    const meta = customMeta(makeMessage({ text: "x" }));
    expect(meta.groupFollows).toBe(false);
    expect(meta.groupContinues).toBe(false);
    expect(meta.groupText).toBeNull();
    expect(meta.groupFirstId).toBeNull();
    expect(meta.groupMembers).toBeNull();
  });
});

describe("the model-fallback marker rides the bubble's metadata", () => {
  it("an active fallback carries the model that answered and the one selected", () => {
    const meta = customMeta(
      makeMessage({
        text: "BENCH_FALLBACK_OK",
        parts: [
          { kind: "model_fallback", state: "active", model: "openai/gpt-6.1-sol", selected: "openai/gpt-5.5", at: 1 },
        ],
      }),
    );
    expect(meta.modelFallback).toStrictEqual({
      state: "active",
      model: "openai/gpt-6.1-sol",
      selected: "openai/gpt-5.5",
    });
  });

  it("a cleared one carries the selected model only, and never enters the reply's content", () => {
    const message = makeMessage({
      text: "REPLAY_OK",
      parts: [{ kind: "model_fallback", state: "cleared", model: "openai/gpt-5.5", selected: "stale", at: 1 }],
    });
    expect(customMeta(message).modelFallback).toStrictEqual({ state: "cleared", model: "openai/gpt-5.5" });
    expect(contentTypes(message)).toStrictEqual(["text"]);
  });

  it("a bubble with no such part carries none", () => {
    expect("modelFallback" in customMeta(makeMessage({ text: "hello" }))).toBe(false);
  });
});

describe("the gateway's status notices ride the bubble's metadata, never its content", () => {
  it("are listed in order, apart from the reply", () => {
    const message = makeMessage({
      text: "BENCH_FALLBACK_OK",
      parts: [
        { kind: "gateway_notice", text: "Usage: 1230 in / 10 out", at: 1 },
        { kind: "gateway_notice", text: "Diagnostics: ok", at: 2 },
      ],
    });
    expect(customMeta(message).gatewayNotices).toStrictEqual(["Usage: 1230 in / 10 out", "Diagnostics: ok"]);
    expect(contentTypes(message)).toStrictEqual(["text"]);
    const text = (convertConvexMessage(message).content as ReadonlyArray<{ type: string; text?: string }>)
      .map((p) => p.text ?? "")
      .join("");
    expect(text).not.toContain("Usage:");
  });

  it("a bubble without one carries none", () => {
    expect("gatewayNotices" in customMeta(makeMessage({ text: "hello" }))).toBe(false);
  });
});

// QUEUE MODE (OpenClaw ≥ 2026.10.33, convex/lib/liveTail.ts): the gateway already withdrew
// from the live text what the rows hold, and Convex moves the rows with that text. The live
// text is shown AS IS after the rows — never reduced by them (the cumulative mode's
// prefix rule, src/chat/streamTail.ts, would eat a message that begins like a row).
describe("a queue-mode bubble: its rows, then its live text as it is", () => {
  const texts = (m: ConvexMessageView) =>
    (convertConvexMessage(m).content as ReadonlyArray<{ type: string; text?: string }>)
      .filter((p) => p.type === "text")
      .map((p) => (p.text ?? "").trim())
      .filter((t) => t !== "");
  const streaming = (live: string, liveTail: boolean) =>
    overlayLiveText(
      makeMessage({
        status: "streaming",
        runId: "r1",
        text: "A",
        rowLayout: [{ entryId: "a3", start: 0, end: 1 }],
        activeRows: { text: "A", persisted: [{ role: "assistant", runId: "r1", text: "A" }] },
        ...(liveTail ? { liveTail: true as const } : {}),
      }),
      live,
    );

  it("a live text that begins with a row's text is not cut (codex pass 6, `A\n\nA`)", () => {
    expect(texts(streaming("A\n\nA more", true))).toEqual(["A", "A\n\nA more"]);
  });

  it("the cumulative mode still retires the rows' prefix", () => {
    expect(texts(streaming("A\n\nmore", false))).toEqual(["A", "more"]);
  });

  it("settled without a row layout of its own: its rows, then its stored text", () => {
    const m = makeMessage({
      runId: "r1",
      text: "Un.",
      rowLayout: [{ entryId: "a3", start: 0, end: 3 }],
      activeRows: { text: "Un.", persisted: [], tail: "Deux." },
      liveTail: true,
    });
    expect(texts(m)).toEqual(["Un.", "Deux."]);
  });

  // CODEX 0.106.0 PASS 11: no row composes it; its stored text is a copy cut to fit.
  it("settled with no row: its lead and its own text, whole, never the cut copy", () => {
    const m = makeMessage({
      runId: "announce:v1:x:y",
      text: "Lancée.\n\nRéponse co",
      activeRows: { text: "", persisted: [], tail: "Réponse complète.", lead: "Lancée." },
      liveTail: true,
    });
    expect(texts(m)).toEqual(["Lancée.", "Réponse complète."]);
  });

  // CODEX 0.106.0 PASS 22: the rows past the layout's bound end the composition in an entry of
  // their own — the last laid-out row's spans are rendered alone.
  it("a last laid-out row with spans, then the overflow's entry: both rendered", () => {
    const text = "r400\n\nFINAL ANSWER";
    const m = makeMessage({
      runId: "r1",
      text,
      activeRows: {
        text,
        persisted: [],
        tail: "",
        rowLayout: [
          { entryId: "a400", start: 0, end: 4, items: [{ kind: "text", start: 0, end: 4 }] },
          { entryId: "final", start: 6, end: text.length },
        ],
      },
      liveTail: true,
    } as never);
    expect(texts(m)).toEqual(["r400", "FINAL ANSWER"]);
  });

  // CODEX 0.106.0 PASS 35: a download takes the whole answer the thread shows.
  it("a download of a settled queue bubble whose text misses its late row, and of a streaming one", () => {
    const settled = makeMessage({
      runId: "r1",
      text: "",
      activeRows: { text: "LATE FINAL ANSWER", persisted: [], tail: "", rowLayout: [{ entryId: "late", start: 0, end: 17 }] },
      liveTail: true,
    });
    expect(exportTextOf(settled, undefined)).toBe("LATE FINAL ANSWER");
    const streaming = makeMessage({
      status: "streaming",
      runId: "r1",
      text: "RECORDED",
      rowLayout: [{ entryId: "a1", start: 0, end: 8 }],
      activeRows: { text: "RECORDED", persisted: [] },
      liveTail: true,
    });
    expect(exportTextOf(streaming, "TAIL")).toBe("RECORDED\n\nTAIL");
  });

  // CODEX 0.106.0 PASS 20: a display group's actions read the whole answer, not the cut copy.
  it("the whole answer of a settled queue bubble: its lead, its rows, its own text", () => {
    const m = makeMessage({
      runId: "r1",
      text: "Un.\n\nDeux co",
      activeRows: { text: "Un.", persisted: [], tail: "Deux complet.", rowLayout: [{ entryId: "a3", start: 0, end: 3 }] },
      liveTail: true,
    });
    expect(answerTextOf(m)).toBe("Un.\n\nDeux complet.");
  });

  it("an empty segment a cut closed is not shown; one with a row, a part or an error is", () => {
    const empty = makeMessage({ text: "", liveTail: true });
    expect(isEmptyQueueSegment(empty)).toBe(true);
    expect(isEmptyQueueSegment({ ...empty, rowLayout: [{ entryId: "a3", start: 0, end: 0 }] })).toBe(false);
    expect(isEmptyQueueSegment({ ...empty, parts: [toolPart("exec")] })).toBe(false);
    expect(isEmptyQueueSegment({ ...empty, error: "boom" })).toBe(false);
    expect(isEmptyQueueSegment({ ...empty, liveTail: undefined })).toBe(false);
    expect(isEmptyQueueSegment({ ...empty, status: "streaming" })).toBe(false);
    // Something of its own after its rows, or before them (codex 0.106.0 pass 1).
    expect(isEmptyQueueSegment({ ...empty, activeRows: { text: "", persisted: [], tail: "Réponse finale." } })).toBe(false);
    expect(isEmptyQueueSegment({ ...empty, activeRows: { text: "", persisted: [], lead: "Lancée." } })).toBe(false);
    expect(isEmptyQueueSegment({ ...empty, queueLead: "Lancée." })).toBe(false);
  });
});

describe("a queue-mode announce merge: the parent's reply first", () => {
  const texts = (m: ConvexMessageView) =>
    (convertConvexMessage(m).content as ReadonlyArray<{ type: string; text?: string }>)
      .filter((p) => p.type === "text")
      .map((p) => (p.text ?? "").trim())
      .filter((t) => t !== "");
  it("with rows: the lead, the rows, the live text", () => {
    const m = overlayLiveText(
      makeMessage({
        status: "streaming",
        runId: "announce:v1:x:y",
        text: "Résultat.",
        rowLayout: [{ entryId: "d5", start: 0, end: 9 }],
        activeRows: { text: "Résultat.", persisted: [], lead: "La tâche est lancée." },
        liveTail: true,
        queueLead: "La tâche est lancée.",
      }),
      "Fin.",
    );
    expect(texts(m)).toEqual(["La tâche est lancée.", "Résultat.", "Fin."]);
  });
  // CODEX 0.106.0 PASS 8: the verbatim Source view and a citation read the whole answer.
  it("the Source text is the whole answer: the lead, the rows, its own text", () => {
    const raw = (m: ConvexMessageView) => (convertConvexMessage(m).metadata as { custom: { rawText: string } }).custom.rawText;
    const settled = makeMessage({
      runId: "announce:v1:x:y",
      text: "La tâche est lancée.\n\nUn.\n\nDeux.",
      activeRows: { text: "Un.", persisted: [], tail: "Deux.", lead: "La tâche est lancée.", rowLayout: [{ entryId: "a3", start: 0, end: 3 }] },
      liveTail: true,
    });
    expect(raw(settled)).toBe("La tâche est lancée.\n\nUn.\n\nDeux.");
    const live = overlayLiveText(
      makeMessage({
        status: "streaming",
        runId: "r1",
        text: "Un.",
        rowLayout: [{ entryId: "a3", start: 0, end: 3 }],
        activeRows: { text: "Un.", persisted: [] },
        liveTail: true,
      }),
      "Deux",
    );
    expect(raw(live)).toBe("Un.\n\nDeux");
  });
  it("no row yet: the lead stays at the head of the overlaid live text", () => {
    const m = overlayLiveText(makeMessage({ status: "streaming", text: "La tâche est lancée.", liveTail: true, queueLead: "La tâche est lancée." }), "Résultat");
    expect(m.text).toBe("La tâche est lancée.\n\nRésultat");
  });
});
