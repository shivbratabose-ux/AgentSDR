import "server-only";

import { sql } from "drizzle-orm";
import { db } from "@/lib/db";
import { accountBlockers, type AccountBlocker } from "./rules";

/** Organizations this person has to hand over or delete before their own account can go. */
export async function accountDeletionBlockers(userId: string): Promise<AccountBlocker[]> {
  const rows = await db.execute<{ name: string; is_owner: boolean; owners: number; members: number }>(sql`
    select o.name, me.role ~ '\\mowner\\M' as is_owner,
      (select count(*)::int from members m where m.organization_id = o.id and m.role ~ '\\mowner\\M') as owners,
      (select count(*)::int from members m where m.organization_id = o.id) as members
    from members me join organizations o on o.id = me.organization_id where me.user_id = ${userId} order by o.name`);
  return accountBlockers(rows.map((row) => ({ organizationName: row.name, isOwner: row.is_owner, owners: row.owners, members: row.members })));
}
