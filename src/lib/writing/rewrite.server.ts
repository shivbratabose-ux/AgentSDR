import "server-only";

import { and, desc, eq, inArray } from "drizzle-orm";
import { completeStructuredWithOpenRouter, type StructuredCompletionInput } from "@/lib/ai/server/structuredCompletion";
import { formatAiInstructions } from "@/lib/crm/ai/instructions";
import { getCrmAiInstructions } from "@/lib/crm/aiSettings";
import { CrmConfigurationValidationError } from "@/lib/crm/categories";
import { CrmRequestError } from "@/lib/crm/http";
import { CrmNotFoundError } from "@/lib/crm/repository";
import { crmConversationMessages, crmDraftKnowledgeCitations, crmDrafts, crmRecords } from "@/lib/crm/schema";
import { db } from "@/lib/db";
import { getPrompt } from "@/lib/observability/langfuse";
import { fillPrompt } from "@/lib/prompts/template";
import { codeTemplates, type PromptTemplates } from "@/lib/prompts/templates";
import { resolveTemplates } from "@/lib/prompts/templates.server";
import { inOrg } from "@/lib/tenancy/scope";
import { hasHiddenMark, learnedVariables, type LearnedMessage } from "./learning";
import { loadLearnedMessages } from "./learning.server";
import { loadWritingProfile } from "./profile.server";
import { parseWritingMode, WRITING_CHANNELS, writingStyleVariables, type WritingChannel, type WritingMode, type WritingProfile } from "./style";
import { MAX_REWRITE_BRIEF, MAX_REWRITE_TEXT, REWRITE_OPTION_COUNT, REWRITE_TOOLS, rewriteProblem, type RewriteTool, type RewriteVersion } from "./tools";

/**
 * The rewrite tools (Shorten, Expand, Fix grammar, Rewrite, Write from notes).
 *
 * Nothing is saved: the text comes from the editor and the versions go back to
 * it, so a draft keeps its revision, its edits and any approval until the
 * person saves or sends the version they chose, which is an ordinary edit.
 * (Regenerating, src/lib/crm/drafts.ts, is the other thing: a new draft.)
 */
const TIMEOUT_MS = 45_000;
/** Room for the model's thinking, plus every version of a long message in full. */
const outputTokens = (input: RewriteInput) => Math.min(24_000, 6_000 + input.options * Math.ceil(input.text.length / 2));
const MAX_CONTEXT_TEXT = 6_000;

const REWRITE_PROMPTS = ["writing/rewrite-system", "writing/rewrite-user", "writing/style", "writing/learned"] as const;
type RewriteTemplates = PromptTemplates<(typeof REWRITE_PROMPTS)[number]>;

export type RewriteInput = {
  tool: RewriteTool;
  text: string;
  subject: string | null;
  brief: string | null;
  channel: WritingChannel;
  mode: WritingMode | null;
  options: number;
  recordId: string | null;
};

export type RewriteBackground = {
  profile: WritingProfile | null;
  /** Messages the person sent before, to learn from. */
  learned: LearnedMessage[];
  /** The organization's draft instructions. */
  instructions: string | null;
  theirLatestMessage: string | null;
  knowledge: string[];
};

export type RewriteCompletion = (input: StructuredCompletionInput) => Promise<{ text: string }>;

export function parseRewriteInput(raw: unknown): RewriteInput {
  const fail = (message: string): never => { throw new CrmConfigurationValidationError(message); };
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return fail("The request must be an object");
  const value = raw as Record<string, unknown>;
  const allowed = ["tool", "text", "subject", "brief", "channel", "mode", "options", "recordId"];
  const unknown = Object.keys(value).find((key) => !allowed.includes(key));
  if (unknown) return fail(`Unknown field: ${unknown}`);

  const tool = REWRITE_TOOLS.find((item) => item.key === value.tool)?.key ?? fail("Unknown writing tool");
  const channel = WRITING_CHANNELS.find((item) => item === value.channel) ?? fail("Unknown channel");
  const mode = parseWritingMode(value.mode);
  if (!mode.ok) return fail(mode.error);
  const text = typeof value.text === "string" ? value.text.trim() : "";
  if (!text) return fail("Write something first");
  if (text.length > MAX_REWRITE_TEXT) return fail(`The text can be at most ${MAX_REWRITE_TEXT} characters`);
  const optional = (field: "subject" | "brief" | "recordId", max: number): string | null => {
    const item = value[field];
    if (item === undefined || item === null) return null;
    if (typeof item !== "string") return fail(`${field} must be text`);
    if (item.length > max) return fail(`${field} can be at most ${max} characters`);
    return item.trim() || null;
  };
  const options = value.options ?? 1;
  if (options !== 1 && options !== REWRITE_OPTION_COUNT) return fail(`options must be 1 or ${REWRITE_OPTION_COUNT}`);
  const recordId = optional("recordId", 36);
  if (recordId && !/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(recordId)) return fail("recordId must be a UUID");
  return {
    tool, channel, mode: mode.value, text, options: options as number, recordId,
    subject: channel === "email" ? optional("subject", 998) : null,
    brief: optional("brief", MAX_REWRITE_BRIEF),
  };
}

