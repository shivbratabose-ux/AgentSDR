import "server-only";

import { and, eq } from "drizzle-orm";
import { db } from "@/lib/db";
import { inOrg } from "@/lib/tenancy/scope";
import { people, peopleContacted } from "./schema";

/**
 * Records that someone contacted a person outside AgentSDR, or takes that
 * back. Marking twice keeps the first mark. False when the organization has no
 * such person.
 */
export async function setPersonContacted(personId: string, contacted: boolean, userId: string): Promise<boolean> {
  const [person] = await db.select({ id: people.id }).from(people).where(and(inOrg(people), eq(people.id, personId))).limit(1);
  if (!person) return false;
  if (contacted) await db.insert(peopleContacted).values({ personId: person.id, markedByUserId: userId }).onConflictDoNothing();
  else await db.delete(peopleContacted).where(eq(peopleContacted.personId, person.id));
  return true;
}
