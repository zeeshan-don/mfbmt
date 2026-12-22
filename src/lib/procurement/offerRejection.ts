import {procurementUnit} from "../catalog/procurementUnits";
export const feedbackCodes=["ROW_SHAPE","SOURCE_VERSION","DUPLICATE_LINE_ID","UNKNOWN_LINE_ID","RFQ_DESCRIPTION","RFQ_QUANTITY","RFQ_UNIT","PRICE_FORMAT","SOURCE_LINE","SOURCE_LAYOUT","SOURCE_DESCRIPTION","SOURCE_QUANTITY","SOURCE_UNIT","SOURCE_CURRENCY","SOURCE_PRICE","SOURCE_NOT_NEWER","REVISION_NOT_NEWER","EVIDENCE_NOT_EXACT"] as const;
export type Code=typeof feedbackCodes[number];
export type Issue={row:number;lineNo:number|null;sourceLine:number|null;codes:Code[];fields?:(typeof fieldNames[number])[]};
type Proposed={lineId:string;sourceLine:number;description:string;quantityText:string;unitText:string;priceText:string;currency:string};
type Ref={id:string;lineNo:number;description:string;quantity:number;unit:string};
type Evidence={description:string;quantity:number|null;unit:string|null;price:string|number|null;currency:string|null};
export function explainRow(r:Proposed,row:number,l:Ref|undefined,source:{kind:"TEXT";raw?:string}|{kind:"TABLE";cell?:Evidence;literal:boolean}):Issue{
 const codes=new Set<Code>();const unit=procurementUnit(r.unitText);
 if(!l)codes.add("UNKNOWN_LINE_ID");
 if(l&&r.description!==l.description)codes.add("RFQ_DESCRIPTION");
 if(l&&(!/^\d+(?:\.\d+)?$/.test(r.quantityText)||Number(r.quantityText)!==l.quantity))codes.add("RFQ_QUANTITY");
 if(!unit||l&&unit!==procurementUnit(l.unit))codes.add("RFQ_UNIT");
 if(!/^\d+(?:\.\d{1,4})?$/.test(r.priceText)||Number(r.priceText)<=0||Number(r.priceText)>1e12)codes.add("PRICE_FORMAT");
 if(source.kind==="TEXT"){
  if(!source.raw)codes.add("SOURCE_LINE");
  else{
   // Diagnostic only: the original evidence gate, not this parser, determines acceptance.
   const m=/^\s*(\d+)[.)]\s*([^|]+?)\s*\|\s*([^\s|]+)\s+([^|]+?)\s*\|\s*([A-Z]{3})\s+(\S+)\s+(?:each|per unit)\.?\s*$/i.exec(source.raw);
   if(!m)codes.add("SOURCE_LAYOUT");else if(l&&Number(m[1])!==l.lineNo)codes.add("SOURCE_LINE");else{
    if(m[2].toLowerCase()!==r.description.toLowerCase())codes.add("SOURCE_DESCRIPTION");
    if(m[3]!==r.quantityText)codes.add("SOURCE_QUANTITY");
    if(m[4].toLowerCase()!==r.unitText.toLowerCase())codes.add("SOURCE_UNIT");
    if(m[5].toUpperCase()!==r.currency)codes.add("SOURCE_CURRENCY");
    if(m[6]!==r.priceText)codes.add("SOURCE_PRICE");
   }
  }
 }else{const c=source.cell;if(!c)codes.add("SOURCE_LINE");else{
  if(c.description!==r.description)codes.add("SOURCE_DESCRIPTION");if(c.quantity!==Number(r.quantityText))codes.add("SOURCE_QUANTITY");
  if(!c.unit||procurementUnit(c.unit)!==unit)codes.add("SOURCE_UNIT");if(c.currency!==r.currency)codes.add("SOURCE_CURRENCY");
  if(source.literal?String(c.price)!==r.priceText:Number(c.price)!==Number(r.priceText))codes.add("SOURCE_PRICE");
 }}
 return {row,lineNo:l?.lineNo??null,sourceLine:r.sourceLine,codes:codes.size?[...codes]:["EVIDENCE_NOT_EXACT"]};
}
export const fieldNames=["lineId","description","quantityText","unitText","priceText","currency","sourceLine","sourceVersion","rows"] as const;
export function schemaFeedback(errors:readonly {path:(string|number)[]}[]):Issue[]{
 const out=new Map<number,Set<typeof fieldNames[number]>>();for(const {path} of errors.slice(0,80)){
  const index=path[0]==="rows"&&typeof path[1]==="number"&&path[1]>=0&&path[1]<20?path[1]+1:0;
  const f=path.at(-1);const fields=out.get(index)??new Set<typeof fieldNames[number]>();const known=fieldNames.find(x=>x===f);if(known)fields.add(known);out.set(index,fields);
 }return [...out].slice(0,20).map(([row,fields])=>({row,lineNo:null,sourceLine:null,codes:["ROW_SHAPE"],fields:[...fields]}));
}
