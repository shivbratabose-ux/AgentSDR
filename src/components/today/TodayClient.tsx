"use client";

import Link from "next/link";
import { useCallback, useEffect, useRef, useState } from "react";
import {
  RiAlarmWarningLine, RiArrowRightSLine, RiCalendarEventLine, RiCheckDoubleLine, RiCheckLine, RiDraftLine, RiListCheck2, RiRefreshLine,
  RiReplyLine, RiShieldCheckLine, RiTimeLine, RiUserAddLine, RiVideoOnLine,
} from "@remixicon/react";
import * as Badge from "@/components/alignui/badge";
import * as Button from "@/components/alignui/button";
import * as SegmentedControl from "@/components/alignui/segmented-control";
import * as Tooltip from "@/components/alignui/tooltip";
import { Frame, FrameFooterLink, FrameHeader, FramePanel } from "@/components/analytics/kit/Frame";
import { KpiCell, KpiStrip } from "@/components/analytics/kit/KpiStrip";
import { ErrorState } from "@/components/crm/CrmLayout";
import { useRecordChanged } from "@/components/crm/recordEvents";
import { ReachIcons } from "@/components/leads/LeadCells";
import { EmptyState } from "@/components/page/EmptyState";
import { PageHeader } from "@/components/page/PageHeader";
import { ScoreBadge } from "@/components/scoring/ScoreBadge";
import { localDayStart } from "@/lib/crm/taskView";
import { agoLabel } from "@/lib/notifications/rules";
import { ITEMS_PER_BUCKET, waitedFor, type AccountHealth, type ScheduleEntry, type TodayBucket, type TodayItem, type TodayLevel, type TodayResponse, type TodayScope } from "@/lib/today/rules";
import { cn } from "@/utils/cn";
import { TodaySkeleton } from "./TodaySkeleton";

/**
 * The home page: what needs this person today, most important first, with the
 * day's plan, the approvals waiting and what the automation did beside it.
 * Every row opens the page where the work is done; nothing is sent from here.
 * The one thing done here is marking a new lead as contacted.
 */

const REFRESH_MS = 5 * 60_000;
/** Coming back to the tab reloads it, unless it was loaded this recently. */
const FRESH_MS = 60_000;
const SHOWN_AT_FIRST = 8;
const NEW_LEADS_AT_FIRST = 5;

const LEVELS: Record<TodayLevel, { label: string; color: "red" | "orange" | "gray" }> = {
  high: { label: "High", color: "red" },
  normal: { label: "Normal", color: "orange" },
  low: { label: "Low", color: "gray" },
};

const BUCKETS: readonly { key: TodayBucket; label: string; hint: string; icon: typeof RiReplyLine }[] = [
  { key: "reply", label: "To answer", hint: "People who wrote and have had no answer. One the AI has already written a draft for is also under Drafts.", icon: RiReplyLine },
  { key: "draft", label: "Drafts to review", hint: "Replies and follow-ups written and waiting for you to send, edit or discard.", icon: RiDraftLine },
  { key: "approval", label: "To approve", hint: "Messages colleagues or AI assistants want to send, waiting for a reviewer.", icon: RiShieldCheckLine },
  { key: "due", label: "Tasks and follow-ups", hint: "Tasks and follow-ups whose time has come.", icon: RiTimeLine },
];

const count = (n: number, one: string, many: string) => `${n.toLocaleString()} ${n === 1 ? one : many}`;
const who = (item: { name: string; company: string | null }) => (item.company ? `${item.name} · ${item.company}` : item.name);

function useToday(scope: TodayScope) {
  const [data, setData] = useState<TodayResponse | null>(null);
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(true);
  const latest = useRef(0);
  const loadedAt = useRef(0);
  const load = useCallback(async () => {
    const run = ++latest.current;
    setLoading(true);
    const now = new Date();
    const params = new URLSearchParams({ scope, dayStart: localDayStart(now).toISOString(), dayEnd: localDayStart(now, 1).toISOString() });
    try {
      const response = await fetch(`/api/today?${params}`, { cache: "no-store" });
      const body = await response.json().catch(() => null);
      if (run !== latest.current) return;
      if (!response.ok || !body) throw new Error(typeof body?.error === "string" ? body.error : "Could not load today's work");
      setData(body as TodayResponse);
      loadedAt.current = Date.now();
      setError("");
    } catch (cause) {
      if (run === latest.current) setError(cause instanceof Error ? cause.message : "Could not load today's work");
    } finally {
      if (run === latest.current) setLoading(false);
    }
  }, [scope]);
  useEffect(() => {
    const first = window.setTimeout(load, 0);
    const refresh = () => { if (document.visibilityState === "visible") void load(); };
    const timer = window.setInterval(refresh, REFRESH_MS);
    // A tab left open overnight must not show yesterday's list.
    const back = () => { if (Date.now() - loadedAt.current > FRESH_MS) refresh(); };
    document.addEventListener("visibilitychange", back);
    return () => { window.clearTimeout(first); window.clearInterval(timer); document.removeEventListener("visibilitychange", back); };
  }, [load]);
  // A lead handled in the pop-up over this page leaves the list.
  const changed = useRef<number | undefined>(undefined);
  useRecordChanged(() => {
    window.clearTimeout(changed.current);
    changed.current = window.setTimeout(load, 800);
  });
  useEffect(() => () => window.clearTimeout(changed.current), []);
  return { data, error, loading, load };
}

