import { createHash } from "node:crypto";
import { procurementUnit } from "../catalog/procurementUnits";
import type { OptionMember } from "./sourceOptionsGroup";

type Envelope = {
  organizationId: string; enquiryId: string; supplierId: string; mailboxRole: string;
  mailboxAddress: string; supplierAddress: string; provider: string; providerMessageId: string;
  externalReplyId: string; inReplyTo: string; replyFrom: string; receiptAt: Date;
  providerReceivedAt: Date|null; sentAt: Date; latestReplyAt: Date|null; latestReplyId:string|null;
  senderVerification: "VERIFIED_BY_PROVIDER"|"NOT_VERIFIED";
};
type SourceLine = {
  organizationId: string; enquiryId:string; lineId:string; sourceLineKey:string;
  sourceBodyHash:string; current: boolean; buyerAddress:string; sourceDescription:string;
};
type SkuProof = {
  organizationId:string; enquiryId:string; lineId:string; sourceLineKey:string; sourceBodyHash:string;
  buyerAddress:string; productId:string; buyerRecordId:string; buyerWording:string; buyerUnit:string;
  buyerVerifiedAt:Date; buyerValidUntil:Date; supplierId:string; supplierProductId:string; supplierPart:string;
  supplierProductIdForBuyerSku:string; independentlyVerifiedAt:Date; verificationExpiresAt:Date;
  exactCatalogueWording:string;
};
type OptionRow = {lineNo:number;lineId:string;sourceLineKey:string;rawHeader:readonly string[];rawCells:readonly string[];locator:{table:number;row:number}};
type Input={now:Date; enquiryId:string; tenant:string; source:SourceLine; envelope:Envelope; member:OptionMember;
  rows:readonly OptionRow[]; skuProof:SkuProof|null; pricingCurrency:string; confirmedDeliveryLocation:string|null;verifiedNetQuantity:number|null};
type Reason =
  "CURRENT_PROCUREMENT_RECEIPT_UNVERIFIED"|"CURRENT_DEMAND_UNVERIFIED"|"UNVERIFIED_NET_QUANTITY"|"NO_UNIQUE_AUTHORED_PRICING_ROW"|
  "INDEPENDENT_BUYER_AND_SUPPLIER_SKU_PROOF_NEEDED"|"SPECIFICATION_OR_DEVIATIONS_UNRESOLVED"|"QUANTITY_OR_PACK_MISMATCH"|
  "CURRENCY_OR_PRICE_UNVERIFIED"|"DELIVERY_OR_VALIDITY_UNVERIFIED";
const address=(s:string)=>s.trim().toLowerCase();
const wording=(s:string)=>s.normalize("NFC").trim().replace(/\s+/g," ");
const hash=(v:unknown)=>createHash("sha256").update(JSON.stringify(v)).digest("hex");
const time=(v:Date|null)=>v?.getTime()??NaN;
const token=(s:string)=>/^[a-z0-9][a-z0-9._:/-]{1,95}$/i.test(s);
const quantity=(s:string)=>/^[1-9]\d{0,8}$/.test(s)?Number(s):null;
const centCurrencies=new Set(['AED','USD','EUR','GBP','INR','SAR','QAR']);
const money=(s:string)=>{if(!/^\d{1,8}(?:\.\d{1,2})?$/.test(s))return null;const [n,cents="0"]=s.split(".");return Number(n)*100+Number(cents.padEnd(2,"0"));};
const columns={
  sku:["supplier sku","manufacturer part number"], description:["description","offered description"], price:["unit price"],
  currency:["currency"], qty:["quoted quantity","quoted qty"], unit:["unit","uom"], avail:["available quantity","available qty"],
  pack:["pack size"], moq:["moq"], deviations:["deviations"], lead:["lead time days","lead time (days)"],
  validity:["valid until"], freight:["freight"], delivery:["delivery location"],
} as const;

/**
 * A narrowly scoped eligibility proof, not an offer or purchasing permission.
 * Invoke only against the current durable transport receipt, a freshly re-read
 * authored row, and independently verified buyer and supplier SKU facts from the
 * same tenant. Do not synthesize these dependencies from an LLM or vendor email.
 * Even an eligible candidate needs exact rail insertion, stale-check, landed
 * costing and owner/customer approvals; commerciallyUsable remains false here.
 */
