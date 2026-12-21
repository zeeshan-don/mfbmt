import type { Prisma } from "@prisma/client";
import { db } from "../db";
import { parseJson, stringifyJson } from "../json";
import { supplierSenderAttestationForMailboxReader } from "../email/supplierSenderAttestation";
import { lockCommercialEnquiry } from "../commercial/enquiryLock";
import { sourcingNow } from "./clock";
import { hashPacket, type OptionMetadata } from "./sourceOptionsGroup";
import type { OptionPacket } from "./sourceOptionsHandoff";
import { assessOptionsRebind } from "./optionExactRebind";
import { auditOptionSkuAuthority } from "./optionSkuAuthority";

type Claim = {purpose?:string;commerciallyUsable?:boolean;outboundId?:string;enquiryId?:string;
  sourceFormat?:string;providerNativeReplyId?:string|null;providerReceivedAt?:string|null;receivedBodyDigest?:string};
type EvidenceRow = Parameters<typeof assessOptionsRebind>[0]["rows"][number];
type StoredProposal = {purpose?:string;commerciallyUsable?:boolean;rows?:EvidenceRow[]};
const KINDS=["SUPPLIER_OPTIONS_REHEARSAL","SUPPLIER_OPTIONS_NEGOTIATION_REHEARSAL"];
const digest=(v:unknown):v is string=>typeof v==="string"&&/^[a-f0-9]{64}$/.test(v);

/**
 * Records the current worker's evidence-at-receipt, not a supplier offer.
 * Native receipt timestamp and exact sender/address match prove correspondence,
 * not sender authentication. This adapter has neither positive authentication
 * nor an independently verified exact buyer/SupplierProduct relation.
 * A future consumer must reload/recheck authoritative records, not promote this
 * diagnostic marker, even after the domain prerequisites become available.
 */
