import type { OrgRole } from "./permissions";

/**
 * Two-factor sign-in: the rules and wording shared by the sign-in form, the
 * settings page and the server. Client-safe.
 */

/** Digits as an authenticator app shows them ("123 456"), or null when it is not a 6-digit code. */
export function readAppCode(input: string): string | null {
  const code = input.replace(/[\s-]/g, "");
  return /^\d{6}$/.test(code) ? code : null;
}

/** A backup code as it was issued (abcde-FGHIJ), however it was typed; null when it cannot be one. Case matters. */
export function readBackupCode(input: string): string | null {
  const code = input.replace(/[^a-zA-Z0-9]/g, "");
  return code.length === 10 ? `${code.slice(0, 5)}-${code.slice(5)}` : null;
}

export type CodeFailure = { message: string; /** The password step has to be done again. */ startOver: boolean };

/** What to say when a code is refused at sign-in. */
export function codeFailure(error: { code?: string; status?: number; message?: string }): CodeFailure {
  switch (error.code) {
    case "INVALID_CODE":
      return { message: "That code didn't work. Codes change every 30 seconds, so try the one showing now.", startOver: false };
    case "INVALID_BACKUP_CODE":
      return { message: "That backup code didn't work. Each one can be used only once, and capital letters matter.", startOver: false };
    case "INVALID_TWO_FACTOR_COOKIE":
      return { message: "That took too long. Enter your password again.", startOver: true };
    case "TOO_MANY_ATTEMPTS_REQUEST_NEW_CODE":
      return { message: "Too many wrong codes. Enter your password again.", startOver: true };
    case "ACCOUNT_TEMPORARILY_LOCKED":
      return { message: "Too many wrong codes. Wait 15 minutes, then sign in again.", startOver: true };
  }
  if (error.status === 429) return { message: "Too many tries at once. Wait 10 seconds and try again.", startOver: false };
  return { message: error.message || "Something went wrong. Please try again.", startOver: false };
}

/** The setup key inside an otpauth:// address, in groups of four for typing by hand. */
export function setupKey(totpUri: string): string {
  const secret = new URL(totpUri).searchParams.get("secret") ?? "";
  return secret.replace(/(.{4})(?=.)/g, "$1 ");
}

export type ResetRefusal = "self" | "owner" | "other-organization";

/**
 * Whether someone who may manage members can turn off a colleague's
 * two-factor sign-in (a lost phone). An account is one person's across every
 * organization, so an admin of one may not weaken the way into another.
 */
export function resetRefusal(input: {
  isSelf: boolean;
  callerRoles: readonly OrgRole[];
  targetRoles: readonly OrgRole[];
  /** How many organizations the colleague belongs to besides this one. */
  otherOrganizations: number;
}): ResetRefusal | null {
  if (input.isSelf) return "self";
  if (input.targetRoles.includes("owner") && !input.callerRoles.includes("owner")) return "owner";
  if (input.otherOrganizations > 0) return "other-organization";
  return null;
}

export const RESET_REFUSALS: Record<ResetRefusal, string> = {
  self: "Turn off your own two-factor sign-in under Security.",
  owner: "Only an owner can reset an owner's two-factor sign-in.",
  "other-organization":
    "This person also belongs to another organization, so it can't be reset here. Whoever runs this installation can do it.",
};

export type TwoFactorStatus = {
  /** On: a password alone no longer signs this person in. */
  enabled: boolean;
  /** False for someone who only signs in with Google; there is no password to protect. */
  hasPassword: boolean;
};

/** For people who manage members: who has it on, and whether they may reset it. */
export type MemberTwoFactor = { userId: string; canReset: boolean };
