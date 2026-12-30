"use client";

import { useState, type FormEvent, type ReactNode } from "react";
import * as Button from "@/components/alignui/button";
import * as Input from "@/components/alignui/input";
import { Frame, FrameHeader, FramePanel } from "@/components/analytics/kit/Frame";
import { useDialogs } from "@/components/DialogProvider";
import { Callout, Field } from "@/components/settings/SettingsKit";
import type { FoundPerson, PrivacyOverview } from "@/lib/privacy/requests.server";
import { ACTION_LABELS, confirmsDeletion, KEEP_EVERYTHING, RETENTION_LIMITS, type RetentionSettings } from "@/lib/privacy/rules";

/** One request to /api/settings/privacy; a refusal throws its message. */
async function call<T>(path: string, method = "GET", body?: unknown): Promise<T> {
  const response = await fetch(`/api/settings/privacy${path}`, {
    method,
    ...(body === undefined ? {} : { headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }),
  });
  const data = (await response.json().catch(() => ({}))) as T & { error?: string };
  if (!response.ok) throw new Error(data.error || "Something went wrong. Please try again.");
  return data;
}

const messageOf = (error: unknown) => (error instanceof Error ? error.message : "Something went wrong. Please try again.");
const plural = (n: number, one: string, many = `${one}s`) => `${n.toLocaleString()} ${n === 1 ? one : many}`;

type Note = { tone: "success" | "error"; text: string } | null;
const NoteLine = ({ note }: { note: Note }) => note && <Callout tone={note.tone}>{note.text}</Callout>;

export function PrivacySettings({ initial, organizationName, isOwner, hasPassword }: {
  initial: PrivacyOverview;
  organizationName: string;
  isOwner: boolean;
  hasPassword: boolean;
}) {
  const [overview, setOverview] = useState(initial);
  const reload = () => call<PrivacyOverview>("").then(setOverview, () => {});
  return (
    <div className="flex flex-col gap-6">
      <PersonRequests hasBackups={overview.hasBackups} onChange={reload} />
      <Retention initial={overview.settings} due={overview.due} onChange={reload} />
      <AllowAgain erasedPeople={overview.erasedPeople} onChange={reload} />
      <Panel title="Copy everything" description="Your organization's leads, deals, messages, meetings and settings, as spreadsheets in one ZIP file. Passwords, connected accounts and call sound files are left out.">
        <Download href="/api/settings/privacy/organization/export" onDone={reload}>Download everything</Download>
      </Panel>
      <Log entries={overview.log} />
      {isOwner && <DeleteOrganization name={organizationName} hasPassword={hasPassword} hasBackups={overview.hasBackups} />}
    </div>
  );
}

// --- one person -----------------------------------------------------------------------

