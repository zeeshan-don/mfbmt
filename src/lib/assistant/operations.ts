import { isRetiredAssistantOperation } from "./retiredOperations";
import type { AssistantTool } from "./tools";
import { db } from "../db";
import { writeAudit } from "../audit";
import { parseJson, stringifyJson } from "../json";
import { formatMoney, formatQty, truncate } from "../format";
import { normalizeUnit } from "../catalog/normalize";
import { isStockStale } from "../inventory/matching";
import { getIntegrationHealth } from "../integrations/health";
import { normalizeDomain } from "../sourcing/contacts";
import { decideApproval } from "../workflow/approvals";
import { enqueueJob } from "../workflow/jobs";
import { JOB_TYPES } from "../constants";
import { generateAndStoreQuotationPdf } from "../workflow/quotations";
import {
  approveSupplierPurchaseOrder,
  createSupplierPurchaseOrders,
  procurementPlan,
  sendSupplierPurchaseOrder,
  supplierOfferBlocker,
} from "../orders/purchaseOrders";

/**
 * Extended owner operations.
 *
 * These tools cover the catalogue, stock transfers, purchase orders, quotation
 * decisions, supplier records, learning context, workspace status, RFQ quality,
 * outstanding work and durable job notifications. They call the same services
 * and tenant-scoped models the pages call; none of them fakes a result.
 */

function textArg(args: Record<string, unknown>, key: string): string | null {
  return typeof args[key] === "string" ? (args[key] as string) : null;
}

function numberArg(args: Record<string, unknown>, key: string): number | null {
  return typeof args[key] === "number" ? (args[key] as number) : null;
}

function productStock(product: {
  stocks: Array<{ quantityOnHand: number; quantityReserved: number; lastUpdatedAt: Date }>;
}) {
  const available = product.stocks.reduce(
    (sum, row) => sum + Math.max(0, row.quantityOnHand - row.quantityReserved),
    0,
  );
  return {
    available,
    stale: product.stocks.length === 0 || product.stocks.some((row) => isStockStale(row.lastUpdatedAt)),
  };
}

async function resolveProduct(reference: string) {
  return db.product.findFirst({
    where: {
      OR: [
        { id: reference },
        { sku: { equals: reference, mode: "insensitive" } },
        { name: { equals: reference, mode: "insensitive" } },
      ],
    },
    include: { stocks: true, approvedSellingPrice: true, specifications: true },
  });
}

async function resolveEnquiry(reference: string) {
  return db.enquiry.findFirst({
    where: {
      OR: [
        { id: reference },
        { publicRef: { equals: reference, mode: "insensitive" } },
      ],
    },
    include: { items: { orderBy: { lineNo: "asc" } } },
  });
}

function normalKey(...parts: Array<string | null | undefined>): string {
  return parts
    .map((part) =>
      (part ?? "")
        .toLowerCase()
        .replace(/[^a-z0-9.]+/g, " ")
        .trim(),
    )
    .join("|");
}

