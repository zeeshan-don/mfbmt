import type {responsesTurn,AgentWireConfig} from "./responsesWire";
// A genuine, already authorized planner decision. The executor neither invokes a model nor chooses the next tool.
export type CaseStep={
 config:AgentWireConfig; args?:Record<string,unknown>; expectedVersion:string; readProven:boolean; tool:string;
 consume:(offered:Record<string,unknown>[])=>Awaited<ReturnType<typeof responsesTurn>>;
 finish:(output:unknown)=>void;
};
export async function nativeTurn(step:CaseStep|undefined, ordinary:typeof responsesTurn,cfg:AgentWireConfig,input:Record<string,unknown>[],offered:Record<string,unknown>[]){
 if(step)return step.consume(offered);
 return ordinary(cfg,input,offered);
}
