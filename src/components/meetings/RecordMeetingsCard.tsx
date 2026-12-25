"use client";
/* eslint-disable react-hooks/set-state-in-effect */

import { useCallback, useEffect, useMemo, useState } from "react";
import { RiArrowDownSLine, RiCheckLine, RiPlayCircleLine, RiVideoOnLine } from "@remixicon/react";
import * as Button from "@/components/alignui/button";
import { Frame, FrameHeader, FramePanel } from "@/components/analytics/kit/Frame";
import { formatMeetingRange, MeetingOutcomeButtons } from "@/components/crm/ActionRowTools";
import { crmFetch, formatDate } from "@/components/crm/crm-utils";
import { isCalendarProvider, type CalendarProvider } from "@/lib/meetings/types";
import { cn } from "@/utils/cn";
import { MeetingAnswerDialog, meetingAnswerSummary } from "./MeetingAnswerDialog";
import { MeetingLinks, MeetingOutcomeChip, MeetingSourceIcon } from "./MeetingBits";
import { MeetingNotesView } from "./MeetingNotesView";
import { NO_NOTES, notesStateOf, parseRecordingNotesMap, type NotesState } from "./meetingLog";
import { fetchLogEntry } from "./meetingLogApi";
import { parseRecordCalls, safeUrl, type EarlierMeetingItem, type RecordedCallItem } from "./meetingView";
import { ActionItemsList, Collapsible, FathomSummary } from "./RecordingParts";

type Data = Record<string, unknown>;
/** The record page's action runner: resolves false when it failed. */
type RecordAction = (path: string, body?: Data, method?: string, success?: string) => Promise<boolean>;

type RecordMeeting = {
  id: string;
  provider: "calcom" | CalendarProvider | "fathom";
  status: "booked" | "cancelled";
  startAt: string;
  endAt: string;
  outcome: "showed" | "no_show" | null;
  outcomeBy: string | null;
  outcomeSource: "person" | "fathom" | null;
  /** What a person said happened (meetingAnswerRules); read when the record's meetings carry it. */
  answer: string | null;
  answerNotes: string | null;
  title: string | null;
  meetingUrl: string | null;
  calendarUrl: string | null;
  recordingId: string | null;
  recordingUrl: string | null;
};

const text = (value: unknown) => (typeof value === "string" && value.trim() ? value.trim() : null);

/** The workspace's `meetings` (src/lib/crm/queries.ts), read tolerantly: the calendar fields are optional. */
function parseRecordMeetings(list: Data[]): RecordMeeting[] {
  return list.flatMap((raw) => {
    const id = text(raw.id);
    const startAt = text(raw.startAt);
    if (!id || !startAt || Number.isNaN(new Date(startAt).getTime())) return [];
    return [{
      id,
      provider: isCalendarProvider(raw.provider) || raw.provider === "fathom" ? raw.provider : "calcom",
      status: raw.status === "cancelled" ? "cancelled" : "booked",
      startAt,
      endAt: text(raw.endAt) ?? startAt,
      outcome: raw.outcome === "showed" || raw.outcome === "no_show" ? raw.outcome : null,
      outcomeBy: text(raw.outcomeBy),
      outcomeSource: raw.outcomeSource === "fathom" || raw.outcomeSource === "person" ? raw.outcomeSource : null,
      answer: text(raw.answer),
      answerNotes: text(raw.answerNotes),
      title: text(raw.title),
      meetingUrl: safeUrl(raw.meetingUrl),
      calendarUrl: safeUrl(raw.calendarUrl),
      recordingId: text(raw.recordingId),
      recordingUrl: safeUrl(raw.recordingUrl),
    }];
  });
}

/**
 * "Meetings & calls" on the record: the next meeting (Join), the meetings
 * before it with how they went ("What happened?" while unanswered), the
 * calls Fathom recorded (summary, action items, recording) and, folded, the
 * calendar meetings from before the calendar was connected. Hidden until
 * there is something to show.
 */