const HISTORICAL_OPERATION_TOOLS: AssistantTool[] = [
  {
    name: "catalog.get",
    title: "Read a product",
    description:
      "Read one product and its full specification: SKU, category, brand, size, material, grade, standard, unit, packaging, stock, approved price and custom specifications.",
    category: "READ",
    parameters: {
      type: "object",
      properties: {
        reference: { type: "string", description: "Product SKU, name or id.", maxLength: 150 },
      },
      required: ["reference"],
    },
    async execute(args) {
      const reference = String(args.reference);
      const product = await resolveProduct(reference);
      if (!product) return { ok: false, error: `No product matches "${reference}".` };
      const stock = productStock(product);
      return {
        ok: true,
        summary: `${product.name} (${product.sku}) — ${product.category} — ${formatQty(stock.available, product.unit)} available${stock.stale ? " — stock not verified recently" : ""}${product.approvedSellingPrice?.active ? ` — approved ${formatMoney(product.approvedSellingPrice.amountFils / 100)}/${product.approvedSellingPrice.unit}` : " — no active approved price"}.`,
        link: "/inventory/catalogue",
        data: {
          id: product.id,
          sku: product.sku,
          name: product.name,
          category: product.category,
          brand: product.brand,
          size: product.size,
          material: product.material,
          grade: product.grade,
          pressureRating: product.pressureRating,
          schedule: product.schedule,
          standard: product.standard,
          unit: product.unit,
          notes: product.notes,
          specs: parseJson<Record<string, unknown>>(product.specs, {}),
          industrialSpec: parseJson<Record<string, unknown>>(product.industrialSpecJson ?? "{}", {}),
          fastenerSpec: parseJson<Record<string, unknown>>(product.fastenerSpecJson ?? "{}", {}),
          specifications: product.specifications.map((row) => ({ key: row.key, value: row.value })),
          stock: product.stocks.map((row) => ({
            locationId: row.locationId,
            quantityOnHand: row.quantityOnHand,
            quantityReserved: row.quantityReserved,
            lastUpdatedAt: row.lastUpdatedAt.toISOString(),
          })),
          available: stock.available,
          stale: stock.stale,
        },
      };
    },
  },
  {
    name: "catalog.createProduct",
    title: "Create a product",
    description:
      "Create a catalogue product with SKU, name, category, brand, size, material, grade, standard, unit and optional custom specifications JSON.",
    category: "WRITE",
    parameters: {
      type: "object",
      properties: {
        sku: { type: "string", description: "Unique product code.", maxLength: 80 },
        name: { type: "string", description: "Product name.", maxLength: 200 },
        category: { type: "string", description: "Product category.", maxLength: 120 },
        brand: { type: "string", description: "Brand.", maxLength: 120 },
        size: { type: "string", description: "Size or dimension.", maxLength: 120 },
        material: { type: "string", description: "Material.", maxLength: 120 },
        grade: { type: "string", description: "Grade or property class.", maxLength: 80 },
        standard: { type: "string", description: "Standard.", maxLength: 80 },
        unit: { type: "string", description: "Stock unit. Defaults to pcs.", maxLength: 20 },
        notes: { type: "string", description: "Internal notes.", maxLength: 1000 },
        specsJson: {
          type: "string",
          description: "Optional JSON object of extra specifications.",
          maxLength: 2000,
        },
      },
      required: ["sku", "name", "category"],
    },
    async execute(args, context) {
      const sku = String(args.sku).toUpperCase();
      const name = String(args.name);
      const existing = await db.product.findFirst({
        where: { sku: { equals: sku, mode: "insensitive" } },
      });
      if (existing) return { ok: false, error: `${existing.name} already uses SKU ${existing.sku}.` };
      const specsJson = textArg(args, "specsJson");
      let specs = "{}";
      if (specsJson) {
        try {
          const parsed = JSON.parse(specsJson);
          if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
            return { ok: false, error: "The specifications must be a JSON object." };
          }
          specs = stringifyJson(parsed);
        } catch {
          return { ok: false, error: "The specifications are not valid JSON." };
        }
      }
      const product = await db.product.create({
        data: {
          sku,
          name,
          category: String(args.category),
          brand: textArg(args, "brand"),
          size: textArg(args, "size"),
          material: textArg(args, "material"),
          grade: textArg(args, "grade"),
          standard: textArg(args, "standard"),
          unit: normalizeUnit(textArg(args, "unit") ?? "pcs"),
          notes: textArg(args, "notes"),
          specs,
        },
      });
      await writeAudit({
        actorId: context.user.id,
        actorLabel: context.user.name,
        action: "product.created",
        entityType: "Product",
        entityId: product.id,
        meta: { sku, name, source: "OWNER_ASSISTANT" },
      });
      return {
        ok: true,
        summary: `Created ${product.name} (${product.sku}) in ${product.category}.`,
        link: "/inventory/catalogue",
        data: { id: product.id, sku: product.sku, name: product.name },
      };
    },
  },
  {
    name: "catalog.updateProduct",
    title: "Update a product",
    description:
      "Update a product's name, category, brand, size, material, grade, standard, unit, notes or custom specifications. Variants are never merged by this tool.",
    category: "WRITE",
    parameters: {
      type: "object",
      properties: {
        reference: { type: "string", description: "Product SKU, name or id.", maxLength: 150 },
        name: { type: "string", description: "New product name.", maxLength: 200 },
        category: { type: "string", description: "New category.", maxLength: 120 },
        brand: { type: "string", description: "New brand.", maxLength: 120 },
        size: { type: "string", description: "New size.", maxLength: 120 },
        material: { type: "string", description: "New material.", maxLength: 120 },
        grade: { type: "string", description: "New grade.", maxLength: 80 },
        standard: { type: "string", description: "New standard.", maxLength: 80 },
        unit: { type: "string", description: "New stock unit.", maxLength: 20 },
        notes: { type: "string", description: "New internal notes.", maxLength: 1000 },
        specsJson: { type: "string", description: "Replacement JSON specifications.", maxLength: 2000 },
      },
      required: ["reference"],
    },
    async execute(args, context) {
      const reference = String(args.reference);
      const product = await resolveProduct(reference);
      if (!product) return { ok: false, error: `No product matches "${reference}".` };
      const specsJson = textArg(args, "specsJson");
      let specs: string | undefined;
      if (specsJson) {
        try {
          const parsed = JSON.parse(specsJson);
          if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
            return { ok: false, error: "The specifications must be a JSON object." };
          }
          specs = stringifyJson(parsed);
        } catch {
          return { ok: false, error: "The specifications are not valid JSON." };
        }
      }
      const name = textArg(args, "name");
      const category = textArg(args, "category");
      const brand = textArg(args, "brand");
      const size = textArg(args, "size");
      const material = textArg(args, "material");
      const grade = textArg(args, "grade");
      const standard = textArg(args, "standard");
      const unit = textArg(args, "unit");
      const notes = textArg(args, "notes");
      const data = {
        ...(name ? { name } : {}),
        ...(category ? { category } : {}),
        ...(brand ? { brand } : {}),
        ...(size ? { size } : {}),
        ...(material ? { material } : {}),
        ...(grade ? { grade } : {}),
        ...(standard ? { standard } : {}),
        ...(unit ? { unit: normalizeUnit(unit) } : {}),
        ...(notes ? { notes } : {}),
        ...(specs ? { specs } : {}),
      };
      if (Object.keys(data).length === 0) return { ok: false, error: "Give at least one field to update." };
      const updated = await db.product.update({ where: { id: product.id }, data });
      await writeAudit({
        actorId: context.user.id,
        actorLabel: context.user.name,
        action: "product.updated",
        entityType: "Product",
        entityId: product.id,
        meta: { fields: Object.keys(data), source: "OWNER_ASSISTANT" },
      });
      return {
        ok: true,
        summary: `${product.name} (${product.sku}) updated: ${Object.keys(data).join(", ")}.`,
        link: "/inventory/catalogue",
        data: { id: updated.id, sku: updated.sku, name: updated.name },
      };
    },
  },
  {
    name: "catalog.duplicates",
    title: "Find duplicate products",
    description:
      "Find catalogue records that share the same normalized name, category, size, grade and standard. It never merges anything; different variants stay separate.",
    category: "READ",
    parameters: {
      type: "object",
      properties: {
        limit: { type: "number", description: "Maximum duplicate groups, 1-30 (default 15)." },
      },
    },
    async execute() {
      const products = await db.product.findMany({
        orderBy: [{ name: "asc" }, { sku: "asc" }],
        take: 3000,
        include: { stocks: true },
      });
      const groups = new Map<string, typeof products>();
      for (const product of products) {
        const key = normalKey(product.name, product.category, product.size, product.grade, product.standard);
        const group = groups.get(key) ?? [];
        group.push(product);
        groups.set(key, group);
      }
      const duplicates = [...groups.values()]
        .filter((group) => group.length > 1)
        .sort((a, b) => b.length - a.length)
        .slice(0, 20)
        .map((group) => ({
          key: normalKey(group[0].name, group[0].category, group[0].size, group[0].grade, group[0].standard),
          products: group.map((product) => ({
            id: product.id,
            sku: product.sku,
            name: product.name,
            category: product.category,
            size: product.size,
            grade: product.grade,
            standard: product.standard,
            available: productStock(product).available,
          })),
        }));
      if (duplicates.length === 0) {
        return { ok: true, summary: "No likely duplicate catalogue records were found.", link: "/inventory/catalogue", data: [] };
      }
      return {
        ok: true,
        summary: `${duplicates.length} possible duplicate group${duplicates.length === 1 ? "" : "s"}:\n${duplicates
          .map(
            (group) =>
              `${group.products[0].name} — ${group.products.map((product) => product.sku).join(", ")}`,
          )
          .join("\n")}`,
        link: "/inventory/catalogue",
        data: duplicates,
      };
    },
  },
  {
    name: "inventory.movements",
    title: "Read stock movements",
    description: "Read recent stock movement records for one product or the whole warehouse, with reasons and references.",
    category: "READ",
    parameters: {
      type: "object",
      properties: {
        sku: { type: "string", description: "Optional product SKU, name or id.", maxLength: 150 },
        limit: { type: "number", description: "Maximum movements, 1-50 (default 20)." },
      },
    },
    async execute(args) {
      const reference = textArg(args, "sku");
      const limit = Math.min(50, Math.max(1, Math.round(numberArg(args, "limit") ?? 20)));
      const product = reference ? await resolveProduct(reference) : null;
      if (reference && !product) return { ok: false, error: `No product matches "${reference}".` };
      const movements = await db.inventoryMovement.findMany({
        where: product ? { productId: product.id } : {},
        orderBy: { createdAt: "desc" },
        take: limit,
        include: {
          product: { select: { name: true, sku: true, unit: true } },
          location: { select: { code: true, name: true } },
        },
      });
      if (movements.length === 0) return { ok: true, summary: "No stock movement has been recorded.", link: "/inventory", data: [] };
      return {
        ok: true,
        summary: `${movements.length} stock movement${movements.length === 1 ? "" : "s"}:\n${movements
          .map(
            (row) =>
              `${row.product.name} — ${row.delta > 0 ? "+" : ""}${row.delta} ${row.product.unit} — ${row.location?.code ?? "no location"} — ${row.reason}`,
          )
          .join("\n")}`,
        link: "/inventory",
        data: movements.map((row) => ({
          id: row.id,
          product: row.product,
          location: row.location,
          delta: row.delta,
          reason: row.reason,
          refType: row.refType,
          refId: row.refId,
          createdAt: row.createdAt.toISOString(),
        })),
      };
    },
  },
  {
    name: "inventory.transfer",
    title: "Transfer stock",
    description:
      "Transfer stock for one product between two warehouses. Decreases the source, increases the destination and writes both movement records. Requires your confirmation.",
    category: "CONSEQUENTIAL",
    parameters: {
      type: "object",
      properties: {
        sku: { type: "string", description: "Product SKU, name or id.", maxLength: 150 },
        fromCode: { type: "string", description: "Source warehouse code.", maxLength: 40 },
        toCode: { type: "string", description: "Destination warehouse code.", maxLength: 40 },
        quantity: { type: "number", description: "Quantity to transfer, greater than zero." },
        reason: { type: "string", description: "Why stock is moving.", maxLength: 300 },
      },
      required: ["sku", "fromCode", "toCode", "quantity", "reason"],
    },
    preview(args) {
      return `Transfer ${Number(args.quantity)} of ${String(args.sku)} from ${String(args.fromCode)} to ${String(args.toCode)}. Reason: ${String(args.reason)}`;
    },
    async execute(args, context) {
      const reference = String(args.sku);
      const quantity = numberArg(args, "quantity") ?? 0;
      if (!Number.isFinite(quantity) || quantity <= 0) return { ok: false, error: "The transfer quantity must be greater than zero." };
      const fromCode = String(args.fromCode);
      const toCode = String(args.toCode);
      if (fromCode.toLowerCase() === toCode.toLowerCase()) {
        return { ok: false, error: "The source and destination warehouses must be different." };
      }
      const product = await resolveProduct(reference);
      if (!product) return { ok: false, error: `No product matches "${reference}".` };
      const locations = await db.inventoryLocation.findMany({
        where: { code: { in: [fromCode, toCode], mode: "insensitive" } },
      });
      const from = locations.find((row) => row.code.toLowerCase() === fromCode.toLowerCase());
      const to = locations.find((row) => row.code.toLowerCase() === toCode.toLowerCase());
      if (!from || !to) return { ok: false, error: "One of those warehouse codes does not exist." };
      const reason = String(args.reason);
      const actionId = context.actionId;
      if (actionId) {
        const applied = await db.inventoryMovement.findFirst({
          where: { refType: "ASSISTANT_TRANSFER", refId: actionId },
        });
        if (applied) {
          return {
            ok: true,
            summary: `This stock transfer was already applied; no further movement was recorded.`,
            link: "/inventory",
            data: { productId: product.id, from: from.code, to: to.code, quantity },
          };
        }
      }

      const result = await db.$transaction(async (tx) => {
        const source = await tx.inventoryStock.findFirst({
          where: { productId: product.id, locationId: from.id },
        });
        if (!source || source.quantityOnHand - source.quantityReserved < quantity) {
          return {
            ok: false as const,
            error: `${product.name} has only ${Math.max(0, (source?.quantityOnHand ?? 0) - (source?.quantityReserved ?? 0))} available at ${from.code}.`,
          };
        }
        const moved = await tx.inventoryStock.updateMany({
          where: { productId: product.id, locationId: from.id, quantityOnHand: { gte: quantity } },
          data: { quantityOnHand: { decrement: quantity }, lastUpdatedAt: new Date() },
        });
        if (moved.count === 0) {
          return { ok: false as const, error: "The source stock changed while the transfer was prepared; nothing was moved." };
        }
        await tx.inventoryStock.upsert({
          where: { productId_locationId: { productId: product.id, locationId: to.id } },
          update: { quantityOnHand: { increment: quantity }, lastUpdatedAt: new Date() },
          create: {
            productId: product.id,
            locationId: to.id,
            quantityOnHand: quantity,
            quantityReserved: 0,
            source: "ADJUSTMENT",
          },
        });
        await tx.inventoryMovement.createMany({
          data: [
            {
              productId: product.id,
              locationId: from.id,
              delta: -quantity,
              reason: `Owner assistant transfer to ${to.code}: ${reason}`,
              refType: "ASSISTANT_TRANSFER",
              refId: actionId ?? null,
              userId: context.user.id,
            },
            {
              productId: product.id,
              locationId: to.id,
              delta: quantity,
              reason: `Owner assistant transfer from ${from.code}: ${reason}`,
              refType: "ASSISTANT_TRANSFER",
              refId: actionId ?? null,
              userId: context.user.id,
            },
          ],
        });
        return { ok: true as const };
      });

      if (!result.ok) return { ok: false, error: result.error, link: "/inventory" };
      await writeAudit({
        actorId: context.user.id,
        actorLabel: context.user.name,
        action: "inventory.stock_transferred",
        entityType: "Product",
        entityId: product.id,
        meta: { from: from.code, to: to.code, quantity, reason, source: "OWNER_ASSISTANT" },
      });
      return {
        ok: true,
        summary: `Moved ${quantity} ${product.unit} of ${product.name} from ${from.code} to ${to.code}. Both movement records were written.`,
        link: "/inventory",
        data: { productId: product.id, from: from.code, to: to.code, quantity },
      };
    },
  },
  {
    name: "purchaseOrders.search",
    title: "Search purchase orders",
    description: "Find supplier purchase orders by status, supplier or PO number, with totals and linked sales order.",
    category: "READ",
    parameters: {
      type: "object",
      properties: {
        status: {
          type: "string",
          description: "Optional purchase order status.",
          enum: [
            "AWAITING_APPROVAL",
            "APPROVED",
            "SENT",
            "ACKNOWLEDGEMENT_RECEIVED",
            "ACKNOWLEDGED",
            "PARTIALLY_ACKNOWLEDGED",
            "REJECTED",
            "REVISED",
            "PARTIALLY_RECEIVED",
            "RECEIVED",
            "COMPLETED",
            "CANCELLED",
          ],
        },
        query: { type: "string", description: "Optional PO number or supplier name.", maxLength: 120 },
        limit: { type: "number", description: "Maximum results, 1-50 (default 20)." },
      },
    },
    async execute(args) {
      const status = textArg(args, "status");
      const query = textArg(args, "query");
      const limit = Math.min(50, Math.max(1, Math.round(numberArg(args, "limit") ?? 20)));
      const orders = await db.purchaseOrder.findMany({
        where: {
          ...(status ? { status } : {}),
          ...(query
            ? {
                OR: [
                  { poNumber: { contains: query, mode: "insensitive" as const } },
                  { supplier: { name: { contains: query, mode: "insensitive" as const } } },
                ],
              }
            : {}),
        },
        orderBy: { createdAt: "desc" },
        take: limit,
        include: {
          supplier: { select: { name: true } },
          salesOrder: { select: { id: true, orderNumber: true } },
          _count: { select: { lines: true } },
        },
      });
      if (orders.length === 0) return { ok: true, summary: "No supplier purchase order matched.", link: "/orders", data: [] };
      return {
        ok: true,
        summary: `${orders.length} purchase order${orders.length === 1 ? "" : "s"}:\n${orders
          .map(
            (order) =>
              `${order.poNumber} — ${order.supplier.name} — ${order.status} — ${formatMoney(Number(order.total), order.currency)} — sales order ${order.salesOrder.orderNumber}`,
          )
          .join("\n")}`,
        link: "/orders",
        data: orders.map((order) => ({
          id: order.id,
          poNumber: order.poNumber,
          supplier: order.supplier.name,
          status: order.status,
          total: Number(order.total),
          currency: order.currency,
          salesOrderId: order.salesOrder.id,
          salesOrderNumber: order.salesOrder.orderNumber,
          lines: order._count.lines,
          expectedDeliveryDate: order.expectedDeliveryDate?.toISOString() ?? null,
        })),
      };
    },
  },
  {
    name: "purchaseOrders.get",
    title: "Read a purchase order",
    description:
      "Read one supplier purchase order with lines, versions, supplier acknowledgements and goods receipts.",
    category: "READ",
    parameters: {
      type: "object",
      properties: {
        reference: { type: "string", description: "PO number or id.", maxLength: 80 },
      },
      required: ["reference"],
    },
    async execute(args) {
      const reference = String(args.reference);
      const order = await db.purchaseOrder.findFirst({
        where: {
          OR: [
            { id: reference },
            { poNumber: { equals: reference, mode: "insensitive" } },
          ],
        },
        include: {
          supplier: { select: { id: true, name: true, email: true } },
          salesOrder: { select: { id: true, orderNumber: true } },
          lines: true,
          acknowledgements: { orderBy: { createdAt: "desc" }, take: 5 },
          receipts: { orderBy: { createdAt: "desc" }, take: 5 },
          versions: { orderBy: { version: "desc" }, take: 5 },
        },
      });
      if (!order) return { ok: false, error: `No purchase order matches "${reference}".` };
      return {
        ok: true,
        summary: `${order.poNumber} — ${order.supplier.name} — ${order.status} — ${formatMoney(Number(order.total), order.currency)} — ${order.lines.length} line(s), ${order.receipts.length} receipt(s).`,
        link: `/orders/${order.salesOrder.id}`,
        data: {
          id: order.id,
          poNumber: order.poNumber,
          status: order.status,
          supplier: order.supplier,
          salesOrder: order.salesOrder,
          currency: order.currency,
          subtotal: Number(order.subtotal),
          taxAmount: Number(order.taxAmount),
          total: Number(order.total),
          expectedDeliveryDate: order.expectedDeliveryDate?.toISOString() ?? null,
          sentAt: order.sentAt?.toISOString() ?? null,
          sentTo: order.sentTo,
          lastError: order.lastError,
          lines: order.lines.map((line) => ({
            id: line.id,
            description: line.description,
            quantity: Number(line.quantity),
            unit: line.unit,
            unitPrice: Number(line.unitPrice),
            acknowledgedQuantity: line.acknowledgedQuantity != null ? Number(line.acknowledgedQuantity) : null,
          })),
          acknowledgements: order.acknowledgements.map((row) => ({
            id: row.id,
            outcome: row.outcome,
            reviewStatus: row.reviewStatus,
            createdAt: row.createdAt.toISOString(),
          })),
          receipts: order.receipts.map((row) => ({
            id: row.id,
            createdAt: row.createdAt.toISOString(),
          })),
          versions: order.versions.map((row) => ({
            version: row.version,
            status: row.status,
            createdAt: row.createdAt.toISOString(),
          })),
        },
      };
    },
  },
  {
    name: "purchaseOrders.prepare",
    title: "Prepare a purchase order draft",
    description:
      "Prepare one supplier purchase order draft from a sales order using verified supplier offers from one named supplier. It remains awaiting your approval and is not sent. Requires your confirmation.",
    category: "CONSEQUENTIAL",
    parameters: {
      type: "object",
      properties: {
        orderReference: { type: "string", description: "Sales order number or id.", maxLength: 80 },
        supplierReference: { type: "string", description: "Supplier name, domain or id.", maxLength: 150 },
        internalNotes: { type: "string", description: "Internal PO notes.", maxLength: 1000 },
        supplierNotes: { type: "string", description: "Notes printed on the PO.", maxLength: 1000 },
      },
      required: ["orderReference", "supplierReference"],
    },
    preview(args) {
      return `Prepare a purchase order draft for sales order ${String(args.orderReference)} from ${String(args.supplierReference)}. Nothing will be sent.`;
    },
    async execute(args, context) {
      const orderReference = String(args.orderReference);
      const supplierReference = String(args.supplierReference);
      const order = await db.salesOrder.findFirst({
        where: {
          OR: [
            { id: orderReference },
            { orderNumber: { equals: orderReference, mode: "insensitive" } },
          ],
        },
      });
      if (!order) return { ok: false, error: `No sales order matches "${orderReference}".` };
      const supplier = await db.supplier.findFirst({
        where: {
          OR: [
            { id: supplierReference },
            { name: { equals: supplierReference, mode: "insensitive" } },
            { domain: { equals: normalizeDomain(supplierReference), mode: "insensitive" } },
          ],
        },
      });
      if (!supplier) return { ok: false, error: `No supplier matches "${supplierReference}".` };
      const plan = await procurementPlan(order.id);
      if (!plan) return { ok: false, error: "The procurement plan could not be loaded." };

      const selections: Array<{ salesOrderLineId: string; supplierOfferId: string; quantity: number }> = [];
      const missing: string[] = [];
      for (const line of plan.lines) {
        if (line.remainingToOrder <= 0) continue;
        const approved = line.approvedOffer?.supplierId === supplier.id && line.approvedOffer.eligible;
        const offer = approved
          ? line.approvedOffer
          : line.candidates.find((candidate) => candidate.supplierId === supplier.id && candidate.eligible) ?? null;
        if (!offer) {
          missing.push(`${line.description} (no verified ${supplier.name} offer)`);
          continue;
        }
        selections.push({
          salesOrderLineId: line.salesOrderLineId,
          supplierOfferId: offer.id,
          quantity: line.remainingToOrder,
        });
      }
      if (selections.length === 0) {
        return {
          ok: false,
          error: `No line can be purchased from ${supplier.name}. ${missing.join("; ")}`,
          link: `/orders/${order.id}`,
        };
      }
      const result = await createSupplierPurchaseOrders({
        salesOrderId: order.id,
        selections,
        userId: context.user.id,
        actorLabel: context.user.name,
        internalNotes: textArg(args, "internalNotes"),
        supplierNotes: textArg(args, "supplierNotes"),
      });
      if (!result.ok) return { ok: false, error: result.error, link: `/orders/${order.id}` };
      return {
        ok: true,
        summary: `Purchase order draft prepared for ${supplier.name}: ${result.purchaseOrders
          .map((row) => `${row.poNumber}${row.duplicate ? " (already existed, reused)" : ""}`)
          .join(", ")}. It is awaiting your approval and nothing was sent.${missing.length ? ` Not included: ${missing.join("; ")}.` : ""}`,
        link: `/orders/${order.id}`,
        data: { orderId: order.id, purchaseOrders: result.purchaseOrders, missing },
      };
    },
  },
  {
    name: "purchaseOrders.approve",
    title: "Approve a purchase order",
    description:
      "Approve an awaiting-approval supplier purchase order so it can be sent. Approving does not send it. Requires your confirmation.",
    category: "CONSEQUENTIAL",
    parameters: {
      type: "object",
      properties: {
        reference: { type: "string", description: "PO number or id.", maxLength: 80 },
        reason: { type: "string", description: "Optional approval note.", maxLength: 300 },
      },
      required: ["reference"],
    },
    preview(args) {
      return `Approve purchase order ${String(args.reference)}. No message will be sent.`;
    },
    async execute(args, context) {
      const reference = String(args.reference);
      const order = await db.purchaseOrder.findFirst({
        where: {
          OR: [
            { id: reference },
            { poNumber: { equals: reference, mode: "insensitive" } },
          ],
        },
      });
      if (!order) return { ok: false, error: `No purchase order matches "${reference}".` };
      if (order.status === "APPROVED") {
        return {
          ok: true,
          summary: `${order.poNumber} was already approved. Nothing was sent.`,
          link: `/orders/${order.salesOrderId}`,
          data: { id: order.id, poNumber: order.poNumber, alreadyApproved: true },
        };
      }
      const result = await approveSupplierPurchaseOrder({
        purchaseOrderId: order.id,
        userId: context.user.id,
        actorLabel: context.user.name,
        reason: textArg(args, "reason"),
      });
      if (!result.ok) return { ok: false, error: result.error, link: `/orders/${order.salesOrderId}` };
      return {
        ok: true,
        summary: `${order.poNumber} approved. It has not been sent.`,
        link: `/orders/${order.salesOrderId}`,
        data: { id: order.id, poNumber: order.poNumber },
      };
    },
  },
  {
    name: "purchaseOrders.send",
    title: "Send a purchase order",
    description:
      "Send an APPROVED supplier purchase order by email through the existing outbound ledger. Requires your confirmation.",
    category: "CONSEQUENTIAL",
    parameters: {
      type: "object",
      properties: {
        reference: { type: "string", description: "PO number or id.", maxLength: 80 },
        to: { type: "string", description: "Optional recipient override.", maxLength: 200 },
      },
      required: ["reference"],
    },
    preview(args) {
      return `Send purchase order ${String(args.reference)} by email${textArg(args, "to") ? ` to ${textArg(args, "to")}` : " to the supplier on file"}.`;
    },
    async execute(args, context) {
      const reference = String(args.reference);
      const order = await db.purchaseOrder.findFirst({
        where: {
          OR: [
            { id: reference },
            { poNumber: { equals: reference, mode: "insensitive" } },
          ],
        },
      });
      if (!order) return { ok: false, error: `No purchase order matches "${reference}".` };
      if (order.status === "SENT") {
        return {
          ok: true,
          summary: `${order.poNumber} was already sent; no duplicate message was transmitted.`,
          link: `/orders/${order.salesOrderId}`,
          data: { id: order.id, poNumber: order.poNumber, alreadySent: true },
        };
      }
      const result = await sendSupplierPurchaseOrder({
        purchaseOrderId: order.id,
        userId: context.user.id,
        actorLabel: context.user.name,
        to: textArg(args, "to"),
      });
      if (!result.ok) return { ok: false, error: result.error, link: `/orders/${order.salesOrderId}` };
      return {
        ok: true,
        summary: `${order.poNumber}: ${result.detail}`,
        link: `/orders/${order.salesOrderId}`,
        data: { id: order.id, poNumber: order.poNumber, detail: result.detail },
      };
    },
  },
  {
    name: "quotations.decide",
    title: "Approve or reject a quotation",
    description:
      "Approve, reject or request changes on a customer quotation that is awaiting owner approval. Requires your confirmation.",
    category: "CONSEQUENTIAL",
    parameters: {
      type: "object",
      properties: {
        reference: { type: "string", description: "Quote number or quotation id.", maxLength: 80 },
        decision: {
          type: "string",
          description: "Owner decision.",
          enum: ["APPROVED", "REJECTED", "CHANGES_REQUESTED"],
        },
        reason: { type: "string", description: "Reason, required for rejection or changes.", maxLength: 500 },
      },
      required: ["reference", "decision"],
    },
    preview(args) {
      return `${String(args.decision).replaceAll("_", " ").toLowerCase()} quotation ${String(args.reference)}.`;
    },
    async execute(args, context) {
      const reference = String(args.reference);
      const decision = String(args.decision) as "APPROVED" | "REJECTED" | "CHANGES_REQUESTED";
      const reason = textArg(args, "reason");
      if (decision !== "APPROVED" && !reason) {
        return { ok: false, error: "Record why the quotation is rejected or needs changes." };
      }
      const quotation = await db.customerQuotation.findFirst({
        where: {
          OR: [
            { id: reference },
            { quoteNumber: { equals: reference, mode: "insensitive" } },
          ],
        },
      });
      if (!quotation) return { ok: false, error: `No quotation matches "${reference}".` };
      const approval = await db.approval.findFirst({
        where: {
          entityType: "CustomerQuotation",
          entityId: quotation.id,
          type: "CUSTOMER_QUOTATION",
          status: "PENDING",
        },
        orderBy: { createdAt: "desc" },
      });
      if (!approval) {
        return {
          ok: false,
          error: `${quotation.quoteNumber} is ${quotation.status}; it has no pending owner approval.`,
          link: `/quotations/${quotation.id}`,
        };
      }
      const result = await decideApproval({
        approvalId: approval.id,
        decision,
        userId: context.user.id,
        actorLabel: context.user.name,
        reason,
        selectedOfferId: null,
      });
      if (!result.ok) return { ok: false, error: result.error, link: `/quotations/${quotation.id}` };
      return {
        ok: true,
        summary: `${quotation.quoteNumber} ${decision === "APPROVED" ? "approved" : decision === "REJECTED" ? "rejected" : "returned for changes"}.`,
        link: `/quotations/${quotation.id}`,
        data: { id: quotation.id, quoteNumber: quotation.quoteNumber, decision },
      };
    },
  },
  {
    name: "quotations.generatePdf",
    title: "Generate a quotation PDF",
    description:
      "Generate and store the customer PDF for an approved, fully priced quotation. It does not send the quotation.",
    category: "WRITE",
    parameters: {
      type: "object",
      properties: {
        reference: { type: "string", description: "Quote number or quotation id.", maxLength: 80 },
      },
      required: ["reference"],
    },
    async execute(args) {
      const reference = String(args.reference);
      const quotation = await db.customerQuotation.findFirst({
        where: {
          OR: [
            { id: reference },
            { quoteNumber: { equals: reference, mode: "insensitive" } },
          ],
        },
      });
      if (!quotation) return { ok: false, error: `No quotation matches "${reference}".` };
      const result = await generateAndStoreQuotationPdf(quotation.id);
      if (!result.ok) {
        return {
          ok: false,
          error: result.error ?? "The quotation PDF could not be generated.",
          link: `/quotations/${quotation.id}`,
        };
      }
      return {
        ok: true,
        summary: `${quotation.quoteNumber}: PDF generated and stored. Nothing was sent.`,
        link: `/quotations/${quotation.id}`,
        data: { id: quotation.id, path: result.path },
      };
    },
  },
  {
    name: "suppliers.create",
    title: "Create a supplier",
    description:
      "Create a supplier record with name, website, email, phone, country, city, categories and notes. Duplicate names or domains are refused.",
    category: "WRITE",
    parameters: {
      type: "object",
      properties: {
        name: { type: "string", description: "Supplier name.", maxLength: 200 },
        website: { type: "string", description: "Website URL or domain.", maxLength: 250 },
        email: { type: "string", description: "Supplier email.", maxLength: 200 },
        phone: { type: "string", description: "Supplier phone.", maxLength: 60 },
        country: { type: "string", description: "Country.", maxLength: 80 },
        city: { type: "string", description: "City.", maxLength: 80 },
        categories: { type: "string", description: "Comma-separated categories.", maxLength: 400 },
        notes: { type: "string", description: "Internal notes.", maxLength: 1000 },
      },
      required: ["name"],
    },
    async execute(args, context) {
      const name = String(args.name);
      const website = textArg(args, "website");
      const domain = normalizeDomain(website ?? "");
      const email = textArg(args, "email");
      const existing = await db.supplier.findFirst({
        where: {
          OR: [
            { name: { equals: name, mode: "insensitive" } },
            ...(domain ? [{ domain }] : []),
            ...(email ? [{ email: { equals: email, mode: "insensitive" as const } }] : []),
          ],
        },
      });
      if (existing) {
        return { ok: false, error: `${existing.name} already exists as a supplier.`, link: `/suppliers/${existing.id}` };
      }
      const categories = String(args.categories ?? "")
        .split(",")
        .map((entry) => entry.trim())
        .filter(Boolean);
      const supplier = await db.supplier.create({
        data: {
          name,
          website,
          domain,
          email,
          phone: textArg(args, "phone"),
          country: textArg(args, "country"),
          city: textArg(args, "city"),
          notes: textArg(args, "notes"),
          categories: stringifyJson(categories),
          status: "ACTIVE",
        },
      });
      await writeAudit({
        actorId: context.user.id,
        actorLabel: context.user.name,
        action: "supplier.created",
        entityType: "Supplier",
        entityId: supplier.id,
        meta: { name, source: "OWNER_ASSISTANT" },
      });
      return {
        ok: true,
        summary: `Created supplier ${supplier.name}.`,
        link: `/suppliers/${supplier.id}`,
        data: { id: supplier.id, name: supplier.name },
      };
    },
  },
  {
    name: "suppliers.update",
    title: "Update a supplier",
    description:
      "Update an existing supplier's name, website, email, phone, country, city, notes, payment terms, lead time or do-not-contact flag.",
    category: "WRITE",
    parameters: {
      type: "object",
      properties: {
        reference: { type: "string", description: "Supplier name, domain or id.", maxLength: 150 },
        name: { type: "string", description: "New name.", maxLength: 200 },
        website: { type: "string", description: "New website.", maxLength: 250 },
        email: { type: "string", description: "New email.", maxLength: 200 },
        phone: { type: "string", description: "New phone.", maxLength: 60 },
        country: { type: "string", description: "New country.", maxLength: 80 },
        city: { type: "string", description: "New city.", maxLength: 80 },
        notes: { type: "string", description: "New notes.", maxLength: 1000 },
        paymentTerms: { type: "string", description: "Payment terms.", maxLength: 200 },
        typicalLeadTimeDays: { type: "number", description: "Typical lead time in days." },
        doNotContact: { type: "boolean", description: "Stop supplier outreach." },
      },
      required: ["reference"],
    },
    async execute(args, context) {
      const reference = String(args.reference);
      const supplier = await db.supplier.findFirst({
        where: {
          OR: [
            { id: reference },
            { name: { equals: reference, mode: "insensitive" } },
            { domain: { equals: normalizeDomain(reference), mode: "insensitive" } },
          ],
        },
      });
      if (!supplier) return { ok: false, error: `No supplier matches "${reference}".` };
      const website = textArg(args, "website");
      const lead = numberArg(args, "typicalLeadTimeDays");
      const doNotContact = typeof args.doNotContact === "boolean" ? args.doNotContact : undefined;
      const name = textArg(args, "name");
      const email = textArg(args, "email");
      const phone = textArg(args, "phone");
      const country = textArg(args, "country");
      const city = textArg(args, "city");
      const notes = textArg(args, "notes");
      const paymentTerms = textArg(args, "paymentTerms");
      const data = {
        ...(name ? { name } : {}),
        ...(website ? { website, domain: normalizeDomain(website) } : {}),
        ...(email ? { email } : {}),
        ...(phone ? { phone } : {}),
        ...(country ? { country } : {}),
        ...(city ? { city } : {}),
        ...(notes ? { notes } : {}),
        ...(paymentTerms ? { paymentTerms } : {}),
        ...(lead != null ? { typicalLeadTimeDays: Math.max(0, Math.round(lead)) } : {}),
        ...(doNotContact !== undefined ? { doNotContact } : {}),
        lastVerifiedAt: new Date(),
      };
      if (Object.keys(data).length === 1) return { ok: false, error: "Give at least one field to update." };
      await db.supplier.update({ where: { id: supplier.id }, data });
      await writeAudit({
        actorId: context.user.id,
        actorLabel: context.user.name,
        action: "supplier.updated",
        entityType: "Supplier",
        entityId: supplier.id,
        meta: { fields: Object.keys(data), source: "OWNER_ASSISTANT" },
      });
      return {
        ok: true,
        summary: `${supplier.name} updated: ${Object.keys(data).filter((key) => key !== "lastVerifiedAt").join(", ")}.`,
        link: `/suppliers/${supplier.id}`,
        data: { id: supplier.id, name: supplier.name },
      };
    },
  },
  {
    name: "suppliers.compareOffers",
    title: "Compare supplier offers",
    description:
      "Compare every supplier offer for an enquiry, including verified unit prices and landed cost per unit where the cost is complete. Owner-only cost data.",
    category: "READ",
    parameters: {
      type: "object",
      properties: {
        reference: { type: "string", description: "Enquiry public reference or id.", maxLength: 80 },
        limit: { type: "number", description: "Maximum offers, 1-100 (default 40)." },
      },
      required: ["reference"],
    },
    async execute(args, context) {
      if (context.user.role !== "OWNER") return { ok: false, error: "Supplier cost comparison is restricted to the owner." };
      const reference = String(args.reference);
      const limit = Math.min(100, Math.max(1, Math.round(numberArg(args, "limit") ?? 40)));
      const enquiry = await resolveEnquiry(reference);
      if (!enquiry) return { ok: false, error: `No enquiry matches "${reference}".` };
      const offers = await db.supplierOffer.findMany({
        where: { enquiryItemId: { in: enquiry.items.map((item) => item.id) } },
        take: limit,
        include: {
          supplier: { select: { id: true, name: true } },
          enquiryItem: { select: { id: true, description: true, quantity: true, unit: true } },
        },
      });
      if (offers.length === 0) return { ok: true, summary: `${enquiry.publicRef}: no supplier offer has been recorded.`, link: `/enquiries/${enquiry.id}`, data: [] };
      const now = new Date();
      const rows = offers.map((offer) => {
        const snapshot = parseJson<{
          landed?: { total?: number | null; complete?: boolean; requestedQuantity?: number };
        }>(offer.landedCostJson, {});
        const landed = snapshot.landed;
        const landedUnit =
          landed?.complete && landed.total != null && (landed.requestedQuantity ?? 0) > 0
            ? landed.total / (landed.requestedQuantity as number)
            : null;
        return {
          id: offer.id,
          supplier: offer.supplier?.name ?? offer.supplierName,
          product: offer.enquiryItem.description,
          quantity: offer.enquiryItem.quantity,
          unit: offer.enquiryItem.unit,
          unitPrice: offer.unitPrice,
          currency: offer.currency,
          landedUnit,
          matchStatus: offer.matchStatus,
          verificationStatus: offer.verificationStatus,
          blocker: supplierOfferBlocker(offer as never, now),
          validityDate: offer.validityDate?.toISOString() ?? null,
          leadTimeDays: offer.leadTimeDays,
        };
      });
      rows.sort(
        (a, b) =>
          Number(Boolean(a.blocker)) - Number(Boolean(b.blocker)) ||
          (a.landedUnit ?? a.unitPrice ?? Infinity) - (b.landedUnit ?? b.unitPrice ?? Infinity),
      );
      return {
        ok: true,
        summary: `${enquiry.publicRef}: ${rows.length} supplier offer${rows.length === 1 ? "" : "s"} compared. Best eligible: ${
          rows.find((row) => !row.blocker)?.supplier ?? "none"
        }.\n${rows
          .slice(0, 12)
          .map(
            (row) =>
              `${row.supplier} — ${row.product} — ${row.unitPrice != null ? formatMoney(row.unitPrice, row.currency ?? "AED") : "no price"}${row.landedUnit != null ? ` — landed ${formatMoney(row.landedUnit, row.currency ?? "AED")}/unit` : ""}${row.blocker ? ` — ${row.blocker}` : ""}`,
          )
          .join("\n")}`,
        link: `/enquiries/${enquiry.id}`,
        data: rows,
      };
    },
  },
  {
    name: "supplierRfqs.listAwaitingReplies",
    title: "List supplier RFQs awaiting replies",
    description:
      "List supplier RFQs that have been sent and not yet answered, with supplier, recipient, dispatch date and overdue status.",
    category: "READ",
    parameters: {
      type: "object",
      properties: {
        overdueOnly: { type: "boolean", description: "Only show RFQs past the reminder threshold." },
        limit: { type: "number", description: "Maximum RFQs, 1-100 (default 40)." },
      },
    },
    async execute(args) {
      const overdueOnly = Boolean(args?.overdueOnly);
      const limit = Math.min(100, Math.max(1, Math.round(numberArg(args, "limit") ?? 40)));
      const cutoff = new Date(Date.now() - (Number(process.env.SUPPLIER_REMINDER_DAYS ?? 3) * 24 * 60 * 60 * 1000));
      const quotes = await db.supplierQuote.findMany({
        where: {
          status: "SENT",
          respondedAt: null,
          ...(overdueOnly ? { sentAt: { lte: cutoff } } : {}),
        },
        orderBy: { sentAt: "asc" },
        take: limit,
        include: {
          supplier: { select: { id: true, name: true, email: true, whatsapp: true, doNotContact: true } },
          enquiryItem: { select: { id: true, description: true, quantity: true, unit: true } },
        },
      });
      if (quotes.length === 0) {
        return { ok: true, summary: "No supplier RFQ is awaiting a reply.", link: "/sourcing", data: [] };
      }
      const lines = quotes.map((q) => {
        const overdue = q.sentAt && q.sentAt <= cutoff ? " — OVERDUE" : "";
        const recipient = q.sentTo ?? q.supplier.email ?? q.supplier.whatsapp ?? "no recipient";
        return `${q.id} — ${q.supplier.name} — ${recipient} — sent ${q.sentAt?.toISOString().slice(0, 10) ?? "?"}${overdue} — reminders ${q.reminderCount}`;
      });
      return {
        ok: true,
        summary: `${quotes.length} RFQ${quotes.length === 1 ? "" : "s"} awaiting replies:\n${lines.join("\n")}`,
        link: "/sourcing",
        data: quotes.map((q) => ({
          id: q.id,
          supplier: q.supplier,
          recipient: q.sentTo ?? q.supplier.email ?? q.supplier.whatsapp,
          sentAt: q.sentAt?.toISOString() ?? null,
          overdue: Boolean(q.sentAt && q.sentAt <= cutoff),
          reminderCount: q.reminderCount,
          reminderMax: Number(process.env.SUPPLIER_REMINDER_MAX ?? 1),
          item: q.enquiryItem,
        })),
      };
    },
  },
  {
    name: "supplierRfqs.prepareReminder",
    title: "Prepare a supplier RFQ reminder",
    description:
      "Create a pending owner approval to remind a supplier about an unanswered RFQ. Nothing is sent until approved. Use when the owner wants to prepare a reminder for review.",
    category: "WRITE",
    parameters: {
      type: "object",
      properties: {
        quoteId: { type: "string", description: "Supplier quote id or RFQ reference.", maxLength: 80 },
      },
      required: ["quoteId"],
    },
    async execute(args, context) {
      const quoteId = String(args.quoteId);
      const quote = await db.supplierQuote.findFirst({
        where: { OR: [{ id: quoteId }, { token: { equals: quoteId, mode: "insensitive" } }] },
        include: { supplier: true },
      });
      if (!quote) return { ok: false, error: `No supplier RFQ matches "${quoteId}".` };
      if (quote.status !== "SENT" || !quote.sentAt) return { ok: false, error: "Only a sent, unanswered RFQ can be reminded." };
      if (quote.reminderCount >= Number(process.env.SUPPLIER_REMINDER_MAX ?? 1)) {
        return { ok: false, error: "The reminder limit for this request has been reached." };
      }
      const existing = await db.approval.findFirst({
        where: { type: "SUPPLIER_REMINDER", entityId: quote.id, status: "PENDING" },
        select: { id: true },
      });
      if (existing) {
        return { ok: true, summary: `A reminder approval is already pending for ${quote.supplier.name} (${quote.id}). Nothing new was created.`, link: "/approvals", data: { approvalId: existing.id } };
      }
      const round = quote.reminderCount + 1;
      const approval = await db.approval.create({
        data: {
          type: "SUPPLIER_REMINDER",
          entityType: "SupplierQuote",
          entityId: quote.id,
          status: "PENDING",
          requestedBy: context.user.id,
          payloadJson: JSON.stringify({ supplierQuoteId: quote.id, round }),
        },
      });
      await writeAudit({
        actorId: context.user.id,
        actorLabel: context.user.name,
        action: "supplier_reminder.prepared",
        entityType: "SupplierQuote",
        entityId: quote.id,
        meta: { approvalId: approval.id, round, source: "OWNER_ASSISTANT" },
      });
      return {
        ok: true,
        summary: `Reminder approval prepared for ${quote.supplier.name} — RFQ ${quote.id}, round ${round}. Approve it in Approvals to send.`,
        link: "/approvals",
        data: { approvalId: approval.id, quoteId: quote.id, round },
      };
    },
  },
  {
    name: "supplierRfqs.sendReminder",
    title: "Send a supplier RFQ reminder",
    description:
      "Send a reminder to the supplier for an unanswered RFQ. Creates and approves the reminder for the next round, then sends it. Requires your confirmation.",
    category: "CONSEQUENTIAL",
    parameters: {
      type: "object",
      properties: {
        quoteId: { type: "string", description: "Supplier quote id or RFQ reference.", maxLength: 80 },
      },
      required: ["quoteId"],
    },
    preview(args) {
      return `Send a reminder for supplier RFQ ${String(args.quoteId)}.`;
    },
    async execute(args, context) {
      const quoteId = String(args.quoteId);
      const quote = await db.supplierQuote.findFirst({
        where: { OR: [{ id: quoteId }, { token: { equals: quoteId, mode: "insensitive" } }] },
        include: { supplier: true },
      });
      if (!quote) return { ok: false, error: `No supplier RFQ matches "${quoteId}".` };
      if (quote.status !== "SENT" || !quote.sentAt) return { ok: false, error: "Only a sent, unanswered RFQ can be reminded." };
      if (quote.reminderCount >= Number(process.env.SUPPLIER_REMINDER_MAX ?? 1)) {
        return { ok: false, error: "The reminder limit for this request has been reached." };
      }
      const nextRound = quote.reminderCount + 1;
      // Create an approved approval for this round so sendSupplierReminder can run.
      const approval = await db.approval.create({
        data: {
          type: "SUPPLIER_REMINDER",
          entityType: "SupplierQuote",
          entityId: quote.id,
          status: "APPROVED",
          requestedBy: context.user.id,
          decidedById: context.user.id,
          decidedAt: new Date(),
          payloadJson: JSON.stringify({ supplierQuoteId: quote.id, round: nextRound }),
        },
      });
      const { sendSupplierReminder } = await import("../workflow/supplierQuotes");
      const result = await sendSupplierReminder(quote.id);
      await writeAudit({
        actorId: context.user.id,
        actorLabel: context.user.name,
        action: "supplier_reminder.sent",
        entityType: "SupplierQuote",
        entityId: quote.id,
        meta: { approvalId: approval.id, round: nextRound, ok: result.ok, detail: result.detail, source: "OWNER_ASSISTANT" },
      });
      if (!result.ok) return { ok: false, error: result.detail, link: `/sourcing` };
      return {
        ok: true,
        summary: `Reminder sent to ${quote.supplier.name} (${quote.sentTo ?? quote.supplier.email ?? quote.supplier.whatsapp}) for RFQ ${quote.id}: ${result.detail}`,
        link: `/sourcing`,
        data: { quoteId: quote.id, round: nextRound },
      };
    },
  },
  {
    name: "purchaseOrders.getReceivable",
    title: "List purchase orders awaiting goods receipt",
    description:
      "List supplier purchase orders that have been sent/acknowledged and still have unreceived quantity, with per-line received vs ordered.",
    category: "READ",
    parameters: {
      type: "object",
      properties: {
        limit: { type: "number", description: "Maximum purchase orders, 1-50 (default 20)." },
      },
    },
    async execute(args) {
      const limit = Math.min(50, Math.max(1, Math.round(numberArg(args, "limit") ?? 20)));
      const orders = await db.purchaseOrder.findMany({
        where: { status: { in: ["SENT", "ACKNOWLEDGED", "PARTIALLY_ACKNOWLEDGED", "PARTIALLY_RECEIVED"] } },
        orderBy: { createdAt: "desc" },
        take: limit,
        include: {
          supplier: { select: { id: true, name: true } },
          salesOrder: { select: { id: true, orderNumber: true } },
          lines: true,
          receipts: { include: { lines: true } },
        },
      });
      const receivable = orders.filter((po) => {
        const receivedByLine = new Map<string, number>();
        for (const r of po.receipts) for (const rl of r.lines) receivedByLine.set(rl.purchaseOrderLineId, (receivedByLine.get(rl.purchaseOrderLineId) ?? 0) + Number(rl.quantityAccepted ?? rl.quantityReceived));
        return po.lines.some((l) => (receivedByLine.get(l.id) ?? 0) < Number(l.quantity));
      });
      if (receivable.length === 0) {
        return { ok: true, summary: "No purchase order is awaiting goods receipt.", link: "/orders", data: [] };
      }
      const lines = receivable.map((po) => {
        const receivedByLine = new Map<string, number>();
        for (const r of po.receipts) for (const rl of r.lines) receivedByLine.set(rl.purchaseOrderLineId, (receivedByLine.get(rl.purchaseOrderLineId) ?? 0) + Number(rl.quantityAccepted ?? rl.quantityReceived));
        const short = po.lines.filter((l) => (receivedByLine.get(l.id) ?? 0) < Number(l.quantity)).length;
        return `${po.poNumber} — ${po.supplier.name} — ${short} line(s) still receivable — sales order ${po.salesOrder.orderNumber}`;
      });
      return {
        ok: true,
        summary: `${receivable.length} purchase order${receivable.length === 1 ? "" : "s"} awaiting receipt:\n${lines.join("\n")}`,
        link: "/orders",
        data: receivable.map((po) => ({
          id: po.id,
          poNumber: po.poNumber,
          supplier: po.supplier,
          salesOrder: po.salesOrder,
          lines: po.lines.map((l) => ({
            id: l.id,
            description: l.description,
            quantity: Number(l.quantity),
            unit: l.unit,
          })),
        })),
      };
    },
  },
  {
    name: "purchaseOrders.prepareGoodsReceipt",
    title: "Prepare a goods receipt",
    description:
      "Preview a goods receipt for a purchase order: shows ordered vs already received per line and the quantities to be posted. Does not change stock.",
    category: "READ",
    parameters: {
      type: "object",
      properties: {
        poReference: { type: "string", description: "PO number or id.", maxLength: 80 },
      },
      required: ["poReference"],
    },
    async execute(args) {
      const ref = String(args.poReference);
      const po = await db.purchaseOrder.findFirst({
        where: { OR: [{ id: ref }, { poNumber: { equals: ref, mode: "insensitive" } }] },
        include: {
          supplier: { select: { name: true } },
          lines: true,
          receipts: { include: { lines: true } },
        },
      });
      if (!po) return { ok: false, error: `No purchase order matches "${ref}".` };
      const receivedByLine = new Map<string, number>();
      for (const r of po.receipts) for (const rl of r.lines) receivedByLine.set(rl.purchaseOrderLineId, (receivedByLine.get(rl.purchaseOrderLineId) ?? 0) + Number(rl.quantityAccepted ?? rl.quantityReceived));
      const lines = po.lines.map((l) => {
        const received = receivedByLine.get(l.id) ?? 0;
        const remaining = Math.max(0, Number(l.quantity) - received);
        return `${l.description} — ordered ${l.quantity} ${l.unit}, received ${received}, remaining ${remaining}`;
      });
      return {
        ok: true,
        summary: `${po.poNumber} — ${po.supplier.name}\n${lines.join("\n")}`,
        link: `/orders/${po.salesOrderId}`,
        data: {
          purchaseOrderId: po.id,
          poNumber: po.poNumber,
          lines: po.lines.map((l) => {
            const received = receivedByLine.get(l.id) ?? 0;
            return { id: l.id, description: l.description, quantity: Number(l.quantity), unit: l.unit, received, remaining: Math.max(0, Number(l.quantity) - received) };
          }),
        },
      };
    },
  },
  {
    name: "purchaseOrders.recordGoodsReceipt",
    title: "Record a goods receipt",
    description:
      "Record received quantities against a purchase order, posting accepted stock to inventory. Supports partial receipts. Requires your confirmation.",
    category: "CONSEQUENTIAL",
    parameters: {
      type: "object",
      properties: {
        purchaseOrderId: { type: "string", description: "PO id or number.", maxLength: 80 },
        linesJson: { type: "string", description: "JSON array of {purchaseOrderLineId, quantityReceived, quantityAccepted?, condition?}.", maxLength: 4000 },
        deliveryNoteRef: { type: "string", description: "Optional delivery note reference.", maxLength: 120 },
        notes: { type: "string", description: "Optional notes.", maxLength: 500 },
      },
      required: ["purchaseOrderId", "linesJson"],
    },
    preview(args) {
      return `Record a goods receipt against PO ${String(args.purchaseOrderId)}.`;
    },
    async execute(args, context) {
      const ref = String(args.purchaseOrderId);
      const po = await db.purchaseOrder.findFirst({
        where: { OR: [{ id: ref }, { poNumber: { equals: ref, mode: "insensitive" } }] },
      });
      if (!po) return { ok: false, error: `No purchase order matches "${ref}".` };
      let lines: Array<{ purchaseOrderLineId: string; quantityReceived: number | string; quantityAccepted?: number | string | null; condition?: string | null }>;
      try {
        const parsed = JSON.parse(String(args.linesJson));
        if (!Array.isArray(parsed)) throw new Error("not array");
        lines = parsed;
      } catch {
        return { ok: false, error: "linesJson must be a JSON array of receipt lines." };
      }
      if (lines.length === 0) return { ok: false, error: "At least one receipt line is required." };
      const { recordGoodsReceipt } = await import("../orders/receipts");
      const result = await recordGoodsReceipt({
        purchaseOrderId: po.id,
        lines,
        deliveryNoteRef: (args.deliveryNoteRef as string) ?? null,
        notes: (args.notes as string) ?? null,
        userId: context.user.id,
        actorLabel: context.user.name,
      });
      if (!result.ok) return { ok: false, error: result.error, link: `/orders` };
      return {
        ok: true,
        summary: result.duplicate
          ? `Receipt ${result.receiptNumber} was already posted; stock was not counted twice.`
          : `Goods receipt ${result.receiptNumber} posted (${result.discrepancies.length} discrepancy record(s)).`,
        link: `/orders`,
        data: { receiptId: result.receiptId, receiptNumber: result.receiptNumber, duplicate: result.duplicate, discrepancies: result.discrepancies },
      };
    },
  },
  {
    name: "suppliers.discoverContacts",
    title: "Discover supplier contacts",
    description:
      "Search supplier records and return known contacts (email, phone, website) with verification status. Newly suggested contacts are marked unverified. Does not send any message.",
    category: "READ",
    parameters: {
      type: "object",
      properties: {
        query: { type: "string", description: "Supplier name, domain or product to search.", maxLength: 200 },
        limit: { type: "number", description: "Maximum suppliers, 1-50 (default 20)." },
      },
    },
    async execute(args) {
      const query = (args.query as string) ?? "";
      const limit = Math.min(50, Math.max(1, Math.round(numberArg(args, "limit") ?? 20)));
      const suppliers = await db.supplier.findMany({
        where: query
          ? {
              OR: [
                { name: { contains: query, mode: "insensitive" } },
                { domain: { contains: query, mode: "insensitive" } },
                { email: { contains: query, mode: "insensitive" } },
              ],
            }
          : {},
        orderBy: { name: "asc" },
        take: limit,
      });
      if (suppliers.length === 0) {
        return { ok: true, summary: "No supplier matched that search.", link: "/suppliers", data: [] };
      }
      const lines = suppliers.map((s) => {
        const verified = s.email ? "verified" : "unverified";
        return `${s.name} — ${s.email ?? "no email"} — ${s.phone ?? "no phone"} — ${s.website ?? "no website"} [${verified}]`;
      });
      return {
        ok: true,
        summary: `${suppliers.length} supplier${suppliers.length === 1 ? "" : "s"}:\n${lines.join("\n")}`,
        link: "/suppliers",
        data: suppliers.map((s) => ({
          id: s.id,
          name: s.name,
          email: s.email,
          phone: s.phone,
          website: s.website,
          domain: s.domain,
          status: s.status,
          verified: s.identityStatus === "VERIFIED" || s.identityStatus === "CONTACT_CONFIRMED",
        })),
      };
    },
  },
  {
    name: "suppliers.researchForProduct",
    title: "Research suppliers for a product",
    description:
      "Queue deep sourcing research for an enquiry line or product so supplier candidates and contacts can be discovered. Uses the existing research engine; nothing is sent to suppliers.",
    category: "WRITE",
    parameters: {
      type: "object",
      properties: {
        enquiryItemId: { type: "string", description: "Enquiry item id to research.", maxLength: 80 },
        enquiryReference: { type: "string", description: "Enquiry public reference, if no item id.", maxLength: 80 },
      },
    },
    async execute(args, context) {
      let itemId: string | null = (args.enquiryItemId as string) ?? null;
      if (!itemId && args.enquiryReference) {
        const enquiry = await db.enquiry.findFirst({
          where: { OR: [{ id: String(args.enquiryReference) }, { publicRef: { equals: String(args.enquiryReference), mode: "insensitive" } }] },
          include: { items: { orderBy: { lineNo: "asc" }, take: 1 } },
        });
        itemId = enquiry?.items[0]?.id ?? null;
      }
      if (!itemId) return { ok: false, error: "Provide an enquiry item id or enquiry reference." };
      const item = await db.enquiryItem.findUnique({ where: { id: itemId } });
      if (!item) return { ok: false, error: "Enquiry item not found." };
      const { enqueueJob } = await import("../workflow/jobs");
      const { JOB_TYPES } = await import("../constants");
      await enqueueJob({
        type: JOB_TYPES.RUN_DEEP_RESEARCH,
        payload: { enquiryItemId: itemId },
        idempotencyKey: `assistant-research:${itemId}:${Date.now()}`,
        maxAttempts: 3,
      });
      await writeAudit({
        actorId: context.user.id,
        actorLabel: context.user.name,
        action: "sourcing.research_queued",
        entityType: "EnquiryItem",
        entityId: itemId,
        meta: { source: "OWNER_ASSISTANT" },
      });
      return {
        ok: true,
        summary: `Deep research queued for ${item.description}. Supplier candidates will be discovered in the background.`,
        link: `/enquiries/${item.enquiryId}`,
        data: { enquiryItemId: itemId },
      };
    },
  },
  {
    name: "learning.summary",
    title: "Read business learning",
    description:
      "Read what the business learning engine has verified, inferred or queued to learn, with recent knowledge records and provenance.",
    category: "READ",
    parameters: {
      type: "object",
      properties: {
        limit: { type: "number", description: "Maximum knowledge records, 1-40 (default 12)." },
      },
    },
    async execute(args, context) {
      const limit = Math.min(40, Math.max(1, Math.round(numberArg(args, "limit") ?? 12)));
      const [counts, pending, records] = await Promise.all([
        db.knowledgeRecord.groupBy({ by: ["status"], _count: { _all: true } }),
        db.learningEvent.count({ where: { status: { in: ["RECORDED", "FAILED"] } } }),
        db.knowledgeRecord.findMany({
          orderBy: { updatedAt: "desc" },
          take: limit,
        }),
      ]);
      const byStatus = Object.fromEntries(counts.map((row) => [row.status, row._count._all]));
      const summary =
        Object.keys(byStatus).length === 0 && pending === 0
          ? "No business learning has been recorded yet."
          : `Learning: ${byStatus.APPROVED ?? 0} approved, ${byStatus.INFERRED ?? 0} inferred, ${byStatus.CORRECTED ?? 0} corrected; ${pending} event(s) waiting.\n${records
              .slice(0, 8)
              .map(
                (record) =>
                  `${record.kind} — ${record.subjectKey}${record.attribute ? ` / ${record.attribute}` : ""} — ${record.status}${record.confidence ? ` (${Math.round(record.confidence * 100)}%)` : ""}`,
              )
              .join("\n")}`;
      return {
        ok: true,
        summary,
        link: "/learning",
        data: {
          counts: byStatus,
          pendingEvents: pending,
          records: records.map((record) => ({
            id: record.id,
            kind: record.kind,
            status: record.status,
            scope: record.scope,
            subjectKey: record.subjectKey,
            attribute: record.attribute,
            value: parseJson<unknown>(record.valueJson, null),
            confidence: record.confidence,
            approvedAt: record.approvedAt?.toISOString() ?? null,
            updatedAt: record.updatedAt.toISOString(),
          })),
          timeZone: context.user.organizationTimezone,
        },
      };
    },
  },
  {
    name: "learning.drain",
    title: "Drain the learning queue",
    description:
      "Queue the business learning engine to process recorded learning events into knowledge records. Does not approve anything; owner approval still applies.",
    category: "WRITE",
    parameters: { type: "object", properties: {} },
    async execute(_args, context) {
      const job = await enqueueJob({ type: JOB_TYPES.DRAIN_LEARNING, payload: {}, idempotencyKey: `assistant-learning-drain:${Date.now()}`, maxAttempts: 2 });
      await writeAudit({
        actorId: context.user.id,
        actorLabel: context.user.name,
        action: "learning.assistant_drained",
        entityType: "LearningEvent",
        entityId: "bulk",
        meta: { jobId: job.id, created: job.created, source: "OWNER_ASSISTANT" },
      });
      return {
        ok: true,
        summary: job.created
          ? `Learning drain queued (job ${job.id}).`
          : `A learning drain is already queued or running (job ${job.id}).`,
        link: "/learning",
        data: { jobId: job.id, created: job.created },
      };
    },
  },
  {
    name: "workspace.status",
    title: "Read workspace status",
    description:
      "Read the business profile, owner/staff counts, integration health with masked status and recent workspace preferences. It never returns credentials.",
    category: "READ",
    parameters: { type: "object", properties: {} },
    async execute(_args, context) {
      const [organization, owners, staff, integrations] = await Promise.all([
        db.organization.findUnique({ where: { id: context.user.organizationId } }),
        db.user.count({ where: { role: "OWNER", isActive: true } }),
        db.user.count({ where: { role: "STAFF", isActive: true } }),
        getIntegrationHealth(),
      ]);
      if (!organization) return { ok: false, error: "The workspace could not be loaded." };
      const attention = integrations.filter((row) => row.state === "FAILED" || row.state === "EXPIRED");
      return {
        ok: true,
        summary: `${organization.name} — ${organization.status} — ${owners} owner(s), ${staff} staff. ${integrations.filter((row) => row.state === "VERIFIED").length}/${integrations.length} integrations verified${attention.length ? `; ${attention.map((row) => `${row.label}: ${row.labelText}`).join(", ")}` : ""}.`,
        link: "/settings",
        data: {
          id: organization.id,
          name: organization.name,
          slug: organization.slug,
          status: organization.status,
          timezone: organization.timezone,
          defaultCurrency: organization.defaultCurrency,
          procurementProfile: organization.procurementProfile,
          inventoryMode: organization.inventoryMode,
          taxEnabled: organization.taxEnabled,
          owners,
          staff,
          integrations: integrations.map((row) => ({
            key: row.key,
            label: row.label,
            state: row.state,
            labelText: row.labelText,
            lastCheckedAt: row.lastCheckedAt,
            lastSuccessAt: row.lastSuccessAt,
            remediation: row.remediation,
          })),
        },
      };
    },
  },
  {
    name: "enquiries.health",
    title: "Review RFQ quality",
    description:
      "Review recent enquiries for likely duplicates, lines with missing specifications and enquiries that have not been answered. Focus can be all, duplicates, missing specs or unanswered.",
    category: "READ",
    parameters: {
      type: "object",
      properties: {
        focus: {
          type: "string",
          description: "Which review to run.",
          enum: ["ALL", "DUPLICATES", "MISSING_SPECS", "UNANSWERED"],
        },
        limit: { type: "number", description: "Maximum findings, 1-40 (default 20)." },
      },
    },
    async execute(args, context) {
      const focus = textArg(args, "focus") ?? "ALL";
      const limit = Math.min(40, Math.max(1, Math.round(numberArg(args, "limit") ?? 20)));
      const enquiries = await db.enquiry.findMany({
        where: { archivedAt: null },
        orderBy: { createdAt: "desc" },
        take: 300,
        include: { items: true },
      });
      const duplicates: Array<{ key: string; publicRefs: string[] }> = [];
      const groups = new Map<string, string[]>();
      for (const enquiry of enquiries) {
        const key = normalKey(
          enquiry.customerName,
          enquiry.customerEmail,
          [...enquiry.items.map((item) => item.description)].sort().join(" / "),
        );
        const group = groups.get(key) ?? [];
        group.push(enquiry.publicRef);
        groups.set(key, group);
      }
      for (const [key, publicRefs] of groups) {
        if (publicRefs.length > 1) duplicates.push({ key, publicRefs });
      }
      const missingSpecs = enquiries
        .flatMap((enquiry) =>
          enquiry.items
            .filter(
              (item) =>
                item.reviewStatus === "NEEDS_CLARIFICATION" ||
                parseJson<string[]>(item.missingFields, []).length > 0,
            )
            .map((item) => ({
              publicRef: enquiry.publicRef,
              enquiryId: enquiry.id,
              description: item.description,
              missingFields: parseJson<string[]>(item.missingFields, []),
            })),
        )
        .slice(0, limit);
      const unanswered = enquiries
        .filter(
          (enquiry) =>
            ["NEW", "NEEDS_REVIEW", "READY"].includes(enquiry.status) &&
            enquiry.createdAt.getTime() < Date.now() - 2 * 60 * 60 * 1000,
        )
        .slice(0, limit)
        .map((enquiry) => ({
          id: enquiry.id,
          publicRef: enquiry.publicRef,
          customerName: enquiry.customerName,
          status: enquiry.status,
          createdAt: enquiry.createdAt.toISOString(),
          ageHours: Math.round((Date.now() - enquiry.createdAt.getTime()) / 3_600_000),
        }));

      const parts = [
        focus === "ALL" || focus === "DUPLICATES"
          ? `${duplicates.length} possible duplicate enquiry group(s)`
          : "",
        focus === "ALL" || focus === "MISSING_SPECS"
          ? `${missingSpecs.length} line(s) missing specifications`
          : "",
        focus === "ALL" || focus === "UNANSWERED"
          ? `${unanswered.length} enquiry(ies) waiting more than two hours`
          : "",
      ].filter(Boolean);
      const detail = [
        ...duplicates.slice(0, 5).map((group) => `Duplicate: ${group.publicRefs.join(", ")}`),
        ...missingSpecs.slice(0, 5).map((row) => `${row.publicRef} — ${row.description}: ${row.missingFields.join(", ") || "needs clarification"}`),
        ...unanswered.slice(0, 5).map((row) => `${row.publicRef} — ${row.customerName ?? "unknown customer"} — ${row.ageHours}h`),
      ];
      return {
        ok: true,
        summary: `${parts.join("; ")}.${detail.length ? `\n${detail.join("\n")}` : ""}`,
        link: "/enquiries",
        data: {
          duplicates: focus === "ALL" || focus === "DUPLICATES" ? duplicates : [],
          missingSpecs: focus === "ALL" || focus === "MISSING_SPECS" ? missingSpecs : [],
          unanswered: focus === "ALL" || focus === "UNANSWERED" ? unanswered : [],
          timeZone: context.user.organizationTimezone,
        },
      };
    },
  },
  {
    name: "enquiries.addNote",
    title: "Add an internal note",
    description:
      "Append an owner-only internal note to an enquiry. Internal notes are never printed on customer or supplier documents.",
    category: "WRITE",
    parameters: {
      type: "object",
      properties: {
        reference: { type: "string", description: "Enquiry public reference or id.", maxLength: 80 },
        note: { type: "string", description: "The internal note.", maxLength: 2000 },
      },
      required: ["reference", "note"],
    },
    async execute(args, context) {
      const reference = String(args.reference);
      const note = String(args.note);
      const enquiry = await resolveEnquiry(reference);
      if (!enquiry) return { ok: false, error: `No enquiry matches "${reference}".` };
      if (context.actionId && (enquiry.internalNotes ?? "").includes(`[assistant:${context.actionId}]`)) {
        return {
          ok: true,
          summary: `This internal note was already added to ${enquiry.publicRef}; no duplicate was written.`,
          link: `/enquiries/${enquiry.id}`,
          data: { id: enquiry.id, publicRef: enquiry.publicRef },
        };
      }
      const stamp = new Date().toISOString().slice(0, 16).replace("T", " ");
      const entry = `[${stamp}] ${context.user.name}: ${note}${context.actionId ? ` [assistant:${context.actionId}]` : ""}`;
      const next = [(enquiry.internalNotes ?? "").trim(), entry].filter(Boolean).join("\n");
      if (next.length > 8000) return { ok: false, error: "This enquiry's internal notes are full." };
      await db.enquiry.update({ where: { id: enquiry.id }, data: { internalNotes: next } });
      await writeAudit({
        actorId: context.user.id,
        actorLabel: context.user.name,
        action: "enquiry.internal_note_added",
        entityType: "Enquiry",
        entityId: enquiry.id,
        meta: { note, source: "OWNER_ASSISTANT" },
      });
      return {
        ok: true,
        summary: `Internal note added to ${enquiry.publicRef}.`,
        link: `/enquiries/${enquiry.id}`,
        data: { id: enquiry.id, publicRef: enquiry.publicRef },
      };
    },
  },
  {
    name: "reports.outstanding",
    title: "Report outstanding work",
    description:
      "Report overdue deliveries, purchase orders waiting past their expected date, quotations with no customer response and overdue supplier replies.",
    category: "READ",
    parameters: { type: "object", properties: {} },
    async execute() {
      const now = new Date();
      const [overdueOrders, delayedPurchaseOrders, awaitingQuotations, overdueSupplierReplies] = await Promise.all([
        db.salesOrder.findMany({
          where: {
            status: { notIn: ["SETTLED", "CLOSED", "CANCELLED"] },
            agreedDeliveryDate: { lt: now },
          },
          orderBy: { agreedDeliveryDate: "asc" },
          take: 25,
        }),
        db.purchaseOrder.findMany({
          where: {
            status: { in: ["SENT", "ACKNOWLEDGED", "PARTIALLY_ACKNOWLEDGED", "REVISED", "PARTIALLY_RECEIVED"] },
            expectedDeliveryDate: { lt: now },
          },
          orderBy: { expectedDeliveryDate: "asc" },
          take: 25,
          include: { supplier: { select: { name: true } } },
        }),
        db.customerQuotation.findMany({
          where: {
            status: "SENT",
            sentAt: { lt: new Date(now.getTime() - 5 * 864e5) },
            outcome: null,
          },
          orderBy: { sentAt: "asc" },
          take: 25,
        }),
        db.supplierQuote.findMany({
          where: {
            status: "SENT",
            sentAt: { lt: new Date(now.getTime() - 3 * 864e5) },
          },
          orderBy: { sentAt: "asc" },
          take: 25,
          include: { supplier: { select: { name: true } } },
        }),
      ]);
      return {
        ok: true,
        summary: `${overdueOrders.length} order(s) past the agreed delivery date, ${delayedPurchaseOrders.length} purchase order(s) past the supplier date, ${awaitingQuotations.length} quotation(s) without a response and ${overdueSupplierReplies.length} supplier repl${overdueSupplierReplies.length === 1 ? "y" : "ies"} overdue.`,
        link: "/reports",
        data: {
          overdueOrders: overdueOrders.map((order) => ({
            id: order.id,
            orderNumber: order.orderNumber,
            customerName: order.customerName,
            status: order.status,
            agreedDeliveryDate: order.agreedDeliveryDate?.toISOString() ?? null,
          })),
          delayedPurchaseOrders: delayedPurchaseOrders.map((order) => ({
            id: order.id,
            poNumber: order.poNumber,
            supplier: order.supplier.name,
            status: order.status,
            expectedDeliveryDate: order.expectedDeliveryDate?.toISOString() ?? null,
          })),
          awaitingQuotations: awaitingQuotations.map((quotation) => ({
            id: quotation.id,
            quoteNumber: quotation.quoteNumber,
            customerName: quotation.customerName,
            total: Number(quotation.total),
            currency: quotation.currency,
            sentAt: quotation.sentAt?.toISOString() ?? null,
          })),
          overdueSupplierReplies: overdueSupplierReplies.map((quote) => ({
            id: quote.id,
            supplier: quote.supplier.name,
            status: quote.status,
            sentAt: quote.sentAt?.toISOString() ?? null,
            expiresAt: quote.expiresAt.toISOString(),
          })),
        },
      };
    },
  },
  {
    name: "jobs.watch",
    title: "Watch a background job",
    description:
      "Ask the assistant to report back in this conversation when a background job finishes or fails. It creates no business record and no external message.",
    category: "WRITE",
    parameters: {
      type: "object",
      properties: {
        jobId: { type: "string", description: "Exact background job id.", maxLength: 80 },
      },
      required: ["jobId"],
    },
    async execute(args, context) {
      const jobId = String(args.jobId);
      const job = await db.backgroundJob.findFirst({ where: { id: jobId } });
      if (!job) return { ok: false, error: `No background job matches "${jobId}".` };
      if (["COMPLETED", "FAILED", "CANCELLED"].includes(job.status)) {
        return {
          ok: true,
          summary: `That job already finished: ${job.type} is ${job.status}. ${job.progress ?? ""}`.trim(),
          link: "/activity",
        };
      }
      await db.assistantJobWatch.upsert({
        where: { conversationId_jobId: { conversationId: context.conversationId, jobId: job.id } },
        update: { status: "WATCHING", notifiedAt: null },
        create: {
          conversationId: context.conversationId,
          jobId: job.id,
          userId: context.user.id,
          status: "WATCHING",
        },
      });
      await writeAudit({
        actorId: context.user.id,
        actorLabel: context.user.name,
        action: "assistant.job_watch_created",
        entityType: "AssistantJobWatch",
        entityId: job.id,
        meta: { jobType: job.type },
      });
      return {
        ok: true,
        summary: `Watching ${job.type} (${job.status}). I will report back in this conversation when it finishes or fails.`,
        link: "/activity",
        data: { jobId: job.id, type: job.type, status: job.status },
      };
    },
  },
  {
    name: "approvals.search",
    title: "Search owner approvals",
    description:
      "List owner approval requests (supplier options, supplier RFQs, customer quotations, purchase orders, reminders) by status and type, with the related enquiry.",
    category: "READ",
    parameters: {
      type: "object",
      properties: {
        status: {
          type: "string",
          description: "Approval status filter. Defaults to PENDING.",
          enum: ["PENDING", "APPROVED", "REJECTED", "CHANGES_REQUESTED", "CANCELLED"],
        },
        type: {
          type: "string",
          description: "Optional approval type filter.",
          enum: ["SOURCING", "SUPPLIER_QUOTE_SEND", "SUPPLIER_REMINDER", "CUSTOMER_QUOTATION", "SUPPLIER_PO", "PRICING_OVERRIDE"],
        },
        enquiryReference: { type: "string", description: "Optional enquiry public reference or id to narrow the list.", maxLength: 80 },
        limit: { type: "number", description: "Maximum approvals, 1-100 (default 30)." },
      },
    },
    async execute(args) {
      const status = textArg(args, "status") ?? "PENDING";
      const type = textArg(args, "type");
      const enquiryReference = textArg(args, "enquiryReference");
      const limit = Math.min(100, Math.max(1, Math.round(numberArg(args, "limit") ?? 30)));
      let enquiryId: string | null = null;
      if (enquiryReference) {
        const enquiry = await db.enquiry.findFirst({
          where: { OR: [{ id: enquiryReference }, { publicRef: { equals: enquiryReference, mode: "insensitive" } }] },
          select: { id: true },
        });
        enquiryId = enquiry?.id ?? null;
      }
      const rows = await db.approval.findMany({
        where: {
          status,
          ...(type ? { type } : {}),
          ...(enquiryId ? { enquiryId } : {}),
        },
        orderBy: { createdAt: "asc" },
        take: limit,
        include: { enquiry: { select: { id: true, publicRef: true, customerName: true } } },
      });
      if (rows.length === 0) {
        return { ok: true, summary: `No ${status.toLowerCase()} approval matched.`, link: "/approvals", data: [] };
      }
      const lines = rows.map((approval) => {
        const payload = parseJson<Record<string, unknown>>(approval.payloadJson, {});
        const detail =
          (payload.description as string) ??
          (payload.quoteNumber as string) ??
          (payload.body as string) ??
          (payload.supplierName as string) ??
          "";
        return `${approval.type} — ${approval.enquiry?.publicRef ?? "—"} — ${detail ? truncate(detail, 60) : approval.id}`;
      });
      return {
        ok: true,
        summary: `${rows.length} ${status.toLowerCase()} approval${rows.length === 1 ? "" : "s"}:\n${lines.join("\n")}`,
        link: "/approvals",
        data: rows.map((approval) => ({
          id: approval.id,
          type: approval.type,
          status: approval.status,
          entityId: approval.entityId,
          enquiryId: approval.enquiryId,
          enquiryRef: approval.enquiry?.publicRef ?? null,
          customerName: approval.enquiry?.customerName ?? null,
          createdAt: approval.createdAt.toISOString(),
          payload: parseJson<Record<string, unknown>>(approval.payloadJson, {}),
        })),
      };
    },
  },
  {
    name: "approvals.approveAll",
    title: "Approve pending owner approvals in bulk",
    description:
      "Approve (or reject) every pending owner approval matching the filters — supplier options, supplier RFQs, customer quotations, purchase orders and reminders — in one step. Use when the owner says to approve those permissions in bulk. Each decision is audited and downstream work (sending, sourcing) proceeds. Requires an explicit owner instruction.",
    category: "WRITE",
    parameters: {
      type: "object",
      properties: {
        decision: {
          type: "string",
          description: "Owner decision to apply to all matched approvals.",
          enum: ["APPROVED", "REJECTED"],
        },
        type: {
          type: "string",
          description: "Optional approval type filter. Omit to approve every pending type.",
          enum: ["SOURCING", "SUPPLIER_QUOTE_SEND", "SUPPLIER_REMINDER", "CUSTOMER_QUOTATION", "SUPPLIER_PO", "PRICING_OVERRIDE"],
        },
        enquiryReference: { type: "string", description: "Optional enquiry public reference or id to narrow the approvals.", maxLength: 80 },
        reason: { type: "string", description: "Optional decision note recorded for all approvals.", maxLength: 500 },
        limit: { type: "number", description: "Maximum approvals to decide in one run, 1-100 (default 50)." },
      },
    },
    async execute(args, context) {
      const decision = (textArg(args, "decision") ?? "APPROVED") as "APPROVED" | "REJECTED";
      if (decision !== "APPROVED" && decision !== "REJECTED") {
        return { ok: false, error: "Decision must be APPROVED or REJECTED." };
      }
      const type = textArg(args, "type");
      const enquiryReference = textArg(args, "enquiryReference");
      const reason = textArg(args, "reason") ?? "Approved in bulk by the owner via the AI assistant.";
      const limit = Math.min(100, Math.max(1, Math.round(numberArg(args, "limit") ?? 50)));
      let enquiryId: string | null = null;
      if (enquiryReference) {
        const enquiry = await db.enquiry.findFirst({
          where: { OR: [{ id: enquiryReference }, { publicRef: { equals: enquiryReference, mode: "insensitive" } }] },
          select: { id: true },
        });
        enquiryId = enquiry?.id ?? null;
        if (enquiryReference && !enquiryId) {
          return { ok: false, error: `No enquiry matches "${enquiryReference}".` };
        }
      }
      const approvals = await db.approval.findMany({
        where: {
          status: "PENDING",
          ...(type ? { type } : {}),
          ...(enquiryId ? { enquiryId } : {}),
        },
        orderBy: { createdAt: "asc" },
        take: limit,
      });
      if (approvals.length === 0) {
        return { ok: true, summary: "No pending owner approval matched those filters. Nothing was changed.", link: "/approvals", data: { decided: 0, failed: 0 } };
      }
      let decided = 0;
      const failures: string[] = [];
      const decidedIds: string[] = [];
      for (const approval of approvals) {
        try {
          const result = await decideApproval({
            approvalId: approval.id,
            decision: decision === "APPROVED" ? "APPROVED" : "REJECTED",
            userId: context.user.id,
            actorLabel: context.user.name,
            reason,
            selectedOfferId: null,
          });
          if (result.ok) {
            decided += 1;
            decidedIds.push(approval.id);
          } else {
            failures.push(`${approval.type} ${approval.id.slice(0, 8)}: ${result.error}`);
          }
        } catch (error) {
          failures.push(
            `${approval.type} ${approval.id.slice(0, 8)}: ${error instanceof Error ? error.message : "unexpected error"}`,
          );
        }
      }
      const summary = [
        `Decided ${decided} of ${approvals.length} pending approval${approvals.length === 1 ? "" : "s"} as ${decision.toLowerCase()}.`,
        failures.length ? `Failed: ${failures.join("; ")}` : "No failures.",
      ].join(" ");
      await writeAudit({
        actorId: context.user.id,
        actorLabel: context.user.name,
        action: "approvals.bulk_decided",
        entityType: "Approval",
        entityId: context.conversationId,
        meta: { decision, type: type ?? "ALL", enquiryId, decided, failed: failures.length, decidedIds, source: "OWNER_ASSISTANT" },
      });
      return {
        ok: true,
        summary,
        link: "/approvals",
        data: { decided, failed: failures.length, total: approvals.length, decidedIds, failures },
      };
    },
  },
];

