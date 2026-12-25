'use strict';
// Keep Next, Vite and Prisma from loading the real checkout's .env in this test.
// The separately validated staging-only model credential is supplied by its runner.
const fs=require('node:fs'),path=require('node:path'),{fileURLToPath}=require('node:url');
function privateEnv(p){if(p instanceof URL)p=fileURLToPath(p);if(Buffer.isBuffer(p))p=p.toString();return typeof p==='string'&&/^\.env(?:$|\.)/i.test(path.basename(p));}
function unavailable(){return Object.assign(new Error('Private dotenv is unavailable in this fixture'),{code:'ENOENT',errno:-4058});}
for(const k of ['readFileSync','statSync','lstatSync','accessSync','openSync']){const f=fs[k];fs[k]=function(p,...a){if(privateEnv(p)){if(a[0]?.throwIfNoEntry===false)return;throw unavailable()}return f.call(this,p,...a)};}
for(const k of ['open','readFile','stat','lstat','access']){const f=fs.promises[k];fs.promises[k]=async function(p,...a){if(privateEnv(p))throw unavailable();return f.call(this,p,...a)};}
for(const k of ['open','readFile','stat','lstat','access']){const f=fs[k];fs[k]=function(p,...a){if(privateEnv(p)){queueMicrotask(()=>a.at(-1)(unavailable()));return}return f.call(this,p,...a)};}
const exists=fs.existsSync;fs.existsSync=function(p){return privateEnv(p)?false:exists.call(this,p)};
require('node:module').syncBuiltinESMExports();
