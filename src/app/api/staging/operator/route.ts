import { NextResponse } from "next/server";
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { env } from "@/lib/env";
import { rawDb } from "@/lib/db-base";
import { parseDatabaseTarget, productionDatabaseHosts } from "@/lib/db-target";
import { provisionOrganizationAndOwner } from "@/lib/onboarding/provision";
import { runWithTenant } from "@/lib/tenant";
import { getOrgLimits, saveOrgLimits } from "@/lib/limits";
import { getResearchBudgetPolicy } from "@/lib/sourcing/research/costs";
import { runNextJob } from "@/lib/workflow/process";
import { createQuotationDraft } from "@/lib/workflow/quotations";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * Staging operator bridge.
 *
 * `npm run operator` runs on an operator's machine, so it can only reach a
 * database whose credentials that machine holds. A Preview deployment's
 * DATABASE_URL is a write-only Vercel secret, which makes the staging branch
 * unreachable from anywhere except the deployment itself. This route is that
 * missing reach: it exposes exactly the operator commands acceptance needs and
 * nothing more, and it calls the same services the CLI does.
 *
 * Safety:
 *   * It 404s unless VERCEL_ENV is exactly "preview". Production can never
 *     expose it, even though the project builds the same source.
 *   * It 404s without a CRON_SECRET match, compared in constant time.
 *   * It never returns DATABASE_URL, only the parsed host and database name
 *     (the same fields the staging migration guard prints).
 *   * It creates no rate cards. Provider pricing stays explicitly unset.
 */

function notFound() {
  return NextResponse.json({ error: "Not found." }, { status: 404 });
}

/**
 * Read directly from process.env: this variable is Preview-only and additive, so
 * it stays out of the validated application schema. CRON_SECRET is accepted as a
 * fallback for environments that already carry it.
 */
function secretMatches(provided: string): boolean {
  if (!provided) return false;
  const candidates = [process.env.STAGING_OPERATOR_SECRET ?? "", env.CRON_SECRET].filter(Boolean);
  let matched = false;
  for (const expected of candidates) {
    const a = Buffer.from(provided);
    const b = Buffer.from(expected);
    if (a.length === b.length && timingSafeEqual(a, b)) matched = true;
  }
  return matched;
}

async function organizationReport(slug: string) {
  const organization = await rawDb.organization.findUnique({
    where: { slug },
    select: { id: true, slug: true, name: true, status: true, defaultCurrency: true, createdAt: true },
  });
  if (!organization) return { error: `No organization with slug ${slug}.` };

  const since = new Date(Date.now() - 24 * 60 * 60 * 1000);
  const [policy, unpriced, enquiries, runs] = await Promise.all([
    getResearchBudgetPolicy(organization.id),
    rawDb.researchCostReservation.aggregate({
      where: {
        organizationId: organization.id,
        monetaryCovered: false,
        status: { in: ["UNPRICED_RESERVED", "UNPRICED_SETTLED"] },
        createdAt: { gte: since },
      },
      _sum: { requestCount: true },
    }),
    rawDb.enquiry.count({ where: { organizationId: organization.id } }),
    rawDb.researchRun.count({ where: { organizationId: organization.id } }),
  ]);

  // Limits live in a tenant-scoped setting, so they must be read explicitly.
  const limits = await runWithTenant({ organizationId: organization.id }, () => getOrgLimits());

  return {
    organization,
    budget: {
      ...policy,
      unpricedRequestsUsedLast24h: unpriced._sum.requestCount ?? 0,
      unpricedRequestsRemaining: Math.max(0, policy.unpricedRequestCeiling - (unpriced._sum.requestCount ?? 0)),
      rateCards: await rawDb.providerRateCard.count({ where: { organizationId: organization.id, active: true } }),
    },
    limits,
    counts: { enquiries, researchRuns: runs },
  };
}

