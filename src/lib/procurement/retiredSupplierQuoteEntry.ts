import { db } from "../db";
import { requireTenantId } from "../tenant";
import { RETIRED_PROCUREMENT_REASON } from "./retiredWorkflow";

/** Only the historical per-line SupplierQuote entry family. Native grouped
 * RFQs and negotiation use the evidence-bound planning and dispatch services,
 * not these legacy per-line entry points. A single receipt preserves history
 * without modifying the quote, approval, or actual delivery record. */
export async function retiredSupplierQuoteEntry(quoteId: string, kind: "rfq" | "reminder" | "offer"): Promise<string> {
  const organizationId = await requireTenantId();
  const quote = await db.supplierQuote.findFirst({where:{id:quoteId,organizationId},select:{id:true}});
  if (quote) await db.appSetting.upsert({
    where:{organizationId_key:{organizationId,key:"procurement.retired-supplier-quote.v1:"+kind}},
    create:{organizationId,key:"procurement.retired-supplier-quote.v1:"+kind,value:JSON.stringify({v:1,kind,ref:quote.id,reason:RETIRED_PROCUREMENT_REASON})},
    update:{},
  });
  return RETIRED_PROCUREMENT_REASON;
}
