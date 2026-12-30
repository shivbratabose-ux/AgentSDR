/**
 * People's own automations: at these times, look for these leads, then tell me
 * or add a task. Pure and client-safe; running one is in ./run.server.ts.
 *
 * There is deliberately no action that writes to a lead. A message goes out
 * only through drafts, approvals, sequences and campaigns.
 */
import { parseClockTime, wallTime, wallTimeToInstant } from "@/lib/scheduler/slots";

/** 1 is Monday, 7 is Sunday, in the organization's time zone. */
export type AutomationSchedule = { days: number[]; at: string };
export type AutomationScope = {
  /** Only leads in this stage; null is every stage. */
  stageId: string | null;
  /** Only leads nobody wrote to or heard from for this many days; 0 does not look at it. */
  quietDays: number;
  /** Whose leads: the automation's owner's, those of nobody, or anyone's. */
  owner: "mine" | "nobody" | "anyone";
};
export type AutomationAction =
  | { kind: "notify" }
  | { kind: "task"; title: string; dueInDays: number; assignTo: "lead_owner" | "me" };

export type AutomationInput = { name: string; schedule: AutomationSchedule; scope: AutomationScope; action: AutomationAction; maxLeads: number };

export const AUTOMATION_LIMITS = { name: 80, title: 200, quietDays: 365, dueInDays: 60, maxLeads: 100, perPerson: 20 } as const;
/** A lead with no quiet time to wait for gets the same task again after this long at the earliest. */
const AGAIN_AFTER_DAYS = 7;
export const againAfterDays = (scope: Pick<AutomationScope, "quietDays">): number => scope.quietDays || AGAIN_AFTER_DAYS;

export const WEEKDAYS = ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"] as const;

export type AutomationRunView = { id: string; manual: boolean; status: "running" | "ok" | "failed"; found: number; done: number; error: string | null; at: string };
export type AutomationView = AutomationInput & {
  id: string;
  enabled: boolean;
  owner: { id: string; name: string };
  /** Whether this person may change it: its owner, or an owner or admin of the organization. */
  canChange: boolean;
  /** Null while it is off. */
  nextAt: string | null;
  runs: AutomationRunView[];
};
export type AutomationsResponse = { items: AutomationView[]; stages: { id: string; label: string }[]; timeZone: string };
export type AutomationMatch = { id: string; name: string; company: string | null; href: string };
export type AutomationMatches = { total: number; items: AutomationMatch[] };

const whole = (value: unknown, min: number, max: number): value is number => Number.isInteger(value) && (value as number) >= min && (value as number) <= max;
const object = (value: unknown, keys: readonly string[]): Record<string, unknown> | null =>
  value && typeof value === "object" && !Array.isArray(value) && Object.keys(value).every((key) => keys.includes(key)) ? value as Record<string, unknown> : null;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The form's body, or what is wrong with it. */
