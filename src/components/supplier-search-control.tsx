import type { supplierSearchEligibility } from "@/lib/workflow/supplierSearchEligibility";
import { Button, ButtonLink } from "./ui";

export function SupplierSearchControl({ state, itemId, enquiryId, leadsAvailable, action, cancelAction }: {
  state: ReturnType<typeof supplierSearchEligibility>;
  itemId: string;
  enquiryId: string;
  leadsAvailable?: boolean;
  action: (formData: FormData) => void | Promise<void>;
  cancelAction?: (formData: FormData) => void | Promise<void>;
}) {
  const message = state.covered ? "Covered by verified stock."
    : state.searching ? "Searching suppliers…"
    : state.queued ? "Supplier search queued."
    : state.failed ? "Supplier search failed."
    : state.discoveryOnly ? "Supplier discovery is available while you confirm the remaining details."
    : state.reasons.length ? "Needs clarification or source review before supplier search."
    : state.status === "NONE" ? "Not in stock."
    : state.status === "UNCHECKED" || state.status === "NOT_CONFIGURED" ? "Stock is unknown. The remaining requirement is available for sourcing."
    : null;
  return (
    <div className="mt-2 flex flex-wrap items-center justify-between gap-2">
      {message ? <p className="text-xs text-muted">{message}</p> : null}
      <div className="flex flex-wrap gap-2">
        {leadsAvailable ? <ButtonLink href={`/sourcing/${itemId}`} size="sm" variant="secondary">Review supplier leads</ButtonLink> : null}
        {state.showSearch ? (
          <form action={action}>
            <input type="hidden" name="itemId" value={itemId} />
            <input type="hidden" name="enquiryId" value={enquiryId} />
            <Button size="sm">{state.discoveryOnly ? "Discover suppliers" : "Search suppliers"}</Button>
          </form>
        ) : null}
        {(state.queued || state.searching) && cancelAction ? (
          <form action={cancelAction}>
            <input type="hidden" name="itemId" value={itemId} />
            <input type="hidden" name="enquiryId" value={enquiryId} />
            <Button size="sm" variant="secondary">Remove from search</Button>
          </form>
        ) : null}
      </div>
    </div>
  );
}
