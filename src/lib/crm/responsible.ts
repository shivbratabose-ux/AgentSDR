/**
 * Whose desk something about a lead is on: the person it names (a task's
 * assignee, the record's owner), else the pipeline's default owner, else
 * every owner and admin of the organization. Someone who left the
 * organization falls through to the next. Pure and client-safe.
 */
type Member = { userId: string; role: string | null };

function manages(role: string | null): boolean {
  return (role ?? "").split(",").some((part) => ["owner", "admin"].includes(part.trim().toLowerCase()));
}

export function responsibleMembers<T extends Member>(
  candidates: readonly (string | null | undefined)[],
  members: readonly T[],
): { members: T[]; /** Which candidate it was; null when it fell to the owners and admins. */ candidate: number | null } {
  for (const [index, userId] of candidates.entries()) {
    const found = userId ? members.find((member) => member.userId === userId) : undefined;
    if (found) return { members: [found], candidate: index };
  }
  return { members: members.filter((member) => manages(member.role)), candidate: null };
}
