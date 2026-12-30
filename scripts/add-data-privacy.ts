/**
 * Data and privacy (Settings → Data and privacy): erasing a person, keeping
 * them out afterwards, and how long data is kept.
 *
 * Run with:  bun run scripts/add-data-privacy.ts
 *
 * - privacy_settings: how long to keep things. No row, or an empty value, keeps them for ever.
 * - privacy_erased: one-way fingerprints of erased people, so no sync or import brings them back.
 * - privacy_log: who erased or exported what, without saying whose data it was.
 * - Five triggers that keep history append-only let a transaction through when
 *   it has set app.erasing (src/lib/privacy/erase.server.ts). Nothing else sets it.
 *
 * Additive and idempotent; nothing is deleted until someone asks for it.
 * Run it BEFORE the code is deployed: adding a person reads privacy_erased.
 * Keep in sync with src/lib/privacy/schema.ts and db/schema.sql.
 */
import { Client } from "pg";

const DDL = `
CREATE TABLE IF NOT EXISTS privacy_settings (
  organization_id uuid PRIMARY KEY REFERENCES organizations(id),
  quiet_lead_months integer,
  recording_months integer,
  technical_days integer,
  updated_by uuid REFERENCES users(id) ON DELETE SET NULL,
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT privacy_settings_quiet_lead_chk CHECK (quiet_lead_months IS NULL OR quiet_lead_months BETWEEN 3 AND 120),
  CONSTRAINT privacy_settings_recording_chk CHECK (recording_months IS NULL OR recording_months BETWEEN 1 AND 120),
  CONSTRAINT privacy_settings_technical_chk CHECK (technical_days IS NULL OR technical_days BETWEEN 7 AND 3650)
);
CREATE TABLE IF NOT EXISTS privacy_erased (
  organization_id uuid NOT NULL REFERENCES organizations(id),
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  erasure_id uuid NOT NULL,
  kind text NOT NULL,
  fingerprint text NOT NULL,
  opted_out boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT privacy_erased_kind_chk CHECK (kind IN ('email', 'linkedin', 'linkedin_id', 'phone'))
);
CREATE UNIQUE INDEX IF NOT EXISTS privacy_erased_org_kind_fingerprint_uq ON privacy_erased (organization_id, kind, fingerprint);
CREATE TABLE IF NOT EXISTS privacy_log (
  organization_id uuid NOT NULL REFERENCES organizations(id),
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  action text NOT NULL,
  user_id uuid REFERENCES users(id) ON DELETE SET NULL,
  user_name text,
  counts jsonb NOT NULL DEFAULT '{}'::jsonb,
  pending_files jsonb NOT NULL DEFAULT '[]'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT privacy_log_action_chk CHECK (action IN ('person_erased', 'person_exported', 'organization_exported', 'allowed_again', 'settings_changed', 'retention'))
);
CREATE INDEX IF NOT EXISTS privacy_log_org_created_idx ON privacy_log (organization_id, created_at);
CREATE INDEX IF NOT EXISTS privacy_log_user_idx ON privacy_log (user_id);
CREATE INDEX IF NOT EXISTS privacy_settings_updated_by_idx ON privacy_settings (updated_by);
`;

const TRIGGERS = String.raw`
CREATE OR REPLACE FUNCTION public.crm_conversation_messages_append_only() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
  -- Only while a person or an organization is being erased (src/lib/privacy).
  IF current_setting('app.erasing', true) = 'on' THEN
    IF TG_OP = 'DELETE' THEN
      RETURN OLD;
    END IF;
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'crm_conversation_messages is append-only; % is not permitted', TG_OP
    USING ERRCODE = 'restrict_violation';
END;
$$;

CREATE OR REPLACE FUNCTION public.crm_events_append_only() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
  -- Only while a person or an organization is being erased (src/lib/privacy).
  IF current_setting('app.erasing', true) = 'on' THEN
    IF TG_OP = 'DELETE' THEN
      RETURN OLD;
    END IF;
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'crm_events is append-only; % is not permitted', TG_OP
    USING ERRCODE = 'restrict_violation';
END;
$$;

CREATE OR REPLACE FUNCTION public.crm_knowledge_versions_append_only() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
  -- Only while a person or an organization is being erased (src/lib/privacy).
  IF current_setting('app.erasing', true) = 'on' THEN
    IF TG_OP = 'DELETE' THEN
      RETURN OLD;
    END IF;
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'Knowledge document versions are append-only' USING ERRCODE = 'restrict_violation';
END;
$$;

CREATE OR REPLACE FUNCTION public.crm_sequence_steps_require_draft() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
DECLARE target_version_id uuid := COALESCE(NEW.sequence_version_id, OLD.sequence_version_id);
BEGIN
  -- Only while a person or an organization is being erased (src/lib/privacy).
  IF current_setting('app.erasing', true) = 'on' THEN
    IF TG_OP = 'DELETE' THEN
      RETURN OLD;
    END IF;
    RETURN NEW;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM crm_sequence_versions WHERE id = target_version_id AND status = 'draft') THEN
    RAISE EXCEPTION 'sequence steps can be changed only on a draft version'
      USING ERRCODE = 'check_violation';
  END IF;
  IF TG_OP = 'DELETE' THEN
    RETURN OLD;
  END IF;
  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION public.crm_sequence_versions_protect_published() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
  -- Only while a person or an organization is being erased (src/lib/privacy).
  IF current_setting('app.erasing', true) = 'on' THEN
    IF TG_OP = 'DELETE' THEN
      RETURN OLD;
    END IF;
    RETURN NEW;
  END IF;
  IF TG_OP = 'DELETE' AND OLD.status = 'published' THEN
    RAISE EXCEPTION 'published sequence versions are immutable' USING ERRCODE = 'check_violation';
  END IF;
  IF TG_OP = 'UPDATE' AND OLD.status = 'published' THEN
    RAISE EXCEPTION 'published sequence versions are immutable' USING ERRCODE = 'check_violation';
  END IF;
  IF TG_OP = 'UPDATE' AND NEW.status = 'published' AND OLD.status = 'draft' AND NOT EXISTS (
    SELECT 1 FROM crm_sequence_steps
     WHERE sequence_version_id = NEW.id AND position = 1 AND step_type = 'reply' AND delay_minutes = 0
  ) THEN
    RAISE EXCEPTION 'a sequence cannot be published without an immediate reply step'
      USING ERRCODE = 'check_violation';
  END IF;
  IF TG_OP = 'UPDATE' AND (
    OLD.id IS DISTINCT FROM NEW.id OR OLD.sequence_id IS DISTINCT FROM NEW.sequence_id
    OR OLD.version IS DISTINCT FROM NEW.version
  ) THEN
    RAISE EXCEPTION 'sequence version identity is immutable' USING ERRCODE = 'check_violation';
  END IF;
  IF TG_OP = 'DELETE' THEN
    RETURN OLD;
  END IF;
  RETURN NEW;
END;
$$;
`;

async function main() {
  if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL is not set: check .env.local");
  const client = new Client({
    connectionString: process.env.DATABASE_URL,
    ssl: process.env.DATABASE_SSL === "disable" ? false : { rejectUnauthorized: false },
  });
  await client.connect();
  try {
    await client.query("SET lock_timeout = '5s'");
    await client.query("BEGIN");
    await client.query(DDL);
    await client.query(TRIGGERS);
    await client.query("COMMIT");
    console.log("Data and privacy is in place.");
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    await client.end();
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
