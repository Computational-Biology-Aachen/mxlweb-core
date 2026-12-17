// Fitting several datasets together (ADR 0009 §2.7): each dataset lowers to
// one scenario per condition (a steady-state table has one condition per
// row), and `buildTreeFit` fits them all for one set of parameters. Pure
// functions over plain data; Fit.svelte holds the state.

import type { ModelBuilderBase } from "../index";
import {
  buildTreeFit,
  runValidation,
  treeFitPredictions,
  treeFitUnsupported,
  wasmExecutor,
  type Executor,
  type FitCondition,
  type PreRun,
  type RunTree,
  type Scenario,
  type TreeFitLayout,
  type ValidationModel,
} from "../analysis/index";
import { sameTime } from "../analysis/fitHost";
import type { TreeFitWire } from "../backends/wasm/treeFit";
import type { ProtocolStep } from "../pam";
import { candidateTargets } from "./columnMapping";
import type { ParsedCsv } from "./csvParse";
import type { FitSource } from "./curriculumRunner";
import { truncateProtocol, validateProtocol } from "./fitConfig";
import type {
  FitConditionMapping,
  FitDataKind,
  FitParameterConfig,
  FitTargetMapping,
} from "./types";

/**
 * An unrecorded run before the data's t = 0. Its own parameter values end
 * with it; what the dataset sets applies during it too, unless it sets the
 * same name.
 */
export type FitPreRun = {
  parameters?: Record<string, number>;
  /** Starting values of the pre-run (default: the model's). */
  initial?: Record<string, number>;
} & ({ kind: "steadyState" } | { kind: "duration"; duration: number });

/**
 * One dataset of a joint fit. Plain data (no functions, Maps or class
 * instances), so it can be stored; NaN cells of `csv` have no JSON form.
 */
export type FitDataset = {
  /** Unique among the fit's datasets. */
  id: string;
  name: string;
  kind: FitDataKind;
  csv?: ParsedCsv;
  /** Time course / protocol only. */
  timeColumn?: string;
  targets: FitTargetMapping[];
  /** Steady states only: the columns setting each row's parameters. */
  conditionColumns?: FitConditionMapping[];
  /** `protocol` only. */
  protocol?: ProtocolStep[];
  /** Parameter values of this dataset; they win over fitted ones. */
  parameters?: Record<string, number>;
  /** State at the data's t = 0, after the pre-run; the rest carries over. */
  initial?: Record<string, number>;
  preRun?: FitPreRun;
  /** Factor on the dataset's squared residuals (default 1). */
  weight?: number;
};

export type DatasetFit = {
  /** The datasets it was built from, in order. */
  datasets: FitDataset[];
  /** The model as it was when the fit was built. */
  model: ModelBuilderBase;
  /** Every condition's scenario (and its pre-run's), by id. */
  scenarios: Record<string, Scenario>;
  /** Per condition: its dataset's index and its scenario's id. */
  conditions: Array<{ dataset: number; scenario: string }>;
  /** The fitted parameters, in the order of the wire and of its results. */
  theta: string[];
  theta0: number[];
  /** Number of measured values. */
  nObservations: number;
  /** What the user should know about, though the fit runs. */
  notes: string[];
  ssTol: number;
  ssTMax: number;
  wire: TreeFitWire;
  layout: TreeFitLayout;
};

export type DatasetFitBuild =
  | { ok: true; fit: DatasetFit }
  | {
      ok: false;
      /** What is wrong with the fit as a whole. */
      error?: string;
      /** What is wrong with a dataset, by its id. */
      errors: Record<string, string>;
    };

/** The fit's tolerances, as the flat fit's. */
const RTOL = 1e-8;
const ATOL = 1e-10;
/** Intervals of a dense curve; a protocol has as many per step. */
const CURVE_INTERVALS = 200;

const nonEmpty = <T extends object>(o: T | undefined) =>
  o && Object.keys(o).length > 0 ? o : undefined;

/**
 * The residual scale of every observed quantity: its largest measured
 * magnitude over all datasets, so one quantity has one scale whichever
 * dataset it is from.
 */
export function pooledScales(datasets: FitDataset[]): Record<string, number> {
  const scales: Record<string, number> = {};
  for (const { csv, targets } of datasets) {
    for (const { column, key } of targets) {
      for (const v of csv?.columns[column] ?? []) {
        if (Number.isFinite(v))
          scales[key] = Math.max(scales[key] ?? 1e-12, Math.abs(v));
      }
    }
  }
  return scales;
}

