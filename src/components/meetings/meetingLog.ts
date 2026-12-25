/**
 * Pure helpers for the meetings log (docs/crm/meetings-log-plan.md): the
 * Meetings page on GET /api/meetings/log, the meeting panel, the link dialog
 * and the AI notes view. Client-safe and import-light.
 *
 * Every parser is tolerant, like meetingView.ts: the server half was built
 * beside this one, so a field it does not send (yet) reads as null or empty
 * rather than breaking the screen. The wire types come from
 * src/lib/meetings/types.ts; the entry the screens hold is a parsed copy whose
 * recording carries its notes as one NotesState.
 */
import { localDayKey } from "@/lib/crm/meetingsAgendaRules";
import type {
  CrmRecordSearchResult,
  MeetingLogAttendee,
  MeetingLogSource,
  MeetingLogTab,
  MeetingNoteNextStep,
  MeetingNotes,
  MeetingNotesStatus,
  MeetingNotesSuggestedField,
  RecordedCallActionItemView,
} from "@/lib/meetings/types";
import { isCalendarProvider } from "@/lib/meetings/types";
import { safeUrl } from "./meetingView";

export type { MeetingLogAttendee, MeetingLogSource, MeetingLogTab, MeetingNotes };

export type MeetingLogLead = {
  recordId: string;
  personId: string | null;
  name: string;
  company: string | null;
  companyDomain: string | null;
  stageName: string | null;
  pipelineName: string | null;
  ownerUserId: string | null;
};

export type MeetingNextStep = MeetingNoteNextStep;
export type MeetingSentiment = NonNullable<MeetingNotes["sentiment"]>;
export type NotesStatus = MeetingNotesStatus;

/** What the notes view shows for one recording. `status` null: no notes were ever asked for. */
export type NotesState = { status: NotesStatus | null; notes: MeetingNotes | null; error: string | null };
export const NO_NOTES: NotesState = { status: null, notes: null, error: null };

export type MeetingActionItem = RecordedCallActionItemView;

export type MeetingLogRecording = NotesState & {
  id: string;
  shareUrl: string | null;
  summaryMarkdown: string | null;
  actionItems: MeetingActionItem[];
};

export type MeetingLogEntry = {
  /** 'ev:<uuid>' | 'mt:<uuid>' | 'rec:<uuid>' */
  id: string;
  startAt: string;
  endAt: string;
  title: string | null;
  source: MeetingLogSource;
  status: "booked" | "cancelled";
  historical: boolean;
  attendees: MeetingLogAttendee[];
  connectionUser: { userId: string; name: string } | null;
  lead: MeetingLogLead | null;
  meetingId: string | null;
  outcome: "showed" | "no_show" | null;
  outcomeSource: "person" | "fathom" | null;
  /** What a person said happened (MEETING_ANSWERS); null before answers existed. */
  answer: string | null;
  answerNotes: string | null;
  reviewState: string;
  meetingUrl: string | null;
  calendarUrl: string | null;
  recording: MeetingLogRecording | null;
};

export type MeetingLogCounts = { upcoming: number; needsAnswer: number; past: number; unlinked: number };

export type MeetingLogPage = { entries: MeetingLogEntry[]; nextCursor: string | null; counts: MeetingLogCounts | null };

type Raw = Record<string, unknown>;

const obj = (value: unknown): Raw => (value && typeof value === "object" && !Array.isArray(value) ? value as Raw : {});
const str = (value: unknown): string | null => (typeof value === "string" && value.trim() ? value.trim() : null);
const iso = (value: unknown): string | null => {
  const text = str(value);
  if (!text) return null;
  return Number.isNaN(new Date(text).getTime()) ? null : text;
};
const strings = (value: unknown): string[] => (Array.isArray(value) ? value.map(str).filter((item): item is string => item !== null) : []);
const count = (value: unknown): number => (typeof value === "number" && Number.isFinite(value) && value >= 0 ? Math.floor(value) : 0);

/* ---------- AI notes ---------- */

export function parseNotesStatus(value: unknown): NotesStatus | null {
  return value === "pending" || value === "ready" || value === "failed" || value === "skipped" ? value : null;
}

