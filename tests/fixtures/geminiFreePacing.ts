/** Test-only. Only a fully received, unambiguous Google UNAVAILABLE envelope can be replayed. */
export function confirmedUnavailable(http:number,complete:boolean,raw:unknown){
 if(http!==503||!complete||!raw||typeof raw!=="object"||Array.isArray(raw)||Object.keys(raw).some(k=>k!=="error")||!("error" in raw))return false;
 const e=raw.error;if(!e||typeof e!=="object"||!("code" in e)||e.code!==503||!("status" in e)||e.status!=="UNAVAILABLE")return false;
 return Object.keys(e).every(k=>["code","message","status","details"].includes(k));
}
export function backoffMs(taken:number,retryAfter:string|undefined,now:number){
 if(!Number.isInteger(taken)||taken<0||taken>=2)return null;
 const floor=taken?120000:60000;if(!retryAfter)return floor;
 const header=retryAfter.trim(),v=/^\d+$/.test(header)?Number(header)*1000:Date.parse(header)-now;
 return Number.isFinite(v)&&v<=360000?Math.max(floor,v):null;
}
export function minuteDelay(recent:{at:number;bound:number}[],now:number,bound:number){
 // Conservative synthetic ceilings: <=6 requests/min and <=120k reserved bytes+output
 // units/min (project limits 15 RPM/250k TPM). Never handle rate-limit responses as 503.
 if(bound>120000)return Infinity;
 const live=recent.filter(x=>now-x.at<60000).sort((a,b)=>a.at-b.at);
 let delay=0,sum=live.reduce((a,b)=>a+b.bound,0);for(const e of live){if(sum+bound<=120000)break;sum-=e.bound;delay=e.at+60001-now;}
 return Math.max(0,delay,recent.length?recent[recent.length-1].at+10500-now:0);
}