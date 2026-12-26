import "server-only";

import { and, eq, inArray } from "drizzle-orm";
import { crmPipelines, crmRecords } from "@/lib/crm/schema";
import { db } from "@/lib/db";
import { companies, people } from "@/lib/leads/schema";
import { inOrg } from "@/lib/tenancy/scope";
import type { LeadLabel } from "./rules";

export type NoticeLead = LeadLabel & { ownerUserId: string | null; pipelineOwnerUserId: string | null };

/** Who each record is about and whose it is. */
export async function noticeLeads(recordIds: readonly string[]): Promise<Map<string, NoticeLead>> {
  const ids = [...new Set(recordIds)];
  if (!ids.length) return new Map();
  const rows = await db.select({
    id: crmRecords.id, ownerUserId: crmRecords.ownerUserId, pipelineOwnerUserId: crmPipelines.defaultOwnerUserId,
    fullName: people.fullName, firstName: people.firstName, lastName: people.lastName, email: people.email, company: companies.name,
  }).from(crmRecords)
    .innerJoin(people, and(inOrg(people), eq(people.id, crmRecords.personId)))
    .innerJoin(crmPipelines, eq(crmPipelines.id, crmRecords.pipelineId))
    .leftJoin(companies, and(inOrg(companies), eq(companies.id, people.companyId)))
    .where(and(inOrg(crmRecords), inArray(crmRecords.id, ids)));
  return new Map(rows.map((row) => [row.id, {
    name: personName(row), company: row.company, ownerUserId: row.ownerUserId, pipelineOwnerUserId: row.pipelineOwnerUserId,
  }]));
}

export function personName(person: { fullName?: string | null; firstName: string | null; lastName: string | null; email: string | null }): string {
  return person.fullName?.trim() || [person.firstName, person.lastName].filter(Boolean).join(" ").trim() || person.email || "a lead";
}
