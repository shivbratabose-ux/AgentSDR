import type { NextRequest } from "next/server";
import { crmOperationErrorResponse } from "@/lib/crm/api";
import { withOrgContext } from "@/lib/auth/context";
import { findPeople } from "@/lib/privacy/requests.server";

/** GET ?q=: people to export or erase, by name, email or LinkedIn address. */
export async function GET(request: NextRequest) {
  try {
    const query = request.nextUrl.searchParams.get("q") ?? "";
    return await withOrgContext(request, async (ctx) => Response.json({ people: await findPeople(ctx, query) }));
  } catch (error) {
    return crmOperationErrorResponse(error);
  }
}
