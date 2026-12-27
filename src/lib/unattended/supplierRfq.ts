import { evaluateFastenerReadiness } from "../fasteners/requirements";
import { parseFastenerSpecJson } from "../fasteners/spec";
import type { RfqOptionalQuestion, RfqPresentation } from "./rfqPresentation";
import { rfqRequirementLines, type RfqRequirement } from "./rfqRequirements";
import { withGasketRfqSpecification, type GasketRfqSnapshot } from "./gasketRfqPresentation";
import { safeNativeRfqTitle } from "./nativeRfqTitle";
import { formatRfqQuantity, hasUnambiguousRfqNominalContext, isBareRfqNominalSize, labelRfqNominalSizes } from "./rfqSpecs";

const provisionalFieldLabels = { material:"material", propertyClass:"strength grade", finish:"finish" } as const;
export type ProvisionalFastenerField = keyof typeof provisionalFieldLabels;

/** Scoped to real provisional types under an explicit owner-approval policy.
 * These are supplier proposals, not an inferred requirement or equivalence. */
export function provisionalFastenerQuoteFields(
  specJson: string | null | undefined, ownerApprovalWorkflow: boolean,
): ProvisionalFastenerField[] {
  if (!ownerApprovalWorkflow) return [];
  const spec = parseFastenerSpecJson(specJson);
  if (!spec?.type || spec.type === "OTHER") return [];
  const readiness = evaluateFastenerReadiness(spec);
  if (readiness.level !== "RFQ_WITH_CLARIFICATION" || !readiness.purchaseBlocked || !readiness.canQuote) return [];
  const fields = readiness.clarifications.map(({key})=>key).filter((key):key is ProvisionalFastenerField =>
    key === "material" || key === "propertyClass");
  return fields.length && spec.finish == null ? [...fields,"finish"] : fields;
}

export type SupplierRfq = {
  supplierName?: string | null;
  enquiryPublicRef: string;
  deliveryLocation?: string | null;
  deliveryDate?: Date | null;
  requestedDeliveryTimeframe?:string|null;
  requestedCurrency?: string | null;
  buyerRequirements?: readonly RfqRequirement[];
  lines: ReadonlyArray<{ lineNo: number; description: string; quantity: number; unit: string; gasketRfq?: GasketRfqSnapshot; exactRequestedQuantity?: number; provisionalQuoteFields?: readonly ProvisionalFastenerField[] }>;
  correlationToken: string;
  amendment: boolean;
  removedLineNos?: readonly number[];
  presentation?: RfqPresentation | null;
  /** Set only for freshly composed native RFQs with current source authority. */
  nativeContext?: { materialTitle: string | null };
};

const plain = (value: string | null | undefined) => (value ?? "").replace(/[\u0000-\u001f\u007f\s]+/g, " ").trim();
const unknownValue = /^(?:as stated|as specified|(?:as )?per (?:the )?rfq|to be confirmed|the required date|not (?:stated|specified|provided|available|set|known)|unknown|pending|tbc|tbd|n\/?a|none|null|undefined|[-–—]+)(?:\s*\([^)]*\))?[.!]?$/i;

function known(value: string | null | undefined): string | null {
  const cleaned = plain(value);
  return cleaned && !unknownValue.test(cleaned) ? cleaned : null;
}

/** Only use a requested currency if it is explicit in the current request.
 * Enquiry/account defaults and extracted guesses are not supplier terms. */
export function explicitSupplierQuoteCurrency(sourceText: string | null | undefined): string | null {
  const original = (sourceText ?? "").split(/^\s*(?:>|On .+ wrote:|[- ]*(?:Original Message|Forwarded message)\b)/im, 1)[0];
  const pattern = /\b(?:(?:please\s+)?(?:quote|price|bid)\s+(?:all\s+items\s+)?in\s+|(?:requested|quote|quotation|pricing)\s+currency\s*[:=]\s*)([A-Z]{3})\b/gi;
  const direct = /^\s*(?:please\s+)?(?:quote|price|bid)\s+([A-Z]{3})\s+(?=delivered\s+to\b)/gim;
  const values = [...original.matchAll(pattern), ...original.matchAll(direct)];
  const allowed = new Set(Intl.supportedValuesOf("currency"));
  const found = new Set<string>();
  for (const match of values) {
    const currency = match[1].toUpperCase();
    const after = original.slice((match.index ?? 0) + match[0].length);
    if (/^\s*(?:\/|or\b|and\b)\s*[A-Z]{3}\b/i.test(after)) return null;
    if (!allowed.has(currency)) return null;
    found.add(currency);
  }
  return found.size === 1 ? [...found][0] : null;
}

