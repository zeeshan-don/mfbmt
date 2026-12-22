export type StandardChargeEvidence = {
  kind: "STANDARD_FREIGHT" | "IMPORT_DUTY_OR_CUSTOMS" | "SUPPLIER_TAX";
  coverage: "ALREADY_INCLUDED" | "NOT_PROVEN_INCLUDED";
  sourceRef: string;
  statement: string;
};

const kinds: Array<[StandardChargeEvidence["kind"],RegExp]> = [
  ["STANDARD_FREIGHT", /\b(?:standard\s+)?(?:freight|shipping)\s*(?:[:=€$£\d]|[A-Z]{3}\s*\d|(?:is|are|already|per|cost|charge|included|excluded|extra|separate|payable)\b)|\b(?:incl(?:uded|uding|usive)?|excl(?:uded|uding|usive)?)\s+(?:of\s+)?(?:freight|shipping)\b/i],
  ["IMPORT_DUTY_OR_CUSTOMS", /\b(?:import|customs)\s+dut(?:ies|y)\b|\bduties\b|\bcustoms\s+(?:fees?|charges?|clearance)\b/i],
  ["SUPPLIER_TAX", /\b(?:VAT|GST)\b|\b(?:sales\s+tax|supplier\s+tax|tax(?:es)?)\b/i],
];

const notCovered = /\b(?:excl(?:uded|uding|usive)?\.?|(?:does|do|did)\s+not\s+include|not\s+(?:already\s+)?included|not\s+covered|extra|separate(?:ly)?\s+(?:charged|payable|billed)|(?:charged|payable|billed)\s+separate(?:ly)?|payable\s+by\s+(?:the\s+)?buyer|buyer(?:'s)?\s+(?:responsibility|account|expense)|buyer\s+(?:pays|is\s+responsible)|not\s+known|pending|as\s+applicable|to\s+be\s+(?:confirmed|advised|determined)|TBD)\b/i;
const covered = /\b(?:included|all[- ]inclusive|inclusive\s+of|includes?|including|no\s+(?:additional\s+)?(?:charges?|tax(?:es)?|duties|duty|VAT|GST))\b/i;
const administrative = /\b(?:VAT|GST|tax)\s+(?:registration|identification|license|number|no\.|ID)\b/i;
const chargeContext = /[%\d$€£]|\b(?:amount|rates?|charges?|fees?|per\s+shipment|payable|due|billed|applies?|applicable|includes?|included|including|inclusive|excludes?|excluded|excluding|excl|pending|extra|TBD|responsibility)\b/i;
const clauseBreak = /[\r\n|;]+|(?<=\.)\s+|,\s*(?=(?:VAT\b|GST\b|(?:import|customs)\s+dut(?:ies|y)|(?:standard\s+)?(?:freight|shipping))\b)|(?:,\s*|\s+)(?=(?:including|excluding|inclusive\s+of|exclusive\s+of|plus|incl\.?|excl\.?)\s+(?:an?\s+|all\s+|the\s+)?(?:\d+(?:\.\d+)?%\s*)?(?:VAT|GST|(?:sales|supplier)\s+tax(?:es)?|(?:customs|import)\s+dut(?:ies|y)|(?:standard\s+)?(?:freight|shipping))\b)/i;

/** A money token in an ancillary clause cannot establish the goods' unit price or currency. */
export function withoutStandardChargeTerms(text:string):string {
  return text.split(clauseBreak).filter(part=>!readStandardChargeEvidence(part,"").length).join("\n");
}

export function readStandardChargeEvidence(text:string,sourceRef:string):StandardChargeEvidence[] {
  const result:StandardChargeEvidence[]=[];
  for(const part of text.split(clauseBreak)){
    const statement=part.trim();
    if(!statement || !chargeContext.test(statement) || /\?|\b(?:please|kindly|requested?|asking)\b/i.test(statement))continue;
    for(const [kind,pattern] of kinds){
      if(!pattern.test(statement) || (kind==="SUPPLIER_TAX" && administrative.test(statement)))continue;
      if(kind==="STANDARD_FREIGHT" && /\bexpress\b/i.test(statement)) continue;
      result.push({kind,coverage:!notCovered.test(statement) && covered.test(statement)?"ALREADY_INCLUDED":"NOT_PROVEN_INCLUDED",
        sourceRef,statement:statement.slice(0,400)});
    }
  }
  return result;
}

export function combineStandardChargeEvidence(...sets:Array<StandardChargeEvidence[]|undefined>):StandardChargeEvidence[]{
  const result=new Map<string,StandardChargeEvidence>();
  for(const entry of sets.flatMap(values=>values??[])){
    result.set(JSON.stringify([entry.kind,entry.sourceRef,entry.statement]),entry);
  }
  return [...result.values()];
}

/** Collect only stated charges; do not invent duty, tax, or freight for a silent supplier. */
export function unaccountedStandardCharge(basis:"DELIVERED"|"EX_WORKS"|"UNKNOWN",evidence:StandardChargeEvidence[]|undefined):string|null {
  const unproven=evidence?.find(entry=>entry.coverage==="NOT_PROVEN_INCLUDED" &&
    (entry.kind!=="STANDARD_FREIGHT" || basis==="DELIVERED"));
  if(!unproven)return null;
  const label=unproven.kind==="SUPPLIER_TAX"?"supplier tax":unproven.kind==="IMPORT_DUTY_OR_CUSTOMS"?"customs or import duties":"standard freight";
  return "The supplier states "+label+", but the full payable delivered price is not established.";
}
