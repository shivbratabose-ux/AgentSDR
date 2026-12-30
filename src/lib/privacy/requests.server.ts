import "server-only";

import { and, asc, desc, eq, ilike, or, sql } from "drizzle-orm";
import { requirePermission, type OrgContext } from "@/lib/auth/context";
import { backupHealthFor } from "@/lib/backups/status.server";
import { CrmConflictError, CrmNotFoundError } from "@/lib/crm/repository";
import { db } from "@/lib/db";
import { normalizeEmail, normalizeLinkedinSlug } from "@/lib/leads/identity";
import { companies, people } from "@/lib/leads/schema";
import { addToSuppressionList } from "@/lib/outreach/suppression";
import { inOrg } from "@/lib/tenancy/scope";
import { erasePerson, writeLog } from "./erase.server";
import { forgetErased } from "./erased.server";
import { exportPerson } from "./export.server";
import { retentionPreview, retentionSettings } from "./retention.server";
import { confirmsDeletion, erasePhrase, type PrivacyAction, type RetentionSettings } from "./rules";
import { privacyErased, privacyLog } from "./schema";

/** What Settings → Data and privacy can ask for. Owners and admins only. */

export const requirePrivacyManager = (ctx: OrgContext) => requirePermission(ctx, { organization: ["update"] });
const actorOf = (ctx: OrgContext) => ({ userId: ctx.userId, name: ctx.userName || ctx.userEmail });

export type PrivacyOverview = {
  settings: RetentionSettings;
  due: { people: number; recordings: number };
  erasedPeople: number;
  log: { id: string; action: PrivacyAction; userName: string | null; counts: Record<string, number>; filesLeft: number; at: string }[];
  hasBackups: boolean;
};

export async function privacyOverview(ctx: OrgContext): Promise<PrivacyOverview> {
  requirePrivacyManager(ctx);
  const settings = await retentionSettings();
  const [due, [erased], log, backups] = await Promise.all([
    retentionPreview(settings),
    db.select({ n: sql<number>`count(distinct ${privacyErased.erasureId})::int` }).from(privacyErased).where(inOrg(privacyErased)),
    db.select().from(privacyLog).where(inOrg(privacyLog)).orderBy(desc(privacyLog.createdAt)).limit(20),
    backupHealthFor(ctx),
  ]);
  return {
    settings,
    due,
    erasedPeople: erased.n,
    log: log.map((row) => ({ id: row.id, action: row.action, userName: row.userName, counts: row.counts, filesLeft: row.pendingFiles.length, at: row.createdAt.toISOString() })),
    hasBackups: Boolean(backups),
  };
}

export type FoundPerson = { id: string; name: string; email: string | null; linkedinUrl: string | null; title: string | null; company: string | null; phrase: string };

const toFound = (row: { person: typeof people.$inferSelect; company: string | null }): FoundPerson => ({
  id: row.person.id,
  name: row.person.fullName || [row.person.firstName, row.person.lastName].filter(Boolean).join(" ") || row.person.email || "No name",
  email: row.person.email,
  linkedinUrl: row.person.linkedinUrl,
  title: row.person.title,
  company: row.company,
  phrase: erasePhrase(row.person),
});

/** People by name, email or LinkedIn address, to answer someone's request about their data. */
export async function findPeople(ctx: OrgContext, query: string): Promise<FoundPerson[]> {
  requirePrivacyManager(ctx);
  const text = query.trim();
  if (text.length < 2) return [];
  const like = `%${text.replace(/[\\%_]/g, "\\$&")}%`;
  const slug = /linkedin\.com/i.test(text) ? normalizeLinkedinSlug(text) : null;
  const rows = await db.select({ person: people, company: companies.name }).from(people).leftJoin(companies, eq(companies.id, people.companyId))
    .where(and(inOrg(people), or(
      ilike(people.email, like), ilike(people.fullName, like), ilike(people.linkedinUrl, like),
      ilike(sql`concat_ws(' ', ${people.firstName}, ${people.lastName})`, like),
      slug ? eq(people.linkedinUrl, slug) : undefined,
    ))).orderBy(asc(people.fullName), asc(people.email)).limit(20);
  return rows.map(toFound);
}

export async function erasePersonOnRequest(ctx: OrgContext, personId: string, typed: unknown) {
  requirePrivacyManager(ctx);
  const [row] = await db.select({ person: people, company: companies.name }).from(people).leftJoin(companies, eq(companies.id, people.companyId))
    .where(and(inOrg(people), eq(people.id, personId))).limit(1);
  if (!row) throw new CrmNotFoundError("Person", personId);
  const { phrase } = toFound(row);
  if (!confirmsDeletion(typed, phrase)) throw new CrmConflictError(`Type ${phrase} to erase this person.`);
  const done = await erasePerson(personId, { keepOut: true, actor: actorOf(ctx) });
  if (!done) throw new CrmNotFoundError("Person", personId);
  return done;
}

export async function exportPersonOnRequest(ctx: OrgContext, personId: string): Promise<Uint8Array> {
  requirePrivacyManager(ctx);
  const file = await exportPerson(personId, actorOf(ctx));
  if (!file) throw new CrmNotFoundError("Person", personId);
  return file;
}

/** Lets an erased person be added again. Null when nobody with that address was erased. */
export async function allowAgain(ctx: OrgContext, typed: string): Promise<{ optedOut: boolean } | null> {
  requirePrivacyManager(ctx);
  const email = normalizeEmail(typed);
  const linkedinUrl = email ? null : normalizeLinkedinSlug(typed);
  const forgotten = await db.transaction(async (tx) => {
    const result = await forgetErased(tx, { email, linkedinUrl });
    if (result) await writeLog(tx, { action: "allowed_again", actor: actorOf(ctx), counts: { people: 1 } });
    return result;
  });
  // They had unsubscribed before they were erased: that still stands.
  if (forgotten?.optedOut && email) await addToSuppressionList(email, "manual", "Had opted out before being erased");
  return forgotten;
}

export const organizationActor = actorOf;
