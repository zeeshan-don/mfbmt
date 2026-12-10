"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Badge, Button, inputClass } from "@/components/ui";
import { formatDateTime, formatQty } from "@/lib/format";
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
  acceptSuggestionsAction,
  applyProfileAction,
  bulkApplyAction,
  saveFieldUpdatesAction,
} from "@/app/actions/enquiries";

interface GridRow {
  id: string;
  lineNo: number;
  description: string;
  quantity: number | null;
  unit: string | null;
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

type PendingChange = { itemId: string; field: SpecFieldKey; value: string | number };

const NUMERIC_FIELDS: SpecFieldKey[] = ["pitchMm", "lengthMm"];

function rowType(row: GridRow): FastenerType | null {
  return row.spec.type ?? (row.fastenerType as FastenerType | null);
}

function pendingKey(itemId: string, field: SpecFieldKey): string {
  return `${itemId}:${field}`;
}

function SpecCell({
  field,
  value,
  applicable,
  editable,
  isSelected,
  onCellChange,
}: {
  field: SpecRequirement;
  value: string | number | null;
  applicable: boolean;
  editable: boolean;
  isSelected: boolean;
  onCellChange: (value: string) => void;
}) {
  if (!applicable) {
    return (
      <td
        className={`border-t border-line px-1.5 py-1 text-center text-[10px] text-muted ${isSelected ? "bg-accent/10" : ""}`}
        title={`${field.label} does not apply to this product type.`}
      >
        —
      </td>
    );
  }

  const missing = value == null || String(value).trim() === "";

  return (
    <td className={`border-t border-line px-1.5 py-1 ${isSelected ? "bg-accent/10" : ""}`}>
      {missing && editable ? (
        <input
          className={`${inputClass} h-6 min-w-[76px] border-warn/50 bg-transparent py-0 text-[11px] placeholder:text-warn/70`}
          value={value ?? ""}
          placeholder="missing"
          inputMode={NUMERIC_FIELDS.includes(field.key) ? "decimal" : "text"}
          onChange={(event) => onCellChange(event.target.value)}
        />
      ) : missing ? (
        <span className="inline-flex h-5 items-center rounded border border-warn/40 bg-warn/5 px-1 text-[10px] font-medium text-warn">
          missing
        </span>
      ) : (
        <span
          className="block truncate text-[11px] text-soft"
          title={`${field.label}: ${value}. Correct a recorded value in the line's own specification panel.`}
        >
          {value}
        </span>
      )}
    </td>
  );
}

function GridRowComponent({
  row,
  columns,
  pendingMap,
  selectedIds,
  onToggleSelect,
  onCellChange,
  canEdit,
  tz,
}: {
  row: GridRow;
  columns: SpecRequirement[];
  pendingMap: Map<string, string | number>;
  selectedIds: Set<string>;
  onToggleSelect: () => void;
  onCellChange: (field: SpecFieldKey, value: string) => void;
  canEdit: boolean;
  tz: string;
}) {
  const spec = row.spec;
  const applicable = useMemo(() => new Set(relevantSpecFields(rowType(row)).map((field) => field.key)), [row]);
  const readiness = evaluateFastenerReadiness(spec);
  const isSelected = selectedIds.has(row.id);

  return (
    <tr className={`group border-t border-line bg-elevated/20 hover:bg-elevated/40 ${isSelected ? "bg-accent/10" : ""}`}>
      <td className="border-r border-line px-1.5 py-1">
        <input
          type="checkbox"
          checked={isSelected}
          onChange={onToggleSelect}
          aria-label={`Select line ${row.lineNo}`}
          className="h-3.5 w-3.5 rounded border-line bg-elevated accent-accent"
        />
      </td>
      <td className="border-r border-line px-1.5 py-1 text-[11px] font-medium text-muted">
        {row.lineNo}
      </td>
      <td className="border-r border-line px-1.5 py-1">
        <div className="max-w-[180px] truncate text-[11px]" title={row.description}>
          {row.description}
        </div>
      </td>
      <td className="border-r border-line px-1.5 py-1 text-[11px] text-soft tabular">
        {formatQty(row.quantity, row.unit)}
      </td>
      {columns.map((field) => {
        const savedValue = specFieldValue(spec, field.key);
        const pendingValue = pendingMap.get(pendingKey(row.id, field.key));
        const value = pendingValue !== undefined ? pendingValue : savedValue;
        const isApplicable = applicable.has(field.key);
        return (
          <SpecCell
            key={field.key}
            field={field}
            value={value}
            applicable={isApplicable}
            editable={canEdit && isApplicable && savedValue == null}
            isSelected={isSelected}
            onCellChange={(next) => onCellChange(field.key, next)}
          />
        );
      })}
      <td className="px-1.5 py-1">
        <Badge tone={READINESS_TONE[readiness.level]}>
          {READINESS_LABELS[readiness.level]}
        </Badge>
        {row.specConfirmedAt ? (
          <span className="mt-0.5 block text-[9px] text-muted">
            {formatDateTime(row.specConfirmedAt, tz)}
          </span>
        ) : null}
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
  const [pendingChanges, setPendingChanges] = useState<PendingChange[]>([]);
  const [applyModal, setApplyModal] = useState<{
    field: SpecFieldKey;
    value: string | number;
    eligible: string[];
    skipped: Array<{ id: string; reason: string }>;
    count: number;
  } | null>(null);
  const [profilesModal, setProfilesModal] = useState<{ itemIds: string[] } | null>(null);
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
    setSelectedIds(new Set(rows.map((row) => row.id)));
  }, [rows]);

