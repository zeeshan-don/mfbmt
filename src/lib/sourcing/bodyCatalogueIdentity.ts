import { parseJson } from "../json";

type Cell = { address?: unknown; value?: unknown };
type BodyProof = { procurement?: {
  bodyVerification?: { method?: unknown; scope?: unknown; completeBody?: unknown; spans?: Array<{ from?: number; to?: number }> };
  roles?: Array<{ sourceDocumentId?: unknown; role?: unknown; decision?: unknown }>;
} };
type RowProof = { messageId?: unknown; procurementEvidence?: {
  sourceDocumentId?: unknown; rowNumber?: unknown;
  fields?: { description?: Cell; partNumber?: Cell }; otherFields?: { Manufacturer?: Cell };
} };

export type BodyCatalogueIdentity = { makerLabel: string; makers: string[]; partNumber: string };
const clean = (value: unknown) => typeof value === "string" ? value.replace(/\s+/g, " ").trim() : "";
const norm = (value: unknown) => clean(value).normalize("NFC").toLowerCase();
const inRow = (cell: Cell | undefined, row: number) => new RegExp("^column [1-9]\\d*, row " + row + "$", "i").test(clean(cell?.address));
const unprovenMaker = /\b(?:unknown|tbc|tba|various|generic|unspecified|equivalent|any|pending|to be confirmed|to be advised)\b/i;

/** A part number in an explicit manufacturer/part table is not optional catalogue prose. */
export function readBodyCatalogueIdentity(
  item: { description: string; sourceRef?: string | null; extractedJson?: string | null },
  enquiryJson: string | null | undefined,
): BodyCatalogueIdentity | null {
  const ref = /^Email body row ([1-9]\d*)$/i.exec(item.sourceRef ?? "");
  if (!ref || !enquiryJson || !item.extractedJson) return null;
  const row = Number(ref[1]);
  const evidence = parseJson<RowProof>(item.extractedJson, {});
  const p = evidence?.procurementEvidence;
  const verified = parseJson<BodyProof>(enquiryJson, {})?.procurement;
  const proof = verified?.bodyVerification;
  if (!p || p.rowNumber !== row || typeof p.sourceDocumentId !== "string" || !p.sourceDocumentId ||
      p.sourceDocumentId !== evidence.messageId ||
      proof?.method !== "original_body_cells" || proof.scope !== "source_body_rows_only" || proof.completeBody !== true ||
      !Array.isArray(proof.spans) || proof.spans.filter(s=>s?.from===row && typeof s.to==="number" && s.to>=row).length!==1 ||
      !Array.isArray(verified?.roles) || !verified.roles.some(r=>r?.sourceDocumentId===p.sourceDocumentId && r.role==="PROCUREMENT_DEMAND" && r.decision==="EXTRACT_ROWS") ||
      !inRow(p.fields?.description,row) || norm(p.fields?.description?.value) !== norm(item.description) ||
      !inRow(p.fields?.partNumber,row) || !inRow(p.otherFields?.Manufacturer,row)) return null;
  const makerLabel = clean(p.otherFields?.Manufacturer?.value);
  const partNumber = clean(p.fields?.partNumber?.value);
  if (!makerLabel || !/^(?=.{3,100}$)(?=.*\d)[a-z0-9][a-z0-9._/-]+$/i.test(partNumber) || /^0+$/.test(partNumber)) return null;
  const makers = makerLabel.split(/\s+(?:or|\/)\s+/i);
  // Ambiguous or pending maker must not broaden to any supplier's generic part.
  const valid = makers.length <= 3 && makers.every(maker=> /^[\p{L}\p{N}][\p{L}\p{N} .&()'-]{1,55}$/u.test(maker) && !unprovenMaker.test(maker));
  return { makerLabel, makers: valid ? makers : [], partNumber };
}

const regexEscape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const term = (text: string) => regexEscape(norm(text)).replace(/ /g,"[ \\t]+");

export function bodyCatalogueCapabilityMatches(identity: BodyCatalogueIdentity, observedProduct: string): boolean {
  if (!identity.makers.length) return false;
  const part = "(?<![\\p{L}\\p{N}._/-])" + term(identity.partNumber) +
    "(?![\\p{L}\\p{N}_/-]|[.][\\p{L}\\p{N}])";
  const separator = "[ \\t,:;|()]{1,20}";
  const makeLabel = "(?:manufacturer|maker|brand)[ \\t]*[:=][ \\t]*";
  const partLabel = "(?:(?:manufacturer[ \\t]+)?part(?:[ \\t]+(?:number|no\\.?))?|mfr\\.?[ \\t]*p/?n|mpn|p/?n|model|sku)[ \\t]*(?:[:=#][ \\t]*)?";
  return observedProduct.normalize("NFC").toLowerCase().split(/[\r\n]+/).some(line=>identity.makers.some(maker=>{
    const namedMaker="(?<![\\p{L}\\p{N}])"+term(maker)+"(?![\\p{L}\\p{N}])";
    // Require a direct syntactic link, not a nearby manufacturer elsewhere on the page.
    return new RegExp(namedMaker+separator+"(?:"+partLabel+")?"+part+"|"+part+separator+makeLabel+namedMaker,"u").test(line);
  }));
}
export function bodyCatalogueSearchQueries(identity: BodyCatalogueIdentity, country: string, limit: number): string[] {
  return identity.makers.map(maker => maker + ' "' + identity.partNumber + '" supplier ' + country).slice(0, Math.max(1,limit));
}