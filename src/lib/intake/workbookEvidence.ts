import type { Cell } from "exceljs";

export type WorkbookCell = {
  address: string;
  value: string | number | boolean | null;
  formula?: string;
  mergedFrom?: string;
  hidden?: boolean;
};

export type WorkbookRow = {
  rowNumber: number;
  hidden?: boolean;
  cells: Record<number, WorkbookCell>;
};

export function captureWorkbookCell(cell: Cell, display: string): WorkbookCell {
  const raw = cell.value;
  const formula = cell.formula;
  const value = formula ? cell.result : raw;
  return {
    address: cell.address,
    value: typeof value === "number" || typeof value === "boolean" || typeof value === "string"
      ? value
      : formula ? null : display || null,
    ...(formula ? { formula } : {}),
    ...(cell.isMerged && cell.master.address !== cell.address ? { mergedFrom: cell.master.address } : {}),
    ...(cell.worksheet.getColumn(cell.col).hidden ? { hidden: true } : {}),
  };
}
