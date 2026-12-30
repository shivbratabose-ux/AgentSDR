import { isPlatformConnected } from "@/lib/platform/credentials";
import { inOrg } from "@/lib/tenancy/scope";
import { and, asc, eq, ne } from "drizzle-orm";
import { db } from "@/lib/db";
import { companies, people } from "@/lib/leads/schema";
import { enrichPersonById, withLeadTransaction } from "@/lib/leads/records";
import { campaigns, connections, leads as leadsTable, messages } from "@/lib/linkedin/schema";
import { getProfile } from "@/services/unipile.service";
import type { LinkedInAccount } from "@/lib/linkedin/schema";
import { serializeError } from "@/lib/linkedin/serializeError";
import { claimLeadForResolution, recordResolveFailure } from "@/lib/linkedin/inviteRetry.server";
import { pendingLeadsResolvableByAccount } from "@/lib/linkedin/leadOutreachEligibility";
import { normalizeLinkedinApiHint, publicSlugFromSourceIdentifier } from "@/lib/leads/identity";
import { erasePerson } from "@/lib/privacy/erase.server";
import { PersonErasedError } from "@/lib/privacy/erased.server";
import { channelRules } from "@/lib/channels/rules.server";
import { pickInRange } from "@/lib/channels/rules";
import { campaignPriorityRankSql } from "@/lib/campaigns/priority";

// Profiles per run come from Settings → LinkedIn → Sending rules.

export type ResolveCandidateOptions = { activeCampaignsOnly?: boolean; leadId?: string };

/**
 * The unresolved leads this account looks up next, in the same order
 * `selectInvitationCandidates` sends them: campaign priority first (a lead
 * with no campaign last), then campaign age, then lead age, all oldest first.
 * The two must match, or an Urgent campaign's unresolved leads would wait
 * behind a Low campaign's lookups and never reach the invitation queue first.
 *
 * leftJoin because campaignId is nullable and those leads must still be
 * returned. Runs in the caller's organization scope (the eligibility filter
 * is org-scoped).
 */
export async function selectResolveCandidates(accountId: string, limit: number, options: ResolveCandidateOptions = {}) {
  const baseWhere = await pendingLeadsResolvableByAccount(accountId);
  return (
    await db
      .select({ lead: leadsTable, person: people, company: companies })
      .from(leadsTable)
      .innerJoin(people, eq(leadsTable.personId, people.id))
      .leftJoin(companies, eq(people.companyId, companies.id))
      .leftJoin(campaigns, eq(leadsTable.campaignId, campaigns.id))
      .where(and(
        baseWhere,
        options.activeCampaignsOnly ? eq(campaigns.status, "ACTIVE") : undefined,
        options.leadId ? eq(leadsTable.id, options.leadId) : undefined,
      ))
      .orderBy(campaignPriorityRankSql(campaigns.priority), asc(campaigns.createdAt), asc(leadsTable.createdAt))
      .limit(limit)
  ).map((r) => ({ ...r.lead, person: r.person, company: r.company }));
}

