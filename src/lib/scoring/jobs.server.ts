import "server-only";

import { sql } from "drizzle-orm";
import { db } from "@/lib/db";
import { enabled, isPeopleMigrationMode } from "@/lib/migration/controls";
import { runInOrganization } from "@/lib/tenancy/scope";
import { SCORING_MODEL_VERSION } from "./icp";
import { recomputeLeadScores } from "./scoring.server";

/**
 * Keeping lead scores current without anyone pressing "Rescore now".
 *
 * - `lead-scoring` (every 5 min): people whose score is missing or older than
 *   a change to them, their company, CRM record or meetings.
 * - `lead-scoring-daily`: everyone, so intent decays and colleague replies count.
 * - Sheet and Data mining imports score their organization's new leads at once
 *   (scoreNewLeadsQuietly), so the Score column is filled when the import ends.
 *
 * PAUSE_LEAD_SCORING=true stops both jobs (the ICP page's buttons still work).
 */
export type LeadScoringJobSummary = { organizations: number; scored: number; failed: number };

function paused(): boolean {
  return isPeopleMigrationMode() || enabled(process.env.PAUSE_LEAD_SCORING);
}

async function scoreOrganizations(organizationIds: string[], onlyStale: boolean): Promise<LeadScoringJobSummary> {
  const summary: LeadScoringJobSummary = { organizations: 0, scored: 0, failed: 0 };
  for (const organizationId of organizationIds) {
    summary.organizations += 1;
    try {
      const result = await runInOrganization(organizationId, () => recomputeLeadScores({ onlyStale }));
      summary.scored += result.scored;
    } catch (error) {
      summary.failed += 1;
      console.error(`[lead-scoring] organization ${organizationId}:`, error);
    }
  }
  return summary;
}

/** The `lead-scoring` job: organizations with at least one out-of-date score, then only those people. */
export async function scoreStaleLeads(): Promise<LeadScoringJobSummary> {
  if (paused()) return { organizations: 0, scored: 0, failed: 0 };
  // Platform-wide on purpose: this is how the job finds which organizations to visit.
  const rows = await db.execute<{ organization_id: string }>(sql`
    SELECT DISTINCT p.organization_id
    FROM people p
    LEFT JOIN lead_scores s ON s.person_id = p.id AND s.organization_id = p.organization_id
    LEFT JOIN companies c ON c.id = p.company_id AND c.organization_id = p.organization_id
    WHERE s.person_id IS NULL
       OR s.model_version <> ${SCORING_MODEL_VERSION}
       OR p.updated_at > s.computed_at
       OR c.updated_at > s.computed_at
       OR EXISTS (SELECT 1 FROM crm_records r
                  WHERE r.organization_id = p.organization_id AND r.person_id = p.id AND r.updated_at > s.computed_at)
       OR EXISTS (SELECT 1 FROM crm_meetings m
                  WHERE m.organization_id = p.organization_id AND m.person_id = p.id AND m.updated_at > s.computed_at)`);
  return scoreOrganizations([...rows].map((r) => r.organization_id), true);
}

/** The `lead-scoring-daily` job: every organization that has people, everyone rescored. */
export async function rescoreAllLeads(): Promise<LeadScoringJobSummary> {
  if (paused()) return { organizations: 0, scored: 0, failed: 0 };
  // Platform-wide on purpose: this is how the job finds which organizations to visit.
  const rows = await db.execute<{ organization_id: string }>(sql`SELECT DISTINCT organization_id FROM people`);
  return scoreOrganizations([...rows].map((r) => r.organization_id), false);
}

/**
 * Score the current organization's out-of-date leads right after an import.
 * Never throws: a scoring problem must not turn a finished import into an
 * error, and the `lead-scoring` job retries within minutes.
 */
export async function scoreNewLeadsQuietly(): Promise<void> {
  try {
    await recomputeLeadScores({ onlyStale: true });
  } catch (error) {
    console.error("[lead-scoring] after import:", error);
  }
}
