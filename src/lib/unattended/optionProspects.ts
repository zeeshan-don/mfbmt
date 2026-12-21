import type { Prisma } from "@prisma/client";
import { supplierSourcePurpose } from "../sourcing/sourcePurpose";
import { exactOfficialObservation,isCurrentWebEvidenceTime } from "./officialEvidenceFreshness";
import { optionCapabilityMatches } from "./optionSourcingBasis";
import { normalizeOutreachEmail } from "./outreachShortlist";
import { publicLeadUrl } from "../workflow/sourcing-discovery-display";
import type { OptionLead } from "./optionHistory";
type Contact=Parameters<typeof exactOfficialObservation>[0]["contact"];
type Candidate={email:string;proof:{sourceUrl:string;observedProductAt:string;capabilityText:string;contactProvenance:Contact}};
const hostOf=(s:string)=>{try{return new URL(s).hostname.toLowerCase().replace(/^www\./,"");}catch{return "";}};
export const prospectKey=(domain:string)=>"research-domain:"+domain;
function restricted(domain:string,excluded:ReadonlySet<string>){
 return [...excluded].some(v=>{const host=v.trim().toLowerCase().replace(/^@/,"");return host&&!host.includes("@")&&(domain===host||domain.endsWith("."+host));});
}
function asProspect(candidate:Candidate,description:string,buyer:string,excluded:ReadonlySet<string>,now:Date){
 const p=candidate.proof,url=publicLeadUrl(p.sourceUrl),contact=publicLeadUrl(p.contactProvenance?.officialContactUrl as string??null);
 if(!url||!contact||!url.startsWith("https://")||!contact.startsWith("https://")||!/^\/(?:.*\/)?(?:products?|catalog(?:ue)?s?|stock)(?:\/|$)/i.test(new URL(url).pathname)||
   !/\b(?:we (?:supply|manufacture|distribute|sell)|our (?:products|catalogue|catalog|range)|manufacturer|distributor|add to (?:cart|basket)|request (?:a )?quote)\b/i.test(p.capabilityText)||
   !optionCapabilityMatches(description,p.capabilityText)||supplierSourcePurpose(p.sourceUrl,p.capabilityText)!=="OTHER")return null;
 const known=exactOfficialObservation({...p,contact:p.contactProvenance,email:candidate.email},now);
 const domain=hostOf(url),buyerDomain=normalizeOutreachEmail(buyer)?.split("@")[1];
 if(!known||!domain||restricted(domain,excluded)||candidate.email===buyer||excluded.has(candidate.email)||!buyerDomain||
    domain===buyerDomain||domain.endsWith("."+buyerDomain)||buyerDomain.endsWith("."+domain))return null;
 return {supplierId:null,name:domain,signals:[],hasCurrentFirstPartyProof:true,researchDomain:domain,officialPage:url,observedAt:known.checkedAt.toISOString()} as OptionLead;
}
/** Keep first-party discovery useful when the tenant has never worked with a
 * business. These domain labels are never recipients, supplier identities or
 * usable product offers; explicit suppressions also apply to pure research. */
export async function findPublicOptionProspects(c:Pick<Prisma.TransactionClient,"supplier"|"mailboxConnection">,org:string,description:string,buyer:string,
 excluded:ReadonlySet<string>,now:Date,candidates:Candidate[],prior:OptionLead[]=[]){
 const fresh=candidates.flatMap(v=>{const p=asProspect(v,description,buyer,excluded,now);return p?[p]:[];});
 const buyerHost=normalizeOutreachEmail(buyer)?.split("@")[1];
 const entries=[...fresh,...prior.flatMap(p=>p.supplierId===null&&p.hasCurrentFirstPartyProof===true&&typeof p.researchDomain==="string"&&p.researchDomain&&typeof p.officialPage==="string"&&typeof p.observedAt==="string"&&
   p.name===p.researchDomain&&publicLeadUrl(p.officialPage)===p.officialPage&&p.officialPage.startsWith("https://")&&hostOf(p.officialPage)===p.researchDomain&&
   buyerHost&&p.researchDomain!==buyerHost&&!p.researchDomain.endsWith("."+buyerHost)&&!buyerHost.endsWith("."+p.researchDomain)&&
   isCurrentWebEvidenceTime(new Date(p.observedAt),now)&&!restricted(p.researchDomain,excluded)?[{supplierId:null,name:p.researchDomain,signals:[],hasCurrentFirstPartyProof:true,
    researchDomain:p.researchDomain,officialPage:p.officialPage,observedAt:p.observedAt}]:[])];
 const hosts=[...new Set(entries.map(x=>x.researchDomain!))].slice(0,30);
 if(!hosts.length)return [];
 const parents=[...new Set(hosts.flatMap(h=>{const parts=h.split(".");return parts.slice(0,-1).map((_p,k)=>parts.slice(k).join("."));}))].slice(0,150);
 const domains=parents.flatMap(h=>[h,"www."+h]);
 const [existing,connections]=await Promise.all([
  c.supplier.findMany({where:{organizationId:org,OR:[{domain:{in:domains,mode:"insensitive"}},...parents.flatMap(d=>[
    {email:{endsWith:"@"+d,mode:"insensitive" as const}},{website:{contains:"://"+d,mode:"insensitive" as const}},
    {website:{contains:"://www."+d,mode:"insensitive" as const}},{contacts:{some:{organizationId:org,email:{endsWith:"@"+d,mode:"insensitive" as const}}}}])]},
   select:{email:true,domain:true,website:true,contacts:{where:{organizationId:org},select:{email:true}}},take:101}),
  c.mailboxConnection.findMany({where:{organizationId:org},select:{address:true}}),
 ]);
 // Returning fewer leads is preferable to presenting a blocked contact as new.
 if(existing.length>100)return [];
 const taken=new Set([...existing.flatMap(v=>[v.domain?.replace(/^www\./i,""),v.website?hostOf(v.website):null,
  ...[v.email,...v.contacts.map(a=>a.email)].map(a=>normalizeOutreachEmail(a)?.split("@")[1])]),
  ...connections.map(a=>normalizeOutreachEmail(a.address)?.split("@")[1])].filter((v):v is string=>Boolean(v)).map(v=>v.toLowerCase()));
 const found=new Map<string,OptionLead>();
 for(const v of entries){const d=v.researchDomain!;if(!hosts.includes(d)||restricted(d,taken)||found.has(d))continue;found.set(d,v);}
 return [...found.values()].slice(0,10);
}
