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

export default async function AssistantPage({
  searchParams,
}: {
  searchParams: Promise<{ c?: string; error?: string }>;
}) {
  const user = await requireOwner();
  const params = await searchParams;
  const ai = aiStatus();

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
                    The planner isn&apos;t connected. Add a provider in Settings to run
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
                Planner {ai.model} · owner-authorized · tenant scoped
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
                  />
                  {ai.configured ? (
                    <p className="mt-2 text-[10px] text-muted">
                      The assistant reports real results only. Risky steps wait for your confirmation.
                    </p>
                  ) : (
                    <p className="mt-2 flex items-center gap-1.5 text-[10px] text-warn">
                      <AlertCircle size={11} aria-hidden />
                      The planner isn&apos;t connected, so instructions cannot run. Add a provider in
                      Settings.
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
