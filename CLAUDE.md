# AgentSDR_v2

## TypeScript, not JavaScript

Write all new code in TypeScript (`.ts` / `.tsx`). Do not add new `.js` or `.mjs`
files, including one-off tooling — a throwaway script tends not to stay
throwaway, and untyped code that touches the database is where schema drift
hides.

This applies to `scripts/` too. The existing files there are plain `.js` for
historical reasons; new migrations should be `.ts`, run with `bun run`.

`npx tsc --noEmit` must pass before anything is committed.

## `scripts/` is database migration history

`scripts/*.js` are **not** application logic and nothing in `src/` imports them.
They are one-shot migrations, run by hand (`node scripts/<name>.js`) against the
live Postgres, each loading `.env.local` and connecting via `DATABASE_URL`.

They matter more than their "scratch script" appearance suggests: `drizzle.config.ts`
declares `out: "./drizzle"`, but **no `drizzle/` directory exists** — no generated
migrations have ever been committed. So these files are the only written record of
how the schema was built, and the only reproducible path to a fresh database.

Do not delete them as dead code. Conventions:

- Guard DDL with `IF NOT EXISTS` / `IF EXISTS` so re-running is safe.
- Seed scripts should UPSERT, not blind-INSERT.
- Adding a column means updating both the migration and the matching Drizzle
  schema in `src/lib/**/schema.ts` — they are kept in sync by hand.

Longer term this should move to real Drizzle migrations; until then, treat
`scripts/` as the source of truth for schema history.

## Schema layout

Drizzle table definitions live in domain-scoped files, not one central schema:

- `src/lib/schema.ts` — the entry point `drizzle.config.ts` points at
- `src/lib/outreach/schema.ts` — campaigns, leads, mailboxes, emails
- `src/lib/crm/schema.ts` — CRM workflow, conversations, sequences, and knowledge
- `src/lib/inbox/schema.ts` — Master Inbox and inbound-delivery diagnostics
- `src/lib/qualification/schema.ts` — domain qualification
- `src/lib/calls/schema.ts` — WhatsApp calls placed from the app (`call_sessions`)
- `src/lib/scheduler/schema.ts` — the in-process scheduler's slot claims
  (`scheduled_job_runs`, platform-wide; see `src/lib/scheduler/`)
- `src/lib/publicApi/schema.ts` - API keys for the public API (`api_keys`)
- `src/lib/meetings/schema.ts` — each person's Google / Outlook Calendar / Fathom
  connection, calendar events, recorded calls (see "Meetings and calls")
- `src/lib/auth/schema.ts` — Better Auth: users, sessions, accounts,
  verifications, organizations, members, invitations, teams, team_members

## Multi-tenancy: everything belongs to an organization

AgentSDR is multi-tenant. People sign in with Better Auth (email + password,
verified; Google when `GOOGLE_CLIENT_ID/SECRET` are set; auth mail through
Resend) and work inside an **organization** (roles owner / admin / member;
teams group people but do not scope data). Every piece of business data
belongs to exactly one organization. Read `docs/multi-tenancy/conventions.md`
before touching any query — it is the rulebook; `plan.md` beside it is the
history of the migration.

The non-negotiables:

- **Every entry point opens the organization scope once.** Routes:
  `withOrgContext(request, fn)` (or `requireCrmMutationContext` +
  `runInOrganization`). Server pages: `requirePageOrgContext()`. Workers,
  cron routes, webhooks and token links resolve the organization *from the
  data* (mailbox, Unipile account, call session, grid table, job row) and
  run each item in `runInOrganization(item.organizationId, …)`.
- **Every query on a scoped table filters by organization**: `inOrg(table)`
  in Drizzle, `organization_id = ${currentOrganizationId()}` in raw SQL,
  inherited tables through their scoped parent. Inserts set
  `organizationId` (TypeScript enforces it; the database has no default).
  Fetch-by-id of another organization's row is a 404.
- **It fails closed.** `currentOrganizationId()` outside a scope throws —
  never "default" to some organization.
- **A new table must be classified** in `src/lib/tenancy/registry.ts`
  (scoped / inherited / global) and, if scoped, created with
  `organization_id uuid NOT NULL REFERENCES organizations(id)`.
  `bun run scripts/check-organization-scope.ts --contract` fails on any
  unclassified table, missing column, invalid key or index.
- **Uniques are per organization** (email, domain, pipeline name, integration
  key, …) except provider identities (Unipile account, LinkedIn id, Gmail
  mailbox, provider message ids), which stay global because inbound webhooks
  find their organization through them.
- **Prove isolation after changing data access**: start a server on a
  disposable local copy and run `BASE_URL=… bun run --conditions=react-server
  scripts/e2e/tenancy-isolation.ts` — a second organization must see,
  change and count nothing of the first (it refuses to run against a
  non-local DATABASE_URL).

Settings that used to mean "the workspace" — platform integrations,
OpenRouter BYOK, AI and enrichment connections, the default CRM pipeline
(`ensureCrmDefaults()`), sequences, knowledge, lead categories, custom lead
fields — are per organization, created lazily on first use. Members can use
the product; owners and admins also manage integrations, AI settings,
members and teams (`requirePermission`, `src/lib/auth/permissions.ts`).
LinkedIn `JobRun`/`JobLog` are platform-wide (the cron covers every
organization), so only the **platform operator** — an owner or admin of the
initial organization (`metadata.initial`) — sees them (`isPlatformOperator`).

## Outreach merge fields

Lead columns beyond Email / First Name / Last Name / Name / Company are not
dropped on import. `src/lib/outreach/leadImport.ts` camelCases each unrecognized
CSV/XLSX header (`"Job Title"` → `jobTitle`) into the lead's `customFields` JSON,
and `src/lib/outreach/scheduler.ts` resolves any leftover `{{key}}` against it
case-insensitively. Unmatched tokens resolve to `""`, the same as a missing
first name.

## Platform integrations, not env