function PersonRequests({ hasBackups, onChange }: { hasBackups: boolean; onChange: () => void }) {
  const dialogs = useDialogs();
  const [query, setQuery] = useState("");
  const [people, setPeople] = useState<FoundPerson[] | null>(null);
  const [erasing, setErasing] = useState("");
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<Note>(null);

  async function search(event: FormEvent) {
    event.preventDefault();
    setBusy(true);
    setNote(null);
    try {
      setPeople((await call<{ people: FoundPerson[] }>(`/people?q=${encodeURIComponent(query)}`)).people);
    } catch (error) {
      setNote({ tone: "error", text: messageOf(error) });
    } finally {
      setBusy(false);
    }
  }

  async function erase(person: FoundPerson) {
    const typed = await dialogs.prompt({
      title: `Erase ${person.name} for good?`,
      description: (
        <>
          Their details, messages, calls, meetings, deals and tasks are deleted, and they can&apos;t be imported or contacted again. This cannot be undone.
          {hasBackups && " Backups keep a copy for up to 14 days."} Type <strong className="break-all">{person.phrase}</strong> to confirm.
        </>
      ),
      label: "Type it here",
      confirmLabel: "Erase for good",
    });
    if (typed === null) return;
    if (!confirmsDeletion(typed, person.phrase)) return setNote({ tone: "error", text: "That didn't match, so nothing was erased." });
    setBusy(true);
    setErasing(person.id);
    setNote(null);
    try {
      await call(`/people/${person.id}`, "DELETE", { confirm: typed });
      setPeople((current) => current?.filter((item) => item.id !== person.id) ?? null);
      setNote({ tone: "success", text: `${person.name} was erased.` });
      onChange();
    } catch (error) {
      setNote({ tone: "error", text: messageOf(error) });
    } finally {
      setBusy(false);
      setErasing("");
    }
  }

  return (
    <Panel title="Someone asked about their data" description="Give them a copy of what you hold, or erase it.">
      <div className="flex flex-col gap-4">
        <form onSubmit={search} className="flex flex-wrap items-end gap-2">
          <Field label="Find the person" htmlFor="privacy-find" className="min-w-0 flex-1 basis-60">
            <TextInput id="privacy-find" placeholder="Name, email or LinkedIn link" value={query} onChange={setQuery} />
          </Field>
          <Button.Root type="submit" size="small" variant="neutral" mode="stroke" disabled={busy || query.trim().length < 2}>
            Find
          </Button.Root>
        </form>
        <NoteLine note={note} />
        {people?.length === 0 && !note && <p className="text-paragraph-sm text-text-sub-600">Nobody found.</p>}
        {Boolean(people?.length) && (
          <ul className="divide-y divide-stroke-soft-200">
            {people!.map((person) => (
              <li key={person.id} className="flex flex-wrap items-center justify-between gap-3 py-3 first:pt-0 last:pb-0">
                <div className="min-w-0">
                  <p className="text-label-sm text-text-strong-950">{person.name}</p>
                  <p className="break-words text-paragraph-xs text-text-sub-600">
                    {[person.email ?? person.linkedinUrl, person.title, person.company].filter(Boolean).join(" · ")}
                  </p>
                </div>
                <div className="flex gap-2">
                  <Download href={`/api/settings/privacy/people/${person.id}/export`} onDone={onChange}>Download copy</Download>
                  <Button.Root size="small" variant="error" mode="stroke" disabled={busy} onClick={() => void erase(person)}>
                    {erasing === person.id ? "Erasing…" : "Erase"}
                  </Button.Root>
                </div>
              </li>
            ))}
          </ul>
        )}
        <details className="text-paragraph-sm text-text-sub-600">
          <summary className="cursor-pointer text-label-sm text-text-strong-950">What erasing does not reach</summary>
          <ul className="mt-2 list-disc space-y-1 pl-5">
            <li>Mail in your real mailbox, LinkedIn and WhatsApp. Delete it there yourself.</li>
            <li>Their name written inside someone else&apos;s message or note. Their email and LinkedIn link are taken out; a name alone is not looked for.</li>
            {hasBackups && <li>Backups, which are kept for 14 days. Restoring one brings the person back, so erase them again.</li>}
          </ul>
        </details>
      </div>
    </Panel>
  );
}

// --- how long things are kept ---------------------------------------------------------

const PERIODS: { key: keyof RetentionSettings; label: string; description: string }[] = [
  { key: "quietLeadMonths", label: "Quiet leads", description: "People with no contact either way for this long are erased. Customers, and anyone with an open task, a planned follow-up or a running campaign, are kept." },
  { key: "recordingMonths", label: "Call recordings", description: "Sound, transcripts and AI notes. The call stays in the history." },
  { key: "technicalDays", label: "Technical records", description: "Raw copies of incoming deliveries and look-ups. You don't normally see these." },
];

