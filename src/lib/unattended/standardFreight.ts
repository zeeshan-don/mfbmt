import { parseJson } from "../json";
import type { loadExpressConversions } from "./expressFee";
import type { StandardChargeEvidence } from "./standardChargeEvidence";

const explicitExw = /^(?:(?:price\s+basis|(?:delivery\s+)?terms?|incoterms?)\s*[:=]\s*)?(?:EXW|ex[- ]works)(?:\s*\(ex[- ]works\))?(?:\s+(?!or\b|and\b|pending\b|only\b|if\b|quoted\b|previously\b|not\b)(?:[A-Z][A-Z0-9' -]{1,60}))?\.?$/i;
const code = "(AED|USD|EUR|GBP|SAR|QAR|OMR|KWD|BHD)";
const money = "((?:\\d{1,3}(?:,\\d{3})+|\\d+)(?:\\.\\d{1,2})?)";
const heading = "^(?:standard\\s+)?(?:freight|shipping)(?:\\s+(?:cost|charge))?\\s*";
const feeFirst = new RegExp(heading+"(?:per\\s+shipment|/\\s*shipment)\\s*[:=]?\\s*"+code+"\\s*"+money+"\\.?$","i");
const perFirst = new RegExp(heading+"[:=]?\\s*"+code+"\\s*"+money+"\\s*(?:per\\s+shipment|/\\s*shipment)\\.?$","i");

export function readQuoteWideExw(text:string):string|null {
  const matches=[...new Set(text.split(/\r?\n/).map(line=>line.trim()).filter(line=>explicitExw.test(line) &&
    !/\b(?:DDP|DAP|DAPU|FCA|FOB|CIF|CFR|delivered|estimate|estimated|pending|subject\s+to|not\s+confirmed)\b/i.test(line)))];
  return matches.length===1?matches[0]:null;
}

const explicitOneShipment = /^(?:all\s+(?:(?:the|quoted|requested)\s+)*(?:items|lines|goods|units)|(?:this|the)\s+(?:order|quote|quotation))\s+(?:will\s+(?:(?:be\s+)?(?:shipped|dispatched|sent)|ship)|(?:are|is)\s+(?:to\s+be\s+)?(?:shipped|dispatched|sent)|ships?)\s+(?:together\s+)?(?:in|as)\s+(?:one|a\s+single)\s+(?:(?:combined|consolidated)\s+)?shipment\.?$/i;

export function readSingleShipmentDeclaration(text:string,authoredText=text):string|null {
  const clauses=text.split(/\r?\n/).map(line=>line.trim());
  if(/\b(?:separate|multiple|partial|split|two|three)\s+shipments?\b|\bship(?:s|ped|ping)?\s+separately\b/i.test(authoredText))return null;
  const matches=[...new Set(clauses.filter(line=>explicitOneShipment.test(line)))];
  return matches.length===1?matches[0]:null;
}

type StandardFreight = { basis:string; amount:number; currency:string; sourceRef:string; statement:string; shipmentDeclaration:string; shipmentKey:string };
type ScopedRates = Awaited<ReturnType<typeof loadExpressConversions>>;
export type StandardFreightPrice = { fee:StandardFreight|null; minor:number|null; conversion:ScopedRates[string]|null; reason:string|null };

export function standardFreightFromVersion(version:{priceBasis:string;evidenceJson:string;freightPerShipment:unknown;sourceReplyId:string|null}):StandardFreight|null {
  if(version.priceBasis!=="EX_WORKS"||!version.sourceReplyId||version.freightPerShipment==null)return null;
  const json=parseJson<{quoteWideExw?:unknown;quoteWideSingleShipment?:unknown;standardCharges?:StandardChargeEvidence[]}|null>(version.evidenceJson,null);
  if(typeof json?.quoteWideExw!=="string"||readQuoteWideExw(json.quoteWideExw)!==json.quoteWideExw||!Array.isArray(json.standardCharges))return null;
  if(typeof json.quoteWideSingleShipment!=="string"||readSingleShipmentDeclaration(json.quoteWideSingleShipment)!==json.quoteWideSingleShipment)return null;
  const terms=json.standardCharges.filter(term=>term?.kind==="STANDARD_FREIGHT");
  if(terms.length!==1)return null;
  const [term]=terms;
  if(term.coverage!=="NOT_PROVEN_INCLUDED"||term.sourceRef!=="Reply body standard shipment terms"||typeof term.statement!=="string")return null;
  const amountParts=feeFirst.exec(term.statement)??perFirst.exec(term.statement);
  if(!amountParts)return null;
  const currency=amountParts[1].toUpperCase();
  const amount=Number(amountParts[2].replace(/,/g,""));
  if(!Number.isFinite(amount)||amount<=0||amount!==Number(version.freightPerShipment))return null;
  return {basis:json.quoteWideExw,amount,currency,sourceRef:term.sourceRef,statement:term.statement,
    shipmentDeclaration:json.quoteWideSingleShipment,
    shipmentKey:JSON.stringify([version.sourceReplyId,term.sourceRef,json.quoteWideSingleShipment,term.statement])};
}

export function priceStandardFreight(fee:StandardFreight|null,rates:ScopedRates):StandardFreightPrice {
  if(!fee)return {fee,minor:null,conversion:null,reason:"Ex-works standard freight requires an explicit currency, flat fee and one-shipment declaration in the current supplier reply."};
  const conversion=fee.currency==="AED"?null:rates[fee.currency]??null;
  if(fee.currency!=="AED"&&!conversion)return {fee,minor:null,conversion:null,reason:"No current tenant exchange rate for the standard shipment freight currency."};
  const minor=Math.round((fee.amount+Number.EPSILON)*(conversion?.rate??1)*100);
  if(!Number.isSafeInteger(minor)||minor<=0)return {fee,minor:null,conversion:null,reason:"Standard shipment freight cannot be converted to a usable amount."};
  return {fee,minor,conversion,reason:null};
}
