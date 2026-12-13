"use client";

import { useEffect, useRef, useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { recordDecisionAction } from "@/app/actions/procurementReview";
import { Button } from "@/components/ui";

export function ProcurementDecisionActions({ packageId }: { packageId: string }) {
  const router = useRouter();
  const [active, setActive] = useState<string | null>(null);
  const [pending, startTransition] = useTransition();
  const [state, setState] = useState<{ status: "idle" | "success" | "error"; message: string }>({
    status: "idle",
    message: "",
  });
  const statusRef = useRef<HTMLParagraphElement>(null);

  useEffect(() => {
    if (state.status !== "idle") statusRef.current?.focus();
  }, [state.status]);

  function decide(decision: "approve" | "clarify") {
    if (pending) return;
    setActive(decision);
    setState({ status: "idle", message: "" });
    startTransition(async () => {
      try {
        const formData = new FormData();
        formData.set("packageId", packageId);
        formData.set("decision", decision);
        await recordDecisionAction(formData);
        setState({
          status: "success",
          message: decision === "approve" ? "Decision approved." : "Clarification requested.",
        });
        router.refresh();
      } catch (error) {
        setState({
          status: "error",
          message:
            error instanceof Error && error.message
              ? `Could not save the decision. ${error.message}`
              : "Could not save the decision.",
        });
      } finally {
        setActive(null);
      }
    });
  }

  return (
    <div className="mt-3 space-y-2">
      <div className="flex flex-wrap gap-2">
        <Button
          type="button"
          size="sm"
          variant="primary"
          disabled={pending}
          aria-busy={pending}
          onClick={() => decide("approve")}
        >
          {pending && active === "approve" ? "Approving…" : "Approve"}
        </Button>
        <Button
          type="button"
          size="sm"
          variant="secondary"
          disabled={pending}
          aria-busy={pending}
          onClick={() => decide("clarify")}
        >
          {pending && active === "clarify" ? "Requesting clarification…" : "Request clarification"}
        </Button>
      </div>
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
