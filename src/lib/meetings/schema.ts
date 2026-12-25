/**
 * Meetings & calls integrations (docs/crm/meetings-integrations-plan.md):
 * each person's Google Calendar / Fathom connection, the calendar events read
 * from it, and the recorded calls. Built by
 * scripts/create-meeting-integrations.ts; kept in sync with it by hand.
 *
 * All three are scoped (organization_id NOT NULL, src/lib/tenancy/registry.ts).
 */
import {
  type AnyPgColumn,
  boolean,
  check,
  index,
  jsonb,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";
import { organizations, users } from "@/lib/auth/schema";
import { crmMeetings, crmRecords } from "@/lib/crm/schema";
import { people } from "@/lib/leads/schema";
import type { MeetingNotes, MeetingNotesStatus, MemberConnectionProvider, MemberConnectionStatus } from "./types";

/**
 * What a connection remembers between syncs. Google: the calendar and its
 * sync token. Outlook: when its first read finished, and since when it reads
 * this account. Fathom: when its 180-day backfill finished (until then the
 * hourly reconciliation runs the backfill instead).
 */
export type MemberConnectionSyncState = {
  calendarId?: string;
  syncToken?: string | null;
  fullSyncAt?: string | null;
  fathomBackfilledAt?: string | null;
  /** Outlook: when a reconnect switched to another account. Older events are the earlier account's, and are left alone. */
  accountSince?: string | null;
};

export const memberConnections = pgTable(
  "member_connections",
  {
    organizationId: uuid("organization_id")
      .notNull()
      .references(() => organizations.id),
    id: uuid("id").primaryKey().defaultRandom(),
    userId: uuid("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
    provider: text("provider").notNull().$type<MemberConnectionProvider>(),
    accountEmail: text("account_email"),
    /** Encrypted JSON (src/lib/integrations/credential-crypto.ts); never leaves the server. */
    credentials: text("credentials").notNull(),
    status: text("status").notNull().default("active").$type<MemberConnectionStatus>(),
    lastError: text("last_error"),
    connectedAt: timestamp("connected_at", { withTimezone: true }).notNull().defaultNow(),
    lastSyncedAt: timestamp("last_synced_at", { withTimezone: true }),
    syncState: jsonb("sync_state").$type<MemberConnectionSyncState>().notNull().default({}),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex("member_connections_org_user_provider_uq").on(table.organizationId, table.userId, table.provider),
    index("member_connections_provider_status_idx").on(table.provider, table.status),
    check("member_connections_provider_chk", sql`${table.provider} IN ('google_calendar', 'outlook_calendar', 'fathom')`),
    check("member_connections_status_chk", sql`${table.status} IN ('active', 'error', 'revoked')`),
  ],
);

export type CalendarEventStatus = "confirmed" | "tentative" | "cancelled";
export type CalendarEventReviewState = "none" | "pending" | "ignored" | "added";
export type CalendarEventAttendee = {
  email: string;
  name: string | null;
  responseStatus: string | null;
  organizer: boolean;
  self: boolean;
  resource: boolean;
};

export const calendarEvents = pgTable(
  "calendar_events",
  {
    organizationId: uuid("organization_id")
      .notNull()
      .references(() => organizations.id),
    id: uuid("id").primaryKey().defaultRandom(),
    connectionId: uuid("connection_id").notNull().references(() => memberConnections.id, { onDelete: "cascade" }),
    /** The event's id at its provider (Google's, or Outlook's immutable id). */
    googleEventId: text("google_event_id").notNull(),
    icalUid: text("ical_uid"),
    title: text("title"),
    startAt: timestamp("start_at", { withTimezone: true }).notNull(),
    endAt: timestamp("end_at", { withTimezone: true }).notNull(),
    allDay: boolean("all_day").notNull().default(false),
    status: text("status").notNull().default("confirmed").$type<CalendarEventStatus>(),
    organizerEmail: text("organizer_email"),
    attendees: jsonb("attendees").$type<CalendarEventAttendee[]>().notNull().default([]),
    /** Attendees outside the organization (internalEmails.ts), lower-cased. */
    externalEmails: text("external_emails").array().notNull().default(sql`'{}'::text[]`),
    meetingUrl: text("meeting_url"),
    htmlLink: text("html_link"),
    /** Google: when the event last changed. Outlook: when this version was applied to the CRM; null makes the next sync try again. */
    googleUpdatedAt: timestamp("google_updated_at", { withTimezone: true }),
    /** The person it was matched to. */
    personId: uuid("person_id").references(() => people.id, { onDelete: "set null" }),
    crmMeetingId: uuid("crm_meeting_id").references((): AnyPgColumn => crmMeetings.id, { onDelete: "set null" }),
    reviewState: text("review_state").notNull().default("none").$type<CalendarEventReviewState>(),
    /** Ended before the connection was made: shown for reference, moves nothing. */
    historical: boolean("historical").notNull().default(false),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex("calendar_events_connection_event_uq").on(table.connectionId, table.googleEventId),
    index("calendar_events_org_start_idx").on(table.organizationId, table.startAt),
    index("calendar_events_org_pending_idx").on(table.organizationId, table.startAt.desc()).where(sql`${table.reviewState} = 'pending'`),
    // The meetings log (log.ts): one meeting on several calendars, and events pointing at a CRM meeting. scripts/add-meeting-notes.ts.
    index("calendar_events_org_identity_idx").on(table.organizationId, sql`(coalesce(${table.icalUid}, ${table.googleEventId}))`, table.startAt),
    index("calendar_events_org_meeting_idx").on(table.organizationId, table.crmMeetingId).where(sql`${table.crmMeetingId} IS NOT NULL`),
    check("calendar_events_status_chk", sql`${table.status} IN ('confirmed', 'tentative', 'cancelled')`),
    check("calendar_events_review_state_chk", sql`${table.reviewState} IN ('none', 'pending', 'ignored', 'added')`),
  ],
);

export type CallRecordingInvitee = { email: string; name: string | null; external: boolean };
export type CallRecordingActionItem = {
  description: string;
  completed: boolean;
  assigneeEmail: string | null;
  assigneeName: string | null;
  timestamp: string | null;
  playbackUrl: string | null;
};

/** Recorded calls (Fathom), with their AI notes (scripts/add-meeting-notes.ts). */
export const callRecordings = pgTable(
  "call_recordings",
  {
    organizationId: uuid("organization_id")
      .notNull()
      .references(() => organizations.id),
    id: uuid("id").primaryKey().defaultRandom(),
    connectionId: uuid("connection_id").references(() => memberConnections.id, { onDelete: "set null" }),
    provider: text("provider").notNull().default("fathom").$type<"fathom">(),
    providerRecordingId: text("provider_recording_id").notNull(),
    title: text("title"),
    scheduledStartAt: timestamp("scheduled_start_at", { withTimezone: true }),
    scheduledEndAt: timestamp("scheduled_end_at", { withTimezone: true }),
    recordingStartAt: timestamp("recording_start_at", { withTimezone: true }),
    recordingEndAt: timestamp("recording_end_at", { withTimezone: true }),
    url: text("url"),
    shareUrl: text("share_url"),
    meetingUrl: text("meeting_url"),
    recordedByEmail: text("recorded_by_email"),
    invitees: jsonb("invitees").$type<CallRecordingInvitee[]>().notNull().default([]),
    externalEmails: text("external_emails").array().notNull().default(sql`'{}'::text[]`),
    summaryMarkdown: text("summary_markdown"),
    actionItems: jsonb("action_items").$type<CallRecordingActionItem[]>().notNull().default([]),
    personId: uuid("person_id").references(() => people.id, { onDelete: "set null" }),
    crmRecordId: uuid("crm_record_id").references(() => crmRecords.id, { onDelete: "set null" }),
    crmMeetingId: uuid("crm_meeting_id").references((): AnyPgColumn => crmMeetings.id, { onDelete: "set null" }),
    calendarEventId: uuid("calendar_event_id").references(() => calendarEvents.id, { onDelete: "set null" }),
    historical: boolean("historical").notNull().default(false),
    /** 'ignored': nobody will link it (an internal call); off Meetings → Not linked. scripts/add-meeting-answers.ts. */
    reviewState: text("review_state").notNull().default("none").$type<"none" | "ignored">(),
    processedAt: timestamp("processed_at", { withTimezone: true }),
    /**
     * AI notes of the call (notes.ts; docs/crm/meetings-log-plan.md).
     * scripts/add-meeting-notes.ts. Status NULL = never generated.
     */
    aiNotes: jsonb("ai_notes").$type<MeetingNotes>(),
    aiNotesStatus: text("ai_notes_status").$type<MeetingNotesStatus>(),
    aiNotesError: text("ai_notes_error"),
    aiNotesAt: timestamp("ai_notes_at", { withTimezone: true }),
    aiNotesModel: text("ai_notes_model"),
    /** The CRM record whose context the notes were written with; NULL = without a lead. */
    aiNotesRecordId: uuid("ai_notes_record_id"),
    /** Fathom's transcript was asked for (once); transcriptText keeps it, trimmed. */
    transcriptFetched: boolean("transcript_fetched").notNull().default(false),
    transcriptText: text("transcript_text"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex("call_recordings_org_provider_recording_uq").on(table.organizationId, table.provider, table.providerRecordingId),
    check("call_recordings_provider_chk", sql`${table.provider} IN ('fathom')`),
    check("call_recordings_review_state_chk", sql`${table.reviewState} IN ('none', 'ignored')`),
    check("call_recordings_ai_notes_status_chk", sql`${table.aiNotesStatus} IS NULL OR ${table.aiNotesStatus} IN ('pending', 'ready', 'failed', 'skipped')`),
    check("call_recordings_ai_notes_object_chk", sql`${table.aiNotes} IS NULL OR jsonb_typeof(${table.aiNotes}) = 'object'`),
    index("call_recordings_org_event_idx").on(table.organizationId, table.calendarEventId).where(sql`${table.calendarEventId} IS NOT NULL`),
    index("call_recordings_org_meeting_idx").on(table.organizationId, table.crmMeetingId).where(sql`${table.crmMeetingId} IS NOT NULL`),
    index("call_recordings_org_notes_status_idx").on(table.organizationId, table.aiNotesStatus),
  ],
);
