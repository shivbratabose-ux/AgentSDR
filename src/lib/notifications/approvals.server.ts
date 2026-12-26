import "server-only";

import { and, eq, isNull } from "drizzle-orm";
import { can, parseRoles } from "@/lib/auth/context";
import { listOrgMembers } from "@/lib/auth/members";
import { db } from "@/lib/db";
import { inOrg } from "@/lib/tenancy/scope";
import { noticeLeads } from "./leads.server";
import { approvalDecidedNotice, approvalWaitingKey, approvalWaitingNotice, type ApprovalResult, type NewNotice } from "./rules";
import { notifications } from "./schema";
import { addNotices } from "./store.server";

/**
 * Notices about approvals, written as they happen. Every function here runs
 * after the approval's own transaction has committed and never throws: a
 * notice that fails must not undo a decision or a send.
 */
async function quietly(what: string, work: () => Promise<unknown>): Promise<void> {
  try { await work(); } catch (error) { console.error(`[notifications] ${what}:`, error instanceof Error ? error.message : error); }
}

/** Everyone who may approve, for each waiting request. */
export async function waitingNotices(requests: readonly { id: string; recordId: string; requestedBy: string }[]): Promise<NewNotice[]> {
  if (!requests.length) return [];
  const [members, leads] = await Promise.all([listOrgMembers(), noticeLeads(requests.map((request) => request.recordId))]);
  // Also the person who asked, when they can approve: an AI assistant asks in its user's name, and its request still needs a person.
  const reviewers = members.filter((member) => can({ roles: parseRoles(member.role ?? "") }, { approvals: ["review"] }));
  return requests.flatMap((request) => {
    const lead = leads.get(request.recordId);
    return lead ? reviewers.map(({ userId }) => ({ userId, ...approvalWaitingNotice(request, lead) })) : [];
  });
}

export function notifyApprovalRequested(request: { id: string; recordId: string; requestedBy: string }): Promise<void> {
  return quietly(`approval ${request.id} requested`, async () => { await addNotices(await waitingNotices([request])); });
}

/** Tells the person who asked, and takes the request off the other reviewers' bells. */
export function notifyApprovalDecided(
  approval: { id: string; recordId: string; requestedByUserId: string | null; decidedByUserId: string; decidedBy: string; note: string | null },
  result: ApprovalResult,
): Promise<void> {
  return quietly(`approval ${approval.id} decided`, async () => {
    await db.update(notifications).set({ readAt: new Date() })
      .where(and(inOrg(notifications), eq(notifications.dedupeKey, approvalWaitingKey(approval.id)), isNull(notifications.readAt)));
    const { requestedByUserId } = approval;
    if (!requestedByUserId || requestedByUserId === approval.decidedByUserId) return;
    const [members, leads] = await Promise.all([listOrgMembers(), noticeLeads([approval.recordId])]);
    const lead = leads.get(approval.recordId);
    if (!lead || !members.some((member) => member.userId === requestedByUserId)) return;
    await addNotices([{ userId: requestedByUserId, ...approvalDecidedNotice(approval, result, lead) }]);
  });
}
