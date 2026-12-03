/**
 * Wipe everything inside the org_mfbmt tenant (enquiries, sourcing, inventory,
 * suppliers, messages, contacts, quotations, attachments, outbound messages,
 * sales/purchase orders, etc.) while keeping the Organization row, the
 * owner@mfbmt.local / staff@mfbmt.local User rows, and their sessions intact.
 *
 * Usage:
 *   npx tsx src/scripts/wipe-tenant-data.ts
 *
 * The script prints the counts of deleted rows per table and the final row
 * counts for the org and both users so you can confirm the account identity is
 * preserved.
 */

import {db} from "../lib/db";
import {runWithTenant, requireTenantId} from "../lib/tenant";

const ORGANIZATION_ID = "org_mfbmt";
const USER_EMAILS_KEPT = new Set(["owner@mfbmt.local", "staff@mfbmt.local"]);

async function wipeTenantData() {
  // Confirm we are targeting the right tenant id even when run outside the web
  // process (scripts normally set TEST_ORGANIZATION_ID; this hard-codes the
  // wipe target so it cannot accidentally run against a different tenant).
  const effectiveOrgId = ORGANIZATION_ID;

  console.log(`Wiping tenant data for organizationId=${effectiveOrgId}`);
  console.log("Kept: Organization row, Users (owner@mfbmt.local, staff@mfbmt.local) and their sessions.\n");

  const summary: Array<{table: string; deleted: number}> = [];

  async function deleteMany(model: any, where: any) {
    const before = await model.count({where});
    await model.deleteMany({where});
    return before;
  }

  // Enquiries drive a lot of downstream rows; delete them first. Prisma
  // cascade on delete is configured on Organization -> child models, but here
  // we are clearing one tenant while keeping the Organization, so we clear the
  // child rows explicitly in a sensible order.
  const enquiriesBefore = await deleteMany(
    db.enquiry,
    {organizationId: effectiveOrgId}
  );
  summary.push({table: "Enquiry", deleted: enquiriesBefore});

  const enquiryItemsBefore = await deleteMany(
    db.enquiryItem,
    {organizationId: effectiveOrgId}
  );
  summary.push({table: "EnquiryItem", deleted: enquiryItemsBefore});

  const conversationsBefore = await deleteMany(
    db.conversation,
    {organizationId: effectiveOrgId}
  );
  summary.push({table: "Conversation", deleted: conversationsBefore});

  const messagesBefore = await deleteMany(
    db.message,
    {organizationId: effectiveOrgId}
  );
  summary.push({table: "Message", deleted: messagesBefore});

  const attachmentsBefore = await deleteMany(
    db.attachment,
    {organizationId: effectiveOrgId}
  );
  summary.push({table: "Attachment", deleted: attachmentsBefore});

  const documentPackagesBefore = await deleteMany(
    db.documentPackage,
    {organizationId: effectiveOrgId}
  );
  summary.push({table: "DocumentPackage", deleted: documentPackagesBefore});

  const contactsBefore = await deleteMany(
    db.contact,
    {organizationId: effectiveOrgId}
  );
  summary.push({table: "Contact", deleted: contactsBefore});

  const excludedContactsBefore = await deleteMany(
    db.excludedContact,
    {organizationId: effectiveOrgId}
  );
  summary.push({table: "ExcludedContact", deleted: excludedContactsBefore});

  const suppliersBefore = await deleteMany(
    db.supplier,
    {organizationId: effectiveOrgId}
  );
  summary.push({table: "Supplier", deleted: suppliersBefore});

  const supplierContactsBefore = await deleteMany(
    db.supplierContact,
    {organizationId: effectiveOrgId}
  );
  summary.push({table: "SupplierContact", deleted: supplierContactsBefore});

  const supplierProductsBefore = await deleteMany(
    db.supplierProduct,
    {organizationId: effectiveOrgId}
  );
  summary.push({table: "SupplierProduct", deleted: supplierProductsBefore});

  const supplierOffersBefore = await deleteMany(
    db.supplierOffer,
    {organizationId: effectiveOrgId}
  );
  summary.push({table: "SupplierOffer", deleted: supplierOffersBefore});

  const supplierQuotesBefore = await deleteMany(
    db.supplierQuote,
    {organizationId: effectiveOrgId}
  );
  summary.push({table: "SupplierQuote", deleted: supplierQuotesBefore});

  const supplierQuoteItemsBefore = await deleteMany(
    db.supplierQuoteItem,
    {organizationId: effectiveOrgId}
  );
  summary.push({table: "SupplierQuoteItem", deleted: supplierQuoteItemsBefore});

  const supplierEmailRepliesBefore = await deleteMany(
    db.supplierEmailReply,
    {organizationId: effectiveOrgId}
  );
  summary.push({table: "SupplierEmailReply", deleted: supplierEmailRepliesBefore});

  const researchRunsBefore = await deleteMany(
    db.researchRun,
    {organizationId: effectiveOrgId}
  );
  summary.push({table: "ResearchRun", deleted: researchRunsBefore});

  const researchQueriesBefore = await deleteMany(
    db.researchQuery,
    {organizationId: effectiveOrgId}
  );
  summary.push({table: "ResearchQuery", deleted: researchQueriesBefore});

  const researchSourcesBefore = await deleteMany(
    db.researchSource,
    {organizationId: effectiveOrgId}
  );
  summary.push({table: "ResearchSource", deleted: researchSourcesBefore});

  const researchPagesBefore = await deleteMany(
    db.researchPage,
    {organizationId: effectiveOrgId}
  );
  summary.push({table: "ResearchPage", deleted: researchPagesBefore});

  const researchEvidenceBefore = await deleteMany(
    db.researchEvidence,
    {organizationId: effectiveOrgId}
  );
  summary.push({table: "ResearchEvidence", deleted: researchEvidenceBefore});

  const researchCandidatesBefore = await deleteMany(
    db.researchCandidate,
    {organizationId: effectiveOrgId}
  );
  summary.push({table: "ResearchCandidate", deleted: researchCandidatesBefore});

  const researchEventsBefore = await deleteMany(
    db.researchEvent,
    {organizationId: effectiveOrgId}
  );
  summary.push({table: "ResearchEvent", deleted: researchEventsBefore});

  const researchCostReservationsBefore = await deleteMany(
    db.researchCostReservation,
    {organizationId: effectiveOrgId}
  );
  summary.push({table: "ResearchCostReservation", deleted: researchCostReservationsBefore});

  const searchSessionsBefore = await deleteMany(
    db.searchSession,
    {organizationId: effectiveOrgId}
  );
  summary.push({table: "SearchSession", deleted: searchSessionsBefore});

  const searchQueriesBefore = await deleteMany(
    db.searchQuery,
    {organizationId: effectiveOrgId}
  );
  summary.push({table: "SearchQuery", deleted: searchQueriesBefore});

  const searchResultsBefore = await deleteMany(
    db.searchResult,
    {organizationId: effectiveOrgId}
  );
  summary.push({table: "SearchResult", deleted: searchResultsBefore});

  const productsBefore = await deleteMany(
    db.product,
    {organizationId: effectiveOrgId}
  );
  summary.push({table: "Product", deleted: productsBefore});

  const productSpecificationsBefore = await deleteMany(
    db.productSpecification,
    {organizationId: effectiveOrgId}
  );
  summary.push({table: "ProductSpecification", deleted: productSpecificationsBefore});

  const inventoryLocationsBefore = await deleteMany(
    db.inventoryLocation,
    {organizationId: effectiveOrgId}
  );
  summary.push({table: "InventoryLocation", deleted: inventoryLocationsBefore});

  const inventoryStocksBefore = await deleteMany(
    db.inventoryStock,
    {organizationId: effectiveOrgId}
  );
  summary.push({table: "InventoryStock", deleted: inventoryStocksBefore});

  const inventoryMovementsBefore = await deleteMany(
    db.inventoryMovement,
    {organizationId: effectiveOrgId}
  );
  summary.push({table: "InventoryMovement", deleted: inventoryMovementsBefore});

  const approvalsBefore = await deleteMany(
    db.approval,
    {organizationId: effectiveOrgId}
  );
  summary.push({table: "Approval", deleted: approvalsBefore});

  const customerQuotationsBefore = await deleteMany(
    db.customerQuotation,
    {organizationId: effectiveOrgId}
  );
  summary.push({table: "CustomerQuotation", deleted: customerQuotationsBefore});

  const customerQuotationItemsBefore = await deleteMany(
    db.customerQuotationItem,
    {organizationId: effectiveOrgId}
  );
  summary.push({table: "CustomerQuotationItem", deleted: customerQuotationItemsBefore});

  const customersBefore = await deleteMany(
    db.customer,
    {organizationId: effectiveOrgId}
  );
  summary.push({table: "Customer", deleted: customersBefore});

  const customerContactsBefore = await deleteMany(
    db.customerContact,
    {organizationId: effectiveOrgId}
  );
  summary.push({table: "CustomerContact", deleted: customerContactsBefore});

  const pricingRulesBefore = await deleteMany(
    db.pricingRule,
    {organizationId: effectiveOrgId}
  );
  summary.push({table: "PricingRule", deleted: pricingRulesBefore});

  const materialEquivalencesBefore = await deleteMany(
    db.materialEquivalence,
    {organizationId: effectiveOrgId}
  );
  summary.push({table: "MaterialEquivalence", deleted: materialEquivalencesBefore});

  const integrationsBefore = await deleteMany(
    db.integration,
    {organizationId: effectiveOrgId}
  );
  summary.push({table: "Integration", deleted: integrationsBefore});

  const ownerInvitationsBefore = await deleteMany(
    db.ownerInvitation,
    {organizationId: effectiveOrgId}
  );
  summary.push({table: "OwnerInvitation", deleted: ownerInvitationsBefore});

  const mfaChallengesBefore = await deleteMany(
    db.mfaChallenge,
    {organizationId: effectiveOrgId}
  );
  summary.push({table: "MfaChallenge", deleted: mfaChallengesBefore});

  const backgroundJobsBefore = await deleteMany(
    db.backgroundJob,
    {organizationId: effectiveOrgId}
  );
  summary.push({table: "BackgroundJob", deleted: backgroundJobsBefore});

  const webhookEventsBefore = await deleteMany(
    db.webhookEvent,
    {organizationId: effectiveOrgId}
  );
  summary.push({table: "WebhookEvent", deleted: webhookEventsBefore});

  const numberSequencesBefore = await deleteMany(
    db.numberSequence,
    {organizationId: effectiveOrgId}
  );
  summary.push({table: "NumberSequence", deleted: numberSequencesBefore});

  const auditLogsBefore = await deleteMany(
    db.auditLog,
    {organizationId: effectiveOrgId}
  );
  summary.push({table: "AuditLog", deleted: auditLogsBefore});

  const notificationsBefore = await deleteMany(
    db.notification,
    {organizationId: effectiveOrgId}
  );
  summary.push({table: "Notification", deleted: notificationsBefore});

  const exchangeRatesBefore = await deleteMany(
    db.exchangeRate,
    {organizationId: effectiveOrgId}
  );
  summary.push({table: "ExchangeRate", deleted: exchangeRatesBefore});

  const appSettingsBefore = await deleteMany(
    db.appSetting,
    {organizationId: effectiveOrgId}
  );
  summary.push({table: "AppSetting", deleted: appSettingsBefore});

  const aiUsagesBefore = await deleteMany(
    db.aiUsage,
    {organizationId: effectiveOrgId}
  );
  summary.push({table: "AiUsage", deleted: aiUsagesBefore});

  const searchCacheBefore = await deleteMany(
    db.searchCache,
    {organizationId: effectiveOrgId}
  );
  summary.push({table: "SearchCache", deleted: searchCacheBefore});

  const productPackagingBefore = await deleteMany(
    db.productPackaging,
    {organizationId: effectiveOrgId}
  );
  summary.push({table: "ProductPackaging", deleted: productPackagingBefore});

  const stockReservationsBefore = await deleteMany(
    db.stockReservation,
    {organizationId: effectiveOrgId}
  );
  summary.push({table: "StockReservation", deleted: stockReservationsBefore});

  const outboundMessagesBefore = await deleteMany(
    db.outboundMessage,
    {organizationId: effectiveOrgId}
  );
  summary.push({table: "OutboundMessage", deleted: outboundMessagesBefore});

  const salesOrdersBefore = await deleteMany(
    db.salesOrder,
    {organizationId: effectiveOrgId}
  );
  summary.push({table: "SalesOrder", deleted: salesOrdersBefore});

  const salesOrderLinesBefore = await deleteMany(
    db.salesOrderLine,
    {organizationId: effectiveOrgId}
  );
  summary.push({table: "SalesOrderLine", deleted: salesOrderLinesBefore});

  const purchaseOrdersBefore = await deleteMany(
    db.purchaseOrder,
    {organizationId: effectiveOrgId}
  );
  summary.push({table: "PurchaseOrder", deleted: purchaseOrdersBefore});

  const purchaseOrderLinesBefore = await deleteMany(
    db.purchaseOrderLine,
    {organizationId: effectiveOrgId}
  );
  summary.push({table: "PurchaseOrderLine", deleted: purchaseOrderLinesBefore});

  const purchaseOrderVersionsBefore = await deleteMany(
    db.purchaseOrderVersion,
    {organizationId: effectiveOrgId}
  );
  summary.push({table: "PurchaseOrderVersion", deleted: purchaseOrderVersionsBefore});

  const supplierAcknowledgementsBefore = await deleteMany(
    db.supplierAcknowledgement,
    {organizationId: effectiveOrgId}
  );
  summary.push({table: "SupplierAcknowledgement", deleted: supplierAcknowledgementsBefore});

  const goodsReceiptsBefore = await deleteMany(
    db.goodsReceipt,
    {organizationId: effectiveOrgId}
  );
  summary.push({table: "GoodsReceipt", deleted: goodsReceiptsBefore});

  const goodsReceiptLinesBefore = await deleteMany(
    db.goodsReceiptLine,
    {organizationId: effectiveOrgId}
  );
  summary.push({table: "GoodsReceiptLine", deleted: goodsReceiptLinesBefore});

  const deliveriesBefore = await deleteMany(
    db.delivery,
    {organizationId: effectiveOrgId}
  );
  summary.push({table: "Delivery", deleted: deliveriesBefore});

  const deliveryLinesBefore = await deleteMany(
    db.deliveryLine,
    {organizationId: effectiveOrgId}
  );
  summary.push({table: "DeliveryLine", deleted: deliveryLinesBefore});

  const customerInvoicesBefore = await deleteMany(
    db.customerInvoice,
    {organizationId: effectiveOrgId}
  );
  summary.push({table: "CustomerInvoice", deleted: customerInvoicesBefore});

  const customerInvoiceLinesBefore = await deleteMany(
    db.customerInvoiceLine,
    {organizationId: effectiveOrgId}
  );
  summary.push({table: "CustomerInvoiceLine", deleted: customerInvoiceLinesBefore});

  const customerPaymentsBefore = await deleteMany(
    db.customerPayment,
    {organizationId: effectiveOrgId}
  );
  summary.push({table: "CustomerPayment", deleted: customerPaymentsBefore});

  const paymentAllocationsBefore = await deleteMany(
    db.paymentAllocation,
    {organizationId: effectiveOrgId}
  );
  summary.push({table: "PaymentAllocation", deleted: paymentAllocationsBefore});

  const supplierBillsBefore = await deleteMany(
    db.supplierBill,
    {organizationId: effectiveOrgId}
  );
  summary.push({table: "SupplierBill", deleted: supplierBillsBefore});

  const supplierPaymentsBefore = await deleteMany(
    db.supplierPayment,
    {organizationId: effectiveOrgId}
  );
  summary.push({table: "SupplierPayment", deleted: supplierPaymentsBefore});

  const orderStatusEventsBefore = await deleteMany(
    db.orderStatusEvent,
    {organizationId: effectiveOrgId}
  );
  summary.push({table: "OrderStatusEvent", deleted: orderStatusEventsBefore});

  const orderDiscrepanciesBefore = await deleteMany(
    db.orderDiscrepancy,
    {organizationId: effectiveOrgId}
  );
  summary.push({table: "OrderDiscrepancy", deleted: orderDiscrepanciesBefore});

  const customerAcceptanceReviewsBefore = await deleteMany(
    db.customerAcceptanceReview,
    {organizationId: effectiveOrgId}
  );
  summary.push({table: "CustomerAcceptanceReview", deleted: customerAcceptanceReviewsBefore});

  console.log("\nDeleted rows per table:");
  for (const row of summary) {
    console.log(`  ${row.table.padEnd(30)} ${row.deleted}`);
  }

  const totalDeleted = summary.reduce((s, r) => s + r.deleted, 0);
  console.log(`\nTotal rows deleted from tenant: ${totalDeleted}\n`);

  // Confirm the account identity is still there.
  const organization = await db.organization.findUnique({
    where: {id: effectiveOrgId},
    select: {id: true, slug: true, name: true},
  });
  console.log("Organization (kept):", JSON.stringify(organization, null, 2));

  const users = await db.user.findMany({
    where: {organizationId: effectiveOrgId, email: {in: [...USER_EMAILS_KEPT]}},
    select: {id: true, email: true, name: true, role: true, isActive: true},
  });
  console.log("Users (kept):", JSON.stringify(users, null, 2));

  const userIds = users.map((u) => u.id);
  const sessions = await db.session.count({
    where: {organizationId: effectiveOrgId, userId: {in: userIds}},
  });
  console.log("Sessions for kept users (kept):", sessions);

  console.log("\nWipe complete. The owner@mfbmt.local / staff@mfbmt.local accounts and their");
  console.log("sessions are intact; only the tenant's business data was removed.");
}

