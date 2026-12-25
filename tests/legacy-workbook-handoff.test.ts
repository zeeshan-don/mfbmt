import {it,expect} from "vitest";
import {readFileSync} from "node:fs";
import {db} from "../src/lib/db";
import {planLegacyWorkbookHandoff,type LegacyWorkbookSnapshot} from "../src/lib/procurement/legacyWorkbookHandoff";
it.skipIf(!process.env.ARGUS_RECOVERY_SNAPSHOT)("rehearses the exact 19 existing line IDs in place and refuses changed evidence / prior effects; never inserts a replacement row",async()=>{
 expect(new URL(process.env.DATABASE_URL!).hostname).toBe("127.0.0.1");expect(process.env.NODE_ENV).toBe("test");expect(process.env.NODE_OPTIONS).toContain("integration-net-fence");expect(process.env.ARGUS_TRANSPORT).toBe("recording");
 const raw=readFileSync(process.env.ARGUS_VERIFIED_SAMPLE_XLSX!), s=JSON.parse(readFileSync(process.env.ARGUS_RECOVERY_SNAPSHOT!,"utf8")) as LegacyWorkbookSnapshot;
 const p=await planLegacyWorkbookHandoff(s,raw);expect(p.mode).toBe("PLAN_ONLY");expect(p.mappings).toHaveLength(19);expect(new Set(p.mappings.map(x=>x.id)).size).toBe(19);expect(p.sendAllowed).toBe(false);
 expect((await planLegacyWorkbookHandoff(s,raw)).digest).toBe(p.digest);
 for(const altered of [{...s,effects:{...s.effects,directOutbound:1}},{...s,rows:[{...s.rows[0],quantity:123456},...s.rows.slice(1)]},{...s,rows:[{...s.rows[0],confirmed:true},...s.rows.slice(1)]},{...s,rows:[{...s.rows[0],sourceAttachmentId:"other"},...s.rows.slice(1)]}])await expect(planLegacyWorkbookHandoff(altered,raw)).rejects.toThrow(/HANDOFF_/);
 // Isolated fixture only. Preserve the exact incident row and enquiry IDs, without real contacts.
 const org="org_mfbmt";await db.enquiry.create({data:{id:p.enquiryId,organizationId:org,publicRef:"LOCAL-REPLAY",channel:"EMAIL",rawText:"",classification:"RFQ"}});
 await db.enquiryItem.createMany({data:s.rows.map(x=>({organizationId:org,id:x.id,enquiryId:p.enquiryId,lineNo:x.lineNo,description:x.description,quantity:x.quantity,unit:x.unit,sourceKey:x.sourceKey,updatedAt:new Date(x.updatedAt)}))});
 const pre=await db.enquiryItem.findMany({where:{organizationId:org,enquiryId:p.enquiryId},orderBy:{lineNo:"asc"},select:{id:true}}), k="test-only-handoff:"+p.enquiryId;
 const rehearse=()=>db.$transaction(async tx=>{
   await tx.$queryRaw`SELECT id FROM "Enquiry" WHERE id=${p.enquiryId} AND "organizationId"=${org} FOR UPDATE`;
   const prior=await tx.appSetting.findFirst({where:{organizationId:org,key:k}});if(prior){if(prior.value!==p.digest)throw Error("CHECKPOINT_CHANGED");return "ALREADY_REHEARSED";}
   for(const x of p.mappings){const m=await tx.enquiryItem.updateMany({where:{id:x.id,organizationId:org,enquiryId:p.enquiryId,lineNo:x.lineNo,sourceKey:x.expectedOldKey,updatedAt:new Date(x.expectedOldUpdatedAt),retiredAt:null,specConfirmedAt:null},data:{sourceKey:x.newKey,description:x.description}});if(m.count!==1)throw Error("STALE_LINE");}
   await tx.appSetting.create({data:{organizationId:org,key:k,value:p.digest}});return "REHEARSED";},{timeout:30000});
 expect(await rehearse()).toBe("REHEARSED");expect(await rehearse()).toBe("ALREADY_REHEARSED");const post=await db.enquiryItem.findMany({where:{organizationId:org,enquiryId:p.enquiryId},orderBy:{lineNo:"asc"},select:{id:true,sourceKey:true}});expect(post.map(x=>x.id)).toEqual(pre.map(x=>x.id));expect(post.map(x=>x.sourceKey)).toEqual(p.mappings.map(x=>x.newKey));expect(await db.outboundMessage.count()).toBe(0);expect(await db.approval.count()).toBe(0);
},30000);
