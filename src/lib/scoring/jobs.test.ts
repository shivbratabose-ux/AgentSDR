import { describe, expect, test } from "bun:test";
import { PLATFORM_JOBS, platformJob } from "@/lib/scheduler/schedules";

describe("lead scoring jobs", () => {
  test("stale leads every 5 minutes, everyone once a day", () => {
    expect(platformJob("lead-scoring")).toMatchObject({ enabled: true, schedule: { kind: "interval", minutes: 5 } });
    expect(platformJob("lead-scoring-daily")).toMatchObject({ enabled: true, schedule: { kind: "daily", at: "01:00", timeZone: "UTC" } });
  });

  test("the daily rescore does not share history-prune's slot", () => {
    const daily = PLATFORM_JOBS.filter((j) => j.schedule.kind === "daily").map((j) => JSON.stringify(j.schedule));
    expect(new Set(daily).size).toBe(daily.length);
  });
});
