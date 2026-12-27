"use client";
import {useRef,useState,type ReactNode,type FormEvent} from "react";

export function onboardingNavigationPath(value:unknown):string|null{
 if(typeof value!=="string"||value.length>4096||!value.startsWith("/")||value.startsWith("//"))return null;
 try{
  const origin="https://onboarding.invalid",url=new URL(value,origin);
  if(url.origin!==origin||url.hash||!["/","/onboarding","/login"].includes(url.pathname))return null;
  if(url.pathname!=="/onboarding"&&url.search)return null;
  if(Array.from(url.searchParams.keys()).some(k=>!["saved","error","reading","commercial","incomplete","outreach"].includes(k)))return null;
  return url.pathname+url.search;
 }catch{return null;}
}
type Props={action:(data:FormData)=>Promise<void>;submitAction:(data:FormData)=>Promise<string>;className?:string;children:ReactNode};
export function OnboardingSubmitForm({action,submitAction,className,children}:Props){
 const submitting=useRef(false),[busy,setBusy]=useState(false),[error,setError]=useState("");
 async function submit(e:FormEvent<HTMLFormElement>){
  e.preventDefault();if(submitting.current)return;
  const data=new FormData(e.currentTarget);submitting.current=true;setBusy(true);setError("");
  try{const target=onboardingNavigationPath(await submitAction(data));if(!target)throw Error("Unexpected setup result");window.location.assign(target);}
  catch{setError("We couldn't confirm that your changes were saved. Refresh to check your setup before trying again.");submitting.current=false;setBusy(false);}
 }
 return <form action={action} onSubmit={submit} className={className} aria-busy={busy}>
  <fieldset className="contents" disabled={busy}>{children}</fieldset>
  {busy?<p role="status" className="text-xs text-muted">Saving your settings…</p>:null}
  {error?<p role="alert" className="text-xs text-warn">{error}</p>:null}
 </form>;
}