const cut = (text: string) => (text.length > MAX_CONTEXT_TEXT ? `${text.slice(0, MAX_CONTEXT_TEXT)}…` : text);

/** What the writer may lean on, all read here from the caller's organization, never taken from the request. */
export async function loadRewriteBackground(input: Pick<RewriteInput, "recordId" | "tool" | "channel">, userId: string): Promise<RewriteBackground> {
  const background: RewriteBackground = { profile: null, learned: [], instructions: null, theirLatestMessage: null, knowledge: [] };
  let pipelineId: string | undefined;
  if (input.recordId) {
    const [record] = await db.select({ pipelineId: crmRecords.pipelineId, latestInboundMessageId: crmRecords.latestInboundMessageId })
      .from(crmRecords).where(and(inOrg(crmRecords), eq(crmRecords.id, input.recordId))).limit(1);
    if (!record) throw new CrmNotFoundError("CRM record", input.recordId);
    pipelineId = record.pipelineId;
    // Fixing grammar needs neither the thread nor the knowledge.
    if (input.tool !== "grammar") {
      if (record.latestInboundMessageId) {
        const [message] = await db.select({ bodyText: crmConversationMessages.bodyText }).from(crmConversationMessages)
          .where(eq(crmConversationMessages.id, record.latestInboundMessageId)).limit(1);
        background.theirLatestMessage = message?.bodyText?.trim() ? cut(message.bodyText.trim()) : null;
      }
      const [draft] = await db.select({ id: crmDrafts.id }).from(crmDrafts)
        .where(and(eq(crmDrafts.crmRecordId, input.recordId), inArray(crmDrafts.status, ["awaiting_review"])))
        .orderBy(desc(crmDrafts.createdAt)).limit(1);
      if (draft) {
        const citations = await db.select({ excerpt: crmDraftKnowledgeCitations.excerpt }).from(crmDraftKnowledgeCitations)
          .where(eq(crmDraftKnowledgeCitations.draftId, draft.id)).limit(5);
        background.knowledge = citations.map((citation) => cut(citation.excerpt));
      }
    }
  }
  if (input.tool === "grammar") return background;
  background.profile = await loadWritingProfile(userId);
  background.learned = await loadLearnedMessages(userId, input.channel);
  background.instructions = formatAiInstructions((await getCrmAiInstructions(pipelineId)).draftInstructions);
  return background;
}

export function buildRewritePrompt(input: RewriteInput, background: RewriteBackground, templates: RewriteTemplates = codeTemplates(REWRITE_PROMPTS)) {
  // Correcting mistakes must not restyle, so neither a mode nor the profile applies.
  const style = input.tool === "grammar" ? null : writingStyleVariables({ profile: background.profile, mode: input.mode }, input.channel);
  const learned = input.tool === "grammar" ? null : learnedVariables(background.learned);
  const withSubject = input.channel === "email" && (input.subject !== null || input.tool === "draft");
  const system = fillPrompt(templates["writing/rewrite-system"], {
    ...Object.fromEntries(REWRITE_TOOLS.map(({ key }) => [key, key === input.tool])),
    ...Object.fromEntries(WRITING_CHANNELS.map((channel) => [channel, channel === input.channel])),
    subject: withSubject,
    several: input.options > 1,
    count: input.options,
    instructions: background.instructions,
  });
  return {
    systemPrompt: [
      system,
      ...(style ? [fillPrompt(templates["writing/style"], style)] : []),
      ...(learned ? [fillPrompt(templates["writing/learned"], learned)] : []),
    ].join("\n\n"),
    userPrompt: fillPrompt(templates["writing/rewrite-user"], {
      context_json: JSON.stringify({
        text: input.text,
        ...(input.subject ? { subject: input.subject } : {}),
        ...(input.brief ? { brief: input.brief } : {}),
        ...(background.theirLatestMessage ? { theirLatestMessage: background.theirLatestMessage } : {}),
        ...(background.knowledge.length ? { knowledge: background.knowledge } : {}),
      }, null, 2),
    }),
    jsonSchema: {
      type: "object",
      additionalProperties: false,
      required: ["versions"],
      properties: {
        versions: {
          type: "array",
          minItems: input.options,
          maxItems: input.options,
          items: {
            type: "object",
            additionalProperties: false,
            required: ["label", "subject", "text"],
            properties: {
              label: { type: "string", minLength: 1, maxLength: 60 },
              subject: withSubject ? { type: "string", minLength: 1, maxLength: 200 } : { type: "null" },
              text: { type: "string", minLength: 1 },
            },
          },
        },
      },
    },
    withSubject,
  };
}

