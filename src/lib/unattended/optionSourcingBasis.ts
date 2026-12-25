import { isStockStale } from "../inventory/matching";
import { normalizeOutreachEmail } from "./outreachShortlist";
import { compareExplicitOptionWording } from "./optionFastenerWording";
import { compareExplicitOptionBundleWording, boundedDirectSalesStatement } from "./optionFastenerBundleWording";

export type OptionsStock = { inventoryStatus:string; quantityFromStock:number; quantityToSource:number|null;
  matchedProductId:string|null; stockMatchStatus:string|null; checkedAt:Date|null; stale:boolean };
export type OptionStockResult = {basis:"ZERO_VERIFIED_COVERAGE"|"VERIFIED_PARTIAL_SHORTAGE"|"MARKET_RESEARCH_NO_STOCK_CLAIM";quantity:number};

/** A current source-backed line can ask the market without claiming a shortage.
 * Accept physical shortage states only with an independent exact/equivalent SKU match.
 * This calculation does not reserve stock, approve an alternative, or price a sale. */
export function optionStockBasis(s:OptionsStock, requested:number, now:Date):OptionStockResult|null {
  const {quantityFromStock:stock,quantityToSource:remainder}=s;
  if (!Number.isFinite(requested)||requested<=0||!Number.isFinite(stock)||stock<0||remainder===null||
    !Number.isFinite(remainder)||remainder<0||stock>requested||!Number.isFinite(now.valueOf())||
    s.stale||!s.checkedAt||!Number.isFinite(s.checkedAt.valueOf())||s.checkedAt>now||isStockStale(s.checkedAt,now))return null;
  const matched=Boolean(s.matchedProductId)&&["EXACT","EQUIVALENT"].includes(s.stockMatchStatus??"");
  if(s.inventoryStatus==="NONE"&&stock===0&&remainder===requested&&matched)
    return {basis:"ZERO_VERIFIED_COVERAGE",quantity:requested};
  if(s.inventoryStatus==="PARTIAL"&&matched&&stock>0&&remainder>0&&remainder===requested-stock)
    return {basis:"VERIFIED_PARTIAL_SHORTAGE",quantity:remainder};
  if(["NONE","NOT_CONFIGURED","CLARIFY"].includes(s.inventoryStatus)&&stock===0&&remainder===requested&&!s.matchedProductId&&!s.stockMatchStatus)
    return {basis:"MARKET_RESEARCH_NO_STOCK_CLAIM",quantity:requested};
  return null;
}

