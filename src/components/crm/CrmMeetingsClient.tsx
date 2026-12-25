"use client";
/* eslint-disable react-hooks/set-state-in-effect */

import Link from "next/link";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  RiCalendarCheckLine,
  RiCalendarEventLine,
  RiCheckboxCircleLine,
  RiCheckLine,
  RiCloseLine,
  RiHistoryLine,
  RiLinkM,
  RiLoader4Line,
  RiPlayCircleLine,
  RiQuestionLine,
  RiSearchLine,
  RiSettings3Line,
  RiSparklingLine,
  RiUserSearchLine,
} from "@remixicon/react";
import * as Button from "@/components/alignui/button";
import * as Input from "@/components/alignui/input";
import * as Select from "@/components/alignui/select";
import { Frame, FramePanel } from "@/components/analytics/kit/Frame";
import { useDialogs } from "@/components/DialogProvider";
import { EmptyState } from "@/components/page/EmptyState";
import { PageHeader } from "@/components/page/PageHeader";
import { PageTabs, type PageTab } from "@/components/page/PageTabs";
import { LinkLeadDialog } from "@/components/meetings/LinkLeadDialog";
import { MeetingAnswerDialog, meetingAnswerSummary } from "@/components/meetings/MeetingAnswerDialog";
import { MeetingLinks, MeetingOutcomeChip, MeetingSourceIcon } from "@/components/meetings/MeetingBits";
import { MeetingPanel } from "@/components/meetings/MeetingPanel";
import {
  adjustUnlinked,
  appendEntries,
  attendeeChips,
  attendeeDomains,
  EMPTY_LOG_FILTERS,
  entryTitle,
  eventIdOf,
  recordingIdOf,
  externalAttendees,
  groupEntriesByDay,
  isFiltering,
  logDayLabel,
  needsOutcome,
  notesBadge,
  notesPreview,
  replaceEntry,
  showsEarlierBadge,
  withNotesState,
  type DateRange,
  type MeetingLogCounts,
  type MeetingLogEntry,
  type MeetingLogFilters,
  type MeetingLogLead,
  type MeetingLogTab,
  type NotesState,
} from "@/components/meetings/meetingLog";
import {
  fetchLogEntry,
  fetchLogPage,
  ignoreCalendarEvent,
  ignoreRecording,
  linkLogEntry,
  unlinkLogEntry,
  type LinkBody,
} from "@/components/meetings/meetingLogApi";
import { relativeToday } from "@/components/meetings/meetingView";
import { useMeetingConnections } from "@/components/meetings/useMeetingConnections";
import { cn } from "@/utils/cn";
import { MeetingOutcomeButtons } from "./ActionRowTools";
import type { MeetingAnswerResult } from "@/lib/crm/meetingAnswer";
import { CompactSelect } from "./CrmActionsClient";
import { ErrorState } from "./CrmLayout";
import { RowsSkeleton } from "./CrmSkeletons";
import { errorMessage } from "./crm-utils";
import { useMembers, usePipelines } from "./PipelineControls";

const SETTINGS_HREF = "/settings/meetings";
const SEARCH_DELAY_MS = 300;
/** Select.Item cannot carry an empty value; this stands for "no filter". */
const ALL = "__all";

const timeFormat = new Intl.DateTimeFormat(undefined, { hour: "numeric", minute: "2-digit" });
const timeRange = (startAt: string, endAt: string) => `${timeFormat.format(new Date(startAt))} – ${timeFormat.format(new Date(endAt))}`;

const RANGE_LABELS: Record<DateRange, string> = { all: "All time", "30d": "Last 30 days", "90d": "Last 90 days", custom: "Custom range" };

type Notice = { text: string; href?: string; linkLabel?: string };

function readOpenId(): string | null {
  if (typeof window === "undefined") return null;
  return new URLSearchParams(window.location.search).get("m");
}

function writeOpenId(id: string | null, push: boolean) {
  const url = new URL(window.location.href);
  if (id) url.searchParams.set("m", id); else url.searchParams.delete("m");
  const next = `${url.pathname}${url.search}${url.hash}`;
  if (push) window.history.pushState(window.history.state, "", next);
  else window.history.replaceState(window.history.state, "", next);
}

