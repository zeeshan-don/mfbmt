import {parseJson} from "../json";
import {procurementUnit} from "../catalog/procurementUnits";
import {ordinaryQuantityMatches} from "./ordinaryQuantity";
import {Decimal} from "@prisma/client/runtime/library";

/** The exact physical rows in an authenticated ordinary supplier quotation.
 * A known reply can legitimately omit some RFQ lines, but a quoted row cannot
 * silently disappear, be bound to two items, or be skipped to finish early. */
type Witness={sourceLine:number;lineNo:number;description:string;quantity:number;unit:string;price:string;currency:string};
type Line={id:string;lineNo:number};
type Saved={id:string;enquiryItemId:string;evidenceJson:string|null;offeredDescription:string|null;unitPrice:unknown;currency:string|null};
export function ordinaryOfferWorklist(witness:readonly Witness[],lines:readonly Line[],saved:readonly Saved[],sourceVersion:string){
 if(!witness.length||witness.length>50||new Set(lines.map(l=>l.id)).size!==lines.length||new Set(lines.map(l=>l.lineNo)).size!==lines.length)return null;
 const expected=new Map<number,{lineId:string;sourceLine:number}>();
 const expectedLines=new Set<string>();
 for(const w of witness){
  const line=lines.find(l=>l.lineNo===w.lineNo);
  if(!line||!Number.isSafeInteger(w.sourceLine)||w.sourceLine<1||w.sourceLine>10000||expected.has(w.sourceLine)||expectedLines.has(line.id))return null;
  expected.set(w.sourceLine,{lineId:line.id,sourceLine:w.sourceLine});expectedLines.add(line.id);
 }
 const accounted=new Set<number>(),offerIds=new Set<string>();
 for(const s of saved){
  const e=parseJson<{sourceVersion?:string;sourceLine?:number;quantityText?:string;unitText?:string;priceText?:string;currency?:string}>(s.evidenceJson??null,{}),line=typeof e.sourceLine==="number"?expected.get(e.sourceLine):undefined,w=typeof e.sourceLine==="number"?witness.find(x=>x.sourceLine===e.sourceLine):undefined;
  if(!line||!w||e.sourceVersion!==sourceVersion||line.lineId!==s.enquiryItemId||accounted.has(line.sourceLine)||offerIds.has(s.id)||s.offeredDescription!==w.description||s.currency!==w.currency||e.currency!==w.currency||e.priceText!==w.price||typeof e.quantityText!=="string"||typeof e.unitText!=="string"||!procurementUnit(e.unitText)||procurementUnit(e.unitText)!==procurementUnit(w.unit)||!ordinaryQuantityMatches(e.quantityText,w.quantity,w.unit))return null;
  try{if(s.unitPrice==null||!new Decimal(String(s.unitPrice)).equals(w.price))return null;}catch{return null;}
  accounted.add(line.sourceLine);offerIds.add(s.id);
 }
 return {recordedSourceLines:[...accounted].sort((a,b)=>a-b),pending:[...expected.values()].filter(x=>!accounted.has(x.sourceLine)).sort((a,b)=>a.sourceLine-b.sourceLine)};
}
