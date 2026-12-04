import { db } from "../db";
import { getWhatsAppConnection } from "../integrations/whatsapp";
import { getCurrentOrganization } from "../organization";
import { workerLiveness } from "../workflow/jobs";

export async function getOnboardingReadiness() {
  const [org, whatsapp, gmail, microsoft, products, rules, worker] = await Promise.all([
    getCurrentOrganization(),
    getWhatsAppConnection(),
    db.integration.findFirst({ where: { key: "GMAIL" } }),
    db.integration.findFirst({ where: { key: "MICROSOFT365" } }),
    db.product.count(),
    db.pricingRule.count({ where: { isActive: true } }),
    workerLiveness(),
  ]);
  const mailbox = [gmail, microsoft].find((integration) => integration?.status === "CONNECTED");
  const companyComplete = Boolean(org?.address && org?.email && (org?.taxRegistrationNumber || org?.legalName));
  const sourcingFirst = org?.inventoryMode === "SOURCING_FIRST";
  const inventoryConfigured = sourcingFirst || Boolean(org?.inventoryConfiguredAt) || products > 0;
  const workerHealthy = worker.status === "HEALTHY";
  const canComplete = Boolean(companyComplete && (whatsapp?.connected || mailbox) && inventoryConfigured && rules > 0 && workerHealthy);

  return { org, whatsapp, mailbox, products, rules, worker, companyComplete, sourcingFirst, inventoryConfigured, workerHealthy, canComplete };
}
