import "server-only";

import { desc, eq, sql } from "drizzle-orm";
import { users } from "@/lib/auth/schema";
import { db } from "@/lib/db";
import { companies, people, peopleContacted } from "@/lib/leads/schema";
import { personName } from "@/lib/notifications/leads.server";
import type { LeadTier, ScoreReason } from "@/lib/scoring/icp";
import { currentOrganizationId, inOrg } from "@/lib/tenancy/scope";
import { CONTACTED_LOADED, NEW_LEADS_LOADED, whyContact, type ContactedLead, type NewLead } from "./rules";

type Row = {
  id: string; full_name: string | null; first_name: string | null; last_name: string | null; title: string | null; company: string | null;
  email: string | null; phone: string | null; linkedin_url: string | null;
  tier: LeadTier | null; score: number | null; reasons: ScoreReason[] | null; total: number;
};

/**
 * People nobody has contacted: no conversation, call or meeting, and in no
 * campaign on any channel (one not started yet counts: someone has already
 * decided about them), and nobody marked them as contacted. Best lead score
 * first, unscored last. Left out are people who must not be contacted, those
 * an ICP rule excludes, and those there is no way to reach.
 *
 * The person tables below carry no organization of their own; they are
 * reached only through the scoped person.
 */
export async function newLeads(): Promise<{ total: number; items: NewLead[] }> {
  const organizationId = currentOrganizationId();
  const rows = [...await db.execute<Row>(sql`
    select p.id, p.full_name, p.first_name, p.last_name, p.title, coalesce(nullif(c.name, ''), c.domain) as company,
      p.email, p.phone, p.linkedin_url, s.tier, s.score, s.reasons, count(*) over ()::int as total
    from people p
    left join companies c on c.id = p.company_id and c.organization_id = ${organizationId}
    left join lead_scores s on s.person_id = p.id and s.organization_id = ${organizationId}
    where p.organization_id = ${organizationId}
      and (nullif(p.email, '') is not null or nullif(p.phone, '') is not null or nullif(p.linkedin_url, '') is not null)
      and s.excluded is not true
      and not exists (select 1 from people_contacted x where x.person_id = p.id)
      and not exists (select 1 from crm_records x where x.person_id = p.id)
      and not exists (select 1 from outreach_leads x where x.person_id = p.id)
      and not exists (select 1 from "Lead" x where x."personId" = p.id)
      and not exists (select 1 from whatsapp_campaign_leads x where x.person_id = p.id)
      and not exists (select 1 from call_campaign_contacts x where x.person_id = p.id)
      and not exists (select 1 from whatsapp_chats x where x.person_id = p.id)
      and not exists (select 1 from call_sessions x where x.person_id = p.id and x.status <> 'failed')
      and not exists (select 1 from calendar_events x where x.person_id = p.id)
      and not exists (select 1 from call_recordings x where x.person_id = p.id)
      and not exists (select 1 from crm_person_contact_policies x where x.person_id = p.id and x.do_not_contact)
      and not exists (select 1 from crm_leads x where x.organization_id = ${organizationId} and lower(x.email) = lower(p.email))
      and not exists (select 1 from outreach_suppression_list x where x.organization_id = ${organizationId} and lower(x.email) = lower(p.email))
    order by s.score desc nulls last, p.created_at desc, p.id
    limit ${NEW_LEADS_LOADED}`)];
  return {
    total: rows[0]?.total ?? 0,
    items: rows.map((row) => ({
      id: row.id,
      name: personName({ fullName: row.full_name, firstName: row.first_name, lastName: row.last_name, email: row.email ?? row.phone }),
      title: row.title, company: row.company, email: row.email, phone: row.phone, linkedinUrl: row.linkedin_url,
      score: row.tier && row.score !== null ? { tier: row.tier, score: row.score } : null,
      why: whyContact(row.reasons ?? []),
    })),
  };
}

/** The latest people marked as contacted, newest first. */
export async function contactedLeads(): Promise<ContactedLead[]> {
  const rows = await db.select({
    id: people.id, fullName: people.fullName, firstName: people.firstName, lastName: people.lastName, email: people.email,
    company: sql<string | null>`coalesce(nullif(${companies.name}, ''), ${companies.domain})`, by: users.name, at: peopleContacted.markedAt,
  }).from(peopleContacted)
    .innerJoin(people, eq(people.id, peopleContacted.personId))
    .leftJoin(companies, eq(companies.id, people.companyId))
    .leftJoin(users, eq(users.id, peopleContacted.markedByUserId))
    .where(inOrg(people))
    .orderBy(desc(peopleContacted.markedAt), people.id)
    .limit(CONTACTED_LOADED);
  return rows.map((row) => ({ id: row.id, name: personName(row), company: row.company, by: row.by, at: row.at.toISOString() }));
}
