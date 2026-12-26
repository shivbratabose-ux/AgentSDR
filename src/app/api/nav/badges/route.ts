import { sql } from "drizzle-orm";
import { resolveDayEnd } from "@/lib/crm/taskView";
import { authContextErrorResponse, withOrgContext } from "@/lib/auth/context";
import { db } from "@/lib/db";
import { canReview, countWaitingApprovals } from "@/lib/crm/approvals.server";
import { crmActionableSql } from "@/lib/crm/actionGroups.server";
import { currentOrganizationId } from "@/lib/tenancy/scope";
import type { NavBadges } from "@/components/nav/navConfig";

export const dynamic = "force-dynamic";

/**
 * GET /api/nav/badges — the sidebar's live counts, in one statement so the
 * sidebar's poll costs a single pooled connection for a moment.
 */
export async function GET(request: Request) {
  try {
    return await withOrgContext(request, async (ctx) => {
    const org = currentOrganizationId();
    // The Action required queue as its page counts it (actionGroups.server.ts):
    // drafts and classifications to review, errors, follow-ups and tasks past
    // due, meetings to answer, referrals, and human-run records with nothing next.
    const queueCondition = crmActionableSql({
      id: sql.raw("r.id"),
      workflowState: sql.raw("r.workflow_state"),
      nextActionAt: sql.raw("r.next_action_at"),
      pipelineId: sql.raw("r.pipeline_id"),
    });
    // The person's open tasks due before their day ends (the sidebar sends it; UTC otherwise).
    const dayEnd = resolveDayEnd(new URL(request.url).searchParams.get("dayEnd"), new Date());
    const [row] = await db.execute<Record<string, number>>(sql`
      SELECT
        (SELECT count(*) FROM crm_records r WHERE r.organization_id = ${org} AND ${queueCondition})::int AS action_required,
        (SELECT count(*) FROM crm_record_tasks t WHERE t.organization_id = ${org} AND t.status = 'open'
          AND t.assignee_user_id = ${ctx.userId} AND t.due_at < ${dayEnd.toISOString()}::timestamptz)::int AS my_tasks_due,
        (SELECT count(*) FROM whatsapp_chats c WHERE c.unread_count > 0
          AND c.account_id IN (SELECT id FROM whatsapp_accounts WHERE organization_id = ${org}))::int AS whatsapp_unread,
        (SELECT count(*) FROM crm_drafts d WHERE d.status = 'awaiting_review'
          AND d.crm_record_id IN (SELECT id FROM crm_records WHERE organization_id = ${org}))::int AS drafts,
        (SELECT count(*) FROM outreach_mailboxes WHERE organization_id = ${org} AND status = 'failed')::int
          + (SELECT count(*) FROM "LinkedInAccount" WHERE "organizationId" = ${org} AND status = 'DISCONNECTED')::int
          + (SELECT count(*) FROM whatsapp_accounts WHERE organization_id = ${org} AND status <> 'connected')::int AS accounts,
        (SELECT count(*) FROM notifications WHERE organization_id = ${org} AND user_id = ${ctx.userId} AND read_at IS NULL)::int AS notifications`);
    const approvalsWaiting = canReview(ctx) ? await countWaitingApprovals() : 0;
    const n = (v: unknown) => Number(v ?? 0) || 0;
    const body: NavBadges = {
      actionRequired: n(row?.action_required),
      approvalsWaiting,
      myTasksDue: n(row?.my_tasks_due),
      whatsappUnread: n(row?.whatsapp_unread),
      draftsAwaitingReview: n(row?.drafts),
      accountsNeedingAttention: n(row?.accounts),
      notificationsUnread: n(row?.notifications),
    };
    return Response.json(body, { headers: { "Cache-Control": "no-store" } });
    });
  } catch (error) {
    const denied = authContextErrorResponse(error);
    if (denied) return denied;
    console.error("[nav:badges]", error);
    return Response.json({ error: "Could not load counts" }, { status: 500 });
  }
}
