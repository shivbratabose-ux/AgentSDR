import type { NextRequest } from "next/server";
import { crmOperationErrorResponse } from "@/lib/crm/api";
import { CrmConfigurationValidationError, readCrmJson } from "@/lib/crm/categories";
import { requireCrmMutationContext } from "@/lib/crm/http";
import { draftMeetingFollowUp } from "@/lib/crm/meetingFollowUp.server";
import { CrmNotFoundError } from "@/lib/crm/repository";
import { parseFollowUpEmailRequest } from "@/lib/meetings/followUpEmail";
import { parseMeetingEntryId } from "@/lib/meetings/logRules";
import { runInOrganization } from "@/lib/tenancy/scope";

/**
 * POST /api/meetings/log/:id/follow-up-email { mention?, mailbox? } → FollowUpEmailResult.
 * Has the AI write the meeting's follow-up email as a draft on its lead.
 * Nothing is sent: a person reviews and sends it like any draft.
 */
export async function POST(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const ctx = await requireCrmMutationContext(request);
    return await runInOrganization(ctx.organizationId, async () => {
      const raw = decodeURIComponent((await params).id);
      const ref = parseMeetingEntryId(raw);
      if (!ref) throw new CrmNotFoundError("Meeting", raw);
      const body = parseFollowUpEmailRequest(await readCrmJson(request));
      if ("error" in body) throw new CrmConfigurationValidationError(body.error);
      return Response.json(await draftMeetingFollowUp(ref, body.value, ctx.userId));
    });
  } catch (error) {
    return crmOperationErrorResponse(error);
  }
}
