import { createHash } from "node:crypto";

type Box = { left: number; top: number; width: number; height: number };
type Word = Box & { text: string; score: number };
type Pass = { width: number; height: number; words: Word[] };
type Row = { row: number; description: string; quantityLiteral: string; unitLiteral: string; bounds: Box };
type Read = { width: number; height: number; rows: Row[] };
export type VisualTableOcrProfile = "sparse-lanczos" | "sparse-lanczos-binarized" | "native-card-auto" | "native-card-block";
export type VisualTableAttachmentRole = "BUYER_RFQ_DEMAND_TABLE" | "ISSUED_QUOTE" | "UNKNOWN";
export type VisualTableOcrPass = { profile: VisualTableOcrProfile; tsv: string };
export type VisualTableEvidence =
  | { status: "held"; reason: "UNVERIFIED_DEMAND_ROLE" | "UNPROVEN_TABLE_LAYOUT" | "READS_DISAGREE" }
  | { status: "evidence-only"; sourceSha256: string; profiles: VisualTableOcrProfile[]; rows: Row[] };
type UnassignedReadContext = "CURRENT_BUYER_REQUEST" | "ISSUED_QUOTE" | "UNKNOWN";
type OriginalImageReceipt = {
  sha256: string;
  byteLength: number;
  width: number;
  height: number;
  originalFrameCount: number | null;
};
export type UnassignedVisualTableEvidence =
  | { status: "held"; reason: "UNVERIFIED_CONTEXT" | "SOURCE_INTEGRITY_UNPROVEN" | "UNPROVEN_TABLE_LAYOUT" | "READS_DISAGREE" }
  | {
      status: "unassigned";
      assignment: "UNVERIFIED";
      eligibleForSourcing: false;
      sourceSha256: string;
      profiles: VisualTableOcrProfile[];
      rows: Row[];
    };

/**
 * Standalone OCR spike: row-scoped observations, not ready procurement items.
 * Caller must prove attachment role against the current buyer-authored envelope,
 * never from the presence of a table. No offer, purchase, dispatch or worker
 * side effects occur here. The two passes vary preprocessing, not OCR model.
 */
const MAX_TSV = 1_000_000;
const MAX_WORDS = 1600;
const UNIT = /^(?:NOS|NO|PC|PCS|EA|EACH|SET|SETS|PACK|PACKS|PAC|PAIR|PAIRS|ROL|ROLL|ROLLS|KG|L|LTR|M|MTR|MTRS|FT)$/i;
const AMOUNT = /^(?:[1-9]\d{0,8}|[1-9]\d{0,2}(?:,\d{3}){1,2}|0)(?:\.\d{1,4})?$/;
const HEADER_DESC = /^(?:description|specification|specifications|itemdescription)$/;
const HEADER_QTY = /^(?:qty|quantity|quantities)$/;
const HEADER_UNIT = /^(?:uom|unit|units)$/;
const HEADER_SEPARATION = /^(?:required|delivery|date|project|reference|code|part|material|remarks|note|notes|plant)$/;
const HEADER_OFFER = /^(?:price|rate|amount|total|currency|cost|discount)$/;

const right = (box: Box) => box.left + box.width;
const bottom = (box: Box) => box.top + box.height;
const cx = (box: Box) => box.left + box.width / 2;
const cy = (box: Box) => box.top + box.height / 2;
const label = (text: string) => text.toLowerCase().replace(/[^a-z]/g, "");
const median = (values: number[]) => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)] ?? 0;
const textOf = (words: Word[]) => words.slice().sort((a, b) => a.left - b.left).map((word) => word.text).join(" ");

function readTsv(tsv: string): Pass | null {
  if (!tsv || tsv.length > MAX_TSV) return null;
  const lines = tsv.trim().split(/\r?\n/);
  if (lines[0] === "level\tpage_num\tblock_num\tpar_num\tline_num\tword_num\tleft\ttop\twidth\theight\tconf\ttext") lines.shift();
  if (!/^1\t1\t0\t0\t0\t0\t/.test(lines[0] ?? "")) return null;
  let width = 0;
  let height = 0;
  const words: Word[] = [];
  for (const line of lines) {
    const fields = line.split("\t");
    if (fields.length < 11 || fields[1] !== "1") return null;
    if (fields[0] !== "1" && fields[0] !== "5") continue;
    const [left, top, w, h] = fields.slice(6, 10).map(Number);
    if (![left, top, w, h].every(Number.isSafeInteger) || left < 0 || top < 0 || w < 1 || h < 1) return null;
    if (fields[0] === "1") {
      if (width || left || top || w > 6000 || h > 6000 || w * h > 16_000_000) return null;
      width = w;
      height = h;
      continue;
    }
    const text = fields[11]?.trim();
    if (!text) continue;
    if (!width || left + w > width || top + h > height || words.length >= MAX_WORDS || fields.length !== 12 || text.length > 125) return null;
    words.push({ left, top, width: w, height: h, text, score: Number(fields[10]) });
  }
  return width && height && words.length ? { width, height, words } : null;
}

