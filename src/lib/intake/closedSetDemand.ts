import type { DemandRow } from "./procurementTable";

/** Closed current-body proof binds one order to a physical source line. */
export type ClosedSetOrderAnchor = Readonly<{
  sourceDocumentId:string; tableId:string; rowNumber:number; description:string; quantity:number|null; unit:"set";
}>;
type SourceOrderedRow={
  sourceKey:string;description:string;quantity:number|null;unit?:string|null;
  procurementEvidence:{sourceDocumentId?:string|null;rowNumber:number;tableId?:string|null};
};
export const closedSetTableId="email-body:inline-screw-assembly:1";

export function conserveClosedSetDemand<T extends SourceOrderedRow,U>(
  proof:ClosedSetOrderAnchor|null, rows:readonly T[], inferred:readonly U[],
) {
  if(!proof) return {kind:"ORDINARY" as const,rows:[...rows],inferred:[...inferred]};
  const row=rows.length===1?rows[0]:undefined;
  const key=JSON.stringify([proof.sourceDocumentId,"body-schedule",proof.rowNumber,proof.rowNumber]);
  if(!row || !proof.sourceDocumentId || proof.tableId!==closedSetTableId || !Number.isSafeInteger(proof.rowNumber) || proof.rowNumber<1 ||
     row.sourceKey!==key || row.procurementEvidence.sourceDocumentId!==proof.sourceDocumentId ||
     row.procurementEvidence.tableId!==proof.tableId || row.procurementEvidence.rowNumber!==proof.rowNumber ||
     row.description!==proof.description || row.quantity!==proof.quantity || row.unit!==proof.unit) {
    return {kind:"UNVERIFIED" as const,rows:[] as T[],inferred:[] as U[]};
  }
  return {kind:"CONSERVED" as const,rows:[row],inferred:[] as U[]};
}

export const closedSetCompatibilityHoldReason =
  "The screw, nut and washer were requested as one set. Supplier compatibility is not yet verified.";
export const closedSetQuantityHoldReason =
  "The written set count is ambiguous. No order quantity has been chosen.";

type GroupedSetCountProof=Readonly<{
  quantityNotationBasis?:"current_english_whole_count_grouping"|null;
  quantityIssue:string|null;quantity:number|null;quantityLiteral:string;
  unit:"set";unitLiteral:string;rowNumber:number;description:string;
}>;

/** The general text-table reader is still right to reject a bare comma.
 * Reconcile only when the current, closed assembly reader proved the
 * grouping, and the original physical quantity and unit cells match it. */
export function reconcileClosedSetCount(proof:GroupedSetCountProof|null,rows:DemandRow[]):DemandRow[] {
  if (!proof || proof.quantityNotationBasis!=="current_english_whole_count_grouping" ||
      proof.quantityIssue!==null || proof.quantity===null || !Number.isSafeInteger(proof.quantity) || proof.quantity<=0 ||
      !/^[1-9]\d{0,2}(?:,\d{3})+$/.test(proof.quantityLiteral) ||
      Number(proof.quantityLiteral.replace(/,/g,""))!==proof.quantity || rows.length!==1) return rows;
  const row=rows[0];
  if (row.rowNumber!==proof.rowNumber || row.description!==proof.description || row.unit!==proof.unit ||
      row.quantity!==null || row.fields.quantity?.value!==proof.quantityLiteral ||
      row.fields.unit?.value!==proof.unitLiteral || !row.issues.includes("quantity_notation_ambiguous") ||
      row.issues.some(issue=>issue!=="quantity_notation_ambiguous" && issue!=="quantity_missing_or_invalid")) return rows;
  return [{...row,quantity:proof.quantity,quantityMethod:"delimited_quantity",
    issues:row.issues.filter(issue=>issue!=="quantity_notation_ambiguous" && issue!=="quantity_missing_or_invalid")}];
}

/** Quiet means no automatic owner/buyer question, not a sourcing approval.
 * Only a single persisted source-only set with its known holds can be quiet. */
export function isQuietClosedSetReview(input:{
  proof:ClosedSetOrderAnchor|null;conserved:boolean;confirmedBuyer:boolean;
  noUnrelatedHold:boolean;issues:readonly string[];
  items:readonly {sourceKey:string|null;description:string;quantity:number|null;unit:string|null;
    specSource:string|null;specConfirmedAt?:Date|null}[];
}) {
  const {proof,conserved,confirmedBuyer,noUnrelatedHold,issues,items}=input;
  if (!proof || !conserved || !confirmedBuyer || !noUnrelatedHold || items.length!==1 ||
      !issues.includes(closedSetCompatibilityHoldReason) ||
      issues.some(issue=>issue!==closedSetCompatibilityHoldReason && issue!==closedSetQuantityHoldReason)) return false;
  const [row]=items;
  const key=JSON.stringify([proof.sourceDocumentId,"body-schedule",proof.rowNumber,proof.rowNumber]);
  return row.sourceKey===key && row.description===proof.description && row.quantity===proof.quantity &&
    row.unit===proof.unit && row.specSource==="EXTRACTED" && !row.specConfirmedAt;
}
