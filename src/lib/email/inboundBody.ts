import { extractHtml, type ExtractedTable } from "../intake/documents-core";

export type InboundBody = {
  text: string;
  tables: ExtractedTable[];
};

const MAX_BODY_CHARS = 2 * 1024 * 1024;
const MAX_BODY_TABLES = 10;
const MAX_TABLE_ROWS = 500;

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
}): Promise<InboundBody> {
  const plain = (input.plain ?? "").replace(/\u0000/g, "").trim();
  const html = (input.html ?? "").slice(0, MAX_BODY_CHARS);
  if (!html.trim()) return { text: plain, tables: [] };

  const parsed = await extractHtml(Buffer.from(html, "utf8"), "Email body");
  const tables = (parsed.tables ?? []).slice(0, MAX_BODY_TABLES).map((table) => ({
    ...table,
    rows: table.rows.slice(0, MAX_TABLE_ROWS),
  }));
  return {
    text: plain || parsed.text.trim(),
    tables,
  };
}
