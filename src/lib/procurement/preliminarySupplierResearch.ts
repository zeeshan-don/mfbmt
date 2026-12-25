import type {Prisma} from "@prisma/client";
import {inferCategoryFromDescription} from "../catalog/categories";
import {valveTypeFromLine} from "../catalog/valveIntake";
type Row={id:string;description:string;quantity:number|null;unit:string|null};
type Choice={id:string;supplierId:string;title:string};
/** Only explicit exclusion/negation of a whole row identity. A material or
 * acceptance qualifier inside an affirmative request (not zinc plated, no
 * substitutes) is retained exactly and is not a negated product identity. */
export const negativeDemandIdentity=(s:string)=>/^\s*(?:(?:not\s+(?:an?|the)\s+)|(?:exclude|excluding|omit|cancel)\s+(?:this\s+|the\s+)?|(?:no longer requested|not required)\b)/i.test(s);
const tokenSet=(s:string)=>new Set(s.toLowerCase().match(/[a-z0-9]+/g)??[]);
const hasTerm=(tokens:Set<string>,t:string)=>t.split(" ").every(w=>tokens.has(w));
const valveTypes=(text:string)=>{
 const named=[...text.matchAll(/\b(gate|globe|ball|check|butterfly|needle|plug|diaphragm|safety|relief)\s+valves?\b/gi)].map(m=>m[1].toLowerCase());
 const anchored=valveTypeFromLine(text);return new Set([...named,...(anchored?[anchored]:[])]);
};
/** An UNKNOWN observation must never be treated as available or zero stock. This read-only pass returns
 * catalogue leads + questions, not a shortlist/plan, verified recipient, price or commitment. */
