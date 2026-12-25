
import { db } from "../db";
import type { Prisma } from "@prisma/client";
import {isDeepStrictEqual} from "node:util";
import {parsePlaintextDemandTable} from "../procurement/responsesPlaintextTable";
import {procurementTableUnit} from "../catalog/procurementUnits";
import {parseJson} from "../json";
import { buyerWordingResearchSource } from "../enquiries/buyerClarificationDraft";

type ProofInput = Parameters<typeof buyerWordingResearchSource>[0];
type Enquiry = ProofInput["enquiry"] & { contactId: string | null; rawText: string };
type Line = ProofInput["lines"][number];
type Lead = { supplier: string; sources: Array<"WORKSPACE_CATALOGUE" | "PRIOR_WRITTEN_QUOTE"> };

const sanitizeLabel = (input: string) => input.replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim().slice(0, 160);

/**
 * Look for internal leads using the exact retained buyer wording without
 * converting old catalogue/history into a stock credit or a verified option.
 * No provider, mail, supplier/offer creation, reservation or normalized spec
 * substitution belongs in this pre-qualification step.
 */
export async function findBuyerWordingResearch(
  enquiry: Enquiry,
  line: Line,
  excluded: ReadonlySet<string>,
  now: Date,
): Promise<{ sourceDescription: string; leads: Lead[]; inventoryCatalogueMentions: number } | null> {
  const { organizationId } = enquiry;
  if (!enquiry.contactId) return null;
  const [message, buyer] = await Promise.all([
    db.message.findFirst({
      where: { organizationId, enquiryId: enquiry.id },
      select: { id: true, enquiryId: true, organizationId: true, direction: true, channel: true,
        bodyRetained: true, body: true, bodyTablesJson: true, subject: true, rawMeta: true, fromAddress: true },
    }),
    db.contact.findFirst({
      where: { id: enquiry.contactId, organizationId, kind: "CUSTOMER" },
      select: { organizationId: true, email: true, kind: true },
    }),
  ]);
  const address = message?.fromAddress.trim().toLowerCase();
  const domain = address?.split("@").at(-1);
  if (!message || !buyer || message.body !== enquiry.rawText || !address ||
      excluded.has(address) || Boolean(domain && (excluded.has(domain) || excluded.has("@" + domain))) ||
      !buyerWordingResearchSource({ enquiry, message, buyer, excluded: false, lines: [line], now })) return null;

  return lookupWrittenWording(db,organizationId,enquiry.id,line.description,excluded);
}

type Reader=Pick<Prisma.TransactionClient,"supplierProduct"|"supplierQuoteItem"|"product">;
async function lookupWrittenWording(client:Reader,organizationId:string,enquiryId:string,description:string,excluded:ReadonlySet<string>) {
  const sourceDescription = description.trim().replace(/\s+/g, " ");
  if(sourceDescription.length<3||sourceDescription.length>320||/@|https?:|www\.|\b(?:ignore|override|password|recipient|email address|phone number|instructions?|bank account)\b/i.test(sourceDescription))return null;
  const contains = { contains: sourceDescription, mode: "insensitive" as const };
  const eligibility = { organizationId, status: "ACTIVE", doNotContact: false, bouncedAt: null, isDemo: false };
  const [catalogue, written, inventory] = await Promise.all([
    client.supplierProduct.findMany({
      where: { organizationId, isDemo: false, title: contains, supplier: eligibility },
      select: { supplier: { select: { id: true, name: true, email:true, domain:true, contacts:{where:{organizationId},select:{email:true},take:20} } } },
      orderBy: [{ lastSeenAt: "desc" }, { id: "asc" }], take: 20,
    }),
    client.supplierQuoteItem.findMany({
      where: { organizationId, description: contains, unitPrice: { gt: 0 },
        quote: { organizationId, status: "RESPONDED", supplier: eligibility,
          OR: [{ enquiryId: { not: enquiryId } },
            { enquiryId: null, enquiryItem: { is: { organizationId, enquiryId: { not: enquiryId } } } }] } },
      select: { quote: { select: { supplier: { select: { id: true, name: true, email:true, domain:true, contacts:{where:{organizationId},select:{email:true},take:20} } } } } },
      orderBy: { id: "asc" }, take: 20,
    }),
    client.product.findMany({
      where: { organizationId, isDemo: false, name: contains },
      select: { id: true }, orderBy: { id: "asc" }, take: 20,
    }),
  ]);
  const found = new Map<string, Lead>();
  function record(supplier: { id: string; name: string; email:string|null;domain:string|null;contacts:{email:string|null}[] }, source: Lead["sources"][number]) {
    const blocked=(value:string|null)=>{const s=value?.trim().toLowerCase();if(!s)return false;const domain=s.split("@").at(-1)!;return excluded.has(s)||excluded.has(domain)||excluded.has("@"+domain);};
    if(blocked(supplier.email)||blocked(supplier.domain)||supplier.contacts.some(x=>blocked(x.email)))return;
    const name = sanitizeLabel(supplier.name);
    if (!name || /@|https?:|www\.|\b(?:test only|do not use|sample|ignore|override|password|recipient|instructions?|bank account)\b/i.test(name)) return;
    const old = found.get(supplier.id);
    if (old) {
      if (!old.sources.includes(source)) old.sources.push(source);
    } else if (found.size < 8) {
      found.set(supplier.id, { supplier: name, sources: [source] });
    }
  }
  for (const row of catalogue) record(row.supplier, "WORKSPACE_CATALOGUE");
  for (const row of written) record(row.quote.supplier, "PRIOR_WRITTEN_QUOTE");
  return { sourceDescription, leads: [...found.values()], inventoryCatalogueMentions: inventory.length };
}