export function CrmMeetingsClient() {
  const dialogs = useDialogs();
  const connections = useMeetingConnections();
  const { pipelines } = usePipelines();
  const members = useMembers();

  const [tab, setTab] = useState<MeetingLogTab>("upcoming");
  const [filters, setFilters] = useState<MeetingLogFilters>(EMPTY_LOG_FILTERS);
  const [searchText, setSearchText] = useState("");
  const [entries, setEntries] = useState<MeetingLogEntry[] | null>(null);
  const [counts, setCounts] = useState<MeetingLogCounts | null>(null);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [moreError, setMoreError] = useState<string | null>(null);
  const [now, setNow] = useState(() => new Date());
  const [busyId, setBusyId] = useState<string | null>(null);
  const [notice, setNotice] = useState<Notice | null>(null);

  const [openId, setOpenId] = useState<string | null>(null);
  const [panelEntry, setPanelEntry] = useState<MeetingLogEntry | null>(null);
  const [panelLoading, setPanelLoading] = useState(false);
  const [panelError, setPanelError] = useState<string | null>(null);
  const [panelNotice, setPanelNotice] = useState<string | null>(null);
  const [panelReload, setPanelReload] = useState(0);
  const [linkTarget, setLinkTarget] = useState<MeetingLogEntry | null>(null);
  const [answerTarget, setAnswerTarget] = useState<MeetingLogEntry | null>(null);

  const generation = useRef(0);
  const entriesRef = useRef<MeetingLogEntry[] | null>(null);
  useEffect(() => { entriesRef.current = entries; });

  /* ---------- The list ---------- */

  // Search waits for a pause in typing.
  useEffect(() => {
    const timer = setTimeout(() => setFilters((old) => (old.q === searchText ? old : { ...old, q: searchText })), SEARCH_DELAY_MS);
    return () => clearTimeout(timer);
  }, [searchText]);

  const load = useCallback(async () => {
    const mine = ++generation.current;
    setLoading(true);
    setError(null);
    setMoreError(null);
    try {
      const at = new Date();
      const page = await fetchLogPage(tab, filters, at);
      if (mine !== generation.current) return;
      setEntries(page.entries);
      setNextCursor(page.nextCursor);
      if (page.counts) setCounts(page.counts);
      setNow(at);
    } catch (e) {
      if (mine === generation.current) setError(errorMessage(e));
    } finally {
      if (mine === generation.current) setLoading(false);
    }
  }, [tab, filters]);
  useEffect(() => { void load(); }, [load]);

  const loadMore = useCallback(async () => {
    // While the first page reloads, the old cursor belongs to the old filters.
    if (!nextCursor || loadingMore || loading) return;
    const mine = generation.current;
    setLoadingMore(true);
    setMoreError(null);
    try {
      const page = await fetchLogPage(tab, filters, new Date(), nextCursor);
      if (mine !== generation.current) return;
      setEntries((current) => appendEntries(current ?? [], page.entries));
      setNextCursor(page.nextCursor);
      if (page.counts) setCounts(page.counts);
    } catch (e) {
      if (mine === generation.current) setMoreError(errorMessage(e));
    } finally {
      if (mine === generation.current) setLoadingMore(false);
    }
  }, [tab, filters, nextCursor, loadingMore, loading]);

  // Infinite scroll: the next page loads as the end of the list comes into view.
  const sentinel = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    const node = sentinel.current;
    if (!node || !nextCursor || moreError) return;
    const observer = new IntersectionObserver((items) => { if (items.some((item) => item.isIntersecting)) void loadMore(); }, { rootMargin: "400px 0px" });
    observer.observe(node);
    return () => observer.disconnect();
  }, [nextCursor, moreError, loadMore, entries]);

  // "In 25 min" stays true while the page is open.
  useEffect(() => {
    const timer = setInterval(() => setNow(new Date()), 60_000);
    return () => clearInterval(timer);
  }, []);

  /* ---------- One entry changed ---------- */

  const updateEntry = useCallback((entry: MeetingLogEntry) => {
    setEntries((list) => (list ? replaceEntry(list, entry) : list));
    setPanelEntry((current) => (current?.id === entry.id ? entry : current));
  }, []);

  const patchEntry = useCallback((id: string, patch: (entry: MeetingLogEntry) => MeetingLogEntry) => {
    setEntries((list) => list?.map((item) => (item.id === id ? patch(item) : item)) ?? list);
    setPanelEntry((current) => (current?.id === id ? patch(current) : current));
  }, []);

  /* ---------- The panel (?m=<id>) ---------- */

  useEffect(() => {
    setOpenId(readOpenId());
    const onPop = () => setOpenId(readOpenId());
    window.addEventListener("popstate", onPop);
    return () => window.removeEventListener("popstate", onPop);
  }, []);

  const openEntry = (entry: MeetingLogEntry) => {
    setPanelEntry(entry);
    setPanelNotice(null);
    setOpenId(entry.id);
    writeOpenId(entry.id, true);
  };
  const closePanel = () => {
    setOpenId(null);
    setPanelNotice(null);
    writeOpenId(null, false);
  };

  useEffect(() => {
    if (!openId) { setPanelEntry(null); setPanelError(null); return; }
    const controller = new AbortController();
    setPanelError(null);
    setPanelLoading(true);
    setPanelEntry((current) => (current?.id === openId ? current : entriesRef.current?.find((item) => item.id === openId) ?? null));
    fetchLogEntry(openId, controller.signal)
      .then((entry) => { if (!controller.signal.aborted) setPanelEntry(entry); })
      .catch((e: unknown) => { if (!controller.signal.aborted) setPanelError(errorMessage(e)); })
      .finally(() => { if (!controller.signal.aborted) setPanelLoading(false); });
    return () => controller.abort();
  }, [openId, panelReload]);

  const pollPanelNotes = useCallback(async (): Promise<NotesState | null> => {
    if (!openId) return null;
    updateEntry(await fetchLogEntry(openId));
    return null;
  }, [openId, updateEntry]);

  /* ---------- Actions ---------- */

  const say = (text: string, recordId?: string | null) => setNotice({ text, href: recordId ? `/crm/records/${recordId}` : undefined, linkLabel: "Open lead" });

  const link = async (entry: MeetingLogEntry, body: LinkBody, lead: MeetingLogLead | null): Promise<string | null> => {
    const before = entry.lead;
    if (lead) patchEntry(entry.id, (item) => ({ ...item, lead }));
    try {
      const next = await linkLogEntry(entry.id, body);
      updateEntry(next);
      if (!before) setCounts((current) => adjustUnlinked(current, -1));
      const name = next.lead?.name ?? lead?.name ?? "the lead";
      say(`${entryTitle(next)} is on ${name}'s record now.`, next.lead?.recordId);
      if (openId === entry.id) setPanelNotice(`Linked to ${name}.`);
      return null;
    } catch (e) {
      patchEntry(entry.id, (item) => ({ ...item, lead: before }));
      return errorMessage(e);
    }
  };

  const unlink = async (entry: MeetingLogEntry) => {
    const before = entry.lead;
    if (!before) return;
    const confirmed = await dialogs.confirm({
      title: `Take this meeting off ${before.name}?`,
      description: "It moves to Not linked, and its recording leaves the lead's history. Stages and tasks already changed stay as they are.",
      confirmLabel: "Unlink",
      variant: "error",
    });
    if (!confirmed) return;
    setBusyId(entry.id);
    patchEntry(entry.id, (item) => ({ ...item, lead: null }));
    try {
      updateEntry(await unlinkLogEntry(entry.id));
      setCounts((current) => adjustUnlinked(current, 1));
      setPanelNotice("Unlinked. Link it to the right lead, or leave it.");
    } catch (e) {
      patchEntry(entry.id, (item) => ({ ...item, lead: before }));
      setPanelError(errorMessage(e));
    } finally {
      setBusyId(null);
    }
  };

  /** The answer dialog saved: show the outcome on the row and in the panel, then read the entry again for what the server settled. */
  const answered = (entry: MeetingLogEntry, result: MeetingAnswerResult) => {
    const noShow = result.answer === "no_show";
    patchEntry(entry.id, (item) => ({
      ...item,
      answer: result.answer,
      outcome: result.answer === "rescheduled" ? item.outcome : noShow ? "no_show" : "showed",
      outcomeSource: "person",
      status: result.answer === "rescheduled" ? "cancelled" : item.status,
    }));
    setCounts((current) => (current ? { ...current, needsAnswer: Math.max(0, current.needsAnswer - 1) } : current));
    const summary = meetingAnswerSummary(result);
    say(`${entry.lead?.name ?? "Meeting"}: ${summary}.`, entry.lead?.recordId);
    if (openId === entry.id) setPanelNotice(`${summary}.`);
    fetchLogEntry(entry.id).then(updateEntry).catch(() => undefined);
  };

  const ignore = async (entry: MeetingLogEntry) => {
    const eventId = eventIdOf(entry.id);
    const recordingId = recordingIdOf(entry.id);
    if (!eventId && !recordingId) return;
    setBusyId(entry.id);
    try {
      if (eventId) await ignoreCalendarEvent(eventId);
      else if (recordingId) await ignoreRecording(recordingId);
      setEntries((list) => list?.filter((item) => item.id !== entry.id) ?? list);
      setCounts((current) => adjustUnlinked(current, -1));
      setNotice({ text: "Ignored. It won't be asked about again." });
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusyId(null);
    }
  };

  /* ---------- Filters ---------- */

  const setFilter = <K extends keyof MeetingLogFilters>(key: K, value: MeetingLogFilters[K]) => setFilters((old) => ({ ...old, [key]: value }));
  const clearFilters = () => { setSearchText(""); setFilters(EMPTY_LOG_FILTERS); };
  const filtering = isFiltering(filters) || Boolean(searchText.trim());

  const tabList: PageTab<MeetingLogTab>[] = [
    { value: "upcoming", label: "Upcoming", icon: RiCalendarEventLine, count: counts?.upcoming },
    { value: "needs_answer", label: "Needs an answer", icon: RiQuestionLine, count: counts?.needsAnswer },
    { value: "past", label: "Past", icon: RiHistoryLine, count: counts?.past },
    { value: "unlinked", label: "Not linked", icon: RiUserSearchLine, count: counts?.unlinked },
  ];

  const changeTab = (next: MeetingLogTab) => {
    if (next === tab) return;
    setEntries(null);
    setNextCursor(null);
    setTab(next);
  };

  const days = useMemo(() => groupEntriesByDay(entries ?? []), [entries]);

  return (
    <div className="space-y-5">
      <PageHeader
        title="Meetings"
        description="Every meeting with someone outside the team: Cal.com bookings, your team's Google and Outlook calendars, and Fathom recordings."
        actions={<Button.Root variant="neutral" mode="stroke" size="xsmall" asChild><Link href={SETTINGS_HREF}><Button.Icon as={RiSettings3Line} />Meetings & calls</Link></Button.Root>}
      />

      <PageTabs tabs={tabList} value={tab} onChange={changeTab} label="Meetings" />

      {notice && (
        <div role="status" className="flex flex-wrap items-center gap-2 rounded-xl bg-success-lighter px-4 py-2.5 text-paragraph-sm text-success-dark ring-1 ring-inset ring-success-light">
          <RiCheckLine className="size-4 shrink-0" aria-hidden="true" />
          <span className="min-w-0 flex-1">{notice.text}</span>
          {notice.href && <Link href={notice.href} className="text-label-sm underline underline-offset-2">{notice.linkLabel ?? "Open"}</Link>}
          <button type="button" onClick={() => setNotice(null)} className="text-label-xs opacity-70 hover:opacity-100">Dismiss</button>
        </div>
      )}

      <Frame>
        <header className="flex flex-wrap items-center gap-2 px-4 pb-3 pt-3">
          <Input.Root size="small" className="w-full sm:w-64">
            <Input.Wrapper>
              <Input.Icon as={RiSearchLine} />
              <Input.Input type="search" aria-label="Search meetings" placeholder="Search title, people or company…" value={searchText} onChange={(e) => setSearchText(e.target.value)} />
            </Input.Wrapper>
          </Input.Root>
          {pipelines.length > 1 && (
            <CompactSelect label="Pipeline" placeholder="All pipelines" value={filters.pipelineId || ALL} onChange={(value) => setFilter("pipelineId", value === ALL ? "" : value)}>
              <Select.Item value={ALL}>All pipelines</Select.Item>
              {pipelines.map((pipeline) => <Select.Item key={pipeline.id} value={pipeline.id}>{pipeline.name}</Select.Item>)}
            </CompactSelect>
          )}
          {members.length > 1 && (
            <CompactSelect label="Team member" placeholder="Anyone" value={filters.userId || ALL} onChange={(value) => setFilter("userId", value === ALL ? "" : value)}>
              <Select.Item value={ALL}>Anyone</Select.Item>
              {members.map((member) => <Select.Item key={member.userId} value={member.userId}>{member.name || member.email}</Select.Item>)}
            </CompactSelect>
          )}
          <CompactSelect label="Dates" placeholder="All time" value={filters.range} onChange={(value) => setFilter("range", value === "30d" || value === "90d" || value === "custom" ? value : "all")}>
            {(Object.keys(RANGE_LABELS) as DateRange[]).map((key) => <Select.Item key={key} value={key}>{RANGE_LABELS[key]}</Select.Item>)}
          </CompactSelect>
          {filters.range === "custom" && (
            <span className="flex items-center gap-1.5 text-paragraph-xs text-text-sub-600">
              <input type="date" aria-label="From" value={filters.customFrom} max={filters.customTo || undefined} onChange={(e) => setFilter("customFrom", e.target.value)} className="h-8 rounded-lg bg-bg-white-0 px-2 text-paragraph-xs text-text-strong-950 ring-1 ring-inset ring-stroke-soft-200" />
              to
              <input type="date" aria-label="To" value={filters.customTo} min={filters.customFrom || undefined} onChange={(e) => setFilter("customTo", e.target.value)} className="h-8 rounded-lg bg-bg-white-0 px-2 text-paragraph-xs text-text-strong-950 ring-1 ring-inset ring-stroke-soft-200" />
            </span>
          )}
          <Button.Root variant={filters.hasRecording ? "primary" : "neutral"} mode={filters.hasRecording ? "lighter" : "stroke"} size="xsmall" aria-pressed={filters.hasRecording} onClick={() => setFilter("hasRecording", !filters.hasRecording)}>
            {filters.hasRecording ? <Button.Icon as={RiCheckLine} /> : <Button.Icon as={RiPlayCircleLine} />}Has recording
          </Button.Root>
          {filtering && <Button.Root variant="neutral" mode="ghost" size="xsmall" onClick={clearFilters}><Button.Icon as={RiCloseLine} />Clear</Button.Root>}
        </header>
        <FramePanel className={cn("p-0 sm:p-0 transition-opacity", loading && entries && "opacity-60")} aria-busy={loading || undefined}>
          {error && !entries ? (
            <div className="p-4"><ErrorState message={error} onRetry={() => void load()} /></div>
          ) : !entries ? (
            <RowsSkeleton rows={6} />
          ) : (
            <>
              {error && <div className="p-4 pb-0"><ErrorState message={error} onRetry={() => void load()} /></div>}
              {tab === "unlinked" && entries.length > 0 && (
                <p className="border-b border-stroke-soft-200 px-4 py-2 text-paragraph-xs text-text-sub-600">Meetings with people who aren&apos;t in AgentSDR, or that weren&apos;t matched to a lead. Link each to a lead, or create one from an attendee.</p>
              )}
              {!entries.length ? (
                <EmptyPanel tab={tab} filtering={filtering} onClearFilters={clearFilters} calendarConnected={connections.calendarConnected} fathomConnected={connections.fathomConnected} connectionsLoaded={connections.loaded} />
              ) : (
                <div className="divide-y divide-stroke-soft-200">
                  {days.map((day) => (
                    <section key={day.key} aria-label={logDayLabel(day.key, now)}>
                      <h3 className="bg-bg-weak-50 px-4 py-1.5 text-label-xs text-text-sub-600">{logDayLabel(day.key, now)}</h3>
                      <ul className="divide-y divide-stroke-soft-200">
                        {day.entries.map((entry) => (
                          <MeetingRow
                            key={entry.id}
                            entry={entry}
                            tab={tab}
                            now={now}
                            busy={busyId === entry.id}
                            onOpen={() => openEntry(entry)}
                            onLink={() => setLinkTarget(entry)}
                            onAnswer={() => setAnswerTarget(entry)}
                            onIgnore={() => void ignore(entry)}
                          />
                        ))}
                      </ul>
                    </section>
                  ))}
                </div>
              )}
              {nextCursor && (
                <div ref={sentinel} className="flex items-center justify-center gap-2 border-t border-stroke-soft-200 px-4 py-3 text-paragraph-xs text-text-sub-600">
                  {moreError ? (
                    <>
                      <span className="text-error-base">{moreError}</span>
                      <Button.Root variant="neutral" mode="stroke" size="xxsmall" onClick={() => void loadMore()}>Try again</Button.Root>
                    </>
                  ) : loadingMore ? (
                    <><RiLoader4Line className="size-4 animate-spin" aria-hidden="true" />Loading more…</>
                  ) : (
                    <Button.Root variant="neutral" mode="ghost" size="xxsmall" onClick={() => void loadMore()}>Load more</Button.Root>
                  )}
                </div>
              )}
            </>
          )}
        </FramePanel>
      </Frame>

      <MeetingPanel
        open={openId !== null}
        entry={panelEntry}
        loading={panelLoading}
        error={panelError}
        now={now}
        busy={panelEntry ? busyId === panelEntry.id : false}
        notice={panelNotice}
        onClose={closePanel}
        onRetry={() => setPanelReload((n) => n + 1)}
        onAnswer={() => { if (panelEntry) setAnswerTarget(panelEntry); }}
        onLink={() => { if (panelEntry) setLinkTarget(panelEntry); }}
        onUnlink={() => { if (panelEntry) void unlink(panelEntry); }}
        onNotesState={(recordingId, state) => { if (panelEntry) patchEntry(panelEntry.id, (item) => withNotesState(item, recordingId, state)); }}
        onEntry={updateEntry}
        onApplied={(message) => setPanelNotice(message)}
        pollNotes={pollPanelNotes}
      />

      {answerTarget?.lead && answerTarget.meetingId && (
        <MeetingAnswerDialog
          recordId={answerTarget.lead.recordId}
          meetingId={answerTarget.meetingId}
          leadName={answerTarget.lead.name}
          open
          onClose={() => setAnswerTarget(null)}
          onAnswered={(result) => answered(answerTarget, result)}
        />
      )}

      <LinkLeadDialog
        entry={linkTarget}
        open={linkTarget !== null}
        onOpenChange={(next) => { if (!next) setLinkTarget(null); }}
        onLink={(body, lead) => (linkTarget ? link(linkTarget, body, lead) : Promise.resolve("Nothing to link."))}
      />
    </div>
  );
}

