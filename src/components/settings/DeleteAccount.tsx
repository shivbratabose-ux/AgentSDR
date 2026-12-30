"use client";

import { useState, type FormEvent } from "react";
import * as Button from "@/components/alignui/button";
import * as Input from "@/components/alignui/input";
import { Frame, FrameHeader, FramePanel } from "@/components/analytics/kit/Frame";
import { Callout, Field } from "@/components/settings/SettingsKit";
import { authClient } from "@/lib/auth/client";
import { confirmsDeletion } from "@/lib/privacy/rules";

/** Deletes the signed-in person's own account; their organizations stay. */
export function DeleteAccount({ email, hasPassword, blockers }: { email: string; hasPassword: boolean; blockers: string[] }) {
  const [open, setOpen] = useState(false);
  const [value, setValue] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  async function remove(event: FormEvent) {
    event.preventDefault();
    setBusy(true);
    setError("");
    const { error: failure } = await authClient.deleteUser(hasPassword ? { password: value } : {}).catch(() => ({ error: { code: "", message: "Could not reach AgentSDR. Try again." } }));
    if (!failure) return window.location.assign("/sign-in");
    setError(
      failure.code === "INVALID_PASSWORD" ? "That isn't your password."
        : failure.code === "SESSION_EXPIRED" ? "Sign out and sign in again, then try once more."
          : failure.message || "Something went wrong. Please try again.",
    );
    setBusy(false);
  }

  return (
    <Frame>
      <FrameHeader title="Delete my account" description="Removes your sign-in, connected calendar and personal settings. Your organization's leads and messages stay with the organization." />
      <FramePanel>
        {blockers.length > 0 ? (
          <Callout>{blockers.join(" ")}</Callout>
        ) : !open ? (
          <Button.Root size="small" variant="error" mode="stroke" onClick={() => setOpen(true)}>Delete my account</Button.Root>
        ) : (
          <form onSubmit={remove} className="flex max-w-sm flex-col gap-4">
            <Field label={hasPassword ? "Your AgentSDR password" : `Type ${email}`} htmlFor="delete-account" description="Your account goes for good." error={error}>
              <Input.Root size="small">
                <Input.Wrapper>
                  <Input.Input id="delete-account" autoFocus required type={hasPassword ? "password" : "text"} autoComplete={hasPassword ? "current-password" : "off"} value={value} onChange={(e) => setValue(e.target.value)} />
                </Input.Wrapper>
              </Input.Root>
            </Field>
            <div className="flex flex-wrap gap-2">
              <Button.Root type="submit" size="small" variant="error" disabled={busy || (hasPassword ? !value : !confirmsDeletion(value, email))}>Delete for good</Button.Root>
              <Button.Root size="small" variant="neutral" mode="stroke" disabled={busy} onClick={() => { setOpen(false); setValue(""); setError(""); }}>Cancel</Button.Root>
            </div>
          </form>
        )}
      </FramePanel>
    </Frame>
  );
}
