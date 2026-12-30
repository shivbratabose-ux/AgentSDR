/** When a person wants their daily briefing (Settings → Notifications). Pure and client-safe. */
import { parseClockTime } from "@/lib/scheduler/slots";

export type BriefingSettings = { /** "HH:MM"; null is off. */ at: string | null; weekdays: boolean };
export const DEFAULT_BRIEFING_TIME = "08:00";

export function parseBriefingSettings(value: unknown): BriefingSettings | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const { at, weekdays, ...rest } = value as Record<string, unknown>;
  if (Object.keys(rest).length || typeof weekdays !== "boolean") return null;
  if (at !== null && (typeof at !== "string" || !parseClockTime(at))) return null;
  return { at, weekdays };
}
