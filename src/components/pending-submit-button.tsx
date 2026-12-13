"use client";

import { useFormStatus } from "react-dom";
import { Button } from "@/components/ui";
import type { ComponentProps } from "react";

type ButtonProps = ComponentProps<typeof Button>;

export function PendingSubmitButton({ pendingLabel, children, disabled, ...props }: ButtonProps & { pendingLabel: string }) {
  const { pending } = useFormStatus();
  const isPending = pending || Boolean(disabled);
  return (
    <Button {...props} type={props.type ?? "submit"} disabled={isPending} aria-busy={isPending}>
      {pending ? <span className="inline-flex items-center gap-2"><span className="h-3.5 w-3.5 animate-spin rounded-full border-2 border-current border-t-transparent" aria-hidden />{pendingLabel}</span> : children}
    </Button>
  );
}
