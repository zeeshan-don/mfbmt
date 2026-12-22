/** For decoded originals only. A normalized first-frame render is not evidence of a single-frame source. */
export function originalFrameCount(bytes: Buffer, format: string): number | null {
  if (format === "PNG") {
    if (!bytes.subarray(0, 8).equals(Buffer.from([137,80,78,71,13,10,26,10]))) return null;
    let count = 1, animated = false, data = false;
    for (let offset = 8; offset + 12 <= bytes.length;) {
      const length = bytes.readUInt32BE(offset), end = offset + length + 12;
      if (end > bytes.length) return null;
      const type = bytes.toString("latin1", offset + 4, offset + 8);
      if (offset === 8 && (type !== "IHDR" || length !== 13)) return null;
      if (type === "acTL") {
        if (animated || data || length !== 8) return null;
        animated = true; count = bytes.readUInt32BE(offset + 8);
        // Even a declared one-frame animation with a distinct default image
        // cannot be certified by the static decoder.
        if (count < 2) return null;
      }
      if ((type === "fcTL" || type === "fdAT") && !animated) return null;
      if (type === "IDAT") data = true;
      if (type === "IEND") return length === 0 && data && end === bytes.length ? count : null;
      offset = end;
    }
    return null;
  }
  if (format === "JPEG") {
    if (bytes.length < 4 || bytes[0] !== 255 || bytes[1] !== 216) return null;
    let offset = 2, inScan = false, sawScan = false;
    while (offset < bytes.length) {
      if (inScan) { offset = bytes.indexOf(255, offset); if (offset < 0) return null; }
      if (bytes[offset++] !== 255) return null;
      while (bytes[offset] === 255) offset++;
      const marker = bytes[offset++];
      if (marker === 0 || (marker >= 208 && marker <= 215)) { if (!inScan) return null; continue; }
      if (marker === 217) return sawScan && offset === bytes.length ? 1 : null;
      if (marker === 216 || marker === 1 || offset + 2 > bytes.length) return null;
      const length = bytes.readUInt16BE(offset);
      if (length < 2 || offset + length > bytes.length ||
          (marker === 226 && bytes.toString("latin1", offset + 2, offset + 6) === "MPF\0")) return null;
      offset += length; inScan = marker === 218; sawScan ||= inScan;
    }
  }
  // Other raster decoders may return just a thumbnail, first page or first frame.
  return null;
}