/** MeetingNotes, or null when it has nothing a person could read. */
export function parseMeetingNotes(value: unknown): MeetingNotes | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const raw = obj(value);
  const nextSteps = (Array.isArray(raw.nextSteps) ? raw.nextSteps : []).flatMap((entry, index): MeetingNextStep[] => {
    const step = obj(entry);
    const title = str(step.title);
    if (!title) return [];
    const due = typeof step.dueInDays === "number" && Number.isFinite(step.dueInDays) && step.dueInDays >= 0 ? Math.round(step.dueInDays) : null;
    return [{ id: str(step.id) ?? `step-${index}`, title, owner: step.owner === "them" ? "them" : "us", dueInDays: due, why: str(step.why) ?? "" }];
  });
  const stage = obj(raw.suggestedStage);
  const suggestedStage = str(stage.subcategoryId) && str(stage.name)
    ? { subcategoryId: str(stage.subcategoryId)!, name: str(stage.name)!, pipelineName: str(stage.pipelineName) ?? "", why: str(stage.why) ?? "" }
    : null;
  const suggestedFields = (Array.isArray(raw.suggestedFields) ? raw.suggestedFields : []).flatMap((entry): MeetingNotesSuggestedField[] => {
    const field = obj(entry);
    const key = str(field.key);
    const fieldValue = typeof field.value === "number" && Number.isFinite(field.value) ? field.value : str(field.value);
    if (!key || fieldValue === null) return [];
    return [{ key, name: str(field.name) ?? key, value: fieldValue, why: str(field.why) ?? "" }];
  });
  const applied = obj(raw.applied);
  const sentiment = raw.sentiment === "positive" || raw.sentiment === "neutral" || raw.sentiment === "negative" ? raw.sentiment : null;
  const notes: MeetingNotes = {
    summary: str(raw.summary) ?? "",
    needs: strings(raw.needs),
    objections: strings(raw.objections),
    pricing: str(raw.pricing),
    promises: strings(raw.promises),
    decisionMakers: strings(raw.decisionMakers),
    sentiment,
    nextSteps,
    suggestedStage,
    suggestedFields,
    applied: { tasks: strings(applied.tasks), stage: applied.stage === true, fields: strings(applied.fields) },
  };
  const empty = !notes.summary && !notes.needs.length && !notes.objections.length && !notes.pricing && !notes.promises.length
    && !notes.decisionMakers.length && !notes.nextSteps.length && !notes.suggestedStage && !notes.suggestedFields.length;
  return empty ? null : notes;
}

/**
 * The notes fields of a recording, whichever names it uses: the log's
 * `notesStatus` / `notes`, or the column names (`aiNotes*`). A status with no
 * notes but readable notes reads as ready.
 */
export function parseNotesState(raw: Raw): NotesState {
  const notes = parseMeetingNotes(raw.notes ?? raw.aiNotes);
  const status = parseNotesStatus(raw.notesStatus ?? raw.aiNotesStatus) ?? (notes ? "ready" : null);
  return { status, notes, error: str(raw.notesError ?? raw.aiNotesError) };
}

/** Which next steps "Create tasks" may offer: ours, not yet made into a task. */
export function openOwnSteps(notes: MeetingNotes): MeetingNextStep[] {
  return notes.nextSteps.filter((step) => step.owner === "us" && !notes.applied.tasks.includes(step.id));
}

/** "Due today", "Due tomorrow", "Due in 3 days"; null when no date was given. */
export function dueLabel(dueInDays: number | null): string | null {
  if (dueInDays === null) return null;
  if (dueInDays <= 0) return "Due today";
  if (dueInDays === 1) return "Due tomorrow";
  return `Due in ${dueInDays} days`;
}

export const SENTIMENT_LABELS: Record<MeetingSentiment, string> = { positive: "Positive", neutral: "Neutral", negative: "Negative" };

/* ---------- Log entries ---------- */

