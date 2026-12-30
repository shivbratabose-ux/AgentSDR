import type { NextRequest } from "next/server";
import { crmOperationErrorResponse } from "@/lib/crm/api";
import { assertExactKeys, assertObject, CrmConfigurationValidationError, parseUuid, readCrmJson } from "@/lib/crm/categories";
import { requireCrmMutationContext } from "@/lib/crm/http";
import { CrmNotFoundError } from "@/lib/crm/repository";
import { runInOrganization } from "@/lib/tenancy/scope";
import { correctLearned, forgetLearned, getLearned } from "@/lib/writing/learning.server";

/** PUT { body }: the person corrects what was learned. */
export async function PUT(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const ctx = await requireCrmMutationContext(request);
    return await runInOrganization(ctx.organizationId, async () => {
      const id = parseUuid((await params).id, "id");
      const value = await readCrmJson(request);
      assertObject(value);
      assertExactKeys(value, ["body"]);
      if (typeof value.body !== "string") throw new CrmConfigurationValidationError("body must be text");
      if (!(await correctLearned(ctx.userId, id, value.body))) throw new CrmNotFoundError("Learned message", id);
      return Response.json(await getLearned(ctx.userId));
    });
  } catch (error) {
    return crmOperationErrorResponse(error);
  }
}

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
