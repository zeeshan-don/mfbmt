import Link from "next/link";
import { requireOwner } from "@/lib/auth";
import { db } from "@/lib/db";
import { aiStatus } from "@/lib/ai/provider";
import { parseJson } from "@/lib/json";
import { formatDateTime } from "@/lib/format";
import type { AssistantStep } from "@/lib/assistant/engine";
import { Notice } from "@/components/ui";
import { AssistantApprovalActions } from "@/components/assistant/approval-actions";
import { AssistantComposer, AssistantSuggestions } from "@/components/assistant/composer";
import { AssistantHistory } from "@/components/assistant/history";
import { AssistantThread } from "@/components/assistant/thread";
import { AssistantTimeline } from "@/components/assistant/timeline";
import { AlertCircle, Plus, ShieldCheck, Sparkles } from "lucide-react";
import { newAssistantConversationAction } from "@/app/actions/assistant";
import { buildProcurementBrief, type ProcurementBriefItem } from "@/lib/assistant/procurementBrief";
import { ProcurementDecisionActions } from "@/components/assistant/procurement-decision-actions";
import { ProcurementApprovalActions } from "@/components/assistant/procurement-approval-actions";

export const dynamic = "force-dynamic";

function AssistantTopBar({
  configured,
  conversations,
  selectedId,
  timeZone,
}: {
  configured: boolean;
  conversations: { id: string; title: string; lastMessageAt: Date }[];
  selectedId: string | null;
  timeZone?: string;
}) {
  return (
    <header className="flex h-14 items-center justify-between gap-3 border-b border-line/60">
      <div className="flex min-w-0 items-center gap-2.5">
        <span
          aria-hidden
          className="grid h-7 w-7 shrink-0 place-items-center rounded-full border border-accent/30 bg-accent/10 text-accent shadow-[0_0_20px_-6px_rgb(var(--accent)/0.55)]"
        >
          <Sparkles size={13} />
        </span>
        <div className="min-w-0">
          <p className="truncate text-[11px] font-semibold uppercase tracking-[0.2em] text-ink">
            Orchestrator
          </p>
          <p className="truncate text-[10px] text-muted">
            {configured ? "Connected to your workspace" : "Planner not configured"}
          </p>
        </div>
      </div>
      <div className="flex shrink-0 items-center gap-1.5">
        {conversations.length > 0 ? (
          <AssistantHistory
            conversations={conversations}
            selectedId={selectedId}
            timeZone={timeZone}
          />
        ) : null}
        {conversations.length > 0 ? (
          <form action={newAssistantConversationAction}>
            <button
              type="submit"
              aria-label="New conversation"
              title="New conversation"
              className="grid h-8 w-8 place-items-center rounded-control text-soft transition-colors hover:bg-elevated hover:text-ink"
            >
              <Plus size={16} aria-hidden />
            </button>
          </form>
        ) : null}
      </div>
    </header>
  );
}

function AssistantTime({ value, timeZone }: { value: Date; timeZone?: string }) {
  return (
    <span className="text-[10px] text-muted">{formatDateTime(value, timeZone)}</span>
  );
}

