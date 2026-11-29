// A SETTLED queue bubble's row layout rides in `activeRows` (its top-level one stays absent
// for an older SPA — convex/messages.ts): the group's deduplication reads it there too
// (codex 0.106.0 pass 5), or a row repeated across the group's bubbles shows twice.

import { describe, expect, test } from "vitest";
import type { Id } from "./_generated/dataModel";
import { withDisplayDecisions } from "./messages";

const id = (s: string) => s as unknown as Id<"messages">;

describe("the group's deduplication reads a settled queue bubble's layout in its active rows", () => {
  test("the same row text in two bubbles of one group: the second is withheld, whichever carries it", () => {
    const first = {
      _id: id("m1"),
      role: "assistant",
      text: "Même texte.",
      displayGroupId: "g1",
      rowLayout: [{ entryId: "a1", start: 0, end: 11 }],
    };
    const settledQueue = {
      _id: id("m2"),
      role: "assistant",
      text: "Même texte.",
      displayGroupId: "g1",
      activeRows: { text: "Même texte.", rowLayout: [{ entryId: "a2", start: 0, end: 11 }] },
    };
    const decided = withDisplayDecisions([first, settledQueue]);
    expect(decided[1]!.displayHidden).toEqual([{ messageId: "m2", entryId: "a2", rule: "repeated_text_in_group" }]);
  });
});