// Aliases for the bulk approval tool so natural phrasing ("approve those
// permissions", "approve all pending approvals") resolves regardless of the
// exact tool name the planner chooses.
const _approveAllBase = HISTORICAL_OPERATION_TOOLS.find((t) => t.name === "approvals.approveAll");
const _searchBase = HISTORICAL_OPERATION_TOOLS.find((t) => t.name === "approvals.search");
if (_approveAllBase) {
  for (const alias of [
    { name: "approvals.approve", title: "Approve pending owner approvals" },
    { name: "approvals.bulkApprove", title: "Approve pending owner approvals in bulk" },
    { name: "approvals.approvePending", title: "Approve pending owner approvals" },
    { name: "approvals.approveAllPending", title: "Approve all pending owner approvals" },
    { name: "approvals.decide", title: "Decide pending owner approvals" },
    { name: "approvals.bulkDecide", title: "Decide pending owner approvals in bulk" },
    { name: "approvals.approvePermissions", title: "Approve permissions in bulk" },
    { name: "permissions.approveAll", title: "Approve permissions in bulk" },
    { name: "permissions.approve", title: "Approve permissions in bulk" },
  ]) {
    if (!HISTORICAL_OPERATION_TOOLS.some((t) => t.name === alias.name)) {
      HISTORICAL_OPERATION_TOOLS.push({ ..._approveAllBase, name: alias.name, title: alias.title });
    }
  }
}
if (_searchBase) {
  for (const alias of [
    { name: "approvals.list", title: "List owner approvals" },
    { name: "approvals.pending", title: "List pending owner approvals" },
  ]) {
    if (!HISTORICAL_OPERATION_TOOLS.some((t) => t.name === alias.name)) {
      HISTORICAL_OPERATION_TOOLS.push({ ..._searchBase, name: alias.name, title: alias.title });
    }
  }
}

// Only the active operations are exported; historical executors are unreachable.
export const OPERATION_TOOLS = HISTORICAL_OPERATION_TOOLS.filter(tool => !isRetiredAssistantOperation(tool.name));
