import {procurementUnit} from "../catalog/procurementUnits";
import {canonicalCommercialCurrency,commercialQuantityDecimal,commercialPriceDecimal} from "./commercialLiterals";
const labels:Record<string,string>={
 "po number":"PO Number","po no":"PO Number","purchase order number":"PO Number","purchase order no":"PO Number",
 "quotation":"Quotation","quotation no":"Quotation","quotation number":"Quotation","quote reference":"Quotation",
 "currency":"Currency","order currency":"Currency","payment terms":"Payment terms","terms of payment":"Payment terms",
 "delivery terms":"Delivery terms","delivery address":"Delivery address","ship to":"Delivery address","deliver to":"Delivery address",
 "tax":"Tax","vat amount":"Tax","tax amount":"Tax","item":"Item","description":"Item","product description":"Item",
 "quantity":"Quantity","qty":"Quantity","ordered quantity":"Quantity","unit price":"Unit price","unit rate":"Unit price","price per unit":"Unit price",
};
/** Normalize explicitly equivalent labels and amounts in a complete current PO.
 * No extra unknown clause, discount, destination, line, number or term may be
 * ignored. This produces derived literals, not commercial authority. */
export function buyerPurchaseDeclarations(body:string):string[]|null{
 if(body.length>24000)return null;
 const lines=body.split(/\r?\n/).map(l=>l.trim()).filter(Boolean),out:string[]=[];
 for(const [i,line] of lines.entries()){
  if(i===0&&/^purchase order$/i.test(line))continue;
  if(/^(?:we|i) accept (?:this|the) quotation as issued[.!]?$/i.test(line)){out.push("We accept this quotation as issued.");continue;}
  const m=/^([^:]{2,50}):\s*(.{1,600})$/.exec(line);if(!m)return null;
  const key=m[1].trim().toLowerCase().replace(/\.$/,"");if(!Object.prototype.hasOwnProperty.call(labels,key))return null;
  const label=labels[key],v=m[2].trim();
  if(label==="Currency"){const currency=canonicalCommercialCurrency(v);if(!currency)return null;out.push(label+": "+currency);continue;}
  if(label==="Quantity"){
   const q=/^([0-9]+(?:,[0-9]{3})*(?:\.[0-9]{1,4})?)\s+(.+)$/.exec(v),n=q&&commercialQuantityDecimal(q[1],q[2]),u=q&&procurementUnit(q[2]);
   if(!n||!u||Number(n)<=0)return null;out.push(label+": "+String(Number(n))+" "+u);continue;
  }
  if(label==="Tax"||label==="Unit price"){
   const amount=/^([a-z]{3}|UAE dirhams?)\s+([0-9]+(?:,[0-9]{3})*(?:\.[0-9]{1,4})?)$/i.exec(v);
   if(!amount)return null;const currency=canonicalCommercialCurrency(amount[1]),num=commercialPriceDecimal(amount[2]);if(!currency||num===null||label==="Unit price"&&Number(num)<=0)return null;
   // Retain exact declared decimal value; the quotation comparison decides.
   out.push(label+": "+currency+" "+String(Number(num)));continue;
  }
  out.push(label+": "+v);
 }
 return out.length?out:null;
}
