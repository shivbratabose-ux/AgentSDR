import type { NextRequest } from "next/server";
import { withOrgContext } from "@/lib/auth/context";
import { crmOperationErrorResponse } from "@/lib/crm/api";
import { miningStatus } from "@/lib/dataMining/openleads.server";

/** GET /api/data-mining/status → MiningStatus: whether OpenLeads is set up and answering. */
export async function GET(request: NextRequest) {
  try {
    return await withOrgContext(request, async () => Response.json(await miningStatus()));
  } catch (error) {
    return crmOperationErrorResponse(error);
  }
}
