/**
 * The rules for reading Microsoft Graph's mail answers, apart from the calls
 * themselves (graphMail.ts). Pure, so they are tested without a network.
 */
import { machineMailFromHeaders } from "@/lib/email/machineMail";
import type { EmailAddress } from "@/lib/email/recipients";
import type { InboundMessage, SentMessage } from "./gmail";

type GraphAddress = { emailAddress?: { address?: string | null; name?: string | null } | null } | null | undefined;

export type GraphMessage = {
  id: string;
  isDraft?: boolean;
  subject?: string | null;
  from?: GraphAddress;
  toRecipients?: GraphAddress[];
  ccRecipients?: GraphAddress[];
  replyTo?: GraphAddress[];
  receivedDateTime?: string | null;
  sentDateTime?: string | null;
  conversationId?: string | null;
  internetMessageId?: string | null;
  internetMessageHeaders?: { name: string; value: string }[] | null;
  body?: { contentType?: string; content?: string | null } | null;
};

function addresses(list: GraphAddress[] | undefined): EmailAddress[] {
  return (list ?? []).flatMap((entry) => {
    const email = entry?.emailAddress?.address?.trim().toLowerCase();
    if (!email) return [];
    const name = entry?.emailAddress?.name?.trim();
    return [{ email, name: name && name.toLowerCase() !== email ? name : null }];
  });
}

export function graphHeader(message: GraphMessage, name: string): string | null {
  return message.internetMessageHeaders?.find((h) => h.name.toLowerCase() === name.toLowerCase())?.value?.trim() || null;
}

/** One Graph message in the shape the reply bridge takes. The Graph id must be an immutable one: it is the dedupe key. */
export function toInboundMessage(message: GraphMessage): InboundMessage {
  const from = addresses([message.from])[0];
  const to = addresses(message.toRecipients);
  const cc = addresses(message.ccRecipients);
  return {
    gmailMessageId: message.id,
    threadId: message.conversationId ?? null,
    fromEmail: from?.email ?? null,
    fromName: from?.name ?? null,
    toEmail: to[0]?.email ?? null,
    to,
    cc,
    replyTo: addresses(message.replyTo),
    ccEmails: cc.map((a) => a.email),
    subject: message.subject ?? null,
    bodyText: message.body?.content ?? null,
    messageId: message.internetMessageId ?? null,
    inReplyTo: graphHeader(message, "In-Reply-To"),
    references: graphHeader(message, "References")?.match(/<[^<>\s]+>/g) ?? [],
    machine: machineMailFromHeaders((name) => graphHeader(message, name)),
    internalDate: message.receivedDateTime ? new Date(message.receivedDateTime) : null,
  };
}

const normalizedSubject = (subject: string | null | undefined) => (subject ?? "").replace(/\s+/g, " ").trim().toLowerCase();

/**
 * The Sent Items message an unsettled send stands for. Our own header decides
 * where Exchange shows it; without it, recipient and subject within the time
 * asked for. Null: it is not there.
 */
export function matchSentMessage(
  messages: readonly GraphMessage[],
  search: { to: string; subject: string | null; sendId: string },
  sendIdHeader: string,
): SentMessage | null {
  const sent = messages.filter((message) => !message.isDraft);
  const found = sent.find((message) => graphHeader(message, sendIdHeader) === search.sendId)
    ?? sent.find((message) =>
      !graphHeader(message, sendIdHeader)
      && Boolean(normalizedSubject(search.subject))
      && normalizedSubject(message.subject) === normalizedSubject(search.subject)
      && addresses(message.toRecipients).some((a) => a.email === search.to.trim().toLowerCase()));
  if (!found) return null;
  return {
    id: found.id,
    threadId: found.conversationId ?? null,
    messageId: found.internetMessageId ?? null,
    sentAt: found.sentDateTime ? new Date(found.sentDateTime) : null,
  };
}

/**
 * How far back each read overlaps the last one. Exchange can file a message a
 * little after the time it stamps on it; messages already handled are skipped.
 */
export const INBOX_OVERLAP_MS = 10 * 60 * 1000;

/** The saved position of a Microsoft mailbox: when its newest handled message arrived. Null for anything else (a Gmail history id). */
export function parseInboxCursor(cursor: string | null | undefined): Date | null {
  if (!cursor || !/^\d{4}-\d{2}-\d{2}T/.test(cursor)) return null;
  const date = new Date(cursor);
  return Number.isNaN(date.getTime()) ? null : date;
}
