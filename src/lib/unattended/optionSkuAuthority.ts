import { createHash } from "node:crypto";
import type { Prisma } from "@prisma/client";
import { procurementUnit } from "../catalog/procurementUnits";
import { scopeRetainedCustomerEmail, type StoredHtmlReplyScope } from "../email/inboundBody";
import { verifyBodySchedule, verifyNativeBodySchedule } from "../intake/bodyScheduleProof";
import type { ExtractedTable } from "../intake/documents-core";
import { readDemandTable } from "../intake/procurementTable";
import { parseJson } from "../json";
import { getTenantId } from "../tenant";
import { exactOfficialObservation, VERIFIED_WEB_EVIDENCE_MAX_AGE_MS } from "./officialEvidenceFreshness";
import { optionCapabilityMatches } from "./optionSourcingBasis";
import { hasOfficialOutreachContact, normalizeOutreachEmail, supplierOutreachAddress } from "./outreachShortlist";
import { readOptionsDiscoveryObservation } from "./sourceOptionsHandoff";

type Client = Pick<Prisma.TransactionClient, "enquiry"|"enquiryItem"|"message"|"contact"|"sourcingPolicy"|
  "supplier"|"supplierProduct"|"sourcingCandidateEvidence">;
export type OptionSkuAuditScope = {
  organizationId:string; enquiryId:string; lineId:string; supplierId:string;
  buyerAddress:string; sourceLineKey:string; sourceBodyHash:string; sourceDescription:string; requestUnit:string; now:Date;
};
type BuyerBasis = "CURRENT_AUTHORED_MAKER_PART_ONLY"|"EDITABLE_STOCK_CONVENTION_ONLY"|"NONE";
type SellerBasis = "CURRENT_FIRST_PARTY_RESEARCH_ONLY"|"EDITABLE_SUPPLIER_CATALOGUE_ONLY"|"NONE";
export type OptionSkuAuthorityAudit = {
  version:1; buyerBasis:BuyerBasis; supplierBasis:SellerBasis; independentlyVerifiedSku:false; commerciallyUsable:false;
  reason: "CURRENT_AUTHORED_LINE_NOT_PROVEN"|"BUYER_STANDING_SKU_CONVENTION_NOT_PROVEN"|"EXACT_SELLER_SKU_RELATION_NOT_PROVEN";
};
const digest = (s:string) => createHash("sha256").update(s).digest("hex");
const wording = (s:string) => s.normalize("NFC").replace(/\s+/g," ").trim();
const validHash = (s:string) => /^[a-f0-9]{64}$/.test(s);
const plain = (s:unknown):s is string => typeof s==="string" && s.length>0 && s.length<=320 && !/[\u0000-\u001f<>@]/.test(s);
const record = (v:unknown):v is Record<string,unknown> => v!==null && typeof v==="object" && !Array.isArray(v);
const recentBefore = (now:Date, started:Date) => Number.isFinite(started.getTime()) && started<=now;
const missing = /(?:\b(?:any|various|unknown|generic|or|equivalent|tbd|tba|tbc|unconfirmed|unspecified|instead|only as reference)\b|\s\/\s)/i;

type SourceArtifact = {
  id:string; organizationId:string; enquiryId:string|null; fromAddress:string; receivedAt:Date; bodyRetained:boolean;
  body:string|null; bodyHash:string|null; rawMeta:string|null; subject:string|null; bodyTablesJson:string|null;
  _count:{attachments:number};
};
type SourceRow = {id:string; sourceKey:string|null; description:string; quantity:number|null; unit:string|null};

/** A newly reparsed original row is evidence of what that buyer wrote in this
 * request; not a general convention, technical substitution, seller inventory
 * or proof of who controls the mailbox. No model output or free-text catalogue
 * field can populate these facts. */