export function RecordMeetingsCard({ recordId, meetings: rawMeetings, linkSentCount, linkFirstSentAt, onChanged }: {
  recordId: string;
  meetings: Data[];
  linkSentCount: number;
  linkFirstSentAt: unknown;
  /** Unused now: an answer goes through the dialog; kept so callers need not change. */
  onAction?: RecordAction;
  /** An AI-notes Apply changed the lead (stage, fields, tasks): reload it. */
  onChanged?: () => void;
}) {
  const [answerFor, setAnswerFor] = useState<string | null>(null);
  const [answeredNote, setAnsweredNote] = useState<string | null>(null);
  const [now] = useState(() => Date.now());
  const [calls, setCalls] = useState<{ recordings: RecordedCallItem[]; earlierMeetings: EarlierMeetingItem[] } | null>(null);
  const [callsError, setCallsError] = useState(false);
  const [notesById, setNotesById] = useState<ReadonlyMap<string, NotesState>>(() => new Map());
  const [applied, setApplied] = useState<string | null>(null);

  useEffect(() => {
    let live = true;
    setCalls(null);
    setCallsError(false);
    crmFetch<unknown>(`/records/${recordId}/calls`)
      .then((body) => { if (live) { setCalls(parseRecordCalls(body)); setNotesById(parseRecordingNotesMap(body)); } })
      .catch(() => { if (live) setCallsError(true); });
    return () => { live = false; };
  }, [recordId]);

  const setNotes = useCallback((recordingId: string, state: NotesState) => {
    setNotesById((current) => new Map(current).set(recordingId, state));
  }, []);

  /** Reads one recording's notes again: from the record's calls, else from the meetings log. */
  const pollNotes = useCallback(async (recordingId: string): Promise<NotesState | null> => {
    const fromCalls = parseRecordingNotesMap(await crmFetch<unknown>(`/records/${recordId}/calls`)).get(recordingId);
    if (fromCalls) return fromCalls;
    return notesStateOf(await fetchLogEntry(`rec:${recordingId}`), recordingId);
  }, [recordId]);

  const meetings = useMemo(() => parseRecordMeetings(rawMeetings), [rawMeetings]);
  const recordings = useMemo(() => calls?.recordings ?? [], [calls]);
  const earlier = calls?.earlierMeetings ?? [];
  const recordingByMeeting = useMemo(() => new Map(recordings.filter((r) => r.crmMeetingId).map((r) => [r.crmMeetingId as string, r])), [recordings]);

  const upcoming = meetings
    .filter((m) => m.status === "booked" && new Date(m.endAt).getTime() > now)
    .sort((a, b) => a.startAt.localeCompare(b.startAt));
  const next = upcoming[0] ?? null;
  const others = meetings.filter((m) => m.id !== next?.id).sort((a, b) => b.startAt.localeCompare(a.startAt));

  if (!meetings.length && !(linkSentCount > 0) && !recordings.length && !earlier.length) return null;

  const recordingUrlOf = (m: RecordMeeting) => m.recordingUrl ?? recordingByMeeting.get(m.id)?.shareUrl ?? null;

  return (
    <Frame>
      <FrameHeader
        title="Meetings & calls"
        description={linkSentCount > 0 ? `Booking link sent ${linkSentCount} ${linkSentCount === 1 ? "time" : "times"}${linkFirstSentAt ? `, first on ${formatDate(linkFirstSentAt)}` : ""}.` : undefined}
      />
      <FramePanel className="divide-y divide-stroke-soft-200 p-0 sm:p-0">
        {next && (
          <div className="flex flex-wrap items-center justify-between gap-3 px-4 py-3">
            <div className="min-w-0">
              <p className="text-label-xs text-primary-base">Next meeting</p>
              <p className="mt-0.5 flex min-w-0 items-center gap-2 text-label-sm text-text-strong-950">
                <MeetingSourceIcon provider={next.provider} />
                <span className="truncate">{formatMeetingRange(next.startAt, next.endAt)}</span>
              </p>
              {next.title && <p className="mt-0.5 truncate text-paragraph-xs text-text-sub-600" title={next.title}>{next.title}</p>}
            </div>
            <MeetingLinks meetingUrl={next.meetingUrl} calendarUrl={next.calendarUrl} />
          </div>
        )}

        {others.map((m) => {
          const cancelled = m.status === "cancelled";
          const ended = new Date(m.endAt).getTime() <= now;
          const unanswered = !cancelled && !m.outcome && ended;
          const recordingUrl = recordingUrlOf(m);
          const byFathom = m.outcomeSource === "fathom";
          return (
            <div key={m.id} className="flex flex-wrap items-center justify-between gap-3 px-4 py-3">
              <div className="min-w-0">
                <p className="flex min-w-0 items-center gap-2 text-label-sm text-text-strong-950">
                  <MeetingSourceIcon provider={m.provider} />
                  <span className={cn("truncate", cancelled && "text-text-sub-600 line-through")}>{formatMeetingRange(m.startAt, m.endAt)}</span>
                </p>
                <p className="mt-0.5 flex flex-wrap items-center gap-x-1.5 text-paragraph-xs text-text-sub-600">
                  {m.title && <span className="max-w-[16rem] truncate" title={m.title}>{m.title}</span>}
                  {!ended && !cancelled && <span>Booked</span>}
                  {unanswered && <span>What happened in the meeting?</span>}
                  {m.answerNotes && <span className="max-w-[24rem] truncate text-text-soft-400" title={m.answerNotes}>{m.answerNotes}</span>}
                {m.outcome && m.outcomeBy && !byFathom && <span className="text-text-soft-400">answered by {m.outcomeBy}</span>}
                </p>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                {(cancelled || m.outcome || m.answer) && <MeetingOutcomeChip outcome={m.outcome} answer={m.answer} cancelled={cancelled} byFathom={byFathom} />}
                {unanswered && <MeetingOutcomeButtons busy={false} onAnswer={() => setAnswerFor(m.id)} />}
                <MeetingLinks meetingUrl={m.meetingUrl} calendarUrl={m.calendarUrl} recordingUrl={recordingUrl} join={!ended && !cancelled} iconOnly />
              </div>
            </div>
          );
        })}

        {answeredNote && (
          <p role="status" className="flex items-center gap-1.5 px-4 py-2 text-paragraph-xs text-success-dark">
            <RiCheckLine className="size-3.5" aria-hidden="true" />{answeredNote}
          </p>
        )}

        {recordings.length > 0 && (
          <div>
            <h3 className="bg-bg-weak-50 px-4 py-1.5 text-label-xs text-text-sub-600">Recorded calls</h3>
            {applied && (
              <p role="status" className="flex items-center gap-1.5 border-b border-stroke-soft-200 px-4 py-2 text-paragraph-xs text-success-dark">
                <RiCheckLine className="size-3.5" aria-hidden="true" />{applied}
              </p>
            )}
            <ul className="divide-y divide-stroke-soft-200">
              {recordings.map((recording, index) => (
                <RecordedCall
                  key={recording.id}
                  recording={recording}
                  notes={notesById.get(recording.id) ?? NO_NOTES}
                  notesOpen={index === 0}
                  onNotes={(state) => setNotes(recording.id, state)}
                  pollNotes={() => pollNotes(recording.id)}
                  onApplied={(message) => { setApplied(message); onChanged?.(); }}
                />
              ))}
            </ul>
          </div>
        )}

        {earlier.length > 0 && <EarlierMeetings meetings={earlier} />}

        {callsError && (
          <p className="px-4 py-2 text-paragraph-xs text-text-soft-400">Recorded calls couldn&apos;t be loaded.</p>
        )}
      </FramePanel>
      {answerFor && (
        <MeetingAnswerDialog
          recordId={recordId}
          meetingId={answerFor}
          open
          onClose={() => setAnswerFor(null)}
          onAnswered={(result) => { setAnsweredNote(meetingAnswerSummary(result)); onChanged?.(); }}
        />
      )}
    </Frame>
  );
}

