import type { NextRequest } from "next/server";
import { withOrgContext } from "@/lib/auth/context";
import { scoringErrorResponse } from "@/lib/scoring/http";
import { LEAD_TIERS, type LeadTier, type ScoredLeadsResponse } from "@/lib/scoring/icp";
import { listScoredLeads } from "@/lib/scoring/scoring.server";

/**
 * GET /api/scoring/leads[?tier=A][&limit=50][&offset=0] → { leads, total, byTier, computedAt }
 * — scored leads, best first, each with its reasons.
 */
export async function GET(request: NextRequest) {
  try {
    return await withOrgContext(request, async () => {
      const params = request.nextUrl.searchParams;
      const tierParam = params.get("tier");
      const tier = tierParam && (LEAD_TIERS as readonly string[]).includes(tierParam) ? (tierParam as LeadTier) : null;
      const body: ScoredLeadsResponse = await listScoredLeads({
        tier,
        limit: Number(params.get("limit") ?? 50) || 50,
        offset: Number(params.get("offset") ?? 0) || 0,
      });
      return Response.json(body);
    });
  } catch (error) {
    return scoringErrorResponse(error);
  }
}
