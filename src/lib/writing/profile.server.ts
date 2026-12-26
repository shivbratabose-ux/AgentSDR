import "server-only";

import { and, eq } from "drizzle-orm";
import { members } from "@/lib/auth/schema";
import { db } from "@/lib/db";
import { currentOrganizationId, inOrg } from "@/lib/tenancy/scope";
import { writingProfiles } from "./schema";
import { EMPTY_WRITING_PROFILE, isEmptyWritingProfile, type WritingProfile } from "./style";

type Reader = Pick<typeof db, "select">;

/**
 * A person's writing profile in the current organization, or null when they
 * have none or are no longer a member of it.
 */
export async function loadWritingProfile(userId: string | null | undefined, executor: Reader = db): Promise<WritingProfile | null> {
  if (!userId) return null;
  const [row] = await executor.select({
    tone: writingProfiles.tone,
    formality: writingProfiles.formality,
    length: writingProfiles.length,
    sentenceStructure: writingProfiles.sentenceStructure,
    vocabulary: writingProfiles.vocabulary,
    greeting: writingProfiles.greeting,
    signOff: writingProfiles.signOff,
    defaultMode: writingProfiles.defaultMode,
    examples: writingProfiles.examples,
  }).from(writingProfiles)
    .innerJoin(members, and(eq(members.userId, writingProfiles.userId), eq(members.organizationId, writingProfiles.organizationId)))
    .where(and(inOrg(writingProfiles), eq(writingProfiles.userId, userId)))
    .limit(1);
  return row && !isEmptyWritingProfile(row) ? row : null;
}

/** Replaces the person's own profile. An empty one is removed, unless its row still says not to learn from them. */
export async function saveWritingProfile(userId: string, profile: WritingProfile): Promise<WritingProfile> {
  if (isEmptyWritingProfile(profile)) {
    const own = and(inOrg(writingProfiles), eq(writingProfiles.userId, userId));
    await db.delete(writingProfiles).where(and(own, eq(writingProfiles.learnFromSent, true)));
    await db.update(writingProfiles).set({ ...EMPTY_WRITING_PROFILE, updatedAt: new Date() }).where(own);
    return EMPTY_WRITING_PROFILE;
  }
  await db.insert(writingProfiles)
    .values({ organizationId: currentOrganizationId(), userId, ...profile })
    .onConflictDoUpdate({
      target: [writingProfiles.organizationId, writingProfiles.userId],
      set: { ...profile, updatedAt: new Date() },
    });
  return profile;
}