export function TodayClient() {
  const [scope, setScope] = useState<TodayScope>("mine");
  const [bucket, setBucket] = useState<TodayBucket | null>(null);
  const { data, error, loading, load } = useToday(scope);
  const now = new Date();
  // Only a reviewer has anything to approve; everyone else follows their own requests in the Approvals card.
  const buckets = BUCKETS.filter((one) => one.key !== "approval" || data?.approvals.canReview);

  return (
    <>
      <PageHeader
        title="Today"
        description={data ? `${now.toLocaleDateString("en-GB", { weekday: "long", day: "numeric", month: "long" })} · ${data.counts.total ? `${count(data.counts.total, "lead needs", "leads need")} ${scope === "mine" ? "you" : "someone"}` : "nothing is waiting"}` : "What needs you, most important first."}
        actions={<>
          <SegmentedControl.Root value={scope} onValueChange={(value) => { setScope(value as TodayScope); setBucket(null); }}>
            <SegmentedControl.List className="w-52" aria-label="Whose work">
              <SegmentedControl.Trigger value="mine">Mine</SegmentedControl.Trigger>
              <SegmentedControl.Trigger value="all">Everyone</SegmentedControl.Trigger>
            </SegmentedControl.List>
          </SegmentedControl.Root>
          <Button.Root variant="neutral" mode="stroke" size="small" onClick={() => void load()} disabled={loading}>
            <Button.Icon as={RiRefreshLine} className={cn(loading && data && "animate-spin")} />Refresh
          </Button.Root>
        </>}
      />
      {error && <div className="mt-6"><ErrorState message={error} onRetry={() => void load()} /></div>}
      {!data ? !error && <TodaySkeleton /> : (
        <div className={cn("transition-opacity", loading && "opacity-70")}>
          <AccountsAlert accounts={data.accounts} />
          <KpiStrip className="mt-6" columns={buckets.length + 1}>
            <KpiCell icon={RiListCheck2} label="All" value={data.counts.total.toLocaleString()} context="Leads that need a person" hint="Each lead is counted once here, even when it needs more than one thing. The other numbers can overlap, and some work is only in this one: a meeting to answer for, a reply the AI wants you to sort." selected={bucket === null} onSelect={() => setBucket(null)} />
            {buckets.map(({ key, label, hint, icon }) => (
              <KpiCell key={key} icon={icon} label={label} hint={hint} value={data.counts[key].toLocaleString()} selected={bucket === key} onSelect={() => setBucket(bucket === key ? null : key)} />
            ))}
          </KpiStrip>
          <div className="mt-5 grid grid-cols-1 items-start gap-5 lg:grid-cols-12">
            <div className="flex min-w-0 flex-col gap-5 lg:col-span-8">
              <DoFirst key={`${scope}:${bucket}`} data={data} bucket={bucket} scope={scope} now={now} />
              <NewLeads leads={data.newLeads} now={now} reload={load} />
            </div>
            <div className="flex flex-col gap-5 lg:col-span-4">
              <Schedule entries={data.schedule} now={now} />
              <Approvals approvals={data.approvals} now={now} />
              <Activity activity={data.activity} now={now} />
            </div>
          </div>
        </div>
      )}
    </>
  );
}

