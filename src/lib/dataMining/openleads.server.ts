import "server-only";

import { CrmRequestError } from "@/lib/crm/http";
import { fromOpenLeadsLine, MINING_LIMITS, toOpenLeadsQuery, type MiningEvent, type MiningSearchRequest, type MiningStatus } from "./contract";

/**
 * The HTTP client for OpenLeads.
 *
 * Its address is platform infrastructure, so it is read from env and not a
 * per-organization integration: OpenLeads has no sign-in and one shared
 * workspace, and runs on a private address, which a URL typed by a member must
 * never be able to reach. Nothing that identifies an organization is sent to
 * it, and its saved workspace is never read back.
 */
function openLeadsUrl(): string | null {
  const raw = process.env.OPENLEADS_URL?.trim();
  return raw ? raw.replace(/\/+$/, "") : null;
}

/** Paid lookups spend one shared balance for every organization, so the operator opts in. */
const paidFillAllowed = () => process.env.OPENLEADS_PAID_FILL === "true";

export async function miningStatus(): Promise<MiningStatus> {
  const base = openLeadsUrl();
  const none = { paidFillAllowed: false, paidProviders: [] };
  if (!base) return { state: "not_configured", ...none };
  try {
    const response = await fetch(`${base}/api/state`, { signal: AbortSignal.timeout(5000), cache: "no-store" });
    const body = (await response.json()) as { version?: unknown; providers?: unknown };
    if (!response.ok || typeof body.version !== "string") return { state: "unreachable", ...none };
    const providers = Array.isArray(body.providers) ? (body.providers as Record<string, unknown>[]) : [];
    return {
      state: "ready",
      version: body.version,
      paidFillAllowed: paidFillAllowed(),
      paidProviders: providers.filter((p) => p.connected === true).map((p) => String(p.label ?? p.name)),
    };
  } catch {
    return { state: "unreachable", ...none };
  }
}

/** Organizations with a search running: one at a time each, since a search crawls for up to two minutes. */
const running = new Set<string>();

/** Starts a search and returns our own NDJSON stream of its events. Cancelling the stream stops the search. */
export async function searchLeads(organizationId: string, request: MiningSearchRequest, signal: AbortSignal): Promise<ReadableStream<Uint8Array>> {
  const base = openLeadsUrl();
  if (!base) throw new CrmRequestError("Data mining is not set up on this server", 409, "OPENLEADS_NOT_CONFIGURED");
  if (running.has(organizationId)) throw new CrmRequestError("A search is already running. Wait for it to finish or stop it first.", 409, "SEARCH_RUNNING");
  running.add(organizationId);

  const abort = new AbortController();
  const stop = () => abort.abort();
  signal.addEventListener("abort", stop, { once: true });
  // OpenLeads stops at its budget; this only catches one that hangs past it.
  const timer = setTimeout(stop, (MINING_LIMITS.budgetSeconds + 90) * 1000);
  const release = () => {
    clearTimeout(timer);
    signal.removeEventListener("abort", stop);
    running.delete(organizationId);
  };

  let upstream: ReadableStreamDefaultReader<Uint8Array>;
  try {
    const response = await fetch(`${base}/api/find`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(toOpenLeadsQuery(request, paidFillAllowed())),
      signal: abort.signal,
      cache: "no-store",
    });
    if (!response.ok || !response.body) throw new Error(`OpenLeads answered ${response.status}`);
    upstream = response.body.getReader();
  } catch (error) {
    release();
    console.error("[data-mining] OpenLeads did not start the search:", error);
    throw new CrmRequestError("OpenLeads is not answering. Check that it is running.", 502, "OPENLEADS_UNREACHABLE");
  }

  const encoder = new TextEncoder();
  const decoder = new TextDecoder();
  let buffer = "";
  let finished = false;

  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      const send = (event: MiningEvent) => {
        if (event.type === "done" || event.type === "error") finished = true;
        controller.enqueue(encoder.encode(`${JSON.stringify(event)}\n`));
      };
      try {
        // Reads until something was sent: a pull that enqueues nothing is not called again.
        for (let sent = false; !sent; ) {
          const { done, value } = await upstream.read();
          buffer += done ? decoder.decode() : decoder.decode(value, { stream: true });
          const lines = buffer.split("\n");
          buffer = done ? "" : lines.pop()!;
          for (const line of lines) {
            const event = line.trim() && fromOpenLeadsLine(line);
            if (event) {
              send(event);
              sent = true;
            }
          }
          if (done) {
            if (!finished) send({ type: "error", message: "The search stopped before it finished" });
            release();
            controller.close();
            return;
          }
        }
      } catch {
        release();
        if (!finished) send({ type: "error", message: "The connection to OpenLeads was lost" });
        controller.close();
      }
    },
    cancel() {
      stop();
      release();
    },
  });
}
