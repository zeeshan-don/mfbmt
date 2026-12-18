"use client";

import Link from "next/link";
import { usePathname, useSearchParams } from "next/navigation";
import { useEffect, useMemo, useRef, useState } from "react";
import { MessageCircle, Send, ShieldCheck, X } from "lucide-react";

type Evidence = { label: string; href: string };

type ChatMessage = {
  id: string;
  role: "user" | "assistant";
  content: string;
  scopeLabel: string;
  evidence?: Evidence[];
  error?: boolean;
};

type ScopeSnapshot = {
  path: string;
  recordId: string | null;
  tab: string | null;
  filter: string | null;
  status: string | null;
  label: string;
};

const PAGE_LABELS: Record<string, string> = {
  enquiries: "Enquiries",
  orders: "Orders",
  inventory: "Inventory",
  suppliers: "Suppliers",
  customers: "Customers",
  reports: "Reports",
  approvals: "Approvals",
};

function scopeFromLocation(pathname: string, searchParams: URLSearchParams | null): ScopeSnapshot {
  const path = pathname || "/";
  const parts = path.split("/").filter(Boolean);
  const first = parts[0]?.toLowerCase() ?? "";
  const pageLabel = first && PAGE_LABELS[first] ? PAGE_LABELS[first] : "Overview";
  const recordId =
    parts.length >= 2 && ["enquiries", "orders", "suppliers", "customers", "approvals"].includes(first)
      ? decodeURIComponent(parts[1])
      : parts[0]?.toLowerCase() === "inventory"
        ? searchParams?.get("product") ?? null
        : null;
  const tab = searchParams?.get("tab") ?? searchParams?.get("view") ?? null;
  const status = first === "enquiries" ? searchParams?.get("status") ?? null : null;
  const filter = searchParams?.get("filter") ?? (first !== "enquiries" ? searchParams?.get("status") ?? null : null);
  const contextParts = [pageLabel];
  if (recordId) contextParts.push(`record ${recordId.slice(0, 8)}`);
  if (tab) contextParts.push(`${tab.replaceAll("_", " ")} tab`);
  if (status && status.toLowerCase() !== "all") contextParts.push("status " + status.toLowerCase().replaceAll("_", " "));
  if (filter) contextParts.push(`filter ${filter.replaceAll("_", " ")}`);
  return {
    path,
    recordId,
    tab,
    filter,
    status,
    label: contextParts.join(" - "),
  };
}

function scopeKey(scope: ScopeSnapshot): string {
  return JSON.stringify([scope.path, scope.recordId, scope.tab, scope.filter, scope.status]);
}

