"use client";

import { RiCalendarLine, RiExternalLinkLine, RiPlayCircleLine, RiRecordCircleLine, RiVideoOnLine } from "@remixicon/react";
import * as Badge from "@/components/alignui/badge";
import * as Button from "@/components/alignui/button";
import { isMeetingAnswer, meetingAnswerLabel, type MeetingAnswer } from "@/lib/crm/meetingAnswerRules";
import { cn } from "@/utils/cn";
import { SOURCE_LABELS, type MeetingSource } from "./meetingView";

const CALENDAR_LOGO = { google_calendar: "/Integrations - Icon/google.svg", outlook_calendar: "/Integrations - Icon/microsoft.svg" };

/** Where a meeting came from: Google's or Microsoft's mark for a calendar meeting, a calendar for Cal.com, a record mark for a Fathom recording with no calendar event. */
export function MeetingSourceIcon({ provider, className }: { provider: MeetingSource; className?: string }) {
  const label = `From ${SOURCE_LABELS[provider]}`;
  return (
    <span title={label} className={cn("inline-flex size-5 shrink-0 items-center justify-center rounded-md bg-bg-white-0 ring-1 ring-inset ring-stroke-soft-200", className)}>
      {provider === "google_calendar" || provider === "outlook_calendar"
        // eslint-disable-next-line @next/next/no-img-element -- a static brand asset from public/
        ? <img src={CALENDAR_LOGO[provider]} alt={label} className="size-3" />
        : provider === "fathom"
          ? <RiRecordCircleLine className="size-3 text-text-sub-600" aria-label={label} />
          : <RiCalendarLine className="size-3 text-text-sub-600" aria-label={label} />}
    </span>
  );
}

type OutcomeValue = "showed" | "no_show" | null;

const ANSWER_COLOR: Record<MeetingAnswer, "red" | "gray" | "orange" | "green"> = {
  next_step: "green",
  no_show: "red",
  rescheduled: "gray",
  not_interested: "red",
  not_now: "orange",
  undecided: "green",
  will_install: "green",
  app_installed: "green",
};

/** What happened ("App installed", "No-show", …) when a person answered, else Showed up / No-show; Cancelled wins; "by Fathom" when a recording answered the older question. */
export function MeetingOutcomeChip({ outcome, answer = null, cancelled = false, byFathom = false, className }: { outcome: OutcomeValue; answer?: string | null; cancelled?: boolean; byFathom?: boolean; className?: string }) {
  if (cancelled) return <Badge.Root variant="lighter" size="medium" color="gray" className={className}><Badge.Dot />Cancelled</Badge.Root>;
  const label = meetingAnswerLabel(answer);
  if (label && isMeetingAnswer(answer)) return <Badge.Root variant="lighter" size="medium" color={ANSWER_COLOR[answer]} className={className}><Badge.Dot />{label}</Badge.Root>;
  if (!outcome) return null;
  const showed = outcome === "showed";
  return (
    <span className={cn("inline-flex items-center gap-1.5", className)}>
      <Badge.Root variant="lighter" size="medium" color={showed ? "green" : "red"}><Badge.Dot />{showed ? "Showed up" : "No-show"}</Badge.Root>
      {byFathom && <span className="text-paragraph-xs text-text-soft-400" title="A Fathom recording of the call answered this">by Fathom</span>}
    </span>
  );
}

/**
 * The meeting's own links: Join (the video link), Open in Calendar (the
 * event) and Recording (Fathom). `iconOnly` for tight rows; the
 * labels stay in `title` and `aria-label`.
 */
export function MeetingLinks({ meetingUrl, calendarUrl, recordingUrl, join = true, iconOnly = false, className }: {
  meetingUrl?: string | null;
  calendarUrl?: string | null;
  recordingUrl?: string | null;
  /** Show Join (only meaningful before the meeting ends). */
  join?: boolean;
  iconOnly?: boolean;
  className?: string;
}) {
  const links = [
    join && meetingUrl ? { href: meetingUrl, label: "Join", title: "Join the meeting", icon: RiVideoOnLine, primary: true } : null,
    recordingUrl ? { href: recordingUrl, label: "Recording", title: "Open the recording", icon: RiPlayCircleLine, primary: false } : null,
    calendarUrl ? { href: calendarUrl, label: "Calendar", title: "Open in the calendar", icon: RiExternalLinkLine, primary: false } : null,
  ].filter((link): link is NonNullable<typeof link> => link !== null);
  if (!links.length) return null;
  return (
    <span data-row-tools className={cn("flex shrink-0 flex-wrap items-center gap-1.5", className)}>
      {links.map((link) => (
        <Button.Root
          key={link.label}
          asChild
          size="xxsmall"
          variant={link.primary ? "primary" : "neutral"}
          mode={link.primary ? "lighter" : "stroke"}
          className={iconOnly ? "w-7 px-0" : undefined}
        >
          <a href={link.href} target="_blank" rel="noreferrer" title={link.title} aria-label={iconOnly ? link.title : undefined} onClick={(event) => event.stopPropagation()}>
            <Button.Icon as={link.icon} className={iconOnly ? "mx-0" : undefined} />
            {!iconOnly && link.label}
          </a>
        </Button.Root>
      ))}
    </span>
  );
}
