import { describe, expect, test } from "bun:test";
import { isAutomatedSender, isAutoReplySubject, isAutoReplyText, machineMailFromHeaders } from "./machineMail";

const read = (headers: Record<string, string>) => machineMailFromHeaders((name) => headers[name]);

describe("mail no person wrote", () => {
  test("auto-replies are told by their headers", () => {
    expect(read({ "Auto-Submitted": "auto-replied", "In-Reply-To": "<a@b>" })).toBe("auto_reply");
    expect(read({ "Auto-Submitted": "auto-generated (rejected)" })).toBe("auto_reply");
    expect(read({ "X-Autoreply": "yes" })).toBe("auto_reply");
    expect(read({ "Auto-Submitted": "no" })).toBeNull();
    expect(read({})).toBeNull();
  });

  test("a newsletter is bulk, but a person answering through a list is not", () => {
    expect(read({ "List-Unsubscribe": "<mailto:x@y>" })).toBe("bulk");
    expect(read({ Precedence: "Bulk" })).toBe("bulk");
    expect(read({ "List-Unsubscribe": "<mailto:x@y>", "In-Reply-To": "<a@b>" })).toBeNull();
  });

  test("subjects: the prefix a mail program adds, not a person talking about it", () => {
    for (const subject of ["Automatic reply: Customs software", "Out of Office: back Monday", "Out of the office Re: hello", "Auto-reply", "Abwesenheitsnotiz: x", "Réponse automatique : x"]) {
      expect(isAutoReplySubject(subject)).toBe(true);
    }
    for (const subject of ["Re: Out of office", "Re: Customs software", "Automation project", "Oooh nice", null]) expect(isAutoReplySubject(subject)).toBe(false);
  });

  test("no-reply senders and delivery reports", () => {
    expect(isAutomatedSender("no-reply@x.com", "Hi")).toBe(true);
    expect(isAutomatedSender("asha@x.com", "Undeliverable: hello")).toBe(true);
    expect(isAutomatedSender("asha@x.com", "Hello")).toBe(false);
  });
});

describe("isAutoReplyText", () => {
  test("knows a notice that opens the text, and leaves a person's own words alone", () => {
    for (const text of ["Out of office: travelling this week.", "Automatic reply\nI am away.", "  out of the office"]) expect(isAutoReplyText(text)).toBe(true);
    for (const text of ["Out of office today, but yes, go ahead", "I am out of office: call me", "Thanks!", "", null]) expect(isAutoReplyText(text)).toBe(false);
  });
});
