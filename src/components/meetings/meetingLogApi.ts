"use client";

/**
 * The meetings log's requests (docs/crm/meetings-log-plan.md, "Server: API").
 * Each mutation returns the entry the server answered with; a failure throws
 * the server's message.
 */
import type { MeetingAnswer, MeetingAnswerContext } from "@/lib/crm/meetingAnswerRules";
import type { MeetingAnswerResult } from "@/lib/crm/meetingAnswer";
import type { FollowUpEmailRequest, FollowUpEmailResult } from "@/lib/meetings/followUpEmail";
import type { MeetingLinkRequest, MeetingNotesApplyRequest } from "@/lib/meetings/types";
import {
  buildLogQuery,
  logPath,
  parseEntryResponse,
  parseMeetingLogPage,
  parseRecordSearch,
  type MeetingLogEntry,
  type MeetingLogFilters,
  type MeetingLogPage,
  type MeetingLogTab,
  type RecordSearchResult,
} from "./meetingLog";

async function request(path: string, init?: RequestInit): Promise<unknown> {
  const headers = new Headers(init?.headers);
  if (init?.body && !headers.has("Content-Type")) headers.set("Content-Type", "application/json");
  if (init?.method && init.method !== "GET" && !headers.has("Idempotency-Key")) headers.set("Idempotency-Key", crypto.randomUUID());
  const response = await fetch(path, { ...init, headers });
  const body: unknown = await response.json().catch(() => ({}));
  if (!response.ok) {
    const error = body && typeof body === "object" ? (body as { error?: unknown }).error : null;
    throw new Error(typeof error === "string" ? error : `Request failed (${response.status})`);
  }
  return body;
}

async function entryRequest(path: string, init?: RequestInit): Promise<MeetingLogEntry> {
  const entry = parseEntryResponse(await request(path, init));
  if (!entry) throw new Error("The server answered without the meeting. Reload to see the change.");
  return entry;
}

const post = (body?: unknown): RequestInit => ({ method: "POST", body: JSON.stringify(body ?? {}) });

export function fetchLogPage(tab: MeetingLogTab, filters: MeetingLogFilters, now: Date, cursor?: string | null, signal?: AbortSignal): Promise<MeetingLogPage> {
  return request(`/api/meetings/log${buildLogQuery(tab, filters, now, cursor)}`, { signal }).then(parseMeetingLogPage);
}

export const fetchLogEntry = (id: string, signal?: AbortSignal) => entryRequest(logPath(id), { signal });

/** The path is logPath(id, "/follow-up-email"). */
export const postFollowUpEmail = (path: string, body: FollowUpEmailRequest) => request(path, post(body)) as Promise<FollowUpEmailResult>;

export type LinkBody = MeetingLinkRequest;
export const linkLogEntry = (id: string, body: LinkBody) => entryRequest(logPath(id, "/link"), post(body));
export const unlinkLogEntry = (id: string) => entryRequest(logPath(id, "/unlink"), post());

export const writeRecordingNotes = (recordingId: string) => entryRequest(`/api/meetings/recordings/${encodeURIComponent(recordingId)}/notes`, post());

export type ApplyBody = MeetingNotesApplyRequest;
export const applyRecordingNotes = (recordingId: string, body: ApplyBody) => entryRequest(`/api/meetings/recordings/${encodeURIComponent(recordingId)}/apply`, post(body));

export async function searchRecords(q: string, signal?: AbortSignal): Promise<RecordSearchResult[]> {
  return parseRecordSearch(await request(`/api/crm/records/search?q=${encodeURIComponent(q)}`, { signal }));
}

/** What the "What happened?" form starts from (GET /api/crm/records/:id/meeting-outcome). */
export async function fetchMeetingAnswerContext(recordId: string, meetingId: string, signal?: AbortSignal): Promise<MeetingAnswerContext> {
  const body = await request(`/api/crm/records/${encodeURIComponent(recordId)}/meeting-outcome?meetingId=${encodeURIComponent(meetingId)}`, { signal });
  const context = body as Partial<MeetingAnswerContext> | null;
  if (!context || typeof context !== "object" || !context.meeting || !context.prefill) throw new Error("The server answered without the meeting. Reload and try again.");
  return context as MeetingAnswerContext;
}

/** What a person's answer is posted as: dates travel as ISO strings. */
export type MeetingAnswerBody = {
  meetingId: string;
  answer: MeetingAnswer;
  notes: string | null;
  tasks: Array<{ title: string; dueAt: string }>;
  followUpAt: string | null;
  closeReason: string | null;
};

/** Answers "What happened in the meeting?" through the CRM's own route. */
export async function postMeetingAnswer(recordId: string, body: MeetingAnswerBody): Promise<MeetingAnswerResult> {
  return (await request(`/api/crm/records/${encodeURIComponent(recordId)}/meeting-outcome`, post(body))) as MeetingAnswerResult;
}

/** Hides a recording with no lead from "Not linked". */
export async function ignoreRecording(recordingId: string): Promise<void> {
  await request(`/api/meetings/recordings/${encodeURIComponent(recordingId)}/ignore`, post());
}

/** The older "Not in the CRM yet" Ignore, for a calendar event nobody wants on a lead. */
export async function ignoreCalendarEvent(eventId: string): Promise<void> {
  await request(`/api/meetings/events/${encodeURIComponent(eventId)}/ignore`, post());
}
