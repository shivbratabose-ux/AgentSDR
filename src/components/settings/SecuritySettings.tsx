"use client";

import { useState, type FormEvent, type ReactNode } from "react";
import QRCode from "qrcode";
import * as Button from "@/components/alignui/button";
import * as Input from "@/components/alignui/input";
import { Frame, FrameHeader, FramePanel } from "@/components/analytics/kit/Frame";
import { Callout, Field } from "@/components/settings/SettingsKit";
import { authClient } from "@/lib/auth/client";
import { codeFailure, readAppCode, setupKey, type TwoFactorStatus } from "@/lib/auth/twoFactorRules";

type Setup = { qr: string; key: string; backupCodes: string[] };

type Step =
  | { name: "idle" }
  /** Asking for the password before `next`. */
  | { name: "password"; next: "set-up" | "new-codes" | "turn-off" }
  | { name: "scan"; setup: Setup }
  | { name: "codes"; codes: string[]; turnedOn: boolean };

const PASSWORD_STEP = {
  "set-up": { title: "Turn on two-factor sign-in", button: "Continue", danger: false },
  "new-codes": { title: "Get new backup codes", button: "Get new codes", danger: false },
  "turn-off": { title: "Turn off two-factor sign-in", button: "Turn off", danger: true },
} as const;

type AuthError = { code?: string; status?: number; message?: string };
const wrongPassword = (error: AuthError) => (error.code === "INVALID_PASSWORD" ? "That isn't your password." : codeFailure(error).message);

/** Two-factor sign-in for the signed-in person: turn on, new backup codes, turn off. */
export function SecuritySettings({ initial }: { initial: TwoFactorStatus }) {
  const [enabled, setEnabled] = useState(initial.enabled);
  const [step, setStep] = useState<Step>({ name: "idle" });
  const [value, setValue] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  function go(next: Step) {
    setStep(next);
    setValue("");
    setError("");
  }

  /** Runs one step with the button held; a thrown error or a returned message is shown. */
  async function attempt(action: () => Promise<string | null>) {
    setBusy(true);
    setError("");
    try {
      const message = await action();
      if (message) setError(message);
    } catch {
      setError("Could not reach AgentSDR. Try again.");
    } finally {
      setBusy(false);
    }
  }

  function submitPassword(e: FormEvent) {
    e.preventDefault();
    if (step.name !== "password") return;
    const { next } = step;
    void attempt(async () => {
      if (next === "set-up") {
        const { data, error: err } = await authClient.twoFactor.enable({ password: value });
        if (err) return wrongPassword(err);
        if (data.method !== "totp") return "Something went wrong. Please try again.";
        // Drawn here in the browser: the address holds the secret and goes nowhere else.
        const qr = await QRCode.toDataURL(data.totpURI, { margin: 1, width: 400 });
        go({ name: "scan", setup: { qr, key: setupKey(data.totpURI), backupCodes: data.backupCodes } });
      } else if (next === "new-codes") {
        const { data, error: err } = await authClient.twoFactor.generateBackupCodes({ password: value });
        if (err) return wrongPassword(err);
        go({ name: "codes", codes: data.backupCodes, turnedOn: false });
      } else {
        const { error: err } = await authClient.twoFactor.disable({ password: value });
        if (err) return wrongPassword(err);
        setEnabled(false);
        go({ name: "idle" });
      }
      return null;
    });
  }

  function submitCode(e: FormEvent) {
    e.preventDefault();
    if (step.name !== "scan") return;
    const code = readAppCode(value);
    if (!code) return setError("Enter the 6 digits your app shows.");
    const { backupCodes } = step.setup;
    void attempt(async () => {
      const { error: err } = await authClient.twoFactor.verifyTotp({ code });
      if (err) return codeFailure(err).message;
      setEnabled(true);
      go({ name: "codes", codes: backupCodes, turnedOn: true });
      return null;
    });
  }

  if (step.name === "password") {
    const copy = PASSWORD_STEP[step.next];
    return (
      <Panel title={copy.title} description={step.next === "new-codes" ? "Your old backup codes stop working." : "Confirm it is you first."}>
        <form onSubmit={submitPassword} className="flex max-w-sm flex-col gap-4">
          <Field label="Your AgentSDR password" htmlFor="security-password" error={error}>
            <TextInput id="security-password" type="password" autoComplete="current-password" value={value} onChange={setValue} />
          </Field>
          <Actions>
            <Button.Root type="submit" size="small" variant={copy.danger ? "error" : "primary"} disabled={busy || !value}>
              {copy.button}
            </Button.Root>
            <Button.Root size="small" variant="neutral" mode="stroke" disabled={busy} onClick={() => go({ name: "idle" })}>
              Cancel
            </Button.Root>
          </Actions>
        </form>
      </Panel>
    );
  }

  if (step.name === "scan") {
    return (
      <Panel title="Connect your phone" description="You need an authenticator app, such as Google Authenticator or Microsoft Authenticator.">
        <div className="flex flex-col gap-6 sm:flex-row">
          {/* A data address made above; next/image has nothing to optimize. */}
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img src={step.setup.qr} alt="QR code to scan with your authenticator app" className="size-48 shrink-0 rounded-xl ring-1 ring-stroke-soft-200" />
          <form onSubmit={submitCode} className="flex min-w-0 flex-1 flex-col gap-4">
            <ol className="list-decimal space-y-2 pl-4 text-paragraph-sm text-text-sub-600">
              <li>In the app, add an account and scan this picture.</li>
              <li>
                Can&apos;t scan? Type this key instead:
                <code className="mt-1 block break-words text-label-sm text-text-strong-950">{step.setup.key}</code>
              </li>
              <li>Type the 6-digit code the app now shows.</li>
            </ol>
            <Field label="6-digit code" htmlFor="security-code" error={error}>
              <TextInput id="security-code" inputMode="numeric" autoComplete="one-time-code" placeholder="123 456" value={value} onChange={setValue} />
            </Field>
            <Actions>
              <Button.Root type="submit" size="small" variant="primary" disabled={busy || !value}>
                Turn on
              </Button.Root>
              <Button.Root size="small" variant="neutral" mode="stroke" disabled={busy} onClick={() => go({ name: "idle" })}>
                Cancel
              </Button.Root>
            </Actions>
          </form>
        </div>
      </Panel>
    );
  }

  if (step.name === "codes") return <BackupCodes codes={step.codes} turnedOn={step.turnedOn} onDone={() => go({ name: "idle" })} />;

  return (
    <Panel title="Two-factor sign-in" description="After your password, you also type a code from your phone. Someone who learns your password still can't get in.">
      {enabled ? (
        <div className="space-y-4">
          <Callout tone="success" title="On">
            You are asked for a code each time you sign in with your password.
          </Callout>
          <Actions>
            <Button.Root size="small" variant="neutral" mode="stroke" onClick={() => go({ name: "password", next: "new-codes" })}>
              Get new backup codes
            </Button.Root>
            <Button.Root size="small" variant="error" mode="stroke" onClick={() => go({ name: "password", next: "turn-off" })}>
              Turn off
            </Button.Root>
          </Actions>
          <p className="text-paragraph-xs text-text-sub-600">
            Changing phones? Turn it off, then on again with the new phone. Signing in with Google doesn&apos;t ask for this code; Google&apos;s own 2-Step Verification covers that.
          </p>
        </div>
      ) : initial.hasPassword ? (
        <Button.Root size="small" variant="primary" onClick={() => go({ name: "password", next: "set-up" })}>
          Turn on
        </Button.Root>
      ) : (
        <Callout tone="info">
          You sign in with Google and have no AgentSDR password, so there is nothing to protect here. Turn on 2-Step Verification in your Google account instead.
        </Callout>
      )}
    </Panel>
  );
}