function collate(words: Word[], height: number): Word[][] {
  const lines: Word[][] = [];
  for (const word of words.slice().sort((a, b) => cy(a) - cy(b) || a.left - b.left)) {
    const last = lines.at(-1);
    if (!last || Math.abs(cy(last[0]!) - cy(word)) > height * 0.52) lines.push([word]);
    else last.push(word);
  }
  return lines.map((line) => line.sort((a, b) => a.left - b.left));
}

function union(words: Word[], width: number, height: number): Box {
  const left = Math.min(...words.map((word) => word.left));
  const top = Math.min(...words.map((word) => word.top));
  const r = Math.max(...words.map(right));
  const b = Math.max(...words.map(bottom));
  return { left: left / width, top: top / height, width: (r - left) / width, height: (b - top) / height };
}

function readTable(tsv: string): Read | null {
  const pass = readTsv(tsv);
  if (!pass) return null;
  const h = median(pass.words.map((word) => word.height));
  if (h < 4) return null;
  const lines = collate(pass.words, h);
  const heads = lines.filter((line) => line.some((word) => HEADER_DESC.test(label(word.text))) && line.some((word) => HEADER_QTY.test(label(word.text))));
  if (heads.length !== 1) return null;
  const header = heads[0]!;
  if (header.some((word) => HEADER_OFFER.test(label(word.text)))) return null;
  const descs = header.filter((word) => HEADER_DESC.test(label(word.text)));
  const qtys = header.filter((word) => HEADER_QTY.test(label(word.text)));
  const units = header.filter((word) => HEADER_UNIT.test(label(word.text)));
  if (descs.length !== 1 || qtys.length !== 1 || units.length > 1) return null;
  const desc = descs[0]!;
  const qty = qtys[0]!;
  const unit = units[0];
  if (qty.left < right(desc) + h * 2 || (unit && unit.left < right(desc) + h)) return null;
  const firstAmountHeader = Math.min(qty.left, unit?.left ?? qty.left);
  const descStart = desc.left - h * 0.85;
  const nextHeader = header.find((word) => word.left > right(desc) && word.left < firstAmountHeader && HEADER_SEPARATION.test(label(word.text)));
  const descEnd = (nextHeader?.left ?? firstAmountHeader) - h * (nextHeader ? 0.18 : 1.65);
  const rightHeader = header.find((word) => word.left > right(qty) && HEADER_SEPARATION.test(label(word.text)));
  const qtyStart = qty.left - h * (unit && unit.left < qty.left ? 0.55 : 1.8);
  const qtyEnd = Math.min(rightHeader?.left ?? pass.width, unit && unit.left > qty.left ? unit.left : pass.width) - h * 0.10;
  if (descEnd <= descStart || qtyEnd <= qtyStart || descEnd >= qtyEnd) return null;
  const body = lines.slice(lines.indexOf(header) + 1);
  const group: { description: Word[][]; amounts: [Word, Word]; anchor: number }[] = [];
  for (const line of body) {
    const description = line.filter((word) => cx(word) >= descStart && cx(word) < descEnd);
    const candidateUnits = line.filter((word) => cx(word) >= descEnd + h * 0.3 && cx(word) < Math.min(qtyEnd + h * 4.8, rightHeader?.left ?? pass.width) && UNIT.test(word.text));
    const numbers = line.filter((word) => cx(word) >= qtyStart && cx(word) < qtyEnd && AMOUNT.test(word.text));
    if (numbers.length || candidateUnits.length) {
      if (numbers.length !== 1 || candidateUnits.length !== 1 || !description.length) return null;
      const amount = numbers[0]!;
      const uom = candidateUnits[0]!;
      const unitDistance = Math.abs(cx(amount) - cx(uom));
      const value = Number(amount.text.replace(/,/g, ""));
      if (unitDistance < h * 0.5 || unitDistance > h * 6.5 || !Number.isFinite(value) || value <= 0) return null;
      if (unit && Math.abs(cx(uom) - cx(unit)) > h * 2.0) return null;
      if (!description.some((word) => /[A-Za-z]/.test(word.text))) return null;
      group.push({ description: [description], amounts: [amount, uom], anchor: cy(amount) });
    } else if (description.length) {
      const previous = group.at(-1);
      // Continuation rows must remain in the original description column.
      if (!previous || line.some((word) => cx(word) >= descEnd) || previous.description.length >= 5 ||
          cy(description[0]!) - previous.anchor > h * 5.5) return null;
      previous.description.push(description);
    } else if (line.some((word) => cx(word) >= qtyStart)) {
      // Neither free-floating quantity-like rows nor footers can silently drop.
      return null;
    }
  }
  if (group.length < 2 || group.length > 60) return null;
  const quantityRight = median(group.map(({ amounts }) => right(amounts[0])));
  const unitCenter = median(group.map(({ amounts }) => cx(amounts[1])));
  if (group.some(({ amounts }) => Math.abs(right(amounts[0]) - quantityRight) > h * 1.15 || Math.abs(cx(amounts[1]) - unitCenter) > h * 1.4)) return null;
  const rows = group.map(({ description, amounts }, i) => ({
    row: i + 1,
    description: description.map(textOf).join(" "),
    quantityLiteral: amounts[0].text,
    unitLiteral: amounts[1].text,
    bounds: union(description.flat().concat(amounts), pass.width, pass.height),
  }));
  return { width: pass.width, height: pass.height, rows };
}

