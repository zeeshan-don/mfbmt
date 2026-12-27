import { parseInboundBody } from "../email/inboundBody";
import { procurementUnit } from "../catalog/procurementUnits";
import type { OptionMember } from "./sourceOptionsGroup";
import {canonicalCommercialCurrency,commercialQuantityDecimal,commercialPriceDecimal,ordinaryQuoteColumn} from "../procurement/commercialLiterals";

const clean=(s:string)=>s.trim().replace(/\s+/g," ").toLowerCase();
const positive=(s:string,unit?:string)=>{const n=(unit?commercialQuantityDecimal(s,unit):commercialPriceDecimal(s))??(/^(?:[1-9]\d*|0)(?:\.\d+)?$/.test(s.trim())?s.trim():null);return n!==null&&Number.isFinite(Number(n))&&Number(n)>0?Number(n):null;};
const columns:Record<string,string>={line:"line","line no":"line","rfq line":"line",item:"line",description:"description","offered description":"description","product description":"description",
 "quoted quantity":"quantity","quoted qty":"quantity",quantity:"quantity",qty:"quantity",currency:"currency",unit:"unit",uom:"unit","unit price":"price",
 "available qty":"available",availability:"available","available quantity":"available",moq:"moq","min order qty":"moq","pack size":"pack", "lead time":"lead","lead time (days)":"lead", "valid until":"valid","delivery terms":"terms","freight":"freight",deviations:"deviations",deviation:"deviations"};
export async function readOptionReplyRows(plain:string,html:string|null|undefined,members:readonly OptionMember[]){
 const current=await parseInboundBody({plain,html,authoredReplyOnly:true});
 const matrices=current.tables.map(t=>[t.header,...t.rows.map(r=>r.cells)]);
 if(!matrices.length){
  let rows:string[][]=[];const flush=()=>{if(rows.length>=2)matrices.push(rows);rows=[];};
  for(const line of current.text.split(/\r?\n/)){
   const sep=line.includes("|")?"|":line.includes("\t")?"\t":null;if(!sep){flush();continue;}
   const trimmed=line.trim().replace(/^\|/,"").replace(/\|$/,"");
   rows.push(trimmed.split(sep).map(s=>s.trim()));
  }flush();
 }
 return readOptionMatrices(matrices,members);
}
export function readOptionMatrices(matrices:readonly string[][][],members:readonly Pick<OptionMember,"lineId"|"lineNo"|"description"|"sourceLineKey"|"requestedQuantity"|"requestUnit">[]){
 const proposals=[];let unbound=0;
 for(const [ti,matrix] of matrices.entries()){
  const [header,...rows]=matrix;
  if(!header||header.length>35)continue;
  const keys=header.map(h=>columns[clean(h)]??columns[ordinaryQuoteColumn(h)]??"");
  const seen=keys.filter(Boolean);if(new Set(seen).size!==seen.length||!["line","description","price"].every(k=>keys.includes(k)))continue;
  for(const [idx,cells] of rows.entries()){
   if(idx>499||cells.length!==header.length||cells.some(c=>typeof c!=="string"||c.length>500)){unbound++;continue;}
   const get=(key:string)=>cells[keys.indexOf(key)]?.trim()??"";
   if(!/^\d{1,3}$/.test(get("line"))){unbound++;continue;}
   const lineNo=Number(get("line")),m=members.find(m=>m.lineNo===lineNo);
   if(!m||!get("description")){unbound++;continue;}
   const qty=positive(get("quantity"),get("unit")),price=positive(get("price")),unit=procurementUnit(get("unit")),currency=canonicalCommercialCurrency(get("currency"));
   const deviations=get("deviations"),same=clean(m.description)===clean(get("description"));
   const basis=unit!==null&&unit===procurementUnit(m.requestUnit)&&qty===m.requestedQuantity;
   const rawAvailable=get("available"),noStock=/^(?:out of stock|no stock|not available|unavailable|none)$/i.test(rawAvailable);
   const zero=/^0(?:\.0+)?$/.test(rawAvailable),moq=positive(get("moq"),get("unit")),avail=zero||noStock?0:positive(rawAvailable,get("unit"));
   const availabilityStatus=zero?"ZERO_STATED":noStock?"NONE_DECLARED":avail!==null?"AMOUNT_STATED":rawAvailable?"UNPARSED":"NOT_STATED";
   proposals.push({lineId:m.lineId,lineNo,sourceLineKey:m.sourceLineKey,locator:{table:ti+1,row:idx+2},rawHeader:header,rawCells:cells,
    description:get("description"),quotedQty:qty,quotedUnit:get("unit")||null,unitPrice:price,currency,availableQty:avail,availabilityStatus,moq,packSize:positive(get("pack"),get("unit")),
    leadTime:get("lead")||null,validUntil:get("valid")||null,deliveryTerms:get("terms")||null,freight:get("freight")||null,deviations:deviations||null,
    specification:same&&/^(?:none|no deviations?|as requested|nil|n\/a)$/i.test(deviations)?"AS_DESCRIBED_NOT_TECHNICALLY_VERIFIED":"ALTERNATIVE_OR_UNSPECIFIED",
    quantityStatus:avail===0?"NO_AVAILABILITY":!basis?"DIFFERENT_OR_UNSPECIFIED":moq!==null&&moq>m.requestedQuantity?"MOQ_EXCEEDS_REQUEST":avail!==null&&avail<m.requestedQuantity?"PARTIAL_AVAILABILITY":avail===null?"AVAILABILITY_UNCONFIRMED":"QUOTED_AS_REQUESTED",
    commerciallyUsable:false});
  }
 }
 return {version:1,purpose:"OPTION_PROPOSAL_ONLY",commerciallyUsable:false,rows:proposals,unboundRows:unbound};
}