const questionWording: Record<RfqOptionalQuestion, string> = {
  MILL_CERTIFICATE: "If a material or mill test certificate is available, please confirm and include it.",
  COUNTRY_OF_ORIGIN: "Please state the country of origin for each item.",
  TECHNICAL_DATASHEET: "Please include the manufacturer’s technical datasheet where available.",
  ALTERNATIVE_OFFER: "If the specified item is unavailable, list any alternative separately and explain the differences.",
  PARTIAL_SUPPLY: "If the full quantity is unavailable, please state the quantity you can supply.",
};

function optionalQuestions(input: SupplierRfq): string[] {
  if (!input.lines.length || !input.presentation) return [];
  return [...new Set(input.presentation.optionalQuestions)]
    .filter((question) => {
      if (question === "TECHNICAL_DATASHEET" && input.buyerRequirements?.includes("datasheet")) return false;
      if (!Object.hasOwn(questionWording, question)) return false;
      if (question === "PARTIAL_SUPPLY") return input.lines.length > 1 || input.lines.some((line) => line.quantity > 1);
      if (question === "MILL_CERTIFICATE") return input.lines.some((line) =>
        /\b(?:steel|stainless|A(?:105|106|182|193|194|234|312|350|352|403|420)\w*|316L?)\b/i.test(line.description));
      return true;
    }).slice(0, 2).map((question) => questionWording[question]);
}

function greeting(supplierName: SupplierRfq["supplierName"]): string {
  const name = known(supplierName);
  const isWebsiteOrEmail = /[@/\\]|(?:\b[\w-]+\.)+[a-z]{2,}\b/i;
  if (!name || isWebsiteOrEmail.test(name) || !/\p{L}/u.test(name) || name.length > 90) return "Hello Sales Team,";
  return `Hello ${name} team,`;
}

const nominalValve = /^(?:VLV-(?:GATE|GLOBE|BALL|CHECK|BUTTERFLY)\b|(?:gate|globe|ball|check|butterfly) valve\b)/i;
const shorthandValve = /^VLV-(GATE|GLOBE|BALL|CHECK|BUTTERFLY)$/i;
const nominalSize = /\s*\(Size\s+(\d+(?:(?:[./-]| )\d+)*)\)$/i;

export function formatRfqSpecification(description: string): string {
  const cleaned = plain(description);
  if (!nominalValve.test(cleaned)) return labelRfqNominalSizes(cleaned);

  // Keep the original designation where it carries meaning. Only expand
  // well-known abbreviations in this valve family; no catalog enrichment.
  const sizeField = nominalSize.exec(cleaned);
  const size = sizeField && hasUnambiguousRfqNominalContext(cleaned) && isBareRfqNominalSize(sizeField[1])
    ? sizeField : null;
  const [product, ...specs] = (size ? cleaned.slice(0, size.index) : labelRfqNominalSizes(cleaned)).split(/\s*,\s*/);
  const shorthand = shorthandValve.exec(product);
  const valve = shorthand ? `${shorthand[1][0].toUpperCase()}${shorthand[1].slice(1).toLowerCase()} valve` : product;
  const details = specs.map((spec) => spec
    .replace(/^CL\s+(\d+)$/i, "Class $1")
    .replace(/^FLG-RF$/i, "Raised-face flanged ends (FLG-RF)")
    .replace(/^(API\s+\d[\w -]*(?:\/[^,]+)?)$/i, (value) => /^API\s+TRIM/i.test(value) ? value : `Standards: ${value}`)
    .replace(/^(API\s+TRIM\s+\S.*)$/i, "Trim: $1"));
  return [size ? `${valve}, NPS ${size[1]}` : valve, ...details].join("; ");
}

