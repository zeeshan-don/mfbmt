import Link from "next/link";
import {notFound} from "next/navigation";
import {previewWorkbookRepairPage} from "@/lib/procurement/legacyWorkbookRepairPage";
import {confirmWorkbookRepairAction,confirmWorkbookResearchAction} from "@/app/actions/workbookRepair";
import {Badge,Button,Card,CardHeader,Notice} from "@/components/ui";

export const dynamic="force-dynamic";

export default async function WorkbookRepairPage({params,searchParams}:{params:Promise<{id:string}>;searchParams:Promise<{result?:string}>}){
 const {id}=await params;const result=await searchParams;
 const p=await previewWorkbookRepairPage(id);
 if(p.status==="DENIED")notFound();
 return <div className="mx-auto max-w-2xl space-y-4">
  <Link href={"/enquiries/"+encodeURIComponent(id)} className="text-sm text-soft">← Back to enquiry</Link>
  <Card>
   <CardHeader title={"Verify existing workbook · "+p.publicRef} description="A one-time repair for a request held by an older processing workflow. New enquiries do not need this step."/>
   <div className="space-y-3 p-4 text-sm">
    <p><strong>Original file:</strong> {p.filename}</p>
    <Notice tone="info" title="Automation stays paused">This repair does not search suppliers, send emails, check or reserve stock, approve prices, create orders or change permissions. Both final commercial approvals remain separate.</Notice>
    {p.status==="CONSENT"?<>
     <Notice tone="warn" title="Reading permission needed">An owner must first authorize reading and extraction on the currently connected Sales mailbox while keeping the present automation pause. That permission does not authorize commercial work.</Notice>
     <Link href="/onboarding#paused-sales-reading" className="block text-sm font-medium underline">Review paused Sales reading permission</Link>
    </>:p.status==="BLOCKED"?<Notice tone="warn" title="Repair not available">{p.message} The existing request stays as it is.</Notice>
    :p.status==="COMMITTED"?<>
     <Notice tone="ok" title="Repair recorded">The same {p.rowCount} item records were retained and the source evidence was rebound. The read-only verification job status is shown below; this does not mean the model has already completed the verification.</Notice>
     <div>Job status: <Badge tone="neutral">{p.jobStatus}</Badge></div>
     {p.promotion?.status==="READY"?<div className="space-y-2">
      <Notice tone="info" title="Separate stock and supplier research">Your already authorized company automation is active. This one-time action will check the same {p.promotion.rowCount} product rows against inventory and prepare nonbinding local supplier clarification groups. No emails, supplier commitments, prices, orders or approvals are authorized.</Notice>
      <form action={confirmWorkbookResearchAction} className="space-y-2">
       <input type="hidden" name="enquiryId" value={id}/><input type="hidden" name="reviewedDigest" value={p.promotion.reviewedDigest}/><input type="hidden" name="confirmResearch" value="yes"/>
       <Button variant="primary" size="sm">Allow stock check and nonbinding research for this enquiry</Button>
      </form>
     </div>:p.promotion?.status==="ALREADY_PROMOTED"?<Notice tone="ok" title="Research permission recorded">A scoped job was recorded; this is not confirmation of successful research or permission to send.</Notice>:p.jobStatus==="COMPLETED"?<Notice tone="warn" title="Research not yet authorized">The original verification remains intact. A separate active and independently authorized company policy and unchanged source/evidence are required; nothing has been reopened or sent.</Notice>:null}
     <p className="break-all text-xs text-soft">Reviewed source snapshot: {p.reviewedDigest}</p>
    </>:<>
     {result.result==="BLOCKED"?<Notice tone="warn">The last confirmation was not accepted. Review this fresh preview.</Notice>:null}
     <p><strong>{p.rowCount} verified original product rows.</strong> The preview checked the current stored workbook against the existing item IDs, quantities, original evidence and absence of commercial effects. There will be no new enquiry or duplicate item set.</p>
     <p className="break-all text-xs text-soft">Reviewed source snapshot: {p.reviewedDigest}</p>
     <p>Confirm rebinds the same rows, then queues one source-only verification job using the already authorized Sales-reader and AI budget. The model must inspect and classify the original itself. A later unpause alone will not authorize sourcing this repaired request.</p>
     <form action={confirmWorkbookRepairAction} className="space-y-2">
      <input type="hidden" name="enquiryId" value={id}/>
      <input type="hidden" name="reviewedDigest" value={p.reviewedDigest}/>
      <input type="hidden" name="consentDigest" value={p.consentDigest}/>
      <input type="hidden" name="confirmRepair" value="yes"/>
      <Button variant="primary" size="sm">Confirm source-only repair</Button>
     </form>
    </>}
   </div>
  </Card>
 </div>;
}
