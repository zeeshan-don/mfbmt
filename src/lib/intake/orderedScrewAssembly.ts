import type { ItemDraft } from "../ai/extract";
import { ambiguousInlineAmountInterpretations } from "./orderQuantityNotation";

type PrimaryScrew = {
  kind: "SCREW";
  raw: string;
  materialLiteral: string | null;
  dimensionsLiteral: string;
  diameterMm: number;
  lengthMm: number;
  threadDesignationLiteral: string | null;
};
type Companion = { kind: "NUT" | "WASHER"; raw: string; sizeLiteral: string; materialLiteral: string | null };

export type OrderedScrewAssemblyProof = Readonly<{
  rowNumber: number;
  rawRow: string;
  description: string;
  quantity: number | null;
  quantityLiteral: string;
  quantityInterpretations: readonly number[];
  quantityIssue: "quantity_notation_ambiguous" | null;
  quantityNotationBasis: "current_english_whole_count_grouping" | null;
  quantityNotationCue: string | null;
  unit: "set";
  unitLiteral: string;
  primary: Readonly<PrimaryScrew>;
  companions: readonly [Readonly<Companion>, Readonly<Companion>];
}>;

const greeting = /^(?:dear|hello|hi)(?:\s+[\p{L}][\p{L} .'-]{0,42})?[,:.!]?$/iu;
const signoff = /^(?:thanks(?:\s*(?:&|and)\s*regards)?|thank you|(?:best|kind)\s+regards)[,.!]?$/i;
const quotation = /^(?:please|kindly)\s+(?:(?:give|send|provide)\s+(?:us\s+)?(?:your\s+)?(?:the\s+)?(?:best\s+)?(?:prices?|a\s+quote|quote|quotation)\s+(?:for|on)\s+(?:the\s+)?(?:(?:following|below)\s+items?|items?\s+below)|quote(?:\s+(?:(?:for\s+)?(?:the\s+)?(?:(?:following|below)\s+items?|items?\s+below)|(?:your\s+)?best\s+prices?\s+for\s+(?:the\s+)?(?:following|below)\s+items?))?)(?:\s+(?:asap|as soon as possible))?[.:!]?$/i;
// A bounded actually written English quote clause, not a guess from the
// sender's name, company, tenant region, subject or catalogue product words.
// A bare "Kindly quote" supplies intent but not enough notation context.
const scopedEnglishCountRequest = /\b(?:(?:following|below)\s+items?|items?\s+below)\b/i;
const consistentAsciiGroups = /^[1-9]\d{0,2}(?:,\d{3}){1,4}$/;
// Dotted three-place tokens on the same bounded row have a competing
// separator shape. Dimensions never establish an order-count convention.
const competingSeparator = /(?<!\d)\d{1,3}\.\d{3}(?!\d)/;
const terminalAmount = /^(.+?\S)\s+[-–—]\s+((?:[1-9]\d{0,2}(?:,\d{3}){1,4}|[1-9]\d{0,14}))\s+(sets?)\.?$/i;
const primaryScrew = /^(?:(SS\s*(?:304L?|316L?))\s+)?screws?\s*[,;]?\s*((M)?\s*(\d{1,3}(?:\.\d{1,3})?)(?:\s*mm)?\s*[x×]\s*(\d{1,4}(?:\.\d{1,3})?)\s*mm)$/i;
const hardware = /^(?:(SS\s*(?:304L?|316L?))\s+)?(M\s*[1-9]\d{0,2}(?:\.\d{1,3})?)\s+(nuts?|washers?)$/i;

function corporateContactCard(lines: readonly string[]): boolean {
  // Do not treat "thanks" alone as permission to discard everything after it.
  // This narrow flat form is the plain representation of a phone-and-logo
  // signature widget. Unknown lines, however plausible, keep the proof closed.
  if (lines.length < 8 || lines.length > 15) return false;
  const [name, department, mobileLabel, telephoneLabel, mobile, telephone, ...links] = lines;
  const person = /^\p{Lu}[\p{L}.'’-]{1,29}(?:\s+\p{Lu}[\p{L}.'’-]{1,29}){0,3}$/u;
  const division = /^(?:(?:[\p{L}][\p{L}& .'-]{0,44})\s+)?department$/iu;
  const phone = /^\+\d{1,3}(?:[ -]\d{1,4}){2,6}$/;
  if (!person.test(name) || !division.test(department) || !/^m:\s*$/i.test(mobileLabel) ||
      !/^t:\s*$/i.test(telephoneLabel) || !phone.test(mobile) || !phone.test(telephone) ||
      [mobile, telephone].some(value => !/^\d{8,15}$/.test(value.replace(/\D/g,"")))) return false;

  const rootCaption = /^(?:www\.)?([a-z0-9-]+(?:\.[a-z0-9-]+)+)<https:\/\/(?:www\.)?([a-z0-9-]+(?:\.[a-z0-9-]+)+)\/?>$/i;
  const link = /^\[cid:image\d{1,5}\.(?:png|jpe?g|gif)@[a-z0-9.]{4,60}\]<https:\/\/([a-z0-9-]+(?:\.[a-z0-9-]+)+)(?:(\/[a-z0-9_.-]+){1,2})?\/?>$/i;
  const captions = links.map(line => rootCaption.exec(line)).filter(result => result != null);
  if (captions.length !== 1 || captions[0][1].toLowerCase() !== captions[0][2].toLowerCase()) return false;
  const origin = captions[0][1].toLowerCase();
  let brandIcon = false;
  for (const entry of links) {
    if (rootCaption.test(entry)) continue;
    const icon = link.exec(entry);
    if (!icon) return false;
    const host = icon[1].toLowerCase().replace(/^www\./,"");
    if (host === origin && !icon[2]) {
      brandIcon = true;
      continue;
    }
    // Only flat profile links in wholly matched decorative CID lines. None
    // is visited or makes a product, supplier, or locale claim.
    if (!/^(?:facebook\.com|instagram\.com|twitter\.com|x\.com|linkedin\.com)$/.test(host) || !icon[2]) return false;
  }
  return brandIcon;
}


function readCompanion(raw: string): Companion | null {
  const m = hardware.exec(raw);
  if (!m) return null;
  return {
    kind: /^nut/i.test(m[3]) ? "NUT" : "WASHER",
    raw, sizeLiteral: m[2],
    materialLiteral: m[1] ?? null,
  };
}

/**
 * One physically bounded current order. Calling code still has to prove
 * original authored inbound scope and absence of attachment/line ambiguity.
 * Unknown prose, footer material, extra rows and competing requests never
 * disappear behind this proof. Numeric proof is independent of row proof.
 */
export function proveOrderedScrewAssemblyBody(body: string): OrderedScrewAssemblyProof | null {
  if (!body || body.length > 1400) return null;
  const rows = body.split(/\r?\n/).map((raw,index)=>({text:raw.trim(),rowNumber:index+1})).filter(row=>row.text);
  if (rows.length < 2 || rows.length > 19) return null;
  if (greeting.test(rows[0].text)) rows.shift();
  if (!rows.length || !quotation.test(rows[0].text)) return null;
  const requestClause=rows.shift()!.text;
  if (rows.length > 1) {
    if (!signoff.test(rows[1].text) || (rows.length > 2 && !corporateContactCard(rows.slice(2).map(row=>row.text)))) return null;
    rows.splice(1);
  }
  if (rows.length !== 1) return null;
  const row=rows[0], amount=terminalAmount.exec(row.text);
  if (!amount) return null;
  const [,description,quantityLiteral,unitLiteral]=amount;
  const roles=description.split(/\s*,?\s+\bwith\b\s+/i);
  if (roles.length !== 2) return null;
  const [main,accessories]=roles;
  const screw=primaryScrew.exec(main.trim());
  if (!screw || !(Number(screw[4])>0) || !(Number(screw[5])>0)) return null;
  const children=accessories.split(/\s*,?\s+and\s+/i);
  if (children.length!==2) return null;
  const first=readCompanion(children[0].trim()), second=readCompanion(children[1].trim());
  if (!first || !second || first.kind===second.kind) return null;

  const separated=quantityLiteral.includes(",");
  const contextProvesGrouping=separated && consistentAsciiGroups.test(quantityLiteral) &&
    scopedEnglishCountRequest.test(requestClause) && !competingSeparator.test(description);
  const unresolved=separated && !contextProvesGrouping;
  const quantity=unresolved ? null : Number(contextProvesGrouping ? quantityLiteral.replace(/,/g,"") : quantityLiteral);
  if (quantity!==null && (!Number.isSafeInteger(quantity)||quantity<=0)) return null;
  return {
    rowNumber:row.rowNumber,rawRow:row.text,description,quantity,quantityLiteral,unit:"set",unitLiteral,
    quantityIssue:unresolved ? "quantity_notation_ambiguous" : null,
    quantityNotationBasis:contextProvesGrouping ? "current_english_whole_count_grouping" : null,
    quantityNotationCue:contextProvesGrouping ? requestClause : null,
    quantityInterpretations:unresolved
      ? ambiguousInlineAmountInterpretations(quantityLiteral+" "+unitLiteral,"set")
      : [],
    primary:{
      kind:"SCREW",raw:main.trim(),materialLiteral:screw[1]??null,dimensionsLiteral:screw[2],
      diameterMm:Number(screw[4]),lengthMm:Number(screw[5]),
      threadDesignationLiteral:screw[3] ? screw[3]+screw[4] : null,
    },
    companions:[first,second],
  };
}

/** One assembly draft; component facts are source evidence, not child orders
 * or a generic fastener snapshot that would borrow a companion's M-size. */
export function orderedScrewAssemblyDraft(proof: OrderedScrewAssemblyProof, sourceRef: string): ItemDraft {
  const {primary,companions,quantity,quantityLiteral,quantityIssue,rawRow,unitLiteral}=proof;
  const nut=companions.find(part=>part.kind==="NUT")!;
  const washer=companions.find(part=>part.kind==="WASHER")!;
  const compatibilityFlag="assembly_exact_supplier_verification_required";
  return {
    description:proof.description,quantity,unit:proof.unit,sourceRef,category:"Industrial Fasteners",
    size:null,material:null,grade:null,standard:null,pressureRating:null,fastenerSpec:undefined,industrialSpec:null,
    confidence:{description:1,quantity:quantity===null?0:1,unit:1},
    missingFields:quantity===null?["quantity"]:[],
    clarificationQuestion:null,
    rowReview:{
      flags:[compatibilityFlag,...(quantityIssue?[quantityIssue]:[])],
      reasons:["Confirm the exact screw and included components with the supplier before automatic matching or purchase.",
        ...(quantityIssue?["The written order-count convention was not established; no order quantity has been chosen."]:[])],
      unsure:true,
    },
    otherSpecs:{
      assemblyKind:"SCREW_NUT_WASHER_SET",primaryScrewSource:primary.raw,
      primaryScrewDimensions:primary.dimensionsLiteral,primaryScrewDiameterMm:String(primary.diameterMm),primaryScrewLengthMm:String(primary.lengthMm),
      ...(primary.threadDesignationLiteral?{primaryScrewThreadDesignation:primary.threadDesignationLiteral}:{}),
      ...(primary.materialLiteral?{primaryScrewMaterial:primary.materialLiteral}:{}),
      includedNut:nut.raw,includedNutSize:nut.sizeLiteral,...(nut.materialLiteral?{includedNutMaterial:nut.materialLiteral}:{}),
      includedWasher:washer.raw,includedWasherSize:washer.sizeLiteral,...(washer.materialLiteral?{includedWasherMaterial:washer.materialLiteral}:{}),
      orderedQuantityAsWritten:quantityLiteral,orderedUnitAsWritten:unitLiteral,
      ...(proof.quantityNotationBasis?{orderQuantityNotationBasis:proof.quantityNotationBasis}:{}),
      ...(proof.quantityInterpretations.length?{orderQuantityInterpretations:proof.quantityInterpretations.join(" / ")}:{}),
    },
    evidence:[
      {field:"description",value:proof.description,sourceRef,quote:rawRow},
      {field:"orderedQuantityAsWritten",value:quantityLiteral,sourceRef,quote:rawRow},
      {field:"unit",value:unitLiteral,sourceRef,quote:rawRow},
      ...(quantity!==null?[{field:"quantity",value:String(quantity),sourceRef,quote:rawRow}]:[]),
      ...(proof.quantityNotationBasis&&proof.quantityNotationCue?[{
        field:"quantityNotationBasis",value:proof.quantityNotationBasis,sourceRef:"Email body",quote:proof.quantityNotationCue,
      }]:[]),
      {field:"primaryScrewDimensions",value:primary.dimensionsLiteral,sourceRef,quote:primary.raw},
      {field:"includedNut",value:nut.raw,sourceRef,quote:nut.raw},
      {field:"includedWasher",value:washer.raw,sourceRef,quote:washer.raw},
      ...(primary.materialLiteral?[{field:"primaryScrewMaterial",value:primary.materialLiteral,sourceRef,quote:primary.raw}]:[]),
    ],
  };
}
