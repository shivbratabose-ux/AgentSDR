import { NextRequest, NextResponse } from "next/server";
import { listMailboxes, connectMailbox } from "@/lib/outreach/mailboxes";
import { isMailProvider } from "@/lib/outreach/mailProvider";
import { withOrgContext, authContextErrorResponse } from "@/lib/auth/context";

// GET /api/outreach/mailboxes — list connected mailboxes.
export async function GET(request: NextRequest) {
  try {
    return await withOrgContext(request, async () => {
      const rows = await listMailboxes();
      return NextResponse.json({ mailboxes: rows });
    });
  } catch (error) {
    const response = authContextErrorResponse(error);
    if (response) return response;
    throw error;
  }
}

// POST /api/outreach/mailboxes — connect a mailbox: { emailAddress, provider?, displayName?, signatureHtml? }
// No password/OAuth — just names the address; we test whether the connected
// provider ("google" or "microsoft") lets us use it.
export async function POST(req: NextRequest) {
  try {
    return await withOrgContext(req, async () => {
      let body: { emailAddress?: string; provider?: unknown; displayName?: string; signatureHtml?: string };
      try {
        body = await req.json();
      } catch {
        return NextResponse.json({ error: "invalid JSON body" }, { status: 400 });
      }

      if (!body.emailAddress) {
        return NextResponse.json({ error: "emailAddress is required" }, { status: 400 });
      }

      if (body.provider !== undefined && !isMailProvider(body.provider)) {
        return NextResponse.json({ error: "provider must be google or microsoft" }, { status: 400 });
      }

      const result = await connectMailbox({
        emailAddress: body.emailAddress,
        provider: body.provider,
        displayName: body.displayName,
        signatureHtml: body.signatureHtml,
      });
      if (!result.ok) {
        return NextResponse.json({ ok: false, error: result.error }, { status: 422 });
      }
      return NextResponse.json(result, { status: 201 });
    });
  } catch (error) {
    const response = authContextErrorResponse(error);
    if (response) return response;
    throw error;
  }
}