/** Why `d` can't be fitted with `model`, or undefined. */
function datasetError(
  d: FitDataset,
  model: ModelBuilderBase,
): string | undefined {
  const { csv } = d;
  if (!csv) return "Upload a data file.";
  if (d.targets.length === 0) return "Map at least one column to the model.";
  const candidates = new Set(candidateTargets(model).map((c) => c.key));
  const parameters = new Set(model.getParameterNames());
  const variables = new Set(model.getNames());
  for (const [i, { column, key }] of d.targets.entries()) {
    const other = d.targets.findIndex((t) => t.key === key);
    if (other < i)
      return `"${key}" is mapped from two columns, "${d.targets[other].column}" and "${column}".`;
    if (!candidates.has(key))
      return `"${key}" is no longer a valid target — re-map column "${column}".`;
    if (!csv.columns[column]) return `The data has no column "${column}".`;
    if (!csv.columns[column].some(Number.isFinite))
      return `Column "${column}" has no numeric value.`;
  }
  const overrides: Array<[Record<string, number> | undefined, Set<string>]> = [
    [d.parameters, parameters],
    [d.preRun?.parameters, parameters],
    [d.initial, variables],
    [d.preRun?.initial, variables],
  ];
  for (const [table, known] of overrides) {
    for (const [name, value] of Object.entries(table ?? {})) {
      if (!known.has(name))
        return `The model has no ${known === parameters ? "parameter" : "variable"} "${name}".`;
      if (!Number.isFinite(value)) return `"${name}" needs a number.`;
    }
  }
  const { weight = 1, preRun } = d;
  if (!(Number.isFinite(weight) && weight > 0))
    return "The weight must be a positive number.";
  if (
    preRun?.kind === "duration" &&
    !(Number.isFinite(preRun.duration) && preRun.duration > 0)
  ) {
    return "The pre-run's duration must be a positive number.";
  }
  if (d.kind === "steadyState") {
    const conditions = d.conditionColumns ?? [];
    for (const { column, parameter } of conditions) {
      if (!parameters.has(parameter))
        return `"${parameter}" is not a model parameter — re-map column "${column}".`;
      if (!csv.columns[column]) return `The data has no column "${column}".`;
      if (!csv.columns[column].every(Number.isFinite))
        return `Condition column "${column}" has a non-numeric value.`;
    }
    // a single row may take its condition from the dataset's own values
    return conditions.length === 0 && csv.rowCount > 1
      ? "Map at least one column to a condition parameter — each row is one steady state."
      : undefined;
  }
  const time =
    d.timeColumn === undefined ? undefined : csv.columns[d.timeColumn];
  if (!time) return "Choose the time column.";
  if (!time.every(Number.isFinite))
    return `Column "${d.timeColumn}" has a non-numeric value.`;
  const sorted = time.toSorted((a, b) => a - b);
  if (sorted[0] < 0)
    return `The data starts at t=${sorted[0]}: measured time starts at 0, after the pre-run.`;
  if (sorted[sorted.length - 1] <= 0) return "The data has no time after 0.";
  if (d.kind !== "protocol") return undefined;
  // data at the protocol's end but for rounding isn't past it
  const end = d.protocol?.at(-1)?.t_end ?? 0;
  return validateProtocol(
    d.protocol,
    sorted.map((t) => (sameTime(t, end) ? end : t)),
    [...parameters],
  );
}

type Run = { name: string; scenario: Scenario; rows: number[] };

