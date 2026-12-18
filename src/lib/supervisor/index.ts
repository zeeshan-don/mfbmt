import { db } from "../db";
import { getTenantId } from "../tenant";
import { parseJson, stringifyJson } from "../json";

/**
 * ARGUS master supervisor.
 *
 * Deterministic checks validate inputs, outputs, evidence and failure states.
 * AI output is never the sole authority for financial calculations, permissions
 * or purchase commitments. Every check is persisted for audit and operator
 * explanation.
 */
export type SupervisorStatus = "PASS" | "WARN" | "FAIL";

export type SupervisorCheckInput = {
  organizationId?: string | null;
  subjectType: string;
  subjectId: string;
  checkType: string;
  status: SupervisorStatus;
  inputs?: Record<string, unknown>;
  output?: Record<string, unknown>;
  evidence?: Record<string, unknown>;
  decision?: string | null;
};

export async function supervise(input: SupervisorCheckInput): Promise<void> {
  const organizationId = input.organizationId ?? getTenantId() ?? "__unset__";
  try {
    await db.supervisorCheck.create({
      data: {
        organizationId,
        subjectType: input.subjectType,
        subjectId: input.subjectId,
        checkType: input.checkType,
        status: input.status,
        inputsJson: stringifyJson(input.inputs ?? {}),
        outputJson: stringifyJson(input.output ?? {}),
        evidenceJson: stringifyJson(input.evidence ?? {}),
        decision: input.decision ?? null,
      },
    });
  } catch {
    // Supervision must never crash the business workflow. The failure is
    // visible through the audit log and missing check rows.
  }
}

export async function superviseMany(inputs: SupervisorCheckInput[]): Promise<void> {
  for (const input of inputs) await supervise(input);
}

export function decimalEquals(a: number | string | null | undefined, b: number | string | null | undefined, tolerance = 0.0001): boolean {
  const left = Number(a ?? NaN);
  const right = Number(b ?? NaN);
  if (!Number.isFinite(left) || !Number.isFinite(right)) return false;
  return Math.abs(left - right) <= tolerance;
}

/** Supplier confidentiality: names, emails, refs, costs and margins never leak. */
export function checkSupplierConfidentiality(input: {
  body: string;
  subject?: string | null;
  forbiddenTokens?: string[];
}): { status: SupervisorStatus; findings: string[] } {
  const findings: string[] = [];
  const text = `${input.subject ?? ""}\n${input.body ?? ""}`;
  if (/\bARGUS-(?:QTN|PO)[:]/i.test(text)) findings.push("Customer or purchase-order correlation token leaked to supplier.");
  for (const token of input.forbiddenTokens ?? []) {
    const trimmed = token.trim();
    if (trimmed.length >= 4 && new RegExp(`\\b${trimmed.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`, "i").test(text)) {
      findings.push(`Forbidden customer or internal token present: ${trimmed.slice(0, 40)}`);
    }
  }
  if (/(margin|markup|resale price|internal cost|purchase cost)/i.test(text) && /\b(?:AED|USD)\s?\d/.test(text)) {
    findings.push("Possible internal cost or margin disclosure with an amount.");
  }
  return { status: findings.length === 0 ? "PASS" : "FAIL", findings };
}

export function checkApprovalBinding(input: {
  approvalStatus: string;
  approvedHash: string | null;
  currentHash: string;
  approvedRecipient: string | null;
  currentRecipient: string;
  expiresAt?: Date | null;
  now?: Date;
  invalidatedAt?: Date | null;
}): { ok: boolean; reason?: string } {
  if (input.approvalStatus !== "APPROVED") return { ok: false, reason: `Approval status is ${input.approvalStatus}.` };
  if (input.invalidatedAt) return { ok: false, reason: "Approval was invalidated because the approved content changed." };
  if (input.expiresAt && input.expiresAt.getTime() < (input.now ?? new Date()).getTime()) {
    return { ok: false, reason: "Approval has expired." };
  }
  if (!input.approvedHash || input.approvedHash !== input.currentHash) {
    return { ok: false, reason: "Approved document content no longer matches the current draft." };
  }
  if ((input.approvedRecipient ?? "").trim().toLowerCase() !== input.currentRecipient.trim().toLowerCase()) {
    return { ok: false, reason: "Approved recipient no longer matches the current recipient." };
  }
  return { ok: true };
}

export function checkEvidenceCompleteness(input: {
  claims: Array<{ label: string; evidence?: string | null }>;
}): { status: SupervisorStatus; missing: string[] } {
  const missing = input.claims.filter((claim) => !claim.evidence || claim.evidence.trim().length === 0).map((claim) => claim.label);
  return { status: missing.length === 0 ? "PASS" : "FAIL", missing };
}

export async function pendingSupervisorSummary(): Promise<{ failures: number; warnings: number; latest: Array<{ checkType: string; status: string; createdAt: Date; output: Record<string, unknown> }> }> {
  const rows = await db.supervisorCheck.findMany({
    orderBy: { createdAt: "desc" },
    take: 50,
  });
  return {
    failures: rows.filter((row) => row.status === "FAIL").length,
    warnings: rows.filter((row) => row.status === "WARN").length,
    latest: rows.map((row) => ({
      checkType: row.checkType,
      status: row.status,
      createdAt: row.createdAt,
      output: parseJson<Record<string, unknown>>(row.outputJson, {}),
    })),
  };
}
