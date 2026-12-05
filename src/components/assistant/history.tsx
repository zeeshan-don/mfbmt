"use client";

import { useEffect, useRef, useState } from "react";
import Link from "next/link";
import { ChevronDown, History, Plus } from "lucide-react";
import { formatDateTime } from "@/lib/format";
import { newAssistantConversationAction } from "@/app/actions/assistant";

/** Discreet conversation history; the assistant stays the focus of the page. */
export function AssistantHistory({
  conversations,
  selectedId,
  timeZone,
}: {
  conversations: { id: string; title: string; lastMessageAt: Date }[];
  selectedId: string | null;
  timeZone?: string;
}) {
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: PointerEvent) => {
      if (!rootRef.current?.contains(event.target as Node)) setOpen(false);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") setOpen(false);
    };
    document.addEventListener("pointerdown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [open]);

  return (
    <div ref={rootRef} className="relative">
      <button
        type="button"
        aria-label="Conversation history"
        aria-expanded={open}
        aria-haspopup="menu"
        onClick={() => setOpen((value) => !value)}
        className="flex h-8 items-center gap-1.5 rounded-control px-2.5 text-[11px] font-medium text-soft transition-colors hover:bg-elevated hover:text-ink"
      >
        <History size={14} aria-hidden />
        <span className="hidden sm:inline">History</span>
        <ChevronDown
          size={12}
          aria-hidden
          className={`text-muted transition-transform duration-200 ${open ? "rotate-180" : ""}`}
        />
      </button>

      {open ? (
        <div className="animate-fade absolute right-0 z-30 mt-2 w-[min(20rem,calc(100vw-2rem))] overflow-hidden rounded-card border border-line bg-surface shadow-[0_30px_80px_-30px_rgba(0,0,0,0.9)]">
          <div className="flex items-center justify-between gap-3 border-b border-line/70 px-3.5 py-2.5">
            <p className="text-[10px] font-medium uppercase tracking-[0.16em] text-muted">
              Conversations
            </p>
            <form action={newAssistantConversationAction}>
              <button
                type="submit"
                className="inline-flex items-center gap-1 rounded-control px-1.5 py-1 text-[11px] font-medium text-soft transition-colors hover:bg-elevated hover:text-ink"
              >
                <Plus size={12} aria-hidden /> New
              </button>
            </form>
          </div>
          {conversations.length === 0 ? (
            <p className="px-3.5 py-6 text-xs text-muted">No conversations yet.</p>
          ) : (
            <nav
              aria-label="Assistant conversations"
              className="assistant-scroll max-h-80 overflow-y-auto py-1"
            >
              {conversations.map((row) => {
                const active = row.id === selectedId;
                return (
                  <Link
                    key={row.id}
                    href={`/assistant?c=${row.id}`}
                    aria-current={active ? "page" : undefined}
                    onClick={() => setOpen(false)}
                    className={
                      active
                        ? "block border-l-2 border-accent bg-elevated/80 px-3.5 py-2.5"
                        : "block border-l-2 border-transparent px-3.5 py-2.5 transition-colors hover:bg-elevated/60"
                    }
                  >
                    <span className="block truncate text-[13px] font-medium text-ink">
                      {row.title}
                    </span>
                    <span className="mt-0.5 block text-[10px] text-muted">
                      {formatDateTime(row.lastMessageAt, timeZone)}
                    </span>
                  </Link>
                );
              })}
            </nav>
          )}
        </div>
      ) : null}
    </div>
  );
}