export const resolveProfiles = async (
  account: LinkedInAccount,
  options: ResolveCandidateOptions = {},
): Promise<void> => {
  if (!(await isPlatformConnected("unipile"))) {
    console.log("[resolveProfiles] Unipile is not connected — skipping");
    return;
  }

  const sessionSize = pickInRange((await channelRules("linkedin")).profileLookupsPerRun);
  console.log(`[resolveProfiles] Resolving up to ${sessionSize} profiles via @${account.username}`);

  const pendingLeads = await selectResolveCandidates(account.id, sessionSize, options);

  if (pendingLeads.length === 0) {
    console.log(`[resolveProfiles] No unresolved leads eligible for @${account.username}`);
    return;
  }

  console.log(`[resolveProfiles] Resolving ${pendingLeads.length} lead(s) for @${account.username}`);

  let resolved = 0;
  let failed = 0;

  for (const lead of pendingLeads) {
    const sourceIdentifier = lead.sourceLinkedinIdentifier!;
    if (!(await claimLeadForResolution(lead.id))) {
      console.log(`[resolveProfiles] ${sourceIdentifier} already leased by another resolver — skipping`);
      continue;
    }
    try {
      const profile = await getProfile(
        sourceIdentifier,
        account.linkedinId,
        normalizeLinkedinApiHint(lead.sourceLinkedinApi),
        true,
      );
      // Unipile omits public_identifier for members who hide their public
      // profile. When the identifier we searched with is already a canonical
      // slug it is the same value Unipile would have returned, so prefer it
      // over failing the lead; an opaque member URN yields nothing and fails.
      const publicIdentifier = profile.publicIdentifier ?? publicSlugFromSourceIdentifier(sourceIdentifier);
      if (!publicIdentifier) {
        throw new Error("Unipile returned no canonical public LinkedIn identifier");
      }

      const profileExtras = { ...profile.leadData };
      for (const mappedKey of [
        "provider_id",
        "user_provider_id",
        "public_identifier",
        "public_profile_url",
        "first_name",
        "last_name",
        "headline",
        "profile_picture_url",
        "location",
      ]) {
        delete profileExtras[mappedKey];
      }

      const resolvedFirstName = profile.firstName?.trim() || null;
      const resolvedLastName = profile.lastName?.trim() || null;
      const resolvedFullName = [resolvedFirstName, resolvedLastName].filter(Boolean).join(" ") || null;

      await withLeadTransaction(async (tx) => {
        const person = await enrichPersonById(tx, lead.personId, {
          email: lead.person.email ?? profile.email,
          linkedinUrl: publicIdentifier,
          firstName: resolvedFirstName,
          lastName: resolvedLastName,
          fullName: resolvedFullName,
          title: profile.currentTitle ?? profile.headline,
          profilePictureUrl: profile.profilePictureUrl,
          company: lead.company
            ? { domain: lead.company.domain, name: profile.currentCompanyName ?? lead.company.name }
            : profile.currentCompanyName
              ? { name: profile.currentCompanyName }
              : null,
          raw: {
            ...(lead.person.raw ?? {}),
            ...profileExtras,
            ...(profile.location ? { location: profile.location } : {}),
          },
          source: `enrichment:linkedin-profile:${lead.id}`,
        }, { replaceNames: Boolean(resolvedFullName) });

        const [duplicate] = lead.campaignId
          ? await tx
              .select({ id: leadsTable.id })
              .from(leadsTable)
              .where(and(
                inOrg(leadsTable),
                eq(leadsTable.personId, person.id),
                eq(leadsTable.campaignId, lead.campaignId),
                ne(leadsTable.id, lead.id),
              ))
              .limit(1)
          : [];
        if (duplicate) {
          const [message] = await tx.select({ id: messages.id }).from(messages).where(and(inOrg(messages), eq(messages.leadId, lead.id))).limit(1);
          const [connection] = await tx.select({ id: connections.id }).from(connections).where(and(inOrg(connections), eq(connections.leadId, lead.id))).limit(1);
          if (message || connection) {
            throw new Error(
              `Cannot collapse duplicate campaign Lead ${lead.id}: it already has message or connection history`,
            );
          }
          await tx.delete(leadsTable).where(and(inOrg(leadsTable), eq(leadsTable.id, lead.id)));
          return;
        }
        await tx
          .update(leadsTable)
          .set({
            personId: person.id,
            providerId: profile.providerId,
            linkedinUrl: publicIdentifier,
            name: resolvedFullName ?? lead.name,
            headline: profile.headline.trim() || lead.headline,
            location: profile.location ?? lead.location,
            profilePictureUrl: profile.profilePictureUrl ?? lead.profilePictureUrl,
            leadData: { ...((lead.leadData as Record<string, unknown> | null) ?? {}), ...profile.leadData },
            sourceLinkedinIdentifier: null,
            sourceLinkedinApi: null,
            resolveRetryCount: 0,
            resolveNextAttemptAt: null,
            resolveLastError: null,
          })
          .where(and(inOrg(leadsTable), eq(leadsTable.id, lead.id)));
      });

      console.log(`[resolveProfiles] ${sourceIdentifier} → ${publicIdentifier} (${profile.providerId})`);
      resolved++;
    } catch (err) {
      if (err instanceof PersonErasedError && !lead.person.email && !lead.person.linkedinUrl) {
        // Imported under an id nobody could recognise, and now known to be someone who was erased.
        const removed = await erasePerson(lead.personId, { keepOut: false, actor: null }).catch(() => null);
        console.log(`[resolveProfiles] A lead turned out to be someone who was erased — ${removed ? "removed" : "could not be removed yet"}`);
        if (removed) continue;
      }
      console.error(`[resolveProfiles] Failed for ${sourceIdentifier}: ${serializeError(err)}`);
      await recordResolveFailure(lead.id, serializeError(err));
      failed++;
    }
  }

  console.log(`[resolveProfiles] Done — resolved: ${resolved}, failed: ${failed}`);
};
