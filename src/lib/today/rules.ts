/**
 * The Today page's rules: what a lead needs from a person, which lead comes
 * first and why, and what the automation did in plain words. Pure and
 * client-safe; the facts come from ./today.server.ts.
 *
 * The order is made of fixed rules, not an AI's opinion, so it works without
 * a model. Unanswered emails keep the score and reasons the Master Inbox
 * gives them (src/lib/inbox/attention.ts), which count the AI's urgency when
 * there is a current summary.
 */
import type { CrmActionGroup } from "@/lib/crm/actionGroups";
import type { LeadTier, ScoreReason } from "@/lib/scoring/icp";

export const TODAY_BUCKETS = ["reply", "draft", "approval", "due", "other"] as const;
export type TodayBucket = (typeof TODAY_BUCKETS)[number];

export type TodayScope = "mine" | "all";
export type TodayLevel = "high" | "normal" | "low";

/** One thing a lead needs. A lead can need several; the page shows the lead once. */
export type TodayNeed = {
  /** The CRM record, or the inbox contact for a sender who is not in the CRM. */
  leadKey: string;
  name: string;
  company: string | null;
  bucket: TodayBucket;
  label: string;
  reasons: string[];
  score: number;
  /** Since when it has waited. */
  since: string | null;
  href: string;
};

export type TodayItem = Omit<TodayNeed, "bucket"> & {
  buckets: TodayBucket[];
  /** What else the same lead needs. */
  also: string[];
  level: TodayLevel;
};

export type TodayCounts = Record<TodayBucket, number> & { total: number };

export type ScheduleEntry = {
  id: string;
  kind: "meeting" | "task" | "follow_up";
  at: string;
  endAt: string | null;
  title: string;
  name: string;
  company: string | null;
  href: string;
  joinUrl: string | null;
};

export type WaitingApproval = { id: string; name: string; company: string | null; requestedBy: string; requestedAt: string };

export type ActivityLine = { id: string; text: string; failed: boolean; who: string; others: number; at: string; href: string | null };

/** Someone nobody has contacted yet. People have no owner until they are a CRM lead, so everyone sees the same ones. */
export type NewLead = {
  id: string;
  name: string;
  title: string | null;
  company: string | null;
  email: string | null;
  phone: string | null;
  linkedinUrl: string | null;
  score: { tier: LeadTier; score: number } | null;
  /** What earned them their score, strongest first. */
  why: string[];
};

/** Someone a colleague marked as contacted outside AgentSDR. */
export type ContactedLead = { id: string; name: string; company: string | null; by: string | null; at: string };

export type TodayResponse = {
  counts: TodayCounts;
  /** The first of each bucket, best first (`topOfEachBucket`). */
  items: TodayItem[];
  /** `contacted`: the latest marks, newest first, so that a wrong one can be undone. */
  newLeads: { total: number; items: NewLead[]; contacted: ContactedLead[] };
  schedule: ScheduleEntry[];
  /** For a reviewer, every request waiting; for anyone else, their own. */
  approvals: { canReview: boolean; total: number; items: WaitingApproval[] };
  activity: { counts: { text: string; count: number; failed: boolean }[]; recent: ActivityLine[] };
  accounts: AccountHealth;
};

/** Accounts that cannot send until someone reconnects them. */
export type AccountHealth = { mailboxes: number; linkedin: number; whatsapp: number };

// --- what a lead in the CRM queue needs ---------------------------------------------

/** One record of the Action required queue, as far as ranking it goes. */
export type QueueFacts = {
  group: CrmActionGroup;
  /** Its newest open draft. */
  draftStatus: string | null;
  categoryKey: string | null;
  subcategoryKey: string | null;
  leadTier: string | null;
  nextActionAt: Date | null;
  lastInboundAt: Date | null;
  lastOutboundAt: Date | null;
};

type Judged = Pick<TodayNeed, "bucket" | "label" | "reasons" | "score" | "since">;

const DAY_MS = 86_400_000;

/** Later counts for more, up to a month; what has lain longer than that is no longer urgent. */
export function latePoints(since: Date | null, now: Date): number {
  if (!since) return 0;
  const days = (now.getTime() - since.getTime()) / DAY_MS;
  return days < 1 || days > 30 ? 0 : days < 3 ? 10 : 15;
}

function leadPoints(facts: { categoryKey: string | null; leadTier: string | null }): { points: number; reasons: string[] } {
  const reasons: string[] = [];
  let points = 0;
  if (facts.categoryKey === "interested") { points += 20; reasons.push("Interested lead"); }
  else if (facts.categoryKey === "customer") { points += 15; reasons.push("Customer"); }
  if (facts.leadTier === "A") { points += 10; reasons.push("Strong lead score"); }
  return { points, reasons };
}

/** They wrote last, and it was not a refusal or an out-of-office notice. */
function awaitsAnswer(facts: QueueFacts): boolean {
  return Boolean(facts.lastInboundAt && (!facts.lastOutboundAt || facts.lastInboundAt > facts.lastOutboundAt))
    && facts.categoryKey !== "not_interested" && facts.subcategoryKey !== "out_of_office";
}

