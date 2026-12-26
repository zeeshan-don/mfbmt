import { db } from "@/lib/db";
import { getOnboardingReadiness } from "@/lib/onboarding/readiness";
import { requireOwner } from "@/lib/auth";
import { env, integrationEnv, whatsAppSignupConfig } from "@/lib/env";
import { aiStatus } from "@/lib/ai/provider";
import { emailSyncState } from "@/lib/email/sync";
import { storageDriver } from "@/lib/storage";
import { getOrgLimits } from "@/lib/limits";
import { formatDateTime, formatTime } from "@/lib/format";
import { JOB_STATUS } from "@/lib/constants";
import { Badge, Button, Card, CardHeader, Notice, PageHeader, statusTone, inputClass } from "@/components/ui";
import { completeOnboardingAction, authorizeNativeReadingAction, authorizePausedSalesReadingAction, revokePausedSalesReadingAction } from "@/app/actions/settings";
import { nativeReadingPreview, pausedSalesReadingPreview } from "@/lib/procurement/existingTenantIntakePolicy";
import { nativeCommercialPreview } from "@/lib/procurement/nativeCommercialConsent";
import { authorizeCommercialDraftingAction, revokeCommercialDraftingAction } from "@/app/actions/nativeCommercialConsent";
import { nativeSupplierOutreachSetup } from "@/lib/procurement/durableOutreachOwner";

export const dynamic = "force-dynamic";

type Step = {
  title: string;
  required: boolean;
  done: boolean;
  status: string;
  detail: string;
  href: string;
  action: string;
};

