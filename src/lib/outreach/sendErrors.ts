/**
 * What a failed email send (Gmail or Microsoft 365) means for the lead. Pure (no Gmail, no database) so
 * the rules are tested on their own.
 *
 * The unique (lead, step) row in outreach_emails is the claim that keeps a
 * step from going out twice, so a failure has to say whether Gmail may have
 * the message:
 *
 * - `not_sent`: it certainly never reached Gmail (the sign-in to Google failed,
 *   DNS failed, or Gmail answered with an error). Safe to try again; the lead
 *   fails after MAX_SEND_ATTEMPTS.
 * - `mailbox`: the mailbox cannot send at all (domain-wide delegation revoked,
 *   credentials refused). Not the lead's fault, so the attempt does not count;
 *   the mailbox rests instead.
 * - `uncertain`: the request may have reached Gmail (connection reset or timed
 *   out mid-send). Never re-sent blind: the reconciler (sendReconcile.ts) looks
 *   for it in the mailbox's Sent folder first.
 */

export const MAX_SEND_ATTEMPTS = 3;

/** How long a mailbox rests after Google refuses to let it send. */
export const MAILBOX_FAILURE_BACKOFF_MS = 30 * 60 * 1000;

export type SendPhase = "prepare" | "auth" | "send";

/** Thrown by sendEmail: which step failed, with the original error as its cause. */
export class EmailSendError extends Error {
  readonly phase: SendPhase;
  readonly original: unknown;

  constructor(phase: SendPhase, original: unknown) {
    super(errorMessage(original));
    this.name = "EmailSendError";
    this.phase = phase;
    this.original = original;
  }
}

export type SendFailureKind = "not_sent" | "mailbox" | "uncertain";
export type SendFailure = { kind: SendFailureKind; message: string };

/** Network errors raised before a single byte of the request left this machine. */
const NEVER_CONNECTED = new Set(["EAI_AGAIN", "ENOTFOUND", "ECONNREFUSED", "EHOSTUNREACH", "ENETUNREACH"]);

/** Google's and Microsoft's answers that mean this mailbox may not send (or sign in) at all. */
const MAILBOX_REFUSED = new RegExp([
  "unauthorized_client|invalid_grant|access_denied|delegation denied|mail service not enabled",
  "sign_in_failed|ErrorAccessDenied|ErrorSendAsDenied|ErrorInvalidUser",
  "MailboxNotEnabledForRESTAPI|ErrorMessageSubmissionBlocked|ErrorQuotaExceeded",
].join("|"), "i");

export function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** Every error in the cause chain (gaxios wraps the fetch error, which wraps the system error). */
function causeChain(err: unknown): unknown[] {
  const chain: unknown[] = [];
  let current: unknown = err;
  while (current && typeof current === "object" && chain.length < 5 && !chain.includes(current)) {
    chain.push(current);
    current = (current as { cause?: unknown }).cause;
  }
  return chain;
}

function httpStatus(err: unknown): number | null {
  for (const e of causeChain(err)) {
    const candidate = e as { status?: unknown; response?: { status?: unknown } };
    const status = candidate.response?.status ?? candidate.status;
    if (typeof status === "number" && status >= 100 && status < 600) return status;
  }
  return null;
}

function neverConnected(err: unknown): boolean {
  for (const e of causeChain(err)) {
    const code = (e as { code?: unknown }).code;
    if (typeof code === "string" && NEVER_CONNECTED.has(code)) return true;
  }
  return /\b(EAI_AGAIN|ENOTFOUND|ECONNREFUSED|EHOSTUNREACH|ENETUNREACH)\b/.test(errorMessage(err));
}

export function classifySendError(err: unknown): SendFailure {
  const message = errorMessage(err);
  if (!(err instanceof EmailSendError)) {
    // Not from sendEmail's phases: nothing says Gmail never saw it.
    return { kind: "uncertain", message };
  }
  if (err.phase === "prepare") return { kind: "not_sent", message };

  const original = err.original;
  const status = httpStatus(original);
  const refused = MAILBOX_REFUSED.test(message);

  if (err.phase === "auth") {
    // Signing in to Google happens before the send request, so nothing went out.
    if (refused || status === 401 || status === 403) return { kind: "mailbox", message };
    return { kind: "not_sent", message };
  }

  // The send request itself.
  if (status !== null) {
    // Gmail answered, so it decided: an error answer means it did not accept the message.
    if (status === 401 || (status === 403 && !/rate|quota|limit/i.test(message)) || refused) {
      return { kind: "mailbox", message };
    }
    return { kind: "not_sent", message };
  }
  if (neverConnected(original)) return { kind: "not_sent", message };
  return { kind: "uncertain", message };
}