function ConnectAction() {
  return <Button.Root variant="neutral" mode="stroke" size="xsmall" asChild><Link href={SETTINGS_HREF}><Button.Icon as={RiSettings3Line} />Open Meetings & calls</Link></Button.Root>;
}

function EmptyPanel({ tab, filtering, onClearFilters, calendarConnected, fathomConnected, connectionsLoaded }: {
  tab: MeetingLogTab;
  filtering: boolean;
  onClearFilters: () => void;
  calendarConnected: boolean;
  fathomConnected: boolean;
  connectionsLoaded: boolean;
}) {
  if (filtering) {
    return <EmptyState compact icon={RiSearchLine} title="No meetings match" description="Try another search, or clear the filters." action={<Button.Root variant="neutral" mode="stroke" size="xsmall" onClick={onClearFilters}>Clear filters</Button.Root>} />;
  }
  const noCalendar = connectionsLoaded && !calendarConnected;
  if (tab === "upcoming") {
    return <EmptyState compact icon={RiCalendarEventLine} title="Nothing booked ahead" description={noCalendar ? "Connect your calendar in Settings → Meetings & calls, so meetings you book yourself show up here too." : "New bookings and calendar meetings with people outside the team show up here."} action={noCalendar ? <ConnectAction /> : undefined} />;
  }
  if (tab === "needs_answer") {
    return <EmptyState compact icon={RiCheckboxCircleLine} title="All caught up" description="Every meeting that has ended has an answer." />;
  }
  if (tab === "past") {
    return noCalendar && connectionsLoaded && !fathomConnected
      ? <EmptyState icon={RiCalendarCheckLine} title="No meetings yet" description="Meetings appear here when a lead books through your Cal.com link, or when you connect your calendar or Fathom in Settings → Meetings & calls." action={<ConnectAction />} />
      : <EmptyState compact icon={RiHistoryLine} title="No past meetings" description="Meetings that have ended show up here, newest first." />;
  }
  return (
    <EmptyState
      compact
      icon={RiUserSearchLine}
      title="Every meeting is on a lead"
      description={noCalendar
        ? "Meetings with people not in AgentSDR land here once your calendar or Fathom is connected — link them to a lead or create one."
        : "Meetings with people not in AgentSDR land here — link them to a lead or create one."}
      action={noCalendar ? <ConnectAction /> : undefined}
    />
  );
}