/** The recorded runs of `d`: one, or one per row of a steady-state table. */
function runsOf(d: FitDataset): Run[] {
  const csv = d.csv!;
  if (d.kind === "steadyState") {
    return Array.from({ length: csv.rowCount }, (_, row) => {
      const condition = Object.fromEntries(
        (d.conditionColumns ?? []).map((c) => [
          c.parameter,
          csv.columns[c.column][row],
        ]),
      );
      return {
        name: `${d.name}, row ${row + 1}`,
        scenario: {
          parameters: { ...d.parameters, ...condition },
          simulate: { kind: "steadyState" },
        },
        rows: [row],
      };
    });
  }
  const time = csv.columns[d.timeColumn!];
  const rows = time.map((_, row) => row);
  if (d.kind === "timeCourse") {
    return [
      {
        name: d.name,
        scenario: {
          parameters: { ...d.parameters },
          simulate: {
            kind: "timeCourse",
            tEval: [...new Set(time)].sort((a, b) => a - b),
          },
        },
        rows,
      },
    ];
  }
  let start = 0;
  const steps = truncateProtocol(d.protocol!, Math.max(...time)).flatMap(
    ({ t_end, ...set }) => {
      const duration = t_end - start;
      start = t_end;
      return { duration, set };
    },
  );
  return [
    {
      name: d.name,
      scenario: {
        parameters: { ...d.parameters },
        simulate: { kind: "protocol", steps },
      },
      rows,
    },
  ];
}

/**
 * The scenarios of one run. The dataset's initial values apply after the
 * pre-run, a scenario's `initial` before its `pre`: with a pre-run it is a
 * chain, a scenario holding the pre-run's final state and the run from there.
 */
function chainOf(
  id: string,
  holdId: string,
  d: FitDataset,
  run: Scenario,
): Record<string, Scenario> {
  const parameters = nonEmpty(run.parameters);
  const initial = nonEmpty(d.initial);
  const pre = d.preRun;
  if (!pre) {
    return {
      [id]: {
        ...(parameters ? { parameters } : {}),
        ...(initial ? { initial } : {}),
        simulate: run.simulate,
      },
    };
  }
  const preRun: PreRun = {
    ...(pre.kind === "steadyState"
      ? { kind: "steadyState" }
      : { kind: "timeCourse", tEval: [pre.duration] }),
    ...(nonEmpty(pre.parameters) ? { set: pre.parameters } : {}),
  };
  const preInitial = nonEmpty(pre.initial);
  return {
    // without `simulate`: it only hands its state on
    [holdId]: {
      ...(parameters ? { parameters } : {}),
      ...(preInitial ? { initial: preInitial } : {}),
      pre: [preRun],
    },
    [id]: {
      from: holdId,
      ...(initial ? { initial } : {}),
      simulate: run.simulate,
    },
  };
}

/**
 * Per phase of `d` (its pre-run, then its run or each protocol step of it),
 * the parameters the dataset sets there instead of the fit.
 */
function phasesOf(d: FitDataset, parameters: string[]): Array<Set<string>> {
  const preRun = d.preRun
    ? [new Set([...parameters, ...Object.keys(d.preRun.parameters ?? {})])]
    : [];
  if (d.kind !== "protocol") return [...preRun, new Set(parameters)];
  const held = new Set(parameters);
  const last = Math.max(...d.csv!.columns[d.timeColumn!]);
  return [
    ...preRun,
    ...truncateProtocol(d.protocol!, last).map((step) => {
      for (const k of Object.keys(step)) if (k !== "t_end") held.add(k);
      return new Set(held);
    }),
  ];
}

/**
 * The joint fit of `datasets`, each at its own conditions, for one set of
 * parameters; or what is wrong, per dataset where it is one dataset's.
 */
