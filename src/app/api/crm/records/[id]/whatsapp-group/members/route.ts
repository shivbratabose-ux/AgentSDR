import type { NextRequest } from "next/server";
import { crmOperationErrorResponse } from "@/lib/crm/api";
import { parseUuid, readCrmJson } from "@/lib/crm/categories";
import { requireCrmMutationContext } from "@/lib/crm/http";
import { addWhatsappGroupMembers } from "@/lib/calls/groups.server";
import { runInOrganization } from "@/lib/tenancy/scope";
import { requireReviewerWhileApprovalOn } from "@/lib/crm/approvals.server";

/**
 * POST /api/crm/records/:id/whatsapp-group/members (AddWhatsappGroupMembersRequest)
 * → { group }: the people are added by the customer number's worker; the
 * view's `pending` says while that runs. 409 without an active group.
 */
export async function POST(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const ctx = await requireCrmMutationContext(request);
    return await runInOrganization(ctx.organizationId, async () => {
      const recordId = parseUuid((await params).id, "record id");
      await requireReviewerWhileApprovalOn(ctx, "add people to a WhatsApp group");
      return Response.json(await addWhatsappGroupMembers(recordId, await readCrmJson(request)));
    });
  } catch (error) {
    return crmOperationErrorResponse(error);
  }
}