function AccountsAlert({ accounts }: { accounts: AccountHealth }) {
  const broken = [
    { n: accounts.mailboxes, text: count(accounts.mailboxes, "mailbox cannot send", "mailboxes cannot send"), href: "/settings/email-accounts" },
    { n: accounts.linkedin, text: count(accounts.linkedin, "LinkedIn account is disconnected", "LinkedIn accounts are disconnected"), href: "/settings/linkedin-accounts" },
    { n: accounts.whatsapp, text: count(accounts.whatsapp, "WhatsApp number is disconnected", "WhatsApp numbers are disconnected"), href: "/settings/whatsapp-accounts" },
  ].filter((one) => one.n > 0);
  if (!broken.length) return null;
  return (
    <div role="status" className="mt-6 flex flex-wrap items-center gap-x-4 gap-y-1 rounded-xl bg-warning-lighter px-4 py-3 text-paragraph-sm text-text-strong-950">
      <RiAlarmWarningLine className="size-4 shrink-0 text-warning-base" aria-hidden="true" />
      {broken.map((one) => <Link key={one.href} href={one.href} className="rounded underline underline-offset-2 outline-none focus-visible:ring-2 focus-visible:ring-primary-base">{one.text}</Link>)}
    </div>
  );
}

function DoFirst({ data, bucket, scope, now }: { data: TodayResponse; bucket: TodayBucket | null; scope: TodayScope; now: Date }) {
  const [open, setOpen] = useState(false);
  const total = bucket ? data.counts[bucket] : data.counts.total;
  const loaded = (bucket ? data.items.filter((item) => item.buckets.includes(bucket)) : data.items).slice(0, ITEMS_PER_BUCKET);
  const shown = open ? loaded : loaded.slice(0, SHOWN_AT_FIRST);
  const title = bucket ? BUCKETS.find((one) => one.key === bucket)!.label : "Do first";
  const [href, page] = bucket === "approval" ? ["/crm/approvals", "Approvals"] : ["/crm/actions", "Action required"];
  return (
    <Frame>
      <FrameHeader title={title} description={total > shown.length ? `The ${shown.length} most important of ${total.toLocaleString()}` : "Most important first: who is interested, how strong the lead is and how long it has waited."} />
      <FramePanel className="overflow-hidden p-0 sm:p-0">
        {shown.length ? (
          <ul className="divide-y divide-stroke-soft-200">{shown.map((item) => <ItemRow key={item.leadKey} item={item} now={now} />)}</ul>
        ) : (
          <EmptyState icon={RiCheckDoubleLine} title="Nothing waiting here" description={scope === "mine" ? "Nothing here is on your desk right now. Choose Everyone to see the whole team's work." : "Nobody on the team has anything waiting here."} />
        )}
      </FramePanel>
      {loaded.length > shown.length
        ? <ShowMore count={loaded.length - shown.length} onClick={() => setOpen(true)} />
        : <FrameFooterLink href={href}>Open {page}</FrameFooterLink>}
    </Frame>
  );
}

function ShowMore({ count: more, onClick }: { count: number; onClick: () => void }) {
  return <button type="button" onClick={onClick} className="mt-1 flex h-9 items-center justify-center rounded-lg text-label-xs text-text-sub-600 outline-none transition hover:bg-bg-white-0 hover:text-text-strong-950 focus-visible:ring-2 focus-visible:ring-primary-base">Show {more} more</button>;
}

