import {createHash} from "node:crypto";
import {Prisma} from "@prisma/client";
import {db} from "../db";
import {requireTenantId} from "../tenant";
import {procurementUnit} from "../catalog/procurementUnits";
import {parseJson} from "../json";
import {isStockStale} from "./matching";

type Tx=Pick<Prisma.TransactionClient,"inventoryStock"|"auditLog"|"product"|"user">;
const action="inventory.landed_unit_valuation_imported",entityType="InventoryStock";
const h=(s:string)=>createHash("sha256").update(s).digest("hex");
type Snapshot={organizationId:string;stockId:string;productId:string;locationId:string;sku:string;unit:string;onHand:number;stockAt:string;
 sourceDigest:string;rowNumber:number;unitCost:string;currency:string;sourceRef:string;basis:string;validUntil:string};
const money=/^(?:0|[1-9]\d{0,8})(?:\.\d{1,4})?$/;
export async function recordOwnerInventoryValuation(actorId:string,stock:{id:string;productId:string;locationId:string;quantityOnHand:number;lastUpdatedAt:Date},v:{sku:string;unit:string;sourceDigest:string;rowNumber:number;unitCost:string;currency:string;sourceRef:string;basis:string;validUntil:string}){
 const org=await requireTenantId(), unit=procurementUnit(v.unit),until=new Date(v.validUntil+"T23:59:59.999Z");
 if(!unit||!v.sku||!money.test(v.unitCost)||new Prisma.Decimal(v.unitCost).lte(0)||!(/^[A-Z]{3}$/.test(v.currency))||!Intl.supportedValuesOf("currency").includes(v.currency)||v.basis!=="ALL_IN_LANDED_EX_RECOVERABLE_TAX"||!(/^[a-f0-9]{64}$/.test(v.sourceDigest))||!Number.isSafeInteger(v.rowNumber)||v.rowNumber<2||!/^[A-Za-z0-9][A-Za-z0-9 ./_:-]{1,128}$/.test(v.sourceRef)||!/^\d{4}-\d\d-\d\d$/.test(v.validUntil)||!Number.isFinite(until.valueOf())||until.toISOString().slice(0,10)!==v.validUntil||until<=new Date())return false;
 const actor=await db.user.findFirst({where:{id:actorId,organizationId:org,isActive:true,role:"OWNER"},select:{id:true}});if(!actor)return false;
 const snapshot:Snapshot={organizationId:org,stockId:stock.id,productId:stock.productId,locationId:stock.locationId,sku:v.sku,unit,onHand:stock.quantityOnHand,stockAt:stock.lastUpdatedAt.toISOString(),sourceDigest:v.sourceDigest,rowNumber:v.rowNumber,unitCost:new Prisma.Decimal(v.unitCost).toFixed(4),currency:v.currency,sourceRef:v.sourceRef,basis:v.basis,validUntil:until.toISOString()};
 const metaJson=JSON.stringify(snapshot),id="valuation_"+h(JSON.stringify([org,actor.id,metaJson]));
 await db.auditLog.createMany({data:[{id,organizationId:org,action,entityType,entityId:stock.id,actorId:actor.id,actorLabel:"Authorized inventory import",metaJson}],skipDuplicates:true});return true;
}
// No guessed cost, missing-as-zero, cross-currency conversion, or combining differently valued locations.
// An updated physical stock row no longer matches an earlier imported valuation.
export async function currentStockValuation(c:Tx,org:string,productId:string,rawUnit:string,currency:string,now:Date){
 if(await requireTenantId()!==org)return null;
 const unit=procurementUnit(rawUnit),product=await c.product.findFirst({where:{id:productId,organizationId:org,isDemo:false},select:{sku:true,unit:true}});
 if(!unit||!product||procurementUnit(product.unit)!==unit)return null;
 const stocks=await c.inventoryStock.findMany({where:{organizationId:org,productId,quantityOnHand:{gt:0}},orderBy:{id:"asc"},take:51});
 if(!stocks.length||stocks.length>50||stocks.some(s=>s.source!=="IMPORT"||s.lastUpdatedAt>now||isStockStale(s.lastUpdatedAt,now)))return null;
 const refs:string[]=[],values:string[]=[],expires:number[]=[];
 for(const stock of stocks){
  const a=await c.auditLog.findFirst({where:{organizationId:org,entityId:stock.id,entityType,action},orderBy:[{createdAt:"desc"},{id:"asc"}]});
  const v=parseJson<Snapshot|null>(a?.metaJson??null,null);
  if(!a?.actorId||!v||a.id!=="valuation_"+h(JSON.stringify([org,a.actorId,a.metaJson]))||v.organizationId!==org||v.stockId!==stock.id||v.locationId!==stock.locationId||v.productId!==productId||v.sku!==product.sku||v.unit!==unit||v.onHand!==stock.quantityOnHand||v.stockAt!==stock.lastUpdatedAt.toISOString()||v.basis!=="ALL_IN_LANDED_EX_RECOVERABLE_TAX"||v.currency!==currency||!money.test(v.unitCost)||new Prisma.Decimal(v.unitCost).lte(0)||!Number.isFinite(Date.parse(v.validUntil))||Date.parse(v.validUntil)<=now.valueOf())return null;
  values.push(v.unitCost);refs.push(a.id);expires.push(Date.parse(v.validUntil));
 }
 if(new Set(values).size!==1)return null;
 return {unitCost:values[0],currency,unit,recordIds:refs,validUntil:new Date(Math.min(...expires)).toISOString(),source:"OWNER_IMPORTED_LANDED_VALUATION" as const};
}
