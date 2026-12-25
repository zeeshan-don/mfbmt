/** Source-only valve attribute fixes for common spreadsheet shorthand. */
function isWorkbookValveShorthand(description: string): boolean {
  const familyAndEnd = /^\s*(?:(?:GATE|GLOBE|BALL|CHECK|CHK)[\s,-]+(?:FLG|FLANGED|WAF|WAFER|SW|BW)|(?:DUAL|LIFT)[\s,-]+(?:PLATE[\s,-]+)?(?:CHK|CHECK)[\s,-]+(?:WAF|WAFER|FLG|FLANGED))\b/i;
  const design = /\b(?:API[\s-]*(?:(?:STD|SPEC)[\s.-]*)?(?:600|602|594|608|609|6D)|ISO[\s-]*(?:17292|15761)|ASME[\s-]+B16\s*\.\s*34)\b/i;
  return familyAndEnd.test(description) && design.test(description);
}

export function isValveDescription(description: string): boolean {
  return /\b(?:valves?|vlv)\b/i.test(description) || isWorkbookValveShorthand(description);
}

/** Classify only explicit source-row family shorthand or an anchored valve name. */
export function valveTypeFromLine(description: string): string | null {
  if (isValveDescription(description) &&
      /^\s*(?:(?:DUAL|LIFT)[\s,-]+(?:PLATE[\s,-]+)?)?(?:CHK|CHECK)(?=[\s,-]+(?:WAF(?:ER)?|FLG|FLANGED|VALVE)\b)/i.test(description)) return "check";
  const family = /^\s*(?:(?:valve|vlv)[\s,-]+)?(gate|ball|globe|check|butterfly|needle|plug|diaphragm|safety|relief)\b/i.exec(description)?.[1];
  if (family && isValveDescription(description)) return family.toLowerCase();
  const named = new Set([...description.matchAll(/\b(gate|ball|globe|check|butterfly|needle|plug|diaphragm|safety|relief)\s+valves?\b/gi)]
    .map((match) => match[1].toLowerCase()));
  return named.size === 1 ? [...named][0] : null;
}

/** Expand the product prefix for search; never alter the original RFQ description. */
export function expandWorkbookValvePrefix(description: string): string {
  if (!isWorkbookValveShorthand(description)) return description;
  return description.replace(/^(\s*)(?:(DUAL|LIFT)[\s,-]+(?:PLATE[\s,-]+)?)?(GATE|GLOBE|BALL|CHK|CHECK)[\s,-]+(FLG|FLANGED|WAF|WAFER|SW|BW)\b/i,
    (_, whitespace: string, pattern: string | undefined, kind: string, end: string) => {
      const type = /^(?:CHK|CHECK)$/i.test(kind) ? "check" : kind.toLowerCase();
      const design = /^DUAL$/i.test(pattern ?? "") ? "dual plate " : /^LIFT$/i.test(pattern ?? "") ? "lift " : "";
      const connection = /^(?:WAF|WAFER)$/i.test(end) ? "wafer " : /^(?:FLG|FLANGED)$/i.test(end) ? "flanged " : /^SW$/i.test(end) ? "socket weld " : "butt weld ";
      return whitespace + design + connection + type + " valve";
    });
}

