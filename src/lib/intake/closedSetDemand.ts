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