function Retention({ initial, due, onChange }: { initial: RetentionSettings; due: PrivacyOverview["due"]; onChange: () => void }) {
  const dialogs = useDialogs();
  const [saved, setSaved] = useState(initial);
  const [value, setValue] = useState(() => Object.fromEntries(PERIODS.map(({ key }) => [key, initial[key]?.toString() ?? ""])) as Record<keyof RetentionSettings, string>);
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<Note>(null);
  const next = { ...KEEP_EVERYTHING, ...Object.fromEntries(PERIODS.map(({ key }) => [key, value[key].trim() === "" ? null : Number(value[key])])) } as RetentionSettings;
  const dirty = PERIODS.some(({ key }) => next[key] !== saved[key]);

  async function save(event: FormEvent) {
    event.preventDefault();
    setBusy(true);
    setNote(null);
    try {
      const preview = await call<{ due: PrivacyOverview["due"] }>("", "PUT", { ...next, preview: true });
      const shorter = PERIODS.some(({ key }) => next[key] !== null && (saved[key] === null || next[key]! < saved[key]!));
      if (shorter) {
        const confirmed = await dialogs.confirm({
          title: "Start deleting old data?",
          description: `Today this covers ${plural(preview.due.people, "person", "people")} and ${plural(preview.due.recordings, "recording")}. They are deleted by the daily clean-up, for good. At most 200 people go per day.`,
          confirmLabel: "Save and delete daily",
          variant: "error",
        });
        if (!confirmed) return;
      }
      await call("", "PUT", next);
      setSaved(next);
      setNote({ tone: "success", text: "Saved." });
      onChange();
    } catch (error) {
      setNote({ tone: "error", text: messageOf(error) });
    } finally {
      setBusy(false);
    }
  }

  return (
    <Panel title="Keep data for" description="Leave a box empty to keep that data until you delete it yourself.">
      <form onSubmit={save} className="flex flex-col gap-4">
        <div className="flex flex-col gap-5">
          {PERIODS.map(({ key, label, description }) => (
            <Field key={key} label={label} description={description} htmlFor={`keep-${key}`}>
              <div className="flex items-center gap-2">
                <div className="w-24">
                  <TextInput id={`keep-${key}`} type="number" min={RETENTION_LIMITS[key].min} max={RETENTION_LIMITS[key].max} placeholder="Always"
                    required={false} value={value[key]} onChange={(text) => setValue((current) => ({ ...current, [key]: text }))} />
                </div>
                <span className="text-paragraph-sm text-text-sub-600">{RETENTION_LIMITS[key].label}</span>
              </div>
            </Field>
          ))}
        </div>
        {(due.people > 0 || due.recordings > 0) && !dirty && (
          <p className="text-paragraph-sm text-text-sub-600">
            Next clean-up: {plural(due.people, "person", "people")} and {plural(due.recordings, "recording")}.
          </p>
        )}
        <NoteLine note={note} />
        <div>
          <Button.Root type="submit" size="small" variant="primary" disabled={busy || !dirty}>Save</Button.Root>
        </div>
      </form>
    </Panel>
  );
}

// --- erased people --------------------------------------------------------------------

function AllowAgain({ erasedPeople, onChange }: { erasedPeople: number; onChange: () => void }) {
  const [identity, setIdentity] = useState("");
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<Note>(null);

  async function allow(event: FormEvent) {
    event.preventDefault();
    setBusy(true);
    setNote(null);
    try {
      const { optedOut } = await call<{ optedOut: boolean }>("/allow", "POST", { identity });
      setNote({ tone: "success", text: optedOut ? "They can be added again. They had opted out of contact before, and that still stands." : "They can be added again." });
      setIdentity("");
      onChange();
    } catch (error) {
      setNote({ tone: "error", text: messageOf(error) });
    } finally {
      setBusy(false);
    }
  }

  if (!erasedPeople && !note) return null;
  return (
    <Panel title="Erased people" description={`${plural(erasedPeople, "person is", "people are")} kept out. AgentSDR stores a one-way code for each, not who they are.`}>
      <form onSubmit={allow} className="flex flex-col gap-4">
        <div className="flex flex-wrap items-end gap-2">
          <Field label="Let someone back in" htmlFor="privacy-allow" className="min-w-0 flex-1 basis-60">
            <TextInput id="privacy-allow" placeholder="Their email or LinkedIn link" value={identity} onChange={setIdentity} />
          </Field>
          <Button.Root type="submit" size="small" variant="neutral" mode="stroke" disabled={busy || !identity.trim()}>Allow again</Button.Root>
        </div>
        <NoteLine note={note} />
      </form>
    </Panel>
  );
}

// --- log ------------------------------------------------------------------------------

function describe({ action, counts }: PrivacyOverview["log"][number]): string {
  if (action !== "retention") return ACTION_LABELS[action];
  const parts = [
    counts.people ? plural(counts.people, "person", "people") : "",
    counts.recordings ? plural(counts.recordings, "recording") : "",
    counts.technical ? plural(counts.technical, "technical record") : "",
  ].filter(Boolean);
  return `${ACTION_LABELS.retention}: ${parts.join(", ") || "nothing"}`;
}

