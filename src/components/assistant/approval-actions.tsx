"use client";

import { useFormStatus } from "react-dom";
import { Check, X } from "lucide-react";
import { Button } from "@/components/ui";
import { HexNutSpinner } from "./thinking-loader";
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
        <HexNutSpinner label="Running" />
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
        <HexNutSpinner label="Cancelling" />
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