function newId(): string {
  return `msg-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
}

export function AskArgusLauncher() {
  const pathname = usePathname() ?? "/";
  const searchParams = useSearchParams();
  const [open, setOpen] = useState(false);
  const [conversationId, setConversationId] = useState<string | null>(null);
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [instruction, setInstruction] = useState("");
  const [pendingCount, setPendingCount] = useState(0);
  const [serverLabels, setServerLabels] = useState<Record<string, string>>({});
  const listRef = useRef<HTMLDivElement | null>(null);

  const currentScope = useMemo(
    () => scopeFromLocation(pathname, searchParams ? new URLSearchParams(searchParams.toString()) : null),
    [pathname, searchParams],
  );
  const currentLabel = serverLabels[scopeKey(currentScope)] ?? currentScope.label;

  useEffect(() => {
    // Restore only visibility across full-page navigation. Never cache answers.
    try {
      if (sessionStorage.getItem("argus.drawer.open") === "1") setOpen(true);
    } catch { /* Storage may be disabled. */ }
  }, []);

  function changeVisibility(visible: boolean) {
    setOpen(visible);
    try {
      sessionStorage.setItem("argus.drawer.open", visible ? "1" : "0");
    } catch { /* The drawer still works in memory. */ }
  }

  useEffect(() => {
    if (!open) return;
    function onKeyDown(event: KeyboardEvent) {
      if (event.key === "Escape") changeVisibility(false);
    }
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [open]);

  useEffect(() => {
    if (!open || !listRef.current) return;
    listRef.current.scrollTop = listRef.current.scrollHeight;
  }, [messages, open, pendingCount]);

  async function ask(question: string) {
    const text = question.trim();
    if (!text) return;
    // Capture the scope that belongs to this question. If the owner moves to
    // another record while the answer is pending, the answer still attaches to
    // this captured scope instead of the new page.
    const requestScope: ScopeSnapshot = { ...currentScope };
    const userMessage: ChatMessage = {
      id: newId(),
      role: "user",
      content: text,
      scopeLabel: requestScope.label,
    };
    setMessages((previous) => [...previous, userMessage]);
    setInstruction("");
    setPendingCount((count) => count + 1);

    try {
      const response = await fetch("/api/assistant/drawer", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          conversationId,
          instruction: text,
          scope: {
            path: requestScope.path,
            recordId: requestScope.recordId,
            tab: requestScope.tab,
            filter: requestScope.filter,
            status: requestScope.status,
          },
        }),
      });
      const data = (await response.json().catch(() => null)) as
        | {
            ok?: boolean;
            conversationId?: string;
            answer?: string;
            evidence?: Evidence[];
            scope?: { contextLabel?: string; href?: string };
            error?: string;
          }
        | null;
      if (!response.ok || !data?.ok) {
        setMessages((previous) => [
          ...previous,
          {
            id: newId(),
            role: "assistant",
            content: data?.error ?? "Ask Argus could not answer that question.",
            scopeLabel: requestScope.label,
            error: true,
          },
        ]);
        return;
      }
      if (data.conversationId) setConversationId(data.conversationId);
      const scopeLabel = data.scope?.contextLabel ?? requestScope.label;
      if (data.scope?.contextLabel) {
        setServerLabels((previous) => ({ ...previous, [scopeKey(requestScope)]: data.scope?.contextLabel ?? requestScope.label }));
      }
      setMessages((previous) => [
        ...previous,
        {
          id: newId(),
          role: "assistant",
          content: data.answer ?? "",
          scopeLabel,
          evidence: data.evidence ?? [],
        },
      ]);
    } catch {
      setMessages((previous) => [
        ...previous,
        {
          id: newId(),
          role: "assistant",
          content: "Ask Argus could not be reached. Check your connection and try again.",
          scopeLabel: requestScope.label,
          error: true,
        },
      ]);
    } finally {
      setPendingCount((count) => Math.max(0, count - 1));
    }
  }

  return (
    <>
      {!open ? (
        <button
          type="button"
          onClick={() => changeVisibility(true)}
          className="fixed bottom-4 right-4 z-50 inline-flex items-center gap-2 rounded-full border border-line bg-bg px-4 py-2 text-sm font-medium text-ink shadow-lg hover:bg-elevated"
          aria-label="Ask Argus"
        >
          <MessageCircle size={16} aria-hidden />
          Ask Argus
        </button>
      ) : null}

      {open ? (
        <div className="fixed inset-0 z-[60] flex items-end justify-center bg-black/40 sm:items-stretch sm:justify-end">
          <button
            type="button"
            aria-label="Close Ask Argus overlay"
            className="absolute inset-0 cursor-default"
            onClick={() => changeVisibility(false)}
          />
          <aside
            role="dialog"
            aria-modal="true"
            aria-label="Ask Argus drawer"
            data-testid="ask-argus-drawer"
            className="relative z-10 flex h-[85vh] w-full flex-col rounded-t-2xl border border-line bg-bg shadow-2xl sm:h-full sm:max-w-md sm:rounded-none"
          >
            <header className="flex items-start justify-between gap-3 border-b border-line px-4 py-3">
              <div className="min-w-0">
                <p className="flex items-center gap-1.5 text-sm font-semibold text-ink">
                  <MessageCircle size={15} aria-hidden />
                  Ask Argus
                  <span className="inline-flex items-center gap-1 rounded-full border border-line bg-elevated px-2 py-0.5 text-[10px] font-medium text-soft">
                    <ShieldCheck size={10} aria-hidden /> Read-only
                  </span>
                </p>
                <p className="mt-1 truncate text-xs text-soft" data-testid="ask-argus-context-label" title={currentLabel}>
                  Context: {currentLabel}
                </p>
              </div>
              <div className="flex shrink-0 items-center gap-1">
                <Link
                  href={conversationId ? `/assistant?c=${encodeURIComponent(conversationId)}` : "/assistant"}
                  className="rounded-control px-2 py-1 text-[11px] font-medium text-soft hover:bg-elevated hover:text-ink"
                >
                  Full assistant
                </Link>
                <button
                  type="button"
                  onClick={() => changeVisibility(false)}
                  aria-label="Close Ask Argus"
                  className="grid h-8 w-8 place-items-center rounded-control text-soft hover:bg-elevated hover:text-ink"
                >
                  <X size={16} aria-hidden />
                </button>
              </div>
            </header>

            <div ref={listRef} className="flex-1 space-y-3 overflow-y-auto px-4 py-3" aria-live="polite">
              {messages.length === 0 ? (
                <div className="rounded-xl border border-line bg-surface2 p-3 text-xs text-soft">
                  <p className="font-medium text-ink">Ask about this page or record.</p>
                  <p className="mt-1">Answers use authorized workspace data for the current context. This drawer cannot send, approve, delete, or change records.</p>
                </div>
              ) : null}
              {messages.map((message) => (
                <article
                  key={message.id}
                  data-role={message.role}
                  data-scope-label={message.scopeLabel}
                  className={`rounded-xl border px-3 py-2 text-sm ${
                    message.role === "user"
                      ? "ml-auto max-w-[90%] border-accent/30 bg-accent/10 text-ink"
                      : message.error
                        ? "border-danger/30 bg-danger/5 text-danger"
                        : "border-line bg-surface text-ink"
                  }`}
                >
                  <p className="mb-1 text-[10px] uppercase tracking-wider text-muted">{message.scopeLabel}</p>
                  <p className="whitespace-pre-wrap leading-relaxed">{message.content}</p>
                  {message.evidence && message.evidence.length > 0 ? (
                    <ul className="mt-2 flex flex-wrap gap-1.5 border-t border-line/60 pt-2">
                      {message.evidence.map((entry) => (
                        <li key={`${message.id}-${entry.href}-${entry.label}`}>
                          <Link
                            href={entry.href}
                            className="inline-block rounded-full border border-line bg-elevated px-2 py-0.5 text-[11px] font-medium text-accent hover:underline"
                          >
                            {entry.label}
                          </Link>
                        </li>
                      ))}
                    </ul>
                  ) : null}
                </article>
              ))}
              {pendingCount > 0 ? (
                <p className="text-xs text-muted" role="status">
                  Working on {pendingCount > 1 ? `${pendingCount} questions` : "your question"}...
                </p>
              ) : null}
            </div>

            <form
              className="flex items-end gap-2 border-t border-line px-4 py-3"
              onSubmit={(event) => {
                event.preventDefault();
                void ask(instruction);
              }}
            >
              <label className="sr-only" htmlFor="ask-argus-input">
                Ask Argus question
              </label>
              <textarea
                id="ask-argus-input"
                name="instruction"
                value={instruction}
                onChange={(event) => setInstruction(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === "Enter" && !event.shiftKey) {
                    event.preventDefault();
                    void ask(instruction);
                  }
                }}
                rows={2}
                placeholder="Ask about this page or record..."
                aria-label="Ask Argus question"
                className="min-h-[44px] flex-1 resize-none rounded-control border border-line bg-surface px-3 py-2 text-sm text-ink placeholder:text-muted focus:outline-none focus:ring-2 focus:ring-accent/40"
              />
              <button
                type="submit"
                aria-label="Send question"
                disabled={!instruction.trim()}
                className="inline-flex h-10 shrink-0 items-center gap-1.5 rounded-control bg-accent px-3 text-sm font-medium text-[color:rgb(var(--gold-ink))] disabled:opacity-50"
              >
                <Send size={14} aria-hidden />
                Ask
              </button>
            </form>
          </aside>
        </div>
      ) : null}
    </>
  );
}
