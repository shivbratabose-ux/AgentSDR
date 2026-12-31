"use client";

import Link from "next/link";
import { RiExternalLinkLine, RiLinkM, RiLinkUnlinkM, RiLoader4Line, RiRefreshLine, RiSparklingLine, RiUserLine } from "@remixicon/react";
import * as Button from "@/components/alignui/button";
import * as Modal from "@/components/alignui/modal";
import { formatMeetingRange, MeetingOutcomeButtons } from "@/components/crm/ActionRowTools";
import { cn } from "@/utils/cn";
import { canFollowUp, hasMeetingContent } from "@/lib/meetings/followUpEmail";
import { FollowUpEmail } from "./FollowUpEmail";
import { MeetingLinks, MeetingOutcomeChip, MeetingSourceIcon } from "./MeetingBits";
import { MeetingBriefView } from "./MeetingBriefView";
import { MeetingNotesView } from "./MeetingNotesView";
import { entryTitle, needsOutcome, type MeetingLogAttendee, type MeetingLogEntry, type NotesState } from "./meetingLog";
import { SOURCE_LABELS } from "./meetingView";
import { ActionItemsList, FathomSummary } from "./RecordingParts";

/**
 * The meeting panel (a side sheet on the Meetings page, `?m=<id>`): when and
 * who, the lead (Open / Change / Unlink, or Link to lead), its links, "What
 * happened?", and for a recorded call the AI notes, Fathom's summary and
 * action items. The page owns the data; every action is a callback.
 */
export function MeetingPanel({ open, entry, loading, error, now, busy, notice, onClose, onRetry, onAnswer, onLink, onUnlink, onNotesState, onEntry, onApplied, pollNotes }: {
  open: boolean;
  entry: MeetingLogEntry | null;
  /** The full entry is on its way (the row's copy is shown meanwhile). */
  loading: boolean;
  error: string | null;
  now: Date;
  busy: boolean;
  notice: string | null;
  onClose: () => void;
  onRetry: () => void;
  onAnswer: () => void;
  onLink: () => void;
  onUnlink: () => void;
  onNotesState: (recordingId: string, state: NotesState) => void;
  onEntry: (entry: MeetingLogEntry) => void;
  onApplied: (message: string) => void;
  pollNotes: () => Promise<NotesState | null>;
}) {
  return (
    <Modal.Root open={open} onOpenChange={(next) => { if (!next) onClose(); }}>
      <Modal.SideContent size="max-w-xl">
        {entry ? (
          <PanelBody
            entry={entry} loading={loading} error={error} now={now} busy={busy} notice={notice}
            onRetry={onRetry} onAnswer={onAnswer} onLink={onLink} onUnlink={onUnlink}
            onNotesState={onNotesState} onEntry={onEntry} onApplied={onApplied} pollNotes={pollNotes}
          />
        ) : (
          <>
            <Modal.Header><Modal.Title>{error ? "Meeting not found" : "Loading…"}</Modal.Title></Modal.Header>
            <div className="min-h-0 flex-1 overflow-y-auto p-5">
              {error
                ? <ErrorLine message={error} onRetry={onRetry} />
                : <div aria-busy="true" className="space-y-3"><div className="h-16 animate-pulse rounded-xl bg-bg-weak-50" /><div className="h-40 animate-pulse rounded-xl bg-bg-weak-50" /></div>}
            </div>
          </>
        )}
      </Modal.SideContent>
    </Modal.Root>
  );
}

function ErrorLine({ message, onRetry }: { message: string; onRetry: () => void }) {
  return (
    <p role="alert" className="flex flex-wrap items-center gap-2 rounded-lg bg-error-lighter px-3 py-2 text-paragraph-xs text-error-dark ring-1 ring-inset ring-error-light">
      <span className="min-w-0 flex-1">{message}</span>
      <button type="button" onClick={onRetry} className="inline-flex items-center gap-1 text-label-xs underline-offset-2 hover:underline"><RiRefreshLine className="size-3.5" aria-hidden="true" />Retry</button>
    </p>
  );
}

function Section({ title, children, className }: { title: string; children: React.ReactNode; className?: string }) {
  return (
    <section aria-label={title} className={cn("space-y-2", className)}>
      <h3 className="text-label-xs uppercase tracking-wide text-text-soft-400">{title}</h3>
      {children}
    </section>
  );
}

