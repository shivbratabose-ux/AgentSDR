import type { NextRequest } from "next/server";
import { crmOperationErrorResponse } from "@/lib/crm/api";
import { CrmRequestError, requireCrmMutationContext } from "@/lib/crm/http";
import { attentionForContact } from "@/lib/inbox/attention.server";
import { summarizeThread } from "@/lib/inbox/threadSummary.server";
import { runInOrganization } from "@/lib/tenancy/scope";
import { isUuid } from "@/lib/inbox/ids";

/** POST { again?: boolean } — the conversation's AI summary, written now unless a current one is stored. */
export async function POST(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const ctx = await requireCrmMutationContext(request);
    return await runInOrganization(ctx.organizationId, async () => {
      const { id } = await params;
      if (!isUuid(id)) throw new CrmRequestError("This conversation was not found.", 404, "NOT_FOUND");
      const body = (await request.json().catch(() => null)) as { again?: unknown } | null;
      const summary = await summarizeThread(id, { again: body?.again === true });
      // The urgency it read may move the conversation's priority.
      return Response.json({ summary, attention: await attentionForContact(id) });
    });
  } catch (error) {
    return crmOperationErrorResponse(error);
  }
}
