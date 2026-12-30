import "server-only";

import { and, eq } from "drizzle-orm";
import { listOrgMembers } from "@/lib/auth/members";
import { draftBody, draftRecipients } from "@/lib/crm/draftEnvelope";
import { draftInOrg } from "@/lib/crm/records";
import { crmConversations, crmDrafts, crmMeetings, crmPipelines, crmRecords, crmRecordTasks, crmReferrals, crmSubcategories } from "@/lib/crm/schema";
import { db } from "@/lib/db";
import { people } from "@/lib/leads/schema";
import { stageLabel } from "@/lib/mcp/format";
import { personName } from "@/lib/notifications/leads.server";
import { inOrg } from "@/lib/tenancy/scope";
import { isUuid } from "@/lib/inbox/ids";
import type { ConfirmCard, ToolCall } from "./rules";
import type { AssistantTool } from "./tools.server";

/** Something in the call does not exist here, or changed since it was read. The model is told, and no card is shown. */
export class CardRefused extends Error {}

/** Numbers the model has to hand back; they say nothing to a person. */
const HIDDEN = new Set(["revision", "expectedContextVersion"]);
const LABELS: Record<string, string> = {
  recordId: "Lead", personId: "Lead", draftId: "Message", taskId: "Task", subcategoryId: "Stage", categoryKey: "Category", assigneeUserId: "For", owner: "Owner",
  meetingId: "Meeting", referralId: "Referral", conversationId: "Conversation", dueAt: "Due", dueInDays: "Due in days", until: "Until", occurredAt: "Happened on",
  cc: "Cc", bcc: "Bcc", close: "Then close the lead", linkedinUrl: "LinkedIn", followUpAt: "Follow up on", next: "Then",
};
const labelOf = (key: string) => LABELS[key] ?? key.replace(/([A-Z])/g, " $1").toLowerCase().replace(/^./, (letter) => letter.toUpperCase());

const personColumns = { fullName: people.fullName, firstName: people.firstName, lastName: people.lastName, email: people.email };
const leadName = async (recordId: string) => {
  const [row] = await db.select(personColumns).from(crmRecords).innerJoin(people, and(inOrg(people), eq(people.id, crmRecords.personId)))
    .where(and(inOrg(crmRecords), eq(crmRecords.id, recordId))).limit(1);
  return row ? personName(row) : null;
};

/** An id as the person knows the thing. Null when it is not in this organization. */
const NAMES: Record<string, (id: string) => Promise<string | null>> = {
  recordId: leadName,
  personId: async (id) => {
    const [row] = await db.select(personColumns).from(people).where(and(inOrg(people), eq(people.id, id))).limit(1);
    return row ? personName(row) : null;
  },
  taskId: async (id) => {
    const [row] = await db.select({ title: crmRecordTasks.title, recordId: crmRecordTasks.crmRecordId }).from(crmRecordTasks).where(and(inOrg(crmRecordTasks), eq(crmRecordTasks.id, id))).limit(1);
    return row ? `${row.title} (${(await leadName(row.recordId)) ?? "unknown lead"})` : null;
  },
  subcategoryId: async (id) => {
    const [row] = await db.select({ name: crmSubcategories.name, category: crmSubcategories.categoryKey }).from(crmSubcategories)
      .innerJoin(crmPipelines, eq(crmPipelines.id, crmSubcategories.pipelineId)).where(and(inOrg(crmPipelines), eq(crmSubcategories.id, id))).limit(1);
    return row ? stageLabel(row.category, row.name) : null;
  },
  meetingId: async (id) => {
    const [row] = await db.select({ startAt: crmMeetings.startAt }).from(crmMeetings).where(and(inOrg(crmMeetings), eq(crmMeetings.id, id))).limit(1);
    return row?.startAt.toISOString() ?? null;
  },
  referralId: async (id) => {
    const [row] = await db.select({ name: crmReferrals.name, email: crmReferrals.email }).from(crmReferrals).where(and(inOrg(crmReferrals), eq(crmReferrals.id, id))).limit(1);
    return row ? row.name ?? row.email ?? "Unnamed" : null;
  },
  conversationId: async (id) => {
    const [row] = await db.select({ channel: crmConversations.channel, from: crmConversations.accountRef }).from(crmConversations).where(and(inOrg(crmConversations), eq(crmConversations.id, id))).limit(1);
    return row ? `${row.channel}, from ${row.from}` : null;
  },
};
const memberName = async (id: string) => (await listOrgMembers()).find((member) => member.userId === id)?.name ?? null;

