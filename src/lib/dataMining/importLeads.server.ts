import "server-only";

import { and, eq, or, sql } from "drizzle-orm";
import { normalizePhone } from "@/lib/calls/phone";
import { organizationPhoneCountry } from "@/lib/calls/phone.server";
import { normalizeManualPersonInput } from "@/lib/leads/manualImport";
import { upsertPerson, withLeadTransaction } from "@/lib/leads/records";
import { people } from "@/lib/leads/schema";
import { inOrg } from "@/lib/tenancy/scope";
import { importBlocker, leadKey, leadName, usableEmail, type MinedLead, type MiningImportResult } from "./contract";

/**
 * Adds mined leads to People. Unlike a sheet import, someone already there is
 * left untouched: what a crawler read must not replace what a person entered.
 * Never writes a CRM table and never starts outreach.
 */
export async function importMinedLeads(leads: MinedLead[]): Promise<MiningImportResult> {
  const result: MiningImportResult = { created: 0, existing: 0, skipped: [] };
  const country = await organizationPhoneCountry();
  for (const lead of leads) {
    const identity = leadName(lead) || leadKey(lead).trim() || "Unnamed lead";
    const blocker = importBlocker(lead);
    if (blocker) {
      result.skipped.push({ identity, error: blocker });
      continue;
    }
    try {
      const created = await addIfNew(lead, country);
      if (created) result.created += 1;
      else result.existing += 1;
    } catch (error) {
      result.skipped.push({ identity, error: error instanceof Error ? error.message : String(error) });
    }
  }
  return result;
}

async function addIfNew(lead: MinedLead, country: string | undefined): Promise<boolean> {
  const person = normalizeManualPersonInput({
    email: usableEmail(lead),
    linkedinUrl: lead.linkedinUrl,
    firstName: lead.firstName,
    lastName: lead.lastName,
    fullName: leadName(lead),
    title: lead.title,
    companyName: lead.companyName,
    companyDomain: lead.website,
  });
  return withLeadTransaction(async (tx) => {
    const [existing] = await tx.select({ id: people.id }).from(people).where(and(inOrg(people), or(
      person.email ? sql`lower(${people.email}) = ${person.email}` : undefined,
      person.linkedinUrl ? eq(people.linkedinUrl, person.linkedinUrl) : undefined,
    ))).limit(1);
    if (existing) return false;
    await upsertPerson(tx, {
      email: person.email,
      linkedinUrl: person.linkedinUrl,
      firstName: person.firstName,
      lastName: person.lastName,
      fullName: person.fullName,
      title: person.title,
      phone: lead.phone ? normalizePhone(lead.phone, country) : null,
      company: person.companyName || person.companyDomain ? { name: person.companyName, domain: person.companyDomain } : null,
      raw: {
        dataMining: {
          source: lead.source,
          emailEvidence: person.email ? lead.emailEvidence : null,
          emailTier: person.email ? lead.emailTier : null,
          location: lead.location || null,
          filledBy: lead.filledBy,
        },
      },
      source: "data-mining",
    });
    return true;
  });
}
