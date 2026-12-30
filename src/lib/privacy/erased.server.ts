import "server-only";

import { createHash } from "node:crypto";
import { and, eq, inArray, or } from "drizzle-orm";
import { CrmConflictError } from "@/lib/crm/repository";
import { db } from "@/lib/db";
import { currentOrganizationId, inOrg } from "@/lib/tenancy/scope";
import { ERASED_MESSAGE, type ErasedKind } from "./rules";
import { privacyErased } from "./schema";

/**
 * Keeping erased people out. What is stored is a fingerprint, so the list
 * itself does not say who is on it; every way a person can arrive (import,
 * mailbox and calendar sync, webhooks) asks here first.
 */

type Reader = Pick<typeof db, "select">;

export type Identities = {
  emails?: readonly (string | null | undefined)[];
  linkedin?: readonly (string | null | undefined)[];
  linkedinIds?: readonly (string | null | undefined)[];
  phones?: readonly (string | null | undefined)[];
};

export class PersonErasedError extends CrmConflictError {
  constructor() {
    super(ERASED_MESSAGE);
    this.name = "PersonErasedError";
  }
}

/** Different in every organization, so two lists cannot be compared. */
export function fingerprint(organizationId: string, kind: ErasedKind, value: string): string {
  const exact = kind === "linkedin_id" ? value.trim() : value.trim().toLowerCase();
  return createHash("sha256").update(`${organizationId}:${kind}:${exact}`).digest("hex");
}

const KINDS = { emails: "email", linkedin: "linkedin", linkedinIds: "linkedin_id", phones: "phone" } as const satisfies Record<keyof Identities, ErasedKind>;

/** Which of these belong to erased people, as given. */
export async function erasedAmong(identities: Identities, reader: Reader = db): Promise<Set<string>> {
  const organizationId = currentOrganizationId();
  const asked = (Object.keys(KINDS) as (keyof Identities)[]).flatMap((field) =>
    (identities[field] ?? []).flatMap((value) =>
      value?.trim() ? [{ kind: KINDS[field], value, print: fingerprint(organizationId, KINDS[field], value) }] : []));
  if (!asked.length) return new Set();
  const found = new Set<string>();
  const prints = [...new Set(asked.map((item) => item.print))];
  for (let index = 0; index < prints.length; index += 1000) {
    const rows = await reader.select({ fingerprint: privacyErased.fingerprint }).from(privacyErased)
      .where(and(inOrg(privacyErased), inArray(privacyErased.fingerprint, prints.slice(index, index + 1000))));
    for (const row of rows) found.add(row.fingerprint);
  }
  return new Set(asked.filter((item) => found.has(item.print)).map((item) => item.value));
}

export async function isErased(identities: Identities, reader: Reader = db): Promise<boolean> {
  return (await erasedAmong(identities, reader)).size > 0;
}

export async function assertNotErased(identities: Identities, reader: Reader = db): Promise<void> {
  if (await isErased(identities, reader)) throw new PersonErasedError();
}

/** Takes someone off the list. Null when they were not on it; otherwise whether they had opted out. */
export async function forgetErased(
  executor: Pick<typeof db, "delete" | "select">,
  identity: { email: string | null; linkedinUrl: string | null },
): Promise<{ optedOut: boolean } | null> {
  const organizationId = currentOrganizationId();
  const matches = [
    identity.email ? eq(privacyErased.fingerprint, fingerprint(organizationId, "email", identity.email)) : undefined,
    identity.linkedinUrl ? eq(privacyErased.fingerprint, fingerprint(organizationId, "linkedin", identity.linkedinUrl)) : undefined,
  ].filter((match) => match !== undefined);
  if (!matches.length) return null;
  const erasures = executor.select({ id: privacyErased.erasureId }).from(privacyErased).where(and(inOrg(privacyErased), or(...matches)));
  const rows = await executor.delete(privacyErased)
    .where(and(inOrg(privacyErased), inArray(privacyErased.erasureId, erasures)))
    .returning({ optedOut: privacyErased.optedOut });
  return rows.length ? { optedOut: rows.some((row) => row.optedOut) } : null;
}
