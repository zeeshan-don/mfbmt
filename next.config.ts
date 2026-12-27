import type { NextConfig } from "next";
import {existsSync,readFileSync} from "node:fs";
import path from "node:path";
import {createRequire} from "node:module";

const isDev = process.env.NODE_ENV !== "production";

/**
 * Content Security Policy.
 *
 * Next injects inline bootstrap scripts, so `script-src` needs a nonce-free
 * 'unsafe-inline' allowance in development; production keeps 'unsafe-inline'
 * only because the Meta Embedded Signup SDK is loaded from connect.facebook.net
 * and calls inline handlers. Everything else is locked to this origin.
 */
const csp = [
  "default-src 'self'",
  `script-src 'self' 'unsafe-inline'${isDev ? " 'unsafe-eval'" : ""} https://connect.facebook.net https://web.facebook.com`,
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob: https://*.fbcdn.net https://*.facebook.com",
  "font-src 'self' data:",
  `connect-src 'self' https://graph.facebook.com https://www.facebook.com https://web.facebook.com https://*.pusher.com wss://*.pusher.com${isDev ? " ws: wss:" : ""}`,
  "frame-src https://www.facebook.com https://web.facebook.com https://connect.facebook.net",
  "frame-ancestors 'none'",
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'self'",
  "upgrade-insecure-requests",
].join("; ");

// Runtime mail/uploads, local verification databases and previous builds must not be packed into a server route.
// Keep the two explicit OCR runtime assets below. Nothing in these private directories is application source.
const localOnly = ["tmp-verify", ".next-verify", "backups", "storage", "storage-test", "test-results", ".cloud-attachments", ".freebuff", ".git", ".github", ".vercel", "eval", "tests", "docs"];
// Next's webpack packs and TypeScript incremental file are build caches, not route
// runtime. Keep .rscinfo/.previewinfo (Next uses persistent build/runtime keys),
// real Prisma engines and every document/mail runtime asset. Prisma may leave
// query_engine*.tmp* copies after interrupted local generation; no client loads
// an engine under a temporary filename.
const distDir = process.env.NEXT_DIST_DIR || ".next";
const relativeDistDir = distDir.replaceAll(String.fromCharCode(92), "/").replace(/^\.\//, "").replace(/\/+$/, "");
const traceCacheDirs = [...new Set([".next/cache", ...(
  /^[A-Za-z0-9._/-]+$/.test(relativeDistDir) && relativeDistDir.split("/").every(p => p && p !== "." && p !== "..")
    ? [relativeDistDir + "/cache"] : []
)])];
const generatedTraceFiles = [
  ...traceCacheDirs.flatMap(dir => [`./${dir}/webpack/**/*`, `./${dir}/.tsbuildinfo`]),
  "./node_modules/.prisma/client/query_engine*.tmp*",
];
const privateTraceFiles = [...localOnly.map(dir => `./${dir}/**/*`), "./.env*", "./.neon", "./*.md", "./*.zip", "**/mfbmt-tesseract/**", ...generatedTraceFiles];

// Next 15 emits dynamic externals for these MIME libraries but omits them from
// serverless manifests on this checkout. Include only their installed production
// dependency closure, using the same nested-package resolution as the server.
function ordinaryMailRuntimeFiles(){
 const project=process.cwd(),modules=path.join(project,"node_modules")+path.sep,seen=new Set<string>();
 function visit(name:string,parent:string,optional=false){
  if(!/^(?:@[\w.-]+\/)?[\w.-]+$/.test(name))throw Error("Invalid mail runtime package name");
  const candidates=createRequire(parent).resolve.paths(name)??[];
  const file=candidates.map(d=>path.resolve(d,name,"package.json")).find(f=>f.startsWith(modules)&&existsSync(f));
  if(!file){if(optional)return;throw Error("Missing mail runtime dependency "+name);}
  if(seen.has(file))return;seen.add(file);
  const p=JSON.parse(readFileSync(file,"utf8")) as {dependencies?:Record<string,string>;optionalDependencies?:Record<string,string>};
  for(const n of Object.keys({...p.dependencies,...p.optionalDependencies}))visit(n,file,!!p.optionalDependencies?.[n]);
 }
 for(const name of ["mailauth","mailparser"])visit(name,path.join(project,"package.json"));
 const roots=[...seen].map(f=>path.dirname(f)).sort((a,b)=>a.length-b.length),dirs:string[]=[];
 for(const d of roots)if(!dirs.some(p=>d.startsWith(p+path.sep)))dirs.push(d);
 return dirs.map(d=>"./"+path.relative(project,d).replace(/\\/g,"/")+"/**/*");
}
const nextConfig: NextConfig = {
  // Allows a production build to be produced and run beside a running `next dev`
  // without the two fighting over the same .next directory.
  distDir,
  // This single-app checkout must not trace a parent directory merely because
  // a developer or local verification computer has another lockfile there.
  outputFileTracingRoot: process.cwd(),
  serverExternalPackages: ["mailauth", "mailparser", "pdfkit", "pdf-parse", "exceljs", "tesseract.js", "sharp", "mupdf", "@kenjiuno/msgreader"],
  // Tesseract reads its WASM core and language data from disk rather than
  // through a JS import, so Next's file tracing does not see them. Without
  // these entries the OCR worker dies with ENOENT under /var/task and aborts
  // the whole background-job invocation.
  outputFileTracingExcludes: { "*": privateTraceFiles, "/**": privateTraceFiles },
  // Next 15 runs a first NFT pass during server compilation, before applying route exclusions.
  // Mirror directory exclusions there so a checkout with large local fixtures need not enumerate them.
  webpack(config, { isServer, dev }) {
    if (isServer && !dev) for (const plugin of config.plugins ?? []) {
      if (plugin?.constructor?.name === "TraceEntryPointsPlugin" && Array.isArray(plugin.traceIgnores)) {
        plugin.traceIgnores.push(...localOnly.map(dir => `**/${dir}/**`), "**/.env*", "**/.neon", "**/mfbmt-tesseract/**", ...generatedTraceFiles.map(file => "**/" + file.slice(2)));
      }
    }
    return config;
  },
  outputFileTracingIncludes: {
    "/**": ["./node_modules/tesseract.js-core/*.wasm", "./eng.traineddata", ...ordinaryMailRuntimeFiles()],
  },
  experimental: {
    serverActions: { bodySizeLimit: "12mb" },
    webpackMemoryOptimizations: true,
    webpackBuildWorker: true,
  },
  eslint: { ignoreDuringBuilds: true },
  async headers() {
    return [
      {
        source: "/:path*",
        headers: [
          { key: "Content-Security-Policy", value: csp },
          { key: "X-Frame-Options", value: "DENY" },
          { key: "X-Content-Type-Options", value: "nosniff" },
          { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
          { key: "Permissions-Policy", value: "camera=(), microphone=(), geolocation=()" },
          { key: "Strict-Transport-Security", value: "max-age=31536000; includeSubDomains" },
          { key: "X-Robots-Tag", value: "noindex, nofollow" },
        ],
      },
    ];
  },
};

export default nextConfig;
