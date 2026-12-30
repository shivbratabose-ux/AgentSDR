import "server-only";

import { eq, sql } from "drizzle-orm";
import { AuthContextError, operatorOrganizationId, type OrgContext } from "@/lib/auth/context";
import { organizations } from "@/lib/auth/schema";
import { CrmConflictError } from "@/lib/crm/repository";
import { db } from "@/lib/db";
import { isPlatformConnected } from "@/lib/platform/credentials";
import { currentOrganizationId } from "@/lib/tenancy/scope";
import { allowErasing, deleteFiles, deleteTogether, filesOf } from "./erase.server";
import { belongsTo, orgTables } from "./orgTables.server";
import { confirmsDeletion } from "./rules";

/**
 * Deletes the organization in scope with everything in it. People keep their
 * own accounts. The caller has checked the password.
 */
export async function deleteOrganization(ctx: OrgContext, typedName: unknown): Promise<void> {
  const organizationId = currentOrganizationId();
  if (ctx.organizationId !== organizationId || !ctx.roles.includes("owner")) {
    throw new AuthContextError("Only an owner can delete the organization", 403, "FORBIDDEN");
  }
  const [organization] = await db.select({ name: organizations.name }).from(organizations).where(eq(organizations.id, organizationId)).limit(1);
  if (!organization || !confirmsDeletion(typedName, organization.name)) {
    throw new CrmConflictError("Type the organization's name exactly to delete it.");
  }
  if ((await operatorOrganizationId()) === organizationId) {
    // The next oldest organization would otherwise become the one that runs this installation.
    const [others] = await db.execute<{ n: number }>(sql`select count(*)::int as n from organizations where id <> ${organizationId}`);
    if (Number(others.n)) throw new CrmConflictError("This organization runs this AgentSDR installation. Delete the other organizations first.");
  }

  // Sound files first: the storage keys are among the rows about to go.
  const stored = await db.execute<{ key: string; call: boolean }>(sql`
    select recording_key as key, true as call from call_sessions where organization_id = ${organizationId} and recording_key is not null
    union all select profile_key, false from calling_stations where organization_id = ${organizationId} and profile_key is not null
    union all select jsonb_array_elements_text(pending_files), false from privacy_log where organization_id = ${organizationId}`);
  if (stored.length) {
    if (!(await isPlatformConnected("r2"))) {
      throw new CrmConflictError(`${stored.length} recording files are in storage that is not connected, and nothing would point to them afterwards. Reconnect the storage first. Nothing was deleted.`);
    }
    const left = await deleteFiles(stored.flatMap((file) => (file.call ? filesOf(file.key) : [file.key])));
    if (left.length) throw new CrmConflictError(`${left.length} recording files could not be deleted from storage. Nothing else was deleted. Check the storage connection and try again.`);
  }

  await db.transaction(async (tx) => {
    await allowErasing(tx);
    // Nobody can add to it from here on.
    await tx.execute(sql`select 1 from organizations where id = ${organizationId} for update`);
    const tables = await orgTables(tx);
    await deleteTogether(tx, tables.names.map((table) => ({ table, where: belongsTo(tables, table, organizationId) })));
    for (const table of ["oauth_access_tokens", "oauth_refresh_tokens", "oauth_consents"]) {
      await tx.execute(sql`delete from ${sql.identifier(table)} where reference_id = ${organizationId}`);
    }
    await tx.execute(sql`delete from scheduled_job_runs where position(${organizationId} in job) > 0`);
    await tx.execute(sql`update sessions set active_organization_id = null, active_team_id = null where active_organization_id = ${organizationId}`);
    await tx.execute(sql`delete from organizations where id = ${organizationId}`);
  });
  console.info(`[privacy] organization ${organizationId} deleted by user ${ctx.userId}`);
}
