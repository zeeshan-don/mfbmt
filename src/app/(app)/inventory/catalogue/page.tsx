import { db } from "@/lib/db";
import { requireOwner } from "@/lib/auth";
import { parseJson } from "@/lib/json";
import { Button, ButtonLink, Card, CardHeader, Notice, PageHeader } from "@/components/ui";
import { PendingSubmitButton } from "@/components/pending-submit-button";
import { previewCatalogueImportAction, runCatalogueImportAction } from "@/app/actions/inventory";
import type { CatalogueProduct } from "@/lib/catalog/catalogue";

export const dynamic = "force-dynamic";
export const maxDuration = 300;

type StoredCatalogue = {
  filename: string;
  products: CatalogueProduct[];
  notes: Array<string | null | undefined>;
  usedVision: boolean;
};

export default async function CatalogueImportPage({
  searchParams,
}: {
  searchParams: Promise<{ token?: string; error?: string }>;
}) {
  await requireOwner();
  const params = await searchParams;
  const setting = params.token ? await db.appSetting.findFirst({ where: { key: params.token } }) : null;
  const parsed = setting
    ? parseJson<StoredCatalogue>(setting.value, { filename: "", products: [], notes: [], usedVision: false })
    : null;

  return (
    <div className="space-y-5">
      <PageHeader
        title="Read a product catalogue"
        description="Upload a PDF or photograph of a supplier catalogue. Products and their specifications are read page by page; stock is never invented."
        actions={
          <ButtonLink href="/inventory" size="sm" variant="ghost">
            Back to inventory
          </ButtonLink>
        }
      />

      {params.error ? <Notice tone="danger" title="Catalogue problem">{params.error}</Notice> : null}

      {!parsed ? (
        <Card>
          <CardHeader
            title="Upload the catalogue"
            description="PDF, JPG, PNG or WebP. A catalogue does not need stock quantities to be imported."
          />
          <form action={previewCatalogueImportAction} className="space-y-3 px-4 py-4">
            <label className="block text-xs text-soft">
              Catalogue file
              <input
                type="file"
                name="file"
                accept=".pdf,.jpg,.jpeg,.png,.webp,.heic,.tif,.tiff,application/pdf,image/*"
                required
                className="mt-1 block w-full cursor-pointer rounded-control border border-line bg-bg px-3 py-2 text-sm text-soft file:mr-3 file:rounded file:border-0 file:bg-elevated file:px-2 file:py-1 file:text-xs file:text-ink"
              />
            </label>
            <p className="text-[11px] text-muted">
              Every page is read within the configured limit; if a page is skipped, the review screen says so instead of
              presenting a partial read as complete. Spreadsheets belong in the stock importer.
            </p>
            <PendingSubmitButton variant="primary" pendingLabel="Uploading…">Read the catalogue</PendingSubmitButton>
          </form>
        </Card>
      ) : (
        <>
          <Notice tone="info" title={`${parsed.filename} — ${parsed.products.length} product(s) read`}>
            These rows are catalogue wording, not customer-confirmed specifications. Confirm the products below; no stock
            quantity will be created.
          </Notice>

          {parsed.notes.filter(Boolean).length > 0 ? (
            <Notice tone="warn" title="Reading notes">
              <ul className="space-y-1">
                {parsed.notes.filter(Boolean).map((note, index) => (
                  <li key={index}>{note}</li>
                ))}
              </ul>
            </Notice>
          ) : null}

          <Card>
            <CardHeader
              title="Products read"
              description={`${parsed.usedVision ? "Read visually from the pages. " : ""}Stock is recorded as unknown, never as zero.`}
            />
            <div className="overflow-x-auto px-4 pb-2">
              <table className="w-full text-left text-xs">
                <thead className="text-[10px] uppercase tracking-wide text-muted">
                  <tr>
                    <th className="py-1.5 pr-3">Product</th>
                    <th className="py-1.5 pr-3">Category</th>
                    <th className="py-1.5 pr-3">Size</th>
                    <th className="py-1.5 pr-3">Length</th>
                    <th className="py-1.5 pr-3">Material / grade</th>
                    <th className="py-1.5 pr-3">Finish</th>
                    <th className="py-1.5 pr-3">Standard</th>
                    <th className="py-1.5 pr-3">Stock</th>
                    <th className="py-1.5">Source</th>
                  </tr>
                </thead>
                <tbody>
                  {parsed.products.map((product) => (
                    <tr key={product.sku} className="border-t border-line align-top">
                      <td className="py-1.5 pr-3">
                        <span className="text-ink">{product.name}</span>
                        <span className="block text-[10px] text-muted">{product.sku}</span>
                      </td>
                      <td className="py-1.5 pr-3">{product.category}</td>
                      <td className="py-1.5 pr-3">{product.size ?? "—"}</td>
                      <td className="py-1.5 pr-3">{product.attributes.length ?? "—"}</td>
                      <td className="py-1.5 pr-3">
                        {[product.material, product.grade].filter(Boolean).join(" · ") || "—"}
                      </td>
                      <td className="py-1.5 pr-3">{product.attributes.finish ?? "—"}</td>
                      <td className="py-1.5 pr-3">{product.standard ?? "—"}</td>
                      <td className="py-1.5 pr-3">
                        {product.stock.state === "STATED" ? product.stock.quantity : "unknown"}
                      </td>
                      <td className="py-1.5 text-muted">{product.source}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            {parsed.products.length === 0 ? (
              <p className="px-4 pb-3 text-xs text-warn">
                No product row could be read from this file. Nothing will be imported; compare it with the original.
              </p>
            ) : (
              <form action={runCatalogueImportAction} className="px-4 pb-4">
                <input type="hidden" name="token" value={params.token} />
                <Button variant="primary">Import {parsed.products.length} product(s)</Button>
              </form>
            )}
          </Card>
        </>
      )}
    </div>
  );
}
