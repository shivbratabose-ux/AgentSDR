import type { NextRequest } from "next/server";
import { crmOperationErrorResponse } from "@/lib/crm/api";
import { readCrmJson } from "@/lib/crm/categories";
import { requireCrmMutationContext } from "@/lib/crm/http";
import { runInOrganization } from "@/lib/tenancy/scope";
import { parseRewriteInput, rewriteText } from "@/lib/writing/rewrite.server";
import type { RewriteResponse } from "@/lib/writing/tools";

/** Versions of the text in an editor. Saves nothing (src/lib/writing/rewrite.server.ts). */
export async function POST(request: NextRequest) {
  try {
    const ctx = await requireCrmMutationContext(request);
    return await runInOrganization(ctx.organizationId, async () => {
      const input = parseRewriteInput(await readCrmJson(request));
      return Response.json({ versions: await rewriteText(input, ctx.userId) } satisfies RewriteResponse);
    });
  } catch (error) {
    return crmOperationErrorResponse(error);
  }
}