export async function preliminarySupplierResearch(tx:Pick<Prisma.TransactionClient,"supplierProduct">,org:string,lines:Row[],cachedPublicCatalogueLeads:ReadonlyMap<string,readonly string[]>=new Map()){
 const rowInfo=lines.map(r=>({r,family:negativeDemandIdentity(r.description)?null:inferCategoryFromDescription(r.description),valveType:negativeDemandIdentity(r.description)?null:valveTypeFromLine(r.description)}));
 const families=[...new Map(rowInfo.filter(x=>x.family&&x.family.name!=="Other Industrial Supplies"&&x.family.name!=="Industrial Services").map(x=>[x.family!.name,x.family!])).values()];
 const groups=new Map<string,{supplierId:string;lines:Array<{lineId:string;catalogueEvidence:string;request:string;matchBasis:"EXPLICIT_VALVE_TYPE"|"CATEGORY_TOKEN_ONLY"}>}>();
 const counts=new Map<string,number>();
 const query=async(terms:string[]):Promise<Choice[]>=>terms.length?tx.supplierProduct.findMany({where:{organizationId:org,isDemo:false,supplier:{organizationId:org,status:"ACTIVE",doNotContact:false,bouncedAt:null,isDemo:false},OR:terms.map(t=>({title:{contains:t,mode:"insensitive"}}))},select:{id:true,supplierId:true,title:true},orderBy:[{lastSeenAt:"desc"},{id:"asc"}],take:60}):[];
 const add=(row:Row,choices:Choice[],qualifies:(c:Choice)=>boolean,matchBasis:"EXPLICIT_VALVE_TYPE"|"CATEGORY_TOKEN_ONLY")=>{
  const used=new Set<string>();for(const c of choices){if(used.size>=3)break;if(used.has(c.supplierId)||!qualifies(c))continue;
  used.add(c.supplierId);const group=groups.get(c.supplierId)??{supplierId:c.supplierId,lines:[]};
  group.lines.push({lineId:row.id,catalogueEvidence:c.id,matchBasis,request:row.unit?"Confirm capability for the stated specification, availability, quotation basis, price, lead time and any deviations. No order is placed.":"Confirm capability for the stated specification and state the unit/pack basis, availability, price, lead time and any deviations. The buyer did not state an order unit. No order is placed."});groups.set(c.supplierId,group);}
  counts.set(row.id,used.size);
 };
 for(const family of families){
  const scoped=rowInfo.filter(x=>x.family?.name===family.name);
  // Existing source-bound valve normalizer understands GATE FLG, BALL FLG and
  // LIFT/DUAL CHK only in the presence of technical design/connection evidence.
  // A general "valve" catalogue entry cannot prove a gate/check/ball capability.
  if(family.name==="Valves"){
   const types=[...new Set(scoped.map(x=>x.valveType).filter((x):x is string=>!!x))];
   for(const type of types){
    const choices=await query([type+" valve",type+" flg",type+" flanged",type+" waf",type+" sw",type+" bw",...(type==="check"?["lift chk","dual chk","chk flg","chk waf"]:[])]);
    for(const {r} of scoped.filter(x=>x.valveType===type))add(r,choices,c=>inferCategoryFromDescription(c.title)?.name===family.name&&valveTypes(c.title).has(type),"EXPLICIT_VALVE_TYPE");
   }
   continue;
  }
  const tokens=new Set(scoped.flatMap(x=>[...tokenSet(x.r.description)]));
  const terms=family.synonyms.filter(t=>t.length>=3&&hasTerm(tokens,t)).sort((a,b)=>b.length-a.length).slice(0,6);
  const choices=await query(terms);
  for(const {r} of scoped){const words=tokenSet(r.description);add(r,choices,c=>inferCategoryFromDescription(c.title)?.name===family.name&&terms.some(t=>hasTerm(words,t)&&hasTerm(tokenSet(c.title),t)),"CATEGORY_TOKEN_ONLY");}
 }
 const coverage=rowInfo.map(({r,family,valveType})=>{const count=counts.get(r.id)??0;const supported=!!family&&!["Other Industrial Supplies","Industrial Services"].includes(family.name)&&!(family.name==="Valves"&&!valveType);
  return {lineId:r.id,family:family?.name??null,...(family?.name==="Valves"?{valveType}:{}),localCatalogueLeads:count,status:!supported?"PRODUCT_FAMILY_NOT_ESTABLISHED":count?"LOCAL_CATALOGUE_CAPABILITY_ONLY":"NO_LOCAL_CATALOGUE_MATCH",cachedPublicCitations:cachedPublicCatalogueLeads.get(r.id)?.length??0};});
 const cachedPublicCitations=lines.filter(r=>!negativeDemandIdentity(r.description)).flatMap(r=>(cachedPublicCatalogueLeads.get(r.id)??[]).slice(0,6).map(url=>({lineId:r.id,url,origin:"EXISTING_CASE_PUBLIC_CITATION_ONLY",qualification:"NOT_VERIFIED_SUPPLIER"})));
 return {status:"PRELIMINARY_ONLY",lineIds:lines.map(x=>x.id),groupedClarificationDrafts:[...groups.values()],unmatchedLineIds:coverage.filter(x=>!x.localCatalogueLeads).map(x=>x.lineId),coverage,cachedPublicCitations,stockAssumed:false,orderUnitAssumed:false,qualifiedRecipients:0,sendAllowed:false,commercialUse:false};
}

/** A restart need not resend the original workbook to learn which safe work is outstanding.
 * Only bounded taxonomy labels and IDs already scoped to the case escape this summary. */
export function preliminaryWorkSummary(rows:Array<{id:string;description:string;unit:string|null;status:string}>,history:Array<{event:string;version:string;action:string;ok:boolean;code:string;targetLines?:string[]}>,event:string,version:string,hasWarehouseTimer:boolean){
 const scoped=history.filter(r=>r.event===event&&r.version===version&&r.ok);
 const seen=new Set<string>();
 for(const h of scoped){
  if(h.action==="get_inventory_coverage"&&h.code==="INVENTORY_OBSERVED")for(const id of h.targetLines??[])seen.delete(id);
  if(h.action==="research_supplier_candidates"&&h.code==="PRELIMINARY_RESEARCH_ONLY")for(const id of h.targetLines??[])seen.add(id);
 }
 return {boundAndStockChecked:rows.length,productFamilies:[...new Set(rows.map(r=>inferCategoryFromDescription(r.description)?.name).filter((x):x is string=>!!x))].slice(0,12),orderUnitUnstated:rows.filter(r=>r.unit===null).length,pendingCatalogueLineIds:rows.filter(r=>r.status==="UNKNOWN"&&!seen.has(r.id)).slice(0,20).map(r=>r.id),warehouseTimerPending:hasWarehouseTimer,sendAuthorizedByThisSummary:false};
}