/** Shown once. They are the way in when the phone is lost. */
function BackupCodes({ codes, turnedOn, onDone }: { codes: string[]; turnedOn: boolean; onDone: () => void }) {
  const [copied, setCopied] = useState(false);
  const [copyFailed, setCopyFailed] = useState(false);
  const text = `AgentSDR backup codes. Each works once.\n\n${codes.join("\n")}\n`;

  async function copy() {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
      setCopyFailed(false);
    } catch {
      setCopyFailed(true);
    }
  }

  return (
    <Panel title="Save your backup codes" description="If you lose your phone, each code signs you in once. They are not shown again.">
      <div className="space-y-4">
        {turnedOn && <Callout tone="success">Two-factor sign-in is on.</Callout>}
        <ul className="grid max-w-sm grid-cols-2 gap-x-6 gap-y-2 rounded-xl bg-bg-weak-50 px-4 py-3 font-mono text-paragraph-sm text-text-strong-950 ring-1 ring-inset ring-stroke-soft-200">
          {codes.map((code) => (
            <li key={code}>{code}</li>
          ))}
        </ul>
        {copyFailed && <Callout tone="error">Could not copy. Select the codes and copy them yourself, or download them.</Callout>}
        <Actions>
          <Button.Root size="small" variant="neutral" mode="stroke" onClick={() => void copy()}>
            {copied ? "Copied" : "Copy"}
          </Button.Root>
          <Button.Root size="small" variant="neutral" mode="stroke" asChild>
            <a href={`data:text/plain;charset=utf-8,${encodeURIComponent(text)}`} download="agentsdr-backup-codes.txt">
              Download
            </a>
          </Button.Root>
          <Button.Root size="small" variant="primary" onClick={onDone}>
            I&apos;ve saved them
          </Button.Root>
        </Actions>
      </div>
    </Panel>
  );
}

function Panel({ title, description, children }: { title: string; description: string; children: ReactNode }) {
  return (
    <Frame>
      <FrameHeader title={title} description={description} />
      <FramePanel>{children}</FramePanel>
    </Frame>
  );
}

const Actions = ({ children }: { children: ReactNode }) => <div className="flex flex-wrap gap-2">{children}</div>;

function TextInput({ value, onChange, ...props }: { value: string; onChange: (value: string) => void } & Omit<React.ComponentProps<"input">, "value" | "onChange" | "size">) {
  return (
    <Input.Root size="small">
      <Input.Wrapper>
        <Input.Input autoFocus required value={value} onChange={(e) => onChange(e.target.value)} {...props} />
      </Input.Wrapper>
    </Input.Root>
  );
}
