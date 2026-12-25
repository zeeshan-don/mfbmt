import sharp from "sharp";
import { normalizedContentId } from "./graph";

type Candidate = {filename:string;buffer:Buffer;inlineContentId:string|null;explicitInline:boolean};

const logoAlt=/^(?:(?:company|corporate|email signature|signature|brand)\s+)?logo$/i;
const logoFilename=/^(?:(?:[a-z0-9]+[-_ ]){0,3})logo\.png$/i;
const wrappers=/<\/?(?:html|body|p|div|span)\s*>|<br\s*\/?\s*>/gi;

function soleLogoTag(html:string) {
  if(!html || html.length>8_192) return null;
  const imgs=[...html.matchAll(/<img\b((?:[^"'<>]|"[^"]*"|'[^']*')*)>/gi)];
  if(imgs.length!==1) return null;
  const [image,suffix]=imgs[0];
  if(html.replace(image,"").replace(wrappers,"").replace(/&nbsp;|&#160;|&#xA0;/gi,"").trim()) return null;
  const fields=new Map<string,string>();
  const pattern=/\s+(src|alt|width|height)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>]+))/giy;
  while(pattern.lastIndex<suffix.length) {
    if(/^\s*\/?\s*$/.test(suffix.slice(pattern.lastIndex))) break;
    const m=pattern.exec(suffix);
    if(!m || fields.has(m[1].toLowerCase())) return null;
    fields.set(m[1].toLowerCase(),m[2]??m[3]??m[4]??"");
  }
  const src=fields.get("src")??"", alt=fields.get("alt")??"";
  const width=fields.get("width")??"", height=fields.get("height")??"";
  if(!/^cid:/i.test(src) || !logoAlt.test(alt.trim()) || !/^[1-9]\d{0,2}$/.test(width) || !/^[1-9]\d{0,1}$/.test(height)) return null;
  try {
    const cid=normalizedContentId(decodeURIComponent(src.slice(4)));
    const w=Number(width), h=Number(height);
    if(!cid || w>128 || h>64 || w*h>4_096) return null;
    return {cid,w,h};
  } catch {return null;}
}

/** Prove that the entirety of a blank authored body has one small, explicitly
 * marked inline PNG logo. No claim for ordinary attachments, unread bytes,
 * hidden/multiple images, or anything whose body/metadata disagree. Never
 * resolve the CID as a URL and never call OCR to decide this role. */
export async function isSoleBlankInlineLogo(plainBody:string,html:string,candidate:Candidate):Promise<boolean> {
  if(plainBody.trim() || !candidate.explicitInline || !candidate.inlineContentId ||
     !logoFilename.test(candidate.filename) || candidate.buffer.length<8 || candidate.buffer.length>32_768) return false;
  const logo=soleLogoTag(html);
  if(!logo || logo.cid!==candidate.inlineContentId) return false;
  try {
    const image=sharp(candidate.buffer,{limitInputPixels:4_096,failOn:"error"});
    const metadata=await image.metadata();
    if(metadata.format!=="png" || (metadata.pages??1)!==1 || metadata.width!==logo.w || metadata.height!==logo.h ||
       (metadata.orientation!==undefined && metadata.orientation!==1)) return false;
    const {info}=await image.raw().toBuffer({resolveWithObject:true});
    return info.width===logo.w && info.height===logo.h;
  } catch {return false;}
}