function RecordedCall({ recording: r, notes, notesOpen, onNotes, pollNotes, onApplied }: {
  recording: RecordedCallItem;
  notes: NotesState;
  /** The newest call's notes start open; the rest are folded. */
  notesOpen: boolean;
  onNotes: (state: NotesState) => void;
  pollNotes: () => Promise<NotesState | null>;
  onApplied: (message: string) => void;
}) {
  const when = r.startedAt ? formatMeetingRange(r.startedAt, r.endedAt ?? r.startedAt) : null;
  const notesMeta = notes.status === "pending" ? " · writing…" : notes.status === "failed" ? " · failed" : null;
  return (
    <li className="space-y-2 px-4 py-3">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0">
          <p className="flex min-w-0 items-center gap-2 text-label-sm text-text-strong-950">
            <RiVideoOnLine className="size-4 shrink-0 text-text-soft-400" aria-hidden="true" />
            <span className="truncate" title={r.title ?? undefined}>{r.title || "Recorded call"}</span>
          </p>
          <p className="mt-0.5 text-paragraph-xs text-text-sub-600">
            {when ?? "Date unknown"}
            {r.historical && <span className="text-text-soft-400"> · before Fathom was connected</span>}
          </p>
        </div>
        {r.shareUrl && (
          <Button.Root asChild size="xxsmall" variant="neutral" mode="stroke">
            <a href={r.shareUrl} target="_blank" rel="noreferrer"><Button.Icon as={RiPlayCircleLine} />Open recording</a>
          </Button.Root>
        )}
      </div>

      <Collapsible label="AI notes" defaultOpen={notesOpen} meta={notesMeta}>
        <div className="rounded-lg p-3 ring-1 ring-inset ring-stroke-soft-200">
          <MeetingNotesView recordingId={r.id} state={notes} onState={onNotes} poll={pollNotes} onApplied={onApplied} canApply />
        </div>
      </Collapsible>

      {r.summaryMarkdown && <FathomSummary markdown={r.summaryMarkdown} />}
      <ActionItemsList items={r.actionItems} />
    </li>
  );
}

