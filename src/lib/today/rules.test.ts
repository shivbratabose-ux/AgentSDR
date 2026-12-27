import { describe, expect, test } from "bun:test";
import { CRM_ACTION_GROUPS } from "@/lib/crm/actionGroups";
import {
  activityCounts, activityLines, countItems, judgeApproval, judgeQueueRow, judgeTask, latePoints, rankNeeds, topOfEachBucket, waitedFor, whyContact,
  type QueueFacts, type TodayNeed,
} from "./rules";

const now = new Date("2026-12-27T12:00:00Z");
const ago = (days: number) => new Date(now.getTime() - days * 86_400_000);
const facts = (over: Partial<QueueFacts>): QueueFacts => ({
  group: "next_step", draftStatus: null, categoryKey: null, subcategoryKey: null, leadTier: null,
  nextActionAt: null, lastInboundAt: null, lastOutboundAt: null, ...over,
});
const need = (over: Partial<TodayNeed>): TodayNeed => ({
  leadKey: "a", name: "Asha", company: null, bucket: "due", label: "Follow up", reasons: [], score: 50, since: null, href: "/x", ...over,
});

describe("what a lead needs", () => {
  test("every group of the queue has words and a place", () => {
    for (const group of CRM_ACTION_GROUPS) expect(judgeQueueRow(facts({ group }), now).label).toBeTruthy();
  });
  test("a reply the AI failed on is a reply to answer, not an error", () => {
    const judged = judgeQueueRow(facts({ group: "problem", lastInboundAt: ago(0.1) }), now);
    expect(judged).toMatchObject({ bucket: "reply", label: "Answer their reply", reasons: ["The AI could not process it"] });
    expect(judgeQueueRow(facts({ group: "problem", lastInboundAt: ago(2), lastOutboundAt: ago(1) }), now).bucket).toBe("other");
    expect(judgeQueueRow(facts({ group: "problem", draftStatus: "delivery_uncertain", lastInboundAt: ago(1) }), now).label).toContain("delivered");
  });
  test("a refusal or an out-of-office is not a reply to answer", () => {
    expect(judgeQueueRow(facts({ lastInboundAt: ago(4) }), now).bucket).toBe("reply");
    expect(judgeQueueRow(facts({ lastInboundAt: ago(4), categoryKey: "not_interested" }), now).bucket).toBe("other");
    expect(judgeQueueRow(facts({ lastInboundAt: ago(4), subcategoryKey: "out_of_office" }), now).bucket).toBe("other");
  });
  test("a follow-up with a draft is reviewed, one without is done", () => {
    expect(judgeQueueRow(facts({ group: "follow_up", draftStatus: "awaiting_review" }), now).bucket).toBe("draft");
    expect(judgeQueueRow(facts({ group: "follow_up", draftStatus: "failed" }), now).bucket).toBe("due");
  });
  test("interested, strong and late leads come first, and say why", () => {
    const plain = judgeTask({ title: "Call", dueAt: ago(0.1), categoryKey: null, leadTier: "B" }, now);
    const strong = judgeTask({ title: "Call", dueAt: ago(4), categoryKey: "interested", leadTier: "A" }, now);
    expect(strong.score).toBeGreaterThan(plain.score);
    expect(strong.reasons).toEqual(["Interested lead", "Strong lead score"]);
    expect(judgeApproval({ requestedBy: "Ravi", createdAt: ago(4), categoryKey: "interested", leadTier: "A" }, now).score).toBe(100);
  });
  test("lateness counts up to a month", () => {
    expect([null, ago(0.5), ago(2), ago(10), ago(31)].map((since) => latePoints(since, now))).toEqual([0, 0, 10, 15, 0]);
  });
});

describe("the list", () => {
  test("a lead that needs two things is one row, counted in both", () => {
    const items = rankNeeds([
      need({ label: "Task: Call", score: 45, reasons: ["Customer"] }),
      need({ bucket: "draft", label: "Review the drafted reply", score: 70, reasons: ["Customer", "Starred"] }),
      need({ leadKey: "b", score: 60 }),
    ]);
    expect(items.map((item) => item.leadKey)).toEqual(["a", "b"]);
    expect(items[0]).toMatchObject({ label: "Review the drafted reply", also: ["Task: Call"], buckets: ["draft", "due"], reasons: ["Customer", "Starred"], level: "high" });
    expect(countItems(items)).toEqual({ total: 2, reply: 0, draft: 1, approval: 0, due: 2, other: 0 });
  });
  test("an email and the CRM's own reply are one job", () => {
    const [item] = rankNeeds([need({ bucket: "reply", label: "Answer their email", score: 80 }), need({ bucket: "reply", label: "Answer their reply" }), need({ label: "Task: Call" })]);
    expect(item!.also).toEqual(["Task: Call"]);
  });
  test("among equals the longest wait is first, and no date is last", () => {
    const items = rankNeeds([need({ leadKey: "none" }), need({ leadKey: "new", since: ago(1).toISOString() }), need({ leadKey: "old", since: ago(9).toISOString() })]);
    expect(items.map((item) => item.leadKey)).toEqual(["old", "new", "none"]);
  });
  test("a quiet bucket is not cut off by a busy one", () => {
    const items = rankNeeds([...Array.from({ length: 9 }, (_, i) => need({ leadKey: `d${i}`, score: 90 })), need({ leadKey: "z", bucket: "other", score: 5 })]);
    const top = topOfEachBucket(items, 3);
    expect(top).toHaveLength(4);
    expect(top.at(-1)!.leadKey).toBe("z");
  });
  test("waiting time in words", () => {
    expect([0.01, 0.25, 1, 3.5].map((days) => waitedFor(ago(days).toISOString(), now))).toEqual(["under 1 h", "6 h", "1 day", "3 days"]);
  });
});

describe("what the automation did", () => {
  const event = (id: string, type: string, recordId: string | null, who = "Asha") => ({ id, type, recordId, who, at: now });
  test("a run of the same thing is one line that counts leads, and bookkeeping is left out", () => {
    const lines = activityLines([
      event("1", "classification.failed", "r1"), event("2", "workflow.state_changed", "r1"), event("3", "classification.failed", "r1"),
      event("4", "classification.failed", "r2"), event("5", "draft.generated", null),
    ]);
    expect(lines.map((line) => [line.text, line.others, line.failed, line.href])).toEqual([
      ["Could not sort a reply", 1, true, "/crm/records/r1"], ["Wrote a draft", 0, false, null],
    ]);
  });
  test("a run at the end of the list is still counted whole", () => {
    expect(activityLines([event("1", "draft.generated", "r1"), event("2", "draft.generated", "r2"), event("3", "reply.received", "r3")], 1)).toMatchObject([{ others: 1 }]);
  });
  test("counts leave out what did not happen", () => {
    expect(activityCounts(new Map([["draft.generated", 3], ["unknown", 4]]))).toEqual([{ text: "drafts written", count: 3, failed: false }]);
  });
});

describe("why contact someone", () => {
  test("the two strongest matches, never what is missing or did not match", () => {
    expect(whyContact([
      { kind: "fit_unknown", label: "Role: no data", points: 60 }, { kind: "fit_miss", label: "Too small", points: 0 },
      { kind: "intent", label: "Opened twice", points: 10 }, { kind: "fit", label: "Right role", points: 25 }, { kind: "fit", label: "Right industry", points: 50 },
    ])).toEqual(["Right industry", "Right role"]);
    expect(whyContact([])).toEqual([]);
  });
});
