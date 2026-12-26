import type { NextRequest } from "next/server";
import { crmOperationErrorResponse } from "@/lib/crm/api";
import { parseUuid } from "@/lib/crm/categories";
import { requireCrmMutationContext } from "@/lib/crm/http";
import { CrmNotFoundError } from "@/lib/crm/repository";
import { runInOrganization } from "@/lib/tenancy/scope";
import { forgetLearned, getLearned } from "@/lib/writing/learning.server";

export async function DELETE(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const ctx = await requireCrmMutationContext(request);
    return await runInOrganization(ctx.organizationId, async () => {
      const id = parseUuid((await params).id, "id");
      if (!(await forgetLearned(ctx.userId, id))) throw new CrmNotFoundError("Learned message", id);
      return Response.json(await getLearned(ctx.userId));
    });
  } catch (error) {
    return crmOperationErrorResponse(error);
  }
}
