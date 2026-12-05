"use client";

import { useFormStatus } from "react-dom";
import { Check, Loader2, X } from "lucide-react";
import { Button } from "@/components/ui";
import {
  cancelAssistantActionAction,
  confirmAssistantActionAction,
} from "@/app/actions/assistant";

function ConfirmButton() {
  const { pending } = useFormStatus();
  return (
    <Button
      type="submit"
      size="sm"
      variant="primary"
      className="assistant-confirm"
      disabled={pending}
    >
      {pending ? (
        <Loader2 size={14} className="animate-spin" aria-hidden />
      ) : (
        <Check size={14} aria-hidden />
      )}
      {pending ? "Running…" : "Confirm and run"}
    </Button>
  );
}

function CancelButton() {
  const { pending } = useFormStatus();
  return (
    <Button type="submit" size="sm" variant="ghost" disabled={pending}>
      {pending ? (
        <Loader2 size={14} className="animate-spin" aria-hidden />
      ) : (
        <X size={14} aria-hidden />
      )}
      {pending ? "Cancelling…" : "Cancel"}
    </Button>
  );
}

export function AssistantApprovalActions({ actionId }: { actionId: string }) {
  return (
    <div className="mt-3 flex flex-wrap gap-2">
      <form action={confirmAssistantActionAction}>
        <input type="hidden" name="pendingActionId" value={actionId} />
        <ConfirmButton />
      </form>
      <form action={cancelAssistantActionAction}>
        <input type="hidden" name="pendingActionId" value={actionId} />
        <CancelButton />
      </form>
    </div>
  );
}