function parseActionItems(value: unknown): MeetingActionItem[] {
  return (Array.isArray(value) ? value : []).flatMap((entry) => {
    const action = obj(entry);
    const description = str(action.description) ?? str(action.text);
    return description ? [{
      description,
      completed: action.completed === true,
      assigneeEmail: str(action.assigneeEmail),
      assigneeName: str(action.assigneeName),
      playbackUrl: safeUrl(action.playbackUrl),
    }] : [];
  });
}

function parseRecording(value: unknown): MeetingLogRecording | null {
  const raw = obj(value);
  const id = str(raw.id);
  if (!id) return null;
  return {
    id,
    shareUrl: safeUrl(raw.shareUrl),
    summaryMarkdown: str(raw.summaryMarkdown),
    actionItems: parseActionItems(raw.actionItems),
    ...parseNotesState(raw),
  };
}

function parseLead(value: unknown): MeetingLogLead | null {
  const raw = obj(value);
  const recordId = str(raw.recordId);
  if (!recordId) return null;
  return {
    recordId,
    personId: str(raw.personId),
    name: str(raw.name) ?? "Unnamed lead",
    company: str(raw.company),
    companyDomain: str(raw.companyDomain),
    stageName: str(raw.stageName),
    pipelineName: str(raw.pipelineName),
    ownerUserId: str(raw.ownerUserId),
  };
}

/** One MeetingLogEntry, or null when it lacks what a row needs. */
export function parseMeetingLogEntry(value: unknown): MeetingLogEntry | null {
  const raw = obj(value);
  const id = str(raw.id);
  const startAt = iso(raw.startAt);
  if (!id || !startAt) return null;
  const attendees = (Array.isArray(raw.attendees) ? raw.attendees : []).flatMap((entry): MeetingLogAttendee[] => {
    const attendee = obj(entry);
    const email = str(attendee.email);
    return email ? [{ email, name: str(attendee.name), external: attendee.external !== false }] : [];
  });
  const user = obj(raw.connectionUser);
  return {
    id,
    startAt,
    endAt: iso(raw.endAt) ?? startAt,
    title: str(raw.title),
    source: isCalendarProvider(raw.source) || raw.source === "fathom" ? raw.source : "calcom",
    status: raw.status === "cancelled" ? "cancelled" : "booked",
    historical: raw.historical === true,
    attendees,
    connectionUser: str(user.userId) ? { userId: str(user.userId)!, name: str(user.name) ?? "A teammate" } : null,
    lead: parseLead(raw.lead),
    meetingId: str(raw.meetingId),
    outcome: raw.outcome === "showed" || raw.outcome === "no_show" ? raw.outcome : null,
    outcomeSource: raw.outcomeSource === "fathom" || raw.outcomeSource === "person" ? raw.outcomeSource : null,
    answer: str(raw.answer),
    answerNotes: str(raw.answerNotes),
    reviewState: str(raw.reviewState) ?? "none",
    meetingUrl: safeUrl(raw.meetingUrl),
    calendarUrl: safeUrl(raw.calendarUrl),
    recording: parseRecording(raw.recording),
  };
}

/** A route that "returns the entry" may send it bare or as `{ entry }`. */
export function parseEntryResponse(value: unknown): MeetingLogEntry | null {
  const raw = obj(value);
  return parseMeetingLogEntry(raw.entry ?? value);
}

export function parseMeetingLogPage(value: unknown): MeetingLogPage {
  const raw = obj(value);
  const entries = (Array.isArray(raw.entries) ? raw.entries : []).map(parseMeetingLogEntry).filter((entry): entry is MeetingLogEntry => entry !== null);
  const counts = raw.counts && typeof raw.counts === "object" ? obj(raw.counts) : null;
  return {
    entries,
    nextCursor: str(raw.nextCursor),
    counts: counts ? { upcoming: count(counts.upcoming), needsAnswer: count(counts.needsAnswer), past: count(counts.past), unlinked: count(counts.unlinked) } : null,
  };
}

/** Appends a page, dropping any entry already shown (a meeting can slide across a cursor boundary). */
export function appendEntries(current: MeetingLogEntry[], next: MeetingLogEntry[]): MeetingLogEntry[] {
  const seen = new Set(current.map((entry) => entry.id));
  return [...current, ...next.filter((entry) => !seen.has(entry.id))];
}

