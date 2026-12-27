import Link from "next/link";
import {readNativePreliminaryCorrespondence,readNativeOrdinaryCorrespondence} from "@/lib/procurement/supplierCorrespondenceView";
import {readRetainedUnmatchedSupplierSource} from "@/lib/procurement/retainedSupplierSourceView";
import { optionCorrespondenceKinds, optionReceipt, scopedOptionAttachmentReceipt, verifiedOptionAttachmentStatus, verifiedOptionCorrespondence } from "@/lib/commercial/optionCorrespondence";
import { db } from "@/lib/db";
import { requireOwner } from "@/lib/auth";
import { parseJson } from "@/lib/json";
import { formatDateTime, formatMoney, truncate } from "@/lib/format";
import { Badge, ButtonLink, EmptyState, Notice } from "@/components/ui";
import { DocumentReviewCard } from "@/components/document-review";
import { AgentQueue, AgentWorkspace } from "@/components/agent-workspace";
import { Inbox } from "lucide-react";
import type { DocumentPackageSummary } from "@/lib/intake/documentIntelligence";

export const dynamic = "force-dynamic";

type Evidence = {
  source?: string | null;
  locator?: string | null;
  quote?: string | null;
  method?: string | null;
};

type QuotedItem = {
  description?: string | null;
  matched_rfq_item_ref?: string | null;
  price_basis?: "UNIT" | "TOTAL" | "UNKNOWN" | null;
  stated_specifications?: {
    product_type?: string | null;
    material?: string | null;
    grade?: string | null;
    diameter?: string | null;
    length?: string | null;
    pressure_class?: string | null;
    standard?: string | null;
    finish?: string | null;
    other?: Record<string, string> | null;
  } | null;
  unit_price?: number | null;
  total_price?: number | null;
  quantity?: number | null;
  unit_of_measure?: string | null;
  minimum_order_quantity?: number | null;
  lead_time?: string | null;
  lead_time_days?: number | null;
  shipping_cost?: number | null;
  taxes?: number | null;
  validity?: string | null;
  payment_terms?: string | null;
  availability?: string | null;
  notes?: string | null;
  alternative_to?: string | null;
  evidence?: Evidence[];
  irrelevant?: boolean;
};

type AiConflict = {
  field: string;
  deterministic: string | number | null;
  ai: string | number | null;
  source?: string | null;
};

type ExtractedTerms = {
  unitPrice?: number | null;
  currency?: string | null;
  moq?: number | null;
  leadTimeDays?: number | null;
  shippingCost?: number | null;
  taxes?: number | null;
  otherCharges?: number | null;
  paymentTerms?: string | null;
  validityDays?: number | null;
  validityText?: string | null;
  description?: string | null;
  missingCommercial?: string[];
  quotedItems?: QuotedItem[];
  conflicts?: AiConflict[];
  clarificationsRequired?: string[];
  aiStatus?: string | null;
  aiError?: string | null;
  aiIntent?: string | null;
  aiConfidence?: number | null;
  provenance?: Record<string, string>;
  review?: { confirmedAt?: string; confirmedBy?: string } | null;
  ownerCorrections?: Record<string, { value: string | number | null; by: string; at: string }>;
};

type Correlation = {
  method?: string;
  confidence?: number;
  reasons?: string[];
  possible?: Array<{ quoteId: string; confidence: number; method: string }>;
  attachmentFailures?: string[];
  documentExtraction?: Array<{ filename: string; status: string; note?: string | null; sourceRefs?: string[] }>;
  documentPackage?: DocumentPackageSummary | null;
  offerIds?: string[];
  aiExtraction?: {
    status?: string | null;
    error?: string | null;
    intent?: string | null;
    supplierName?: string | null;
    confidence?: number | null;
    clarificationsRequired?: string[];
    conflicts?: AiConflict[];
    generalTerms?: {
      currency?: string | null;
      validity?: string | null;
      payment_terms?: string | null;
      delivery_terms?: string | null;
      shipping_terms?: string | null;
      tax_terms?: string | null;
    } | null;
    usage?: { inputTokens?: number; outputTokens?: number; model?: string } | null;
  } | null;
};

