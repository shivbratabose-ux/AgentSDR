import { expect, test } from "bun:test";
import { buildBrief, type BriefFacts } from "./briefRules";

const at = new Date("2026-12-20T09:00:00Z");
const bare: BriefFacts = { person: { name: "Asha Menon", title: null, linkedinUrl: null }, company: null, stage: null, owner: null, score: null, conversation: null, messages: [], lastMeeting: null, tasks: [] };

test("a first meeting with someone unknown still has something to go on, and claims nothing", () => {
  const brief = buildBrief(bare, "r1");
  expect(brief.sections.map((section) => section.lines)).toEqual([["Asha Menon"]]);
  expect(brief.agenda).toEqual(["Ask what they need, who decides, and by when", "Agree the next step and its date"]);
  expect(brief.links).toEqual([]);
});

test("the agenda starts with what we owe them, says each thing once, and stays short", () => {
  const { agenda } = buildBrief({
    ...bare,
    conversation: { summary: "Wants LCL", openPoints: ["Send rates", "send rates"], at },
    lastMeeting: { recordingId: "x", at, summary: "Good", needs: ["A", "B", "C", "D"], objections: ["Too slow"], promises: ["A quote"], pricing: null },
  }, "r1");
  expect(agenda).toEqual(["Say where this stands: A quote", "Settle: Send rates", "Come back to: Too slow", "Check this is still what they need: A", "Check this is still what they need: B", "Check this is still what they need: C", "Agree the next step and its date"]);
});

test("every part names its source, with its date where it can go out of date", () => {
  const { sections, links } = buildBrief({
    ...bare, person: { ...bare.person, linkedinUrl: "asha-menon" }, company: { name: "Delmar", domain: "delmar.example" },
    messages: [{ inbound: true, channel: "email", subject: "Rates", text: "Hello\n\nagain", at }], tasks: [{ title: "Call", dueAt: at }],
    lastMeeting: { recordingId: "x", at, summary: "Good", needs: [], objections: [], promises: [], pricing: "USD 40" },
  }, "r1");
  expect(sections.every((section) => section.source.href.startsWith("/crm/") && section.source.label)).toBe(true);
  expect(sections.find((section) => section.title === "Latest messages")).toMatchObject({ lines: ["They wrote (Email, 2026-12-20): Rates: Hello again"], source: { at: at.toISOString() } });
  expect(sections.find((section) => section.title === "Last meeting")?.source.href).toBe("/crm/meetings?m=rec:x");
  expect(links.map((link) => link.href)).toEqual(["https://delmar.example", "https://www.linkedin.com/in/asha-menon"]);
});
