"use client";

import { useEffect, useSyncExternalStore } from "react";
import { NAV_BADGES_CHANGED, type NavBadges } from "./navConfig";

/**
 * The live counts (GET /api/nav/badges), kept once for the page: the sidebar
 * loads them and the bell reads its own from the same answer.
 */
let current: NavBadges | null = null;
const listeners = new Set<() => void>();
const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
};

function publish(badges: NavBadges) {
  current = badges;
  for (const listener of listeners) listener();
}

function load() {
  if (document.visibilityState !== "visible") return;
  // "Due today" is the person's own day: send where it ends.
  const now = new Date();
  const dayEnd = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1);
  fetch(`/api/nav/badges?dayEnd=${encodeURIComponent(dayEnd.toISOString())}`, { cache: "no-store" })
    .then((r) => (r.ok ? r.json() : null))
    .then((b: NavBadges | null) => { if (b) publish(b); })
    .catch(() => {});
}

/** For the sidebar: loads on navigation, every minute while visible, and on NAV_BADGES_CHANGED. */
export function useNavBadges(pathname: string): NavBadges | null {
  useEffect(() => { load(); }, [pathname]);
  useEffect(() => {
    const id = window.setInterval(load, 60_000);
    document.addEventListener("visibilitychange", load);
    window.addEventListener(NAV_BADGES_CHANGED, load);
    return () => {
      window.clearInterval(id);
      document.removeEventListener("visibilitychange", load);
      window.removeEventListener(NAV_BADGES_CHANGED, load);
    };
  }, []);
  return useSyncExternalStore(subscribe, () => current, () => null);
}

/** For the bell, which must not start a poll of its own. */
export function useUnreadNotifications(): number {
  return useSyncExternalStore(subscribe, () => current?.notificationsUnread ?? 0, () => 0);
}

/** What the bell just learned, ahead of the next poll. */
export function setUnreadNotifications(unread: number) {
  if (current && current.notificationsUnread !== unread) publish({ ...current, notificationsUnread: unread });
}