function readable(value: unknown): string {
  if (value == null || value === "") return "unknown";
  return String(value);
}

function specEntries(item: QuotedItem): Array<[string, string]> {
  const spec = item.stated_specifications;
  if (!spec) return [];
  const entries: Array<[string, string | null | undefined]> = [
    ["Type", spec.product_type],
    ["Material", spec.material],
    ["Grade", spec.grade],
    ["Diameter", spec.diameter],
    ["Length", spec.length],
    ["Pressure class", spec.pressure_class],
    ["Standard", spec.standard],
    ["Finish", spec.finish],
    ...Object.entries(spec.other ?? {}),
  ];
  return entries
    .filter((entry): entry is [string, string] => Boolean(entry[1]))
    .map(([labelText, value]) => [labelText, value]);
}

function AiStatusBadge({ status }: { status: string | null | undefined }) {
  if (!status) return <Badge>AI not run</Badge>;
  const tone = status === "OK" ? "ok" : status === "FAILED" ? "danger" : "warn";
  return <Badge tone={tone}>AI {status.replaceAll("_", " ").toLowerCase()}</Badge>;
}

function RetainedOriginal({source}:{source:Awaited<ReturnType<typeof readRetainedUnmatchedSupplierSource>>}){
 if(!source)return null;
 return <details className="my-2 rounded-control border border-line px-3 py-2 text-xs">
   <summary className="font-medium">Retained original supplier message (read only)</summary>
   <p className="my-2 text-muted">Not a verified quotation. No procurement action was started by retaining this source.</p>
   {source.bodyTruncated||source.attachmentIncomplete?<p className="text-muted">The original packet is incomplete; no missing evidence is inferred.</p>:null}
   <p className="font-medium break-words">{source.subject??"No subject"}</p>
   <pre className="mt-2 whitespace-pre-wrap break-words font-sans">{source.body??"No retained text"}</pre>
   {source.attachments.length?<ul className="mt-2 space-y-1">{source.attachments.map(a=><li key={a.id}><a className="underline" href={`/api/files/${encodeURIComponent(a.id)}`}>{a.filename}</a></li>)}</ul>:null}
 </details>;
}

function NativeSourceObservations({source}:{source:import("@/lib/procurement/supplierReplySourceInspection").SourceInspection|null}){
 if(!source)return null;
 return <details className="mt-2 rounded-control border border-line p-2 text-xs text-soft">
  <summary className="cursor-pointer font-medium">Original supplier observations (not verified pricing)</summary>
  <p className="mt-1">These are the supplier&apos;s stated text or cells, not matched offers or a request for approval.</p>
  {source.warnings.map((w,i)=><p key={i} className="mt-1">{w}</p>)}
  {source.observations.length>0?<ul className="mt-2 divide-y divide-line">{source.observations.map((o,i)=><li key={i} className="py-1 break-words">
   <p className="font-medium">{o.locator}</p><p className="whitespace-pre-wrap">{o.literal.join(" | ")}</p>
   {o.amount?<p>Written unit price: {o.amount.written} {o.amount.currency??"(currency unknown)"}</p>:null}
  </li>)}</ul>:null}
  {source.files.map((f,i)=><p key={i} className="mt-1 break-words">{f.filename}: {f.status.toLowerCase().replaceAll("_"," ")}</p>)}
 </details>;
}

