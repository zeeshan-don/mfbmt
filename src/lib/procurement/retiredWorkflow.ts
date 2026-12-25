// Historical records remain readable. No runtime flag, test override or alternative executor.
export const RETIRED_PROCUREMENT_REASON = "The previous procurement workflow is retired. Original records and approvals are preserved; no action was executed.";
export const parkedHistoricalWork = () => ({ok: true as const, parked: true as const, message: RETIRED_PROCUREMENT_REASON});