Unipile, Google Workspace (Gmail service account), Microsoft 365 (the
organization's own Entra app), Cloudflare R2, for
calling GoLogin and Cal.com, and Langfuse (prompts and tracing) are connected
**per organization** from the Connection page of the channel each
powers (Settings → Email / LinkedIn / WhatsApp; Langfuse on Settings → AI
provider), never from env — there is no env fallback. `src/lib/platform/` owns them: `catalog.ts` (client-safe fields),
`credentials.ts` (`getPlatformCredentials` / `requirePlatformCredentials` /
`isPlatformConnected`), `verify.ts` (one live call before saving).

Each is one row per organization in `grid_providers` keyed `platform-<key>`
(unique per organization), its credentials encrypted in
`grid_provider_credentials` like every other integration. Reads are cached
30 s per process, keyed by (organization, platform), so a change reaches
other instances within that window. Unipile webhook URLs carry `org=`; a
webhook's secret is checked against the organization the payload's account
belongs to.

A feature works only while its integration is connected: background jobs
return early, user-facing routes answer 409 (`PlatformNotConnectedError`),
and pages wrap in `RequiresPlatform`, which shows a Connect prompt. New code
that calls one of these services must do the same — never read its keys
from `process.env`.

Env keeps only what is needed before the database can be read or decrypted
(`DATABASE_URL`, `BETTER_AUTH_*`, `INTEGRATION_CREDENTIALS_KEY`), platform
infrastructure shared by every organization (`RESEND_API_KEY`,
`AUTH_EMAIL_FROM`, `GOOGLE_CLIENT_ID/SECRET` for sign-in), public URLs,
cron secrets and tuning knobs. Two deliberate exceptions:

- Prospecting's domain qualification reads `APOLLO_API_KEY` (a master key).
  It is not an integration because that section is slated for removal;
  Apollo for tables is a separate, per-table enrichment connection.
- The table HTTP column's `authEnvVar` calls an API the user names, and
  reads the secret from an env var the user names. The name must start with
  `GRID_HTTP_SECRET_` (checked when the column is saved and again when it
  runs), so a member cannot point it at `DATABASE_URL` or
  `INTEGRATION_CREDENTIALS_KEY`. The call itself refuses loopback, private,
  link-local and CGNAT addresses (resolved, redirects re-checked) unless
  `GRID_HTTP_ALLOW_PRIVATE=true`; see `src/lib/grid/runners/http.ts`.

`scripts/migrate-env-to-integrations.ts` copied an existing env setup into
the store once (verifying each; Langfuse's old `LANGFUSE_*` keys too); keep
it as the record of that move.

## The public API: API keys, not sessions

`/api/v1/*` is for other applications, not the UI (`docs/api.mdx`). It is
public in `proxy.ts`, so every route there starts with `withApiKey()`
(`src/lib/publicApi/http.ts`), which finds the organization from the key and
runs the handler in `runInOrganization`; never add one that doesn't. Keys
are `api_keys` rows (Settings, API keys; the integrations permission),
stored as a SHA-256 hash and shown once. A route reuses the app's own lib
functions rather than its own copy of the rules: leads go through
`importRowsForCampaign` (the sheet import's duplicate and suppression
checks), a stop through `stopCampaignLeads` (`sequence_completed`, not
suppression). Keep request parsing pure in `requests.ts`, with tests.

## The MCP server: AI assistants work the app

`/api/mcp` (public in `proxy.ts`) is an MCP server (Streamable HTTP,
stateless, `@modelcontextprotocol/server` v2) so Claude, Claude Code or any
MCP client can do a rep's work; `docs/mcp.mdx` is the user guide, Settings →
AI assistants the connect page. Two ways in, both resolving ONE organization
(`src/lib/mcp/caller.ts`):

- **OAuth** — this app is the authorization server (`@better-auth/mcp` +
  `cimd` + `jwt` in `src/lib/auth/server.ts`; tables `jwks`, `oauth_*`,
  `scripts/create-oauth-provider-tables.ts`). The organization is chosen at
  sign-in (`/oauth/organization`), stored as the consent's `referenceId` and
  carried in the token's `organization_id` claim. Every request re-checks the
  membership AND that the consent still exists, so Disconnect is immediate.
  Discovery lives at root `/.well-known/*` routes because Better Auth is
  mounted under `/api/auth`.
- **API key** (`Bearer asdr_…`) for headless clients; acts as the organization.

Both carry **scopes** (`src/lib/publicApi/scopes.ts`, one registry for MCP
and `/api/v1`): `crm:read` / `crm:write` / `crm:send` (+ `campaigns:*` for
the REST API). The person can withhold scopes on the consent screen; API keys
store theirs in `api_keys.scopes` (NULL = all, for old keys). Each tool names
its scope (`CRM_TOOL_SCOPES`); the per-request server lists only the tools
the caller may use and `run()` re-checks.

Tools live in `src/lib/mcp/tools/<area>.ts`, named `<area>_<verb>`, and call
the same lib functions the app's routes call inside `runInOrganization`,
never their own copy of the rules. Each returns compact JSON (ids needed for
the next call beside what they act on; long text cut with a stated limit)
and turns failures into `isError` results the model can act on. Actions are
attributed via `actorRef` = "<name> via AI assistant". Sending must stay its
own scope and tool, annotated destructive/open-world.

The MCP should cover every Action required group (Dec 2026): `crm.ts` holds
the queue, record, draft, stage and task tools; `crmActions.ts` the rest —
meeting answers (only on the user's word, never from a recording), referrals
(start is `crm:send`), the WhatsApp group (`crm:send`), owner, uncertain
sends, pause/resume/skip. Shared plumbing (`run`, scope check, errors) is in
`tools/runtime.ts`. A new queue group or record-page feature needs its MCP
read (in `shapeAction` / `crm_get_record`) and action, and a line in
`docs/mcp.mdx`.

The JWT signing key in `jwks` is encrypted with `BETTER_AUTH_SECRET`. The
local dev server has its own secret but the production database, so OAuth
tested locally leaves a key production cannot read: delete the `jwks` and
`oauth_*` rows a local test created before production issues tokens.

## Prompts live in Langfuse, and every AI call is traced

Langfuse is an optional platform integration **per organization**
(`langfuse`: host, public and secret key; Settings → AI provider, under
OpenRouter). An organization that connects its project gets its prompts from
there and its traces sent there; one that has not — or code running outside
an organization scope — uses the copies in code and traces nothing. Our own
is self-hosted `fuse.kandid.ai`, server v3, so the `@langfuse/*` SDK is
pinned to v5 (v6 needs a v4 server). There are no `LANGFUSE_*` keys in env.

Every prompt AgentSDR writes itself is a Langfuse prompt.
`src/lib/prompts/registry.ts` lists them by name (`<area>/<what>`, e.g.
`calls/agent-system`, `crm/draft-system`) with the copy in code, which is
what saving the integration uploads to the project (only the missing ones,
labelled production; `src/lib/observability/langfusePrompts.ts`), what
`scripts/seed-langfuse-prompts.ts --org <id>` syncs (`--update` pushes a
changed copy as a new production version, `--check` lists differences) and
what a call uses when Langfuse is unconnected or unreachable (tests always).
Templates use `{{variable}}` plus `{{#flag}}…{{/flag}}` / `{{^flag}}…{{/flag}}`
sections (`src/lib/prompts/template.ts`), so wording stays in Langfuse and
code only computes values. What organizations write (CRM and calling
instructions, knowledge, campaign instructions) stays in the database and
reaches a prompt as a variable. Never write prompt text inline in a feature:
add it to the registry and read it with `getPrompt` / `getPromptTemplate`
(`src/lib/observability/langfuse.ts`: one client per organization, 60 s
cache). Anything that caches a result built from a prompt must key it by
organization.

Every model call is wrapped in `traceGeneration` (input, prompt versions,
model, output, tokens, errors; tagged with the organization as
`userId: org:<id>`). OpenRouter's structured calls trace at
`completeStructuredWithOpenRouter`. A phone call is a Langfuse session keyed
by the call id: `call-agent-setup` (the full system prompt, at the token
mint), `call-conversation` (every turn, reply gaps, call notes, outcome —
`src/lib/calls/callTrace.ts`, when the worker posts the timeline) and its
transcription. One OpenTelemetry provider serves the process; its processor
(`src/lib/observability/langfuseRouting.ts`) routes each span to its
organization's own `LangfuseSpanProcessor` by the `agentsdr.organization_id`
it carries, and drops spans of organizations without Langfuse. Env keeps only
`LANGFUSE_TRACING=off` (stops traces for every organization — they hold lead
names and transcripts — and keeps prompts) and `LANGFUSE_TRACING_ENVIRONMENT`.
Tests and the public demo never reach Langfuse. Tracing must never break a
call: failures are logged and swallowed.

## Data mining: OpenLeads stays a separate program

`/data-mining` finds leads through OpenLeads (`docs/leads/data-mining.mdx`;
code in `src/lib/dataMining/`). OpenLeads is AGPL and AgentSDR is MIT: talk to
it over HTTP only, and never copy its code here. `OPENLEADS_URL` is env, not a
platform integration, on purpose: it has no sign-in, one workspace shared by
every organization, and a private address that a member-typed URL must never
reach. So send it nothing that identifies an organization and never show what
its workspace has saved. Paid lookups need `OPENLEADS_PAID_FILL=true` as well
as the person's choice (`no_fill` is always sent). An import adds new people
only and leaves existing ones untouched.

## Campaign priority: which campaign an account works first

Email, LinkedIn and WhatsApp campaigns have a `priority` (urgent / high /
medium / low, default medium; `scripts/add-campaign-priority.ts`), defined
once in `src/lib/campaigns/priority.ts`. A sending account takes its next
lead from the highest-priority campaign that has one due and reaches a lower
one only when every higher one has nothing due; within a priority each
engine keeps its old order. On email and WhatsApp priority outranks
follow-ups-first (an Urgent first message beats a Low follow-up); LinkedIn
orders each of its separate batches (invitations, lookups, each follow-up
stage) by it. SQL orders through `campaignPriorityRankSql` (never the text:
alphabetically "high" < "low"); the email queue plans through
`planMailboxQueues`. Email's queue is built once a morning, so an Urgent or
High campaign that gets leads, starts or is raised rebuilds the
organization's queue a minute later (`src/lib/outreach/queueRefresh.ts`;
production only, never a second daily allowance). The standing "Referral"
campaigns (`scripts/create-referral-campaigns.ts`) are Urgent.
`scripts/e2e/campaign-priority.ts` and `campaign-priority-api.ts` prove it on
a disposable database.

## Sending rules, not constants

Operational numbers — emails a day, send gaps, sending hours, LinkedIn
invitations and run sizes, WhatsApp warm-up and new chats a day, the default
phone country — are per-organization **Sending rules**, declared once in
`src/lib/channels/rules.ts` (client-safe: default, hard min/max, a `safe`
edge past which the page warns). Stored in `channel_settings` (one row per
organization and channel, only the keys that differ from the default), read
through `channelRules(channel)` in `rules.server.ts` (cached 30 s). Resolution
is account override → organization rule → default; the overrides are
`"LinkedInAccount"."dailyInviteLimit"`, `whatsapp_accounts.new_chats_per_day`
and the mailbox's own `daily_send_limit`. The settings form is generated from
the registry, so a new limit is a registry entry plus the engine reading it —
never a new constant or env var.

The `WHATSAPP_*` constants in `src/lib/whatsapp/contract.ts` remain only as
the defaults the extension shows (and agentsdr.ai, which copies this file) (that file must stay
import-free); `rules.test.ts` keeps them equal to the registry.

## CRM follow-ups: chase each lead until they move up a stage or say stop

A reply's AI classification always applies (`replyClassificationDecision`,
`src/lib/crm/stateMachine.ts`; call transcripts keep the stricter
`classificationApplicationDecision`), and its stage's sequence drafts the
immediate reply. The rep may change the stage, then sends the reply from the
CRM — AI draft or their own. That send (or confirming the stage after it)
starts the stage's follow-ups; a reply typed outside AgentSDR does not.

**Send and close** (Dec 2026): when the conversation is over (a last
thank-you, a final no), the person picks "Send and close" instead of Send,
with the usual close outcome + reason. The send route and the MCP
`crm_send_draft` take an optional `close`; `closeAfterSend`
(`src/lib/crm/sendAndClose.ts`) closes the record once the message is
definitely sent, which stops the follow-ups the send started. A close that
fails after the send is reported, never thrown. The person decides, never
the AI; the MCP refuses it on an interested lead, like `crm_close_record`.

A sequence with **Send follow-ups automatically** (`crm_sequences.
auto_send_follow_ups`, off by default) hands its follow-up drafts to
`src/lib/crm/autoFollowUps.ts` (`crm_drafts.auto_send_at`) instead of Action
required. The platform job `crm-auto-follow-ups` (every 5 min, production
only, `PAUSE_CRM_AUTOSEND`) sends at most one per sending account per run,
oldest first, through `sendDraft` with sender `system`, and only inside the
account's hours and its `crmFollowUpGapMinutes` Sending rule (default 30).
Email follow-ups share the mailbox's gap and daily limit with campaigns, and
the campaign scheduler yields a mailbox's turn to a waiting follow-up. A draft
the sender cannot send within 48 h, or that a person takes over ("Review
before sending"), goes to Action required like any other.

The immediate reply is a person's unless its sequence has **Send the
immediate reply automatically** (`crm_sequences.auto_send_reply`, off by
default): then a reply draft that answers the latest inbound on an *applied*
classification gets `auto_send_at` = drafted + `AUTO_REPLY_HOLD_MS` (15 min,
`autoFollowUpRules.ts`) and the same sender takes it; a classification held
for review keeps it on a person's desk.

**Never idle.** `crm_sequences.then_sequence_id` names what follows when a
run's steps run out (or a stage has no follow-ups): the record continues with
that sequence from its first follow-up instead of going idle
(`continueWithThenSequenceInTransaction`, `sequences.ts`; in a savepoint, so
a failure costs only the chaining). It may name itself — the **Long-term
loop**, one useful touch every 21 days until they reply or say stop. Not for
Do Not Contact, closed or paused records.

**No lead goes quiet** (Dec 2026). Every classified record has a sub-stage:
a stage written with only a category (classifier, UI, MCP, calling) gets the
category's fallback (`src/lib/crm/fallbackStage.ts`: `interested_other`,
held for review; `not_interested_other`; Other's `other`/`uncategorised`;
else the category's only stage), resolved in `setRecordClassificationInTransaction`
and its entry points; an explicit stop lands in `do_not_contact`. The date a
reply names ("mid next week") is kept as `crm_classifications.suggested_next_action_at`
and becomes the next action when we answer (`send.ts`, `leadNamedFollowUp.ts`;
a sooner follow-up moves to it; out-of-office keeps its own flow).

**Each stage says what happens when nothing is left to do** (Dec 2026).
Sequences are only the planned messages. Every stage (Settings → Lead
categories, one row each: Sequence | "When nothing is pending": [Close / Bring
back to me / Long-term loop] after [N] days) has `crm_subcategories.when_quiet`
(🔴 `close`, 🟡 `bring_back`, 🟢 `loop`) and `quiet_after_days`. Do Not
Contact closes (the loop never starts for a Do Not Contact person); an
out-of-office notice is not an unanswered reply, and the return day it names
(the classification's `suggested_next_action_at`) counts as planned. Once
nothing is planned (no due date, task, open draft, active run, upcoming
meeting) and nothing has happened (our message, their reply, a stage change)
for N days: `bring_back` puts the lead in Action required (group `next_step`,
`crmNoReplyNeedsNextStepSql`, the row saying why via `nextStepWhyLabel`:
"All N follow-ups sent · last on …", "They replied on … · nobody answered",
"No follow-ups for this stage", "Nothing for N days in …"); `close` and `loop`
are the job `crm-nothing-left` (`src/lib/crm/finishedClose.ts`, every 15 min,
production only, `PAUSE_CRM_AUTOCLOSE`): lost / "No response" with a
`record.auto_closed` event, or the organization's Long-term loop sequence
(template marker `long_term_loop`, else by name) from its first follow-up
(`startSequenceFollowUpsInTransaction`). A lead whose reply nobody answered
always comes back, whatever the stage says. `crm_sequences.then_sequence_id`
and `finish_action` are retired (cleared; never set) and "Flag as stuck"
(`stale_after_days`) is gone; the stage dialog holds only Tasks. MCP list
items carry `followUps` (sent / total / last sent / the stage's
`whenFinished`) and `whyInQueue`; the MCP cannot close an Interested lead.
Sequences are listed grouped by the category of the stages they serve.
Migrations: `scripts/add-crm-fallback-stages-and-lead-dates.ts`,
`scripts/add-crm-sequence-finish-action.ts`, `scripts/add-crm-stage-when-quiet.ts`.

**Meetings** (`src/lib/crm/meetings.ts`, table `crm_meetings`). A draft may
carry `{{booking_link}}`; `sendDraft` replaces it with the record's own
Cal.com link (`crm_settings.booking_url` + a 5-character
`crm_records.booking_code` in `metadata[c]`, longer than AI-campaign codes so
they never collide) and counts the send (`booking_link_sent_count`). A plain link to the same
Cal.com user or team pasted instead gets the code too (`codePlainBookingLinks`,
`bookingLinkToken.ts`); an already-coded link is left alone. The Cal.com
webhook (`/api/webhooks/calcom`, after the AI-campaign handling) matches a
booking to a record by that code, the booking's uid, an AI-campaign code's
person, or the attendee's email; it books or moves the open meeting and
moves the stage to `meeting_booked` (reply drafted); a cancellation goes back
to `meeting_requested`. A step with `timing = 'before_meeting'` is due that
long before the open meeting starts (`stepTiming.ts`; skipped with no meeting
or when its time has passed; re-timed by `rescheduleMeetingStepsInTransaction`).
Once a meeting's end passes with no answer, the record is in Action required
as "What happened in the meeting?" (`meeting_outcome` group) and in Meetings →
Needs an answer. **Nothing about a finished meeting is assumed**
(`docs/crm/meeting-answers-plan.md`): only a person answers, through
`answerMeeting` (`src/lib/crm/meetingAnswer.ts`; the contract and the answer →
stage table are in `meetingAnswerRules.ts`). The answers are No-show,
Rescheduled, Not interested (close as lost), Not interested right now (Pre-demo,
follow-up date), Interested not decided, Will install, and App installed
(Onboarding, where every stage offers "Create WhatsApp group" until one exists).
On a later call with a lead past Pre-demo, "Moved to the next step" is offered
too: the next ranked stage of its own pipeline (`findNextStage`). The
Onboarding ladder is App installed (Meta connected) → Trial page created →
Trial page shared → Plan approved (trial) → One-week results shared →
Converted (`scripts/reshape-onboarding-ladder.ts`). Each answer
moves or closes the lead and adds its tasks and the person's next steps.
"Rescheduled" closes the meeting until its calendar event moves (`reopen`).
Stage keys are looked up by key, in the lead's own pipeline first; a no-show of
a lead already further along keeps its stage.

**Case study link** (`src/lib/crm/caseStudyLink.ts`, pure half `caseStudyLinkToken.ts`).
A draft may carry `{{case_study_link}}`; `sendDraft` replaces it (right after the
booking link) with `crm_settings.case_study_url` (inherited per pipeline like
`booking_url`; Settings, "Case study page") plus `?c=<the record's booking code>`
— the SAME code `{{booking_link}}` uses. The public page (kandid.ai/dynamic-storefront)
passes `c` into its Cal.com links as `metadata[c]`, so the existing Cal.com
webhook matching books the record with no webhook change. A plain link to the
page pasted by hand gets the code too. A send whose body links the page with the
record's code counts in `crm_records.case_study_link_sent_count` /
`case_study_link_first_sent_at`. The draft prompt names the token when a page is
set (`case_study_link` flag in `crm/draft-system`). Migration:
`scripts/add-crm-case-study-link.ts`.

**Booking a time named in the thread** (`src/lib/crm/calendar.ts`,
`calendar.server.ts`). With the Cal.com integration's API key and a booking
page, every draft is shown the event type's real free times for 10 days
(`calendar` in the context; never fails a draft — Cal.com down means no
calendar). When the person proposes, accepts, moves or cancels a time, the
writer answers from them and returns `meeting` ({book|reschedule|cancel,
"YYYY-MM-DD HH:mm"}); the server keeps it only if it is one of the free starts
shown (`crm_drafts.meeting_action`, `scripts/add-crm-draft-meeting-action.ts`),
and books through Cal.com's API in `sendDraft` BEFORE the message goes out —
a refusal (slot taken) throws and sends nothing; a claim keeps a retried send
from booking twice. The event type requires an email, so a lead without one
is asked for it first. The meeting row is written at booking (Cal.com's own
webhook then finds it done), the stage moves after the send with follow-ups
only (`moveRecordAfterSentMeeting`), since the sent message was the reply.
`{{meeting_link}}` becomes the booking's join link. The draft shows "Sending
this books …" with "Don't book"; `/crm/meetings` lists every meeting, and rows
carry an upcoming-meeting badge.

**The template** (`src/lib/crm/followUpTemplate.ts`): a new organization's
pipeline is seeded with the ladder Interested → Meeting Booked → Meeting Done
→ Pilot → Customer (+ No-show) and a sequence per stage chained into the
Long-term loop. `scripts/apply-crm-follow-up-template.ts` (dry run unless
`--apply`; `--loop-existing` chains existing interested-stage sequences)
brings an existing organization up to it without replacing its assignments.

**A hand-off to a new point of contact** (email only,
`src/lib/crm/draftRecipients.ts`). When the thread hands us to someone else
(introduced, copied in, or an address given), the draft writer names them in
`addressTo`; the draft is then To the new contact with the Person in Cc
(`crm_drafts.to_email` / `cc_emails`, `scripts/add-crm-draft-recipients.ts`),
and `sendDraft` sends with them. An address is believed only if it appears
in the conversation the writer was shown. Follow-ups keep going where our
last message went. The record stays the Person's; the new contact's replies
on the thread attach to it (`replyBridge.ts`). Both draft editors show To/Cc.

**Call requested** (`src/lib/crm/callRequested.ts` pure, `.server.ts` the
hook). A reply that asks us to phone them or gives their own number lands in
the `call_requested` sub-stage (its classification guidance is stage data:
stock in `defaults.ts`, for an existing organization
`scripts/set-call-requested-guidance.ts --org <id> [--apply]`; rank-equal to
Meeting Requested, so a record further up is not moved back). Entering it on
ANY path (`stageHooks.ts`, after the stage's tasks exist) cancels the
record's sequence runs and auto-send times (the stage has no sequence; the
usual reply draft still goes to a person), saves the first number in their
reply (organization's default phone country; never overwrites a different
`people.phone`; `person.phone_found`), fills the stage task "Call them" (due
15 min, a `crm_stage_tasks` definition) with a tel: link and their words, and
— unless a person made the move — emails the record owner, else the
pipeline's default owner, else owners/admins (`sendAuthEmail`, Resend), at
most once per record per 12 h (`alert.call_requested`; sent after commit by an
in-process timer, production only unless `CRM_CALL_ALERTS=on`, `=off` stops
it). Action required labels the row "Call requested — call <number>".

**Referrals** (`src/lib/crm/referrals.ts`, `crm_referrals`): people a
reply points us to, read out after classification and shown in Action
required ("Referral to review") and on the record. Approving one enrolls the
person in the chosen campaign per channel (the standing Urgent "Referral"
campaigns, `scripts/create-referral-campaigns.ts`); from there the campaign
sends every step on its own. For email the box offers, when possible: the
mailbox that emailed the referrer (a pinned pending `outreach_leads.mailbox_id`),
replying on the referrer's own Gmail thread (`outreach_leads.reply_thread`:
every step keeps its subject and thread, strictly that mailbox) and copying
the referrer on every step in Cc or Bcc (`cc_emails` / `bcc_emails`); never
the thread or a copy for an anonymous referral. Approving also ends the
referrer's "ask for the contact" follow-ups, and so does dismissing the
last pending one (`ASK_FOR_CONTACT_STAGE_KEYS`, `referralRules.ts`; keys must
be the live ones). A contact repeated or completed in a later message fills in
the pending referral instead of making a copy, and one already decided is not
re-raised (`matchExistingReferral`). A provider thread holds one CRM
conversation per PERSON (`crm_conversations_provider_thread_person_uq`), so
the referred person's replies on the referrer's thread land on their own
record (`replyBridge.ts` senderOwnsThread), with the campaign's emails beside
them, and stop their outreach; a colleague merely copied in still joins the
lead's conversation. `scripts/e2e/referral-campaign-thread.ts`
proves it.

A reply that copies in or names several people has one referral each.
Starting one can start the others with the same campaigns and email
settings ("Start outreach to all N", on by default; `referralStartFor`
in `referralTypes.ts` trims the choice to what each allows, and a
name-only one stays pending). The Action required row reads "Referral:
<name> +N".

A referring reply still gets its own reply draft, TO THE REFERRER, shown
under the referral box in Action required. Referrals are read before the
classification commits (`handlers.ts`), so the immediate reply's prompt gets
`referrals` (`draftReferrals.ts`, via `withDraftReferrals` in `drafts.ts`):
who was referred, what we know and what is `missing` (email / phone). The
writer thanks them, asks only for what is missing, and does not address the
referred person (the campaign does) unless they are copied in on the thread.

**"Not me" replies** (`src/lib/crm/wrongPersonStages.ts`, Dec 2026) land by
what the person will do, because each needs different follow-ups: Connected
to Different POC (named someone, even a first name: the referral flow), Will
Share Contact (`will_share_contact`: offered or promised a contact; reply, two
light reminders, then back to a person), Can't Help (key
`did_not_connect_to_different_poc`: doesn't know, can't or won't share; one
message, never pushed) and Left Company. Stage data, applied by
`scripts/apply-crm-wrong-person-stages.ts --org <id> [--apply]`.

**Several pipelines, owners, tasks** (`docs/crm/multi-pipeline-plan.md`).
An organization has ordered pipelines (`crm_pipelines.position`); replies land
in the default one. A person's ONE record moves between pipelines as the same
row (`moveRecordToPipelineInTransaction`, `record.pipeline_moved`); events keep
the pipeline they were written under. Anything that looks up "the person's
record" without a pipeline finds it in any pipeline (`findPersonCrmRecord`,
`upsertCrmRecord`) — never assume the default pipeline. A stage may hand off
(`crm_subcategories.handoff_subcategory_id`, one hop): every stage write calls
`afterStageWrittenInTransaction` before its own restart, and a hand-off's
restart wins. `ai_moves_stages = false` makes a pipeline human-run: the AI
still classifies and drafts, but never changes the stage there. Settings fall
back field by field to the default pipeline (`loadPipelineSettingsInTransaction`).
Records have an owner (`owner_user_id`; a pipeline's `default_owner_user_id`
on entry). Rep tasks are `crm_record_tasks`, not sequence steps (a reply would
cancel those): stage definitions (`crm_stage_tasks`) are created on entering
the stage (`stageHooks.ts`) and cancelled on leaving it, close or Do Not
Contact; a due task is the Action required group `task` (there is no Tasks
page: one queue; "Mark done" on a row's next step takes an optional "What
happened?" note, kept on the `task.completed` event). Closing needs an
outcome + reason (`closeReasons.ts`). `scripts/apply-crm-pipeline-template.ts`
sets up Pre-demo → Onboarding → Customers for an organization.

**Deal fields and days in stage** (docs/crm/deal-fields-plan.md). An
organization's own record fields live in `crm_record_fields` (their own
registry, NOT the lead columns one): key `x_<slug>` (immutable), type
text / long_text / number / money / date / url / select, `pipeline_ids`
(null = all), and for dates `fill_on_stage_id` (today on entering that stage
when empty, `stageHooks.ts`). Values are `crm_records.custom` (jsonb), written
only through `setRecordFieldValues` (`dealFields.server.ts`): every key must
match the registry and every value its type (`dealFields.ts`, pure, tested).
`crm_records.stage_entered_at` is set by every stage write's own UPDATE
(`stageEnteredAtOnWrite`; a pipeline move sets it outright) — a new stage
write must do the same. `crm_subcategories.stale_after_days` puts a record
past it, with no open task due later, in the Action required group `stuck`
("Stuck in <stage> for N days", `crmStuckSql`, after `task`). Funnel list
columns `inStage` and `field:<key>`; MCP `crm_update_fields`.
`scripts/add-crm-deal-fields.ts` is the migration,
`scripts/apply-crm-deal-fields-template.ts` Kandid's fields and limits.

