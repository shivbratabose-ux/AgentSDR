/**
 * Data and privacy: the rules shared by the settings page and the server.
 * Client-safe and pure; the database work is in the .server.ts files here.
 */

export type ErasedKind = "email" | "linkedin" | "linkedin_id" | "phone";

export type PrivacyAction =
  | "person_erased"
  | "person_exported"
  | "organization_exported"
  | "allowed_again"
  | "settings_changed"
  | "retention";

export const ACTION_LABELS: Record<PrivacyAction, string> = {
  person_erased: "Erased a person",
  person_exported: "Exported one person's data",
  organization_exported: "Exported everything",
  allowed_again: "Allowed an erased person again",
  settings_changed: "Changed how long data is kept",
  retention: "Daily clean-up",
};

export const ERASED_MESSAGE =
  "This person asked to be erased, so they can't be added again. An owner or admin can allow them under Settings, Data and privacy.";

// --- how long things are kept ---------------------------------------------------------

export type RetentionSettings = {
  quietLeadMonths: number | null;
  recordingMonths: number | null;
  technicalDays: number | null;
};

export const KEEP_EVERYTHING: RetentionSettings = { quietLeadMonths: null, recordingMonths: null, technicalDays: null };

export const RETENTION_LIMITS = {
  quietLeadMonths: { min: 3, max: 120, label: "months" },
  recordingMonths: { min: 1, max: 120, label: "months" },
  technicalDays: { min: 7, max: 3650, label: "days" },
} as const satisfies Record<keyof RetentionSettings, { min: number; max: number; label: string }>;

/** Reads the three periods from a request; empty means keep for ever. */
export function parseRetention(input: unknown): { ok: true; value: RetentionSettings } | { ok: false; error: string } {
  if (!input || typeof input !== "object") return { ok: false, error: "Send the periods to keep data for." };
  const value = { ...KEEP_EVERYTHING };
  for (const key of Object.keys(RETENTION_LIMITS) as (keyof RetentionSettings)[]) {
    const raw = (input as Record<string, unknown>)[key];
    if (raw === null || raw === undefined || raw === "") continue;
    const { min, max, label } = RETENTION_LIMITS[key];
    if (typeof raw !== "number" || !Number.isInteger(raw) || raw < min || raw > max) {
      return { ok: false, error: `Enter a whole number from ${min} to ${max} ${label}, or leave it empty.` };
    }
    value[key] = raw;
  }
  return { ok: true, value };
}

/** The moment before which something counts as old. */
export function cutoff(now: Date, period: { months: number } | { days: number }): Date {
  if ("days" in period) return new Date(now.getTime() - period.days * 86_400_000);
  const date = new Date(now);
  const day = date.getUTCDate();
  date.setUTCDate(1);
  date.setUTCMonth(date.getUTCMonth() - period.months);
  const lastDay = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 0)).getUTCDate();
  date.setUTCDate(Math.min(day, lastDay));
  return date;
}

// --- typed confirmation ---------------------------------------------------------------

const squash = (value: string) => value.trim().replace(/\s+/g, " ").toLowerCase();

/** Whether what was typed names the thing about to be deleted. */
export function confirmsDeletion(typed: unknown, expected: string): boolean {
  return typeof typed === "string" && squash(expected) !== "" && squash(typed) === squash(expected);
}

/** What has to be typed to erase someone: their email, or failing that LinkedIn name, or full name. */
export function erasePhrase(person: { email: string | null; linkedinUrl: string | null; fullName: string | null }): string {
  return person.email || person.linkedinUrl || person.fullName?.trim() || "erase";
}

// --- finding a person's details inside other text -------------------------------------

/** PostgreSQL regular expression source for a literal. */
export function escapeForPostgres(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\/-]/g, "\\$&");
}

export const REMOVED = "[removed]";

/**
 * Regular expressions (PostgreSQL, case-insensitive) that find an address or
 * a LinkedIn profile link wherever it was written, and not a longer one it is
 * part of. In JSON text a line break before an address reads "\nmike@…",
 * hence the first alternative.
 */
