# Google Calendar and Fathom: meetings and calls reach the CRM by themselves

> Outlook Calendar was added later (25 Dec 2026) and shares everything after
> the reading: see "Meetings and calls" in CLAUDE.md and
> `docs/integrations/outlook-calendar.mdx`.

Decided 4 Dec 2026. Every build slice follows this file.

## What a person sees

- **Settings → Meetings & calls**: "Connect my Google Calendar" (Google sign-in,
  read-only) and "Connect my Fathom" (paste a Fathom API key). Each team member
  connects their own; the page lists the team's connections (who, account, last
  synced, status) and lets a person disconnect their own. "Sync now".
- A meeting on a connected calendar with someone outside the team becomes a
  **meeting on that lead** (Meetings page, the record's Meetings card, the
  "Did they show up?" question); a new one moves a Pre-demo lead to
  Meeting Booked; a cancelled one moves it back like a Cal.com cancellation.
- An outside attendee who is not in AgentSDR lands in **Meetings → Not in the
  CRM yet** with "Add as lead" (person + company + record) and "Ignore".
- A **Fathom recording** of a call with a lead: the meeting counts as attended
  (answers "Did they show up?" → Meeting Done → hand-off to Onboarding / Demo
  done), the call (title, summary, action items, recording link) is saved on
  the lead's history, and Fathom's action items for our team become tasks.
- A meeting that ended with no recording while Fathom is connected asks
  "Did they show up? (no recording)" in Action required, 2 h after its end.
- History (before the connection) is imported for reference only: it shows on
  leads but moves no stage, answers nothing and creates no task.

## Connections (per person, per organization)

Table `member_connections` (scoped): `id, organization_id, user_id → users,
provider ('google_calendar' | 'fathom'), account_email, credentials text
(encrypted with src/lib/integrations/credential-crypto.ts), status ('active' |
'error' | 'revoked'), last_error, connected_at, last_synced_at, sync_state
jsonb, created_at, updated_at`. Unique (organization_id, user_id, provider).

- **Google Calendar**: OAuth 2.0 web flow with the app's Google OAuth client
  (`GOOGLE_CLIENT_ID` / `GOOGLE_CLIENT_SECRET` — env, platform infrastructure
  like sign-in). Scopes `openid email https://www.googleapis.com/auth/calendar.readonly`,
  `access_type=offline`, `prompt=consent`. Routes:
  `GET /api/integrations/google-calendar/connect` (signed state: org, user,
  nonce, cookie-bound) and `GET /api/integrations/google-calendar/callback`
  (redirect URI `${NEXT_PUBLIC_APP_URL}/api/integrations/google-calendar/callback`).
  Stores the refresh token; `sync_state = {calendarId: 'primary', syncToken,
  fullSyncAt}`. No Google keys → the card says Google sign-in isn't set up.
- **Fathom**: the person's API key (`X-Api-Key`, base
  `https://api.fathom.ai/external/v1`), verified with `GET /meetings`. On save
  a webhook is created (`POST /webhooks`, `destination_url =
  ${NEXT_PUBLIC_APP_URL}/api/webhooks/fathom?c=<connection id>`, `triggered_for`
  all four values, `include_summary`, `include_action_items`); its id and
  `whsec_` secret go in the encrypted credentials. Skipped on a localhost
  origin (like Unipile). Disconnect deletes the webhook (`DELETE /webhooks/{id}`).

## Data

`calendar_events` (scoped): `id, organization_id, connection_id → member_connections
ON DELETE CASCADE, google_event_id, ical_uid, title, start_at, end_at,
all_day, status ('confirmed'|'tentative'|'cancelled'), organizer_email,
attendees jsonb [{email,name,responseStatus,organizer,self,resource}],
external_emails text[], meeting_url, html_link, google_updated_at,
person_id NULL (matched), crm_meeting_id NULL, review_state ('none'|'pending'|
'ignored'|'added'), historical boolean, created_at, updated_at`. Unique
(connection_id, google_event_id); index (organization_id, start_at).

`call_recordings` (scoped): `id, organization_id, connection_id, provider
('fathom'), provider_recording_id, title, scheduled_start_at, scheduled_end_at,
recording_start_at, recording_end_at, url, share_url, meeting_url,
recorded_by_email, invitees jsonb, external_emails text[], summary_markdown,
action_items jsonb, person_id NULL, crm_record_id NULL, crm_meeting_id NULL,
calendar_event_id NULL, historical boolean, processed_at, created_at,
updated_at`. Unique (organization_id, provider, provider_recording_id).

`crm_meetings`: provider CHECK adds `'google_calendar'`; new nullable
`calendar_event_id uuid UNIQUE`, `recording_id uuid` (→ call_recordings),
`outcome_source text` ('person' | 'fathom').

**Internal vs external**: an email is internal when its domain is the email
domain of any member of the organization (kandid.ai); resources and the
connection's own address are ignored. Free-mail addresses are external.

## Calendar sync

