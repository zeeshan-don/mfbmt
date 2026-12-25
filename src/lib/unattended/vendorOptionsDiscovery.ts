import { createHash } from "node:crypto";
import type { Prisma } from "@prisma/client";
import { db } from "../db";
import { discoverySearchBudget } from "../sourcing/research/costs";
import { getTenantId } from "../tenant";
import { parseJson,stringifyJson } from "../json";
import {findPublicOptionProspects,prospectKey} from "./optionProspects";
import { resolveOptionInventory } from "./optionInventory";
import { optionSellerCapability,optionSourceAddressDenied,optionStockBasis,type OptionsStock } from "./optionSourcingBasis";
import { findOptionHistory,rankOptionLeads,compareOptionLeads,type OptionLead } from "./optionHistory";
import { supplierSourcePurpose } from "../sourcing/sourcePurpose";
import type { SourcingCandidate } from "../sourcing/types";
import { isRequestedOptionsCandidate,sourceBackedOptions,type RequestedOptions } from "../workflow/sourceBackedOptions";
import { exactOfficialObservation } from "./officialEvidenceFreshness";
import { hasOfficialOutreachContact,normalizeOutreachEmail,supplierOutreachAddress,verifiedPageKey } from "./outreachShortlist";
import { sourcingNow } from "./clock";
import { recordOptionProviderUsage } from "./optionUsage";
import type { SourcingPolicyRecord } from "./policy";

export const OPTION_DISCOVERY_SOURCE="OPTIONS_DISCOVERY" as const;
const purpose="OPTIONS_ONLY" as const;
type Policy=Pick<SourcingPolicyRecord,"organizationId"|"version"|"pausedAt"|"outreachEnabled"|"maxItemsPerEnquiry"|"escalationJson">;
type Client=Prisma.TransactionClient;
const digest=(value:unknown)=>createHash("sha256").update(JSON.stringify(value)).digest("hex");
const object=(v:unknown):v is Record<string,unknown>=>Boolean(v&&typeof v==="object"&&!Array.isArray(v));
const cap=(p:Policy)=>{
  if(!p.organizationId||!Number.isSafeInteger(p.version)||p.version<1||!Number.isSafeInteger(p.maxItemsPerEnquiry)||
    p.maxItemsPerEnquiry<1||!p.outreachEnabled||p.pausedAt)return 0;
  const config=parseJson<unknown>(p.escalationJson??"{}",null);
  if(!object(config)||config.allowSourceOptionsDiscovery!==true)return 0;
  const n=config.maxContactsPerLine??3;
  return typeof n==="number"&&Number.isSafeInteger(n)&&n>0?Math.min(n,3):0;
};
export const optionsDiscoveryAllowed=(policy:Policy)=>cap(policy)>0;
type ContactProof=NonNullable<Parameters<typeof hasOfficialOutreachContact>[0]["contact"]>;
type Proof={
  purpose:typeof purpose;version:1;sourceMessageId:string;sourceKey:string;sourceBodyHash:string;
  policyVersion:number;observedProductPage:true;sourceUrl:string;observedProductAt:string;capabilityText:string;
  contactProvenance:ContactProof;
};
type Vendor={id:string;name:string;domain:string|null;website:string|null;email:string|null;notes:string|null;contacts:{email:string|null}[]};
type Inventory={
  id:string;inventoryStatus:string;quantityToSource:number|null;quantityFromStock:number;matchedProductId:string|null;
  stockMatchStatus:string|null;stockIsStale:boolean;inventoryCheckedAt:Date|null;
};

