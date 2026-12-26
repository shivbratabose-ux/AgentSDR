"use client";

import { useEffect, useState } from "react";
import * as Switch from "@/components/alignui/switch";
import { Frame, FrameHeader, FramePanel } from "@/components/analytics/kit/Frame";
import { Callout, FieldRow } from "@/components/settings/SettingsKit";
import { EMAIL_GAP_MINUTES, NOTIFICATION_KIND_INFO, NOTIFICATION_KINDS, type NotificationSettings as Settings, type NotificationSettingsResponse } from "@/lib/notifications/rules";

async function call(init?: RequestInit): Promise<NotificationSettingsResponse> {
  const response = await fetch("/api/notifications/settings", { cache: "no-store", ...init });
  const body = (await response.json().catch(() => null)) as (NotificationSettingsResponse & { error?: string }) | null;
  if (!response.ok || !body) throw new Error(body?.error || "Could not reach your notification settings.");
  return body;
}

/** What the person is told about, and whether by email too. Saves at once. */
export default function NotificationSettings() {
  const [data, setData] = useState<NotificationSettingsResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const fail = (caught: unknown) => setError(caught instanceof Error ? caught.message : "Something went wrong.");

  useEffect(() => {
    let live = true;
    call().then((next) => { if (live) setData(next); }).catch((caught) => { if (live) fail(caught); });
    return () => { live = false; };
  }, []);

  const save = async (settings: Settings) => {
    setBusy(true);
    setError(null);
    try { setData(await call({ method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify(settings) })); }
    catch (caught) { fail(caught); }
    finally { setBusy(false); }
  };

  if (!data) return error ? <Callout tone="error">{error}</Callout> : <p className="text-paragraph-sm text-text-sub-600">Loading…</p>;
  const { off, email } = data;
  return (
    <div className="space-y-6">
      {error && <Callout tone="error">{error}</Callout>}
      <Frame>
        <FrameHeader title="Tell me about" description="These appear on the bell. Leads nobody owns go to the pipeline's default owner, or to owners and admins." />
        <FramePanel className="divide-y divide-stroke-soft-200">
          {NOTIFICATION_KINDS.filter((kind) => kind !== "approval_waiting" || data.canReview).map((kind) => (
            <FieldRow key={kind} label={NOTIFICATION_KIND_INFO[kind].label} description={NOTIFICATION_KIND_INFO[kind].description}>
              <Switch.Root
                aria-label={NOTIFICATION_KIND_INFO[kind].label}
                checked={!off.includes(kind)}
                disabled={busy}
                onCheckedChange={(on) => void save({ email, off: on ? off.filter((item) => item !== kind) : [...off, kind] })}
              />
            </FieldRow>
          ))}
        </FramePanel>
      </Frame>
      <Frame>
        <FrameHeader title="Email" description="For when you are not in AgentSDR." />
        <FramePanel className="space-y-4">
          <FieldRow
            label="Email me too"
            description={`Unread notifications in one email to ${data.emailAddress}, at most one every ${EMAIL_GAP_MINUTES} minutes.`}
          >
            <Switch.Root aria-label="Email me too" checked={email} disabled={busy || (!data.emailAvailable && !email)} onCheckedChange={(on) => void save({ off, email: on })} />
          </FieldRow>
          {!data.emailAvailable && (
            <Callout tone="info">This installation cannot send notification emails yet. Whoever runs it needs to set RESEND_API_KEY and AUTH_EMAIL_FROM.</Callout>
          )}
        </FramePanel>
      </Frame>
    </div>
  );
}