async function reportTenantData() {
  console.log(`Reading tenant data for organizationId=${ORGANIZATION_ID} (dry run)
`);

  const tableNames = [
    "Enquiry",
    "EnquiryItem",
    "Conversation",
    "Message",
    "Attachment",
    "DocumentPackage",
    "Contact",
    "ExcludedContact",
    "Supplier",
    "SupplierContact",
    "SupplierProduct",
    "SupplierOffer",
    "SupplierQuote",
    "SupplierQuoteItem",
    "SupplierEmailReply",
    "ResearchRun",
    "ResearchQuery",
    "ResearchSource",
    "ResearchPage",
    "ResearchEvidence",
    "ResearchCandidate",
    "ResearchEvent",
    "ResearchCostReservation",
    "SearchSession",
    "SearchQuery",
    "SearchResult",
    "Product",
    "ProductSpecification",
    "InventoryLocation",
    "InventoryStock",
    "InventoryMovement",
    "Approval",
    "CustomerQuotation",
    "CustomerQuotationItem",
    "Customer",
    "CustomerContact",
    "PricingRule",
    "MaterialEquivalence",
    "Integration",
    "OwnerInvitation",
    "MfaChallenge",
    "BackgroundJob",
    "WebhookEvent",
    "NumberSequence",
    "AuditLog",
    "Notification",
    "ExchangeRate",
    "AppSetting",
    "AiUsage",
    "SearchCache",
    "ProductPackaging",
    "StockReservation",
    "OutboundMessage",
    "SalesOrder",
    "SalesOrderLine",
    "PurchaseOrder",
    "PurchaseOrderLine",
    "PurchaseOrderVersion",
    "SupplierAcknowledgement",
    "GoodsReceipt",
    "GoodsReceiptLine",
    "Delivery",
    "DeliveryLine",
    "CustomerInvoice",
    "CustomerInvoiceLine",
    "CustomerPayment",
    "PaymentAllocation",
    "SupplierBill",
    "SupplierPayment",
    "OrderStatusEvent",
    "OrderDiscrepancy",
    "CustomerAcceptanceReview",
  ];

  const models = [
    db.enquiry,
    db.enquiryItem,
    db.conversation,
    db.message,
    db.attachment,
    db.documentPackage,
    db.contact,
    db.excludedContact,
    db.supplier,
    db.supplierContact,
    db.supplierProduct,
    db.supplierOffer,
    db.supplierQuote,
    db.supplierQuoteItem,
    db.supplierEmailReply,
    db.researchRun,
    db.researchQuery,
    db.researchSource,
    db.researchPage,
    db.researchEvidence,
    db.researchCandidate,
    db.researchEvent,
    db.researchCostReservation,
    db.searchSession,
    db.searchQuery,
    db.searchResult,
    db.product,
    db.productSpecification,
    db.inventoryLocation,
    db.inventoryStock,
    db.inventoryMovement,
    db.approval,
    db.customerQuotation,
    db.customerQuotationItem,
    db.customer,
    db.customerContact,
    db.pricingRule,
    db.materialEquivalence,
    db.integration,
    db.ownerInvitation,
    db.mfaChallenge,
    db.backgroundJob,
    db.webhookEvent,
    db.numberSequence,
    db.auditLog,
    db.notification,
    db.exchangeRate,
    db.appSetting,
    db.aiUsage,
    db.searchCache,
    db.productPackaging,
    db.stockReservation,
    db.outboundMessage,
    db.salesOrder,
    db.salesOrderLine,
    db.purchaseOrder,
    db.purchaseOrderLine,
    db.purchaseOrderVersion,
    db.supplierAcknowledgement,
    db.goodsReceipt,
    db.goodsReceiptLine,
    db.delivery,
    db.deliveryLine,
    db.customerInvoice,
    db.customerInvoiceLine,
    db.customerPayment,
    db.paymentAllocation,
    db.supplierBill,
    db.supplierPayment,
    db.orderStatusEvent,
    db.orderDiscrepancy,
    db.customerAcceptanceReview,
  ];

  const counts: Array<{table: string; count: number}> = [];
  for (const model of models) {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const c = await (model as any).count({where: {organizationId: ORGANIZATION_ID}});
    counts.push({table: tableNames[models.indexOf(model)], count: c});
  }

  console.log("Existing rows for org_mfbmt (dry run):\n");
  for (const row of counts) {
    console.log(`  ${row.table.padEnd(30)} ${row.count}`);
  }


  console.log("Existing rows for org_mfbmt (dry run):\n");
  for (const row of counts) {
    console.log(`  ${String(row.table).padEnd(30)} ${row.count}`);
  }
  const dryTotal = counts.reduce((s, r) => s + r.count, 0);
  console.log(`\nTotal tenant rows: ${dryTotal}\n`);

  const organization = await db.organization.findUnique({
    where: {id: ORGANIZATION_ID},
    select: {id: true, slug: true, name: true},
  });
  console.log("Organization (would be kept):", JSON.stringify(organization, null, 2));

  const users = await db.user.findMany({
    where: {organizationId: ORGANIZATION_ID, email: {in: [...USER_EMAILS_KEPT]}},
    select: {id: true, email: true, name: true, role: true, isActive: true},
  });
  console.log("Users (would be kept):", JSON.stringify(users, null, 2));

  const userIds = users.map((u) => u.id);
  const sessions = await db.session.count({
    where: {organizationId: ORGANIZATION_ID, userId: {in: userIds}},
  });
  console.log("Sessions for kept users (would be kept):", sessions);
}

const DRY_RUN = process.argv.includes("--dry-run");

async function main() {
  await runWithTenant(
    {organizationId: ORGANIZATION_ID, source: "internal"},
    DRY_RUN ? reportTenantData : wipeTenantData
  );
}

main()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error("Operation failed:", err);
    process.exit(1);
  });