An **out-of-office** reply needs no answer and never reaches Action required
(`src/lib/crm/outOfOffice.ts`). Ingest still stops the person's outreach on
arrival, but first writes down what it stopped (`outreach.paused_by_reply`
event: email and WhatsApp campaign enrollments, the record's next CRM
follow-up). When the classifier reads the reply as `out_of_office`, that is
put back: the next message goes out when it was due, or on the return day
the classifier read from the notice (`suggestedNextActionAt`, start of that
day in the organization's time zone) if later. No draft is written. An
out-of-office keeps any stage the record already has. LinkedIn and AI calling
stay stopped. If an earlier reply from the person is still unanswered, the
normal reply flow runs instead.

Every draft (`buildDraftPrompt`, `src/lib/crm/ai/draft.ts`) is told who it
goes out as (`sender`: the sending mailbox's display name or LinkedIn
account's name, `src/lib/crm/draftSender.ts`), `now` in the organization's
time zone, and `sequenceProgress` (step of total, our messages since the
person last wrote). Knowledge reaches it whole: there is no default budget,
because a 2,000-token cap cut the case study and dropped the documents after
it. The system prompt's general rules (write as the sender, no claims of work
not shown in the thread, no promises to send later, confirm a proposed time
instead of sending a booking link, no repeating a follow-up's ask) are not
tied to any stage; stage-specific behaviour belongs in the sequence step's
instructions or the organization's draft instructions.

## Writing styles and tools

`writing_profiles` holds one style per person per organization
(`src/lib/writing/style.ts`, migration `scripts/create-writing-profiles.ts`);
an empty one is deleted. A CRM draft follows the record owner's, else that of
the person who asked for the rewrite, else none: the worker, MCP and an
approver's "request changes" bring no style of their own. The style and mode
are a separate prompt, `writing/style`, appended in code after the
organization's instructions, so an organization that edited `crm/draft-system`
gets it too, and with neither set the prompt is byte-for-byte what it was.

Rewrite, shorten, expand, grammar and "write from notes"
(`src/lib/writing/rewrite.server.ts`, `POST /api/crm/writing/rewrite`) save
nothing: the chosen version goes into the editor, and its own Save or Send
handles revisions and approval. `rewriteProblem` (`tools.ts`) refuses a version
that loses, changes or adds a link, address or `{{token}}`; changed figures are
only pointed out. A reply's subject is never rewritten (threading). Check:
`scripts/e2e/writing-tools.ts`.

**Learning from sent messages** (`src/lib/writing/learning.ts`,
`learning.server.ts`; migration
`scripts/create-writing-templates-and-learning.ts`). After a send is recorded,
`learnFromSentDraft` keeps the message in `writing_learned_messages`. It never
throws: the message has already gone out. Rules for changes here:

- It teaches whoever wrote the text, `crm_drafts.edited_by_user_id`, which only
  signed-in routes set (`editedByUserId` on `updateDraft` /
  `createManualDraft`); MCP leaves it out. Never the reviewer who approved it.
- `hideDetails` removes the customer's details BEFORE storing. What is stored
  reaches other customers' prompts, so nothing may be kept unmasked. A draft or
  rewrite containing one of its marks (`‹name›`) is refused.
- It reaches the writer as its own prompt, `writing/learned`, after
  `writing/style`; with nothing learned the prompt is unchanged. It is never
  part of `loadWritingProfile`, which the settings form reads and saves.

**Templates** (`templates.ts`, `templates.server.ts`, `writing_templates`):
private to the author unless `shared`. Name and company fields are filled in in
the editor (`TemplatePicker`), links by `sendDraft`; `assertTemplateFieldsFilled`
refuses a message with a name or company field left in it, before any meeting
is booked. An editor whose messages skip
`sendDraft` passes `linksFilledIn={false}`. Check both with
`scripts/e2e/writing-learning.ts`.

## Inbox: what needs a reply, and conversation summaries

The Master Inbox's "Needs reply" folder and its Overdue and High flags are
computed when read, never stored: `src/lib/inbox/attention.ts` holds the pure
rules (`judgeAttention`), `attention.server.ts` gathers the facts. Rules for
changes here:

- It works without AI. A current summary's urgency moves the score; it never
  decides whether an email needs a reply, because the sender writes that text.
- "Answered" is anything sent to the person on any recorded channel, sent
  after the email and recorded after we had it. A reply typed in Gmail or
  Outlook itself is recorded nowhere; "No reply needed" is the way out.
- A CRM stage is ignored while the record is unclassified, classifying or in
  error: it belongs to an earlier reply.
- Mail a program sent is told by headers when it is fetched
  (`crm_messages.raw.machine`), and by subject, opening line and sender
  (`src/lib/email/machineMail.ts`).
- The reply time is the general sending rule `replyWithinHours`.
- `threadsNeedingReply` judges every candidate in the 60-day window and pages
  afterwards, because the order is not something the database can sort by.

Summaries (`threadSummary.server.ts`, one `inbox_thread_insights` row per
contact) are written only by `POST leads/[id]/summary`; reading a thread never
calls the AI. A row names the newest message it covers, so a new message makes
it stale and a slow answer cannot replace a newer one. Exercise with
`scripts/e2e/inbox-attention.ts`.

The same call returns the conversation's promises (`promises.ts` rules,
`promises.server.ts`; `inbox_thread_insights.promises`, null = never looked
for). A promise is kept only with a quote that is in the named message; who
promised comes from that message's writer, and `due` counts as said only if its
words are in the email (otherwise `suggestedDate`). `mergePromises` keeps what a
person corrected or removed. "Add task" is once per promise, under the row lock.

## Follow-up email after a meeting

`POST /api/meetings/log/:id/follow-up-email` → `draftMeetingFollowUp`
(`src/lib/crm/meetingFollowUp.server.ts`) → `writeMeetingFollowUpDraft`
(`drafts.ts`): a step-less draft with `crm_drafts.meeting_follow_up` (which
meeting, the recap the AI reads, `resumeAt`). Pure rules:
`src/lib/meetings/followUpEmail.ts`. Regenerate reads the stored recap, never
"the latest meeting". The recap leaves out objections, sentiment, decision
makers and suggested stages. `prepareSend` checks suppression and address DNC
for these drafts as it does for a step that switched to email. `resumeAt` puts
back what the lead was waiting for after a send or discard; a failure leaves the
record alone. With a sequence running, sending adopts its current step like any
hand-written draft. Exercise with `scripts/e2e/meeting-follow-up.ts`.

## Approvals: nothing reaches a lead that a reviewer did not read

The general Sending rule `approvalRequired` (off by default) puts a member's
messages in `/crm/approvals` until someone with `approvals:["review"]` (owner,
admin, reviewer) decides. The gate is **inside** the send:
`authorizeSendInTransaction` (`src/lib/crm/approvals.server.ts`), called by
`prepareSend` with the draft and record locked, and `precheckSend` before a
meeting is booked. So `sendDraft` REQUIRES a `sender`: `personSender(ctx)` in a
route, `{ kind: "system" }` only for automatic follow-ups (which pass only an
untouched, revision 1 draft), `{ kind: "assistant" }` over MCP, which is never a
reviewer, whoever it is connected as. Routes behind a Send button call
`sendOrRequestApproval`, which turns the refusal into a request.

An approval is of a **fingerprint** (`approvalFingerprintText`): text, subject,
every address, sending account, thread and meeting. Both the approval and the
send take the recipients from `draftRecipients` (`draftEnvelope.ts`): add
anything new that changes what goes out to `ApprovalContent`, or it can change
after approval. Whatever bumps a draft's revision or discards it calls
`cancelOpenApprovalsInTransaction`.

Anything that reaches a lead WITHOUT a draft (a chat typed directly, starting or
changing a running campaign, an AI call, a WhatsApp group, automatic sending)
starts its route with `requireReviewerWhileApprovalOn(ctx, "...")`. A new one
must too. Pausing stays open to everyone. Prove it with
`scripts/e2e/crm-approvals.ts` on a disposable local database.

## Notifications: the bell

`src/lib/notifications/`: `rules.ts` (pure: kinds, wording, dedupe keys, the
email), `store.server.ts` (every query filters by `user_id` as well as
`inOrg`: a notice is one person's), `approvals.server.ts` (written as an
approval happens), `sweep.server.ts` (the job `notifications`, every 5 min,
`PAUSE_NOTIFICATIONS`). Migration `scripts/create-notifications.ts`. Rules for
changes here:

- The daily briefing (`src/lib/briefing/`) is one notice a day from the same
  job, built with `getToday` as that member. Its notice holds counts only; names
  are in the email. Its kind stays out of `sweepOrganization`'s `kinds`.
- Automations (`src/lib/automations/`, job `automations`, `PAUSE_AUTOMATIONS`)
  may tell a person or add a task. Never add an action that writes to a lead:
  that goes through drafts and approvals. Migration for both:
  `scripts/add-briefing-and-automations.ts`.
- The in-app chat (`src/lib/assistant/`) calls the MCP tools in-process as the
  signed-in person. Only a tool with `readOnlyHint: true` runs without a click;
  the test in `src/lib/mcp/server.test.ts` lists them. The confirm card is built
  by `card.server.ts` from the call and the database, never from the model's
  words. Chats are not stored: a table of them would hold lead data.
- A notice never disturbs what it is about: the approval hooks run after
  commit and swallow their errors.
- One notice per person and `dedupe_key`. The key holds the due time, so work
  moved to a new time is announced again.
- The job lists everything due, however old, because it also takes back unread
  notices that are no longer true (deleted, so work due again is announced
  again); only the last 7 days are announced. Overdue
  replies and email run every third time.
- Whose desk it is: `responsibleMembers` (`src/lib/crm/responsible.ts`), shared
  with the Call requested alert. Never a second copy of that order.
- `emailed_at` is set only after a real send. `noticeMailer` is null without
  Resend, because `sendAuthEmail` then writes the message to the log.

Check with `scripts/e2e/notifications.ts`.

## Email providers: Gmail and Microsoft 365

A sending mailbox is on one provider (`outreach_mailboxes.provider`,
`scripts/add-mailbox-provider.ts`). Send, search Sent and test through
`src/lib/outreach/mail.ts`, which picks `gmail.ts` or `graphMail.ts` by the
mailbox; never call either directly from a feature, and never ask whether
"google" is connected to decide if email works: check the mailbox's provider
(`mailboxNotConnectedReason`) or `connectedMailProviders()`.

Microsoft mail goes out as a draft that is then sent, so its id is known before
anything can leave. An error before the send request means nothing went out; a
5xx or no answer on it is uncertain and is settled from Sent Items
(`sendReconcile.ts`), never re-sent blind. Every Graph request asks for
immutable ids: the message id is the dedupe key.

Gmail pushes new mail. Microsoft inboxes are read by the platform job
`outlook-inbox-sync` (every 2 min, production only), because its push needs a
public address. `last_history_id` is then the time of the newest handled
message; each read overlaps it by ten minutes and skips what
`crm_webhook_events` (source `outlook`) already has. Exchange can give a reply a
new conversation id, so its References decide the thread
(`threadOfReferences`). Prove changes with `scripts/e2e/microsoft-mail.ts`.

## Meetings and calls: Google Calendar, Outlook Calendar and Fathom

Contract: `docs/crm/meetings-integrations-plan.md`; code in `src/lib/meetings/`,
schema `scripts/create-meeting-integrations.ts`. Unlike platform integrations,
these are **per person**: `member_connections` (scoped, unique per org + user
+ provider, credentials encrypted with `credential-crypto.ts`), connected on
Settings → Meetings & calls. Google uses the app's own OAuth client
(`GOOGLE_CLIENT_ID/SECRET`, env like sign-in; `calendar.readonly`, offline):
`/api/integrations/google-calendar/connect` → `/callback` (signed-in, not
public; HMAC state with `BETTER_AUTH_SECRET` + nonce cookie).
Outlook (`outlook_calendar`, migration `scripts/add-outlook-calendar.ts`)
signs each person in to the **organization's own** Entra app, the
`microsoft` platform credentials, with delegated `Calendars.Read`:
`/api/integrations/outlook-calendar/connect` → `/callback`. Its state is
signed for its own purpose, so neither provider's is accepted by the other.

`calendarSync.ts` reads `primary` (singleEvents, showDeleted, 180 days back,
then the sync token; 410 → full sync; `invalid_grant` → status `error`) into
`calendar_events` — platform job `meeting-sync` every 5 min (production only,
`PAUSE_MEETING_SYNC`) and "Sync now" (`POST /api/integrations/sync`).
Both providers hand their events to `calendarEvents.ts`; everything after it
is shared. `outlookSync.ts` has no change feed to follow (Microsoft's covers a
fixed date range), so it reads the whole window (180 days back once, then a
week; 180 ahead) and applies only rows that differ. For Outlook
`calendar_events.google_updated_at` means "applied to the CRM at": null is
retried, and an unchanged event is never applied again, or it would undo a
person's unlink. A meeting missing from a **complete** listing is looked up
before it is cancelled. Microsoft replaces the refresh token on every use:
`replaceOutlookCredentials` stores it only over the one it replaces. Only the
person's own refusal (`needsPersonSignIn`) asks for a reconnect; an expired
app secret or an outage leaves the connection active with a note. Test:
`scripts/e2e/microsoft-calendar.ts`.
`matching.ts`: an event with an outside attendee (domain not a member's;
free-mail always outside) who has not declined matches the person by email,
else by non-free company domain (one with a record first); found and not
historical → the record (created as `first_meeting` if missing) gets the
meeting through the same book / move / cancel core as Cal.com
(`applyCalendarEventToRecordInTransaction`, `src/lib/crm/meetings.ts`).
A Cal.com meeting within 30 min is linked, not doubled, and Cal.com keeps
governing it; the same event on two calendars is one meeting. Historical
(ended before connecting) only remembers the person. Unknown attendees wait
in `review_state = 'pending'` (`/api/meetings/unmatched`, add-lead, ignore).
A lead met only through a meeting (no reply, no stage) is put at Meeting
Booked, even once it ended — the answer moves it (`stageMeetingOnlyRecordInTransaction`
via `src/lib/crm/stageSet.ts`, the same no-reply stage write call-only
records use, so hand-offs follow); a staged record keeps its stage.

Fathom: each person pastes their API key (`POST /api/integrations/fathom`,
verified with `GET /meetings`; `DELETE` disconnects). Connecting registers a
Fathom webhook to `/api/webhooks/fathom?c=<connection id>` (public in
`proxy.ts`; skipped on a localhost origin), keeps its `whsec_` secret in the
encrypted credentials, and backfills 180 days in the background
(`fathomSync.ts`; ≤ 30 heavy requests/min, 429 → Retry-After). The webhook
loads the connection without a scope, verifies the Standard Webhooks
signature, then runs in its organization. `meeting-sync` also reconciles
each Fathom connection hourly (since last sync − 1 day), as does Sync now.
`recordings.ts` upserts `call_recordings` by recording id and processes:
outside invitees only (Fathom's `is_external` + member domains); the CRM
meeting by a shared outside email within 30 min or the same call link, else
the person (matching.ts) and their record; always one `call.recorded`
crm_event (updated, never doubled) and `crm_meetings.recording_id`. A call on
a lead that no booking or event stands for becomes a meeting of its own
(`provider = 'fathom'`, not for history). A recording **never answers** the
meeting and its action items never become tasks on their own: they, and the AI
notes' `suggestedAnswer`, only prefill the answer form (`getMeetingAnswerContext`).
Recordings with only our side on the invite (the lead joined by link) are
listed in Meetings → Not linked to be linked or ignored
(`call_recordings.review_state`). Meetings and Fathom invitees fill a
person's missing name (`fillMissingPersonNames`).

Every CRM draft reads the record's latest recorded meetings (≤ 3: Fathom's
summary without its timestamp links, else the AI notes; ≤ 4k characters
each) as `whatsapp_call` context (`loadRecordedMeetingMessages`,
`src/lib/crm/callHistory.ts`), so a recap after a demo and the follow-ups
after it are written from what was said and agreed. Onboarding's Meeting done
stage (key `demo_done`) gets "Meeting done: recap and next step"
(`scripts/apply-crm-demo-done-sequence.ts`): the recap is drafted the moment
a lead enters the stage, then nudges on the agreed next step, each for a
person to send from Action required.

**There is one "Meeting done", and no "Demo done"** (17 Dec 2026): the
meeting is the demo. Onboarding's first stage keeps the key `demo_done` but
is named "Meeting done"; Pre-demo's old `meeting_done` stage, which only
handed leads off to it, is archived
(`scripts/rename-demo-done-to-meeting-done.ts`; the pipeline template does
the same for a new organization). Never call a stage or label "Demo done";
"Demo requested" stays.

**Meetings log and AI notes** (`docs/crm/meetings-log-plan.md`, schema
`scripts/add-meeting-notes.ts`). `log.ts` is one raw SQL over three kinds of
entry — `ev:` calendar events with an outside attendee, deduped across
calendars by (iCalUID, else Google id) + start; `mt:` CRM meetings no event
stands for; `rec:` recordings matching neither — keyset-paged on (start, entry
id) with per-tab counts (`/api/meetings/log`). `logLinks.ts` links / unlinks
(every copy of the event; recordings via `linkRecordingToRecord`; unlink
cancels a Google meeting made from it and is refused once its outcome is
answered; Cal.com bookings never move). `notes.ts`: on click ("Write notes" /
"Rewrite notes") and by `scripts/generate-meeting-notes.ts`; automatically
after a new recording or on link, since they prefill the meeting's answer
(`MEETING_NOTES_AUTO=off` or `PAUSE_MEETING_NOTES` stops that). Input is Fathom's
summary and action items; the transcript (read once, ≤ 12k characters, in
`transcript_text`) only for a call without a summary. Prompt `meetings/call-notes`, one structured call traced
`meeting-call-notes`; `notesRules.ts` keeps only offered stages (forward /
sideways / hand-off pipeline, never Do Not Contact), known deal fields with
valid values, ≤ 6 steps. Apply: tasks, stage (changeRecordStage /
moveRecordToPipeline / setStageWithoutReply), fields; tracked in
`ai_notes.applied`. A recording folds into its event's row only through
`call_recordings.calendar_event_id`: `recordingEvents.ts` sets it (rule in
`recordingEventRules.ts`: outside email or call link shared, ±30 min, not
cancelled / all-day, ambiguous → nothing) after a recording is processed and
after an event syncs, for recordings with no event and no CRM meeting;
`scripts/link-recordings-to-events.ts` did existing data.

## Drizzle is the only ORM

The LinkedIn subsystem was migrated from Prisma to Drizzle. Prisma is gone —
no client, CLI, or generate step remains.

The 11 LinkedIn tables it created are still live and are now described by
`src/lib/linkedin/schema.ts`, written by introspecting the database rather
than transcribing `schema.prisma` (the two had drifted — see the note at the
top of that file about enum ordering). The archived Prisma migrations and
schema live in `docs/prisma-history/` as the written record of how those
tables were built; nothing there runs.

Two table families share one database:

- **snake_case tables** — this app's originals, `src/lib/**/schema.ts`
- **quoted PascalCase, 11 tables** — the LinkedIn ones,
  `src/lib/linkedin/schema.ts`

`drizzle.config.ts` sets `tablesFilter` to an allowlist (`OWNED_TABLES`) of
the application-owned snake_case tables. The LinkedIn tables are deliberately **excluded**:
drizzle-kit will not diff or manage them, so there is no path by which
`drizzle-kit push` can alter live LinkedIn data. Without the filter,
drizzle-kit sees the unlisted tables as drift and offers to DROP them.

**When you add a snake_case table, add it to `OWNED_TABLES` too**, or
drizzle-kit will not manage it. For a LinkedIn-table change, write a one-shot
migration in `scripts/` and update `src/lib/linkedin/schema.ts` by hand — the
same convention the rest of the schema already follows.

### The lead database is the one exception

`people`, `companies`, `entity_columns` and `import_runs` are scoped by
`organization_id` and are still deliberately **absent** from `OWNED_TABLES`:
they are hand-maintained through `scripts/create-lead-tables.ts` (and the
tenancy scripts), exactly like the LinkedIn tables.

Nothing alters them at runtime any more. Custom lead fields are keys in
`people.custom` / `companies.custom` (jsonb), defined per organization in
`entity_columns` — a key is an immutable `x_<slug>`. Each organization gets
its core registry rows on first use. Rename, archive and type change are
registry-only; a type change converts the stored values and is refused if
any cannot convert; a permanent delete strips the key from that
organization's rows. A key reaches SQL only as a bound parameter, after
matching the registry (`customFieldSql`). `bun run
scripts/check-lead-column-drift.ts` checks, across all organizations, that
`custom` keys are registered and that no stray physical `x_` column exists.

### LinkedIn ids are `text`, not `uuid`

Prisma applied `@default(cuid())` client-side, so those columns are `text`
with **no database default**, holding 18k+ existing cuids. They use
`$defaultFn(createId)` (`@paralleldrive/cuid2`) rather than the
`uuid().defaultRandom()` used everywhere else, because converting them would
mean ALTER TYPE across every id and foreign key on live data. Nothing in the
codebase parses or sorts by id, so old cuid v1 and new cuid2 values coexist
fine.

## The connection pool is a hard constraint

A PostgreSQL server's `max_connections` is shared by every deployment that
points at it, and managed databases often set it low (50 is common).
`DB_POOL_MAX` (default 8) bounds this app's single pool; before the Prisma
migration the process ran two pools, which is what made the ceiling easy to
hit, and idle connections from other deployments count against it too.

When the server is full, every query in the app fails at once with:

```
remaining connection slots are reserved for roles with the SUPERUSER attribute
```

That error means capacity, not a code bug — it shows up on snake_case and
PascalCase tables alike. Before raising `DB_POOL_MAX`, check
`pg_stat_activity`, and remember a rolling deploy briefly runs two containers.

## Where the LinkedIn half lives

Merged from `linkedin-automation-next`; everything is namespaced so nothing
of AgentSDR's had to move:

- `src/app/linkedin/*` — pages, under a segment layout that supplies the
  sidebar (that app's root layout carried it; ours does not)
- `src/app/api/linkedin/*` — its API
- `src/app/api/webhooks/*` — **kept at the old path on purpose**: Unipile is
  registered against `connection-accepted` and `message-received`. Those two
  are public in `proxy.ts`; `/api/webhooks/[id]` is NOT — it returns raw
  webhook bodies to the UI, so it must stay behind auth. Never make that
  prefix public wholesale.
- `src/lib/linkedin/*`, `src/components/linkedin/*`
- `src/jobs`, `src/functions`, `src/services` — the sending engine

Two `cn()` helpers exist and are **not** interchangeable: `@/utils/cn` extends
tailwind-merge with AlignUI typography groups, `@/lib/linkedin/utils` is a
plain `twMerge(clsx())`. Pointing LinkedIn components at the former silently
changes how their classes collapse. Leave them separate.

Inbound LinkedIn replies reach the CRM by direct call, not HTTP — see
`src/lib/linkedin/messages/forwardToAgentSdr.ts`.

### `.server.ts` siblings exist for a reason

`postgres.js` cannot be bundled for the browser (Prisma's client could be).
Where a module holds both pure helpers and database calls, and a client
component imports the pure half, the queries live in a `.server.ts` sibling:

- `searchLeadLimit.ts` / `.server.ts`
- `messages/connectionList.ts` / `.server.ts`
- `inviteRetry.ts` / `.server.ts`

Adding a `db` import to one of the client-safe modules breaks the build with
`Module not found: Can't resolve 'fs'` — put the query in the `.server`
sibling instead. A `import type` from a query module is always safe; it
erases at compile time.

## Work on `main`, commit freely, push only when asked

Commit directly to `main`. Do not open a feature branch, and do not open a
PR — the branch-then-PR flow is not wanted here, and review happens on `main`
after the fact if at all.

**Do not push.** Every push to `main` triggers a deployment, so pushes are
batched: commit as you go and leave them local until the user explicitly asks
to push, then send them all at once. Committing itself needs no confirmation.

Keep `npx tsc --noEmit` passing before each commit, since nothing else gates
what lands.

## Tests run under bun, both halves of them

`npm test` is `bun test --conditions=react-server` — about 560 tests across 76 files.

The suite is split between two runners by history: roughly half the files
import `bun:test` and half import `node:test`. Bun runs both, so this is not
worth converting. `node --test` is not an option — it dies on the first
`bun:test` import with `ERR_UNSUPPORTED_ESM_URL_SCHEME`.

`--conditions=react-server` is required, not decorative: nine files reach a
module that imports `server-only`, which throws outside that condition. The
`scripts/` entries above pass the same flag for the same reason.

## WhatsApp calling and the recorder extension

`extensions/whatsapp-recorder/` is a Chrome MV3 extension, built with
`bun run build:recorder` into its `dist/` (gitignored) and loaded unpacked.
`bun run build` also zips it (`package:recorder` → `release/`, gitignored),
and every deployment serves that zip to signed-in people at
`/downloads/call-recorder`; Settings → WhatsApp → Integrations shows the
installed version against it. From 0.14.0 its Update button opens the
extension's own Update page (`update.ts`, via the `recorder:update` bridge
request), which writes that zip into the folder Chrome loaded the extension
from — chosen once, File System Access, checked against the running
manifest — and reloads the extension.
It imports `src/lib/calls/contract.ts`, the one set of shapes the API, the
UI and the extension share — keep that file free of runtime imports.

The page reaches the extension through a content script and
`window.postMessage`, not `chrome.runtime` by id: an unpacked extension's id
differs on every machine. The origins it accepts are the built-in ones in
`extensions/whatsapp-recorder/src/origins.ts` (keep them in sync with the
manifest) plus any a person adds on the extension's Options page: those are
granted through `optional_host_permissions`, kept in chrome.storage.sync,
and get the bridge via `chrome.scripting.registerContentScripts`. A
self-hosted deployment needs no rebuild.

A call placed from AgentSDR is dialed and recorded inside web.whatsapp.com
itself: `wa-agent.ts` clicks Voice call, `wa-hook.ts` (the page's own JS
world) records from the call timer appearing to hang-up. WhatsApp Web runs
its own audio engine rather than WebRTC media tracks, so the hook taps what
WhatsApp routes to the speakers plus its microphone track — the header of
`wa-hook.ts` has the evidence. It depends on WhatsApp's English aria-labels
("Voice call", "End call"). Only calls placed from AgentSDR are recorded.

`/api/call-recorder/` is public in `proxy.ts`. The extension holds a
per-call bearer token (hash in `call_sessions.upload_token_hash`), never the
site cookie, and every route there starts with `authorizeRecorder()`.
Recordings live in Cloudflare R2 (the R2 integration) and are only ever reached
through short-lived presigned URLs.

Transcription runs through the BYOK-only OpenRouter runtime like every other
model call — never with `OPENROUTER_API_KEY` directly. The model is
chosen in Settings → AI provider (stored as `transcriptionModel` in the BYOK
settings; null means transcription is off). Gemini merges audio channels, so the stereo
recording does not give speaker labels for free there; rep/lead is inferred.

**AI voice agent (trial).** "Call with AI agent" on the Call button hands the
call to Gemini Live (`gemini-3.8-live`): wa-hook gives WhatsApp a fake
microphone that carries the model's voice and streams the lead's side out as
16 kHz PCM. The socket lives in wa-agent (`live-agent.ts`), because WhatsApp's
CSP blocks it in the page's own world. The server mints a single-use token with
the whole session locked in (`src/lib/calls/liveAgent.ts`,
`/api/call-recorder/calls/[id]/agent-token`). The lead's side reaches the model
through a filtered 16 kHz resampler (`downsample.ts`) and otherwise as Gemini
expects it — its own turn-taking defaults, no noise suppression (RNNoise was
tried and removed, 23 Oct 2026: noise was not the problem). Test option:
`AGENT_SAVE_HEARD_AUDIO=true` on the app makes the extension upload exactly
what the model heard (`calls/YYYY/MM/<id>-heard.wav`, opened at
`/api/calls/<id>/heard-audio`). Two deliberate trial exceptions:
the key comes from `GEMINI_API_KEY` in env, and the call skips OpenRouter,
which has no realtime audio API. Move the key into an organization integration
before this leaves the trial.

**Cloud calling stations.** The same agent call can run with no rep's laptop.
A *calling station* (`calling_stations`) is one WhatsApp number whose WhatsApp
Web lives in a browser profile: GoLogin (the `gologin` platform integration;
the default when it is connected), CloakBrowser (`cloak`, the default otherwise:
stealth Chromium whose profile folder on the worker keeps the number's login
and a fixed fingerprint) or Playwright's own Chromium (`local`, for testing).
WhatsApp is dropping Unipile: every number is a station, so the UI says
"WhatsApp number" / "number", never "station" or "calling number" (code names
stay). Settings → WhatsApp → **Numbers** (`/settings/whatsapp-accounts`,
`src/components/settings/whatsappNumbers/`) is the one list: every station with
its "Used for" (outreach / customer), status in plain words (`numberWords.ts`),
an outreach number's mirrored account's Default and New chats a day, and below
them any Unipile-linked numbers still left; `/settings/whatsapp-stations`
redirects there. Adding a number is phone + used for + Save, then the same
dialog links it (the code typed on the phone). A GoLogin number created without
a profile id gets one AgentSDR creates (`src/lib/calls/gologinProfiles.ts`,
`POST /browser/custom` with the settings of a profile known to work for calls)
and marks `gologin_profile_managed` (`scripts/add-station-gologin-managed.ts`):
deleting the number deletes that profile (best effort; a failure is returned as
a warning, never blocks the delete), and pointing the number at another profile
or browser clears the flag. "AI agent → Call from: <station>" queues a `call_sessions` row with
`mode = 'agent_cloud'`. The call worker (`services/call-worker`, its own
package; Playwright) claims it over `/api/call-worker/*` (Bearer
`CALL_WORKER_SECRET`, public in `proxy.ts`), opens the station's browser, and
starts the call through the extension's **station mode**
(`globalThis.agentsdrStation` in `background.ts`, reached with
`serviceWorker.evaluate`). From there it is the laptop flow, except that phases
go to `/api/call-recorder/calls/:id/phase`, because no AgentSDR tab sits beside
the cloud browser; the rep's page polls them. The claim mints the call's
recorder token, and holds the station's row lock so one station runs one call.
Linking a number is a worker job too: it opens WhatsApp Web's "Log in with
phone number" and posts the code and a screenshot to the station. Shapes are in
`src/lib/calls/stationContract.ts`; logic is in `src/lib/calls/stations.ts`.
Headless Chromium must not say "HeadlessChrome": WhatsApp Web refuses to load
for it (`launchers.ts` sets a desktop user agent).
A station's browser profile must not keep `Default/Service Worker`: Chrome
caches the extension's background script there and never refreshes it for an
extension loaded from a folder at launch, so a profile ran its creation-day
background beside current page scripts (the version shown comes from the
manifest on disk, so it looked current). The worker deletes it before every
launch and leaves it out of saved profiles (`purgeServiceWorkers`).
CloakBrowser's free build mishandles `new AudioContext({ sampleRate })`: it
reports 48 kHz but renders about a quarter of real time, which garbled
WhatsApp's call audio both ways. wa-hook detects a browser that ignores a
requested rate and then makes every AudioContext at the default rate
(`fixIgnoredSampleRates`); plain Chromium is untouched.


## AI calling campaigns

A calling campaign with `run_by = 'ai'` is worked by the AI agent itself, from
cloud calling stations (`src/lib/calls/aiCampaigns/`; pages under
`/calling/campaigns/ai`). `contract.ts` there is the design: goal
(book a meeting / hand over to the team / either), a **reach** sequence of
call and WhatsApp-message steps that runs until a real conversation (a
pick-up with silence does not count), and a **chase** sequence for leads who
agreed to a meeting but have not booked. Leads are `call_campaign_contacts`
with `ai_*` columns; the rep-campaign code (`contactCallStatus.ts`,
`leadStage.ts`) leaves their stage and follow-up date to the engine.

The old rep campaigns (`run_by = 'rep'`, worked by hand, a plain list) are no
longer listed or created (2 Nov 2026; the rep dialer below replaced them): the Call campaigns page shows AI campaigns only, and a
rep talks to a lead with "Call now". Their data, API and pages remain for
old links; the shared calling code (`mode = 'rep'` calls from the CRM's Call
button) is unaffected.

The engine (`engine.ts`, an in-process 20 s tick, production only,
`PAUSE_AI_CALLING`) settles finished calls and messages, applies the pure
decision in `engineRules.ts` (the agent's `record_outcome` decides: booking
link + chase, hand-off to CRM Action required, a call-back at the agreed
`whenAt`, stop, Do Not Contact), and gives each idle number that a worker
holds open ONE action per tick: calling hours, a random gap, and calls a
day with a warm-up ramp are WhatsApp Sending rules (`callsPerDay`,
`callWarmupDays`, `callGapMinutes`, `callingHours`), overridable per number
(`calling_stations.calls_per_day` / `calling_hours`). Every call or message
is claimed by a `call_campaign_step_runs` row, unique per (lead, step key),
before it happens — never repeat a step; an uncertain message is failed,
not resent. A reply on any channel (`ingestInboundReplyInTransaction`) sets
open AI leads to `replied`. Cal.com (platform integration `calcom`; webhook
`/api/webhooks/calcom?org=`, public) marks a lead `booked` through the
`metadata[c]=<code>` the booking link carries — the lead's 4-character
`ai_booking_code` (unique across organizations, given when a link is first
sent), and nothing else about the person, since a link may be forwarded.
Links sent before codes carry `metadata[agentsdrContact]=<contact id>` and
still match; a booking without either falls back to the attendee's email or
phone. A yes reaches the CRM's Action required on a clock of its own, not
through the chase (so a draft campaign's leads get there too): a day after
the booking link (`BOOKING_REVIEW_MS`, kept through the chase), a day before
a booked meeting (`ai_meeting_at`, `meetingPrepAt`), a day after a
cancellation. That time is the lead's `follow_up_at` (stage `follow_up`),
which `syncCallFollowUp` mirrors onto the CRM record, and the lead list shows
it ("Action required from …").

Instructions come in layers: a short fixed part in `liveAgent.ts` (it is a
live cold phone call — one voice, short turns, wait for answers; who the
agent is; honesty that it is an AI; what the system will actually do after
the call, `afterCallFacts`, so it offers nothing else; its tools
record_outcome / wait_for_them / end_call; call notes), then the
organization's **calling instructions** (Settings → Instructions
→ Calling, `crm_settings.calling_instructions`; null = the defaults in
`src/lib/calls/callingInstructions.ts`),
the CRM Knowledge documents the campaign picks (`ai_knowledge_ids`; null =
the organization's "always include" ones, as for a call placed by hand; read
whole — a 12,000-character cap hid 59% of one organization's knowledge, and
measured latency does not change with prompt size), the campaign's
instructions and each call step's (`brief.ts`), and per call the lead's
history, the current time and the goal (`agentContext.ts`). Rehearse a
campaign's call by typing at `/api/calling/agent/rehearse`
(`AgentRehearsal`). Everything about how the agent talks and reacts belongs
in the calling instructions, not in code. "AI call" from a lead's drawer gets
a step run `now:<call id>`, settled like a call-back's (only a conversation
moves the lead; refused for Do Not Contact). Such a conversation also
reopens a closed lead (replied, handed off, not interested, unreached,
failed — never booked or stopped) when it agreed to something: a yes (link
and chase), a call-back, or a person. A call that fails after the agent
recorded its outcome keeps that outcome; it is never retried as an error.

### The rep dialer: a person works the campaign

A campaign with `call_campaigns.ai_caller = 'rep'` (fixed at creation, "New
rep campaign"; `scripts/add-ai-campaign-caller.ts`) is an AI campaign that a
rep talks on. It has the same sequence, leads, numbers, Sending rules and
outcome rules. Spec: `src/lib/calls/aiCampaigns/dialer.ts`; server half:
`dialer.server.ts`. The runtime is app-wide, not the campaign page's:
`src/components/calling/ai/dialerController.ts`, a module-level store driving
`dialerMachine.ts`. It keeps dialing on every page while the tab is open.
`DialerOverlay.tsx`, in the root layout, shows the wrap-up anywhere and the
pop-out window (Document Picture-in-Picture, `src/components/calls/pipWindow.ts`).
The pop-out opens from the Start click and floats over other apps.
`DialerTab.tsx` is only a view. Timers that must keep time in a hidden tab (the
dialer's, and remoteRepCall's polls) run on `backgroundTimer.ts`, a worker.
A pick-up glows, chimes and notifies (`PickupAlerts.tsx`).

- **Who places what.** The engine never places a rep campaign's calls
  (`pickDueContact` skips a lead whose next action is a call). It still
  sends its WhatsApp steps and settles its calls. Calls go out only while a
  rep has pressed Start: `POST …/dialer/next` settles what has finished, sends
  any due WhatsApp step from each number, then claims the most urgent due call
  on the least recently used free number (`claimStep` with `requireIdle`). It
  queues the call with `remoteRep`, so the rep talks from their tab through
  the station's relay.
- **Numbers.** A lead keeps the number that first called it (`ai_station_id`).
  Numbers rotate across leads, never within one.
- **Timing.** Rep campaigns have no 10-minute minimum between steps, so the
  default "call → redial at once → Hi {{firstName}} → call next day" works.
- **Ending a call.**
  - A call the lead picked up opens the wrap-up: an outcome, notes, an optional
    WhatsApp from the lead's number, then Next lead or Pause. The outcome is
    stored as `call_sessions.agent_outcome` (`REP_OUTCOME_AS_AGENT`), and
    `afterCall` applies it like the agent's `record_outcome`. The engine waits
    `REP_OUTCOME_GRACE_MS` (30 min) for it before handing the call to a person.
  - The rep hanging up before the lead answers pauses the dialer.
  - A call withdrawn before any number took it is `cancelled`, not an attempt:
    the same step runs again.
- **Audio goes up as POSTs** (`RelayUplink`, chunked by default). Nothing in
  front of production lets a streaming upload through (12 of 12 failed,
  26 Nov 2026), and probing for one cost each call ~11 s of audio both ways.
  `tryStreaming` keeps the path for a deployment where streams do arrive.
- **Incoming calls.** A rep campaign's lead who calls a station back is never
  answered by the AI. It rings out and becomes a call-back due now, at the
  front of the dialer.

### WhatsApp messaging through a station (no Unipile)

A calling station's number is also a `whatsapp_accounts` row with
`provider = 'station'` (`unipile_account_id = 'station:<id>'`; Unipile sync
skips it). Sending reserves the message (origin `agentsdr`) and queues a
`station_message_jobs` row; the worker claims it only while it holds the
station's lease and the station has no open call (a station does one thing
at a time), and sends it in the open WhatsApp Web through the extension's
station mode (`agentsdrStation.sendMessage`). Replies are read from WhatsApp
Web's own message store in `wa-hook.ts` (`WAWebCollections`, as
whatsapp-web.js does; `@lid` resolved to phone numbers), with a DOM fallback,
and only in station mode — a rep's own WhatsApp Web is never read. They land
through `ingestStationMessages` exactly like Unipile's (Messages tab, CRM,
sequences stop). A claimed job with no report in 2 minutes fails as
"delivery uncertain" and is never requeued. See `src/lib/whatsapp/stationMessaging.ts`
and `services/call-worker/README.md`. So the Calling pages (`src/app/calling/layout.tsx`)
are not gated on Unipile; only syncing Unipile numbers and `/whatsapp/campaigns` need it.

