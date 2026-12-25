import type { NextRequest } from "next/server";
import { withOrgContext } from "@/lib/auth/context";
import { crmOperationErrorResponse, routeActorRef } from "@/lib/crm/api";
import { parseUuid, readCrmJson } from "@/lib/crm/categories";
import { requireCrmMutationContext } from "@/lib/crm/http";
import { createRecordWhatsappGroup, loadRecordWhatsappGroup } from "@/lib/calls/groups.server";
import { runInOrganization } from "@/lib/tenancy/scope";
import { requireReviewerWhileApprovalOn } from "@/lib/crm/approvals.server";

type Context = { params: Promise<{ id: string }> };

/** GET /api/crm/records/:id/whatsapp-group → RecordWhatsappGroupResponse. */
export async function GET(request: NextRequest, { params }: Context) {
  try {
    return await withOrgContext(request, async () => Response.json(await loadRecordWhatsappGroup(parseUuid((await params).id, "record id"))));
  } catch (error) {
    return crmOperationErrorResponse(error);
  }
}

/**
 * POST /api/crm/records/:id/whatsapp-group (CreateRecordWhatsappGroupRequest)
 * → 201 { group }. Queues the group's creation on a customer number. 409 when
 * a live group already exists; 400 for a bad number or a station that is not
 * an active customer number.
 */
export async function POST(request: NextRequest, { params }: Context) {
  try {
    const ctx = await requireCrmMutationContext(request);
    return await runInOrganization(ctx.organizationId, async () => {
      const recordId = parseUuid((await params).id, "record id");
      const body = await readCrmJson(request);
      await requireReviewerWhileApprovalOn(ctx, "create a WhatsApp group with a lead");
      const result = await createRecordWhatsappGroup(recordId, body, { userId: ctx.userId, actorRef: routeActorRef(ctx) });
      return Response.json(result, { status: 201 });
    });
  } catch (error) {
    return crmOperationErrorResponse(error);
  }
}
