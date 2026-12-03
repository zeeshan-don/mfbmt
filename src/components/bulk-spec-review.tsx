"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { Badge, Button, inputClass } from "@/components/ui";
import { formatQty } from "@/lib/format";
import {
  type FastenerSpec,
  type FastenerType,
} from "@/lib/fasteners/spec";
import {
  READINESS_LABELS,
  READINESS_TONE,
  evaluateFastenerReadiness,
  relevantSpecFields,
  specFieldValue,
  type SpecFieldKey,
  type SpecRequirement,
} from "@/lib/fasteners/requirements";
import {
  saveFieldUpdatesAction,
  confirmFastenerAction,
} from "@/app/actions/enquiries";

interface GridRow {
  id: string;
  lineNo: number;
  description: string;
  quantity: number;
  unit: string;
  spec: FastenerSpec;
  specSource: string;
  specConfirmedAt: Date | null;
  fastenerType: string | null;
  diameter: string | null;
  threadSeries: string | null;
  pitchMm: number | null;
  lengthMm: number | null;
  material: string | null;
  propertyClass: string | null;
  finish: string | null;
  standard: string | null;
}

interface BulkSpecReviewProps {
  enquiryId: string;
  rows: GridRow[];
  tz: string;
  profiles?: Array<{ id: string; name: string; family: string; valuesJson: string }>;
  canEdit: boolean;
}

function SpecCell({
  field,
  value,
  spec,
  isSelected,
  onCellChange,
}: {
  field: SpecRequirement;
  value: string | number | null;
  spec: FastenerSpec;
  isSelected: boolean;
  onCellChange: (value: string | number) => void;
}) {
  const missing = value == null || String(value).trim() === "";

  return (
    <td className={`border-t border-line bg-elevated/30 px-1.5 py-1 text-[11px] ${isSelected ? "bg-accent/10" : ""}`}>
      <div className="flex flex-col gap-0.5">
        {missing ? (
          <span className="inline-flex h-5 items-center rounded border border-warn/40 bg-warn/5 px-1 text-[10px] font-medium text-warn">
            missing
          </span>
        ) : (
          <input
            className={`${inputClass} h-5 bg-transparent py-0 text-[11px]`}
            value={value}
            readOnly={!isSelected}
            onChange={(e) => onCellChange(field.key === "pitchMm" || field.key === "lengthMm" ? Number(e.target.value) : e.target.value)}
          />
        )}
      </div>
    </td>
  );
}

function GridRowComponent({
  row,
  selectedIds,
  onToggleSelect,
  onCellChange,
}: {
  row: GridRow;
  selectedIds: Set<string>;
  onToggleSelect: () => void;
  onCellChange: (field: SpecFieldKey, value: string | number) => void;
}) {
  const spec = row.spec;
  const type = spec.type ?? (row.fastenerType as FastenerType | null);
  const fields = relevantSpecFields(type);
  const readiness = evaluateFastenerReadiness(spec);
  const isSelected = selectedIds.has(row.id);

  return (
    <tr className={`group border-t border-line bg-elevated/20 hover:bg-elevated/40 ${isSelected ? "bg-accent/10" : ""}`}>
      <td className="border-r border-line px-1.5 py-1">
        <input
          type="checkbox"
          checked={isSelected}
          onChange={onToggleSelect}
          className="h-3.5 w-3.5 rounded border-line bg-elevated accent-accent"
        />
      </td>
      <td className="border-r border-line px-1.5 py-1 text-[11px] font-medium text-muted">
        {row.lineNo}
      </td>
      <td className="border-r border-line px-1.5 py-1">
        <div className="max-w-[180px] truncate text-[11px]">
          {row.description}
        </div>
      </td>
      <td className="border-r border-line px-1.5 py-1 text-[11px] text-soft tabular">
        {formatQty(row.quantity)} {row.unit}
      </td>
      {fields.map((field) => {
        const value = specFieldValue(spec, field.key);
        return (
          <SpecCell
            key={field.key}
            field={field}
            value={value}
            spec={spec}
            isSelected={isSelected}
            onCellChange={(v) => onCellChange(field.key, v)}
          />
        );
      })}
      <td className="px-1.5 py-1">
        <Badge tone={READINESS_TONE[readiness.level]}>
          {READINESS_LABELS[readiness.level]}
        </Badge>
      </td>
    </tr>
  );
}

