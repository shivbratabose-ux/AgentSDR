import { describe, expect, test } from "bun:test";
import { buildDraftPrompt } from "@/lib/crm/ai/draft";
import { resumeAfterMeetingFollowUp } from "@/lib/crm/meetingFollowUpRules";
import { buildMeetingRecap, canFollowUp, hasMeetingContent, MEETING_FOLLOW_UP_INSTRUCTIONS, parseFollowUpEmailRequest } from "./followUpEmail";
import type { MeetingLogEntry } from "./types";

const now = new Date("2026-12-31T06:00:00Z");
const notes = {
  summary: "They want LCL rates.", needs: ["LCL rates"], objections: ["OBJECTION"], pricing: "USD 40", promises: ["Send the price list"], decisionMakers: ["BOSS"], sentiment: "negative",
  nextSteps: [{ id: "s1", title: "Send the price list", owner: "us", dueInDays: 2, why: "asked" }, { id: "s2", title: "Share volumes", owner: "them", dueInDays: null, why: "" }],
  suggestedStage: { name: "STAGE" }, suggestedFields: [], applied: { tasks: [], stage: false, fields: [] },
};
const entry = (over: Record<string, unknown> = {}) => ({
  id: "mt:x", startAt: "2026-12-30T20:00:00Z", endAt: "2026-12-30T21:00:00Z", title: "Demo", status: "booked", lead: { recordId: "r" }, meetingId: "m", outcome: "showed",
  answer: "undecided", answerNotes: "Seems slow to decide", recording: { id: "c", summaryMarkdown: "# Fathom", notes }, ...over,
}) as unknown as MeetingLogEntry;

describe("when a follow-up email can be written", () => {
  test("only for a meeting that took place, with its lead", () => {
    expect(canFollowUp(entry(), now)).toBe(true);
    for (const over of [{ status: "cancelled" }, { lead: null }, { endAt: "2026-12-31T07:00:00Z" }, { outcome: "no_show" }, { outcome: null }]) expect(canFollowUp(entry(over), now)).toBe(false);
  });
  test("a recorded call that is no CRM meeting counts as held", () => {
    expect(canFollowUp(entry({ meetingId: null, outcome: null }), now)).toBe(true);
    expect(canFollowUp(entry({ meetingId: null, outcome: null, recording: null }), now)).toBe(false);
  });
  test("an answer alone does not say what was agreed", () => {
    expect(hasMeetingContent(entry())).toBe(true);
    expect(hasMeetingContent(entry({ recording: null }))).toBe(true);
    expect(hasMeetingContent(entry({ recording: null, answerNotes: " " }))).toBe(false);
  });
});

describe("what the AI is told", () => {
  const recap = buildMeetingRecap(entry(), " Mention the workshop ", "Asia/Kolkata", "Fathom text");
  test("what was said and agreed, on the local day; no judgement about the person", () => {
    expect(recap).toMatchObject({ title: "Demo", summary: "They want LCL rates.", wePromised: ["Send the price list"], nextSteps: [{ who: "us", what: "Send the price list" }, { who: "them", what: "Share volumes" }], mention: "Mention the workshop" });
    expect(recap.heldOn).toMatch(/^Thursday,? 31 December 2026$/);
    expect(recap.internalNotes).toContain("Seems slow to decide");
    for (const inner of ["OBJECTION", "BOSS", "negative", "STAGE", "USD 40"]) expect(JSON.stringify(recap)).not.toContain(inner);
  });
  test("without our notes, the recorder's summary", () => {
    expect(buildMeetingRecap(entry({ recording: { id: "c", summaryMarkdown: "x", notes: null } }), null, "UTC", "Fathom text").summary).toBe("Fathom text");
  });
  test("the notes reach the AI as data, never inside its instructions", () => {
    const prompt = buildDraftPrompt({
      channel: "email", sequenceStep: { name: "x", position: 1, stepType: "follow_up", aiInstructions: MEETING_FOLLOW_UP_INSTRUCTIONS }, knowledge: [], person: { id: "p" } as never, recentConversation: [],
      acceptedClassification: { categoryKey: "other", reasoning: "x" }, meetingRecap: recap,
    });
    expect(prompt.snapshot.meetingRecap).toEqual(recap);
    expect(prompt.systemPrompt).not.toContain("LCL");
    expect(prompt.systemPrompt).toContain("meetingRecap");
  });
});

test("the request is checked", () => {
  expect(parseFollowUpEmailRequest({})).toEqual({ value: { mention: null, mailbox: null } });
  expect(parseFollowUpEmailRequest({ mention: " a ", mailbox: "A@b.test " })).toEqual({ value: { mention: "a", mailbox: "a@b.test" } });
  for (const bad of [null, [], { mention: 1 }, { mailbox: {} }, { to: "x" }, { mention: "x".repeat(2_001) }]) expect(parseFollowUpEmailRequest(bad)).toHaveProperty("error");
});

test("the lead goes back to what it was waiting for, unless that has passed", () => {
  const draft = (resumeAt: string | null) => ({ meetingFollowUp: { entryId: "mt:x", recordingId: null, recap: {} as never, resumeAt } });
  expect(resumeAfterMeetingFollowUp(draft("2027-01-05T04:30:00.000Z"), now)).toEqual(new Date("2027-01-05T04:30:00Z"));
  for (const none of [draft("2026-12-01T00:00:00.000Z"), draft(null), { meetingFollowUp: null }]) expect(resumeAfterMeetingFollowUp(none, now)).toBeNull();
});
