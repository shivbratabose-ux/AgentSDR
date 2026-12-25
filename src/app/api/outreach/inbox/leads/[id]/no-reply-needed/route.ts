import type { NextRequest } from "next/server";
import { crmOperationErrorResponse } from "@/lib/crm/api";
import { CrmRequestError, requireCrmMutationContext } from "@/lib/crm/http";
import { attentionForContact, setNoReplyNeeded } from "@/lib/inbox/attention.server";
import { runInOrganization } from "@/lib/tenancy/scope";
import { isUuid } from "@/lib/inbox/ids";

/** PUT { messageId, noReplyNeeded } — takes that received email off "Needs reply", or puts it back. */
export async function PUT(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const ctx = await requireCrmMutationContext(request);
    return await runInOrganization(ctx.organizationId, async () => {
      const { id } = await params;
      const body = (await request.json().catch(() => null)) as { messageId?: unknown; noReplyNeeded?: unknown } | null;
      if (typeof body?.noReplyNeeded !== "boolean") throw new CrmRequestError("noReplyNeeded must be true or false.", 400, "INVALID_REQUEST");
      if (!isUuid(id) || !isUuid(body.messageId) || !(await setNoReplyNeeded(id, body.messageId, body.noReplyNeeded, ctx.userId))) {
        throw new CrmRequestError("This email was not found.", 404, "NOT_FOUND");
      }
      return Response.json({ attention: await attentionForContact(id) });
    });
  } catch (error) {
    return crmOperationErrorResponse(error);
  }
}
