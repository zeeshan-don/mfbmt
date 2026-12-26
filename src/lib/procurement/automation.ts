import { db } from "@/lib/db";
import { requireTenantId } from "@/lib/tenant";

import { parseJson } from "@/lib/json";

export type ProcurementAutomationPolicy = {
  autoCounteroffer: boolean;
  counterofferDiscountPct: number;
  autoIndependentOutreach: boolean;
  maxIndependentSuppliers: number;
  autoVerbalConfirmation: boolean;
};

const POLICY_KEY = "procurement.automation";
const DEFAULT_POLICY: ProcurementAutomationPolicy = {
  autoCounteroffer: false,
  counterofferDiscountPct: 5,
  autoIndependentOutreach: false,
  maxIndependentSuppliers: 2,
  autoVerbalConfirmation: false,
};

function boundedNumber(value: unknown, fallback: number, min: number, max: number) {
  const number = typeof value === "number" ? value : Number(value);
  return Number.isFinite(number) ? Math.max(min, Math.min(max, number)) : fallback;
}

export async function getProcurementAutomationPolicy(
  organizationId?: string,
): Promise<ProcurementAutomationPolicy> {
  const orgId = organizationId ?? (await requireTenantId());
  const setting = await db.appSetting.findUnique({
    where: { organizationId_key: { organizationId: orgId, key: POLICY_KEY } },
  });
  const stored = parseJson<Partial<ProcurementAutomationPolicy>>(setting?.value ?? "{}", {});
  return {
    autoCounteroffer: stored.autoCounteroffer === true,
    counterofferDiscountPct: boundedNumber(stored.counterofferDiscountPct, DEFAULT_POLICY.counterofferDiscountPct, 0, 30),
    autoIndependentOutreach: stored.autoIndependentOutreach === true,
    maxIndependentSuppliers: Math.round(
      boundedNumber(stored.maxIndependentSuppliers, DEFAULT_POLICY.maxIndependentSuppliers, 1, 5),
    ),
    autoVerbalConfirmation: stored.autoVerbalConfirmation === true,
  };
}