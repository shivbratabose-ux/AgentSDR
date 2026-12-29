import type { NextRequest } from "next/server";
import { crmOperationErrorResponse } from "@/lib/crm/api";
import { requireOrgContext } from "@/lib/auth/context";
import { membersWithTwoFactor } from "@/lib/auth/twoFactor.server";

/** GET: members of this organization with two-factor sign-in on. For owners and admins. */
export async function GET(request: NextRequest) {
  try {
    return Response.json({ members: await membersWithTwoFactor(await requireOrgContext(request)) });
  } catch (error) {
    return crmOperationErrorResponse(error);
  }
}
