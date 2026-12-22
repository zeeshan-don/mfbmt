import { procurementUnit } from "../catalog/procurementUnits";
import type { SupplierReplyRow } from "./extract";

/** Authoritative only for a current native RFQ. Capacity is not the quantity whose price was offered. */
export function nativeOfferQuantityIssue(row: SupplierReplyRow, line:{requestedQty:number;unit:string}): string|null {
  const unit=procurementUnit(line.unit), qty=line.requestedQty, evidence=row.quoteBasisEvidence;
  if(!unit || !(qty>0) || !Number.isFinite(qty) || !evidence || evidence.contradictory || !evidence.stated.length)
    return "The supplier's price is not tied to one stated order quantity and unit.";
  if(evidence.priceDenominators?.some(p=>p.count!==1 || p.unit!==unit))
    return "The supplier unit price is stated per a different unit or pack.";
  if(evidence.stated.some(q=>q.unit!==unit || q.quantity!==qty))
    return "Supplier pricing is for a different order quantity or unit.";
  if(!evidence.capacity || evidence.capacity.unit!==unit || !Number.isFinite(evidence.capacity.quantity) || evidence.capacity.quantity<qty)
    return "Available quantity in the requested unit does not cover the priced order.";
  if(row.moq!=null && (!Number.isFinite(row.moq) || row.moq<0 || row.moq>qty))
    return "The minimum order exceeds or does not support the requested quantity.";
  if(row.packSize!=null && (!Number.isFinite(row.packSize) || row.packSize<=0 || Math.abs(qty/row.packSize-Math.round(qty/row.packSize))>0.0000001))
    return "The stated pack size would require a different purchase quantity.";
  return null;
}
