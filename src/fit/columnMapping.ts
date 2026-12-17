// How a data file's columns map onto a model: which is the time axis, which
// are observed quantities, which set a steady-state condition's parameters.
// Pure functions over a plain mapping, shared by the single-file fit and the
// datasets of a joint fit.

import type { ModelBuilderBase } from "../index";
import type { ParsedCsv } from "./csvParse";
import type { FitConditionMapping, FitTargetMapping } from "./types";

export type ColumnMapping = {
  /** Time course / protocol only. */
  timeColumn?: string;
  targets: FitTargetMapping[];
  /** Steady states only: columns whose per-row values set a parameter. */
  conditionColumns: FitConditionMapping[];
};

export type CandidateTarget = { key: string; kind: "state" | "derived" };

/** What a column can be fit against: state variables and derived quantities. */
export function candidateTargets(model: ModelBuilderBase): CandidateTarget[] {
  return [
    ...model.getNames().map((key) => ({ key, kind: "state" as const })),
    ...[...model.sortDependencies(), ...model.sortReadoutDependencies()].map(
      (key) => ({ key, kind: "derived" as const }),
    ),
  ];
}

/** The parameters a condition column can set (no NN block scales). */
export function conditionParameters(model: ModelBuilderBase): string[] {
  const scales = model.nnBlockScaleParameterNames();
  return [...model.parameters.keys()].filter((id) => !scales.has(id));
}

/**
 * Maps every column by its header (an id or a display name, ignoring case),
 * the first one where several match a quantity.
 * A `timeColumn` already chosen is kept; parameter columns only count for
 * steady states, since a time course has no per-row parameter values.
 */
export function autoMapColumns(
  csv: ParsedCsv,
  model: ModelBuilderBase,
  steadyState: boolean,
  timeColumn?: string,
): ColumnMapping {
  const time = steadyState
    ? undefined
    : (timeColumn ??
      csv.headers.find((h) => /^t(ime)?$/i.test(h)) ??
      csv.headers[0]);
  const candidates = candidateTargets(model);
  const parameters = steadyState ? conditionParameters(model) : [];
  const displayNames = model.getDisplayNames();
  const matches = (key: string, header: string) =>
    key.toLowerCase() === header.toLowerCase() ||
    (displayNames.get(key) ?? "").toLowerCase() === header.toLowerCase();
  const targets: FitTargetMapping[] = [];
  const conditionColumns: FitConditionMapping[] = [];
  for (const header of csv.headers) {
    if (header === time) continue;
    const match = candidates.find(({ key }) => matches(key, header));
    if (match) {
      if (targets.some((t) => t.key === match.key)) continue;
      targets.push({ column: header, key: match.key, kind: match.kind });
      continue;
    }
    const parameter = parameters.find((id) => matches(id, header));
    if (parameter && !conditionColumns.some((c) => c.parameter === parameter))
      conditionColumns.push({ column: header, parameter });
  }
  return { timeColumn: time, targets, conditionColumns };
}

/**
 * `column` observes `target`. A quantity is mapped from one column at a time:
 * whichever other column had it is unmapped, rather than silently duplicating
 * its residual rows.
 */
export function mapTarget<M extends ColumnMapping>(
  mapping: M,
  column: string,
  target: CandidateTarget,
): M {
  return {
    ...mapping,
    targets: [
      ...mapping.targets.filter(
        (t) => t.column !== column && t.key !== target.key,
      ),
      { column, key: target.key, kind: target.kind },
    ],
    conditionColumns: mapping.conditionColumns.filter(
      (c) => c.column !== column,
    ),
  };
}

/** `column` sets `parameter` per row (one column per parameter). */
export function mapCondition<M extends ColumnMapping>(
  mapping: M,
  column: string,
  parameter: string,
): M {
  return {
    ...mapping,
    targets: mapping.targets.filter((t) => t.column !== column),
    conditionColumns: [
      ...mapping.conditionColumns.filter(
        (c) => c.column !== column && c.parameter !== parameter,
      ),
      { column, parameter },
    ],
  };
}

export function unmapColumn<M extends ColumnMapping>(
  mapping: M,
  column: string,
): M {
  return {
    ...mapping,
    targets: mapping.targets.filter((t) => t.column !== column),
    conditionColumns: mapping.conditionColumns.filter(
      (c) => c.column !== column,
    ),
  };
}