export function buildDatasetFit({
  model,
  datasets,
  fitParameters,
  ssTol = 1e-6,
  ssTMax = 1e6,
}: {
  model: ModelBuilderBase;
  datasets: FitDataset[];
  fitParameters: FitParameterConfig[];
  ssTol?: number;
  ssTMax?: number;
}): DatasetFitBuild {
  const fail = (error: string): DatasetFitBuild => ({
    ok: false,
    error,
    errors: {},
  });
  const unsupported = treeFitUnsupported(model);
  if (unsupported)
    return fail(`Several datasets can't be fitted together: ${unsupported}.`);
  if (datasets.length === 0) return fail("Add at least one dataset.");
  const known = new Set(model.getParameterNames());
  const fitted = fitParameters.filter((p) => p.fit && known.has(p.id));
  if (fitted.length === 0) return fail("Select at least one parameter to fit.");
  const errors: Record<string, string> = {};
  for (const d of datasets) {
    const error = datasetError(d, model);
    if (error) errors[d.id] = error;
  }
  if (Object.keys(errors).length > 0) return { ok: false, errors };

  const values = model.resolveParameters();
  const names = model.getParameterNames();
  const theta = fitted.map((p) => p.id);
  const theta0 = fitted.map(
    (p) => p.initialGuess ?? values[names.indexOf(p.id)],
  );
  const notPositive = fitted.filter((p, i) => p.logSpace && !(theta0[i] > 0));
  if (notPositive.length > 0) {
    return fail(
      `${notPositive.map((p) => p.id).join(", ")}: a parameter fitted in log-space needs an initial guess above 0.`,
    );
  }

  const base = model.clone();
  const scales = pooledScales(datasets);
  const scenarios: Record<string, Scenario> = {};
  const conditions: FitCondition[] = [];
  const at: DatasetFit["conditions"] = [];
  const setBy = new Map<string, string[]>(theta.map((k) => [k, []]));
  const free = new Set<string>();
  datasets.forEach((d, i) => {
    const csv = d.csv!;
    const weight = d.weight ?? 1;
    const runs = runsOf(d);
    for (const [r, run] of runs.entries()) {
      const many = runs.length > 1;
      const id = many ? `d${i}_${r}` : `d${i}`;
      // the id shows in a failed pre-run's message
      const hold = `pre-run ${i + 1}${many ? `.${r + 1}` : ""}`;
      Object.assign(scenarios, chainOf(id, hold, d, run.scenario));
      at.push({ dataset: i, scenario: id });
      conditions.push({
        name: run.name,
        model: base,
        scenario: id,
        scenarios,
        data: {
          time:
            d.kind === "steadyState"
              ? [0]
              : run.rows.map((row) => csv.columns[d.timeColumn!][row]),
          values: Object.fromEntries(
            d.targets.map((t) => [
              t.key,
              run.rows.map((row) => csv.columns[t.column][row]),
            ]),
          ),
          scale: Object.fromEntries(
            d.targets.map((t) => [t.key, scales[t.key] / Math.sqrt(weight)]),
          ),
        },
      });
    }
    const phases = phasesOf(d, [
      ...Object.keys(d.parameters ?? {}),
      ...(d.kind === "steadyState"
        ? (d.conditionColumns ?? []).map((c) => c.parameter)
        : []),
    ]);
    for (const k of theta) {
      if (phases.some((set) => set.has(k))) setBy.get(k)!.push(d.name);
      if (phases.some((set) => !set.has(k))) free.add(k);
    }
  });
  const fixed = theta.filter((k) => !free.has(k));
  if (fixed.length > 0) {
    return fail(
      `${fixed.join(", ")}: set by every dataset, so the fit can't change ${fixed.length === 1 ? "it" : "them"}. Stop fitting ${fixed.length === 1 ? "it" : "them"}.`,
    );
  }

  let built: ReturnType<typeof buildTreeFit>;
  try {
    built = buildTreeFit(conditions, {
      theta,
      theta0,
      log: fitted.map((p) => p.logSpace),
      solver: { method: "radau5", rtol: RTOL, atol: ATOL },
      ssTol,
      ssTMax,
      ssCriterion: "rhs",
    });
  } catch (e) {
    return fail(e instanceof Error ? e.message : String(e));
  }
  if (!built.ok) {
    for (const { index, condition, reason } of built.rejected) {
      const d = datasets[at[index].dataset];
      // a steady-state table names its first failing row
      errors[d.id] ??=
        condition === d.name ? reason : `${condition}: ${reason}`;
    }
    return { ok: false, errors };
  }
  return {
    ok: true,
    fit: {
      datasets,
      model: base,
      scenarios,
      conditions: at,
      theta,
      theta0,
      nObservations: built.wire.dataY.filter((v) => !Number.isNaN(v)).length,
      notes: [...setBy].flatMap(([k, by]) =>
        by.length > 0
          ? [
              `${k} is fitted, but ${by.join(", ")} ${by.length === 1 ? "sets" : "set"} it: the set value is used there.`,
            ]
          : [],
      ),
      ssTol,
      ssTMax,
      wire: built.wire,
      layout: built.layout,
    },
  };
}

/** How `runFitSource` starts `fit`: the wire stays, only its start moves. */
export function datasetFitSource(fit: DatasetFit): FitSource {
  return {
    tStart: 0,
    // no curriculum: every stage covers all the data
    tEnd: Infinity,
    init: (theta0, settings) => ({
      ...fit.wire,
      layout: "tree",
      theta0,
      targetResidualNorm: settings.targetResidualNorm,
      progressUpdateInterval: settings.progressUpdateInterval,
    }),
  };
}

