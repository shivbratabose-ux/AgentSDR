/**
 * Pure helpers for the meetings screens (the Meetings page, the record's
 * "Meetings & calls" card, the list's meeting columns). Client-safe and
 * import-light. Every parser is tolerant: the API grows fields
 * (docs/crm/meetings-integrations-plan.md, "UI split"), and a field it does
 * not send yet reads as null rather than breaking the screen.
 */
import { CALENDAR_PROVIDER_LABEL, isCalendarProvider, type CalendarProvider } from "@/lib/meetings/types";
import { agendaSection, localDayKey, type AgendaMeeting, type AgendaSection } from "@/lib/crm/meetingsAgendaRules";

/** Fathom is a source only in the meetings log (a recording with no calendar event). */
export type MeetingSource = "calcom" | CalendarProvider | "fathom";
export type MeetingOutcomeSource = "person" | "fathom";

/** An agenda meeting with the fields the calendar and Fathom integrations add (all optional on the wire). */
export type MeetingItem = AgendaMeeting & {
  provider: MeetingSource;
  title: string | null;
  meetingUrl: string | null;
  calendarUrl: string | null;
  recordingId: string | null;
  recordingUrl: string | null;
  outcomeSource: MeetingOutcomeSource | null;
  pipelineName: string | null;
  ownerUserId: string | null;
  organizerEmail: string | null;
};

type Raw = Record<string, unknown>;

const obj = (value: unknown): Raw => (value && typeof value === "object" && !Array.isArray(value) ? value as Raw : {});
const str = (value: unknown): string | null => (typeof value === "string" && value.trim() ? value.trim() : null);
/** Only http(s) links are ever rendered as hrefs. */
export function safeUrl(value: unknown): string | null {
  const text = str(value);
  if (!text) return null;
  try {
    const url = new URL(text);
    return url.protocol === "https:" || url.protocol === "http:" ? url.toString() : null;
  } catch {
    return null;
  }
}
const iso = (value: unknown): string | null => {
  const text = str(value);
  if (!text) return null;
  return Number.isNaN(new Date(text).getTime()) ? null : text;
};

/** One row of GET /api/crm/meetings, or null when it lacks what a row needs. */
export function parseMeetingItem(value: unknown): MeetingItem | null {
  const raw = obj(value);
  const id = str(raw.id);
  const recordId = str(raw.recordId);
  const startAt = iso(raw.startAt);
  const endAt = iso(raw.endAt) ?? startAt;
  if (!id || !recordId || !startAt || !endAt) return null;
  return {
    id,
    recordId,
    personId: str(raw.personId) ?? "",
    personName: str(raw.personName) ?? str(raw.email) ?? "Unknown person",
    company: str(raw.company),
    email: str(raw.email),
    stage: str(raw.stage),
    status: raw.status === "cancelled" ? "cancelled" : "booked",
    outcome: raw.outcome === "showed" || raw.outcome === "no_show" ? raw.outcome : null,
    startAt,
    endAt,
    provider: isCalendarProvider(raw.provider) ? raw.provider : "calcom",
    title: str(raw.title),
    meetingUrl: safeUrl(raw.meetingUrl),
    calendarUrl: safeUrl(raw.calendarUrl),
    recordingId: str(raw.recordingId),
    recordingUrl: safeUrl(raw.recordingUrl),
    outcomeSource: raw.outcomeSource === "fathom" || raw.outcomeSource === "person" ? raw.outcomeSource : null,
    pipelineName: str(raw.pipelineName),
    ownerUserId: str(raw.ownerUserId),
    organizerEmail: str(raw.organizerEmail),
  };
}

export function parseMeetingItems(value: unknown): MeetingItem[] {
  const list = Array.isArray(value) ? value : Array.isArray(obj(value).meetings) ? obj(value).meetings as unknown[] : [];
  return list.map(parseMeetingItem).filter((item): item is MeetingItem => item !== null);
}

/** The calendar title, else "Meeting with <name>". */
export function meetingTitle(meeting: { title?: string | null; personName?: string | null }): string {
  return meeting.title?.trim() || `Meeting with ${meeting.personName?.trim() || "a lead"}`;
}

export const SOURCE_LABELS: Record<MeetingSource, string> = { calcom: "Cal.com", ...CALENDAR_PROVIDER_LABEL, fathom: "Fathom" };

export type MeetingFilters = { search: string; pipeline: string; source: "" | MeetingSource };
export const EMPTY_MEETING_FILTERS: MeetingFilters = { search: "", pipeline: "", source: "" };

