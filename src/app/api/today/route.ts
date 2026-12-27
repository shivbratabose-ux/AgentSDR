import type { NextRequest } from "next/server";
import { authContextErrorResponse, withOrgContext } from "@/lib/auth/context";
import { resolveDayBounds } from "@/lib/crm/taskView";
import { getToday } from "@/lib/today/today.server";

export const dynamic = "force-dynamic";

/**
 * GET /api/today?scope=mine|all&dayStart&dayEnd — the Today page. The browser
 * sends its own day; the server's clock may be on another date.
 */
export async function GET(request: NextRequest) {
  try {
    return await withOrgContext(request, async (ctx) => {
      const params = request.nextUrl.searchParams;
      const now = new Date();
      const day = resolveDayBounds(params.get("dayStart"), params.get("dayEnd"), now);
      const today = await getToday(ctx, { scope: params.get("scope") === "all" ? "all" : "mine", ...day, now });
      return Response.json(today, { headers: { "Cache-Control": "no-store" } });
    });
  } catch (error) {
    const denied = authContextErrorResponse(error);
    if (denied) return denied;
    console.error("[today]", error);
    return Response.json({ error: "Could not load today's work" }, { status: 500 });
  }
}
