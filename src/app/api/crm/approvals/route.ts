import type { NextRequest } from "next/server";
import { withOrgContext } from "@/lib/auth/context";
import type { ApprovalsResponse } from "@/lib/crm/approvalRules";
import { approvalPolicy, countWaitingApprovals, listApprovals } from "@/lib/crm/approvals.server";
import { crmOperationErrorResponse } from "@/lib/crm/api";
import { parseUuid } from "@/lib/crm/categories";

export const dynamic = "force-dynamic";

/**
 * GET /api/crm/approvals?view=waiting|decided → ApprovalsResponse: the queue
 * oldest first, or past decisions newest first. `?draftId=` gives one draft's
 * requests, newest first. Every member can read them; deciding takes the
 * approvals permission (./[id]/decision).
 */
export async function GET(request: NextRequest) {
  try {
    return await withOrgContext(request, async (ctx) => {
      const params = request.nextUrl.searchParams;
      const draftId = params.get("draftId");
      const [policy, approvals, pending] = await Promise.all([
        approvalPolicy(ctx),
        listApprovals(draftId ? { draftId: parseUuid(draftId, "draftId") } : { view: params.get("view") === "decided" ? "decided" : "waiting" }),
        countWaitingApprovals(),
      ]);
      const body: ApprovalsResponse = { policy, approvals, pending };
      return Response.json(body, { headers: { "Cache-Control": "no-store" } });
    });
  } catch (error) {
    return crmOperationErrorResponse(error);
  }
}