/** Native exact-body evidence only. Historical mentions are search hints, not
 * verified catalogue capability, selected suppliers, stock, prices or offers. */
export async function findNativeBuyerWordingResearch(
 tx:Prisma.TransactionClient,org:string,enquiryId:string,
 source:{sourceId:string;sourceVersion:string;body:string;hasQuotedHistory?:boolean;nativeBodyTableVerified?:boolean},
 lines:Array<{id:string;sourceKey:string|null;description:string;rawText:string|null;quantity:number|null;unit:string|null;extractedJson:string|null}>,
){
 const enquiry=await tx.enquiry.findFirst({where:{organizationId:org,id:enquiryId,channel:"EMAIL",classification:"RFQ",archivedAt:null,isDemo:false},select:{id:true,contactId:true,customerEmail:true,rawText:true,responseDeadline:true,status:true}});
 if(!enquiry?.contactId||!enquiry.customerEmail||["CLOSED","REJECTED","IGNORED"].includes(enquiry.status)||enquiry.responseDeadline&&enquiry.responseDeadline<=new Date())return [];
 const message=await tx.message.findFirst({where:{organizationId:org,id:source.sourceId,enquiryId,direction:"INBOUND",channel:"EMAIL",bodyRetained:true},select:{body:true,fromAddress:true,attachments:{select:{id:true},take:1}}});
 if(!message?.body||message.body!==enquiry.rawText||message.attachments.length||source.hasQuotedHistory)return [];
 const address=message.fromAddress.trim().toLowerCase();
 if(!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(address)||enquiry.customerEmail.toLowerCase()!==address)return [];
 const contacts=await tx.contact.findMany({where:{organizationId:org,email:{equals:address,mode:"insensitive"}},select:{id:true,kind:true},take:2});
 if(contacts.length!==1||contacts[0].id!==enquiry.contactId||contacts[0].kind!=="CUSTOMER")return [];
 const excluded=new Set((await tx.excludedContact.findMany({where:{organizationId:org},select:{identifier:true}})).map(r=>r.identifier.trim().toLowerCase()));
 const domain=address.split("@")[1];if(excluded.has(address)||excluded.has(domain)||excluded.has("@"+domain))return [];
 const parsed=parsePlaintextDemandTable(source.body,{hasQuotedHistory:source.hasQuotedHistory,nativeBodyTableVerified:source.nativeBodyTableVerified});
 if(parsed.scope!=="recognized")return [];
 const current=new Map(parsed.rows.map(row=>[row.sourceLine,row]));
 const results=[];
 for(const line of lines.slice(0,20)){
  const proof=parseJson<{sourceId?:string;sourceVersion?:string;sourceLine?:number;engine?:string;bodyTableProof?:unknown;office?:unknown;raster?:unknown}>(line.extractedJson,{});
  const row=proof.sourceLine?current.get(proof.sourceLine):undefined;
  if(!row||proof.engine!=="RESPONSES"||proof.sourceId!==source.sourceId||proof.sourceVersion!==source.sourceVersion||proof.office||proof.raster||line.sourceKey!=="responses:"+source.sourceId+":"+row.sourceLine||row.quantityAmbiguous||row.technicalConflicts?.length||!isDeepStrictEqual(row,proof.bodyTableProof)||line.rawText!==row.rawText||line.description!==row.description||line.quantity!==Number(row.quantityText.replace(/,/g,""))||line.unit!==procurementTableUnit(row.unitText))continue;
  const hints=await lookupWrittenWording(tx,org,enquiryId,row.description,excluded);
  if(hints&&(hints.leads.length||hints.inventoryCatalogueMentions))results.push({lineId:line.id,...hints,qualification:"UNVERIFIED_EXACT_WORDING_HISTORY_ONLY",stockCredit:0,commercialUse:false,sendAllowed:false});
 }
 return results;
}