async function researchExclusions(c:Pick<Client,"mailboxConnection">,organizationId:string,excluded:ReadonlySet<string>,buyer:string){
  const merged=new Set(excluded);
  const mailboxes=await c.mailboxConnection.findMany({where:{organizationId},select:{address:true}});
  for(const address of [buyer,...mailboxes.map(m=>m.address)]){
    const email=normalizeOutreachEmail(address);
    if(email)merged.add(email.split("@")[1]);
  }
  return merged;
}
const vendorSelect={id:true,name:true,domain:true,website:true,email:true,notes:true} as const;
async function currentVendors(c:Client,organizationId:string,addresses:readonly string[]):Promise<Vendor[]> {
  if(!addresses.length)return [];
  return c.supplier.findMany({where:{organizationId,status:"ACTIVE",identityStatus:"VERIFIED",isDemo:false,doNotContact:false,bouncedAt:null,
    OR:[{email:{in:[...addresses],mode:"insensitive"}},{contacts:{some:{organizationId,email:{in:[...addresses],mode:"insensitive"}}}}]},
    select:{...vendorSelect,contacts:{select:{email:true},where:{organizationId},orderBy:[{isPrimary:"desc"},{id:"asc"}]}},orderBy:{id:"asc"},take:30});
}
type Scope={organizationId:string;enquiryId:string;lineId:string;policy:Policy;excluded:ReadonlySet<string>;now:Date};
export async function readSourceOptionForDiscovery(c:Client,i:Scope){
  const {organizationId,enquiryId,lineId,policy,excluded,now}=i;
  if(!optionsDiscoveryAllowed(policy)||policy.organizationId!==organizationId||getTenantId()!==organizationId)return null;
  const enquiry=await c.enquiry.findFirst({where:{id:enquiryId,organizationId},
    include:{items:{where:{organizationId,retiredAt:null},orderBy:[{lineNo:"asc"},{id:"asc"}],take:501}}});
  const line=enquiry?.items.slice(0,Math.min(policy.maxItemsPerEnquiry,50)).find(r=>r.id===lineId);
  if(!enquiry?.contactId||enquiry.items.length>500||!line||!isRequestedOptionsCandidate(line))return null;
  const [message,buyer]=await Promise.all([
    c.message.findFirst({where:{enquiryId,organizationId,channel:"EMAIL",direction:"INBOUND"},
      select:{id:true,organizationId:true,enquiryId:true,channel:true,direction:true,classification:true,subject:true,bodyHash:true,
        rawMeta:true,bodyRetained:true,body:true,bodyTablesJson:true,fromAddress:true,_count:{select:{attachments:true}}}}),
    c.contact.findFirst({where:{id:enquiry.contactId,organizationId,kind:"CUSTOMER"},select:{email:true,organizationId:true,kind:true}}),
  ]);
  const email=normalizeOutreachEmail(message?.fromAddress),domain=email?.split("@")[1];
  const briefs=sourceBackedOptions({enquiry,message,buyer,lines:enquiry.items,now,
    excluded:!email||excluded.has(email)||Boolean(domain&&(excluded.has(domain)||excluded.has("@"+domain)))});
  const brief=briefs.get(lineId);
  return brief&&email?{brief,line,buyerAddress:email,briefs}:null;
}
function contactBlock(candidate:SourcingCandidate): Array<{email:string;contact:ContactProof}> {
  const e=candidate.evidence,b=e?.publicContacts??e?.contacts;
  if(!object(b)||b.contactCheckStatus!=="CHECKED"||!object(b.emailSourceUrls)||!Array.isArray(e?.contactProvenance))return [];
  const pages=e.contactProvenance.slice(0,12);
  return Object.entries(b.emailSourceUrls).slice(0,10).flatMap(([key, officialContactUrl])=>{
    const email=normalizeOutreachEmail(key),contactPage=verifiedPageKey(officialContactUrl);
    if(!email||!contactPage||typeof officialContactUrl!=="string"||!officialContactUrl.startsWith("https://"))return [];
    const exact=pages.filter(p=>object(p)&&p.status==="PUBLIC_PAGE"&&verifiedPageKey(p.sourceUrl)===contactPage&&
      Array.isArray(p.emails)&&p.emails.some(v=>normalizeOutreachEmail(v)===email)&&typeof p.retrievedAt==="string");
    if(!exact.length||new Set(exact.map(p=>(p as Record<string,unknown>).retrievedAt)).size!==1)return [];
    return [{email,contact:{hasPublicEmail:true,contactCheckStatus:"CHECKED",verificationStatus:"VERIFIED_PUBLIC_EMAIL",
      officialContactUrl,verifiedEmail:email,pages:exact.slice(0,1).map(p=>({status:"PUBLIC_PAGE",sourceUrl:officialContactUrl,
        emails:[email],retrievedAt:(p as Record<string,unknown>).retrievedAt}))}}];
  });
}
function accepted(p:Proof,b:RequestedOptions,v:Vendor,email:string,buyer:string,excluded:ReadonlySet<string>,now:Date) {
  const buyerHost=normalizeOutreachEmail(buyer)?.split("@")[1],emailHost=email.split("@")[1];
  if(email===buyer||!buyerHost||!emailHost||buyerHost.endsWith("."+emailHost)||
    optionSourceAddressDenied(email,excluded)||[v.email,...v.contacts.map(x=>x.email)].some(a=>a&&optionSourceAddressDenied(a,excluded))||
    /test only|do not use|(?:^|\s)sample(?:\s|$)/i.test(v.name+" "+(v.notes??""))||
    supplierOutreachAddress(v.email,v.contacts)!==email||p.sourceMessageId!==b.sourceMessageId||p.sourceKey!==b.sourceKey||
    p.sourceBodyHash!==b.sourceBodyHash||p.purpose!==purpose||p.version!==1||p.observedProductPage!==true||
    typeof p.sourceUrl!=="string"||!p.sourceUrl.startsWith("https://")||!verifiedPageKey(p.sourceUrl)||
    !/\/(?:products?|catalog(?:ue)?s?|stock)(?:\/|$)/i.test(new URL(p.sourceUrl).pathname)||
    typeof p.capabilityText!=="string"||p.capabilityText.length>12000||
    !optionSellerCapability(b.description,p.capabilityText)||
    supplierSourcePurpose(p.sourceUrl,p.capabilityText)!=="OTHER"||
    !hasOfficialOutreachContact({supplierWebsite:v.website,supplierDomain:v.domain,email,capabilityUrl:p.sourceUrl,contact:p.contactProvenance}))return null;
  return exactOfficialObservation({sourceUrl:p.sourceUrl,observedProductAt:p.observedProductAt,capabilityText:p.capabilityText,email,contact:p.contactProvenance},now);
}
export function optionProviderFailureKind(message:unknown){
  const m=String(message instanceof Error?message.message:message??"").slice(0,1000);
  if(/\b(?:401|402|403|432|denied|unauthori[sz]ed|forbidden|credential|budget|payment|quota exceeded|insufficient credit|unsupported|not configured)\b/i.test(m))return "PROVIDER_DENIED_OR_UNAVAILABLE";
  return /\b(?:429|502|503|504|ECONNRESET|ETIMEDOUT|EAI_AGAIN|temporar(?:y|ily)|timeout|timed out|provider outage|rate limited)\b/i.test(m)?"TRANSIENT_PROVIDER_FAILURE":"PROVIDER_FAILED";
}
type Input=Scope&{retry?:boolean;source:{brief:RequestedOptions;buyerAddress:string;briefs:Map<string,RequestedOptions>};inventory:Inventory};
async function basis(c:Client,i:Input){
 const r=i.inventory;return resolveOptionInventory(c,{organizationId:i.organizationId,buyerAddress:i.source.buyerAddress,brief:i.source.brief,briefs:i.source.briefs.values(),policy:i.policy,now:i.now,stored:{...r,stale:r.stockIsStale,checkedAt:r.inventoryCheckedAt}});
}
const fields=(i:Input)=>({organizationId:i.organizationId,enquiryId:i.enquiryId,enquiryItemId:i.lineId,source:OPTION_DISCOVERY_SOURCE,qualified:false});
async function observations(c:Client,i:Input) {
  const rows=await c.sourcingCandidateEvidence.findMany({where:fields(i),select:{supplierName:true,supplierId:true,evidenceJson:true},take:40,
    orderBy:[{createdAt:"desc"},{id:"asc"}]});
  const parsed=rows.flatMap(r=>{
    const proof=parseJson<Proof|null>(r.evidenceJson,null),email=normalizeOutreachEmail(proof?.contactProvenance?.verifiedEmail);
    return r.supplierId&&email&&proof&&proof.policyVersion===i.policy.version?[{supplierId:r.supplierId,name:r.supplierName,email,proof}]:[];
  });
  const vendors=await currentVendors(c,i.organizationId,[...new Set(parsed.map(x=>x.email))]);
  return parsed.filter(row=>{const v=vendors.find(s=>s.id===row.supplierId);return v&&accepted(row.proof,i.source.brief,v,row.email,
    i.source.buyerAddress,i.excluded,i.now);});
}