type Work = { bucket: TodayBucket; label: string; base: number; since: Date | null; reason?: string };

function workOf(facts: QueueFacts): Work {
  const { lastInboundAt: inbound, nextActionAt: due } = facts;
  const drafted = facts.draftStatus === "awaiting_review";
  switch (facts.group) {
    case "problem":
      if (facts.draftStatus === "delivery_uncertain") return { bucket: "other", label: "Check whether your message was delivered", base: 55, since: null };
      // Without a working AI every reply ends here: what matters is that someone wrote.
      if (awaitsAnswer(facts)) return { bucket: "reply", label: "Answer their reply", base: 50, since: inbound, reason: "The AI could not process it" };
      return { bucket: "other", label: "Something failed: open the lead to retry", base: 30, since: null };
    case "reply":
      return { bucket: "draft", label: "Review the drafted reply", base: 55, since: inbound };
    case "follow_up":
      return drafted
        ? { bucket: "draft", label: "Review the drafted follow-up", base: 40, since: due }
        : { bucket: "due", label: "Follow up", base: 45, since: due };
    case "next_step":
      return awaitsAnswer(facts)
        ? { bucket: "reply", label: "Answer their reply", base: 50, since: inbound }
        : { bucket: "other", label: "Decide the next step", base: 20, since: null };
    case "classification":
      return { bucket: "other", label: "Confirm how the AI sorted their reply", base: 45, since: inbound };
    case "meeting_outcome":
      return { bucket: "other", label: "Say what happened in the meeting", base: 45, since: null };
    case "referral":
      return { bucket: "other", label: "Review the person they referred you to", base: 35, since: null };
    case "whatsapp_group":
      return { bucket: "other", label: "Create their WhatsApp group", base: 30, since: null };
    case "task":
      return { bucket: "due", label: "Task due", base: 45, since: null };
    case "stuck":
      return { bucket: "other", label: "Stuck in its stage: move it on", base: 20, since: null };
  }
}

const clampScore = (score: number) => Math.min(100, Math.max(0, score));

export function judgeQueueRow(facts: QueueFacts, now: Date): Judged {
  const { bucket, label, base, since, reason } = workOf(facts);
  const lead = leadPoints(facts);
  return {
    bucket, label, since: since?.toISOString() ?? null,
    reasons: [...lead.reasons, ...(reason ? [reason] : [])],
    score: clampScore(base + lead.points + latePoints(since, now)),
  };
}

export function judgeTask(task: { title: string; dueAt: Date; categoryKey: string | null; leadTier: string | null }, now: Date): Judged {
  const lead = leadPoints(task);
  return {
    bucket: "due", label: `Task: ${task.title}`, since: task.dueAt.toISOString(), reasons: lead.reasons,
    score: clampScore(45 + lead.points + latePoints(task.dueAt, now)),
  };
}

/** Someone else's work stops until a reviewer decides, so it starts high. */
export function judgeApproval(request: { requestedBy: string; createdAt: Date; categoryKey: string | null; leadTier: string | null }, now: Date): Judged {
  const lead = leadPoints(request);
  return {
    bucket: "approval", label: `Approve ${request.requestedBy}'s message`, since: request.createdAt.toISOString(), reasons: lead.reasons,
    score: clampScore(60 + lead.points + latePoints(request.createdAt, now)),
  };
}

// --- the list -----------------------------------------------------------------------

function byImportance(a: Pick<TodayNeed, "score" | "since" | "leadKey">, b: Pick<TodayNeed, "score" | "since" | "leadKey">): number {
  return b.score - a.score || (a.since ?? "9").localeCompare(b.since ?? "9") || a.leadKey.localeCompare(b.leadKey);
}

const unique = <T,>(values: readonly T[]): T[] => [...new Set(values)];

/** Every lead once, under its most important need, best first; among equals, whoever has waited longest. */
export function rankNeeds(needs: readonly TodayNeed[]): TodayItem[] {
  const byLead = new Map<string, TodayNeed[]>();
  for (const need of needs) {
    const held = byLead.get(need.leadKey);
    if (held) held.push(need);
    else byLead.set(need.leadKey, [need]);
  }
  return [...byLead.values()].map((all) => {
    const [{ bucket, ...first }, ...rest] = [...all].sort(byImportance) as [TodayNeed, ...TodayNeed[]];
    return {
      ...first,
      buckets: unique([bucket, ...rest.map((need) => need.bucket)]),
      // An unanswered email is also an unanswered reply in the CRM queue: one job, said once.
      also: unique(rest.filter((need) => need.bucket !== "reply" || bucket !== "reply").map((need) => need.label)).filter((label) => label !== first.label),
      reasons: unique([first, ...rest].flatMap((need) => need.reasons)),
      level: first.score >= 70 ? "high" as const : first.score >= 40 ? "normal" as const : "low" as const,
    };
  }).sort(byImportance);
}

