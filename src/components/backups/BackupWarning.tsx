"use client";

import { useEffect, useState, useSyncExternalStore } from "react";
import { RiAlertLine, RiCloseLine } from "@remixicon/react";
import { backupWarning, type BackupHealth } from "@/lib/backups/status";

const RECHECK_MS = 15 * 60_000;

export const backupTime = (iso: string) =>
  new Date(iso).toLocaleString(undefined, { day: "numeric", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit" });

/** Across the top of the app when the daily backups fail or stop; only people who run this copy get it. */
export function BackupWarning() {
  const [health, setHealth] = useState<BackupHealth | null>(null);
  const [hidden, setHidden] = useState(false);

  useEffect(() => {
    let active = true;
    const check = async () => {
      try {
        const response = await fetch("/api/backups/status");
        if (!response.ok) return;
        const body = (await response.json()) as { backups: BackupHealth | null };
        if (active) setHealth(body.backups);
      } catch {
        // Offline or restarting: the next check says.
      }
    };
    void check();
    const timer = window.setInterval(() => void check(), RECHECK_MS);
    return () => {
      active = false;
      window.clearInterval(timer);
    };
  }, []);

  const message = health && backupWarning(health, backupTime);
  if (!message || hidden) return null;
  return (
    <div role="alert" className="flex shrink-0 items-start gap-2 border-b border-warning-light bg-warning-lighter px-4 py-2 text-paragraph-sm text-warning-dark">
      <RiAlertLine className="mt-0.5 size-4 shrink-0" aria-hidden="true" />
      <span className="min-w-0 flex-1">{message}</span>
      <button type="button" aria-label="Hide until the page is reloaded" onClick={() => setHidden(true)} className="rounded-md p-0.5 outline-none hover:bg-warning-light focus-visible:ring-2 focus-visible:ring-primary-base">
        <RiCloseLine className="size-4" aria-hidden="true" />
      </button>
    </div>
  );
}

const noSubscription = () => () => {};

/** "Last backup" in Settings → Organization. */
export function BackupStatusLine({ health }: { health: BackupHealth }) {
  // Only in the browser: the server does not know the reader's time zone, and
  // the text it rendered would stay.
  const inBrowser = useSyncExternalStore(noSubscription, () => true, () => false);
  if (!inBrowser) return <p className="text-paragraph-sm text-text-sub-600">…</p>;
  const warning = backupWarning(health, backupTime);
  return <p className="text-paragraph-sm text-text-sub-600">{warning ?? `Last backup: ${backupTime(health.lastSuccessAt!)}. It was read back in full.`}</p>;
}
