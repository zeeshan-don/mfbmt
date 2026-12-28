import "server-only";
import { createHash, randomUUID } from "node:crypto";
import type { Prisma } from "@prisma/client";
import { z } from "zod";
import { db } from "../db";
import { getMailboxConfig } from "../email/mailboxes";
import { readMailboxSetupState } from "../onboarding/readiness";
import { requireTenantId, runWithTenant } from "../tenant";
import { readVerifiedNativeBusinessConsent } from "./existingTenantIntakePolicy";

export const BUYER_CLARIFICATION_PERMISSION_KEY = "procurement.buyer-clarification-consent.v1";
const AUTHORIZE = "procurement.buyer_clarification_authorized";
const REVOKE = "procurement.buyer_clarification_revoked";
type Tx = Prisma.TransactionClient;
type Actor = { id: string; organizationId: string; role: string };
const digest = z.string().regex(/^[a-f0-9]{64}$/);
const id = z.string().min(1).max(180);
const scopeSchema = z.object({
  mailboxConnectionId: id,
  mailboxAddress: z.string().email(),
  provider: z.enum(["GMAIL", "MICROSOFT365"]),
  identityDigest: digest,
  policyDigest: digest,
  consentDigest: digest,
  channelDigest: digest,
}).strict();
const grantSchema = scopeSchema.extend({
  version: z.literal(1),
  enabled: z.literal(true),
  organizationId: id,
  generation: z.string().uuid(),
  approvedBy: id,
  issuedAt: z.string().datetime(),
  maxRequestsPerEnquiry: z.literal(1),
  replyDeadlineHours: z.literal(72),
}).strict();
export type BuyerClarificationPermission = z.infer<typeof grantSchema>;
function hash(value: unknown) {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}
function parse(value: string | null | undefined) {
  try { return grantSchema.safeParse(JSON.parse(value ?? "null")); }
  catch { return grantSchema.safeParse(null); }
}
function where(org: string) {
  return { organizationId_key: { organizationId: org, key: BUYER_CLARIFICATION_PERMISSION_KEY } };
}

/** Scope is derived entirely from current audited reading consent and the actual Sales account.
 * A procurement/supplier grant is never read as authority to contact buyers. */
async function currentScope(tx: Tx, org: string) {
  if (await requireTenantId() !== org) return null;
  const [consent, workspace, policy, sales] = await Promise.all([
    readVerifiedNativeBusinessConsent(tx, org),
    tx.organization.findUnique({ where: { id: org }, select: { status: true } }),
    tx.sourcingPolicy.findFirst({ where: { organizationId: org }, select: { commercialWorkflow: true, pausedAt: true } }),
    tx.mailboxConnection.findMany({ where: { organizationId: org, role: "SALES" } }),
  ]);
  if (!consent || workspace?.status !== "ACTIVE" || policy?.commercialWorkflow !== "OWNER_APPROVAL" || policy.pausedAt || sales.length !== 1) return null;
  const box = sales[0];
  if (box.provider !== "GMAIL" && box.provider !== "MICROSOFT365") return null;
  const [state, config] = await Promise.all([readMailboxSetupState(box), getMailboxConfig(box)]);
  const accountIdentity = box.provider === "GMAIL" ? config.googleSubject : config.graphUserId;
  const providerTenant = box.provider === "MICROSOFT365" ? config.tenantId : "";
  if (!state.connected || !state.sendingEnabled || typeof accountIdentity !== "string" || !accountIdentity.trim() ||
    (box.provider === "MICROSOFT365" && (typeof providerTenant !== "string" || !providerTenant.trim())) ||
    state.address !== consent.sales || state.address === consent.procurement) return null;
  const scope = scopeSchema.safeParse({
    mailboxConnectionId: box.id, mailboxAddress: state.address, provider: box.provider,
    identityDigest: hash([box.provider, accountIdentity.trim(), providerTenant, state.address]),
    policyDigest: consent.policyDigest, consentDigest: consent.consentDigest, channelDigest: consent.channelDigest,
  });
  return scope.success ? scope.data : null;
}
async function grantMatches(tx: Tx, org: string, value: string, scope: z.infer<typeof scopeSchema>) {
  const existing = parse(value);
  if (!existing.success || existing.data.organizationId !== org || Date.parse(existing.data.issuedAt) > Date.now()) return null;
  const grant = existing.data;
  if (Object.entries(scope).some(([key, actual]) => grant[key as keyof typeof scope] !== actual)) return null;
  const [owner, audit] = await Promise.all([
    tx.user.findFirst({ where: { organizationId: org, id: grant.approvedBy, role: "OWNER", isActive: true }, select: { id: true } }),
    tx.auditLog.findFirst({ where: { organizationId: org, actorId: grant.approvedBy, action: AUTHORIZE, entityType: "AppSetting", entityId: BUYER_CLARIFICATION_PERMISSION_KEY, metaJson: value }, select: { id: true } }),
  ]);
  if (!owner || !audit) return null;
  // Never revive an older authorization after revoke, even if its AppSetting value was restored.
  const latest = await tx.auditLog.findFirst({
    where: { organizationId: org, entityType: "AppSetting", entityId: BUYER_CLARIFICATION_PERMISSION_KEY, action: { in: [AUTHORIZE, REVOKE] } },
    orderBy: [{ createdAt: "desc" }, { id: "desc" }], select: { action: true, metaJson: true },
  });
  return latest?.action === AUTHORIZE && latest.metaJson === value ? grant : null;
}