function samePosition(a: Box, b: Box): boolean {
  const within = (x: number, y: number, epsilon: number) => Math.abs(x - y) <= epsilon;
  return within(a.left, b.left, 0.032) && within(a.top, b.top, 0.024) && within(right(a), right(b), 0.032) && within(bottom(a), bottom(b), 0.028);
}

export function evaluateVisualTableEvidence(
  original: Uint8Array,
  role: VisualTableAttachmentRole,
  passes: readonly VisualTableOcrPass[],
): VisualTableEvidence {
  if (role !== "BUYER_RFQ_DEMAND_TABLE") return { status: "held", reason: "UNVERIFIED_DEMAND_ROLE" };
  return compareVisualTableReads(original, passes);
}

/**
 * Local-only rehearsal for an attested, retained, intact PNG whose row role is
 * unknown. The receipt must come from strict original-byte frame inspection
 * after decoding, not metadata about a normalized first-frame render. Confirm
 * the mail context independently; a table never proves its own buyer role.
 * Bounds are fractions of the normalized OCR rendition, not raw pixel units.
 */
export function evaluateUnassignedVisualTableEvidence(input: {
  mode: "local-ocr-rehearsal";
  context: UnassignedReadContext;
  original: Uint8Array;
  receipt: OriginalImageReceipt;
  passes: readonly VisualTableOcrPass[];
}): UnassignedVisualTableEvidence {
  if (input.mode !== "local-ocr-rehearsal" || input.context !== "CURRENT_BUYER_REQUEST") {
    return { status: "held", reason: "UNVERIFIED_CONTEXT" };
  }
  const { original, receipt } = input;
  if (original.length < 33 || original.length > 20_000_000 || receipt.originalFrameCount !== 1 ||
      receipt.byteLength !== original.length || createHash("sha256").update(original).digest("hex") !== receipt.sha256) {
    return { status: "held", reason: "SOURCE_INTEGRITY_UNPROVEN" };
  }
  // Bind the external decode receipt to the original PNG bytes as well as the
  // digest. Its strict frame count remains a required independent input.
  const png = Buffer.from(original.buffer, original.byteOffset, original.byteLength);
  const pngSignature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  if (!png.subarray(0, 8).equals(pngSignature) || png.readUInt32BE(8) !== 13 || png.toString("ascii", 12, 16) !== "IHDR" ||
      !receipt.width || !receipt.height || png.readUInt32BE(16) !== receipt.width || png.readUInt32BE(20) !== receipt.height ||
      png.readUInt32BE(png.length - 12) !== 0 || png.toString("ascii", png.length - 8, png.length - 4) !== "IEND") {
    return { status: "held", reason: "SOURCE_INTEGRITY_UNPROVEN" };
  }
  const compared = compareVisualTableReads(original, input.passes);
  if (compared.status === "held") return { status: "held", reason: compared.reason };
  return {
    status: "unassigned",
    assignment: "UNVERIFIED",
    eligibleForSourcing: false,
    sourceSha256: compared.sourceSha256,
    profiles: compared.profiles,
    rows: compared.rows,
  };
}