function PanelBody({ entry, loading, error, now, busy, notice, onRetry, onAnswer, onLink, onUnlink, onNotesState, onEntry, onApplied, pollNotes }: {
  entry: MeetingLogEntry;
  loading: boolean;
  error: string | null;
  now: Date;
  busy: boolean;
  notice: string | null;
  onRetry: () => void;
  onAnswer: () => void;
  onLink: () => void;
  onUnlink: () => void;
  onNotesState: (recordingId: string, state: NotesState) => void;
  onEntry: (entry: MeetingLogEntry) => void;
  onApplied: (message: string) => void;
  pollNotes: () => Promise<NotesState | null>;
}) {
  const cancelled = entry.status === "cancelled";
  const ended = new Date(entry.endAt).getTime() <= now.getTime();
  const unanswered = needsOutcome(entry, now);
  const theirs = entry.attendees.filter((a) => a.external);
  const ours = entry.attendees.filter((a) => !a.external);
  const lead = entry.lead;
  const recording = entry.recording;
  const via = entry.connectionUser
    ? `${SOURCE_LABELS[entry.source]} · ${entry.connectionUser.name}`
    : SOURCE_LABELS[entry.source];

  return (
    <>
      <Modal.Header>
        <div className="min-w-0">
          <Modal.Title className={cn("break-words", cancelled && "text-text-sub-600 line-through")}>{entryTitle(entry)}</Modal.Title>
          <Modal.Description className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-1 text-paragraph-xs text-text-sub-600">
            <MeetingSourceIcon provider={entry.source} />
            <span className="tabular-nums">{formatMeetingRange(entry.startAt, entry.endAt)}</span>
            <span aria-hidden="true">·</span>
            <span>{via}</span>
            {entry.historical && <span className="rounded-md bg-bg-weak-50 px-1.5 py-0.5 text-label-xs text-text-sub-600 ring-1 ring-inset ring-stroke-soft-200" title="From before the calendar or Fathom was connected: for reference, it moves no stage">Earlier</span>}
            {loading && <RiLoader4Line className="size-3.5 animate-spin text-text-soft-400" aria-label="Loading" />}
          </Modal.Description>
        </div>
      </Modal.Header>

      <div className="min-h-0 flex-1 space-y-6 overflow-y-auto p-5">
        {error && <ErrorLine message={error} onRetry={onRetry} />}
        {notice && <p role="status" className="rounded-lg bg-success-lighter px-3 py-2 text-paragraph-xs text-success-dark ring-1 ring-inset ring-success-light">{notice}</p>}

        <Section title="Lead">
          {lead ? (
            <div className="flex flex-wrap items-center gap-3 rounded-xl bg-bg-weak-50 p-3 ring-1 ring-inset ring-stroke-soft-200">
              <span className="flex size-9 shrink-0 items-center justify-center rounded-full bg-bg-white-0 text-text-sub-600 ring-1 ring-inset ring-stroke-soft-200"><RiUserLine className="size-4" aria-hidden="true" /></span>
              <div className="min-w-0 flex-1">
                <p className="truncate text-label-sm text-text-strong-950">{lead.name}{lead.company && <span className="font-normal text-text-sub-600"> · {lead.company}</span>}</p>
                {(lead.stageName || lead.pipelineName) && <p className="truncate text-paragraph-xs text-text-soft-400">{[lead.stageName, lead.pipelineName].filter(Boolean).join(" · ")}</p>}
              </div>
              <div className="flex flex-wrap items-center gap-1.5">
                <Button.Root asChild variant="primary" mode="lighter" size="xxsmall"><Link href={`/crm/records/${lead.recordId}`}><Button.Icon as={RiExternalLinkLine} />Open lead</Link></Button.Root>
                <Button.Root variant="neutral" mode="stroke" size="xxsmall" disabled={busy} onClick={onLink}>Change</Button.Root>
                <Button.Root variant="neutral" mode="ghost" size="xxsmall" disabled={busy} onClick={onUnlink} title="Take this meeting off the lead"><Button.Icon as={RiLinkUnlinkM} />Unlink</Button.Root>
              </div>
            </div>
          ) : (
            <div className="flex flex-wrap items-center gap-3 rounded-xl border border-dashed border-stroke-sub-300 p-3">
              <p className="min-w-0 flex-1 text-paragraph-sm text-text-sub-600">Not on a lead yet. Link it to an existing lead, or create one from {theirs[0]?.name || theirs[0]?.email || "an attendee"}.</p>
              <Button.Root variant="primary" mode="filled" size="xsmall" disabled={busy} onClick={onLink}><Button.Icon as={RiLinkM} />Link to lead</Button.Root>
            </div>
          )}
        </Section>

        {lead && !ended && !cancelled && <Section title="Before the meeting"><MeetingBriefView key={lead.recordId} recordId={lead.recordId} startAt={entry.startAt} /></Section>}

        {(unanswered || entry.outcome || entry.answer || cancelled || entry.meetingUrl || entry.calendarUrl || recording?.shareUrl) && (
          <div className="flex flex-wrap items-center gap-3">
            {unanswered ? (
              <div className="flex flex-wrap items-center gap-2">
                <span className="text-paragraph-sm text-text-sub-600">What happened in the meeting?</span>
                <MeetingOutcomeButtons busy={busy} onAnswer={onAnswer} />
              </div>
            ) : (
              <MeetingOutcomeChip outcome={entry.outcome} answer={entry.answer} cancelled={cancelled} byFathom={entry.outcomeSource === "fathom"} />
            )}
            <MeetingLinks meetingUrl={entry.meetingUrl} calendarUrl={entry.calendarUrl} recordingUrl={recording?.shareUrl} join={!ended && !cancelled} className="ml-auto" />
          </div>
        )}

        {entry.answerNotes && !cancelled && (
          <Section title="Notes">
            <p className="whitespace-pre-wrap break-words text-paragraph-sm text-text-sub-600">{entry.answerNotes}</p>
          </Section>
        )}

        {lead && canFollowUp(entry, now) && <FollowUpEmail key={`${entry.id}-${lead.recordId}`} entryId={entry.id} leadName={lead.name} needsMention={!loading && !hasMeetingContent(entry)} />}

        {(theirs.length > 0 || ours.length > 0) && (
          <div className="grid gap-5 sm:grid-cols-2">
            {theirs.length > 0 && <Section title="Theirs"><AttendeeList attendees={theirs} /></Section>}
            {ours.length > 0 && <Section title="Ours"><AttendeeList attendees={ours} /></Section>}
          </div>
        )}

        {recording ? (
          <>
            <Section title="AI notes">
              <div className="flex items-center gap-1.5 text-paragraph-xs text-text-soft-400"><RiSparklingLine className="size-3.5" aria-hidden="true" />Written from the recording&apos;s transcript.</div>
              <MeetingNotesView
                recordingId={recording.id}
                state={{ status: recording.status, notes: recording.notes, error: recording.error }}
                onState={(state) => onNotesState(recording.id, state)}
                onEntry={onEntry}
                onApplied={onApplied}
                poll={pollNotes}
                canApply={Boolean(lead)}
                applyHint="Link this meeting to a lead to apply these."
                currentPipelineName={lead?.pipelineName}
              />
            </Section>
            {(recording.summaryMarkdown || recording.actionItems.length > 0) && (
              <Section title="Fathom">
                {recording.summaryMarkdown && <FathomSummary markdown={recording.summaryMarkdown} />}
                <ActionItemsList items={recording.actionItems} />
              </Section>
            )}
          </>
        ) : ended && !cancelled ? (
          <p className="text-paragraph-xs text-text-soft-400">No recording of this meeting. Calls recorded with Fathom show their notes here.</p>
        ) : null}
      </div>
    </>
  );
}

function AttendeeList({ attendees }: { attendees: MeetingLogAttendee[] }) {
  return (
    <ul className="space-y-1.5">
      {attendees.map((attendee) => (
        <li key={attendee.email} className="min-w-0">
          <p className="truncate text-paragraph-sm text-text-strong-950">{attendee.name || attendee.email}</p>
          {attendee.name && <p className="truncate text-paragraph-xs text-text-soft-400">{attendee.email}</p>}
        </li>
      ))}
    </ul>
  );
}