/** Search reads the lead, the company, the title and the email; pipeline and source match exactly. */
export function matchesMeetingFilters(meeting: MeetingItem, filters: MeetingFilters): boolean {
  if (filters.source && meeting.provider !== filters.source) return false;
  if (filters.pipeline && meeting.pipelineName !== filters.pipeline) return false;
  const query = filters.search.trim().toLowerCase();
  if (!query) return true;
  return [meeting.personName, meeting.company, meeting.title, meeting.email]
    .some((field) => field?.toLowerCase().includes(query));
}

export type MeetingTabs = { upcoming: MeetingItem[]; needsAnswer: MeetingItem[]; past: MeetingItem[] };

/** Upcoming ascend; needs an answer and past descend (newest first). */
export function splitMeetings(meetings: MeetingItem[], now: Date): MeetingTabs {
  const out: MeetingTabs = { upcoming: [], needsAnswer: [], past: [] };
  for (const meeting of meetings) {
    const section: AgendaSection = agendaSection(meeting, now);
    (section === "upcoming" ? out.upcoming : section === "needs_answer" ? out.needsAnswer : out.past).push(meeting);
  }
  const asc = (a: MeetingItem, b: MeetingItem) => a.startAt.localeCompare(b.startAt) || a.id.localeCompare(b.id);
  out.upcoming.sort(asc);
  out.needsAnswer.sort((a, b) => asc(b, a));
  out.past.sort((a, b) => asc(b, a));
  return out;
}

export type UpcomingBucket = "today" | "tomorrow" | "this_week" | "later";
export const UPCOMING_BUCKET_LABELS: Record<UpcomingBucket, string> = { today: "Today", tomorrow: "Tomorrow", this_week: "This week", later: "Later" };

/** Local-day distance: today, tomorrow, the 5 days after, then later. A meeting already under way is today. */
export function upcomingBucket(startAt: string, now: Date): UpcomingBucket {
  const [y, m, d] = localDayKey(startAt).split("-").map(Number);
  const day = new Date(y, m - 1, d).getTime();
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const diff = Math.round((day - today) / 86_400_000);
  if (diff <= 0) return "today";
  if (diff === 1) return "tomorrow";
  if (diff < 7) return "this_week";
  return "later";
}

export function groupUpcoming(meetings: MeetingItem[], now: Date): Array<{ bucket: UpcomingBucket; meetings: MeetingItem[] }> {
  const order: UpcomingBucket[] = ["today", "tomorrow", "this_week", "later"];
  const groups = new Map<UpcomingBucket, MeetingItem[]>();
  for (const meeting of meetings) {
    const bucket = upcomingBucket(meeting.startAt, now);
    groups.set(bucket, [...(groups.get(bucket) ?? []), meeting]);
  }
  return order.filter((bucket) => groups.has(bucket)).map((bucket) => ({ bucket, meetings: groups.get(bucket)! }));
}

/** "Now", "In 25 min", "In 3 h", "Started 10 min ago" for today's meetings; null beyond today. */
export function relativeToday(startAt: string, endAt: string, now: Date): string | null {
  const start = new Date(startAt).getTime();
  const end = new Date(endAt).getTime();
  const t = now.getTime();
  if (localDayKey(startAt) !== localDayKey(now.toISOString())) return null;
  if (start <= t && t < end) {
    const minutes = Math.round((t - start) / 60_000);
    return minutes < 1 ? "Now" : `Started ${minutes} min ago`;
  }
  if (start > t) {
    const minutes = Math.round((start - t) / 60_000);
    if (minutes < 1) return "Now";
    if (minutes < 60) return `In ${minutes} min`;
    const hours = Math.round(minutes / 60);
    return `In ${hours} h`;
  }
  return null;
}

/* ---------- Not in the CRM yet ---------- */

export type UnmatchedMeeting = {
  id: string;
  title: string | null;
  startAt: string;
  endAt: string;
  meetingUrl: string | null;
  htmlLink: string | null;
  historical: boolean;
  connectionUserName: string | null;
  externalAttendees: Array<{ email: string; name: string | null }>;
};

export function parseUnmatched(value: unknown): UnmatchedMeeting[] {
  const list = Array.isArray(value) ? value : Array.isArray(obj(value).meetings) ? obj(value).meetings as unknown[] : [];
  return list.flatMap((item) => {
    const raw = obj(item);
    const id = str(raw.id);
    const startAt = iso(raw.startAt);
    if (!id || !startAt) return [];
    const attendees = (Array.isArray(raw.externalAttendees) ? raw.externalAttendees : []).flatMap((entry) => {
      const attendee = obj(entry);
      const email = str(attendee.email);
      return email ? [{ email, name: str(attendee.name) }] : [];
    });
    return [{
      id,
      title: str(raw.title),
      startAt,
      endAt: iso(raw.endAt) ?? startAt,
      meetingUrl: safeUrl(raw.meetingUrl),
      htmlLink: safeUrl(raw.htmlLink),
      historical: raw.historical === true,
      connectionUserName: str(raw.connectionUserName),
      externalAttendees: attendees,
    }];
  });
}