function currentBuyerLine(scope:OptionSkuAuditScope,message:SourceArtifact,line:SourceRow,deadline:Date|null) {
  if (!message.bodyRetained || !message.body || message._count.attachments!==0 || message.body.length>=20000 ||
      !recentBefore(scope.now,message.receivedAt) || !line.sourceKey ||
      message.organizationId!==scope.organizationId || message.enquiryId!==scope.enquiryId || line.id!==scope.lineId ||
      normalizeOutreachEmail(message.fromAddress)!==normalizeOutreachEmail(scope.buyerAddress) ||
      message.bodyHash!==scope.sourceBodyHash || digest(message.body)!==scope.sourceBodyHash ||
      digest(JSON.stringify([scope.organizationId,message.id,line.sourceKey]))!==scope.sourceLineKey) return null;
  const end = Math.min(message.receivedAt.getTime()+VERIFIED_WEB_EVIDENCE_MAX_AGE_MS,deadline?.getTime()??Number.POSITIVE_INFINITY);
  if (!(end>scope.now.valueOf())) return null;
  const meta = parseJson<{bodyTruncated?:boolean;attachmentFetchIncomplete?:boolean;authoredInlineAttachmentAmbiguous?:boolean;
    simpleBodyTable?:boolean;htmlReplyScope?:StoredHtmlReplyScope}|null>(message.rawMeta,message.rawMeta?null:{});
  if (!meta || meta.bodyTruncated || meta.attachmentFetchIncomplete || meta.authoredInlineAttachmentAmbiguous) return null;
  const authored = scopeRetainedCustomerEmail(message.body,message.subject,meta.htmlReplyScope);
  if (authored.hasHistoricalBody || authored.ambiguousHtml || authored.disregardArchivedTables ||
      authored.archivedTablesMayContainCurrentDemand) return null;
  const rawTables = message.bodyTablesJson ? parseJson<unknown>(message.bodyTablesJson,null) : [];
  if (!Array.isArray(rawTables) || rawTables.length>1 || rawTables.some(t=>!record(t)||!Array.isArray(t.header)||
     t.header.length>13||!t.header.every(h=>typeof h==="string")||!Array.isArray(t.rows)||t.rows.length>500||
     t.rows.some(r=>!record(r)||!Array.isArray(r.cells)||!r.cells.every(x=>typeof x==="string")))) return null;
  const body = rawTables.length ? verifyNativeBodySchedule(authored.body,rawTables as ExtractedTable[],meta.simpleBodyTable===true) :
    verifyBodySchedule(authored.body);
  if (body.kind!=="verified" || body.unresolvedContext || body.technicalAppendix?.length || body.technicalRequirements?.size) return null;
  const parsed = readDemandTable(body.table,true);
  if (!parsed.recognized || parsed.issues.length || parsed.rows.length!==body.spans.length ||
      parsed.rows.length!==body.table.rows.length) return null;
  const hits = body.spans.flatMap((s,i)=>line.sourceKey===JSON.stringify([message.id,"body-schedule",s.from,s.to])?[i]:[]);
  if (hits.length!==1) return null;
  const i = hits[0], row = parsed.rows[i], cells = body.table.rows[i]?.cells;
  const unit = procurementUnit(row?.unit);
  if (!row || !cells || row.issues.length || row.quantity==null || row.quantity<=0 || row.quantity!==line.quantity ||
      !unit || unit!==procurementUnit(line.unit) || unit!==procurementUnit(scope.requestUnit) ||
      wording(row.description)!==wording(line.description) || wording(row.description)!==wording(scope.sourceDescription)) return null;
  const [maker,authorPart] = cells;
  const exactMakerPart = body.table.header.join("|")==="Manufacturer|Part number|Description|Quantity" && cells.length===4 &&
    typeof maker==="string" && /^[\p{L}\p{N}][\p{L}\p{N} .&()'-]{1,55}$/u.test(maker) && !missing.test(maker) &&
    typeof authorPart==="string" && /^[a-z0-9][a-z0-9._/-]{2,95}$/i.test(authorPart) && /\d/.test(authorPart) && !missing.test(authorPart)
    ? {manufacturer:maker, manufacturerPart:authorPart} : null;
  return {
    kind:"CURRENT_AUTHORED_BUYER_ROW" as const, organizationId:scope.organizationId,enquiryId:scope.enquiryId,
    lineId:scope.lineId,sourceLineKey:scope.sourceLineKey,sourceMessageId:message.id,sourceBodyHash:scope.sourceBodyHash,
    sourceDescription:row.description,buyerAddress:message.fromAddress,quantity:row.quantity,unit,
    observedAt:message.receivedAt.toISOString(),validUntil:new Date(end).toISOString(),exactMakerPart,
  };
}
type AuthoredLine = NonNullable<ReturnType<typeof currentBuyerLine>>;
function matchesEditableAlias(raw:string|undefined, scope:OptionSkuAuditScope, line:AuthoredLine) {
  const data = parseJson<unknown>(raw,null);
  if (!record(data) || !Array.isArray(data.optionInventoryBindings) || data.optionInventoryBindings.length>300) return false;
  return data.optionInventoryBindings.filter(a=>record(a)&&plain(a.description)&&plain(a.orderUnit)&&plain(a.productId)&&plain(a.sku)&&
    typeof a.validUntil==="string"&&new Date(a.validUntil)>scope.now&&normalizeOutreachEmail(a.buyerAddress)===normalizeOutreachEmail(scope.buyerAddress)&&
    wording(a.description).toLowerCase()===wording(line.sourceDescription).toLowerCase()&&procurementUnit(a.orderUnit)===line.unit).length===1;
}

/** Strictly diagnostic. No tenant table in the generic catalogue/options path
 * currently produces an independently authenticated, expiring buyer-to-exact-
 * seller SKU/technical crosswalk. Keep these categories even when the words or
 * part numbers happen to match. This type cannot be passed as SkuProof. */
export async function auditOptionSkuAuthority(c:Client, s:OptionSkuAuditScope):Promise<OptionSkuAuthorityAudit> {
  const result=(reason:OptionSkuAuthorityAudit["reason"],buyerBasis:BuyerBasis="NONE",supplierBasis:SellerBasis="NONE"):OptionSkuAuthorityAudit=>
    ({version:1,buyerBasis,supplierBasis,reason,independentlyVerifiedSku:false,commerciallyUsable:false});
  const stop=()=>result("CURRENT_AUTHORED_LINE_NOT_PROVEN");
  const address=normalizeOutreachEmail(s.buyerAddress),unit=procurementUnit(s.requestUnit);
  if (getTenantId()!==s.organizationId||!address||!unit||!plain(s.sourceDescription)||!validHash(s.sourceBodyHash)||
      !validHash(s.sourceLineKey)||!Number.isFinite(s.now.valueOf())) return stop();
  const [enquiry,line,message]=await Promise.all([
    c.enquiry.findFirst({where:{id:s.enquiryId,organizationId:s.organizationId,archivedAt:null,isDemo:false,channel:"EMAIL",classification:"RFQ"},
      select:{rawText:true,contactId:true,customerEmail:true,responseDeadline:true}}),
    c.enquiryItem.findFirst({where:{id:s.lineId,enquiryId:s.enquiryId,organizationId:s.organizationId,retiredAt:null,specSource:"EXTRACTED",
        reviewStatus:{not:"REJECTED"}},select:{id:true,sourceKey:true,description:true,quantity:true,unit:true}}),
    c.message.findFirst({where:{enquiryId:s.enquiryId,organizationId:s.organizationId,direction:"INBOUND",channel:"EMAIL",classification:"RFQ"},
      select:{id:true,organizationId:true,enquiryId:true,fromAddress:true,receivedAt:true,bodyRetained:true,body:true,bodyHash:true,
        rawMeta:true,subject:true,bodyTablesJson:true,_count:{select:{attachments:true}}}}),
  ]);
  if (!enquiry?.contactId || normalizeOutreachEmail(enquiry.customerEmail)!==address || !message || !line || message.body!==enquiry.rawText) return stop();
  const row=currentBuyerLine(s,message,line,enquiry.responseDeadline);
  if (!row) return stop();
  const contact = await c.contact.findFirst({where:{id:enquiry.contactId,organizationId:s.organizationId,kind:"CUSTOMER"},
    select:{email:true}});
  if (normalizeOutreachEmail(contact?.email)!==address) return stop();
  const [policy,seller]=await Promise.all([
    c.sourcingPolicy.findFirst({where:{organizationId:s.organizationId},select:{version:true,escalationJson:true}}),
    c.supplier.findFirst({where:{id:s.supplierId,organizationId:s.organizationId,isDemo:false,
        doNotContact:false,status:"ACTIVE",bouncedAt:null},select:{website:true,domain:true,email:true,identityStatus:true,
        contacts:{where:{organizationId:s.organizationId},select:{email:true},orderBy:[{isPrimary:"desc"},{id:"asc"}]}}}),
  ]);
  const buyerBasis:BuyerBasis = row.exactMakerPart ? "CURRENT_AUTHORED_MAKER_PART_ONLY" :
    matchesEditableAlias(policy?.escalationJson,s,row) ? "EDITABLE_STOCK_CONVENTION_ONLY" : "NONE";
  let sellerBasis:SellerBasis = "NONE";
  if (seller) {
    const [saved,listing]=await Promise.all([
      c.sourcingCandidateEvidence.findMany({where:{organizationId:s.organizationId,enquiryId:s.enquiryId,enquiryItemId:s.lineId,
        supplierId:s.supplierId,source:"OPTIONS_DISCOVERY",qualified:false},orderBy:[{createdAt:"desc"},{id:"asc"}],take:12}),
      c.supplierProduct.findFirst({where:{organizationId:s.organizationId,supplierId:s.supplierId,isDemo:false,
        lastSeenAt:{lte:s.now},title:{equals:row.sourceDescription,mode:"insensitive"}},select:{id:true}}),
    ]);
    if (listing) sellerBasis="EDITABLE_SUPPLIER_CATALOGUE_ONLY";
    const email=supplierOutreachAddress(seller.email,seller.contacts);
    if (seller.identityStatus==="VERIFIED" && email && email!==address && saved.some(r=>{
      const proof=readOptionsDiscoveryObservation(r);
      if (!proof || proof.sourceMessageId!==row.sourceMessageId || proof.sourceKey!==line.sourceKey ||
          proof.sourceBodyHash!==row.sourceBodyHash || proof.policyVersion!==policy?.version ||
          !optionCapabilityMatches(row.sourceDescription,proof.capabilityText) ||
          !hasOfficialOutreachContact({supplierWebsite:seller.website,supplierDomain:seller.domain,email,
            capabilityUrl:proof.sourceUrl,contact:proof.contactProvenance})) return false;
      const observed=exactOfficialObservation({...proof,contact:proof.contactProvenance,email},s.now);
      if (!observed || observed.checkedAt.valueOf()!==r.createdAt.valueOf()) return false;
      // The collector binds its proof to both dated official pages and this row.
      // This is an integrity check, not a signature or commercial attestation.
      return r.id==="optionsproof_"+digest(JSON.stringify([
        s.organizationId,s.enquiryId,s.lineId,s.supplierId,email,proof.sourceBodyHash,proof.sourceKey,
        proof.policyVersion,observed.productPage,observed.contactPage,observed.checkedAt.toISOString(),proof.capabilityText,
      ]));
    })) sellerBasis="CURRENT_FIRST_PARTY_RESEARCH_ONLY";
  }
  return result(buyerBasis==="CURRENT_AUTHORED_MAKER_PART_ONLY" ? "EXACT_SELLER_SKU_RELATION_NOT_PROVEN" :
    "BUYER_STANDING_SKU_CONVENTION_NOT_PROVEN",buyerBasis,sellerBasis);
}
