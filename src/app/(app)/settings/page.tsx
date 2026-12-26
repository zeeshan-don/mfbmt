import Link from "next/link";
import { db } from "@/lib/db";
import { getCurrentOrganization } from "@/lib/organization";
import { requireOwner } from "@/lib/auth";
import { env, integrationEnv, whatsAppSignupConfig, MAX_UPLOAD_MB } from "@/lib/env";
import { getWhatsAppConnection } from "@/lib/integrations/whatsapp";
import { emailSyncState } from "@/lib/email/sync";
import { microsoftConfigured, microsoftConnectionState } from "@/lib/email/oauth";
import { ensureIntegrations } from "@/lib/integrations/store";
import { listMailboxConnections } from "@/lib/email/mailboxes";
import { createMailboxDeliveryCheckPreview } from "@/lib/email/mailboxDeliveryCheck";
import { readMailboxSetupState } from "@/lib/onboarding/readiness";
import { getIntegrationHealthByKey } from "@/lib/integrations/health";
import { PERMISSIONS, ROLES, INTEGRATION_STATUS_LABELS } from "@/lib/constants";
import { formatDate, formatDateInput, formatDateTime, timeAgo } from "@/lib/format";
import { TIMEZONE_OPTIONS } from "@/lib/timezones";
import { Badge, Button, Card, CardHeader, Notice, PageHeader, inputClass, statusTone, textareaClass } from "@/components/ui";
import { WhatsAppConnect } from "@/components/whatsapp-connect";
import {
  testIntegrationAction,
  sendMailboxDeliveryCheckAction,
  processPreviewJobsAction,
  syncEmailNowAction,
  saveOutlookPreferencesAction,
  disconnectEmailAction,
  saveOrganizationAction,
  addExcludedContactAction,
  removeExcludedContactAction,
  savePricingRuleAction,
  togglePricingRuleAction,
  deletePricingRuleAction,
  saveLimitsAction,
  saveProcurementAutomationAction,
  saveResearchBudgetPolicyAction,
  saveProviderRateCardAction,
  toggleProviderRateCardAction,
  createUserAction,
  toggleUserAction,
  disconnectMailboxConnectionAction,
} from "@/app/actions/settings";
import { CATEGORIES } from "@/lib/catalog/categories";
import { storageDriver } from "@/lib/storage";
import { getOrgLimits } from "@/lib/limits";
import { BILLABLE_SERVICES, BILLING_UNITS } from "@/lib/sourcing/research/costs";
import { ProfilesSection, type SavedProfile } from "@/components/profiles-section";
import { getProcurementAutomationPolicy } from "@/lib/procurement/automation";
import { ForwardingCredentialManager } from "@/components/forwarding-credential";
import { saveVerifiedOutreachPolicyAction } from "@/app/actions/verified-outreach";
import { STANDING_OUTREACH_POLICY_KEY, standingOutreachPolicySchema } from "@/lib/procurement/durableOutreachGrant";
import { parseJson } from "@/lib/json";

export const dynamic = "force-dynamic";
export const maxDuration = 300;

type IntegrationRow = {
  key: string;
  title: string;
  description: string;
  status: string;
  detail?: string;
  lastCheckedAt?: Date | null;
  lastError?: string | null;
  action?: "oauth-gmail" | "oauth-microsoft";
  setup: string;
};

