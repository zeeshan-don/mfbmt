import { parseIndustrialSpecJson } from "../catalog/industrialSpec";
import { allocateLandedMinor, type CostBasket } from "./basketCost";
import { priceStandardFreight, standardFreightFromVersion, type StandardFreightPrice } from "./standardFreight";
import { expressFeeFromVersion, loadExpressConversions, priceExpressFee, type ExpressPriceEvidence } from "./expressFee";
import { loadNativeProposalScope, provisionalOfferReason } from "./nativeProposalScope";
import { createHash } from "node:crypto";
import {partnerAuthorityState} from "../procurement/signedOfferAuthority";
import { Prisma } from "@prisma/client";
import { db, rawDb } from "../db";
import { writeAudit } from "../audit";
import { parseJson, stringifyJson } from "../json";
import { sourcingNow } from "./clock";
import { companyQuantityOfferFence, quantityHoldReason, staleOfferReason } from "./company-quantity-offer-fence";
import { getSourcingPolicy, readExistingSourcingPolicy, isCompanyRoundMode, type SourcingPolicyRecord } from "./policy";
import {
  solveDeliveredBasket,
  toMinor,
  fromMinor,
  type SolverLine,
  type SolverOffer,
  type SolverPolicy,
  type SolverResult,
} from "./solver";

/** Owner pins require the same verified match accepted by purchase creation. */
export function isVerifiedOfferSpecification(matchStatus: string | null | undefined): boolean {
  return matchStatus === "EXACT" || matchStatus === "EQUIVALENT";
}

type LatestVersion = {
  id: string;
  enquiryId: string;
  enquiryItemId: string;
  threadId: string;
  supplierId: string;
  supplierName: string;
  version: number;
  status: string;
  responseStatus: string;
  unitPrice: unknown;
  currency: string | null;
  priceBasis: string;
  quantityAvailable: number | null;
  moq: number | null;
  packSize: number | null;
  leadTimeDays: number | null;
  expressLeadTimeDays: number | null;
  expressSurchargePerShipment: unknown;
  sourceReplyId: string | null;
  evidenceJson: string;
  freightPerShipment: unknown;
  validityDate: Date | null;
  matchStatus: string;
  eligible: boolean;
  exclusionReason: string | null;
  receivedAt: Date;
};

type PlanRow = Awaited<ReturnType<typeof db.sourcingAllocationPlan.findFirst>>;

export type AllocationSummary = {
  planId: string;
  version: number;
  status: string;
  currency: string;
  standardTotal: number | null;
  fasterDeadline: string | null;
  fasterTotal: number | null;
  firstComparableTotal: number | null;
  quotedReduction: number;
  realizedSavings: number;
  coverage: Record<string, unknown>;
  supplierTotals: Array<Record<string, unknown>>;
  solverStatus: string;
  nodes: number;
  tieBreak: string;
  inputHash: string;
};

function planInputHash(input: {
  policy: SourcingPolicyRecord;
  requiredDate: Date | null;
  fasterDeadline: Date | null;
  lines: Array<{ enquiryItemId: string; quantity: number; stockQty: number; matchedProductId: string | null }>;
  offers: Array<{
    id: string;
    enquiryItemId: string;
    versionId: string;
    unitPrice: unknown;
    currency: string | null;
    eligible: boolean;
    moq: number | null;
    packSize: number | null;
    leadTimeDays: number | null;
    expressLeadTimeDays: number | null;
    expressSurcharge: unknown;
    freight: unknown;
    validityDate: Date | null;
    responseStatus: string;
    priceBasis: string;
  }>;
  initialOffers: Array<{ id: string; versionId: string; unitPrice: unknown; eligible: boolean }>;
  expressPrices: Record<string, ExpressPriceEvidence>;
  standardFreightPrices: Record<string,StandardFreightPrice>;
  overrides: Record<string, string>;
}): string {
  return createHash("sha256").update(JSON.stringify(input)).digest("hex");
}

async function loadFxRates(
  offers: Array<{ currency: string | null }>,
  client: Pick<Prisma.TransactionClient, "exchangeRate"> = db,
): Promise<Record<string, number>> {
  const currencies = [...new Set(offers.map((offer) => (offer.currency ?? "").toUpperCase()).filter((currency) => currency && currency !== "AED"))];
  const rates: Record<string, number> = { AED: 1 };
  for (const currency of currencies) {
    const row = await client.exchangeRate.findFirst({
      where: { base: currency, quote: "AED" },
      orderBy: { fetchedAt: "desc" },
    });
    if (row && Number.isFinite(row.rate) && row.rate > 0) rates[currency] = row.rate;
  }
  return rates;
}

function mapSolverOffer(version: LatestVersion, expressPrice?: ExpressPriceEvidence, standardFreight?:StandardFreightPrice): SolverOffer {
  const isQuoted = version.responseStatus === "QUOTED";
  const unitPrice = version.unitPrice == null ? null : Number(version.unitPrice);
  const currency = version.currency?.trim().toUpperCase() ?? "";
  const exclusionReason = !isQuoted ? "Supplier declined or did not quote this line."
    : !/^[A-Z]{3}$/.test(currency) ? "Supplier did not state the quote currency."
    : unitPrice == null || !Number.isFinite(unitPrice) || unitPrice <= 0 ? "Supplier did not state a usable unit price."
    : version.quantityAvailable == null ? "Supplier did not state the available quantity."
    : !isVerifiedOfferSpecification(version.matchStatus) ? "The quoted product has no verified exact or approved-equivalent specification."
    : null;
  return {
    id: version.id,
    enquiryItemId: version.enquiryItemId,
    supplierId: version.supplierId,
    supplierName: version.supplierName,
    unitPriceMinor: isQuoted && unitPrice != null ? toMinor(unitPrice) : 0,
    currency,
    matchStatus: version.matchStatus,
    moq: version.moq,
    packSize: version.packSize,
    quantityAvailable: version.quantityAvailable,
    priceBasis: version.priceBasis,
    leadTimeDays: version.leadTimeDays,
    expressLeadTimeDays: version.expressLeadTimeDays,
    expressSurchargeMinor: expressPrice?.minor ?? null,
    expressFeeReason: expressPrice?.reason ?? null,
    freightPerShipmentMinor:standardFreight?.minor ?? null,
    standardFreightShipmentKey:standardFreight?.fee?.shipmentKey ?? null,
    standardFreightReason:standardFreight?.reason ?? null,
    validityDate: version.validityDate,
    eligible: version.eligible && exclusionReason === null,
    exclusionReason: version.exclusionReason ?? exclusionReason,
  };
}


export type NativeIndependentComparison = {
  enquiryItemId:string;
  lineNo:number;
  offerVersionId:string;
  sourceReplyId:string;
  requestedQuantity:number;
  unit:string;
  deliveredTotalAed:number;
  validUntil:string;
  deliveryDate:string|null;
  internalOnly:true;
};

/**
 * A line-specific comparable delivered price is not an allocated purchase or
 * an enquiry-wide quote. Never apportion shipment fees, discounts, stock or
 * a basket price here. Re-read the independently verified native authority
 * every time, and keep the full case blocked while a sibling is unresolved.
 */
