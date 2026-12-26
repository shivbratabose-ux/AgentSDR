import { describe, expect, test } from "bun:test";
import { hasHiddenMark, hideDetails, learnedFrom, learnedVariables, pickLearned, sameWords, type LearnedMessage } from "./learning";

const details = { names: ["Asha Menon", "Asha", "Menon"], companies: ["Delmos Aviation Pvt. Ltd"] };

describe("hideDetails", () => {
  test("names, company, links, addresses and figures go; the wording stays", () => {
    const text = "Hi Asha,\n\nFor Delmos Aviation we quote Rs 1,20,000 by 12/01/2027. Delmos can book: {{booking_link}} or https://x.test/a?b=1. Mail asha@delmos.in or call +91 98765 43210. See delmos.in too.\n\nBest regards,\nRavi";
    const hidden = hideDetails(text, details);
    for (const secret of ["Asha", "asha", "Delmos", "delmos", "1,20,000", "2027", "98765", "x.test", "{{"]) expect(hidden).not.toContain(secret);
    expect(hidden).toStartWith("Hi ‹name›,\n\nFor ‹company› we quote Rs ‹number› by ‹number›.");
    expect(hidden).toEndWith("Best regards,\nRavi");
  });

  test("a name that is an ordinary word is only removed as a name", () => {
    expect(hideDetails("Will, I will send it. Willing?", { names: ["Will"], companies: [] })).toBe("‹name›, I will send it. Willing?");
    expect(hideDetails("नमस्ते आशा, कैसे हैं", { names: ["आशा"], companies: [null] })).toContain("‹name›");
  });
});

test("details are removed however the CRM stored their capitals", () => {
  for (const [name, company] of [["ASHA MENON", "DELMOS AVIATION PVT. LTD"], ["asha menon", "delmos aviation pvt. ltd"], ["Asha Menon", "Delmos Aviation Pvt. Ltd"]]) {
    const hidden = hideDetails("Hi Asha, Delmos is set. Tell Menon that DELMOS AVIATION is live. hi asha, thanks asha", { names: [name], companies: [company] });
    expect(hidden).toBe("Hi ‹name›, ‹company› is set. Tell ‹name› that ‹company› is live. hi ‹name›, thanks ‹name›");
  }
  expect(hideDetails("Hello McDonald, I will call.", { names: ["WILL MCDONALD"], companies: [] })).toBe("Hello ‹name›, I will call.");
});

describe("learnedFrom", () => {
  const ai = "Hi Asha,\n\nI hope this email finds you well. We would be delighted to schedule a call at your convenience.";
  const mine = "Hi Asha,\n\nShall we talk on Tuesday? It takes ten minutes and I will bring the customs example.";
  const base = { aiText: ai, sentText: mine, personWrote: true, personApproved: true, details };

  test("an edit keeps both versions, own words keep one", () => {
    expect(learnedFrom(base)).toMatchObject({ kind: "edited", firstDraft: expect.stringContaining("finds you well"), body: expect.stringContaining("ten minutes") });
    expect(learnedFrom({ ...base, aiText: null })).toMatchObject({ kind: "written", firstDraft: null });
  });

  test("an unchanged draft, or one with only a detail corrected, is approved wording", () => {
    expect(learnedFrom({ ...base, sentText: `${ai}\n` })?.kind).toBe("approved");
    expect(learnedFrom({ ...base, aiText: `${ai} It costs 500.`, sentText: `${ai} It costs 700.` })?.kind).toBe("approved");
    expect(learnedFrom({ ...base, sentText: ai, personApproved: false })).toBeNull();
  });

  test("what an AI assistant wrote, and very short or long messages, teach nothing", () => {
    expect(learnedFrom({ ...base, personWrote: false })).toBeNull();
    expect(learnedFrom({ ...base, aiText: null, personWrote: false })).toBeNull();
    expect(learnedFrom({ ...base, sentText: "Thanks, talk soon!" })).toBeNull();
    expect(learnedFrom({ ...base, sentText: "word ".repeat(600) })).toBeNull();
  });

  test("the customer's quoted message under a reply is never kept", () => {
    const sentText = `${mine}\n\nOn Tue, 22 Dec 2026, Asha Menon wrote:\n> Our secret margin is thin`;
    expect(learnedFrom({ ...base, sentText })!.body).not.toContain("secret margin");
    expect(learnedFrom({ ...base, sentText: `${ai}\n\nOn Tue, 22 Dec 2026, Asha wrote:\n> Hello` })?.kind).toBe("approved");
    expect(sameWords(ai, `${ai.replaceAll("\n\n", "\n")}\n\nOn Tue, 22 Dec 2026, Asha wrote:\n> Hello`)).toBe(true);
  });
});

test("own words come before drafts that were only accepted; nothing learned means no prompt", () => {
  const message = (kind: LearnedMessage["kind"], body: string): LearnedMessage => ({ kind, firstDraft: kind === "edited" ? "before" : null, body });
  const list = [message("approved", "a1"), message("edited", "e1"), message("approved", "a2"), message("written", "w1")];
  expect(pickLearned(list).map((item) => item.body)).toEqual(["e1", "w1", "a1"]);
  expect(learnedVariables([])).toBeNull();
  expect(learnedVariables([message("written", "w1")])).toEqual({ edited: false, messages: "<message>\n<sent>\nw1\n</sent>\n</message>" });
  expect(learnedVariables(list)!.edited).toBe(true);
  expect(hasHiddenMark("Hi ‹Name›,")).toBe(true);
  expect(hasHiddenMark("Use ‹ and › freely")).toBe(false);
});
