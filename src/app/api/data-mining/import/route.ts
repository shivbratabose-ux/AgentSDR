import type { NextRequest } from "next/server";
import { crmOperationErrorResponse, requireParsed } from "@/lib/crm/api";
import { readCrmJson } from "@/lib/crm/categories";
import { requireCrmMutationContext } from "@/lib/crm/http";
import { parseImportRequest } from "@/lib/dataMining/contract";
import { importMinedLeads } from "@/lib/dataMining/importLeads.server";
import { scoreNewLeadsQuietly } from "@/lib/scoring/jobs.server";
import { runInOrganization } from "@/lib/tenancy/scope";

/** POST /api/data-mining/import { leads: MinedLead[] } → MiningImportResult. Adds new people only. */
export async function POST(request: NextRequest) {
  try {
    const ctx = await requireCrmMutationContext(request);
    const leads = requireParsed(parseImportRequest(await readCrmJson(request)));
    return await runInOrganization(ctx.organizationId, async () => {
      const result = await importMinedLeads(leads);
      if (result.created > 0) await scoreNewLeadsQuietly();
      return Response.json(result);
    });
  } catch (error) {
    return crmOperationErrorResponse(error);
  }
}