export async function readNativeIndependentComparisons(
  enquiryId:string,
  options:{client?:Prisma.TransactionClient;offerIds?:readonly string[]}={}
):Promise<NativeIndependentComparison[]> {
  const client=options.client??db,org=await (await import("../tenant")).requireTenantId(),now=sourcingNow();
  if(!await (await import("../procurement/activeCaseOwnership")).isActiveV2Case(client,org,enquiryId))return [];
  const [policy,enquiry]=await Promise.all([
    client.sourcingPolicy.findFirst({where:{organizationId:org},select:{commercialWorkflow:true,pausedAt:true,maxItemsPerEnquiry:true,maxOrderValueAed:true,maxEnquiryExposureAed:true}}),
    client.enquiry.findFirst({where:{id:enquiryId,organizationId:org,archivedAt:null},include:{items:{where:{retiredAt:null},orderBy:{lineNo:"asc"},take:51}}})
  ]);
  if(!policy||policy.pausedAt||policy.commercialWorkflow!=="OWNER_APPROVAL"||!enquiry||enquiry.items.length<2||enquiry.items.length>50)return [];
  const {procurementReadiness}=await import("../workflow/procurementReadiness"),{procurementUnit}=await import("../catalog/procurementUnits");
  const cap=Math.max(1,Math.min(50,policy.maxItemsPerEnquiry));
  const ids=options.offerIds;
  if(ids&&(!ids.length||ids.length>200||new Set(ids).size!==ids.length))return [];
  const current=await client.sourcingOfferVersion.findMany({where:{organizationId:org,enquiryId,batchId:null,status:"VALID",eligible:true,matchStatus:"EXACT",priceBasis:"DELIVERED",currency:"AED",sourceReplyId:{not:null},validityDate:{gt:now},...(ids?{id:{in:[...ids]}}:{})},orderBy:[{enquiryItemId:"asc"},{version:"desc"}],take:201});
  if(current.length>200)return [];
  const requiredDate=enquiry.deliveryDate?new Date(Date.UTC(enquiry.deliveryDate.getUTCFullYear(),enquiry.deliveryDate.getUTCMonth(),enquiry.deliveryDate.getUTCDate(),23,59,59)):null;
  const comparisons:NativeIndependentComparison[]=[];
  for(const item of enquiry.items.slice(0,cap)){
    const qty=item.quantity,unit=procurementUnit(item.unit??"");
    if(!unit||qty==null||qty<=0||!Number.isFinite(qty)||!item.sourceRef?.trim()||!["PENDING","CONFIRMED"].includes(item.reviewStatus)||!procurementReadiness(item).canRequest||item.stockIsStale)continue;
    const exact:typeof current=[];
    for(const v of current.filter(v=>v.enquiryItemId===item.id)){
      // Scope to independently delivered prices only, with no shared
      // freight/quantity discount or ambiguous partial-stock cost.
      if(v.freightPerShipment==null||Number(v.freightPerShipment)!==0||v.unitPrice==null||!Number.isFinite(Number(v.unitPrice))||Number(v.unitPrice)<=0||!v.validityDate||!v.sourceReplyId||await partnerAuthorityState(client,v)!=="VERIFIED")continue;
      // The incomplete allocation candidate may reset its mutable quantityToSource
      // projection. Bind the comparison instead to the authenticated original
      // full-quantity RFQ snapshot revalidated by partnerAuthorityState.
      const proof=parseJson<{partner?:{eventId?:string}}>(v.evidenceJson,{}).partner;
      if(!proof?.eventId)continue;
      const event=await client.sourcingMessage.findFirst({where:{organizationId:org,id:proof.eventId,enquiryId,threadId:v.threadId,kind:"PROCUREMENT_AGENT_REPLY",status:"RECEIVED"},select:{decisionJson:true}});
      const requestId=parseJson<{requestId?:string}>(event?.decisionJson??null,{}).requestId;
      if(!requestId)continue;
      const request=await client.sourcingMessage.findFirst({where:{organizationId:org,id:requestId,enquiryId,threadId:v.threadId,kind:{in:["RFQ_INITIAL","RFQ_AMENDMENT"]},status:"SENT"},select:{decisionJson:true}});
      const frozen=parseJson<{rfqLineSnapshot?:{enquiryItemId:string;quantity:number;fromStock:number;toSource:number;unit:string}[]}>(request?.decisionJson??null,{}).rfqLineSnapshot?.filter(r=>r.enquiryItemId===item.id);
      if(frozen?.length!==1||frozen[0].quantity!==qty||frozen[0].fromStock!==0||frozen[0].toSource!==qty||procurementUnit(frozen[0].unit)!==unit)continue;
      const line=await client.supplierThreadLine.findFirst({where:{organizationId:org,threadId:v.threadId,enquiryItemId:item.id,state:{not:"REMOVED"},requestedQty:qty},select:{unit:true}});
      if(!line||procurementUnit(line.unit)!==unit)continue;
      exact.push(v);
    }
    if(!exact.length)continue;
    const fractional=!Number.isInteger(qty)||exact.some(v=>[v.quantityAvailable,v.moq,v.packSize].some(n=>n!=null&&!Number.isInteger(n)));
    const best=solveDeliveredBasket({lines:[{enquiryItemId:item.id,lineNo:item.lineNo,quantity:qty,stockCovered:0,currency:"AED",mandatoryBrand:item.brand?.trim()||null,...(fractional?{exactNativeUnit:unit}:{})}],offers:exact.map(v=>({...mapSolverOffer(v),...(fractional?{exactNativeAuthority:true}:{})})),policy:{currency:"AED",requiredDate,allowSplitFulfilment:false,allowSurplusPurchases:false,shipmentFreightMinor:0,maxNodes:10000},now});
    if(!best.feasible||best.lines.length!==1||best.totalMinor==null||best.totalMinor<=0||best.lines[0].purchaseQty!==qty)continue;
    const choice=best.lines[0],offer=exact.find(v=>v.id===choice.offerId),deliveredTotalAed=fromMinor(best.totalMinor);
    if(!offer?.sourceReplyId||!offer.validityDate||!Number.isFinite(deliveredTotalAed)||[policy.maxOrderValueAed,policy.maxEnquiryExposureAed].some(v=>v!=null&&(!Number.isFinite(Number(v))||deliveredTotalAed>Number(v))))continue;
    comparisons.push({enquiryItemId:item.id,lineNo:item.lineNo,offerVersionId:offer.id,sourceReplyId:offer.sourceReplyId,requestedQuantity:qty,unit:item.unit!.trim().toLowerCase(),deliveredTotalAed,validUntil:offer.validityDate.toISOString(),deliveryDate:choice.deliveryDate?.slice(0,10)??null,internalOnly:true});
  }
  // Do not present an independent comparison as a full cost or readiness verdict.
  return comparisons.length===enquiry.items.length?[]:comparisons;
}

export type AllocationPreview = {
  feasible: boolean;
  reason: string | null;
  currency: string;
  standardTotal: number | null;
  fasterDeadline: string | null;
  fasterTotal: number | null;
  lines: Array<Record<string, unknown>>;
  supplierTotals: Array<Record<string, unknown>>;
  coverage: Record<string, unknown>;
  exclusions: Array<Record<string, unknown>>;
  overrides: Record<string, string>;
  solver: Record<string, unknown>;
};

export type AllocationComputeOptions = {
  /** Explicit owner-pinned offer overrides: { enquiryItemId: offerVersionId }. */
  overrides?: Record<string, string>;
  /** Throw instead of falling back when the pinned basket is infeasible. */
  strict?: boolean;
  /** Calculate a preview without writing or superseding any plan. */
  preview?: boolean;
  /** Exact already-bound native quote whose current reservation may count back
   * toward its own originally established partial physical coverage. */
  quoteId?:string;
  /** Ignore overrides stored on the latest plan (used for internal fallback). */
  ignoreStoredOverrides?: boolean;
  /** Caller-provided transaction for committing a pin and invalidating its approvals together. */
  client?: Prisma.TransactionClient;
};