export function matchesUnmatchedSearch(meeting: UnmatchedMeeting, search: string): boolean {
  const query = search.trim().toLowerCase();
  if (!query) return true;
  return [meeting.title, ...meeting.externalAttendees.flatMap((a) => [a.email, a.name])].some((field) => field?.toLowerCase().includes(query));
}

/* ---------- The record's recorded calls (GET /api/crm/records/:id/calls) ---------- */

export type RecordedCallItem = {
  id: string;
  title: string | null;
  startedAt: string | null;
  endedAt: string | null;
  shareUrl: string | null;
  summaryMarkdown: string | null;
  actionItems: Array<{ description: string; completed: boolean; assigneeEmail: string | null; assigneeName: string | null; playbackUrl: string | null }>;
  historical: boolean;
  crmMeetingId: string | null;
};

export type EarlierMeetingItem = {
  id: string;
  title: string | null;
  startAt: string;
  endAt: string;
  calendarUrl: string | null;
  meetingUrl: string | null;
  attendees: Array<{ email: string; name: string | null }>;
  connectionUserName: string | null;
};

export function parseRecordCalls(value: unknown): { recordings: RecordedCallItem[]; earlierMeetings: EarlierMeetingItem[] } {
  const body = obj(value);
  const recordings = (Array.isArray(body.recordings) ? body.recordings : []).flatMap((item): RecordedCallItem[] => {
    const raw = obj(item);
    const id = str(raw.id);
    if (!id) return [];
    const actionItems = (Array.isArray(raw.actionItems) ? raw.actionItems : []).flatMap((entry) => {
      const action = obj(entry);
      const description = str(action.description);
      return description ? [{
        description,
        completed: action.completed === true,
        assigneeEmail: str(action.assigneeEmail),
        assigneeName: str(action.assigneeName),
        playbackUrl: safeUrl(action.playbackUrl),
      }] : [];
    });
    return [{
      id,
      title: str(raw.title),
      startedAt: iso(raw.startedAt),
      endedAt: iso(raw.endedAt),
      shareUrl: safeUrl(raw.shareUrl),
      summaryMarkdown: str(raw.summaryMarkdown),
      actionItems,
      historical: raw.historical === true,
      crmMeetingId: str(raw.crmMeetingId),
    }];
  });
  const earlierMeetings = (Array.isArray(body.earlierMeetings) ? body.earlierMeetings : []).flatMap((item): EarlierMeetingItem[] => {
    const raw = obj(item);
    const id = str(raw.id);
    const startAt = iso(raw.startAt);
    if (!id || !startAt) return [];
    const attendees = (Array.isArray(raw.attendees) ? raw.attendees : []).flatMap((entry) => {
      const attendee = obj(entry);
      const email = str(attendee.email);
      return email ? [{ email, name: str(attendee.name) }] : [];
    });
    return [{
      id,
      title: str(raw.title),
      startAt,
      endAt: iso(raw.endAt) ?? startAt,
      // The contract names it calendarUrl; the first server shape named it htmlLink.
      calendarUrl: safeUrl(raw.calendarUrl) ?? safeUrl(raw.htmlLink),
      meetingUrl: safeUrl(raw.meetingUrl),
      attendees,
      connectionUserName: str(raw.connectionUserName),
    }];
  });
  recordings.sort((a, b) => (b.startedAt ?? "").localeCompare(a.startedAt ?? ""));
  earlierMeetings.sort((a, b) => b.startAt.localeCompare(a.startAt));
  return { recordings, earlierMeetings };
}

/* ---------- The list's meeting columns (/api/crm/actions rows) ---------- */

export type RowNextMeeting = { id: string; startAt: string; endAt: string; meetingUrl: string | null };
export type RowLastMeeting = { startAt: string; outcome: "showed" | "no_show" | null; recordingUrl: string | null };

export function parseRowNextMeeting(value: unknown): RowNextMeeting | null {
  const raw = obj(value);
  const id = str(raw.id);
  const startAt = iso(raw.startAt);
  if (!id || !startAt) return null;
  return { id, startAt, endAt: iso(raw.endAt) ?? startAt, meetingUrl: safeUrl(raw.meetingUrl) };
}

export function parseRowLastMeeting(value: unknown): RowLastMeeting | null {
  const raw = obj(value);
  const startAt = iso(raw.startAt);
  if (!startAt) return null;
  return {
    startAt,
    outcome: raw.outcome === "showed" || raw.outcome === "no_show" ? raw.outcome : null,
    recordingUrl: safeUrl(raw.recordingUrl),
  };
}
