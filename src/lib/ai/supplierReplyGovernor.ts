import type { ExtractedTable } from "../intake/documents-core";

type HistoricalTermEvidence<T>={value:T;sourceId:string;quote:string};
type Review={unitPrice:HistoricalTermEvidence<number>|null;currency:HistoricalTermEvidence<string>|null;leadTimeDays:HistoricalTermEvidence<number>|null};

type CriticalTerms = { unitPrice: number | null; currency: string | null; leadTimeDays: number | null };
type Input = {
  body: string;
  bodyTables?: ExtractedTable[];
  documents: { filename: string; text: string }[];
  terms: CriticalTerms;
  requestedItem: string;
  enquiryId?: string | null;
};

export type SupplierGovernorVerdict =
  | { status: "OFF" }
  | { status: "VERIFIED"; evidence: Pick<Review, "unitPrice" | "currency" | "leadTimeDays"> }
  | { status: "HOLD"; reason: string };

export async function verifySupplierReply(input: Input): Promise<SupplierGovernorVerdict> {
  void input;
  return {status:"HOLD",reason:"The historical supplier-review executor is retired; independent review requires the current native case Governor."};
}