export async function computeAllocationCandidate(
  enquiryId: string,
  options: AllocationComputeOptions = {},
): Promise<{
  plan: NonNullable<PlanRow>;
  summary: AllocationSummary;
  preview?: AllocationPreview;
}> {
  const client = options.client ?? db;
  const policy = options.preview?await readExistingSourcingPolicy(client,await (await import("../tenant")).requireTenantId()):await getSourcingPolicy();
  if (!policy) throw new Error("Sourcing policy not found.");
  const now = sourcingNow();
  const enquiry = await client.enquiry.findUnique({
    where: { id: enquiryId },
    include: {
      items: { where: { retiredAt: null }, orderBy: [{ lineNo: "asc" }, { id: "asc" }] },
    },
  });
  if (!enquiry) throw new Error("Enquiry not found.");
  const discoveryRows = await client.sourcingDiscoveryLine.findMany({ where: { enquiryId } });
  const requiredDate = enquiry.deliveryDate
    ? new Date(Date.UTC(enquiry.deliveryDate.getUTCFullYear(), enquiry.deliveryDate.getUTCMonth(), enquiry.deliveryDate.getUTCDate(), 23, 59, 59))
    : null;
  const fasterDeadline = requiredDate ? new Date(requiredDate.getTime() - 24 * 60 * 60 * 1000) : null;

  const cap = Math.max(1, Math.min(50, policy.maxItemsPerEnquiry));
  const withinCapItems = enquiry.items.slice(0, cap);
  const overCapItems = enquiry.items.slice(cap);
  const discoveryByItem = new Map(discoveryRows.map((row) => [row.enquiryItemId, row]));

  // Latest valid offer version per thread+item (and all versions for baseline).
  const allVersionsRaw = await client.sourcingOfferVersion.findMany({
    where: { enquiryId },
    orderBy: [{ enquiryItemId: "asc" }, { version: "desc" }],
  });
  const fence = isCompanyRoundMode(policy) ? await companyQuantityOfferFence(enquiryId, client) : null;
  const proposalScope=await loadNativeProposalScope(client,enquiryId,policy.commercialWorkflow==="OWNER_APPROVAL");
  const allVersions:LatestVersion[]=[],verifiedNativeVersions=new Set<string>();
  for(const v of fence?.blocked?[]:allVersionsRaw.filter(x=>!fence?.reject.has(x.id))){
   const source=v.batchId?"OTHER":await partnerAuthorityState(client,v,options.quoteId);
   if(source==="VERIFIED")verifiedNativeVersions.add(v.id);
   const blocked=source==="BLOCKED"||(!v.batchId&&source!=="VERIFIED"&&proposalScope(v.threadId,v.enquiryItemId));
   allVersions.push(blocked?{...v,eligible:false,matchStatus:"UNKNOWN",exclusionReason:provisionalOfferReason}:v);
  }
  const latestPlan = await client.sourcingAllocationPlan.findFirst({
    where: { enquiryId },
    orderBy: { version: "desc" },
  });
  // Owner overrides persist on the latest plan. Stored overrides are validated
  // again on every replay; an expired or withdrawn pinned offer is invalidated
  // and falls back to a fresh unpinned draft. Explicit selections fail loudly.
  const storedOverrides = options.ignoreStoredOverrides
    ? {}
    : parseJson<Record<string, string>>(latestPlan?.overridesJson ?? "{}", {});
  const effectiveOverrides: Record<string, string> =
    options.overrides !== undefined ? { ...options.overrides } : { ...storedOverrides };
  const allVersionById = new Map(allVersions.map((version) => [version.id, version]));
  const droppedOverrides: Array<{ enquiryItemId: string; offerVersionId: string; reason: string }> = [];
  for (const [itemId, offerVersionId] of Object.entries({ ...effectiveOverrides })) {
    const version = allVersionById.get(offerVersionId);
    const reason = !version
      ? "Offer version was not found."
      : version.enquiryItemId !== itemId
        ? "Offer version belongs to a different line."
        : version.status !== "VALID"
          ? "Offer version is no longer valid."
          : !version.eligible
            ? version.exclusionReason ?? "Offer version is not eligible."
            : !isVerifiedOfferSpecification(version.matchStatus)
              ? "Offer version does not have a verified specification match."
              : version.validityDate && version.validityDate.getTime() < now.getTime()
                ? "Offer version has expired."
                : null;
    if (reason) {
      if (options.overrides !== undefined) {
        throw new Error(`Selected offer for line cannot be used: ${reason}`);
      }
      droppedOverrides.push({ enquiryItemId: itemId, offerVersionId, reason });
      delete effectiveOverrides[itemId];
    }
  }
  const latestValidByThreadItem = new Map<string, LatestVersion>();
  const initialByThreadItem = new Map<string, LatestVersion>();
  const declinedThreadsByItem = new Map<string, Set<string>>();
  for (const version of allVersions) {
    const key = `${version.threadId}:${version.enquiryItemId}`;
    if (!latestValidByThreadItem.has(key) && version.status === "VALID") latestValidByThreadItem.set(key, version);
    if (!initialByThreadItem.has(key) && version.version === 1) initialByThreadItem.set(key, version);
    if (version.status === "VALID" && ["DECLINED", "NO_BID"].includes(version.responseStatus)) {
      const set = declinedThreadsByItem.get(version.enquiryItemId) ?? new Set<string>();
      set.add(version.threadId);
      declinedThreadsByItem.set(version.enquiryItemId, set);
    }
  }

  const planLines: Array<{
    item: (typeof withinCapItems)[number];
    toSource: number;
    stockQty: number;
    matchedProductId: string | null;
    action: string;
    reason: string | null;
    withinCap: boolean;
  }> = [];
  // Native sourcing-first is a full demand selection under current company
  // policy, never inventory coverage. Keep source/quantity and mode immutable
  // through the eventual commercial allocation; an old discovery result alone
  // cannot authorize stock credits or a supplier-funded purchase.
  const {SOURCE_FIRST_BASIS,sourceFirstSourcingIntent}=await import("../procurement/sourceFirstCoverage");
  const nativeRows=enquiry.items.some(x=>x.sourceKey?.startsWith("responses:"));
  const sourceCompany=nativeRows?await client.organization.findUnique({where:{id:enquiry.organizationId},select:{inventoryMode:true}}):null;
  const sourceFirstEvidence=nativeRows&&enquiry.items.some(x=>parseJson<{coverage?:{basis?:string}}>(x.matchedStockJson,{}).coverage?.basis===SOURCE_FIRST_BASIS||typeof parseJson<Record<string,unknown>>(discoveryByItem.get(x.id)?.resultJson??null,{}).sourceFirstDemandDigest==="string");
  const sourceFirstCase=(sourceFirstEvidence||sourceCompany?.inventoryMode==="SOURCING_FIRST")&&await (await import("../procurement/activeCaseOwnership")).isActiveV2Case(client,enquiry.organizationId,enquiryId);
  const sourceFirstSource=sourceFirstCase?(await (await import("../procurement/responsesAgent")).caseRequestSource(client,enquiry.organizationId,{enquiryId,jobId:"",workerId:"",attempt:0})).data:null;
  // A native stock-covered row deliberately never enters supplier discovery.
  // Recognize that precise fresh source-bound warehouse observation rather than
  // erroneously treating the absent discovery row as a shortage.
  const stockOnlyInputs=sourceCompany?.inventoryMode==="STOCK_FIRST"?withinCapItems.filter(i=>i.sourceKey?.startsWith("responses:")&&i.quantity!=null&&i.quantity>0&&i.quantityFromStock>0&&i.quantityFromStock<=i.quantity):[];
  const stockOnlySource=stockOnlyInputs.length&&await (await import("../procurement/activeCaseOwnership")).isActiveV2Case(client,enquiry.organizationId,enquiryId)?(await (await import("../procurement/responsesAgent")).caseRequestSource(client,enquiry.organizationId,{enquiryId,jobId:"",workerId:"",attempt:0})).data:null;
  const freshStockOnly=stockOnlySource?.allowCommercialData&&stockOnlySource.triage==="DEMAND"?await (await import("../inventory/currentCoverage")).currentInventoryCoverage(stockOnlyInputs,client):[];
  const issuedStock=options.quoteId?await (await import("../procurement/issuedQuoteStock")).issuedStockObservationRows(client,enquiry.organizationId,enquiryId,options.quoteId,now):new Set<string>();
  const stockOnlyProven=new Map(freshStockOnly.filter(i=>{
    const p=parseJson<{engine?:string;sourceVersion?:string;coverage?:{id?:string;status?:string;basis?:string;match?:string;productId?:string;fromStock?:number;toSource?:number;checkedAt?:string}}>(i.matchedStockJson,{}),c=p.coverage,t=Date.parse(c?.checkedAt??"");
    return !!(stockOnlySource&&i.sourceKey?.startsWith("responses:"+stockOnlySource.sourceId+":")&&p.engine==="RESPONSES"&&p.sourceVersion===stockOnlySource.sourceVersion&&c?.id===i.id&&c.basis==="PHYSICAL_MATCH"&&c.match==="EXACT"&&c.productId===i.matchedProductId&&!!i.matchedProductId&&c.fromStock===i.quantityFromStock&&c.toSource!==undefined&&c.toSource>=0&&i.quantity!=null&&new Prisma.Decimal(String(c.fromStock)).plus(String(c.toSource)).equals(String(i.quantity))&&(c.toSource===0?c.status==="CONFIRMED_COVERED"&&i.inventoryStatus==="AVAILABLE":c.status==="CONFIRMED_PARTIAL"&&i.inventoryStatus==="PARTIAL")&&i.stockMatchStatus==="EXACT"&&!i.stockIsStale&&i.inventoryCheckedAt?.getTime()===t&&now.getTime()-t>=0&&(now.getTime()-t<900000||issuedStock.has(i.id)));
  }).map(i=>[i.id,i]));
  const sourceFirstBlocked=new Set<string>();
  for (const item of enquiry.items) {
    const withinCap = withinCapItems.some((entry) => entry.id === item.id);
    const discovery = discoveryByItem.get(item.id);
    const result = discovery ? parseJson<Record<string, unknown>>(discovery.resultJson, {}) : {};
    let action = withinCap ? String(result.action ?? "") : "HARD_CAP";
    const requestedQty = item.quantity ?? 0;
    let stockQty = withinCap && action === "NONE" ? Math.min(requestedQty, Number(result.stockQty ?? item.quantityFromStock ?? 0)) : 0;
    let toSource = withinCap && action === "DISCOVER" ? Math.max(0, Number(result.toSource ?? requestedQty - stockQty)) : withinCap && action === "NONE" ? 0 : requestedQty;
    if (withinCap && action !== "DISCOVER" && action !== "NONE") {
      stockQty = 0;
      toSource = requestedQty;
    }
    if (toSource <= 0 && requestedQty > 0 && action !== "NONE" && item.quantityFromStock > 0) {
      // Stock-only line that was not routed through discovery (e.g., all stock).
      stockQty = Math.min(requestedQty, item.quantityFromStock);
      toSource = Math.max(0, requestedQty - stockQty);
    }
    const currentPhysical=stockOnlyProven.get(item.id);
    if(currentPhysical&&withinCap&&!discovery&&currentPhysical.quantityFromStock===requestedQty){action="NONE";stockQty=requestedQty;toSource=0;}
    else if(currentPhysical&&withinCap&&action==="DISCOVER"&&currentPhysical.quantityFromStock<requestedQty){
      const p=parseJson<{coverage?:{toSource?:number}}>(currentPhysical.matchedStockJson,{}).coverage,shortage=p?.toSource;
      if(typeof shortage==="number"&&shortage>0&&result.toSource===shortage&&result.stockQty===currentPhysical.quantityFromStock){stockQty=currentPhysical.quantityFromStock;toSource=shortage;}
      else {action="CLARIFY";stockQty=0;toSource=requestedQty;}
    }
    if (overCapItems.some((entry) => entry.id === item.id)) {
      stockQty = 0;
      toSource = requestedQty;
    }
    // The retained source-first evidence is not transferable to a retired or
    // unowned execution route. Explicitly hold that orphan instead of award.
    if(!sourceFirstCase&&item.sourceKey?.startsWith("responses:")&&(sourceCompany?.inventoryMode==="SOURCING_FIRST"||parseJson<{coverage?:{basis?:string}}>(item.matchedStockJson,{}).coverage?.basis===SOURCE_FIRST_BASIS||typeof result.sourceFirstDemandDigest==="string")){
      sourceFirstBlocked.add(item.id);action="CLARIFY";stockQty=0;toSource=requestedQty;
    }
    const sourceFirstRequired=sourceFirstCase&&item.sourceKey?.startsWith("responses:")&&(sourceCompany?.inventoryMode==="SOURCING_FIRST"||parseJson<{coverage?:{basis?:string}}>(item.matchedStockJson,{}).coverage?.basis===SOURCE_FIRST_BASIS||typeof result.sourceFirstDemandDigest==="string");
    if(sourceFirstRequired){
      const intent=sourceFirstSource?.allowCommercialData?sourceFirstSourcingIntent(item,{org:enquiry.organizationId,enquiryId,sourceId:sourceFirstSource.sourceId,sourceVersion:sourceFirstSource.sourceVersion,inventoryMode:sourceCompany?.inventoryMode},Date.now(),null):null;
      stockQty=0;toSource=requestedQty;
      if(!withinCap||action!=="DISCOVER"||!intent||result.sourceFirstDemandDigest!==intent.demandDigest||result.toSource!==intent.quantity){sourceFirstBlocked.add(item.id);action="CLARIFY";}
    }
    planLines.push({
      item,
      toSource,
      stockQty,
      matchedProductId: action === "NONE"||stockQty>0&&!!currentPhysical ? item.matchedProductId : null,
      action,
      reason: sourceFirstBlocked.has(item.id)?"Current source-first policy or exact source demand changed. No stock or purchase allocation is permitted.":withinCap ? (typeof result.reason === "string" ? result.reason : null) : `Organization hard cap of ${cap} lines per enquiry reached.`,
      withinCap,
    });
  }

  const expressCandidates = [...new Map([...latestValidByThreadItem.values(), ...initialByThreadItem.values()]
    .filter(version=>version.expressSurchargePerShipment!=null || version.expressLeadTimeDays!=null)
    .map(version=>[version.id, expressFeeFromVersion(version)] as const)).entries()].sort(([a],[b])=>a.localeCompare(b));
  const expressConversions=await loadExpressConversions(client,enquiry.organizationId,
    expressCandidates.flatMap(([,fee])=>fee?.currency?[fee.currency]:[]),now);
  const expressPrices:Record<string,ExpressPriceEvidence>=Object.fromEntries(expressCandidates.map(([id,fee])=>[id,priceExpressFee(fee,expressConversions)]));
  const freightCandidates=[...new Map([...latestValidByThreadItem.values(),...initialByThreadItem.values()]
    .filter(v=>v.priceBasis==="EX_WORKS").map(v=>[v.id,standardFreightFromVersion(v)] as const)).entries()].sort(([a],[b])=>a.localeCompare(b));
  const standardFx=await loadExpressConversions(client,enquiry.organizationId,freightCandidates.flatMap(([,fee])=>fee?[fee.currency]:[]),now);
  const standardFreightPrices:Record<string,StandardFreightPrice>=Object.fromEntries(freightCandidates.map(([id,fee])=>[id,priceStandardFreight(fee,standardFx)]));
  const currentOffers: SolverOffer[] = [];
  const initialOffers: SolverOffer[] = [];
  for (const version of latestValidByThreadItem.values()) {
    currentOffers.push({...mapSolverOffer(version,expressPrices[version.id],standardFreightPrices[version.id]),...(verifiedNativeVersions.has(version.id)?{exactNativeAuthority:true}:{})});
  }
  for (const version of initialByThreadItem.values()) {
    initialOffers.push({...mapSolverOffer(version,expressPrices[version.id],standardFreightPrices[version.id]),...(verifiedNativeVersions.has(version.id)?{exactNativeAuthority:true}:{})});
  }

  // Solver inputs cover only lines with sourcing demand. Stock-covered lines
  // are explicitly passed as covered so the solver excludes them.
  const solverLines: SolverLine[] = planLines
    .filter((line) => line.item.quantity != null && line.item.quantity > 0)
    .map((line) => ({
      enquiryItemId: line.item.id,
      lineNo: line.item.lineNo,
      quantity: line.item.quantity ?? 0,
      stockCovered: line.stockQty,
      // Only current independently revalidated fully sourced native demand can
      // use the exact dimensional quantity solver; legacy/stock-share semantics stay unchanged.
      ...(line.stockQty===0&&line.item.unit&&line.toSource===line.item.quantity&&currentOffers.some(o=>o.enquiryItemId===line.item.id&&o.eligible&&o.exactNativeAuthority&&(!Number.isInteger(line.item.quantity)||[o.quantityAvailable,o.moq,o.packSize].some(n=>n!=null&&!Number.isInteger(n))))?{exactNativeUnit:line.item.unit}:{}),
      currency: "AED",
      mandatoryBrand:
        (line.item as { brand?: string | null }).brand?.trim() ||
        parseIndustrialSpecJson((line.item as { industrialSpecJson?: string | null }).industrialSpecJson)?.attributes.manufacturer?.trim() ||
        null,
    }));
  const sourcingLineIds = new Set(
    planLines.filter((line) => line.toSource > 0).map((line) => line.item.id),
  );
  const coveredSolverLines = solverLines.filter((line) => sourcingLineIds.has(line.enquiryItemId));
  const eligibleCurrentOffers = currentOffers.filter((offer) => sourcingLineIds.has(offer.enquiryItemId));

  const fxRates = await loadFxRates(currentOffers, client);
  const solverPolicy: SolverPolicy = {
    currency: "AED",
    requiredDate,
    allowSplitFulfilment: policy.allowSplitFulfilment,
    allowSurplusPurchases: policy.allowSurplusPurchases,
    shipmentFreightMinor: 0,
    fxRates,
    maxNodes: 200_000,
    requiredOfferByLine: Object.keys(effectiveOverrides).length > 0 ? effectiveOverrides : undefined,
  };

  const standardRaw = solveDeliveredBasket({
    lines: coveredSolverLines,
    offers: eligibleCurrentOffers,
    policy: solverPolicy,
    now,
  });
  const fasterRaw = fasterDeadline
    ? solveDeliveredBasket({
        lines: coveredSolverLines,
        offers: eligibleCurrentOffers,
        policy: solverPolicy,
        now,
        deadline: fasterDeadline,
      })
    : null;

  // Baseline from first comparable offers. Use the same scope as the current
  // plan so the comparison is like-for-like.
  const initialByItem = new Map<string, SolverOffer[]>();
  for (const offer of initialOffers) {
    if (!sourcingLineIds.has(offer.enquiryItemId)) continue;
    const list = initialByItem.get(offer.enquiryItemId) ?? [];
    list.push(offer);
    initialByItem.set(offer.enquiryItemId, list);
  }
  const initialRaw = solveDeliveredBasket({
    lines: coveredSolverLines,
    offers: initialOffers.filter((offer) => sourcingLineIds.has(offer.enquiryItemId)),
    policy: solverPolicy,
    now,
  });

  const omittedDemand=planLines.filter(line=>line.item.quantity==null||!Number.isFinite(line.item.quantity)||line.item.quantity<=0);
  const unresolvedNativeDemand=omittedDemand.length>0&&await (await import("../procurement/activeCaseOwnership")).isActiveV2Case(client,enquiry.organizationId,enquiryId);
  const holdUnresolved=(result:SolverResult):SolverResult=>unresolvedNativeDemand||sourceFirstBlocked.size>0?{
    status:"INFEASIBLE",feasible:false,currency:result.currency,totalMinor:null,lines:[],supplierTotals:[],
    uncoveredLines:[...result.uncoveredLines,...omittedDemand.filter(line=>!result.uncoveredLines.some(entry=>entry.enquiryItemId===line.item.id)).map(line=>({enquiryItemId:line.item.id,reason:"Requested quantity is absent or ambiguous in source evidence."})),...[...sourceFirstBlocked].filter(id=>!result.uncoveredLines.some(entry=>entry.enquiryItemId===id)&&!omittedDemand.some(line=>line.item.id===id)).map(enquiryItemId=>({enquiryItemId,reason:"Current source-first policy or exact source demand changed."}))],
    nodes:result.nodes,tieBreak:result.tieBreak,
  }:result;
  const standard = holdUnresolved(standardRaw as SolverResult);
  const faster = fasterRaw?holdUnresolved(fasterRaw as SolverResult):null;
  const initial = holdUnresolved(initialRaw as SolverResult);

  if (!standard.feasible && Object.keys(effectiveOverrides).length > 0) {
    const pinnedReasons = standard.uncoveredLines
      .map((entry) => `${entry.enquiryItemId}: ${entry.reason}`)
      .join("; ");
    const reason = pinnedReasons || "The selected offer makes the basket infeasible.";
    if (options.overrides !== undefined || options.strict) {
      throw new Error(`The selected offer cannot be applied. ${reason}`);
    }
    if (!options.ignoreStoredOverrides) {
      return computeAllocationCandidate(enquiryId, { ...options, ignoreStoredOverrides: true });
    }
  }

  const standardTotal = standard.feasible ? fromMinor(standard.totalMinor) : null;
  const fasterTotal = faster && faster.feasible ? fromMinor(faster.totalMinor) : null;
  const firstComparableTotal = initial.feasible ? fromMinor(initial.totalMinor) : null;
  const quotedReduction =
    firstComparableTotal != null && standardTotal != null ? Math.max(0, Math.round((firstComparableTotal - standardTotal) * 100) / 100) : 0;

  // Build per-line allocation status, including uncovered and cap-bound lines.
  const solverChoiceByItem = new Map(
    (standard.feasible ? standard.lines : []).map((choice) => [choice.enquiryItemId, choice]),
  );
  const uncoveredReasonByItem = new Map(
    standard.uncoveredLines.map((entry) => [entry.enquiryItemId, entry.reason]),
  );
  const offerById = new Map(currentOffers.map((offer) => [offer.id, offer]));

  const allocationLines = planLines.map((line) => {
    const item = line.item;
    const choice = solverChoiceByItem.get(item.id);
    if (line.toSource <= 0 && line.stockQty > 0 && line.withinCap) {
      return {
        enquiryItemId: item.id,
        lineNo: item.lineNo,
        requestedQty: item.quantity ?? 0,
        unit: item.unit ?? "pcs",
        stockQty: line.stockQty,
        purchaseQty: 0,
        supplierId: null as string | null,
        supplierName: null as string | null,
        offerVersionId: null as string | null,
        unitPrice: null as number | null,
        lineTotal: null as number | null,
        leadTimeDays: null as number | null,
        deliveryDate: requiredDate ?? now,
        option: "STANDARD",
        status: "STOCK" as const,
        reason: line.reason ?? "Covered by verified eligible stock.",
      };
    }
    if (!line.withinCap) {
      return {
        enquiryItemId: item.id,
        lineNo: item.lineNo,
        requestedQty: item.quantity ?? 0,
        unit: item.unit ?? "pcs",
        stockQty: 0,
        purchaseQty: 0,
        supplierId: null,
        supplierName: null,
        offerVersionId: null,
        unitPrice: null,
        lineTotal: null,
        leadTimeDays: null,
        deliveryDate: requiredDate ?? now,
        option: "STANDARD",
        status: "UNRESOLVED" as const,
        reason: line.reason ?? `Organization hard cap of ${cap} lines per enquiry reached.`,
      };
    }
    if (line.action === "CLARIFY" || line.action === "SKIPPED" || line.action !== "DISCOVER" && line.action !== "NONE") {
      return {
        enquiryItemId: item.id,
        lineNo: item.lineNo,
        requestedQty: item.quantity ?? 0,
        unit: item.unit ?? "pcs",
        stockQty: 0,
        purchaseQty: 0,
        supplierId: null,
        supplierName: null,
        offerVersionId: null,
        unitPrice: null,
        lineTotal: null,
        leadTimeDays: null,
        deliveryDate: requiredDate ?? now,
        option: "STANDARD",
        status: "UNRESOLVED" as const,
        reason: line.reason ?? "Line requires clarification or has no qualified supplier.",
      };
    }
    if (choice) {
      return {
        enquiryItemId: item.id,
        lineNo: item.lineNo,
        requestedQty: item.quantity ?? 0,
        unit: item.unit ?? "pcs",
        stockQty: line.stockQty,
        purchaseQty: choice.purchaseQty,
        supplierId: choice.supplierId,
        supplierName: choice.supplierName,
        offerVersionId: choice.offerId,
        unitPrice: fromMinor(choice.unitPriceMinor),
        lineTotal: fromMinor(choice.lineTotalMinor),
        leadTimeDays: choice.leadTimeDays,
        deliveryDate: choice.deliveryDate ? new Date(choice.deliveryDate) : requiredDate ?? now,
        option: choice.option,
        status: "AWARDED" as const,
        reason: null,
      };
    }
    const latestOffers = currentOffers.filter((offer) => offer.enquiryItemId === item.id);
    const allDeclined =
      latestOffers.length > 0 && latestOffers.every((offer) => !offer.eligible && /declined|no bid/i.test(offer.exclusionReason ?? ""));
    return {
      enquiryItemId: item.id,
      lineNo: item.lineNo,
      requestedQty: item.quantity ?? 0,
      unit: item.unit ?? "pcs",
      stockQty: line.stockQty,
      purchaseQty: 0,
      supplierId: null,
      supplierName: null,
      offerVersionId: null,
      unitPrice: null,
      lineTotal: null,
      leadTimeDays: null,
      deliveryDate: requiredDate ?? now,
      option: "STANDARD",
      status: allDeclined ? ("NO_BID" as const) : ("UNRESOLVED" as const),
      reason: uncoveredReasonByItem.get(item.id) ?? (unresolvedNativeDemand?"Whole-enquiry allocation is held by unresolved demand. Independently verified supplier evidence remains available.":"No feasible supplier quotation was received for this line."),
    };
  });

  const awardedLines = allocationLines.filter((line) => line.status === "AWARDED");
  const stockLines = allocationLines.filter((line) => line.status === "STOCK");
  const unresolvedLines = allocationLines.filter((line) => line.status === "UNRESOLVED" || line.status === "NO_BID");
  const coverage = {
    totalLines: allocationLines.length,
    awardedLines: awardedLines.length,
    stockCoveredLines: stockLines.length,
    unresolvedLines: unresolvedLines.length,
    coveredLines: awardedLines.length + stockLines.length,
    complete: unresolvedLines.length === 0 && overCapItems.length === 0,
    hardCap: cap,
    unprocessedLines: overCapItems.map((item) => ({ enquiryItemId: item.id, lineNo: item.lineNo })),
    uncovered: unresolvedLines.map((line) => ({
      enquiryItemId: line.enquiryItemId,
      lineNo: line.lineNo,
      status: line.status,
      reason: line.reason,
    })),
    purchaseQtyTotal: awardedLines.reduce((sum, line) => sum + line.purchaseQty, 0),
    stockQtyTotal: stockLines.reduce((sum, line) => sum + line.stockQty, 0),
    surplusQtyTotal: standard.feasible ? standard.lines.reduce((sum, line) => sum + line.surplusQty, 0) : 0,
    faster: faster && faster.feasible
      ? { deadline: fasterDeadline?.toISOString() ?? null, total: fasterTotal, supplierTotals: faster.supplierTotals }
      : { deadline: fasterDeadline?.toISOString() ?? null, total: null, feasible: false },
    standardSolverStatus: standard.status === "OPTIMAL" || standard.status === "HEURISTIC" ? standard.status : "INFEASIBLE",
    firstComparableFeasible: initial.feasible,
  };

  // Exclusions evidence: every non-winning / ineligible offer with its reason.
  const exclusions: Array<Record<string, unknown>> = [];
  for (const offer of currentOffers) {
    if (!sourcingLineIds.has(offer.enquiryItemId)) continue;
    const chosen = solverChoiceByItem.get(offer.enquiryItemId);
    if (!offer.eligible) {
      exclusions.push({
        enquiryItemId: offer.enquiryItemId,
        supplierId: offer.supplierId,
        supplierName: offer.supplierName,
        offerVersionId: offer.id,
        reason: offer.exclusionReason ?? "Offer is not eligible.",
      });
    } else if (chosen && chosen.offerId !== offer.id) {
      exclusions.push({
        enquiryItemId: offer.enquiryItemId,
        supplierId: offer.supplierId,
        supplierName: offer.supplierName,
        offerVersionId: offer.id,
        reason: "Not selected by the delivered-cost solver (higher total or tie-break).",
      });
    }
  }

  let hash = planInputHash({
    policy,
    requiredDate,
    fasterDeadline,
    lines: planLines.map((line) => ({
      enquiryItemId: line.item.id,
      quantity: line.item.quantity ?? 0,
      stockQty: line.stockQty,
      matchedProductId: line.matchedProductId,
    })),
    offers: [...latestValidByThreadItem.values()]
      .map((version) => ({
        id: `${version.threadId}:${version.enquiryItemId}`,
        enquiryItemId: version.enquiryItemId,
        versionId: version.id,
        unitPrice: version.unitPrice == null ? null : String(version.unitPrice),
        currency: version.currency,
        eligible: version.eligible,
        moq: version.moq,
        packSize: version.packSize,
        leadTimeDays: version.leadTimeDays,
        expressLeadTimeDays: version.expressLeadTimeDays,
        expressSurcharge: version.expressSurchargePerShipment == null ? null : String(version.expressSurchargePerShipment),
        freight: version.freightPerShipment == null ? null : String(version.freightPerShipment),
        validityDate: version.validityDate,
        responseStatus: version.responseStatus,
        priceBasis: version.priceBasis,
      }))
      .sort((a, b) => a.id.localeCompare(b.id)),
    initialOffers: [...initialByThreadItem.values()]
      .map((version) => ({ id: `${version.threadId}:${version.enquiryItemId}`, versionId: version.id, unitPrice: version.unitPrice == null ? null : String(version.unitPrice), eligible: version.eligible }))
      .sort((a, b) => a.id.localeCompare(b.id)),
    expressPrices,
    standardFreightPrices,
    overrides: Object.fromEntries(Object.entries(effectiveOverrides).sort(([a], [b]) => a.localeCompare(b))),
  });

  if(unresolvedNativeDemand)hash=createHash("sha256").update("native-unresolved-order-quantity-v1:"+hash).digest("hex");

  const previewReason = standard.feasible
    ? null
    : standard.uncoveredLines.map((entry) => entry.reason).join("; ") || "The basket is infeasible.";
  const solverSnapshot = {
    standard: {
      status: standard.status,
      total: standardTotal,
      nodes: standard.nodes,
      tieBreak: standard.tieBreak,
      uncoveredLines: standard.uncoveredLines,
      lines: standard.feasible ? standard.lines : [],
      supplierTotals: standard.feasible ? standard.supplierTotals : [],
    },
    faster: faster
      ? {
          status: faster.status,
          total: fasterTotal,
          nodes: faster.nodes,
          tieBreak: faster.tieBreak,
          uncoveredLines: faster.uncoveredLines,
          lines: faster.feasible ? faster.lines : [],
          supplierTotals: faster.feasible ? faster.supplierTotals : [],
        }
      : null,
    firstComparable: {
      status: initial.status,
      total: firstComparableTotal,
      nodes: initial.nodes,
      tieBreak: initial.tieBreak,
    },
    fxRates,
    expressPrices,
    standardFreightPrices,
    futureDeadline: fasterDeadline?.toISOString() ?? null,
    clock: now.toISOString(),
    overrides: effectiveOverrides,
    droppedOverrides,
  };
  if (options.preview) {
    const preview: AllocationPreview = {
      feasible: standard.feasible,
      reason: previewReason,
      currency: "AED",
      standardTotal,
      fasterDeadline: fasterDeadline?.toISOString() ?? null,
      fasterTotal,
      lines: allocationLines as unknown as Array<Record<string, unknown>>,
      supplierTotals: standard.feasible ? (standard.supplierTotals as unknown as Array<Record<string, unknown>>) : [],
      coverage: coverage as unknown as Record<string, unknown>,
      exclusions,
      overrides: effectiveOverrides,
      solver: solverSnapshot,
    };
    const syntheticPlan = (latestPlan ?? ({ id: "preview", organizationId: enquiry.organizationId } as unknown as NonNullable<PlanRow>));
    return {
      plan: syntheticPlan,
      summary: {
        planId: latestPlan?.id ?? "preview",
        version: (latestPlan?.version ?? 0) + 1,
        status: "PREVIEW",
        currency: "AED",
        standardTotal,
        fasterDeadline: fasterDeadline?.toISOString() ?? null,
        fasterTotal,
        firstComparableTotal,
        quotedReduction,
        realizedSavings: 0,
        coverage: coverage as unknown as Record<string, unknown>,
        supplierTotals: preview.supplierTotals,
        solverStatus: standard.status,
        nodes: standard.nodes,
        tieBreak: standard.tieBreak,
        inputHash: hash,
      },
      preview,
    };
  }
  if (latestPlan && latestPlan.inputHash === hash && latestPlan.status === "RELEASED") {
    return { plan: latestPlan, summary: summarizePlan(latestPlan) };
  }
  if (latestPlan && latestPlan.inputHash === hash && latestPlan.status === "CANDIDATE") {
    // Same inputs: keep the existing candidate and refresh nothing that could
    // change its version. (Existing line rows remain the source of truth.)
    return { plan: latestPlan, summary: summarizePlan(latestPlan) };
  }
  if (latestPlan?.status === "RELEASED") {
    // A released plan whose inputs changed is invalidated and requires a new
    // owner release. Release its stock reservations so they do not leak.
    await invalidatePlan(latestPlan.id, "Inputs changed after release (reply, stock, or policy change).", options.client);
  } else if (latestPlan?.status === "CANDIDATE") {
    await client.sourcingAllocationPlan.update({
      where: { id: latestPlan.id },
      data: { status: "SUPERSEDED" },
    });
  }

  const version = (latestPlan?.version ?? 0) + 1;
  const plan = await client.sourcingAllocationPlan.create({
    data: {
      enquiryId,
      version,
      status: "CANDIDATE",
      policyVersion: policy.version,
      currency: "AED",
      requiredDate,
      standardTotal: standardTotal,
      fasterDeadline,
      fasterTotal: fasterTotal,
      firstComparableTotal,
      baselineTotal: standardTotal,
      quotedReduction,
      realizedSavings: 0,
      coverageJson: stringifyJson(coverage),
      exclusionsJson: stringifyJson(exclusions),
      overridesJson: stringifyJson(effectiveOverrides),
      linesJson: stringifyJson(allocationLines),
      suppliersJson: stringifyJson(standard.feasible ? standard.supplierTotals : []),
      solverJson: stringifyJson(solverSnapshot),
      inputHash: hash,
      supersedesId: latestPlan?.id ?? null,
      lines: {
        create: allocationLines.map((line) => ({
          enquiryItemId: line.enquiryItemId,
          lineNo: line.lineNo,
          requestedQty: line.requestedQty,
          unit: line.unit,
          stockQty: line.stockQty,
          purchaseQty: line.purchaseQty,
          supplierId: line.supplierId,
          supplierName: line.supplierName,
          offerVersionId: line.offerVersionId,
          unitPrice: line.unitPrice,
          lineTotal: line.lineTotal,
          leadTimeDays: line.leadTimeDays,
          deliveryDate: line.deliveryDate,
          option: line.option,
          status: line.status,
          reason: line.reason,
        })),
      },
    },
  });
  if (firstComparableTotal != null) {
    await client.sourcingBaseline.create({
      data: {
        enquiryId,
        kind: "FIRST_COMPARABLE",
        total: firstComparableTotal,
        currency: "AED",
        evidenceJson: stringifyJson({
          planId: plan.id,
          planVersion: version,
          solverStatus: initial.status,
          initialOfferVersionIds: [...initialByThreadItem.values()].map((version) => version.id),
        }),
      },
    });
  }
  await client.sourcingEvent.create({
    data: {
      enquiryId,
      type: "allocation.computed",
      payloadJson: stringifyJson({
        planId: plan.id,
        version,
        standardTotal,
        fasterTotal,
        firstComparableTotal,
        quotedReduction,
        solverStatus: standard.status,
        coveredLines: coverage.coveredLines,
        totalLines: coverage.totalLines,
      }),
    },
  });
  return { plan, summary: summarizePlan(plan) };
}

