import { extractHtml, type ExtractedTable } from "../intake/documents-core";

export type InboundBody = {
  text: string;
  tables: ExtractedTable[];
};

const MAX_BODY_CHARS = 2 * 1024 * 1024;
const MAX_BODY_TABLES = 10;
const MAX_TABLE_ROWS = 500;

// Commercial evidence comes from the newest authored reply, not from the
// supplier/customer conversation copied below it by the mail client.
function splitReplyText(text: string): { authored: string; hasHistory: boolean } {
  const lines = text.replace(/\r\n?/g, "\n").split("\n");
  const cut = lines.findIndex((raw, index) => {
    const line = raw.trim();
    if (/^(?:>|_{5,}$|(?:-+\s*)?(?:Original Message|Forwarded message)\s*(?:-+|:)?$)/i.test(line)) return true;
    if (/^On\s+/i.test(line)) {
      // Mobile clients sometimes wrap "On [date], [sender] wrote:".
      for (let size = 1; size <= 3; size++) {
        const candidate = lines.slice(index, index + size).map((part) => part.trim()).join(" ");
        if (candidate.length <= 500 && /^On\s+.+\bwrote:\s*$/i.test(candidate)) return true;
      }
    }
    if (/^From:\s+\S/i.test(line)) {
      const headers = lines.slice(index + 1, index + 7).map((part) => part.trim());
      return headers.some((part) => /^(?:Sent|Date):\s*\S/i.test(part)) &&
        headers.some((part) => /^(?:To|Subject):\s*\S/i.test(part));
    }
    return false;
  });
  return { authored: (cut < 0 ? text : lines.slice(0, cut).join("\n")).trim(), hasHistory: cut >= 0 };
}

function splitReplyHtml(html: string): { authored: string; hasHistory: boolean } {
  // Match actual opening tags. No rendering or remote content is needed.
  // Cutting before a known quote container also drops all of its tables.
  const tokens = /<!--[\s\S]*?-->|<(?:script|style)\b[^>]*>[\s\S]*?<\/(?:script|style)\s*>|<([a-z][\w:-]*)\b((?:[^"'<>]|"[^"]*"|'[^']*')*)>/gi;
  const quoteMarker = /^(?:gmail_quote|gmail_quote_container|gmail_attr|yahoo_quoted|protonmail_quote|(?:x_)*divrplyfwdmsg|(?:x_)*outlookmessageheader|moz-cite-prefix|appleoriginalcontents)$/i;
  for (const tag of html.matchAll(tokens)) {
    const type = tag[1]?.toLowerCase();
    if (!type) continue;
    const marker = [...tag[2].matchAll(/(?:^|\s)(?:id|class)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/gi)]
      .some((attr) => (attr[1] ?? attr[2] ?? attr[3]).split(/\s+/).some((value) => quoteMarker.test(value)));
    if (type === "blockquote" || marker) return { authored: html.slice(0, tag.index), hasHistory: true };
  }
  return { authored: html, hasHistory: false };
}

/**
 * Normalizes an inbound email body without discarding its structure.
 *
 * Outlook (Microsoft Graph) and Gmail both return HTML for rich messages. The
 * plain-text alternative is often a flattened copy of the same table, so it is
 * preferred for the body text only when present. The HTML is still parsed for
 * its tables, and those headers/rows are carried into semantic extraction with
 * their source references. Nothing is executed and no remote content is fetched.
 */
export async function parseInboundBody(input: {
  plain?: string | null;
  html?: string | null;
  /** Never expose quoted thread history as supplier reply evidence. */
  authoredReplyOnly?: boolean;
}): Promise<InboundBody> {
  const plain = (input.plain ?? "").replace(/\u0000/g, "").trim();
  const html = (input.html ?? "").slice(0, MAX_BODY_CHARS);
  const currentPlain = input.authoredReplyOnly ? splitReplyText(plain) : { authored: plain, hasHistory: false };
  const currentHtml = input.authoredReplyOnly ? splitReplyHtml(html) : { authored: html, hasHistory: false };
  if (!html.trim()) return { text: currentPlain.authored, tables: [] };

  const parsed = await extractHtml(Buffer.from(currentHtml.authored, "utf8"), "Email body");
  const currentHtmlText = input.authoredReplyOnly
    ? splitReplyText(parsed.text)
    : { authored: parsed.text.trim(), hasHistory: false };
  // If we only saw a text boundary, the generic HTML extractor cannot tell
  // which tables fall before it. Omit those unknown tables, not the reply.
  const unscopedTables = currentHtmlText.hasHistory || (currentPlain.hasHistory && !currentHtml.hasHistory);
  const tables = (unscopedTables ? [] : (parsed.tables ?? [])).slice(0, MAX_BODY_TABLES).map((table) => ({
    ...table,
    rows: table.rows.slice(0, MAX_TABLE_ROWS),
  }));
  return {
    // In a multipart reply, a marked HTML quote is a stronger boundary than
    // its flattened plain alternative. Never fall back to the unsplit body.
    text: currentHtml.hasHistory || currentHtmlText.hasHistory || !plain
      ? currentHtmlText.authored
      : currentPlain.authored,
    tables,
  };
}
