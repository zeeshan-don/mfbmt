"use client";

import { useFormStatus } from "react-dom";
import { Sparkles } from "lucide-react";

export function AssistantThinkingLoader() {
  const { pending } = useFormStatus();
  if (!pending) return null;

  return (
    <div
      role="status"
      aria-live="polite"
      aria-label="Orchestrator is thinking"
      className="assistant-thinking pointer-events-none absolute inset-0 z-20 flex flex-col items-center justify-center gap-3 rounded-[1.4rem] bg-surface/70 backdrop-blur-md"
    >
      <div className="thinking-cube" aria-hidden>
        <div className="thinking-cube__face thinking-cube__face--front" />
        <div className="thinking-cube__face thinking-cube__face--back" />
        <div className="thinking-cube__face thinking-cube__face--right" />
        <div className="thinking-cube__face thinking-cube__face--left" />
        <div className="thinking-cube__face thinking-cube__face--top" />
        <div className="thinking-cube__face thinking-cube__face--bottom" />
      </div>
      <p className="flex items-center gap-1.5 text-[12px] font-medium tracking-wide text-soft">
        <Sparkles size={12} className="text-accent" aria-hidden />
        <span>Orchestrator is thinking</span>
        <span className="thinking-dots" aria-hidden>
          <span>.</span>
          <span>.</span>
          <span>.</span>
        </span>
      </p>
    </div>
  );
}