export function assessOptionsRebind(i:Input) {
  const fail=(reason:Reason)=>({kind:"OPTIONS_ONLY" as const,commerciallyUsable:false as const,reason});
  const e=i.envelope,s=i.source,m=i.member,p=i.skuProof,now=time(i.now);
  const start=time(e.sentAt), receipt=time(e.receiptAt), native=time(e.providerReceivedAt), newer=time(e.latestReplyAt);
  if(!Number.isFinite(now)||e.organizationId!==i.tenant||e.enquiryId!==i.enquiryId||e.mailboxRole!=="PROCUREMENT"||
    !["GMAIL","MICROSOFT365"].includes(e.provider)||e.senderVerification!=="VERIFIED_BY_PROVIDER"||
    !e.mailboxAddress.includes("@")||!e.supplierAddress.includes("@")||address(e.mailboxAddress)===address(e.supplierAddress)||
    address(e.replyFrom)!==address(e.supplierAddress)||!e.providerMessageId||e.inReplyTo.trim().replace(/^<|>$/g,"")!==e.providerMessageId||
    !e.externalReplyId||!Number.isFinite(start)||native!==receipt||receipt<start||receipt>now||
    (e.latestReplyAt!==null&&(!Number.isFinite(newer)||newer>receipt||newer===receipt&&e.latestReplyId!==e.externalReplyId)))return fail("CURRENT_PROCUREMENT_RECEIPT_UNVERIFIED");
  if(!s.current||s.organizationId!==i.tenant||s.enquiryId!==i.enquiryId||s.lineId!==m.lineId||
    s.sourceLineKey!==m.sourceLineKey||!s.buyerAddress.includes("@")||wording(s.sourceDescription)!==wording(m.description)||
    !/^[a-f0-9]{64}$/.test(s.sourceBodyHash))return fail("CURRENT_DEMAND_UNVERIFIED");
  if(i.verifiedNetQuantity!==m.requestedQuantity||(m.inventoryBasis!=="ZERO_VERIFIED_COVERAGE"&&m.inventoryBasis!=="VERIFIED_PARTIAL_SHORTAGE"))return fail("UNVERIFIED_NET_QUANTITY");
  const matching=i.rows.filter(x=>x.lineNo===m.lineNo||x.lineId===m.lineId||x.sourceLineKey===m.sourceLineKey);
  const r=matching[0];if(matching.length!==1||!r||r.lineNo!==m.lineNo||r.lineId!==m.lineId||r.sourceLineKey!==m.sourceLineKey||
    !Number.isSafeInteger(r.locator.table)||r.locator.table<1||!Number.isSafeInteger(r.locator.row)||r.locator.row<2||
    !r.rawHeader.length||r.rawHeader.length!==r.rawCells.length||r.rawHeader.length>35)return fail("NO_UNIQUE_AUTHORED_PRICING_ROW");
  const normalized=r.rawHeader.map(x=>wording(x).toLowerCase());
  const gets=(which:keyof typeof columns)=>{const allowed:readonly string[]=columns[which];const indices=normalized.flatMap((x,j)=>allowed.includes(x)?[j]:[]);return indices.length===1?r.rawCells[indices[0]].trim():"";};
  if(!p||p.organizationId!==i.tenant||p.enquiryId!==i.enquiryId||p.lineId!==m.lineId||p.sourceLineKey!==s.sourceLineKey||
    p.sourceBodyHash!==s.sourceBodyHash||address(p.buyerAddress)!==address(s.buyerAddress)||wording(p.buyerWording)!==wording(s.sourceDescription)||
    !procurementUnit(p.buyerUnit)||procurementUnit(p.buyerUnit)!==procurementUnit(m.requestUnit)||!p.buyerRecordId||
    !p.productId||!p.supplierProductId||p.supplierProductIdForBuyerSku!==p.productId||p.supplierId!==e.supplierId||
    !token(gets("sku"))||gets("sku")!==p.supplierPart||
    !Number.isFinite(time(p.buyerVerifiedAt))||time(p.buyerVerifiedAt)>start||
    !Number.isFinite(time(p.independentlyVerifiedAt))||time(p.independentlyVerifiedAt)>receipt||
    !(time(p.buyerValidUntil)>now)||!(time(p.verificationExpiresAt)>now))return fail("INDEPENDENT_BUYER_AND_SUPPLIER_SKU_PROOF_NEEDED");
  // Exact canonical catalogue wording, not a quoted echo of incomplete buyer text.
  if(!p.exactCatalogueWording||wording(p.exactCatalogueWording)===wording(s.sourceDescription)||
    wording(gets("description"))!==wording(p.exactCatalogueWording)||!/^none$/i.test(gets("deviations")))return fail("SPECIFICATION_OR_DEVIATIONS_UNRESOLVED");
  const qty=quantity(gets("qty")),avail=quantity(gets("avail")),pack=quantity(gets("pack")),moq=quantity(gets("moq"));
  const unit=procurementUnit(gets("unit"));
  if(!qty||qty!==m.requestedQuantity||!unit||unit!==procurementUnit(m.requestUnit)||!avail||avail<qty||!pack||qty%pack!==0||!moq||moq>qty)
    return fail("QUANTITY_OR_PACK_MISMATCH");
  const unitPriceMinor=money(gets("price")),currency=gets("currency");
  if(!unitPriceMinor||!centCurrencies.has(currency)||currency!==i.pricingCurrency)return fail("CURRENCY_OR_PRICE_UNVERIFIED");
  const days=quantity(gets("lead")),delivery=gets("delivery"),validity=gets("validity"),freightMinor=money(gets("freight"));
  const deadline=/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(validity)?new Date(validity):null;
  if(!days||days>365||!i.confirmedDeliveryLocation||wording(delivery)!==wording(i.confirmedDeliveryLocation)||
    !deadline||!(deadline.getTime()>now)||deadline.toISOString()!==validity||freightMinor===null)return fail("DELIVERY_OR_VALIDITY_UNVERIFIED");
  return {
    kind:"EXACT_SCOPE_EVIDENCE" as const,commerciallyUsable:false as const,
    evidence:{version:1, tenant:i.tenant,enquiryId:i.enquiryId,lineId:m.lineId,supplierId:e.supplierId,
      provider:e.provider,providerOutboundId:e.providerMessageId,providerInboundId:e.externalReplyId,receiptAt:e.receiptAt.toISOString(),
      sourceBodyHash:s.sourceBodyHash,sourceLineKey:s.sourceLineKey,buyerRecordId:p.buyerRecordId,productId:p.productId,
      supplierProductId:p.supplierProductId,locator:r.locator,rowDigest:hash([r.rawHeader,r.rawCells]),supplierSku:p.supplierPart,
      quantity:qty,unit,currency,unitPriceMinor,freightMinor,availableQuantity:avail,moq,packSize:pack,leadTimeDays:days,validUntil:validity},
  };
}
