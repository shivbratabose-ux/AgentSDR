import { describe, expect, test } from "bun:test";
import { backupHealth, backupWarning } from "./status";

const now = new Date("2026-12-25T12:00:00Z");
const file = (over: Record<string, unknown> = {}) =>
  JSON.stringify({ version: 1, lastAttemptAt: "2026-12-25T03:00:00Z", lastSuccessAt: "2026-12-25T03:00:00Z", problem: null, ...over });
const when = () => "WHEN";

describe("backup health", () => {
  test("a recent good backup is quiet", () => {
    const health = backupHealth(file(), now);
    expect(health).toEqual({ state: "ok", lastSuccessAt: "2026-12-25T03:00:00.000Z" });
    expect(backupWarning(health, when)).toBeNull();
  });

  test("a failure warns and still names the last good one", () => {
    expect(backupWarning(backupHealth(file({ problem: "dump" }), now), when)).toContain("failed. The last good backup is from WHEN.");
    expect(backupWarning(backupHealth(file({ problem: "dump", lastSuccessAt: null }), now), when)).toContain("There is no good backup yet.");
  });

  test("silence for more than 48 hours warns, with no failure recorded", () => {
    expect(backupHealth(file({ lastSuccessAt: "2026-12-23T12:00:00Z" }), now).state).toBe("ok");
    expect(backupHealth(file({ lastSuccessAt: "2026-12-23T11:59:59Z" }), now).state).toBe("stale");
  });

  test("a missing or damaged file is never taken for a good backup", () => {
    for (const text of [null, "", "{", "null", "[]", "{}", file({ lastSuccessAt: "soon" })]) expect(backupHealth(text, now).state).toBe("never");
  });
});
