/**
 * Whose mailbox a sending mailbox is. Pure and client-safe: the settings
 * screens and the server share it. What each provider does is in gmail.ts and
 * graphMail.ts; mail.ts picks between them per mailbox.
 */
export const MAIL_PROVIDERS = ["google", "microsoft"] as const;
export type MailProvider = (typeof MAIL_PROVIDERS)[number];

export const MAIL_PROVIDER_LABEL: Record<MailProvider, string> = {
  google: "Google Workspace",
  microsoft: "Microsoft 365",
};

export function isMailProvider(value: unknown): value is MailProvider {
  return MAIL_PROVIDERS.includes(value as MailProvider);
}
