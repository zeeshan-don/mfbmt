import { CATEGORIES } from "../catalog/categories";

// External supplier-facing title, never arbitrary forwarding of the buyer's
// subject or filename. Accept only bounded generic material/category words;
// names, project identifiers, contact details and instructions stay private.
// Caller must establish exact current source/attachment authority.
const publicTitleWords=new Set([
  ...CATEGORIES.flatMap(c=>[c.name,...c.synonyms]).flatMap(t=>t.toLowerCase().match(/[a-z]+/g)??[]),
  "material","materials","ss","cs","stainless","carbon","steel","alloy","metal","industrial","mechanical",
  "manual","actuated","air","cooler","heat","exchanger","upgrade","replacement","maintenance","spare","spares",
  "part","parts","equipment","piping","requirement","requirements","schedule","list","scope","request","supply",
  "for","and","with","of","the",
]);
const materialTitleSignal=new RegExp("(^|[^a-z])(?:materials?|valves?|piping|pipes?|fittings?|flanges?|fasteners?|bolts?|nuts?|gaskets?|seals?|steel|alloys?|metals?|equipment|spares?|parts?|coolers?|exchangers?|pumps?|bearings?|hoses?|tubes?)([^a-z]|$)","i");
function titleCandidate(value:string|null|undefined):string|null {
 if(!value||value.length>120||value.includes("@")||value.includes("/")||value.includes(String.fromCharCode(92))||value.includes(":")&&!/^(?:RFQ|request for quotation):/i.test(value)||/[<>]/.test(value)||value.includes("[")||value.includes("]")||Array.from(value).some(c=>c.charCodeAt(0)<32)||/https?:|www[.]/i.test(value))return null;
 const title=value.trim().replace(/[.](?:xlsx|xls|csv|pdf|docx|doc)$/i,"").replace(/ *[(][0-9]{1,3}[)]$/,"").replace(/^(?:RFQ|request for quotation) *[:_-] */i,"").replace(/_/g," ").replace(/ +/g," ").trim();
 if(title.length<3||title.length>64||!/^[A-Za-z][A-Za-z &-]*[A-Za-z]$/.test(title)||!materialTitleSignal.test(title))return null;
 const words=title.toLowerCase().match(/[a-z]+/g)??[];
 if(!words.length||words.length>10||words.some(w=>!publicTitleWords.has(w)&&!(w.endsWith("s")&&publicTitleWords.has(w.slice(0,-1)))))return null;
 return title;
}
/** Prefer a genuine safe source subject; otherwise use the exact current
 * attachment filename's safe material title, or let caller show RFQ reference
 * and count only. Never invent a title or strip arbitrary confidential words. */
export function safeNativeRfqTitle(subject:string|null|undefined,attachmentFilename:string|null|undefined):string|null {
 return titleCandidate(subject)??titleCandidate(attachmentFilename);
}
