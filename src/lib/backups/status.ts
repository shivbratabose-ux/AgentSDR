/**
 * Whether the daily database backups are healthy, from the status file the
 * backup container writes (docker/backup.sh). Pure, so the page, the banner
 * and the tests share one rule.
 */
export type BackupHealth = {
  state: "ok" | "failed" | "stale" | "never";
  /** ISO time of the last verified backup. */
  lastSuccessAt: string | null;
};

/** A day's backup plus a day's grace: a stopped backup container writes no failure, only silence. */
export const BACKUP_STALE_HOURS = 48;

const time = (value: unknown): string | null =>
  typeof value === "string" && Number.isFinite(Date.parse(value)) ? new Date(value).toISOString() : null;

/** `text` is the status file, or null when it is missing or cannot be read. */
export function backupHealth(text: string | null, now: Date): BackupHealth {
  let status: Record<string, unknown> = {};
  try {
    const parsed: unknown = JSON.parse(text ?? "{}");
    if (parsed && typeof parsed === "object") status = parsed as Record<string, unknown>;
  } catch {
    // Unreadable is the same as absent: nothing shows a backup exists.
  }
  const lastSuccessAt = time(status.lastSuccessAt);
  if (status.problem) return { state: "failed", lastSuccessAt };
  if (!lastSuccessAt) return { state: "never", lastSuccessAt: null };
  const stale = now.getTime() - Date.parse(lastSuccessAt) > BACKUP_STALE_HOURS * 3_600_000;
  return { state: stale ? "stale" : "ok", lastSuccessAt };
}

/** What to tell the people who run this copy, or null when all is well. */
export function backupWarning(health: BackupHealth, when: (iso: string) => string): string | null {
  if (health.state === "ok") return null;
  const last = health.lastSuccessAt ? `The last good backup is from ${when(health.lastSuccessAt)}.` : "There is no good backup yet.";
  if (health.state === "failed") return `The latest database backup failed. ${last} It is tried again every hour.`;
  if (health.state === "stale") return `Database backups have stopped. ${last} Check that the backup container is running.`;
  return "No database backup has been made yet. Check that the backup container is running.";
}
