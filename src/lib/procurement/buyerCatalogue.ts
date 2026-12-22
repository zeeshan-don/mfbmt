import type {Prisma} from "@prisma/client";
import {db} from "../db";
import {requireTenantId} from "../tenant";
import {parseJson} from "../json";
import {bodySha,verifyCompanyEvidence} from "./firmEvidenceWire";
type Tx=Prisma.TransactionClient;
const key=(address:string)=>"procurement.partner.buyer.v1:"+bodySha(address);
type Receipt={proof:string;receivedAt:string;issued:number;importer:string};
export async function currentBuyerCatalogue(tx:Pick<Tx,"appSetting">,org:string,address:string,before:Date){
 const m=address.trim().toLowerCase();
 if(!m||m!==address||await requireTenantId()!==org)return null;
 const row=await tx.appSetting.findFirst({where:{organizationId:org,key:key(m)}});
 const r=parseJson<Receipt|null>(row?.value??null,null);if(!r||new Date(r.receivedAt)>before)return null;
 const claim=verifyCompanyEvidence(r.proof,"BUYER_CATALOGUE",org,m,new Date(r.receivedAt));
 return claim?{claim,digest:bodySha(r.proof)}:null;
}
// Owner/ERP setup, not an agent write tool. Imported bytes must come from an
// independently registered buyer authority; an Argus user cannot invent an alias.
export async function importCompanyBuyerCatalogue(org:string,ownerId:string,email:string,proof:string){
 if(await requireTenantId()!==org)return false;
 const m=email.trim().toLowerCase(),at=new Date(),claim=verifyCompanyEvidence(proof,"BUYER_CATALOGUE",org,m,at);
 if(!claim||!m||claim.lines.some(l=>l.suppliers.length!==new Set(l.suppliers.map(s=>s.supplierId)).size)||
 new Set(claim.lines.map(l=>l.wording+"|"+l.unit)).size!==claim.lines.length)return false;
 return db.$transaction(async tx=>{
  if(!await tx.user.findFirst({where:{id:ownerId,organizationId:org,role:"OWNER",isActive:true},select:{id:true}})||
   await tx.contact.count({where:{organizationId:org,kind:"CUSTOMER",email:m}})!==1)return false;
  const k=key(m),prev=await tx.appSetting.findFirst({where:{organizationId:org,key:k}});
  const old=parseJson<Receipt|null>(prev?.value??null,null);
  if(old&&old.proof===proof)return true;
  if(prev&&(!old||old.issued>=claim.iat))return false;
  const value=JSON.stringify({proof,receivedAt:at.toISOString(),issued:claim.iat,importer:ownerId} satisfies Receipt);
  if(prev){const changed=await tx.appSetting.updateMany({where:{organizationId:org,key:k,value:prev.value},data:{value}});if(changed.count!==1)return false;}
  else await tx.appSetting.create({data:{organizationId:org,key:k,value}});
  await tx.auditLog.create({data:{organizationId:org,actorId:ownerId,action:"procurement.partner.catalogue.import",entityType:"CompanyCatalogue",entityId:bodySha(proof),metaJson:JSON.stringify({lineCount:claim.lines.length})}});return true;
 });
}