### A rep talking through a station ("Call now")

The AI lead drawer's "Call now" is a cloud call (`mode = 'agent_cloud'`)
with `call_sessions.remote_rep` set to `{}` (`StartCallRequest.remoteRep:
true`; `WorkerCall.remoteRep` tells the station): the rep talks from their own
AgentSDR tab, no agent. **AgentSDR relays the audio** — no WebRTC between the
two browsers: a GoLogin station's browser rewrites and strips WebRTC, so the
first build (a WebRTC link through Cloudflare TURN) never connected (29 Oct
2026), while both sides already reach AgentSDR over HTTPS.

The relay (`src/lib/calls/repRelay.server.ts`) is in-process memory, so it
holds only while the app runs as **one instance**. Per call it has two sides,
each with one long NDJSON down stream (`GET …/relay`; a newer stream replaces
the older) and audio up (mono 16-bit LE at 16 kHz) as ONE streaming POST
(`X-Relay-Stream: 1`, rotated every 45 s; HTTP/2 only in Chrome) — or, where
that does not get through, small POSTs (~40 ms each, at most 1 s; ~1 s a
round trip each, which is why the stream exists). Both senders share
`src/lib/calls/relayUplink.ts`; the relay acks a stream's first audio with
an `uplink` event, and two failed or unheard streams before any worked fall
back to POSTs for the call. Upload streams skip `src/proxy.ts` (its matcher
excludes exactly them): Next.js holds a body the proxy sees until it ends.
Audio for a side with no stream, or one more than ~0.5 s behind, is dropped,
never queued. It tells each side whether the other is there,
pings every 5 s, sends the station `hangup` when the rep hangs up (`POST
/api/calls/:id/relay/hangup`) or when the rep's stream has been gone 10 s,
and is closed by `finishCall` / `cancelCall` (else forgotten after a minute
idle). The rep's routes are cookie-authorized, the station's
(`/api/call-recorder/calls/:id/relay`) by the recorder token with CORS for
`https://web.whatsapp.com` only; while a side's stream is open, its POSTs
with the same credential skip the database (`isAuthorized`). Route rules are
in `src/lib/calls/remoteRep.ts`; contract: contract.ts, "a rep talking
through a calling station".

