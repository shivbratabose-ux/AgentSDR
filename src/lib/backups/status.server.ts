import "server-only";
import { readFile } from "node:fs/promises";
import { isPlatformOperator, type OrgContext } from "@/lib/auth/context";
import { backupHealth, type BackupHealth } from "./status";

/**
 * The backups' health for someone who runs this copy, else null: also null
 * where the backup service is not set up (BACKUP_STATUS_FILE unset). It covers
 * the whole database, so other organizations' admins do not see it.
 */
export async function backupHealthFor(ctx: Pick<OrgContext, "organizationId" | "roles">): Promise<BackupHealth | null> {
  const file = process.env.BACKUP_STATUS_FILE;
  if (!file || !(await isPlatformOperator(ctx))) return null;
  const text = await readFile(/* turbopackIgnore: true */ file, "utf8").catch(() => null);
  return backupHealth(text, new Date());
}
