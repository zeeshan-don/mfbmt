import { NextResponse } from "next/server";
import { rawDb } from "@/lib/db-base";
import { timingSafeEqual } from "@/lib/crypto";
import { ingestInboundMessage } from "@/lib/workflow/enquiry";
import { runWithTenant } from "@/lib/tenant";
import { resolveForwardingOrganization } from "@/lib/integrations/forwarding";
import { broadcastOrgRefresh } from "@/lib/realtime";
import {trialRoute,ignoreTrialForward} from "@/lib/email/controlledMailTrial";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type ForwardedEmail = {
  messageId: string;
  from: string;
  fromName?: string;
  subject?: string;
  text: string;
  receivedAt?: string;
  threadId?: string;
  organizationSlug?: string;
  attachments?: Array<{ filename: string; contentBase64: string }>;
};

/**
 * Inbound-email forwarding endpoint for providers that post JSON.
 *
 * Authentication is a shared platform secret. Because more than one company can
 * forward mail, the target workspace must be named explicitly with the
 * `x-organization-slug` header (or `organizationSlug` in the payload). The
 * message is then ingested entirely inside that organization's context; a
 * missing or unknown workspace is rejected rather than guessed.
 */
export async function POST(request: Request) {
  const provided = request.headers.get("x-inbound-secret") ?? "";

  let payload: ForwardedEmail;
  try {
    payload = (await request.json()) as ForwardedEmail;
  } catch {
    return NextResponse.json({ error: "Invalid JSON." }, { status: 400 });
  }

  if (!payload?.messageId || !payload.from || typeof payload.text !== "string") {
    return NextResponse.json({ error: "messageId, from and text are required." }, { status: 422 });
  }

  const requestedSlug = (request.headers.get("x-organization-slug") ?? payload.organizationSlug ?? "").trim().toLowerCase() || null;
  const resolved = await resolveForwardingOrganization(provided, requestedSlug);
  if (!resolved.ok) {
    return NextResponse.json({ error: resolved.error }, { status: resolved.status });
  }
  const organization = { id: resolved.organizationId, status: "ACTIVE" };

  // Forwarding is a separate authenticated ingress, not a native sync trigger.
  // Never send a forwarded payload into a receipt-only stage or a reserved trial into production.
  try {
    const route=trialRoute(organization.id);
    if(route&&ignoreTrialForward(route,payload.from,payload.subject,payload.messageId)){
      return NextResponse.json({ok:true,duplicate:false,ignored:true,warnings:[]});
    }
  } catch {return NextResponse.json({error:"Mail routing configuration unavailable."},{status:503});}

  const attachments: Array<{ filename: string; buffer: Buffer }> = [];
  for (const attachment of (payload.attachments ?? []).slice(0, 10)) {
    try {
      attachments.push({
        filename: attachment.filename,
        buffer: Buffer.from(attachment.contentBase64, "base64"),
      });
    } catch {
      // Malformed attachment is skipped; the message itself is still processed.
    }
  }

  const result = await runWithTenant({ organizationId: organization.id, source: "webhook" }, () =>
    ingestInboundMessage({
      channel: "EMAIL",
      externalMessageId: payload.messageId,
      from: payload.from,
      fromName: payload.fromName ?? null,
      subject: payload.subject ?? null,
      body: payload.text,
      receivedAt: payload.receivedAt ? new Date(payload.receivedAt) : new Date(),
      conversationExternalId: payload.threadId ?? null,
      attachments,
    }),
  );

  if (!result.duplicate && !result.ignored) {
    await broadcastOrgRefresh(organization.id, "email");
  }

  return NextResponse.json({ ok: true, duplicate: result.duplicate, ignored: result.ignored, warnings: result.warnings });
}