When the lead mutes, WhatsApp shows "Muted" where the call timer was. The
station must not read that as a hang-up: only a timer frozen on screen ends
the call quickly; a missing one never does behind a mute notice, and
otherwise only after ~15 s (`extensions/whatsapp-recorder/src/callTimer.ts`).
The station reports the change (`POST …/relay/muted`), and the rep's bar
shows "<name> muted" (relay event `lead-muted`).

The tab (`src/components/calls/remoteRepCall.ts`, its bar mounted in the root
layout): mic (echo cancellation on) → AudioWorklet → 16 kHz low-passed
(`src/lib/calls/relayPcm.ts`, the extension's downsampler copied) → the uplink;
the stream → 16 kHz AudioBuffers scheduled after 100 ms of buffering,
dropped past 400 ms. Playback goes through an in-page WebRTC loopback
(`echoLoopback.ts`) because Chrome's echo canceller only treats WebRTC audio
as the far end; if the loopback does not connect in 2 s it plays directly,
and the bar asks for headphones either way. Extension 0.24.0+ (0.24.1+
streams its uplink).

### Customer WhatsApp groups

After a demo a person creates the customer's WhatsApp group from the record
(`docs/crm/whatsapp-groups-plan.md`; "Decided (7 Dec 2026)" wins). Only a
**customer number** creates groups: a station with `purpose = 'customer'` (+
`group_admins`, made admin). It never calls or does outreach — enforced on the
server (cloud-call pick and claim, campaign numbers, dialer, incoming,
`queueStationSend`); it has no `whatsapp_accounts` row and its inbound stores
nothing yet. Tables `crm_whatsapp_groups` / `_members` / `station_group_jobs`
(`scripts/create-crm-whatsapp-groups.ts`). Record routes
(`/api/crm/records/:id/whatsapp-group`) queue a `create` / `add` job the worker
claims like a message (`/api/call-worker/groups/*`); never re-run once claimed
(a silent worker makes it `uncertain`). Rules: `src/lib/calls/groups.ts`.

### Incoming calls: the AI answers a lead who calls back

A station's extension (0.22.0+, station mode only — a rep's WhatsApp Web
never auto-answers) notices a call ringing on the number; the worker polls
`agentsdrStation.takeIncomingCalls()` about once a second on each open, idle
number and asks `POST /api/call-worker/stations/:id/incoming`
(`src/lib/calls/incoming.ts`). It answers only a known lead (a Person with
that number), not Do Not Contact, not video or group, on an active number
this worker holds and that has no open call — at any hour (calling hours
limit when we call, not when they do); anyone else rings out. Answering
creates the `call_sessions` row already claimed, with `direction =
'inbound'` (`scripts/add-call-session-direction.ts`), so the number is busy
for the claim, the engine and messaging. The call-back takes the campaign
and persona of our last AI call to that person (launched or draft — what
they heard about; else a launched campaign they are in): that campaign's
instructions, knowledge and goal (`composeAgentBrief` purpose `inbound`) and
the agent name and voice they heard. Only a launched campaign also gets a
step run `inbound:<call id>` that the engine settles like a placed call — but only a conversation moves the lead; a ring that never
connected is not a sequence attempt (nor, for a rep campaign, an unanswered
one). A lead who rang while the number was busy becomes a call-back due now
(status `callback`), so the same step resumes after it. The prompt (`agentInstructions`, `formatHistory`, the
transcription prompt) says they called us; `agentsdrStation.answerCall()`
arms the hook before pressing Accept, so the agent's microphone and the
recording work as on a placed call.

