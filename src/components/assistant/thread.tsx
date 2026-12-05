import type { ReactNode } from "react";

/**
 * The conversation grows with its content. No inner scrollbar means the owner's
 * instruction is never clipped and every recorded result stays in context.
 */
export function AssistantThread({ children }: { children: ReactNode }) {
  return (
    <div role="region" aria-label="Assistant conversation">
      {children}
    </div>
  );
}
