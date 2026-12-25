import type { NextRequest } from "next/server";
import { withOrgContext } from "@/lib/auth/context";
import { approvalPolicy } from "@/lib/crm/approvals.server";
import { crmOperationErrorResponse } from "@/lib/crm/api";

export const dynamic = "force-dynamic";

/** GET /api/crm/approvals/policy → ApprovalPolicy: whether this person's Send goes to a reviewer first. */
export async function GET(request: NextRequest) {
  try {
    return await withOrgContext(request, async (ctx) =>
      Response.json(await approvalPolicy(ctx), { headers: { "Cache-Control": "no-store" } }));
  } catch (error) {
    return crmOperationErrorResponse(error);
  }
}
