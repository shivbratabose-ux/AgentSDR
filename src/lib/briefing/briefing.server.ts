import "server-only";

import { and, eq } from "drizzle-orm";
import { parseRoles } from "@/lib/auth/context";
import { listOrgMembers } from "@/lib/auth/members";
import { channelRules } from "@/lib/channels/rules.server";
import { db } from "@/lib/db";
import { notifications } from "@/lib/notifications/schema";
import { addNotices, loadAllSettings } from "@/lib/notifications/store.server";
import type { NoticeMailer } from "@/lib/notifications/sweep.server";
import { inOrg } from "@/lib/tenancy/scope";
import { getToday } from "@/lib/today/today.server";
import { briefingEmail, briefingNotice, briefingSections, dayIn, dueBriefing, worthSending } from "./rules";

/**
 * Part of the `notifications` job: gives everyone whose briefing is due
 * theirs, once a day. Each is built from what that person sees on Today, with
 * their own roles. When the email fails, the notice stays un-emailed and goes
 * out with their next notification email instead.
 */
export async function sendBriefings(mailer: NoticeMailer | null, now = new Date()): Promise<{ added: number; emailed: number; failed: number }> {
  const summary = { added: 0, emailed: 0, failed: 0 };
  const settings = await loadAllSettings();
  if (![...settings.values()].some((one) => one.briefing.at)) return summary;
  const { timeZone } = await channelRules("general");
  for (const member of await listOrgMembers()) {
    const wants = settings.get(member.userId);
    const date = wants && dueBriefing(wants.briefing, timeZone, now);
    if (!date) continue;
    try {
      const mine = and(inOrg(notifications), eq(notifications.userId, member.userId), eq(notifications.dedupeKey, `briefing:${date}`));
      const [told] = await db.select({ id: notifications.id }).from(notifications).where(mine).limit(1);
      if (told) continue;
      const today = await getToday({ userId: member.userId, roles: parseRoles(member.role ?? "") }, { scope: "mine", ...dayIn(timeZone, now), now });
      if (!worthSending(today)) continue;
      // Another process may have been first; only the one that adds it sends the email.
      if (!(await addNotices([{ userId: member.userId, ...briefingNotice(date, today) }]))) continue;
      summary.added += 1;
      if (!mailer || !wants.email || !member.email) continue;
      await mailer.send(briefingEmail({ to: member.email, baseUrl: mailer.baseUrl, date, sections: briefingSections(today, timeZone, now) }));
      await db.update(notifications).set({ emailedAt: now }).where(mine);
      summary.emailed += 1;
    } catch (error) {
      summary.failed += 1;
      console.error(`[briefing] member ${member.userId}:`, error instanceof Error ? error.message : error);
    }
  }
  return summary;
}