function MeetingRow({ entry, tab, now, busy, onOpen, onLink, onAnswer, onIgnore }: {
  entry: MeetingLogEntry;
  tab: MeetingLogTab;
  now: Date;
  busy: boolean;
  onOpen: () => void;
  onLink: () => void;
  onAnswer: () => void;
  onIgnore: () => void;
}) {
  const cancelled = entry.status === "cancelled";
  const ended = new Date(entry.endAt).getTime() <= now.getTime();
  const relative = !ended ? relativeToday(entry.startAt, entry.endAt, now) : null;
  const live = relative === "Now" || relative?.startsWith("Started");
  const lead = entry.lead;
  const chips = attendeeChips(entry.attendees);
  const outsideCount = externalAttendees(entry).length;
  const notes = notesBadge(entry.recording);
  const preview = notesPreview(entry.recording);
  const domains = lead ? [] : attendeeDomains(entry.attendees);
  const unanswered = tab === "needs_answer" ? !entry.outcome && !cancelled : needsOutcome(entry, now);
  const context = lead ? [lead.stageName, lead.pipelineName].filter(Boolean).join(" · ") : "";
  const title = entryTitle(entry);
  const stop = (event: React.SyntheticEvent) => event.stopPropagation();

  return (
    <li
      className={cn("group flex cursor-pointer flex-col gap-2 px-4 py-3 transition hover:bg-bg-weak-50 sm:flex-row sm:items-center sm:gap-4", busy && "pointer-events-none opacity-60")}
      aria-busy={busy || undefined}
      onClick={onOpen}
    >
      <div className="flex shrink-0 items-baseline gap-2 sm:w-36 sm:flex-col sm:gap-0.5">
        <span className="text-label-sm tabular-nums text-text-strong-950">{timeRange(entry.startAt, entry.endAt)}</span>
        {relative && <span className={cn("text-paragraph-xs", live ? "text-success-base" : "text-text-sub-600")}>{relative}</span>}
      </div>

      <div className="min-w-0 flex-1">
        <div className="flex min-w-0 items-center gap-2">
          <MeetingSourceIcon provider={entry.source} />
          <button type="button" onClick={(event) => { event.stopPropagation(); onOpen(); }} className={cn("truncate text-left text-label-sm text-text-strong-950 hover:text-primary-base focus-visible:underline focus-visible:outline-none", cancelled && "text-text-sub-600 line-through")} title={title}>{title}</button>
          {showsEarlierBadge(entry, tab) && <span className="shrink-0 rounded-md bg-bg-weak-50 px-1.5 py-0.5 text-label-xs text-text-sub-600 ring-1 ring-inset ring-stroke-soft-200" title="From before the calendar or Fathom was connected: linking it puts it on the lead for reference and moves no stage">Earlier</span>}
        </div>
        <div className="mt-0.5 flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-1 text-paragraph-xs text-text-sub-600">
          {lead ? (
            <>
              <Link href={`/crm/records/${lead.recordId}`} onClick={stop} className="truncate text-text-strong-950 hover:text-primary-base">{lead.name}</Link>
              {lead.company && <><span aria-hidden="true">·</span><span className="truncate">{lead.company}</span></>}
              {context && <><span aria-hidden="true" className="text-text-disabled-300">|</span><span className="truncate text-text-soft-400">{context}</span></>}
            </>
          ) : (
            <Button.Root variant="primary" mode="lighter" size="xxsmall" className="h-6" disabled={busy} onClick={(event) => { event.stopPropagation(); onLink(); }}>
              <Button.Icon as={RiLinkM} />Link to lead
            </Button.Root>
          )}
          {chips.shown.length > 0 && (!lead || outsideCount > 1) && (
            <span className="flex min-w-0 flex-wrap items-center gap-1">
              {chips.shown.map((attendee) => (
                <span key={attendee.email} title={attendee.email} className="max-w-[12rem] truncate rounded-md bg-bg-weak-50 px-1.5 py-0.5 text-label-xs text-text-sub-600 ring-1 ring-inset ring-stroke-soft-200">{attendee.name || attendee.email}</span>
              ))}
              {chips.more > 0 && <span className="text-label-xs text-text-soft-400">+{chips.more}</span>}
            </span>
          )}
          {!lead && entry.id.startsWith("rec:") && outsideCount === 0 && (
            <span className="text-text-soft-400">Only our side on the invite — they may have joined by link</span>
          )}
          {!lead && domains.length > 0 && (
            <span className="truncate text-text-soft-400" title={domains.join(", ")}>{domains[0]}{domains.length > 1 && ` +${domains.length - 1}`}</span>
          )}
        </div>
        {preview && (
          <p className="mt-1 flex min-w-0 items-center gap-1.5 text-paragraph-xs text-text-sub-600" title={preview}>
            <RiSparklingLine className="size-3.5 shrink-0 text-primary-base" aria-hidden="true" />
            <span className="truncate">{preview}</span>
          </p>
        )}
      </div>

      <div className="flex shrink-0 flex-wrap items-center gap-2 sm:justify-end" onClick={stop}>
        {entry.recording && (
          <span className="inline-flex items-center gap-1 rounded-md bg-bg-weak-50 px-1.5 py-0.5 text-label-xs text-text-sub-600 ring-1 ring-inset ring-stroke-soft-200" title="Recorded with Fathom">
            <RiPlayCircleLine className="size-3.5" aria-hidden="true" />Recording
          </span>
        )}
        {notes === "ready" && (
          <span className="inline-flex items-center gap-1 rounded-md bg-primary-alpha-10 px-1.5 py-0.5 text-label-xs text-primary-base" title="AI notes are ready">
            <RiSparklingLine className="size-3.5" aria-hidden="true" />Notes ready
          </span>
        )}
        {notes === "pending" && (
          <span className="inline-flex items-center gap-1 rounded-md bg-bg-weak-50 px-1.5 py-0.5 text-label-xs text-text-sub-600 ring-1 ring-inset ring-stroke-soft-200">
            <RiLoader4Line className="size-3.5 animate-spin" aria-hidden="true" />Writing notes…
          </span>
        )}
        {unanswered && lead && entry.meetingId ? (
          <>
            <span className="text-paragraph-xs text-text-sub-600">What happened?</span>
            <MeetingOutcomeButtons busy={busy} onAnswer={onAnswer} />
          </>
        ) : (
          (entry.outcome || entry.answer || cancelled) && <MeetingOutcomeChip outcome={entry.outcome} answer={entry.answer} cancelled={cancelled} byFathom={entry.outcomeSource === "fathom"} />
        )}
        {tab === "unlinked" && (eventIdOf(entry.id) || recordingIdOf(entry.id)) && (
          <Button.Root variant="neutral" mode="ghost" size="xxsmall" disabled={busy} onClick={onIgnore} title="Don't ask about this meeting again">Ignore</Button.Root>
        )}
        <MeetingLinks meetingUrl={entry.meetingUrl} calendarUrl={entry.calendarUrl} recordingUrl={entry.recording?.shareUrl} join={!ended && !cancelled} iconOnly={ended || cancelled} />
      </div>
    </li>
  );
}
