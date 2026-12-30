import { connectionForWebhook, fathomCredentialsOf, orgInternalDomains } from "@/lib/meetings/connections";
import { parseFathomMeeting, verifyStandardWebhook, type FathomMeeting } from "@/lib/meetings/fathomRules";
import { processRecording, upsertRecording } from "@/lib/meetings/recordings";
import { isErased } from "@/lib/privacy/erased.server";
import { runInOrganization } from "@/lib/tenancy/scope";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Deliveries handled in this process lately: a retry (same webhook-id) answers 200 at once. */
const handled = new Map<string, number>();
const HANDLED_TTL_MS = 60 * 60 * 1000;

function remember(id: string): void {
  const now = Date.now();
  handled.set(id, now);
  if (handled.size > 2000) {
    for (const [key, at] of handled) if (now - at > HANDLED_TTL_MS || handled.size > 1500) handled.delete(key);
  }
}

/**
 * POST /api/webhooks/fathom?c=<connection id> — Fathom posts each new
 * recording (the Meeting object) for the person who connected it
 * (docs/crm/meetings-integrations-plan.md, "Fathom"). Public in proxy.ts:
 * the connection named in the URL gives the organization, and its stored
 * `whsec_` secret verifies the Standard Webhooks signature. The recording is
 * upserted by its id and processed in that organization's scope; a retried
 * delivery changes nothing. 404 unknown connection, 401 bad signature.
 */
export async function POST(request: Request) {
  const connectionId = new URL(request.url).searchParams.get("c") ?? "";
  if (!UUID.test(connectionId)) return Response.json({ error: "Unknown connection" }, { status: 404 });
  const body = await request.text();

  const connection = await connectionForWebhook(connectionId);
  if (!connection || connection.provider !== "fathom") return Response.json({ error: "Unknown connection" }, { status: 404 });
  const credentials = connection.status === "revoked" ? null : fathomCredentialsOf(connection);
  if (!credentials?.webhookSecret) return Response.json({ error: "This connection takes no webhooks" }, { status: 404 });

  const webhookId = request.headers.get("webhook-id");
  const verification = verifyStandardWebhook({
    secret: credentials.webhookSecret,
    id: webhookId,
    timestamp: request.headers.get("webhook-timestamp"),
    signature: request.headers.get("webhook-signature"),
    body,
  });
  if (!verification.ok) return Response.json({ error: verification.reason }, { status: 401 });
  if (webhookId && handled.has(`${connectionId}:${webhookId}`)) return Response.json({ ok: true, duplicate: true });

  let meeting: FathomMeeting;
  try {
    meeting = JSON.parse(body) as FathomMeeting;
  } catch {
    return Response.json({ error: "Body is not JSON" }, { status: 400 });
  }

  try {
    const result = await runInOrganization(connection.organizationId, async () => {
      const parsed = parseFathomMeeting(meeting, { internalDomains: await orgInternalDomains() });
      if (!parsed || (await isErased({ emails: parsed.externalEmails }))) return { ignored: true as const };
      const recordingId = await upsertRecording(connection, parsed);
      return { ignored: false as const, recordingId, outcome: await processRecording(recordingId) };
    });
    if (webhookId) remember(`${connectionId}:${webhookId}`);
    return Response.json({ ok: true, ...result });
  } catch (error) {
    console.error(`[webhooks/fathom] connection ${connectionId}: delivery failed:`, error);
    return Response.json({ error: "Could not process the recording" }, { status: 500 });
  }
}