export async function persistOptionRebindEvidence(i:{
  organizationId:string;enquiryId:string;replyId:string;rawBodyDigest:string;
  currentPackets:(tx:Prisma.TransactionClient)=>Promise<OptionPacket[]>;
}) {
  if(!digest(i.rawBodyDigest))return;
  await db.$transaction(async tx=>{
    await lockCommercialEnquiry(tx,i.enquiryId);
    const reply=await tx.supplierEmailReply.findFirst({where:{id:i.replyId,organizationId:i.organizationId,
      mailboxRole:"PROCUREMENT",matchingStatus:"MATCHED",reviewStatus:"DISMISSED",extractionStatus:"EXTRACTED"}});
    const claim=parseJson<Claim|null>(reply?.correlationJson,null), data=parseJson<StoredProposal|null>(reply?.extractedJson,null);
    if(!reply?.supplierId||!reply.mailboxAddress||claim?.purpose!=="OPTION_PROPOSAL_ONLY"||
       claim.sourceFormat!=="options-envelope-v1"||claim.commerciallyUsable!==false||claim.enquiryId!==i.enquiryId||
       !claim.outboundId||claim.receivedBodyDigest!==i.rawBodyDigest||
       data?.purpose!=="OPTION_PROPOSAL_ONLY"||data.commerciallyUsable!==false||!Array.isArray(data.rows)||
       !data.rows.length||data.rows.length>500)return;
    const current=sourcingNow();
    const [parents,mailbox,enquiry]=await Promise.all([
      tx.outboundMessage.findMany({where:{organizationId:i.organizationId,
        kind:{in:KINDS},relatedId:i.enquiryId,relatedType:"Enquiry",recipient:reply.fromAddress,status:"SENT"},
        select:{id:true,providerMessageId:true,sentAt:true,metadataJson:true},take:101}),
      tx.mailboxConnection.findFirst({where:{organizationId:i.organizationId,role:"PROCUREMENT",address:reply.mailboxAddress,
        provider:reply.provider,status:"CONNECTED"},select:{id:true}}),
      tx.enquiry.findFirst({where:{organizationId:i.organizationId,id:i.enquiryId,archivedAt:null,isDemo:false},
        select:{customerEmail:true,currency:true,deliveryLocation:true}}),
    ]);
    const parent=parents.find(p=>p.id===claim.outboundId), meta=parseJson<OptionMetadata|null>(parent?.metadataJson,null);
    if(!parent?.providerMessageId||!parent.sentAt||!mailbox||!enquiry?.customerEmail||
       !meta||meta.mode!=="OPTIONS_ONLY"||meta.supplierId!==reply.supplierId||meta.from!==reply.mailboxAddress||
       !Array.isArray(meta.members)||!meta.members.length||!digest(meta.hash)||meta.members.length>50||
       meta.members.some(m=>!m||typeof m.lineId!=="string"||typeof m.sourceLineKey!=="string"||!Number.isSafeInteger(m.lineNo))||parents.length>100||
       parent.providerMessageId!==reply.inReplyTo?.trim().replace(/^<|>$/g,""))return;
    const sentAt=parent.sentAt;
    const packets=await i.currentPackets(tx);
    const recent=await tx.supplierEmailReply.findMany({where:{organizationId:i.organizationId,supplierId:reply.supplierId,
      fromAddress:reply.fromAddress,mailboxRole:"PROCUREMENT",mailboxAddress:reply.mailboxAddress,provider:reply.provider,
      inReplyTo:{in:parents.flatMap(x=>x.providerMessageId?[x.providerMessageId,"<"+x.providerMessageId+">"]:[])},
      receivedAt:{gte:reply.receivedAt}},select:{id:true,correlationJson:true,receivedAt:true,extractedJson:true,externalMessageId:true},
      orderBy:[{receivedAt:"desc"},{id:"desc"}],take:101});
    const nativeId=typeof claim.providerNativeReplyId==="string"&&/^[a-z0-9_+=./-]{1,512}$/i.test(claim.providerNativeReplyId)?claim.providerNativeReplyId:null;
    const native=!!nativeId&&claim.providerReceivedAt===reply.receivedAt.toISOString(), boundNoPositiveTrust="INDEPENDENT_BUYER_AND_SUPPLIER_SKU_PROOF_NEEDED";
    const senderAttestation=supplierSenderAttestationForMailboxReader(reply.provider);
    const rows=data.rows;
    const scopeChecks=(await Promise.all(meta.members.map(async m=>{
      const options=rows.filter(r=>r?.lineId===m.lineId||r?.sourceLineKey===m.sourceLineKey||r?.lineNo===m.lineNo);
      if(!options.length)return null;
      const base={lineId:m.lineId,sourceLineKey:m.sourceLineKey,commerciallyUsable:false,
        authoredRows:options.length,rowDigests:options.map(r=>hashPacket([r.rawHeader,r.rawCells])),
        requiredTrust:[boundNoPositiveTrust,"PROVIDER_ATTESTED_SUPPLIER_MAILBOX_REQUIRED"]};
      const no=(reason:string)=>({...base,reason});
      if(!native||!Number.isFinite(current.getTime())||reply.receivedAt<sentAt||reply.receivedAt>current)
        return no("CURRENT_PROCUREMENT_RECEIPT_UNVERIFIED");
      if(options.length!==1||options[0].lineId!==m.lineId||options[0].sourceLineKey!==m.sourceLineKey||options[0].lineNo!==m.lineNo)
        return no("NO_UNIQUE_AUTHORED_PRICING_ROW");
      const packet=packets.find(p=>p.operationKey===m.operationKey&&p.tenant===i.organizationId&&p.enquiryId===i.enquiryId&&
        p.lineId===m.lineId&&p.supplierId===meta.supplierId&&p.lineNo===m.lineNo&&p.sourceLineKey===m.sourceLineKey&&
        p.description===m.description&&p.requestedQuantity===m.requestedQuantity&&p.requestUnit===m.requestUnit&&
        p.inventoryBasis===m.inventoryBasis&&p.from===reply.mailboxAddress&&p.to===reply.fromAddress);
      if(!packet||!digest(packet.sourceBodyHash))return no("CURRENT_DEMAND_UNVERIFIED");
      if(recent.length>100||recent.some(other=>{
        if(other.id===reply.id)return false;
        const c=parseJson<Claim|null>(other.correlationJson,null), d=parseJson<StoredProposal|null>(other.extractedJson,null);
        return c?.purpose==="OPTION_PROPOSAL_ONLY"&&c.enquiryId===i.enquiryId&&
          !!c.outboundId&&parents.some(p=>p.id===c.outboundId)&&Array.isArray(d?.rows)&&
          d.rows.some(r=>r?.sourceLineKey===m.sourceLineKey||r?.lineId===m.lineId);
      }))return no("NEWER_OR_AMBIGUOUS_CURRENT_SUPPLIER_REPLY");
      // Read-only authority check, strictly diagnostic. This cannot upgrade
      // seller/stock policy or change the nonbinding receipt itself.
      const audit=await auditOptionSkuAuthority(tx,{organizationId:i.organizationId,enquiryId:i.enquiryId,
        lineId:m.lineId,supplierId:reply.supplierId!,buyerAddress:enquiry.customerEmail!,sourceLineKey:packet.sourceLineKey,
        sourceBodyHash:packet.sourceBodyHash,sourceDescription:m.description,requestUnit:m.requestUnit,now:current}).catch(()=>null);
      const currentEvidence={...base,sourceBodyHash:packet.sourceBodyHash,skuAuthority:audit,
        skuAuthorityState:audit?"CHECKED":"RECHECK_NEEDED"};
      if(m.inventoryBasis==="MARKET_RESEARCH_NO_STOCK_CLAIM")return {...currentEvidence,reason:"UNVERIFIED_NET_QUANTITY"};
      const check=assessOptionsRebind({now:current,tenant:i.organizationId,enquiryId:i.enquiryId,member:m,rows,skuProof:null,
        pricingCurrency:enquiry.currency??"",confirmedDeliveryLocation:enquiry.deliveryLocation,verifiedNetQuantity:packet.requestedQuantity,
        source:{organizationId:i.organizationId,enquiryId:i.enquiryId,lineId:m.lineId,sourceLineKey:m.sourceLineKey,
          sourceBodyHash:packet.sourceBodyHash,current:true,buyerAddress:enquiry.customerEmail!,sourceDescription:m.description},
        envelope:{organizationId:i.organizationId,enquiryId:i.enquiryId,supplierId:reply.supplierId!,
          mailboxRole:"PROCUREMENT",mailboxAddress:reply.mailboxAddress!,supplierAddress:reply.fromAddress,provider:reply.provider,
          providerMessageId:parent.providerMessageId!,externalReplyId:nativeId!,inReplyTo:reply.inReplyTo!,
          replyFrom:reply.fromAddress,receiptAt:reply.receivedAt,providerReceivedAt:reply.receivedAt,sentAt,
          latestReplyAt:reply.receivedAt,latestReplyId:nativeId!,senderVerification:senderAttestation.status}});
      return {...currentEvidence,reason:check.kind==="OPTIONS_ONLY"?check.reason:"CURRENT_PROCUREMENT_RECEIPT_UNVERIFIED"};
    }))).filter(r=>r!==null);
    if(!scopeChecks.length)return;
    const evidence={version:1,purpose:"OPTION_REBIND_DIAGNOSTIC_ONLY",provider:reply.provider,
      providerInboundId:nativeId,internetMessageId:reply.internetMessageId,providerOutboundId:parent.providerMessageId,rawBodyDigest:i.rawBodyDigest,
      receivedAt:reply.receivedAt.toISOString(),nativeMailboxReceipt:native,supplierAuthentication:senderAttestation.status,
      supplierAuthenticationBlocker:senderAttestation.blocker,
      independentlyVerifiedSku:false,commerciallyUsable:false,lines:scopeChecks};
    const extractedJson=stringifyJson({...data,exactRebind:evidence});
    if(extractedJson===reply.extractedJson)return;
    await tx.supplierEmailReply.updateMany({where:{id:reply.id,organizationId:i.organizationId,extractedJson:reply.extractedJson,
      correlationJson:reply.correlationJson,matchingStatus:"MATCHED"},data:{extractedJson}});
  },{timeout:15000});
}
