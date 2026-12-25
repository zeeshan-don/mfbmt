import type {Prisma} from "@prisma/client";
/** Hosted search calls create conservative usage reservations before network. Keep their
 * spend separate from planner memory (which already accounts for planner/Governor calls),
 * and include unsuccessful or unsettled reservations in every subsequent case admission. */
export async function hostedSearchCaseSpend(tx:Prisma.TransactionClient,organizationId:string,enquiryId:string){
 const rows=await tx.aiUsage.findMany({where:{organizationId,enquiryId,jobType:"procurement.web.responses"},select:{estimatedCostUsd:true}});
 if(rows.some(r=>typeof r.estimatedCostUsd!=="number"||!Number.isFinite(r.estimatedCostUsd)||r.estimatedCostUsd<0))return null;
 return {calls:rows.length,usd:rows.reduce((n,r)=>n+r.estimatedCostUsd!,0)};
}
