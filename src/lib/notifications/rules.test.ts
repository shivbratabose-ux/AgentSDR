import { describe, expect, test } from "bun:test";
import { responsibleMembers } from "@/lib/crm/responsible";
import {
  agoLabel, approvalDecidedNotice, followUpDueNotice, notificationEmail, parseNotificationSettings, replyOverdueNotice, taskDueNotice,
  type ApprovalResult,
} from "./rules";

const lead = { name: "Asha Menon", company: "Delmos" };
const approval = { id: "a1", recordId: "r1", decidedBy: "Boss", note: null };
const result = (over: Partial<ApprovalResult>): ApprovalResult => ({ decision: "approve", sent: false, deliveryUnconfirmed: false, rewritten: false, problem: null, ...over });

describe("notices", () => {
  test("a task moved to a new time is a new notice; the same time is not", () => {
    const task = { id: "t1", title: "Call\nthem", recordId: "r1", dueAt: new Date("2026-12-26T09:00:00Z") };
    const first = taskDueNotice(task, lead);
    expect(first).toMatchObject({ title: "Task due: Call them", body: "Asha Menon · Delmos", href: "/crm/records/r1" });
    expect(taskDueNotice({ ...task, title: "Renamed" }, lead).dedupeKey).toBe(first.dedupeKey);
    expect(taskDueNotice({ ...task, dueAt: new Date("2026-12-27T09:00:00Z") }, lead).dedupeKey).not.toBe(first.dedupeKey);
  });

  test("long text from a lead is cut, and a sender outside the CRM opens the inbox", () => {
    const notice = replyOverdueNotice({ messageId: "m", subject: "x".repeat(900), recordId: null }, { name: "someone@x.test", company: null });
    expect(notice.body!.length).toBe(200);
    expect(notice.href).toBe("/outreach/inbox");
    expect(followUpDueNotice({ recordId: "r", dueAt: new Date(0), note: "  " }, lead).body).toBeNull();
  });

  test("a decision says what really happened to the message", () => {
    const title = (over: Partial<ApprovalResult>) => approvalDecidedNotice(approval, result(over), lead).title;
    expect(title({ sent: true })).toBe("Boss approved your message to Asha Menon, and it was sent");
    expect(title({ problem: "Mailbox disconnected" })).toContain("but it was not sent");
    expect(title({ deliveryUnconfirmed: true, problem: "no answer" })).toContain("may not have been delivered");
    expect(title({ decision: "reject" })).toContain("rejected");
    expect(title({ decision: "outdated" })).toContain("Ask again");
    expect(approvalDecidedNotice({ ...approval, note: "Shorter" }, result({ decision: "request_changes", rewritten: true }), lead).body).toBe("Boss: Shorter The AI rewrote it and it is waiting for approval again.");
  });
});

test("settings: only known kinds, nothing extra", () => {
  const briefing = { at: "08:00", weekdays: true };
  expect(parseNotificationSettings({ off: ["reply_overdue", "task_due", "task_due"], email: true, briefing })).toEqual({ off: ["task_due", "reply_overdue"], email: true, briefing });
  for (const bad of [null, [], { off: [] }, { off: ["x"], email: true, briefing }, { off: ["briefing"], email: true, briefing }, { off: [], email: "yes", briefing }, { off: [], email: true, briefing, userId: "u" },
    { off: [], email: true }, { off: [], email: true, briefing: { at: "8", weekdays: true } }, { off: [], email: true, briefing: { at: null } }]) {
    expect(parseNotificationSettings(bad)).toBeNull();
  }
});

test("whose desk: the first candidate still here, else owners and admins", () => {
  const members = [{ userId: "rep", role: "member" }, { userId: "own", role: "owner" }, { userId: "adm", role: "member, admin" }];
  const ids = (candidates: (string | null)[]) => responsibleMembers(candidates, members).members.map((m) => m.userId);
  expect(ids(["rep", "own"])).toEqual(["rep"]);
  expect(ids(["gone", null, "rep"])).toEqual(["rep"]);
  expect(ids(["gone", null])).toEqual(["own", "adm"]);
});

test("the email escapes what leads wrote and counts what it leaves out", () => {
  const one = { title: "Task due: <b>x</b>", body: "\"A\" & B", href: "/crm/records/r1" };
  const single = notificationEmail({ to: "a@b.c", baseUrl: "https://app.test", items: [one] });
  expect(single.html).toContain("Task due: &lt;b&gt;x&lt;/b&gt;");
  expect(single.html).not.toContain("<b>x");
  expect(single.text).toContain("https://app.test/crm/records/r1");
  const many = notificationEmail({ to: "a@b.c", baseUrl: "https://app.test", items: Array.from({ length: 13 }, () => one) });
  expect(many.subject).toBe("13 things need you in AgentSDR");
  expect(many.text).toContain("And 3 more");
});

test("ages", () => {
  const now = new Date("2026-12-26T12:00:00Z");
  const ago = (minutes: number) => agoLabel(new Date(now.getTime() - minutes * 60_000).toISOString(), now);
  expect([ago(0), ago(5), ago(125), ago(1500), ago(3000)]).toEqual(["just now", "5 min ago", "2 h ago", "yesterday", "2 days ago"]);
});