/** Separate, unqualified capability/contact observations. No supplier, offer,
 * stock credit, contact slot, dispatch or normal exact sourcing row is created. */
export type OptionProviderUsage={
  adapterInvocations:number;
  providerRequests:number|null;
  reusedProviderResponses:number|null;
  providerRequestLimit:number;
};
export type OptionSearchResult={eligible:number;shortlist:OptionLead[];providerOutcome:string;stock?:OptionsStock;researchScope?:string;
  providerUsage?:OptionProviderUsage; recoveryProviderUsage?:OptionProviderUsage; previousLookupHeld?:boolean};
export async function collectSourceOptionsObservations(input:Input):Promise<OptionSearchResult> {
  const max=cap(input.policy),{brief,buyerAddress}=input.source;
  const empty=(providerOutcome:string):OptionSearchResult=>({eligible:0,shortlist:[],providerOutcome});
  if(!max||brief.description.length>200||getTenantId()!==input.organizationId)return empty("NOT_ELIGIBLE");
  const stock=await basis(db,input);if(!optionStockBasis(stock,brief.quantity,input.now))return {...empty(stock.inventoryStatus==="AVAILABLE"?"COVERED":"NOT_ELIGIBLE"),stock};
  const excludedFromResearch=await researchExclusions(db,input.organizationId,input.excluded,buyerAddress);
  const history=await findOptionHistory(db,{...input,excluded:excludedFromResearch},brief.description,buyerAddress);
  const researchScope=digest(["seller-context-rank-v2",input.organizationId,input.enquiryId,brief.sourceMessageId,brief.sourceKey,brief.sourceBodyHash,
    brief.quantity,brief.unit,input.policy.version,input.policy.escalationJson,buyerAddress,[...excludedFromResearch].sort()]);
  // eslint-disable-next-line prefer-const
  let providerUsage:OptionProviderUsage|undefined;
  function result(eligible:number,providerOutcome:string):OptionSearchResult{
    const same=previous?.researchScope===researchScope ? previous : null;
    return {eligible,providerOutcome,shortlist:rankOptionLeads(history.values()),stock,researchScope,
      providerUsage:providerUsage??(input.retry?undefined:same?.providerUsage),recoveryProviderUsage:same?.recoveryProviderUsage};
  }
  const earlier=await db.sourcingDiscoveryLine.findFirst({where:{organizationId:input.organizationId,enquiryId:input.enquiryId,enquiryItemId:input.lineId},
    select:{resultJson:true,completedAt:true}});
  const previous=parseJson<{researchScope?:string;shortlist?:OptionLead[];providerOutcome?:string;retryDisposition?:string;
    providerUsage?:OptionProviderUsage;recoveryProviderUsage?:OptionProviderUsage}|null>(earlier?.resultJson,null);
  const prior=previous?.researchScope===researchScope&&Array.isArray(previous.shortlist)?previous.shortlist.filter(v=>v&&typeof v==="object"&&v.supplierId===null).slice(0,10):[];
  const oldDomains=prior.length?await findPublicOptionProspects(db,input.organizationId,brief.description,buyerAddress,input.excluded,input.now,[],prior):[];
  for(const lead of oldDomains)history.set(prospectKey(lead.researchDomain!),lead);
  const saved=await observations(db,{...input,excluded:excludedFromResearch});
  if(saved.length){
    for(const h of saved){const lead=history.get(h.supplierId)??{supplierId:h.supplierId,name:h.name,signals:[],hasCurrentFirstPartyProof:false};lead.hasCurrentFirstPartyProof=true;history.set(h.supplierId,lead);}
    return result(Math.min(max,new Set(saved.map(x=>x.supplierId)).size),"CURRENT_PROOF_REUSED");
  }
  if(oldDomains.length&&!input.retry)return result(0,"PUBLIC_RESEARCH_REUSED");
  const elapsed=earlier?.completedAt ? input.now.valueOf()-earlier.completedAt.valueOf() : NaN;
  if (!input.retry && previous?.researchScope===researchScope && elapsed>=0 && elapsed<86_400_000 &&
      (previous.retryDisposition==="SCHEDULED" || previous.retryDisposition==="RETRY_EXHAUSTED" ||
       (previous.providerUsage?.adapterInvocations && ["TRANSIENT_PROVIDER_FAILURE","PROVIDER_DENIED_OR_UNAVAILABLE","PROVIDER_FAILED","RATE_LIMITED"].includes(previous.providerOutcome??"")))) {
    // This is not reused evidence. Leave the durable earlier diagnostic and
    // recovery slot intact rather than repeatedly paying after a failure.
    return {...result(0,previous.providerOutcome??"PROVIDER_FAILED"),previousLookupHeld:true};
  }
  const cfg=parseJson<Record<string,unknown>>(input.policy.escalationJson,{});
  const limit=cfg.maxSearchQueries??1;
  if(cfg.allowFreshSearch===false||typeof limit!=="number"||!Number.isSafeInteger(limit)||limit<1)return result(0,"FRESH_SEARCH_DISABLED");
  const latestPolicy=await db.sourcingPolicy.findFirst({where:{organizationId:input.organizationId}});
  if(!latestPolicy||!optionsDiscoveryAllowed(latestPolicy)||latestPolicy.version!==input.policy.version||
    latestPolicy.escalationJson!==input.policy.escalationJson)return empty("POLICY_CHANGED");
  const {webSearchAdapter}=await import("../sourcing/adapters/web");
  if(!webSearchAdapter.available())return result(0,"PROVIDER_UNAVAILABLE");
  const reserveRecovery=cfg.maxOptionSearchRetries===1&&limit>=2;
  const allowance=input.retry?1:Math.min(6,limit-(reserveRecovery?1:0));
  providerUsage={adapterInvocations:0,providerRequests:0,reusedProviderResponses:0,providerRequestLimit:allowance};
  let lookup:Awaited<ReturnType<typeof webSearchAdapter.search>>;
  const search=async(phrase:string)=>{
    const usage=providerUsage!;
    const remaining=allowance-(usage.providerRequests??allowance);
    usage.adapterInvocations++;
    let measuredRequests:number|null=null, cachedResponses:number|null=null;
    try {
      const response=await webSearchAdapter.search([phrase],{request:{description:brief.description,quantity:brief.quantity,unit:brief.unit},
        fetchPages:true,providerStrategy:"FALLBACK",searchCacheTtlDays:1,providerRequestLimit:remaining,
        researchBudget:await discoverySearchBudget(input.organizationId,input.enquiryId,input.lineId)});
      const runs=response.providerRuns;
      if (!Array.isArray(runs) || runs.some(r=>!Number.isSafeInteger(r.requests)||(r.requests??-1)<0)) {
        usage.providerRequests=null;usage.reusedProviderResponses=null;
      } else {
        measuredRequests=runs.reduce((n,r)=>n+(r.requests??0),0);
        cachedResponses=runs.filter(r=>r.reused===true).length;
        if (usage.providerRequests!==null && usage.reusedProviderResponses!==null) {
          usage.providerRequests+=measuredRequests;
          usage.reusedProviderResponses+=cachedResponses;
        }
      }
      return response;
    } catch(error) {
      // An adapter that threw did not return an attempt ledger. Do not claim
      // there was no external attempt or start another phrase blindly.
      usage.providerRequests=null;usage.reusedProviderResponses=null;
      throw error;
    } finally {
      // A later source/policy change may reject research evidence; it cannot
      // erase provider activity that already happened. A telemetry write
      // failure must not change the lookup, retry or outreach decision.
      await recordOptionProviderUsage({
        organizationId:input.organizationId,enquiryId:input.enquiryId,enquiryItemId:input.lineId,
        sourceMessageId:brief.sourceMessageId,sourceKey:brief.sourceKey,sourceBodyHash:brief.sourceBodyHash,
        phase:input.retry?"RECOVERY":"INITIAL",providerRequests:measuredRequests,
        reusedProviderResponses:cachedResponses,requestLimit:remaining,
      }).catch(()=>{console.warn("[option-usage] Could not record supplier search counts.");});
    }
  };
  try {lookup=await search(brief.description+" supplier product catalogue");
    // Count the hidden provider fallback/retry attempts too, not just strings.
    if(!input.retry&&allowance>=2&&providerUsage.providerRequests!==null&&providerUsage.providerRequests<allowance&&
      lookup.status==="OK"&&lookup.candidates.length===0)lookup=await search(brief.description+" manufacturer distributor contact");
  }catch(error){return result(0,optionProviderFailureKind(error));}
  if(!["OK","PARTIAL"].includes(lookup.status)){
    const detail=optionProviderFailureKind(lookup.queries.map(q=>q.error??"").join("; "));
    return result(0,detail==="PROVIDER_DENIED_OR_UNAVAILABLE"?detail:lookup.status==="FAILED"?detail:lookup.status);
  }
  const candidates=lookup.candidates.slice(0,20).flatMap(c=>{
    const listing=c.evidence?.firstPartyListing,link=verifiedPageKey(c.sourceUrl);
    if(c.isDemo||!object(listing)||!link||link!==verifiedPageKey(listing.sourceUrl)||typeof listing.text!=="string"||
      !listing.text.trim()||listing.text.length>12000||typeof listing.observedAt!=="string"||typeof c.sourceUrl!=="string"||
      c.evidence?.listingType==="DIRECTORY_LISTING")return [];
    return contactBlock(c).map(({email,contact})=>({email,proof:{
      purpose,version:1 as const,sourceMessageId:brief.sourceMessageId,sourceKey:brief.sourceKey,sourceBodyHash:brief.sourceBodyHash,
      policyVersion:input.policy.version,observedProductPage:true as const,sourceUrl:c.sourceUrl!,observedProductAt:listing.observedAt as string,
      capabilityText:listing.text as string,contactProvenance:contact}}));
  }).slice(0,60);
  if(!candidates.length)return result(0,lookup.status);
  return db.$transaction(async tx=>{
    // Serialize the evidence ledger for this tenant+row. Recheck policy and
    // source after discovery; changes in pause, stock, exclusions, or source
    // invalidate this run before anything is written.
    await tx.$queryRaw`SELECT id FROM "SourcingPolicy" WHERE "organizationId"=${input.organizationId} FOR SHARE`;
    await tx.$queryRaw`SELECT id FROM "EnquiryItem" WHERE id=${input.lineId} AND "enquiryId"=${input.enquiryId}
      AND "organizationId"=${input.organizationId} FOR UPDATE`;
    const policy=await tx.sourcingPolicy.findFirst({where:{organizationId:input.organizationId}});
    if(!policy||policy.version!==input.policy.version||policy.escalationJson!==input.policy.escalationJson||!optionsDiscoveryAllowed(policy))return empty("POLICY_CHANGED");
    const excluded=new Set((await tx.excludedContact.findMany({where:{organizationId:input.organizationId},select:{identifier:true}}))
      .map(r=>r.identifier.trim().toLowerCase()));
    const now=sourcingNow();
    const current=await readSourceOptionForDiscovery(tx,{...input,policy,excluded,now});
    if(!current||digest(current.brief)!==digest(brief)||current.buyerAddress!==buyerAddress)return empty("SOURCE_OR_INVENTORY_CHANGED");
    const latest=await basis(tx,{...input,source:current,inventory:current.line,policy,now});
    if(!optionStockBasis(latest,brief.quantity,now)||latest.inventoryStatus!==stock.inventoryStatus||latest.matchedProductId!==stock.matchedProductId||latest.quantityToSource!==stock.quantityToSource)return empty("SOURCE_OR_INVENTORY_CHANGED");
    const currentResearchExclusions=await researchExclusions(tx,input.organizationId,excluded,buyerAddress);
    if(digest([...currentResearchExclusions].sort())!==digest([...excludedFromResearch].sort()))return empty("POLICY_CHANGED");
    const concurrent=await observations(tx,{...input,policy,excluded:currentResearchExclusions,now});
    if(concurrent.length)return result(Math.min(max,new Set(concurrent.map(x=>x.supplierId)).size),"CURRENT_PROOF_REUSED");
    const prospectLeads=await findPublicOptionProspects(tx,input.organizationId,brief.description,buyerAddress,currentResearchExclusions,now,candidates);
    for(const lead of prospectLeads)history.set(prospectKey(lead.researchDomain!),lead);
    const vendors=await currentVendors(tx,input.organizationId,[...new Set(candidates.map(c=>c.email))]);
    const seenEmails=new Set<string>(),seenSuppliers=new Set<string>();
    const ranked=candidates.flatMap(({email,proof})=>{
      const matches=vendors.filter(v=>supplierOutreachAddress(v.email,v.contacts)===email);
      if(matches.length!==1)return [];
      const v=matches[0];if(!accepted(proof,brief,v,email,buyerAddress,currentResearchExclusions,now))return [];
      const lead=history.get(v.id)??{supplierId:v.id,name:v.name,signals:[],hasCurrentFirstPartyProof:false};
      lead.hasCurrentFirstPartyProof=true;history.set(v.id,lead);return [{email,proof,lead}];
    }).sort((a,b)=>compareOptionLeads(a.lead,b.lead)||a.email.localeCompare(b.email)||a.proof.sourceUrl.localeCompare(b.proof.sourceUrl));
    for(const {email,proof} of ranked){
      if(seenSuppliers.size>=max)break;
      const matches=vendors.filter(v=>supplierOutreachAddress(v.email,v.contacts)===email);
      if(matches.length!==1||seenEmails.has(email)||seenSuppliers.has(matches[0].id))continue;
      const v=matches[0],o=accepted(proof,brief,v,email,buyerAddress,currentResearchExclusions,now);
      if(!o)continue;
      seenEmails.add(email);seenSuppliers.add(v.id);
      const id="optionsproof_"+digest([input.organizationId,input.enquiryId,input.lineId,v.id,email,proof.sourceBodyHash,
        proof.sourceKey,proof.policyVersion,o.productPage,o.contactPage,o.checkedAt.toISOString(),proof.capabilityText]);
      await tx.sourcingCandidateEvidence.createMany({data:[{id,...fields(input),supplierId:v.id,supplierName:v.name,score:0,
        reason:"First-party capability and contact observed for options only; no exact product, stock, offer or dispatch proof.",
        evidenceJson:stringifyJson(proof),createdAt:o.checkedAt}],skipDuplicates:true});
    }
    return result(seenSuppliers.size,lookup.status);
  });
}
