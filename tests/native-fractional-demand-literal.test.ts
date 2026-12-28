import {randomUUID,createHash} from "node:crypto";
import {expect,it} from "vitest";
import {db,rawDb} from "../src/lib/db";
import {runWithTenant} from "../src/lib/tenant";
import {saveBodyDemand,sourceWorklist} from "../src/lib/procurement/responsesDemand";
it("binds authored numbered fractional and other digit-leading sizes without changing order quantities",async()=>{
 const url=new URL(process.env.DATABASE_URL!);if(url.hostname!=="127.0.0.1"||!/^\/argus_vt_[0-9a-f]{12}_test_/.test(url.pathname)||process.env.ARGUS_TRANSPORT!=="recording")throw Error("isolated fixture only");
 const org=(await rawDb.organization.create({data:{slug:"literal-"+randomUUID(),name:"Synthetic literal proof"}})).id;
 await runWithTenant({organizationId:org,source:"test"},async()=>{
 const products=[["M6 zinc-plated steel washer DIN 125",30],["M8 zinc-plated steel hex nut DIN 934",40],["M10 x 40 zinc-plated steel hex bolt DIN 933",25],["M12 stainless steel A4 hex nut DIN 934",12],["3/4 inch SS316 Class 150 gate valve",4],["1/2 inch SS316 threaded coupling BSP",10],["M16 x 70 stainless steel A4 hex bolt DIN 933",15]] as const;
 const body=["Please quote the following items.",...products.map(([d,q],i)=>`${i+1}. ${d} - ${q} PCS`)].join("\n");
 const conv=await db.conversation.create({data:{channel:"EMAIL",externalId:randomUUID()}}),e=await db.enquiry.create({data:{publicRef:"ENQ-"+randomUUID(),channel:"EMAIL",conversationId:conv.id,rawText:body,status:"EXTRACTING",classification:"RFQ"}});
 const sourceId="synthetic-"+randomUUID(),sourceVersion=createHash("sha256").update(body).digest("hex"),src={sourceId,sourceVersion,body};const rows=products.map(([description,q],i)=>({sourceLine:i+2,description:String(description),quantityText:String(q),unitText:"PCS"}));
 const save=(list:typeof rows)=>db.$transaction(tx=>saveBodyDemand(tx,org,e.id,src,{sourceId,sourceVersion,rows:list}));
 const partial=await save(rows.filter((_,i)=>i!==4&&i!==5));expect(partial.recordIds).toHaveLength(5);
 expect((await db.$transaction(tx=>sourceWorklist(tx,org,e.id,src,null))).pendingSourceLines).toEqual([6,7]);
 const bad=await save([{...rows[4],quantityText:"3"},{...rows[5],description:"SS316 threaded coupling BSP"}]);expect(bad.recordIds).toHaveLength(0);
 const exact=await save(rows.slice(4,6));console.log("FRACTIONAL_LITERAL_BIND_RESULT",JSON.stringify(exact));expect(exact.code).toBe("DEMAND_ROWS_STORED");expect(exact.recordIds).toHaveLength(2);
 const cursor=await db.$transaction(tx=>sourceWorklist(tx,org,e.id,src,null));expect(cursor.remainingSourceLineCount).toBe(0);
 const persisted=await db.enquiryItem.findMany({where:{enquiryId:e.id},orderBy:{lineNo:"asc"}});expect(persisted.map(r=>[r.lineNo,r.description,r.quantity,r.unit])).toEqual(products.map(([d,q],i)=>[i+1,d,q,"pcs"]));
 expect((await save(rows.slice(4,6))).recordIds).toEqual(exact.recordIds);expect(await db.enquiryItem.count({where:{enquiryId:e.id}})).toBe(7);
 });
});
