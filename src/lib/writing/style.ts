/**
 * How a person writes (their writing profile), the writing modes, and what of
 * both the draft writer and the rewrite tools are told. Pure and client-safe:
 * the settings page, the mode pickers and the prompts share it.
 *
 * A profile is style only. The prompts' fixed rules, the channel's rules and
 * the organization's own instructions come before it (writing/style in
 * src/lib/prompts/writing.ts says so to the model).
 */

import type { LearnedMessage } from "./learning";

/** The modes of BRD 5.3. Their wording for the model is in src/lib/prompts/writing.ts. */
export const WRITING_MODES = [
  { key: "executive", label: "Executive", hint: "Outcome first, few words, for a senior reader" },
  { key: "professional", label: "Professional", hint: "Clear, courteous and complete" },
  { key: "conversational", label: "Conversational", hint: "Relaxed, as you would talk" },
  { key: "persuasive", label: "Persuasive", hint: "Their problem, the benefit, one clear ask" },
  { key: "diplomatic", label: "Diplomatic", hint: "Tactful, for a delicate subject" },
  { key: "brief", label: "Brief", hint: "Two to four short sentences" },
  { key: "thought_leadership", label: "Thought leadership", hint: "Shares a point of view worth reading" },
] as const;
export type WritingMode = (typeof WRITING_MODES)[number]["key"];

export const WRITING_LENGTHS = [
  { key: "short", label: "Short", hint: "A few lines" },
  { key: "medium", label: "Medium", hint: "One or two short paragraphs" },
  { key: "long", label: "Detailed", hint: "Several paragraphs when needed" },
] as const;
export type WritingLength = (typeof WRITING_LENGTHS)[number]["key"];

export const WRITING_FORMALITIES = [
  { key: "casual", label: "Casual" },
  { key: "neutral", label: "Neutral" },
  { key: "formal", label: "Formal" },
] as const;
export type WritingFormality = (typeof WRITING_FORMALITIES)[number]["key"];

export const MAX_WRITING_EXAMPLES = 5;
export const MAX_WRITING_EXAMPLE_LENGTH = 3_000;
export const WRITING_TEXT_LIMITS = {
  tone: 500,
  sentenceStructure: 500,
  vocabulary: 1_000,
  greeting: 200,
  signOff: 200,
} as const;
type WritingTextField = keyof typeof WRITING_TEXT_LIMITS;

export type WritingProfile = {
  tone: string | null;
  formality: WritingFormality | null;
  length: WritingLength | null;
  sentenceStructure: string | null;
  vocabulary: string | null;
  greeting: string | null;
  /** The closing phrase only ("Best regards,"); the name comes from the sending account. */
  signOff: string | null;
  /** Used when nobody picks a mode for the message. */
  defaultMode: WritingMode | null;
  /** Messages the person wrote and likes; read for style, never for facts. */
  examples: string[];
};

export const EMPTY_WRITING_PROFILE: WritingProfile = {
  tone: null, formality: null, length: null, sentenceStructure: null, vocabulary: null,
  greeting: null, signOff: null, defaultMode: null, examples: [],
};

export const WRITING_CHANNELS = ["email", "linkedin", "whatsapp"] as const;
export type WritingChannel = (typeof WRITING_CHANNELS)[number];

/** What a message is written with. `mode` wins over the profile's own default. */
export type WritingStyle = {
  profile: WritingProfile | null;
  mode: WritingMode | null;
  /** Sent messages to learn from, a prompt of its own (writing/learned). */
  learned?: readonly LearnedMessage[];
};

type Parsed<T> = { ok: true; value: T } | { ok: false; error: string };

const keyOf = <T extends string>(list: readonly { key: T }[], value: unknown): T | undefined =>
  list.find((item) => item.key === value)?.key;

export function writingModeLabel(mode: string | null | undefined): string | null {
  return WRITING_MODES.find((item) => item.key === mode)?.label ?? null;
}

