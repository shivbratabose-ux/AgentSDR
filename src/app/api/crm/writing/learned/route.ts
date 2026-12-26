import type { NextRequest } from "next/server";
import { withOrgContext } from "@/lib/auth/context";
import { crmOperationErrorResponse } from "@/lib/crm/api";
import { assertExactKeys, assertObject, CrmConfigurationValidationError, readCrmJson } from "@/lib/crm/categories";
import { requireCrmMutationContext } from "@/lib/crm/http";
import { runInOrganization } from "@/lib/tenancy/scope";
import { forgetLearned, getLearned, setLearning } from "@/lib/writing/learning.server";

/** What the AI learned from the signed-in person's own sent messages; there is no way to name another person. */
export async function GET(request: NextRequest) {
  try {
    return await withOrgContext(request, async (ctx) => Response.json(await getLearned(ctx.userId)));
  } catch (error) {
    return crmOperationErrorResponse(error);
  }
}

export async function PUT(request: NextRequest) {
  try {
    const ctx = await requireCrmMutationContext(request);
    return await runInOrganization(ctx.organizationId, async () => {
      const value = await readCrmJson(request);
      assertObject(value);
      assertExactKeys(value, ["enabled"]);
      if (typeof value.enabled !== "boolean") throw new CrmConfigurationValidationError("enabled must be true or false");
      await setLearning(ctx.userId, value.enabled);
      return Response.json(await getLearned(ctx.userId));
    });
  } catch (error) {
    return crmOperationErrorResponse(error);
  }
}

/** Forget everything learned so far. */
export async function DELETE(request: NextRequest) {
  try {
    const ctx = await requireCrmMutationContext(request);
    return await runInOrganization(ctx.organizationId, async () => {
      await forgetLearned(ctx.userId, null);
      return Response.json(await getLearned(ctx.userId));
    });
  } catch (error) {
    return crmOperationErrorResponse(error);
  }
}