/** The model's answer as versions, or an error saying what is wrong with it (the attempt is then retried). */
export function readRewriteVersions(answer: string, input: RewriteInput, withSubject: boolean): RewriteVersion[] {
  const raw = (JSON.parse(answer) as { versions?: unknown } | null)?.versions;
  if (!Array.isArray(raw) || raw.length !== input.options) throw new Error(`expected ${input.options} version(s)`);
  const versions = raw.map((item: unknown): RewriteVersion => {
    const { label, subject, text } = (item ?? {}) as Record<string, unknown>;
    if (typeof text !== "string") throw new Error("a version has no text");
    // Links in the brief are the person's own, so a version may use them.
    const problem = rewriteProblem(input.tool, input.text, text, input.brief);
    if (problem) throw new Error(problem);
    if (hasHiddenMark(text) && !hasHiddenMark(input.text)) throw new Error("a version contains a placeholder for a removed detail");
    if (withSubject && (typeof subject !== "string" || !subject.trim() || subject.length > 998)) throw new Error("a version has no subject");
    return {
      label: (typeof label === "string" && label.trim().slice(0, 60)) || "New version",
      subject: withSubject ? (subject as string).replace(/\s+/g, " ").trim() : null,
      text: text.trim(),
    };
  });
  if (new Set(versions.map((version) => version.text)).size !== versions.length) throw new Error("two versions are the same");
  return versions;
}

export async function rewriteText(
  input: RewriteInput,
  userId: string,
  dependencies: { complete?: RewriteCompletion } = {},
): Promise<RewriteVersion[]> {
  const background = await loadRewriteBackground(input, userId);
  const { templates, prompts } = await resolveTemplates(REWRITE_PROMPTS);
  const { withSubject, ...prompt } = buildRewritePrompt(input, background, templates);
  const tool = await getPrompt("writing/rewrite-tool");
  try {
    const answer = await (dependencies.complete ?? completeStructuredWithOpenRouter)({
      ...prompt,
      timeoutMs: TIMEOUT_MS,
      maxOutputTokens: outputTokens(input),
      schemaName: "message_versions",
      schemaDescription: tool.text,
      accept: (text) => { readRewriteVersions(text, input, withSubject); },
      trace: {
        name: "writing-rewrite",
        prompts: [...prompts, tool],
        metadata: { tool: input.tool, mode: input.mode, channel: input.channel, options: input.options, crmRecordId: input.recordId, writingProfile: Boolean(background.profile), learnedMessages: background.learned.length },
      },
    });
    return readRewriteVersions(answer.text, input, withSubject);
  } catch (error) {
    throw rewriteFailure(error);
  }
}

/** The runtime's setup messages all name AI Settings (src/lib/ai/server/runtime.ts); they are what the person can act on. */
function rewriteFailure(error: unknown): CrmRequestError {
  const message = error instanceof Error ? error.message : String(error);
  if (message.includes("AI Settings")) {
    return new CrmRequestError("The AI writer is not set up yet. An owner or admin can connect OpenRouter in Settings → AI provider.", 409, "AI_NOT_CONNECTED");
  }
  console.error("Writing tool failed", message);
  return new CrmRequestError("The AI could not finish this. Your text is unchanged. Try again, or pick another tool or mode.", 502, "AI_FAILED");
}