const plain = (value: unknown): string => (
  value === null ? "None"
    : typeof value === "boolean" ? (value ? "Yes" : "No")
      : typeof value !== "object" ? String(value)
        : Array.isArray(value) ? value.map(plain).join("; ")
          : Object.entries(value).map(([key, item]) => `${labelOf(key)}: ${plain(item)}`).join(", ")
);

/** Who gets the message, by which channel, with the exact text: read from the draft, plus what the call changes. */
async function messageRows(args: Record<string, unknown>, sending: boolean): Promise<Pick<ConfirmCard, "rows" | "text">> {
  const [row] = isUuid(args.draftId as string) ? await db.select({ draft: crmDrafts, conversation: crmConversations, person: people }).from(crmDrafts)
    .innerJoin(crmRecords, eq(crmRecords.id, crmDrafts.crmRecordId)).innerJoin(people, eq(people.id, crmRecords.personId))
    .innerJoin(crmConversations, eq(crmConversations.id, crmDrafts.conversationId))
    .where(and(draftInOrg(), eq(crmDrafts.id, args.draftId as string))).limit(1) : [];
  if (!row) throw new CardRefused("There is no such draft here. Read the lead again.");
  const { draft, conversation, person } = row;
  if (args.revision !== undefined && args.revision !== draft.revision) throw new CardRefused("The draft changed since you read it. Read the lead again and use its new revision.");
  const rows = [{ label: "Lead", value: personName(person) }];
  if (sending) {
    const list = (value: unknown) => (Array.isArray(value) ? value.map(String) : []);
    const to = draftRecipients({ draft, person, conversation, ccEmails: list(args.cc), bccEmails: list(args.bcc) });
    const channel = { email: "Email", linkedin: "LinkedIn", whatsapp: "WhatsApp" }[draft.channel] ?? draft.channel;
    const address = draft.channel === "email" ? to.recipientEmail : draft.channel === "whatsapp" ? to.recipientPhone : null;
    rows.push({ label: "To", value: [channel, address].filter(Boolean).join(", ") }, { label: "From", value: conversation.accountRef });
    if (to.cc.length) rows.push({ label: "Cc", value: to.cc.join(", ") });
    if (to.bcc.length) rows.push({ label: "Bcc", value: to.bcc.join(", ") });
    if (draft.meetingAction) rows.push({ label: "Calendar", value: `Also: ${draft.meetingAction.action} a meeting${draft.meetingAction.startAt ? ` on ${draft.meetingAction.startAt}` : ""}` });
  }
  const subject = typeof args.subject === "string" ? args.subject : draft.subject;
  if (draft.channel === "email" && subject) rows.push({ label: "Subject", value: subject });
  return { rows, text: typeof args.body === "string" ? args.body : draftBody(draft).text };
}

/** The card for one call: made from the call and the database, never from the model's words. */
export async function cardFor(call: ToolCall, args: Record<string, unknown>, tool: AssistantTool): Promise<ConfirmCard> {
  const card: ConfirmCard = { call, title: tool.title ?? tool.name, sends: tool.annotations?.openWorldHint === true, rows: [], text: null };
  const done = new Set(HIDDEN);
  if ("draftId" in args) {
    Object.assign(card, await messageRows(args, card.sends));
    for (const key of ["draftId", "subject", "body", ...(card.sends ? ["cc", "bcc"] : [])]) done.add(key);
  }
  for (const [key, value] of Object.entries(args)) {
    if (done.has(key) || value === undefined) continue;
    if (key === "body") { card.text = String(value); continue; }
    if ((key === "assigneeUserId" || key === "owner") && typeof value === "string" && isUuid(value)) {
      card.rows.push({ label: labelOf(key), value: (await memberName(value)) ?? refuse(key) });
    } else if (NAMES[key] && value !== null) {
      card.rows.push({ label: labelOf(key), value: (typeof value === "string" && isUuid(value) ? await NAMES[key](value) : null) ?? refuse(key) });
    } else card.rows.push({ label: labelOf(key), value: plain(value) });
  }
  return card;
}

function refuse(key: string): never {
  throw new CardRefused(`There is no such ${labelOf(key).toLowerCase()} here. Ids must come from these tools.`);
}
