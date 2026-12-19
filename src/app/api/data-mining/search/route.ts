import type { NextRequest } from "next/server";
import { crmOperationErrorResponse, requireParsed } from "@/lib/crm/api";
import { readCrmJson } from "@/lib/crm/categories";
import { requireCrmMutationContext } from "@/lib/crm/http";
import { parseSearchRequest } from "@/lib/dataMining/contract";
import { searchLeads } from "@/lib/dataMining/openleads.server";

export const dynamic = "force-dynamic";

/** POST /api/data-mining/search MiningSearchRequest → NDJSON of MiningEvent. Closing the request stops the search. */
export async function POST(request: NextRequest) {
  try {
    const ctx = await requireCrmMutationContext(request);
    const search = requireParsed(parseSearchRequest(await readCrmJson(request)));
    const stream = await searchLeads(ctx.organizationId, search, request.signal);
    return new Response(stream, {
      headers: { "Content-Type": "application/x-ndjson; charset=utf-8", "Cache-Control": "no-store", "X-Accel-Buffering": "no" },
    });
  } catch (error) {
    return crmOperationErrorResponse(error);
  }
}
