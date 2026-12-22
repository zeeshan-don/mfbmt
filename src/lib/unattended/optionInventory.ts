import type { Prisma } from "@prisma/client";
import { procurementUnit } from "../catalog/procurementUnits";
import { convertQuantity } from "../catalog/units";
import { isStockStale } from "../inventory/matching";
import { parseJson } from "../json";
import { getTenantId } from "../tenant";
import type { RequestedOptions } from "../workflow/sourceBackedOptions";
import type { OptionsStock } from "./optionSourcingBasis";

type Binding={buyerAddress:string;description:string;orderUnit:string;productId:string;sku:string;validUntil:string};
type StockBrief=Pick<RequestedOptions,"lineId"|"description"|"unit"|"quantity">;
type Context={organizationId:string;buyerAddress:string;brief:StockBrief;briefs:Iterable<StockBrief>;
 policy:{organizationId:string;escalationJson:string|null};now:Date;stored:OptionsStock};
const wording=(s:string)=>s.normalize("NFC").toLowerCase().trim().replace(/\s+/g," ");
const record=(v:unknown):v is Record<string,unknown>=>typeof v==="object"&&v!==null&&!Array.isArray(v);
function binding(v:unknown,now:Date):v is Binding {
 if(!record(v)||!["buyerAddress","description","orderUnit","productId","sku","validUntil"].every(k=>typeof v[k]==="string"&&v[k]&&String(v[k]).length<=320))return false;
 const end=new Date(v.validUntil as string).getTime();return Number.isFinite(end)&&end>now.getTime();
}
/** A broad buyer description does not identify a SKU. Only an explicit tenant-
 * configured, unexpired buyer/wording/unit -> SKU convention can refine an
 * options-only inquiry. This result is transient: it is never used to authorize
 * stock allocation, an offer, a purchase or a customer price. */
export async function resolveOptionInventory(c:Pick<Prisma.TransactionClient,"product"|"organization">,i:Context):Promise<OptionsStock>{
 const unknown:OptionsStock={inventoryStatus:"CLARIFY",quantityFromStock:0,quantityToSource:i.brief.quantity,matchedProductId:null,
   stockMatchStatus:null,checkedAt:i.now,stale:false};
 // Do not turn a stale legacy check or failed check into proof of zero.
 const fallback=i.stored.matchedProductId||i.stored.quantityFromStock>0?unknown:
   i.stored.inventoryStatus==="NONE"?{...i.stored,inventoryStatus:"CLARIFY"}:i.stored;
 if(getTenantId()!==i.organizationId||i.policy.organizationId!==i.organizationId||!Number.isFinite(i.now.valueOf()))return {...unknown,checkedAt:null,stale:true};
 const settings=parseJson<unknown>(i.policy.escalationJson,null);
 if(!record(settings)||!Array.isArray(settings.optionInventoryBindings)||settings.optionInventoryBindings.length>300)return fallback;
 const valid=settings.optionInventoryBindings.filter(v=>binding(v,i.now)&&v.buyerAddress.trim().toLowerCase()===i.buyerAddress.toLowerCase().trim()) as Binding[];
 const matches=(b:StockBrief)=>valid.filter(v=>wording(v.description)===wording(b.description)&&procurementUnit(v.orderUnit)!==null&&procurementUnit(v.orderUnit)===procurementUnit(b.unit));
 const selected=matches(i.brief);
 if(selected.length!==1)return fallback;
 const [bound]=selected;
 const business=await c.organization.findFirst({where:{id:i.organizationId},select:{inventoryMode:true}});
 if(business?.inventoryMode!=="STOCK_FIRST")return unknown;
 // A common SKU for independent lines cannot be counted twice. Continue their
 // nonbinding price research; a joint stock allocation is a later stage.
 if(Array.from(i.briefs).some(b=>b.lineId!==i.brief.lineId&&matches(b).some(m=>m.productId===bound.productId)))return unknown;
 const row=await c.product.findFirst({where:{id:bound.productId,organizationId:i.organizationId,sku:bound.sku,isDemo:false},
  select:{id:true,unit:true,stocks:{where:{organizationId:i.organizationId},select:{location:{select:{organizationId:true,isDemo:true}},quantityOnHand:true,quantityReserved:true,lastUpdatedAt:true}}}});
 if(!row||!row.stocks.length||row.stocks.some(s=>s.location.organizationId!==i.organizationId||s.location.isDemo||!Number.isFinite(s.quantityOnHand)||
  !Number.isFinite(s.quantityReserved)||s.quantityOnHand<0||s.quantityReserved<0||s.quantityReserved>s.quantityOnHand||
  !Number.isFinite(s.lastUpdatedAt.getTime())||s.lastUpdatedAt>i.now||isStockStale(s.lastUpdatedAt,i.now)))return unknown;
 const from=procurementUnit(row.unit),to=procurementUnit(i.brief.unit);if(!from||!to)return unknown;
 const available=convertQuantity(row.stocks.reduce((n,s)=>n+s.quantityOnHand-s.quantityReserved,0),from,to);
 if(available===null||!Number.isFinite(available)||available<0)return unknown;
 const qty=Math.min(i.brief.quantity,available),remaining=i.brief.quantity-qty;
 return {inventoryStatus:remaining===0?"AVAILABLE":qty>0?"PARTIAL":"NONE",quantityFromStock:qty,quantityToSource:remaining,
  matchedProductId:row.id,stockMatchStatus:"EXACT",stale:false,checkedAt:i.now};
}
