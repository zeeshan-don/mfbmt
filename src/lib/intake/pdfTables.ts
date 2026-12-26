import type { PDFPage } from "mupdf";
import type { ExtractedTable } from "./documents-core";

type Rule = { axis: number; start: number; end: number };
type Line = { x: number; y: number; text: string };
type Matrix = ReturnType<PDFPage["getTransform"]>;
const tolerance = 1.25;
const near = (a: number, b: number) => Math.abs(a - b) <= tolerance;
const captionPattern = /^table\s+([\d.]+[a-z]?)\s*[-–.:]?\s+\S/i;

function collectRules(page: PDFPage, pdf: typeof import("mupdf")) {
  const horizontal: Rule[] = [];
  const vertical: Rule[] = [];
  const add = (x1: number, y1: number, x2: number, y2: number) => {
    if (horizontal.length + vertical.length >= 4_000) return;
    if (near(y1, y2) && Math.abs(x2 - x1) >= 8) {
      horizontal.push({ axis: (y1 + y2) / 2, start: Math.min(x1, x2), end: Math.max(x1, x2) });
    }
    if (near(x1, x2) && Math.abs(y2 - y1) >= 5) {
      vertical.push({ axis: (x1 + x2) / 2, start: Math.min(y1, y2), end: Math.max(y1, y2) });
    }
  };
  // Read painted paths from page content streams. MuPDF supplies the page
  // transform and decoded bytes, without exposing borrowed drawing-device pointers.
  const pageObject = page.getObject();
  const contents = pageObject.get("Contents");
  const streams: string[] = [];
  let bytes = 0;
  try {
    const read = (entry: typeof contents) => {
      if (!entry.isStream()) return;
      const buffer = entry.readStream();
      try {
        bytes += buffer.getLength();
        if (bytes <= 8_000_000) streams.push(buffer.asString());
      } finally {
        buffer.destroy();
      }
    };
    if (contents.isArray()) {
      for (let index = 0; index < contents.length && bytes <= 8_000_000; index += 1) {
        const entry = contents.get(index);
        try { read(entry); } finally { entry.destroy(); }
      }
    } else read(contents);
  } finally {
    contents.destroy();
    pageObject.destroy();
  }
  if (bytes > 8_000_000) return { horizontal, vertical, limited: true };

  type Point = [number, number];
  const matrices: Matrix[] = [];
  let matrix = page.getTransform();
  const transform = (x: number, y: number): Point =>
    [x * matrix[0] + y * matrix[2] + matrix[4], x * matrix[1] + y * matrix[3] + matrix[5]];
  const args: number[] = [];
  let path: Point[][] = [];
  let inText = false;
  let limited = false;
  const source = streams.join("\n");
  const tokenizer = /%[^\r\n]*|<[\da-f\s]*>|\/[^\s<>\[\](){}%/]+|[^\s<>\[\](){}%/]+|[<>\[\](){}]/gi;
  for (let match = tokenizer.exec(source); match; match = tokenizer.exec(source)) {
    const token = match[0];
    if (token.startsWith("%")) continue;
    if (token === "(") {
      let depth = 1;
      while (depth && tokenizer.lastIndex < source.length) {
        const c = source[tokenizer.lastIndex++];
        if (c === "\\") tokenizer.lastIndex += 1;
        if (c === "(") depth += 1;
        if (c === ")") depth -= 1;
      }
      args.length = 0;
      continue;
    }
    if (token === "BT") inText = true;
    if (token === "ET") inText = false;
    if (inText) continue;
    if (token === "BI") { limited = true; break; }
    if (/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)$/.test(token)) {
      if (args.length === 6) args.shift();
      args.push(Number(token));
      continue;
    }
    const current = path.at(-1);
    switch (token) {
      case "q":
        matrices.push(matrix);
        break;
      case "Q":
        matrix = matrices.pop() ?? page.getTransform();
        break;
      case "cm":
        if (args.length === 6) matrix = pdf.Matrix.concat(args as Matrix, matrix);
        break;
      case "m":
        if (args.length === 2) path.push([transform(args[0], args[1])]);
        break;
      case "l":
        if (args.length === 2) current?.push(transform(args[0], args[1]));
        break;
      case "h":
        if (current?.length) current.push(current[0]);
        break;
      case "re":
        if (args.length === 4) {
          const [x, y, w, h] = args;
          const start = transform(x, y);
          path.push([start, transform(x + w, y), transform(x + w, y + h), transform(x, y + h), start]);
        }
        break;
      case "c": case "v": case "y":
        // A curved path supplies no reliable straight table rules.
        path = [];
        break;
      case "s": case "S": case "b": case "B": case "b*": case "B*":
        for (const points of path) {
          for (let index = 1; index < points.length; index += 1) add(...points[index - 1], ...points[index]);
          if (/^[sb]/.test(token) && points.length > 1) add(...points.at(-1)!, ...points[0]);
        }
        path = [];
        break;
      case "f": case "F": case "f*":
        for (const points of path) {
          if (points.length < 4 || points.length > 5) continue;
          const xs = points.map(([x]) => x);
          const ys = points.map(([, y]) => y);
          add(Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys));
        }
        path = [];
        break;
      case "n":
        path = [];
        break;
    }
    args.length = 0;
    if (horizontal.length + vertical.length >= 4_000) { limited = true; break; }
  }
  return { horizontal, vertical, limited };
}

