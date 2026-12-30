/**
 * What an export contains. A table is exported only when it is named here;
 * e2e/data-privacy.ts fails when an organization's table is in neither list,
 * so a new table is a decision, not an accident. Client-safe, pure data.
 */

/** Table → the file it becomes. */
export const EXPORTED: Readonly<Record<string, string>> = {
  people: "people",
  companies: "companies",
  entity_columns: "lead-columns",
  icp_profiles: "ideal-customer-profile",
  lead_scores: "lead-scores",
  people_contacted: "contacted",
  crm_person_contact_policies: "do-not-contact",
  outreach_suppression_list: "do-not-email",
  // CRM
  crm_pipelines: "pipelines",
  crm_subcategories: "stages",
  crm_settings: "pipeline-settings",
  crm_stage_tasks: "stage-tasks",
  crm_record_fields: "deal-fields",
  crm_records: "deals",
  crm_conversations: "conversations",
  crm_conversation_messages: "messages",
  crm_classifications: "classifications",
  crm_drafts: "drafts",
  crm_draft_approvals: "approvals",
  crm_send_attempts: "sends",
  crm_events: "history",
  crm_meetings: "meetings",
  crm_referrals: "referrals",
  crm_record_tasks: "tasks",
  crm_board_views: "board-views",
  crm_sequences: "sequences",
  crm_sequence_versions: "sequence-versions",
  crm_sequence_steps: "sequence-steps",
  crm_sequence_runs: "sequence-runs",
  crm_sequence_step_runs: "sequence-step-runs",
  crm_record_sequence_overrides: "sequence-choices",
  crm_subcategory_sequence_assignments: "stage-sequences",
  crm_knowledge_documents: "knowledge",
  crm_knowledge_document_versions: "knowledge-versions",
  crm_draft_knowledge_citations: "draft-sources",
  crm_whatsapp_groups: "whatsapp-groups",
  crm_whatsapp_group_members: "whatsapp-group-members",
  // Inbox
  crm_leads: "inbox-contacts",
  crm_lead_ccs: "inbox-copied-addresses",
  crm_messages: "inbox-messages",
  crm_email_drafts: "inbox-drafts",
  crm_notes: "inbox-notes",
  crm_tasks: "inbox-tasks",
  inbox_thread_insights: "inbox-summaries",
  // Tables and data mining
  grid_folders: "table-folders",
  grid_workbooks: "table-workbooks",
  grid_tables: "tables",
  grid_columns: "table-columns",
  grid_rows: "table-rows",
  import_runs: "imports",
  campaigns: "prospecting-campaigns",
  targeted_domains: "targeted-domains",
  // Email
  outreach_campaigns: "email-campaigns",
  outreach_leads: "email-campaign-people",
  outreach_emails: "emails",
  // LinkedIn
  Campaign: "linkedin-campaigns",
  Lead: "linkedin-campaign-people",
  Connection: "linkedin-connections",
  Message: "linkedin-messages",
  SearchBatch: "linkedin-search-batches",
  SearchQuery: "linkedin-searches",
  SearchResult: "linkedin-search-results",
  // Calls and meetings
  call_campaigns: "call-campaigns",
  call_campaign_contacts: "call-campaign-people",
  call_campaign_step_runs: "call-campaign-steps",
  call_sessions: "calls",
  call_messages: "call-texts",
  calendar_events: "calendar-events",
  call_recordings: "recorded-meetings",
  // WhatsApp
  whatsapp_chats: "whatsapp-chats",
  whatsapp_messages: "whatsapp-messages",
  whatsapp_campaigns: "whatsapp-campaigns",
  whatsapp_campaign_leads: "whatsapp-campaign-people",
  whatsapp_campaign_sends: "whatsapp-campaign-sends",
  // Writing and settings
  writing_profiles: "writing-styles",
  writing_templates: "saved-messages",
  writing_learned_messages: "learned-messages",
  automations: "automations",
  automation_runs: "automation-runs",
  channel_settings: "sending-rules",
  privacy_settings: "retention",
  privacy_log: "privacy-log",
};

/** Never exported: secrets and sign-ins, machinery, and copies of what is exported above. */
export const NOT_EXPORTED: Readonly<Record<string, string>> = {
  api_keys: "secret",
  member_connections: "sign-in tokens",
  grid_provider_credentials: "secret",
  grid_providers: "connection set-up",
  outreach_mailboxes: "connection set-up",
  LinkedInAccount: "connection set-up",
  whatsapp_accounts: "connection set-up",
  calling_stations: "connection set-up, link codes",
  calling_proxies: "passwords",
  CampaignAccount: "connection set-up",
  whatsapp_campaign_accounts: "connection set-up",
  call_campaign_stations: "connection set-up",
  outreach_mailbox_queue: "machinery",
  crm_jobs: "machinery",
  crm_webhook_events: "raw deliveries; the messages in them are exported",
  WebhookEvent: "raw deliveries; the messages in them are exported",
  crm_identity_exceptions: "raw deliveries waiting for review",
  station_message_jobs: "machinery",
  station_group_jobs: "machinery",
  qualification_jobs: "machinery",
  grid_jobs: "machinery",
  grid_cell_runs: "machinery",
  notifications: "each person's own bell",
  notification_preferences: "each person's own settings",
  privacy_erased: "one-way fingerprints of erased people",
};

/**
 * Columns left out wherever they are: anything that could open a door, and
 * the raw request and answer behind a message that is exported itself.
 */
const PRIVATE_COLUMN = /(token|secret|password|credential|encrypted|api_?key|_hash$|^request$|^response$|^raw$|^claimed_by$|^locked_by$|worker_id|recording_key|pending_files|invite_code)/i;

export const isExportedColumn = (table: string, column: string): boolean =>
  // A person's `raw` is what was imported about them (job, notes), not a delivery.
  (["people", "companies"].includes(table) && column === "raw") || !PRIVATE_COLUMN.test(column);