export default async function OnboardingPage({
  searchParams,
}: {
  searchParams: Promise<{ incomplete?: string; reading?: string; pausedReading?: string; commercial?: string }>;
}) {
  const owner=await requireOwner();
  const flags = await searchParams;
  const [reading,pausedReading,commercial,supplierSetup]=await Promise.all([nativeReadingPreview(owner),pausedSalesReadingPreview(owner),nativeCommercialPreview(owner),nativeSupplierOutreachSetup(owner)]);

  const [readiness, ai, suppliers, exclusions, jobs] = await Promise.all([
    getOnboardingReadiness(),
    db.integration.findFirst({ where: { key: "AI_PROVIDER" } }),
    db.supplier.count(),
    db.excludedContact.count(),
    db.backgroundJob.groupBy({ by: ["status"], _count: { _all: true } }),
  ]);
  const { org, whatsapp, mailbox, splitEmail, products, rules, worker, companyComplete, sourcingFirst, inventoryConfigured, workerHealthy, canComplete } = readiness;

  const aiState = aiStatus();
  // A configured key is not usable web search on its own: the organization can
  // have public search switched off.
  const limits = await getOrgLimits();
  const webSearchReady = integrationEnv.webSearch() && limits.webSearchEnabled;
  const waSignup = whatsAppSignupConfig();
  const emailState = emailSyncState(mailbox?.configJson ?? null);
  const mailConnected = Boolean(mailbox);
  const splitEmailReady = Boolean(splitEmail?.distinctIdentities && splitEmail.intakeReady && splitEmail.sendingReady);
  const splitEmailDetail = (splitEmail?.roles ?? []).map(({ role, address, connected, sendingEnabled }) => {
    const label = role === "SALES" ? "Sales" : "Procurement";
    if (!connected) return label + ": connect Gmail or Outlook.";
    return label + " (" + address + "): " + (sendingEnabled ? "read access and sending consent recorded." : "read access only; enable sending.");
  }).join(" ") + (splitEmail?.intakeReady && !splitEmail.distinctIdentities ? " Connect two different mailbox accounts, not two aliases of one account." : "");
  const failedJobs = jobs.find((row) => row.status === JOB_STATUS.FAILED)?._count._all ?? 0;
  const pendingJobs = jobs
    .filter((row) => row.status === JOB_STATUS.QUEUED || row.status === JOB_STATUS.PROCESSING)
    .reduce((total, row) => total + row._count._all, 0);
  const steps: Step[] = [
    {
      title: "1. Company details and quotation settings",
      required: true,
      done: companyComplete,
      status: companyComplete ? "CONNECTED" : "NEEDS_ATTENTION",
      detail: companyComplete
        ? `${org?.name ?? ""} · ${org?.defaultCurrency ?? "AED"} · ${org?.taxEnabled ? `${org?.taxLabel} ${org?.taxRatePct}%` : "tax off"}`
        : "Add the legal name, address, email, TRN and quotation terms. Nothing is pre-filled with invented company data.",
      href: "/settings#company",
      action: "Edit company details",
    },
    {
      title: "2. Owner account",
      required: true,
      done: true,
      status: "CONNECTED",
      detail: "This account is the owner. Staff accounts can be added at any time; they cannot approve suppliers or release quotations.",
      href: "/settings#team",
      action: "Manage people",
    },
    {
      title: mailConnected || splitEmail ? "3. WhatsApp Business" : "3. WhatsApp Business or email intake",
      required: !mailConnected && !splitEmail,
      done: Boolean(whatsapp?.connected),
      status: whatsapp?.connected ? "CONNECTED" : whatsapp?.status === "CONNECTED" ? "NEEDS_ATTENTION" : whatsapp?.status ?? "NOT_CONFIGURED",
      detail: whatsapp?.connected
        ? `${whatsapp.businessName ?? "Connected business"} · ${whatsapp.phoneNumber ?? ""}`
        : waSignup.configured
          ? "Connect your company number through Meta Embedded Signup, or connect Gmail or Microsoft 365 below."
          : `To complete this step, connect Gmail or Microsoft 365 below. Meta app configuration is incomplete (${waSignup.missing.join(", ")}).`,
      href: "/settings#whatsapp",
      action: "Connect WhatsApp",
    },
    {
      title: splitEmail ? "4. Sales and Procurement email" : "4. Email intake",
      required: Boolean(splitEmail),
      done: splitEmail ? splitEmailReady : mailConnected,
      status: splitEmail
        ? (splitEmailReady ? "CONNECTED" : "NEEDS_ATTENTION")
        : (mailConnected ? "CONNECTED" : "NOT_CONFIGURED"),
      detail: splitEmail ? splitEmailDetail : mailConnected
        ? `${mailbox?.key === "GMAIL" ? "Gmail" : "Microsoft 365"} · ${emailState.mode === "push" ? "push notifications" : `polling every ${Math.round(env.EMAIL_POLL_INTERVAL_MS / 1000)}s`}${emailState.lastSuccessAt ? ` · last sync ${formatDateTime(emailState.lastSuccessAt, org?.timezone)}` : ""}`
        : "You can connect Gmail or Microsoft 365 to satisfy the communication requirement instead of WhatsApp.",
      href: "/settings#email",
      action: "Connect email",
    },
    {
      title: "5. AI document reading",
      required: false,
      done: Boolean(aiState.configured && ai?.status === "CONNECTED"),
      status: aiState.configured ? (ai?.status === "CONNECTED" ? "CONNECTED" : "NEEDS_ATTENTION") : "NOT_CONFIGURED",
      detail: aiState.configured
        ? `Configured. Image reading is verified only by a vision check; text reading never proves it. It never invents quantities, specifications or prices.`
        : `${aiState.reason ?? "Not configured."} New requests wait for their authorized reader rather than switching to a different AI.`,
      href: "/settings#integrations",
      action: "Configure AI",
    },
    {
      title: "6. Supplier web search",
      required: false,
      done: webSearchReady,
      status: webSearchReady
        ? "CONNECTED"
        : integrationEnv.webSearch()
          ? "NEEDS_ATTENTION"
          : "NOT_CONFIGURED",
      detail: webSearchReady
        ? `Providers: ${[env.TAVILY_API_KEY ? "Tavily" : null, env.SERPER_API_KEY ? "Serper" : null, env.BRAVE_SEARCH_API_KEY ? "Brave" : null].filter(Boolean).join(" → ")}. Tavily tried first, falls back on quota/auth errors. Run the live search check in Settings; a key alone is not proof that search works.`
        : integrationEnv.webSearch()
          ? "A search provider key is present, but public web search is turned off in this organization's limits. Enable it in Settings → Limits, then run the live search check."
          : "Without a search provider you can still add suppliers and record their quotations manually.",
      href: "/settings#integrations",
      action: "Configure search",
    },
    {
      title: "7. Inventory import or sourcing-first",
      required: true,
      done: inventoryConfigured,
      status: inventoryConfigured ? "CONNECTED" : "NOT_CONFIGURED",
      detail: inventoryConfigured
        ? `${products} product(s). Policy: ${sourcingFirst ? "sourcing-first" : "stock first, source the shortage"}.`
        : "Import a stock spreadsheet, or set the sourcing-first policy if your company normally outsources goods.",
      href: "/inventory",
      action: "Import inventory",
    },
    {
      title: "8. Supplier directory",
      required: false,
      done: suppliers > 0,
      status: suppliers > 0 ? "CONNECTED" : "NOT_CONFIGURED",
      detail: suppliers > 0 ? `${suppliers} supplier(s) recorded.` : "Add known suppliers so they are searched first.",
      href: "/suppliers",
      action: "Add suppliers",
    },
    {
      title: "9. Pricing and markup rules",
      required: true,
      done: rules > 0,
      status: rules > 0 ? "CONNECTED" : "NEEDS_ATTENTION",
      detail: rules > 0 ? `${rules} active rule(s).` : "Without a rule, every quotation price must be entered manually — no default margin is assumed.",
      href: "/settings#pricing",
      action: "Set pricing",
    },
    {
      title: "10. Family and personal contacts",
      required: false,
      done: exclusions > 0,
      status: exclusions > 0 ? "CONNECTED" : "NOT_CONFIGURED",
      detail:
        exclusions > 0
          ? `${exclusions} contact(s) excluded before storage or AI processing.`
          : "Add the personal numbers that share this WhatsApp line so their messages are never stored or processed.",
      href: "/settings#contacts",
      action: "Manage exclusions",
    },
    {
      title: "11. Background worker",
      required: true,
      // An empty failed count proves nothing. Only a fresh worker heartbeat does.
      done: workerHealthy,
      status: workerHealthy ? "CONNECTED" : "NEEDS_ATTENTION",
      detail: workerHealthy
        ? `Worker last checked in ${worker.lastSeenAt ? formatTime(worker.lastSeenAt, org?.timezone) : "just now"} · ${pendingJobs} job(s) queued or running${failedJobs > 0 ? ` · ${failedJobs} failed` : ""}.`
        : worker.status === "STALE"
          ? `The worker last checked in ${worker.lastSeenAt ? formatDateTime(worker.lastSeenAt, org?.timezone) : "never"} and is not responding. Start it with npm run worker.`
          : "No worker has ever checked in. Start it with npm run worker; queued work will not move until then.",
      href: "/activity",
      action: "Open activity",
    },
  ];

  const requiredOutstanding = steps.filter((step) => step.required && !step.done);
  const nonRequiredOutstanding = steps.filter((step) => !step.required && !step.done);

  return (
    <div className="space-y-6">
      <PageHeader
        title="Setup checklist"
        description="Everything below reflects the real state of this installation. Nothing is marked complete until the underlying provider or data actually works."
        actions={
          org?.onboardingCompletedAt ? (
            <Badge tone="ok" dot>
              Setup marked complete
            </Badge>
          ) : null
        }
      />

      {flags.incomplete === "1" ? <Notice tone="warn">Complete the required steps before marking setup complete.</Notice> : null}

      <Notice tone={requiredOutstanding.length === 0 ? "ok" : "warn"} title={
        requiredOutstanding.length === 0
          ? "Required steps are complete"
          : `${requiredOutstanding.length} required step(s) still open`
      }>
        {requiredOutstanding.length === 0
          ? "Optional connections can be added later without blocking manual enquiries, supplier entry or quotations."
          : `Still needed: ${requiredOutstanding.map((step) => step.title.replace(/^\d+\.\s*/, "")).join(", ")}.`}
      </Notice>

      <section id="business-enquiry-reading">
        <Card>
          <CardHeader title="Business enquiry reading" description="One permission for the automatic procurement assistant, not a workflow or developer switch." />
          <div className="space-y-3 px-4 py-3 text-xs text-soft">
            {flags.reading==="ready"?<Notice tone="ok">The permission is recorded. Existing sending restrictions and any pause are unchanged.</Notice>:flags.reading&&flags.reading!=="needed"?<Notice tone="warn">No new permission was saved. Refresh the connected account details and review the current scope below.</Notice>:null}
            {!reading?<p>A valid connected business channel and a positive AI allowance are needed first. Connect the correct Sales mailbox or WhatsApp Business account. No message or attachment has been released by this setup page.</p>:reading.status==="READY"||reading.status==="AUTO_UPGRADE"?<p>The current business-reading permission is already recorded. Argus uses the native assistant for supported new enquiries. It still checks the original source, configured limits, and company pause before processing.</p>:reading.status==="HELD"?<p>An earlier permission was disabled, changed or could not be verified. We have not restored or broadened it. Contact your Argus operator to review that exact authorization. Connecting another account does not override it.</p>:<>
              {reading.status==="EXTEND_PROCUREMENT"?<p>You previously authorized the Sales inbox <strong>{reading.sales}</strong> before connecting your now-distinct Procurement mailbox <strong>{reading.procurement}</strong>. Confirm that OpenAI may read relevant text replies to exact matched supplier requests on the new mailbox; unmatched incoming business mail may be inspected locally without sending it to OpenAI. Existing Sales reading, attachment, research and AI spending limits remain unchanged; no historical messages are released and no sending right is granted.</p>:reading.status==="UPGRADE"?<p>Authorize OpenAI to read business enquiry text from {reading.sales?<strong>{reading.sales}</strong>:null}{reading.whatsapp?" and your previously connected WhatsApp Business channel":null}{reading.procurement?<> and matched supplier text replies from <strong>{reading.procurement}</strong></>:null}. {reading.firstContact?"This includes first-time contacts where your existing policy allows them. ":""}{reading.salesDocuments||reading.salesImages||reading.whatsAppImages?"Relevant original documents or images may be processed only within the currently recorded source scope. ":""}{reading.webResearch?"Technical product details may be used in authorized public research. ":""}The previous restrictions are not widened. This does not release previously held messages or grant a new channel.</p>:<p>Allow OpenAI to inspect incoming business messages from {reading.sales?<strong>{reading.sales}</strong>:null}{reading.sales&&reading.whatsapp?" and ":null}{reading.whatsapp?"your connected WhatsApp Business number":null}, including first-time customers{reading.sales?", and business messages that arrived in this connected Sales inbox while waiting for this permission":""}. Argus identifies new enquiries and relevant originals (such as spreadsheets, PDFs and product images), and separates unrelated messages without asking you to approve each sender. Excluded private messages remain excluded. {reading.procurement?<>On <strong>{reading.procurement}</strong>, OpenAI may read relevant text replies to existing, matched supplier requests. Argus may also inspect unmatched incoming business mail locally to identify what it is, without sending unmatched contents to OpenAI, creating customer or supplier records, or granting sending rights. </>:null}{reading.webResearch?"Public supplier research may use the technical product details. ":""}This permission respects your AED {reading.monthlyAed} monthly AI limit.</p>}
              <p>This does not authorize supplier emails, purchases or customer quotations. Existing sending permissions and both final owner approvals still apply. A company pause stays in effect.</p>
              <form action={authorizeNativeReadingAction} className="space-y-2">
                <input type="hidden" name="readingScope" value={reading.stamp}/>
                <input type="hidden" name="authorizeReading" value="yes"/>
                <Button variant="primary" size="sm">Allow business enquiry reading</Button>
              </form>
            </>}
          </div>
        </Card>
      </section>

      <section id="commercial-draft-preparation">
        <Card>
          <CardHeader title="Prepare customer quotations and purchase drafts" description="Tell Argus your business's commercial terms once. No quotation or purchase is sent without its separate owner approval." />
          <div className="space-y-3 px-4 py-3 text-xs text-soft">
            {flags.commercial==="ready"?<Notice tone="ok">Current commercial preparation terms and permission are recorded. Both final approvals remain required.</Notice>:flags.commercial==="revoked"?<Notice tone="ok">Commercial draft preparation permission was removed. Existing documents, reading permission and any automation pause were not changed.</Notice>:flags.commercial?<Notice tone="warn">No new commercial permission was saved. Review the current business accounts, pricing rules and terms, then submit the form again.</Notice>:null}
            {!commercial?<p>For the complete email procurement workflow, connect two different Sales and Procurement mailboxes, enable their verified read and send access, finish the business-reading permission for both accounts, and <a href="/settings#pricing" className="text-accent underline">configure your automatic pricing or margin rule</a>. Argus cannot guess your commercial terms or use an unverified account.</p>:<>
              {commercial.status==="READY"?<>
              <Notice tone="ok">Commercial preparation is authorized for {commercial.sales} and {commercial.procurement}, using {commercial.activePricingRules} current pricing rule(s). Both final approval buttons are still required to release documents. Any pause stays in effect.</Notice>
              {commercial.previousTerms?<div className="space-y-1"><p>Receiving location: {commercial.previousTerms.receivingLocation}</p><p>Supplier payment terms: {commercial.previousTerms.permittedSupplierPaymentTerms.join("; ")}</p><p>Customer payment and delivery: {commercial.previousTerms.customerQuoteTerms.payment}; {commercial.previousTerms.customerQuoteTerms.delivery}; {commercial.previousTerms.customerQuoteTerms.location}</p><p>Quote validity: {commercial.previousTerms.customerQuoteTerms.validHours/24} days.</p></div>:null}
              <p>You can edit these business defaults without stopping Argus. Open commercial drafts are checked against changed settings before release; previously sent documents do not change.</p>
              <form action={revokeCommercialDraftingAction}><Button variant="secondary" size="sm">Stop commercial draft preparation</Button></form>
            </>:null}
              <details open={commercial.status!=="READY"} className="space-y-3 rounded-control border border-line p-3">
              <summary className="cursor-pointer font-medium text-ink">{commercial.status==="READY"?"Edit commercial defaults":"Set commercial defaults"}</summary>
              <p>Allow Argus to process matched supplier commercial replies and relevant attached PDFs received on <strong>{commercial.procurement}</strong>, compare independently verified offers, apply your configured {commercial.currency} pricing rules and prepare sales quotations from <strong>{commercial.sales}</strong> and supplier purchase drafts. This does not allow a supplier email or approve a quotation or purchase. Current outreach restrictions and any pause remain in force. Billing and pricing limits are rechecked.</p>
              <form action={authorizeCommercialDraftingAction} className="space-y-3">
                <input type="hidden" name="commercialScope" value={commercial.stamp}/><input type="hidden" name="authorizeCommercial" value="yes"/>
                <div className="grid gap-3 md:grid-cols-2">
                  <label>Receiving location for supplier deliveries<input name="receivingLocation" className={`${inputClass} mt-1`} defaultValue={commercial.previousTerms?.receivingLocation??""} placeholder={commercial.reviewAddress??"Your receiving warehouse"} maxLength={280} required /></label>
                  <label>Permitted supplier payment terms (one exact term per line)<textarea name="supplierPayments" rows={3} className={`${inputClass} mt-1`} defaultValue={commercial.previousTerms?.permittedSupplierPaymentTerms.join("\n")??""} required /></label>
                  <label>Customer payment terms<input name="customerPayment" className={`${inputClass} mt-1`} defaultValue={commercial.previousTerms?.customerQuoteTerms.payment??""} maxLength={280} required /></label>
                  <label>Customer delivery terms<input name="customerDelivery" className={`${inputClass} mt-1`} defaultValue={commercial.previousTerms?.customerQuoteTerms.delivery??""} maxLength={280} required /></label>
                  <label>Customer quotation delivery location<input name="customerLocation" className={`${inputClass} mt-1`} defaultValue={commercial.previousTerms?.customerQuoteTerms.location??""} maxLength={280} required /></label>
                  <label>Extra delivery days beyond supplier lead time<input name="customerExtraDays" className={`${inputClass} mt-1`} type="number" min={0} max={30} defaultValue={commercial.previousTerms?.customerQuoteTerms.extraDays} required /></label>
                  <label>Customer quotation validity (days)<input name="customerValidityDays" className={`${inputClass} mt-1`} type="number" min={1} max={90} defaultValue={commercial.previousTerms?commercial.previousTerms.customerQuoteTerms.validHours/24:commercial.reviewValidityDays>=1&&commercial.reviewValidityDays<=90?commercial.reviewValidityDays:undefined} required /></label>
                </div>
                <div className="space-y-2 rounded-control border border-line p-3">
                  <label>Also prepare quotations from confirmed stock<select name="stockEnabled" className={`${inputClass} mt-1`} defaultValue={commercial.previousTerms?.stockQuotationTerms?"yes":"no"}><option value="no">No, not yet</option><option value="yes">Yes, apply the stock terms below</option></select></label>
                  <p>If you select Yes, fill all five stock terms below. Argus never invents collection, availability or delivery commitments.</p>
                  <div className="grid gap-3 md:grid-cols-2">
                    <label>Stock payment terms<input name="stockPayment" className={`${inputClass} mt-1`} maxLength={280} defaultValue={commercial.previousTerms?.stockQuotationTerms?.paymentTerms??""}/></label>
                    <label>Stock delivery terms<input name="stockDelivery" className={`${inputClass} mt-1`} maxLength={280} defaultValue={commercial.previousTerms?.stockQuotationTerms?.deliveryTerms??""}/></label>
                    <label>Stock collection location<input name="stockLocation" className={`${inputClass} mt-1`} maxLength={280} defaultValue={commercial.previousTerms?.stockQuotationTerms?.collectionLocation??""}/></label>
                    <label>Stock readiness (days)<input name="stockReadyDays" className={`${inputClass} mt-1`} type="number" min={0} max={31} defaultValue={commercial.previousTerms?.stockQuotationTerms?.readyInDays}/></label>
                    <label>Stock quotation validity (days)<input name="stockValidityDays" className={`${inputClass} mt-1`} type="number" min={1} max={90} defaultValue={commercial.previousTerms?.stockQuotationTerms?.validDays}/></label>
                  </div>
                </div>
                <div className="space-y-2 rounded-control border border-line p-3">
                  <label>Configure supplier negotiation timing<select name="negotiationTiming" className={`${inputClass} mt-1`} defaultValue={commercial.previousTerms?.negotiationWindow?"yes":"no"}><option value="no">No, not yet</option><option value="yes">Yes, use the times below</option></select></label>
                  <p>Timing uses your company timezone ({commercial.timezone}). This alone does not grant sending rights or activate follow-ups, negotiations or additional rounds. Those still require separate supplier outreach authorization and configured limits.</p>
                  <div className="grid gap-3 md:grid-cols-2">
                    <label>Earliest hour (0–23)<input name="negotiationStart" className={`${inputClass} mt-1`} type="number" min={0} max={23} defaultValue={commercial.previousTerms?.negotiationWindow?.startHour}/></label>
                    <label>Latest hour (1–24, exclusive)<input name="negotiationEnd" className={`${inputClass} mt-1`} type="number" min={1} max={24} defaultValue={commercial.previousTerms?.negotiationWindow?.endHour}/></label>
                    <label>Minimum minutes between messages<input name="negotiationInterval" className={`${inputClass} mt-1`} type="number" min={1} max={43200} defaultValue={commercial.previousTerms?.negotiationWindow?.minIntervalMinutes}/></label>
                    <label>Maximum age of supplier quote to negotiate (hours)<input name="negotiationMaxAge" className={`${inputClass} mt-1`} type="number" min={1} max={168} defaultValue={commercial.previousTerms?.negotiationWindow?.maximumAgeHours}/></label>
                  </div>
                </div>
                <Button variant="primary" size="sm">{commercial.status==="READY"?"Save commercial defaults":"Authorize preparation using these terms"}</Button>
              </form>
              </details>
            </>}
          </div>
        </Card>
      </section>

      <section id="supplier-sending-permission">
        <Card><CardHeader title="Automatic supplier email permission" description="Choose bounded permission once for RFQs and optional negotiation or unanswered-RFQ reminders, not separately for every enquiry."/><div className="space-y-2 px-4 py-3 text-xs text-soft">{supplierSetup.status==="AUTHORIZED"?<Notice tone="ok">RFQ permission is recorded; {supplierSetup.negotiation?"nonbinding negotiation is also enabled":"negotiation is not enabled"}; {supplierSetup.reminderDelayHours?`one unanswered-RFQ reminder after ${supplierSetup.reminderDelayHours} hours is permitted`:"unanswered-RFQ reminders are not enabled"}. Actual sends still depend on current source and recipient checks.</Notice>:supplierSetup.status==="PAUSED"?<Notice tone="warn">Company automation is paused. This setup page will not resume it or send supplier emails.</Notice>:<Notice tone="warn">Supplier email permission is not yet active for the connected account.</Notice>}<p>Once your distinct Procurement mailbox is connected, authorize nonbinding supplier messages and choose the number and duration of permitted sends. Select Start automatic supplier RFQs in that form; enable unanswered-RFQ reminders and negotiation only if you want them. Before enabling negotiation, complete the commercial terms and negotiation timing above. This does not release customer quotations or purchase orders and does not remove a pause.</p><a href="/settings#verified-outreach" className="inline-flex rounded-control border border-line px-3 py-2 text-xs">Review supplier email authorization</a></div></Card>
      </section>

      {pausedReading?<section id="paused-sales-reading">
        <Card>
          <CardHeader title="Optional: keep automation paused" description="A separate read-and-extract permission for the current company pause."/>
          <div className="space-y-3 px-4 py-3 text-xs text-soft">
            {flags.pausedReading==="revoked"?<Notice tone="ok">The optional reading permission has been removed. Automation remains paused.</Notice>:flags.pausedReading&&flags.pausedReading!=="ready"?<Notice tone="warn">No new permission was saved. Review the exact current pause and business-reading scope.</Notice>:null}
            <p>Automation is paused. You may separately allow OpenAI to read and extract incoming Sales enquiries on <strong>{pausedReading.mailbox}</strong> within the existing monthly AI allowance (AED {pausedReading.monthlyAed}), including eligible Sales messages that arrived during this exact pause while waiting for this separate permission. {pausedReading.waitingSalesIntake?"This also covers eligible new messages held while waiting for the previously granted Sales reading permission, not historical mail. ":""}The current source permission, pause date and business identity must remain unchanged.</p>
            <p>This does not allow inventory processing, supplier research, emails, negotiations, quotations, purchasing or other automation. It does not remove the pause.</p>
            {pausedReading.status==="READY"?<><Notice tone="ok">Only Sales enquiry reading and extraction are authorized for this pause.</Notice><form action={revokePausedSalesReadingAction}><Button variant="secondary" size="sm">Stop reading while automation is paused</Button></form></>:<form action={authorizePausedSalesReadingAction}>
              <input type="hidden" name="pausedReadingScope" value={pausedReading.stamp}/>
              <input type="hidden" name="allowPausedReading" value="yes"/>
              <Button variant="secondary" size="sm">Keep automation paused; allow reading and extracting incoming Sales enquiries</Button>
            </form>}
          </div>
        </Card>
      </section>:null}

      <Card>
        <CardHeader title="Steps" description="Required steps gate a live workflow; optional steps improve automation." />
        <ul className="divide-y divide-line">
          {steps.map((step) => (
            <li key={step.title} className="flex flex-wrap items-start justify-between gap-3 px-4 py-3">
              <div className="min-w-[240px] flex-1">
                <div className="flex items-center gap-2">
                  <p className="text-xs font-medium text-ink">{step.title}</p>
                  {!step.required ? <span className="text-[10px] uppercase tracking-wide text-muted">optional</span> : null}
                </div>
                <p className="mt-0.5 text-[11px] text-muted">{step.detail}</p>
              </div>
              <div className="flex items-center gap-2">
                <Badge tone={statusTone(step.status)} dot>
                  {step.status === "CONNECTED" ? "Done" : step.status === "NOT_CONFIGURED" ? "Not configured" : "Needs attention"}
                </Badge>
                <a
                  href={step.href}
                  className="inline-flex h-8 items-center rounded-control border border-line bg-surface px-2.5 text-xs text-ink hover:bg-elevated"
                >
                  {step.action}
                </a>
              </div>
            </li>
          ))}
        </ul>
      </Card>

      <Card>
        <CardHeader
          title="Readiness"
          description="Required steps must be complete before the system runs the live workflow end to end."
        />
        <div className="space-y-3 px-4 py-3">
          <p className="text-xs text-soft">
            Webhook URL: <code className="rounded bg-elevated px-1">{env.APP_URL.replace(/\/$/, "")}/api/webhooks/whatsapp</code>
          </p>
          <p className="text-xs text-soft">
            Storage: <code className="rounded bg-elevated px-1">{storageDriver}</code>
            {storageDriver === "local" ? " — must be a persistent volume in production." : " — private bucket with expiring links."}
          </p>
          {nonRequiredOutstanding.length > 0 ? (
            <p className="text-[11px] text-muted">
              Optional steps still open: {nonRequiredOutstanding.map((step) => step.title.replace(/^\d+\.\s*/, "")).join(", ")}.
            </p>
          ) : null}
          <p className="text-xs text-soft">Finish the business-enquiry reading permission above. Connecting a mailbox does not authorize supplier outreach. You approve customer quotations and purchase orders separately.</p>
          <form action={completeOnboardingAction}>
            <Button variant="primary" size="sm" disabled={!canComplete||(reading?.status!=="READY"&&reading?.status!=="AUTO_UPGRADE")||!!splitEmail&&(commercial?.status!=="READY"||supplierSetup.status!=="AUTHORIZED")}>
              Mark setup complete
            </Button>
          </form>
          {splitEmail&&commercial?.status!=="READY"?<p className="text-xs text-muted">Finish the commercial draft preparation terms above for the complete email workflow.</p>:null}
          {splitEmail&&supplierSetup.status!=="AUTHORIZED"?<p className="text-xs text-muted">Finish the automatic supplier email permission above for the complete email workflow.</p>:null}
          {requiredOutstanding.length > 0 ? (
            <p className="text-[11px] text-muted">Finish the required steps above to enable this button.</p>
          ) : null}
        </div>
      </Card>
    </div>
  );
}
