"use server";

import { revalidateOrgPath } from "@/lib/revalidate";
import { redirect } from "next/navigation";
import { after } from "next/server";
import { db } from "@/lib/db";
import { authorizeOwner, canViewPlatformCosts, hashPassword, requirePlatformAdmin } from "@/lib/auth";
import { writeAudit } from "@/lib/audit";
import { env } from "@/lib/env";
import { testWhatsAppConnection } from "@/lib/integrations/whatsapp";
import { testEmailConnection } from "@/lib/email/send";
import { syncEmailIntake, renewEmailSubscriptions, saveOutlookPreferences } from "@/lib/email/sync";
import { getRate } from "@/lib/costing/fx";
import { saveIntegration } from "@/lib/integrations/store";
import { disconnect } from "@/lib/email/oauth";
import { aiStatus } from "@/lib/ai/provider";
import { runAiCapabilityDiagnostic } from "@/lib/integrations/aiCapability";
import { getSearchAdapters } from "@/lib/sourcing/registry";
import { testStorage, storageDriver } from "@/lib/storage";
import { JOB_TYPES, PERMISSIONS } from "@/lib/constants";
import { canonicalPhone, parseEmailAddress } from "@/lib/intake/identity";
import { retryJob } from "@/lib/workflow/jobs";
import { drainScheduledWork, newScheduledInvocationId } from "@/lib/workflow/scheduled";
import { getOrgLimits, saveOrgLimits } from "@/lib/limits";
import { nativeReadingPreview, provisionNativeReading, restoreVerifiedNativeReadingForSetup, provisionPausedSalesReading, revokePausedSalesReading } from "@/lib/procurement/existingTenantIntakePolicy";
import { nativeCommercialPreview } from "@/lib/procurement/nativeCommercialConsent";
import { nativeSupplierOutreachSetup } from "@/lib/procurement/durableOutreachOwner";
import { getOnboardingReadiness } from "@/lib/onboarding/readiness";
import { resolveTimezone } from "@/lib/timezones";
import { BILLABLE_SERVICES, BILLING_UNITS } from "@/lib/sourcing/research/costs";

import crypto from "node:crypto";
import { clearIntegration } from "@/lib/integrations/store";
import { normalizeMailboxRole } from "@/lib/email/mailboxes";
import { sendMailboxDeliveryCheck } from "@/lib/email/mailboxDeliveryCheck";
import { runWithTenant } from "@/lib/tenant";

export async function processPreviewJobsAction() {
  if (env.VERCEL_ENV !== "preview") return;
  const user = await authorizeOwner();
  if (!user) redirect("/login");
  const invocationId = newScheduledInvocationId();
  after(async () => {
    await drainScheduledWork({
      invocationId,
      scope: {
        organizationId: user.organizationId,
        types: [
          JOB_TYPES.INGEST_MESSAGE,
          JOB_TYPES.EXTRACT_ENQUIRY,
          JOB_TYPES.REPROCESS_DOCUMENTS,
          JOB_TYPES.CHECK_INVENTORY,
          JOB_TYPES.RUN_SOURCING,
          JOB_TYPES.RUN_DEEP_RESEARCH,
        ],
      },
    });
  });
  redirect("/settings?previewDrain=1");
}

function str(value: FormDataEntryValue | null): string | null {
  const text = String(value ?? "").trim();
  return text.length > 0 ? text : null;
}

export async function sendMailboxDeliveryCheckAction(formData: FormData) {
  const user = await authorizeOwner();
  if (!user) redirect("/login");
  const role = normalizeMailboxRole(String(formData.get("role") ?? ""));
  if (!role) redirect("/settings?mailboxCheck=" + encodeURIComponent("Choose one verified mailbox role.") + "#email");
  const result = await runWithTenant({ organizationId: user.organizationId, userId: user.id, source: "internal" }, () =>
    sendMailboxDeliveryCheck({ role, previewToken: String(formData.get("previewToken") ?? ""), actor: { id: user.id, name: user.name } }));
  revalidateOrgPath(user.organizationId, "/settings");
  redirect("/settings?mailboxCheck=" + encodeURIComponent(result.detail) + "#email");
}

