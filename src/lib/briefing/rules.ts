/**
 * The daily briefing: the Today page's facts as one message at a time the
 * person chose. Pure and client-safe; when and to whom is in ./briefing.server.ts.
 *
 * The bell shows numbers only. Names are in the email alone, which goes to
 * the person's own address when they asked for emails.
 */
import { emailPage, escapeHtml, oneLine, type NewNotice } from "@/lib/notifications/rules";
import { latestDailySlot, wallTime, wallTimeToInstant } from "@/lib/scheduler/slots";
import { waitedFor, type TodayResponse } from "@/lib/today/rules";
import type { BriefingSettings } from "./settings";

/** Later than this it is no morning briefing any more: skipped, not sent at noon. */
const LATE_MS = 3 * 3_600_000;

/** The date (YYYY-MM-DD) of the briefing that is due now, or null. */
export function dueBriefing({ at, weekdays }: BriefingSettings, timeZone: string, now: Date): string | null {
  if (!at) return null;
  const slot = latestDailySlot(timeZone, at, now);
  if (now.getTime() - slot.getTime() > LATE_MS) return null;
  const wall = wallTime(timeZone, slot.getTime());
  const date = new Date(Date.UTC(wall.year, wall.month - 1, wall.day));
  if (weekdays && (date.getUTCDay() === 0 || date.getUTCDay() === 6)) return null;
  return date.toISOString().slice(0, 10);
}

/** Midnight to midnight around `now` in the organization's time zone. */
export function dayIn(timeZone: string, now: Date): { dayStart: Date; dayEnd: Date } {
  const { year, month, day } = wallTime(timeZone, now.getTime());
  const midnight = (offset: number) => {
    const date = new Date(Date.UTC(year, month - 1, day + offset));
    return new Date(wallTimeToInstant(timeZone, date.getUTCFullYear(), date.getUTCMonth() + 1, date.getUTCDate(), 0, 0));
  };
  return { dayStart: midnight(0), dayEnd: midnight(1) };
}

type Facts = Pick<TodayResponse, "counts" | "items" | "schedule" | "newLeads" | "approvals">;
export type BriefingLine = { text: string; detail: string | null; href: string };
export type BriefingSection = { title: string; lines: BriefingLine[]; more: number };

const LINES = 8;
const NEW_LEADS = 3;
const who = (item: { name: string; company: string | null }) => (item.company ? `${item.name} · ${item.company}` : item.name);
const plural = (count: number, one: string, many: string) => `${count} ${count === 1 ? one : many}`;

/** Something to do or somewhere to be. New leads alone are not a reason to write to someone every morning. */
export const worthSending = (today: Facts): boolean => today.counts.total > 0 || today.schedule.length > 0;

/** Most important first, each line with the page it comes from. */
export function briefingSections(today: Facts, timeZone: string, now: Date): BriefingSection[] {
  const time = new Intl.DateTimeFormat("en-GB", { timeZone, hour: "2-digit", minute: "2-digit" });
  const cut = (title: string, lines: BriefingLine[], total = lines.length, limit = LINES): BriefingSection =>
    ({ title, lines: lines.slice(0, limit), more: Math.max(0, total - Math.min(lines.length, limit)) });
  return [
    cut("Today's plan", today.schedule.map((entry) => ({
      text: `${time.format(new Date(entry.at))} ${entry.title}`, detail: who(entry),
      // A meeting opens on what to know before it.
      href: entry.kind === "meeting" ? `/crm/meetings?m=mt:${entry.id.replace("meeting:", "")}` : entry.href,
    }))),
    cut("What needs you, most important first", today.items.map((item) => ({
      text: `${item.label}: ${who(item)}`,
      detail: [...(item.since ? [`waiting ${waitedFor(item.since, now)}`] : []), ...item.reasons].join(" · ") || null,
      href: item.href,
    })), today.counts.total),
    cut("New leads to contact first", today.newLeads.items.map((lead) => ({
      text: who(lead), detail: lead.why.join(" · ") || lead.title, href: "/today",
    })), today.newLeads.total, NEW_LEADS),
  ].filter((section) => section.lines.length);
}

export function briefingNotice(date: string, today: Facts): Omit<NewNotice, "userId"> {
  const { counts, schedule } = today;
  const meetings = schedule.filter((entry) => entry.kind === "meeting").length;
  const parts = [
    [meetings, "meeting", "meetings"], [counts.reply, "reply to write", "replies to write"], [counts.due, "task or follow-up", "tasks and follow-ups"],
    [counts.draft, "draft to review", "drafts to review"], [counts.approval, "message to approve", "messages to approve"],
  ].flatMap(([count, one, many]) => (count ? [plural(count as number, one as string, many as string)] : []));
  return {
    kind: "briefing", dedupeKey: `briefing:${date}`, title: "Your briefing for today", href: "/today",
    body: parts.join(", ") || `${plural(counts.total || schedule.length, "thing", "things")} for today`,
  };
}

export function briefingEmail(input: { to: string; baseUrl: string; date: string; sections: readonly BriefingSection[] }) {
  const { baseUrl, sections } = input;
  const day = new Date(`${input.date}T00:00:00Z`).toLocaleDateString("en-GB", { weekday: "long", day: "numeric", month: "long", timeZone: "UTC" });
  const settings = `${baseUrl}/settings/notifications`;
  const clean = (text: string) => oneLine(text, 200);
  const text = [
    `Your briefing for ${day}`,
    ...sections.map((section) => [
      section.title.toUpperCase(),
      ...section.lines.map((line) => `- ${clean(line.text)}${line.detail ? ` (${clean(line.detail)})` : ""}\n  ${baseUrl}${line.href}`),
      ...(section.more ? [`And ${section.more} more: ${baseUrl}/today`] : []),
    ].join("\n")),
    `Change or stop this briefing: ${settings}`,
  ].join("\n\n");
  const rows = sections.map((section) => `<tr><td style="padding:16px 0 4px;border-top:1px solid #e1e4ea;font-size:13px;font-weight:600;color:#525866">${escapeHtml(section.title)}</td></tr>${section.lines.map((line) => `<tr><td style="padding:6px 0;font-size:15px;line-height:1.5"><a href="${escapeHtml(`${baseUrl}${line.href}`)}" style="color:#335cff;font-weight:600;text-decoration:none">${escapeHtml(clean(line.text))}</a>${line.detail ? `<div style="color:#525866">${escapeHtml(clean(line.detail))}</div>` : ""}</td></tr>`).join("")}${section.more ? `<tr><td style="padding:6px 0;font-size:13px"><a href="${escapeHtml(`${baseUrl}/today`)}" style="color:#525866">And ${section.more} more</a></td></tr>` : ""}`).join("");
  return {
    to: input.to, subject: `Your briefing for ${day}`, text,
    html: emailPage(`Your briefing for ${escapeHtml(day)}`, rows, `<a href="${escapeHtml(settings)}" style="color:#99a0ae">Change or stop this briefing</a>`),
  };
}
