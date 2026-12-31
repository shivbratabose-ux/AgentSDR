import { describe, expect, test } from "bun:test";
import { OPEN_POINTS_MAX, readThreadSummary, SUMMARY_MAX, summaryContext, SUMMARY_MESSAGES_MAX, worthSummarizing } from "./threadSummary";

const answer = (over: Record<string, unknown> = {}) => JSON.stringify({ summary: "They want prices.", openPoints: ["Send prices"], urgency: "high", urgencyReason: "Deadline Friday", promises: [], ...over });

describe("conversation summary", () => {
  test("a usable answer is cleaned and capped", () => {
    expect(readThreadSummary(answer({ summary: " They \n want prices. " })).summary).toBe("They want prices.");
    expect(readThreadSummary(answer({ summary: "x".repeat(2_000) })).summary.length).toBeLessThanOrEqual(SUMMARY_MAX);
    expect(readThreadSummary(answer({ openPoints: [...Array(9).fill("a point"), "", 4] })).openPoints).toHaveLength(OPEN_POINTS_MAX);
    expect(readThreadSummary(answer({ openPoints: [] })).openPoints).toEqual([]);
  });

  test("an unusable answer is refused, so it is asked again", () => {
    for (const over of [{ summary: " " }, { urgency: "critical" }, { openPoints: "none" }, { promises: undefined }]) expect(() => readThreadSummary(answer(over))).toThrow();
    expect(() => readThreadSummary("null")).toThrow();
  });

  test("the model reads the newest messages, oldest first, without quoted history", () => {
    const messages = Array.from({ length: SUMMARY_MESSAGES_MAX + 3 }, (_, index) => ({
      id: String(index), from: "them" as const, sender: "a@b.test", at: new Date(2026, 0, index + 1), subject: null,
      text: `Message ${index}\n\nOn Mon, 1 Dec 2026 Sales wrote:\n> OLD`,
    })).reverse();
    const context = JSON.parse(summaryContext(messages, new Date())) as { earlierMessagesLeftOut: number; messages: { text: string }[] };
    expect(context.earlierMessagesLeftOut).toBe(3);
    expect(context.messages[0]!.text).toBe("Message 3");
    expect(context.messages).toHaveLength(SUMMARY_MESSAGES_MAX);
  });

  test("one short email is not worth a call by itself", () => {
    expect(worthSummarizing([{ bodyText: "Thanks!" }])).toBe(false);
    expect(worthSummarizing([{ bodyText: "word ".repeat(200) }])).toBe(true);
    expect(worthSummarizing([{ bodyText: "Hi" }, { bodyText: "Hello" }])).toBe(true);
    expect(worthSummarizing([])).toBe(false);
  });
});
