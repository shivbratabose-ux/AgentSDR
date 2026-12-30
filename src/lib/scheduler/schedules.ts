/**
 * What the in-process scheduler runs, and when. Pure data (client-safe) so
 * tests and docs can read it; what each job does is in jobs.ts.
 *
 * Two kinds of work:
 *
 * - Platform-wide jobs below, each one slot at a time across every
 *   organization (the job's own code iterates organizations).
 * - The daily rollover, once per organization at the start of that
 *   organization's day (Settings → Organization → Time zone / New day starts
 *   at): builds its email queues, renews its Gmail watches, resets its
 *   LinkedIn daily limits. Its claim key is `daily-rollover:<organization id>`.
 *
 * All times are UTC unless a job names a zone.
 */
import { dailyAt, everyMinutes, type Schedule } from "./slots";

export type PlatformJobName =
  | "linkedin-run-outreach"
  | "linkedin-run-search-queue"
  | "linkedin-replay-webhooks"
  | "outlook-inbox-sync"
  | "crm-auto-follow-ups"
  | "crm-due-follow-up-drafts"
  | "crm-nothing-left"
  | "meeting-sync"
  | "notifications"
  | "automations"
  | "lead-scoring"
  | "lead-scoring-daily"
  | "history-prune";

export type PlatformJob = {
  name: PlatformJobName;
  schedule: Schedule;
  /**
   * Run in-process. When false the job is only run by its endpoint (a click
   * or an external cron) exactly as before, without slot dedupe.
   */
  enabled: boolean;
  /** The HTTP route that also runs it, if any: its migration-mode block applies here too. */
  endpoint?: string;
  description: string;
};

export const PLATFORM_JOBS: readonly PlatformJob[] = [
  {
    name: "linkedin-run-outreach",
    schedule: everyMinutes(30),
    enabled: true,
    endpoint: "/api/linkedin/jobs/run-outreach",
    description: "LinkedIn invitations and follow-ups (each account's limits and working hours apply)",
  },
  {
    // Not scheduled yet: today the search queue runs when someone clicks Run.
    // Set `enabled: true` to work it every 10 minutes (the endpoint then
    // dedupes external cron calls against the same slots).
    name: "linkedin-run-search-queue",
    schedule: everyMinutes(10),
    enabled: false,
    endpoint: "/api/linkedin/jobs/run-search-queue",
    description: "LinkedIn search queue",
  },
  {
    name: "linkedin-replay-webhooks",
    schedule: everyMinutes(10),
    enabled: true,
    endpoint: "/api/linkedin/jobs/replay-webhooks",
    description: "Retry LinkedIn webhook deliveries that failed",
  },
  {
    // Microsoft pushes new mail only to a public address, so it is read
    // instead (src/lib/outreach/outlookInbox.ts). Gmail pushes.
    name: "outlook-inbox-sync",
    schedule: everyMinutes(2),
    enabled: true,
    description: "Read connected Microsoft 365 mailboxes: replies reach the inbox and the CRM",
  },
  {
    // Each run sends at most one follow-up per sending account; the
    // per-account gap (Sending rules, default 30 min) does the spacing.
    name: "crm-auto-follow-ups",
    schedule: everyMinutes(5),
    enabled: true,
    description: "Automatic CRM follow-ups, one per sending account at a time (sequences with automatic follow-ups on)",
  },
  {
    name: "crm-due-follow-up-drafts",
    schedule: everyMinutes(5),
    enabled: true,
    description: "Draft the follow-ups reps scheduled (Follow up later) once their date comes, from the rep's note",
  },
  {
    // PAUSE_CRM_AUTOCLOSE stops it (src/lib/crm/finishedClose.ts).
    name: "crm-nothing-left",
    schedule: everyMinutes(15),
    enabled: true,
    description: "Leads with nothing left to do: close them or start the Long-term loop, as their stage says",
  },
  {
    // Every active calendar connection in every organization
    // (src/lib/meetings/calendarSync.ts); PAUSE_MEETING_SYNC stops it.
    name: "meeting-sync",
    schedule: everyMinutes(5),
    enabled: true,
    description: "Read connected Google and Outlook calendars: meetings with leads reach the CRM",
  },
  {
    // PAUSE_NOTIFICATIONS stops it (src/lib/notifications/sweep.server.ts).
    name: "notifications",
    schedule: everyMinutes(5),
    enabled: true,
    description: "Tell people about due tasks and follow-ups, overdue replies and approvals; email those who asked; daily briefings",
  },
  {
    // PAUSE_AUTOMATIONS stops it (src/lib/automations/run.server.ts).
    name: "automations",
    schedule: everyMinutes(5),
    enabled: true,
    description: "People's own automations whose time has come: tell them, or add tasks. Nothing is sent to leads",
  },
  {
    // New and changed leads get their ICP score without "Rescore now"
    // (src/lib/scoring/jobs.server.ts); PAUSE_LEAD_SCORING stops both.
    name: "lead-scoring",
    schedule: everyMinutes(5),
    enabled: true,
    description: "Score new and changed leads against their organization's ICP",
  },
  {
    // Everyone, so intent decays with time and colleagues' replies count.
    name: "lead-scoring-daily",
    schedule: dailyAt("01:00", "UTC"),
    enabled: true,
    description: "Rescore every lead against its organization's ICP",
  },
  {
    name: "history-prune",
    schedule: dailyAt("00:00", "UTC"),
    enabled: true,
    description: "Prune LinkedIn job history and old scheduler claims; delete what organizations chose not to keep",
  },
];

export function platformJob(name: PlatformJobName): PlatformJob {
  const job = PLATFORM_JOBS.find((j) => j.name === name);
  if (!job) throw new Error(`Unknown scheduled job ${name}`);
  return job;
}

export const ROLLOVER_JOB_PREFIX = "daily-rollover:";

export function rolloverJobName(organizationId: string): string {
  return `${ROLLOVER_JOB_PREFIX}${organizationId}`;
}

/** How long claim rows are kept. */
export const CLAIM_RETENTION_DAYS = 30;
