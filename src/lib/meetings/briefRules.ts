/**
 * What to know before a meeting, put together from what AgentSDR already
 * holds about the lead. Nothing is invented and nothing is stored: every fact
 * names where it comes from, and the agenda is made of the open points, not
 * written by a model. Pure and client-safe; ./brief.server.ts reads the facts.
 */
import { oneLine } from "@/lib/notifications/rules";

export type BriefFacts = {
  person: { name: string; title: string | null; linkedinUrl: string | null };
  company: { name: string | null; domain: string | null } | null;
  stage: string | null;
  owner: string | null;
  score: { tier: string; score: number; why: string[] } | null;
  conversation: { summary: string; openPoints: string[]; /** Open ones, with the date only when one was named. */ promises?: { who: "us" | "them"; what: string; due: string | null }[]; at: Date } | null;
  /** Newest first. */
  messages: { inbound: boolean; channel: string; subject: string | null; text: string; at: Date }[];
  lastMeeting: { recordingId: string; at: Date; summary: string; needs: string[]; objections: string[]; promises: string[]; pricing: string | null } | null;
  tasks: { title: string; dueAt: Date }[];
};

export type BriefSource = { label: string; href: string; at: string | null };
export type BriefSection = { title: string; lines: string[]; source: BriefSource };
export type MeetingBrief = { sections: BriefSection[]; agenda: string[]; /** Public pages to read; AgentSDR has not read them. */ links: { label: string; href: string }[] };

const AGENDA_MAX = 6;
const EXCERPT = 220;
const CHANNELS: Record<string, string> = { email: "Email", linkedin: "LinkedIn", whatsapp: "WhatsApp" };

const unique = (lines: readonly string[]) => {
  const seen = new Set<string>();
  return lines.filter((line) => { const key = line.toLowerCase(); return !seen.has(key) && Boolean(seen.add(key)); });
};

const withDate = (promise: { what: string; due: string | null }) => (promise.due ? `${promise.what} (by ${promise.due})` : promise.what);

/** What we owe them first, then what they asked, then what held them back. */
function agendaOf(facts: BriefFacts): string[] {
  const { conversation, lastMeeting } = facts;
  const lines = unique([
    ...(lastMeeting?.promises ?? []).map((line) => `Say where this stands: ${line}`),
    ...(conversation?.promises ?? []).filter((promise) => promise.who === "us").map((promise) => `Say where this stands: ${withDate(promise)}`),
    ...(conversation?.openPoints ?? []).map((line) => `Settle: ${line}`),
    ...(conversation?.promises ?? []).filter((promise) => promise.who === "them").map((promise) => `Ask about what they promised: ${withDate(promise)}`),
    ...(lastMeeting?.objections ?? []).map((line) => `Come back to: ${line}`),
    ...(lastMeeting?.needs ?? []).map((line) => `Check this is still what they need: ${line}`),
  ]).slice(0, AGENDA_MAX);
  if (!lastMeeting) lines.push("Ask what they need, who decides, and by when");
  return [...lines, "Agree the next step and its date"];
}

export function buildBrief(facts: BriefFacts, recordId: string): MeetingBrief {
  const { person, company, conversation, messages, lastMeeting, tasks, score } = facts;
  const record = (label: string, at: Date | null = null): BriefSource => ({ label, href: `/crm/records/${recordId}`, at: at?.toISOString() ?? null });
  const sections: BriefSection[] = [{
    title: "Who you are meeting",
    lines: [
      [person.name, person.title].filter(Boolean).join(", "),
      ...(company?.name || company?.domain ? [[company.name, company.domain].filter(Boolean).join(", ")] : []),
      ...(facts.stage ? [`Stage: ${facts.stage}`] : []),
      ...(facts.owner ? [`Owner: ${facts.owner}`] : []),
      ...(score ? [`Lead score ${score.tier} (${score.score})${score.why.length ? `: ${score.why.join(", ")}` : ""}`] : []),
    ],
    source: record("Lead"),
  }];
  if (conversation) {
    sections.push({
      title: "The conversation so far",
      lines: [
        conversation.summary, ...conversation.openPoints.map((point) => `Open: ${point}`),
        ...(conversation.promises ?? []).map((promise) => `${promise.who === "us" ? "We promised" : "They promised"}: ${withDate(promise)}`),
      ],
      source: record("AI summary of the emails", conversation.at),
    });
  }
  if (messages.length) {
    sections.push({
      title: "Latest messages",
      lines: messages.map((message) => `${message.inbound ? "They wrote" : "We wrote"} (${CHANNELS[message.channel] ?? message.channel}, ${message.at.toISOString().slice(0, 10)}): ${oneLine([message.subject, message.text].filter(Boolean).join(": "), EXCERPT)}`),
      source: record("Messages", messages[0]!.at),
    });
  }
  if (lastMeeting) {
    sections.push({
      title: "Last meeting",
      lines: [
        lastMeeting.summary,
        ...lastMeeting.needs.map((line) => `They need: ${line}`), ...lastMeeting.objections.map((line) => `Objection: ${line}`),
        ...lastMeeting.promises.map((line) => `We promised: ${line}`), ...(lastMeeting.pricing ? [`Price discussed: ${lastMeeting.pricing}`] : []),
      ],
      source: { label: "AI notes of the recording", href: `/crm/meetings?m=rec:${lastMeeting.recordingId}`, at: lastMeeting.at.toISOString() },
    });
  }
  if (tasks.length) sections.push({ title: "Open tasks", lines: tasks.map((task) => `${task.title} (due ${task.dueAt.toISOString().slice(0, 10)})`), source: record("Tasks") });
  return {
    sections, agenda: agendaOf(facts),
    links: [
      ...(company?.domain ? [{ label: "Their website", href: `https://${company.domain}` }] : []),
      ...(person.linkedinUrl ? [{ label: "LinkedIn profile", href: `https://www.linkedin.com/in/${encodeURIComponent(person.linkedinUrl)}` }] : []),
    ],
  };
}