  const clearSelection = useCallback(() => {
    setSelectedIds(new Set());
  }, []);

  const handleCellChange = useCallback((itemId: string, field: SpecFieldKey, raw: string) => {
    // Numeric cells accept only a decimal number; anything else is discarded so a
    // typo can never be saved as NaN.
    const value: string | number = NUMERIC_FIELDS.includes(field)
      ? raw.replace(/[^\d.]/g, "")
      : raw;

    setPendingChanges((prev) => {
      const existing = prev.findIndex((change) => change.itemId === itemId && change.field === field);
      const next: PendingChange[] = [...prev];
      if (String(value).trim() === "") {
        if (existing >= 0) next.splice(existing, 1);
      } else if (existing >= 0) {
        next[existing] = { itemId, field, value };
      } else {
        next.push({ itemId, field, value });
      }
      return next;
    });
  }, []);

  const lineOrder = useMemo(() => new Map(rows.map((row) => [row.id, row.lineNo])), [rows]);
  const lineLabel = useCallback((id: string) => `line ${lineOrder.get(id) ?? id}`, [lineOrder]);

  // One column set for the whole table: rows of different product types show a
  // dash where a field does not apply, so headings always match their cells.
  const columns = useMemo(() => {
    const seen = new Map<SpecFieldKey, SpecRequirement>();
    for (const row of rows) {
      for (const field of relevantSpecFields(rowType(row))) {
        if (!seen.has(field.key)) seen.set(field.key, field);
      }
    }
    return [...seen.values()];
  }, [rows]);

  const pendingMap = useMemo(() => {
    const map = new Map<string, string | number>();
    for (const change of pendingChanges) {
      map.set(pendingKey(change.itemId, change.field), change.value);
    }
    return map;
  }, [pendingChanges]);

