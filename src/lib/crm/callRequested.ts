/**
 * "Call requested" (docs/crm/action-required.mdx, "Call requested"): a lead
 * whose reply asks to be phoned, or gives their number to call, lands in the
 * `call_requested` stage. Entering it (any path — the AI's reading or a
 * person's move; callRequested.server.ts) stops the AI's messages, saves the
 * number found in their reply, fills the stage task "Call them" (due 15
 * minutes after entering) with the number and their words, and emails a
 * person at once.
 *
 * This file is the pure, client-safe half: finding a phone number in a reply,
 * who is alerted, the 12-hour alert window, the alert email and the task
 * notes. The stock wording below is sub-stage data (classification guidance,
 * a task title), not prompt text: it is stored on the organization's stage
 * row, where the organization edits it.
 */
import { parsePhoneNumberFromString } from "libphonenumber-js";
import { normalizePhone } from "@/lib/calls/phone";
import { withoutQuotedHistory } from "./context";
import { responsibleMembers } from "./responsible";

export const CALL_REQUESTED_STAGE_KEY = "call_requested";
export const CALL_REQUESTED_STAGE_NAME = "Call requested";
export const CALL_REQUESTED_DESCRIPTION = "They asked to be called or gave a phone number; a person calls them.";

/** What the classifier is told about the sub-stage (crm_subcategories.classification_guidance). */
export const CALL_REQUESTED_GUIDANCE =
  "Use when the person asks us to phone them or gives their own number for us to call: \"call me on +91 98765 43210\", "
  + "\"can we talk on the phone?\", \"give me a ring tomorrow\", \"WhatsApp call me\", \"my number is …\". "
  + "An explicit request for a phone or WhatsApp call, or their own number shared so we can call, is enough even if the reply says nothing else. "
  + "Do not use it for a general wish to connect, talk or meet (\"let's connect\", \"happy to chat\", \"can we schedule a call next week?\"): that is Meeting Requested, or the interested stage that fits. "
  + "Do not use it when they ask to book through our link or for times, or confirm a booked time (Meeting Requested / Meeting Booked), "
  + "nor when the number belongs to someone else they point us to (that is a referral).";

/** The stock Meeting Requested guidance, now pointing phone requests at Call Requested. */
export const MEETING_REQUESTED_GUIDANCE =
  "Use when the person asks to book, schedule, or arrange a meeting or a scheduled call, including requests for availability or a calendar link. "
  + "When they ask us to phone them or give their own number to call, use Call Requested instead.";

/** Meeting Requested's stock guidance before Call Requested existed (scripts/set-call-requested-guidance.ts replaces only this exact text). */
export const PREVIOUS_MEETING_REQUESTED_GUIDANCE =
  "Use when the person asks to book, schedule, or arrange a call or meeting, including requests for availability or a calendar link.";

/** The stage task entering Call requested creates (crm_stage_tasks). */
export const CALL_TASK_TITLE = "Call them";
export const CALL_TASK_DUE_MINUTES = 15;

/** At most one alert per record in this window (dedupe on crm_events `alert.call_requested`). */
export const CALL_ALERT_WINDOW_MS = 12 * 60 * 60 * 1000;
export const CALL_ALERT_EVENT = "alert.call_requested";
export const CALL_ALERT_SENT_EVENT = "alert.call_requested.sent";
export const CALL_ALERT_FAILED_EVENT = "alert.call_requested.failed";
export const PHONE_FOUND_EVENT = "person.phone_found";

export const CALL_EXCERPT_MAX_CHARS = 500;

// --- finding a phone number ---------------------------------------------------------

export type FoundPhone = { e164: string; raw: string };

/**
 * A run of digits with phone separators (spaces, dashes, dots, brackets),
 * optionally led by "+" or "00". Not glued to a letter, digit, "#", "@", "/"
 * or "." on either side (an order code "OD9876543210", "#9876543210", a URL or
 * an email address, a decimal).
 */
