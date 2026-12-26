import { describe, expect, test } from "bun:test";
import { EMPTY_WRITING_PROFILE, WRITING_MODES, writingStyleVariables } from "@/lib/writing/style";
import { REWRITE_TOOLS } from "@/lib/writing/tools";
import { fillPrompt, promptVariableNames } from "./template";
import { WRITING_PROMPTS } from "./writing";

describe("writing prompts", () => {
  test("each uses only the variables the code passes", () => {
    const style = writingStyleVariables({ profile: null, mode: "brief" }, "email")!;
    expect(promptVariableNames(WRITING_PROMPTS["writing/style"].template)).toEqual(Object.keys(style).sort());
    expect(promptVariableNames(WRITING_PROMPTS["writing/rewrite-system"].template)).toEqual(
      [...REWRITE_TOOLS.map((tool) => tool.key), "email", "linkedin", "whatsapp", "subject", "several", "count", "instructions"].sort(),
    );
    expect(promptVariableNames(WRITING_PROMPTS["writing/learned"].template)).toEqual(["edited", "messages"]);
    expect(promptVariableNames(WRITING_PROMPTS["writing/rewrite-user"].template)).toEqual(["context_json"]);
    expect(promptVariableNames(WRITING_PROMPTS["writing/rewrite-tool"].template)).toEqual([]);
  });

  test("every mode has its own wording, and only the chosen one is sent", () => {
    const texts = WRITING_MODES.map(({ key }) => fillPrompt(WRITING_PROMPTS["writing/style"].template, writingStyleVariables({ profile: null, mode: key }, "email")!));
    expect(new Set(texts).size).toBe(WRITING_MODES.length);
    for (const [index, text] of texts.entries()) {
      expect(text).toContain(`${WRITING_MODES[index]!.label}:`);
      expect(WRITING_MODES.filter((mode) => text.includes(`\n${mode.label}:`)).length).toBe(1);
      expect(text).not.toContain("{{");
      expect(text).not.toContain("<writing_profile>");
    }
  });

  test("a profile is stated in full and below the rules, with text left as written", () => {
    const text = fillPrompt(WRITING_PROMPTS["writing/style"].template, writingStyleVariables({
      mode: null,
      profile: { ...EMPTY_WRITING_PROFILE, tone: "Warm {{braces}}", length: "short", greeting: "Hi there,", signOff: "Cheers,", examples: ["First one", "Second one"] },
    }, "email")!);
    expect(text).toStartWith("The section below sets style only.");
    for (const part of ["Tone: Warm {{braces}}", "Length: short", "Hi there,", "Cheers,", "<example>\nFirst one\n</example>"]) expect(text).toContain(part);
    expect(text).not.toContain("Vocabulary");
    expect(text).not.toContain("Writing mode for this message");
  });

  test("the rewrite prompt states one task and keeps the placeholder example literal", () => {
    for (const { key } of REWRITE_TOOLS) {
      const text = fillPrompt(WRITING_PROMPTS["writing/rewrite-system"].template, { [key]: true, whatsapp: true, count: 1 });
      expect(text.match(/^Task:/gm)?.length).toBe(1);
      expect(text).toContain("{{booking_link}}");
      expect(text).toContain("Return subject as null");
      expect(text).toContain("No greeting line");
    }
  });
});