/** Permission is default-denied, separately audited, invalidated by pause, owner revocation,
 * account replacement and current policy/reading-scope changes. A caller must still atomically
 * claim its stable per-enquiry operation, independently recheck the current buyer/source, and
 * send exactly one nonbinding clarification request (not a quote, reminder or commitment). */
export async function readBuyerClarificationPermission(tx: Tx, org: string): Promise<BuyerClarificationPermission | null> {
  try {
    if (await requireTenantId() !== org) return null;
    const stored = await tx.appSetting.findUnique({ where: where(org), select: { value: true } });
    if (!stored) return null;
    const scope = await currentScope(tx, org);
    return scope ? grantMatches(tx, org, stored.value, scope) : null;
  } catch { return null; }
}

export async function buyerClarificationPreview(actor: Actor) {
  if (actor.role !== "OWNER" || !actor.id || !actor.organizationId) return null;
  const org = actor.organizationId;
  return runWithTenant({ organizationId: org, userId: actor.id, source: "session" }, async () => {
    if (!await db.user.findFirst({ where: { id: actor.id, organizationId: org, role: "OWNER", isActive: true }, select: { id: true } })) return null;
    const stored = await db.appSetting.findUnique({ where: where(org), select: { value: true } });
    const scope = await currentScope(db, org);
    const active = scope && stored ? await grantMatches(db, org, stored.value, scope) : null;
    return { active: !!active, canAuthorize: !!scope, canRevoke: parse(stored?.value).success,
      sender: scope?.mailboxAddress ?? null, stamp: scope ? hash([org, actor.id, scope, stored?.value ?? null]) : null };
  }).catch(() => null);
}
export async function setBuyerClarificationPermission(actor: Actor, form: FormData) {
  const mode = form.get("mode");
  if (actor.role !== "OWNER" || !actor.id || !actor.organizationId ||
    form.has("organizationId") || (mode !== "enable" && mode !== "revoke") ||
    (mode === "enable" && (form.get("confirm") !== "yes" || !digest.safeParse(form.get("scope")).success))) {
    return { ok: false as const, reason: "DENIED" };
  }
  const org = actor.organizationId;
  return runWithTenant({ organizationId: org, userId: actor.id, source: "session" }, () => db.$transaction(async tx => {
    await tx.$queryRaw`SELECT "id" FROM "Organization" WHERE "id"=${org} FOR UPDATE`;
    await tx.$queryRaw`SELECT "id" FROM "User" WHERE "id"=${actor.id} AND "organizationId"=${org} FOR UPDATE`;
    await tx.$queryRaw`SELECT "id" FROM "MailboxConnection" WHERE "organizationId"=${org} ORDER BY "id" FOR UPDATE`;
    await tx.$queryRaw`SELECT "organizationId" FROM "SourcingPolicy" WHERE "organizationId"=${org} FOR UPDATE`;
    await tx.$queryRaw`SELECT "key" FROM "AppSetting" WHERE "organizationId"=${org} AND "key" IN ('procurement.agent.v1','procurement.reading-consent.v1','commercial.limits',${BUYER_CLARIFICATION_PERMISSION_KEY}) ORDER BY "key" FOR UPDATE`;
    if (!await tx.user.findFirst({ where: { organizationId: org, id: actor.id, role: "OWNER", isActive: true }, select: { id: true } })) return { ok: false as const, reason: "DENIED" };
    const stored = await tx.appSetting.findUnique({ where: where(org), select: { value: true } });
    const generation = randomUUID(), issuedAt = new Date().toISOString();
    let next: string, action: string;
    if (mode === "revoke") {
      next = JSON.stringify({ version: 1, organizationId: org, enabled: false, generation, approvedBy: actor.id, issuedAt, previousDigest: hash(stored?.value ?? null) });
      action = REVOKE;
    } else {
      const scope = await currentScope(tx, org);
      if (!scope || form.get("scope") !== hash([org, actor.id, scope, stored?.value ?? null])) return { ok: false as const, reason: "CHANGED" };
      next = JSON.stringify(grantSchema.parse({ ...scope, version: 1, enabled: true, organizationId: org, generation, approvedBy: actor.id, issuedAt, maxRequestsPerEnquiry: 1, replyDeadlineHours: 72 }));
      action = AUTHORIZE;
    }
    await tx.appSetting.upsert({ where: where(org), create: { organizationId: org, key: BUYER_CLARIFICATION_PERMISSION_KEY, value: next }, update: { value: next } });
    await tx.auditLog.create({ data: { organizationId: org, actorId: actor.id, actorLabel: "Owner", entityType: "AppSetting", entityId: BUYER_CLARIFICATION_PERMISSION_KEY, action, metaJson: next } });
    return { ok: true as const, enabled: mode === "enable" };
  }, { isolationLevel: "Serializable" })).catch(() => ({ ok: false as const, reason: "CHANGED" }));
}