function BriefItem({ item }: { item: ProcurementBriefItem }) {
  const toneClass =
    item.tone === "approval"
      ? "border-ok/30 bg-ok/[0.06]"
      : item.tone === "missing" || item.tone === "stale"
        ? "border-warn/35 bg-warn/[0.06]"
        : "border-line bg-surface/70";
  return (
    <article className={`rounded-card border px-4 py-3.5 ${toneClass}`}>
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0">
          <p className="text-[10px] font-semibold uppercase tracking-[0.16em] text-muted">
            {item.reference} · {item.customer}
          </p>
          <h3 className="mt-1 text-sm font-semibold leading-snug text-ink">{item.title}</h3>
        </div>
        <span className={`shrink-0 rounded-full border px-2 py-0.5 text-[10px] font-medium ${item.needsOwner ? "border-warn/40 bg-warn/10 text-warn" : "border-line bg-elevated text-muted"}`}>
          {item.needsOwner ? "Needs you" : "In progress"}
        </span>
      </div>
      <p className="mt-1.5 text-[13px] leading-relaxed text-soft">{item.summary}</p>
      <p className="mt-1.5 text-[12px] leading-relaxed text-muted">Next: {item.next}</p>
      {item.amountLine ? <p className="mt-2 text-xs font-medium tabular text-ink">{item.amountLine}</p> : null}
      {item.evidence.length > 0 ? (
        <details className="mt-2 rounded-control border border-line bg-elevated/40">
          <summary className="cursor-pointer px-2.5 py-1.5 text-[11px] font-medium text-soft hover:text-accent">
            See the evidence
          </summary>
          <ul className="space-y-1 border-t border-line px-2.5 py-2 text-[11px] leading-relaxed text-muted">
            {item.evidence.map((line) => <li key={line}>{line}</li>)}
          </ul>
        </details>
      ) : null}
      <div className="mt-2 flex flex-wrap items-center gap-3 text-[11px] font-medium">
        <Link href={item.links.review} className="text-accent hover:underline">Open purchase</Link>
        <Link href={item.links.quotes} className="text-soft hover:text-accent hover:underline">Original quotes and timeline</Link>
      </div>
      {item.approvalId ? <ProcurementApprovalActions approvalId={item.approvalId} /> : null}
      {item.packageId ? <ProcurementDecisionActions packageId={item.packageId} /> : null}
    </article>
  );
}

function ProcurementBriefPanel({ attention, progress }: { attention: ProcurementBriefItem[]; progress: ProcurementBriefItem[] }) {
  return (
    <section aria-labelledby="owner-attention-title" className="mx-auto mt-5 w-full max-w-3xl space-y-4">
      <div className="flex flex-wrap items-end justify-between gap-2">
        <div>
          <p className="text-[10px] font-medium uppercase tracking-[0.22em] text-accent/90">Owner briefing</p>
          <h2 id="owner-attention-title" className="mt-1 text-xl font-medium tracking-tight text-ink">What needs your attention</h2>
          <p className="mt-1 text-xs leading-relaxed text-muted">One update for each purchase. I show only what changed and whether you need to act.</p>
        </div>
      </div>
      {attention.length === 0 ? (
        <div className="rounded-card border border-line bg-surface/70 px-4 py-4 text-sm text-soft">
          Nothing needs your decision right now. I will show a purchase here when it is ready or when I need your help.
        </div>
      ) : (
        <div className="grid gap-3">
          {attention.map((item) => <BriefItem key={item.id} item={item} />)}
        </div>
      )}
      {progress.length > 0 ? (
        <details className="rounded-card border border-line bg-surface/45">
          <summary className="cursor-pointer px-4 py-3 text-sm font-medium text-soft hover:text-ink">
            In progress ({progress.length})
          </summary>
          <div className="grid gap-3 border-t border-line p-3">
            {progress.map((item) => <BriefItem key={item.id} item={item} />)}
          </div>
        </details>
      ) : null}
    </section>
  );
}

