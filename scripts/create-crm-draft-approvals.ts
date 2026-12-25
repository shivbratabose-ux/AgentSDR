/**
 * Approval centre: each request to send a CRM draft and the reviewer's
 * decision (src/lib/crm/approvals.server.ts).
 *
 * Run with:  bun run scripts/create-crm-draft-approvals.ts
 *
 * - crm_draft_approvals (inherits its organization from crm_drafts) — the
 *   content the reviewer saw, its fingerprint, who asked, who decided, when.
 *
 * Whether approval is required is an organization setting (channel_settings,
 * "general" → approvalRequired) and off until someone switches it on, so this
 * changes nothing by itself.
 *
 * Additive, idempotent (every statement guarded) and in one transaction.
 * After it: `bun run db:schema:dump` so a fresh install gets the table.
 */
import { Client } from "pg";

const DDL = `
CREATE TABLE IF NOT EXISTS crm_draft_approvals (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  draft_id uuid NOT NULL,
  revision integer NOT NULL,
  content_hash text NOT NULL,
  content jsonb NOT NULL,
  close jsonb,
  status text NOT NULL DEFAULT 'pending',
  requested_by_user_id uuid,
  requested_by_name text NOT NULL,
  decided_by_user_id uuid,
  decided_by_name text,
  decided_at timestamptz,
  note text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT crm_draft_approvals_draft_fk FOREIGN KEY (draft_id) REFERENCES crm_drafts(id) ON DELETE RESTRICT,
  CONSTRAINT crm_draft_approvals_status_chk CHECK (status IN ('pending', 'approved', 'rejected', 'changes_requested', 'cancelled')),
  CONSTRAINT crm_draft_approvals_decision_chk CHECK (
    status NOT IN ('approved', 'rejected', 'changes_requested') OR (decided_at IS NOT NULL AND decided_by_user_id IS NOT NULL)
  )
);
CREATE UNIQUE INDEX IF NOT EXISTS crm_draft_approvals_one_pending_uq ON crm_draft_approvals (draft_id) WHERE status = 'pending';
CREATE INDEX IF NOT EXISTS crm_draft_approvals_draft_created_idx ON crm_draft_approvals (draft_id, created_at);
CREATE INDEX IF NOT EXISTS crm_draft_approvals_status_idx ON crm_draft_approvals (status, created_at);
`;

async function main() {
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error("DATABASE_URL is not set — copy .env.example to .env.local and fill it in");
  const client = new Client({
    connectionString: url,
    ssl: process.env.DATABASE_SSL === "disable" ? false : { rejectUnauthorized: false },
  });
  await client.connect();
  try {
    await client.query("BEGIN");
    await client.query(DDL);
    await client.query("COMMIT");
    console.log("The approvals table is in place: crm_draft_approvals.");
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    await client.end();
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