function NewLeads({ leads: { total, items, contacted }, now, reload }: { leads: TodayResponse["newLeads"]; now: Date; reload: () => Promise<void> }) {
  const [open, setOpen] = useState(false);
  const [showContacted, setShowContacted] = useState(false);
  const [saving, setSaving] = useState<string | null>(null);
  const [error, setError] = useState("");
  const mark = async (id: string, on: boolean) => {
    setSaving(id);
    setError("");
    try {
      const response = await fetch(`/api/leads/people/${id}/contacted`, { method: on ? "PUT" : "DELETE" });
      if (!response.ok) throw new Error();
      // Opens the list below, so a wrong click can be undone where it happened.
      if (on) setShowContacted(true);
      await reload();
    } catch {
      setError(on ? "Could not mark this person as contacted. Try again." : "Could not undo this. Try again.");
    } finally {
      setSaving(null);
    }
  };
  const shown = open ? items : items.slice(0, NEW_LEADS_AT_FIRST);
  return (
    <Frame>
      <FrameHeader
        title="New leads to contact"
        description={total > shown.length ? `The ${shown.length} best of ${total.toLocaleString()} people nobody has contacted, for the whole team.` : "People nobody has contacted, best lead score first, for the whole team."}
      />
      {error && <p role="alert" className="px-4 pb-2 text-paragraph-xs text-error-base">{error}</p>}
      <FramePanel className="overflow-hidden p-0 sm:p-0">
        {shown.length ? (
          <Tooltip.Provider delayDuration={250}>
            <ul className="divide-y divide-stroke-soft-200">
              {shown.map((lead) => (
                <li key={lead.id} className="flex items-center gap-3 px-4 py-3">
                  <span className="flex w-14 shrink-0 justify-center">
                    {lead.score ? <ScoreBadge tier={lead.score.tier} score={lead.score.score} size="small" /> : <span className="text-paragraph-xs text-text-soft-400">No score</span>}
                  </span>
                  <span className="min-w-0 flex-1">
                    <span className="block truncate text-label-sm text-text-strong-950">{lead.name}</span>
                    <span className="block truncate text-paragraph-xs text-text-sub-600">{[lead.title, lead.company].filter(Boolean).join(" · ") || "No job title or company"}</span>
                    {lead.why.length > 0 && <span className="mt-0.5 block text-paragraph-xs text-text-soft-400">{lead.why.join(" · ")}</span>}
                  </span>
                  <span className="flex shrink-0 flex-col items-end gap-1 xl:flex-row xl:items-center xl:gap-3">
                    <ReachIcons person={lead} />
                    <Button.Root variant="neutral" mode="stroke" size="xxsmall" disabled={saving !== null} onClick={() => void mark(lead.id, true)} aria-label={`Mark ${lead.name} as contacted`} title="You called or wrote to them yourself">
                      <Button.Icon as={RiCheckLine} />Contacted
                    </Button.Root>
                  </span>
                </li>
              ))}
            </ul>
          </Tooltip.Provider>
        ) : <EmptyState compact icon={RiUserAddLine} title="No new leads" description="Everyone you can reach has been contacted or is in a campaign. Import people, or find more in Data mining." />}
        {contacted.length > 0 && (
          <div className="border-t border-stroke-soft-200">
            <button type="button" aria-expanded={showContacted} onClick={() => setShowContacted(!showContacted)} className="flex w-full items-center gap-1 px-4 py-2.5 text-label-xs text-text-sub-600 outline-none transition hover:bg-bg-weak-50 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-primary-base">
              <RiArrowRightSLine className={cn("size-4 shrink-0 transition-transform", showContacted && "rotate-90")} aria-hidden="true" />Marked as contacted
            </button>
            {showContacted && (
              <ul className="divide-y divide-stroke-soft-200 border-t border-stroke-soft-200">
                {contacted.map((lead) => (
                  <li key={lead.id} className="flex items-center gap-3 px-4 py-2.5">
                    <span className="min-w-0 flex-1">
                      <span className="block truncate text-paragraph-sm text-text-strong-950">{who(lead)}</span>
                      <span className="block truncate text-paragraph-xs text-text-sub-600">{lead.by ? `By ${lead.by}, ` : ""}{agoLabel(lead.at, now)}</span>
                    </span>
                    <Button.Root variant="neutral" mode="ghost" size="xxsmall" disabled={saving !== null} onClick={() => void mark(lead.id, false)} aria-label={`Undo: ${lead.name} was not contacted`}>Undo</Button.Root>
                  </li>
                ))}
              </ul>
            )}
          </div>
        )}
      </FramePanel>
      {items.length > shown.length
        ? <ShowMore count={items.length - shown.length} onClick={() => setOpen(true)} />
        : <FrameFooterLink href="/leads?sort=score">Open Leads</FrameFooterLink>}
    </Frame>
  );
}

function ItemRow({ item, now }: { item: TodayItem; now: Date }) {
  const level = LEVELS[item.level];
  return (
    <li>
      <Link href={item.href} className="flex items-center gap-3 px-4 py-3 outline-none transition hover:bg-bg-weak-50 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-primary-base">
        <Badge.Root variant="lighter" color={level.color} size="small" className="w-14 shrink-0 justify-center">{level.label}</Badge.Root>
        <span className="min-w-0 flex-1">
          <span className="block truncate text-label-sm text-text-strong-950">{item.label}</span>
          <span className="block truncate text-paragraph-xs text-text-sub-600">{who(item)}</span>
          {(item.reasons.length > 0 || item.also.length > 0) && (
            <span className="mt-0.5 block text-paragraph-xs text-text-soft-400">
              {[...item.reasons.slice(0, 3), ...(item.also.length ? [`Also: ${item.also.join(", ")}`] : [])].join(" · ")}
            </span>
          )}
        </span>
        {item.since && <span className="shrink-0 text-paragraph-xs tabular-nums text-text-sub-600" title={new Date(item.since).toLocaleString("en-GB")}>{waitedFor(item.since, now)}</span>}
        <RiArrowRightSLine className="size-4 shrink-0 text-text-soft-400" aria-hidden="true" />
      </Link>
    </li>
  );
}

const SCHEDULE_KIND: Record<ScheduleEntry["kind"], string> = { meeting: "Meeting", task: "Task", follow_up: "Follow-up" };
const clock = (iso: string) => new Date(iso).toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" });