export async function testIntegrationAction(formData: FormData) {
  const user = await authorizeOwner();
  if (!user) redirect("/login");
  const key = String(formData.get("key") ?? "");
  if (["AI_PROVIDER", "WEB_SEARCH", "EXCHANGE_RATE", "STORAGE"].includes(key)) await requirePlatformAdmin();
  let status: string = "NEEDS_ATTENTION";
  let detail = "";

  try {
    switch (key) {
      case "WHATSAPP": {
        const result = await testWhatsAppConnection();
        status = result.ok ? "CONNECTED" : result.needsAttention ? "NEEDS_ATTENTION" : "NOT_CONFIGURED";
        detail = result.detail;
        break;
      }
      case "AI_PROVIDER": {
        if (!aiStatus().configured) {
          detail = aiStatus().reason ?? "AI provider is not configured.";
          status = "NOT_CONFIGURED";
        } else {
          const capability = await runAiCapabilityDiagnostic();
          status = capability.status === "CONNECTED" ? "CONNECTED" : "NEEDS_ATTENTION";
          detail = capability.detail;
          await saveIntegration({
            key: "AI_PROVIDER",
            status,
            config: {
              textCapability: capability.text.ok,
              visionCapability: capability.vision.ok,
              visionModel: capability.vision.model,
              dedicatedVisionModel: capability.vision.dedicated,
            },
            lastError: status === "CONNECTED" ? null : detail,
            markSuccess: status === "CONNECTED",
          });
        }
        break;
      }
      case "WEB_SEARCH": {
        const adapter = getSearchAdapters().find((entry) => entry.key === "PUBLIC_WEB");
        const searchLimits = await getOrgLimits();
        if (!adapter?.available()) {
          detail = adapter?.unavailableReason?.() ?? "Web search is not configured.";
          status = "NOT_CONFIGURED";
        } else if (!searchLimits.webSearchEnabled) {
          // A working provider is not enough: this organization may have turned
          // public search off, and the check must say so instead of passing.
          detail =
            "The provider key is present, but public web search is turned off in this organization's limits (Settings → Limits).";
          status = "NEEDS_ATTENTION";
          await saveIntegration({ key: "WEB_SEARCH", status, lastError: detail });
        } else {
          const result = await adapter.search(["industrial valve supplier UAE"], {
            request: { description: "industrial valve", quantity: 1, unit: "pcs" },
            fetchPages: false,
          });
          status = result.status === "OK" ? "CONNECTED" : "NEEDS_ATTENTION";
          detail =
            result.status === "OK"
              ? `Web search returned ${result.candidates.length} result(s) for a test search.${result.note ? ` ${result.note}` : ""}`
              : (result.note ?? "Search provider returned an error.");
          await saveIntegration({
            key: "WEB_SEARCH",
            status,
            lastError: result.status === "OK" ? null : detail,
            markSuccess: result.status === "OK",
          });
        }
        break;
      }
      case "GMAIL":
      case "MICROSOFT365":
      case "ZOHO_MAIL": {
        const result = await testEmailConnection();
        status = result.ok ? "CONNECTED" : "NEEDS_ATTENTION";
        detail = result.detail;
        if (result.ok) {
          const renewed = await renewEmailSubscriptions();
          detail = `${result.detail} ${renewed.detail}`;
        }
        await saveIntegration({
          key: key as "GMAIL" | "MICROSOFT365" | "ZOHO_MAIL",
          status: result.ok ? "CONNECTED" : "NEEDS_ATTENTION",
          accountLabel: result.account ?? null,
          lastError: result.ok ? null : detail,
          markSuccess: result.ok,
        });
        break;
      }
      case "STORAGE": {
        const result = await testStorage();
        status = result.ok ? "CONNECTED" : "NEEDS_ATTENTION";
        detail = result.detail;
        await saveIntegration({
          key: "STORAGE",
          status,
          config: { driver: storageDriver },
          lastError: result.ok ? null : detail,
          markSuccess: result.ok,
        });
        break;
      }
      case "EXCHANGE_RATE": {
        const rate = await getRate("USD", "AED");
        status = rate ? "CONNECTED" : "NOT_CONFIGURED";
        detail = rate
          ? `1 USD = ${rate.rate} AED (${rate.source}).`
          : "No exchange-rate source is configured. Cross-currency totals are marked incomplete instead of guessed.";
        await saveIntegration({ key: "EXCHANGE_RATE", status, lastError: rate ? null : detail, markSuccess: Boolean(rate) });
        break;
      }
      case "OCR": {
        status = env.OCR_PROVIDER === "none" ? "NOT_CONFIGURED" : "CONNECTED";
        detail =
          env.OCR_PROVIDER === "none"
            ? "Photo and scan reading is turned off; images are attached for manual reading."
            : `OCR is available (languages: ${env.OCR_LANGUAGES}). Scanned PDFs and photos are read with it.`;
        await saveIntegration({ key: "OCR", status, lastError: null, markSuccess: status === "CONNECTED" });
        break;
      }
      default:
        detail = "Unknown integration.";
    }
  } catch (error) {
    detail = error instanceof Error ? error.message : "Test failed.";
  }

  await writeAudit({
    actorId: user.id,
    actorLabel: user.name,
    action: "integration.tested",
    entityType: "Integration",
    entityId: key,
    meta: { status, detail },
  });

  revalidateOrgPath(user.organizationId, "/settings");
  redirect(`/settings?tested=${encodeURIComponent(key)}&result=${encodeURIComponent(`${status}: ${detail}`)}#integrations`);
}

