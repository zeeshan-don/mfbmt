import {Prisma} from "@prisma/client";
type Tx=Prisma.TransactionClient;
/** Read exact IEEE-754 bits from PostgreSQL, never the intermediary Prisma
 * decimal JSON encoder. Kept source-scoped; no commercial amount tolerance. */
export async function exactStoredWorkbookQuantities(tx:Tx,org:string,enquiryId:string,ids:string[]){
 if(!ids.length||ids.length>200)return new Map<string,number|null>();
 const rows=await tx.$queryRaw<{id:string;bits:string|null}[]>`SELECT "id",encode(float8send("quantity"),'hex') AS "bits" FROM "EnquiryItem" WHERE "organizationId"=${org} AND "enquiryId"=${enquiryId} AND "id" IN (${Prisma.join(ids)})`;
 return new Map<string,number|null>(rows.map(r=>[r.id,r.bits===null?null:/^[a-f0-9]{16}$/.test(r.bits)?Buffer.from(r.bits,"hex").readDoubleBE(0):NaN]));
}
export async function storedWorkbookQuantityMatches(tx:Tx,org:string,enquiryId:string,id:string,expected:number|null){
 const actual=(await exactStoredWorkbookQuantities(tx,org,enquiryId,[id])).get(id);
 return actual===expected;
}
/** This runs only immediately after a native XLSX source-bound row is created.
 * SQL's numeric cast preserves the original decimal-to-binary64 conversion
 * instead of an intermediate JSON Float serialization. No rounding or update
 * of any historical/owner-edited row; compare the underlying bits exactly. */
export async function bindNewWorkbookQuantity(tx:Tx,org:string,enquiryId:string,id:string,raw:string){
 if(!/^(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?(?:e[+-]?\d+)?$/i.test(raw))throw Error("WORKBOOK_QUANTITY_SYNTAX");
 const written=raw.replace(/,/g,""),expected=Number(written);
 if(!Number.isFinite(expected)||expected<=0||expected>Number.MAX_SAFE_INTEGER)throw Error("WORKBOOK_QUANTITY_OUT_OF_RANGE");
 await tx.$executeRaw`UPDATE "EnquiryItem" SET "quantity"=CAST(${written} AS double precision) WHERE "organizationId"=${org} AND "enquiryId"=${enquiryId} AND "id"=${id} AND "quantity" IS DISTINCT FROM CAST(${written} AS double precision)`;
 if(!await storedWorkbookQuantityMatches(tx,org,enquiryId,id,expected))throw Error("WORKBOOK_QUANTITY_STORAGE_MISMATCH");
}