const CANDIDATE = /(?<![\p{L}\p{N}_#@/.+])(?:\+|00)?\(?\d[\d \t ().\-‐-―]{5,}\d(?![\p{L}\p{N}_@]|\.\d)/gu;

/** Words that make the number an identifier, not a phone: "Order #…", "invoice no. …", "AWB: …". */
const ID_BEFORE = /\b(?:order|orders|invoice|inv|ref|reference|ticket|awb|tracking|txn|transaction|utr|pnr|account|acct|a\/c|gstin?|pan|cin|sku|po|id|booking)\b[^\p{L}\p{N}]{0,6}(?:(?:no|num|number|id)\b[^\p{L}\p{N}]{0,4})?$/iu;
const AMOUNT_BEFORE = /(?:₹|\brs\.?|\binr|\busd|\$|€|£|\beur|\bgbp|\baed)\s*$/iu;
const AMOUNT_AFTER = /^\s*(?:\/-|k\b|lakhs?\b|lacs?\b|crores?\b|cr\b|rupees\b|rs\b|inr\b|usd\b|dollars\b|million\b|mn\b|bn\b|%)/iu;
/** 04-12-2026, 2026.12.04, 4/12/26: groups of 1–4, 1–2, 1–4 digits with the same separator. */
const DATE_SHAPE = /^\d{1,4}([.\-/ ])\d{1,2}\1\d{1,4}$/;
const YEAR_RANGE = /^(?:19|20)\d{2}\s*[-‐-―]\s*(?:19|20)\d{2}$/;

function digitCount(value: string): number {
  return value.replace(/\D/g, "").length;
}

/**
 * Normalises one candidate to E.164 with `defaultCountry` (the organization's
 * default phone country Sending rule), through the same normalizePhone the
 * WhatsApp and calling code uses. In India, a number written without a
 * country code or a trunk "0" must be a mobile (10 digits from 6–9): bare
 * 10-digit runs are as often ids and amounts as numbers, and libphonenumber's
 * compact metadata accepts almost any of them.
 */
function normaliseCandidate(raw: string, defaultCountry: string | undefined): string | null {
  const compact = raw.replace(/[^\d+]/g, "");
  const explicitCountry = compact.startsWith("+") || compact.startsWith("00");
  const e164 = normalizePhone(compact.startsWith("00") ? `+${compact.slice(2)}` : compact, defaultCountry);
  if (!e164) return null;
  if (!explicitCountry && defaultCountry === "IN" && e164.startsWith("+91")) {
    const trunk = compact.startsWith("0");
    const withCountry = compact.length === 12 && compact.startsWith("91");
    const national = e164.slice(3);
    if (!trunk && !withCountry && !/^[6-9]\d{9}$/.test(national)) return null;
    if (withCountry && !/^[6-9]\d{9}$/.test(national)) return null;
  }
  return e164;
}

/**
 * Every phone number written in `text`, in order, as E.164 (deduplicated).
 * Skips dates, amounts, order and reference ids, and anything that is not a
 * valid number for `defaultCountry` (numbers with "+" or "00" carry their own).
 */
export function extractPhoneNumbers(text: string, defaultCountry?: string): FoundPhone[] {
  const found: FoundPhone[] = [];
  const seen = new Set<string>();
  for (const match of text.matchAll(CANDIDATE)) {
    const raw = match[0].trim();
    const index = match.index ?? 0;
    const before = text.slice(Math.max(0, index - 30), index);
    const after = text.slice(index + match[0].length, index + match[0].length + 12);
    if (ID_BEFORE.test(before) || AMOUNT_BEFORE.test(before) || AMOUNT_AFTER.test(after)) continue;
    const phone = candidatePhone(raw, defaultCountry);
    if (!phone || seen.has(phone.e164)) continue;
    seen.add(phone.e164);
    found.push(phone);
  }
  return found;
}

function singleCandidate(raw: string, defaultCountry: string | undefined): FoundPhone | null {
  const digits = digitCount(raw);
  if (digits < 8 || digits > 15) return null;
  if (DATE_SHAPE.test(raw) || YEAR_RANGE.test(raw)) return null;
  // A single dot followed by 1–2 digits is a decimal amount (12345678.50).
  if (/^\d+\.\d{1,2}$/.test(raw)) return null;
  const e164 = normaliseCandidate(raw, defaultCountry);
  return e164 ? { e164, raw } : null;
}

/**
 * The run as a whole, else the longest valid part of it split at spaces:
 * "98765 43210 2" ("… 43210 2 pm") or two numbers side by side run together.
 */
function candidatePhone(raw: string, defaultCountry: string | undefined): FoundPhone | null {
  const whole = singleCandidate(raw, defaultCountry);
  if (whole) return whole;
  const chunks = raw.split(/[ \t ]+/).filter(Boolean);
  for (let end = chunks.length - 1; end >= 1; end -= 1) {
    const phone = singleCandidate(chunks.slice(0, end).join(" "), defaultCountry);
    if (phone) return phone;
  }
  for (let start = 1; start < chunks.length; start += 1) {
    const phone = singleCandidate(chunks.slice(start).join(" "), defaultCountry);
    if (phone) return phone;
  }
  return null;
}

export type CallPhoneMessage = { direction: "inbound" | "outbound"; text: string };

/**
 * The number to call back: the first one in the latest inbound message, else
 * in the earlier inbound messages of the conversation (newest first). Quoted
 * history is cut first, and any number that appears in our own outbound
 * messages (a sender's signature) is never theirs. `messages` newest first.
 */
export function pickCallbackPhone(messages: readonly CallPhoneMessage[], defaultCountry?: string): FoundPhone | null {
  const ours = new Set(messages
    .filter((message) => message.direction === "outbound")
    .flatMap((message) => extractPhoneNumbers(message.text, defaultCountry).map((phone) => phone.e164)));
  for (const message of messages) {
    if (message.direction !== "inbound") continue;
    const phone = extractPhoneNumbers(withoutQuotedHistory(message.text), defaultCountry).find((entry) => !ours.has(entry.e164));
    if (phone) return phone;
  }
  return null;
}

/** "+91 98765 43210" for "+919876543210"; the input when it does not parse. */
export function formatPhoneForDisplay(e164: string): string {
  try {
    return parsePhoneNumberFromString(e164)?.formatInternational() ?? e164;
  } catch {
    return e164;
  }
}

/** Their words for a person: quoted history cut, whitespace collapsed, at most `max` characters. */
export function replyExcerpt(text: string, max = CALL_EXCERPT_MAX_CHARS): string {
  const clean = withoutQuotedHistory(text).replace(/\s+/g, " ").trim();
  return clean.length <= max ? clean : `${clean.slice(0, max - 1).trimEnd()}…`;
}

// --- the task -----------------------------------------------------------------------

/** The "Call them" task's notes: the number as a tel: link, then their words. */
export function callTaskNotes(input: { phone: string | null; excerpt: string | null; phoneSource?: "reply" | "record" }): string {
  const lines: string[] = [];
  if (input.phone) {
    lines.push(`Call ${formatPhoneForDisplay(input.phone)}: tel:${input.phone}${input.phoneSource === "record" ? " (the number on their record; none in the reply)" : ""}`);
  } else {
    lines.push("No phone number in their reply or on their record: ask for it, or find it before calling.");
  }
  if (input.excerpt) lines.push(`They wrote: "${input.excerpt}"`);
  return lines.join("\n\n");
}

/** The number a "Call them" task's notes carry (the tel: link callTaskNotes wrote), or null. */
export function phoneFromTaskNotes(notes: string | null | undefined): string | null {
  const match = notes?.match(/tel:(\+\d{6,15})/);
  return match?.[1] ?? null;
}

/** Action required's row label for a record in Call requested with an open stage task. */
export function callRequestedActionLabel(input: { taskNotes: string | null; personPhone: string | null }): string {
  const phone = phoneFromTaskNotes(input.taskNotes) ?? input.personPhone;
  return phone ? `Call requested — call ${formatPhoneForDisplay(phone)}` : "Call requested — call them";
}

// --- the alert ----------------------------------------------------------------------

/** Whether a new alert may go out, given when the record's last one was written. */
export function isCallAlertDue(lastAlertAt: Date | null, now: Date, windowMs = CALL_ALERT_WINDOW_MS): boolean {
  if (!lastAlertAt) return true;
  return now.getTime() - lastAlertAt.getTime() >= windowMs;
}

export type CallAlertMember = { userId: string; email: string | null; role: string | null };
export type CallAlertRecipients = { reason: "owner" | "pipeline_owner" | "admins" | "none"; emails: string[] };

/**
 * Who hears about it: the record's owner, else the pipeline's default owner,
 * else every owner and admin of the organization. Only members with an email
 * count; an owner who left the organization falls through to the next.
 */
export function callAlertRecipients(input: {
  recordOwnerUserId: string | null;
  pipelineDefaultOwnerUserId: string | null;
  members: readonly CallAlertMember[];
}): CallAlertRecipients {
  const reachable = input.members.filter((member) => member.email?.trim());
  const { members, candidate } = responsibleMembers([input.recordOwnerUserId, input.pipelineDefaultOwnerUserId], reachable);
  const byAddress = new Map<string, string>();
  for (const member of members) {
    const email = member.email!.trim();
    if (!byAddress.has(email.toLowerCase())) byAddress.set(email.toLowerCase(), email);
  }
  const emails = [...byAddress.values()];
  if (!emails.length) return { reason: "none", emails };
  return { reason: candidate === null ? "admins" : candidate === 0 ? "owner" : "pipeline_owner", emails };
}

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
}

export type CallAlertEmail = { to: string; subject: string; text: string; html: string };

/** The alert email: who, their words, the number as a tel: link, and a button to the record. */
export function callRequestedAlertEmail(input: {
  to: string;
  personName: string;
  companyName: string | null;
  excerpt: string | null;
  phone: string | null;
  recordUrl: string;
}): CallAlertEmail {
  const who = input.companyName ? `${input.personName} (${input.companyName})` : input.personName;
  const subject = `${input.personName} asked for a call`;
  const phoneText = input.phone ? formatPhoneForDisplay(input.phone) : null;
  const text = [
    `${who} asked for a call.`,
    input.excerpt ? `They wrote:\n"${input.excerpt}"` : null,
    phoneText ? `Call them: ${phoneText} (tel:${input.phone})` : "No phone number was found in their reply or on their record.",
    `Open the record: ${input.recordUrl}`,
    "Their call task is on the record, and AgentSDR has stopped its follow-ups to them.",
  ].filter(Boolean).join("\n\n");
  const html = `<!doctype html><html><body style="margin:0;background:#f5f7fa;font-family:Inter,Arial,sans-serif;color:#0e121b">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr><td align="center" style="padding:40px 16px">
<table role="presentation" width="100%" style="max-width:520px;background:#ffffff;border-radius:16px;padding:32px" cellpadding="0" cellspacing="0">
<tr><td style="font-size:20px;font-weight:600;padding-bottom:16px">${escapeHtml(who)} asked for a call</td></tr>
${input.excerpt ? `<tr><td style="font-size:15px;line-height:1.6;color:#525866;padding-bottom:20px"><div style="border-left:3px solid #e1e4ea;padding-left:12px;white-space:pre-wrap">${escapeHtml(input.excerpt)}</div></td></tr>` : ""}
<tr><td style="font-size:15px;line-height:1.6;padding-bottom:24px">${phoneText
    ? `Call them: <a href="tel:${escapeHtml(input.phone!)}" style="color:#335cff;font-weight:600;text-decoration:none">${escapeHtml(phoneText)}</a>`
    : "No phone number was found in their reply or on their record."}</td></tr>
<tr><td style="padding-bottom:24px"><a href="${escapeHtml(input.recordUrl)}" style="display:inline-block;background:#335cff;color:#ffffff;text-decoration:none;font-weight:600;font-size:15px;padding:12px 20px;border-radius:10px">Open the record</a></td></tr>
<tr><td style="font-size:13px;line-height:1.6;color:#99a0ae">Their call task is on the record, and AgentSDR has stopped its follow-ups to them.<br><br>Or paste this link into your browser:<br><span style="word-break:break-all">${escapeHtml(input.recordUrl)}</span></td></tr>
</table></td></tr></table></body></html>`;
  return { to: input.to, subject, text, html };
}