export function replaceEntry(list: MeetingLogEntry[], entry: MeetingLogEntry): MeetingLogEntry[] {
  return list.map((item) => (item.id === entry.id ? entry : item));
}

export function externalAttendees(entry: Pick<MeetingLogEntry, "attendees">): MeetingLogAttendee[] {
  return entry.attendees.filter((attendee) => attendee.external);
}

/** The calendar title; else the lead, else the first outside attendee. */
export function entryTitle(entry: Pick<MeetingLogEntry, "title" | "lead" | "attendees">): string {
  if (entry.title?.trim()) return entry.title.trim();
  const who = entry.lead?.name ?? externalAttendees(entry).map((a) => a.name || a.email)[0];
  return who ? `Meeting with ${who}` : "Meeting";
}

/** The first `max` outside attendees and how many more there are. */
export function attendeeChips(attendees: MeetingLogAttendee[], max = 2): { shown: MeetingLogAttendee[]; more: number } {
  const outside = attendees.filter((attendee) => attendee.external);
  return { shown: outside.slice(0, max), more: Math.max(0, outside.length - max) };
}

/** Ended, booked, linked to a CRM meeting and still without an answer. */
export function needsOutcome(entry: MeetingLogEntry, now: Date): boolean {
  return entry.status === "booked" && !entry.outcome && !entry.historical && Boolean(entry.meetingId && entry.lead)
    && new Date(entry.endAt).getTime() <= now.getTime();
}

/** The badge a row shows for its AI notes, or null. */
export function notesBadge(recording: MeetingLogRecording | null): "ready" | "pending" | null {
  if (!recording) return null;
  if (recording.status === "pending") return "pending";
  if (recording.status === "ready" && recording.notes) return "ready";
  return null;
}

/* ---------- Grouping by day ---------- */

const sameYearDay = new Intl.DateTimeFormat("en-GB", { weekday: "short", day: "numeric", month: "short" });

/** "Today", "Tomorrow", "Yesterday", "Thu 4 Dec", or "Thu 4 Dec 2025" in another year. `key` is a local YYYY-MM-DD. */
export function logDayLabel(key: string, now: Date): string {
  const [y, m, d] = key.split("-").map(Number);
  const day = new Date(y, m - 1, d);
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const diff = Math.round((day.getTime() - today.getTime()) / 86_400_000);
  if (diff === 0) return "Today";
  if (diff === 1) return "Tomorrow";
  if (diff === -1) return "Yesterday";
  const label = sameYearDay.format(day);
  return y === now.getFullYear() ? label : `${label} ${y}`;
}

/** Consecutive entries on the same local day, in the order the server sent them. */
export function groupEntriesByDay(entries: MeetingLogEntry[]): Array<{ key: string; entries: MeetingLogEntry[] }> {
  const days: Array<{ key: string; entries: MeetingLogEntry[] }> = [];
  for (const entry of entries) {
    const key = localDayKey(entry.startAt);
    const last = days[days.length - 1];
    if (last?.key === key) last.entries.push(entry);
    else days.push({ key, entries: [entry] });
  }
  return days;
}

/* ---------- Filters and the query string ---------- */

export type DateRange = "all" | "30d" | "90d" | "custom";

export type MeetingLogFilters = {
  q: string;
  pipelineId: string;
  hasRecording: boolean;
  userId: string;
  range: DateRange;
  /** Local YYYY-MM-DD, for a custom range. */
  customFrom: string;
  customTo: string;
};

export const EMPTY_LOG_FILTERS: MeetingLogFilters = { q: "", pipelineId: "", hasRecording: false, userId: "", range: "all", customFrom: "", customTo: "" };

export function isFiltering(filters: MeetingLogFilters): boolean {
  return Boolean(filters.q.trim() || filters.pipelineId || filters.hasRecording || filters.userId || filters.range !== "all");
}

const DAY_MS = 86_400_000;

