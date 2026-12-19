import { createHash, randomUUID } from "node:crypto";
import { db } from "../db";
import { env } from "../env";
import { signPayload, verifySignedPayload } from "../crypto";
import { parseJson, stringifyJson } from "../json";
import { writeAudit } from "../audit";
import { requireTenantId } from "../tenant";
import { sendOutboundOnce } from "../outbound/messages";
import { outboundRecipientDecision } from "./outbound-guard";
import { sendEmail } from "./send";
import type { MailboxRole, MailboxRow } from "./mailboxes";
import { MAILBOX_CHECK_BODY, MAILBOX_CHECK_SUBJECT, MAILBOX_CHECK_KIND, isMailboxCheckId, singleMailboxCheckAddress } from "./mailboxCheckContent";

type BoundMailbox = Pick<MailboxRow, "id" | "organizationId" | "role" | "provider" | "address" | "status" | "configJson">;
type CheckProvider = "gmail" | "microsoft365";
type PreviewData = { purpose: "mailbox-check"; organizationId: string; actorId: string; role: MailboxRole; binding: string; requestId: string };
const DAY_MS = 86_400_000;

function bindingFor(row: BoundMailbox) {
  const address = singleMailboxCheckAddress(row.address);
  const provider: CheckProvider | null = row.provider === "GMAIL" ? "gmail" : row.provider === "MICROSOFT365" ? "microsoft365" : null;
  const config = parseJson<{ accountEmail?: string; googleSubject?: string; graphUserId?: string; grantedScopes?: string[]; sendingEnabled?: boolean }>(row.configJson, {});
  const identity = provider === "gmail" ? config?.googleSubject : config?.graphUserId;
  const sendScope = provider === "gmail" ? "https://www.googleapis.com/auth/gmail.send" : "Mail.Send";
  if (!provider || !address || row.status !== "CONNECTED" || !["SALES", "PROCUREMENT"].includes(row.role) ||
      typeof identity !== "string" || !identity.trim() || singleMailboxCheckAddress(config?.accountEmail) !== address ||
      config?.sendingEnabled !== true || !Array.isArray(config.grantedScopes) || !config.grantedScopes.includes(sendScope)) return null;
  const binding = createHash("sha256").update(JSON.stringify([row.id, row.organizationId, row.role, provider, address, identity, sendScope])).digest("hex");
  return { address, provider, binding, role: row.role as MailboxRole };
}

export function createMailboxDeliveryCheckPreview(row: BoundMailbox, actorId: string) {
  const current = bindingFor(row);
  if (!current) return null;
  const token = signPayload({
    purpose: "mailbox-check", organizationId: row.organizationId, actorId, role: current.role,
    binding: current.binding, requestId: randomUUID(),
  }, 600);
  return { address: current.address, subject: MAILBOX_CHECK_SUBJECT, body: MAILBOX_CHECK_BODY, token };
}