export function parseAutomation(value: unknown): AutomationInput | { error: string } {
  const body = object(value, ["name", "schedule", "scope", "action", "maxLeads"]);
  if (!body) return { error: "Send name, schedule, scope, action and maxLeads" };
  const name = typeof body.name === "string" ? body.name.replace(/\s+/g, " ").trim() : "";
  if (!name || name.length > AUTOMATION_LIMITS.name) return { error: `Give it a name of at most ${AUTOMATION_LIMITS.name} characters` };

  const schedule = object(body.schedule, ["days", "at"]);
  const days = Array.isArray(schedule?.days) ? [...new Set(schedule.days)] : [];
  if (!days.length || !days.every((day) => whole(day, 1, 7))) return { error: "Choose at least one day" };
  if (typeof schedule?.at !== "string" || !parseClockTime(schedule.at)) return { error: "Choose a time" };

  const scope = object(body.scope, ["stageId", "quietDays", "owner"]);
  if (!scope || !(scope.stageId === null || (typeof scope.stageId === "string" && UUID.test(scope.stageId)))) return { error: "Choose a stage, or every stage" };
  if (!whole(scope.quietDays, 0, AUTOMATION_LIMITS.quietDays)) return { error: `Days without contact must be 0 to ${AUTOMATION_LIMITS.quietDays}` };
  if (scope.owner !== "mine" && scope.owner !== "nobody" && scope.owner !== "anyone") return { error: "Choose whose leads" };
  if (scope.stageId === null && scope.quietDays === 0 && scope.owner === "anyone") return { error: "Choose a stage, days without contact or whose leads, so it does not pick every lead" };

  const action = object(body.action, ["kind", "title", "dueInDays", "assignTo"]);
  let parsed: AutomationAction;
  if (action?.kind === "notify") parsed = { kind: "notify" };
  else if (action?.kind === "task") {
    const title = typeof action.title === "string" ? action.title.trim() : "";
    if (!title || title.length > AUTOMATION_LIMITS.title) return { error: `Write the task in at most ${AUTOMATION_LIMITS.title} characters` };
    if (!whole(action.dueInDays, 0, AUTOMATION_LIMITS.dueInDays)) return { error: `The task must be due in 0 to ${AUTOMATION_LIMITS.dueInDays} days` };
    if (action.assignTo !== "lead_owner" && action.assignTo !== "me") return { error: "Choose who gets the task" };
    parsed = { kind: "task", title, dueInDays: action.dueInDays, assignTo: action.assignTo };
  } else return { error: "Choose what it does" };
  if (!whole(body.maxLeads, 1, AUTOMATION_LIMITS.maxLeads)) return { error: `At most ${AUTOMATION_LIMITS.maxLeads} leads each time` };

  return {
    name, maxLeads: body.maxLeads, action: parsed,
    schedule: { days: (days as number[]).sort((a, b) => a - b), at: schedule.at },
    scope: { stageId: scope.stageId as string | null, quietDays: scope.quietDays, owner: scope.owner },
  };
}

/** The scheduled time `back` calendar days from now's date (negative is ahead), or null when it is not a chosen day. */
function slotOn(schedule: AutomationSchedule, timeZone: string, now: Date, back: number): Date | null {
  const time = parseClockTime(schedule.at);
  if (!time) return null;
  const today = wallTime(timeZone, now.getTime());
  const date = new Date(Date.UTC(today.year, today.month - 1, today.day - back));
  if (!schedule.days.includes(date.getUTCDay() || 7)) return null;
  return new Date(wallTimeToInstant(timeZone, date.getUTCFullYear(), date.getUTCMonth() + 1, date.getUTCDate(), time.hour, time.minute));
}

/** The latest scheduled time that has come. */
export function latestSlot(schedule: AutomationSchedule, timeZone: string, now: Date): Date | null {
  for (let back = 0; back <= 8; back++) {
    const slot = slotOn(schedule, timeZone, now, back);
    if (slot && slot <= now) return slot;
  }
  return null;
}

export function nextSlot(schedule: AutomationSchedule, timeZone: string, now: Date): Date | null {
  for (let ahead = 0; ahead <= 8; ahead++) {
    const slot = slotOn(schedule, timeZone, now, -ahead);
    if (slot && slot > now) return slot;
  }
  return null;
}

const listed = (words: readonly string[]) => (words.length < 2 ? words.join("") : `${words.slice(0, -1).join(", ")} and ${words.at(-1)}`);

/** "Every weekday at 09:00". */
export function describeWhen({ days, at }: AutomationSchedule): string {
  const key = days.join("");
  const which = key === "1234567" ? "Every day" : key === "12345" ? "Every weekday" : `Every ${listed(days.map((day) => WEEKDAYS[day - 1]!))}`;
  return `${which} at ${at}`;
}

/** "my leads in Interested, quiet for 14 days". */
export function describeScope(scope: AutomationScope, stageLabel: string | null, ownerName: string): string {
  const whose = scope.owner === "mine" ? `${ownerName}'s leads` : scope.owner === "nobody" ? "leads without an owner" : "all leads";
  return [
    `${whose}${scope.stageId ? ` in ${stageLabel ?? "a stage that no longer exists"}` : ""}`,
    ...(scope.quietDays ? [`no contact for ${scope.quietDays} ${scope.quietDays === 1 ? "day" : "days"}`] : []),
  ].join(", ");
}
