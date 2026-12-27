import type { NextRequest } from "next/server";
import { crmOperationErrorResponse } from "@/lib/crm/api";
import { parseUuid } from "@/lib/crm/categories";
import { requireCrmMutationContext } from "@/lib/crm/http";
import { setPersonContacted } from "@/lib/leads/contacted.server";
import { runInOrganization } from "@/lib/tenancy/scope";

type Params = { params: Promise<{ personId: string }> };

/** PUT marks a person as contacted outside AgentSDR; DELETE takes it back. */
async function setContacted(request: NextRequest, { params }: Params, contacted: boolean) {
  try {
    const ctx = await requireCrmMutationContext(request);
    return await runInOrganization(ctx.organizationId, async () => {
      const personId = parseUuid((await params).personId, "person id");
      if (!(await setPersonContacted(personId, contacted, ctx.userId))) return Response.json({ error: "Person not found" }, { status: 404 });
      return Response.json({ contacted });
    });
  } catch (error) {
    return crmOperationErrorResponse(error);
  }
}

export const PUT = (request: NextRequest, context: Params) => setContacted(request, context, true);
export const DELETE = (request: NextRequest, context: Params) => setContacted(request, context, false);