function summarizePlan(plan: NonNullable<PlanRow>): AllocationSummary {
  const solver = parseJson<{
    standard?: { status?: string; nodes?: number; tieBreak?: string };
  }>(plan.solverJson, {});
  return {
    planId: plan.id,
    version: plan.version,
    status: plan.status,
    currency: plan.currency,
    standardTotal: plan.standardTotal == null ? null : Number(plan.standardTotal),
    fasterDeadline: plan.fasterDeadline?.toISOString() ?? null,
    fasterTotal: plan.fasterTotal == null ? null : Number(plan.fasterTotal),
    firstComparableTotal: plan.firstComparableTotal == null ? null : Number(plan.firstComparableTotal),
    quotedReduction: Number(plan.quotedReduction ?? 0),
    realizedSavings: Number(plan.realizedSavings ?? 0),
    coverage: parseJson<Record<string, unknown>>(plan.coverageJson, {}),
    supplierTotals: parseJson<Array<Record<string, unknown>>>(plan.suppliersJson, []),
    solverStatus: solver.standard?.status ?? "UNKNOWN",
    nodes: solver.standard?.nodes ?? 0,
    tieBreak: solver.standard?.tieBreak ?? "",
    inputHash: plan.inputHash,
  };
}

export async function invalidatePlan(
  planId: string,
  reason: string,
  client?: Prisma.TransactionClient,
): Promise<void> {
  if (!client) {
    await db.$transaction((tx) => invalidatePlan(planId, reason, tx));
    return;
  }
  const plan = await client.sourcingAllocationPlan.findUnique({ where: { id: planId } });
  if (!plan) return;
  const changed = await client.sourcingAllocationPlan.updateMany({
    where: { id: planId, status: { in: ["RELEASED", "CANDIDATE"] } },
    data: { status: "INVALIDATED", invalidatedAt: sourcingNow(), invalidatedReason: reason },
  });
  if (!changed.count) return;
  const reservations = await client.stockReservation.findMany({
    where: { organizationId: plan.organizationId, idempotencyKey: { startsWith: `sourcing:plan:${planId}:` }, status: "ACTIVE" },
    orderBy: { id: "asc" },
  });
  for (const reservation of reservations) {
    const updated = await client.stockReservation.updateMany({
      where: { id: reservation.id, status: "ACTIVE" },
      data: { status: "RELEASED", releasedAt: sourcingNow(), releaseReason: reason },
    });
    if (!updated.count) continue;
    const allocations = parseJson<Array<{ locationId: string; quantity: number }>>(reservation.allocationsJson, []);
    for (const allocation of allocations) {
      await client.$executeRaw`
        UPDATE "InventoryStock"
          SET "quantityReserved" = GREATEST(0, "quantityReserved" - ${allocation.quantity}), "lastUpdatedAt" = "lastUpdatedAt"
        WHERE "organizationId" = ${plan.organizationId} AND "productId" = ${reservation.productId} AND "locationId" = ${allocation.locationId}
      `;
    }
  }
  await client.sourcingEvent.create({
    data: {
      enquiryId: plan.enquiryId,
      type: "allocation.invalidated",
      payloadJson: stringifyJson({ planId, reason }),
    },
  });
}