function localDate(value: string, endOfDay: boolean): Date | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!match) return null;
  const date = endOfDay
    ? new Date(Number(match[1]), Number(match[2]) - 1, Number(match[3]), 23, 59, 59, 999)
    : new Date(Number(match[1]), Number(match[2]) - 1, Number(match[3]));
  return Number.isNaN(date.getTime()) ? null : date;
}

/** The range as ISO bounds: the last N days runs from N days ago with no end; a custom one is whole local days. */
export function dateRangeBounds(filters: Pick<MeetingLogFilters, "range" | "customFrom" | "customTo">, now: Date): { from: string | null; to: string | null } {
  if (filters.range === "30d" || filters.range === "90d") {
    const days = filters.range === "30d" ? 30 : 90;
    return { from: new Date(now.getTime() - days * DAY_MS).toISOString(), to: null };
  }
  if (filters.range === "custom") {
    return {
      from: localDate(filters.customFrom, false)?.toISOString() ?? null,
      to: localDate(filters.customTo, true)?.toISOString() ?? null,
    };
  }
  return { from: null, to: null };
}

/** GET /api/meetings/log's query string (with the leading "?"). */
export function buildLogQuery(tab: MeetingLogTab, filters: MeetingLogFilters, now: Date, cursor?: string | null): string {
  const params = new URLSearchParams({ tab });
  const q = filters.q.trim();
  if (q) params.set("q", q);
  if (filters.pipelineId) params.set("pipelineId", filters.pipelineId);
  if (filters.hasRecording) params.set("hasRecording", "1");
  if (filters.userId) params.set("userId", filters.userId);
  const { from, to } = dateRangeBounds(filters, now);
  if (from) params.set("from", from);
  if (to) params.set("to", to);
  if (cursor) params.set("cursor", cursor);
  return `?${params.toString()}`;
}

/** /api/meetings/log/<id>[/suffix]; ids are 'ev:<uuid>' and the like, so each part is encoded around the colon. */
export function logPath(id: string, suffix = ""): string {
  return `/api/meetings/log/${id.split(":").map(encodeURIComponent).join(":")}${suffix}`;
}

/** The raw calendar-event id of an 'ev:<uuid>' entry (for the older Ignore route), else null. */
export function eventIdOf(entryId: string): string | null {
  return entryId.startsWith("ev:") ? entryId.slice(3) || null : null;
}

/** The raw recording id of a 'rec:<uuid>' entry (for the recording Ignore route), else null. */
export function recordingIdOf(entryId: string): string | null {
  return entryId.startsWith("rec:") ? entryId.slice(4) || null : null;
}

/* ---------- Linking to a lead ---------- */

export type RecordSearchResult = CrmRecordSearchResult;

/** GET /api/crm/records/search: a bare list or `{ records | results }`. */
export function parseRecordSearch(value: unknown): RecordSearchResult[] {
  const raw = obj(value);
  const list = Array.isArray(value) ? value : Array.isArray(raw.records) ? raw.records : Array.isArray(raw.results) ? raw.results : [];
  return list.flatMap((entry): RecordSearchResult[] => {
    const item = obj(entry);
    const recordId = str(item.recordId) ?? str(item.id);
    if (!recordId) return [];
    return [{ recordId, name: str(item.name) ?? "Unnamed lead", company: str(item.company), stageName: str(item.stageName), pipelineName: str(item.pipelineName) }];
  });
}

const PERSONAL_DOMAINS = new Set([
  "gmail.com", "googlemail.com", "outlook.com", "hotmail.com", "live.com", "msn.com", "yahoo.com", "yahoo.co.in", "ymail.com",
  "icloud.com", "me.com", "mac.com", "aol.com", "proton.me", "protonmail.com", "gmx.com", "zoho.com", "rediffmail.com", "hey.com",
]);
const SECOND_LEVEL = new Set(["co", "com", "org", "net", "ac", "gov", "edu"]);

