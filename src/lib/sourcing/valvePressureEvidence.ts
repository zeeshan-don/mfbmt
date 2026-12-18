import { isValveDescription, valvePoundPressureClass } from "../catalog/valveIntake";
export type ValvePressureEvidence = "MATCH" | "MISMATCH" | "UNCONFIRMED";
const values = "2500|1500|900|800|600|400|300|150";
const explicit = new RegExp("\\b(?:pressure\\s+)?(?:class|cl\\.?)\\s*[-:=]?\\s*("+values+")\\b|\\b("+values+")\\s*(?:#|lbs?\\.?)(?=$|[^a-z0-9])","gi");
const typed = new RegExp("^(?:(?:pressure\\s+)?(?:class|cl\\.?)\\s*[-:=]?\\s*)?("+values+")(?:\\s*(?:#|lbs?\\.?))?$","i");
const alternative = new RegExp("^\\s*(?:[/,–—-]|to\\b|or\\b|and\\b)\\s*(?:"+values+")\\b","i");
const weightBefore = /\b(?:weight|weighs?|gross|net|mass|shipping|packing|shipment|quantity|qty|total|psi|psig)\s*(?:is|of|approximately|approx\.?)?\s*[:=,-]?\s*$/i;
const weightAfter = /^\s*(?:(?:\/|per\s+)(?:unit|piece|valve)\b|(?:weight|gross|net|each|of\s+valves?|shipping|packing|total)\b)/i;
function labelledClasses(text: string, checkScope = false): { classes: Set<string>; scopedAlternatives: boolean } {
  const classes = new Set<string>();
  let scopedAlternatives = false;
  for (const match of text.matchAll(explicit)) {
    const index = match.index ?? 0, before = text.slice(Math.max(0,index-35),index), after = text.slice(index+match[0].length,index+match[0].length+35);
    if (weightBefore.test(before) || weightAfter.test(after) || /^\s*(?:psi|psig|bar)\b/i.test(after)) continue;
    if (checkScope) {
      const nearbyProduct = [...before.matchAll(/\b(valves?|vlv|(?:pipe\s+)?flanges?|gaskets?|pipes?|fittings?)\b/gi)].pop()?.[1];
      if (nearbyProduct && !/^(?:valves?|vlv)$/i.test(nearbyProduct) || /^\s*(?:rated\s+)?(?:pipe\s+)?(?:flanges?|gaskets?|pipes?|fittings?)\b/i.test(after)) {
        scopedAlternatives = true;
        continue;
      }
    }
    if (alternative.test(after)) scopedAlternatives = true;
    classes.add(match[1] ?? match[2]);
  }
  return { classes, scopedAlternatives };
}
export function valvePressureNeedsConfirmation(input: { requestedDescription: string; requestedPressure?: string | null; offeredEvidence: string }): boolean {
  if (!isValveDescription(input.requestedDescription)) return false;
  const hasRequestedClass = Boolean(input.requestedPressure?.trim().match(typed) ||
    valvePoundPressureClass(input.requestedDescription) || labelledClasses(input.requestedDescription).classes.size > 0);
  return hasRequestedClass && compareValvePressureEvidence(input) === "UNCONFIRMED";
}

/** Compare only documented valve pressure class. Never translate PSI or infer class from bare numbers in page text. */
export function compareValvePressureEvidence(input: { requestedDescription: string; requestedPressure?: string | null; offeredEvidence: string }): ValvePressureEvidence {
  if (!isValveDescription(input.requestedDescription)) return "UNCONFIRMED";
  const evidence = input.offeredEvidence.slice(0,12000);
  if (!isValveDescription(evidence)) return "UNCONFIRMED";
  const requested = labelledClasses(input.requestedDescription);
  const rawPressure = input.requestedPressure?.trim();
  const typedClass = rawPressure?.match(typed)?.[1];
  if (rawPressure && !typedClass) return "UNCONFIRMED";
  const intake = valvePoundPressureClass(input.requestedDescription);
  if (intake) requested.classes.add(intake.replace(/^CLASS/,""));
  if (typedClass) requested.classes.add(typedClass);
  if (requested.scopedAlternatives || requested.classes.size !== 1) return "UNCONFIRMED";
  const offered = labelledClasses(evidence,true);
  // A catalogue with multiple pressure ratings/scopes does not prove applicability to this exact valve.
  if (offered.scopedAlternatives || offered.classes.size !== 1) return "UNCONFIRMED";
  return offered.classes.values().next().value === requested.classes.values().next().value ? "MATCH" : "MISMATCH";
}