export default async function SettingsPage({
  searchParams,
}: {
  searchParams: Promise<{
    mailboxCheck?: string;
    tested?: string;
    result?: string;
    saved?: string;
    error?: string;
    sync?: string;
    disconnected?: string;
    connected?: string;
    sending?: string;
    mailbox?: string;
    wa?: string;
    previewDrain?: string;
  }>;
}) {
  const user = await requireOwner();
  const tz = user.organizationTimezone;
  const flags = await searchParams;
  await ensureIntegrations();
  // Settings, Integrations and Observability all read the same health service so
  // the same provider can never show two different states.
  const healthByKey = await getIntegrationHealthByKey();

    const org = await getCurrentOrganization();
  const orgId = org?.id ?? "";
  const [
    integrations,
    exclusions,
    rules,
    users,
    gmail,
    microsoft,
    whatsapp,
    storage,
    webIntegration,
    limits,
    researchBudget,
    rateCards,
    profiles,
    customers,
    automationPolicy,
  ] = await Promise.all([
      db.integration.findMany(),
      db.excludedContact.findMany({ orderBy: { createdAt: "desc" } }),
      db.pricingRule.findMany({ orderBy: [{ scope: "asc" }, { priority: "asc" }] }),
      db.user.findMany({ orderBy: { createdAt: "asc" } }),
      db.integration.findFirst({ where: { key: "GMAIL" } }),
      db.integration.findFirst({ where: { key: "MICROSOFT365" } }),
      getWhatsAppConnection(),
      db.integration.findFirst({ where: { key: "STORAGE" } }),
      db.integration.findFirst({ where: { key: "WEB_SEARCH" } }),
      getOrgLimits(),
      db.researchBudgetPolicy.findFirst(),
      db.providerRateCard.findMany({ orderBy: [{ active: "desc" }, { effectiveAt: "desc" }] }),
      db.savedProfile.findMany({ where: { organizationId: orgId }, orderBy: { createdAt: "desc" } }),
      db.customer.findMany({ where: { organizationId: orgId }, orderBy: { name: "asc" } }),
      getProcurementAutomationPolicy(orgId),
        ]);

  // Text and image reading are separate capabilities. A stored text completion
  // must not be shown as proof that the model can read a photographed RFQ.
  const waSignup = whatsAppSignupConfig();
  const byKey = new Map(integrations.map((row) => [row.key, row]));
  const forwardingIntegration = byKey.get("EMAIL_FORWARDING");
  const microsoftState = microsoftConnectionState(microsoft?.configJson, microsoft?.status);
  const microsoftSyncState = emailSyncState(microsoft?.configJson ?? null);
  const emailState = emailSyncState(
    gmail?.status === "CONNECTED" ? gmail.configJson : (microsoft?.configJson ?? gmail?.configJson ?? null),
  );
  const connectedMailbox = gmail?.status === "CONNECTED" ? "Gmail" : microsoft?.status === "CONNECTED" ? "Microsoft 365" : byKey.get("ZOHO_MAIL")?.status === "CONNECTED" ? "Zoho Mail" : null;
  const connectedAccount =
    gmail?.status === "CONNECTED"
      ? gmail.accountLabel
      : microsoft?.status === "CONNECTED"
        ? microsoft.accountLabel
        : byKey.get("ZOHO_MAIL")?.status === "CONNECTED"
          ? byKey.get("ZOHO_MAIL")?.accountLabel
          : null;
  const mailboxConnections = await listMailboxConnections();
  const verifiedPolicyRow=await db.appSetting.findUnique({where:{organizationId_key:{organizationId:orgId,key:STANDING_OUTREACH_POLICY_KEY}},select:{value:true}});
  const verifiedPolicy=standingOutreachPolicySchema.safeParse(parseJson(verifiedPolicyRow?.value??"",null));
  const verifiedProcurementMailbox=mailboxConnections.find(m=>m.organizationId===orgId&&m.role==="PROCUREMENT"&&m.status==="CONNECTED"&&["GMAIL","MICROSOFT365"].includes(m.provider));
  const verifiedOutreachActive=verifiedPolicy.success&&verifiedPolicy.data.enabled&&Date.parse(verifiedPolicy.data.expiresAt)>Date.now();
  const splitMailboxes = mailboxConnections.length > 0;
  const mailboxProviders = [
    { key: "GMAIL", label: "Gmail", route: "gmail", available: Boolean(env.GMAIL_CLIENT_ID && env.GMAIL_CLIENT_SECRET) },
    { key: "MICROSOFT365", label: "Outlook", route: "microsoft", available: microsoftConfigured() },
  ] as const;
  const mailboxByRole = new Map(await Promise.all(mailboxConnections.map(async (row) =>
    [row.role, { row, ...(await readMailboxSetupState(row)) }] as const,
  )));
  const procurement = mailboxByRole.get("PROCUREMENT");
  const supplierMailboxName = splitMailboxes ? (procurement?.connected ? "Procurement" : null) : connectedMailbox;
  const supplierMailboxAddress = splitMailboxes ? (procurement?.connected ? procurement.row.address : null) : connectedAccount;
  const supplierSendAddress = splitMailboxes
    ? supplierMailboxAddress
    : (org?.email || env.COMPANY_EMAIL_FROM || connectedAccount || null);
  const supplierSendingReady = splitMailboxes
    ? Boolean(procurement?.sendingEnabled)
    : Boolean(connectedMailbox) && (connectedMailbox !== "Microsoft 365" || microsoftState.sendingEnabled);

  // Actual mailbox outcomes for this company, not a hard-coded success state.
  const [emailMessageCount, emailEnquiries, emailSupplierReplies, emailIgnored, attachmentsReview] = await Promise.all([
    db.message.count({ where: { channel: "EMAIL" } }),
    db.enquiry.count({ where: { channel: "EMAIL" } }),
    db.supplierEmailReply.count(),
    db.message.count({ where: { channel: "EMAIL", processingStatus: "IGNORED" } }),
    db.attachment.count({
      where: {
        OR: [
          { extractionStatus: { in: ["FAILED", "NEEDS_REVIEW"] } },
          { processingStatus: { in: ["FAILED", "PARTIAL", "NEEDS_REVIEW", "PASSWORD_PROTECTED"] } },
        ],
      },
    }),
  ]);

  const rows: IntegrationRow[] = [
    {
      key: "WEB_SEARCH",
      title: "Web search",
      description: "Finds public supplier listings. A listing is evidence, never a confirmed price.",
      status: integrationEnv.webSearch() ? (webIntegration?.status ?? "NEEDS_ATTENTION") : "NOT_CONFIGURED",
      detail: integrationEnv.webSearch()
        ? `Providers: ${[env.TAVILY_API_KEY ? "Tavily" : null, env.SERPER_API_KEY ? "Serper" : null, env.BRAVE_SEARCH_API_KEY ? "Brave" : null].filter(Boolean).join(" → ")}. Tavily is tried first; falls back to Serper/Brave on quota or auth errors.`
        : "No search provider connected. Set TAVILY_API_KEY or SERPER_API_KEY to enable public supplier search.",
      lastCheckedAt: webIntegration?.lastCheckedAt,
      lastError: webIntegration?.lastError,
      setup: "Supported: Tavily, Serper or Brave Search official APIs. No scraping behind logins, CAPTCHAs or blocks.",
    },
    {
      key: "EXCHANGE_RATE",
      title: "Currency rates",
      description: "Converts supplier prices to AED using a recorded rate and timestamp.",
      status: integrationEnv.exchangeRate() ? (byKey.get("EXCHANGE_RATE")?.status ?? "NEEDS_ATTENTION") : "NOT_CONFIGURED",
      detail: integrationEnv.exchangeRate()
        ? `Provider: ${env.EXCHANGE_RATE_PROVIDER}.`
        : "No rate source configured. Cross-currency offers are marked incomplete instead of guessed.",
      lastCheckedAt: byKey.get("EXCHANGE_RATE")?.lastCheckedAt,
      lastError: byKey.get("EXCHANGE_RATE")?.lastError,
      setup: "Set EXCHANGE_RATE_PROVIDER=exchangerate_host with an API key, or fixed for the USD/AED peg.",
    },
    {
      key: "STORAGE",
      title: "File storage",
      description: "Stores customer attachments and quotation PDFs. Downloads require an authorised, expiring link.",
      status: storage?.status ?? "NEEDS_ATTENTION",
      detail:
        storageDriver === "s3"
          ? `Object storage: ${env.S3_BUCKET || "bucket not set"}${env.S3_ENDPOINT ? ` at ${env.S3_ENDPOINT}` : ""}.`
          : `Local folder: ${env.STORAGE_ROOT}. Max upload ${MAX_UPLOAD_MB} MB (also the Server Action limit).`,
      lastCheckedAt: storage?.lastCheckedAt,
      lastError: storage?.lastError,
      setup:
        storageDriver === "s3"
          ? "Private bucket; downloads use short-lived authenticated URLs. No public access."
          : "Local disk must be a persistent volume. On an ephemeral host, configure STORAGE_DRIVER=s3 instead.",
    },
    {
      key: "OCR",
      title: "Photo and scan reading",
      description: "Reads photographed lists, scanned PDFs and images.",
      status:
        env.OCR_PROVIDER === "none" ? "NOT_CONFIGURED" : (byKey.get("OCR")?.status ?? "NEEDS_ATTENTION"),
      detail:
        env.OCR_PROVIDER === "none"
          ? "Turned off. Images are attached for manual reading."
          : `Built-in OCR (Tesseract), languages: ${env.OCR_LANGUAGES}. Scanned PDFs are rendered and read page by page.`,
      lastCheckedAt: byKey.get("OCR")?.lastCheckedAt,
      setup:
        "Arabic needs OCR_LANGUAGES to include “ara”. Language data is downloaded once on first use, so the server needs internet access the first time.",
    },
  ];

  const oauthConfigured = {
    gmail: Boolean(env.GMAIL_CLIENT_ID && env.GMAIL_CLIENT_SECRET),
    microsoft: Boolean(env.MICROSOFT_CLIENT_ID && env.MICROSOFT_CLIENT_SECRET),
    zoho: Boolean(env.ZOHO_CLIENT_ID && env.ZOHO_CLIENT_SECRET),
  };

  const emailRows = [
    {
      key: "GMAIL" as const,
      title: "Gmail",
      status: gmail?.status ?? "NOT_CONFIGURED",
      account: gmail?.accountLabel ?? null,
      lastCheckedAt: gmail?.lastCheckedAt ?? null,
      lastSuccessAt: gmail?.lastSuccessAt ?? null,
      lastError: gmail?.lastError ?? null,
      scopes: "gmail.readonly, gmail.send",
      push: integrationEnv.gmailPush(),
      configured: oauthConfigured.gmail,
      provider: "gmail" as const,
    },
    {
      key: "MICROSOFT365" as const,
      title: "Microsoft 365 / Outlook",
      status: microsoft?.status ?? "NOT_CONFIGURED",
      account: microsoft?.accountLabel ?? null,
      lastCheckedAt: microsoft?.lastCheckedAt ?? null,
      lastSuccessAt: microsoft?.lastSuccessAt ?? null,
      lastError: microsoft?.lastError ?? null,
      scopes: "read-only: Mail.Read · sending is a separate optional permission",
      push: integrationEnv.graphPush(),
      configured: oauthConfigured.microsoft,
      provider: "microsoft" as const,
    },
    {
      key: "ZOHO_MAIL" as const,
      title: "Zoho Mail",
      status: byKey.get("ZOHO_MAIL")?.status ?? "NOT_CONFIGURED",
      account: byKey.get("ZOHO_MAIL")?.accountLabel ?? null,
      lastCheckedAt: byKey.get("ZOHO_MAIL")?.lastCheckedAt ?? null,
      lastSuccessAt: byKey.get("ZOHO_MAIL")?.lastSuccessAt ?? null,
      lastError: byKey.get("ZOHO_MAIL")?.lastError ?? null,
      scopes: "ZohoMail.messages.ALL, ZohoMail.accounts.READ",
      push: false,
      configured: oauthConfigured.zoho,
      provider: "zoho" as const,
    },
  ];

  return (
    <div className="space-y-6">
      <PageHeader
        title="Settings"
        description="Connections, company details, inventory policy, pricing rules, excluded contacts and staff access."
        actions={
          <div className="flex flex-wrap items-center gap-2">
            <Link href="/settings/automation" className="inline-flex h-8 items-center rounded-control border border-accent/40 bg-accent/10 px-2.5 text-xs font-medium text-accent hover:bg-accent/15">
              Automation controls
            </Link>
            <Link href="/onboarding" className="inline-flex h-8 items-center rounded-control border border-line bg-surface px-2.5 text-xs text-ink hover:bg-elevated">
            Setup checklist
            </Link>
          </div>
        }
      />

      {env.VERCEL_ENV === "preview" ? (
        <Card>
          <CardHeader title="Preview worker" description="Process queued intake, inventory and sourcing jobs for this workspace." />
          {flags.previewDrain ? <Notice tone="info">Worker run accepted. Check the job status for results.</Notice> : null}
          <form action={processPreviewJobsAction}>
            <Button type="submit">Process Preview jobs</Button>
          </form>
        </Card>
      ) : null}

      {flags.error ? <Notice tone="danger" title="Could not save">{flags.error}</Notice> : null}
      {flags.saved ? <Notice tone="ok">Settings saved.</Notice> : null}
      {flags.connected ? (
        <Notice tone="ok" title="Mailbox connected">
          {flags.mailbox ? `${flags.mailbox} is connected. ` : ""}The first mailbox scan starts in the background; new email is read automatically.
        </Notice>
      ) : null}
      {flags.sending ? (
        <Notice tone="ok" title="Email sending enabled">
          Sending permission was granted for {flags.mailbox ?? "the connected mailbox"}. Granting permission does not send a message. Argus still follows your approval and automation settings.
        </Notice>
      ) : null}
      {flags.wa === "connected" ? <Notice tone="ok">WhatsApp linked. Run a connection test to confirm it.</Notice> : null}
      {flags.sync ? <Notice tone="info" title="Mailbox check">{flags.sync}</Notice> : null}
      {flags.mailboxCheck ? <Notice tone="info" title="Mailbox delivery check">{flags.mailboxCheck}</Notice> : null}
      {flags.disconnected ? <Notice tone="info">Mailbox disconnected.</Notice> : null}
      {flags.tested ? (
        <Notice tone={flags.result?.startsWith("CONNECTED") ? "ok" : "warn"} title={`Connection test: ${flags.tested}`}>
          {flags.result?.replace(/^[A-Z_]+:\s*/, "")}
        </Notice>
      ) : null}

      <section id="whatsapp" className="space-y-3">
        <h2 className="text-sm font-semibold text-ink">WhatsApp Business</h2>
        <p className="text-xs text-muted">
          Connect this company&apos;s own WhatsApp Business number with Meta&apos;s Embedded Signup. Credentials are stored
          encrypted for this company only.
        </p>
        <Card>
          <div className="flex items-start justify-between gap-3 border-b border-line px-4 py-3">
            <div>
              <h3 className="text-sm font-semibold text-ink">Connection</h3>
              <p className="mt-0.5 text-[11px] text-muted">
                Receives customer messages and attachments on the connected business number.
              </p>
            </div>
            <Badge tone={statusTone(whatsapp?.status ?? "NOT_CONFIGURED")} dot>
              {INTEGRATION_STATUS_LABELS[whatsapp?.status ?? "NOT_CONFIGURED"] ?? whatsapp?.status}
            </Badge>
          </div>

          {!waSignup.configured ? (
            <div className="px-4 py-3">
              <Notice tone="warn" title="Meta app setup is incomplete">
                The platform administrator must set {waSignup.missing.join(", ")} before WhatsApp can be connected. The rest of
                the workspace keeps working without it.
              </Notice>
            </div>
          ) : (
            <WhatsAppConnect
              connected={Boolean(whatsapp?.connected)}
              businessName={whatsapp?.businessName ?? null}
              phoneNumber={whatsapp?.phoneNumber ?? null}
              status={whatsapp?.status ?? "NOT_CONFIGURED"}
              lastError={whatsapp?.lastError ?? null}
              lastCheckedAt={whatsapp?.lastCheckedAt ?? null}
              timeZone={tz}
            />
          )}

          <div className="border-t border-line px-4 py-3 text-[11px] text-muted">
            <p>
              Webhook URL: <code className="rounded bg-elevated px-1">{env.APP_URL.replace(/\/$/, "")}/api/webhooks/whatsapp</code>
            </p>
            <p className="mt-1">
              Verify token is configured ({env.WHATSAPP_VERIFY_TOKEN ? "set" : "missing"}). Subscribe to the <code>messages</code>{" "}
              field for this WABA.
            </p>
            <p className="mt-1">
              Business-initiated messages outside Meta&apos;s 24-hour service window need an approved template; free-form sends are
              reported as rejected rather than retried silently.
            </p>
          </div>
        </Card>
      </section>

      <section id="email" className="space-y-3">
        <h2 className="text-sm font-semibold text-ink">Email intake</h2>
        <p className="text-xs text-muted">
          New enquiries are read automatically. Push notifications are used where configured; otherwise the worker polls with a
          persistent cursor, so messages are not re-read or missed.
        </p>
        <p className="text-[11px] text-muted">
          Connect through Google or Microsoft. Argus does not receive your password. Read access and permission to send
          are granted separately. Sign in to the mailbox itself, not to an unrelated personal account.
        </p>
        {!splitMailboxes && connectedMailbox ? (
          <Card>
            <div className="grid gap-2 px-4 py-3 text-xs text-soft sm:grid-cols-3">
              <p>
                <span className="text-muted">Connected mailbox:</span> {connectedMailbox}
              </p>
              <p>
                <span className="text-muted">Mode:</span>{" "}
                {emailState.mode === "push" ? "Push notifications" : "Scheduled polling"}
              </p>
              <p>
                <span className="text-muted">Last successful sync:</span>{" "}
                {emailState.lastSuccessAt ? timeAgo(new Date(emailState.lastSuccessAt), tz) : "Never"}
              </p>
              <p>
                <span className="text-muted">Last attempt:</span>{" "}
                {emailState.lastSyncAt ? formatDateTime(new Date(emailState.lastSyncAt), tz) : "—"}
              </p>
              <p>
                <span className="text-muted">Poll interval:</span> {Math.round(env.EMAIL_POLL_INTERVAL_MS / 1000)}s
              </p>
              <p>
                <span className="text-muted">Last error:</span> {emailState.lastError ?? "none"}
              </p>
            </div>
          </Card>
        ) : null}

        <Card>
          <CardHeader
            title="Sales and Procurement mailboxes"
            description="When configured, each mailbox has its own identity, authentication and poll cursor. Sends are bound to the role and never use the other mailbox."
          />
          <div className="grid gap-3 px-4 py-3 text-xs text-soft">
            <p className="text-muted">
              Split mode: {splitMailboxes ? "enabled" : "off"}. Add a separate Gmail or Outlook account for each role.
              Enter the intended Gmail address before signing in. Check the connected address before enabling sending.
            </p>
            {(["SALES", "PROCUREMENT"] as const).map((role) => {
              const state = mailboxByRole.get(role);
              const row = state?.row;
              const deliveryCheck = row && state?.connected ? createMailboxDeliveryCheckPreview(row, user.id) : null;
              const label = role === "SALES" ? "Sales" : "Procurement";
              const purpose = role === "SALES"
                ? "Receives customer enquiries and replies. Sends customer quotes and invoices."
                : "Handles supplier mail: requests quotes, negotiates, and sends approved purchase orders.";
              const boundProvider = mailboxProviders.find(({ key }) => key === row?.provider);
              const canChooseProvider = !row || row.status === "DISCONNECTED";
              const providerControls = mailboxProviders.filter(({ key, available }) =>
                (available && (canChooseProvider || key === row?.provider)) || (key === "GMAIL" && canChooseProvider),
              );
              const statusLabel = state?.connected
                ? "connected"
                : row?.status === "DISCONNECTED" ? "disconnected" : row ? "needs attention" : "not configured";
              return (
                <div key={role} className="rounded-control border border-line bg-surface/60 px-3 py-2.5">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="font-medium text-ink">{label} mailbox</span>
                    <Badge tone={state?.connected ? "ok" : row ? "warn" : "neutral"} dot>{statusLabel}</Badge>
                  </div>
                  <p className="mt-1 text-[11px] text-muted">{purpose}</p>
                  <p className="mt-1 text-ink">
                    <span className="text-muted">{state?.connected ? "Connected address:" : "Previous address:"}</span>{" "}
                    {row?.address || "Not set"}{boundProvider && row?.address ? " (" + boundProvider.label + ")" : ""}
                  </p>
                  <p className="mt-1 text-[11px] text-muted">
                    Last successful sync: {row?.lastSuccessAt ? timeAgo(row.lastSuccessAt, tz) : "never"}.
                    {row?.lastSyncAt ? " Last attempt: " + formatDateTime(row.lastSyncAt, tz) : ""}
                  </p>
                  {row?.lastError ? <p className="mt-1 text-[11px] text-warn">{row.lastError}</p> : null}
                  {row?.status === "CONNECTED" && !state?.connected ? (
                    <p className="mt-1 text-[11px] text-warn">Reconnect this mailbox to verify its address and restore access.</p>
                  ) : null}
                  {state?.connected ? (
                    <p className="mt-1 text-[11px] text-muted">
                      {state.sendingEnabled ? "Sending permission granted." : "Read access only. Sending permission is not granted."}
                    </p>
                  ) : null}
                  <div className="mt-2 flex flex-wrap items-center gap-3">
                    {providerControls.map(({ key, label: providerLabel, route, available }) => {
                      const startHref = "/api/integrations/" + route + "/start";
                      if (key === "GMAIL" && canChooseProvider) {
                        return (
                          <form key={key} action={startHref} method="get" className="flex flex-wrap items-end gap-2">
                            <input type="hidden" name="mailbox" value={role} />
                            <label className="text-[11px] text-muted">
                              {label} Gmail address
                              <input
                                type="email"
                                name="expected_email"
                                required
                                disabled={!available}
                                autoComplete="off"
                                placeholder={role === "SALES" ? "sales@company.com" : "procurement@company.com"}
                                className="mt-1 block rounded-control border border-line bg-bg px-2 py-1 text-xs text-ink"
                              />
                            </label>
                            <Button size="sm" type="submit" disabled={!available}>Add {label} Gmail</Button>
                          </form>
                        );
                      }
                      const expected = key === "GMAIL" && row ? "&expected_email=" + encodeURIComponent(row.address) : "";
                      return (
                        <a
                          key={key}
                          className="text-xs font-medium text-ink underline underline-offset-2"
                          href={startHref + "?mailbox=" + role + expected}
                        >
                          {canChooseProvider ? "Add" : "Reconnect"} {label} {providerLabel}
                        </a>
                      );
                    })}
                    {boundProvider?.available && row && state?.connected && !state.sendingEnabled ? (
                      <a
                        className="text-xs font-medium text-ink underline underline-offset-2"
                        href={"/api/integrations/" + boundProvider.route + "/start?mailbox=" + role +
                          "&intent=send&login_hint=" + encodeURIComponent(row.address) +
                          (boundProvider.key === "GMAIL" ? "&expected_email=" + encodeURIComponent(row.address) : "")}
                      >
                        Enable {label} sending
                      </a>
                    ) : null}
                    {row && row.status !== "DISCONNECTED" ? (
                      <form action={disconnectMailboxConnectionAction}>
                        <input type="hidden" name="role" value={role} />
                        <Button size="sm" type="submit">Disconnect {label} mailbox</Button>
                      </form>
                    ) : null}
                  </div>
                  {deliveryCheck ? (
                    <details className="mt-3 border-t border-line pt-2">
                      <summary className="cursor-pointer font-medium text-ink">Mailbox delivery check</summary>
                      <div className="space-y-1 py-2 text-muted">
                        <p>From: {deliveryCheck.address}</p>
                        <p>To: {deliveryCheck.address}</p>
                        <p>Subject: {deliveryCheck.subject}</p>
                        <p>{deliveryCheck.body}</p>
                        <p>One message to this same mailbox only. The provider can accept it without confirming delivery.</p>
                      </div>
                      <form action={sendMailboxDeliveryCheckAction}>
                        <input type="hidden" name="role" value={role} />
                        <input type="hidden" name="previewToken" value={deliveryCheck.token} />
                        <Button size="sm" type="submit">Send one check to this mailbox</Button>
                      </form>
                    </details>
                  ) : null}
                </div>
              );
            })}
            {!mailboxProviders.some(({ available }) => available) ? (
              <p className="text-warn">Gmail and Outlook sign-in are unavailable until the platform administrator configures an email provider.</p>
            ) : !mailboxProviders[0].available ? (
              <p className="text-warn">Gmail sign-in is unavailable until the platform administrator configures Google Workspace or Gmail OAuth.</p>
            ) : null}
            <p className="text-muted">
              Connecting either role enables split mode. One mailbox is not enough to run the full workflow: connect both and enable sending for each.
              A missing or disconnected role never falls back to another address.
            </p>
          </div>
        </Card>

        {splitMailboxes ? (
          <div className="flex flex-wrap items-center gap-3 text-xs text-muted">
            <span>Single-mailbox Outlook, Gmail, and Zoho settings are inactive in split mode.</span>
            {Array.from(mailboxByRole.values()).some((state) => state.connected) ? (
              <form action={syncEmailNowAction}>
                <Button size="sm">Check split mailboxes now</Button>
              </form>
            ) : null}
          </div>
        ) : (
        <div className="grid gap-3 lg:grid-cols-2">
          {emailRows.map((row) => (
            <Card key={row.key} className="flex flex-col">
              <div className="flex items-start justify-between gap-3 border-b border-line px-4 py-3">
                <div>
                  <h3 className="text-sm font-semibold text-ink">{row.title}</h3>
                  <p className="mt-0.5 text-[11px] text-muted">Scopes requested: {row.scopes}.</p>
                </div>
                <Badge tone={healthByKey.get(row.key)?.tone ?? statusTone(row.status)} dot>
                  {healthByKey.get(row.key)?.labelText ?? INTEGRATION_STATUS_LABELS[row.status] ?? row.status}
                </Badge>
              </div>
              <div className="flex-1 space-y-2 px-4 py-3">
                <p className="text-xs text-soft">{row.account ?? "No mailbox connected."}</p>
                <p className="text-[11px] text-muted">
                  {row.push
                    ? "Push notifications are configured; the worker also polls as a fallback."
                    : "Push notifications are not configured for this mailbox, so the worker polls on a schedule."}
                </p>
                <p className="text-[11px] text-muted">
                  Last successful sync: {row.lastSuccessAt ? timeAgo(row.lastSuccessAt, tz) : "never"}
                </p>
                {row.lastError ? <p className="text-[11px] text-warn">{row.lastError}</p> : null}
              </div>
              <div className="flex flex-wrap items-center gap-2 border-t border-line px-4 py-2.5">
                <form action={testIntegrationAction}>
                  <input type="hidden" name="key" value={row.key} />
                  <Button size="sm">Test connection</Button>
                </form>
                {row.configured ? (
                  row.provider === "gmail" ? (
                    <a
                      href="/api/integrations/gmail/start"
                      className="inline-flex h-8 items-center rounded-control border border-line bg-surface px-2.5 text-xs text-ink hover:bg-elevated"
                    >
                      {healthByKey.get(row.key)?.state === "VERIFIED" ? "Reconnect Gmail" : "Connect Gmail"}
                    </a>
                  ) : row.provider === "zoho" ? (
                    <a
                      href="/api/integrations/zoho/start"
                      className="inline-flex h-8 items-center rounded-control border border-line bg-surface px-2.5 text-xs text-ink hover:bg-elevated"
                    >
                      {healthByKey.get(row.key)?.state === "VERIFIED" ? "Reconnect Zoho Mail" : "Connect Zoho Mail"}
                    </a>
                  ) : (
                    <a
                      href="/api/integrations/microsoft/start"
                      className="inline-flex h-8 items-center rounded-control border border-line bg-surface px-2.5 text-xs text-ink hover:bg-elevated"
                    >
                      {healthByKey.get(row.key)?.state === "VERIFIED" ? "Reconnect Microsoft Outlook" : "Connect Microsoft Outlook"}
                    </a>
                  )
                ) : (
                  <span className="text-[11px] text-muted">
                    OAuth client not configured ({row.provider === "gmail" ? "GMAIL_CLIENT_ID" : row.provider === "zoho" ? "ZOHO_CLIENT_ID" : "MICROSOFT_CLIENT_ID"}).
                  </span>
                )}
                {row.status === "CONNECTED" ? (
                  <>
                    <form action={syncEmailNowAction}>
                      <Button size="sm">Check now</Button>
                    </form>
                    <form action={disconnectEmailAction}>
                      <input type="hidden" name="provider" value={row.provider} />
                      <Button size="sm" variant="danger">Disconnect</Button>
                    </form>
                  </>
                ) : null}
              </div>
            </Card>
          ))}
        </div>
        )}

        {!splitMailboxes && microsoftState.connected ? (
          <Card>
            <div className="flex items-start justify-between gap-3 border-b border-line px-4 py-3">
              <div>
                <h3 className="text-sm font-semibold text-ink">Outlook mailbox health</h3>
                <p className="mt-0.5 text-[11px] text-muted">
                  {microsoftState.accountEmail ?? "Mailbox address unavailable"}
                  {microsoftState.displayName ? ` · ${microsoftState.displayName}` : ""}
                </p>
              </div>
              <Badge tone={statusTone(microsoftState.status)} dot>
                {INTEGRATION_STATUS_LABELS[microsoftState.status] ?? microsoftState.status}
              </Badge>
            </div>
            <div className="grid gap-2 px-4 py-3 text-xs text-soft sm:grid-cols-3">
              <p>
                <span className="text-muted">Connection:</span>{" "}
                {microsoftState.mailboxMode === "user" ? "Your own mailbox" : "Shared mailbox"}
              </p>
              <p>
                <span className="text-muted">Monitored folder:</span> {microsoftState.folder}
              </p>
              <p>
                <span className="text-muted">First scan:</span>{" "}
                {microsoftState.initialSyncCompleted ? "Complete" : "In progress"} · last {microsoftState.initialSyncDays} days
              </p>
              <p>
                <span className="text-muted">Automatic sync:</span> {microsoftSyncState.autoSyncEnabled ? "On" : "Paused"}
              </p>
              <p>
                <span className="text-muted">Push notifications:</span>{" "}
                {microsoftSyncState.pushStatus === "ACTIVE"
                  ? "Active"
                  : microsoftSyncState.pushStatus === "FAILED"
                    ? "Unavailable — polling continues"
                    : "Not configured — polling continues"}
              </p>
              <p>
                <span className="text-muted">Email sending:</span>{" "}
                {microsoftState.sendingEnabled ? "Enabled (still requires approval)" : "Read-only"}
              </p>
              <p>
                <span className="text-muted">Emails received:</span> {emailMessageCount}
              </p>
              <p>
                <span className="text-muted">Enquiries from email:</span> {emailEnquiries}
              </p>
              <p>
                <span className="text-muted">Supplier replies matched:</span> {emailSupplierReplies}
              </p>
              <p>
                <span className="text-muted">Messages ignored:</span> {emailIgnored}
              </p>
              <p>
                <span className="text-muted">Attachments needing review:</span> {attachmentsReview}
              </p>
              <p>
                <span className="text-muted">Last scan:</span>{" "}
                {microsoftSyncState.stats.messagesScanned ?? 0} message(s),{" "}
                {microsoftSyncState.stats.attachmentsProcessed ?? 0} attachment(s)
              </p>
              <p>
                <span className="text-muted">Last successful sync:</span>{" "}
                {microsoftSyncState.lastSuccessAt ? timeAgo(new Date(microsoftSyncState.lastSuccessAt), tz) : "Never"}
              </p>
              <p>
                <span className="text-muted">Last error:</span> {microsoftSyncState.lastError ?? "none"}
              </p>
            </div>
            <div className="border-t border-line px-4 py-3">
              <form action={saveOutlookPreferencesAction} className="flex flex-wrap items-end gap-3">
                <label className="text-[11px] text-muted">
                  Monitored folder
                  <input name="folder" defaultValue={microsoftState.folder} className={`${inputClass} mt-1 w-36`} />
                </label>
                <label className="text-[11px] text-muted">
                  First scan (days)
                  <input
                    type="number"
                    min={1}
                    max={365}
                    name="initialSyncDays"
                    defaultValue={microsoftState.initialSyncDays}
                    className={`${inputClass} mt-1 w-24`}
                  />
                </label>
                <label className="flex items-center gap-2 pb-2 text-xs text-soft">
                  <input
                    type="checkbox"
                    name="autoSyncEnabled"
                    defaultChecked={microsoftSyncState.autoSyncEnabled}
                    className="h-4 w-4"
                  />
                  Read new email automatically
                </label>
                <Button size="sm">Save</Button>
              </form>
              {!microsoftState.sendingEnabled ? (
                <div className="mt-3 rounded-control border border-line bg-elevated px-3 py-2 text-[11px] text-muted">
                  Sending is off. Supplier RFQs can be prepared but not emailed until you{" "}
                  <a className="text-accent underline" href="/api/integrations/microsoft/start?intent=send">
                    enable email sending
                  </a>{" "}
                  with a separate Microsoft permission. Approval is still required before any supplier email is sent.
                </div>
              ) : null}
            </div>
          </Card>
        ) : null}

        <div className="grid gap-3 lg:grid-cols-2">
          <Card>
            <CardHeader title="Which emails are read?" description="Intake is limited to the connected mailbox." />
            <div className="space-y-2 px-4 py-3 text-xs text-soft">
              <p>
                Gmail search filter:{" "}
                <code className="rounded bg-elevated px-1">{env.EMAIL_FILTER || "no filter — the whole inbox"}</code>
              </p>
              <p>
                Outlook folder: <code className="rounded bg-elevated px-1">{env.EMAIL_FOLDER}</code>
              </p>
              <p className="text-[11px] text-muted">
                A search filter narrows what is read afterwards; it does not narrow the OAuth permission granted to the app. The
                permission itself is the limit. A dedicated enquiries mailbox (or forwarding to one) is the cleanest arrangement when
                personal mail shares the inbox.
              </p>
            </div>
          </Card>
          <Card>
            <CardHeader title="Forwarding alternative" description="If you prefer not to connect a mailbox." />
            <div className="space-y-2 px-4 py-3 text-xs text-soft">
              <p>
                A forwarding service can POST to{" "}
                <code className="rounded bg-elevated px-1">/api/webhooks/inbound-email</code> with the{" "}
                <code className="rounded bg-elevated px-1">x-inbound-secret</code> header.
              </p>
              <p className="text-[11px] text-muted">
                Forwarded messages go through exactly the same classification, exclusion and extraction pipeline.
              </p>
            </div>
          </Card>
        </div>
      </section>

      <section id="procurement" className="space-y-3">
        <h2 className="text-sm font-semibold text-ink">Procurement setup</h2>
        <p className="text-xs text-muted">
          This section shows the configured supplier mailbox and which procurement actions may run without a
          click. It reuses the company mailbox and the procurement automation policy.
        </p>

        <div className="grid gap-3 lg:grid-cols-2">
          <Card>
            <CardHeader title="Company mailbox and sender" description="Supplier email is read and sent through this mailbox." />
            <div className="grid gap-2 px-4 py-3 text-xs text-soft sm:grid-cols-2">
              <p>
                <span className="text-muted">Connected mailbox:</span> {supplierMailboxName ?? "Not connected"}
              </p>
              <p>
                <span className="text-muted">Mailbox address:</span> {supplierMailboxAddress ?? "Not known"}
              </p>
              <p>
                <span className="text-muted">Supplier emails send from:</span> {supplierSendAddress ?? "Not set"}
              </p>
              <p>
                <span className="text-muted">Sending status:</span>{" "}
                <Badge tone={supplierSendingReady ? "ok" : "warn"}>
                  {supplierSendingReady ? "Sending configured" : "Sending not configured"}
                </Badge>
              </p>
            </div>
          </Card>

          <Card>
            <CardHeader title="What still needs setup" description="Plain checks before the first supplier message." />
            <ul className="space-y-2 px-4 py-3 text-xs text-soft">
              <li className="flex items-start gap-2">
                <Badge tone={supplierMailboxName ? "ok" : "warn"}>{supplierMailboxName ? "Done" : "Needed"}</Badge>
                <span>
                  {supplierMailboxName
                    ? "A supplier mailbox is connected (" + supplierMailboxName + ")."
                    : splitMailboxes
                      ? "Connect the Procurement mailbox in Email intake above."
                      : "Connect a company mailbox in Email intake above."}
                </span>
              </li>
              <li className="flex items-start gap-2">
                <Badge tone={supplierSendAddress ? "ok" : "warn"}>{supplierSendAddress ? "Done" : "Needed"}</Badge>
                <span>
                  {supplierSendAddress
                    ? `Supplier emails will show ${supplierSendAddress} as the sender.`
                    : splitMailboxes ? "Connect Procurement to verify its sender address." : "Add the company email address in Company details, or set COMPANY_EMAIL_FROM."}
                </span>
              </li>
              <li className="flex items-start gap-2">
                <Badge tone={supplierSendingReady ? "ok" : "warn"}>{supplierSendingReady ? "Done" : "Needed"}</Badge>
                <span>
                  {supplierSendingReady
                    ? "This confirms setup only, not provider acceptance or delivery. Supplier messages still follow your approval policy."
                    : (splitMailboxes ? Boolean(procurement?.connected) : connectedMailbox === "Microsoft 365")
                      ? "Enable sending for the connected mailbox. Supplier messages can be prepared but not sent until then."
                      : "Connect a mailbox above before supplier email can be sent."}
                </span>
              </li>
              <li className="flex items-start gap-2">
                <Badge tone={automationPolicy.autoCounteroffer ? "ok" : "neutral"}>
                  {automationPolicy.autoCounteroffer ? "On" : "Off"}
                </Badge>
                <span>
                  {automationPolicy.autoCounteroffer
                    ? `One counteroffer is sent automatically with a ${automationPolicy.counterofferDiscountPct}% discount target.`
                    : "Automatic counteroffers are off. You approve each counteroffer."}
                </span>
              </li>
              <li className="flex items-start gap-2">
                <Badge tone={automationPolicy.autoIndependentOutreach ? "ok" : "neutral"}>
                  {automationPolicy.autoIndependentOutreach ? "On" : "Off"}
                </Badge>
                <span>
                  {automationPolicy.autoIndependentOutreach
                    ? `Independent price checks are sent automatically to up to ${automationPolicy.maxIndependentSuppliers} supplier(s).`
                    : "Independent price checks are prepared but not sent automatically."}
                </span>
              </li>
              <li className="flex items-start gap-2">
                <Badge tone={automationPolicy.autoVerbalConfirmation ? "ok" : "neutral"}>
                  {automationPolicy.autoVerbalConfirmation ? "On" : "Off"}
                </Badge>
                <span>
                  {automationPolicy.autoVerbalConfirmation
                    ? "A written confirmation request is sent automatically after a verbal deal is recorded."
                    : "Written confirmation requests are prepared but you send each one."}
                </span>
              </li>
            </ul>
          </Card>
        </div>

        <Card>
          <CardHeader title="Forwarding credential" description="Owner-only credential for forwarding buyer or supplier email into this workspace." />
          <div className="grid gap-2 px-4 py-3 text-xs text-soft sm:grid-cols-2">
            <p>
              <span className="text-muted">Status:</span>{" "}
              <Badge tone={statusTone(forwardingIntegration?.status ?? "NOT_CONFIGURED")}>
                {INTEGRATION_STATUS_LABELS[forwardingIntegration?.status ?? "NOT_CONFIGURED"] ?? forwardingIntegration?.status ?? "Not configured"}
              </Badge>
            </p>
            <p>
              <span className="text-muted">Stored secret:</span>{" "}
              {forwardingIntegration?.status === "CONNECTED" ? "Configured (value hidden)" : "None"}
            </p>
          </div>
          <ForwardingCredentialManager status={forwardingIntegration?.status ?? "NOT_CONFIGURED"} />
          <p className="px-4 pb-3 text-[11px] text-muted">
            The new value is shown once in this browser. It is not placed in the address bar or logs. Rotation immediately invalidates the previous value.
          </p>
        </Card>

        <Card>
          <CardHeader
            title="Automatic actions"
            description="These settings use the existing procurement policy. Approval is still required for anything not listed here."
          />
          <form action={saveProcurementAutomationAction} className="grid gap-4 px-4 py-4 sm:grid-cols-2">
            <label className="flex items-start gap-2.5 rounded-lg border border-line bg-elevated px-3 py-3 text-xs leading-relaxed text-soft">
              <input
                type="checkbox"
                name="autoCounteroffer"
                defaultChecked={automationPolicy.autoCounteroffer}
                className="mt-0.5 h-4 w-4 shrink-0 accent-accent"
              />
              <span>
                <span className="block font-semibold text-ink">Send one counteroffer automatically</span>
                The counteroffer uses the discount target below and stays in the supplier thread.
              </span>
            </label>
            <label className="block text-xs text-soft">
              Counteroffer discount target (%)
              <input
                name="counterofferDiscountPct"
                type="number"
                min={0}
                max={30}
                defaultValue={automationPolicy.counterofferDiscountPct}
                className={`${inputClass} mt-1 tabular`}
              />
            </label>
            <label className="flex items-start gap-2.5 rounded-lg border border-line bg-elevated px-3 py-3 text-xs leading-relaxed text-soft">
              <input
                type="checkbox"
                name="autoIndependentOutreach"
                defaultChecked={automationPolicy.autoIndependentOutreach}
                className="mt-0.5 h-4 w-4 shrink-0 accent-accent"
              />
              <span>
                <span className="block font-semibold text-ink">Send independent price checks automatically</span>
                Ask other verified suppliers for a comparable price without a click.
              </span>
            </label>
            <label className="block text-xs text-soft">
              Maximum independent suppliers
              <input
                name="maxIndependentSuppliers"
                type="number"
                min={1}
                max={5}
                defaultValue={automationPolicy.maxIndependentSuppliers}
                className={`${inputClass} mt-1 tabular`}
              />
            </label>
            <label className="flex items-start gap-2.5 rounded-lg border border-line bg-elevated px-3 py-3 text-xs leading-relaxed text-soft sm:col-span-2">
              <input
                type="checkbox"
                name="autoVerbalConfirmation"
                defaultChecked={automationPolicy.autoVerbalConfirmation}
                className="mt-0.5 h-4 w-4 shrink-0 accent-accent"
              />
              <span>
                <span className="block font-semibold text-ink">Request written confirmation automatically</span>
                After a verbal deal is recorded, ask the verified supplier to confirm the terms in writing.
              </span>
            </label>
            <div className="sm:col-span-2">
              <Button size="sm" variant="primary">
                Save procurement setup
              </Button>
            </div>
          </form>
        </Card>
      </section>

      <section id="verified-outreach" className="space-y-3">
        <Card>
          <CardHeader title="Verified supplier outreach authorization" description="Separate owner permission for nonbinding price requests, optional preliminary clarification and negotiation only. Existing automatic actions never enable this permission." />
          <div className="space-y-3 px-4 py-3 text-xs text-soft">
            <p><strong>{verifiedOutreachActive ? "Owner authorization active" : "Disabled"}</strong>{verifiedOutreachActive&&verifiedPolicy.success ? " until "+formatDateTime(verifiedPolicy.data.expiresAt,tz) : ""}. Actual sends still depend on current verified recipient, mailbox, source, case grant and budgets.</p>
            <p>Customer quotations, purchase orders and commitments still require independent approvals. This permission does not raise AI spending limits.</p>
            {verifiedOutreachActive&&verifiedPolicy.success ? <p>Authorized limits: {verifiedPolicy.data.maxRecipientsPerEnquiry} recipients per enquiry, {verifiedPolicy.data.maxSendsPerEnquiry} sends per enquiry, {verifiedPolicy.data.maxSendsPerDay} sends per day.</p> : null}
          </div>
          <form action={saveVerifiedOutreachPolicyAction} className="grid gap-3 px-4 py-4 sm:grid-cols-2">
            <input type="hidden" name="mode" value="enable" />
            <label className="block text-xs text-soft sm:col-span-2">Exact Procurement mailbox
              <select className={inputClass} name="mailboxConnectionId" required defaultValue="">
                <option value="" disabled>Choose the verified mailbox</option>
                {verifiedProcurementMailbox ? <option value={verifiedProcurementMailbox.id}>{verifiedProcurementMailbox.address}</option> : null}
              </select>
            </label>
            <label className="block text-xs text-soft">Recipients per enquiry
              <input className={inputClass} type="number" min={1} max={12} name="maxRecipientsPerEnquiry" defaultValue={3} required />
            </label>
            <label className="block text-xs text-soft">Sends per enquiry
              <input className={inputClass} type="number" min={1} max={48} name="maxSendsPerEnquiry" defaultValue={6} required />
            </label>
            <label className="block text-xs text-soft">Sends per day (UTC)
              <input className={inputClass} type="number" min={1} max={1000} name="maxSendsPerDay" defaultValue={30} required />
            </label>
            <label className="block text-xs text-soft">Authorization days
              <input className={inputClass} type="number" min={1} max={30} name="validDays" defaultValue={7} required />
            </label>
            <label className="flex items-start gap-2 text-xs text-soft sm:col-span-2"><input type="checkbox" name="preliminaryOptions" value="yes" className="mt-1" /> Also allow Argus to ask verified suppliers for nonbinding product options and missing details before stock or specifications are confirmed, without making a purchase or price commitment. The same sending limits apply.</label>
            <label className="flex items-start gap-2 text-xs text-soft sm:col-span-2"><input type="checkbox" name="negotiation" value="yes" className="mt-1" /> Also permit nonbinding negotiation messages within these limits, approved negotiation hours and round limits.</label>
            <label className="flex items-start gap-2 text-xs text-soft sm:col-span-2"><input type="checkbox" name="reminder" value="yes" className="mt-1" /> Also permit exactly one nonbinding reminder to each verified supplier RFQ thread if that supplier has not responded, within the same sending limits and authorization duration.</label>
            <label className="block text-xs text-soft sm:col-span-2">Wait hours before an unanswered RFQ reminder (choose 1–12 only if reminders are authorized)<input className={inputClass} name="reminderDelayHours" type="number" min={1} max={12}/></label>
            <label className="flex items-start gap-2 text-xs text-soft sm:col-span-2"><input type="checkbox" name="activateSupplierAutomation" value="yes" className="mt-1" /> Start automatic supplier RFQs using this exact authorization. If negotiation or reminders are selected, enable only the selected supplier follow-up actions. This does not resume a paused company or release customer quotations or purchases.</label>
            <label className="flex items-start gap-2 rounded-lg border border-line p-3 text-xs text-ink sm:col-span-2"><input type="checkbox" name="confirm" value="yes" required className="mt-1" /> I authorize Argus to send nonbinding requests for quotations from this exact mailbox to eligible verified supplier contacts, within the selected limits and duration. I can revoke this permission at any time.</label>
            <div className="sm:col-span-2"><Button variant="primary" size="sm" disabled={!verifiedProcurementMailbox}>Authorize bounded nonbinding outreach</Button></div>
          </form>
          <form action={saveVerifiedOutreachPolicyAction} className="px-4 pb-4">
            <input type="hidden" name="mode" value="revoke" />
            <Button variant="secondary" size="sm">Revoke verified outreach authorization</Button>
            <p className="mt-2 text-xs text-muted">Revocation invalidates earlier case grants before new dispatch; it cannot recall mail already accepted by a provider.</p>
          </form>
        </Card>
      </section>

      <section id="integrations" className="space-y-3">
        <h2 className="text-sm font-semibold text-ink">Other connections</h2>
        <p className="text-xs text-muted">
          A connection is only shown as connected after a real provider request succeeds. Saving a key alone never marks it active.
        </p>
        <div className="grid gap-3 lg:grid-cols-2">
          {rows.map((row) => (
            <Card key={row.key} className="flex flex-col">
              <div className="flex items-start justify-between gap-3 border-b border-line px-4 py-3">
                <div>
                  <h3 className="text-sm font-semibold text-ink">{row.title}</h3>
                  <p className="mt-0.5 text-[11px] text-muted">{row.description}</p>
                </div>
                <Badge tone={healthByKey.get(row.key)?.tone ?? statusTone(row.status)} dot>
                  {healthByKey.get(row.key)?.labelText ?? INTEGRATION_STATUS_LABELS[row.status] ?? row.status}
                </Badge>
              </div>
              <div className="flex-1 space-y-2 px-4 py-3">
                <p className="text-[11px] text-muted">
                  {row.lastCheckedAt ? `Last checked ${timeAgo(row.lastCheckedAt, tz)}.` : "Never tested."}
                </p>
                {row.lastError ? <p className="text-[11px] text-warn">{row.lastError}</p> : null}
              </div>
              <div className="flex flex-wrap items-center gap-2 border-t border-line px-4 py-2.5">
                <form action={testIntegrationAction}>
                  <input type="hidden" name="key" value={row.key} />
                  <Button size="sm">Test connection</Button>
                </form>
              </div>
            </Card>
          ))}
        </div>
      </section>

      <section id="company" className="space-y-3">
        <h2 className="text-sm font-semibold text-ink">Company, inventory policy and quotation defaults</h2>
        <Card>
          <form action={saveOrganizationAction} className="grid gap-3 px-4 py-4 sm:grid-cols-3">
            <label className="block text-xs text-soft sm:col-span-2">
              Trading name
              <input name="name" defaultValue={org?.name ?? ""} placeholder="Your registered trading name" className={`${inputClass} mt-1`} />
            </label>
            <label className="block text-xs text-soft">
              Legal name
              <input name="legalName" defaultValue={org?.legalName ?? ""} className={`${inputClass} mt-1`} />
            </label>
            <label className="block text-xs text-soft">
              TRN
              <input name="taxRegistrationNumber" defaultValue={org?.taxRegistrationNumber ?? ""} className={`${inputClass} mt-1`} />
            </label>
            <label className="block text-xs text-soft">
              Email
              <input name="email" defaultValue={org?.email ?? ""} className={`${inputClass} mt-1`} />
            </label>
            <label className="block text-xs text-soft">
              Phone
              <input name="phone" defaultValue={org?.phone ?? ""} className={`${inputClass} mt-1`} />
            </label>
            <label className="block text-xs text-soft">
              Owner WhatsApp for alerts
              <input name="ownerWhatsappNumber" defaultValue={org?.ownerWhatsappNumber ?? ""} placeholder="+971501234567" className={`${inputClass} mt-1`} />
            </label>
            <label className="flex items-center gap-2 pt-5 text-xs text-soft">
              <input type="checkbox" name="whatsappApprovalAlerts" defaultChecked={org?.whatsappApprovalAlerts ?? false} />
              Send approval alerts on WhatsApp (Meta rules still apply)
            </label>
            <label className="block text-xs text-soft sm:col-span-2">
              Address
              <input name="address" defaultValue={org?.address ?? ""} className={`${inputClass} mt-1`} />
            </label>
            <label className="block text-xs text-soft">
              Website
              <input name="website" defaultValue={org?.website ?? ""} className={`${inputClass} mt-1`} />
            </label>
            <label className="block text-xs text-soft">
              Default currency
              <input name="defaultCurrency" defaultValue={org?.defaultCurrency ?? "AED"} maxLength={3} className={`${inputClass} mt-1`} />
            </label>
            <label className="block text-xs text-soft">
              Time zone
              <select name="timezone" defaultValue={org?.timezone ?? "Asia/Dubai"} className={`${inputClass} mt-1`}>
                {TIMEZONE_OPTIONS.map((option) => (
                  <option key={option.value} value={option.value}>
                    {option.label}
                  </option>
                ))}
              </select>
            </label>
            <label className="block text-xs text-soft">
              Quotation validity (days)
              <input name="quotationValidityDays" type="number" min={1} defaultValue={org?.quotationValidityDays ?? 14} className={`${inputClass} mt-1 tabular`} />
            </label>
            <label className="block text-xs text-soft">
              Inventory policy
              <select name="inventoryMode" defaultValue={org?.inventoryMode ?? "STOCK_FIRST"} className={`${inputClass} mt-1`}>
                <option value="STOCK_FIRST">Check stock first, then source the shortage</option>
                <option value="SOURCING_FIRST">Sourcing-first (the company mostly outsources goods)</option>
              </select>
            </label>
            <label className="flex items-center gap-2 pt-5 text-xs text-soft">
              <input type="checkbox" name="taxEnabled" defaultChecked={org?.taxEnabled ?? false} />
              Apply tax on customer quotations
            </label>
            <label className="flex items-center gap-2 pt-5 text-xs text-soft">
              <input type="checkbox" name="taxInLandedCost" defaultChecked={org?.taxInLandedCost ?? false} />
              Include supplier tax in landed cost
            </label>
            <label className="block text-xs text-soft">
              Tax label
              <input name="taxLabel" defaultValue={org?.taxLabel ?? "VAT"} className={`${inputClass} mt-1`} />
            </label>
            <label className="block text-xs text-soft">
              Tax rate (%)
              <input name="taxRatePct" type="number" step="0.01" defaultValue={org?.taxRatePct ?? 5} className={`${inputClass} mt-1 tabular`} />
            </label>
            <label className="block text-xs text-soft">
              Minimum gross margin (%)
              <input name="minMarginPct" type="number" min={0} max={100} step="0.1" defaultValue={org?.minMarginPct ?? 0} className={`${inputClass} mt-1 tabular`} />
            </label>
            <p className="pt-5 text-[11px] text-muted">
              A positive floor blocks PDF creation and release below it. The owner can still approve with an explicit recorded exception.
            </p>
            <label className="block text-xs text-soft sm:col-span-3">
              Default quotation terms
              <textarea name="quotationTerms" rows={3} defaultValue={org?.quotationTerms ?? ""} className={`${textareaClass} mt-1`} />
            </label>
            <div className="sm:col-span-3">
              <Button size="sm" variant="primary">Save company details</Button>
            </div>
          </form>
        </Card>
      </section>

      <section id="contacts" className="space-y-3">
        <h2 className="text-sm font-semibold text-ink">Family and personal contacts</h2>
        <p className="text-xs text-muted">
          Numbers and addresses listed here never create an enquiry, never start a supplier search and never receive an automated
          reply. Message bodies and attachments are not stored and are never sent to an AI provider.
        </p>
        <div className="grid gap-3 lg:grid-cols-2">
          <Card>
            <CardHeader title="Add an excluded contact" />
            <form action={addExcludedContactAction} className="grid gap-3 px-4 py-4 sm:grid-cols-2">
              <label className="block text-xs text-soft">
                Phone or email *
                <input name="identifier" required className={`${inputClass} mt-1`} placeholder="+9715… or name@example.com" />
              </label>
              <label className="block text-xs text-soft">
                Category
                <select name="category" className={`${inputClass} mt-1`}>
                  <option value="FAMILY">Family</option>
                  <option value="PERSONAL">Personal</option>
                  <option value="OTHER">Other (never business)</option>
                  <option value="TRUSTED_SUPPLIER">Trusted supplier</option>
                  <option value="CUSTOMER">Customer</option>
                </select>
              </label>
              <label className="block text-xs text-soft">Name<input name="label" className={`${inputClass} mt-1`} /></label>
              <label className="block text-xs text-soft">Note<input name="reason" className={`${inputClass} mt-1`} /></label>
              <div className="sm:col-span-2"><Button size="sm" variant="primary">Save contact rule</Button></div>
            </form>
          </Card>
          <Card>
            <CardHeader title="Excluded contacts" description="Messages from these contacts are ignored and their content is not kept." />
            {exclusions.length === 0 ? (
              <p className="px-4 py-5 text-sm text-muted">No excluded contacts yet.</p>
            ) : (
              <ul className="divide-y divide-line">
                {exclusions.map((contact) => (
                  <li key={contact.id} className="flex items-center justify-between gap-2 px-4 py-2.5">
                    <div>
                      <p className="text-xs text-ink">{contact.label ?? contact.identifier}</p>
                      <p className="text-[11px] text-muted">
                        {contact.identifier} · {contact.category.toLowerCase()}
                        {contact.reason ? ` · ${contact.reason}` : ""}
                      </p>
                    </div>
                    <form action={removeExcludedContactAction}>
                      <input type="hidden" name="id" value={contact.id} />
                      <Button size="sm" variant="ghost">Remove</Button>
                    </form>
                  </li>
                ))}
              </ul>
            )}
          </Card>
        </div>
      </section>

      <section id="pricing" className="space-y-3">
        <h2 className="text-sm font-semibold text-ink">Pricing rules</h2>
        <p className="text-xs text-muted">
          Argus prices new quotations by category and customer tier. The newest rule wins a priority tie.
          Gross margin is profit as a share of the selling price. Markup is profit as a share of cost.
        </p>
        <Card>
          <CardHeader title="Active rules" />
          {rules.length === 0 ? (
            <p className="px-4 py-5 text-sm text-muted">
              No pricing rules yet. Until one exists, quotation prices must be entered manually.
            </p>
          ) : (
            <ul className="divide-y divide-line">
              {rules.map((rule) => (
                <li key={rule.id} className="flex flex-wrap items-center justify-between gap-2 px-4 py-2.5">
                  <div>
                    <p className="text-xs text-ink">
                      {rule.scope === "GLOBAL" ? "All products" : rule.category}
                      {rule.customerTier ? ` · ${rule.customerTier} tier` : ""} ·{" "}
                      {rule.type === "PERCENT_MARKUP"
                        ? `${rule.value}% markup`
                        : rule.type === "TARGET_MARGIN"
                          ? `${rule.value}% target gross margin`
                        : rule.type === "FIXED_MARKUP"
                          ? `+${rule.value} fixed`
                          : "manual price"}
                    </p>
                    <p className="text-[11px] text-muted">Priority {rule.priority}</p>
                  </div>
                  <div className="flex items-center gap-2">
                    <Badge tone={rule.isActive ? "ok" : "neutral"}>{rule.isActive ? "active" : "paused"}</Badge>
                    <form action={togglePricingRuleAction}>
                      <input type="hidden" name="id" value={rule.id} />
                      <Button size="sm" variant="ghost">{rule.isActive ? "Pause" : "Activate"}</Button>
                    </form>
                    <form action={deletePricingRuleAction}>
                      <input type="hidden" name="id" value={rule.id} />
                      <Button size="sm" variant="ghost">Delete</Button>
                    </form>
                  </div>
                </li>
              ))}
            </ul>
          )}
          <details className="border-t border-line">
            <summary className="cursor-pointer list-none px-4 py-2.5 text-xs font-medium text-accent hover:underline">Add a rule</summary>
            <form action={savePricingRuleAction} className="grid gap-3 border-t border-line px-4 py-4 sm:grid-cols-4">
              <label className="block text-xs text-soft">
                Applies to
                <select name="scope" className={`${inputClass} mt-1`}>
                  <option value="GLOBAL">All products</option>
                  <option value="CATEGORY">One category</option>
                </select>
              </label>
              <label className="block text-xs text-soft">
                Category (if above)
                <select name="category" className={`${inputClass} mt-1`}>
                  <option value="">—</option>
                  {CATEGORIES.map((category) => (
                    <option key={category.name} value={category.name}>{category.name}</option>
                  ))}
                </select>
              </label>
              <label className="block text-xs text-soft">
                Type
                <select name="type" className={`${inputClass} mt-1`}>
                  <option value="PERCENT_MARKUP">Percentage markup</option>
                  <option value="TARGET_MARGIN">Target gross margin (%)</option>
                  <option value="FIXED_MARKUP">Fixed markup</option>
                  <option value="MANUAL">Manual price only</option>
                </select>
              </label>
              <label className="block text-xs text-soft">
                Customer tier (optional)
                <select name="customerTier" className={`${inputClass} mt-1`}>
                  <option value="">All tiers</option>
                  <option value="STANDARD">Standard</option>
                  <option value="SILVER">Silver</option>
                  <option value="GOLD">Gold</option>
                  <option value="STRATEGIC">Strategic</option>
                </select>
              </label>
              <label className="block text-xs text-soft">
                Value
                <input name="value" inputMode="decimal" defaultValue="15" className={`${inputClass} mt-1 tabular`} />
              </label>
              <div className="sm:col-span-4"><Button size="sm">Save rule</Button></div>
            </form>
          </details>
        </Card>
      </section>

      <section id="limits" className="space-y-3">
        <h2 className="text-sm font-semibold text-ink">Cost and volume limits</h2>
        <p className="text-xs text-muted">
          These limits are deterministic and per company. Reaching one degrades to the built-in parser and notifies you; work is never silently discarded.
        </p>
        <Card>
          <form action={saveLimitsAction} className="grid gap-3 px-4 py-4 sm:grid-cols-3">
            <label className="block text-xs text-soft">
              Maximum items sourced per enquiry
              <input name="maxItemsPerEnquiry" type="number" min={1} max={50} defaultValue={limits.maxItemsPerEnquiry} className={`${inputClass} mt-1 tabular`} />
            </label>
                        <label className="block text-xs text-soft">
              Maximum search queries per item
              <input name="maxSearchQueriesPerItem" type="number" min={1} max={20} defaultValue={limits.maxSearchQueriesPerItem} className={`${inputClass} mt-1 tabular`} />
            </label>
            <label className="block text-xs text-soft">
              Automatic sourcing depth
              <select name="sourcingMode" defaultValue={limits.sourcingMode} className={`${inputClass} mt-1`}>
                <option value="DEEP">Deep research (all providers, sites, catalogues)</option>
                <option value="QUICK">Quick search (one pass, lowest cost)</option>
              </select>
            </label>
            <label className="block text-xs text-soft">
              Maximum supplier RFQ drafts per item
              <input name="maxDraftRfqsPerItem" type="number" min={0} max={20} defaultValue={limits.maxDraftRfqsPerItem} className={`${inputClass} mt-1 tabular`} />
            </label>
            <label className="block text-xs text-soft">
              Monthly AI budget (AED)
              <input name="monthlyAiBudgetAed" type="number" min={0} step="0.01" defaultValue={limits.monthlyAiBudgetAed} className={`${inputClass} mt-1 tabular`} />
            </label>
            <label className="block text-xs text-soft">
              Monthly enquiry allowance
              <input name="monthlyEnquiryAllowance" type="number" min={0} defaultValue={limits.monthlyEnquiryAllowance} className={`${inputClass} mt-1 tabular`} />
            </label>
            <label className="block text-xs text-soft">
              SLA overdue threshold (hours)
              <input name="slaOverdueHours" type="number" min={1} max={720} defaultValue={limits.slaOverdueHours} className={`${inputClass} mt-1 tabular`} />
            </label>
            <label className="block text-xs text-soft">
              Search cache TTL (days, up to 2 for public search)
              <input name="searchCacheTtlDays" type="number" min={1} max={90} defaultValue={limits.searchCacheTtlDays} className={`${inputClass} mt-1 tabular`} />
            </label>
            <div className="space-y-2 pt-5">
              <label className="flex items-center gap-2 text-xs text-soft"><input type="checkbox" name="webSearchEnabled" defaultChecked={limits.webSearchEnabled} /> Enable public web search</label>
              <label className="flex items-center gap-2 text-xs text-soft"><input type="checkbox" name="lowConfidenceSecondPass" defaultChecked={limits.lowConfidenceSecondPass} /> Second AI pass for low-confidence items</label>
              <label className="flex items-center gap-2 text-xs text-soft">
                <input type="checkbox" name="supplierAutoSendVerified" defaultChecked={limits.supplierAutoSendVerified} />
                Auto-send drafted RFQs only to verified suppliers
              </label>
              <label className="flex items-center gap-2 text-xs text-soft">
                <input type="checkbox" name="sourcingAutoApprove" defaultChecked={limits.sourcingAutoApprove} />
                Auto-approve sourcing results (no per-item click)
              </label>
              <label className="block text-xs text-soft">
                Auto-approve value limit (AED per line)
                <input name="sourcingAutoApproveValueLimitAed" type="number" min={0} max={1000000} defaultValue={limits.sourcingAutoApproveValueLimitAed} className={`${inputClass} mt-1 tabular`} />
              </label>
              <label className="block text-xs text-soft">
                Auto-approve total limit (AED per enquiry)
                <input name="sourcingAutoApproveEnquiryTotalAed" type="number" min={0} max={10000000} defaultValue={limits.sourcingAutoApproveEnquiryTotalAed} className={`${inputClass} mt-1 tabular`} />
              </label>
              <p className="text-[11px] text-muted">
Off by default. When enabled, the best supplier option is approved automatically only for verified suppliers with prior replies or wins, within this value limit, and with clear specs. New suppliers, over-limit, high-price or unclear-spec lines still need approval. No emails are sent and no orders are created by auto-approval; it only selects the supplier option for the quotation. Every automatic approval is logged with the rule that fired it.
              </p>
            </div>
            <div className="sm:col-span-3"><Button size="sm" variant="primary">Save limits</Button></div>
          </form>
        </Card>
      </section>

      <section id="research-billing" className="space-y-3">
        <h2 className="text-sm font-semibold text-ink">Deep Research provider billing</h2>
        <p className="text-xs text-muted">
          These limits apply to paid research providers. A monetary reservation is made before every search, page fetch or AI/vision call only when every price component and AED FX rate is recorded. Otherwise a strict request ceiling applies; it is not displayed as a money cap.
        </p>
        <Card>
          <CardHeader title="Organization research limits" description="AED limits cover reserved and settled provider spend across concurrent research workers." />
          <form action={saveResearchBudgetPolicyAction} className="grid gap-3 px-4 py-4 sm:grid-cols-4">
            <label className="block text-xs text-soft">
              Per-run limit (AED)
              <input name="researchPerRunAed" type="number" min={0} step="0.01" defaultValue={Number(researchBudget?.perRunAed ?? 25)} className={`${inputClass} mt-1 tabular`} />
            </label>
            <label className="block text-xs text-soft">
              Daily limit (AED)
              <input name="researchDailyAed" type="number" min={0} step="0.01" defaultValue={Number(researchBudget?.dailyAed ?? 100)} className={`${inputClass} mt-1 tabular`} />
            </label>
            <label className="block text-xs text-soft">
              Monthly limit (AED)
              <input name="researchMonthlyAed" type="number" min={0} step="0.01" defaultValue={Number(researchBudget?.monthlyAed ?? 1000)} className={`${inputClass} mt-1 tabular`} />
            </label>
            <label className="block text-xs text-soft">
              Unpriced request ceiling
              <input name="researchUnpricedRequestCeiling" type="number" min={1} max={10000} defaultValue={researchBudget?.unpricedRequestCeiling ?? 50} className={`${inputClass} mt-1 tabular`} />
            </label>
            <div className="sm:col-span-4"><Button size="sm" variant="primary">Save research limits</Button></div>
          </form>
        </Card>
        <Card>
          <CardHeader title="Provider rate cards" description="Enter only contracted/current provider rates and a source or verification note. A missing card or FX record deliberately falls back to the request ceiling." />
          {rateCards.length ? (
            <ul className="divide-y divide-line">
              {rateCards.map((card) => (
                <li key={card.id} className="flex flex-wrap items-center justify-between gap-3 px-4 py-2.5 text-xs">
                  <div>
                    <p className="font-medium text-ink">{card.provider} · {card.service} · {card.model} · {card.billingUnit}</p>
                    <p className="text-[11px] text-muted">{Number(card.unitPrice)} {card.currency} per unit · effective {formatDate(card.effectiveAt, tz)} · {card.sourceNote}</p>
                  </div>
                  <form action={toggleProviderRateCardAction}>
                    <input type="hidden" name="id" value={card.id} />
                    <Button size="sm" variant="ghost">{card.active ? "Deactivate" : "Reactivate"}</Button>
                  </form>
                </li>
              ))}
            </ul>
          ) : <p className="px-4 py-3 text-xs text-warn">No verified rate card is configured. Paid research is limited by the request ceiling, not AED.</p>}
          <details className="border-t border-line">
            <summary className="cursor-pointer list-none px-4 py-2.5 text-xs font-medium text-accent hover:underline">Add verified rate card</summary>
            <form action={saveProviderRateCardAction} className="grid gap-3 border-t border-line px-4 py-4 sm:grid-cols-4">
              <label className="block text-xs text-soft">Provider<input name="provider" required placeholder="tavily / openai" className={`${inputClass} mt-1`} /></label>
              <label className="block text-xs text-soft">Service<select name="service" className={`${inputClass} mt-1`}>{BILLABLE_SERVICES.map((service) => <option key={service} value={service}>{service}</option>)}</select></label>
              <label className="block text-xs text-soft">Model (or *)<input name="model" defaultValue="*" className={`${inputClass} mt-1`} /></label>
              <label className="block text-xs text-soft">Billing unit<select name="billingUnit" className={`${inputClass} mt-1`}>{BILLING_UNITS.map((unit) => <option key={unit} value={unit}>{unit}</option>)}</select></label>
              <label className="block text-xs text-soft">Unit price<input name="unitPrice" type="number" min={0} step="0.0000000001" required className={`${inputClass} mt-1 tabular`} /></label>
              <label className="block text-xs text-soft">Currency<input name="currency" defaultValue="USD" maxLength={3} required className={`${inputClass} mt-1`} /></label>
              <label className="block text-xs text-soft">Effective date<input name="effectiveAt" type="date" defaultValue={formatDateInput(new Date(), tz)} className={`${inputClass} mt-1`} /></label>
              <label className="block text-xs text-soft sm:col-span-4">Provider pricing URL, contract or verification note<input name="sourceNote" required className={`${inputClass} mt-1`} /></label>
              <div className="sm:col-span-4"><Button size="sm">Save rate card</Button></div>
            </form>
          </details>
        </Card>
      </section>

      <section id="profiles" className="space-y-3">
        <h2 className="text-sm font-semibold text-ink">Saved specification profiles</h2>
        <p className="text-xs text-muted">
          Reusable specification profiles that can be applied to matching product lines during bulk review. Organization-wide profiles apply to any RFQ; customer-specific profiles only apply when that customer is the enquiry owner.
        </p>
        <Card>
          <CardHeader title="Profiles" description="Prefill common values for bolt, screw, threaded rod and other families." />
          <ProfilesSection profiles={profiles as SavedProfile[]} customers={customers as Array<{ id: string; name: string }>} />
        </Card>
      </section>

      <section id="team" className="space-y-3">
        <h2 className="text-sm font-semibold text-ink">People and access</h2>
        <div className="grid gap-3 lg:grid-cols-2">
          <Card>
            <CardHeader title="Accounts" description="Owner has full access. Staff only see what you allow." />
            <ul className="divide-y divide-line">
              {users.map((account) => (
                <li key={account.id} className="flex items-center justify-between gap-2 px-4 py-2.5">
                  <div>
                    <p className="text-xs text-ink">
                      {account.name} · {account.role === "OWNER" ? "Owner" : "Staff"}
                    </p>
                    <p className="text-[11px] text-muted">
                      {account.email} · {account.isActive ? "active" : "inactive"}
                      {account.lastLoginAt ? ` · last sign-in ${formatDateTime(account.lastLoginAt, tz)}` : ""}
                    </p>
                  </div>
                  {account.role !== ROLES.OWNER ? (
                    <form action={toggleUserAction}>
                      <input type="hidden" name="id" value={account.id} />
                      <Button size="sm" variant="ghost">{account.isActive ? "Deactivate" : "Activate"}</Button>
                    </form>
                  ) : null}
                </li>
              ))}
            </ul>
          </Card>
          <Card>
            <CardHeader title="Add a staff account" description="Staff can never approve suppliers, change pricing or release quotations." />
            <form action={createUserAction} className="space-y-2 px-4 py-3">
              <label className="block text-xs text-soft">Name<input name="name" required className={`${inputClass} mt-1`} /></label>
              <label className="block text-xs text-soft">Email<input name="email" type="email" required className={`${inputClass} mt-1`} /></label>
              <label className="block text-xs text-soft">
                Temporary password
                <input name="password" type="password" minLength={10} required className={`${inputClass} mt-1`} />
              </label>
              <fieldset className="space-y-1 pt-1">
                <legend className="text-xs font-medium text-soft">Allowed areas</legend>
                {PERMISSIONS.map((permission) => (
                  <label key={permission} className="flex items-center gap-2 text-[11px] text-soft">
                    <input type="checkbox" name="permissions" value={permission} defaultChecked={permission.endsWith(".view")} />
                    {permission.replace(".", " — ")}
                  </label>
                ))}
              </fieldset>
              <Button size="sm" variant="primary">Create account</Button>
            </form>
          </Card>
        </div>
        <p className="text-[11px] text-muted">
          The new account must change its password at first sign-in. Own password: <a className="text-accent hover:underline" href="/account">change it here</a>.
        </p>
      </section>
    </div>
  );
}
