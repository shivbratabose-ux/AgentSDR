import { describe, expect, test } from "bun:test";
import { briefingEmail, briefingNotice, briefingSections, dayIn, dueBriefing, worthSending } from "./rules";

const india = "Asia/Kolkata";
const at = (iso: string) => new Date(iso);

describe("when a briefing is due", () => {
  const eight = { at: "08:00", weekdays: true };
  test("from its time until three hours later, in the organization's time zone", () => {
    expect(dueBriefing(eight, india, at("2026-12-30T02:29:00Z"))).toBeNull(); // 07:59
    expect(dueBriefing(eight, india, at("2026-12-30T02:30:00Z"))).toBe("2026-12-30");
    expect(dueBriefing(eight, india, at("2026-12-30T05:31:00Z"))).toBeNull(); // 11:01
  });
  test("weekends only when asked for, and never when off", () => {
    const saturday = at("2027-01-02T02:35:00Z");
    expect(dueBriefing(eight, india, saturday)).toBeNull();
    expect(dueBriefing({ ...eight, weekdays: false }, india, saturday)).toBe("2027-01-02");
    expect(dueBriefing({ at: null, weekdays: false }, india, saturday)).toBeNull();
  });
  test("late in the evening it still belongs to the day it was for", () => {
    expect(dueBriefing({ at: "23:30", weekdays: true }, india, at("2026-12-30T19:00:00Z"))).toBe("2026-12-30"); // 00:30 on the 31st
  });
});

test("the day is midnight to midnight, also over a year's end and a clock change", () => {
  expect(dayIn(india, at("2026-12-31T20:00:00Z"))).toEqual({ dayStart: at("2026-12-31T18:30:00Z"), dayEnd: at("2027-01-01T18:30:00Z") });
  const spring = dayIn("America/New_York", at("2026-03-08T15:00:00Z"));
  expect(spring.dayEnd.getTime() - spring.dayStart.getTime()).toBe(23 * 3_600_000);
});

describe("what it says", () => {
  const now = at("2026-12-30T03:00:00Z");
  const none = { counts: { total: 0, reply: 0, draft: 0, approval: 0, due: 0, other: 0 }, items: [], schedule: [], newLeads: { total: 0, items: [], contacted: [] }, approvals: { canReview: false, total: 0, items: [] } };
  const item = { leadKey: "r1", name: "Asha <b>", company: "Delmar", label: "Answer their email", reasons: ["Customer"], score: 80, since: "2026-12-29T03:00:00Z", href: "/crm/records/r1", buckets: ["reply" as const], also: [], level: "high" as const };
  const full = { ...none, counts: { ...none.counts, total: 12, reply: 12 }, items: Array.from({ length: 12 }, (_, n) => ({ ...item, leadKey: `r${n}` })),
    schedule: [{ id: "m", kind: "meeting" as const, at: "2026-12-30T05:00:00Z", endAt: null, title: "Intro call", name: "Raj", company: null, href: "/crm/records/r2", joinUrl: null }] };

  test("nothing to do is nothing to send", () => {
    expect([worthSending(none), worthSending(full)]).toEqual([false, true]);
  });
  test("the bell has numbers and no names", () => {
    const notice = briefingNotice("2026-12-30", full);
    expect(notice).toMatchObject({ dedupeKey: "briefing:2026-12-30", body: "1 meeting, 12 replies to write", href: "/today" });
    expect(JSON.stringify(notice)).not.toContain("Asha");
  });
  test("the email has the plan in local time, the source of every line, what it left out, and no markup of a lead's", () => {
    const sections = briefingSections(full, india, now);
    expect(sections.map((section) => [section.lines.length, section.more])).toEqual([[1, 0], [8, 4]]);
    const email = briefingEmail({ to: "me@x.example", baseUrl: "https://app.example", date: "2026-12-30", sections });
    expect(email.subject).toBe("Your briefing for Wednesday 30 December");
    expect(email.text).toContain("10:30 Intro call (Raj)");
    expect(email.text).toContain("waiting 1 day · Customer");
    expect(email.html).toContain('href="https://app.example/crm/records/r1"');
    expect(email.html).not.toContain("<b>");
  });
});
