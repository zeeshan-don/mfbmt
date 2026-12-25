/** Presentation only: an old V1 Responses checkpoint is not V2 ownership.
 * A neutral admission marker is current even before its first worker lease.
 * CASE references with missing/corrupt ownership stay unverified rather than
 * being mislabeled historical; retained cutover intake is not an old case. */
export function priorWorkflowReadOnly(input:{enquiryId:string;publicRef:string;ownershipKeys:readonly string[];pendingCutover?:boolean}):boolean{
 return !input.pendingCutover&&!/^CASE-/i.test(input.publicRef)&&
  !input.ownershipKeys.some(key=>key==="procurement.case.v2:"+input.enquiryId||key==="procurement.case.triage.v1:"+input.enquiryId);
}
export const priorWorkflowDetail="This enquiry and its previous approvals are shown as history. Its old background jobs are parked; the recorded status does not mean those jobs are running. Viewing this page does not restart the case or authorize sending.";