/** "acme-labs.co.uk" → "Acme Labs"; null for a personal mailbox domain. */
export function companyFromDomain(domain: string | null | undefined): string | null {
  const host = domain?.trim().toLowerCase().replace(/^www\./, "");
  if (!host || PERSONAL_DOMAINS.has(host)) return null;
  const parts = host.split(".").filter(Boolean);
  if (parts.length < 2) return null;
  let index = parts.length - 2;
  if (parts.length >= 3 && SECOND_LEVEL.has(parts[index]) && parts[parts.length - 1].length === 2) index -= 1;
  const label = parts[index];
  if (!label) return null;
  return label.split(/[-_]+/).filter(Boolean).map((word) => word[0].toUpperCase() + word.slice(1)).join(" ") || null;
}

/** The create-a-lead form's starting values from an outside attendee. */
export function leadPrefill(attendee: { email: string; name: string | null }): { email: string; name: string; company: string } {
  const email = attendee.email.trim();
  const domain = email.includes("@") ? email.split("@").pop() ?? "" : "";
  return { email, name: attendee.name?.trim() ?? "", company: companyFromDomain(domain) ?? "" };
}

/** The lead a row shows while a link is on its way (replaced by the server's answer). */
export function optimisticLead(result: RecordSearchResult): MeetingLogLead {
  return { recordId: result.recordId, personId: null, name: result.name, company: result.company, companyDomain: null, stageName: result.stageName, pipelineName: result.pipelineName, ownerUserId: null };
}

/** Counts after a meeting moves between linked and unlinked on this page (never below zero). */
export function adjustUnlinked(counts: MeetingLogCounts | null, delta: number): MeetingLogCounts | null {
  return counts ? { ...counts, unlinked: Math.max(0, counts.unlinked + delta) } : counts;
}

/** The notes of `recordingId` in an entry the server answered with; null when the entry carries another recording or none. */
export function notesStateOf(entry: MeetingLogEntry, recordingId: string): NotesState | null {
  const recording = entry.recording;
  if (!recording || recording.id !== recordingId) return null;
  return { status: recording.status, notes: recording.notes, error: recording.error };
}

/** A suggested field's value as a person reads it. */
export function formatFieldValue(value: string | number): string {
  return typeof value === "number" ? value.toLocaleString() : value;
}

/** The entry with `recordingId`'s notes replaced (unchanged when it carries another recording). */
export function withNotesState(entry: MeetingLogEntry, recordingId: string, state: NotesState): MeetingLogEntry {
  if (!entry.recording || entry.recording.id !== recordingId) return entry;
  return { ...entry, recording: { ...entry.recording, status: state.status, notes: state.notes, error: state.error } };
}

/**
 * The AI notes per recording in GET /api/crm/records/:id/calls, when the
 * route sends them (`notesStatus` / `notes` / `notesError` beside each
 * recording). A recording without them is left out.
 */
export function parseRecordingNotesMap(value: unknown): Map<string, NotesState> {
  const map = new Map<string, NotesState>();
  for (const item of Array.isArray(obj(value).recordings) ? obj(value).recordings as unknown[] : []) {
    const raw = obj(item);
    const id = str(raw.id);
    if (!id) continue;
    const state = parseNotesState(raw);
    if (state.status || state.notes) map.set(id, state);
  }
  return map;
}

/** The company domains of the outside attendees (free mail left out), first seen first, without repeats. */
export function attendeeDomains(attendees: MeetingLogAttendee[]): string[] {
  const out: string[] = [];
  for (const attendee of attendees) {
    if (!attendee.external) continue;
    const domain = attendee.email.split("@")[1]?.trim().toLowerCase().replace(/^www\./, "");
    if (!domain || !domain.includes(".") || PERSONAL_DOMAINS.has(domain) || out.includes(domain)) continue;
    out.push(domain);
  }
  return out;
}

/** The "Earlier" badge means something only where a historical meeting acts differently: in Not linked (linking it moves no stage). */
export function showsEarlierBadge(entry: Pick<MeetingLogEntry, "historical">, tab: MeetingLogTab): boolean {
  return entry.historical && tab === "unlinked";
}

/** The one-line notes preview a row shows: the summary of ready notes, else null. */
export function notesPreview(recording: MeetingLogRecording | null): string | null {
  return recording?.status === "ready" && recording.notes?.summary ? recording.notes.summary : null;
}
