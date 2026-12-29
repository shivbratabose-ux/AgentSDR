"use client";

import { useState, type FormEvent } from "react";
import { AuthShell } from "@/components/auth/AuthShell";
import { ErrorCallout, Field, SubmitButton, quietLinkClass } from "@/components/auth/fields";
import { authClient } from "@/lib/auth/client";
import { codeFailure, readAppCode, readBackupCode } from "@/lib/auth/twoFactorRules";

/** The second step of signing in: a code from the person's phone, or one of their backup codes. */
export function CodeStep({ onDone, onStartOver }: { onDone: (data: unknown) => void; onStartOver: (message: string) => void }) {
  const [backup, setBackup] = useState(false);
  const [input, setInput] = useState("");
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(false);

  async function submit(e: FormEvent) {
    e.preventDefault();
    const code = backup ? readBackupCode(input) : readAppCode(input);
    if (!code) return setError(backup ? "A backup code has 10 letters and numbers, like abcde-FGHIJ." : "Enter the 6 digits your app shows.");
    setError("");
    setLoading(true);
    const { data, error: err } = backup
      ? await authClient.twoFactor.verifyBackupCode({ code })
      : await authClient.twoFactor.verifyTotp({ code });
    if (!err) return onDone(data);
    const failure = codeFailure(err);
    if (failure.startOver) return onStartOver(failure.message);
    setError(failure.message);
    setInput("");
    setLoading(false);
  }

  function switchKind() {
    setBackup((b) => !b);
    setInput("");
    setError("");
  }

  return (
    <AuthShell
      title={backup ? "Enter a backup code" : "Enter your code"}
      subtitle={backup ? "One of the codes you saved when you turned on two-factor sign-in." : "Open the authenticator app on your phone and type the code for AgentSDR."}
      footer={
        <button type="button" onClick={() => onStartOver("")} className={quietLinkClass}>
          Back to sign in
        </button>
      }
    >
      <form onSubmit={submit} className="flex flex-col gap-5">
        <Field
          key={backup ? "backup" : "app"}
          label={backup ? "Backup code" : "6-digit code"}
          type="text"
          inputMode={backup ? "text" : "numeric"}
          autoComplete={backup ? "off" : "one-time-code"}
          autoCapitalize="none"
          spellCheck={false}
          autoFocus
          required
          placeholder={backup ? "abcde-FGHIJ" : "123 456"}
          value={input}
          onChange={(e) => setInput(e.target.value)}
        />
        {error && <ErrorCallout>{error}</ErrorCallout>}
        <SubmitButton loading={loading} loadingLabel="Checking...">
          Continue
        </SubmitButton>
        <button type="button" onClick={switchKind} className={`text-sm ${quietLinkClass}`}>
          {backup ? "Use my authenticator app" : "Lost your phone? Use a backup code"}
        </button>
      </form>
    </AuthShell>
  );
}
