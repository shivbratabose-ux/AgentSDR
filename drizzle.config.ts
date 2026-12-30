import type { Config } from "drizzle-kit";

const connectionString = process.env.DATABASE_URL;
if (!connectionString) {
  throw new Error("DATABASE_URL is not set — drizzle-kit needs it to reach the database");
}

/**
 * This database is shared with the linkedin-automation-next platform, which
 * manages its own tables through Prisma. Without a filter, drizzle-kit diffs
 * our schema against EVERY table in the database, sees Prisma's as unknown,
 * and offers to drop them — including _prisma_migrations, which is that
 * platform's entire migration history.
 *
 * This is an allowlist rather than a blocklist on purpose: a new Prisma table
 * added tomorrow is protected automatically, whereas a blocklist would have to
 * be updated by someone who remembered this constraint existed.
 *
 * Keep in sync with the pgTable() names in src/lib/**\/schema.ts.
 *
 * ---------------------------------------------------------------------------
 * DO NOT ADD THE LEAD DATABASE TABLES HERE
 * ---------------------------------------------------------------------------
 * `people`, `companies`, `entity_columns` and `import_runs` are absent on
 * purpose, breaking the "every snake_case table
 * goes in the allowlist" rule in CLAUDE.md.
 *
 * `people` and `companies` gain columns at RUNTIME — the column settings UI
 * runs ALTER TABLE ... ADD COLUMN (src/lib/leads/columns.ts). Their Drizzle
 * definitions describe the core columns only and are structurally incomplete
 * by design. Listing them here would make drizzle-kit read that partial
 * definition as the truth, see every user-added column as drift, and offer to
 * DROP it — silently destroying user data on the next `push`.
 *
 * The other two are excluded so the rule stays one sentence: the lead database
 * is hand-maintained through scripts/create-lead-tables.ts, exactly like the
 * ex-Prisma LinkedIn tables.
 */
const OWNED_TABLES = [
  // Better Auth (src/lib/auth/schema.ts)
  "users",
  "sessions",
  "accounts",
  "verifications",
  "two_factors",
  "organizations",
  "members",
  "invitations",
  "teams",
  "team_members",
  // OAuth provider for MCP clients
  "jwks",
  "oauth_clients",
  "oauth_resources",
  "oauth_client_resources",
  "oauth_refresh_tokens",
  "oauth_access_tokens",
  "oauth_consents",
  "oauth_client_assertions",
  "call_campaign_contacts",
  "call_campaigns",
  "call_campaign_stations",
  "call_campaign_step_runs",
  "station_message_jobs",
  "station_group_jobs",
  "crm_whatsapp_groups",
  "crm_whatsapp_group_members",
  "call_messages",
  "call_sessions",
  "calling_proxies",
  "calling_stations",
  "campaigns",
  "clean_domains",
  "crm_email_drafts",
  "crm_lead_ccs",
  "crm_leads",
  "crm_messages",
  "crm_notes",
  "crm_tasks",
  "crm_webhook_events",
  "crm_pipelines",
  "crm_categories",
  "crm_subcategories",
  "crm_settings",
  "crm_person_contact_policies",
  "inbox_thread_insights",
  "crm_records",
  "crm_conversations",
  "crm_conversation_messages",
  "crm_classifications",
  "crm_events",
  "crm_sequences",
  "crm_sequence_versions",
  "crm_sequence_steps",
  "crm_subcategory_sequence_assignments",
  "crm_record_sequence_overrides",
  "crm_sequence_runs",
  "crm_sequence_step_runs",
  "crm_drafts",
  "crm_send_attempts",
  "crm_knowledge_documents",
  "crm_knowledge_document_versions",
  "crm_board_views",
  "crm_draft_knowledge_citations",
  "crm_jobs",
  "crm_meetings",
  "crm_referrals",
  "crm_stage_tasks",
  "crm_record_tasks",
  "crm_record_fields",
  "domains",
  "grid_cell_runs",
  "grid_columns",
  "grid_folders",
  "grid_jobs",
  "grid_provider_credentials",
  "grid_providers",
  "channel_settings",
  "api_keys",
  // Meetings & calls (src/lib/meetings/schema.ts)
  "member_connections",
  "calendar_events",
  "call_recordings",
  "grid_rows",
  "grid_tables",
  "grid_workbooks",
  "icp_profiles",
  "lead_scores",
  // People marked as contacted (src/lib/leads/schema.ts)
  "people_contacted",
  "outreach_campaigns",
  "outreach_emails",
  "outreach_leads",
  "outreach_mailbox_queue",
  "outreach_mailboxes",
  "outreach_suppression_list",
  "qualification_jobs",
  "scheduled_job_runs",
  "targeted_domains",
  "whatsapp_accounts",
  "whatsapp_campaign_accounts",
  "whatsapp_campaign_leads",
  "whatsapp_campaign_sends",
  "whatsapp_campaigns",
  "whatsapp_chats",
  "whatsapp_messages",
  "writing_profiles",
  "writing_templates",
  "writing_learned_messages",
  "notifications",
  "notification_preferences",
  "automations",
  "automation_runs",
  "privacy_settings",
  "privacy_erased",
  "privacy_log",
];

export default {
  schema: "./src/lib/schema.ts",
  out: "./drizzle",
  dialect: "postgresql",
  dbCredentials: { url: connectionString },
  tablesFilter: OWNED_TABLES,
} satisfies Config;
