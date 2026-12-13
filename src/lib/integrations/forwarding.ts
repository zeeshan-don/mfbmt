import { rawDb } from "../db-base";
import { parseJson } from "../json";
import { tryDecryptSecret } from "../crypto";
import { env } from "../env";

export type ForwardingResolution =
  | { ok: true; organizationId: string; slug: string }
  | { ok: false; status: 401 | 403 | 422; error: string };

/**
 * Resolves the workspace from a verified forwarding credential.
 *
 * A credential is bound to exactly one organization. The optional requested
 * workspace must agree with it; a mismatch is rejected before any message is
 * saved or any work is started.
 */
function legacyForwardingOrganization(): string | null {
  // One documented setting binds the legacy shared secret to a single workspace.
  // See INBOUND_EMAIL_ORGANIZATION_SLUG in .env.example. No scanning or guessing.
  const value = process.env.INBOUND_EMAIL_ORGANIZATION_SLUG;
  return value && value.trim() ? value.trim() : null;
}

export async function resolveForwardingOrganization(
  provided: string,
  requestedSlug?: string | null,
): Promise<ForwardingResolution> {
  const secret = (provided ?? "").trim();
  if (!secret) {
    return { ok: false, status: 401, error: "Unauthorized." };
  }

  const normalizedRequested = (requestedSlug ?? "").trim().toLowerCase() || null;

  // Per-organization credentials stored through the normal integration store.
  const integrations = await rawDb.integration.findMany({
    where: { key: "EMAIL_FORWARDING" },
    select: { organizationId: true, status: true, secretsJson: true },
  });
  for (const integration of integrations) {
    const encrypted = parseJson<Record<string, string>>(integration.secretsJson ?? "{}", {});
    for (const value of Object.values(encrypted)) {
      if (!value) continue;
      const decrypted = tryDecryptSecret(value);
      if (!decrypted.ok) continue;
      if (decrypted.value !== secret) continue;

      // The credential is bound to this organization, but forwarding may be
      // turned off. Reject that case explicitly instead of pretending the
      // credential is unknown.
      if (integration.status !== "CONNECTED") {
        return { ok: false, status: 403, error: "Forwarding is disabled for this workspace." };
      }

      const organization = await rawDb.organization.findUnique({
        where: { id: integration.organizationId },
        select: { id: true, slug: true, status: true },
      });
      if (!organization || organization.status !== "ACTIVE") {
        return { ok: false, status: 403, error: "Forwarding is disabled for this workspace." };
      }
      if (normalizedRequested && normalizedRequested !== organization.slug) {
        return { ok: false, status: 422, error: "The forwarding credential does not belong to this workspace." };
      }
      return { ok: true, organizationId: organization.id, slug: organization.slug };
    }
  }

  // Backwards-compatible platform secrets. The legacy fallback is stable only
  // when it is bound to one explicitly configured organization. With no
  // configured organization the fallback is disabled, and a deactivated
  // workspace stops intake.
  const globalSecrets = [env.INBOUND_EMAIL_SECRET, process.env.PROCUREMENT_EMAIL_SECRET].filter(Boolean);
  if (globalSecrets.includes(secret)) {
    const configured = legacyForwardingOrganization();
    if (!configured) {
      return { ok: false, status: 403, error: "Forwarding is disabled for this workspace." };
    }
    const organization = await rawDb.organization.findFirst({
      where: {
        status: "ACTIVE",
        OR: [{ slug: configured }, { slug: configured.toLowerCase() }, { id: configured }],
      },
      orderBy: { createdAt: "asc" },
      select: { id: true, slug: true, status: true },
    });
    if (!organization || organization.status !== "ACTIVE") {
      return { ok: false, status: 403, error: "Forwarding is disabled for this workspace." };
    }
    if (normalizedRequested && normalizedRequested !== organization.slug) {
      return { ok: false, status: 422, error: "The forwarding credential does not belong to this workspace." };
    }
    return { ok: true, organizationId: organization.id, slug: organization.slug };
  }

  return { ok: false, status: 401, error: "Unauthorized." };
}