/**
 * What to say on which dataset when the model fails at the start values in
 * the tree's node `failedNode`, by dataset id. A failing pre-run looks like
 * a failure of the first dataset run from it, so the ones sharing it are
 * named too.
 */
export function startFailures(
  fit: DatasetFit,
  failedNode: number,
): Record<string, string> {
  const { parent } = fit.wire;
  const users = fit.conditions.map((c, i) => ({
    ...fit.datasets[c.dataset],
    node: fit.layout.conditions[i].node!,
  }));
  const first = users.find((u) => u.node === failedNode);
  if (!first) return {};
  const errors: Record<string, string> = {
    [first.id]: "The model fails at the start values.",
  };
  const prefix = parent[failedNode];
  for (const u of users) {
    if (prefix >= 0 && parent[u.node] === prefix) {
      errors[u.id] ??=
        `The model fails at the start values in "${first.name}", maybe in the pre-run it shares with this dataset.`;
    }
  }
  return errors;
}

/**
 * Per dataset and observed quantity, the model values in a progress report's
 * `predictions`, one per row of the dataset's file.
 */
export function datasetPredictions(
  fit: DatasetFit,
  predictions: number[],
): Array<Record<string, number[]>> {
  const out: Array<Record<string, number[]>> = fit.datasets.map(() => ({}));
  treeFitPredictions(fit.layout, predictions).forEach((columns, c) => {
    const table = out[fit.conditions[c].dataset];
    for (const [key, values] of Object.entries(columns)) {
      (table[key] ??= []).push(...values);
    }
  });
  return out;
}

export type DatasetCurve = {
  time: number[];
  columns: Record<string, number[]>;
};

/** The wasm executor with the steady-state settings of `fit`, not a simulation's. */
function fitExecutor(
  { ssTol, ssTMax }: DatasetFit,
  runTree: RunTree,
): Executor {
  const executor = wasmExecutor(runTree);
  return {
    ...executor,
    run: (segment) =>
      executor.run({
        ...segment,
        nodes: segment.nodes.map((node) => ({
          ...node,
          ops: node.ops.map((o) =>
            o.op === "steady"
              ? { ...o, tol: ssTol, tMax: ssTMax, criterion: "rhs" }
              : o,
          ),
        })),
      }),
  };
}

/**
 * The model's dense time course of dataset `index` at the fitted values
 * `theta`: the fit's own scenario, sampled finer. Undefined for steady states.
 */
export async function datasetCurve(
  fit: DatasetFit,
  index: number,
  theta: number[],
  runTree: RunTree,
): Promise<DatasetCurve | undefined> {
  const d = fit.datasets[index];
  if (d.kind === "steadyState") return undefined;
  const id = fit.conditions.find((c) => c.dataset === index)!.scenario;
  const run = fit.scenarios[id];
  const { simulate } = run;
  let dense: Scenario["simulate"];
  if (simulate?.kind === "protocol") {
    dense = { ...simulate, pointsPerStep: CURVE_INTERVALS };
  } else if (simulate?.kind === "timeCourse") {
    const end = simulate.tEval[simulate.tEval.length - 1];
    dense = {
      kind: "timeCourse",
      tEval: Array.from({ length: CURVE_INTERVALS + 1 }, (_, i) =>
        i === CURVE_INTERVALS ? end : (i / CURVE_INTERVALS) * end,
      ),
    };
  }
  const model = fit.model.clone();
  fit.theta.forEach((k, i) =>
    model.updateParameter(k, { ...model.parameters.get(k)!, value: theta[i] }),
  );
  const result = await runValidation(
    {
      id: "curve",
      title: d.name,
      scenarios: {
        ...(run.from ? { [run.from]: fit.scenarios[run.from] } : {}),
        [id]: { ...run, simulate: dense },
      },
      rtol: RTOL,
      atol: ATOL,
      plots: [],
    },
    model as ValidationModel,
    fitExecutor(fit, runTree),
  );
  return {
    time: result.column(`${id}.time`),
    columns: Object.fromEntries(
      d.targets.map((t) => [t.key, result.column(`${id}.${t.key}`)]),
    ),
  };
}