const blocked = (detail: string) => ({ status: "BLOCKED" as const, detail });
export async function sendMailboxDeliveryCheck(input: { role: MailboxRole; previewToken: string; actor: { id: string; name: string } }) {
  const organizationId = await requireTenantId();
  const preview = input.previewToken.length <= 4096 ? verifySignedPayload<PreviewData>(input.previewToken) : null;
  if (!preview?.ok || preview.data.purpose !== "mailbox-check" || preview.data.organizationId !== organizationId ||
      preview.data.actorId !== input.actor.id || preview.data.role !== input.role || !isMailboxCheckId(preview.data.requestId) ||
      !["SALES", "PROCUREMENT"].includes(input.role)) return blocked("Review the current mailbox check before sending.");
  const data = preview.data;
  const operationKey = "mailbox-check:" + data.role + ":" + data.requestId;
  const reserved = await db.$transaction(async (tx) => {
    const lock = "argus-mailbox-check:" + organizationId + ":" + data.role;
    await tx.$queryRaw`
      SELECT pg_advisory_xact_lock(hashtext(${lock}))::text AS held
    `;
    const row = await tx.mailboxConnection.findFirst({ where: { organizationId, role: data.role } });
    const current = row ? bindingFor(row) : null;
    if (!current || current.binding !== data.binding) return blocked("The mailbox or its sending permission changed. Review it again.");
    if (env.DEMO_MODE === "true") return blocked("A live mailbox check is not available in demo mode.");
    if (env.E2E_OUTBOUND_MODE.trim().toLowerCase() === "deny" ||
        !outboundRecipientDecision(current.address, env.E2E_OUTBOUND_MODE, env.E2E_OUTBOUND_ALLOWLIST).allowed) {
      return blocked("Outbound delivery is restricted. No check was sent.");
    }
    const prior = await tx.outboundMessage.findFirst({
      where: {
        organizationId, kind: MAILBOX_CHECK_KIND, relatedType: "MailboxRole", relatedId: data.role,
        OR: [{ operationKey }, { status: { in: ["SENDING", "UNKNOWN"] } }, { createdAt: { gte: new Date(Date.now() - DAY_MS) } }],
      },
      select: { status: true },
    });
    if (prior) return blocked(["SENDING", "UNKNOWN"].includes(prior.status)
      ? "A previous mailbox check is in progress or unconfirmed. Check the inbox before another attempt."
      : "This role already has a mailbox check in the last 24 hours; no new email was sent.");
    const id = randomUUID();
    const outbound = {
      operationKey, kind: MAILBOX_CHECK_KIND, channel: "EMAIL", recipient: current.address,
      subject: MAILBOX_CHECK_SUBJECT, body: MAILBOX_CHECK_BODY, relatedType: "MailboxRole", relatedId: data.role,
      metadata: { role: data.role, provider: current.provider }, maxAttempts: 1,
    };
    await tx.outboundMessage.create({ data: {
      id, organizationId, operationKey, kind: outbound.kind, channel: outbound.channel, recipient: outbound.recipient,
      subject: outbound.subject, body: outbound.body, relatedType: outbound.relatedType, relatedId: outbound.relatedId,
      metadataJson: stringifyJson(outbound.metadata), maxAttempts: 1,
    } });
    return { status: "RESERVED" as const, id, current, outbound };
  });
  if (reserved.status === "BLOCKED") return reserved;
  const result = await sendOutboundOnce(reserved.outbound, async () => {
    const live = await db.mailboxConnection.findFirst({ where: { organizationId, role: data.role } });
    if (!live || bindingFor(live)?.binding !== data.binding) {
      return { outcome: "FAILED_SAFE", error: "The mailbox binding changed before the check; no email was sent." };
    }
    const sent = await sendEmail({
      to: reserved.current.address, subject: MAILBOX_CHECK_SUBJECT, text: MAILBOX_CHECK_BODY, mailboxRole: data.role,
      expectedSplitSender: reserved.current.address, mailboxCheckId: reserved.id,
      expectedMailboxCheckProvider: reserved.current.provider,
    });
    if (!sent.ok) return sent.uncertain
      ? { outcome: "UNKNOWN", error: "Mailbox check outcome was not confirmed. Do not resend." }
      : { outcome: "FAILED_SAFE", error: "The mailbox check was blocked or rejected before acceptance." };
    if (sent.simulated) return { outcome: "FAILED_SAFE", error: "The mailbox check was simulated; no live mail was sent." };
    return { outcome: "SENT", providerMessageId: sent.providerIds?.messageId, providerThreadId: sent.providerIds?.threadId };
  });
  await writeAudit({
    actorId: input.actor.id, actorLabel: input.actor.name, action: "integration.mailbox_delivery_check",
    entityType: "OutboundMessage", entityId: reserved.id,
    meta: { role: data.role, provider: reserved.current.provider, status: result.status },
  });
  const detail = result.status === "SENT"
    ? "The provider accepted one check addressed to this mailbox. Confirm delivery in its inbox."
    : result.status === "UNCERTAIN" || result.status === "IN_PROGRESS"
      ? "Delivery is unconfirmed. Check the inbox before attempting another send."
      : result.status === "ALREADY_SENT"
        ? "No additional check was sent. Verify the previous check in the inbox."
        : "This mailbox check did not send. Review the mailbox connection or sending access.";
  return { status: result.status, detail };
}

export async function isOwnMailboxDeliveryCheck(input: {
  mailbox: { role: MailboxRole; address: string }; provider: CheckProvider; from: string | null; to: string | null;
  subject: string; body: string; checkId: string | null; hasOtherContent: boolean;
}): Promise<boolean> {
  const address = singleMailboxCheckAddress(input.mailbox.address);
  if (!address || singleMailboxCheckAddress(input.from) !== address || singleMailboxCheckAddress(input.to) !== address ||
      input.hasOtherContent || input.subject !== MAILBOX_CHECK_SUBJECT ||
      input.body.replace(/\r\n/g, "\n").replace(/\n$/, "") !== MAILBOX_CHECK_BODY || !isMailboxCheckId(input.checkId)) return false;
  const row = await db.outboundMessage.findFirst({
    where: {
      id: input.checkId, organizationId: await requireTenantId(), kind: MAILBOX_CHECK_KIND,
      recipient: address, channel: "EMAIL", relatedType: "MailboxRole", relatedId: input.mailbox.role,
      subject: MAILBOX_CHECK_SUBJECT, body: MAILBOX_CHECK_BODY,
      attempts: 1, claimedAt: { not: null }, status: { in: ["SENDING", "SENT", "UNKNOWN"] },
    },
    select: { metadataJson: true },
  });
  return Boolean(row && parseJson<{ provider?: string }>(row.metadataJson, {})?.provider === input.provider);
}
