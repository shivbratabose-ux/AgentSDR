import type { NextRequest } from "next/server";
import { requireCrmMutationContext } from "@/lib/crm/http";
import { scoringErrorResponse } from "@/lib/scoring/http";
import type { ScoringSummary } from "@/lib/scoring/icp";
import { recomputeLeadScores } from "@/lib/scoring/scoring.server";
import { runInOrganization } from "@/lib/tenancy/scope";

/** POST /api/scoring/recompute → { summary } — rescore every lead against the current ICP. */
export async function POST(request: NextRequest) {
  try {
    const ctx = await requireCrmMutationContext(request);
    return await runInOrganization(ctx.organizationId, async () => {
      const summary: ScoringSummary = await recomputeLeadScores();
      return Response.json({ summary });
    });
  } catch (error) {
    return scoringErrorResponse(error);
  }
}
