import { isStockStale } from "../inventory/matching";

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

