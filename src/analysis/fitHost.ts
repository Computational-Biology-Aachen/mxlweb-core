/**
 * Host experiments of the op-tree fit (mxl-solvers fit_tree.h,
 * `jacobian_tree_host`): a condition whose step durations read a fitted
 * parameter (moving switch times) can't be one wire for the whole fit, since
 * the wire keeps every step end fixed while θ moves. The C fit calls it back
 * instead: at every trial θ it is lowered again with every fitted parameter
 * bound (step ends, the observations' partition into ops, dτ/dθ rows) and run
 * as a forward-sensitivity analysis (`forwardCalls`) on the same wasm
 * instance, giving its residual rows and their Jacobian w.r.t. natural θ.
 * MxlPy's native host experiments are the reference.
 *
 * {@link TreeFitHost} is the wire (structured-cloneable: the model travels as
 * `.mxl.json`), {@link HostCondition} its evaluator; backends/wasm/treeFit.ts
 * runs it inside the C callback. Internal.
 */
import type { TreeRequest, TreeResult } from "../backends/wasm/opTree.js";
import { modelsOf } from "../backends/wasm/opTree.js";
import type { MxlDataDocument } from "../data.js";
import { Base } from "../mathml/index.js";
import type { ModelBuilderBase } from "../modelBuilderBase.js";
import { mxlJsonToModel } from "../mxl.js";
import type { SolverSettings } from "./executor.js";
import type { FitData } from "./fit.js";
import {
  fromChain,
  lowerPieces,
  type Piece,
  stableKey,
  structureTable,
  type StructureTable,
} from "./pieces.js";
import { editedModel } from "./run.js";
import { forwardCalls } from "./sensitivities.js";
import { bindDurations, lower, type TreeNode } from "./tree.js";
import type { ModelEdit, Scenario, Simulation } from "./types.js";

/** One host experiment of a tree fit: a moving condition, as data. */
export interface TreeFitHost {
  /** The condition's name, in messages. */
  name: string;
  /** Its model as `.mxl.json` (`buildMxlJson`), and the model's data sidecar (`buildDataFile`). */
  model: string;
  modelFile?: MxlDataDocument;
  scenario: string;
  /** The observed scenario and its `from` chain. */
  scenarios: Record<string, Scenario>;
  data: FitData;
  modelData?: Record<string, number[]>;
  /** The default simulation of scenarios without one. */
  simulate?: Simulation;
  solver: SolverSettings;
  /** The fit's steady-state tolerance and maximum integration time, as its tree nodes'. */
  ssTol: number;
  ssTMax: number;
  ssCriterion: "windows" | "rhs";
  /** Its residual rows: per data column (in `data.values` order), one per data row in time order. */
  rows: number;
}

/** A host experiment's residual rows and (column-major by θ) their Jacobian. */
export interface HostRows {
  res: number[];
  jac: number[];
}

export const sameTime = (a: number, b: number) =>
  Math.abs(a - b) <= 1e-12 * Math.max(Math.abs(a), Math.abs(b), 1);

/**
 * `s` recording at the local times `local` (MxlPy `_conditions._retimed`). A
 * time that is a protocol's step end but for rounding becomes that end: the
 * steps' sum and the data's times seldom agree to the last bit, and a time
 * just past its step would be recorded twice, or never after the last one.
 */
export function retimed(
  s: Scenario,
  local: number[],
  simulate: Simulation | undefined,
): Scenario {
  if (s.stages) return s;
  const sim = s.simulate ?? simulate;
  if (!sim || sim.kind === "steadyState") return s;
  if (sim.kind === "protocol") {
    let end = 0;
    const ends = sim.steps.map(
      (step) =>
        (end += typeof step.duration === "number" ? step.duration : NaN),
    );
    const tEval = local.map((t) => ends.find((e) => sameTime(e, t)) ?? t);
    return { ...s, simulate: { ...sim, tEval } };
  }
  return { ...s, simulate: { kind: "timeCourse", tEval: local } };
}

/** The data rows of `data` in time order (rows at one time in data order). */
export function sortedRows(data: FitData): number[] {
  return data.time.map((_, i) => i).sort((a, b) => data.time[a] - data.time[b]);
}

/** {@link sortedRows}, rejecting two rows at one time. */
export function timeOrder(data: FitData): number[] {
  const order = sortedRows(data);
  if (order.some((i, j) => j > 0 && data.time[i] === data.time[order[j - 1]])) {
    throw new Error("the data has two rows at one time");
  }
  return order;
}