/** null and "" are "no mode"; anything else must be one of the seven. */
export function parseWritingMode(value: unknown): Parsed<WritingMode | null> {
  if (value === undefined || value === null || value === "") return { ok: true, value: null };
  const mode = keyOf(WRITING_MODES, value);
  return mode ? { ok: true, value: mode } : { ok: false, error: "Unknown writing mode" };
}

/** What the settings page sends, checked. Unknown fields are refused, empty text is null. */
export function parseWritingProfile(raw: unknown): Parsed<WritingProfile> {
  const fail = (error: string) => ({ ok: false as const, error });
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return fail("The writing profile must be an object");
  const value = raw as Record<string, unknown>;
  const unknown = Object.keys(value).find((key) => !Object.hasOwn(EMPTY_WRITING_PROFILE, key));
  if (unknown) return fail(`Unknown field: ${unknown}`);

  const profile: WritingProfile = { ...EMPTY_WRITING_PROFILE, examples: [] };
  for (const [field, max] of Object.entries(WRITING_TEXT_LIMITS) as [WritingTextField, number][]) {
    const text = value[field];
    if (text === undefined || text === null) continue;
    if (typeof text !== "string") return fail(`${field} must be text`);
    if (text.trim().length > max) return fail(`${field} can be at most ${max} characters`);
    profile[field] = text.trim() || null;
  }
  if (value.formality) {
    const formality = keyOf(WRITING_FORMALITIES, value.formality);
    if (!formality) return fail("Unknown formality");
    profile.formality = formality;
  }
  if (value.length) {
    const length = keyOf(WRITING_LENGTHS, value.length);
    if (!length) return fail("Unknown length");
    profile.length = length;
  }
  const mode = parseWritingMode(value.defaultMode);
  if (!mode.ok) return mode;
  profile.defaultMode = mode.value;

  const examples = value.examples ?? [];
  if (!Array.isArray(examples) || examples.some((item) => typeof item !== "string")) return fail("examples must be a list of texts");
  profile.examples = (examples as string[]).map((item) => item.trim()).filter(Boolean);
  if (profile.examples.length > MAX_WRITING_EXAMPLES) return fail(`Keep at most ${MAX_WRITING_EXAMPLES} examples`);
  if (profile.examples.some((item) => item.length > MAX_WRITING_EXAMPLE_LENGTH)) {
    return fail(`Each example can be at most ${MAX_WRITING_EXAMPLE_LENGTH} characters`);
  }
  return { ok: true, value: profile };
}

export function isEmptyWritingProfile(profile: WritingProfile | null): boolean {
  return !profile || (Object.entries(profile).every(([key, value]) => (key === "examples" ? (value as string[]).length === 0 : value === null)));
}

/**
 * The variables of the writing/style prompt, or null when there is nothing to
 * say (the caller then adds no style section at all, so a prompt without a
 * profile or a mode is exactly what it was before either existed). WhatsApp
 * takes no greeting line and no sign-off, so those are left out for it.
 */
export function writingStyleVariables(style: WritingStyle | null | undefined, channel: WritingChannel): Record<string, string | boolean> | null {
  if (!style) return null;
  const profile = style.profile;
  const mode = style.mode ?? profile?.defaultMode ?? null;
  const letter = channel !== "whatsapp";
  const text = {
    tone: profile?.tone ?? "",
    formality: profile?.formality ?? "",
    sentence_structure: profile?.sentenceStructure ?? "",
    vocabulary: profile?.vocabulary ?? "",
    greeting: (letter && profile?.greeting) || "",
    sign_off: (letter && profile?.signOff) || "",
    examples: (profile?.examples ?? []).map((example) => `<example>\n${example}\n</example>`).join("\n"),
  };
  const length = profile?.length ?? null;
  const hasProfile = Boolean(length) || Object.values(text).some(Boolean);
  if (!mode && !hasProfile) return null;
  return {
    ...text,
    profile: hasProfile,
    mode: Boolean(mode),
    ...Object.fromEntries(WRITING_LENGTHS.map(({ key }) => [`length_${key}`, key === length])),
    ...Object.fromEntries(WRITING_MODES.map(({ key }) => [`mode_${key}`, key === mode])),
  };
}
