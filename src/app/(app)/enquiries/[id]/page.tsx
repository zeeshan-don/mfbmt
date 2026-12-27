import Link from "next/link";

import { notFound } from "next/navigation";

import { db } from "@/lib/db";

import { requirePermission, canSeeSupplierCosts } from "@/lib/auth";
import { enquirySenderDisplayInclude, enquiryDisplayNames } from "@/lib/enquiries/senderDisplay";

import { parseJson } from "@/lib/json";

import { buildSpecSummary } from "@/lib/catalog/normalize";

import { EMPTY_FASTENER_SPEC, parseFastenerSpecJson } from "@/lib/fasteners/spec";

import { evaluateFastenerReadiness } from "@/lib/fasteners/requirements";

import { FastenerReview } from "@/components/fastener-review";

import { BulkSpecReview } from "@/components/bulk-spec-review";

import { INDUSTRIAL_SCHEMAS, parseIndustrialSpecJson, withoutPackageValveMetadata } from "@/lib/catalog/industrialSpec";

import {


  INVENTORY_STATUS_LABELS,

  SOURCING_STATUS_LABELS,

  CLASSIFICATIONS,

  label,

} from "@/lib/constants";

import { currentInventoryCoverage } from "@/lib/inventory/currentCoverage";
import { inventoryCoverage } from "@/lib/inventory/coverage";
import { supplierSearchEligibility } from "@/lib/workflow/supplierSearchEligibility";
import { SupplierSearchControl } from "@/components/supplier-search-control";
import { activeProcurementLines, procurementReadiness, procurementSummary } from "@/lib/workflow/procurementReadiness";
import type { PacketItem, classifyProcurementPacket } from "@/lib/intake/procurementPacket";
import { formatDate, formatDateTime, formatMoney, formatQty, timeAgo, truncate } from "@/lib/format";

import { Badge, Button, ButtonLink, Card, CardHeader, EmptyState, Notice, statusTone, inputClass } from "@/components/ui";
import { ProcurementReview } from "@/components/procurement-review";
import { discoveryDisplay, discoverySummary, optionResearchDisplay, publicLeadUrl, providerOutcomeLabel, supplierContactStatusLabel, officialContactPageUrl } from "@/lib/workflow/sourcing-discovery-display";
import { loadOptionProviderUsage } from "@/lib/unattended/optionUsage";
import { publicSourcingEvidence } from "@/lib/workflow/sourcing-discovery-evidence";
import { ArgusSourcingPanel } from "@/components/argus-sourcing-panel";
import { previewOfferSelection } from "@/lib/unattended/selection";
import { selectArgusOfferAction } from "@/app/actions/unattended";
import { ArgusWorkspaceHeader } from "@/components/argus-workspace-header";
import { EnquiryWorkspaceOverview } from "@/components/enquiry-workspace-overview";
import { priorWorkflowReadOnly, priorWorkflowDetail } from "@/lib/enquiries/historical-workflow-display";
import { historicalTextForOwner } from "@/lib/procurement/historicalTextCorrespondence";
import { readNativeWorkbookPresentation, type NativeWorkbookPresentation } from "@/lib/enquiries/native-workbook-presentation";
import { enquiryOverviewAttention } from "@/lib/enquiries/overview-attention";
import { enquiryRfqSendAttention, enquirySupplierRecoveryAttention, latestOverviewJob } from "@/lib/enquiries/overview-send-attention";
import { enquiryNextStep, enquiryReviewPresentation, enquiryTab, enquiryTabHref } from "@/lib/enquiries/workspace";
import { attachmentIntegrityDetail, attachmentIntegrityTitle, currentAttachmentIntegrityDiagnostic,
  integrityContactSelect, readAttachmentIntegrityDiagnostic } from "@/lib/workflow/attachmentIntegrityDiagnostic";
import { currentFirstContactOfficeIds } from "@/lib/enquiries/current-first-contact-office";
import { firstOfficeDetail,firstOfficeTitle,readFirstContactOffice } from "@/lib/workflow/firstContactOffice";
import { currentWaImageIds } from "@/lib/enquiries/current-whatsapp-image";
import { readWaImage,waImageTitle } from "@/lib/workflow/whatsappImageReceipt";
import { currentUnknownImageIds } from "@/lib/enquiries/current-unknown-image";
import { currentFirstContactProducts,localProductsDetail,localProductsTitle } from "@/lib/workflow/firstContactLocalProducts";
import { readUnknownImageHold,unknownImageDetail,unknownImageTitle } from "@/lib/workflow/unknownSenderImageHold";
import { currentPartialCardIds } from "@/lib/enquiries/current-partial-card";
import { passiveCardDetail, passiveCardReason, passiveCardExceptionDetail, passiveCardExceptionReason, passiveImageDetail, passiveImageReason, readPassiveImageIntake } from "@/lib/workflow/passiveImageIntake";
import {currentUnverifiedOrderedTable,orderedTablePendingDetail,orderedTablePendingTitle} from "@/lib/workflow/orderedPngTable";
import { hasPassiveProductRouting } from "@/lib/workflow/passiveProductRouting";
import { PassiveProductEvidence } from "@/components/passive-product-evidence";
import { buildBuyerClarificationDraft } from "@/lib/enquiries/buyerClarificationDraft";
import { SellingPriceSimulator } from "@/components/selling-price-simulator";
import { businessStageLabel } from "@/lib/commercial/overview";
import { supplierReplyEvidenceId } from "@/lib/procurement/evidence";
import { EXACT_BODY_REPLAY_ACTION, previewExactBodyReplay } from "@/lib/workflow/exactBodyReplay";

import {

  updateItemAction,

  recheckStockAction,

  runSourcingAction,

  cancelSourcingAction,

  retryNativeWorkbookSourceAction,
  exactBodyReplayAction,

  reprocessEnquiryDocumentsAction,

  markDocumentPageUnreadableAction,

  markAsRfqAction,

  closeEnquiryAction,

  buildQuotationAction,

  deleteEnquiryAction,

} from "@/app/actions/enquiries";

import { FileText, Image as ImageIcon, MessageSquare, Paperclip, Search } from "lucide-react";

import { DocumentReviewCard } from "@/components/document-review";

import type { DocumentPackageSummary } from "@/lib/intake/documentIntelligence";

import type { RowSourceEvidence } from "@/lib/ai/rowEvidence";

import type { ExtractionResult } from "@/lib/validation/extraction";

import {readProcurementProgress} from "@/lib/procurement/ownerProgress";
import { recentProgressForEnquiry } from "@/lib/workflow/progress";
import { priceReplyReviewKey } from "@/lib/pricing/customerPriceReply";
import { replyWithApprovedPrice, replyWithApprovedPriceEmail } from "@/app/actions/priceReplies";



export const dynamic = "force-dynamic";

export const maxDuration = 300;