/** The residual rows of a host condition with this data. */
export function hostRows(data: FitData): number {
  return Object.keys(data.values).length * data.time.length;
}

/**
 * `model` with its θ-independent codegen memoized: a host lowers its
 * structures at every θ, but compiles them once.
 */
function memoCodegen<M extends ModelBuilderBase>(model: M): M {
  const methods = [
    "buildWat",
    "buildJacobianWat",
    "buildWatValues",
    "buildWatValuesGrad",
    "conservationLaws",
  ] as const;
  const key = (args: unknown[]) =>
    JSON.stringify(args, (_, v: unknown) =>
      v instanceof Base ? `expr:${v.toJs()}` : v,
    );
  for (const name of methods) {
    const fn = (model[name] as (...a: unknown[]) => unknown).bind(model);
    const cache = new Map<string, unknown>();
    Object.defineProperty(model, name, {
      value: (...args: unknown[]) => {
        const k = key(args);
        if (!cache.has(k)) cache.set(k, fn(...args));
        return cache.get(k);
      },
    });
  }
  return model;
}

/** Throws for a negative or non-finite step duration of `scenarios`. */
function checkDurations(
  scenarios: Record<string, Scenario>,
  simulate: Simulation | undefined,
): void {
  const runs = [
    ...(simulate ? [simulate] : []),
    ...Object.values(scenarios).flatMap((s) => [
      ...(s.pre ?? []),
      ...(s.stages?.map((st) => st.simulate) ?? []),
      ...(s.simulate ? [s.simulate] : []),
    ]),
  ];
  for (const run of runs) {
    if (run.kind !== "protocol") continue;
    for (const step of run.steps) {
      const d = step.duration;
      if (typeof d !== "number" || !Number.isFinite(d) || d < 0) {
        throw new Error(`a step duration of ${String(d)}`);
      }
    }
  }
}

/**
 * A moving condition of a tree fit: `evaluate(θ)` lowers it at θ and yields
 * each forward call's wire (to be run on the fit's wasm instance), then
 * returns its residual rows. Its structures (compiled models) are kept
 * across θ.
 */
export class HostCondition {
  readonly name: string;
  /** Why the last evaluation failed. */
  lastError?: string;
  private readonly spec: TreeFitHost;
  private readonly theta: string[];
  private readonly base: ModelBuilderBase;
  private readonly models = new Map<string, ModelBuilderBase>();
  private readonly table: StructureTable;
  private readonly chain: Record<string, Scenario>;
  private readonly order: number[];
  private readonly times: number[];
  private readonly columns: string[];
  /** θ's names the model has (the forward runs' directions), and their θ index. */
  private readonly wrt: string[];
  private readonly wrtIndex: number[];

  constructor(spec: TreeFitHost, theta: string[]) {
    this.spec = spec;
    this.name = spec.name;
    this.theta = theta;
    this.base = mxlJsonToModel(spec.model, new Map(), spec.modelFile);
    this.table = structureTable((edits) => this.modelFor(edits));
    this.chain = Object.fromEntries(
      fromChain(spec.scenarios, spec.scenario).map((k) => [
        k,
        spec.scenarios[k],
      ]),
    );
    this.order = timeOrder(spec.data);
    this.times = this.order.map((i) => spec.data.time[i]);
    this.columns = Object.keys(spec.data.values);
    const variables = new Set(this.base.getNames());
    const derived = new Set(this.base.derivedNames());
    for (const col of this.columns) {
      const values = spec.data.values[col];
      if (values.length !== spec.data.time.length) {
        throw new Error(
          `column "${col}" has ${values.length} rows, time ${spec.data.time.length}`,
        );
      }
      if (variables.has(col) || !values.some(Number.isFinite)) continue;
      throw new Error(
        derived.has(col)
          ? `"${col}" is a derived value: a moving condition fits variables only`
          : `the run's model has no "${col}"`,
      );
    }
    const parameters = new Set(this.base.getParameterNames());
    this.wrt = theta.filter((k) => parameters.has(k));
    this.wrtIndex = this.wrt.map((k) => theta.indexOf(k));
  }

