import { describe, expect, test } from "bun:test";
import { approvalFingerprintText, approvalNoteError, sendGate, type ApprovalContent, type CrmSender } from "./approvalRules";

const content: ApprovalContent = {
  channel: "email", accountRef: "us@x.com", threadId: "t1", contactId: null,
  toEmail: "lead@y.com", toPhone: null, cc: ["a@y.com", "b@y.com"], bcc: [],
  subject: "Hello", bodyText: "Hi there", bodyHtml: null,
  meeting: { action: "book", startAt: "2026-12-28T10:00:00Z", timeZone: "UTC", attendeeEmail: "lead@y.com", fromBookingUid: null },
};
const print = (change: Partial<ApprovalContent> = {}) => approvalFingerprintText({ ...content, ...change });

describe("approval fingerprint", () => {
  test("any change to who, from where or what makes a new fingerprint", () => {
    const changes: Partial<ApprovalContent>[] = [
      { channel: "linkedin" }, { accountRef: "other@x.com" }, { threadId: "t2" }, { contactId: "c" },
      { toEmail: "someone@else.com" }, { toPhone: "+911" }, { cc: ["a@y.com"] }, { cc: [...content.cc, "c@y.com"] },
      { bcc: ["hidden@z.com"] }, { subject: "Hello!" }, { bodyText: "Hi there." }, { bodyHtml: "<p>Hi</p>" },
      { meeting: null }, { meeting: { ...content.meeting!, startAt: "2026-12-28T11:00:00Z" } },
    ];
    const prints = changes.map((change) => print(change));
    expect(prints).not.toContain(print());
    expect(new Set(prints).size).toBe(changes.length);
  });
  test("a cc is not mistaken for a bcc", () => {
    expect(print({ cc: ["q@y.com"], bcc: [] })).not.toBe(print({ cc: [], bcc: ["q@y.com"] }));
  });
  test("address order and case, and how a date is written, do not matter", () => {
    expect(print({ toEmail: "Lead@Y.com", cc: ["B@y.com", "a@y.com"], meeting: { ...content.meeting!, startAt: "2026-12-28T10:00:00.000Z" } })).toBe(print());
  });
});

describe("send gate", () => {
  const member: CrmSender = { kind: "person", userId: "u", name: "Sam", canReview: false };
  const reviewer: CrmSender = { ...member, canReview: true };
  const assistant: CrmSender = { kind: "assistant", userId: "u", name: "Priya via AI assistant" };
  const system: CrmSender = { kind: "system" };
  const gate = (sender: CrmSender, extra: Partial<Parameters<typeof sendGate>[0]> = {}) =>
    sendGate({ required: true, approved: false, revision: 1, sender, ...extra });

  test("off: everyone sends as before", () => {
    for (const sender of [member, reviewer, assistant, system]) expect(gate(sender, { required: false, revision: 3 })).toBe("send");
  });
  test("on: a member and an assistant need approval, a reviewer's send is recorded as one", () => {
    expect(gate(member)).toBe("needs_approval");
    expect(gate(assistant)).toBe("needs_approval");
    expect(gate(reviewer)).toBe("send_and_record_approval");
  });
  test("approved content goes out whoever sends it", () => {
    for (const sender of [member, assistant, system]) expect(gate(sender, { approved: true, revision: 4 })).toBe("send");
  });
  test("the automatic sender sends only what the sequence itself wrote", () => {
    expect(gate(system)).toBe("send");
    expect(gate(system, { revision: 2 })).toBe("needs_approval");
  });
});

test("sending back or rejecting needs a reason", () => {
  expect(approvalNoteError("approve", null)).toBeNull();
  expect(approvalNoteError("request_changes", "  ")).toBe("Say what should change");
  expect(approvalNoteError("reject", null)).toBe("Say why this is rejected");
  expect(approvalNoteError("reject", "Wrong price")).toBeNull();
});
