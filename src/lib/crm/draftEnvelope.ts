import { dedupeAddresses, normalizeEmail, type EmailAddress } from "@/lib/email/recipients";
import type { crmConversations, crmDrafts } from "./schema";

type CrmConversation = typeof crmConversations.$inferSelect;
type CrmDraft = typeof crmDrafts.$inferSelect;

/** Cc/Bcc for the send: valid unique addresses minus the lead (the To) and our own mailbox. */
export function resolveExtraRecipients(
  input: { ccEmails?: readonly string[]; bccEmails?: readonly string[] },
  exclude: { recipient: string | null; mailbox: string | null },
): { cc: string[]; bcc: string[] } {
  const skip = [exclude.recipient, exclude.mailbox].filter((v): v is string => Boolean(v));
  const toList = (list: readonly string[] | undefined): EmailAddress[] =>
    (list ?? []).map((email) => ({ email: normalizeEmail(email), name: null }));
  const cc = dedupeAddresses(toList(input.ccEmails), skip).map((a) => a.email);
  const bcc = dedupeAddresses(toList(input.bccEmails), [...skip, ...cc]).map((a) => a.email);
  return { cc, bcc };
}

/**
 * What a draft says. Once a person has edited it, their version is the whole
 * message: the AI's HTML part belongs to the text they replaced, and sending
 * it would show the lead the old wording.
 */
export function draftBody(draft: Pick<CrmDraft, "editedBodyText" | "editedBodyHtml" | "aiBodyText" | "aiBodyHtml">): { text: string; html: string | null } {
  const edited = draft.editedBodyText?.trim();
  return edited
    ? { text: edited, html: draft.editedBodyHtml }
    : { text: draft.aiBodyText?.trim() ?? "", html: draft.aiBodyHtml };
}

/**
 * Who a draft goes to. The one place this is decided: the send
 * (src/lib/crm/send.ts) and the approval of it (approvals.server.ts) both ask
 * here, so what a reviewer approved is what goes out.
 */
export function draftRecipients(input: {
  draft: Pick<CrmDraft, "channel" | "toEmail" | "ccEmails">;
  person: { email: string | null; phone: string | null };
  conversation: Pick<CrmConversation, "accountRef">;
  /** Added by whoever sends it, on top of the draft's own Cc. */
  ccEmails?: readonly string[];
  bccEmails?: readonly string[];
}): { recipientEmail: string | null; recipientPhone: string | null; cc: string[]; bcc: string[] } {
  const { draft, person } = input;
  const email = draft.channel === "email";
  const recipientEmail = email && draft.toEmail ? draft.toEmail : person.email;
  const extras = email
    ? resolveExtraRecipients(
        { ccEmails: [...(draft.ccEmails ?? []), ...(input.ccEmails ?? [])], bccEmails: input.bccEmails },
        { recipient: recipientEmail, mailbox: input.conversation.accountRef },
      )
    : { cc: [], bcc: [] };
  return { recipientEmail, recipientPhone: draft.channel === "whatsapp" ? person.phone : null, ...extras };
}