function Log({ entries }: { entries: PrivacyOverview["log"] }) {
  return (
    <Panel title="What was done" description="The last 20 actions. It never says who was erased.">
      {entries.length === 0 ? (
        <p className="text-paragraph-sm text-text-sub-600">Nothing yet.</p>
      ) : (
        <ul className="divide-y divide-stroke-soft-200">
          {entries.map((entry) => (
            <li key={entry.id} className="flex flex-wrap justify-between gap-x-4 gap-y-1 py-2.5 first:pt-0 last:pb-0">
              <span className="text-paragraph-sm text-text-strong-950">
                {describe(entry)}
                {entry.filesLeft > 0 && <span className="text-text-sub-600"> ({plural(entry.filesLeft, "sound file")} still to delete, retried daily)</span>}
              </span>
              <span className="text-paragraph-xs text-text-sub-600">
                {entry.userName ?? "Automatic"} · <time dateTime={entry.at} suppressHydrationWarning>{new Date(entry.at).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" })}</time>
              </span>
            </li>
          ))}
        </ul>
      )}
    </Panel>
  );
}

// --- the organization -----------------------------------------------------------------

function DeleteOrganization({ name, hasPassword, hasBackups }: { name: string; hasPassword: boolean; hasBackups: boolean }) {
  const [open, setOpen] = useState(false);
  const [typed, setTyped] = useState("");
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  async function remove(event: FormEvent) {
    event.preventDefault();
    setBusy(true);
    setError("");
    try {
      await call("/organization", "DELETE", { name: typed, password });
      window.location.assign("/onboarding");
    } catch (reason) {
      setError(messageOf(reason));
      setBusy(false);
    }
  }

  return (
    <Panel title="Delete the organization" description="Everything in it goes, for everyone, for good. Download a copy first if you may need it.">
      {!open ? (
        <Button.Root size="small" variant="error" mode="stroke" onClick={() => setOpen(true)}>Delete {name}</Button.Root>
      ) : (
        <form onSubmit={remove} className="flex max-w-sm flex-col gap-4">
          <Callout tone="error" title="This cannot be undone">
            All leads, deals, messages, meetings and settings of {name} are deleted. People keep their own sign-in.
            {hasBackups && " Backups keep a copy for up to 14 days."}
          </Callout>
          <Field label={`Type ${name}`} htmlFor="delete-org-name">
            <TextInput id="delete-org-name" autoComplete="off" value={typed} onChange={setTyped} />
          </Field>
          {hasPassword && (
            <Field label="Your AgentSDR password" htmlFor="delete-org-password">
              <TextInput id="delete-org-password" type="password" autoComplete="current-password" value={password} onChange={setPassword} />
            </Field>
          )}
          {error && <Callout tone="error">{error}</Callout>}
          <div className="flex flex-wrap gap-2">
            <Button.Root type="submit" size="small" variant="error" disabled={busy || !confirmsDeletion(typed, name) || (hasPassword && !password)}>
              {busy ? "Deleting…" : "Delete for good"}
            </Button.Root>
            <Button.Root size="small" variant="neutral" mode="stroke" disabled={busy} onClick={() => { setOpen(false); setTyped(""); setPassword(""); setError(""); }}>
              Cancel
            </Button.Root>
          </div>
        </form>
      )}
    </Panel>
  );
}

// --- pieces ---------------------------------------------------------------------------

/** A download that shows a refusal here instead of opening a page of JSON. */
function Download({ href, onDone, children }: { href: string; onDone: () => void; children: ReactNode }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  async function download() {
    setBusy(true);
    setError("");
    try {
      const response = await fetch(href);
      if (!response.ok) throw new Error(((await response.json().catch(() => ({}))) as { error?: string }).error || "The file could not be made. Please try again.");
      const url = URL.createObjectURL(await response.blob());
      const link = document.createElement("a");
      link.href = url;
      link.download = /filename="([^"]+)"/.exec(response.headers.get("Content-Disposition") ?? "")?.[1] ?? "agentsdr.zip";
      link.click();
      URL.revokeObjectURL(url);
      onDone();
    } catch (reason) {
      setError(messageOf(reason));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="flex flex-col gap-2">
      <div>
        <Button.Root size="small" variant="neutral" mode="stroke" disabled={busy} onClick={() => void download()}>
          {busy ? "Preparing…" : children}
        </Button.Root>
      </div>
      {error && <p className="text-paragraph-xs text-error-base">{error}</p>}
    </div>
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

function TextInput({ value, onChange, ...props }: { value: string; onChange: (value: string) => void } & Omit<React.ComponentProps<"input">, "value" | "onChange" | "size">) {
  return (
    <Input.Root size="small">
      <Input.Wrapper>
        <Input.Input required value={value} onChange={(event) => onChange(event.target.value)} {...props} />
      </Input.Wrapper>
    </Input.Root>
  );
}