function EarlierMeetings({ meetings }: { meetings: EarlierMeetingItem[] }) {
  const [open, setOpen] = useState(false);
  return (
    <div>
      <button type="button" aria-expanded={open} onClick={() => setOpen((v) => !v)} className="flex w-full items-center gap-1.5 px-4 py-2.5 text-left text-label-xs text-text-sub-600 hover:bg-bg-weak-50 hover:text-text-strong-950">
        <RiArrowDownSLine className={cn("size-4 transition-transform", open && "rotate-180")} aria-hidden="true" />
        Earlier meetings <span className="tabular-nums text-text-soft-400">· {meetings.length}</span>
        <span className="ml-auto hidden font-normal text-text-soft-400 sm:inline">From before the calendar was connected</span>
      </button>
      {open && (
        <ul className="divide-y divide-stroke-soft-200 border-t border-stroke-soft-200">
          {meetings.map((m) => (
            <li key={m.id} className="flex flex-wrap items-center justify-between gap-2 px-4 py-2.5">
              <div className="min-w-0">
                <p className="truncate text-label-sm text-text-strong-950" title={m.title ?? undefined}>{m.title || "Meeting"}</p>
                <p className="mt-0.5 text-paragraph-xs text-text-sub-600">
                  {formatMeetingRange(m.startAt, m.endAt)}
                  {m.attendees.length > 0 && <span className="text-text-soft-400"> · {m.attendees.map((a) => a.name || a.email).join(", ")}</span>}
                </p>
              </div>
              <MeetingLinks calendarUrl={m.calendarUrl} join={false} iconOnly />
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