export async function releaseAllocationPlan(input: {
  enquiryId: string;
  actorLabel: string;
  actorId?: string | null;
  locked?:{client:Prisma.TransactionClient;planId:string;inputHash:string;nativeDraftStock?:{digest:string;customerTerms:{payment:string;delivery:string;location:string}}};
}): Promise<{
  released: boolean;
  planId?: string;
  version?: number;
  reason?: string;
  summary?: AllocationSummary;
}> {
  const client=input.locked?.client??db;
  const policy = await getSourcingPolicy();
  if (!policy) return { released: false, reason: "Sourcing policy not found." };
  const candidate = await client.sourcingAllocationPlan.findFirst({
    where: { enquiryId: input.enquiryId },
    orderBy: { version: "desc" },
  });
  if (!candidate) return { released: false, reason: "No allocation plan is available." };
  if(input.locked&&(candidate.id!==input.locked.planId||candidate.inputHash!==input.locked.inputHash||policy.commercialWorkflow!=="OWNER_APPROVAL"||policy.pausedAt||isCompanyRoundMode(policy)))return {released:false,reason:"The pinned native plan or authorized policy changed."};
  if (isCompanyRoundMode(policy)) {
    const reason = await companyQuantityPlanBlock(input.enquiryId, candidate.id);
    if (reason) return { released: false, planId: candidate.id, reason };
  }
  const sourceBlock=await nativeAwardedProposalBlock(candidate.enquiryId,candidate.id,policy.commercialWorkflow==="OWNER_APPROVAL",client);
  if(sourceBlock)return {released:false,planId:candidate.id,reason:sourceBlock};
  if (candidate.status === "RELEASED") {
    if(input.locked?.nativeDraftStock){const r=await client.auditLog.findFirst({where:{organizationId:candidate.organizationId,entityType:"SourcingAllocationPlan",entityId:candidate.id,action:"sourcing_allocation.released"},select:{metaJson:true}});if(parseJson<{nativeDraftStockDigest?:string}>(r?.metaJson??null,{}).nativeDraftStockDigest!==input.locked.nativeDraftStock.digest||await client.stockReservation.count({where:{organizationId:candidate.organizationId,idempotencyKey:{startsWith:"sourcing:plan:"+candidate.id+":"}}}))return {released:false,planId:candidate.id,reason:"The released stock plan has no matching native draft authority."};}
    return { released: true, planId: candidate.id, version: candidate.version, summary: summarizePlan(candidate) };
  }
  if (candidate.status !== "CANDIDATE") {
    return { released: false, reason: `Allocation plan is ${candidate.status} and cannot be released.` };
  }
  const coverage = parseJson<{ complete?: boolean; uncovered?: Array<{ lineNo: number; reason: string }> }>(
    candidate.coverageJson,
    {},
  );
  if (!coverage.complete) {
    const reason =
      coverage.uncovered && coverage.uncovered.length > 0
        ? `Allocation plan is not complete: ${coverage.uncovered.length} line(s) are unresolved (e.g. line ${coverage.uncovered[0].lineNo}: ${coverage.uncovered[0].reason}).`
        : "Allocation plan is not complete; every line must be resolved before release.";
    await client.sourcingAllocationPlan.update({
      where: { id: candidate.id },
      data: { invalidatedAt: sourcingNow(), invalidatedReason: reason },
    });
    await client.sourcingEvent.create({
      data: {
        enquiryId: input.enquiryId,
        type: "allocation.release_blocked",
        payloadJson: stringifyJson({ planId: candidate.id, reason }),
      },
    });
    return { released: false, planId: candidate.id, version: candidate.version, reason };
  }

  // Enforce hard budget caps only when the owner configured a non-null cap.
  const total = candidate.standardTotal == null ? null : Number(candidate.standardTotal);
  if (policy.maxEnquiryExposureAed != null && total != null && total > policy.maxEnquiryExposureAed) {
    const reason = `Plan total ${total.toFixed(2)} AED exceeds the configured maximum enquiry exposure ${policy.maxEnquiryExposureAed.toFixed(2)} AED.`;
    await client.sourcingEvent.create({
      data: { enquiryId: input.enquiryId, type: "allocation.release_blocked", payloadJson: stringifyJson({ planId: candidate.id, reason }) },
    });
    return { released: false, planId: candidate.id, version: candidate.version, reason };
  }
  const supplierTotals = parseJson<
    Array<{
      supplierId: string;
      supplierName: string;
      totalMinor: number;
      subtotalMinor?: number;
      freightMinor?: number;
      discountMinor?: number;
      expressSurchargeMinor?: number;
    }>
  >(candidate.suppliersJson, []);
  if (policy.maxOrderValueAed != null) {
    for (const supplierTotal of supplierTotals) {
      const value = fromMinor(supplierTotal.totalMinor);
      if (value > policy.maxOrderValueAed) {
        const reason = `Supplier order value ${value.toFixed(2)} AED for ${supplierTotal.supplierName} exceeds the configured maximum order value ${policy.maxOrderValueAed.toFixed(2)} AED.`;
        await client.sourcingEvent.create({
          data: { enquiryId: input.enquiryId, type: "allocation.release_blocked", payloadJson: stringifyJson({ planId: candidate.id, reason }) },
        });
        return { released: false, planId: candidate.id, version: candidate.version, reason };
      }
    }
  }
  if (policy.pausedAt) {
    return { released: false, planId: candidate.id, version: candidate.version, reason: "Sourcing is paused." };
  }

  const lines = await client.sourcingAllocationLine.findMany({
    where: { planId: candidate.id },
    orderBy: { lineNo: "asc" },
  });

  const frozen = parseJson<{ expressPrices?: Record<string,ExpressPriceEvidence>; standardFreightPrices?:Record<string,StandardFreightPrice>; faster?: { lines?: Array<{ offerId: string; option: string }> } }>(candidate.solverJson,{});
  const expressIds=[...new Set([
    ...lines.filter(line=>line.option==="EXPRESS").map(line=>line.offerVersionId),
    ...(frozen.faster?.lines??[]).filter(line=>line.option==="EXPRESS").map(line=>line.offerId),
  ])];
  if (expressIds.length) {
    const versions=await client.sourcingOfferVersion.findMany({where:{enquiryId:candidate.enquiryId,organizationId:candidate.organizationId,
      id:{in:expressIds.filter((id):id is string=>Boolean(id))}}});
    const fees=new Map(versions.map(version=>[version.id,expressFeeFromVersion(version)]));
    const latest=await loadExpressConversions(client,candidate.organizationId,[...fees.values()].flatMap(fee=>fee?.currency?[fee.currency]:[]),sourcingNow());
    for(const id of expressIds){
      const saved=id?frozen.expressPrices?.[id]:null;
      const current=priceExpressFee(id?fees.get(id)??null:null,latest);
      if(!saved||saved.minor==null||current.minor==null||JSON.stringify(saved)!==JSON.stringify(current)){
        return {released:false,planId:candidate.id,reason:"Express shipment fee evidence has changed or is missing; recompute before release."};
      }
    }
  }

  const selected=[...new Set([...lines.map(line=>line.offerVersionId),...(frozen.faster?.lines??[]).map(line=>line.offerId)]
    .filter((id):id is string=>Boolean(id)))];
  if(selected.length){
    const exw=await client.sourcingOfferVersion.findMany({where:{enquiryId:candidate.enquiryId,organizationId:candidate.organizationId,
      id:{in:selected},priceBasis:"EX_WORKS"}});
    const fees=exw.map(version=>({version,fee:standardFreightFromVersion(version)}));
    const rates=await loadExpressConversions(client,candidate.organizationId,fees.flatMap(({fee})=>fee?[fee.currency]:[]),sourcingNow());
    for(const {version,fee} of fees){
      const saved=frozen.standardFreightPrices?.[version.id];
      const current=priceStandardFreight(fee,rates);
      if(!version.eligible||version.status!=="VALID"||!saved||saved.minor==null||current.minor==null||JSON.stringify(saved)!==JSON.stringify(current)){
        return {released:false,planId:candidate.id,reason:"The standard shipment fee or currency conversion is no longer established; recompute before release."};
      }
    }
  }

  // Reserve stock atomically for every STOCK line. If stock changed since the
  // plan was computed, the release is blocked and the plan is invalidated.
  try {
    let reserved:{ok:true}|{ok:false;reason:string};
    if(input.locked?.nativeDraftStock){
      const tx=input.locked.client;
      // Lock current tenant's physical rows, without creating a reservation or
      // changing stock balances. Only the later owner quotation approval reserves.
      await tx.$queryRaw`SELECT s.id FROM "InventoryStock" s WHERE s."organizationId"=${candidate.organizationId} AND EXISTS (SELECT 1 FROM "EnquiryItem" i WHERE i."organizationId"=s."organizationId" AND i."enquiryId"=${candidate.enquiryId} AND i."matchedProductId"=s."productId" AND i."retiredAt" IS NULL) ORDER BY s.id FOR UPDATE OF s`;
      const proof=await (await import("../procurement/mixedStockValuation")).mixedStockValuation(tx,candidate.organizationId,candidate.enquiryId,candidate.currency,lines,input.locked.nativeDraftStock.customerTerms);
      const prior=await tx.stockReservation.count({where:{organizationId:candidate.organizationId,idempotencyKey:{startsWith:"sourcing:plan:"+candidate.id+":"}}});
      reserved=proof?.digest===input.locked.nativeDraftStock.digest&&!prior&&await(await import("../procurement/activeCaseOwnership")).isActiveV2Case(tx,candidate.organizationId,candidate.enquiryId)?{ok:true}:{ok:false,reason:"The exact native mixed-stock proof changed; no stock was reserved."};
    }else reserved=await reserveStockForPlan(candidate.id, candidate.organizationId, lines, sourcingNow(),input.locked?.client);
    if (!reserved.ok) {
      await client.sourcingAllocationPlan.update({
        where: { id: candidate.id },
        data: { status: "INVALIDATED", invalidatedAt: sourcingNow(), invalidatedReason: reserved.reason },
      });
      await client.sourcingEvent.create({
        data: { enquiryId: input.enquiryId, type: "allocation.release_blocked", payloadJson: stringifyJson({ planId: candidate.id, reason: reserved.reason }) },
      });
      return { released: false, planId: candidate.id, version: candidate.version, reason: reserved.reason };
    }
  } catch (error) {
    const reason = error instanceof Error ? error.message : "Stock reservation failed.";
    await client.sourcingAllocationPlan.update({
      where: { id: candidate.id },
      data: { status: "INVALIDATED", invalidatedAt: sourcingNow(), invalidatedReason: reason },
    });
    return { released: false, planId: candidate.id, version: candidate.version, reason };
  }

  try {
    await linkApprovedOffersForPlan(candidate.id, candidate.enquiryId, candidate.currency, lines, supplierTotals,client);
  } catch (error) {
    const reason = error instanceof Error ? error.message : "Could not link approved offers.";
    return { released: false, planId: candidate.id, version: candidate.version, reason };
  }

  const released = await client.sourcingAllocationPlan.update({
    where: { id: candidate.id },
    data: { status: "RELEASED", releasedAt: sourcingNow() },
  });
  if(input.locked)await client.auditLog.create({data:{organizationId:candidate.organizationId,action:"sourcing_allocation.released",entityType:"SourcingAllocationPlan",entityId:candidate.id,actorLabel:input.actorLabel,metaJson:stringifyJson({enquiryId:input.enquiryId,version:candidate.version,total:candidate.standardTotal?.toString()??null,lines:lines.length,...(input.locked.nativeDraftStock?{nativeDraftStockDigest:input.locked.nativeDraftStock.digest}: {})})}});else await writeAudit({
    action: "sourcing_allocation.released",
    entityType: "SourcingAllocationPlan",
    entityId: candidate.id,
    actorId: input.actorId ?? null,
    actorLabel: input.actorLabel,
    meta: {
      enquiryId: input.enquiryId,
      version: candidate.version,
      total: candidate.standardTotal?.toString() ?? null,
      lines: lines.length,
    },
  });
  await client.sourcingEvent.create({
    data: {
      enquiryId: input.enquiryId,
      type: "allocation.released",
      payloadJson: stringifyJson({
        planId: candidate.id,
        version: candidate.version,
        actor: input.actorLabel,
        total: candidate.standardTotal?.toString() ?? null,
      }),
    },
  });
  return { released: true, planId: released.id, version: released.version, summary: summarizePlan(released) };
}