export async function syncEmailNowAction() {
  const user = await authorizeOwner();
  if (!user) redirect("/login");
  const result = await syncEmailIntake({ trigger: "manual" });
  revalidateOrgPath(user.organizationId, "/settings");
  revalidateOrgPath(user.organizationId, "/enquiries");
  redirect(`/settings?sync=${encodeURIComponent(result.detail)}#integrations`);
}

export async function saveOutlookPreferencesAction(formData: FormData) {
  const user = await authorizeOwner();
  if (!user) redirect("/login");
  const result = await saveOutlookPreferences({
    folder: String(formData.get("folder") ?? "inbox"),
    initialSyncDays: Number(String(formData.get("initialSyncDays") ?? "30")),
    autoSyncEnabled: formData.get("autoSyncEnabled") === "on",
  });
  await writeAudit({
    actorId: user.id,
    actorLabel: user.name,
    action: "integration.outlook_preferences_saved",
    entityType: "Integration",
    entityId: "MICROSOFT365",
    meta: { ok: result.ok },
  });
  revalidateOrgPath(user.organizationId, "/settings");
  redirect(`/settings?sync=${encodeURIComponent(result.detail)}#integrations`);
}

export async function disconnectEmailAction(formData: FormData) {
  const user = await authorizeOwner();
  if (!user) redirect("/login");
  const provider = String(formData.get("provider") ?? "gmail") as "gmail" | "microsoft" | "zoho";
  await disconnect(provider);
  await writeAudit({
    actorId: user.id,
    actorLabel: user.name,
    action: "integration.disconnected",
    entityType: "Integration",
    entityId: provider === "gmail" ? "GMAIL" : provider === "microsoft" ? "MICROSOFT365" : "ZOHO_MAIL",
  });
  revalidateOrgPath(user.organizationId, "/settings");
  redirect("/settings?disconnected=1#integrations");
}

async function saveOrganizationResult(formData: FormData, onboarding:boolean) {
  const user = await authorizeOwner();
  if (!user) return "/login";
  const existing = await db.organization.findUnique({ where: { id: user.organizationId } });
  if (!existing) return onboarding?"/onboarding?error=Your+company+workspace+could+not+be+found.":"/settings?error=Your+company+workspace+could+not+be+found.#company";
  const inventoryMode = String(formData.get("inventoryMode") ?? "STOCK_FIRST");
  const data = {
    name: str(formData.get("name")) ?? existing.name,
    legalName: str(formData.get("legalName")),
    taxRegistrationNumber: str(formData.get("taxRegistrationNumber")),
    email: str(formData.get("email")),
    phone: str(formData.get("phone")),
    ownerWhatsappNumber: str(formData.get("ownerWhatsappNumber")),
    whatsappApprovalAlerts: formData.get("whatsappApprovalAlerts") === "on",
    address: str(formData.get("address")),
    website: str(formData.get("website")),
    // Only the supported business zones are accepted; anything else keeps the
    // current value so a bad request cannot break date rendering.
    timezone: resolveTimezone(str(formData.get("timezone")) ?? existing.timezone),
    defaultCurrency: (str(formData.get("defaultCurrency")) ?? existing.defaultCurrency).toUpperCase().slice(0, 3),
    quotationValidityDays: Number(String(formData.get("quotationValidityDays") ?? "14")) || 14,
    taxEnabled: formData.get("taxEnabled") === "on",
    taxInLandedCost: formData.get("taxInLandedCost") === "on",
    taxRatePct: Number(String(formData.get("taxRatePct") ?? "5")) || 0,
    taxLabel: str(formData.get("taxLabel")) ?? "VAT",
    quotationTerms: str(formData.get("quotationTerms")),
    minMarginPct: Math.min(100, Math.max(0, Number(String(formData.get("minMarginPct") ?? "0")) || 0)),
    inventoryMode: inventoryMode === "SOURCING_FIRST" ? "SOURCING_FIRST" : "STOCK_FIRST",
    inventoryConfiguredAt:
      inventoryMode === "SOURCING_FIRST" ? (existing.inventoryConfiguredAt ?? new Date()) : existing.inventoryConfiguredAt ?? null,
  };
  await db.organization.update({ where: { id: existing.id }, data });
  await writeAudit({
    actorId: user.id,
    actorLabel: user.name,
    action: "organization.updated",
    entityType: "Organization",
    entityId: existing?.id ?? "new",
    meta: { inventoryMode: data.inventoryMode },
  });
  revalidateOrgPath(user.organizationId, "/settings");
  revalidateOrgPath(user.organizationId, "/onboarding");
  return onboarding?"/onboarding?saved=company":"/settings?saved=1#company";
}

