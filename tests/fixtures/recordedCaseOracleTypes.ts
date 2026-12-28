import type { Ref } from "../../src/lib/procurement/casePlanner";

/** Narrow projections of the recorded Responses request and tool packets
 * exercised by the isolated test oracles. They describe only fixture fields
 * read by the existing assertions; they are not production wire validators. */
export type RecordedProviderRequest = {
 model:string;
 max_output_tokens:number;
 tools:{name:string;parameters:{properties:Record<string,unknown>}}[];
 input:{role?:string;type?:string;content:string;output?:unknown}[];
};
export type RecordedCaseEvent=Ref & {actions:string[]};
export type RecordedHistoryEntry={
 event:string;action:string;ok:boolean;code:string;refs:string[];targetLines:string[];
};
type StockRow={lineId:string;lineNo:number;toSource:number;status:string};
export type RecordedCaseFrame={
 events:RecordedCaseEvent[];
 waitDependencies?:{dependencyId:string;wakeOn:string}[];
 facts:{
  recent?:RecordedHistoryEntry[];
  stockRows:StockRow[];
  sourceBindingIncomplete?:boolean;
  pendingSourceLines?:number[];
  modelOutputRecoveryPending?:boolean;
  staleStockLineIds?:string[];
  buyerClarification:{snapshot:string;sourceVersion:string;lines:{lineNo:number}[]};
  supplierCommercialCostScopes?:unknown;
 };
};
type ShortlistEvidence={evidenceId?:string;evidenceOrdinal:number;reasonCodes:string[];untrustedCapabilityExcerpt:string};
type ShortlistCandidate={candidateId?:string;candidateOrdinal:number;evidence:ShortlistEvidence[]};
type OutputLine={id:string;lineNo:number;lineOrdinal:number;candidates:ShortlistCandidate[]};
export type RecordedSupplierReply={
 lines:OutputLine[];
 verifiedRows:{lineNo:number;description:string;quantity:number;unit:string;price:string;currency:string;sourceLine:number}[];
};
export type RecordedToolOutput={
 code:string;
 recordIds:string[];
 data:RecordedSupplierReply & {
  sourceVersion:string;quote:{number:string;version:number};
  inputHash:string;evidenceVersion:string;uncovered:{lineNo:number}[];
 };
};
export type RecordedGovernorFrame={
 corrections?:{id:string;observationIds:string[]}[];
 snapshotVersion:string;
 evidenceIndex:{entity:string}[];
};
export type RecordedChoice={name:string;args:Record<string,unknown>};
export type RecordedOrdinaryBuyerBinding={lineId:string;digest:string;sourceVersion:string;issueStockProof?:unknown};