export default async function SupplierRepliesPage({
  searchParams,
}: {
  searchParams: Promise<{ error?: string; saved?: string; view?: string; after?: string; enquiry?:string }>;
}) {
  const user = await requireOwner();
  const tz = user.organizationTimezone;
  const flags = await searchParams;
  if (flags.view !== "tools") {
    // This is a correspondence log, not a work queue. Include grouped/legacy
    // replies and unmatched evidence; matching a message never verifies a price.
    const scope=flags.enquiry?await db.enquiry.findFirst({where:{organizationId:user.organizationId,id:flags.enquiry},select:{id:true}}):null;
    let scopedReplyIds:string[]|null=flags.enquiry?[]:null;
    if(scope){
      const [normal,preliminary]=await Promise.all([
        db.sourcingMessage.findMany({where:{organizationId:user.organizationId,enquiryId:scope.id,kind:"PROCUREMENT_AGENT_REPLY",status:"RECEIVED"},select:{decisionJson:true},take:200,orderBy:{receivedAt:"desc"}}),
        db.sourcingEvent.findMany({where:{organizationId:user.organizationId,enquiryId:scope.id,type:"NATIVE_PRELIMINARY_REPLY_SOURCE"},select:{payloadJson:true},take:200,orderBy:{createdAt:"desc"}})
      ]);
      scopedReplyIds=[...new Set([...normal.map(r=>r.decisionJson),...preliminary.map(r=>r.payloadJson)].flatMap(raw=>{const p=parseJson<{replyId?:string}>(raw,{});return typeof p.replyId==="string"?[p.replyId]:[]}))];
    }
    const cursor=flags.after&&flags.after.length<=180?await db.supplierEmailReply.findFirst({where:{organizationId:user.organizationId,id:flags.after,...(scopedReplyIds?{AND:[{id:{in:scopedReplyIds}}]}:{})},select:{id:true}}):null;
    const timeline = await db.supplierEmailReply.findMany({
      where: { organizationId: user.organizationId,...(scopedReplyIds?{id:{in:scopedReplyIds}}:{}) },
      orderBy: [{ receivedAt: "desc" }, { id: "desc" }], take: 50,...(cursor?{cursor:{id:cursor.id},skip:1}:{}),
      select: { id: true, receivedAt: true, fromAddress: true, subject: true, matchingStatus: true, inReplyTo:true,correlationJson:true,mailboxRole:true,mailboxAddress:true,extractedJson:true },
    });
    // An options reply is linked to a nonbinding research request, not a priced RFQ.
    // Never infer this display from its subject or the supplier's words.
    const parents=timeline.flatMap(reply => { const claim=optionReceipt(reply)??scopedOptionAttachmentReceipt(reply); return claim ? [claim.outboundId] : []; });
    const records=parents.length ? await db.outboundMessage.findMany({
      where:{ organizationId:user.organizationId, id:{in:[...new Set(parents)]}, kind:{in:optionCorrespondenceKinds}, status:"SENT", relatedType:"Enquiry" },
      select:{id:true,recipient:true,providerMessageId:true,relatedId:true,metadataJson:true},
    }) : [];
    const optionReplies=new Set(timeline.filter(reply => records.some(out => verifiedOptionCorrespondence(reply,out))).map(r => r.id));
    const attachmentStates=new Map(timeline.flatMap(reply=>{const state=records.map(out=>verifiedOptionAttachmentStatus(reply,out)).find(Boolean);return state?[[reply.id,state] as const]:[];}));
    const {readSupplierReplySourceInspection}=await import("@/lib/procurement/supplierReplySourceInspection");
    const matchedInspections=new Map(await Promise.all(timeline.filter(r=>r.matchingStatus==="MATCHED"&&r.extractedJson?.includes('"nativeSourceInspection"')).map(async r=>[r.id,await readSupplierReplySourceInspection(user.organizationId,user.id,r.id)] as const)));
    const nativeSources = new Map(await Promise.all(timeline.filter(r=>r.matchingStatus==="MATCHED"&&r.mailboxRole==="PROCUREMENT").map(async r=>[r.id,parseJson<{purpose?:string}>(r.correlationJson,{}).purpose==="NATIVE_PRELIMINARY_OPTIONS_ONLY"?await readNativePreliminaryCorrespondence(user.organizationId,user.id,r.id):await readNativeOrdinaryCorrespondence(user.organizationId,user.id,r.id)] as const)));
    const visibleTimeline=flags.enquiry?timeline.filter(r=>nativeSources.get(r.id)?.enquiryId===scope?.id):timeline;
    const linked = visibleTimeline.filter((r) => r.matchingStatus === "MATCHED" || optionReplies.has(r.id)).length;
    const originals=new Map(await Promise.all(timeline.filter(r=>r.matchingStatus==="UNMATCHED").map(async r=>[r.id,await readRetainedUnmatchedSupplierSource(user.organizationId,user.id,r.id)] as const)));
    return (
      <AgentWorkspace title="Supplier correspondence"
        description="Recent supplier replies and their links to requests. No product review is required here."
        icon={Inbox} metrics={[{ label: "Recent replies", value: visibleTimeline.length }, { label: "Linked", value: linked }]}
        actions={<ButtonLink href="/suppliers/replies?view=tools">Historical document details</ButtonLink>}>
        {flags.error ? <Notice tone="danger" title="Action could not be completed">{flags.error}</Notice> : null}

        <AgentQueue id="supplier-correspondence-log" title={flags.enquiry?"Supplier replies for this enquiry":flags.after?"Earlier supplier replies":"Latest 50 replies"} count={visibleTimeline.length}>
          {visibleTimeline.length === 0 ? <p className="p-4 text-sm text-muted">No replies received yet.</p> : (
            <ul className="divide-y divide-line">{visibleTimeline.map((r) => (
              <li key={r.id} className="px-4 py-3">
                <p className="text-sm font-medium">{r.subject || "No subject"}</p>
                <p className="text-xs text-muted">{r.fromAddress} · {formatDateTime(r.receivedAt, tz)}</p>
                <Badge>{attachmentStates.get(r.id)==="UNRESOLVED"?"Supplier attachment not read":
                  attachmentStates.get(r.id)==="PARTIAL"?"Some attachment rows read":
                  nativeSources.has(r.id)&&nativeSources.get(r.id)&&parseJson<{purpose?:string}>(r.correlationJson,{}).purpose==="NATIVE_PRELIMINARY_OPTIONS_ONLY"?"Supplier options (not an exact quote)":optionReplies.has(r.id)?"Supplier options (not an exact quote)":r.matchingStatus === "MATCHED" ? "Linked to request" : "Not linked"}</Badge>
                {attachmentStates.has(r.id)?<p className="mt-1 text-xs text-muted">This reply was not used for pricing.</p>:null}
                {(() => {const source=nativeSources.get(r.id);if(!source)return null;return <details className="my-2 rounded-control border border-line p-3 text-xs">
                  <summary className="cursor-pointer font-medium">View retained supplier reply</summary>
                  <p className="mt-2"><Link className="text-accent hover:underline" href={`/enquiries/${source.enquiryId}`}>{source.caseRef}</Link> | Original supplier evidence; matching does not establish a firm price.</p>
                  <pre className="mt-2 whitespace-pre-wrap break-words font-sans">{source.body||"No retained body"}</pre>
                  {source.attachments.length?<ul className="mt-2 space-y-1">{source.attachments.map(a=><li key={a.id}><Link className="underline" href={`/api/files/${encodeURIComponent(a.id)}`}>{a.filename}</Link> | {a.sizeBytes} bytes</li>)}</ul>:null}
                </details>})()}
                <RetainedOriginal source={originals.get(r.id)??null}/>
                <NativeSourceObservations source={matchedInspections.get(r.id)??null}/>
              </li>
            ))}</ul>
          )}
          <div className="flex gap-4 px-4 py-3 text-xs">{flags.after?<Link className="text-accent underline" href={flags.enquiry?`/suppliers/replies?enquiry=${encodeURIComponent(flags.enquiry)}`:"/suppliers/replies"}>Latest replies</Link>:null}{timeline.length===50?<Link className="text-accent underline" href={`/suppliers/replies?after=${encodeURIComponent(timeline[timeline.length-1].id)}${flags.enquiry?"&enquiry="+encodeURIComponent(flags.enquiry):""}`}>Older replies</Link>:null}</div>
        </AgentQueue>
      </AgentWorkspace>
    );
  }

  const replies = await db.supplierEmailReply.findMany({
    where: { organizationId: user.organizationId },
    orderBy: { receivedAt: "desc" },
    take: 50,
    include: {
      supplier: { select: { organizationId: true, name: true, email: true } },
      supplierQuote: { select: { id: true, organizationId: true } },
      attachments: {where:{organizationId:user.organizationId}},
    },
  });

  const originals=new Map(await Promise.all(replies.filter(r=>r.matchingStatus==="UNMATCHED").map(async r=>[r.id,await readRetainedUnmatchedSupplierSource(user.organizationId,user.id,r.id)] as const)));

  const possibleQuoteIds = [
    ...new Set(
      replies.flatMap((reply) =>
        parseJson<Correlation>(reply.correlationJson, {}).possible?.map((entry) => entry.quoteId) ?? [],
      ),
    ),
  ];
  const possibleQuotes = possibleQuoteIds.length
    ? await db.supplierQuote.findMany({
        where: { organizationId: user.organizationId, id: { in: possibleQuoteIds } },
        select: {
          id: true,
          subject: true,
          status: true,
          supplierId: true,
          enquiryItem: {
            select: { organizationId: true, description: true, enquiry: { select: { organizationId: true, publicRef: true } } },
          },
        },
      })
    : [];
  const quoteById = new Map(possibleQuotes.filter(q=>!q.enquiryItem||(q.enquiryItem.organizationId===user.organizationId&&q.enquiryItem.enquiry.organizationId===user.organizationId)).map((quote) => [quote.id, quote]));

  return (
    <AgentWorkspace
      title="Historical supplier reply details"
      description="Read-only historical correspondence, preserved source documents and earlier extraction evidence. Active procurement decisions remain in Enquiries."
      icon={Inbox}
      metrics={[
        { label: "Historical replies", value: replies.length },
        { label: "Unresolved legacy links", value: replies.filter((reply) => reply.matchingStatus === "UNMATCHED" || reply.matchingStatus === "NEEDS_REVIEW").length, emphasis: true },
        { label: "Unknown senders", value: replies.filter((reply) => !reply.supplierId).length },
      ]}
      actions={<ButtonLink href="/suppliers">Back to suppliers</ButtonLink>}
    >

      {flags.error ? (
        <Notice tone="danger" title="Could not complete that action">
          {flags.error}
        </Notice>
      ) : null}


      <Notice tone="info" title="Historical terms are read-only">
        Original observations are retained as evidence; they cannot create an offer, RFQ, approval or purchase.
      </Notice>

      <AgentQueue id="supplier-reply-queue" title="Supplier email replies" count={replies.length}>
        {replies.length === 0 ? (
          <EmptyState
            icon={<Inbox size={20} aria-hidden />}
            title="No supplier replies received"
            description="Historical supplier correspondence and its retained source details will appear here."
          />
        ) : (
          <ul className="divide-y divide-line">
            {replies.map((reply) => {
              const terms = parseJson<ExtractedTerms>(reply.extractedJson, {});
              const correlation = parseJson<Correlation>(reply.correlationJson, {});
              const ai = correlation.aiExtraction ?? null;
              const aiStatus = ai?.status ?? terms.aiStatus ?? null;
              const intent = ai?.intent ?? terms.aiIntent ?? null;
              const aiQuotedItems = (ai as { quotedItems?: QuotedItem[] } | null)?.quotedItems ?? [];
              const quotedItems = terms.quotedItems ?? aiQuotedItems;
              const conflicts = ai?.conflicts ?? terms.conflicts ?? [];
              const clarifications = ai?.clarificationsRequired ?? terms.clarificationsRequired ?? [];
              const general = ai?.generalTerms ?? null;
              const candidates = (correlation.possible ?? [])
                .map((entry) => ({ entry, quote: quoteById.get(entry.quoteId) }))
                .filter((item) => item.quote);
              return (
                <li key={reply.id} className="px-5 py-5 sm:px-6">
                  <header className="mb-4 grid items-start gap-3 border-b border-line pb-4 lg:grid-cols-[minmax(0,1fr)_auto]">
                    <div className="min-w-0">
                      <p className="text-xs font-medium text-muted">{formatDateTime(reply.receivedAt, tz)}</p>
                      <h3 className="mt-1 break-words font-serif text-2xl font-medium leading-tight tracking-tight text-ink">{reply.subject || "(no subject)"}</h3>
                      <p className="mt-1 break-words text-xs text-soft">
                        {(reply.supplier&&reply.supplier.organizationId===user.organizationId?reply.supplier.name:null) ?? reply.fromName ?? "Unknown sender"} · {reply.fromAddress}
                      </p>
                    </div>
                    <div className="flex flex-wrap items-center gap-1.5 lg:justify-end">
                      <Badge tone={reply.matchingStatus === "MATCHED" ? "ok" : "warn"}>
                        {reply.matchingStatus.replaceAll("_", " ").toLowerCase()}
                      </Badge>
                      <AiStatusBadge status={aiStatus} />
                      {intent ? <Badge>{intent.replaceAll("_", " ").toLowerCase()}</Badge> : null}
                      {terms.review?.confirmedAt ? <Badge tone="ok">checked</Badge> : null}
                    </div>
                  </header>
                  <div className="space-y-4">
                    <p className="whitespace-pre-wrap break-words text-xs text-soft">
                      {truncate(reply.bodySummary ?? "", 600)}
                    </p>
                    <RetainedOriginal source={originals.get(reply.id)??null}/>

                    <DocumentReviewCard
                      attachments={reply.attachments.filter(a=>a.organizationId===user.organizationId)}
                      summary={correlation.documentPackage ?? null}




                      title="Supplier documents"
                    />

                    <div className="rounded-control border border-line bg-elevated/40 px-2 py-1.5">
                      <p className="text-[11px] text-soft">
                        <span className="font-medium text-ink">RFQ match:</span>{" "}
                        {reply.matchingStatus === "MATCHED"
                          ? `strong evidence (${correlation.method?.replaceAll("_", " ") ?? "deterministic"})`
                          : reply.matchingStatus === "NEEDS_REVIEW"
                            ? "weak or ambiguous historical evidence; no confirmed RFQ link"
                            : "no deterministic identifier matched"}
                        {typeof correlation.confidence === "number"
                          ? ` · ${Math.round(correlation.confidence * 100)}%`
                          : ""}
                      </p>
                      {correlation.reasons && correlation.reasons.length > 0 ? (
                        <p className="mt-1 text-[11px] text-muted">{correlation.reasons.join(" ")}</p>
                      ) : null}
                    </div>

                    {aiStatus && aiStatus !== "OK" ? (
                      <Notice tone={aiStatus === "FAILED" ? "warn" : "info"} title="AI reading pass not available">
                        {ai?.error ?? terms.aiError ?? "The earlier reading pass is retained; historical extraction is not rerun."}
                      </Notice>
                    ) : null}

                    <div className="grid gap-2 sm:grid-cols-4">
                      {[
                        ["Unit price", terms.unitPrice != null ? formatMoney(terms.unitPrice, terms.currency ?? "AED") : "unknown"],
                        ["Currency", terms.currency ?? "unknown"],
                        ["MOQ", terms.moq != null ? String(terms.moq) : "unknown"],
                        ["Lead time", terms.leadTimeDays != null ? `${terms.leadTimeDays} days` : "unknown"],
                        ["Shipping", terms.shippingCost != null ? formatMoney(terms.shippingCost, terms.currency ?? "AED") : "unknown"],
                        ["Taxes", terms.taxes != null ? formatMoney(terms.taxes, terms.currency ?? "AED") : "unknown"],
                        ["Other charges", terms.otherCharges != null ? formatMoney(terms.otherCharges, terms.currency ?? "AED") : "unknown"],
                        ["Payment terms", terms.paymentTerms ?? general?.payment_terms ?? "unknown"],
                        ["Validity", terms.validityDays != null ? `${terms.validityDays} days` : terms.validityText ?? general?.validity ?? "unknown"],
                        ["Delivery terms", general?.delivery_terms ?? "unknown"],
                      ].map(([labelText, value]) => (
                        <div key={labelText} className="rounded-control border border-line px-2 py-1.5">
                          <p className="text-[10px] uppercase tracking-wide text-muted">{labelText}</p>
                          <p className="text-xs text-ink">{value}</p>
                        </div>
                      ))}
                    </div>

                    {terms.missingCommercial && terms.missingCommercial.length > 0 ? (
                      <p className="text-[11px] text-warn">
                        Not stated by the supplier: {terms.missingCommercial.join(", ")}. These remain unknown, not zero.
                      </p>
                    ) : null}

                    {quotedItems.length > 0 ? (
                      <div className="space-y-2">
                        <p className="text-[11px] font-medium text-soft">
                          Quoted products ({quotedItems.length})
                          {ai?.confidence != null ? ` · AI confidence ${Math.round(ai.confidence * 100)}%` : ""}
                        </p>
                        {quotedItems.map((item, index) => {
                          const price =
                            item.price_basis === "TOTAL" ? item.total_price : item.unit_price ?? item.total_price;
                          const specs = specEntries(item);
                          return (
                            <div
                              key={`${reply.id}-item-${index}`}
                              className={`space-y-1.5 rounded-control border px-2 py-2 ${
                                item.irrelevant ? "border-line opacity-60" : "border-line bg-elevated/20"
                              }`}
                            >
                              <div className="flex flex-wrap items-start justify-between gap-2">
                                <div className="min-w-0">
                                  <p className="text-xs font-medium text-ink">{item.description ?? "Unnamed product"}</p>
                                  <p className="text-[10px] text-muted">
                                    {item.matched_rfq_item_ref ? `RFQ line ${item.matched_rfq_item_ref} · ` : ""}
                                    {item.alternative_to ? `alternative to ${item.alternative_to} · ` : ""}
                                    {item.irrelevant ? "marked irrelevant" : "included"}
                                  </p>
                                </div>
                                <div className="text-right text-xs">
                                  <p className="text-ink">
                                    {price != null ? formatMoney(price, terms.currency ?? general?.currency ?? "AED") : "price unknown"}
                                  </p>
                                  <p className="text-[10px] text-muted">
                                    {item.price_basis === "TOTAL" ? "stated total" : item.price_basis === "UNIT" ? "unit price" : "basis unclear"}
                                  </p>
                                </div>
                              </div>
                              <div className="grid gap-1 text-[11px] text-soft sm:grid-cols-4">
                                <span>Qty: {readable(item.quantity)} {item.unit_of_measure ?? ""}</span>
                                <span>MOQ: {readable(item.minimum_order_quantity)}</span>
                                <span>Lead: {item.lead_time_days != null ? `${item.lead_time_days} days` : item.lead_time ?? "unknown"}</span>
                                <span>Validity: {item.validity ?? "unknown"}</span>
                                <span>Availability: {item.availability ?? "unknown"}</span>
                                <span>Payment: {item.payment_terms ?? "unknown"}</span>
                                <span>Shipping: {item.shipping_cost != null ? formatMoney(item.shipping_cost, terms.currency ?? "AED") : "unknown"}</span>
                                <span>Taxes: {item.taxes != null ? formatMoney(item.taxes, terms.currency ?? "AED") : "unknown"}</span>
                              </div>
                              {specs.length > 0 ? (
                                <p className="text-[11px] text-soft">
                                  {specs.map(([labelText, value]) => `${labelText}: ${value}`).join(" · ")}
                                </p>
                              ) : null}
                              {item.notes ? <p className="text-[11px] text-muted">{item.notes}</p> : null}
                              {item.evidence && item.evidence.length > 0 ? (
                                <ul className="space-y-0.5 text-[10px] text-muted">
                                  {item.evidence.slice(0, 4).map((evidence, evidenceIndex) => (
                                    <li key={`${reply.id}-item-${index}-evidence-${evidenceIndex}`}>
                                      {evidence.source}
                                      {evidence.locator ? ` · ${evidence.locator}` : ""}
                                      {evidence.quote ? `: “${truncate(evidence.quote, 160)}”` : ""}
                                    </li>
                                  ))}
                                </ul>
                              ) : null}
                            </div>
                          );
                        })}
                      </div>
                    ) : null}

                    {conflicts.length > 0 ? (
                      <Notice tone="warn" title="Conflicting values retained">
                        <ul className="space-y-0.5 text-[11px]">
                          {conflicts.slice(0, 8).map((conflict, index) => (
                            <li key={`${reply.id}-conflict-${index}`}>
                              {conflict.field}: document says {readable(conflict.deterministic)}, AI read {readable(conflict.ai)}. The
                              document value is kept.
                            </li>
                          ))}
                        </ul>
                      </Notice>
                    ) : null}

                    {clarifications.length > 0 ? (
                      <div className="rounded-control border border-line px-2 py-1.5">
                        <p className="text-[11px] font-medium text-warn">Needs clarification</p>
                        <ul className="mt-1 space-y-0.5 text-[11px] text-soft">
                          {clarifications.slice(0, 8).map((entry, index) => (
                            <li key={`${reply.id}-clarification-${index}`}>{entry}</li>
                          ))}
                        </ul>
                      </div>
                    ) : null}

                    {correlation.attachmentFailures && correlation.attachmentFailures.length > 0 ? (
                      <Notice tone="warn" title="Some attachments could not be read">
                        <ul className="space-y-0.5 text-[11px]">
                          {correlation.attachmentFailures.slice(0, 6).map((failure, index) => (
                            <li key={`${reply.id}-attachment-failure-${index}`}>{failure}</li>
                          ))}
                        </ul>
                      </Notice>
                    ) : null}

                    {correlation.documentExtraction && correlation.documentExtraction.length > 0 ? (
                      <p className="text-[10px] text-muted">
                        Files read:{" "}
                        {correlation.documentExtraction
                          .map(
                            (document) =>
                              `${document.filename} (${document.status.toLowerCase()}${
                                document.sourceRefs && document.sourceRefs.length > 0 ? ` · ${document.sourceRefs.slice(0, 3).join(", ")}` : ""
                              })`,
                          )
                          .join(" · ")}
                      </p>
                    ) : null}

                    {candidates.length > 0 ? (
                      <div className="space-y-2 rounded-control border border-line bg-elevated/40 p-2">
                        <p className="text-[11px] font-medium text-soft">Historical possible RFQs (not confirmed)</p>
                        {candidates.map(({ entry, quote }) => (
                          <div key={entry.quoteId} className="min-w-0">
                            <p className="truncate text-xs text-ink">{quote?.enquiryItem?.enquiry.publicRef ?? "RFQ"} · {quote?.enquiryItem?.description ?? quote?.subject ?? entry.quoteId}</p>
                            <p className="text-[10px] text-muted">{Math.round(entry.confidence * 100)}% · {entry.method.replaceAll("_", " ")}</p>
                          </div>
                        ))}
                      </div>
                    ) : null}

                    {reply.supplierQuote?.organizationId===user.organizationId ? (
                      <p className="text-[11px] text-muted">
                        Historically attached to an RFQ. This record cannot establish current commercial authority.
                      </p>
                    ) : null}

                    <div className="flex flex-wrap items-center gap-2 border-t border-line pt-2">
                      <span className="text-[10px] text-muted">
                        Attachments: {parseJson<Array<{ filename: string }>>(reply.attachmentsJson, []).length}
                        {correlation.offerIds && correlation.offerIds.length > 0 ? ` · Draft offers: ${correlation.offerIds.length}` : ""}
                      </span>
                    </div>
                  </div>
                </li>
              );
            })}
          </ul>
        )}
      </AgentQueue>
    </AgentWorkspace>
  );
}
