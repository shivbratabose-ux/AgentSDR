import "server-only";

import { and, asc, count, eq, or } from "drizzle-orm";
import { can, type OrgContext } from "@/lib/auth/context";
import { CrmRequestError } from "@/lib/crm/http";
import { CrmNotFoundError } from "@/lib/crm/repository";
import { crmRecords } from "@/lib/crm/schema";
import { db } from "@/lib/db";
import { companies, people } from "@/lib/leads/schema";
import { currentOrganizationId, inOrg } from "@/lib/tenancy/scope";
import { writingTemplates } from "./schema";
import { MAX_TEMPLATES_PER_PERSON, type TemplateInput, type TemplateValues, type WritingTemplate } from "./templates";

type Caller = Pick<OrgContext, "userId" | "roles">;
type Row = typeof writingTemplates.$inferSelect;

/** Owners and admins may tidy up what is shared; nobody but its author sees a private one. */
const manages = (ctx: Caller) => can(ctx, { aiSettings: ["manage"] });
const visible = (ctx: Caller) => and(inOrg(writingTemplates), or(eq(writingTemplates.shared, true), eq(writingTemplates.createdByUserId, ctx.userId)));

function view(row: Row, ctx: Caller): WritingTemplate {
  const mine = row.createdByUserId === ctx.userId;
  return {
    id: row.id, name: row.name, channel: row.channel, subject: row.subject, body: row.body, shared: row.shared,
    mine, canEdit: mine || manages(ctx), updatedAt: row.updatedAt.toISOString(),
  };
}

export async function listTemplates(ctx: Caller): Promise<WritingTemplate[]> {
  const rows = await db.select().from(writingTemplates).where(visible(ctx)).orderBy(asc(writingTemplates.name), asc(writingTemplates.id));
  return rows.map((row) => view(row, ctx));
}

/** What a template's fields become for this lead. */
export async function templateValues(recordId: string): Promise<TemplateValues> {
  const [row] = await db.select({
    first_name: people.firstName, last_name: people.lastName, full_name: people.fullName, company_name: companies.name,
  }).from(crmRecords)
    .innerJoin(people, eq(people.id, crmRecords.personId))
    .leftJoin(companies, eq(companies.id, people.companyId))
    .where(and(inOrg(crmRecords), inOrg(people), eq(crmRecords.id, recordId))).limit(1);
  if (!row) throw new CrmNotFoundError("CRM record", recordId);
  return { ...row, full_name: row.full_name ?? ([row.first_name, row.last_name].filter(Boolean).join(" ") || null) };
}

export async function createTemplate(ctx: Caller, input: TemplateInput): Promise<WritingTemplate> {
  const [{ total } = { total: 0 }] = await db.select({ total: count() }).from(writingTemplates)
    .where(and(inOrg(writingTemplates), eq(writingTemplates.createdByUserId, ctx.userId)));
  if (Number(total) >= MAX_TEMPLATES_PER_PERSON) {
    throw new CrmRequestError(`You have ${MAX_TEMPLATES_PER_PERSON} templates. Delete one you no longer use first.`, 409, "TOO_MANY_TEMPLATES");
  }
  const [row] = await db.insert(writingTemplates)
    .values({ organizationId: currentOrganizationId(), createdByUserId: ctx.userId, ...input }).returning();
  return view(row!, ctx);
}

async function editable(ctx: Caller, id: string): Promise<Row> {
  const [row] = await db.select().from(writingTemplates).where(and(visible(ctx), eq(writingTemplates.id, id))).limit(1);
  if (!row) throw new CrmNotFoundError("Template", id);
  if (!view(row, ctx).canEdit) {
    throw new CrmRequestError("A colleague shared this template. They, an owner or an admin can change it; you can save your own copy.", 403, "FORBIDDEN");
  }
  return row;
}

export async function updateTemplate(ctx: Caller, id: string, input: TemplateInput): Promise<WritingTemplate> {
  const current = await editable(ctx, id);
  if (!input.shared && current.createdByUserId !== ctx.userId) {
    throw new CrmRequestError("Only the person who made a template can stop sharing it. You can delete it instead.", 403, "FORBIDDEN");
  }
  const [row] = await db.update(writingTemplates).set({ ...input, updatedAt: new Date() })
    .where(and(inOrg(writingTemplates), eq(writingTemplates.id, id))).returning();
  if (!row) throw new CrmNotFoundError("Template", id);
  return view(row, ctx);
}

export async function deleteTemplate(ctx: Caller, id: string): Promise<void> {
  await editable(ctx, id);
  await db.delete(writingTemplates).where(and(inOrg(writingTemplates), eq(writingTemplates.id, id)));
}