## WhatsApp messaging (Unipile)

Legacy: new numbers are stations (above); Unipile-linked numbers remain only
until moved, listed under "Connected through Unipile" on Settings → WhatsApp →
Numbers. Reps linked their WhatsApp number in the Unipile dashboard; AgentSDR
reads it into `whatsapp_accounts` (`src/lib/whatsapp/accounts.ts`, "Sync from
Unipile" in that section). Unipile account reads are split by provider:
`src/functions/syncAllAccounts.ts` takes only type LINKEDIN,
`src/services/unipile.whatsapp.ts` only WHATSAPP — keep them apart, and the
account-status webhook runs each sync in its own try/catch.

Unipile posts every messaging event, LinkedIn and WhatsApp alike, to one
webhook, `/api/webhooks/unipile-message`, which only routes by `account_type`
to the WhatsApp handler (`/api/webhooks/whatsapp-message`) or, for a LinkedIn
`message_received`, the LinkedIn one (`/api/webhooks/message-received`), and
drops the rest. Those two paths stay live and public in `proxy.ts` (exactly
those paths; the Unipile integration's webhook secret as `?secret=` or
`x-unipile-secret`) for hand-made registrations and the LinkedIn replay job.
Every delivery is logged raw in the LinkedIn webhook ledger.

Nobody registers these webhooks by hand any more: saving the Unipile
integration registers both (`connection-accepted` and `unipile-message`)
through Unipile's API (`src/lib/platform/unipileWebhooks.ts`),
each URL carrying `org=<organization id>` and each delivery the generated
secret as `x-unipile-secret`. `gateUnipileWebhook`
(`src/lib/linkedin/organizations.server.ts`) holds those URLs to both and drops
events for accounts that are not that organization's; URLs without `org` keep
the older rules. Registration replaces earlier ones (including the retired
separate `message-received` / `whatsapp-message` registrations) and is skipped on a
localhost origin. A new webhook route belongs in `UNIPILE_WEBHOOKS` and behind
the same gate.

A message's `origin` says who wrote it: `lead`, `agentsdr` (sent through
Unipile — the row is stored before the send so its echo is recognised), or
`phone` (an echo AgentSDR did not send: the rep typed it on the phone or in
WhatsApp Web). Replies reach the CRM through `src/lib/whatsapp/crmBridge.ts`
on a `whatsapp` conversation, like LinkedIn; a `phone`/`agentsdr` message
counts as the lead being answered.

Sends are guarded server-side (`contract.ts`): no new chats for 24 h after a
number is linked, 25 new chats a day per number, 10 s between sends, never
to Do Not Contact. A banned number also loses its calling.

### Message campaigns

`/whatsapp/campaigns` — cold sequences (a first message and timed
follow-ups) sent from chosen numbers; design in
`docs/whatsapp-campaigns/plan.md`, code in `src/lib/whatsapp/campaigns/`.
Tables `whatsapp_campaigns` / `_accounts` / `_leads` / `_sends`
(`scripts/create-whatsapp-campaign-tables.ts`). The sender
(`engine.ts`) is an in-process tick like the email scheduler —
production only, `PAUSE_WHATSAPP_OUTBOUND` — sending one step per number
per tick through `sendWhatsapp`, so every guardrail above applies. A
`whatsapp_campaign_sends` row per (lead, step) is the claim that keeps a
step from ever sending twice; a stale `sending` claim fails the lead as
"uncertain" rather than resending. The refusal `reason` on
`WhatsappSendRefusedError` is what the sender acts on — give any new
refusal one. A reply on any channel marks the Person's enrollments
`replied` in `ingestInboundReplyInTransaction`, beside email and LinkedIn;
the reply reaches Action required the usual way.
