/**
 * Mail no person wrote, told by its own headers and subject: an auto-reply
 * (out of office), or a newsletter. Pure and import-free, so the mail readers
 * (gmail.ts, graphRules.ts), the inbox rules and the inbox screens agree.
 *
 * It works without AI. The CRM's "Out of office" stage is set by the
 * classifier, which needs an AI key; the inbox must not call an auto-reply an
 * unanswered message when there is none.
 */
export type MachineMail = "auto_reply" | "bulk";

type HeaderReader = (name: string) => string | null | undefined;

/** Read from a message's headers when it is fetched; null for a person's own message. */
export function machineMailFromHeaders(header: HeaderReader): MachineMail | null {
  const value = (name: string) => header(name)?.trim().toLowerCase() ?? "";
  // RFC 3834: anything but "no" was sent by a program.
  const submitted = value("Auto-Submitted");
  if (submitted && !/^no\b/.test(submitted)) return "auto_reply";
  if (value("X-Autoreply") || value("X-Autorespond") || value("Precedence") === "auto_reply") return "auto_reply";
  // A person answering through a mailing list has list headers too, but refers to a message.
  if (value("In-Reply-To")) return null;
  if (value("List-Unsubscribe") || ["bulk", "list", "junk"].includes(value("Precedence"))) return "bulk";
  return null;
}

/** The prefix mail programs put in front of the subject; "Re: Out of office" is a person answering. */
const AUTO_REPLY_SUBJECT = /^\s*(automatic reply|auto(matic)?[\s-]?(reply|response)|autoreply|out[\s-]of[\s-](the[\s-])?office|ooo\b|abwesenheit|automatische antwort|r[ée]ponse automatique|respuesta autom[áa]tica|risposta automatica|resposta autom[áa]tica)/i;

export function isAutoReplySubject(subject: string | null | undefined): boolean {
  return AUTO_REPLY_SUBJECT.test(subject ?? "");
}

/** A notice that opens the text itself ("Out of office: back on Monday"); "Out of office today, but yes" is a person. */
const AUTO_REPLY_OPENING = /^\s*(automatic reply|auto[\s-]?(reply|response)|out[\s-]of[\s-](the[\s-])?office( reply)?)\s*(:|\r?\n|$)/i;

export function isAutoReplyText(text: string | null | undefined): boolean {
  return AUTO_REPLY_OPENING.test(text ?? "");
}

const AUTOMATED_SENDER = /^(dmarc[\w.-]*|no-?reply[\w.-]*|do-?not-?reply|mailer-daemon|postmaster|bounces?|notifications?|reports?)@/i;
const AUTOMATED_SUBJECT = /\b(dmarc|aggregate report|report domain:|delivery status notification|undeliverable|mail delivery (failed|subsystem))\b/i;

/** DMARC reports, no-reply notifications and bounces, by sender and subject. */
export function isAutomatedSender(sender: string | null | undefined, subject: string | null | undefined): boolean {
  return AUTOMATED_SENDER.test(sender ?? "") || AUTOMATED_SUBJECT.test(subject ?? "");
}