export async function saveOrganizationAction(formData:FormData){
  redirect(await saveOrganizationResult(formData,formData.get("returnTo")==="onboarding"));
}
export async function saveOnboardingOrganizationAction(formData:FormData){
  return saveOrganizationResult(formData,true);
}

export async function saveProcurementAutomationAction(formData: FormData) {
  void formData;
  const user=await authorizeOwner();
  if(!user)redirect("/login");
  redirect("/settings/automation");
}

async function issueForwardingCredential() {
  const secret = crypto.randomBytes(32).toString("base64url");
  await saveIntegration({
    key: "EMAIL_FORWARDING",
    status: "CONNECTED",
    secrets: { forwardingSecret: secret },
    accountLabel: "Forwarding credential",
    lastError: null,
    markSuccess: true,
  });
  return secret;
}

export async function createForwardingCredentialAction() {
  const user = await authorizeOwner();
  if (!user) return { ok: false as const, error: "Sign in as the owner to manage forwarding credentials." };
  const secret = await issueForwardingCredential();
  await writeAudit({
    actorId: user.id,
    actorLabel: user.name,
    action: "integration.forwarding_credential_created",
    entityType: "Integration",
    entityId: "EMAIL_FORWARDING",
  });
  revalidateOrgPath(user.organizationId, "/settings");
  return { ok: true as const, secret };
}

export async function rotateForwardingCredentialAction() {
  const user = await authorizeOwner();
  if (!user) return { ok: false as const, error: "Sign in as the owner to manage forwarding credentials." };
  const secret = await issueForwardingCredential();
  await writeAudit({
    actorId: user.id,
    actorLabel: user.name,
    action: "integration.forwarding_credential_rotated",
    entityType: "Integration",
    entityId: "EMAIL_FORWARDING",
  });
  revalidateOrgPath(user.organizationId, "/settings");
  return { ok: true as const, secret };
}

export async function disableForwardingCredentialAction() {
  const user = await authorizeOwner();
  if (!user) return { ok: false as const, error: "Sign in as the owner to manage forwarding credentials." };
  await clearIntegration("EMAIL_FORWARDING", "DISCONNECTED");
  await writeAudit({
    actorId: user.id,
    actorLabel: user.name,
    action: "integration.forwarding_credential_disabled",
    entityType: "Integration",
    entityId: "EMAIL_FORWARDING",
  });
  revalidateOrgPath(user.organizationId, "/settings");
  return { ok: true as const };
}

export async function addExcludedContactAction(formData: FormData) {
  const user = await authorizeOwner();
  if (!user) redirect("/login");
  const raw = str(formData.get("identifier"));
  if (!raw) redirect("/settings?error=Enter+a+phone+number+or+email#contacts");

  const identifier = raw.includes("@") ? parseEmailAddress(raw) : canonicalPhone(raw);
  if (!identifier) {
    redirect(`/settings?error=${encodeURIComponent("That phone number or email address could not be read. Use international format, e.g. +971501234567.")}#contacts`);
  }
  const category = String(formData.get("category") ?? "PERSONAL");

  await db.excludedContact.upsert({
    where: { organizationId_identifier: { organizationId: user.organizationId, identifier } },
    update: { category, label: str(formData.get("label")), reason: str(formData.get("reason")) },
    create: {
      organizationId: user.organizationId,
      identifier,
      category,
      label: str(formData.get("label")),
      reason: str(formData.get("reason")),
    },
  });

  const or = [
    ...(identifier.includes("@") ? [{ email: identifier }] : [{ phone: identifier }]),
  ];
  const contact = await db.contact.findFirst({ where: { OR: or } });
  if (contact) await db.contact.update({ where: { id: contact.id }, data: { kind: category } });

  await writeAudit({
    actorId: user.id,
    actorLabel: user.name,
    action: "excluded_contact.saved",
    entityType: "ExcludedContact",
    entityId: identifier,
    meta: { category },
  });
  revalidateOrgPath(user.organizationId, "/settings");
  redirect("/settings?saved=1#contacts");
}

