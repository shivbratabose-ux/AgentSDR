"use client";

import Link from "next/link";
import { useState } from "react";
import { RiCalendarCheckLine, RiCalendarEventLine, RiCheckDoubleLine, RiMailUnreadLine, RiNotification3Line, RiSettings3Line, RiShieldCheckLine, RiSunLine, RiFlashlightLine, RiTaskLine, RiTimeLine, type RemixiconComponentType } from "@remixicon/react";
import * as Popover from "@/components/alignui/popover";
import { agoLabel, type NotificationItem, type NotificationKind, type NotificationListResponse } from "@/lib/notifications/rules";
import { cn } from "@/utils/cn";
import { setUnreadNotifications, useUnreadNotifications } from "./navBadges";

const KIND_ICONS: Record<NotificationKind, RemixiconComponentType> = {
  task_due: RiTaskLine,
  follow_up_due: RiCalendarCheckLine,
  reply_overdue: RiMailUnreadLine,
  approval_waiting: RiTimeLine,
  approval_decided: RiShieldCheckLine,
  meeting_soon: RiCalendarEventLine,
  briefing: RiSunLine,
  automation: RiFlashlightLine,
};

async function request(path: string, init?: RequestInit): Promise<NotificationListResponse> {
  const response = await fetch(`/api/notifications${path}`, { cache: "no-store", ...init });
  if (!response.ok) throw new Error("Could not load your notifications.");
  return response.json() as Promise<NotificationListResponse>;
}

/** The bell and its list. The count comes with the sidebar's; the list is read when it opens. */
export function NotificationBell({ side, align, className }: { side: "bottom" | "right"; align: "start" | "end"; className?: string }) {
  const unread = useUnreadNotifications();
  const [open, setOpen] = useState(false);
  const [data, setData] = useState<NotificationListResponse | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = async (path: string, init?: RequestInit) => {
    setError(null);
    try {
      const next = await request(path, init);
      setData(next);
      setUnreadNotifications(next.unread);
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "Could not load your notifications.");
    }
  };
  const markRead = (ids: string[] | null) =>
    load("/read", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ ids }), keepalive: true });

  return (
    <Popover.Root open={open} onOpenChange={(next) => { setOpen(next); if (next) void load(""); }}>
      <Popover.Trigger asChild>
        <button
          type="button"
          aria-label={unread ? `Notifications, ${unread} unread` : "Notifications"}
          title="Notifications"
          className={cn("relative flex size-8 shrink-0 items-center justify-center rounded-lg text-text-soft-400 outline-none transition hover:bg-bg-weak-50 hover:text-text-strong-950 focus-visible:ring-2 focus-visible:ring-primary-base", className)}
        >
          <RiNotification3Line className="size-[18px]" />
          {unread > 0 && (
            <span aria-hidden="true" className="absolute -top-0.5 left-1/2 min-w-4 rounded-full bg-error-base px-1 text-center text-[10px] font-medium leading-4 text-static-white ring-2 ring-bg-white-0">
              {unread > 99 ? "99+" : unread}
            </span>
          )}
        </button>
      </Popover.Trigger>
      <Popover.Content side={side} align={align} sideOffset={8} showArrow={false} aria-label="Notifications" className="flex max-h-[min(32rem,var(--radix-popover-content-available-height))] w-[min(24rem,calc(100vw-1.5rem))] flex-col p-0">
        <div className="flex shrink-0 items-center justify-between gap-2 border-b border-stroke-soft-200 px-4 py-3">
          <p className="text-label-sm text-text-strong-950">Notifications</p>
          <div className="flex items-center gap-1">
            {Boolean(data?.unread) && (
              <button type="button" onClick={() => void markRead(null)} className="flex items-center gap-1 rounded-md px-1.5 py-1 text-label-xs text-text-sub-600 outline-none hover:bg-bg-weak-50 focus-visible:ring-2 focus-visible:ring-primary-base">
                <RiCheckDoubleLine className="size-4" aria-hidden="true" /> Mark all read
              </button>
            )}
            <Link href="/settings/notifications" onClick={() => setOpen(false)} aria-label="Notification settings" className="rounded-md p-1 text-text-soft-400 outline-none hover:bg-bg-weak-50 hover:text-text-strong-950 focus-visible:ring-2 focus-visible:ring-primary-base">
              <RiSettings3Line className="size-4" />
            </Link>
          </div>
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto" aria-live="polite">
          {error && <p role="alert" className="px-4 py-3 text-paragraph-sm text-error-base">{error}</p>}
          {!data && !error && <p className="px-4 py-6 text-paragraph-sm text-text-sub-600">Loading…</p>}
          {data && !data.items.length && (
            <p className="px-4 py-6 text-paragraph-sm text-text-sub-600">Nothing yet. Due tasks and follow-ups, overdue replies and approvals appear here.</p>
          )}
          {data && data.items.length > 0 && (
            <ul className="divide-y divide-stroke-soft-200">
              {data.items.map((item) => (
                <NoticeRow key={item.id} item={item} onOpen={() => { setOpen(false); if (!item.read) void markRead([item.id]); }} />
              ))}
            </ul>
          )}
        </div>
      </Popover.Content>
    </Popover.Root>
  );
}

function NoticeRow({ item, onOpen }: { item: NotificationItem; onOpen: () => void }) {
  const Icon = KIND_ICONS[item.kind];
  return (
    <li>
      <Link href={item.href} onClick={onOpen} className="flex gap-3 px-4 py-3 outline-none transition hover:bg-bg-weak-50 focus-visible:bg-bg-weak-50">
        <Icon className={cn("mt-0.5 size-4 shrink-0", item.read ? "text-text-soft-400" : "text-primary-base")} aria-hidden="true" />
        <span className="min-w-0 flex-1">
          <span className={cn("block wrap-break-word text-paragraph-sm", item.read ? "text-text-sub-600" : "font-medium text-text-strong-950")}>{item.title}</span>
          {item.body && <span className="mt-0.5 line-clamp-2 block wrap-break-word text-paragraph-xs text-text-sub-600">{item.body}</span>}
          <span className="mt-1 block text-paragraph-xs text-text-soft-400">{agoLabel(item.createdAt, new Date())}</span>
        </span>
        {!item.read && <span className="mt-1.5 size-2 shrink-0 rounded-full bg-primary-base"><span className="sr-only">Unread</span></span>}
      </Link>
    </li>
  );
}