/** Multiple operation modes in one line are not inferred as a single value. */
export function valveOperationFromLine(description: string): string | null {
  const matches: Array<[RegExp, string]> = [
    [/\bhand[\s-]*wheel\b/i, "Handwheel"],
    [/\blever(?:[\s-]*operat(?:ed|ion)\b|[\s-]+op\b\.?)/i, "Lever"],
    [/\bpneumatic(?:ally)?\s*(?:operat(?:ed|ion)|actuat(?:or|ed|ion))\b/i, "Pneumatic"],
    [/\b(?:electric(?:ally)?|motor)\s*[- ]?\s*(?:operat(?:ed|ion)|actuat(?:or|ed|ion))\b/i, "Electric"],
  ];
  // A negated, optional or explicitly undetermined operator is not a buyer-stated mode.
  const uncertain = /\b(?:not|no|without|excluding|optional|possibly|alternative(?:ly)?|tbd|to be confirmed)\s+(?:(?:an?|the|with)\s+)?(?:lever|hand[ -]?wheel|electric|motor|pneumatic)\b|\b(?:lever(?:[\s-]+(?:op\.?|operated))?|hand[ -]?wheel|pneumatic(?:ally)?[ -]+actuated|motor[ -]+operated)\s*(?:\(\s*)?(?:optional|tbd|if required|to be confirmed)\b/i;
  if(uncertain.test(description))return null;
  const operations = matches.filter(([pattern]) => pattern.test(description));
  return operations.length === 1 ? operations[0][1] : null;
}

/** 150 LBS in a valve specification means a pressure class, not 150 psi.
 * Weight/quantity wording and ambiguous multiple classes are never converted. */
export function valvePoundPressureClass(description: string, unit?: string | null): string | null {
  if (!isValveDescription(description) || /^(?:lbs?\.?|pounds?)$/i.test(unit?.trim() ?? "")) return null;
  const classes = new Set<string>();
  for (const m of description.matchAll(/\b(150|300|400|600|800|900|1500|2500)\s*lbs?\.?(?=$|[^a-z0-9])/gi)) {
    const i = m.index ?? 0;
    const before = description.slice(Math.max(0, i - 35), i);
    const after = description.slice(i + m[0].length, i + m[0].length + 35);
    if (/\b(?:gross(?:\s+weight)?|net(?:\s+weight)?|weighs?|weight|mass|shipping|shipment|packing|quantity|qty|total(?:\s+weight)?)\s*(?:of|is|approximately|approx\.?)?\s*[:=,-]?\s*$/i.test(before) ||
        /^\s*(?:(?:\/|per\s+)(?:unit|piece|valve)\b|\b(?:weight|gross|net|each|of\s+valves?|shipping|packing|total)\b)/i.test(after) ||
        /\b(?:PSI|PSIG)\s*$/i.test(before)) continue;
    classes.add(m[1]);
  }
  return classes.size === 1 ? "CLASS" + [...classes][0] : null;
}

/** Only replace trim-derived material when the source separately labels the
 * body and gives a single precise ASTM A351 cast grade. */
export function explicitA351ValveBody(description: string): { material: "A351"; grade: string } | null {
  if (!isValveDescription(description)) return null;
  const trim = /\b(?:trim[\s,:=/-]*(?:AISI[\s-]*)?(?:SS[\s-]*)?316L|(?:AISI[\s-]*)?(?:SS[\s-]*)?316L[\s,:=/-]*(?:for\s+)?trim)\b/i.exec(description);
  const ballInternals = !trim && isWorkbookValveShorthand(description) && /^\s*BALL[\s,-]+(?:FLG|FLANGED|SW|BW)\b/i.test(description)
    ? /\bAISI[\s-]*316L\s+BALL\b[\s,:;=\-/\u2010-\u2015]*(?:SEATS?\s*[:=-]?\s*PTFE|PTFE\s+SEATS?)\b/i.exec(description)
    : null;
  const component = trim || ballInternals;
  if (!component) return null;
  const labelled = [...description.matchAll(/\bbody(?:\s+material)?[\s,:=/-]*(?:(?:ASTM|ASME)\s+)?S?A[\s-]*351[\s.,-]*(?:GR(?:ADE)?[.\s-]*)?(CF[\s-]*[38]\s*M)\b|\b(?:(?:ASTM|ASME)\s+)?S?A[\s-]*351[\s.,-]*(?:GR(?:ADE)?[.\s-]*)?(CF[\s-]*[38]\s*M)\s+(?:valve\s+)?body\b/gi)]
    .map((m) => (m[1] ?? m[2]).toUpperCase().replace(/[\s-]+/g, ""));
  const prefix = description.slice(0, component.index);
  if (ballInternals && /\bS?A[\s-]*351\b/i.test(description.slice(component.index))) return null;
  const upstream = isWorkbookValveShorthand(description)
    ? [...prefix.matchAll(/\b(?:(?:ASTM|ASME)\s+)?S?A[\s-]*351[\s.,-]*(?:GR(?:ADE)?[.\s-]*)?(CF[\s-]*[38]\s*M)\b/gi)]
      .map((m) => m[1].toUpperCase().replace(/[\s-]+/g, ""))
    : [];
  const grades = new Set([...labelled, ...upstream]);
  return grades.size === 1 ? { material: "A351", grade: "A351 " + [...grades][0] } : null;
}
