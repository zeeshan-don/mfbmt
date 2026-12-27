import {procurementUnit} from "../catalog/procurementUnits";
import {unitDimension} from "../catalog/units";
// Deterministic literal normalization only. No inferred country, unit, tax,
 // quantity, price, or date. Unrecognized/ambiguous values remain unresolved.
const isoCurrencies=new Set(Intl.supportedValuesOf("currency"));
export function canonicalCommercialCurrency(raw:string):string|null{
 const v=raw.trim().toUpperCase().replace(/\s+/g," ");
 if(/^(?:AED|DHS\.?|UAE DIRHAMS?|EMIRATI DIRHAMS?)$/.test(v))return "AED";
 return /^[A-Z]{3}$/.test(v)&&isoCurrencies.has(v)?v:null;
}
export function commercialDecimal(raw:string):string|null{
 const v=raw.trim();
 if(/^(?:0|[1-9]\d{0,8})(?:\.\d{1,4})?$/.test(v))return v;
 if(/^[1-9]\d{0,2}(?:,\d{3}){1,2}(?:\.\d{1,4})?$/.test(v))return v.replace(/,/g,"");
 return null;
}
// A naked decimal comma in a dimensional quantity or monetary amount can
// have two commercially different meanings. Grouped count units (pieces,
// sets, packs) cannot have a fractional count; decimal-point quantities with
// explicit thousands grouping are also unambiguous.
export function commercialQuantityDecimal(raw:string,unit:string):string|null{
 const normalized=procurementUnit(unit);
 if(!normalized||raw.includes(",")&&!raw.includes(".")&&unitDimension(normalized)!=="count")return null;
 return commercialDecimal(raw);
}
export function commercialPriceDecimal(raw:string):string|null{
 return raw.includes(",")&&!raw.includes(".")?null:commercialDecimal(raw);
}
const months=["jan","feb","mar","apr","may","jun","jul","aug","sep","oct","nov","dec"];
export function commercialCalendarDate(raw:string):string|null{
 const v=raw.trim();let y:number,m:number,d:number;
 const iso=/^(\d{4})-(\d{2})-(\d{2})$/.exec(v),words=/^(\d{1,2})[ -]([a-z]{3,9})[ ,/\-]+(\d{4})$/i.exec(v),numeric=/^(\d{1,2})[/-](\d{1,2})[/-](\d{4})$/.exec(v);
 if(iso){y=Number(iso[1]);m=Number(iso[2]);d=Number(iso[3]);}
 else if(words){const name=words[2].toLowerCase(),full=["january","february","march","april","may","june","july","august","september","october","november","december"];m=months.indexOf(name)+1;if(!m)m=full.indexOf(name)+1;y=Number(words[3]);d=Number(words[1]);}
 else if(numeric){const a=Number(numeric[1]),b=Number(numeric[2]);if(a<=12&&b<=12&&a!==b)return null;d=a>12?a:b;m=a>12?b:a;y=Number(numeric[3]);}
 else return null;
 if(y<2000||y>2200||m<1||m>12||d<1||d>31)return null;
 const result=new Date(Date.UTC(y,m-1,d));return result.getUTCFullYear()===y&&result.getUTCMonth()+1===m&&result.getUTCDate()===d?result.toISOString().slice(0,10):null;
}
const clean=(s:string)=>s.trim().toLowerCase().replace(/\s+/g," ").replace(/\.$/,"");
const columns:Record<string,string>={
 "line":"line","line no":"line","line number":"line","rfq line":"line","item no":"line","item number":"line",
 "description":"description","item description":"description","product description":"description","offered description":"description",
 "sku":"sku","product code":"sku","item code":"sku","part no":"sku","part number":"sku",
 "specification":"specification","specifications":"specification","technical specification":"specification",
 "qty":"qty","quantity":"qty","quoted qty":"qty","quoted quantity":"qty",
 "unit":"unit","uom":"unit","unit of measure":"unit",
 "available qty":"available qty","available quantity":"available qty","stock qty":"available qty",
 "moq":"moq","minimum order quantity":"moq","min order qty":"moq",
 "pack size":"pack size","packing quantity":"pack size","units per pack":"pack size",
 "unit price":"unit price","unit rate":"unit price","price per unit":"unit price","price/unit":"unit price",
 "currency":"currency","currency code":"currency","lead time (days)":"lead time (days)","lead time (calendar days)":"lead time (days)","delivery lead time (days)":"lead time (days)",
 "deviations":"deviations","deviation":"deviations","technical deviations":"deviations",
};
const labels:Record<string,string>={
 "quotation":"quotation","quote no":"quotation","quotation no":"quotation","quotation number":"quotation","quote number":"quotation",
 "revision":"revision","rev":"revision","deliver to":"deliver to","delivery location":"deliver to","delivery address":"deliver to","destination":"deliver to",
 "payment terms":"payment terms","terms of payment":"payment terms","valid until":"valid until","validity date":"valid until","valid through":"valid until","quote valid until":"valid until",
 "freight":"freight","shipping":"freight","duty":"duty","customs duty":"duty","tax":"tax","vat":"tax","lead time basis":"lead time basis",
 "price basis":"price basis","shipment":"shipment","freight scope":"freight scope","freight payable to":"freight payable to",
};
export const ordinaryQuoteColumn=(raw:string)=>Object.prototype.hasOwnProperty.call(columns,clean(raw))?columns[clean(raw)]:"";
export const ordinaryQuoteLabel=(raw:string)=>Object.prototype.hasOwnProperty.call(labels,clean(raw))?labels[clean(raw)]:"";
