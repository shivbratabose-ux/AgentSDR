import { describe, expect, test } from "bun:test";
import { byPriority, judgeAttention, waitedLabel, type AttentionFacts } from "./attention";

const now = new Date("2026-12-25T12:00:00Z");
const hoursAgo = (hours: number) => new Date(now.getTime() - hours * 3_600_000);
const facts = (over: Partial<AttentionFacts> = {}): AttentionFacts => ({
  receivedAt: hoursAgo(2), fromEmail: "asha@lead.test", subject: "Re: Customs software", bodyText: "Thanks, noted.", machine: null,
  starred: false, answered: false, handled: false, doNotContact: false,
  crm: { workflowState: "action_required", categoryKey: "other", subcategoryKey: null }, leadTier: null, aiUrgency: null, ...over,
});
const judge = (over: Partial<AttentionFacts> = {}, replyWithinHours = 24) => judgeAttention(facts(over), { now, replyWithinHours });
const crm = (workflowState: string, categoryKey: string | null, subcategoryKey: string | null = null) => ({ workflowState, categoryKey, subcategoryKey });

describe("needs reply", () => {
  test("an unanswered email from a person does, whether or not the CRM knows them", () => {
    expect(judge().needsReply).toBe(true);
    expect(judge({ crm: null }).needsReply).toBe(true);
  });

  test("answered, marked, do-not-contact, machine-sent and very old emails do not", () => {
    for (const over of [
      { answered: true }, { handled: true }, { doNotContact: true }, { machine: "auto_reply" as const }, { machine: "bulk" as const },
      { subject: "Automatic reply: away" }, { fromEmail: "no-reply@x.test" }, { receivedAt: hoursAgo(61 * 24) },
    ]) expect(judge(over).needsReply).toBe(false);
  });

  test("a stage counts only once it was read from this reply", () => {
    expect(judge({ crm: crm("idle", "not_interested") }).needsReply).toBe(false);
    expect(judge({ crm: crm("idle", "other", "out_of_office") }).needsReply).toBe(false);
    expect(judge({ crm: crm("closed", "interested") }).needsReply).toBe(false);
    // They wrote again, and without an AI key the new reply is never classified.
    expect(judge({ crm: crm("error", "not_interested") }).needsReply).toBe(true);
    expect(judge({ crm: crm("classifying", "other", "out_of_office") }).needsReply).toBe(true);
  });

  test("the AI's urgency never decides it", () => {
    expect(judge({ aiUrgency: "low" }).needsReply).toBe(true);
    expect(judge({ aiUrgency: "high", answered: true }).needsReply).toBe(false);
  });
});

describe("overdue", () => {
  test("starts after the organization's reply time, and only while a reply is needed", () => {
    expect(judge({ receivedAt: hoursAgo(24) }).overdue).toBe(false);
    expect(judge({ receivedAt: hoursAgo(25) }).overdue).toBe(true);
    expect(judge({ receivedAt: hoursAgo(5) }, 4).overdue).toBe(true);
    expect(judge({ receivedAt: hoursAgo(25), answered: true }).overdue).toBe(false);
  });
});

describe("priority", () => {
  test("an interested lead is high, an unknown sender saying thanks is low", () => {
    expect(judge({ crm: crm("action_required", "interested") }).level).toBe("high");
    expect(judge({ crm: null }).level).toBe("low");
    expect(judge().level).toBe("normal");
  });

  test("only what they wrote counts, not our quoted question or a link", () => {
    expect(judge({ bodyText: "Fine.\n\nOn Mon, 1 Dec 2026 Sales wrote:\n> Can we talk? It is urgent." }).reasons).toEqual([]);
    expect(judge({ bodyText: "See https://x.test/?a=1" }).reasons).toEqual([]);
    expect(judge({ bodyText: "Can you send prices by tomorrow?" }).reasons).toEqual(["Mentions a deadline or urgency", "Asks a question"]);
  });

  test("the score stays between 0 and 100 and the AI moves it a little", () => {
    const most = judge({ crm: crm("action_required", "interested"), receivedAt: hoursAgo(100), starred: true, leadTier: "A", aiUrgency: "high", bodyText: "Urgent: when?" });
    expect(most.score).toBe(100);
    expect(judge({ aiUrgency: "low", crm: null }).score).toBeGreaterThanOrEqual(0);
    expect(judge({ aiUrgency: "low" }).score).toBeLessThan(judge().score);
    expect(judge({ aiUrgency: "high" }).score).toBeGreaterThan(judge().score);
  });

  test("ties go to whoever waited longest", () => {
    const list = [judge({ receivedAt: hoursAgo(1) }), judge({ receivedAt: hoursAgo(9) }), judge({ crm: crm("waiting", "interested") })].sort(byPriority);
    expect(list.map((item) => item.waitingSince)).toEqual([hoursAgo(2), hoursAgo(9), hoursAgo(1)].map((at) => at.toISOString()));
  });

  test("how long it waited, for the badge", () => {
    expect(waitedLabel(hoursAgo(0.5).toISOString(), now)).toBe("under 1h");
    expect(waitedLabel(hoursAgo(26).toISOString(), now)).toBe("26h");
    expect(waitedLabel(hoursAgo(75).toISOString(), now)).toBe("3d");
  });
});
