'use strict';
// Isolated alternative to the entirely-offline suite, not a production policy.
// No ordinary harness loads this file. Only loopback DB/IPC or the one verified
// HTTPS model route can connect; no general Google, mail/search, redirect or proxy.
const net=require('node:net'),https=require('node:https'),{AsyncLocalStorage}=require('node:async_hooks');
const scope=new AsyncLocalStorage(),host='generativelanguage.googleapis.com',path='/v1beta/models/gemini-3.1-flash-lite:generateContent';
const local=h=>['localhost','127.0.0.1','::1'].includes(h);
const original=net.Socket.prototype.connect;
net.Socket.prototype.connect=function(...args){
 let a=Array.isArray(args[0])?args[0]:args,o=a[0];
 if(o&&typeof o==='object'&&o.path&&!o.host&&!o.port)return original.apply(this,args);
 if(typeof o==='string'&&!/^\d+$/.test(o))return original.apply(this,args);
 const h=typeof o==='object'?o.host:a[1],p=Number(typeof o==='object'?o.port:o);
 if(local(h)||(!h&&Number.isFinite(p)))return original.apply(this,args);
 if(scope.getStore()===host&&h===host&&p===443)return original.apply(this,args);
 throw Error('Test network denied');
};
const req=https.request;
https.request=function(url,opt,cb){
 if(!(url instanceof URL)||url.origin!=='https://'+host||url.pathname!==path||url.search||url.username||url.password||
  opt?.method!=='POST'||opt.agent!==false||opt.rejectUnauthorized!==true||
  Object.keys(opt).some(k=>!['method','agent','rejectUnauthorized','headers','signal'].includes(k))||
  Object.keys(opt.headers||{}).some(k=>!['content-type','content-length','x-goog-api-key'].includes(k))||
  !opt.headers?.['x-goog-api-key']||process.env.ARGUS_TEST_GEMINI_LIVE!=='SYNTHETIC_FREE_PROJECT_VERIFIED'||process.env.ARGUS_TEST_GEMINI_MODEL_QUOTA!=='VERIFIED_FREE')throw Error('Non-model HTTPS is denied');
 return scope.run(host,()=>req.call(this,url,opt,cb));
};
require('node:module').syncBuiltinESMExports();