function compareVisualTableReads(
  original: Uint8Array,
  passes: readonly VisualTableOcrPass[],
): Exclude<VisualTableEvidence, { status: "held" }> | { status: "held"; reason: "UNPROVEN_TABLE_LAYOUT" | "READS_DISAGREE" } {
  if (!original.length || original.byteLength > 20_000_000 || passes.length !== 2 ||
      passes[0]?.profile !== "sparse-lanczos" || passes[1]?.profile !== "sparse-lanczos-binarized") {
    return { status: "held", reason: "UNPROVEN_TABLE_LAYOUT" };
  }
  if (passes[0].tsv === passes[1].tsv) return { status: "held", reason: "UNPROVEN_TABLE_LAYOUT" };
  const a = readTable(passes[0].tsv);
  const b = readTable(passes[1].tsv);
  if (!a || !b) return { status: "held", reason: "UNPROVEN_TABLE_LAYOUT" };
  if (a.width !== b.width || a.height !== b.height || a.rows.length !== b.rows.length ||
      a.rows.some((row, i) => {
        const other = b.rows[i]!;
        return row.description !== other.description || row.quantityLiteral !== other.quantityLiteral || row.unitLiteral !== other.unitLiteral ||
          !samePosition(row.bounds, other.bounds);
      })) return { status: "held", reason: "READS_DISAGREE" };
  return { status: "evidence-only", sourceSha256: createHash("sha256").update(original).digest("hex"), profiles: passes.map((pass) => pass.profile), rows: a.rows };
}


// Activated buyer tables require all visible OCR rows, not a promising subset.
// Each physical row is consecutive and agrees with a separately stated count in
// the current buyer's message. Exactly four labelled columns, single-line cells.
export function readOrderedVisualCells(passes:readonly VisualTableOcrPass[], count:number|null,width:number,height:number,scale=4) {
  if(!Number.isInteger(scale*4)||scale<1||scale>4||(count!==null&&(!Number.isInteger(count)||count<1||count>30))||passes.length!==2||
     passes[0]?.profile!=="sparse-lanczos"||passes[1]?.profile!=="sparse-lanczos-binarized"||
     passes[0].tsv===passes[1].tsv) return null;
  const read=(p:VisualTableOcrPass)=>{
    const pass=readTsv(p.tsv);
    if(!pass||pass.width!==Math.round(width*scale)||pass.height!==Math.round(height*scale)||pass.words.some(w=>!Number.isFinite(w.score)||w.score<88))return null;
    const h=median(pass.words.map(w=>w.height));
    if(h<8)return null;
    const lines=collate(pass.words,h);
    const [header,...body]=lines;
    if(!header||header.length!==4||body.length<1||body.length>30||(count!==null && body.length!==count)||
      !/^(line|item|no|sr|serial)$/i.test(label(header[0].text))||!HEADER_DESC.test(label(header[1].text))||
      !HEADER_QTY.test(label(header[2].text))||!HEADER_UNIT.test(label(header[3].text))||
      header.some((w,i)=>i>0&&w.left-right(header[i-1])<h))return null;
    const starts=header.slice(1).map(w=>w.left-h*.7);
    const rows:Array<{cells:[string,string,string,string]; bounds:[Box,Box,Box,Box]}>=[];
    for(const [i, line] of body.entries()){
      if(i&&cy(line[0])-cy(body[i-1][0])<h*1.15)return null;
      const columns:[Word[],Word[],Word[],Word[]]=[[],[],[],[]];
      for(const word of line){
        if(starts.some(x=>word.left<x&&right(word)>x))return null;
        const index=starts.filter(x=>word.left>=x).length;
        columns[index].push(word);
      }
      const [ordinal,description,amount,unit]=columns.map(textOf);
      if(columns[0].length!==1||columns[2].length!==1||columns[3].length!==1||ordinal!==String(i+1)||
        description.length<5||description.length>360||!/^[\x20-\x7e]+$/.test(description)||
        !/^(?:[1-9]\d{0,8}|[1-9]\d{0,2}(?:,\d{3}){1,2})$/.test(amount)||
        !UNIT.test(unit)||/^(?:notes?|total|subtotal|terms?|condition|delivery|packing|freight|price|offer|sample|optional|ignore|see|alternative)\b/i.test(description))return null;
      rows.push({cells:[ordinal,description,amount,unit],
        bounds:[union(columns[0],pass.width,pass.height),union(columns[1],pass.width,pass.height),
          union(columns[2],pass.width,pass.height), union(columns[3],pass.width,pass.height)]});
    }
    return {headers:header.map(w=>w.text),rows};
  };
  const a=read(passes[0]),b=read(passes[1]);
  if(!a||!b||a.rows.length!==b.rows.length||a.headers.some((v,i)=>v!==b.headers[i])||
     a.rows.some(({cells,bounds},i)=>cells.some((v,j)=>v!==b.rows[i].cells[j]||
       !samePosition(bounds[j],b.rows[i].bounds[j]))))return null;
  return a;
}
