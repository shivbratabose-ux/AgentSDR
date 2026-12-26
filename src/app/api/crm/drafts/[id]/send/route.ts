import { randomUUID } from "node:crypto";
import type { NextRequest } from "next/server";
import { crmOperationErrorResponse, requireInteger, routeActorRef } from "@/lib/crm/api";
import { assertExactKeys, assertObject, CrmConfigurationValidationError, parseOptionalText, parseRequiredText, parseUuid, readCrmJson } from "@/lib/crm/categories";
import { parseSendClose } from "@/lib/crm/closeReasons";
import { updateDraft } from "@/lib/crm/drafts";
import { requireCrmMutationContext, requireIdempotencyKey } from "@/lib/crm/http";
import { parseExtraRecipients } from "@/lib/inbox/replyRequest";
import { sendOrRequestApproval } from "@/lib/crm/approvalDecisions.server";
import { personSender } from "@/lib/crm/approvals.server";
import { closeAfterSend } from "@/lib/crm/sendAndClose";
import { runInOrganization } from "@/lib/tenancy/scope";

/** A person's send slower than this logs where the time went. */
const SLOW_SEND_MS = 4_000;

export async function POST(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  // A send the server finished in ~2 s once took ~16 s on screen; these marks
  // say whether the wait was before us (auth, a free connection) or inside.
  const started = Date.now();
  const marks: Record<string, number> = {};
  try {
    const ctx = await requireCrmMutationContext(request);
    marks.auth = Date.now() - started;
    return await runInOrganization(ctx.organizationId, async () => {
      const value = await readCrmJson(request);
      assertObject(value);
      assertExactKeys(value, ["revision", "subject", "body", "bodyText", "bodyHtml", "cc", "bcc", "close"]);
      // "Send and close" ({ outcome, reason }): checked before anything is sent.
      const sendClose = parseSendClose(value.close);
      if (!sendClose.ok) throw new CrmConfigurationValidationError(sendClose.error);
      const extra = parseExtraRecipients(value.cc, value.bcc);
      const draftId = parseUuid((await params).id, "draft id");
      const originalRevision = requireInteger(value.revision, "revision");
      const hasEditedContent = value.body !== undefined || value.bodyText !== undefined || value.subject !== undefined || value.bodyHtml !== undefined;
      const edited = hasEditedContent ? await updateDraft({
        draftId,
        revision: originalRevision,
        subject: parseOptionalText(value.subject, "subject", 998),
        bodyText: parseRequiredText(value.bodyText ?? value.body, "bodyText", 100_000),
        bodyHtml: parseOptionalText(value.bodyHtml, "bodyHtml", 100_000),
        editedByUserId: ctx.userId,
      }) : null;
      marks.saved = Date.now() - started;
      const { attempt, approval } = await sendOrRequestApproval({
        draftId,
        revision: edited?.revision ?? originalRevision,
        idempotencyKey: requireIdempotencyKey(request.headers),
        requestId: request.headers.get("x-request-id")?.trim() || randomUUID(),
        ccEmails: extra.cc,
        bccEmails: extra.bcc,
        sender: personSender(ctx),
        close: sendClose.close,
      });
      marks.sent = Date.now() - started;
      if (marks.sent > SLOW_SEND_MS) console.warn("[crm] slow draft send", { draftId, ms: marks });
      const close = sendClose.close && attempt
        ? await closeAfterSend({ draftId, attemptStatus: attempt.status, ...sendClose.close, actorRef: routeActorRef(ctx) })
        : null;
      return Response.json({ attempt, close, approval });
    });
  } catch (error) {
    return crmOperationErrorResponse(error);
  }
}
