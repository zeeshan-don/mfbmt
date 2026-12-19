import type { ItemDraft, SourceDocument } from "../ai/extract";

type ResolvedSource = { excerpts: string[]; exactRow: boolean };

function normalized(value: string) {
  return value.normalize("NFKC").toLowerCase().replace(/\s+/g, " ").trim();
}

export function legacyOriginalExcerpt(
  item: ItemDraft,
  sources: SourceDocument[],
  body: string,
): string {
  const ref = item.sourceEvidence?.rowRef ?? item.sourceRef ?? "";
  const quote = normalized(item.sourceEvidence?.originalDescription ?? item.description);
  if (quote.length < 5) return "";
  let resolved: ResolvedSource | null;
  const email = /^Email body(?: table ([1-9]\d*))?(?: row ([1-9]\d*))?$/i.exec(ref);
  if (email) {
    const lines = body.split(/\r?\n/);
    const tables = sources.find((doc) => doc.filename === "Email body")?.tables ?? [];
    const selected = email[1] ? tables.slice(Number(email[1]) - 1, Number(email[1])) : tables;
    const tableRows = selected.flatMap((table) => table.rows.filter((row) => !email[2] || row.rowNumber === Number(email[2]))
      .map((row) => row.cells.join(" | ")));
    resolved = email[1] || (email[2] && tables.length)
      ? { excerpts: tableRows, exactRow: false }
      : email[2]
        ? { excerpts: [lines[Number(email[2]) - 1] ?? ""], exactRow: true }
        : { excerpts: [...lines, ...tableRows], exactRow: false };
  } else {
    const matched = sources.filter(({ filename }) => ref === filename || ref.startsWith(`${filename} `));
    if (matched.length !== 1) return "";
    resolved = resolveDocument(matched[0], ref.slice(matched[0].filename.length).trim());
  }
  if (!resolved) return "";
  const supporting = [...new Set(resolved.excerpts.filter((line) => normalized(line).includes(quote)))];
  // Do not collapse repeated text at a broad locator: which physical row it means is unknown.
  const matches = resolved.exactRow ? supporting : resolved.excerpts.filter((line) => normalized(line).includes(quote));
  return matches.length === 1 ? matches[0].slice(0, 1800) : "";
}

function resolveDocument(source: SourceDocument, locator: string): ResolvedSource | null {
  const pageRef = /^(?:·\s*)?page ([1-9]\d*)(?: \(OCR\))?(?: row ([1-9]\d*))?$/i.exec(locator);
  const image = /^image(?: row ([1-9]\d*))?$/i.exec(locator);
  const sheet = /^(?:·\s*|sheet\s+)(.+?) row ([1-9]\d*)$/i.exec(locator);
  const plainRow = /^row ([1-9]\d*)$/i.exec(locator);
  if (pageRef) {
    const page = Number(pageRef[1]);
    const pageText = source.pages?.find((entry) => entry.page === page)?.text;
    const tables = (source.tables ?? []).filter((table) => table.page === page);
    if (pageRef[2]) {
      const row = Number(pageRef[2]);
      return { excerpts: tables.flatMap((table) => table.rows.filter((entry) => entry.rowNumber === row)
        .map((entry) => entry.cells.join(" | "))), exactRow: false };
    }
    return { excerpts: (pageText ?? (page === 1 && source.pageCount === 1 ? source.text : "")).split(/\r?\n/), exactRow: false };
  }
  if (sheet || plainRow) {
    const sheetName = sheet?.[1].replace(/^"(.*)"$/, "$1");
    const rowNo = Number(sheet?.[2] ?? plainRow?.[1]);
    const rows = (source.tables ?? []).filter((table) => !sheetName || table.sheet === sheetName)
      .flatMap((table) => table.rows.filter((row) => row.rowNumber === rowNo).map((row) => row.cells.join(" | ")));
    return { excerpts: rows, exactRow: false };
  }
  // An image locator cannot be used to search a different page of its attachment.
  if (image && source.kind === "image" && !image[1]) {
    return { excerpts: source.text.split(/\r?\n/), exactRow: false };
  }
  if (!locator && source.kind !== "excel" && (source.pageCount ?? source.pages?.length ?? 0) <= 1) {
    return { excerpts: source.text.split(/\r?\n/), exactRow: false };
  }
  return null;
}