/** Leads per bucket. A lead that needs two things is in both, and once in the total. */
export function countItems(items: readonly TodayItem[]): TodayCounts {
  const counts: TodayCounts = { total: items.length, reply: 0, draft: 0, approval: 0, due: 0, other: 0 };
  for (const item of items) for (const bucket of item.buckets) counts[bucket] += 1;
  return counts;
}

export const ITEMS_PER_BUCKET = 25;

/** What is sent to the browser: the first `limit` overall and of every bucket, so each filter has its own best. */
export function topOfEachBucket(items: readonly TodayItem[], limit = ITEMS_PER_BUCKET): TodayItem[] {
  const taken = new Set(items.slice(0, limit));
  for (const bucket of TODAY_BUCKETS) for (const item of items.filter((one) => one.buckets.includes(bucket)).slice(0, limit)) taken.add(item);
  return items.filter((item) => taken.has(item));
}

/** "under 1 h", "5 h", "3 days": how long something has waited. */
export function waitedFor(since: string, now: Date): string {
  const hours = Math.floor((now.getTime() - Date.parse(since)) / 3_600_000);
  if (hours < 1) return "under 1 h";
  if (hours < 24) return `${hours} h`;
  const days = Math.floor(hours / 24);
  return `${days} ${days === 1 ? "day" : "days"}`;
}

// --- who to contact first -------------------------------------------------------------

export const NEW_LEADS_LOADED = 25;
export const CONTACTED_LOADED = 10;

/** The two things that counted most for this person. What is missing or did not match is on the scoring page. */
export function whyContact(reasons: readonly ScoreReason[]): string[] {
  return unique(reasons.filter((reason) => (reason.kind === "fit" || reason.kind === "intent") && reason.points > 0)
    .toSorted((a, b) => b.points - a.points).map((reason) => reason.label)).slice(0, 2);
}

// --- what the automation did --------------------------------------------------------

/** The CRM events worth telling, when no person did them. Everything else is bookkeeping. */
export const ACTIVITY: Readonly<Record<string, { text: string; plural: string; failed?: true }>> = {
  "reply.received": { text: "Received a reply", plural: "replies received" },
  "classification.auto_applied": { text: "Sorted a reply", plural: "replies sorted" },
  "classification.proposed": { text: "Suggested how to sort a reply", plural: "replies to confirm" },
  "classification.failed": { text: "Could not sort a reply", plural: "replies not sorted", failed: true },
  "draft.generated": { text: "Wrote a draft", plural: "drafts written" },
  "draft.failed": { text: "Could not write a draft", plural: "drafts failed", failed: true },
  "draft.auto_send_queued": { text: "Scheduled a message to send by itself", plural: "messages scheduled" },
  "message.sent": { text: "Sent a message", plural: "messages sent" },
  "message.failed": { text: "Could not send a message", plural: "messages not sent", failed: true },
  "sequence.started": { text: "Started follow-ups", plural: "follow-up plans started" },
  "sequence.loop_started": { text: "Started long-term follow-ups", plural: "long-term follow-ups started" },
  "outreach.paused_by_reply": { text: "Paused outreach after a reply", plural: "leads paused after a reply" },
  "out_of_office.resumed": { text: "Restarted outreach after an out-of-office", plural: "leads restarted" },
  "referral.detected": { text: "Found a referral in a reply", plural: "referrals found" },
  "record.auto_closed": { text: "Closed a quiet lead", plural: "quiet leads closed" },
};
export const ACTIVITY_EVENTS = Object.keys(ACTIVITY);
export const ACTIVITY_DAYS = 7;
const ACTIVITY_LINES = 8;

export type ActivityEvent = { id: string; type: string; who: string; recordId: string | null; at: Date };

/** Newest first, with a run of the same thing told once: "Could not sort a reply · Asha and 11 more". */
export function activityLines(events: readonly ActivityEvent[], limit = ACTIVITY_LINES): ActivityLine[] {
  const lines: (ActivityLine & { type: string; leads: Set<string> })[] = [];
  for (const event of events) {
    const info = ACTIVITY[event.type];
    if (!info) continue;
    const last = lines.at(-1);
    if (last?.type === event.type) {
      last.leads.add(event.recordId ?? event.who);
      last.others = last.leads.size - 1;
      continue;
    }
    if (lines.length === limit) break;
    lines.push({
      id: event.id, type: event.type, leads: new Set([event.recordId ?? event.who]), text: info.text, failed: Boolean(info.failed),
      who: event.who, others: 0, at: event.at.toISOString(), href: event.recordId ? `/crm/records/${event.recordId}` : null,
    });
  }
  return lines.map((line) => ({ id: line.id, text: line.text, failed: line.failed, who: line.who, others: line.others, at: line.at, href: line.href }));
}

/** "12 replies received", in the order of ACTIVITY; zero is left out. */
export function activityCounts(byType: ReadonlyMap<string, number>): TodayResponse["activity"]["counts"] {
  return Object.entries(ACTIVITY).flatMap(([type, info]) => {
    const count = byType.get(type) ?? 0;
    return count ? [{ text: info.plural, count, failed: Boolean(info.failed) }] : [];
  });
}
