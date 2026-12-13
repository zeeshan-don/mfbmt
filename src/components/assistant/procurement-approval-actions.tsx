"use client";

import { useEffect, useRef, useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { decideProcurementApprovalAction } from "@/app/actions/procurementReview";
import { Button } from "@/components/ui";

export function ProcurementApprovalActions({ approvalId }: { approvalId: string }) {
  const router = useRouter();
  const [pending, startTransition] = useTransition();
  const [state, setState] = useState<{ status: "idle" | "success" | "error"; message: string }>({
    status: "idle",
    message: "",
  });
  const statusRef = useRef<HTMLParagraphElement>(null);

  useEffect(() => {
    if (state.status !== "idle") statusRef.current?.focus();
  }, [state.status]);

  function approve() {
    if (pending) return;
    setState({ status: "idle", message: "" });
    startTransition(async () => {
      try {
        const formData = new FormData();
        formData.set("approvalId", approvalId);
        formData.set("decision", "APPROVED");
        await decideProcurementApprovalAction(formData);
        setState({ status: "success", message: "Counteroffer sent in the supplier thread." });
        router.refresh();
      } catch (error) {
        setState({
          status: "error",
          message:
            error instanceof Error && error.message
              ? `Could not send the counteroffer. ${error.message}`
              : "Could not send the counteroffer.",
        });
      }
    });
  }

  return (
    <div className="mt-3 space-y-2">
      <Button type="button" size="sm" variant="primary" disabled={pending} aria-busy={pending} onClick={approve}>
        {pending ? "Sending counteroffer…" : "Approve counteroffer"}
      </Button>
      {state.message ? (
        <p
          ref={statusRef}
          tabIndex={-1}
          role={state.status === "error" ? "alert" : "status"}
          className={`text-xs ${state.status === "error" ? "text-danger" : "text-ok"}`}
        >
          {state.message}
        </p>
      ) : null}
    </div>
  );
}