export async function removeExcludedContactAction(formData: FormData) {
  const user = await authorizeOwner();
  if (!user) redirect("/login");
  const id = String(formData.get("id") ?? "");
  await db.excludedContact.deleteMany({ where: { id } });
  await writeAudit({
    actorId: user.id,
    actorLabel: user.name,
    action: "excluded_contact.removed",
    entityType: "ExcludedContact",
    entityId: id,
  });
  revalidateOrgPath(user.organizationId, "/settings");
  redirect("/settings?saved=1#contacts");
}

async function savePricingRuleResult(formData: FormData,onboarding:boolean) {
  const user = await authorizeOwner();
  if (!user) return "/login";
  const problem=(message:string)=>onboarding?"/onboarding?error="+encodeURIComponent(message):"/settings?error="+encodeURIComponent(message)+"#pricing";
  const scope = String(formData.get("scope") ?? "GLOBAL");
  const type = String(formData.get("type") ?? "PERCENT_MARKUP");
  const value = Number(String(formData.get("value") ?? "0"));
  if (type === "TARGET_MARGIN" && (!Number.isFinite(value) || value <= 0 || value >= 100)) {
    return problem("Enter a gross margin above 0 and below 100 percent.");
  }
  if (!Number.isFinite(value)) return problem("Enter a valid pricing value.");
  const category = scope === "CATEGORY" ? str(formData.get("category")) : null;
  const customerTier = str(formData.get("customerTier"))?.toUpperCase() ?? null;
  if (scope === "CATEGORY" && !category) return problem("Choose a category for this rule.");

  await db.pricingRule.create({
    data: {
      scope,
      category,
      customerTier,
      type,
      value,
      priority: Number(String(formData.get("priority") ?? "100")) || 100,
      isActive: true,
    },
  });
  await writeAudit({
    actorId: user.id,
    actorLabel: user.name,
    action: "pricing_rule.created",
    entityType: "PricingRule",
    meta: { scope, type, value, category, customerTier },
  });
  revalidateOrgPath(user.organizationId, "/settings");
  revalidateOrgPath(user.organizationId, "/onboarding");
  return onboarding?"/onboarding?saved=pricing":"/settings?saved=1#pricing";
}

export async function togglePricingRuleAction(formData: FormData) {
  const user = await authorizeOwner();
  if (!user) redirect("/login");
  const id = String(formData.get("id") ?? "");
  const rule = await db.pricingRule.findUnique({ where: { id } });
  if (rule) {
    await db.pricingRule.update({ where: { id }, data: { isActive: !rule.isActive } });
  }
  revalidateOrgPath(user.organizationId, "/settings");
  redirect("/settings#pricing");
}

export async function savePricingRuleAction(formData:FormData){
  redirect(await savePricingRuleResult(formData,formData.get("returnTo")==="onboarding"));
}
export async function saveOnboardingPricingRuleAction(formData:FormData){
  return savePricingRuleResult(formData,true);
}

export async function deletePricingRuleAction(formData: FormData) {
  const user = await authorizeOwner();
  if (!user) redirect("/login");
  await db.pricingRule.deleteMany({ where: { id: String(formData.get("id") ?? "") } });
  revalidateOrgPath(user.organizationId, "/settings");
  redirect("/settings#pricing");
}

