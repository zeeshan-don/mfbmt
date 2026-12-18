"use client";

import { useEffect, useRef, useState } from "react";
import { useFormStatus } from "react-dom";
import {
  ArrowUp,
  ArrowUpRight,
  BarChart3,
  ClipboardCheck,
  FileText,
  Loader2,
  PackageSearch,
  Truck,
  Users,
  type LucideIcon,
} from "lucide-react";
import { sendAssistantMessageAction } from "@/app/actions/assistant";
import { AssistantThinkingLoader } from "./thinking-loader";

type ComposerVariant = "landing" | "conversation";

function SendButton({ disabled, variant }: { disabled: boolean; variant: ComposerVariant }) {
  const { pending } = useFormStatus();
  return (
    <button
      type="submit"
      disabled={disabled || pending}
      aria-label={pending ? "Sending instruction" : "Send instruction"}
      title={pending ? "Sending instruction" : "Send instruction"}
      className={
        variant === "landing"
          ? "assistant-send grid h-10 w-10 place-items-center rounded-full text-white"
          : "assistant-send grid h-9 w-9 place-items-center rounded-full text-white"
      }
    >
      {pending ? (
        <Loader2 size={17} className="animate-spin" aria-hidden />
      ) : (
        <ArrowUp size={18} strokeWidth={2.2} aria-hidden />
      )}
    </button>
  );
}

export function AssistantComposer({
  conversationId,
  unavailable,
  variant = "conversation",
  placeholder,
  readOnly = false,
  scope,
}: {
  conversationId?: string;
  unavailable: boolean;
  variant?: ComposerVariant;
  placeholder: string;
  readOnly?: boolean;
  scope?: { path?: string | null; recordId?: string | null; tab?: string | null };
}) {
  const [value, setValue] = useState("");
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const formRef = useRef<HTMLFormElement>(null);

  useEffect(() => {
    const field = textareaRef.current;
    if (!field) return;
    field.style.height = "auto";
    field.style.height = `${Math.min(field.scrollHeight, 220)}px`;
  }, [value]);

  const id = `assistant-instruction-${variant}`;
  const empty = value.trim().length === 0;

  return (
    <form ref={formRef} action={sendAssistantMessageAction} className="w-full">
      {conversationId ? <input type="hidden" name="conversationId" value={conversationId} /> : null}
      {readOnly ? <input type="hidden" name="readOnly" value="1" /> : null}
      {scope?.path ? <input type="hidden" name="scopePath" value={scope.path} /> : null}
      {scope?.recordId ? <input type="hidden" name="scopeRecord" value={scope.recordId} /> : null}
      {scope?.tab ? <input type="hidden" name="scopeTab" value={scope.tab} /> : null}
      <div
        className={
          variant === "landing"
            ? "assistant-composer relative"
            : "assistant-composer assistant-composer--compact relative"
        }
      >
        <AssistantThinkingLoader />
        <label htmlFor={id} className="sr-only">
          Instruction
        </label>
        <textarea
          ref={textareaRef}
          id={id}
          name="instruction"
          required
          maxLength={4000}
          rows={1}
          value={value}
          onChange={(event) => setValue(event.target.value)}
          onKeyDown={(event) => {
            if (event.key !== "Enter" || event.shiftKey || event.nativeEvent.isComposing) return;
            event.preventDefault();
            if (!empty && !unavailable) formRef.current?.requestSubmit();
          }}
          placeholder={placeholder}
          className="block max-h-[220px] min-h-[3.4rem] w-full resize-none bg-transparent px-5 pb-14 pt-4 text-[15px] leading-7 text-ink transition-[height] duration-150 placeholder:text-muted/80 focus:outline-none sm:text-base sm:leading-7"
        />
        <div className="pointer-events-none absolute inset-x-4 bottom-3 flex items-end justify-between gap-3">
          <p className="hidden text-[11px] leading-5 text-muted sm:block">
            {unavailable ? "The planner is not connected" : "Enter to send · Shift + Enter for a new line"}
          </p>
          <div className="pointer-events-auto ml-auto flex items-center gap-2.5">
            {value.length > 3600 ? (
              <span className="text-[10px] text-muted tabular" aria-live="polite">
                {value.length}/4000
              </span>
            ) : null}
            <SendButton variant={variant} disabled={unavailable || empty} />
          </div>
        </div>
      </div>
    </form>
  );
}

const SUGGESTIONS: { label: string; instruction: string; icon: LucideIcon }[] = [
  {
    label: "Review today's business",
    instruction:
      "Review today's business and tell me what needs my attention, including the records I should act on.",
    icon: ClipboardCheck,
  },
  {
    label: "Find products with insufficient stock",
    instruction: "Find all products with stock below 100 and show me the affected warehouses.",
    icon: PackageSearch,
  },
  {
    label: "Prepare quotations for pending RFQs",
    instruction:
      "Review today's RFQs, source the lines we cannot fulfil from stock, and prepare quotations for the eligible ones. Give me the summary.",
    icon: FileText,
  },
  {
    label: "Find suppliers for unavailable products",
    instruction:
      "Find the products we cannot fulfil from stock and compare supplier offers for them.",
    icon: Truck,
  },
  {
    label: "Show overdue customer follow-ups",
    instruction: "Show me overdue customer follow-ups and outstanding customer balances.",
    icon: Users,
  },
  {
    label: "Generate this month's sales report",
    instruction:
      "Generate this month's sales report, including quotations, orders and outstanding balances.",
    icon: BarChart3,
  },
];

function SuggestionRow({
  label,
  icon: Icon,
  disabled,
}: {
  label: string;
  icon: LucideIcon;
  disabled: boolean;
}) {
  const { pending } = useFormStatus();
  return (
    <button
      type="submit"
      disabled={disabled || pending}
      className="group flex w-full items-center gap-3 rounded-control px-3 py-2.5 text-left text-[13px] text-soft transition-colors hover:bg-elevated/70 hover:text-ink disabled:cursor-not-allowed disabled:opacity-50"
    >
      <Icon size={15} aria-hidden className="shrink-0 text-muted transition-colors group-hover:text-accent" />
      <span className="min-w-0 flex-1 truncate">{label}</span>
      {pending ? (
        <Loader2 size={13} className="animate-spin text-muted" aria-hidden />
      ) : (
        <ArrowUpRight
          size={13}
          aria-hidden
          className="shrink-0 text-muted/0 transition-all group-hover:text-muted"
        />
      )}
    </button>
  );
}

export function AssistantSuggestions({
  conversationId,
  unavailable,
}: {
  conversationId?: string;
  unavailable: boolean;
}) {
  return (
    <div className="mt-5">
      <p className="px-3 text-[10px] font-medium uppercase tracking-[0.18em] text-muted/80">
        Or start with
      </p>
      <div className="mt-1.5 flex flex-col">
        {SUGGESTIONS.map((suggestion) => (
          <form key={suggestion.label} action={sendAssistantMessageAction}>
            {conversationId ? (
              <input type="hidden" name="conversationId" value={conversationId} />
            ) : null}
            <input type="hidden" name="instruction" value={suggestion.instruction} />
            <SuggestionRow
              label={suggestion.label}
              icon={suggestion.icon}
              disabled={unavailable}
            />
          </form>
        ))}
      </div>
    </div>
  );
}
