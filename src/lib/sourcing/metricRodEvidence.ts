/** Closed affirmative SKU shape: a threaded rod, one explicit metric thread,
 * one physical length, one grade/class and one coating on the same line. Never
 * use a catalogue index or a range to corroborate a requested nominal size. */
export function boundRodSpec(text:string):{diameter:number;lengthMm:number;grade:string}|null {
  if (/[\r\n;/|+]|\b(?:not|no|instead|for|or|compatible|unavailable|obsolete|replacement|alternative|kit|to|from|up|range|approx|nominally)\b/i.test(text)) return null;
  let s=text.toLowerCase().replace(/[×]/g,"x").trim();
  const take=(r:RegExp)=>{const matches=[...s.matchAll(r)]; if(matches.length!==1) return null; s=s.substring(0,matches[0].index)+" "+s.substring(matches[0].index!+matches[0][0].length);return matches[0];};
  if(!take(/\bthreaded\s+rods?\b/g)||!take(/\belectro[\s-]*galvani[sz]ed\b/g)) return null;
  const grade=take(/\b(?:property\s+class|class|grade|grd)\s+(\d{1,2}\.\d)(?![\d.])/g);
  const dia=take(/\bm\s*(\d{1,2})(?=\s|x|,|$)/g);
  const len=take(/\b(\d{1,4}(?:\.\d+)?)\s*(mm|mtrs?|meters?|metres?|m)\b(?:\s+long)?/g);
  if(!grade||!dia||!len||!/^[\s,x]*$/.test(s)) return null;
  const lengthMm=Number(len[1])*(len[2]==="mm"?1:1000);
  if(+dia[1]<=0||lengthMm<=0||lengthMm>20000) return null;
  return {diameter:+dia[1],lengthMm,grade:grade[1]};
}
export function matchBoundRodListing(description:string,size:string|undefined|null,observed:string):boolean {
  const requested=boundRodSpec(description);
  if(!requested || !size || !/^M\d+$/i.test(size.trim()) || +size.trim().slice(1)!==requested.diameter) return false;
  // More than one product, a range or an absent label cannot identify which listing is for sale.
  const seen=observed.split(/[\r\n]+/).filter(l=>/\b(?:rod|rods|bolt|bolts|stud|studs|washer|washers|nut|nuts)\b/i.test(l));
  if(seen.length!==1 || /\b(?:not|obsolete|out\s+of\s+stock|unavailable|alternative|similar|compatible|except)\b/i.test(seen[0]))return false;
  const title=seen[0].split(/\s+(?:request\s+a\s+quot(?:e|ation)|contact\s+(?:us|sales))\b/i)[0].trim();
  const candidate=boundRodSpec(title);
  return !!candidate && candidate.diameter===requested.diameter && candidate.lengthMm===requested.lengthMm && candidate.grade===requested.grade;
}
