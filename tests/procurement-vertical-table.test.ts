import {randomUUID,createHash} from "node:crypto";
import {describe,expect,it,vi} from "vitest";
import {parsePlaintextDemandTable} from "../src/lib/procurement/responsesPlaintextTable";
import {saveBodyDemand,sourceWorklist} from "../src/lib/procurement/responsesDemand";
import {db,rawDb} from "../src/lib/db";
import {runWithTenant} from "../src/lib/tenant";
import {getRecordedTransportMessages} from "../src/lib/unattended/transport";
import {procurementUnit,procurementTableUnit} from "../src/lib/catalog/procurementUnits";
import {convertQuantity,requiresConfiguredFactor} from "../src/lib/catalog/units";

const part="Please quote the requested parts.\n\nManufacturer\nPart Number\nDescription\nQty\n\nMaker A\nPX-41\nValve assembly\nIncludes 2 washers\n30 PCS\n\nMaker B\nPY-52\nClamp 10 mm\n12 SET\n\nBest regards";
const fixed="Please quote these materials.\nPR\nCode\nDetails\nAdditional Details\nQty\nUnit\nPlant\n1001\nA113\nAnchor M12\nGrade SS316\n20\nPCS\nP01\n1001\nA113\nAnchor M12\n\n7\nPCS\nP02\n\nThanks and Best Regards,";
const spaced=["Please quote these items.","Line","","Item","","Description","","Order Unit","","Order Qty","","Unit Cost","","Line Cost","","1","","A-300","","Valve assembly","","PCS","","12","","","","","","","Additional description - SS316 with 2 nuts","","Best regards"].join("\n");
describe("explicit vertical demand cells retain literal roles",()=>{
 it("binds separated manufacturer, part, multi-line technical description and ordered pair",()=>{
  const p=parsePlaintextDemandTable(part);expect(p.scope).toBe("recognized");expect(p.rows.map(r=>({description:r.description,quantity:r.quantityText,unit:r.unitText,line:r.sourceLine,header:r.headerLine}))).toEqual([
   {description:"Maker A PX-41 Valve assembly Includes 2 washers",quantity:"30",unit:"PCS",line:8,header:3},
   {description:"Maker B PY-52 Clamp 10 mm",quantity:"12",unit:"SET",line:14,header:3}
  ]);expect(p.rows[0].quantitySpan.sourceLine).toBe(12);expect(p.rows[0].unitSpan.sourceLine).toBe(12);
 });
 it("uses fixed cells and preserves code/detail but excludes PR and plant, including blank additional details",()=>{
  const p=parsePlaintextDemandTable(fixed);expect(p.scope).toBe("recognized");expect(p.rows.map(r=>r.description)).toEqual(["A113 Anchor M12 Grade SS316","A113 Anchor M12"]);expect(p.rows.map(r=>r.quantityText)).toEqual(["20","7"]);expect(p.rows[1].quantitySpan.sourceLine).toBe(20);expect(p.rows[1].unitSpan.sourceLine).toBe(21);
 });
 it("retains an explicitly singular additional description without treating component count as ordered amount",()=>{
  const p=parsePlaintextDemandTable(spaced);expect(p.scope).toBe("recognized");expect(p.rows).toHaveLength(1);expect(p.rows[0]).toMatchObject({description:"A-300 Valve assembly Additional description - SS316 with 2 nuts",quantityText:"12",unitText:"PCS"});
 });
 it("retains exact unsupported unit wording on its independent row, without converting the unit",()=>{
  const p=parsePlaintextDemandTable(fixed.replace("7\nPCS","7\nZZZ"));expect(p.scope).toBe("recognized");expect(p.rows).toHaveLength(2);expect(p.rows[1]).toMatchObject({sourceLine:16,quantityText:"7",unitText:"ZZZ",unitUnresolved:true});expect(procurementTableUnit(p.rows[1].unitText)).toBeNull();expect(p.unresolved).toEqual([]);expect(p.claimedLines).toContain(21);expect(p.ownerByLine).toContainEqual({sourceLine:21,owner:16});
 });
 it("retains opaque packaging codes only as exact typed units, no implicit factors or legacy promotion",()=>{
  const p=parsePlaintextDemandTable(fixed.replace("20\nPCS","20\nROL").replace("7\nPCS","7\nPAC"));expect(p.scope).toBe("recognized");expect(p.rows.map(r=>r.unitText)).toEqual(["ROL","PAC"]);
  for(const [raw,word] of [["ROL","roll"],["PAC","pack"]]){
   expect(procurementUnit(raw)).toBeNull();expect(procurementTableUnit(raw)).toBe(raw.toLowerCase());expect(requiresConfiguredFactor(raw)).toBe(true);
   expect(convertQuantity(7,raw,raw)).toBe(7);for(const other of [word,"pcs","m","kg"]){expect(convertQuantity(7,raw,other)).toBeNull();expect(convertQuantity(7,other,raw)).toBeNull();}
  }
  expect(procurementTableUnit("unknown")).toBeNull();expect(procurementUnit("ROL.")).toBeNull();expect(procurementTableUnit("PAC.")).toBeNull();
 });
 it("joins distant technical specification blocks only by unique exact literal product/size/class key",()=>{
  const hdr="Please quote the following.\nPR NO\nPR line item\nBPN\nQTY\nOUM\nDESCP\n";
  const first="100\n10\nBPN1\n5\nEA\nGASKET, SPIRAL, 2 IN, #150~",second="100\n20\nBPN2\n7\nEA\nGASKET, SPIRAL, 3 IN, #300~";
  const detail=(size:string,grade:string)=>size+'" #'+grade+' SPIRAL Gasket\nNPS / Class: '+size+'" (DN), Class '+grade+'\n\nRing Diameters: 4 mm\n\nConstruction: SS316';
  const body=[hdr+first,second,detail("3","300"),detail("4","600"),detail("2","150"),"Best regards"].join("\n\n");
  const p=parsePlaintextDemandTable(body);expect(p.scope).toBe("recognized");expect(p.rows.map(r=>[r.quantityText,r.unitText])).toEqual([["5","EA"],["7","EA"]]);expect(p.rows[0].description).toContain('2" #150 SPIRAL Gasket');expect(p.rows[0].description).not.toContain('3" #300');expect(p.rows[1].description).toContain('3" #300 SPIRAL Gasket');expect(p.rows[0].sourceLines.some((v,i)=>i>0&&v!==p.rows[0].sourceLines[i-1]+1)).toBe(true);
  for(const bad of [body.replace(detail("4","600"),detail("2","150")),body.replace(detail("2","150"),detail("2","300")),body.replace("Class 150","Class 300"),body.replace(first,first.replace("2 IN","3 IN").replace("#150","#300")),body.replace("Construction: SS316","Construction: Quantity: 500"),body.replace("GASKET, SPIRAL, 2 IN","GASKET, WOUND, 2 IN")]){const x=parsePlaintextDemandTable(bad);expect(x.scope).toBe("ambiguous");expect(x.rows).toHaveLength(0);expect(x.unresolved.length).toBeGreaterThan(0);}
 });
 it("rejects ambiguous, historical, repeat-header, malformed and non-demand forms",()=>{
  for(const body of [
   part.replace("Includes 2 washers","Quantity: 99"),
   part.replace("Please quote the requested parts.","Please find attached our quotation."),
   part.replace("Please quote the requested parts.","Please revise our quotation."),
   part.replace("Maker B","Manufacturer\nPart Number\nDescription\nQty\nMaker B"),
   part+"\nAnother item 20 PCS",
   part+"\n1. Additional bearing",
   fixed.replace("Anchor M12\nGrade SS316","Anchor M12\nPayment instructions"),
   fixed.replace("20\nPCS","20 or 25\nPCS"),
   spaced.replace("Best regards","2\n\nA-301\n\nAnother valve"),
   part.replace("Please quote the requested parts.","FYI")
  ]){const p=parsePlaintextDemandTable(body);expect(p.rows).toHaveLength(0);expect(p.scope).toBe("ambiguous");}
  expect(parsePlaintextDemandTable(part,{hasQuotedHistory:true}).rows).toHaveLength(0);
  expect(parsePlaintextDemandTable("Please quote:\nClamp\n22\nPCS").scope).toBe("none");const separate=parsePlaintextDemandTable("Please quote:\nPR NO\nPR line item\nBPN\nQTY\nOUM\nDESCP\n110\n1\n102\n5\nPCS\nGasket\n\nGasket detail grade SS316");expect(separate.scope).toBe("ambiguous");expect(separate.unresolved).toEqual([2]);expect(separate.rows).toHaveLength(0);
 });
});
it.skipIf(process.env.ARGUS_VERTICAL_TABLE_PROOF!=="1")("persists exact independently proposed native rows without duplicate replay, and retains unsupported unit as unknown",async()=>{
 const u=new URL(process.env.DATABASE_URL??"invalid://none");if(u.hostname!=="127.0.0.1"||!/^\/argus_vt_[0-9a-f]{12}_test_/.test(u.pathname)||process.env.ARGUS_TRANSPORT!=="recording"||!process.env.NODE_OPTIONS?.includes("integration-net-fence.cjs"))throw Error("Fenced disposable DB required");
 const fetch=vi.spyOn(globalThis,"fetch").mockImplementation(async()=>{throw Error("No network permitted")});
 try{const org=(await rawDb.organization.create({data:{slug:"vertical-"+randomUUID(),name:"Synthetic exact rows"}})).id;
 await runWithTenant({organizationId:org,source:"test"},async()=>{
  const body=fixed.replace("7\nPCS","7\nZZZ"),src={sourceId:"row-"+randomUUID(),sourceVersion:createHash("sha256").update(body).digest("hex"),body};
  const conv=await db.conversation.create({data:{channel:"EMAIL",externalId:randomUUID()}}),e=await db.enquiry.create({data:{publicRef:"ENQ-"+randomUUID(),channel:"EMAIL",conversationId:conv.id,rawText:body,status:"EXTRACTING",classification:"RFQ"}});
  const exact={sourceLine:9,description:"A113 Anchor M12 Grade SS316",quantityText:"20",unitText:"PCS"};
  const wrong=await db.$transaction(tx=>saveBodyDemand(tx,org,e.id,src,{sourceId:src.sourceId,sourceVersion:src.sourceVersion,rows:[{...exact,quantityText:"7"}]}));expect(wrong.ok).toBe(false);
  const a={sourceId:src.sourceId,sourceVersion:src.sourceVersion,rows:[exact]},first=await db.$transaction(tx=>saveBodyDemand(tx,org,e.id,src,a)),repeat=await db.$transaction(tx=>saveBodyDemand(tx,org,e.id,src,a));expect(first.ok).toBe(true);expect(repeat.recordIds).toEqual(first.recordIds);
  const stored=await db.enquiryItem.findMany({where:{enquiryId:e.id},select:{description:true,quantity:true,unit:true,rawText:true,sourceRef:true}});expect(stored).toHaveLength(1);expect(stored[0]).toMatchObject({description:exact.description,quantity:20,unit:"pcs",sourceRef:"message:"+src.sourceId+"#L9-L15",rawText:body.split("\n").slice(8,15).join("\n")});
  const unsupportedCell=await db.$transaction(tx=>saveBodyDemand(tx,org,e.id,src,{sourceId:src.sourceId,sourceVersion:src.sourceVersion,rows:[{sourceLine:18,description:"Anchor M12",quantityText:"7",unitText:"PCS"}]}));expect(unsupportedCell.ok).toBe(false);  // Explicit vertical identity fields may be retained from source only when
  // the model's entire literal core, source row, quantity and unit agree.
  const checkCore=async(text:string,sourceLine:number,core:string,full:string,q:string,uom:string,bad:string[])=>{
   const source={sourceId:"core-"+randomUUID(),sourceVersion:createHash("sha256").update(text).digest("hex"),body:text};
   const c=await db.conversation.create({data:{channel:"EMAIL",externalId:randomUUID()}}),x=await db.enquiry.create({data:{publicRef:"ENQ-"+randomUUID(),channel:"EMAIL",conversationId:c.id,rawText:text,status:"EXTRACTING",classification:"RFQ"}});
   const save=(description:string,quantityText=q,unitText=uom)=>db.$transaction(tx=>saveBodyDemand(tx,org,x.id,source,{sourceId:source.sourceId,sourceVersion:source.sourceVersion,rows:[{sourceLine,description,quantityText,unitText}]}));
   for(const b of bad)expect((await save(b)).ok).toBe(false);
   expect((await save(core,"999")).ok).toBe(false);expect((await save(core,q,"KG")).ok).toBe(false);
   const first=await save(core),again=await save(core),complete=await save(full);expect(first.ok).toBe(true);expect(again.recordIds).toEqual(first.recordIds);expect(complete.recordIds).toEqual(first.recordIds);
   const persisted=await db.enquiryItem.findMany({where:{enquiryId:x.id},select:{description:true,extractedJson:true,quantity:true,unit:true}});expect(persisted).toHaveLength(1);expect(persisted[0].description).toBe(full);const proof=JSON.parse(persisted[0].extractedJson!);expect(proof.modelDescriptionEvidence).toBe(core);expect(proof.bodyTableProof.identityFields.length).toBeGreaterThan(0);
  };
  await checkCore(part,8,"Valve assembly Includes 2 washers","Maker A PX-41 Valve assembly Includes 2 washers","30","PCS",["Valve assembly","Maker B PX-41 Valve assembly Includes 2 washers","PX-41 Valve assembly Includes 2 washers","Valve assembly Includes 2 washers EXTRA"]);
  await checkCore(spaced,16,"Valve assembly — SS316 with 2 nuts","A-300 Valve assembly Additional description - SS316 with 2 nuts","12","PCS",["Valve assembly — SS316","Valve assembly / SS316 with 2 nuts","A-301 Valve assembly Additional description - SS316 with 2 nuts"]);
  const duplicate=part.replace("Clamp 10 mm\n12 SET","Valve assembly\nIncludes 2 washers\n30 PCS");expect(parsePlaintextDemandTable(duplicate).rows.every(r=>!r.literalCoreAlternatives)).toBe(true);
expect((await db.$transaction(tx=>sourceWorklist(tx,org,e.id,src,null))).pendingSourceLines).toEqual([16]);
  const proposal={sourceId:src.sourceId,sourceVersion:src.sourceVersion,rows:[{sourceLine:16,description:"A113 Anchor M12",quantityText:"7",unitText:"ZZZ"}]};
  expect((await db.$transaction(tx=>saveBodyDemand(tx,org,e.id,src,{...proposal,rows:[{...proposal.rows[0],unitText:"PCS"}]}))).ok).toBe(false);
  const unresolved=await db.$transaction(tx=>saveBodyDemand(tx,org,e.id,src,proposal));expect(unresolved.ok).toBe(true);expect((await db.$transaction(tx=>saveBodyDemand(tx,org,e.id,src,proposal))).recordIds).toEqual(unresolved.recordIds);
  const unknown=await db.enquiryItem.findUniqueOrThrow({where:{id:unresolved.recordIds[0]}});expect(unknown).toMatchObject({quantity:7,unit:null,sourceRef:"message:"+src.sourceId+"#L16-L22"});expect(JSON.parse(unknown.extractedJson!).bodyTableProof).toMatchObject({unitText:"ZZZ",unitUnresolved:true});
  expect((await db.$transaction(tx=>sourceWorklist(tx,org,e.id,src,null))).pendingSourceLines).toEqual([]);expect(await db.approval.count()).toBe(0);expect(await db.supplierThread.count()).toBe(0);
 });expect(fetch).not.toHaveBeenCalled();expect(getRecordedTransportMessages()).toHaveLength(0);
 }finally{fetch.mockRestore();await rawDb.$disconnect();}
});