async function reserveStockForPlan(
  planId: string,
  organizationId: string,
  lines: Array<{
    id: string;
    enquiryItemId: string;
    lineNo: number;
    stockQty: number;
    status: string;
  }>,
  now: Date,
  locked?:Prisma.TransactionClient,
): Promise<{ ok: true } | { ok: false; reason: string }> {
  const stockLines = lines.filter((line) => line.status === "STOCK" && line.stockQty > 0);
  if (stockLines.length === 0) return { ok: true };
  const items = await (locked??db).enquiryItem.findMany({
    where: { id: { in: stockLines.map((line) => line.enquiryItemId) } },
    select: { id: true, lineNo: true, description: true, matchedProductId: true, unit: true, stockIsStale: true },
  });
  const itemById = new Map(items.map((item) => [item.id, item]));

  const reserve=async (tx:Prisma.TransactionClient) => {
    const plannedByStock = new Map<string, number>();
    const plans: Array<{ line: (typeof stockLines)[number]; productId: string; allocations: Array<{ locationId: string; quantity: number }> }> = [];
    for (const line of stockLines) {
      const item = itemById.get(line.enquiryItemId);
      if (!item?.matchedProductId) {
        return { ok: false as const, reason: `Line ${line.lineNo} has stock coverage without a matched inventory product.` };
      }
      if (item.stockIsStale) {
        return { ok: false as const, reason: `Line ${line.lineNo} stock is stale and cannot be reserved.` };
      }
      const existing = await tx.stockReservation.findUnique({
        where: { organizationId_idempotencyKey: { organizationId, idempotencyKey: `sourcing:plan:${planId}:${line.enquiryItemId}` } },
      });
      if (existing && ["ACTIVE", "COMMITTED"].includes(existing.status)) continue;
      const rows = await tx.$queryRaw<Array<{ id: string; locationId: string; quantityOnHand: number; quantityReserved: number }>>`
        SELECT id, "locationId", "quantityOnHand", "quantityReserved"
          FROM "InventoryStock"
         WHERE "organizationId" = ${organizationId} AND "productId" = ${item.matchedProductId}
           AND ("quantityOnHand" - "quantityReserved") > 0
         ORDER BY id ASC
         FOR UPDATE
      `;
      let remaining = line.stockQty;
      const allocations: Array<{ locationId: string; quantity: number }> = [];
      for (const row of rows) {
        const free = Math.max(0, row.quantityOnHand - row.quantityReserved - (plannedByStock.get(row.id) ?? 0));
        if (remaining <= 0) break;
        const take = Math.min(remaining, free);
        if (take > 0) {
          allocations.push({ locationId: row.locationId, quantity: take });
          plannedByStock.set(row.id, (plannedByStock.get(row.id) ?? 0) + take);
          remaining -= take;
        }
      }
      if (remaining > 1e-9) {
        return {
          ok: false as const,
          reason: `Line ${line.lineNo} stock changed before release: ${remaining} unit(s) are no longer available.`,
        };
      }
      plans.push({ line, productId: item.matchedProductId, allocations });
    }
    for (const plan of plans) {
      const idempotencyKey = `sourcing:plan:${planId}:${plan.line.enquiryItemId}`;
      await tx.stockReservation.create({
        data: {
          organizationId,
          quotationId: null,
          quotationItemId: null,
          enquiryItemId: plan.line.enquiryItemId,
          productId: plan.productId,
          quantity: plan.line.stockQty,
          allocationsJson: stringifyJson(plan.allocations),
          status: "ACTIVE",
          idempotencyKey,
          expiresAt: new Date(now.getTime() + 7 * 24 * 60 * 60 * 1000),
        },
      });
      for (const allocation of plan.allocations) {
        const updated = await tx.$executeRaw`
          UPDATE "InventoryStock"
             SET "quantityReserved" = "quantityReserved" + ${allocation.quantity}
           WHERE "organizationId" = ${organizationId} AND "productId" = ${plan.productId}
             AND "locationId" = ${allocation.locationId}
             AND ("quantityOnHand" - "quantityReserved") >= ${allocation.quantity}
        `;
        if (Number(updated) !== 1) {
          throw new Error("Stock changed while reserving; the release was rolled back.");
        }
      }
    }
    return { ok: true as const };
  };
  return locked?reserve(locked):rawDb.$transaction(reserve);
}

