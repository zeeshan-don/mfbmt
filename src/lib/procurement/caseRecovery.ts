import type {Reply} from "./casePlanner";
// Packet-free recovery data. Function arguments may contain tenant commercial facts and belong
// only in the private per-case record; no body, conversation, raw auth, or chain of thought is journalled.
export type Pending={job:string;attempt:number;stage:"RESERVED"|"MODEL_PENDING"|"SETTLED"|"EXECUTING"|"FINISHED";proof:string;
 decision?:{id:string;returnedModel?:string|null;calls:Reply["calls"];issue:string|null};receipt?:{file?:import("./caseActions").FileObservation;targetLines?:string[];event:string;version:string;action:string;code:string;ok:boolean;refs:string[]}};
export function recovery(p:Pending|undefined,alive:boolean):"BUSY"|"CLEAR"|"REUSE_DECISION"|"COMMIT_RECEIPT"|"HOLD_MODEL"|"HOLD_EFFECT"{
 if(alive)return "BUSY";
 if(!p)return "HOLD_EFFECT";
 if(p.stage==="RESERVED")return "CLEAR";
 if(p.stage==="MODEL_PENDING")return "HOLD_MODEL";
 if(p.stage==="SETTLED"&&p.decision)return "REUSE_DECISION";
 if(p.stage==="FINISHED"&&p.receipt)return "COMMIT_RECEIPT";
 return "HOLD_EFFECT";
}