function escape(value: string): string {
  return value.replace(/[&<>"']/g, (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[char]!);
}

function formatDeliveryDate(date: Date | null | undefined): string | null {
  return date && Number.isFinite(date.valueOf())
    ? date.toLocaleDateString("en-GB", { day: "numeric", month: "long", year: "numeric", timeZone: "UTC" })
    : null;
}

function emailHtml(paragraphs: string[], rows: Array<{ lineNo: number; specification: string; quantity: string }>, terms: string[], requests: string[], reply: string, disclaimer?:string): string {
  const paragraphsHtml = (values: string[]) => values.map((value) => `<p>${escape(value)}</p>`).join("");
  const cellStyle = "padding:8px;text-align:left;vertical-align:top;border-bottom:1px solid #cfd6dc";
  const table = rows.length
    ? `<table style="width:100%;border-collapse:collapse"><thead><tr>${["Line", "Product and specification", "Quantity"].map((title) => `<th scope="col" style="${cellStyle};background:#f2f5f7">${title}</th>`).join("")}</tr></thead><tbody>${rows.map((row) => `<tr><td style="${cellStyle}">${row.lineNo}</td><td style="${cellStyle}">${escape(row.specification)}</td><td style="${cellStyle}">${escape(row.quantity)}</td></tr>`).join("")}</tbody></table>`
    : "";
  return `<div style="max-width:720px;font-family:Arial,sans-serif;font-size:15px;line-height:1.5;color:#202832">${paragraphsHtml(paragraphs)}${table}${paragraphsHtml(terms)}${requests.length ? `<p>Please include:</p><ul>${requests.map((request) => `<li>${escape(request)}</li>`).join("")}</ul>` : ""}${paragraphsHtml([reply])}<p>Kind regards,<br>Procurement</p>${disclaimer?paragraphsHtml([disclaimer]):""}</div>`;
}

/** Same canonical subject function at fresh render and independent review. */
export function nativeSupplierRfqSubject(reference:string,token:string,title:string|null,lineCount:number,amendment=false){
 const safeTitle=safeNativeRfqTitle(title,null);
 return `${amendment?"Amended RFQ":"RFQ"} ${plain(reference)}${safeTitle?" - "+safeTitle:""} - ${lineCount} ${lineCount===1?"Line Item":"Line Items"} [ARGUS-RFQ:${plain(token)}]`;
}
export function formatSupplierRfq(input: SupplierRfq): { subject: string; body: string; html: string } {
  const reference = plain(input.enquiryPublicRef);

  const rows = input.lines.map((line) => ({
    lineNo: line.lineNo,
    specification: withGasketRfqSpecification(input.nativeContext?labelRfqNominalSizes(plain(line.description)):formatRfqSpecification(line.description), line.gasketRfq),
    quantity: `${formatRfqQuantity(line.quantity, line.exactRequestedQuantity)} ${plain(line.unit)}`.trimEnd(),
  }));
  const exw = input.buyerRequirements?.includes("exw") === true;
  const requirementLines = rfqRequirementLines(input.buyerRequirements);
  const deliveryLocation = exw ? null : known(input.deliveryLocation);
  const deliveryDate = exw ? null : formatDeliveryDate(input.deliveryDate);
  const rawTimeframe=input.requestedDeliveryTimeframe?.trim()??"";
  const requestedTimeframe=!exw&&/^(?:in|within)\s+[1-9]\d{0,2}\s+(?:calendar\s+)?days$/i.test(rawTimeframe)?rawTimeframe:null;
  const presentation = input.presentation;
  const deliveryEmphasis = deliveryDate ?? (deliveryLocation && deliveryLocation.length <= 40 ? deliveryLocation : null);
  const emphasis = rows.length && presentation?.subjectEmphasis === "DELIVERY" && deliveryEmphasis
    ? `: delivery ${deliveryEmphasis}`
    : rows.length > 1 && presentation?.subjectEmphasis === "LINE_COUNT" ? `: ${rows.length} items` : "";
  const subject = input.nativeContext?nativeSupplierRfqSubject(reference,input.correlationToken,input.nativeContext.materialTitle,rows.length,input.amendment):`${input.amendment ? "Amended RFQ" : "RFQ"} ${reference}${emphasis} [ARGUS-RFQ:${plain(input.correlationToken)}]`;
  const currency = known(input.requestedCurrency)?.toUpperCase();
  const requestedCurrency = currency && /^[A-Z]{3}$/.test(currency) ? currency : null;
  const removed = input.removedLineNos?.length
    ? `No longer required: ${input.removedLineNos.length === 1 ? "line" : "lines"} ${input.removedLineNos.join(", ")}.`
    : null;

  const salutation = greeting(input.supplierName);
  const intro = input.amendment
    ? rows.length ? `Please update your quotation for RFQ ${reference} to reflect the changes below.`
      : `Please note this change to RFQ ${reference}.`
    : input.nativeContext
      ? `Please quote the following ${rows.length} ${rows.length===1?"line item":"line items"} (RFQ ${reference}).`
      : presentation?.introduction === "FORMAL"
      ? `Please provide a quotation for the ${rows.length === 1 ? "item" : "items"} below (RFQ ${reference}).`
      : presentation?.introduction === "DELIVERY_FOCUSED" && (deliveryDate || deliveryLocation)
        ? `Could you quote the ${rows.length === 1 ? "item" : "items"} below and confirm delivery availability for RFQ ${reference}?`
        : `Could you quote the ${rows.length === 1 ? "item" : "items"} below for RFQ ${reference}?`;
  const terms = [
    ...requirementLines,
    ...(rows.length ? [
    exw ? null : deliveryLocation ? `Delivery destination: ${deliveryLocation}` : "Delivery location is to be confirmed. Please quote supply only and state the collection point.",
    deliveryDate ? `Required delivery date: ${deliveryDate}` : null,
    requestedTimeframe ? `Buyer-requested delivery timeframe: ${requestedTimeframe} from the original request. Please confirm whether achievable.` : null,
    requestedCurrency ? `Requested quote currency: ${requestedCurrency}` : null,
    ].filter((value): value is string => value !== null) : []),
  ];
  const provisionalRequests = input.lines.flatMap((line) => {
    const labels = [...new Set(line.provisionalQuoteFields ?? [])]
      .filter(field=>Object.hasOwn(provisionalFieldLabels,field)).map(field=>provisionalFieldLabels[field]);
    return labels.length ? [
      "Line " + line.lineNo + ": Still to be confirmed: " + labels.join(", ") +
      ". For quotation only, state your proposed specifications for these fields separately. No substitution or order is authorized.",
    ] : [];
  });
  const requests = rows.length ? [
    deliveryLocation
      ? `Unit price ${requestedCurrency ? `in ${requestedCurrency}` : "and currency"}, with freight listed separately, quantity available, and standard lead time.`
      : `Unit price ${requestedCurrency ? `in ${requestedCurrency}` : "and currency"}, quantity available, and standard lead time.`,
    ...(deliveryLocation ? ["If express delivery is available, please state its lead time and separate cost per shipment."] : []),
    "Quote validity, minimum order or pack size if applicable, and any deviations from the specification.",
    ...provisionalRequests,
    ...optionalQuestions(input),
  ] : [];
  const reply = rows.length
    ? `Please reply to this email with the line ${rows.length === 1 ? "number" : "numbers"} and let us know if you cannot supply an item.`
    : "Please reply to confirm the change.";
  const textItems = rows.length ? ["Items to quote", ...rows.map((row) =>
    `Line ${row.lineNo} | ${row.specification} | Qty ${row.quantity}`)].join("\n") : null;
  if(input.nativeContext&&rows.length){
    // Ask for common quote information once; these are requests, not
    // inferred terms. Explicit source requirements above stay byte-for-byte
    // unchanged for the independent dispatch guard.
    const nativeQuestions=[
      `Quoted unit of measure, unit price ${requestedCurrency?`in ${requestedCurrency}`:"and currency"}, available quantity, minimum order quantity (MOQ) and pack size.`,
      "Manufacturer, country of origin, and standard lead time.",
      ...(deliveryLocation?["Freight and delivery cost separately; include express lead time and cost if offered."]:[]),
      exw?"Quotation validity date and payment terms.":"Quotation basis, validity date and payment terms.",
      `Available material certificates (MTC if applicable)${input.buyerRequirements?.includes("datasheet")?"":" and technical datasheets"}, and any specification deviations. If unavailable or offering an alternative, identify it separately.`,
    ];
    const provisional=new Map<string,number[]>();
    for(const line of input.lines){
      const fields=[...new Set(line.provisionalQuoteFields??[])].filter(f=>Object.hasOwn(provisionalFieldLabels,f)).map(f=>provisionalFieldLabels[f]);
      if(fields.length){const key=fields.join(", ");provisional.set(key,[...(provisional.get(key)??[]),line.lineNo]);}
    }
    for(const [fields,numbers] of provisional)nativeQuestions.push(`State proposed ${fields} separately for ${numbers.length===1?"line":"lines"} ${numbers.join(", ")}. Do not substitute stated specifications.`);
    const response="Please reply to this email, retaining the RFQ reference in the subject and the original line numbers. Mark items you cannot supply.";
    const disclaimer="This request is non-binding and does not constitute a purchase order.";
    const requestBlock=["Please include:",...nativeQuestions.map(r=>"- "+r)].join("\n");
    return {subject,body:[salutation,intro,textItems,removed,terms.length?terms.join("\n"):null,requestBlock,response,"Kind regards,\nProcurement",disclaimer].filter(Boolean).join("\n\n"),
      html:emailHtml([salutation,intro],rows,[...(removed?[removed]:[]),...terms],nativeQuestions,response,disclaimer)};
  }
  const requestText = requests.length ? ["Please include:", ...requests.map((request) => "- " + request)].join("\n") : null;

  return {
    subject,
    body: [salutation, intro, textItems, removed, terms.length ? terms.join("\n") : null, requestText, reply, "Kind regards,\nProcurement"]
      .filter(Boolean).join("\n\n"),
    html: emailHtml([salutation, intro], rows, [...(removed ? [removed] : []), ...terms], requests, reply),
  };
}
