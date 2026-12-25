import {expect,it} from "vitest";
import {priorWorkflowReadOnly,priorWorkflowDetail} from "../src/lib/enquiries/historical-workflow-display";
it("labels retired historical rows without mislabelling a newly admitted or waiting native case",()=>{
 const base={enquiryId:"exact",publicRef:"ENQ-QA-HISTORICAL",ownershipKeys:[] as string[]};
 expect(priorWorkflowReadOnly(base)).toBe(true);
 expect(priorWorkflowReadOnly({...base,ownershipKeys:["procurement.agent.run.v1:exact"]})).toBe(true);
 expect(priorWorkflowReadOnly({...base,ownershipKeys:["procurement.case.v2:other"]})).toBe(true);
 expect(priorWorkflowReadOnly({...base,ownershipKeys:["procurement.case.v2:exact"]})).toBe(false);
 expect(priorWorkflowReadOnly({...base,ownershipKeys:["procurement.case.triage.v1:exact"]})).toBe(false);
 expect(priorWorkflowReadOnly({...base,publicRef:"CASE-2026-0003"})).toBe(false);
 expect(priorWorkflowReadOnly({...base,pendingCutover:true})).toBe(false);
 expect(priorWorkflowDetail).toMatch(/shown as history/);
 expect(priorWorkflowDetail).toMatch(/old background jobs are parked/);
 expect(priorWorkflowDetail).toMatch(/does not restart the case or authorize sending/);
 expect(priorWorkflowDetail).not.toMatch(/No legacy extraction, searching or sending will start/);
});