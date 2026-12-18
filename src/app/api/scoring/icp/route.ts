import type { NextRequest } from "next/server";
import { withOrgContext } from "@/lib/auth/context";
import { readCrmJson } from "@/lib/crm/categories";
import { requireCrmMutationContext } from "@/lib/crm/http";
import { scoringErrorResponse } from "@/lib/scoring/http";
import type { IcpResponse, ScoringSummary } from "@/lib/scoring/icp";
import { getIcp, recomputeLeadScores, saveIcp } from "@/lib/scoring/scoring.server";
import { runInOrganization } from "@/lib/tenancy/scope";

/** GET /api/scoring/icp → { config, isDefault, updatedAt, fields } — the ICP and the columns a rule may use. */
export async function GET(request: NextRequest) {
  try {
    return await withOrgContext(request, async () => {
      const body: IcpResponse = await getIcp();
      return Response.json(body);
    });
  } catch (error) {
    return scoringErrorResponse(error);
  }
}

/**
 * PUT /api/scoring/icp { config } → { ...IcpResponse, summary } — validates the
 * ICP against the organization's columns, saves it and rescores every lead.
 */
export async function PUT(request: NextRequest) {
  try {
    const ctx = await requireCrmMutationContext(request);
    return await runInOrganization(ctx.organizationId, async () => {
      const input = await readCrmJson(request);
      const config = input && typeof input === "object" && "config" in input ? (input as { config: unknown }).config : input;
      await saveIcp(config, ctx.userId);
      const summary: ScoringSummary = await recomputeLeadScores();
      const body: IcpResponse & { summary: ScoringSummary } = { ...(await getIcp()), summary };
      return Response.json(body);
    });
  } catch (error) {
    return scoringErrorResponse(error);
  }
}