export default async function AssistantPage({
  searchParams,
}: {
  searchParams: Promise<{ c?: string; error?: string; embedded?: string; readOnly?: string; scopePath?: string; scopeRecord?: string; scopeTab?: string }>;
}) {
  const user = await requireOwner();
  const params = await searchParams;
  const embedded = params.embedded === "1";
  const readOnly = params.readOnly === "1";
  const scope = {
    path: params.scopePath ?? null,
    recordId: params.scopeRecord ?? null,
    tab: params.scopeTab ?? null,
  };
  const ai = aiStatus();
  const brief = embedded ? null : await buildProcurementBrief(user.organizationId);

  const conversations = await db.assistantConversation.findMany({
    where: { userId: user.id },
    orderBy: { lastMessageAt: "desc" },
    take: 40,
  });
  const requested = params.c && conversations.some((row) => row.id === params.c) ? params.c : null;
  const selectedId = requested ?? conversations[0]?.id ?? null;
  const conversation = selectedId
    ? await db.assistantConversation.findFirst({ where: { id: selectedId, userId: user.id } })
    : null;

  const messages = conversation
    ? await db.assistantMessage.findMany({
        where: { conversationId: conversation.id },
        orderBy: { createdAt: "asc" },
        take: 120,
      })
    : [];
  const pending = conversation
    ? await db.assistantPendingAction.findMany({
        where: { conversationId: conversation.id, status: "PENDING" },
        orderBy: { createdAt: "asc" },
      })
    : [];

  const showLanding = messages.length === 0 && pending.length === 0;

  return (
    <div className="assistant-surface relative -mx-4 -mt-6 min-h-[calc(100vh-3.5rem)] px-4 pb-10 sm:-mx-6 sm:px-6 lg:-my-8 lg:px-8">
      <div className="relative z-10 mx-auto w-full max-w-5xl">
        <AssistantTopBar
          configured={ai.configured}
          conversations={conversations}
          selectedId={selectedId}
          timeZone={user.organizationTimezone}
        />

        {brief ? <ProcurementBriefPanel attention={brief.attention} progress={brief.progress} /> : null}

        <div className="mx-auto w-full max-w-2xl">
          {params.error ? (
            <div className="mt-3">
              <Notice tone="danger" title="That instruction did not complete">
                {params.error}
              </Notice>
            </div>
          ) : null}
        </div>

        {showLanding ? (
          <section className="flex min-h-[calc(100vh-14rem)] flex-col justify-center py-10 lg:min-h-[calc(100vh-17rem)]">
            <div className="mx-auto w-full max-w-2xl text-center">
              <p className="text-[10px] font-medium uppercase tracking-[0.28em] text-accent/90">
                Owner command centre
              </p>
              <h1 className="mt-4 text-balance text-[2rem] font-light leading-[1.12] tracking-[-0.03em] text-ink sm:text-[2.65rem]">
                What should we take care of today?
              </h1>
              <p className="mt-3 text-sm leading-relaxed text-soft sm:text-[15px]">
                Your business, one conversation away.
              </p>
            </div>

            <div className="mx-auto mt-9 w-full max-w-2xl">
              <AssistantComposer
                conversationId={conversation?.id}
                unavailable={!ai.configured}
                variant="landing"
                placeholder="Tell MFBMT what you need handled..."
                readOnly={readOnly}
                scope={scope}
              />
              {ai.configured ? (
                <p className="mx-auto mt-3 max-w-md text-center text-[11px] leading-relaxed text-muted">
                  Every answer comes from your workspace. Money, stock and external messages wait for
                  your confirmation.
                </p>
              ) : (
                <p className="mx-auto mt-3 flex max-w-md items-start justify-center gap-1.5 text-center text-[11px] leading-relaxed text-warn">
                  <AlertCircle size={12} aria-hidden className="mt-0.5 shrink-0" />
                  <span>
                    The planner isn&apos;t connected. Configure AI to run
                    instructions.
                  </span>
                </p>
              )}

              <AssistantSuggestions
                conversationId={conversation?.id}
                unavailable={!ai.configured}
              />
            </div>

            {ai.configured ? (
              <p className="mx-auto mt-10 max-w-lg text-center text-[10px] leading-relaxed text-muted/80">
                Owner-authorized · tenant scoped
              </p>
            ) : null}
          </section>
        ) : (
          <section className="pb-4">
            <div className="mx-auto mt-6 w-full max-w-2xl">
              <div className="flex flex-wrap items-end justify-between gap-2">
                <div className="min-w-0">
                  <h1 className="truncate text-lg font-medium tracking-tight text-ink sm:text-xl">
                    {conversation?.title ?? "Conversation"}
                  </h1>
                  <p className="mt-0.5 text-[11px] text-muted">
                    {messages.length} {messages.length === 1 ? "message" : "messages"}
                    {conversation ? (
                      <>
                        {" · "}Updated{" "}
                        {formatDateTime(conversation.lastMessageAt, user.organizationTimezone)}
                      </>
                    ) : null}
                  </p>
                </div>
                {pending.length > 0 ? (
                  <span className="inline-flex items-center gap-1.5 text-[11px] font-medium text-warn">
                    <span aria-hidden className="h-1.5 w-1.5 rounded-full bg-warn" />
                    {pending.length} {pending.length === 1 ? "approval" : "approvals"} waiting
                  </span>
                ) : null}
              </div>

              <div className="mt-4">
                <AssistantThread>
                  <div className="space-y-6 pt-1">
                    {messages.map((message) => {
                      const owner = message.role === "OWNER";
                      const steps = parseJson<AssistantStep[]>(message.stepsJson, []);
                      return (
                        <article
                          key={message.id}
                          className={
                            owner
                              ? "flex animate-fade flex-col items-end"
                              : "flex animate-fade flex-col items-start"
                          }
                        >
                          {!owner ? (
                            <div className="mb-1.5 flex items-center gap-2 text-[10px] text-muted">
                              <span
                                aria-hidden
                                className="grid h-5 w-5 place-items-center rounded-full border border-accent/25 bg-accent/10 text-accent"
                              >
                                <Sparkles size={10} />
                              </span>
                                                             <span className="font-medium text-soft">Orchestrator</span>
                              <span aria-hidden>·</span>
                              <AssistantTime
                                value={message.createdAt}
                                timeZone={user.organizationTimezone}
                              />
                            </div>
                          ) : null}

                          <div
                            className={
                              owner
                                ? "max-w-[85%] rounded-[1.25rem] rounded-br-[0.4rem] border border-accent/25 bg-accent/10 px-4 py-2.5"
                                : "w-full max-w-[92%]"
                            }
                          >
                            <p className="whitespace-pre-wrap text-[15px] leading-7 text-ink">
                              {message.content}
                            </p>
                            {!owner ? <AssistantTimeline steps={steps} /> : null}
                          </div>

                          {owner ? (
                            <div className="mt-1.5 pr-1">
                              <AssistantTime
                                value={message.createdAt}
                                timeZone={user.organizationTimezone}
                              />
                            </div>
                          ) : null}
                        </article>
                      );
                    })}

                    {pending.map((action) => (
                      <article
                        key={action.id}
                        className="animate-fade overflow-hidden rounded-card border border-warn/40 bg-gradient-to-br from-warn/[0.10] via-surface/40 to-transparent"
                      >
                        <div className="flex items-start gap-3 px-4 py-3.5">
                          <span
                            aria-hidden
                            className="mt-0.5 grid h-7 w-7 shrink-0 place-items-center rounded-full border border-warn/40 bg-warn/10 text-warn"
                          >
                            <ShieldCheck size={14} />
                          </span>
                          <div className="min-w-0 flex-1">
                            <p className="text-[10px] font-semibold uppercase tracking-[0.16em] text-warn">
                              Awaiting your approval
                            </p>
                            <p className="mt-1 text-sm font-medium text-ink">{action.title}</p>
                            <p className="mt-1.5 whitespace-pre-wrap text-[13px] leading-relaxed text-soft">
                              {action.preview}
                            </p>
                            <p className="mt-2 text-[10px] text-muted">
                              Prepared{" "}
                              {formatDateTime(action.createdAt, user.organizationTimezone)} ·
                              single-use, expires after 24 hours
                            </p>
                            <AssistantApprovalActions actionId={action.id} />
                          </div>
                        </div>
                      </article>
                    ))}

                    <div className="h-1" aria-hidden />
                  </div>
                </AssistantThread>

                <div className="mt-4">
                  <AssistantComposer
                    conversationId={conversation?.id}
                    unavailable={!ai.configured}
                    variant="conversation"
                    placeholder="Tell MFBMT what to do next..."
                    readOnly={readOnly}
                    scope={scope}
                  />
                  {ai.configured ? (
                    <p className="mt-2 text-[10px] text-muted">
                      The assistant reports real results only. Risky steps wait for your confirmation.
                    </p>
                  ) : (
                    <p className="mt-2 flex items-center gap-1.5 text-[10px] text-warn">
                      <AlertCircle size={11} aria-hidden />
                      The planner isn&apos;t connected, so instructions cannot run. Configure AI
                      to enable it.
                    </p>
                  )}
                </div>
              </div>
            </div>
          </section>
        )}
      </div>
    </div>
  );
}
