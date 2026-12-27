import {procurementUnit} from "../catalog/procurementUnits";
import {canonicalCommercialCurrency,commercialQuantityDecimal,commercialPriceDecimal} from "./commercialLiterals";
/** Exact literal nonbinding observation from a current, single-product reply.
 * Attribution requires an unambiguous original description and one complete
 * quantity/unit/rate sentence. No availability, price basis, tax, grade,
 * payment or lead promise is inferred from this observation. The caller must
 * always store it as a proposal, never a verified offer. */
export function proseSupplierOffer(body:string,line:{description:string;quantity:number;unit:string},sourceLine:number){
 if(body.length>24000||!Number.isInteger(sourceLine)||sourceLine<1)return null;
 const lines=body.split(/\r?\n/), normalize=(s:string)=>s.trim().replace(/\s+/g," ").toLowerCase();
 const description=normalize(line.description),unit=procurementUnit(line.unit);
 if(!description||!unit)return null;
 const rows=lines.flatMap((text,i)=>{
  const m=/^\s*([0-9]+(?:,[0-9]{3})*(?:\.[0-9]{1,4})?)\s+([a-z][a-z0-9 .]{0,18}?)\s+(?:at|@)\s+([a-z]{3}|UAE dirhams?)\s+([0-9]+(?:,[0-9]{3})*(?:\.[0-9]{1,4})?)\s+(?:each|per (?:piece|unit|set|kg|metre|meter))[.!]?\s*$/i.exec(text);
  if(!m)return [];
  const qty=commercialQuantityDecimal(m[1],m[2]),price=commercialPriceDecimal(m[4]),currency=canonicalCommercialCurrency(m[3]);
  if(qty===null||price===null||!currency||Number(price)<=0||Number(qty)!==line.quantity||procurementUnit(m[2])!==unit)return [];
  return [{sourceLine:i+1,quantityText:qty,priceText:price,currency,unitText:m[2],literal:text}];
 });
 // Not even a proposal if several offered rates could refer to this sole line.
 if(rows.length!==1||rows[0].sourceLine!==sourceLine)return null;
 const preceding=lines.slice(0,sourceLine-1).map((value,i)=>({value,i:i+1})).filter(x=>normalize(x.value)===description||normalize(x.value)===description+" available."||normalize(x.value)===description+" available");
 if(preceding.length!==1||sourceLine-preceding[0].i>3||lines.slice(preceding[0].i,sourceLine-1).some(v=>v.trim()))return null;
 return {...rows[0],descriptionSourceLine:preceding[0].i,descriptionLiteral:preceding[0].value};
}
