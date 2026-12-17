import { redirect } from "next/navigation";
import { getCurrentUser } from "@/lib/auth";
import { isDemoMode } from "@/lib/env";
import { db } from "@/lib/db";
import { loginAction } from "./actions";
import { Button, Notice, inputClass } from "@/components/ui";

export default async function LoginPage({
  searchParams,
}: {
  searchParams: Promise<{ error?: string; workspace?: string; org?: string; invited?: string }>;
}) {
  const user = await getCurrentUser();
  if (user) redirect("/");
  const { error, invited, workspace: selected, org } = await searchParams;
  const workspace = typeof selected === "string" ? selected : typeof org === "string" ? org : undefined;
  const organization = workspace
    ? await db.organization.findUnique({ where: { slug: workspace.trim().toLowerCase() } })
    : null;

  return (
    <main className="grid min-h-screen bg-bg lg:grid-cols-[1.05fr_1fr]">
      <section className="relative hidden flex-col justify-between overflow-hidden border-r border-line bg-surface p-10 lg:flex xl:p-14">
        <div
          aria-hidden
          className="pointer-events-none absolute inset-0"
          style={{
            background:
              "radial-gradient(60rem 38rem at 15% 0%, rgb(var(--accent) / 0.10), transparent 60%), radial-gradient(40rem 30rem at 95% 100%, rgb(var(--ok) / 0.06), transparent 60%)",
          }}
        />
        <div className="relative">
          <div className="flex items-center gap-3">
            <span className="grid h-10 w-10 place-items-center rounded-control border border-accent/30 bg-accent/10 text-accent">
              <svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" strokeWidth="1.4" aria-hidden>
                <path d="M12 3 4 20h4l4-9 4 9h4L12 3Z" />
                <path d="M8.5 14h7" />
              </svg>
            </span>
            <span className="argus-wordmark text-xl">Argus</span>
          </div>
        </div>
        <div className="relative max-w-lg">
          <p className="argus-eyebrow">{organization?.name ?? "Procurement intelligence"}</p>
          <h1 className="argus-serif mt-3 text-[42px] leading-[1.08] text-ink xl:text-[52px]">
            Your trading business, sourced and quoted while you get on with the day.
          </h1>
          <p className="mt-5 max-w-md text-sm leading-relaxed text-soft">
            Argus finds suppliers, negotiates prices, protects margin and prepares customer quotations within the
            standing permissions you set.
          </p>
        </div>
        <dl className="relative grid grid-cols-3 gap-6 border-t border-line pt-6 text-xs text-muted">
          <div>
            <dt>Suppliers</dt>
            <dd className="mt-1 text-sm text-ink">Found and compared</dd>
          </div>
          <div>
            <dt>Prices</dt>
            <dd className="mt-1 text-sm text-ink">Negotiated automatically</dd>
          </div>
          <div>
            <dt>Margins</dt>
            <dd className="mt-1 text-sm text-ink">Protected on every quote</dd>
          </div>
        </dl>
      </section>

      <section className="flex items-center justify-center px-5 py-12 sm:px-10">
        <div className="w-full max-w-sm">
          <div className="mb-8 lg:hidden">
            <span className="argus-wordmark text-lg">Argus</span>
          </div>
          <div className="mb-8">
            <p className="argus-eyebrow">{organization?.name ?? "MFBMT"}</p>
            <h2 className="argus-serif mt-2 text-3xl text-ink">Sign in</h2>
            <p className="mt-2 text-sm text-muted">See what your business is achieving and resolve genuine exceptions.</p>
          </div>

          <form action={loginAction} className="argus-card space-y-4 p-5 shadow-panel">
            {invited === "1" ? <input type="hidden" name="invited" value="1" /> : null}
            {invited === "1" && !error ? <Notice tone="ok">Owner account created. Sign in to set up your workspace.</Notice> : null}
            {error ? (
              <Notice tone="danger" title="Could not sign in">
                {error}
              </Notice>
            ) : null}
            <div>
              <label htmlFor="workspace" className="mb-1 block text-xs font-medium text-soft">
                Workspace <span className="text-muted">(optional if your email belongs to one company)</span>
              </label>
              <input
                id="workspace"
                name="workspace"
                type="text"
                autoComplete="organization"
                defaultValue={workspace ?? ""}
                className={inputClass}
                placeholder="e.g. mfbmt"
              />
            </div>
            <div>
              <label htmlFor="email" className="mb-1 block text-xs font-medium text-soft">
                Email
              </label>
              <input
                id="email"
                name="email"
                type="email"
                autoComplete="username"
                required
                className={inputClass}
                placeholder="you@company.com"
              />
            </div>
            <div>
              <label htmlFor="password" className="mb-1 block text-xs font-medium text-soft">
                Password
              </label>
              <input
                id="password"
                name="password"
                type="password"
                autoComplete="current-password"
                required
                className={inputClass}
                placeholder="Your password"
              />
            </div>
            <Button variant="primary" className="w-full">
              Sign in
            </Button>
          </form>

          <p className="mt-4 text-center text-xs text-muted">
            <a href="/privacy" className="text-accent hover:underline">Privacy Policy</a>
            {" · "}
            <a href="/terms" className="text-accent hover:underline">Terms of Service</a>
          </p>

          {isDemoMode ? (
            <div className="mt-4 rounded-card border border-line bg-surface px-4 py-3 text-xs text-muted">
              <p className="font-medium text-soft">Demo access</p>
              <p className="mt-1">
                Owner: <span className="text-ink">owner@mfbmt.local</span> / <span className="text-ink">ChangeMe123!</span>
              </p>
              <p>
                Staff: <span className="text-ink">staff@mfbmt.local</span> / <span className="text-ink">ChangeMe123!</span>
              </p>
              <p className="mt-1">Change these before using the system with real data. Workspace: mfbmt.</p>
            </div>
          ) : null}
        </div>
      </section>
    </main>
  );
}
