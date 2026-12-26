import {expect, it} from "vitest";
import * as f from "./fixtures/argus-unattended";
import {rawDb,db} from "../src/lib/db";
import {runWithTenant} from "../src/lib/tenant";
import {randomUUID} from "node:crypto";
import JSZip from "jszip";
import {parseSupplierReplyText} from "../src/lib/unattended/extract";







import { assertIsolatedTestEnvironment } from "./acceptance/isolated-environment";

it("distinguishes a commercial pack size from an explicitly different physical product size",()=>{
  const row=f.lineBlock({lineNo:1,price:6,leadText:"2 days"})+" | MOQ 11 pcs | pack size 4 pcs";
  expect(parseSupplierReplyText(row).rows[0]).toMatchObject({packSize:4,moq:11,size:null});
  expect(parseSupplierReplyText(row+" | product size: 65 mm").rows[0]).toMatchObject({packSize:4,moq:11,size:"65 mm"});
});
it("keeps independent contemporaneous FX receipts separate without admitting same-tenant duplicates",async()=>{
  assertIsolatedTestEnvironment();const when=new Date("2026-11-01T03:00:00Z");
  for(const value of [3.7,3.25]){
    const o=await rawDb.organization.create({data:{slug:"fx-own-"+randomUUID(),name:"Private FX pricing test"}});
    await runWithTenant({organizationId:o.id,source:"test"},async()=>{
      const fact={base:"USD",quote:"AED",source:"Synthetic tenant-specific settlement rate",rate:value,fetchedAt:when};
      await db.exchangeRate.create({data:fact});
      expect((await db.exchangeRate.findMany({where:{base:"USD",quote:"AED",fetchedAt:when}})).map(x=>x.rate)).toEqual([value]);
      await expect(db.exchangeRate.create({data:fact})).rejects.toMatchObject({code:"P2002"});
    });
  }
});