  const openBulkApply = useCallback(
    (field: SpecFieldKey) => {
      if (selectedIds.size === 0) return;
      const sample = pendingChanges.find((change) => change.field === field && selectedIds.has(change.itemId));
      if (!sample) return;
      const value = sample.value;

      const eligible: string[] = [];
      const skipped: Array<{ id: string; reason: string }> = [];
      for (const row of rows) {
        if (!selectedIds.has(row.id)) continue;
        const hasExisting = specFieldValue(row.spec, field) != null;
        const type = rowType(row);
        const applicableFields = type
          ? ["material", "propertyClass", "finish", "threadSeries", "pitchMm", "lengthMm", "standard"]
          : [];
        if (!applicableFields.includes(field)) {
          skipped.push({ id: row.id, reason: `Field "${field}" is not applicable to this product type.` });
          continue;
        }
        if (hasExisting) {
          skipped.push({ id: row.id, reason: "Already has a recorded value; not overwritten." });
          continue;
        }
        eligible.push(row.id);
      }

      setApplyModal({ field, value, eligible, skipped, count: eligible.length });
    },
    [selectedIds, pendingChanges, rows],
  );

  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
      const target = event.target as HTMLElement | null;
      if (!target || !gridRef.current?.contains(target)) return;
      // Leave the caret alone while someone is typing in a cell.
      if (target instanceof HTMLInputElement && target.type !== "checkbox") return;
      if (target instanceof HTMLTextAreaElement || target instanceof HTMLSelectElement) return;
      const rowElements = gridRef.current.querySelectorAll("tbody tr");
      const current = target.closest("tr");
      if (!current) return;
      const index = Array.from(rowElements).indexOf(current);
      const nextIndex = event.key === "ArrowDown" ? Math.min(index + 1, rowElements.length - 1) : Math.max(index - 1, 0);
      const nextRow = rowElements[nextIndex] as HTMLTableRowElement | undefined;
      if (nextRow) {
        event.preventDefault();
        (nextRow.querySelector("input") as HTMLInputElement | null)?.focus();
      }
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, []);

  const selectedCount = selectedIds.size;
  const hasPending = pendingChanges.length > 0;
  const selectedList = Array.from(selectedIds);

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center gap-2">
        <div className="flex items-center gap-1">
          <input
            type="checkbox"
            checked={selectedCount === rows.length && rows.length > 0}
            onChange={selectedCount === rows.length && rows.length > 0 ? clearSelection : selectAll}
            aria-label="Select all lines"
            className="h-3.5 w-3.5 rounded border-line bg-elevated accent-accent"
          />
          <span className="text-[11px] text-muted">All ({rows.length})</span>
        </div>
        <Button size="sm" variant="ghost" onClick={clearSelection} disabled={selectedCount === 0}>
          Clear ({selectedCount} selected)
        </Button>

        {selectedCount > 0 ? (
          <>
            <span className="text-[11px] text-muted">·</span>
            <Button
              size="sm"
              variant="ghost"
              onClick={() => setProfilesModal({ itemIds: selectedList })}
            >
              Apply profile…
            </Button>
            {(["material", "propertyClass", "finish", "pitchMm"] as SpecFieldKey[]).map((field) => (
              <Button
                key={field}
                size="sm"
                variant="ghost"
                onClick={() => openBulkApply(field)}
                disabled={!pendingChanges.some((change) => change.field === field && selectedIds.has(change.itemId))}
                title={
                  pendingChanges.some((change) => change.field === field && selectedIds.has(change.itemId))
                    ? "Copy this typed value to every selected line that is missing it."
                    : "Type a value into this column on a selected line first."
                }
              >
                Apply {field === "propertyClass" ? "grade" : field === "pitchMm" ? "pitch" : field}
              </Button>
            ))}
          </>
        ) : null}

        {hasPending ? (
          <span className="ml-auto text-[11px] font-medium text-accent">
            {pendingChanges.length} change{pendingChanges.length === 1 ? "" : "s"} pending
          </span>
        ) : null}
      </div>

      <p className="text-[11px] text-muted">
        Tick a line, type into any cell marked <span className="text-warn">missing</span>, then save. A recorded
        value is never overwritten here — correct it in that line&apos;s own specification panel.
      </p>

      {applyModal ? (
        <div className="space-y-2 rounded-control border border-line bg-elevated p-3">
          <p className="text-[11px] font-medium">
            Apply <span className="text-ink">{String(applyModal.value)}</span> to{" "}
            <span className="text-ink">{applyModal.count}</span> selected line{applyModal.count === 1 ? "" : "s"}?
          </p>
          {applyModal.skipped.length > 0 ? (
            <ul className="space-y-0.5 text-[10px] text-muted">
              {applyModal.skipped.map((entry) => (
                <li key={entry.id}>
                  Skipped {lineLabel(entry.id)}: {entry.reason}
                </li>
              ))}
            </ul>
          ) : null}
          <form action={bulkApplyAction} className="flex gap-2">
            <input type="hidden" name="enquiryId" value={enquiryId} />
            <input type="hidden" name="field" value={applyModal.field} />
            <input type="hidden" name="value" value={String(applyModal.value)} />
            {applyModal.eligible.map((id) => (
              <input key={id} type="hidden" name="itemId" value={id} />
            ))}
            <Button size="sm" variant="ghost" type="button" onClick={() => setApplyModal(null)}>
              Cancel
            </Button>
            <Button size="sm" variant="primary" type="submit" disabled={applyModal.eligible.length === 0}>
              Apply to selected
            </Button>
          </form>
        </div>
      ) : null}

      {profilesModal && profiles ? (
        <div className="space-y-2 rounded-control border border-line bg-elevated p-3">
          <p className="text-[11px] font-medium">
            Apply a saved specification profile to {profilesModal.itemIds.length} selected line
            {profilesModal.itemIds.length === 1 ? "" : "s"}
          </p>
          <div className="max-h-40 space-y-1 overflow-auto">
            {profiles
              .filter((profile) => ["bolt", "screw", "threadedRod"].includes(profile.family))
              .map((profile) => {
                const values = JSON.parse(profile.valuesJson) as Record<string, unknown>;
                return (
                  <form
                    key={profile.id}
                    action={applyProfileAction}
                    className="flex items-center justify-between gap-2 rounded border border-line bg-elevated/50 px-2 py-1.5"
                  >
                    <input type="hidden" name="enquiryId" value={enquiryId} />
                    <input type="hidden" name="profileId" value={profile.id} />
                    {profilesModal.itemIds.map((id) => (
                      <input key={id} type="hidden" name="itemId" value={id} />
                    ))}
                    <div>
                      <p className="text-[11px] font-medium">{profile.name}</p>
                      <p className="text-[9px] text-muted">
                        {profile.family} · {Object.keys(values).length} field
                        {Object.keys(values).length === 1 ? "" : "s"}
                      </p>
                    </div>
                    <Button size="sm" variant="ghost" type="submit">
                      Apply
                    </Button>
                  </form>
                );
              })}
          </div>
          <Button size="sm" variant="ghost" type="button" onClick={() => setProfilesModal(null)}>
            Close
          </Button>
        </div>
      ) : null}

      <div className="overflow-x-auto rounded-control border border-line" ref={gridRef}>
        <table className="w-full text-[11px]">
          <thead className="sticky top-0 z-10 border-b border-line bg-elevated">
            <tr>
              <th className="w-8 px-1.5 py-1 text-left text-[10px] font-medium uppercase tracking-wide text-muted">
                <span className="sr-only">Select</span>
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
              {columns.map((field) => (
                <th
                  key={field.key}
                  className="px-1.5 py-1 text-left text-[10px] font-medium uppercase tracking-wide text-muted"
                >
                  {field.label}
                </th>
              ))}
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
                columns={columns}
                pendingMap={pendingMap}
                selectedIds={selectedIds}
                onToggleSelect={() => toggleSelect(row.id)}
                onCellChange={(field, value) => handleCellChange(row.id, field, value)}
                canEdit={canEdit}
                tz={tz}
              />
            ))}
          </tbody>
        </table>
      </div>

      <div className="flex flex-wrap items-center gap-2">
        <form action={saveFieldUpdatesAction} className="flex gap-2">
          <input type="hidden" name="enquiryId" value={enquiryId} />
          <input type="hidden" name="updates" value={JSON.stringify(pendingChanges)} />
          <Button size="sm" variant="primary" type="submit" disabled={!hasPending}>
            Save {pendingChanges.length} change{pendingChanges.length === 1 ? "" : "s"}
          </Button>
        </form>
        <form action={acceptSuggestionsAction} className="flex gap-2">
          <input type="hidden" name="enquiryId" value={enquiryId} />
          {selectedList.map((id) => (
            <input key={id} type="hidden" name="itemId" value={id} />
          ))}
          <Button size="sm" variant="ghost" type="submit" disabled={selectedCount === 0}>
            Accept suggestions ({selectedCount})
          </Button>
        </form>
      </div>
    </div>
  );
}
