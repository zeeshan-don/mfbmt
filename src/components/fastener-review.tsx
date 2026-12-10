import { Badge, Button, inputClass } from "@/components/ui";
import { confirmFastenerAction } from "@/app/actions/enquiries";
import { formatDate } from "@/lib/format";
import {
  FASTENER_TYPE_LABELS,
  FINISH_LABELS,
  THREAD_LABELS,
  type FastenerSpec,
} from "@/lib/fasteners/spec";
import {
  READINESS_LABELS,
  READINESS_TONE,
  evaluateFastenerReadiness,
  relevantSpecFields,
  specFieldValue,
  suggestFastenerValues,
  type SpecFieldKey,
  type SpecRequirement,
} from "@/lib/fasteners/requirements";

const TEXT_FIELDS: Partial<Record<SpecFieldKey, string>> = {
  diameter: "M10 / 3/8",
  material: "Carbon steel / SS316",
  propertyClass: "8.8 / A2-70",
  standard: "ISO 4017",
};

function FieldInput({ spec, field }: { spec: FastenerSpec; field: SpecRequirement }) {
  const value = specFieldValue(spec, field.key) ?? "";
  if (field.key === "type") {
    return (
      <select name="fastenerType" defaultValue={spec.type ?? ""} className={`${inputClass} mt-1`}>
        <option value="">Choose the product type</option>
        {Object.entries(FASTENER_TYPE_LABELS).map(([key, label]) => (
          <option key={key} value={key}>
            {label}
          </option>
        ))}
      </select>
    );
  }
  if (field.key === "threadSeries") {
    return (
      <select name="threadSeries" defaultValue={spec.threadSeries ?? ""} className={`${inputClass} mt-1`}>
        <option value="">Choose the thread system</option>
        {Object.entries(THREAD_LABELS)
          .filter(([key]) => key !== "UNKNOWN")
          .map(([key, label]) => (
            <option key={key} value={key}>
              {label}
            </option>
          ))}
      </select>
    );
  }
  if (field.key === "finish") {
    return (
      <select name="finish" defaultValue={spec.finish ?? ""} className={`${inputClass} mt-1`}>
        <option value="">Choose the finish</option>
        {Object.entries(FINISH_LABELS).map(([key, label]) => (
          <option key={key} value={key}>
            {label}
          </option>
        ))}
      </select>
    );
  }
  if (field.key === "pitchMm" || field.key === "lengthMm") {
    return (
      <input
        name={field.key}
        defaultValue={value}
        inputMode="decimal"
        className={`${inputClass} mt-1 tabular`}
      />
    );
  }
  return (
    <input
      name={field.key === "diameter" ? "fastenerDiameter" : field.key}
      defaultValue={value}
      placeholder={TEXT_FIELDS[field.key]}
      className={`${inputClass} mt-1`}
    />
  );
}

/**
 * Product-specific review for a fastener line. Only the fields that matter for
 * this product family are shown: a threaded rod never asks for a pipe pressure
 * rating or schedule. Suggestions stay clearly separate from confirmed values.
 */