export function identityPatterns(identity: { email: string | null; linkedinUrl: string | null }): string[] {
  const patterns: string[] = [];
  if (identity.email) {
    for (const form of new Set([identity.email, identity.email.replace("@", "%40")])) {
      patterns.push(`(?:(?<=\\\\[nrt])|(?<![a-z0-9._%+-]))${escapeForPostgres(form)}(?!\\.?[a-z0-9-])`);
    }
  }
  if (identity.linkedinUrl) {
    patterns.push(`(?:https?://)?(?:[a-z]{2,3}\\.)?linkedin\\.com/in/${escapeForPostgres(identity.linkedinUrl)}(?![a-z0-9_%-])`);
  }
  return patterns;
}

/** Whether a table row is about this person alone: it names no other email address. */
export function isOnlyAbout(text: string, email: string | null): boolean {
  const addresses = text.toLowerCase().match(/[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}/g) ?? [];
  return addresses.every((address) => address.replace(/^[nrt](?=.*@)/, "") === email || address === email);
}

// --- meetings with an erased person ---------------------------------------------------

export type EventPeople = {
  title: string | null;
  organizerEmail: string | null;
  attendees: { email?: string | null }[];
  externalEmails: string[];
};

/**
 * A calendar event without the erased addresses: null when nobody else from
 * outside was in it, so the event is not kept at all. The title often holds
 * the person's name, so it goes too.
 */
export function withoutErased<T extends EventPeople>(event: T, erased: ReadonlySet<string>): T | null {
  const gone = (email: string | null | undefined) => Boolean(email && erased.has(email.trim().toLowerCase()));
  if (![event.organizerEmail, ...event.externalEmails, ...event.attendees.map((a) => a.email)].some(gone)) return event;
  const externalEmails = event.externalEmails.filter((email) => !gone(email));
  if (!externalEmails.length) return null;
  return {
    ...event,
    title: "Meeting",
    organizerEmail: gone(event.organizerEmail) ? null : event.organizerEmail,
    attendees: event.attendees.filter((attendee) => !gone(attendee.email)),
    externalEmails,
  };
}

// --- spreadsheets ---------------------------------------------------------------------

/**
 * One CSV cell. A value a spreadsheet would run as a formula gets a leading
 * apostrophe: people write their own names and messages into these fields.
 */
export function csvCell(value: unknown): string {
  if (value === null || value === undefined) return "";
  let text = value instanceof Date ? value.toISOString() : typeof value === "object" ? JSON.stringify(value) : String(value);
  if (typeof value !== "number" && /^\s*[=+\-@\t\r]/.test(text)) text = `'${text}`;
  return /[",\n\r]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

export function toCsv(columns: string[], rows: Record<string, unknown>[]): string {
  return [columns.map(csvCell).join(","), ...rows.map((row) => columns.map((column) => csvCell(row[column])).join(","))].join("\r\n") + "\r\n";
}

// --- leaving --------------------------------------------------------------------------

export type AccountBlocker = { organizationName: string; reason: "sole_owner" | "only_member" };

/** Organizations that would be left without anyone in charge if this person's account went. */
export function accountBlockers(memberships: { organizationName: string; isOwner: boolean; owners: number; members: number }[]): AccountBlocker[] {
  return memberships.flatMap(({ organizationName, isOwner, owners, members }): AccountBlocker[] => {
    if (members <= 1) return [{ organizationName, reason: "only_member" }];
    return isOwner && owners <= 1 ? [{ organizationName, reason: "sole_owner" }] : [];
  });
}

export const BLOCKER_LABELS: Record<AccountBlocker["reason"], (name: string) => string> = {
  only_member: (name) => `You are the only person in ${name}. Delete that organization first.`,
  sole_owner: (name) => `You are the only owner of ${name}. Make someone else an owner first.`,
};