export async function saveLimitsAction(formData: FormData) {
  const user = await authorizeOwner();
  if (!user) redirect("/login");
  const current = await getOrgLimits();
  const number = (key: string, fallback: number) => {
    const parsed = Number(String(formData.get(key) ?? ""));
    return Number.isFinite(parsed) ? parsed : fallback;
  };
  const saved = await saveOrgLimits({
    maxItemsPerEnquiry: number("maxItemsPerEnquiry", current.maxItemsPerEnquiry),
    maxSearchQueriesPerItem: number("maxSearchQueriesPerItem", current.maxSearchQueriesPerItem),
    sourcingMode: formData.get("sourcingMode") === "QUICK" ? "QUICK" : "DEEP",
    maxDraftRfqsPerItem: number("maxDraftRfqsPerItem", current.maxDraftRfqsPerItem),
    webSearchEnabled: formData.get("webSearchEnabled") === "on",
    ...(canViewPlatformCosts(user) && formData.has("monthlyAiBudgetAed")
      ? { monthlyAiBudgetAed: number("monthlyAiBudgetAed", current.monthlyAiBudgetAed) }
      : {}),
    monthlyEnquiryAllowance: number("monthlyEnquiryAllowance", current.monthlyEnquiryAllowance),
    searchCacheTtlDays: number("searchCacheTtlDays", current.searchCacheTtlDays),
    lowConfidenceSecondPass: formData.get("lowConfidenceSecondPass") === "on",
    supplierAutoSendVerified: formData.get("supplierAutoSendVerified") === "on",
    sourcingAutoApprove: formData.get("sourcingAutoApprove") === "on",
    sourcingAutoApproveValueLimitAed: number("sourcingAutoApproveValueLimitAed", current.sourcingAutoApproveValueLimitAed),
    sourcingAutoApproveEnquiryTotalAed: number("sourcingAutoApproveEnquiryTotalAed", current.sourcingAutoApproveEnquiryTotalAed),
    slaOverdueHours: number("slaOverdueHours", current.slaOverdueHours),
  });
  await writeAudit({
    actorId: user.id,
    actorLabel: user.name,
    action: "limits.updated",
    entityType: "Organization",
    meta: saved,
  });
  revalidateOrgPath(user.organizationId, "/settings");
  redirect("/settings?saved=1#limits");
}

/** Saves the organization-owned, all-provider Deep Research budget policy. */
export async function saveResearchBudgetPolicyAction(formData: FormData) {
  const user = await requirePlatformAdmin();
  const decimal = (key: string, fallback: number, max: number) => {
    const value = Number(String(formData.get(key) ?? ""));
    return Number.isFinite(value) ? Math.min(max, Math.max(0, value)) : fallback;
  };
  const existing = await db.researchBudgetPolicy.findUnique({ where: { organizationId: user.organizationId } });
  const data = {
    perRunAed: decimal("researchPerRunAed", Number(existing?.perRunAed ?? 25), 100_000),
    dailyAed: decimal("researchDailyAed", Number(existing?.dailyAed ?? 100), 1_000_000),
    monthlyAed: decimal("researchMonthlyAed", Number(existing?.monthlyAed ?? 1000), 10_000_000),
    unpricedRequestCeiling: Math.round(decimal("researchUnpricedRequestCeiling", existing?.unpricedRequestCeiling ?? 50, 10_000)),
  };
  await db.researchBudgetPolicy.upsert({
    where: { organizationId: user.organizationId },
    // Include the FK explicitly for Prisma's checked create type. The tenant
    // guard also verifies/stamps this value before dispatch.
    create: { organizationId: user.organizationId, ...data },
    update: data,
  });
  await writeAudit({
    actorId: user.id,
    actorLabel: user.name,
    action: "sourcing.research_budget_policy.updated",
    entityType: "ResearchBudgetPolicy",
    entityId: user.organizationId,
    meta: data,
  });
  revalidateOrgPath(user.organizationId, "/settings");
  redirect("/settings?saved=1#research-billing");
}

/** Adds an effective-dated provider rate. A rate without a source note is refused. */
export async function saveProviderRateCardAction(formData: FormData) {
  const user = await requirePlatformAdmin();
  const provider = (str(formData.get("provider")) ?? "").toLowerCase();
  const service = String(formData.get("service") ?? "");
  const billingUnit = String(formData.get("billingUnit") ?? "");
  const model = str(formData.get("model")) ?? "*";
  const currency = (str(formData.get("currency")) ?? "AED").toUpperCase();
  const unitPrice = Number(String(formData.get("unitPrice") ?? ""));
  const sourceNote = str(formData.get("sourceNote"));
  if (!provider || !(BILLABLE_SERVICES as readonly string[]).includes(service) || !(BILLING_UNITS as readonly string[]).includes(billingUnit) || !/^[A-Z]{3}$/.test(currency) || !Number.isFinite(unitPrice) || unitPrice < 0 || !sourceNote) {
    redirect("/settings?error=Enter+a+provider%2C+valid+service%2Funit%2C+non-negative+price%2C+currency+and+pricing-source+note.#research-billing");
  }
  const effectiveRaw = str(formData.get("effectiveAt"));
  const effectiveAt = effectiveRaw ? new Date(`${effectiveRaw}T00:00:00.000Z`) : new Date();
  if (Number.isNaN(effectiveAt.getTime())) redirect("/settings?error=Enter+a+valid+rate+effective+date.#research-billing");
  const row = await db.providerRateCard.create({
    data: { provider, service, model, billingUnit, unitPrice, currency, effectiveAt, sourceNote, active: true },
  });
  await writeAudit({
    actorId: user.id,
    actorLabel: user.name,
    action: "sourcing.provider_rate_card.created",
    entityType: "ProviderRateCard",
    entityId: row.id,
    meta: { provider, service, model, billingUnit, currency, effectiveAt: effectiveAt.toISOString() },
  });
  revalidateOrgPath(user.organizationId, "/settings");
  redirect("/settings?saved=1#research-billing");
}

