import {expect,it} from "vitest";
import {readFileSync} from "node:fs";
import ts from "typescript";
import {RETIRED_PROCUREMENT_REASON} from "../src/lib/procurement/retiredWorkflow";

// Execute the exact exported server action bodies, with only the legitimate auth
// and redirect dependencies supplied. Any retained legacy service call fails
// (no such dependency exists). This avoids cyclic import of all Next server
// modules in a single Vitest worker; the canonical native approval and historical
// approval database boundaries are separately exercised by real recording tests.
it("the 34 former execution form branches stop before any legacy service dependency",async()=>{
 const routes:Record<string,string[]>={
  enquiries:["runSourcingAction","retryExtractionAction","reprocessEnquiryDocumentsAction","exactBodyReplayAction","buildQuotationAction"],
  sourcing:["recordManualOfferAction","approveOfferAction","requestMoreQuotesAction","createSupplierQuoteAction"],
  research:["startDeepResearchAction","resumeDeepResearchAction","approveResearchCandidateAction","createResearchRfqAction"],
  unattended:["releaseArgusPlanAction","retryArgusMessageAction","recomputeArgusAllocationAction","runArgusAction","selectArgusOfferAction"],
  supplierOutreach:["approveSupplierDraftsAction","createNegotiationDraftAction"],
  supplierReplies:["assignSupplierReplyAction","correctSupplierReplyFieldsAction","reprocessSupplierReplyAction","reprocessSupplierReplyDocumentsAction"],
  priceReplies:["replyWithApprovedPrice","replyWithApprovedPriceEmail","refreshPriceReplyAction","savePriceReplySettings"],
  orders:["createSalesOrderAction","convertAcceptanceReviewAction","createProcurementAction","approvePurchaseOrderAction","sendPurchaseOrderAction"],
  quotations:["sendQuotationAction"],
 };
 const form=new FormData(),owner={id:"fixture-owner",organizationId:"fixture"};
 for(const key of ["enquiryId","offerVersionId","itemId","quotationId"])form.set(key,"historical");
 form.set("confirm","1");form.set("mode","AUTO");
 const redirect=(url:string):never=>{throw Error("REDIRECT:"+url);};
 const value=(data:FormData,key:string)=>String(data.get(key)??"").trim();
 let executed=0;
 for(const [file,names] of Object.entries(routes)){
  const path="src/app/actions/"+file+".ts",source=ts.createSourceFile(path,readFileSync(path,"utf8"),ts.ScriptTarget.Latest,true);
  for(const name of names){
   const fn=source.statements.find((node):node is ts.FunctionDeclaration=>ts.isFunctionDeclaration(node)&&node.name?.text===name);
   if(!fn)throw Error("Missing action "+name);
   // The supplier-reply actions share a local denial helper. Compile its real
   // source with the exported wrapper, never stub that authorization boundary.
   const helper=file==="supplierReplies"?source.statements.find((node):node is ts.FunctionDeclaration=>ts.isFunctionDeclaration(node)&&node.name?.text==="historicalReplyOnly"):undefined;
   if(file==="supplierReplies"&&!helper)throw Error("Missing historical reply authorization helper");
   const js=ts.transpileModule((helper?helper.getText(source)+"\n":"")+fn.getText(source),{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022}}).outputText;
   const body=(allowed:boolean)=>{
    const exports:Record<string,(data:FormData)=>Promise<unknown>>={};
    const auth=async()=>allowed?owner:null;
    new Function("exports","require","authorizeOwner","authorize","requireOwner","redirect","RETIRED_PROCUREMENT_REASON","result","value","text","bool","safeReturnPath",js)(
      exports,()=>{throw Error("Unexpected legacy dependency")},auth,auth,async()=>{if(!allowed)throw Error("Unauthenticated");return owner;},redirect,RETIRED_PROCUREMENT_REASON,
      (_ok:boolean,msg:string)=>redirect("/history?error="+encodeURIComponent(msg)),value,value,
      (data:FormData,key:string)=>data.get(key)==="1",(_input:unknown,fallback:string)=>fallback,
    );
    return exports[name];
   };
   await expect(body(true)(form),name).rejects.toThrow(encodeURIComponent(RETIRED_PROCUREMENT_REASON));
   if(name==="runSourcingAction"||file==="supplierReplies")await expect(body(false)(form),name).rejects.toThrow("REDIRECT:/login");
   executed++;
  }
 }
 expect(executed).toBe(34);
});