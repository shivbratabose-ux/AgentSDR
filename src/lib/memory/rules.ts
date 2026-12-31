/**
 * What the AI remembers, as Settings → Memory shows it: the summaries it keeps
 * of conversations and its notes of recorded meetings, and what a person may
 * correct in them. What it learned about how someone writes is in
 * src/lib/writing/learning.ts. Pure and client-safe.
 */
import { OPEN_POINT_MAX, OPEN_POINTS_MAX, SUMMARY_MAX } from "@/lib/inbox/threadSummary";
import { PROMISE_WHAT_MAX } from "@/lib/inbox/promises";
import { NOTES_ITEM_MAX, NOTES_LIST_MAX, NOTES_SUMMARY_MAX } from "@/lib/meetings/notesRules";

export const MEMORY_KINDS = ["conversation", "meeting"] as const;
export type MemoryKind = (typeof MEMORY_KINDS)[number];
export const isMemoryKind = (value: unknown): value is MemoryKind => (MEMORY_KINDS as readonly unknown[]).includes(value);

/** The lists a person can correct, one line per point. */
export const MEMORY_LISTS = {
  conversation: { openPoints: "Still open", wePromised: "What we promised", theyPromised: "What they promised" },
  meeting: { needs: "What they need", objections: "Objections", promises: "What we promised" },
} as const satisfies Record<MemoryKind, Record<string, string>>;

const LIMITS = {
  conversation: { summary: SUMMARY_MAX, items: OPEN_POINTS_MAX, item: OPEN_POINT_MAX },
  meeting: { summary: NOTES_SUMMARY_MAX, items: NOTES_LIST_MAX, item: NOTES_ITEM_MAX },
} as const;
export const memoryLimits = (kind: MemoryKind) => LIMITS[kind];
/** Promises add up over a long conversation, so their lists may be longer than the open points. */
const listLimits = (kind: MemoryKind, key: string) => (kind === "conversation" && key !== "openPoints" ? { items: 30, item: PROMISE_WHAT_MAX } : LIMITS[kind]);

export type MemoryItem = {
  id: string;
  kind: MemoryKind;
  /** Who or what it is about. */
  title: string;
  /** Where it came from, to check it against the source. */
  href: string;
  summary: string;
  lists: Record<string, string[]>;
  /** A person corrected it since the AI wrote it. */
  corrected: boolean;
  at: string;
};
export type MemoryPage = { items: MemoryItem[]; more: boolean };
export const MEMORY_PAGE = 20;

export type MemoryCorrection = { summary: string; lists: Record<string, string[]> };

/** A correction from the form, or what is wrong with it. */
export function parseCorrection(kind: MemoryKind, value: unknown): MemoryCorrection | { error: string } {
  if (!value || typeof value !== "object" || Array.isArray(value)) return { error: "Send summary and lists" };
  const { summary, lists, ...rest } = value as Record<string, unknown>;
  const limits = memoryLimits(kind);
  if (Object.keys(rest).length || typeof summary !== "string" || !lists || typeof lists !== "object" || Array.isArray(lists)) return { error: "Send summary and lists" };
  const text = summary.trim();
  if (!text) return { error: "Write the summary, or delete it instead" };
  if (text.length > limits.summary) return { error: `The summary can be at most ${limits.summary} characters` };
  const known = Object.keys(MEMORY_LISTS[kind]);
  const out: Record<string, string[]> = {};
  if (Object.keys(lists).some((key) => !known.includes(key))) return { error: "Unknown list" };
  for (const key of known) {
    const items = (lists as Record<string, unknown>)[key];
    if (!Array.isArray(items) || !items.every((item): item is string => typeof item === "string")) return { error: "Each list must be lines of text" };
    const lines = items.map((item) => item.replace(/\s+/g, " ").trim()).filter(Boolean);
    const most = listLimits(kind, key);
    if (lines.length > most.items) return { error: `At most ${most.items} lines in each list` };
    if (lines.some((line) => line.length > most.item)) return { error: `Each line can be at most ${most.item} characters` };
    out[key] = lines;
  }
  return { summary: text, lists: out };
}

/**
 * Who wrote a kept text is in its `model` column. Once a person corrected it,
 * every later version starts from their correction and keeps this mark.
 */
const CORRECTED = "corrected";
export const wasCorrected = (model: string | null | undefined): boolean => model === CORRECTED || Boolean(model?.startsWith(`${CORRECTED}+`));
export const correctedModel = (model: string | null = null): string => (model ? `${CORRECTED}+${model}` : CORRECTED);
