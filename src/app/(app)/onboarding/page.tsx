import { BuyerClarificationConsent } from "@/components/buyer-clarification-consent";
import {OnboardingSubmitForm} from "@/components/onboarding-submit-form";
import Link from "next/link";
import {db} from "@/lib/db";
import {getOnboardingReadiness} from "@/lib/onboarding/readiness";
import {requireOwner} from "@/lib/auth";
import {Button,Card,CardHeader,Notice,PageHeader,inputClass,textareaClass} from "@/components/ui";
import {TIMEZONE_OPTIONS} from "@/lib/timezones";
import {listMailboxConnections} from "@/lib/email/mailboxes";
import {gmailConfigured,microsoftConfigured} from "@/lib/email/oauth";
import {completeOnboardingAction,authorizeNativeReadingAction,saveOrganizationAction,savePricingRuleAction,saveOnboardingOrganizationAction,saveOnboardingPricingRuleAction,authorizeOnboardingReadingAction,completeOnboardingSetupAction} from "@/app/actions/settings";
import {nativeReadingPreview} from "@/lib/procurement/existingTenantIntakePolicy";
import {nativeCommercialPreview} from "@/lib/procurement/nativeCommercialConsent";
import {authorizeCommercialDraftingAction,revokeCommercialDraftingAction,authorizeOnboardingCommercialAction,revokeOnboardingCommercialAction} from "@/app/actions/nativeCommercialConsent";
import {nativeSupplierOutreachSetup} from "@/lib/procurement/durableOutreachOwner";
import {saveVerifiedOutreachPolicyAction,saveOnboardingOutreachAction} from "@/app/actions/verified-outreach";

