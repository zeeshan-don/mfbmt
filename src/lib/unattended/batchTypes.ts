/** Small shared type guard used by the company-batch reply path. */
export function isCompanyBatchType(value: unknown): boolean {
  return value === "COMPANY_ROUNDS";
}
