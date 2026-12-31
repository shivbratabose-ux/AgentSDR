/**
 * Promises found in an email conversation: what someone said they would do,
 * and by when. The AI points at them while it summarizes the conversation
 * (./threadSummary.ts); this decides what is kept. Nothing is kept without
 * the words it was read from, and a date counts as said in the email only
 * when the words naming it are really there; any other date is a suggestion.
 * Pure and client-safe; the database half is ./promises.server.ts.
 */
import { wallTime, wallTimeToInstant } from "@/lib/scheduler/slots";

export const PROMISES_MAX = 6;
export const PROMISE_WHAT_MAX = 160;
export const PROMISE_QUOTE_MAX = 300;
/** Everything stored with a conversation, settled ones included. */
const STORED_MAX = 60;
/** A date further away than this was misread. */
const DUE_DAYS_MAX = 400;
/** Working days until a promise without a date is worth looking at again. */
const SUGGESTED_DAYS = { us: 2, them: 5 } as const;

/** Who promised: we did, or the other side. */
export type PromiseSide = "us" | "them";

/** As stored in inbox_thread_insights.promises. */
export type ThreadPromise = {
  id: string;
  who: PromiseSide;
  what: string;
  /** The words it was read from; null when a person added it. */
  quote: string | null;
  messageId: string | null;
  /** The day it was said (or added), YYYY-MM-DD in the organization's time zone. */
  saidOn: string;
  /** The date named in the email, YYYY-MM-DD; null when none was. */
  due: string | null;
  /** The CRM task made from it. */
  taskId: string | null;
  /** A person changed or added it: the AI never rewrites or drops it. */
  corrected: boolean;
  /** Still open. False once a person removed it or a newer summary no longer lists it; kept so it is not offered again. */
  active: boolean;
  removed: boolean;
};

export type PromiseTaskState = "open" | "done" | "cancelled";
/** As the inbox shows it. */
export type PromiseView = Pick<ThreadPromise, "id" | "who" | "what" | "quote" | "saidOn"> & {
  /** The date in the email, or our suggestion when `dateSaid` is false. */
  date: string;
  dateSaid: boolean;
  overdue: boolean;
  task: PromiseTaskState | null;
};

/** A message the AI could point at. `ref` is the short name it knows it by. */
export type PromiseSource = { ref: string; id: string; from: PromiseSide; saidOn: string; text: string };
export type FoundPromise = Pick<ThreadPromise, "who" | "what" | "quote" | "messageId" | "saidOn" | "due">;

const DAY_MS = 86_400_000;
const dayMs = (day: string) => Date.parse(`${day}T00:00:00Z`);
const dayOf = (ms: number) => new Date(ms).toISOString().slice(0, 10);
export const isDay = (value: unknown): value is string =>
  typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value) && !Number.isNaN(dayMs(value)) && dayOf(dayMs(value)) === value;

/** The calendar day it is at `at` in `timeZone`. */
export function localDay(timeZone: string, at: Date): string {
  const wall = wallTime(timeZone, at.getTime());
  return dayOf(Date.UTC(wall.year, wall.month - 1, wall.day));
}

const oneLine = (value: unknown) => (typeof value === "string" ? value.replace(/\s+/g, " ").trim() : "");
const clip = (text: string, max: number) => (text.length > max ? `${text.slice(0, max - 1).trimEnd()}…` : text);
/** Text as it is compared: spacing, letter case and the style of quotes and dashes do not matter. */
const plain = (text: string) => text.replace(/[‘’]/g, "'").replace(/[“”]/g, '"').replace(/[–—]/g, "-").replace(/\s+/g, " ").trim().toLowerCase();

export function promisesJsonSchema(): Record<string, unknown> {
  return {
    type: "array",
    maxItems: PROMISES_MAX,
    items: {
      type: "object",
      additionalProperties: false,
      required: ["message", "quote", "what", "due", "dueWords"],
      properties: {
        message: { type: "string", minLength: 1 },
        quote: { type: "string", minLength: 1, maxLength: PROMISE_QUOTE_MAX },
        what: { type: "string", minLength: 1, maxLength: PROMISE_WHAT_MAX },
        due: { type: ["string", "null"] },
        dueWords: { type: ["string", "null"] },
      },
    },
  };
}

/**
 * The promises in the model's answer that can be checked against the messages.
 * One whose words are not in the message it names is dropped. Who promised is
 * who wrote that message, whatever the model says.
 */
export function readPromises(value: unknown, sources: readonly PromiseSource[]): FoundPromise[] {
  if (!Array.isArray(value)) throw new Error("promises must be a list");
  const found: FoundPromise[] = [];
  for (const item of value as unknown[]) {
    const raw = (item && typeof item === "object" ? item : {}) as Record<string, unknown>;
    const source = sources.find((candidate) => candidate.ref === raw.message);
    const quote = oneLine(raw.quote);
    const what = clip(oneLine(raw.what), PROMISE_WHAT_MAX);
    if (!source || !what || quote.length < 5) continue;
    const text = plain(source.text);
    if (!text.includes(plain(quote))) continue;
    const words = plain(oneLine(raw.dueWords));
    const due = isDay(raw.due) && words && text.includes(words)
      && raw.due >= source.saidOn && dayMs(raw.due) - dayMs(source.saidOn) <= DUE_DAYS_MAX * DAY_MS ? raw.due : null;
    found.push({ who: source.from, what, quote: clip(quote, PROMISE_QUOTE_MAX), messageId: source.id, saidOn: source.saidOn, due });
    if (found.length === PROMISES_MAX) break;
  }
  return found;
}