  private modelFor(edits: ModelEdit[]): ModelBuilderBase {
    const key = stableKey(edits);
    let m = this.models.get(key);
    if (!m) {
      m = memoCodegen(editedModel(this.base, edits, this.spec.modelData));
      this.models.set(key, m);
    }
    return m;
  }

  /**
   * The condition at natural θ: yields each forward call's wire and takes
   * its result; returns the residual rows ((x - data) / scale, 0 where the
   * data is missing) and their Jacobian `jac[r * rows + i]`. Throws where θ
   * is invalid for it: a negative or non-finite duration, a data time the
   * run doesn't reach, any lowering error.
   */
  *evaluate(theta: number[]): Generator<TreeRequest, HostRows, TreeResult> {
    const { spec } = this;
    const bind = new Map(this.theta.map((k, r) => [k, theta[r]]));
    const names = this.base.getParameterNames();
    const values = this.base.resolveParameters();
    const parameter = (k: string) => {
      const q = names.indexOf(k);
      return q < 0 ? undefined : (bind.get(k) ?? values[q]);
    };
    // the observed scenario's start at θ, and the data retimed to it
    const bound = bindDurations(this.chain, parameter, {
      ...(spec.simulate ? { simulate: spec.simulate } : {}),
    });
    checkDurations(bound.scenarios, bound.simulate);
    const trees = lower(bound.scenarios, bound.simulate);
    const { pieces } = lowerPieces(trees, this.table.structureFor, () => ({
      ...spec.solver,
    }));
    let last: Piece | undefined;
    for (let n: TreeNode | undefined = trees[0]; n; n = n.children[0]) {
      last = pieces.get(n);
    }
    const start = last!.startOffset;
    if (this.times.length > 0 && this.times[0] < start) {
      if (!sameTime(this.times[0], start)) {
        throw new Error(
          `the data starts at ${this.times[0]}, before the scenario's start ${start}`,
        );
      }
    }
    const scenarios = {
      ...this.chain,
      [spec.scenario]: retimed(
        this.chain[spec.scenario],
        this.times.map((t) => Math.max(t - start, 0)),
        spec.simulate,
      ),
    };
    const calls = yield* forwardCalls(scenarios, spec.scenario, this.wrt, {
      modelFor: (edits) => this.modelFor(edits),
      solver: spec.solver,
      ...(spec.simulate ? { simulate: spec.simulate } : {}),
      table: this.table,
      bind,
      steady: {
        tol: spec.ssTol,
        tMax: spec.ssTMax,
        criterion: spec.ssCriterion,
      },
    });
    return this.residuals(calls[calls.length - 1]);
  }

  /** The residual rows from the recorded call's rows (the first at each data time: a left limit). */
  private residuals(call: {
    segment: { models: ModelBuilderBase[] };
    req: TreeRequest;
    result: TreeResult;
  }): HostRows {
    const { req, result } = call;
    const nWrt = this.wrt.length;
    const { opModel } = modelsOf(req);
    const tOut = result.tOut!;
    const rowS = result.rowS ?? [];
    const rows: Array<{ model: number; x: number; s: number }> = [];
    let x = 0;
    for (let r = 0; r < result.node.length; r++) {
      const model = opModel[result.op[r]];
      rows.push({ model, x, s: x * nWrt });
      x += req.models[model].nY;
    }
    const at = this.times.map((t) => {
      const r = tOut.findIndex((u) => sameTime(u, t));
      if (r < 0) {
        throw new Error(`the run doesn't reach the data time ${t}`);
      }
      return r;
    });
    const m = this.spec.rows;
    const nT = this.times.length;
    const res = new Array<number>(m).fill(0);
    const jac = new Array<number>(m * this.theta.length).fill(0);
    const varNames = call.segment.models.map((model) => model.getNames());
    this.columns.forEach((col, c) => {
      const scale = this.spec.data.scale?.[col] ?? 1;
      const column = this.spec.data.values[col];
      at.forEach((r, j) => {
        const data = column[this.order[j]];
        const { model, x: xAt, s: sAt } = rows[r];
        const idx = varNames[model].indexOf(col);
        if (Number.isNaN(data) || idx < 0) return;
        const nY = req.models[model].nY;
        const i = c * nT + j;
        res[i] = (result.x[xAt + idx] - data) / scale;
        this.wrtIndex.forEach((q, w) => {
          jac[q * m + i] = rowS[sAt + w * nY + idx] / scale;
        });
      });
    });
    return { res, jac };
  }
}
