import type { NextRequest } from "next/server";
import { withOrgContext } from "@/lib/auth/context";
import { crmOperationErrorResponse, requireParsed } from "@/lib/crm/api";
import { readCrmJson } from "@/lib/crm/categories";
import { requireCrmMutationContext } from "@/lib/crm/http";
import { runInOrganization } from "@/lib/tenancy/scope";
import { loadWritingProfile, saveWritingProfile } from "@/lib/writing/profile.server";
import { EMPTY_WRITING_PROFILE, parseWritingProfile } from "@/lib/writing/style";

/** The signed-in person's own writing profile; there is no way to name another person's. */
export async function GET(request: NextRequest) {
  try {
    return await withOrgContext(request, async (ctx) => Response.json({ profile: await loadWritingProfile(ctx.userId) ?? EMPTY_WRITING_PROFILE }));
  } catch (error) {
    return crmOperationErrorResponse(error);
  }
}

export async function PUT(request: NextRequest) {
  try {
    const ctx = await requireCrmMutationContext(request);
    return await runInOrganization(ctx.organizationId, async () => {
      const profile = requireParsed(parseWritingProfile(await readCrmJson(request)));
      return Response.json({ profile: await saveWritingProfile(ctx.userId, profile) });
    });
  } catch (error) {
    return crmOperationErrorResponse(error);
  }
}
