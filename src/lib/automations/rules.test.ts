import { describe, expect, test } from "bun:test";
import { describeScope, describeWhen, latestSlot, nextSlot, parseAutomation, type AutomationInput } from "./rules";

const india = "Asia/Kolkata";
const at = (iso: string) => new Date(iso);
const good: AutomationInput = { name: "Quiet", schedule: { days: [1], at: "09:00" }, scope: { stageId: null, quietDays: 14, owner: "mine" }, action: { kind: "notify" }, maxLeads: 25 };

describe("when it runs", () => {
  const monday = { days: [1], at: "09:00" };
  test("weekly, by the organization's own calendar", () => {
    // Monday 28 December 2026, 09:00 in India is 03:30 UTC.
    expect(latestSlot(monday, india, at("2026-12-30T10:00:00Z"))).toEqual(at("2026-12-28T03:30:00Z"));
    expect(latestSlot(monday, india, at("2026-12-28T03:29:00Z"))).toEqual(at("2026-12-21T03:30:00Z"));
    expect(nextSlot(monday, india, at("2026-12-28T03:30:00Z"))).toEqual(at("2027-01-04T03:30:00Z"));
  });
  test("Monday early in India is still Sunday in UTC", () => {
    expect(latestSlot({ days: [1], at: "02:00" }, india, at("2026-12-27T21:00:00Z"))).toEqual(at("2026-12-27T20:30:00Z"));
  });
  test("weekdays leave out the weekend, and a clock change does not move the hour", () => {
    const weekdays = { days: [1, 2, 3, 4, 5], at: "09:00" };
    expect(latestSlot(weekdays, "UTC", at("2027-01-03T12:00:00Z"))).toEqual(at("2027-01-01T09:00:00Z"));
    expect(latestSlot({ days: [7], at: "09:00" }, "America/New_York", at("2026-03-08T20:00:00Z"))).toEqual(at("2026-03-08T13:00:00Z"));
  });
  test("in words", () => {
    expect([[1, 2, 3, 4, 5, 6, 7], [1, 2, 3, 4, 5], [1, 3, 5]].map((days) => describeWhen({ days, at: "09:00" }))).toEqual(["Every day at 09:00", "Every weekday at 09:00", "Every Monday, Wednesday and Friday at 09:00"]);
    expect(describeScope({ stageId: "x", quietDays: 1, owner: "nobody" }, "New", "Rep")).toBe("leads without an owner in New, no contact for 1 day");
  });
});

describe("what the form may ask for", () => {
  test("days are sorted and said once", () => {
    expect(parseAutomation({ ...good, name: "  Quiet \n leads ", schedule: { days: [5, 1, 5], at: "09:00" } })).toEqual({ ...good, name: "Quiet leads", schedule: { days: [1, 5], at: "09:00" } });
  });
  test("everything else is refused, and so is anything that would write to a lead", () => {
    for (const bad of [
      null, [], {}, { ...good, extra: 1 }, { ...good, name: " " }, { ...good, name: "x".repeat(81) },
      { ...good, schedule: { days: [], at: "09:00" } }, { ...good, schedule: { days: [8], at: "09:00" } }, { ...good, schedule: { days: [1], at: "9" } },
      { ...good, scope: { stageId: "x", quietDays: 1, owner: "mine" } }, { ...good, scope: { stageId: null, quietDays: -1, owner: "mine" } },
      { ...good, scope: { stageId: null, quietDays: 0, owner: "anyone" } }, { ...good, scope: { stageId: null, quietDays: 1, owner: "them" } },
      { ...good, action: { kind: "send", body: "Hi" } }, { ...good, action: { kind: "task", title: "", dueInDays: 0, assignTo: "me" } }, { ...good, action: { kind: "task", title: "Call", dueInDays: 1.5, assignTo: "me" } },
      { ...good, maxLeads: 0 }, { ...good, maxLeads: 101 },
    ]) expect(parseAutomation(bad)).toHaveProperty("error");
  });
});
