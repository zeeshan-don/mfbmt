import {it,expect} from "vitest";
import {verifyBodySchedule} from "../src/lib/intake/bodyScheduleProof";
import {readDemandTable} from "../src/lib/intake/procurementTable";
import {decisiveCurrentIntent,currentMessageScope} from "../src/lib/ai/currentMessageIntent";
const form="We would appreciate it if you could provide your competitive quotation.\nPR no\nPR line item\nBPN\nQuantity\nUOM\nDescription\n\n440\n10\nX11\n27\nEA\nValve with class 300 trim\n\n440\n20\nX12\n4\nSET\nHousing assembly\n\nUnassigned technical specification and commercial conditions.";
it("separates all three source IDs from demand and leaves unassigned narrative held",()=>{
 const p=verifyBodySchedule(form);if(p.kind!=="verified")throw Error(p.kind);expect(p.spans).toEqual([{from:9,to:14},{from:16,to:21}]);expect(p.unresolvedContext).toBeTruthy();
 const rows=readDemandTable(p.table,true).rows;expect(rows.map(r=>[r.description,r.quantity,r.unit])).toEqual([["Valve with class 300 trim",27,"pcs"],["Housing assembly",4,"set"]]);
 expect(decisiveCurrentIntent({hasAttachments:false},currentMessageScope(form,"","EMAIL"))?.classification).toBe("RFQ");
});
it.each([["\n27\n","\n\n"],["\nSET\n","\nzzzz\n"],["\n20\n","\n10\n"],["We would","From: trial\nWe would"]])("never shifts unexplained identifiers or quoted rows", (a,b)=>{expect(verifyBodySchedule(form.replace(a,b)).kind).toBe("hold")});
