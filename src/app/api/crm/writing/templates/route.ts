import type { NextRequest } from "next/server";
import { withOrgContext } from "@/lib/auth/context";
import { crmOperationErrorResponse, requireParsed } from "@/lib/crm/api";
import { parseUuid, readCrmJson } from "@/lib/crm/categories";
import { requireCrmMutationContext } from "@/lib/crm/http";
import { runInOrganization } from "@/lib/tenancy/scope";
import { parseTemplateInput, type WritingTemplatesResponse } from "@/lib/writing/templates";
import { createTemplate, listTemplates, templateValues } from "@/lib/writing/templates.server";

/** The person's own templates and the shared ones, with the lead's name and company when ?recordId= names one. */
export async function GET(request: NextRequest) {
  try {
    return await withOrgContext(request, async (ctx) => {
      const recordId = request.nextUrl.searchParams.get("recordId");
      const values = recordId ? await templateValues(parseUuid(recordId, "recordId")) : {};
      return Response.json({ templates: await listTemplates(ctx), values } satisfies WritingTemplatesResponse);
    });
  } catch (error) {
    return crmOperationErrorResponse(error);
  }
}

export async function POST(request: NextRequest) {
  try {
    const ctx = await requireCrmMutationContext(request);
    return await runInOrganization(ctx.organizationId, async () => {
      const input = requireParsed(parseTemplateInput(await readCrmJson(request)));
      return Response.json({ template: await createTemplate(ctx, input) }, { status: 201 });
    });
  } catch (error) {
    return crmOperationErrorResponse(error);
  }
}
