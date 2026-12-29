import "server-only";

import { and, eq, isNotNull, like, ne, or, sql } from "drizzle-orm";
import { db } from "@/lib/db";
import { AuthContextError, parseRoles, requirePermission, type OrgContext } from "./context";
import { authEmail, sendAuthEmail } from "./email";
import { accounts, members, sessions, twoFactors, users, verifications } from "./schema";
import { RESET_REFUSALS, resetRefusal, type MemberTwoFactor, type TwoFactorStatus } from "./twoFactorRules";

/** The person's own state, read from the database: the session cookie can be two minutes behind. */
export async function twoFactorStatus(userId: string): Promise<TwoFactorStatus> {
  const [user] = await db.select({ enabled: users.twoFactorEnabled }).from(users).where(eq(users.id, userId)).limit(1);
  const [password] = await db
    .select({ id: accounts.id })
    .from(accounts)
    .where(and(eq(accounts.userId, userId), eq(accounts.providerId, "credential"), isNotNull(accounts.password)))
    .limit(1);
  return { enabled: user?.enabled ?? false, hasPassword: Boolean(password) };
}

const otherOrganizations = (organizationId: string) => sql<number>`(
  select count(*)::int from ${members} elsewhere
  where elsewhere.user_id = ${users.id} and elsewhere.organization_id <> ${organizationId}
)`;

/** Members of the caller's organization with two-factor sign-in on. */
export async function membersWithTwoFactor(ctx: OrgContext): Promise<MemberTwoFactor[]> {
  requirePermission(ctx, { member: ["update"] });
  const rows = await db
    .select({ userId: users.id, role: members.role, others: otherOrganizations(ctx.organizationId) })
    .from(members)
    .innerJoin(users, eq(users.id, members.userId))
    .where(and(eq(members.organizationId, ctx.organizationId), eq(users.twoFactorEnabled, true)));
  return rows.map((row) => ({
    userId: row.userId,
    canReset:
      resetRefusal({
        isSelf: row.userId === ctx.userId,
        callerRoles: ctx.roles,
        targetRoles: parseRoles(row.role),
        otherOrganizations: row.others,
      }) === null,
  }));
}

/**
 * Turns two-factor sign-in off for someone who lost their phone, and ends
 * every session they have: the phone may still be signed in. They get in with
 * their password and can set it up again. Returns false when it was not on.
 */
export async function clearTwoFactor(userId: string): Promise<boolean> {
  return db.transaction(async (tx) => {
    const cleared = await tx
      .update(users)
      .set({ twoFactorEnabled: false })
      .where(and(eq(users.id, userId), eq(users.twoFactorEnabled, true)))
      .returning({ id: users.id });
    if (cleared.length === 0) return false;
    await tx.delete(twoFactors).where(eq(twoFactors.userId, userId));
    await tx.delete(sessions).where(eq(sessions.userId, userId));
    // Sign-ins waiting for a code, and any remembered devices.
    await tx
      .delete(verifications)
      .where(and(eq(verifications.value, userId), or(like(verifications.identifier, "2fa-%"), like(verifications.identifier, "trust-device-%"))));
    return true;
  });
}

/** An owner or admin resets a colleague. Null when they are not a member here; false when it was not on. */
export async function resetMemberTwoFactor(ctx: OrgContext, userId: string): Promise<boolean | null> {
  requirePermission(ctx, { member: ["update"] });
  const [target] = await db
    .select({ role: members.role, name: users.name, email: users.email })
    .from(members)
    .innerJoin(users, eq(users.id, members.userId))
    .where(and(eq(members.organizationId, ctx.organizationId), eq(members.userId, userId)))
    .limit(1);
  if (!target) return null;
  const elsewhere = await db
    .select({ id: members.id })
    .from(members)
    .where(and(eq(members.userId, userId), ne(members.organizationId, ctx.organizationId)));
  const refusal = resetRefusal({
    isSelf: userId === ctx.userId,
    callerRoles: ctx.roles,
    targetRoles: parseRoles(target.role),
    otherOrganizations: elsewhere.length,
  });
  if (refusal) throw new AuthContextError(RESET_REFUSALS[refusal], 403, "FORBIDDEN");

  if (!(await clearTwoFactor(userId))) return false;
  console.info(`[auth] two-factor sign-in of user ${userId} reset by user ${ctx.userId} (organization ${ctx.organizationId})`);
  // Told every time: if they did not ask for this, someone is after their account.
  void sendAuthEmail(
    authEmail({
      to: target.email,
      subject: "Two-factor sign-in was turned off for your AgentSDR account",
      intro: `${ctx.userName} (${ctx.userEmail}) reset two-factor sign-in on your account, and you were signed out everywhere. Sign in with your password, then set it up again under Settings, Security.`,
      action: "Set it up again",
      url: `${process.env.BETTER_AUTH_URL ?? process.env.NEXT_PUBLIC_APP_URL}/settings/security`,
      outro: "If you didn't ask for this, change your password now and tell your administrator.",
    }),
  ).catch((error) => console.error("[auth] two-factor reset email failed:", error));
  return true;
}
