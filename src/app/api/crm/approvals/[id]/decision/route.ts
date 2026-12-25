import type { NextRequest } from "next/server";
import { requirePermission } from "@/lib/auth/context";
import { crmOperationErrorResponse, routeActorRef } from "@/lib/crm/api";
import { decideApproval } from "@/lib/crm/approvalDecisions.server";
import { APPROVAL_DECISIONS, APPROVAL_NOTE_MAX, approvalNoteError, type ApprovalDecision } from "@/lib/crm/approvalRules";
import { assertExactKeys, assertObject, CrmConfigurationValidationError, parseOptionalText, parseUuid, readCrmJson } from "@/lib/crm/categories";
import { requireCrmMutationContext } from "@/lib/crm/http";
import { runInOrganization } from "@/lib/tenancy/scope";

/**
 * POST /api/crm/approvals/:id/decision { decision, note?, rewrite? } →
 * ApprovalDecisionResponse. approve sends the message, reject discards the
 * draft, request_changes hands it back (`rewrite`: the AI rewrites it from
 * the note and it is queued again). 403 without the approvals permission;
 * 409 when someone already decided or the message changed since.
 */
export async function POST(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const ctx = await requireCrmMutationContext(request);
    requirePermission(ctx, { approvals: ["review"] });
    return await runInOrganization(ctx.organizationId, async () => {
      const approvalId = parseUuid((await params).id, "approval id");
      const value = await readCrmJson(request);
      assertObject(value);
      assertExactKeys(value, ["decision", "note", "rewrite"]);
      if (!(APPROVAL_DECISIONS as readonly unknown[]).includes(value.decision)) {
        throw new CrmConfigurationValidationError(`decision must be one of ${APPROVAL_DECISIONS.join(", ")}`);
      }
      const decision = value.decision as ApprovalDecision;
      const note = parseOptionalText(value.note, "note", APPROVAL_NOTE_MAX) ?? null;
      const problem = approvalNoteError(decision, note);
      if (problem) throw new CrmConfigurationValidationError(problem);
      return Response.json(await decideApproval({
        approvalId, decision, note, rewrite: value.rewrite === true,
        reviewer: { userId: ctx.userId, name: routeActorRef(ctx) },
      }));
    });
  } catch (error) {
    return crmOperationErrorResponse(error);
  }
}
