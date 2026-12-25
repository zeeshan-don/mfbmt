/** A matching specification in a purchasing notice is not supplier capability. */
export function supplierSourcePurpose(url: string | null | undefined, text: string | null | undefined): "BUYER" | "REVIEW" | "OTHER" {
  const raw = (text ?? "").slice(0, 12_000).toLowerCase();
  const content = raw.replace(/[^a-z0-9]+/g, " ");
  let path = "";
  if (url) {
    try {
      const parsed = new URL(url);
      if (["http:", "https:"].includes(parsed.protocol)) path = decodeURIComponent(parsed.pathname).toLowerCase();
    } catch { /* Unparseable source URL contributes no signal. */ }
  }
  const buyerPath = /\/(?:e[-_ ]?tenders?|old[-_ ]?tenders?|archived?[-_ ]tenders?|tenders?[-_ ]archives?|tender[-_ ]notices?|notice[-_ ]inviting[-_ ]tenders?|bid[-_ ]notices?|bid[-_ ]awards?|vendor[-_ ]registration|procurement\/(?:notices|tenders|bids))(?=\/|\.|$)/i.test(path);
  const tenderPath = /\/(?:tenders?|bids?)(?=\/|\.|$)/i.test(path);
  const issuer = /\b(?:notice inviting tenders?|invitation (?:to|for) (?:bid|tender)|invites? (?:(?:online|sealed|competitive|technical|commercial|e) )*(?:bids|tenders)|bidders? (?:shall|must|are required to) submit|tender opening date|vendor registration (?:for|is mandatory)|bid award notice|bid (?:was|is) awarded|tender (?:was|is) awarded)\b/i.test(content);
  const procurementProcess = /\b(?:tender (?:no|number|id|document|closing|submission)|bid (?:security|opening|submission|closing)|earnest money deposit|pre bid meeting|eligible bidders|instructions to bidders|technical and commercial bids|purchase requisition|scope of supply)\b/i.test(content);
  const productPage = /\/(?:products?|catalog(?:ue)?s?|manufacturing|stock)(?=\/|\.|$)/i.test(path);
  const sellingLanguage = /\b(?:we (?:manufacture|stock|supply|distribute)|supplier and stockist|product catalog(?:ue)?|request a quote|get a quote)\b/i.test(content);
  if ((buyerPath && !(productPage && sellingLanguage)) || (issuer && (procurementProcess || tenderPath))) return "BUYER";
  // Older records may lack an excerpt. A generic multi-volume PDF is
  // not positive supplier capability without a catalogue path or sales text.
  const opaqueVolumePdf = /\/vol[._ -]*(?:[ivxlcdm]+|\d+)[._ -]+of[._ -]+(?:[ivxlcdm]+|\d+)(?:[._ -]|\.pdf$)/i.test(path) && /\.pdf$/i.test(path);
  if (opaqueVolumePdf && !productPage && !sellingLanguage) return "REVIEW";
  // A page-wide reference/comparison index, or a seller explicitly disavowing
  // the examples on this page, supplies no product attribution. Keep this
  // distinct from a product page merely referring to other goods or policies.
  const referenceIndex = /\b(?:technical |product |specification )?(?:comparison|reference) (?:index|table|chart|list|guide) (?:provided |intended |is )?for (?:technical )?reference only\b/i.test(content);
  const pageDisavowal = /\b(?:we|this (?:dealer|seller|supplier|distributor|manufacturer|company)) (?:do not|does not|don t|doesn t|cannot|can t) (?:sell|supply|offer|stock|manufacture|distribute) (?:these|the) (?:listed |illustrated |following )?(?:examples|items|products|goods)(?: (?:listed|shown|illustrated) (?:here|below|above)| (?:here|below|above))?\b/i.test(content);
  if (referenceIndex || pageDisavowal) return "REVIEW";
  if (buyerPath || issuer || (tenderPath && !productPage) || (procurementProcess && !productPage && !sellingLanguage)) return "REVIEW";
  return "OTHER";
}