function normalizeOptionWording(s:string):string {
 return s.normalize("NFC").toLowerCase().replace(/(\d)\s*[x\u00d7]\s*(?=\d)/gu,"$1x")
   .replace(/\s*&\s*/g," and ").replace(/[^\p{L}\p{N}.,/x"-]+/gu," ").trim();
}

// Catalogue attribution applies to a contiguous table or a single directly
// listed item, not to a whole web excerpt. Never treat a later customer or
// discontinued section, or a product mentioned only in a note, as a seller.
function scopedOptionSellerMatch(description:string, listing:string):boolean {
 const owns=/(?:^|\s\|\s)our (?:current )?(?:product catalogue|catalogue|catalog|products|range)(?:\s+(?:includes?|lists?)\s+(?:the\s+)?(?:(?:trade|product)\s+)?(?:ranges?|products?|items?)(?:\s+below)?)?[:.]?$/i;
 const direct=/^we\s+(?:supply|manufacture|distribute|sell|stock)\s+/i;
 const disclaimed=/\b(?:discontinued|reference only|not (?:for sale|sold|supplied|stocked|available)|no longer (?:stocked|supplied|offered|available)|sold separately|(?:do not|does not|don't|cannot) (?:offer|sell|supply|stock)|(?:customer|buyer) (?:enquiry|inquiry|requests?|requirements?|quotation))\b/i;
 const needle=normalizeOptionWording(description);
 const match=(row:string)=>compareExplicitOptionWording(description,row)??optionCapabilityMatches(description,row);
 let catalogue=false, fenced=false;
 for(const physical of listing.split(/\r?\n/)){
  const row=physical.trim(); if(!row||row.length>700||disclaimed.test(row)){if(catalogue||disclaimed.test(row))fenced=true;catalogue=false;continue;}
  if(owns.test(row)){catalogue=true;fenced=false;continue;}
  if(direct.test(row)&&!fenced){
   // A sentence about the seller does not attribute a second sentence to it.
   const clause=boundedDirectSalesStatement(row);
   if(clause&&match(clause))return true; catalogue=false;continue;
  }
  if(!catalogue)continue;
  const cells=row.split(/\s+\|\s+/);
  if(cells.length>=2&&cells.length<=3&&/^[a-z0-9][a-z0-9_-]{1,32}$/i.test(cells[0])&&/[\d_-]/.test(cells[0])){
   if(match(cells[1]))return true;continue;
  }
  const tagged=/^(?:product|description)\s*:\s*(.+)$/i.exec(row);
  if(tagged){if(match(tagged[1]))return true;continue;}
  const normalized=normalizeOptionWording(row);
  if(needle&&(normalized===needle||normalized.startsWith(needle+" "))&&match(row))return true;
  // A fully specified equivalent row can be read without a labelled column,
  // but rows or headings we cannot interpret may not extend catalogue scope.
  if(compareExplicitOptionWording(description,row)===true)return true;
  catalogue=false;fenced=true;
 }
 return false;
}

/** Capability to discuss options, not evidence of an exact item, availability or a price.
 * Join only typographic variants, never identity/grade/size/units across lines. */
export function optionCapabilityMatches(description:string, capabilityText:string):boolean {
  if(!description.trim()||description.length>240||!capabilityText||capabilityText.length>12000)return false;
  const needle=normalizeOptionWording(description);
  return needle.length>0 && capabilityText.split(/[\r\n]+/).some(line=>
    !/\b(?:we (?:do not|don't|cannot|can't) (?:offer|supply|sell)|not (?:available|sold|supplied)|no longer (?:stocked|supplied|offered|available)|discontinued)\b/i.test(line)&&
    (" "+normalizeOptionWording(line)+" ").includes(" "+needle+" "));
}

/** A cited manufacturer or distributor name is not a sales statement. Require
 * a supplier-side offer/catalogue context plus either literal buyer wording
 * or a closed, explicitly stated same-row metric bolt match. This cannot establish current price,
 * availability, exact interchangeability, or an authorized recipient. */
export function optionSellerCapability(description:string, capabilityText:string):boolean {
 if(!description||description.length>240||!capabilityText||capabilityText.length>12000||
    !/\b(?:we (?:supply|manufacture|distribute|sell|stock)|our (?:current )?(?:products|catalogue|catalog|range)|add to (?:cart|basket)|(?:request|get) (?:a )?quote)\b/i.test(capabilityText))return false;
 return compareExplicitOptionBundleWording(description,capabilityText)??scopedOptionSellerMatch(description,capabilityText);
}

/** Native public-source gate for the existing closed fastener grammars.
 * Null means the request is outside either vetted grammar, so other product
 * evidence rules stay in force. False must never fall back to token overlap.
 * Even true only evidences a seller's written capability, not an offer. */
export function explicitFastenerSellerEvidence(description:string,listing:string):boolean|null {
 const applicable=compareExplicitOptionBundleWording(description,"")!==null||compareExplicitOptionWording(description,"")!==null;
 return applicable?optionSellerCapability(description,listing):null;
}

/** A domain suppression applies to its subdomains; a single excluded
 * mailbox does not suppress every supplier from that domain. */
export function optionSourceAddressDenied(value:unknown, exclusions:ReadonlySet<string>):boolean {
 const email=normalizeOutreachEmail(value);
 if(!email)return false;
 const domain=email.split("@")[1];
 return [...exclusions].some(raw=>{
  const normalized=raw.trim().toLowerCase(),host=normalized.replace(/^@/,"").replace(/^www\./,"");
  return normalized===email||Boolean(host.includes(".")&&!host.includes("@")&&(domain===host||domain.endsWith("."+host)));
 });
}
