import { isStockStale } from "../inventory/matching";
import { normalizeOutreachEmail } from "./outreachShortlist";
import { compareExplicitOptionWording } from "./optionFastenerWording";
import { compareExplicitOptionBundleWording } from "./optionFastenerBundleWording";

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

/** Capability to discuss options, not evidence of an exact item, availability or a price.
 * Join only typographic variants, never identity/grade/size/units across lines. */
export function optionCapabilityMatches(description:string, capabilityText:string):boolean {
  if(!description.trim()||description.length>240||!capabilityText||capabilityText.length>12000)return false;
  const normalize=(s:string)=>s.normalize("NFC").toLowerCase().replace(/(\d)\s*[x×]\s*(?=\d)/gu,"$1x")
    .replace(/\s*&\s*/g," and ").replace(/[^\p{L}\p{N}.,/x"-]+/gu," ").trim();
  const needle=normalize(description);
  return needle.length>0 && capabilityText.split(/[\r\n]+/).some(line=>
    !/\b(?:we (?:do not|don't|cannot|can't) (?:offer|supply|sell)|not (?:available|sold|supplied)|no longer (?:stocked|supplied|offered|available)|discontinued)\b/i.test(line)&&
    (" "+normalize(line)+" ").includes(" "+needle+" "));
}

/** A cited manufacturer or distributor name is not a sales statement. Require
 * a supplier-side offer/catalogue context plus either literal buyer wording
 * or a closed, explicitly stated same-row metric bolt match. This cannot establish current price,
 * availability, exact interchangeability, or an authorized recipient. */
export function optionSellerCapability(description:string, capabilityText:string):boolean {
 if(!description||description.length>240||!capabilityText||capabilityText.length>12000||
    !/\b(?:we (?:supply|manufacture|distribute|sell|stock)|our (?:current )?(?:products|catalogue|catalog|range)|add to (?:cart|basket)|(?:request|get) (?:a )?quote)\b/i.test(capabilityText))return false;
 return compareExplicitOptionBundleWording(description,capabilityText)??compareExplicitOptionWording(description,capabilityText)??optionCapabilityMatches(description,capabilityText);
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