function Schedule({ entries, now }: { entries: ScheduleEntry[]; now: Date }) {
  return (
    <Frame>
      <FrameHeader title="Today's plan" description="Meetings today, and tasks and follow-ups still to come." />
      <FramePanel className="p-0 sm:p-0">
        {entries.length ? (
          <ul className="divide-y divide-stroke-soft-200">
            {entries.map((entry) => {
              const over = new Date(entry.endAt ?? entry.at) < now;
              return (
                <li key={entry.id} className={cn("flex items-start gap-3 px-4 py-3", over && "opacity-60")}>
                  <time dateTime={entry.at} className="w-11 shrink-0 text-label-sm tabular-nums text-text-strong-950">{clock(entry.at)}</time>
                  <Link href={entry.href} className="min-w-0 flex-1 rounded outline-none focus-visible:ring-2 focus-visible:ring-primary-base">
                    <span className="block truncate text-paragraph-sm text-text-strong-950">{entry.kind === "follow_up" ? "Follow up" : entry.title}</span>
                    <span className="block truncate text-paragraph-xs text-text-sub-600">{SCHEDULE_KIND[entry.kind]} · {who(entry)}{over ? " · over" : ""}</span>
                  </Link>
                  {entry.joinUrl && !over && (
                    <Button.Root asChild variant="neutral" mode="stroke" size="xxsmall">
                      <a href={entry.joinUrl} target="_blank" rel="noopener noreferrer"><Button.Icon as={RiVideoOnLine} />Join</a>
                    </Button.Root>
                  )}
                </li>
              );
            })}
          </ul>
        ) : <EmptyState compact icon={RiCalendarEventLine} title="Nothing planned" description="No meetings today and nothing else due later." />}
      </FramePanel>
      <FrameFooterLink href="/crm/meetings">Open Meetings</FrameFooterLink>
    </Frame>
  );
}

function Approvals({ approvals, now }: { approvals: TodayResponse["approvals"]; now: Date }) {
  const { canReview, total, items } = approvals;
  return (
    <Frame>
      <FrameHeader title="Approvals" description={canReview ? "Messages waiting for a reviewer." : "Your messages that a reviewer has not decided yet."} />
      <FramePanel className="p-0 sm:p-0">
        {items.length ? (
          <ul className="divide-y divide-stroke-soft-200">
            {items.map((item) => (
              <li key={item.id} className="px-4 py-3">
                <p className="truncate text-paragraph-sm text-text-strong-950">To {who(item)}</p>
                <p className="truncate text-paragraph-xs text-text-sub-600">{canReview ? `From ${item.requestedBy}, ` : "Asked "}{agoLabel(item.requestedAt, now)}</p>
              </li>
            ))}
          </ul>
        ) : <EmptyState compact icon={RiShieldCheckLine} title="Nothing waiting for approval" />}
      </FramePanel>
      <FrameFooterLink href="/crm/approvals">{total > items.length ? `See all ${total.toLocaleString()}` : "Open Approvals"}</FrameFooterLink>
    </Frame>
  );
}

function Activity({ activity, now }: { activity: TodayResponse["activity"]; now: Date }) {
  return (
    <Frame>
      <FrameHeader title="What ran by itself" description="The AI and automatic jobs, for the whole team." />
      <FramePanel className="p-0 sm:p-0">
        {activity.recent.length ? <>
          <p className="border-b border-stroke-soft-200 px-4 py-3 text-paragraph-xs text-text-sub-600">
            Last 24 hours: {activity.counts.length
              ? activity.counts.map((one, index) => <span key={one.text}>{index > 0 && ", "}<span className={cn(one.failed && "text-error-base")}>{one.count.toLocaleString()} {one.text}</span></span>)
              : "nothing"}
          </p>
          <ul className="divide-y divide-stroke-soft-200">
            {activity.recent.map((line) => {
              const body = <>
                <span className={cn("block text-paragraph-sm", line.failed ? "text-error-base" : "text-text-strong-950")}>{line.text}</span>
                <span className="block truncate text-paragraph-xs text-text-sub-600">{line.who}{line.others > 0 && ` and ${count(line.others, "other lead", "other leads")}`} · {agoLabel(line.at, now)}</span>
              </>;
              return <li key={line.id}>{line.href
                ? <Link href={line.href} className="block px-4 py-2.5 outline-none transition hover:bg-bg-weak-50 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-primary-base">{body}</Link>
                : <div className="px-4 py-2.5">{body}</div>}</li>;
            })}
          </ul>
        </> : <EmptyState compact icon={RiTimeLine} title="Nothing in the last 7 days" description="Replies the AI sorts, drafts it writes and messages it sends show up here." />}
      </FramePanel>
    </Frame>
  );
}
