"use client";

import { useRef, useTransition } from "react";
import { Button, inputClass } from "@/components/ui";

interface PriceSaveFormProps {
  action: (formData: FormData) => void | Promise<void>;
  quotationId: string;
  itemId: string;
  quotationVersion?:number;
  requiresReason?:boolean;
  approvalContentHash?:string;
  defaultValue: string | number | null;
}

export function PriceSaveForm({ action, quotationId, itemId, defaultValue,quotationVersion,requiresReason,approvalContentHash }: PriceSaveFormProps) {
  const [pending, startTransition] = useTransition();
  const lastValue = useRef<string>(String(defaultValue ?? ""));

  function submit(form: HTMLFormElement) {
    const input = form.elements.namedItem("unitPrice") as HTMLInputElement | null;
    const value = input?.value ?? "";
    if (value === lastValue.current&&!requiresReason) return;
    lastValue.current = value;
    startTransition(() => {
      action(new FormData(form));
    });
  }

  return (
    <form
      action={action}
      className="flex items-center justify-end gap-1"
      onSubmit={(e) => {
        e.preventDefault();
        submit(e.currentTarget);
      }}
    >
      <input type="hidden" name="quotationId" value={quotationId} />
      <input type="hidden" name="itemId" value={itemId} />
      {approvalContentHash&&<input type="hidden" name="approvalContentHash" value={approvalContentHash}/>}
      {quotationVersion!==undefined&&<input type="hidden" name="quotationVersion" value={quotationVersion}/>}
      {requiresReason&&<input name="reason" required maxLength={500} aria-label="Reason for selling price revision" placeholder="Reason" className={`${inputClass} h-8 w-28`}/>}
      <input
        name="unitPrice"
        defaultValue={defaultValue ?? ""}
        inputMode="decimal"
        aria-label="Selling price"
        className={`${inputClass} h-8 w-24 tabular`}
        onBlur={(e) => {
          const form = e.currentTarget.form;
          if (form&&!requiresReason) submit(form);
        }}
      />
      <Button size="sm" type="submit" disabled={pending}>
        {pending ? "…" : "Save"}
      </Button>
    </form>
  );
}