Platform job `meeting-sync` every 5 min (production only, `PAUSE_MEETING_SYNC`)
plus "Sync now": per active Google connection, `events.list` on `primary`
with `singleEvents=true, showDeleted=true`; the first sync uses
`timeMin = now − 180 days` and pages to `nextSyncToken`; later syncs send
`syncToken` only; 410 → drop the token, full sync. Token refresh with the
refresh token; `invalid_grant` → status `error` ("Reconnect"). An event is
`historical` when it ended before `connected_at`.

**Matching** an event with at least one external attendee (not all declined):
person by any external email, else anyone at a non-free external domain
(prefer one with a CRM record) — the same rule the Jul–Nov import used. Found:
the person's record (any pipeline; created like a call-only record when
missing). Not historical: upsert `crm_meetings` (provider google_calendar,
`calendar_event_id`) — or, when the record already has a Cal.com meeting
starting within 30 min, link that one instead — and book/move/cancel it through
the same code as the Cal.com webhook (`src/lib/crm/meetings.ts`). Not found:
`review_state = 'pending'`. Rescheduled → times updated; cancelled → meeting
cancelled.

## Fathom

`POST /api/webhooks/fathom?c=<id>` (public in `src/proxy.ts`): load the
connection (404 if none), verify Standard Webhooks signature
(`webhook-id`, `webhook-timestamp` ±5 min, `webhook-signature` v1 HMAC-SHA256
over `${id}.${timestamp}.${rawBody}` with base64 key after `whsec_`), run in
`runInOrganization`, upsert `call_recordings` by recording id (idempotent),
process. On connect, a background backfill lists `/meetings` created in the
last 180 days with `include_summary&include_action_items` (≤ 30 heavy
requests/min, honour `Retry-After`), stored as historical where they ended
before `connected_at`.

**Processing** a recording with external invitees: match the `crm_meetings`
whose calendar event shares an external email and starts within 30 min of
`scheduled_start_time` (or the same `meeting_url`); else the person by
invitee email/domain → record. Always: `crm_events` `call.recorded` (title,
when, share URL, summary ≤ 4,000 chars, action items) for the record's
history. Not historical: the meeting's outcome (if unanswered) =
showed with `outcome_source = 'fathom'` through `answerMeetingOutcome` (so the
stage and hand-off follow); open action items assigned to an internal person
or nobody → tasks (title = description ≤ 200, due next day 10:00 in the
organization's time zone, assignee = the member with that email else the
record owner, notes = recording timestamp link), deduped per recording+item.

**No recording**: while the organization has an active Fathom connection,
a meeting's outcome question waits until 2 h after its end and its label
reads "Did they show up? (no recording)".

## UI

- Settings → Meetings & calls (`/settings/meetings`, CRM & leads section, plus
  its `@modal/(.)settings` twin).
- `/crm/meetings`: "Not in the CRM yet" section; meetings show the recording
  link when there is one.
- Record page: the Meetings card lists calendar meetings and recorded calls
  (summary expandable, action items, "Open recording").

## Setup a person does once (Google)

In the Google Cloud project of the OAuth client: enable the Google Calendar
API; OAuth consent screen → add the `calendar.readonly` scope; publishing
status **In production** (in Testing, refresh tokens die after 7 days; an
unverified production app shows a warning and is capped at 100 users); add
redirect URIs `https://<app>/api/integrations/google-calendar/callback` and
`http://localhost:3001/api/integrations/google-calendar/callback`; set
`GOOGLE_CLIENT_ID` / `GOOGLE_CLIENT_SECRET` where the app runs.

## UI split (4 Dec): data the screens read

Slice 2 (Fathom, server) provides; the UI slice renders. Shapes are JSON.

- `GET /api/crm/meetings?from&to` → `{ meetings: AgendaMeeting[] }`, AgendaMeeting
  (`src/lib/crm/meetingsAgendaRules.ts`) gains: `provider` ('calcom' |
  'google_calendar'), `title` (calendar event title, else null), `meetingUrl`
  (join link), `calendarUrl` (Google event htmlLink), `recordingId`,
  `recordingUrl` (Fathom share_url), `outcomeSource` ('person'|'fathom'|null),
  `pipelineName`, `ownerUserId`, `organizerEmail`.
- `GET /api/meetings/unmatched?includeHistorical=1` → pending calendar events
  (shape in `src/lib/meetings/types.ts`), plus the existing add-lead / ignore.
- `GET /api/crm/records/:id/calls` → `{ recordings: [{ id, title, startedAt,
  endedAt, shareUrl, summaryMarkdown, actionItems: [{ description,
  assigneeEmail, completed, playbackUrl }], crmMeetingId }], earlierMeetings:
  [{ id, title, startAt, endAt, calendarUrl, meetingUrl, attendees: [{ email,
  name }] }] }` (earlierMeetings = historical calendar events of the person).
- `/api/crm/actions` rows gain `lastMeeting: { startAt, outcome, recordingUrl }
  | null` beside the existing `nextMeeting`.
