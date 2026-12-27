import "server-only";

import { sql } from "drizzle-orm";
import { db } from "@/lib/db";
import { currentOrganizationId } from "@/lib/tenancy/scope";
import type { AccountHealth } from "@/lib/today/rules";

/** How many sending accounts of the organization in scope have stopped working, per channel. */
export async function accountHealth(): Promise<AccountHealth> {
  const org = currentOrganizationId();
  const [row] = await db.execute<Record<keyof AccountHealth, number>>(sql`
    SELECT
      (SELECT count(*) FROM outreach_mailboxes WHERE organization_id = ${org} AND status = 'failed')::int AS mailboxes,
      (SELECT count(*) FROM "LinkedInAccount" WHERE "organizationId" = ${org} AND status = 'DISCONNECTED')::int AS linkedin,
      (SELECT count(*) FROM whatsapp_accounts WHERE organization_id = ${org} AND status <> 'connected')::int AS whatsapp`);
  return { mailboxes: Number(row?.mailboxes ?? 0), linkedin: Number(row?.linkedin ?? 0), whatsapp: Number(row?.whatsapp ?? 0) };
}
