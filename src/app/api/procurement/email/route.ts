import { NextResponse } from "next/server";
import { runWithTenant } from "@/lib/tenant";
import { captureProcurementEmail } from "@/lib/procurement/emailCapture";
import { resolveForwardingOrganization } from "@/lib/integrations/forwarding";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type ApprovedCopy = {
  messageId: string;
  direction?: "OUTBOUND" | "INBOUND";
  from: string;
  fromName?: string;
  to: string;
  subject?: string;
  text: string;
  threadId?: string;
  internetMessageId?: string;
  inReplyTo?: string;
  references?: string;
  receivedAt?: string;
  organizationSlug?: string;
  buyerEmail?: string;
  enquiryId?: string;
  supplierId?: string;
};

/**
 * Approved-copy intake for buyer or supplier deal correspondence.
 *
 * This is the same capture path used by a mailbox connector. It requires the
 * shared forwarding secret and an explicit workspace. A copy that cannot be
 * linked to one purchase and one supplier is retained for review, not guessed.
 */
export async function POST(request: Request) {
  const provided = request.headers.get("x-procurement-email-secret") ?? request.headers.get("x-inbound-secret") ?? "";

  let payload: ApprovedCopy;
  try {
    payload = (await request.json()) as ApprovedCopy;
  } catch {
    return NextResponse.json({ error: "Invalid JSON." }, { status: 400 });
  }
  if (!payload || typeof payload.messageId !== "string" || !payload.messageId.trim() || typeof payload.from !== "string" || !payload.from.trim() || typeof payload.to !== "string" || !payload.to.trim() || typeof payload.text !== "string" ||
      (payload.direction !== undefined && payload.direction !== "INBOUND" && payload.direction !== "OUTBOUND") || (payload.receivedAt !== undefined && (typeof payload.receivedAt !== "string" || !Number.isFinite(Date.parse(payload.receivedAt))))) {
    return NextResponse.json({ error: "messageId, from, to and text are required." }, { status: 422 });
  }

  const requestedSlug = (request.headers.get("x-organization-slug") ?? payload.organizationSlug ?? "").trim().toLowerCase() || null;
  const resolved = await resolveForwardingOrganization(provided, requestedSlug);
  if (!resolved.ok) {
    return NextResponse.json({ error: resolved.error }, { status: resolved.status });
  }
  const organization = { id: resolved.organizationId, status: "ACTIVE" };

  const result = await runWithTenant({ organizationId: organization.id, source: "webhook" }, () =>
    captureProcurementEmail({
      provider: "APPROVED_COPY",
      externalMessageId: payload.messageId,
      direction: payload.direction ?? "OUTBOUND",
      from: payload.from,
      fromName: payload.fromName ?? null,
      to: payload.to,
      subject: payload.subject ?? null,
      body: payload.text,
      providerThreadId: payload.threadId ?? null,
      internetMessageId: payload.internetMessageId ?? null,
      inReplyTo: payload.inReplyTo ?? null,
      references: payload.references ?? null,
      receivedAt: payload.receivedAt ? new Date(payload.receivedAt) : undefined,
      buyerEmail: payload.buyerEmail ?? null,
      enquiryId: payload.enquiryId ?? null,
      supplierId: payload.supplierId ?? null,
    }),
  );

  return NextResponse.json(result, {status:result.ok?200:409});
}
