/**
 * Mail for a sending mailbox, whichever provider it is on: gmail.ts for
 * Google Workspace, graphMail.ts for Microsoft 365. Callers use this; nothing
 * outside it should ask which provider sends. Runs in an organization scope.
 */
import { and, sql } from "drizzle-orm";
import { db } from "@/lib/db";
import { isPlatformConnected } from "@/lib/platform/credentials";
import { inOrg } from "@/lib/tenancy/scope";
import * as gmail from "./gmail";
import * as graphMail from "./graphMail";
import { MAIL_PROVIDER_LABEL, MAIL_PROVIDERS, type MailProvider } from "./mailProvider";
import { mailboxes } from "./schema";

/** The organization's connected mail providers. */
export async function connectedMailProviders(): Promise<MailProvider[]> {
  const connected = await Promise.all(MAIL_PROVIDERS.map((provider) => isPlatformConnected(provider)));
  return MAIL_PROVIDERS.filter((_, index) => connected[index]);
}

/**
 * Whose mailbox this address is. One that is not a sending mailbox here (a
 * CRM conversation on an older address) goes to Google, as it always did,
 * unless only Microsoft is connected.
 */
export async function mailboxProvider(address: string): Promise<MailProvider> {
  const [mailbox] = await db.select({ provider: mailboxes.provider }).from(mailboxes)
    .where(and(inOrg(mailboxes), sql`lower(${mailboxes.emailAddress}) = ${address.trim().toLowerCase()}`)).limit(1);
  if (mailbox) return mailbox.provider;
  const connected = await connectedMailProviders();
  return connected.length === 1 ? connected[0]! : "google";
}

/** Null when this address's provider is connected, else what to tell the person. */
export async function mailboxNotConnectedReason(address: string): Promise<string | null> {
  const provider = await mailboxProvider(address);
  if (await isPlatformConnected(provider)) return null;
  return `${MAIL_PROVIDER_LABEL[provider]} is not connected — connect it in Settings → Email → Connection`;
}

export async function sendEmail(params: gmail.SendEmailParams): Promise<gmail.SendEmailResult> {
  return (await mailboxProvider(params.from)) === "microsoft" ? graphMail.sendEmail(params) : gmail.sendEmail(params);
}

export const findSentMessage: typeof gmail.findSentMessage = async (from, search) =>
  (await mailboxProvider(from)) === "microsoft" ? graphMail.findSentMessage(from, search) : gmail.findSentMessage(from, search);

export function testMailboxConnection(address: string, provider: MailProvider): Promise<gmail.MailboxConnectionTest> {
  return provider === "microsoft" ? graphMail.testMailboxConnection(address) : gmail.testMailboxConnection(address);
}
