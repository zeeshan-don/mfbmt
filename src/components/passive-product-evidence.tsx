import { formatQty } from "../lib/format";

type Line = {
  id: string; lineNo: number; description: string; quantity: number | null; unit: string | null;
  source?: string | null; sourceRef?: string | null; reasons: readonly string[]; stockStatus?: string | null;
};

/** An audit view, not an approval form. Never treats an incomplete line as a confirmed offer. */
export function PassiveProductEvidence({ lines }: { lines: readonly Line[] }) {
  return <section className="space-y-3">
    <h2 id="products-title" className="text-sm font-semibold text-ink">Requested products</h2>
    <p className="text-xs text-soft">Original specifications are retained. Any limitations are recorded below, without asking you or the buyer to fill in a form.</p>
    <ol className="space-y-2">{lines.map(line => <li key={line.id} className="rounded-card border border-line p-3">
      <p className="text-xs text-muted">Line {line.lineNo}</p>
      <h3 className="text-sm font-semibold text-ink">{line.description}</h3>
      <p className="text-sm text-soft">Requested: {formatQty(line.quantity, line.unit)}</p>
      <p className="text-xs text-muted">{line.reasons.length ? "Unresolved for an exact offer" : "Source specifications recorded"}</p>
      {line.reasons.length > 0 && <ul className="list-disc pl-4 text-xs text-soft">{line.reasons.map((reason, i) =>
        <li key={i}>{reason.replaceAll("_", " ").replace(":", ": ")}</li>)}</ul>}
      <details className="mt-2 text-xs text-soft"><summary>Source wording and stock status</summary>
        <p className="whitespace-pre-wrap">{line.source || line.description}</p>
        {line.sourceRef && <p>Source: {line.sourceRef}</p>}
        <p>Stock check: {line.stockStatus?.replaceAll("_", " ").toLowerCase() || "not recorded"}</p>
      </details>
    </li>)}</ol>
  </section>;
}
