type Conflict = {field: "lengthMm" | "grade"; reason: string};

const hexBolt = "(?:hex(?:agonal)?(?:\\s+head)?\\s+bolts?|bolts?\\s*[,;: -]+\\s*hex(?:agonal)?(?:\\s+head)?)";
const metricSize = "(\\d+(?:\\.\\d+)?)";
const ownBolt = new RegExp("^\\s*" + hexBolt + "[\\s,;:-]+M\\s*" + metricSize + "(?!\\d)", "i");
const compactBoltLength = "\\b" + hexBolt + "[\\s,;:-]+M\\s*" + metricSize +
  "\\s*(?:[x×*]|,)\\s*" + metricSize + "\\s*mm\\b";

function boltLengths(description: string, note: string): number[] {
  const identity = description.match(ownBolt);
  // Do not attribute the size of a component in a set to the whole item
  // or compare an overall length with a separately labeled thread length.
  if (!identity || /\b(?:assembly|ass[ey]?[my]?|set[s]?|kit[s]?|nut[s]?|washer[s]?)\b|[+]|\b\d+[nw]\b/i.test(description + " " + note)) return [];
  const diameter = Number(identity[1]);
  return [...new Set([
    ...[...description.matchAll(new RegExp(compactBoltLength, "gi")), ...note.matchAll(new RegExp(compactBoltLength, "gi"))]
      .filter(match => Number(match[1]) === diameter).map(match => Number(match[2])),
    ...[...note.matchAll(/\boverall\s*length\s*[:=]?\s*(\d+(?:\.\d+)?)\s*mm\b/gi)].map(match => Number(match[1])),
  ].filter(value => Number.isFinite(value) && value > 0))].sort((a, b) => a - b);
}

// Restrict comparisons to labels for the same, single washer. The pasted
// data can join the grade value to the following MATERIAL label.
const washer = /^\s*(?:(?:flat|plain|spring)\s+washers?\b|washers?\b|wshr\b)/i;
const gradeToken = "(\\d{1,2}(?:\\.\\d{1,2})?[A-Z]?)";
const gradeEnd = "(?=[\\s,;:/.)]|$|MATERIAL\\b|SPECIFICATION\\b)";
function washerGrades(description: string, note: string): string[] {
  if (!washer.test(description) || /\b(?:assembl(?:y|ies)|set[s]?|kits?|bolt[s]?|nut[s]?|seat[s]?)\b/i.test(description + " " + note))
    return [];
  const labeled = new RegExp("\\b(?:grade|property\\s+class|gr\\.)\\s*[:=]?\\s*(?:cl(?:ass)?\\s*\\.?\\s*)?" + gradeToken + gradeEnd, "gi");
  const compact = new RegExp("\\bM\\d+(?:\\.\\d+)?\\s*GR\\.?\\s*" + gradeToken + gradeEnd, "gi");
  const source = description + "\n" + note;
  return [...new Set([...source.matchAll(labeled), ...source.matchAll(compact)].map(match => match[1].toUpperCase()))];
}

/** Detect conflicts only within one source-bound row; a note never supplies
 * values to another row. This only withholds a suspect normalization and
 * never promotes a note to a new order quantity or to commercial readiness. */
export function indexedBodyNoteConflicts(description: string, sourceNote: string): Conflict[] {
  const note = sourceNote.replace(/\s+/g, " ").trim();
  if (!note || /\b(?:formerly|previous(?:ly)?|obsolete|replaces?|supersedes?|reference only|sample only|old length|not required|do not quote)\b/i.test(note))
    return [];
  const lengths = boltLengths(description, note);
  const grades = washerGrades(description, note);
  const conflicts: Conflict[] = [];
  if (lengths.length > 1) conflicts.push({
    field: "lengthMm",
    reason: "This row states different overall bolt lengths: " + lengths.map(value => value + " mm").join(" and ") + ". Confirm the intended length before sourcing.",
  });
  if (grades.length > 1) conflicts.push({
    field: "grade",
    reason: "This row gives different washer grade markings: " + grades.join(" and ") + ". Confirm the intended grade before sourcing.",
  });
  return conflicts;
}

/** Compare only repeated explicit overall-length labels in a single authored
 * bolt description. Never compare thread/shoulder lengths, other parts, or
 * dimensions carried in from another line or historical request. */
export function authoredBoltDescriptionConflict(description:string):Conflict[] {
  if(!ownBolt.test(description) || /\b(?:assembl(?:y|ies)|ass[ey]?[my]?|sets?|kits?|nuts?|washers?|studs?|spacers?|sleeves?|pins?|shoulders?|alternat(?:e|ive)s?|options?|either|or|previous(?:ly)?|formerly|supersedes?|replaces?|reference|historical|obsolete|packaging|range|maximum|minimum|max|min|not required|do not quote)\b|[+]|\b\d+[nw]\b/i.test(description))return [];
  const diameters=[...description.matchAll(/\bM\s*(\d+(?:\.\d+)?)(?=\s*[,;:x*×]|\s|$)/gi)].map(m=>Number(m[1]));
  if(new Set(diameters).size!==1)return [];
  const lengths=[...new Set([...description.matchAll(/\boverall\s+length\s*[:=]?\s*(\d+(?:\.\d+)?)\s*mm\b/gi)].map(m=>Number(m[1])).filter(v=>v>0&&Number.isFinite(v)))].sort((a,b)=>a-b);
  if(lengths.length<2)return [];
  return [{field:"lengthMm",reason:"The buyer's description gives different overall bolt lengths: "+lengths.map(v=>v+" mm").join(" and ")+". No length was selected."}];
}