export async function toggleProviderRateCardAction(formData: FormData) {
  const user = await requirePlatformAdmin();
  const id = String(formData.get("id") ?? "");
  const row = await db.providerRateCard.findUnique({ where: { id } });
  if (row) {
    await db.providerRateCard.update({ where: { id: row.id }, data: { active: !row.active } });
    await writeAudit({
      actorId: user.id,
      actorLabel: user.name,
      action: "sourcing.provider_rate_card.toggled",
      entityType: "ProviderRateCard",
      entityId: row.id,
      meta: { active: !row.active },
    });
  }
  revalidateOrgPath(user.organizationId, "/settings");
  redirect("/settings#research-billing");
}

export async function createUserAction(formData: FormData) {
  const user = await authorizeOwner();
  if (!user) redirect("/login");
  const email = (str(formData.get("email")) ?? "").toLowerCase();
  const name = str(formData.get("name"));
  const password = String(formData.get("password") ?? "");
  if (!email || !name || password.length < 10) {
    redirect("/settings?error=Name%2C+email+and+a+password+of+at+least+10+characters+are+required#team");
  }
  const permissions = formData
    .getAll("permissions")
    .map(String)
    .filter((permission) => (PERMISSIONS as readonly string[]).includes(permission));
  try {
    await db.user.create({
      data: {
        email,
        name,
        passwordHash: await hashPassword(password),
        role: "STAFF",
        permissions: JSON.stringify(permissions),
        mustChangePassword: true,
      },
    });
  } catch {
    redirect("/settings?error=A+user+with+that+email+already+exists#team");
  }
  await writeAudit({
    actorId: user.id,
    actorLabel: user.name,
    action: "user.created",
    entityType: "User",
    meta: { email, permissions },
  });
  revalidateOrgPath(user.organizationId, "/settings");
  redirect("/settings?saved=1#team");
}

export async function toggleUserAction(formData: FormData) {
  const user = await authorizeOwner();
  if (!user) redirect("/login");
  const id = String(formData.get("id") ?? "");
  if (id === user.id) redirect("/settings?error=You+cannot+deactivate+your+own+account#team");
  const target = await db.user.findUnique({ where: { id } });
  if (target && target.role !== "OWNER") {
    await db.user.update({ where: { id }, data: { isActive: !target.isActive } });
    await db.session.deleteMany({ where: { userId: id } });
  }
  revalidateOrgPath(user.organizationId, "/settings");
  redirect("/settings?saved=1#team");
}

export async function retryJobAction(formData: FormData) {
  const user = await authorizeOwner();
  if (!user) redirect("/login");
  const jobId = String(formData.get("jobId") ?? "");
  try {
    await retryJob(jobId, user.name);
  } catch (error) {
    redirect(`/activity?error=${encodeURIComponent(error instanceof Error ? error.message : "Could not retry")}#jobs`);
  }
  revalidateOrgPath(user.organizationId, "/activity");
  redirect("/activity?saved=1#jobs");
}

/** Can also be used by an existing owner without changing setup, pause or outreach. */
async function authorizeNativeReadingResult(formData:FormData) {
  const user = await authorizeOwner();
  if (!user) return "/login";
  const stamp=formData.getAll("readingScope"),confirmed=formData.getAll("authorizeReading");
  if(stamp.length!==1||confirmed.length!==1||typeof stamp[0]!=="string"||confirmed[0]!=="yes"){
    return "/onboarding?reading=denied";
  }
  const result=await provisionNativeReading(user,stamp[0],true);
  revalidateOrgPath(user.organizationId,"/onboarding");
  return "/onboarding?reading="+result.toLowerCase();
}