export const dynamic="force-dynamic";
export default async function OnboardingPage({searchParams}:{searchParams:Promise<{incomplete?:string;reading?:string;commercial?:string;saved?:string;error?:string;outreach?:string}>}){
 const owner=await requireOwner(),flags=await searchParams;
 const [reading,commercial,supplierSetup,readiness,mailboxes,pricing]=await Promise.all([
   nativeReadingPreview(owner),nativeCommercialPreview(owner),nativeSupplierOutreachSetup(owner),
   getOnboardingReadiness(),listMailboxConnections(),db.pricingRule.findMany({where:{isActive:true},select:{id:true,type:true,value:true,scope:true}})
 ]);
 const {org,splitEmail,companyComplete,inventoryConfigured,workerHealthy,canComplete}=readiness;
 const automaticPricing=pricing.some(r=>["PERCENT_MARKUP","FIXED_MARKUP","TARGET_MARGIN"].includes(r.type));
 const emailReady=!!(splitEmail?.distinctIdentities&&splitEmail.intakeReady&&splitEmail.sendingReady);
 const procurement=mailboxes.find(m=>m.role==="PROCUREMENT");
 const ready=canComplete&&emailReady&&automaticPricing&&(reading?.status==="READY"||reading?.status==="AUTO_UPGRADE")&&commercial?.status==="READY"&&supplierSetup.status==="AUTHORIZED"&&!!supplierSetup.negotiation&&!!supplierSetup.reminderDelayHours;
 return <div className="space-y-6">
   <PageHeader title="Setup checklist" description="Set up your procurement assistant once. Argus will read, source, request prices and negotiate automatically. You decide when to send the final customer quotation and purchase order."/>
   {flags.saved?<Notice tone="ok">Saved. Continue with the next section below.</Notice>:null}
   {flags.error?<Notice tone="warn">{flags.error}</Notice>:null}
   {flags.incomplete==="1"||flags.outreach==="needed"?<Notice tone="warn">Complete the remaining steps on this page before starting full automation.</Notice>:null}
   <section id="company"><Card><CardHeader title="1. Tell us about your company" description={companyComplete?"Your company details are saved. You can review them here.":"Use your actual business details for quotations and supplier deliveries."}/>
<OnboardingSubmitForm action={saveOrganizationAction} submitAction={saveOnboardingOrganizationAction} className="grid gap-3 px-4 py-4 sm:grid-cols-3"><input type="hidden" name="returnTo" value="onboarding"/>
            <label className="block text-xs text-soft sm:col-span-2">
              Trading name
              <input name="name" defaultValue={org?.name ?? ""} placeholder="Your registered trading name" className={`${inputClass} mt-1`} />
            </label>
            <label className="block text-xs text-soft">
              Legal name
              <input name="legalName" required defaultValue={org?.legalName ?? ""} className={`${inputClass} mt-1`} />
            </label>
            <label className="block text-xs text-soft">
              TRN
              <input name="taxRegistrationNumber" defaultValue={org?.taxRegistrationNumber ?? ""} className={`${inputClass} mt-1`} />
            </label>
            <label className="block text-xs text-soft">
              Email
              <input name="email" type="email" required defaultValue={org?.email ?? ""} className={`${inputClass} mt-1`} />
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
              <input name="address" required defaultValue={org?.address ?? ""} className={`${inputClass} mt-1`} />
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
          </OnboardingSubmitForm>
   {!inventoryConfigured?<Notice tone="info">If you hold stock, <a href="/inventory" className="underline">import your real inventory</a> before completing setup. If you buy to order and do not track stock, choose Sourcing-first above.</Notice>:null}
   </Card></section>
   <section id="pricing"><Card><CardHeader title="How should Argus set your selling prices?" description="Enter your normal markup on cost or gross margin. Your final quotations are always editable and require your approval."/>
   <div className="px-4 py-3 text-xs">{automaticPricing?<Notice tone="ok">Automatic pricing is configured ({pricing.filter(r=>r.type!=="MANUAL").length} active rules).</Notice>:null}</div>
   <OnboardingSubmitForm action={savePricingRuleAction} submitAction={saveOnboardingPricingRuleAction} className="grid gap-3 px-4 pb-4 sm:grid-cols-2">
    <input type="hidden" name="returnTo" value="onboarding"/><input type="hidden" name="scope" value="GLOBAL"/>
    <label>Pricing method<select name="type" className={inputClass}><option value="PERCENT_MARKUP">Markup on cost (%)</option><option value="TARGET_MARGIN">Gross profit margin (%)</option><option value="FIXED_MARKUP">Fixed amount added to each cost</option></select></label>
    <label>Amount<input name="value" type="number" min={0} step="0.01" required className={inputClass}/></label>
    <Button variant="primary" size="sm">Save pricing rule</Button>
   </OnboardingSubmitForm></Card></section>
   <section id="email"><Card><CardHeader title="2. Connect your two business inboxes" description="Use separate accounts for customer enquiries and supplier correspondence. Google or Microsoft will ask you for read and send permission."/>
    <div className="space-y-4 px-4 py-3">
     {(["SALES","PROCUREMENT"] as const).map(role=>{
       const state=splitEmail?.roles.find(r=>r.role===role),row=mailboxes.find(r=>r.role===role);
       const label=role==="SALES"?"Sales inbox":"Procurement inbox";
       const configured=state?.connected&&row;
       const route=row?.provider==="GMAIL"?"gmail":"microsoft";
       const query="?mailbox="+role+"&returnTo=onboarding";
       return <div key={role} className="space-y-2 rounded-control border border-line p-3">
        <h3 className="font-medium">{label}</h3><p className="text-xs text-soft">{role==="SALES"?"Receives customer enquiries and sends approved quotations.":"Receives supplier offers and sends RFQs and negotiation emails."}</p>
        {configured?<><p className="text-xs">{state.address} — {state.sendingEnabled?"Connected for reading and sending":"Connected for reading only"}</p>{!state.sendingEnabled?<a className="text-accent underline text-xs" href={"/api/integrations/"+route+"/start"+query+"&intent=send&login_hint="+encodeURIComponent(state.address)+(route==="gmail"?"&expected_email="+encodeURIComponent(state.address):"")}>Allow this inbox to send email</a>:null}</>:<>
         {gmailConfigured()&&(!row||row.provider==="GMAIL"||row.status==="DISCONNECTED")?<form method="get" action="/api/integrations/gmail/start" className="flex flex-wrap items-end gap-2"><input type="hidden" name="mailbox" value={role}/><input type="hidden" name="returnTo" value="onboarding"/><label className="text-xs">{label} Gmail address<input name="expected_email" type="email" required defaultValue={row?.provider==="GMAIL"?row.address:""} className={inputClass}/></label><Button size="sm" type="submit">Connect Gmail</Button></form>:null}
         {microsoftConfigured()&&(!row||row.provider==="MICROSOFT365"||row.status==="DISCONNECTED")?<a className="text-accent underline text-xs" href={"/api/integrations/microsoft/start"+query}>Connect Outlook</a>:null}
         {!gmailConfigured()&&!microsoftConfigured()?<p className="text-xs text-soft">Mailbox connection service is not ready. Contact your Argus support team.</p>:null}
        </>}
       </div>;
     })}
     {splitEmail?.intakeReady&&!splitEmail.distinctIdentities?<Notice tone="warn">Connect two different accounts, not aliases of the same inbox.</Notice>:null}
    </div>
   </Card></section>
   <h2 className="text-sm font-semibold">3. Tell Argus your business terms</h2>
   <p className="text-xs text-muted">Complete the inbox permissions before confirming these terms. You only need to approve the business scope once for the connected accounts.</p>
      <section id="business-enquiry-reading">
        <Card>
          <CardHeader title="Business enquiry reading" description="Allow Argus to understand new customer enquiries and supplier replies." />
          <div className="space-y-3 px-4 py-3 text-xs text-soft">
            {flags.reading==="ready"?<Notice tone="ok">The permission is recorded. Existing sending restrictions and any pause are unchanged.</Notice>:flags.reading&&flags.reading!=="needed"?<Notice tone="warn">No new permission was saved. Refresh the connected account details and review the current scope below.</Notice>:null}
            {!emailReady||!reading?<p>Connect and enable both business inboxes above. Argus will not read mail through AI until this permission is recorded.</p>:reading.status==="READY"||reading.status==="AUTO_UPGRADE"?<p>The current business-reading permission is already recorded. Argus uses the native assistant for supported new enquiries. It still checks the original source, configured limits, and company pause before processing.</p>:reading.status==="HELD"?<p>An earlier permission was disabled, changed or could not be verified. We have not restored or broadened it. Contact your Argus operator to review that exact authorization. Connecting another account does not override it.</p>:<>
              {reading.status==="EXTEND_PROCUREMENT"?<p>You previously authorized the Sales inbox <strong>{reading.sales}</strong> before connecting your now-distinct Procurement mailbox <strong>{reading.procurement}</strong>. Confirm that OpenAI may read relevant text replies to exact matched supplier requests on the new mailbox; unmatched incoming business mail may be inspected locally without sending it to OpenAI. Existing Sales reading, attachment, research and AI spending limits remain unchanged; no historical messages are released and no sending right is granted.</p>:reading.status==="UPGRADE"?<p>Authorize OpenAI to read business enquiry text from {reading.sales?<strong>{reading.sales}</strong>:null}{reading.whatsapp?" and your previously connected WhatsApp Business channel":null}{reading.procurement?<> and matched supplier text replies from <strong>{reading.procurement}</strong></>:null}. {reading.firstContact?"This includes first-time contacts where your existing policy allows them. ":""}{reading.salesDocuments||reading.salesImages||reading.whatsAppImages?"Relevant original documents or images may be processed only within the currently recorded source scope. ":""}{reading.webResearch?"Technical product details may be used in authorized public research. ":""}The previous restrictions are not widened. This does not release previously held messages or grant a new channel.</p>:<p>Allow OpenAI to inspect incoming business messages from {reading.sales?<strong>{reading.sales}</strong>:null}{reading.sales&&reading.whatsapp?" and ":null}{reading.whatsapp?"your connected WhatsApp Business number":null}, including first-time customers{reading.sales?", and business messages that arrived in this connected Sales inbox while waiting for this permission":""}. Argus identifies new enquiries and relevant originals (such as spreadsheets, PDFs and product images), and separates unrelated messages without asking you to approve each sender. Excluded private messages remain excluded. {reading.procurement?<>On <strong>{reading.procurement}</strong>, OpenAI may read relevant text replies to existing, matched supplier requests. Argus may also inspect unmatched incoming business mail locally to identify what it is, without sending unmatched contents to OpenAI, creating customer or supplier records, or granting sending rights. </>:null}{reading.webResearch?"Public supplier research may use the technical product details. ":""}AI usage is tracked for your workspace.</p>}
              <p>This does not authorize supplier emails, purchases or customer quotations. Existing sending permissions and both final owner approvals still apply. A company pause stays in effect.</p>
              <OnboardingSubmitForm action={authorizeNativeReadingAction} submitAction={authorizeOnboardingReadingAction} className="space-y-2">
                <input type="hidden" name="readingScope" value={reading.stamp}/>
                <input type="hidden" name="authorizeReading" value="yes"/>
                <Button variant="primary" size="sm">Allow business enquiry reading</Button>
              </OnboardingSubmitForm>
            </>}
          </div>
        </Card>
      </section>

      <section id="commercial-draft-preparation">
        <Card>
          <CardHeader title="Prepare customer quotations and purchase drafts" description="Tell Argus your business's commercial terms once. No quotation or purchase is sent without its separate owner approval." />
          <div className="space-y-3 px-4 py-3 text-xs text-soft">
            {flags.commercial==="ready"?<Notice tone="ok">Current commercial preparation terms and permission are recorded. Both final approvals remain required.</Notice>:flags.commercial==="revoked"?<Notice tone="ok">Commercial draft preparation permission was removed. Existing documents, reading permission and any automation pause were not changed.</Notice>:flags.commercial?<Notice tone="warn">No new commercial permission was saved. Review the current business accounts, pricing rules and terms, then submit the form again.</Notice>:null}
            {!commercial?<p>For the complete email procurement workflow, connect two different Sales and Procurement mailboxes, enable their verified read and send access, finish the business-reading permission for both accounts, and <a href="#pricing" className="text-accent underline">add your margin rule above</a>. Argus cannot guess your commercial terms or use an unverified account.</p>:<>
              {commercial.status==="READY"?<>
              <Notice tone="ok">Commercial preparation is authorized for {commercial.sales} and {commercial.procurement}, using {commercial.activePricingRules} current pricing rule(s). Both final approval buttons are still required to release documents. Any pause stays in effect.</Notice>
              {commercial.previousTerms?<div className="space-y-1"><p>Receiving location: {commercial.previousTerms.receivingLocation}</p><p>Supplier payment terms: {commercial.previousTerms.permittedSupplierPaymentTerms.join("; ")}</p><p>Customer payment and delivery: {commercial.previousTerms.customerQuoteTerms.payment}; {commercial.previousTerms.customerQuoteTerms.delivery}; {commercial.previousTerms.customerQuoteTerms.location}</p><p>Quote validity: {commercial.previousTerms.customerQuoteTerms.validHours/24} days.</p></div>:null}
              <p>You can edit these business defaults without stopping Argus. Open commercial drafts are checked against changed settings before release; previously sent documents do not change.</p>
              <OnboardingSubmitForm action={revokeCommercialDraftingAction} submitAction={revokeOnboardingCommercialAction}><Button variant="secondary" size="sm">Stop commercial draft preparation</Button></OnboardingSubmitForm>
            </>:null}
              <details open={commercial.status!=="READY"} className="space-y-3 rounded-control border border-line p-3">
              <summary className="cursor-pointer font-medium text-ink">{commercial.status==="READY"?"Edit commercial defaults":"Set commercial defaults"}</summary>
              <p>Allow Argus to process matched supplier commercial replies and relevant attached PDFs received on <strong>{commercial.procurement}</strong>, compare independently verified offers, apply your configured {commercial.currency} pricing rules and prepare sales quotations from <strong>{commercial.sales}</strong> and supplier purchase drafts. This does not allow a supplier email or approve a quotation or purchase. Current outreach restrictions and any pause remain in force. Your confirmed prices and terms are checked.</p>
              <OnboardingSubmitForm action={authorizeCommercialDraftingAction} submitAction={authorizeOnboardingCommercialAction} className="space-y-3">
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
                  <label>Configure supplier negotiation timing<select name="negotiationTiming" className={`${inputClass} mt-1`} defaultValue={commercial.previousTerms?.negotiationWindow?"yes":"yes"}><option value="no">No, not yet</option><option value="yes">Yes, use the times below</option></select></label>
                  <p>Choose the hours in which Argus may negotiate. You authorize supplier communication in the next section.</p>
                  <div className="grid gap-3 md:grid-cols-2">
                    <label>Earliest hour (0–23)<input name="negotiationStart" className={`${inputClass} mt-1`} type="number" min={0} max={23} defaultValue={commercial.previousTerms?.negotiationWindow?.startHour??0}/></label>
                    <label>Latest hour (1–24, exclusive)<input name="negotiationEnd" className={`${inputClass} mt-1`} type="number" min={1} max={24} defaultValue={commercial.previousTerms?.negotiationWindow?.endHour??24}/></label>
                    <label>Minimum minutes between messages<input name="negotiationInterval" className={`${inputClass} mt-1`} type="number" min={1} max={43200} defaultValue={commercial.previousTerms?.negotiationWindow?.minIntervalMinutes??60}/></label>
                    <label>Maximum age of supplier quote to negotiate (hours)<input name="negotiationMaxAge" className={`${inputClass} mt-1`} type="number" min={1} max={168} defaultValue={commercial.previousTerms?.negotiationWindow?.maximumAgeHours??168}/></label>
                  </div>
                </div>
                <Button variant="primary" size="sm">{commercial.status==="READY"?"Save commercial defaults":"Authorize preparation using these terms"}</Button>
              </OnboardingSubmitForm>
              </details>
            </>}
          </div>
        </Card>
      </section>


   <section id="supplier-sending-permission"><Card>
    <CardHeader title="4. Let Argus contact suppliers automatically" description="Argus will research suppliers, request quotations, follow up and negotiate within the limits you authorize. It will not commit to a purchase or send a customer quotation without your final approval."/>
    <div className="space-y-3 px-4 py-3 text-xs">
    {supplierSetup.status==="AUTHORIZED"?<Notice tone={supplierSetup.negotiation&&supplierSetup.reminderDelayHours?"ok":"warn"}>Supplier email permission is active {supplierSetup.untilRevoked?"until you revoke it":"until "+new Date(supplierSetup.expiresAt).toLocaleDateString("en-GB")}. {supplierSetup.negotiation&&supplierSetup.reminderDelayHours?"Negotiation and one unanswered-RFQ reminder are enabled.":"Enable negotiation and reminders below to finish full automation."} {!supplierSetup.untilRevoked?" Renew before expiry so new RFQs do not stop.":""}</Notice>:supplierSetup.status==="PAUSED"?<Notice tone="warn">Your company deliberately paused automation. You can <a className="underline" href="/settings/automation">review that pause</a> before starting.</Notice>:null}
    {commercial?.status==="READY"&&emailReady&&procurement?<OnboardingSubmitForm action={saveVerifiedOutreachPolicyAction} submitAction={saveOnboardingOutreachAction} className="grid gap-3 sm:grid-cols-2">
      <input type="hidden" name="returnTo" value="onboarding"/><input type="hidden" name="mode" value="enable"/><input type="hidden" name="mailboxConnectionId" value={procurement.id}/>
      <p className="sm:col-span-2">Send from <strong>{procurement.address}</strong>. Review these proposed operational limits; you can change them to suit your genuine supplier workload.</p>
      <label>Suppliers per enquiry<input name="maxRecipientsPerEnquiry" type="number" min={1} max={12} defaultValue={12} required className={inputClass}/></label>
      <label>Supplier emails per enquiry<input name="maxSendsPerEnquiry" type="number" min={1} max={48} defaultValue={48} required className={inputClass}/></label>
      <label>Supplier emails per day<input name="maxSendsPerDay" type="number" min={1} max={1000} defaultValue={1000} required className={inputClass}/></label>
      <label>How long should Argus keep contacting suppliers?<select name="duration" defaultValue="fixed" className={inputClass}><option value="fixed">For a set number of days</option><option value="until-revoked">Until I turn it off</option></select></label><label>Authorization days (for a fixed period only)<input name="validDays" type="number" min={1} max={30} defaultValue={30} required className={inputClass}/></label>
      <label>Hours to wait before one unanswered-RFQ reminder<input name="reminderDelayHours" type="number" min={1} max={12} defaultValue={12} required className={inputClass}/></label>
      <input type="hidden" name="activateSupplierAutomation" value="yes"/>
      <input type="hidden" name="preliminaryOptions" value="yes"/>
      <input type="hidden" name="negotiation" value="yes"/>
      <input type="hidden" name="reminder" value="yes"/>
      <label className="sm:col-span-2 rounded-control border border-line p-3"><input type="checkbox" name="confirm" value="yes" required/> I authorize Argus to send nonbinding RFQs, preliminary supplier questions, one unanswered-RFQ reminder per supplier and nonbinding negotiations from this inbox within the stated limits and selected duration. I can revoke the permission at any time. I still approve the final customer quotation and supplier purchase order separately.</label>
      <Button variant="primary" size="sm">Start automatic supplier communication</Button>
    </OnboardingSubmitForm>:<p>Finish the two inboxes and business terms above first.</p>}
    </div></Card></section>
   <BuyerClarificationConsent owner={owner} onboarding />
   <Card><CardHeader title="Ready to get started?" description="Confirm your actual business details, both inboxes, pricing, commercial terms and automatic supplier communication above."/>
    <div className="px-4 py-3 space-y-2">
    {!workerHealthy?<Notice tone="warn">Argus is checking its processing service. Contact your Argus support team if this persists. You do not need to configure a worker.</Notice>:null}
    <OnboardingSubmitForm action={completeOnboardingAction} submitAction={completeOnboardingSetupAction}><Button variant="primary" size="sm" disabled={!ready}>Mark setup complete</Button></OnboardingSubmitForm>
    {org?.onboardingCompletedAt?<Link href="/" className="text-sm text-accent underline">Go to dashboard</Link>:null}
    </div></Card>
 </div>;
}
