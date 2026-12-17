import Papa from "papaparse";

/** A parsed CSV/TSV file: header names in file order, plus each column's
 * values pre-coerced to numbers (empty and other non-numeric cells become NaN — the caller
 * decides whether that's acceptable for a given column). */
export interface ParsedCsv {
  headers: string[];
  columns: Record<string, number[]>;
  /** Row count (equal length for every column). */
  rowCount: number;
}

/** Header given to an unnamed column — e.g. the index pandas' `to_csv()`
 * writes with an empty header, which would otherwise be a falsy, invisible
 * column name. */
export const UNNAMED_COLUMN = "(index)";

/** An empty cell is a missing value, not `Number("")`'s 0. */
function toNumber(cell: string | undefined): number {
  return cell === undefined || cell.trim() === "" ? NaN : Number(cell);
}

/** Parses a CSV/TSV file (delimiter auto-detected) with a header row.
 * Rejects on a fundamentally malformed file (e.g. no header row detected). */
export function parseCsvFile(file: File | string): Promise<ParsedCsv> {
  return new Promise((resolve, reject) => {
    Papa.parse<Record<string, string>>(file, {
      header: true,
      dynamicTyping: false,
      skipEmptyLines: true,
      transformHeader: (header) =>
        header.trim() === "" ? UNNAMED_COLUMN : header,
      complete: (results) => {
        const headers = results.meta.fields ?? [];
        if (headers.length === 0) {
          reject(new Error("No header row found in the uploaded file."));
          return;
        }
        const columns: Record<string, number[]> = {};
        for (const header of headers) {
          columns[header] = results.data.map((row) => toNumber(row[header]));
        }
        resolve({ headers, columns, rowCount: results.data.length });
      },
      error: (err: Error) => reject(err),
    });
  });
}
