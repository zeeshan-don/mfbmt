import { cataloguedStudAnchor, statedAnchorDesignation } from "../fasteners/spec";

const typed=(s:string)=>Boolean(cataloguedStudAnchor(s)||statedAnchorDesignation(s));
// Normalize layout only. Part punctuation, style, family and digit boundaries matter.
const key=(s:string)=>s.normalize("NFC").toLowerCase()
  .replace(/\bpart\s*(?:no\.?|number)\s*[:#]?\s*|\bp\/n\s*[:#]?\s*/gi,"part no ")
  .replace(/\bm\s*(\d+(?:\.\d+)?)\s*[x×]\s*(\d+(?:\.\d+)?)\s*mm\b/gi,"m$1 x $2 mm")
  .replace(/\s*,\s*/g," ").replace(/\s+/g," ").trim();

/** False for a close-looking but different model. No dimension, finish, brand
 * or part can be assembled from adjacent rows or an unverified search snippet. */
export function anchorCapabilityMismatch(description:string,observed:string,listingTitle?:string|null):string|null {
  if (!typed(description)) return null;
  const reason="Catalogue lead; the exact anchor designation and size must appear together on the supplier's product listing.";
  const required=key(description);
  if (listingTitle && typed(listingTitle.trim()) && key(listingTitle)!==required) return reason;
  const matched=observed.split(/[\r\n]+/).some(line=>{
    if (/\b(?:not|discontinued|unavailable|obsolete|replaced|alternative|equivalent|compatible|instead|reference\s+only|out\s+of\s+stock)\b/i.test(line)) return false;
    const candidate=key(line);
    if (!candidate.startsWith(required)) return false;
    const tail=candidate.slice(required.length);
    return !tail || /^(?:[.;]\s*(?:$|[a-z])|\s+(?:available|availability|request|contact|price|lead\s+time|in\s+stock)\b)/i.test(tail);
  });
  return matched?null:reason;
}
