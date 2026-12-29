import { describe, expect, test } from "bun:test";
import { codeFailure, readAppCode, readBackupCode, resetRefusal, setupKey } from "./twoFactorRules";

describe("codes as people type them", () => {
  test("an app code may have spaces", () => {
    expect(readAppCode(" 123 456 ")).toBe("123456");
    expect(readAppCode("012345")).toBe("012345");
  });
  test("anything else is not an app code", () => {
    for (const input of ["", "12345", "1234567", "12a456"]) expect(readAppCode(input)).toBeNull();
  });
  test("a backup code keeps its capitals and gets its dash back", () => {
    expect(readBackupCode(" abCDe-12xYz\n")).toBe("abCDe-12xYz");
    expect(readBackupCode("abCDe12xYz")).toBe("abCDe-12xYz");
    expect(readBackupCode("abc")).toBeNull();
  });
});

describe("codeFailure", () => {
  test("a wrong code can be tried again; an ended challenge goes back to the password", () => {
    expect(codeFailure({ code: "INVALID_CODE", status: 401 }).startOver).toBe(false);
    expect(codeFailure({ code: "INVALID_BACKUP_CODE" }).startOver).toBe(false);
    for (const code of ["INVALID_TWO_FACTOR_COOKIE", "TOO_MANY_ATTEMPTS_REQUEST_NEW_CODE", "ACCOUNT_TEMPORARILY_LOCKED"]) {
      expect(codeFailure({ code }).startOver).toBe(true);
    }
  });
  test("being too fast says how long to wait", () => {
    expect(codeFailure({ status: 429 }).message).toContain("10 seconds");
  });
});

test("setupKey reads the secret out of the app address, in fours", () => {
  expect(setupKey("otpauth://totp/AgentSDR:a%40b.co?secret=ABCDEFGHIJ&issuer=AgentSDR")).toBe("ABCD EFGH IJ");
});

describe("resetRefusal", () => {
  const base = { isSelf: false, callerRoles: ["admin"], targetRoles: ["member"], otherOrganizations: 0 } as const;
  test("an admin may reset a member and another admin", () => {
    expect(resetRefusal(base)).toBeNull();
    expect(resetRefusal({ ...base, targetRoles: ["admin"] })).toBeNull();
  });
  test("only an owner may reset an owner", () => {
    expect(resetRefusal({ ...base, targetRoles: ["owner"] })).toBe("owner");
    expect(resetRefusal({ ...base, targetRoles: ["member", "owner"] })).toBe("owner");
    expect(resetRefusal({ ...base, callerRoles: ["owner"], targetRoles: ["owner"] })).toBeNull();
  });
  test("nobody resets themselves, or someone another organization also relies on", () => {
    expect(resetRefusal({ ...base, isSelf: true })).toBe("self");
    expect(resetRefusal({ ...base, callerRoles: ["owner"], otherOrganizations: 1 })).toBe("other-organization");
  });
});
