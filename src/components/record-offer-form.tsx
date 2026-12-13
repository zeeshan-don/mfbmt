"use client";

import { useRef, useState, useTransition } from "react";
import { recordBuyerOfferAction } from "@/app/actions/procurementReview";
import { Badge, Button, Notice, inputClass } from "@/components/ui";
import { AgentField, agentFieldClass } from "@/components/agent-workspace";

type Enquiry = { id: string; publicRef: string; customerName: string | null };

export function RecordOfferForm({ enquiries }: { enquiries: readonly Enquiry[] }) {
  const formRef = useRef<HTMLFormElement>(null);
  const [pending, startTransition] = useTransition();
  const [state, setState] = useState<{ status: "idle" | "pending" | "success" | "error"; message: string }>({
    status: "idle",
    message: "",
  });

  function submit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!formRef.current) return;
    setState({ status: "pending", message: "" });
    startTransition(async () => {
      try {
        await recordBuyerOfferAction(new FormData(formRef.current!));
        setState({ status: "success", message: "Buyer offer recorded." });
        formRef.current?.reset();
      } catch (error) {
        setState({
          status: "error",
          message: error instanceof Error && error.message ? `Could not record the offer. ${error.message}` : "Could not record the offer.",
        });
      }
    });
  }

  return (
    <form ref={formRef} onSubmit={submit} className="grid gap-x-4 gap-y-3.5 px-5 py-5 sm:grid-cols-2 sm:px-6">
      <AgentField label="Purchase" className="sm:col-span-2">
        <select name="enquiryId" className={agentFieldClass} required>
          <option value="">Select a purchase</option>
          {enquiries.map((enquiry) => (
            <option key={enquiry.id} value={enquiry.id}>
              {enquiry.publicRef} · {enquiry.customerName || "Unnamed purchase"}
            </option>
          ))}
        </select>
      </AgentField>
      <AgentField label="Supplier name" className="sm:col-span-2">
        <input name="supplierName" className={agentFieldClass} required />
      </AgentField>
      <AgentField label="Price">
        <input name="price" type="number" step="any" className={agentFieldClass} />
      </AgentField>
      <AgentField label="Currency">
        <input name="currency" className={agentFieldClass} defaultValue="AED" />
      </AgentField>
      <AgentField label="Quantity">
        <input name="quantity" type="number" step="any" className={agentFieldClass} />
      </AgentField>
      <AgentField label="Unit">
        <input name="quantityUnit" className={agentFieldClass} />
      </AgentField>
      <AgentField label="Scope" className="sm:col-span-2">
        <input name="scope" className={agentFieldClass} />
      </AgentField>
      <AgentField label="Price basis" className="sm:col-span-2">
        <select name="priceBasis" className={agentFieldClass} defaultValue="">
          <option value="">Not stated — keep unknown</option>
          <option value="DELIVERED">Delivered — price includes delivery</option>
          <option value="EX_WORKS">Ex-works — delivery is extra</option>
        </select>
      </AgentField>
      <AgentField label="Evidence or note" className="sm:col-span-2">
        <input name="evidence" className={agentFieldClass} />
      </AgentField>
      <label className="flex items-start gap-2.5 rounded-lg border border-line bg-elevated px-3 py-3 text-xs leading-relaxed text-soft sm:col-span-2">
        <input type="checkbox" name="verbal" className="mt-0.5 h-4 w-4 shrink-0 accent-accent" />
        <span>
          <span className="block font-semibold text-ink">Recorded verbal offer</span>Awaiting written confirmation from the supplier
        </span>
      </label>
      {state.status === "success" ? <Notice tone="ok">{state.message}</Notice> : null}
      {state.status === "error" ? <Notice tone="danger">{state.message}</Notice> : null}
      <div className="border-t border-line pt-4 sm:col-span-2">
        <Button type="submit" variant="primary" disabled={pending} aria-busy={pending}>
          {pending ? "Recording offer…" : "Record offer"}
        </Button>
      </div>
    </form>
  );
}