export async function authorizeNativeReadingAction(formData:FormData){
  redirect(await authorizeNativeReadingResult(formData));
}
export async function authorizeOnboardingReadingAction(formData:FormData){
  return authorizeNativeReadingResult(formData);
}

/** Separate owner authorization: reads incoming Sales enquiries during this exact pause only. */
export async function authorizePausedSalesReadingAction(formData:FormData){
  const user=await authorizeOwner();if(!user)redirect("/login");
  const stamps=formData.getAll("pausedReadingScope"),confirmed=formData.getAll("allowPausedReading");
  if(stamps.length!==1||typeof stamps[0]!=="string"||confirmed.length!==1||confirmed[0]!=="yes")redirect("/onboarding?pausedReading=denied#paused-sales-reading");
  const result=await provisionPausedSalesReading(user,stamps[0],true);
  revalidateOrgPath(user.organizationId,"/onboarding");redirect("/onboarding?pausedReading="+result.toLowerCase()+"#paused-sales-reading");
}
export async function revokePausedSalesReadingAction(){
  const user=await authorizeOwner();if(!user)redirect("/login");
  const result=await revokePausedSalesReading(user);
  revalidateOrgPath(user.organizationId,"/onboarding");redirect("/onboarding?pausedReading="+(result?"revoked":"denied")+"#paused-sales-reading");
}

/** Mark setup complete only after the distinct business-data permission has been resolved.
 * A generic setup submission must not create processor or attachment consent. */
async function completeOnboardingResult() {
  const user = await authorizeOwner();
  if (!user) return "/login";
  const { org, canComplete, splitEmail } = await getOnboardingReadiness();
  if (!org || !canComplete || !splitEmail?.distinctIdentities || !splitEmail.intakeReady || !splitEmail.sendingReady) return "/onboarding?incomplete=1";
  const reading=await nativeReadingPreview(user);
  if(reading?.status==="AUTO_UPGRADE"&&!await restoreVerifiedNativeReadingForSetup(user))return "/onboarding?reading=changed";
  if(reading?.status!=="READY"&&reading?.status!=="AUTO_UPGRADE")return "/onboarding?reading=needed";
  if(splitEmail&&(await nativeCommercialPreview(user))?.status!=="READY")return "/onboarding?commercial=needed";
  const supplier=await nativeSupplierOutreachSetup(user);
  if(supplier.status!=="AUTHORIZED"||!supplier.negotiation||!supplier.reminderDelayHours)return "/onboarding?outreach=needed";
  await db.organization.updateMany({where:{id:org.id,onboardingCompletedAt:null,status:"ACTIVE"},data:{onboardingCompletedAt:new Date()}});
  await writeAudit({actorId:user.id,actorLabel:user.name,action:"onboarding.completed",entityType:"Organization",entityId:org.id});
  revalidateOrgPath(user.organizationId,"/onboarding");
  return "/";
}

export async function completeOnboardingAction(){
  redirect(await completeOnboardingResult());
}
export async function completeOnboardingSetupAction(){
  return completeOnboardingResult();
}

export async function disconnectMailboxConnectionAction(formData: FormData) {
  const user = await authorizeOwner();
  if (!user) redirect("/login");
  const role = normalizeMailboxRole(String(formData.get("role") ?? ""));
  if (!role) redirect("/settings?error=invalid-mailbox#email");
  const existing = await db.mailboxConnection.findFirst({
    where: { role, organizationId: user.organizationId },
    select: { id: true, address: true },
  });
  if (existing) {
    // Keep the role binding so split mode cannot silently return to legacy mail.
    // A reconnect must obtain fresh identity, consent, and cursors from Outlook.
    await db.mailboxConnection.update({
      where: { id: existing.id, organizationId: user.organizationId },
      data: {
        status: "DISCONNECTED",
        configJson: "{}",
        secretsJson: "{}",
        lastSyncAt: null,
        lastSuccessAt: null,
        lastError: "Disconnected by owner. Polling and sending from this mailbox are blocked.",
      },
    });
    await writeAudit({
      actorId: user.id,
      actorLabel: user.name,
      action: "integration.mailbox_disconnected",
      entityType: "MailboxConnection",
      entityId: `${role}:${existing.address}`,
      meta: { role, address: existing.address },
    });
  }
  revalidateOrgPath(user.organizationId, "/settings");
  revalidateOrgPath(user.organizationId, "/onboarding");
  redirect("/settings?saved=mailbox-disconnected#email");
}