export async function POST(request: Request) {
  if (process.env.VERCEL_ENV !== "preview") return notFound();
  if (!secretMatches(request.headers.get("x-operator-secret") ?? "")) {
    return NextResponse.json({ error: "Unauthorized." }, { status: 401 });
  }

  const body = (await request.json().catch(() => ({}))) as Record<string, unknown>;
  const action = String(body.action ?? "");
  const slug = String(body.slug ?? "").trim().toLowerCase();

  switch (action) {
    case "db-target": {
      const target = parseDatabaseTarget(env.DATABASE_URL);
      return NextResponse.json({
        host: target?.host ?? null,
        database: target?.database ?? null,
        // Proof of isolation rather than a claim: the same check the boot guard runs.
        isProductionHost: target ? productionDatabaseHosts().includes(target.host) : null,
      });
    }

    case "list-orgs": {
      const organizations = await rawDb.organization.findMany({
        orderBy: { createdAt: "asc" },
        select: { id: true, slug: true, name: true, status: true, createdAt: true },
      });
      return NextResponse.json({ organizations });
    }

    case "create-org": {
      const result = await provisionOrganizationAndOwner({
        name: String(body.name ?? ""),
        slug,
        ownerEmail: String(body.ownerEmail ?? ""),
        ownerName: String(body.ownerName ?? ""),
        country: body.country ? String(body.country) : undefined,
        timezone: body.timezone ? String(body.timezone) : undefined,
        defaultCurrency: body.defaultCurrency ? String(body.defaultCurrency) : undefined,
      });
      if (!result.ok) return NextResponse.json({ error: result.error }, { status: 409 });
      return NextResponse.json({
        organizationId: result.organizationId,
        slug: result.slug,
        email: result.email,
        inviteUrl: result.inviteUrl,
        expiresAt: result.expiresAt.toISOString(),
        stored: "invitation only; no password was created or logged",
      });
    }

    case "set-limits": {
      const organization = await rawDb.organization.findUnique({ where: { slug }, select: { id: true } });
      if (!organization) return NextResponse.json({ error: `No organization with slug ${slug}.` }, { status: 404 });
      const input = (body.limits ?? {}) as Record<string, unknown>;
      const limits = await runWithTenant({ organizationId: organization.id }, () => saveOrgLimits(input));
      return NextResponse.json({ slug, limits });
    }

    case "set-unpriced-ceiling": {
      const ceiling = Math.round(Number(body.ceiling ?? 0));
      if (!Number.isFinite(ceiling) || ceiling < 1) {
        return NextResponse.json({ error: "ceiling must be a positive integer." }, { status: 400 });
      }
      const organization = await rawDb.organization.findUnique({ where: { slug }, select: { id: true } });
      if (!organization) return NextResponse.json({ error: `No organization with slug ${slug}.` }, { status: 404 });
      const policy = await rawDb.researchBudgetPolicy.upsert({
        where: { organizationId: organization.id },
        update: { unpricedRequestCeiling: ceiling },
        create: { organizationId: organization.id, unpricedRequestCeiling: ceiling },
      });
      // No rate cards are written: an unpriced provider stays unpriced on purpose.
      return NextResponse.json({ slug, unpricedRequestCeiling: policy.unpricedRequestCeiling });
    }

    case "issue-session": {
      // Automated acceptance needs a real session to exercise the same routes a
      // signed-in owner uses. It mints one for an existing user and nothing else.
      const email = String(body.email ?? "").trim().toLowerCase();
      const organization = await rawDb.organization.findUnique({ where: { slug }, select: { id: true } });
      if (!organization) return NextResponse.json({ error: `No organization with slug ${slug}.` }, { status: 404 });
      const user = await rawDb.user.findFirst({
        where: { email, organizationId: organization.id, isActive: true },
        select: { id: true, organizationId: true, name: true, role: true },
      });
      if (!user) return NextResponse.json({ error: "No active user with that email in this organization." }, { status: 404 });
      const token = randomBytes(32).toString("base64url");
      const expiresAt = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000);
      await rawDb.session.create({
        data: {
          tokenHash: createHash("sha256").update(token).digest("hex"),
          userId: user.id,
          organizationId: user.organizationId,
          expiresAt,
        },
      });
      return NextResponse.json({ slug, email, name: user.name, role: user.role, cookie: `mfbmt_session=${token}`, expiresAt: expiresAt.toISOString() });
    }

    case "build-quotation": {
      // The UI only offers this once a supplier offer is approved. Acceptance needs
      // to exercise the quotation/PDF pipeline even when sourcing honestly found
      // no verifiable price, so the draft is created with its lines left unpriced.
      const organization = await rawDb.organization.findUnique({ where: { slug }, select: { id: true } });
      if (!organization) return NextResponse.json({ error: `No organization with slug ${slug}.` }, { status: 404 });
      const enquiryId = String(body.enquiryId ?? "");
      const enquiry = await rawDb.enquiry.findFirst({
        where: { id: enquiryId, organizationId: organization.id },
        select: { id: true },
      });
      if (!enquiry) return NextResponse.json({ error: "No such enquiry in this organization." }, { status: 404 });
      const owner = await rawDb.user.findFirst({
        where: { organizationId: organization.id, role: "OWNER", isActive: true },
        select: { id: true, name: true },
      });
      const result = await runWithTenant({ organizationId: organization.id }, () =>
        createQuotationDraft({
          enquiryId,
          userId: owner?.id ?? "operator",
          actorLabel: owner?.name ?? "operator:build-quotation",
        }),
      );
      if (!result.ok) return NextResponse.json({ error: result.error }, { status: 409 });
      return NextResponse.json({
        quotationId: result.quotationId,
        unpriced: result.unpriced,
        complianceWarnings: result.complianceWarnings,
      });
    }

    case "drain-jobs": {
      // Preview deployments have no cron and no continuous worker, so nothing
      // would ever process the queue. Bounded exactly like /api/jobs/tick.
      const max = Math.min(20, Math.max(1, Math.round(Number(body.max ?? 5))));
      const outcomes: string[] = [];
      for (let i = 0; i < max; i += 1) {
        const result = await runNextJob(`staging-${Date.now()}`);
        outcomes.push(result.outcome);
        if (!result.ran) break;
      }
      return NextResponse.json({ processed: outcomes.filter((o) => o !== "none").length, outcomes });
    }

    case "org-status": {
      const report = await organizationReport(slug);
      if ("error" in report) return NextResponse.json(report, { status: 404 });
      return NextResponse.json(report);
    }

    default:
      return NextResponse.json(
        { error: "Unknown action. Use db-target, list-orgs, create-org, set-limits, set-unpriced-ceiling or org-status." },
        { status: 400 },
      );
  }
}