function groupRules(rules: Rule[]): Array<{ axis: number; ranges: Rule[] }> {
  const groups: Array<{ axis: number; ranges: Rule[] }> = [];
  for (const rule of rules.sort((a, b) => a.axis - b.axis || a.start - b.start)) {
    let group = groups.at(-1);
    if (!group || !near(group.axis, rule.axis)) {
      group = { axis: rule.axis, ranges: [] };
      groups.push(group);
    }
    group.ranges.push(rule);
  }
  for (const group of groups) {
    const merged: Rule[] = [];
    for (const rule of group.ranges.sort((a, b) => a.start - b.start)) {
      const previous = merged.at(-1);
      if (previous && rule.start <= previous.end + tolerance * 2) previous.end = Math.max(previous.end, rule.end);
      else merged.push({ ...rule });
    }
    group.ranges = merged;
  }
  return groups;
}

const covers = (group: { ranges: Rule[] }, start: number, end: number) =>
  group.ranges.some((rule) => rule.start <= start + tolerance * 2 && rule.end >= end - tolerance * 2);

/** Extract visible ruled grids. Uncertain regions stay linked to their original page. */
export function readPdfTables(page: PDFPage, pdf: typeof import("mupdf"), layoutJson: string, pageNumber: number, allowSingleDataRow = false) {
  const layout = JSON.parse(layoutJson) as { blocks: Array<{ lines?: Line[] }> };
  const lines = layout.blocks.flatMap((block) => block.lines ?? []).filter((line) => line.text.trim());
  const captions = lines.filter((line) => captionPattern.test(line.text.trim()) && !/\.{3,}\s*\d+\s*$/.test(line.text));
  // Restrict drawing commands to likely table pages. Ordinary paragraph pages
  // and full-page engineering graphics still retain their native text and original.
  const aligned = new Set<number>();
  const baselines = new Map<number, number>();
  for (const line of lines) {
    const key = Math.round(line.y / 2);
    const previous = baselines.get(key);
    if (previous == null) baselines.set(key, line.x);
    else if (Math.abs(previous - line.x) > 35) aligned.add(key);
  }
  // Strict, bounded supplier quote readers may present a ruled header and one data row.
  // Permit only the drawing inspection, never relax the complete grid proof below.
  if (!captions.length && aligned.size < (allowSingleDataRow ? 2 : 3)) return { tables: [], needsReview: false };

  const rules = collectRules(page, pdf);
  const horizontal = groupRules(rules.horizontal);
  const vertical = groupRules(rules.vertical);
  const tables: ExtractedTable[] = [];
  const matched = new Set<Line>();
  const regions: Array<{ left: number; right: number; top: number; bottom: number }> = [];
  let needsReview = rules.limited;
  for (const top of horizontal) {
    for (const range of top.ranges) {
      const { start: left, end: right } = range;
      if (right - left < 45 || regions.some((region) => top.axis >= region.top - tolerance &&
        top.axis < region.bottom - tolerance && left >= region.left - 3 && right <= region.right + 3)) continue;
      const inside = vertical.filter(({ axis }) => axis >= left - 3 && axis <= right + 3);
      const first = inside[0];
      const last = inside.at(-1);
      if (inside.length < 3 || !near(first.axis, left) || !last || !near(last.axis, right)) continue;
      const bottom = Math.min(
        first.ranges.find((rule) => rule.start <= top.axis + 3 && rule.end > top.axis + 10)?.end ?? top.axis,
        last.ranges.find((rule) => rule.start <= top.axis + 3 && rule.end > top.axis + 10)?.end ?? top.axis,
      );
      const edge = horizontal.find((row) => near(row.axis, bottom) && covers(row, left, right));
      if (!edge) continue;
      const xs = inside.filter((col) => col.ranges.some((rule) => rule.end > top.axis + 3 && rule.start < edge.axis - 3));
      const ys = horizontal.filter((row) => row.axis >= top.axis && row.axis <= edge.axis &&
        row.ranges.some((rule) => rule.start >= left - 3 && rule.end <= right + 3));
      if (xs.length < 3 || ys.length < 3 || xs.length * ys.length > 4_000) continue;
      const bounds = { left, right, top: top.axis, bottom: edge.axis };
      const contents = ys.slice(1).map(() => xs.slice(1).map(() => [] as Line[]));
      for (const line of lines) {
        if (line.x < left - 1 || line.x > right || line.y <= top.axis || line.y >= edge.axis) continue;
        const row = ys.findIndex(({ axis }) => axis >= line.y) - 1;
        const column = xs.findIndex(({ axis }) => axis > line.x + 0.5) - 1;
        contents[row]?.[column]?.push(line);
      }
      const values = contents.map((row) => row.map((cell) => cell
        .sort((a, b) => a.y - b.y || a.x - b.x).map((line) => line.text.trim()).join("\n")));
      if (values.filter((row) => row.some(Boolean)).length < 2 ||
          xs.slice(1).filter((_, column) => values.some((row) => row[column])).length < 2) continue;
      const merged = (row: number) => xs.slice(1, -1).some((col) => !covers(col, ys[row].axis, ys[row + 1].axis));
      const headerEnd = ys.slice(1).findIndex((row) => covers(row, left, right)) + 1;
      const header = values[0].map((_, col) => values.slice(0, headerEnd).map((row) => row[col]).filter(Boolean).join("\n"));
      // Only one literal line outside this ruled area, physically above the
      // top rail and within its horizontal span. The consumer independently
      // decides whether the line is safe to treat as a heading and reconciles
      // every original page token against the table and that exact line.
      const outside=lines.filter(l=>l.x<bounds.left-1||l.x>bounds.right||l.y<=bounds.top||l.y>=bounds.bottom);
      const h=outside.length===1?outside[0]:null;
      const isolatedLeadingLine=h&&Number.isFinite(h.x)&&Number.isFinite(h.y)&&h.x>=bounds.left-1&&h.x<=bounds.right&&h.y<bounds.top-2&&bounds.top-h.y<=120?{text:h.text.trim(),x:h.x,y:h.y}:undefined;
      const caption = captions.filter((line) => line.y < top.axis && top.axis - line.y < 75)
        .sort((a, b) => b.y - a.y)[0];
      if (caption) matched.add(caption);
      const complex = values.some((_, row) => merged(row) || (row >= headerEnd && !covers(ys[row], left, right)));
      needsReview ||= complex;
      regions.push(bounds);
      tables.push({
        id: `pdf:${pageNumber}:${tables.length + 1}`, source: "PDF", page: pageNumber,
        sheet: null, slide: null, header, units: [], confidence: complex ? "MEDIUM" : "HIGH",
        rows: values.slice(headerEnd).map((cells, index) => ({
          rowNumber: headerEnd + index + 1, cells,
          ...(merged(headerEnd + index) ? { merged: true } : {}),
        })),
        pdf: { bounds, tableNumber: caption?.text.trim().match(captionPattern)?.[1] ?? null,
          title: caption?.text.trim() ?? null, ...(isolatedLeadingLine?{isolatedLeadingLine}:{}), headerRows: values.slice(0, headerEnd) },
      });
    }
  }
  for (const table of tables) {
    if (!table.pdf) continue;
    const bounds = table.pdf.bounds;
    const next = regions.filter((region) => region.top > bounds.bottom).reduce((top, region) => Math.min(top, region.top), Infinity);
    const notes = lines.filter((line) => line.y > bounds.bottom && line.y < Math.min(next, bounds.bottom + 100) &&
      /^(?:table\s+)?notes?\s*(?:\d+\s*)?[:.\-–]/i.test(line.text.trim()));
    if (notes.length) table.pdf.notes = notes.sort((a, b) => a.y - b.y).map((line) => line.text.trim());
  }
  return { tables, needsReview: needsReview || captions.some((caption) => !matched.has(caption)) };
}
