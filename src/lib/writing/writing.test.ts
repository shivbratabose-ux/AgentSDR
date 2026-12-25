import { describe, expect, test } from "bun:test";
import { compareTexts } from "./compare";
import { EMPTY_WRITING_PROFILE, isEmptyWritingProfile, parseWritingMode, parseWritingProfile, writingStyleVariables } from "./style";
import { changedFigures, rewriteProblem } from "./tools";

describe("writing profile", () => {
  test("blank fields become null, and an all-blank profile is empty", () => {
    const parsed = parseWritingProfile({ tone: "  ", greeting: " Hi, ", defaultMode: "", examples: ["", " one "] });
    expect(parsed).toEqual({ ok: true, value: { ...EMPTY_WRITING_PROFILE, greeting: "Hi,", examples: ["one"] } });
    const blank = parseWritingProfile({ tone: " ", examples: [""] });
    expect(blank.ok && isEmptyWritingProfile(blank.value)).toBe(true);
  });

  test("refuses what it does not know and what is too long", () => {
    for (const bad of [null, [], { userId: "someone else" }, { tone: 5 }, { tone: "x".repeat(501) }, { formality: "rude" }, { length: "huge" }, { defaultMode: "angry" }, { examples: "one" }, { examples: ["1", "2", "3", "4", "5", "6"] }, { examples: ["x".repeat(3_001)] }]) {
      expect(parseWritingProfile(bad).ok).toBe(false);
    }
    expect(parseWritingMode("thought_leadership")).toEqual({ ok: true, value: "thought_leadership" });
    expect(parseWritingMode("Executive").ok).toBe(false);
  });

  test("nothing to say gives no style section", () => {
    expect(writingStyleVariables(null, "email")).toBeNull();
    expect(writingStyleVariables({ profile: EMPTY_WRITING_PROFILE, mode: null }, "email")).toBeNull();
    // A greeting alone says nothing on WhatsApp.
    expect(writingStyleVariables({ profile: { ...EMPTY_WRITING_PROFILE, greeting: "Hi," }, mode: null }, "whatsapp")).toBeNull();
  });

  test("the chosen mode wins over the usual one; WhatsApp gets no greeting or closing", () => {
    const profile = { ...EMPTY_WRITING_PROFILE, defaultMode: "executive" as const, greeting: "Hi,", signOff: "Best,", tone: "Warm" };
    expect(writingStyleVariables({ profile, mode: null }, "email")).toMatchObject({ mode_executive: true, greeting: "Hi,", sign_off: "Best," });
    expect(writingStyleVariables({ profile, mode: "brief" }, "whatsapp")).toMatchObject({ mode_executive: false, mode_brief: true, tone: "Warm", greeting: "", sign_off: "" });
  });
});

describe("rewrite checks", () => {
  const source = "Hi Asha, book here: {{booking_link}} or see https://example.com/a. Write to me@example.com.";

  test("links, addresses and placeholders must survive exactly", () => {
    expect(rewriteProblem("rewrite", source, "Asha: {{booking_link}}, https://example.com/a, me@example.com")).toBeNull();
    expect(rewriteProblem("rewrite", source, source.replace("{{booking_link}}", "our page"))).toContain("{{booking_link}}");
    expect(rewriteProblem("rewrite", source, source.replace("{{booking_link}}", "{{ booking_link }}"))).toContain("dropped or changed");
    expect(rewriteProblem("rewrite", source, source.replace("/a", "/b"))).toContain("https://example.com/a");
    expect(rewriteProblem("rewrite", "Hello there", "Hello, see www.evil.test")).toContain("it added www.evil.test");
    expect(rewriteProblem("rewrite", "Hello there", "Hello, see {{case_study_link}}")).toContain("it added");
    expect(rewriteProblem("rewrite", "Hello there", "Hello, see https://ours.test/x", "link to https://ours.test/x")).toBeNull();
  });

  test("shorter is shorter and longer is longer", () => {
    const long = "We help freight teams save time. ".repeat(8).trim();
    expect(rewriteProblem("shorten", long, `${long} More.`)).toBe("it is not shorter");
    expect(rewriteProblem("shorten", "Thanks!", "Thanks!")).toBeNull();
    expect(rewriteProblem("expand", "Thanks for the call.", "Thanks.")).toBe("it is not longer");
    expect(rewriteProblem("rewrite", "Thanks", " ")).toBe("the text is empty");
  });

  test("changed figures are pointed out", () => {
    expect(changedFigures("Tuesday at 15:30, 20% off, 3 seats.", "Tuesday at 15:30, 25% off.")).toEqual({ added: ["25"], removed: ["20", "3"] });
    expect(changedFigures("Rs 1,200.", "Rs 1,200")).toEqual({ added: [], removed: [] });
  });
});

describe("compareTexts", () => {
  const rebuild = (before: string, after: string) => {
    const parts = compareTexts(before, after);
    expect(parts.filter((part) => part.kind !== "added").map((part) => part.text).join("")).toBe(before);
    expect(parts.filter((part) => part.kind !== "removed").map((part) => part.text).join("")).toBe(after);
    return parts;
  };

  test("both sides can be rebuilt from the parts", () => {
    rebuild("", "");
    rebuild("", "new");
    rebuild("same text", "same text");
    rebuild("Hi Asha,\n\nCan we talk on Tuesday?\n\nBest", "Hi Asha,\n\nCould we speak Tuesday?\nBest");
    rebuild("a ".repeat(4_000), "b ".repeat(4_000));
  });

  test("marks only the words that changed", () => {
    expect(rebuild("Can we talk on Tuesday?", "Can we talk on Friday?")).toEqual([
      { kind: "same", text: "Can we talk on " }, { kind: "removed", text: "Tuesday?" }, { kind: "added", text: "Friday?" },
    ]);
    const same = rebuild("we can show you the module on Tuesday at 15:30.", "would Tuesday at 16:00 suit you?").filter((part) => part.kind === "same");
    expect(same).toEqual([{ kind: "same", text: "Tuesday at " }]);
  });
});
