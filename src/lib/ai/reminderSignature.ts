const reminder = /^(?:a\s+)?(?:gentle|kind|friendly)\s+reminder[.!,:]*$/i;
const cid = /^\[cid:[a-z0-9_.@-]{1,160}\]$/i;
const displayName = /^\p{Lu}[\p{L}'’-]{1,32}(?: +\p{Lu}[\p{L}'’-]{1,32}){1,3}$/u;
const instructionWord = /\b(?:please|kindly|quote|quotation|price|order|require\w*|need\w*|also|new|change|instead|confirm|supply|deliver|cancel|attach|send|request\w*)\b/i;
const department = /^(?:procurement|purchasing|buying|sourcing|supply chain|materials|operations|logistics)$/i;
const title = /^(?:(?:(?:senior|junior|lead|assistant|deputy)\s+)?(?:procurement|purchasing|buying|sourcing|supply chain|materials|operations|logistics)\s+(?:officer|manager|specialist|coordinator|executive|director|assistant|buyer)|(?:senior\s+)?buyer|head of (?:procurement|purchasing|sourcing|supply chain))$/i;
const phone = /^(?:m|t|f|mobile|tel(?:ephone)?|phone|fax)\s*:?\s*(\+?\d[\d(). -]{5,27}\d)(?:\s*<tel:([+%\da-f().-]{7,90})>)?$/i;
const mailbox = /^[a-z0-9][a-z0-9._+-]{0,63}@[a-z0-9][a-z0-9.-]{0,95}\.[a-z]{2,24}$/i;
const address = /^(?:a|address)\s*:?\s*p\.?\s*o\.?\s*box\s+\d{1,8}(?:\s*,\s*\p{L}[\p{L} .'-]{1,40}){0,3}$/iu;
const socialHosts = new Set(["linkedin.com", "instagram.com", "twitter.com", "x.com", "facebook.com", "youtube.com"]);

function linkedHost(token: string | undefined): string | null {
  if (!token || !/^<https:\/\/[^<>\s]+>$/i.test(token)) return null;
  try {
    const url = new URL(token.slice(1, -1));
    if (url.username || url.password || url.port) return null;
    return url.hostname.toLowerCase().replace(/^www\./, "");
  } catch { return null; }
}

function isContactWebsite(line: string, corporateHost: string): boolean {
  const tokens = line.match(/<https:\/\/[^<>\s]+>|\[cid:[a-z0-9_.@-]{1,160}\]|[a-z0-9.-]+/gi) ?? [];
  if (tokens.join("") !== line.replace(/\s+/g, "") || !tokens.length) return false;
  const first = tokens.shift()!.toLowerCase().replace(/^www\./, "");
  if (first !== corporateHost) return false;
  if (tokens.length && linkedHost(tokens.shift()) !== corporateHost) return false;
  if (tokens.length > 12) return false;
  for (let i = 0; i < tokens.length; i++) {
    if (!cid.test(tokens[i])) return false;
    // Some Outlook icons are not linked. Permit an inert CID only within
    // this same already-proved website line—not as free signature content.
    if (!tokens[i + 1] || cid.test(tokens[i + 1])) continue;
    if (!socialHosts.has(linkedHost(tokens[++i]) ?? "")) return false;
  }
  return true;
}

/**
 * This is proof for reminder intent only; it never strips the authored body.
 * A CID is not enough. Require the entire tail to be a bounded contact card
 * whose person matches the mailbox, with a job title and complete contacts.
 */
export function isSignedReminderOnly(body: string): boolean {
  if (body.length > 2200) return false;
  const lines = body.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
  if (lines.length < 6 || lines.length > 13 || !reminder.test(lines[0]) ||
      !(cid.test(lines[1]) || /^--$/.test(lines[1])) ||
      !displayName.test(lines[2]) || instructionWord.test(lines[2]) || !title.test(lines[3])) return false;
  const firstName = lines[2].split(" ")[0].normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase();
  const index = department.test(lines[4]) ? 5 : 4;
  let phones = 0;
  let email: string | null = null;
  let hasAddress = false;
  let website: string | null = null;

  for (const line of lines.slice(index)) {
    const p = phone.exec(line);
    if (p && !website && !email) {
      const number = p[1].replace(/\D/g, "");
      if (number.length < 7 || number.length > 15 || ++phones > 4) return false;
      if (p[2]) {
        try {
          if (decodeURIComponent(p[2]).replace(/\D/g, "") !== number) return false;
        } catch { return false; }
      }
      continue;
    }
    const e = /^(?:e|e-?mail)\s*:?\s*([^\s<>]+)(?:\s*<mailto:([^\s<>]+)>)?$/i.exec(line);
    if (e && !email && !hasAddress && !website && mailbox.test(e[1]) &&
        (!e[2] || e[2].toLowerCase() === e[1].toLowerCase())) {
      email = e[1].toLowerCase();
      continue;
    }
    if (address.test(line) && !instructionWord.test(line) && !hasAddress && email && !website) {
      hasAddress = true;
      continue;
    }
    if (!website && email && isContactWebsite(line, email.split("@")[1])) {
      website = line;
      continue;
    }
    return false;
  }
  return !!email && phones > 0 && email.split("@")[0].split(/[._+-]/).includes(firstName);
}