function samePromise(a: Pick<ThreadPromise, "messageId" | "quote" | "who">, b: Pick<ThreadPromise, "messageId" | "quote" | "who">): boolean {
  if (!a.messageId || a.messageId !== b.messageId || a.who !== b.who || !a.quote || !b.quote) return false;
  const [left, right] = [plain(a.quote).replace(/…$/, ""), plain(b.quote).replace(/…$/, "")];
  return left.includes(right) || right.includes(left);
}

/**
 * What to store after the conversation was read again. A promise found before
 * keeps its id, its task and what a person did to it. One the AI no longer
 * lists is settled, unless a person wrote it or the AI could not see its
 * message any more.
 */
export function mergePromises(
  kept: readonly ThreadPromise[] | null,
  found: readonly FoundPromise[],
  readMessageIds: ReadonlySet<string>,
  newId: () => string,
): ThreadPromise[] {
  const rest = [...(kept ?? [])];
  const now: ThreadPromise[] = [];
  for (const item of found) {
    if (now.some((other) => samePromise(other, item))) continue;
    const index = rest.findIndex((other) => samePromise(other, item));
    const [before] = index < 0 ? [] : rest.splice(index, 1);
    if (!before) now.push({ id: newId(), ...item, taskId: null, corrected: false, active: true, removed: false });
    else if (before.corrected || before.removed) now.push({ ...before, active: !before.removed });
    else now.push({ ...before, ...item, active: true });
  }
  for (const before of rest) {
    const unseen = before.messageId !== null && !readMessageIds.has(before.messageId);
    if (before.active && (before.corrected || unseen)) now.push(before);
    else if (before.taskId || before.removed) now.push({ ...before, active: false });
  }
  return now.sort((a, b) => Number(b.active) - Number(a.active)).slice(0, STORED_MAX);
}

/** The first working day at least `days` working days after `from`, and after today. */
export function suggestedDate(who: PromiseSide, from: string, today: string): string {
  const next = (ms: number) => {
    let day = ms + DAY_MS;
    while ([0, 6].includes(new Date(day).getUTCDay())) day += DAY_MS;
    return day;
  };
  let day = dayMs(from);
  for (let index = 0; index < SUGGESTED_DAYS[who]; index += 1) day = next(day);
  return dayOf(day > dayMs(today) ? day : next(dayMs(today)));
}

export function promiseView(promise: ThreadPromise, today: string, task: PromiseTaskState | null): PromiseView {
  const { id, who, what, quote, saidOn, due } = promise;
  return { id, who, what, quote, saidOn, date: due ?? suggestedDate(who, saidOn, today), dateSaid: due !== null, overdue: due !== null && due < today && task !== "done", task };
}

/** "4 Dec 2026" */
export const dayLabel = (day: string) => new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" }).format(new Date(dayMs(day)));

/** The follow-up task a person makes from a promise. Theirs becomes a task to ask about it. */
export function promiseTask(promise: ThreadPromise, day: string, timeZone: string, now: Date): { title: string; notes: string; dueAt: Date } {
  const what = promise.what.charAt(0).toUpperCase() + promise.what.slice(1);
  const [year, month, date] = day.split("-").map(Number) as [number, number, number];
  return {
    title: promise.who === "us" ? what : `Ask about their promise: ${promise.what}`,
    notes: [
      promise.quote && `${promise.who === "us" ? "We" : "They"} wrote on ${dayLabel(promise.saidOn)}: "${promise.quote}"`,
      promise.due ? `Date in the email: ${dayLabel(promise.due)}.` : "No date was given in the email.",
    ].filter(Boolean).join("\n"),
    // In the morning; a task for today is due at the end of it.
    dueAt: new Date(wallTimeToInstant(timeZone, year, month, date, day === localDay(timeZone, now) ? 18 : 10, 0)),
  };
}

/** The day in "Add task", or what is wrong with it. */
export function parseTaskDay(value: unknown, today: string): { day: string } | { error: string } {
  if (!isDay(value)) return { error: "Choose a date for the task" };
  if (value < today) return { error: "Choose today or a later date" };
  if (dayMs(value) - dayMs(today) > DUE_DAYS_MAX * DAY_MS) return { error: "Choose a date within the next year" };
  return { day: value };
}

export const openPromises = (promises: readonly ThreadPromise[] | null | undefined, who?: PromiseSide): ThreadPromise[] =>
  (promises ?? []).filter((promise) => promise.active && (!who || promise.who === who));

/**
 * One side's promises after a person rewrote their lines in Settings → Memory.
 * An unchanged line keeps its promise; a changed line keeps the promise it
 * stands in for; a missing line removes one, an extra line adds one.
 */
export function correctPromises(promises: readonly ThreadPromise[] | null, who: PromiseSide, lines: readonly string[], today: string, newId: () => string): ThreadPromise[] {
  const left = [...lines];
  const mine = openPromises(promises, who);
  const same = new Set(mine.filter((promise) => {
    const index = left.indexOf(promise.what);
    return index >= 0 && Boolean(left.splice(index, 1));
  }).map((promise) => promise.id));
  const next = (promises ?? []).map((promise) => {
    if (!mine.includes(promise) || same.has(promise.id)) return promise;
    const what = left.shift();
    return what ? { ...promise, what, corrected: true } : { ...promise, active: false, removed: true };
  });
  return [...left.map((what) => ({
    id: newId(), who, what, quote: null, messageId: null, saidOn: today, due: null, taskId: null, corrected: true, active: true, removed: false,
  })), ...next].slice(0, STORED_MAX);
}