/**
 * Recompute the current inputs and invalidate a released plan when a reply,
 * stock change or policy change has made it stale. Returns true if invalidated.
 */
export async function checkReleasedPlanValidity(enquiryId: string, quoteId?:string): Promise<{
  valid: boolean;
  invalidated: boolean;
  reason?: string;
}> {
  const latest = await db.sourcingAllocationPlan.findFirst({
    where: { enquiryId },
    orderBy: { version: "desc" },
  });
  if (!latest || latest.status !== "RELEASED") return { valid: false, invalidated: false, reason: "No released plan." };
  // Recompute without mutating: compare a fresh build's hash by running the
  // same input calculations. The simplest safe check is to call
  // computeAllocationCandidate only after snapshotting; but that would decay
  // invalidated plans. Instead compare offer/stock/policy fingerprints stored
  // in the plan and re-read current state via a dry-run helper.
  const staleReason = await releasedPlanStaleReason(latest,quoteId);
  if (!staleReason) return { valid: true, invalidated: false };
  await invalidatePlan(latest.id, staleReason);
  return { valid: false, invalidated: true, reason: staleReason };
}

async function linkApprovedOffersForPlan(
  planId: string,
  enquiryId: string,
  currency: string,
  lines: Array<{
    enquiryItemId: string;
    lineNo: number;
    requestedQty: number;
    stockQty: number;
    purchaseQty: number;
    supplierId: string | null;
    offerVersionId: string | null;
    lineTotal: unknown;
    option: string;
    status: string;
    deliveryDate: Date | null;
  }>,
  supplierTotals: CostBasket[],
  client:Prisma.TransactionClient=db,
): Promise<void> {
  const awarded = lines.filter(
    (line) => line.status === "AWARDED" && line.offerVersionId && line.supplierId,
  );
  if (awarded.length === 0) return;
  const landedById = allocateLandedMinor(awarded.map(line=>({enquiryItemId:line.enquiryItemId,supplierId:line.supplierId!,
    lineTotalMinor:toMinor(line.lineTotal as never),option:line.option})),supplierTotals);
  if (!landedById) throw new Error("Awarded line costs do not reconcile to the recorded supplier baskets.");
  for (const line of awarded) {
    const offer = await client.supplierOffer.findFirst({
      where: { sourcingOfferVersionId: line.offerVersionId as string },
      orderBy: { createdAt: "desc" },
    });
    if (!offer) {
      throw new Error(`No supplier offer exists for awarded line ${line.lineNo}.`);
    }
    const landedMinor = landedById.get(line.enquiryItemId)!;
    const requestedForCost = Math.max(0, line.requestedQty - line.stockQty) || line.purchaseQty || line.requestedQty;
    await client.supplierOffer.update({
      where: { id: offer.id },
      data: {
        landedCostJson: stringifyJson({
          landed: {
            currency,
            total: fromMinor(landedMinor),
            effectiveQuantity: line.purchaseQty,
            requestedQuantity: requestedForCost,
            complete: true,
            missing: [],
          },
          evaluation: { eligible: true, rankable: true },
          sourcingPlanId: planId,
          sourcingEnquiryId: enquiryId,
        }),
        procurementQuantity: line.purchaseQty,
      },
    });
    await client.enquiryItem.update({
      where: { id: line.enquiryItemId },
      data: { approvedOfferId: offer.id, sourcingStatus: "APPROVED" },
    });
  }
}

