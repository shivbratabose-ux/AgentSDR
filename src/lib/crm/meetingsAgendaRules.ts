/**
 * Pure helpers for the CRM Meetings agenda (client-safe, no imports from the
 * database). Times travel as ISO strings; "local day" is the viewer's.
 */
export type AgendaMeeting = {
  id: string;
  recordId: string;
  personId: string;
  personName: string;
  company: string | null;
  email: string | null;
  stage: string | null;
  status: "booked" | "cancelled";
  outcome: "showed" | "no_show" | null;
  startAt: string;
  endAt: string;
  /** Where it came from: a Cal.com booking or a connected calendar. */
  provider: "calcom" | "google_calendar" | "outlook_calendar" | "fathom";
  /** The calendar event's title, when it came from (or is linked to) one; else null. */
  title: string | null;
  /** The join link (Meet, Zoom, …) from the calendar event, when known. */
  meetingUrl: string | null;
  /** The event in Google Calendar or Outlook, when known. */
  calendarUrl: string | null;
  /** Whose calendar organised it, when known. */
  organizerEmail: string | null;
  /** The Fathom recording of it, when there is one. */
  recordingId: string | null;
  /** The recording's share link ("Recording"). */
  recordingUrl: string | null;
  /** Who answered "Did they show up?": a person or a Fathom recording; null while unanswered. */
  outcomeSource: "person" | "fathom" | null;
  pipelineName: string | null;
  ownerUserId: string | null;
};

export type AgendaSection = "upcoming" | "needs_answer" | "past";

/** Upcoming: booked, not yet ended. Needs an answer: booked, ended, no outcome. Past: the rest. */
export function agendaSection(meeting: Pick<AgendaMeeting, "status" | "outcome" | "endAt">, now: Date): AgendaSection {
  if (meeting.status !== "booked") return "past";
  if (new Date(meeting.endAt).getTime() > now.getTime()) return "upcoming";
  return meeting.outcome === null ? "needs_answer" : "past";
}

export type AgendaChip = "booked" | "cancelled" | "showed" | "no_show" | "needs_answer";

export function agendaChip(meeting: Pick<AgendaMeeting, "status" | "outcome" | "endAt">, now: Date): AgendaChip {
  if (meeting.status === "cancelled") return "cancelled";
  if (meeting.outcome === "showed") return "showed";
  if (meeting.outcome === "no_show") return "no_show";
  return agendaSection(meeting, now) === "needs_answer" ? "needs_answer" : "booked";
}

/** `YYYY-MM-DD` of the instant in the viewer's local time zone. */
export function localDayKey(iso: string): string {
  const d = new Date(iso);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

export type AgendaDay = { key: string; meetings: AgendaMeeting[] };

/** Groups by local day of the start time. Days ascend, or descend with `newestFirst`; meetings within a day always ascend. */
export function groupByLocalDay(meetings: AgendaMeeting[], newestFirst = false): AgendaDay[] {
  const byDay = new Map<string, AgendaMeeting[]>();
  for (const m of [...meetings].sort((a, b) => a.startAt.localeCompare(b.startAt) || a.id.localeCompare(b.id))) {
    const key = localDayKey(m.startAt);
    const list = byDay.get(key);
    if (list) list.push(m);
    else byDay.set(key, [m]);
  }
  const days = [...byDay].map(([key, list]) => ({ key, meetings: list }));
  days.sort((a, b) => a.key.localeCompare(b.key));
  return newestFirst ? days.reverse() : days;
}

export type AgendaSections = { upcoming: AgendaMeeting[]; needsAnswer: AgendaMeeting[]; past: AgendaMeeting[] };

export function splitAgenda(meetings: AgendaMeeting[], now: Date): AgendaSections {
  const out: AgendaSections = { upcoming: [], needsAnswer: [], past: [] };
  for (const m of meetings) {
    const s = agendaSection(m, now);
    (s === "upcoming" ? out.upcoming : s === "needs_answer" ? out.needsAnswer : out.past).push(m);
  }
  return out;
}

/** Booked meetings starting from now through the next 7 days. */
export function countUpcomingThisWeek(meetings: AgendaMeeting[], now: Date): number {
  const end = now.getTime() + 7 * 86_400_000;
  return meetings.filter((m) => agendaSection(m, now) === "upcoming" && new Date(m.startAt).getTime() <= end).length;
}

/** "Today", "Tomorrow", "Yesterday" or "Wed 3 Dec" for a `localDayKey`. */
export function dayLabel(key: string, now: Date): string {
  const [y, m, d] = key.split("-").map(Number);
  const day = new Date(y, m - 1, d);
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const diff = Math.round((day.getTime() - today.getTime()) / 86_400_000);
  if (diff === 0) return "Today";
  if (diff === 1) return "Tomorrow";
  if (diff === -1) return "Yesterday";
  return day.toLocaleDateString("en-GB", { weekday: "short", day: "numeric", month: "short" });
}
