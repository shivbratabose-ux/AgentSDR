import { describe, expect, test } from "bun:test";
import { summaryContext } from "@/lib/inbox/threadSummary";
import { correctedModel, parseCorrection, wasCorrected } from "./rules";

const none = { wePromised: [], theyPromised: [] };

describe("correcting what the AI remembers", () => {
  test("lines are tidied, and every list of the kind is needed", () => {
    expect(parseCorrection("conversation", { summary: " Wants rates ", lists: { openPoints: [" Send  the rate ", " "], ...none } }))
      .toEqual({ summary: "Wants rates", lists: { openPoints: ["Send the rate"], ...none } });
    for (const bad of [
      null, [], { summary: "x" }, { summary: "", lists: { openPoints: [] } }, { summary: "x", lists: {} }, { summary: "x", lists: { openPoints: [], ...none, needs: [] } },
      { summary: "x", lists: { openPoints: [1], ...none } }, { summary: "x", lists: { openPoints: Array(9).fill("a"), ...none } }, { summary: "x".repeat(701), lists: { openPoints: [], ...none } },
      { summary: "x", lists: { openPoints: [], ...none }, model: "m" },
    ]) expect(parseCorrection("conversation", bad)).toHaveProperty("error");
  });

  test("the mark survives later versions", () => {
    expect(wasCorrected(correctedModel())).toBe(true);
    expect(wasCorrected(correctedModel("openai/gpt"))).toBe(true);
    expect([wasCorrected(null), wasCorrected("openai/gpt"), wasCorrected("corrected-model")]).toEqual([false, false, false]);
  });

  test("the next summary is told about a correction, and only then", () => {
    const now = new Date("2026-12-30T09:00:00Z");
    expect(summaryContext([], now)).not.toContain("Corrected");
    expect(JSON.parse(summaryContext([], now, { summary: "They want LCL", openPoints: [] })).lastSummaryCorrectedByAPerson.summary).toBe("They want LCL");
  });
});