export function BulkSpecReview({
  enquiryId,
  rows,
  tz,
  profiles,
  canEdit,
}: BulkSpecReviewProps) {
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const [pendingChanges, setPendingChanges] = useState<Array<{ itemId: string; field: SpecFieldKey; value: string | number }>>([]);
  const [applyModal, setApplyModal] = useState<{
    field: SpecFieldKey;
    value: string | number;
    eligible: string[];
    skipped: Array<{ id: string; reason: string }>;
    count: number;
  } | null>(null);
  const [profilesModal, setProfilesModal] = useState<{ itemIds: string[] } | null>(null);
  const [saving, setSaving] = useState(false);
  const [lastSaved, setLastSaved] = useState<Date | null>(null);
  const gridRef = useRef<HTMLDivElement>(null);

  const toggleSelect = useCallback((id: string) => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }, []);

  const selectAll = useCallback(() => {
    setSelectedIds(new Set(rows.map((r) => r.id)));
  }, [rows]);

  const clearSelection = useCallback(() => {
    setSelectedIds(new Set());
  }, []);

  const handleCellChange = useCallback((itemId: string, field: SpecFieldKey, value: string | number) => {
    setPendingChanges((prev) => {
      const existing = prev.findIndex((c) => c.itemId === itemId && c.field === field);
      const next: Array<{ itemId: string; field: SpecFieldKey; value: string | number }> = [...prev];
      if (existing >= 0) {
        if (String(value) === "" || (typeof value === "number" && !Number.isFinite(value))) {
          next.splice(existing, 1);
        } else {
          next[existing] = { itemId, field, value };
        }
      } else if (String(value) !== "" && (typeof value !== "number" || Number.isFinite(value))) {
        next.push({ itemId, field, value });
      }
      return next;
    });
  }, []);

  const openBulkApply = useCallback((field: SpecFieldKey) => {
    if (selectedIds.size === 0) return;
    const sample = pendingChanges.find((c) => c.field === field && selectedIds.has(c.itemId));
    if (!sample) return;
    const value = sample.value;

    const eligible: string[] = [];
    const skipped: Array<{ id: string; reason: string }> = [];
    for (const row of rows) {
      if (!selectedIds.has(row.id)) continue;
      const spec = row.spec;
      const hasExisting = specFieldValue(spec, field) != null;
      const type = spec.type ?? (row.fastenerType as FastenerType | null);
      const applicableFields = type ? ["material", "propertyClass", "finish", "threadSeries", "pitchMm", "lengthMm", "standard"] : [];
      if (!applicableFields.includes(field)) {
        skipped.push({ id: row.id, reason: `Field "${field}" is not applicable to this product type.` });
        continue;
      }
      if (hasExisting) {
        skipped.push({ id: row.id, reason: "Already has a confirmed value; not overwritten." });
        continue;
      }
      eligible.push(row.id);
    }

    setApplyModal({ field, value, eligible, skipped, count: eligible.length });
  }, [selectedIds, pendingChanges, rows]);

  const handleApplySuggestions = useCallback(() => {
    if (selectedIds.size === 0) return;
    setSaving(true);
    // Submit to confirmFastenerAction via form - the selected IDs are added as hidden fields
    const formData = new FormData();
    formData.set("enquiryId", enquiryId);
    for (const id of Array.from(selectedIds)) {
      formData.append("itemId", id);
      formData.append("acceptField", "");
    }
    // Note: This is a client-side action trigger. We use fetch to call the server action.
    // But since we're in a Client Component, we can't directly call server actions.
    // Instead, we rely on the parent to provide a form that we submit to.
    // For now, we'll use a workaround: create a temporary form and submit it.
    const form = document.createElement("form");
    form.method = "POST";
    form.action = "";
    for (const id of Array.from(selectedIds)) {
      const input1 = document.createElement("input");
      input1.type = "hidden";
      input1.name = "itemId";
      input1.value = id;
      form.appendChild(input1);
      const input2 = document.createElement("input");
      input2.type = "hidden";
      input2.name = "acceptField";
      input2.value = "";
      form.appendChild(input2);
    }
    const input3 = document.createElement("input");
    input3.type = "hidden";
    input3.name = "enquiryId";
    input3.value = enquiryId;
    form.appendChild(input3);
    document.body.appendChild(form);
    form.submit();
    setSaving(false);
    // Don't clear selection or set lastSaved here - the server will redirect
  }, [selectedIds, enquiryId]);

  const handleSave = useCallback(() => {
    if (pendingChanges.length === 0) return;
    setSaving(true);
    const form = document.createElement("form");
    form.method = "POST";
    form.action = "";
    const input1 = document.createElement("input");
    input1.type = "hidden";
    input1.name = "enquiryId";
    input1.value = enquiryId;
    form.appendChild(input1);
    const input2 = document.createElement("input");
    input2.type = "hidden";
    input2.name = "updates";
    input2.value = JSON.stringify(pendingChanges);
    form.appendChild(input2);
    document.body.appendChild(form);
    form.submit();
    setSaving(false);
    // Don't clear pendingChanges here - the server will redirect
  }, [pendingChanges, enquiryId]);

  const confirmBulkApply = useCallback(() => {
    if (!applyModal) return;
    const { field, value, eligible } = applyModal;
    setSaving(true);
    const form = document.createElement("form");
    form.method = "POST";
    form.action = "";
    const input1 = document.createElement("input");
    input1.type = "hidden";
    input1.name = "enquiryId";
    input1.value = enquiryId;
    form.appendChild(input1);
    for (const id of eligible) {
      const input2 = document.createElement("input");
      input2.type = "hidden";
      input2.name = "itemId";
      input2.value = id;
      form.appendChild(input2);
    }
    const input3 = document.createElement("input");
    input3.type = "hidden";
    input3.name = "field";
    input3.value = field;
    form.appendChild(input3);
    const input4 = document.createElement("input");
    input4.type = "hidden";
    input4.name = "value";
    input4.value = String(value);
    form.appendChild(input4);
    document.body.appendChild(form);
    form.submit();
    setSaving(false);
  }, [applyModal, enquiryId]);

  const handleSelectProfile = useCallback((profileId: string) => {
    if (!profilesModal) return;
    setSaving(true);
    const form = document.createElement("form");
    form.method = "POST";
    form.action = "";
    const input1 = document.createElement("input");
    input1.type = "hidden";
    input1.name = "enquiryId";
    input1.value = enquiryId;
    form.appendChild(input1);
    for (const id of profilesModal.itemIds) {
      const input2 = document.createElement("input");
      input2.type = "hidden";
      input2.name = "itemId";
      input2.value = id;
      form.appendChild(input2);
    }
    const input3 = document.createElement("input");
    input3.type = "hidden";
    input3.name = "profileId";
    input3.value = profileId;
    form.appendChild(input3);
    document.body.appendChild(form);
    form.submit();
    setProfilesModal(null);
    setSaving(false);
  }, [profilesModal, enquiryId]);

  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === "ArrowDown" || e.key === "ArrowUp") {
        const rows = gridRef.current?.querySelectorAll("tbody tr") ?? [];
        const current = (e.target as HTMLElement).closest("tr");
        if (!current) return;
        const idx = Array.from(rows).indexOf(current);
        const nextIdx = e.key === "ArrowDown" ? Math.min(idx + 1, rows.length - 1) : Math.max(idx - 1, 0);
        const nextRow = rows[nextIdx] as HTMLTableRowElement;
        if (nextRow) {
          const input = nextRow.querySelector("input") as HTMLInputElement;
          input?.focus();
        }
      }
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, []);

  const selectedCount = selectedIds.size;
  const hasPending = pendingChanges.length > 0;

  return (
    <div className="space-y-3">
      {" "}
      {/* Toolbar */}
      <div className="flex flex-wrap items-center gap-2">
        <div className="flex items-center gap-1">
          <input
            type="checkbox"
            checked={selectedCount === rows.length && rows.length > 0}
            onChange={selectAll}
            className="h-3.5 w-3.5 rounded border-line bg-elevated accent-accent"
          />
          <span className="text-[11px] text-muted">All ({rows.length})</span>
        </div>
        <Button
          size="sm"
          variant="ghost"
          onClick={clearSelection}
          disabled={selectedCount === 0}
        >
          Clear ({selectedCount} selected)
        </Button>

        {selectedCount > 0 ? (
          <>
            <span className="text-[11px] text-muted">·</span>
            <Button
              size="sm"
              variant="ghost"
              onClick={() => setProfilesModal({ itemIds: Array.from(selectedIds) })}
            >
              Apply profile…
            </Button>
            <Button
              size="sm"
              variant="ghost"
              onClick={() => openBulkApply("material")}
              disabled={!pendingChanges.some((c) => c.field === "material")}
            >
              Apply material
            </Button>
            <Button
              size="sm"
              variant="ghost"
              onClick={() => openBulkApply("propertyClass")}
              disabled={!pendingChanges.some((c) => c.field === "propertyClass")}
            >
              Apply grade
            </Button>
            <Button
              size="sm"
              variant="ghost"
              onClick={() => openBulkApply("finish")}
              disabled={!pendingChanges.some((c) => c.field === "finish")}
            >
              Apply finish
            </Button>
            <Button
              size="sm"
              variant="ghost"
              onClick={() => openBulkApply("pitchMm")}
              disabled={!pendingChanges.some((c) => c.field === "pitchMm")}
            >
              Apply pitch
            </Button>
          </>
        ) : null}

        <span className="ml-auto text-[11px] text-muted">
          {hasPending && <span className="text-accent font-medium">{pendingChanges.length} change{pendingChanges.length !== 1 ? "s" : ""} pending</span>}
          {lastSaved ? ` · saved ${formatQty(1)} ${tz}` : ""}
        </span>
      </div>

      {/* Bulk apply confirmation modal */}
      {applyModal ? (
        <div className="rounded-control border border-line bg-elevated p-3 space-y-2">
          <p className="text-[11px] font-medium">
            Apply <span className="text-ink">{String(applyModal.value)}</span> to{" "}
            <span className="text-ink">{applyModal.count}</span> selected line{applyModal.count !== 1 ? "s" : ""}?
          </p>
          {applyModal.skipped.length > 0 ? (
            <ul className="space-y-0.5 text-[10px] text-muted">
              {applyModal.skipped.map((s) => (
                <li key={s.id}>Skipped {s.id}: {s.reason}</li>
              ))}
            </ul>
          ) : null}
          <div className="flex gap-2">
            <Button size="sm" variant="ghost" onClick={() => setApplyModal(null)}>
              Cancel
            </Button>
            <Button size="sm" variant="primary" onClick={confirmBulkApply} disabled={saving}>
              {saving ? "Applying…" : "Apply to selected"}
            </Button>
          </div>
        </div>
      ) : null}

      {/* Profiles modal */}
      {profilesModal && profiles ? (
        <div className="rounded-control border border-line bg-elevated p-3 space-y-2">
          <p className="text-[11px] font-medium">
            Apply a saved specification profile to {profilesModal.itemIds.length} selected lines
          </p>
          <div className="max-h-40 overflow-auto space-y-1">
            {profiles
              .filter((p) => ["bolt", "screw", "threadedRod"].includes(p.family))
              .map((profile) => {
                const values = JSON.parse(profile.valuesJson) as Record<string, unknown>;
                return (
                  <div
                    key={profile.id}
                    className="flex items-center justify-between gap-2 rounded border border-line bg-elevated/50 px-2 py-1.5"
                  >
                    <div>
                      <p className="text-[11px] font-medium">{profile.name}</p>
                      <p className="text-[9px] text-muted">
                        {profile.family} · {Object.keys(values).length} field{Object.keys(values).length !== 1 ? "s" : ""}
                      </p>
                    </div>
                    <Button
                      size="sm"
                      variant="ghost"
                      onClick={() => handleSelectProfile(profile.id)}
                      disabled={saving}
                    >
                      {saving ? "Applying…" : "Apply"}
                    </Button>
                  </div>
                );
              })}
          </div>
          <Button size="sm" variant="ghost" onClick={() => setProfilesModal(null)}>
            Close
          </Button>
        </div>
      ) : null}

      {/* Editable grid */}
      <div className="rounded-control border border-line overflow-x-auto" ref={gridRef}>
        <table className="w-full text-[11px]">
          <thead className="sticky top-0 z-10 bg-elevated border-b border-line">
            <tr>
              <th className="w-8 px-1.5 py-1 text-left text-[10px] font-medium uppercase tracking-wide text-muted">
                {" "}
              </th>
              <th className="w-8 px-1.5 py-1 text-left text-[10px] font-medium uppercase tracking-wide text-muted">
                #
              </th>
              <th className="px-1.5 py-1 text-left text-[10px] font-medium uppercase tracking-wide text-muted">
                Description
              </th>
              <th className="w-24 px-1.5 py-1 text-right text-[10px] font-medium uppercase tracking-wide text-muted">
                Qty
              </th>
              <th className="px-1.5 py-1 text-center text-[10px] font-medium uppercase tracking-wide text-muted">
                Specification
              </th>
              <th className="w-24 px-1.5 py-1 text-center text-[10px] font-medium uppercase tracking-wide text-muted">
                Status
              </th>
            </tr>
          </thead>
          <tbody>
            {rows.map((row) => (
              <GridRowComponent
                key={row.id}
                row={row}
                selectedIds={selectedIds}
                onToggleSelect={() => toggleSelect(row.id)}
                onCellChange={(field, value) => handleCellChange(row.id, field, value)}
              />
            ))}
          </tbody>
        </table>
      </div>

      {/* Action bar */}
      <div className="flex flex-wrap items-center gap-2">
        <form action={saveFieldUpdatesAction} className="flex gap-2">
          <input type="hidden" name="enquiryId" value={enquiryId} />
          <input type="hidden" name="updates" value={JSON.stringify(pendingChanges)} />
          <Button
            size="sm"
            variant="primary"
            type="submit"
            disabled={!hasPending || saving}
          >
            {saving ? "Saving…" : `Save ${pendingChanges.length} change${pendingChanges.length !== 1 ? "s" : ""}`}
          </Button>
        </form>
        <form action={confirmFastenerAction} className="flex gap-2">
          <input type="hidden" name="enquiryId" value={enquiryId} />
          {selectedIds.size > 0 && (
            <>
              {Array.from(selectedIds).map((id) => (
                <input key={id} type="hidden" name="itemId" value={id} />
              ))}
              {Array.from(selectedIds).map((id) => (
                <input key={`${id}-accept`} type="hidden" name="acceptField" value="" />
              ))}
            </>
          )}
          <Button
            size="sm"
            variant="ghost"
            type="submit"
            disabled={selectedCount === 0 || saving}
          >
            Accept all suggestions ({selectedCount})
          </Button>
        </form>
      </div>
    </div>
  );
}
