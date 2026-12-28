import {readFileSync} from "node:fs";
import {createHash} from "node:crypto";
import manifest from "./manifest.json";

/** Test-only original bytes: never regenerate these with platform fonts. */
export function pinnedRaster(name:keyof typeof manifest):Buffer{
 const bytes=readFileSync(new URL(name,import.meta.url)),expected=manifest[name];
 if(bytes.length!==expected.bytes||createHash("sha256").update(bytes).digest("hex")!==expected.sha256)throw Error(`Pinned synthetic original changed: ${name}`);
 return bytes;
}