async function companyQuantityPlanBlock(enquiryId: string, planId: string): Promise<string | null> {
  const fence = await companyQuantityOfferFence(enquiryId);
  if (fence.blocked) return quantityHoldReason;
  if (!fence.reject.size) return null;
  const stale = await db.sourcingAllocationLine.findFirst({ where: { planId, plan: { enquiryId }, offerVersionId: { in: [...fence.reject] } }, select: { id: true } });
  return stale ? staleOfferReason : null;
}

async function nativeAwardedProposalBlock(enquiryId:string,planId:string,ownerWorkflow:boolean,client:Prisma.TransactionClient=db,quoteId?:string) {
  const lines=await client.sourcingAllocationLine.findMany({where:{planId,status:"AWARDED",offerVersionId:{not:null}},select:{offerVersionId:true}});
  if(!lines.length)return null;
  const native=await client.sourcingOfferVersion.findMany({where:{enquiryId,id:{in:lines.flatMap(x=>x.offerVersionId?[x.offerVersionId]:[])},batchId:null}});
  if(!native.length)return null;
  const scope=await loadNativeProposalScope(client,enquiryId,ownerWorkflow);
  for(const v of native){const authority=await partnerAuthorityState(client,v,quoteId);if(authority==="BLOCKED"||(authority!=="VERIFIED"&&scope(v.threadId,v.enquiryItemId)))return provisionalOfferReason;}return null;
}

async function releasedPlanStaleReason(plan: NonNullable<PlanRow>,quoteId?:string): Promise<string | null> {
  const policy = await getSourcingPolicy();
  if (!policy) return "Sourcing policy was removed.";
  const sourceBlock=await nativeAwardedProposalBlock(plan.enquiryId,plan.id,policy.commercialWorkflow==="OWNER_APPROVAL",db,quoteId);
  if(sourceBlock)return sourceBlock;
  if (isCompanyRoundMode(policy)) {
    const reason = await companyQuantityPlanBlock(plan.enquiryId, plan.id);
    if (reason) return reason;
  }
  if (policy.version !== plan.policyVersion) {
    const solver = parseJson<{ policySnapshot?: { maxNegotiationRounds?: number; allowSurplusPurchases?: boolean } }>(plan.solverJson, {});
    void solver;
    // Any policy version change requires re-approval for safety, even when the
    // change does not alter fields used by the solver.
    return `Policy changed after release (plan policy v${plan.policyVersion}, current v${policy.version}).`;
  }
  const lines = await db.sourcingAllocationLine.findMany({ where: { planId: plan.id } });
  const offers = await db.sourcingOfferVersion.findMany({
    where: { enquiryId: plan.enquiryId, status: "VALID" },
    select: { id: true, enquiryItemId: true, threadId: true, version: true },
  });
  for (const line of lines) {
    if (line.status === "AWARDED" && line.offerVersionId) {
      const offer = offers.find((entry) => entry.id === line.offerVersionId);
      if (!offer) return `Awarded offer for line ${line.lineNo} was superseded or withDrawn by a new reply.`;
    }
    if (line.status === "STOCK") {
      const item = await db.enquiryItem.findUnique({
        where: { id: line.enquiryItemId },
        select: { matchedProductId: true, stockIsStale: true, quantityFromStock: true },
      });
      if (!item || item.stockIsStale || item.quantityFromStock < line.stockQty) {
        return `Stock for line ${line.lineNo} changed after release.`;
      }
    }
  }
  return null;
}
