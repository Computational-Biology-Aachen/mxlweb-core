/**
 * Host experiments of the op-tree fit (mxl-solvers fit_tree.h,
 * `jacobian_tree_host`): a condition whose step durations read a fitted
 * parameter (moving switch times) can't be one wire for the whole fit, since
 * the wire keeps every step end fixed while θ moves. The C fit calls it back
 * instead: at every trial θ it is lowered again with every fitted parameter
 * bound (step ends, the observations' partition into ops, dτ/dθ rows) and run
 * as a forward-sensitivity analysis (`forwardCalls`) on the same wasm
 * instance, giving its residual rows and their Jacobian w.r.t. natural θ.
 * Targets are variables or derived values; θ may be parameters only an edit
 * adds. MxlPy's native host experiments are the reference.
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
import {
  type ForwardCall,
  forwardCalls,
  ownDerived,
  structuresOn,
} from "./sensitivities.js";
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
    "buildWatDerived",
    "buildWatDerivedGrad",
    "buildWatDerivedDt",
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
  /** What the chain's structures give, the same at every θ ({@link reads}). */
  private found?: {
    /** θ's names a structure of the chain has (the forward runs' directions), and their θ index. */
    wrt: string[];
    wrtIndex: number[];
    /** The observed columns that are derived values of the recorded run. */
    derived: string[];
  };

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
    for (const col of this.columns) {
      const { length } = spec.data.values[col];
      if (length !== spec.data.time.length) {
        throw new Error(
          `column "${col}" has ${length} rows, time ${spec.data.time.length}`,
        );
      }
    }
  }

  /**
   * θ's directions and the derived columns, from the pieces of the chain
   * (`path`, its last one recorded). A column is a variable where one of the
   * recorded rows' structures has it as one, else a derived value; data of a
   * column none of them has throws.
   */
  private reads(path: Piece[]): NonNullable<HostCondition["found"]> {
    const structures = structuresOn(path, this.table.byId);
    const wrt = this.theta.filter((k) =>
      structures.some((s) => s.parNames.includes(k)),
    );
    const recorded = path[path.length - 1].emits.map((e) => e.structure);
    const derived: string[] = [];
    for (const col of this.columns) {
      if (recorded.some((s) => s.varNames.includes(col))) continue;
      if (recorded.some((s) => s.derivedNames.includes(col))) {
        derived.push(col);
      } else if (this.spec.data.values[col].some(Number.isFinite)) {
        throw new Error(`the run's model has no "${col}"`);
      }
    }
    return {
      wrt,
      wrtIndex: wrt.map((k) => this.theta.indexOf(k)),
      derived,
    };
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
    const path: Piece[] = [];
    for (let n: TreeNode | undefined = trees[0]; n; n = n.children[0]) {
      path.push(pieces.get(n)!);
    }
    const found = (this.found ??= this.reads(path));
    const start = path[path.length - 1].startOffset;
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
    const calls = yield* forwardCalls(scenarios, spec.scenario, found.wrt, {
      modelFor: (edits) => this.modelFor(edits),
      solver: spec.solver,
      ...(spec.simulate ? { simulate: spec.simulate } : {}),
      table: this.table,
      bind,
      derived: found.derived,
      steady: {
        tol: spec.ssTol,
        tMax: spec.ssTMax,
        criterion: spec.ssCriterion,
      },
    });
    return this.residuals(calls[calls.length - 1], found);
  }

  /**
   * The residual rows from the recorded call's rows (the first at each data
   * time: a left limit). A derived value h(t, x, p) has the derivative
   * (∂h/∂x) S_row + (∂h/∂p) P_row - (∂h/∂t) dO: S_row already holds the
   * output offset's -f dO (op_tree.h `op_tau`), h's own time doesn't.
   */
  private residuals(
    call: ForwardCall,
    { wrtIndex, derived }: NonNullable<HostCondition["found"]>,
  ): HostRows {
    const { req, result } = call;
    const nWrt = wrtIndex.length;
    const { opModel } = modelsOf(req);
    const tOut = result.tOut!;
    const rowS = result.rowS ?? [];
    const rowP = result.rowP ?? [];
    const rows: Array<{ model: number; x: number; p: number }> = [];
    let x = 0;
    let p = 0;
    for (let r = 0; r < result.node.length; r++) {
      const model = opModel[result.op[r]];
      rows.push({ model, x, p });
      x += req.models[model].nY;
      p += req.models[model].nPars;
    }
    /** Row r's value of `col` and its derivatives, undefined where its structure has none. */
    const columnAt = (col: string, r: number) => {
      const { model, x: xAt, p: pAt } = rows[r];
      const { nY, nPars } = req.models[model];
      const S = (w: number, i: number) => rowS[xAt * nWrt + w * nY + i];
      if (!derived.includes(col)) {
        const i = varNames[model].indexOf(col);
        if (i < 0) return undefined;
        return { value: result.x[xAt + i], d: (w: number) => S(w, i) };
      }
      const h = derivedNames[model].indexOf(col);
      if (h < 0) return undefined;
      const { values, grads, dt } = result.rowDerived![r]!;
      const g = grads.slice(h * (nY + nPars), (h + 1) * (nY + nPars));
      const tau = req.opTau?.[result.op[r]] ?? -1;
      return {
        value: values[h],
        d: (w: number) => {
          let d = 0;
          for (let i = 0; i < nY; i++) d += g[i] * S(w, i);
          for (let q = 0; q < nPars; q++) {
            if (g[nY + q] !== 0) {
              d += g[nY + q] * rowP[pAt * nWrt + w * nPars + q];
            }
          }
          const dO = tau < 0 ? 0 : req.dargs[tau + 2 * nWrt + w];
          if (dt && dO !== 0) d -= dt[h] * dO;
          return d;
        },
      };
    };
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
    const derivedNames = call.segment.models.map((model) =>
      ownDerived(model, derived),
    );
    this.columns.forEach((col, c) => {
      const scale = this.spec.data.scale?.[col] ?? 1;
      const column = this.spec.data.values[col];
      at.forEach((r, j) => {
        const data = column[this.order[j]];
        const own = Number.isNaN(data) ? undefined : columnAt(col, r);
        if (!own) return;
        const i = c * nT + j;
        res[i] = (own.value - data) / scale;
        wrtIndex.forEach((q, w) => (jac[q * m + i] = own.d(w) / scale));
      });
    });
    return { res, jac };
  }
}