export function FastenerReview({
  enquiryId,
  itemId,
  description,
  quantity,
  unit,
  spec,
  specSource,
  specConfirmedAt,
  tz,
}: {
  enquiryId: string;
  itemId: string;
  description: string;
  quantity: number | null;
  unit: string | null;
  spec: FastenerSpec;
  specSource: string;
  specConfirmedAt: Date | null;
  tz: string;
}) {
  const readiness = evaluateFastenerReadiness(spec);
  const suggestions = suggestFastenerValues(spec);
  const fields = relevantSpecFields(spec.type);
  const history = [...(spec.history ?? [])].slice(-6).reverse();

  return (
    <div className="mt-2 rounded-control border border-line bg-elevated/50 px-2.5 py-2">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="text-[10px] font-medium uppercase tracking-wide text-muted">
          {fields.find((field) => field.key === "type") ? "Fastener specification" : "Specification"}
          {" · "}
          {specSource === "MANUAL" ? "confirmed with the customer" : specSource === "SUPPLIER_CONFIRMED" ? "supplier confirmed" : "read from the request"}
          {specConfirmedAt ? ` · ${formatDate(specConfirmedAt, tz)}` : ""}
        </p>
        <Badge tone={READINESS_TONE[readiness.level]}>{READINESS_LABELS[readiness.level]}</Badge>
      </div>

      <div className="mt-1.5 flex flex-wrap gap-1">
        {fields.map((field) => {
          const value = specFieldValue(spec, field.key);
          const provenance = spec.provenance?.[field.key];
          const confirmed = provenance?.status === "CONFIRMED";
          return (
            <span
              key={field.key}
              className={`rounded border px-1.5 py-0.5 text-[10px] ${
                value
                  ? confirmed
                    ? "border-ok/40 bg-ok/5 text-soft"
                    : "border-line text-soft"
                  : "border-warn/40 bg-warn/5 text-warn"
              }`}
            >
              {field.label}: {value ?? "missing"}
              {value ? (confirmed ? " · confirmed" : " · from the request") : ""}
            </span>
          );
        })}
      </div>

      <p className="mt-1 text-[11px] text-soft">{readiness.plainLanguage}</p>

      {readiness.purchaseMissing.length > 0 ? (
        <ul className="mt-1.5 space-y-0.5 text-[11px] text-muted">
          {readiness.purchaseMissing.map((field) => (
            <li key={field.key}>
              <span className="font-medium text-ink">{field.label}:</span> {field.why}
            </li>
          ))}
        </ul>
      ) : null}

      {suggestions.length > 0 ? (
        <div className="mt-2 rounded border border-dashed border-accent/30 bg-accent/5 px-2 py-1.5">
          <p className="text-[10px] font-medium uppercase tracking-wide text-accent">
            MFBMT suggestions · not confirmed
          </p>
          <ul className="mt-1 space-y-1">
            {suggestions.map((suggestion) => (
              <li key={suggestion.field} className="flex flex-wrap items-center justify-between gap-2">
                <span className="text-[11px] text-soft">
                  <span className="font-medium text-ink">{suggestion.label}:</span> {suggestion.value} — {suggestion.reason}
                </span>
                <form action={confirmFastenerAction}>
                  <input type="hidden" name="itemId" value={itemId} />
                  <input type="hidden" name="enquiryId" value={enquiryId} />
                  <input type="hidden" name="acceptField" value={suggestion.field} />
                  <Button size="sm" variant="ghost">
                    Use this value
                  </Button>
                </form>
              </li>
            ))}
          </ul>
        </div>
      ) : null}

      <details className="mt-2">
        <summary className="cursor-pointer text-[11px] font-medium text-soft hover:text-ink">
          Confirm or correct these details
        </summary>
        <form action={confirmFastenerAction} className="mt-2 space-y-2">
          <input type="hidden" name="itemId" value={itemId} />
          <input type="hidden" name="enquiryId" value={enquiryId} />
          <div className="grid gap-2 sm:grid-cols-2">
            <label className="block text-xs text-soft">
              Description
              <input name="description" defaultValue={description} className={`${inputClass} mt-1`} />
            </label>
            <label className="block text-xs text-soft">
              Quantity
              <input
                name="quantity"
                defaultValue={String(quantity ?? "")}
                className={`${inputClass} mt-1 tabular`}
                inputMode="decimal"
              />
            </label>
            {fields.map((field) => (
              <label key={field.key} className="block text-xs text-soft">
                {field.label}
                <FieldInput spec={spec} field={field} />
              </label>
            ))}
          </div>
          <p className="text-[11px] text-muted">Unit: {unit ?? "to confirm"}. Only these fields apply to this product.</p>
          <label className="flex items-start gap-2 text-xs text-soft">
            <input type="checkbox" name="customerConfirmed" value="1" className="mt-0.5" />
            The customer confirmed or corrected these details. Leave this unticked for a suggestion.
          </label>
          <Button size="sm" variant="primary">
            Record the customer&apos;s confirmation
          </Button>
        </form>
      </details>

      {history.length > 0 ? (
        <details className="mt-1.5">
          <summary className="cursor-pointer text-[11px] text-muted hover:text-ink">
            Confirmation history ({spec.history?.length ?? 0})
          </summary>
          <ul className="mt-1 space-y-0.5 text-[11px] text-muted">
            {history.map((entry, index) => (
              <li key={`${entry.at}-${entry.field}-${index}`}>
                {formatDate(new Date(entry.at), tz)} · {entry.actor} · {entry.action.replaceAll("_", " ").toLowerCase()}{" "}
                {entry.field}: {entry.value ?? "cleared"}
                {entry.previousValue ? ` (was ${entry.previousValue})` : ""}
              </li>
            ))}
          </ul>
        </details>
      ) : null}
    </div>
  );
}
