/**
 * Saved messages (templates): what one may contain and how it is filled in
 * for a lead. Pure and client-safe.
 *
 * Name and company are filled in when a template is put in an editor, where
 * the person sees the result. The links are filled in by the CRM's send
 * (src/lib/crm/send.ts), which also refuses a message that still has one of
 * the fields below in it.
 */
import { WRITING_CHANNELS, type WritingChannel } from "./style";

export const TEMPLATE_FIELDS = [
  { key: "first_name", label: "First name" },
  { key: "last_name", label: "Last name" },
  { key: "full_name", label: "Full name" },
  { key: "company_name", label: "Company" },
] as const;
export type TemplateField = (typeof TEMPLATE_FIELDS)[number]["key"];
export type TemplateValues = Partial<Record<TemplateField, string | null>>;

/** {{meeting_link}} is not here: it only works in a draft that books a meeting. */
export const TEMPLATE_LINKS = [
  { key: "booking_link", label: "Booking link" },
  { key: "case_study_link", label: "Case study link" },
] as const;

export const MAX_TEMPLATE_NAME = 100;
export const MAX_TEMPLATE_SUBJECT = 998;
export const MAX_TEMPLATE_BODY = 20_000;
export const MAX_TEMPLATES_PER_PERSON = 200;

export type TemplateInput = {
  name: string;
  /** null: any channel. */
  channel: WritingChannel | null;
  /** Email only. */
  subject: string | null;
  body: string;
  shared: boolean;
};
export type WritingTemplate = TemplateInput & {
  id: string;
  mine: boolean;
  /** Whether the person may change or delete it. */
  canEdit: boolean;
  updatedAt: string;
};
export type WritingTemplatesResponse = {
  templates: WritingTemplate[];
  /** The lead's own values, when a record was named. */
  values: TemplateValues;
};

const TOKEN = /\{\{\s*([^{}]*?)\s*\}\}/g;
const isField = (key: string): key is TemplateField => TEMPLATE_FIELDS.some((field) => field.key === key);
const isLink = (key: string) => TEMPLATE_LINKS.some((link) => link.key === key);
const tokensOf = (text: string) => [...new Set([...text.matchAll(TOKEN)].map((match) => match[1]!.toLowerCase()))];

/** The name and company fields a text still has, in the order of TEMPLATE_FIELDS. */
export function templateFieldsIn(text: string | null | undefined): TemplateField[] {
  const tokens = tokensOf(text ?? "");
  return TEMPLATE_FIELDS.map((field) => field.key).filter((key) => tokens.includes(key));
}

export function templateHasLink(text: string): boolean {
  return tokensOf(text).some(isLink);
}

/** Fields with a value are replaced; the rest, and links, stay as written. */
export function fillTemplate(text: string, values: TemplateValues): string {
  return text.replace(TOKEN, (token, raw: string) => {
    const key = raw.toLowerCase();
    return (isField(key) && values[key]?.trim()) || token;
  });
}

type Parsed<T> = { ok: true; value: T } | { ok: false; error: string };

export function parseTemplateInput(raw: unknown): Parsed<TemplateInput> {
  const fail = (error: string) => ({ ok: false as const, error });
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return fail("The template must be an object");
  const value = raw as Record<string, unknown>;
  const unknown = Object.keys(value).find((key) => !["name", "channel", "subject", "body", "shared"].includes(key));
  if (unknown) return fail(`Unknown field: ${unknown}`);

  const name = typeof value.name === "string" ? value.name.replace(/\s+/g, " ").trim() : "";
  if (!name) return fail("Give the template a name");
  if (name.length > MAX_TEMPLATE_NAME) return fail(`The name can be at most ${MAX_TEMPLATE_NAME} characters`);
  const body = typeof value.body === "string" ? value.body.trim() : "";
  if (!body) return fail("The template has no message");
  if (body.length > MAX_TEMPLATE_BODY) return fail(`The message can be at most ${MAX_TEMPLATE_BODY} characters`);
  const channel = value.channel ?? null;
  if (channel !== null && !WRITING_CHANNELS.some((item) => item === channel)) return fail("Unknown channel");
  if (value.subject !== undefined && value.subject !== null && typeof value.subject !== "string") return fail("subject must be text");
  const takesSubject = channel === null || channel === "email";
  const subject = takesSubject && typeof value.subject === "string" ? value.subject.replace(/\s+/g, " ").trim() || null : null;
  if (subject && subject.length > MAX_TEMPLATE_SUBJECT) return fail(`The subject can be at most ${MAX_TEMPLATE_SUBJECT} characters`);
  if (value.shared !== undefined && typeof value.shared !== "boolean") return fail("shared must be true or false");

  const wrong = [
    ...tokensOf(body).filter((key) => !isField(key) && !isLink(key)),
    ...tokensOf(subject ?? "").filter((key) => !isField(key)),
  ][0];
  if (wrong !== undefined) {
    return fail(isLink(wrong)
      ? `{{${wrong}}} works in the message, not in the subject`
      : `{{${wrong}}} cannot be filled in. Use ${[...TEMPLATE_FIELDS, ...TEMPLATE_LINKS].map((item) => `{{${item.key}}}`).join(", ")}`);
  }
  return { ok: true, value: { name, channel: channel as WritingChannel | null, subject, body, shared: value.shared === true } };
}