export default async function EnquiryDetailPage({

  params,

  searchParams,

}: {

  params: Promise<{ id: string }>;

  searchParams: Promise<{ error?: string; saved?: string; queued?: string; stock?: string; deleted?: string; quotation?: string; tab?: string | string[]; previewOffer?: string; sourcing?: string; extraction?: string; documents?: string; page?: string; bulk?: string; profile?: string }>;

}) {

  const user = await requirePermission("enquiries.view");

  const tz = user.organizationTimezone;

  const canViewCosts = canSeeSupplierCosts(user);


  const { id } = await params;

  const flags = await searchParams;
  const activeTab = enquiryTab(flags.tab, flags.previewOffer);
  const overviewTab = activeTab === "overview";
  const productsTab = activeTab === "products";
  const suppliersTab = activeTab === "supplier-quotes";
  const sellingTab = activeTab === "selling-price";
  const activityTab = activeTab === "activity";
  const suppliersHref = enquiryTabHref(id, "supplier-quotes");



  const storedEnquiry = await db.enquiry.findUnique({

    where: { id, organizationId: user.organizationId },

    include: {

      items: {
        where: activeProcurementLines,
        orderBy: { lineNo: "asc" },

        include: {

          offers: true,

          searchSessions: { orderBy: { startedAt: "desc" }, take: 1 },

        },

      },

      attachments: true,

      quotations: { orderBy: { version: "desc" } },

      approvals: { where: { status: "PENDING" } },
      ...enquirySenderDisplayInclude,

    },

  });



  if (!storedEnquiry) notFound();
  const customerDisplayName=(await enquiryDisplayNames([storedEnquiry],user.organizationId)).get(id);
  const repairLinkEligible=user.role==="OWNER"&&storedEnquiry.channel==="EMAIL"&&!storedEnquiry.archivedAt&&!storedEnquiry.isDemo&&storedEnquiry.status==="NEEDS_REVIEW"&&storedEnquiry.attachments.length===1&&storedEnquiry.attachments[0].mimeType==="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"&&storedEnquiry.items.length>0;
  const ownershipRows=await db.appSetting.findMany({where:{organizationId:user.organizationId,key:{in:["procurement.case.v2:"+id,"procurement.agent.run.v1:"+id,"procurement.case.triage.v1:"+id]}},select:{key:true}});
  const repairAlreadyNative=ownershipRows.length>0;
  const nativeSourceHeld=ownershipRows.length===3&&storedEnquiry.status==="EXTRACTING"&&!storedEnquiry.items.length&&await db.message.count({where:{organizationId:user.organizationId,enquiryId:id,channel:"EMAIL",direction:"INBOUND",processingStatus:"NEEDS_REVIEW",classification:"RFQ",classificationSource:"ai",classificationReason:{startsWith:"Native source intake remains incomplete ("}}})===1;
  const nativeSourceRetry=productsTab&&user.role==="OWNER"&&ownershipRows.length===3&&storedEnquiry.items.length===0&&storedEnquiry.publicRef.startsWith("CASE-")&&storedEnquiry.attachments.length===1&&storedEnquiry.attachments[0].mimeType==="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"&&(["NEW","NEEDS_REVIEW"].includes(storedEnquiry.status)||nativeSourceHeld)
    ? await (await import("@/lib/procurement/nativeWorkbookRetry")).previewNativeWorkbookRetry(id):null;
  const exactReplayCompleted = flags.extraction === "exact-completed" && user.role === "OWNER" &&
    await db.auditLog.count({ where: { entityType: "Enquiry", entityId: storedEnquiry.id, action: EXACT_BODY_REPLAY_ACTION } }) > 0;
  const exactReplayPreview = productsTab && user.role === "OWNER"
    ? await previewExactBodyReplay(user.organizationId, storedEnquiry.id, user.id)
    : null;
  const org = sellingTab && canViewCosts
    ? await db.organization.findUnique({ where: { id: user.organizationId }, select: { minMarginPct: true } })
    : null;
  const enquiry = {
    ...storedEnquiry,
    items: activityTab ? storedEnquiry.items : await currentInventoryCoverage(storedEnquiry.items),
  };
  const offerPreview =
    user.role === "OWNER" && flags.previewOffer
      ? await previewOfferSelection({ enquiryId: enquiry.id, offerVersionId: flags.previewOffer })
      : null;



  const messages = await db.message.findMany({
    where: { enquiryId: enquiry.id },
    orderBy: { receivedAt: "asc" },
    ...(!productsTab && !activityTab ? { take: 1 } : {}),
  });
  const originalMessage = messages.find(({ direction }) => direction === "INBOUND");
  const sourceMeta = parseJson<{attachmentFetchIncomplete?: boolean; bodyTruncated?: boolean; nativePendingCutoverV1?:boolean}>(originalMessage?.rawMeta ?? "{}", {});
  const historicalWorkflow=priorWorkflowReadOnly({enquiryId:id,publicRef:enquiry.publicRef,ownershipKeys:ownershipRows.map(r=>r.key),pendingCutover:sourceMeta.nativePendingCutoverV1});
  const priorCorrespondence=user.role==="OWNER"?await historicalTextForOwner(user.organizationId,user.id,id):[];
  const priorSupplierFiles=user.role==="OWNER"?await (await import("@/lib/procurement/unlinkedSupplierReceipt")).historicalSupplierAttachmentsForOwner(user.organizationId,user.id,id):[];
  // A separately detected source transport fault always wins over a product-only marker.
  const passiveProducts = hasPassiveProductRouting(enquiry) && originalMessage?.channel === "EMAIL"
    && !sourceMeta.attachmentFetchIncomplete && !sourceMeta.bodyTruncated && (originalMessage.body?.length ?? 0) < 20_000;
  const tablePending=await currentUnverifiedOrderedTable(enquiry,enquiry.items.length).catch(()=>false);
  const unknownImage=enquiry.reviewReason===unknownImageTitle && (await currentUnknownImageIds([enquiry])).has(enquiry.id);
  const localOffice=enquiry.reviewReason===firstOfficeTitle&&(await currentFirstContactOfficeIds([enquiry])).has(enquiry.id)?readFirstContactOffice(enquiry):null;
  const waLocal=enquiry.reviewReason===waImageTitle&&(await currentWaImageIds([enquiry])).has(enquiry.id)?readWaImage(enquiry):null;
  const localImageProducts=waLocal?.products??(unknownImage?currentFirstContactProducts(enquiry.extractedJson,readUnknownImageHold(enquiry)):null);
  const attachmentTitle=waLocal?waImageTitle:localImageProducts?localProductsTitle:unknownImageTitle;
  const attachmentDetail=localImageProducts?localProductsDetail:unknownImageDetail;
  const imageIntake = readPassiveImageIntake(enquiry);
  const currentCard=imageIntake?.kind==="ATTACHMENT_CARD_OBSERVED" && (await currentPartialCardIds([enquiry])).has(enquiry.id);
  const passiveImage = !!localOffice || !!waLocal || unknownImage || !!(imageIntake && (imageIntake.kind!=="ATTACHMENT_CARD_OBSERVED" || currentCard) && !enquiry.items.length && originalMessage?.channel==="EMAIL" &&
    originalMessage.id===imageIntake.messageId && originalMessage.processingStatus==="NEEDS_REVIEW" &&
    !sourceMeta.attachmentFetchIncomplete && !sourceMeta.bodyTruncated &&
    enquiry.attachments.length===imageIntake.attachments.length &&
    enquiry.attachments.every(file=>imageIntake.attachments.some(known=>known.id===file.id &&
      known.sha256===file.sha256 && file.processingStatus===(imageIntake.kind==="ATTACHMENT_CARD_OBSERVED"?known.processingStatus:"NEEDS_REVIEW"))));
  const partialCard=passiveImage && imageIntake?.kind==="ATTACHMENT_CARD_OBSERVED";
  const cardException=partialCard ? imageIntake.resolution : undefined;
  const cardTitle=cardException?passiveCardExceptionReason:passiveCardReason;
  const cardDetail=cardException?passiveCardExceptionDetail(cardException):passiveCardDetail;
  const integrityMarker=readAttachmentIntegrityDiagnostic(enquiry);
  const [integrityContact,integrityPolicy]=integrityMarker && !enquiry.items.length && originalMessage?.id===integrityMarker.messageId
    ? await Promise.all([
        db.contact.findUnique({where:{id:integrityMarker.contactId},select:integrityContactSelect}).catch(()=>null),
        db.sourcingPolicy.findFirst({select:{commercialWorkflow:true}}).catch(()=>null),
      ]) : [null,null];
  const attachmentIntegrity=!!(integrityMarker && currentAttachmentIntegrityDiagnostic(enquiry,enquiry.items.length,
    originalMessage,integrityContact,enquiry.attachments,integrityPolicy?.commercialWorkflow==="OWNER_APPROVAL"));
  const priceReplyDrafts = sellingTab ? await db.customerPriceReply.findMany({
    where: { message: { enquiryId: enquiry.id } },
    include: { message: { select: { body: true, channel: true, receivedAt: true, subject: true, fromAddress: true } }, product: { select: { sku: true, name: true } } },
    orderBy: { createdAt: "desc" },
  }) : [];

  const reviewScope = { enquiryId: enquiry.id, organizationId: user.organizationId };
  const [buyerOffers, priceComparisons, decisionPackages] = suppliersTab && canViewCosts
    ? await Promise.all([
      db.buyerOffer.findMany({ where: reviewScope, orderBy: { createdAt: "desc" } }),
      db.priceComparison.findMany({
        where: reviewScope,
        orderBy: { createdAt: "desc" },
        include: { findings: { where: { organizationId: user.organizationId } } },
      }),
      db.decisionPackage.findMany({ where: reviewScope, orderBy: { createdAt: "desc" } }),
    ])
    : [[], [], []] as const;

  const comparedOfferIds = priceComparisons.flatMap((comparison) =>
    comparison.independentOfferId ? [comparison.independentOfferId] : [],
  );
  const independentOffers = suppliersTab && canViewCosts ? await db.supplierOffer.findMany({
    where: {
      organizationId: user.organizationId,
      enquiryItem: reviewScope,
      ...(comparedOfferIds.length
        ? { id: { in: comparedOfferIds } }
        : { sourceType: "SUPPLIER_QUOTE", offerSource: { in: ["INDEPENDENT", "NEGOTIATED"] } }),
    },
    orderBy: { createdAt: "desc" },
  }) : [];
  const allSupplierOffers = suppliersTab && canViewCosts ? await db.supplierOffer.findMany({
    where: { organizationId: user.organizationId, enquiryItem: reviewScope },
    orderBy: { createdAt: "asc" },
  }) : [];
  const replyIds = [...new Set([...independentOffers, ...allSupplierOffers].flatMap((offer) => {
    const replyId = supplierReplyEvidenceId(offer);
    return replyId ? [replyId] : [];
  }))];
  const supplierReplies = replyIds.length ? await db.supplierEmailReply.findMany({
    where: {
      id: { in: replyIds },
      organizationId: user.organizationId,
      supplierQuote: { enquiryItem: reviewScope },
    },
    select: {
      id: true,
      subject: true,
      fromAddress: true,
      bodySummary: true,
      receivedAt: true,
      attachments: { where: { organizationId: user.organizationId }, select: { id: true, filename: true } },
    },
    orderBy: { receivedAt: "desc" },
  }) : [];

  const documentPackage = productsTab && enquiry.attachments.length

    ? await db.documentPackage.findFirst({

        where: { enquiryId: enquiry.id },

        orderBy: { createdAt: "desc" },

      })

    : null;

  const profiles = productsTab ? await db.savedProfile.findMany({

    where: { organizationId: enquiry.organizationId },

    orderBy: { createdAt: "desc" },

  }) : [];

  const documentSummary = documentPackage

    ? parseJson<DocumentPackageSummary | null>(documentPackage.summaryJson, null)

    : null;

  const reading = parseJson<Partial<ExtractionResult>>(enquiry.extractedJson, {});

  const catalogEntries = reading.catalogEntries ?? [];

  const catalogColumns = [

    ["size", "Size"], ["length", "Length"], ["material", "Material"],

    ["grade", "Grade"], ["finish", "Finish"], ["standard", "Standard"],

  ] as const;



  const procurementContext = parseJson<{
    procurement?: Pick<ReturnType<typeof classifyProcurementPacket>, "issues"> & {
      roles?: ReturnType<typeof classifyProcurementPacket>["decisions"];
    };
    customerContext?: { projectName?: string | null; certifications?: string[] };
  }>(enquiry.extractedJson, {});
  const customerInstructions = parseJson<string[]>(enquiry.customerInstructionsJson ?? "[]", []);

  const approvedCount = enquiry.items.filter((item) => item.approvedOfferId).length;

  const allCovered = enquiry.items.length > 0 && enquiry.items.every((item) => procurementReadiness(item).canRequest && (inventoryCoverage(item).covered || item.approvedOfferId));





  // Rows the vision pass was unsure about, or that failed per-row validation.

  // They wait for a human; every row without a flag continues automatically.

  const rowsToCheck = enquiry.items.flatMap((item) => {

    const review = parseJson<{

      rowReview?: { flags?: string[]; reasons?: string[]; reviewed?: boolean };

    }>(item.extractedJson, {}).rowReview;

    if (!review?.flags?.length || review.reviewed) return [];

    return [{ item, flags: review.flags, reasons: review.reasons ?? [] }];

  });

  const originalImage = enquiry.attachments.find((attachment) =>

    attachment.mimeType.startsWith("image/"),

  );

  // Durable checkpoints written by the worker. One indexed read, newest last, so

  // the owner sees what the system is doing instead of a blank spinner.

  const progress = activityTab ? await recentProgressForEnquiry(user.organizationId, enquiry.id, 6) : [];

  const ownerOverview = overviewTab && user.role === "OWNER";
  const workbookPresentation = overviewTab || productsTab ? await readNativeWorkbookPresentation(user.organizationId,enquiry.id,enquiry.items,enquiry.requiresReview) : new Map<string,NativeWorkbookPresentation>();
  const routineUnitRows = new Set(enquiry.items.filter(item=>workbookPresentation.get(item.id)?.sourceUnitOnly).map(item=>item.id));
  const routineUnitExample = enquiry.items.find(item=>routineUnitRows.has(item.id));
  const routineUnitDetail = routineUnitExample ? workbookPresentation.get(routineUnitExample.id)?.unitDetail : null;
  const workbookCaseState = [...workbookPresentation.values()].find(v=>v.caseDetail);
  const workbookCaseDetail = workbookCaseState?.caseDetail;
  const procurementProgress=ownerOverview?await readProcurementProgress(user.organizationId,enquiry.id):null;
  const [discoveryRows, latestPlan, latestQuote, evidence, supplierSends, latestJob, supplierRecovery, optionsUsage] = await Promise.all([
    overviewTab || suppliersTab ? db.sourcingDiscoveryLine.findMany({ where: { organizationId: user.organizationId, enquiryId: enquiry.id, enquiryItemId: { in: enquiry.items.map((item) => item.id) } }, select: { enquiryItemId: true, status: true, updatedAt: true, resultJson: true } }) : [],
    db.sourcingAllocationPlan.findFirst({ where: { enquiryId: enquiry.id }, orderBy: { version: "desc" } }),
    Promise.resolve(enquiry.quotations[0] ?? null),
    suppliersTab || ownerOverview ? publicSourcingEvidence(user.organizationId, enquiry.id) : [],
    ownerOverview ? enquiryRfqSendAttention(user.organizationId, enquiry.id) : [],
    ownerOverview ? latestOverviewJob(user.organizationId, enquiry.id) : null,
    ownerOverview ? enquirySupplierRecoveryAttention(user.organizationId, enquiry.id) : [],
    suppliersTab && canViewCosts ? loadOptionProviderUsage({organizationId:user.organizationId,enquiryId:enquiry.id}) : null,
  ]);
  const discoveryByItem = new Map(discoveryRows.map((row) => [row.enquiryItemId, row]));
  const discovery = discoverySummary(discoveryRows);
  const leadsByItem = new Map<string, Map<string, { name: string; url: string; missingCompoundSize: boolean; contactLabel: string; contactUrl: string | null }>>();
  const providerByItem = new Map<string, string>();
  for (const row of evidence) {
    const outcome = providerOutcomeLabel(row.outcome);
    if (outcome) providerByItem.set(row.enquiryItemId, outcome);
    const url = publicLeadUrl(row.url);
    if (!url || !row.name.trim()) continue;
    const leads = leadsByItem.get(row.enquiryItemId) ?? new Map();
    leads.set(new URL(url).hostname, { name: row.name.slice(0, 120), url, missingCompoundSize: row.missingCompoundSize, contactUrl: officialContactPageUrl(url, row.contactUrl), contactLabel: supplierContactStatusLabel({ contactCheckStatus: row.check, siteStatus: row.site, hasPublicEmail: row.email === "true", hasPublishedReviewEmail: row.reviewEmail === "true", hasContactForm: row.form === "true", hasPublicPhone: row.phone === "true" }) });
    leadsByItem.set(row.enquiryItemId, leads);
  }
  for (const row of discoveryRows) {
    const result = parseJson<{ providerOutcome?: string | null }>(row.resultJson, {});
    if (result?.providerOutcome === "OK") providerByItem.delete(row.enquiryItemId);
    else {
      const current = providerOutcomeLabel(result?.providerOutcome);
      if (current) providerByItem.set(row.enquiryItemId, current);
    }
  }
  const distinctReviewSuppliers = new Set([...leadsByItem.values()].flatMap((leads) => [...leads.keys()])).size;
  const activeWithoutQualified = discoveryRows.filter((row) => row.status === "DONE" && discoveryDisplay(row)?.label === "No qualifying suppliers");
  const reviewLines = activeWithoutQualified.filter((row) => leadsByItem.has(row.enquiryItemId)).length;
  const providerIssueLines = activeWithoutQualified.filter((row) => !leadsByItem.has(row.enquiryItemId) && providerByItem.has(row.enquiryItemId)).length;
  const planStandardCost = latestPlan?.standardTotal != null ? Number(latestPlan.standardTotal) : null;
  const planFasterCost = latestPlan?.fasterTotal != null ? Number(latestPlan.fasterTotal) : null;
  const quotationSelling = latestQuote ? latestQuote.subtotal : null;
  const impliedMargin =
    planStandardCost != null && quotationSelling != null && quotationSelling > 0
      ? (quotationSelling - planStandardCost) / quotationSelling
      : null;
  const fasterSelling =
    planFasterCost != null && impliedMargin != null && impliedMargin > 0 && impliedMargin < 1
      ? Math.round((planFasterCost / (1 - impliedMargin)) * 100) / 100
      : null;
  const workspaceDeliveryDate = latestPlan?.requiredDate ?? enquiry.deliveryDate ?? null;
  const deliveryLabelFor = (date: Date | null | undefined) =>
    date?.toLocaleDateString("en-GB", { weekday: "long", day: "numeric", month: "long", timeZone: "UTC" }) ?? null;
  const supplierApprovals = enquiry.approvals.filter((approval) => approval.type !== "CUSTOMER_QUOTATION");
  const quotationApprovals = enquiry.approvals.filter((approval) => approval.type === "CUSTOMER_QUOTATION");
  const tabApprovals = sellingTab ? quotationApprovals : supplierApprovals;
  const { total, readyForRfq } = overviewTab ? procurementSummary(enquiry.items) : { total: 0, readyForRfq: 0 };
  const attention = ownerOverview ? enquiryOverviewAttention({
    lines: enquiry.items.map((item) => {
      const readiness = procurementReadiness(item);
      return {
        id: item.id,
        lineNo: item.lineNo,
        needsProductReview: !passiveProducts && !readiness.canRequest && !routineUnitRows.has(item.id),
        productReviewReasons: readiness.reasons,
        covered: Boolean(item.approvedOfferId) || inventoryCoverage(item).covered,
      };
    }),
    discovery: discoveryRows,
    evidence,
    sends: supplierSends,
    recovery: supplierRecovery,
    latestJob,
  }) : null;
  const sourcingBlockers = attention?.sourcingCount ?? discovery.failed + discovery.noMatch;
  // Derived preview only. The current From must match a registered CUSTOMER
  // exactly, within this workspace, before the preview can show a recipient.
  const clarificationFrom = originalMessage?.channel === "EMAIL" ? originalMessage.fromAddress.trim() : "";
  const buyerClarification = !passiveProducts && !passiveImage && !attachmentIntegrity && !tablePending && (productsTab || overviewTab) && originalMessage && clarificationFrom
    ? await (async () => {
        const draftInput = { enquiry, message: originalMessage, lines: enquiry.items };
        const internalQuestions = buildBuyerClarificationDraft({ ...draftInput, buyer: null, excluded: false });
        if (!internalQuestions) return null;
        const scope = { organizationId: user.organizationId };
        const [buyer, exclusion] = await Promise.all([
          enquiry.contactId ? db.contact.findFirst({
            where: { ...scope, id: enquiry.contactId, kind: "CUSTOMER",
              email: { equals: clarificationFrom, mode: "insensitive" } },
            select: { organizationId: true, kind: true, email: true },
          }) : null,
          db.excludedContact.findFirst({
            where: { ...scope, identifier: { equals: clarificationFrom, mode: "insensitive" } },
            select: { id: true },
          }),
        ]);
        if (exclusion) return null;
        return buyer ? buildBuyerClarificationDraft({ ...draftInput, buyer, excluded: false }) : internalQuestions;
      })()
    : null;
  const buyerQuestionRows = new Set(buyerClarification?.questions.map(q => q.lineId) ?? []);
  const rowsForSourceReview = rowsToCheck.filter(({ item }) => !buyerQuestionRows.has(item.id));
  const requestReview = (passiveProducts || passiveImage || attachmentIntegrity || tablePending) ? null : enquiryReviewPresentation({
    status: enquiry.status,
    classification: enquiry.classification,
    requiresReview: enquiry.requiresReview,
    reason: enquiry.reviewReason===unknownImageTitle ? "Sender or original image evidence changed since the attachment was held." : enquiry.reviewReason,
    hasIncompleteSource: originalMessage?.channel === "EMAIL" && (
      sourceMeta.attachmentFetchIncomplete === true || sourceMeta.bodyTruncated === true ||
      (originalMessage.body?.length ?? 0) >= 20_000
    ),
    lines: overviewTab ? enquiry.items.map((item) => ({
      lineNo: item.lineNo, ...procurementReadiness(item), ...(routineUnitRows.has(item.id)?{missingFields:[]}:{}),
    })) : [],
  });
  const defaultNextStep = enquiryNextStep({
    status: enquiry.status,
    requestReview,
    passiveProducts,
    passiveImage,
    partialCard:localOffice?{title:firstOfficeTitle,detail:firstOfficeDetail}:(unknownImage||waLocal)?{title:attachmentTitle,detail:attachmentDetail}:partialCard?{title:cardTitle,detail:cardDetail}:null,
    attachmentIntegrity:attachmentIntegrity?{title:attachmentIntegrityTitle,detail:attachmentIntegrityDetail}:tablePending?{title:orderedTablePendingTitle,detail:orderedTablePendingDetail}:null,
    productCount: localOffice?.rows.length??localImageProducts?.rows.length??enquiry.items.length,
    productBlockers: Math.max(0,total - readyForRfq - routineUnitRows.size),
    sourcingBlockers,
    hasProspectiveSuppliers: Boolean(attention?.reviewOnlyCount) || discovery.leads > 0,
    searchPending: discovery.waiting > 0,
    approvalTab: supplierApprovals.length ? "supplier-quotes" : quotationApprovals.length ? "selling-price" : undefined,
    quotationStatus: latestQuote?.status,
    quotationOutcome: latestQuote?.outcome,
    allCovered,
  });

  const nextStep = historicalWorkflow ? {title:"Prior workflow — read only",detail:priorWorkflowDetail,tab:"activity" as const,action:"View recorded activity"} : buyerClarification && total > 0 && !latestQuote && !supplierApprovals.length && !quotationApprovals.length &&
    enquiry.items.every(item => buyerQuestionRows.has(item.id) || procurementReadiness(item).canRequest) ? {
      title: buyerClarification.addressable ? "Buyer clarification draft ready" : "Waiting for a verified buyer",
      detail: buyerClarification.addressable
        ? "Argus prepared one draft for the unclear lines. Nothing has been sent."
        : "There are questions for the buyer, but Argus has not verified a recipient or prepared an addressed email.",
      tab: "products" as const,
      action: "View buyer questions",
    } : routineUnitRows.size && routineUnitDetail && total-readyForRfq===routineUnitRows.size && !requestReview && !passiveProducts && !passiveImage && !attachmentIntegrity && !tablePending && !enquiry.approvals.length && !latestQuote && !sourcingBlockers && !attention?.jobFailed && !attention?.supplierMessageCount && !["CLOSED","REJECTED","IGNORED"].includes(enquiry.status) ? {
      title: workbookCaseState?.paused ? "Automation paused" : workbookCaseState?.caseHeld || procurementProgress?.reason ? "Processing held for review" : "Supplier clarification before pricing",
      detail: [routineUnitDetail,workbookCaseDetail,procurementProgress?.reason].filter(Boolean).join(" "),
      tab:"products" as const,
      action:"View original workbook details",
    } : defaultNextStep;

  function approvalList() {
    return tabApprovals.length > 0 ? (
      <Card>
        <CardHeader title="Pending approvals" />
        <ul className="divide-y divide-line">
          {tabApprovals.map((approval) => (
            <li key={approval.id} className="px-4 py-3">
              <Link href={"/approvals/" + approval.id} className="text-xs font-medium text-accent hover:underline">
                {approval.type === "SOURCING" ? "Supplier option approval"
                  : approval.type === "CUSTOMER_QUOTATION" ? "Customer quotation approval"
                    : "Supplier message approval"}
              </Link>
              <p className="text-[11px] text-muted">Requested {timeAgo(approval.createdAt, tz)}</p>
            </li>
          ))}
        </ul>
      </Card>
    ) : null;
  }

  return (
    <div className="min-w-0 space-y-4">
      <ArgusWorkspaceHeader
        publicRef={enquiry.publicRef}
        isDemo={enquiry.isDemo}
        customerName={customerDisplayName ?? "Customer enquiry"}
        location={enquiry.deliveryLocation ?? null}
        deliveryLabel={deliveryLabelFor(workspaceDeliveryDate)}
        statusLabel={historicalWorkflow?"Prior workflow — read only":nativeSourceHeld?"Source reading needs attention":localOffice?firstOfficeTitle:(unknownImage||waLocal)?attachmentTitle:attachmentIntegrity?attachmentIntegrityTitle:tablePending?orderedTablePendingTitle:partialCard?cardTitle:businessStageLabel(enquiry.status, latestQuote, passiveProducts, passiveImage)}
        statusTone={(historicalWorkflow || passiveProducts || passiveImage || tablePending) ? "neutral" : statusTone(enquiry.status)}
        receivedLabel={formatDateTime(messages[0]?.receivedAt ?? enquiry.createdAt, tz)}
        enquiryId={enquiry.id}
        activeTab={activeTab}
      />
      {flags.error ? (

        <Notice tone="danger" title="Could not complete that action">

          {flags.error}

        </Notice>

      ) : null}

      {historicalWorkflow?<Notice tone="info" title="Prior workflow — read only">{priorWorkflowDetail} Recorded prior status: {enquiry.status.replaceAll("_"," ").toLowerCase()}.</Notice>:null}
      {priorSupplierFiles.length>0?<section aria-label="Historical supplier reply originals" className="rounded-lg border p-3 text-sm"><p className="font-medium">Replies and files from earlier supplier RFQs</p><p>Original correspondence only. No prices, approvals or orders were created from these replies.</p>{priorSupplierFiles.map(s=><details key={s.id}><summary>{s.subject??"Supplier reply"} · {formatDateTime(s.receivedAt,tz)}</summary><pre className="whitespace-pre-wrap">{s.body}</pre>{s.attachments.map(a=><div key={a.id}><a href={"/api/files/"+encodeURIComponent(a.id)}>{a.filename}</a></div>)}</details>)}</section>:null}
      {priorCorrespondence.length>0?<section aria-label="Historical quotation correspondence" className="rounded-lg border p-3 text-sm"><p className="font-medium">Replies to previously issued quotations</p><p>Original correspondence only. No price, acceptance, order or email was created from these replies.</p>{priorCorrespondence.map(r=><details key={r.id}><summary>{r.side==="BUYER"?"Buyer":"Supplier"} reply: {r.subject??"(no subject)"} · {formatDateTime(r.receivedAt,tz)}</summary><pre className="whitespace-pre-wrap break-words font-sans">{r.body}</pre></details>)}</section>:null}
      {repairLinkEligible&&!repairAlreadyNative?(
        <div className="text-xs text-soft"><Link prefetch={false} href={"/enquiries/"+encodeURIComponent(id)+"/repair-workbook"} className="font-medium underline">Verify a previously held original workbook</Link> (one-time source repair, if eligible; does not send)</div>
      ):null}
      {flags.saved ? <Notice tone="ok">Saved.</Notice> : null}

      {flags.queued ? <Notice tone="info">Supplier search queued. Results will appear here shortly.</Notice> : null}

      {flags.stock ? <Notice tone="info">Stock has been checked again.</Notice> : null}

      {flags.deleted ? <Notice tone="ok">Enquiry deleted.</Notice> : null}

      {flags.quotation ? <Notice tone="ok">Invoice quotation prepared. Review and approve it in Selling price.</Notice> : null}
      {flags.sourcing === "queued" ? <Notice tone="info">Supplier search queued.</Notice> : null}
      {flags.sourcing === "cancelled" ? <Notice tone="info">Supplier search cancelled.</Notice> : null}
      {exactReplayCompleted ? (
        <Notice tone="ok">Exact source re-read completed. No jobs, supplier searches, alerts, drafts, or email were started.</Notice>
      ) : flags.extraction === "exact-blocked" ? (
        <Notice tone="warn">The exact re-read was blocked or could not be confirmed. Check this enquiry before retrying.</Notice>
      ) : flags.extraction && flags.extraction !== "exact-completed" ? <Notice tone="info">Request reading restarted.</Notice> : null}
      {exactReplayPreview ? (
        <details className="rounded-xl border p-4">
          <summary className="cursor-pointer font-medium">Review the one-time re-read without sending</summary>
          <p className="mt-2 text-sm text-soft">
            {storedEnquiry.publicRef}: re-read the same {exactReplayPreview.expectedRows} source-bound product rows
            from the original stored email. Keep the original email and product row IDs.
            Do not run inventory, sourcing, pricing, notifications, or any delivery.
          </p>
          <form action={exactBodyReplayAction} className="mt-3 space-y-3">
            <input type="hidden" name="enquiryId" value={storedEnquiry.id} />
            <input type="hidden" name="snapshot" value={exactReplayPreview.snapshot} />
            <label className="flex items-center gap-2 text-sm">
              <input type="checkbox" name="confirmExactReplay" value="yes" required />
              Re-read only this enquiry from the displayed original source.
            </label>
            <Button type="submit" size="sm" variant="primary">Confirm exact re-read</Button>
          </form>
        </details>
      ) : null}
      {flags.documents ? <Notice tone="info">Documents queued for review.</Notice> : null}
      {flags.page ? <Notice tone="info">The page was marked unreadable.</Notice> : null}
      {flags.bulk || flags.profile ? <Notice tone="ok">Product changes applied.</Notice> : null}
      {overviewTab ? (
        <section aria-labelledby="overview-title" className="space-y-3">
          {procurementProgress?<section aria-label="Automated procurement status" className="rounded-lg border p-3 text-sm"><p className="font-medium">{historicalWorkflow?"Recorded prior-workflow progress":procurementProgress.stage}</p><p>{historicalWorkflow?"Stored checkpoint; this page does not start further processing.":procurementProgress.next}{!historicalWorkflow&&procurementProgress.due?<span> Scheduled: <time dateTime={procurementProgress.due}>{new Date(procurementProgress.due).toUTCString()}</time>.</span>:null}</p><details className="mt-1"><summary>View line coverage and RFQ receipts</summary><p>{procurementProgress.activeLines} stored line(s); {procurementProgress.pendingSourceLines==null?"Source row count not yet verified":procurementProgress.pendingSourceLines+" source row(s) outstanding"}; {procurementProgress.uncheckedRows} awaiting inventory; {procurementProgress.unconfirmedStock} with unconfirmed stock.</p><p>{procurementProgress.sent} firm-sourcing RFQ dispatch receipt(s); {procurementProgress.preliminarySent} nonbinding supplier options request(s) sent; {procurementProgress.preliminaryReplies} preliminary reply receipt(s). A dispatch receipt does not establish an offer or inbox delivery.</p>{procurementProgress.receiptIds.map(r=><div key={r} className="break-all font-mono text-xs">{r.startsWith("rec-")?"Recording: ":"Provider: "}{r}</div>)}</details></section>:null}
          <EnquiryWorkspaceOverview
            enquiryId={enquiry.id}
            nextStep={nextStep}
            products={localOffice?.rows.length??localImageProducts?.rows.length??total}
            ready={readyForRfq}
            quoteValue={latestQuote ? formatMoney(latestQuote.total, latestQuote.currency) : null}
            blockers={{ products: passiveProducts ? 0 : Math.max(0,total - readyForRfq - routineUnitRows.size), sourcing: sourcingBlockers, approvals: enquiry.approvals.length }}
            attention={attention}
          />
          {routineUnitRows.size > 0 && routineUnitDetail ? <Notice tone="info" title={routineUnitRows.size+" source-verified lines with unstated order units"}>{routineUnitDetail}</Notice> : null}
          {workbookCaseDetail && !["Automation paused","Processing held for review"].includes(nextStep.title) ? <Notice tone="warn" title={workbookCaseState?.paused?"Automation paused":"Processing held for review"}>{workbookCaseDetail}</Notice> : null}
          {requestReview?.kind === "classification" ? (
            <Notice tone="warn" title="Quotation classification">
              <div className="mt-2 flex flex-wrap gap-2">
                <form action={markAsRfqAction}>
                  <input type="hidden" name="enquiryId" value={enquiry.id} />
                  <Button size="sm" variant="primary">Treat as a quotation request</Button>
                </form>
                <form action={closeEnquiryAction}>
                  <input type="hidden" name="enquiryId" value={enquiry.id} />
                  <input type="hidden" name="status" value="IGNORED" />
                  <Button size="sm">Not a quotation request</Button>
                </form>
              </div>
            </Notice>
          ) : null}
        </section>
      ) : null}

      {productsTab ? (
        <section id="products" aria-labelledby="products-title" className="min-w-0 space-y-4">
        {workbookCaseDetail ? <Notice tone="warn" title={workbookCaseState?.paused?"Automation paused":"Processing held for review"}>{workbookCaseDetail}</Notice> : null}
        {attachmentIntegrity || passiveImage || tablePending ? <div className="space-y-1 rounded-control border border-line p-4">
          <h2 id="products-title" className="text-sm font-semibold text-ink">{localOffice?firstOfficeTitle:(unknownImage||waLocal)?attachmentTitle:attachmentIntegrity?attachmentIntegrityTitle:tablePending?orderedTablePendingTitle:partialCard?cardTitle:passiveImageReason}</h2>
          <p className="text-sm text-soft">{localOffice?firstOfficeDetail:(unknownImage||waLocal)?attachmentDetail:attachmentIntegrity?attachmentIntegrityDetail:tablePending?orderedTablePendingDetail:partialCard?cardDetail:passiveImageDetail}</p>
          {localOffice?<ol aria-label="Locally read document products">{localOffice.rows.map(r=><li key={r.ordinal}>
            {r.ordinal}. {r.description} · {String(r.fields.quantity.value)} {String(r.fields.unit.value)} · {r.sheet?"Sheet "+r.sheet:"Page "+r.page}, {r.fields.quantity.address} · {r.catalogue.state==="UNKNOWN"?"Stock unknown":"Catalogue available at check: "+r.catalogue.available+" "+r.unit}
          </li>)}</ol>:null}
          {localImageProducts ? <ol aria-label="Locally read products">{localImageProducts.rows.map(r=><li key={r.ordinal}>
            {r.ordinal}. {r.description} · {r.quantityLiteral} {r.unit} · {r.catalogue.state==="UNKNOWN"?"Stock unknown":"Catalogue available at check: "+r.catalogue.available+" "+r.unit}
          </li>)}</ol>:null}
        </div> : passiveProducts ? <PassiveProductEvidence lines={enquiry.items.map(item => {
          const readiness = procurementReadiness(item);
          const { procurementEvidence } = parseJson<Partial<PacketItem>>(item.extractedJson, {});
          return { id: item.id, lineNo: item.lineNo, description: item.description, quantity: item.quantity, unit: item.unit,
            source: procurementEvidence?.description ?? item.rawText,
            reasons: readiness.reasons, sourceRef: item.sourceRef, stockStatus: item.stockMatchStatus };
        })} /> : <div className="min-w-0 space-y-4">

          <div className="flex flex-wrap items-center justify-between gap-2">

            <h2 id="products-title" className="text-sm font-semibold text-ink">Requested products</h2>

            <div className="flex items-center gap-2">

              <form action={recheckStockAction}>

                <input type="hidden" name="enquiryId" value={enquiry.id} />

                <Button size="sm">Check stock again</Button>

              </form>

            </div>

          </div>
            {buyerClarification ? (
        <Card>
          <CardHeader
            title={buyerClarification.addressable ? "Buyer clarification draft (not sent)" : "Buyer questions (no verified recipient)"}
            description="Only the rows needing essential details are listed. Ready rows keep their own sourcing status."
          />
          <div className="space-y-2 px-4 py-3 text-sm">
            {buyerClarification.addressable ? (<>
              <p><strong>To:</strong> {buyerClarification.recipient}</p>
              <p><strong>Subject:</strong> {buyerClarification.subject}</p>
              <pre className="whitespace-pre-wrap break-words font-sans">{buyerClarification.body}</pre>
            </>) : (
              <ul className="list-disc space-y-2 pl-5">
                {buyerClarification.questions.map(q => <li key={q.lineId}>
                  <strong>Line {q.lineNo} ({q.description}):</strong> {q.question}
                </li>)}
              </ul>
            )}
          </div>
        </Card>
      ) : null}
      {rowsForSourceReview.length > 0 ? (

        <Card>

          <CardHeader

            title={`${rowsForSourceReview.length} row${rowsForSourceReview.length === 1 ? "" : "s"} to check against the original`}

            description="Only these rows are uncertain. Every other row continues automatically."

          />

          <div className="grid gap-3 px-4 py-3 lg:grid-cols-[1fr_auto]">

            <div className="space-y-2">

              {rowsForSourceReview.map(({ item, flags, reasons }) => (

                <form

                  key={item.id}

                  action={updateItemAction}

                  className="rounded-card border border-warn/30 bg-warn/5 px-3 py-2"

                >

                  <input type="hidden" name="itemId" value={item.id} />

                  <input type="hidden" name="enquiryId" value={enquiry.id} />

                  <input type="hidden" name="confirm" value="1" />

                  <p className="text-[11px] text-muted">

                    Line {item.lineNo} · {flags.join(", ").replaceAll("_", " ")}

                  </p>

                  <p className="mt-0.5 text-xs text-ink">{item.rawText ?? item.description}</p>

                  {reasons.length > 0 ? (

                    <ul className="mt-1 list-disc space-y-0.5 pl-4 text-[11px] text-warn">

                      {reasons.slice(0, 4).map((reason) => (

                        <li key={reason}>{reason}</li>

                      ))}

                    </ul>

                  ) : null}

                  <div className="mt-2 grid gap-2 sm:grid-cols-[1fr_auto_auto]">

                    <label className="block text-[11px] text-soft">

                      Wording read from the image

                      <input name="description" defaultValue={item.description} className={`${inputClass} mt-1`} />

                    </label>

                    <label className="block text-[11px] text-soft">

                      Quantity

                      <input

                        name="quantity"

                        defaultValue={item.quantity != null && item.quantity > 0 ? String(item.quantity) : ""}

                        inputMode="decimal"

                        className={`${inputClass} mt-1 w-28 tabular`}

                      />

                    </label>

                    <label className="flex items-center gap-2 self-end pb-2 text-[11px] text-soft">

                      <input type="checkbox" defaultChecked /> Approve row

                    </label>

                  </div>

                  <div className="mt-2 flex items-center justify-between">

                    {originalImage ? (

                      <a

                        href={`/api/files/${originalImage.id}`}

                        target="_blank"

                        rel="noreferrer"

                        className="text-[11px] text-accent hover:underline"

                      >

                        Open the original image

                      </a>

                    ) : (

                      <span />

                    )}

                    <Button size="sm" variant="primary">

                      Save and approve row

                    </Button>

                  </div>

                </form>

              ))}

            </div>

            {originalImage ? (

              <a

                href={`/api/files/${originalImage.id}`}

                target="_blank"

                rel="noreferrer"

                className="block max-w-xs"

              >

                <img

                  src={`/api/files/${originalImage.id}`}

                  alt="Original request"

                  className="max-h-80 w-auto rounded-card border border-line object-contain"

                />

              </a>

            ) : null}

          </div>

        </Card>

      ) : null}
      {catalogEntries.length > 0 ? (

        <Card>

          <CardHeader title="Catalog products" description={`${catalogEntries.length} variants read from the attached catalog`} />

          <div className="overflow-x-auto px-4 pb-4">

            <table className="w-full text-left text-xs">

              <thead className="text-soft">

                <tr>

                  <th scope="col" className="px-2 py-2 font-medium">Product and source</th>

                  {catalogColumns.map(([key, label]) => (

                    <th scope="col" key={key} className="px-2 py-2 font-medium">{label}</th>

                  ))}

                </tr>

              </thead>

              <tbody>

                {catalogEntries.map((entry) => (

                  <tr key={entry.sourceRef} className="border-t border-line align-top">

                    <td className="min-w-56 px-2 py-2">

                      {entry.heading && <div className="font-medium text-ink">{entry.heading}</div>}

                      <div>{entry.description}</div>

                      <details className="mt-1 text-soft">

                        <summary className="cursor-pointer">{entry.sourceRef}</summary>

                        <div>{entry.rowText}</div>

                        {Object.entries(entry.attributes)

                          .filter(([key]) => !catalogColumns.some(([column]) => column === key))

                          .map(([key, attribute]) => <div key={key}>{attribute.value}</div>)}

                        {entry.reviewNotes.map((note) => <div key={note}>{note}</div>)}

                      </details>

                    </td>

                    {catalogColumns.map(([key]) => (

                      <td key={key} title={entry.attributes[key]?.evidence} className="px-2 py-2">

                        {entry.attributes[key]?.value ?? "—"}

                      </td>

                    ))}

                  </tr>

                ))}

              </tbody>

            </table>

            {reading.unreadableParts?.map((part) => <p key={part} className="mt-2 text-xs text-soft">{part}</p>)}

          </div>

        </Card>

      ) : null}
          {enquiry.items.length === 0 && catalogEntries.length > 0 ? (

            <p className="text-sm text-soft">Specify the catalog variants and quantities you need for a quote.</p>

          ) : enquiry.items.length === 0 ? (

            <Card>

              <EmptyState

                icon={<Search size={18} aria-hidden />}

                title="No products read yet"

                description={nativeSourceRetry?`The original workbook can now be read (${nativeSourceRetry.rowCount} source rows). Retry the same enquiry once without duplicating the original email. ${nativeSourceRetry.paused?"Supplier sending remains paused.":"Current company permissions still apply."} The existing AI spending limit is unchanged.`:enquiry.reviewReason?.trim() ? enquiry.reviewReason : nativeSourceHeld ? "The original request could not yet be bound to product rows." : "The request has not been turned into product lines."}

                action={

                  nativeSourceRetry?<form action={retryNativeWorkbookSourceAction}>

                    <input type="hidden" name="enquiryId" value={enquiry.id} />
                    <input type="hidden" name="reviewedDigest" value={nativeSourceRetry.digest} />
                    <label className="mb-2 block text-xs text-muted"><input type="checkbox" name="confirmNativeRetry" value="1" required /> Re-read the original within the existing ${nativeSourceRetry.maxUsd.toFixed(2)} case budget (used ${nativeSourceRetry.spentUsd.toFixed(3)}).</label>

                    <Button size="sm" variant="primary">

                      Read the request again

                    </Button>

                  </form>:undefined

                }

              />

            </Card>

          ) : (

            enquiry.items.map((item) => {

              const lineReadiness = procurementReadiness(item);
              const supplierSearch = supplierSearchEligibility(item);
              const workbookView=workbookPresentation.get(item.id);
              const missing = workbookView?.unitUnstated?lineReadiness.missingFields.filter(field=>field.toLowerCase()!=="unit"):lineReadiness.missingFields;
              const proof = parseJson<Partial<PacketItem>>(item.extractedJson, {});
              const row = proof.procurementEvidence;

              const fastener = parseFastenerSpecJson(item.fastenerSpecJson);

              const readiness = fastener ? evaluateFastenerReadiness(fastener) : null;

              const sourceEvidence = parseJson<{ sourceEvidence?: RowSourceEvidence }>(item.extractedJson, {}).sourceEvidence;
              const unitProof=parseJson<{engine?:string;unitText?:string;bodyTableProof?:{unitUnresolved?:boolean;unitText?:string}}>(item.extractedJson,{});
              const writtenUnknownUnit=item.unit===null&&unitProof.engine==="RESPONSES"&&unitProof.bodyTableProof?.unitUnresolved===true&&unitProof.bodyTableProof.unitText===unitProof.unitText&&/^[a-z][a-z0-9./-]{1,11}$/i.test(unitProof.unitText??"")?unitProof.unitText:null;

              const persistedIndustrial = parseIndustrialSpecJson(item.industrialSpecJson);
              const industrial = persistedIndustrial ? withoutPackageValveMetadata(persistedIndustrial, item.description) : null;

              const industrialSchema = industrial ? INDUSTRIAL_SCHEMAS[industrial.category] : null;

              const inline = parseJson<{ candidates?: unknown[]; note?: string | null }>(item.matchedStockJson, {});
              return (

                <Card key={item.id} className="overflow-hidden">

                  <div className="flex flex-wrap items-start justify-between gap-3 border-b border-line px-4 py-3">

                    <div className="min-w-0">

                      <p className="text-[11px] uppercase tracking-wide text-muted">Line {item.lineNo}</p>

                      <h3 className="text-sm font-semibold text-ink">{item.description}</h3>

                      <p className="mt-0.5 text-[11px] text-muted">

                        {buildSpecSummary({

                          description: "",

                          size: item.size,

                          material: item.material,

                          grade: item.grade,

                          pressureRating: item.pressureRating,

                          schedule: item.schedule,

                          standard: item.standard,

                          brand: item.brand,

                        }) || "No further specification recorded"}

                        {item.sourceRef ? ` · from ${item.sourceRef}` : ""}

                      </p>

                      {row ? (
                        <details className="mt-2 text-xs text-soft">
                          <summary className="cursor-pointer font-medium">Procurement source evidence</summary>
                          <p className="mt-1 whitespace-pre-wrap break-words">{row.description}</p>
                          <p>Quantity reading: {row.quantityMethod.replaceAll("_", " ")}</p>
                          <ul className="mt-1 space-y-1">
                            {Object.entries(row.fields).map(([field, cell]) => (
                              <li key={field}>{field} · {cell.address}{cell.mergedFrom ? ` (merged from ${cell.mergedFrom})` : ""}
                                {" · "}{cell.value == null ? "empty" : String(cell.value)}{cell.formula ? ` · =${cell.formula}` : ""}
                              </li>
                            ))}
                            {Object.entries(row.otherFields ?? {}).filter(([, cell]) => cell.value != null || cell.formula).map(([header, cell]) => (
                              <li key={header}>{header} · {cell.address} · {cell.value == null ? "empty" : String(cell.value)}
                                {cell.formula ? ` · =${cell.formula}` : ""}
                              </li>
                            ))}
                            {row.components.map((input) => (
                              <li key={input.address}>{input.header} · {input.address} · {String(input.cell?.value ?? "empty")}</li>
                            ))}
                            {proof.technicalEvidence?.map((entry, index) => (
                              <li key={index}>{entry.field} · {entry.filename}, page {entry.page} · {entry.section} · {entry.quote} ({entry.decision})</li>
                            ))}
                            {proof.technicalCandidates?.map((entry, index) => (
                              <li key={`candidate-${index}`}>
                                Applicability unverified · {entry.documentNumber ?? entry.filename}
                                {entry.revision ? ` rev. ${entry.revision}` : ""}, page {entry.page}
                                {entry.section ? ` · ${entry.section}` : ""}
                                {entry.tableRow ? ` · table row ${entry.tableRow}` : ""} · {entry.excerpt}
                              </li>
                            ))}
                          </ul>
                        </details>
                      ) : null}
                      {sourceEvidence?.originalDescription ? (

                        <details className="mt-2 text-xs text-soft">

                          <summary className="cursor-pointer font-medium">Original row evidence</summary>

                          <p className="mt-1 whitespace-pre-wrap break-words">{sourceEvidence.originalDescription}</p>

                          {sourceEvidence.note ? <p className="mt-1 text-warn">{sourceEvidence.note}</p> : null}

                        </details>

                      ) : null}

                      {fastener ? (

                        <FastenerReview

                          enquiryId={enquiry.id}

                          itemId={item.id}

                          description={item.description}

                          quantity={item.quantity}

                          unit={item.unit}

                          spec={fastener}

                          specSource={item.specSource}

                          specConfirmedAt={item.specConfirmedAt}

                          tz={tz}

                        />

                      ) : null}

                      {industrial && industrialSchema ? (

                        <div className="mt-2 rounded-control border border-line bg-elevated/50 px-2.5 py-2">

                          <p className="text-[10px] font-medium uppercase tracking-wide text-muted">

                            {industrial.category} specification ·{" "}

                            {industrial.source === "MANUAL"

                              ? "reviewed by owner"

                              : industrial.source === "SUPPLIER_CONFIRMED"

                                ? "supplier confirmed"

                                : item.specSource === "MANUAL"

                                  ? "corrected — confirm before sourcing"

                                  : workbookView?.specificationFromWorkbook ? "read from the verified original workbook" : "extracted — confirm before sourcing"}

                            {item.specConfirmedAt ? ` · ${formatDate(item.specConfirmedAt, tz)}` : ""}

                          </p>

                          <div className="mt-1.5 flex flex-wrap gap-1">

                            {industrialSchema.map((attribute) => {

                              const value = industrial.attributes[attribute.key];

                              return (

                                <span

                                  key={attribute.key}

                                  className={`rounded border px-1.5 py-0.5 text-[10px] ${

                                    value ? "border-line text-soft" : attribute.required ? "border-warn/40 bg-warn/5 text-warn" : "border-line text-muted"

                                  }`}

                                >

                                  {attribute.label}: {value ?? (attribute.required ? "missing" : "not stated")}

                                </span>

                              );

                            })}

                          </div>

                          {industrial.missingRequired.length > 0 ? (

                            <p className="mt-1 text-[11px] text-warn">

                              Required before an exact match: {industrial.missingRequired.join(", ")}.

                            </p>

                          ) : null}

                        </div>

                      ) : null}

                    </div>

                    <div className="flex flex-wrap items-center gap-1.5">

                      <Badge tone={statusTone(supplierSearch.displayStatus)}>

                        {label(INVENTORY_STATUS_LABELS, supplierSearch.displayStatus)}

                      </Badge>
                    </div>

                  </div>



                  <div className="grid gap-4 px-4 py-3 sm:grid-cols-3">

                    <div>

                      <p className="text-[11px] text-muted">Customer needs</p>

                      <p className="text-sm font-medium tabular text-ink">{formatQty(item.quantity, item.unit)}{writtenUnknownUnit? <span className="ml-1 text-xs text-muted">Written unit: {writtenUnknownUnit} (unrecognized)</span>:null}</p>

                    </div>

                    <div>

                      <p className="text-[11px] text-muted">From your stock</p>

                      <p className="text-sm font-medium tabular text-ink">{supplierSearch.stockKnown ? formatQty(supplierSearch.fromStock, item.unit) : "Unknown"}</p>

                      {item.stockIsStale ? (

                        <p className="mt-0.5 text-[11px] text-warn">Stock information may be old.</p>

                      ) : null}

                    </div>

                    <div>

                      <p className="text-[11px] text-muted">To buy from a supplier</p>

                      <p className="text-sm font-medium tabular text-ink">{supplierSearch.stockKnown ? formatQty(supplierSearch.toSource, item.unit) : "Not confirmed"}</p>

                    </div>

                  </div>



                  {lineReadiness.status === "NEEDS_REVIEW" ? (
                    <div className="border-t border-warn/20 bg-warn/5 px-4 py-3 text-xs text-ink">
                      <p className="font-medium">Source review needed</p>
                      <ul className="mt-1">{lineReadiness.reasons.map((reason) => <li key={reason}>{reason.replaceAll("_", " ").replace(":", " · ")}</li>)}</ul>
                    </div>
                  ) : null}
                  {workbookView?.unitUnstated ? <div className="border-t border-line px-4 py-3 text-xs text-soft"><p className="font-medium text-ink">Order unit not stated in original workbook</p><p className="mt-1">{workbookView.unitDetail}</p></div> : null}
                  {missing.length > 0 ? (

                    <div className="border-t border-warn/20 bg-warn/5 px-4 py-3">

                      <p className="text-xs font-medium text-ink">Still to confirm</p>

                      <p className="mt-0.5 text-xs text-soft">{item.clarificationQuestion ?? `Missing: ${missing.join(", ")}`}</p>

                      <p className="mt-1 text-[11px] text-muted">

                        {fastener && readiness?.canQuote

                          ? "A provisional supplier quotation can be requested now. The RFQ will ask the supplier to clarify these details, and no order is placed until they are confirmed."

                          : fastener

                            ? "A comparable quotation needs these details first. They are not guessed."

                            : "A supplier quote uses the details you confirm here, so a wrong product is never bought on price alone."}

                      </p>

                    </div>

                  ) : null}



                  {inline.note ? <p className="border-t border-line px-4 py-2 text-[11px] text-muted">{inline.note}</p> : null}
                  <details className="group border-t border-line">

                    <summary className="cursor-pointer list-none px-4 py-2 text-xs font-medium text-soft hover:text-ink">

                      Correct the product details

                    </summary>

                    <form action={updateItemAction} className="space-y-3 border-t border-line px-4 py-3">

                      <input type="hidden" name="itemId" value={item.id} />

                      <input type="hidden" name="enquiryId" value={enquiry.id} />

                      <div className="grid gap-2 sm:grid-cols-2">

                        <label className="block text-xs text-soft">

                          Description

                          <input name="description" defaultValue={item.description} className={`${inputClass} mt-1`} />

                        </label>

                        <label className="block text-xs text-soft">

                          Category

                          <input name="category" defaultValue={item.category ?? ""} className={`${inputClass} mt-1`} />

                        </label>

                        <label className="block text-xs text-soft">

                          Quantity

                          <input name="quantity" defaultValue={String(item.quantity ?? "")} className={`${inputClass} mt-1 tabular`} inputMode="decimal" />

                        </label>

                        <label className="block text-xs text-soft">

                          Unit

                          <input name="unit" defaultValue={item.unit ?? ""} className={`${inputClass} mt-1`} />

                        </label>

                        {fastener ? null : (

                          <>

                            <label className="block text-xs text-soft">

                              Size

                              <input name="size" defaultValue={item.size ?? ""} className={`${inputClass} mt-1`} placeholder="1 inch / DN25" />

                            </label>

                            <label className="block text-xs text-soft">

                              Material

                              <input name="material" defaultValue={item.material ?? ""} className={`${inputClass} mt-1`} placeholder="SS316" />

                            </label>

                            <label className="block text-xs text-soft">

                              Grade

                              <input name="grade" defaultValue={item.grade ?? ""} className={`${inputClass} mt-1`} />

                            </label>

                            <label className="block text-xs text-soft">

                              Pressure rating

                              <input name="pressureRating" defaultValue={item.pressureRating ?? ""} className={`${inputClass} mt-1`} placeholder="Class 150" />

                            </label>

                            <label className="block text-xs text-soft">

                              Schedule

                              <input name="schedule" defaultValue={item.schedule ?? ""} className={`${inputClass} mt-1`} placeholder="Sch 40" />

                            </label>

                            <label className="block text-xs text-soft">

                              Standard

                              <input name="standard" defaultValue={item.standard ?? ""} className={`${inputClass} mt-1`} />

                            </label>

                            <label className="block text-xs text-soft">

                              Brand

                              <input name="brand" defaultValue={item.brand ?? ""} className={`${inputClass} mt-1`} />

                            </label>

                          </>

                        )}

                      </div>

                      {industrialSchema && industrial ? (

                        <fieldset className="rounded-control border border-line px-3 py-2">

                          <legend className="px-1 text-[11px] font-medium text-muted">

                            {industrial.category} attributes (OGS industrial specification)

                          </legend>

                          <div className="grid gap-2 sm:grid-cols-2">

                            {industrialSchema.map((attribute) => (

                              <label key={attribute.key} className="block text-xs text-soft">

                                {attribute.label}

                                {attribute.required ? " *" : ""}

                                <input

                                  name={`industrial_${attribute.key}`}

                                  defaultValue={industrial.attributes[attribute.key] ?? ""}

                                  className={`${inputClass} mt-1`}

                                />

                              </label>

                            ))}

                          </div>

                          <p className="mt-1 text-[11px] text-muted">

                            Only what the customer or supplier stated is stored. Leave a field blank when it is unknown — it is never guessed.

                          </p>

                        </fieldset>

                      ) : null}

                      <div className="flex items-center justify-between">

                        <p className="text-[11px] text-muted">Saving rechecks stock and asks the supplier search to use the corrected details.</p>

                        <Button size="sm" variant="primary">

                          Save details

                        </Button>

                      </div>

                    </form>

                  </details>

                </Card>

              );

            })

          )}



          {/* Bulk specification review grid for high-volume RFQs. */}

          {enquiry.items.length > 0 && enquiry.items.some((item) => parseFastenerSpecJson(item.fastenerSpecJson)) ? (

            <Card>

              <CardHeader

                title="Bulk specification review"

                description="Review all fastener lines in one editable table. Select multiple rows and apply common values in batches."

              />

              <BulkSpecReview

                enquiryId={enquiry.id}

                rows={enquiry.items.map((item) => {

                  const fastener = parseFastenerSpecJson(item.fastenerSpecJson);

                  return {

                    id: item.id,

                    lineNo: item.lineNo,

                    description: item.description,

                    quantity: item.quantity,

                    unit: item.unit,

                    spec: fastener ?? EMPTY_FASTENER_SPEC,

                    specSource: item.specSource,

                    specConfirmedAt: item.specConfirmedAt,

                    fastenerType: item.fastenerType,

                    diameter: item.diameter,

                    threadSeries: item.threadSeries,

                    pitchMm: item.pitchMm,

                    lengthMm: item.lengthMm,

                    material: item.material,

                    propertyClass: item.propertyClass,

                    finish: item.finish,

                    standard: item.standard,

                  };

                })}

                tz={tz}

                canEdit={user.role === "OWNER" || user.role === "STAFF"}

                profiles={profiles}

              />

            </Card>

          ) : null}
        </div>}
          <details className="min-w-0 space-y-3 rounded-control border border-line p-4">
            <summary className="argus-focus cursor-pointer rounded text-sm font-medium text-ink">Original request, attachments and customer details</summary>
      {procurementContext.procurement?.roles?.length ? (
        <details className="rounded-control border border-line p-4 text-sm text-soft">
          <summary className="cursor-pointer font-medium text-ink">Document roles and review evidence</summary>
          <ul className="mt-2 space-y-2">
            {procurementContext.procurement.roles.map((entry) => (
              <li key={entry.sourceDocumentId}>
                <strong>{entry.filename}</strong> · {entry.role.toLowerCase().replaceAll("_", " ")} ({Math.round(entry.confidence * 100)}%)
                <p>{entry.rationale}</p>
              </li>
            ))}
            {procurementContext.procurement.issues.map((issue) => <li key={issue} className="text-warn">{issue}</li>)}
          </ul>
        </details>
      ) : null}
          {!passiveProducts && !passiveImage && !attachmentIntegrity && !tablePending && <DocumentReviewCard

            attachments={enquiry.attachments}

            summary={documentSummary}

            productCount={enquiry.items.length + catalogEntries.length}

            action={reprocessEnquiryDocumentsAction}

            pageFlagAction={markDocumentPageUnreadableAction}

            idField="enquiryId"

            idValue={enquiry.id}

          />}

          <Card>

            <CardHeader title="Original request" description="Exactly what the customer sent." />

            <div className="space-y-3 px-4 py-3">

              <div className="rounded-card border border-line bg-bg p-3">

                <p className="whitespace-pre-wrap break-words text-[13px] leading-relaxed text-ink">

                  {messages[0]?.body ?? enquiry.rawText ?? "No message text."}

                </p>

                <p className="mt-2 text-[11px] text-muted">

                  {enquiry.channel} · {formatDateTime(messages[0]?.receivedAt ?? enquiry.createdAt, tz)}

                </p>

              </div>

              <div>

                <p className="text-[11px] font-medium uppercase tracking-wide text-muted">What the system understood</p>

                <p className="mt-1 text-xs text-soft">

                  {CLASSIFICATIONS[enquiry.classification as keyof typeof CLASSIFICATIONS] ?? enquiry.classification}

                  {enquiry.classificationConfidence ? ` · ${Math.round(enquiry.classificationConfidence * 100)}% confidence` : ""}

                </p>

              </div>



              {enquiry.attachments.length > 0 ? (

                <div className="space-y-2">

                  <p className="text-[11px] font-medium uppercase tracking-wide text-muted">Attachments</p>

                  {enquiry.attachments.map((attachment) => (

                    <div key={attachment.id} className="rounded-card border border-line p-2">

                      <div className="flex items-center gap-2">

                        {attachment.mimeType.startsWith("image/") ? (

                          <ImageIcon size={14} className="text-muted" aria-hidden />

                        ) : (

                          <FileText size={14} className="text-muted" aria-hidden />

                        )}

                        <a

                          href={`/api/files/${attachment.id}`}

                          target="_blank"

                          rel="noreferrer"

                          className="min-w-0 flex-1 truncate text-xs text-accent hover:underline"

                        >

                          {attachment.filename}

                        </a>

                        <span className="text-[10px] text-muted">{Math.round(attachment.sizeBytes / 1024)} KB</span>

                      </div>

                      {attachment.mimeType.startsWith("image/") ? (

                        <a href={`/api/files/${attachment.id}`} target="_blank" rel="noreferrer" className="mt-2 block">

                          <img

                            src={`/api/files/${attachment.id}`}

                            alt={`Attachment ${attachment.filename}`}

                            className="max-h-48 w-full rounded border border-line object-contain"

                          />

                        </a>

                      ) : null}

                      {attachment.extractionStatus === "NEEDS_REVIEW" || attachment.extractionStatus === "FAILED" ? (

                        <p className="mt-1 text-[11px] text-muted">Check this file against the extracted lines.</p>

                      ) : null}

                      {attachment.pageCount ? (

                        <p className="mt-1 text-[10px] text-muted">{attachment.pageCount} page(s)</p>

                      ) : null}

                    </div>

                  ))}

                </div>

              ) : (

                <p className="flex items-center gap-1.5 text-[11px] text-muted">

                  <Paperclip size={12} aria-hidden /> No attachments

                </p>

              )}

            </div>

          </Card>



          <Card>

            <CardHeader title="Customer" />

            <dl className="space-y-2 px-4 py-3 text-xs">

              <div className="flex justify-between gap-3">

                <dt className="text-muted">Name</dt>

                <dd className="text-right text-ink">{customerDisplayName ?? "Not provided"}</dd>

              </div>

              <div className="flex justify-between gap-3">

                <dt className="text-muted">Phone</dt>

                <dd className="text-right text-ink">{enquiry.customerPhone ?? "—"}</dd>

              </div>

              <div className="flex justify-between gap-3">

                <dt className="text-muted">Email</dt>

                <dd className="text-right break-all text-ink">{enquiry.customerEmail ?? "—"}</dd>

              </div>

              <div className="flex justify-between gap-3">

                <dt className="text-muted">Delivery location</dt>

                <dd className="text-right text-ink">{enquiry.deliveryLocation ?? "Not stated"}</dd>
                {procurementContext.customerContext?.projectName ? <>
                  <dt>Project</dt><dd className="text-right text-ink">{procurementContext.customerContext.projectName}</dd>
                </> : null}
                {procurementContext.customerContext?.certifications?.length ? <>
                  <dt>Customer certifications</dt>
                  <dd className="text-right text-ink">{procurementContext.customerContext.certifications.join(", ")}</dd>
                </> : null}

              </div>

              <div className="flex justify-between gap-3">

                <dt className="text-muted">Needed by</dt>

                <dd className="text-right text-ink">{enquiry.deliveryDate ? formatDateTime(enquiry.deliveryDate, tz) : "Not stated"}</dd>

              </div>

              {enquiry.responseDeadline ? (

                <div className="flex justify-between gap-3">

                  <dt className="text-muted">Bid deadline</dt>

                  <dd className={`text-right ${enquiry.responseDeadline.getTime() < Date.now() ? "font-medium text-danger" : "text-ink"}`}>

                    {formatDateTime(enquiry.responseDeadline, tz)}

                    {enquiry.responseDeadline.getTime() < Date.now() ? " · passed" : ""}

                  </dd>

                </div>

              ) : null}

              {enquiry.requestedDeliveryTimeframe ? (

                <div className="flex justify-between gap-3">

                  <dt className="text-muted">Requested window</dt>

                  <dd className="text-right text-ink">{enquiry.requestedDeliveryTimeframe}</dd>

                </div>

              ) : null}

              {enquiry.urgency ? (

                <div className="flex justify-between gap-3">

                  <dt className="text-muted">Urgency</dt>

                  <dd className="text-right text-ink">{enquiry.urgency}</dd>

                </div>

              ) : null}

              {customerInstructions.length > 0 ? (

                <div>

                  <dt className="text-muted">Customer instructions</dt>

                  <dd className="mt-1 text-ink">

                    <ul className="list-disc space-y-1 pl-4">

                      {customerInstructions.map((instruction) => (

                        <li key={instruction}>{instruction}</li>

                      ))}

                    </ul>

                  </dd>

                </div>

              ) : null}

            </dl>

          </Card>
          </details>
        </section>
      ) : null}

      {suppliersTab ? (
        <section id="supplier-quotes" aria-labelledby="supplier-quotes-title" className="min-w-0 space-y-4">
          <h2 id="supplier-quotes-title" className="text-sm font-semibold text-ink">Compare suppliers</h2>
          {approvalList()}
      <section id="compare-suppliers" aria-label="Sourcing and outreach" className="space-y-3">

        {discoveryRows.length > 0 ? (
          <Notice tone={discovery.failed || (discovery.noMatch > 0 && !discovery.waiting) ? "warn" : "info"}>
            Automatic sourcing: {discovery.checked} lines checked, {discovery.leads} with qualified suppliers, {reviewLines} with public leads to verify ({distinctReviewSuppliers} distinct supplier sites shown), {providerIssueLines} with provider issues or empty results, {discovery.waiting} pending, {discovery.skipped} skipped, {discovery.failed} failed.
          </Notice>
        ) : null}
        <ArgusSourcingPanel
          enquiryId={enquiry.id}
          canViewCosts={canViewCosts}
          canManage={user.role === "OWNER"}
          returnTo={suppliersHref}
        />
        {offerPreview ? (
          <div className="rounded-xl border border-accent/40 bg-surface p-4" role="region" aria-label="Offer selection preview">
            {offerPreview.ok ? (
              <>
                <h3 className="text-sm font-semibold text-ink">Preview: apply selected offer version</h3>
                <p className="mt-1 text-xs text-soft">
                  The whole basket was recalculated with offer {offerPreview.offerVersionId.slice(0, 8)} pinned to line {offerPreview.enquiryItemId.slice(0, 8)}. Nothing is saved, sent, or committed until you confirm.
                </p>
                <div className="mt-3 grid gap-3 text-xs sm:grid-cols-2">
                  <div className="rounded-lg border border-line bg-surface2 p-3">
                    <p className="text-muted">Previous draft (v{offerPreview.previous.version} · {offerPreview.previous.status.toLowerCase()})</p>
                    <p className="mt-1 text-ink">Recommended total: {offerPreview.previous.standardTotal == null ? "—" : `AED ${offerPreview.previous.standardTotal.toFixed(2)}`}</p>
                    <p className="text-ink">Fastest total: {offerPreview.previous.fasterTotal == null ? "—" : `AED ${offerPreview.previous.fasterTotal.toFixed(2)}`}</p>
                  </div>
                  <div className="rounded-lg border border-accent/40 bg-surface2 p-3">
                    <p className="text-muted">New draft preview</p>
                    <p className="mt-1 font-medium text-ink">Recommended total: {offerPreview.preview.standardTotal == null ? "—" : `AED ${offerPreview.preview.standardTotal.toFixed(2)}`}</p>
                    <p className="text-ink">Fastest total: {offerPreview.preview.fasterTotal == null ? "—" : `AED ${offerPreview.preview.fasterTotal.toFixed(2)}`}</p>
                    <p className="mt-1 text-soft">
                      Delivery: {offerPreview.preview.fasterDeadline ?? "—"}
                      {offerPreview.preview.fasterDeadline ? ` · Faster ${offerPreview.preview.fasterDeadline}` : ""}
                    </p>
                  </div>
                </div>
                <div className="mt-3 flex flex-wrap gap-2">
                  <form action={selectArgusOfferAction}>
                    <input type="hidden" name="enquiryId" value={enquiry.id} />
                    <input type="hidden" name="offerVersionId" value={offerPreview.offerVersionId} />
                    <input type="hidden" name="confirm" value="1" />
                    <input type="hidden" name="returnTo" value={suppliersHref} />
                    <button type="submit" className="rounded-lg bg-accent px-3 py-1.5 text-xs font-medium text-[color:rgb(var(--gold-ink))]">
                      Confirm selection (draft only)
                    </button>
                  </form>
                  <Link href={suppliersHref + "#compare-suppliers"} className="rounded-lg border border-line bg-elevated px-3 py-1.5 text-xs font-medium text-ink">
                    Cancel
                  </Link>
                </div>
              </>
            ) : (
              <div className="text-sm text-danger">
                <p className="font-medium">This offer cannot be applied. The previous draft is unchanged.</p>
                <p className="mt-1 text-xs">{offerPreview.error}</p>
                <Link href={suppliersHref + "#compare-suppliers"} className="mt-2 inline-block text-xs font-medium text-ink underline">
                  Back to compare suppliers
                </Link>
              </div>
            )}
          </div>
        ) : null}
      </section>

      {canViewCosts ? (
        <div>
        <ProcurementReview
          timeZone={tz}
          buyerOffers={buyerOffers}
          comparisons={priceComparisons}
          independentOffers={independentOffers}
          supplierOffers={allSupplierOffers}
          packages={decisionPackages}
          requestFiles={enquiry.attachments.filter((attachment) => attachment.organizationId === user.organizationId)}
          supplierReplies={supplierReplies}
        />
        </div>
      ) : null}
          {enquiry.items.length ? (
            <details className="min-w-0 space-y-3 rounded-control border border-line p-4">
              <summary className="argus-focus cursor-pointer rounded text-sm font-medium text-ink">Supplier search by product</summary>
              {optionsUsage ? <div className="text-xs text-soft">
                {optionsUsage.providerRequests!=null
                  ? <p>Options search: {optionsUsage.providerRequests} provider requests recorded ({optionsUsage.recoveryProviderRequests} on recovery); {optionsUsage.reusedProviderResponses} provider responses reused.</p>
                  : <p>Options search request counts are unavailable.</p>}
                {optionsUsage.incomplete ? <p>Some activity could not be measured or verified. Recorded counts are not a total.</p> : null}
              </div> : null}
              {enquiry.items.map((item) => {
                const supplierSearch = supplierSearchEligibility(item);
                const automatic = discoveryDisplay(discoveryByItem.get(item.id));
                const optionsResearch=optionResearchDisplay(discoveryByItem.get(item.id));
                const publicLeads = [...(leadsByItem.get(item.id)?.values() ?? [])];
                const providerOutcome = providerByItem.get(item.id);
              const offers = item.offers;

              const eligible = offers.filter((offer) => offer.isEligible);

              const best = eligible

                .map((offer) => {

                  const snapshot = parseJson<{ landed?: { total?: number | null }; evaluation?: { rank?: number | null } }>(

                    offer.landedCostJson,

                    {},

                  );

                  return { offer, total: snapshot.landed?.total ?? null, rank: snapshot.evaluation?.rank ?? 999 };

                })

                .sort((a, b) => a.rank - b.rank)[0];

              const savedOffer = offers.find((offer) => offer.id === item.approvedOfferId);
                return (
                  <Card key={item.id} className="overflow-hidden">
                    <div className="flex flex-wrap justify-between gap-2 px-4 py-3">
                      <h3 className="min-w-0 break-words text-sm font-medium text-ink">Line {item.lineNo} · {item.description}</h3>
                      <Badge tone={item.sourcingStatus === "NOT_STARTED" && automatic ? automatic.tone : statusTone(item.sourcingStatus)}>

                        {item.sourcingStatus === "NOT_STARTED" && automatic ? (automatic.label === "No qualifying suppliers" && publicLeads.length ? "Public leads to verify" : automatic.label === "No qualifying suppliers" && providerOutcome ? "Search incomplete" : automatic.label) : label(SOURCING_STATUS_LABELS, item.sourcingStatus)}

                      </Badge>

                      {item.approvedOfferId ? <Badge tone="ok">Supplier approved</Badge> : null}
                      {optionsResearch ? <details className="w-full text-xs text-soft">
                        <summary className="cursor-pointer">Supplier research at last check{optionsResearch.leads.length ? " ("+optionsResearch.leads.length+" leads)" : ""}</summary>
                        <p className="mt-1">{optionsResearch.shortage===null ? "Stock coverage was not confirmed; no shortage is assumed." : "Quantity requiring supplier research: "+optionsResearch.shortage+" "+(item.unit??"")+". "}
                          {" "}These leads are not prices, confirmed availability, or orders.</p>
                        {optionsResearch.leads.length ? <ol className="mt-1 list-decimal pl-5">{optionsResearch.leads.map(l=><li key={l.id}>{l.url ? <a className="text-accent underline" href={l.url} target="_blank" rel="noopener noreferrer">{l.name}</a> : <strong>{l.name}</strong>}: {l.source}</li>)}</ol> : null}
                      </details> : null}
                      {automatic?.label === "No qualifying suppliers" && !publicLeads.length && providerOutcome ? (
                        <span className="text-xs text-soft">Search incomplete: {providerOutcome}. Try the search again or review a known supplier’s official site.</span>
                      ) : null}
                      {automatic?.label === "No qualifying suppliers" && !publicLeads.length && !providerOutcome ? (
                        <span className="text-xs text-soft">No leads met the RFQ checks. Try a broader search or supply a known supplier’s catalogue.</span>
                      ) : null}
                      {publicLeads.length ? (
                        <details className="w-full text-xs text-soft">
                          <summary className="cursor-pointer">Public leads to verify (not eligible for automatic RFQ)</summary>
                          <p>Published evidence does not confirm every required dimension, project specification, or exact availability.</p>
                          <ul className="list-disc pl-5">
                            {publicLeads.map((lead) => <li key={lead.url}><a href={lead.url} target="_blank" rel="noreferrer" className="underline">{lead.name}</a>{lead.contactUrl ? <> · <a href={lead.contactUrl} target="_blank" rel="noreferrer" className="underline">Official contact page</a></> : null} · {lead.contactLabel}{lead.missingCompoundSize ? " (run and branch sizes need confirmation)" : null}</li>)}
                          </ul>
                        </details>
                      ) : null}
                    </div>
                  <div className="border-t border-line px-4 py-3">

                    {savedOffer ? (

                      <div className="mb-2 rounded-card border border-ok/30 bg-ok/5 px-3 py-2 text-xs text-soft">

                        Approved supplier: <span className="font-medium text-ink">{savedOffer.supplierName}</span>

                        {canViewCosts && savedOffer.unitPrice != null

                          ? ` · ${formatMoney(savedOffer.unitPrice, savedOffer.currency ?? "AED")} per ${item.unit}`

                          : ""}

                        <span className="block text-[11px] text-muted">

                          Approval to use this sourcing option. No purchase order has been issued.

                        </span>

                      </div>

                    ) : null}



                    {offers.length > 0 ? (

                      <div className="flex flex-wrap items-center justify-between gap-2">

                        <p className="text-xs text-soft">

                          {offers.length} supplier option{offers.length === 1 ? "" : "s"} found ·{" "}

                          {eligible.length} eligible

                          {canViewCosts && best?.total != null ? (

                            <>

                              {" "}· best eligible total{" "}

                              <span className="font-medium tabular text-ink">

                                {formatMoney(best.total, "AED")}

                              </span>

                            </>

                          ) : null}

                        </p>

                        <ButtonLink href={`/sourcing/${item.id}`} size="sm" variant="primary">

                          Compare suppliers

                        </ButtonLink>

                      </div>

                    ) : null}

                    {!passiveProducts && <SupplierSearchControl
                      state={supplierSearch}
                      enquiryId={enquiry.id}
                      itemId={item.id}
                      leadsAvailable={item.sourcingStatus === "LEADS_READY"}
                      action={runSourcingAction}
                      cancelAction={cancelSourcingAction}
                    />}

                  </div>
                  </Card>
                );
              })}
            </details>
          ) : null}
        </section>
      ) : null}

      {sellingTab ? (
        <section id="selling-price" aria-labelledby="selling-price-title" className="min-w-0 space-y-4">
          <h2 id="selling-price-title" className="text-sm font-semibold text-ink">Selling price and customer quotation</h2>
          {approvalList()}
            {canViewCosts ? (
              <SellingPriceSimulator
                currency={latestPlan?.currency ?? latestQuote?.currency ?? "AED"}
                standardCost={planStandardCost}
                standardSelling={quotationSelling}
                fasterCost={planFasterCost}
                fasterSelling={fasterSelling}
                minMarginPct={org?.minMarginPct ?? 0}
                standardDelivery={deliveryLabelFor(workspaceDeliveryDate)}
                fasterDelivery={deliveryLabelFor(latestPlan?.fasterDeadline)}
                quotedReduction={latestPlan?.quotedReduction == null ? null : Number(latestPlan.quotedReduction)}
                hasAcceptedQuote={["APPROVED", "SENT"].includes(latestQuote?.status ?? "")}
              />
            ) : (
              <Card>
                <CardHeader title="Selling price simulator" description="Commercial pricing is restricted for your role." />
                <div className="px-4 py-3 text-xs text-muted">Selling price simulation is not available.</div>
              </Card>
            )}
          <Card>
            <CardHeader
              title="Customer quotation"

              description="Prepare a quote from stock and approved suppliers. Review and approve it before sending."

            />

            <div className="space-y-3 px-4 py-3">

              {enquiry.quotations.length > 0 ? (

                <ul className="divide-y divide-line">

                  {enquiry.quotations.map((quotation) => (

                    <li key={quotation.id} className="flex items-center justify-between gap-3 py-2">

                      <div>

                        <Link href={`/quotations/${quotation.id}`} className="text-sm font-medium text-ink hover:text-accent">

                          {quotation.quoteNumber}

                        </Link>

                        <p className="text-[11px] text-muted">

                          Version {quotation.version} · {formatMoney(quotation.total, quotation.currency)} ·{" "}

                          {quotation.status.replaceAll("_", " ").toLowerCase()}

                        </p>

                      </div>

                      <ButtonLink href={`/quotations/${quotation.id}`} size="sm">

                        Open

                      </ButtonLink>

                    </li>

                  ))}

                </ul>

              ) : null}

              {user.role === "OWNER" && enquiry.items.length > 0 ? (

                <form action={buildQuotationAction}>

                  <input type="hidden" name="enquiryId" value={enquiry.id} />

                  <Button size="sm" variant="primary">

                    Prepare customer quotation

                  </Button>

                </form>

              ) : user.role !== "OWNER" ? (

                <p className="text-xs text-muted">Only an owner can prepare a customer quotation.</p>

              ) : null}

              {!allCovered && enquiry.items.length > 0 ? (

                <p className="text-[11px] text-muted">

                  Some products have no approved supplier yet. The invoice can still be prepared and priced manually.

                </p>

              ) : null}

            </div>

          </Card>
          <Card>
            <CardHeader
              title="Price reply draft"
              description="When a customer asks for a price, a draft reply is prepared here. Review the exact text, then send it to the customer."
            />
            <div className="space-y-3 px-4 py-3">
              {priceReplyDrafts.length === 0 ? (
                <p className="text-xs text-muted">
                  No price reply draft for this enquiry yet. Drafts are prepared automatically when the request is an RFQ, an approved price exists, and stock is available. You can manage all drafts on the Price replies page.
                </p>
              ) : (
                <ul className="space-y-3">
                  {priceReplyDrafts.map((draft) => (
                    <li key={draft.id} className="rounded-card border border-line p-3">
                      <p className="text-[11px] font-medium text-ink">
                        {draft.status.replaceAll("_", " ")} · {draft.message.channel.toLowerCase()} · {draft.product.sku}
                      </p>
                      <pre className="mt-2 whitespace-pre-wrap break-words rounded-control bg-bg p-2 font-sans text-xs text-soft">{draft.body}</pre>
                      {draft.lastDetail ? <p className="mt-1 text-[11px] text-soft">{draft.lastDetail}</p> : null}
                      {draft.status === "DRAFT" ? (
                        <div className="mt-2 space-y-2">
                          <p className="text-[11px] text-muted">
                            To send this draft to the customer, open the Price replies page and click
                            {draft.message.channel === "EMAIL" ? " \"Send price reply by email\"" : " \"Approve and send\""}.
                            You can refresh the price first if stock or the approved price changed.
                          </p>
                          {user.role === "OWNER" ? (
                            <div className="flex flex-wrap gap-2">
                              {draft.message.channel === "EMAIL" ? (
                                <form action={replyWithApprovedPriceEmail}>
                                  <input type="hidden" name="id" value={draft.id} />
                                  <input type="hidden" name="reviewKey" value={priceReplyReviewKey(draft)} />
                                  <button type="submit" className="inline-flex items-center justify-center rounded-control bg-accent px-3 py-1.5 text-xs font-medium text-white hover:opacity-90">
                                    Send price reply by email
                                  </button>
                                </form>
                              ) : (
                                <form action={replyWithApprovedPrice}>
                                  <input type="hidden" name="id" value={draft.id} />
                                  <input type="hidden" name="reviewKey" value={priceReplyReviewKey(draft)} />
                                  <button type="submit" className="inline-flex items-center justify-center rounded-control bg-accent px-3 py-1.5 text-xs font-medium text-white hover:opacity-90">
                                    Approve and send
                                  </button>
                                </form>
                              )}
                              <a href="/inventory/price-replies" className="inline-flex items-center justify-center rounded-control border border-line px-3 py-1.5 text-xs font-medium text-ink hover:bg-elevated">
                                Open Price replies page
                              </a>
                            </div>
                          ) : (
                            <p className="text-[11px] text-muted">Only an owner can send a price reply.</p>
                          )}
                        </div>
                      ) : null}
                    </li>
                  ))}
                </ul>
              )}
            </div>
          </Card>
        </section>
      ) : null}

      {activityTab ? (
        <section id="activity" aria-labelledby="activity-title" className="min-w-0 space-y-4">
          <h2 id="activity-title" className="text-sm font-semibold text-ink">Activity</h2>
      {progress.length > 0 ? (

        <section aria-label="Processing progress" className="scroll-mt-20 rounded-control border border-line bg-elevated/40 px-4 py-3">

          <p className="text-[10px] font-medium uppercase tracking-wide text-muted">Processing progress</p>

          <ol className="mt-2 space-y-1.5">

            {progress.map((event, index) => (

              <li key={event.id} className="flex items-start gap-2 text-xs">

                <span

                  aria-hidden

                  className={`mt-1.5 h-1.5 w-1.5 shrink-0 rounded-full ${

                    event.state === "FAILED"

                      ? "bg-danger"

                      : index === progress.length - 1

                        ? "bg-accent"

                        : "bg-line"

                  }`}

                />

                <span className="text-ink">{event.message}</span>

                <time className="ml-auto shrink-0 text-muted" dateTime={event.createdAt.toISOString()}>

                  {timeAgo(event.createdAt, tz)}

                </time>

              </li>

            ))}

          </ol>

        </section>

      ) : <p className="text-sm text-soft">No processing activity recorded yet.</p>}
          <Card>

            <CardHeader title="Source conversation" />

            <ul className="divide-y divide-line">

              {messages.map((message) => (

                <li key={message.id} className="px-4 py-2.5">

                  <p className="flex items-center gap-1.5 text-[11px] text-muted">

                    <MessageSquare size={11} aria-hidden /> {message.channel.toLowerCase()} · {timeAgo(message.receivedAt, tz)}

                  </p>

                  <p className="mt-0.5 text-xs text-soft">

                    {message.bodyRetained ? truncate(message.body ?? "", 140) : "Message text not retained (personal contact)."}

                  </p>

                </li>

              ))}

                        </ul>
          </Card>
        </section>
      ) : null}
      {overviewTab && user.role === "OWNER" ? (
        <details className="rounded-control border border-line px-3 py-2 text-xs text-muted">
          <summary className="cursor-pointer">Enquiry actions</summary>
          <form action={deleteEnquiryAction} className="mt-2 flex flex-wrap items-center gap-3">
            <input type="hidden" name="enquiryId" value={enquiry.id} />
            <label className="flex items-center gap-2 text-xs text-soft">
              <input type="checkbox" name="confirm" required /> Confirm permanent delete. This cannot be undone and cancels any queued supplier RFQs and jobs for this enquiry. Enquiries with sales or purchase orders cannot be deleted.
            </label>
            <button type="submit" className="inline-flex items-center justify-center rounded-control border border-danger/40 px-3 py-1.5 text-xs font-medium text-danger hover:bg-danger/10">
              Delete enquiry
            </button>
          </form>
        </details>
      ) : null}
    </div>
  );
}
