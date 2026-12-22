/**
 * The executor interface for op trees ("segments"), values only.
 *
 * The host (host.ts) runs scenario trees as segments: nodes in preorder, each
 * starting from its parent's final state, roots from given states. An `Edit`
 * that changes the model structure is a `switch` op inside its node (a gather
 * by name, op_tree.h's OT_SWITCH), so a segment spans every structure its
 * nodes use. The ops mean what mxl-solvers' op_tree.h says; the only
 * {@link Executor} is {@link wasmExecutor} (wasmExecutor.ts), one
 * `ot_run_tree` call of mxl-solvers' C executor (radau5.wasm, cvode.wasm for CVODE) per segment.
 * mxlweb-core runs analyses on the C solvers only (ADR 0010).
 */
import type { ModelBuilderBase } from "../modelBuilderBase.js";
import type { Base } from "../mathml/index.js";
import { evaluate } from "./expr.js";
import type { SetOp } from "./tree.js";

/** One op of a segment: times are numbers, grids explicit (tree.ts `integrateGrid`). */
export type SegmentOp =
  | Omit<SetOp, "initialise">
  | { op: "restart" }
  /**
   * Integrate to `tEnd`, recording exactly `grid` (local times in [clock,
   * tEnd]). `moving`: its boundaries as they move with θ (forward and
   * adjoint lowerings write their rows, op_tree.h's `op_tau`).
   */
  | { op: "integrate"; tEnd: number; grid: number[]; moving?: Moving }
  /**
   * A steady state: windows of `tMax` (0: 100) until the state moves by less
   * than `tol` over one (at most 1000), or (`rhs`) windows ending at 1, 10,
   * 100, ... up to `tMax` until |f(x)| / max(|x|, 1) < tol. One row, at the
   * clock, or (`atEnd`; default: values lowerings, as MxlPy's `Lowering`) at
   * the local time the windows ended; host.ts outputs it at 0 either way.
   */
  | {
      op: "steady";
      tol: number;
      criterion?: "windows" | "rhs";
      tMax?: number;
      atEnd?: boolean;
    }
  | { op: "push" }
  | { op: "pop" }
  /** Hand on the run's rows; the output offset moves by `shift`. */
  | { op: "emit"; shift: number }
  | { op: "emitState" }
  | { op: "discard" }
  | SwitchOp;

/**
 * An expression step duration's term of a moving boundary (MxlPy
 * `_Tau`): an expression over `param.<id>`, read in `Segment.models[model]`.
 */
export interface DurationTerm {
  expr: Base;
  model: number;
}

/**
 * An integration's moving boundaries: dτ/dθ of its start and end on the
 * run's clock, and dO/dθ of the run's start on the output clock (the node's
 * output-offset terms), each the sum of its terms' gradients. `seeded`:
 * outside `pre` runs, so a root's `offsetSens` adds to dO.
 */
export interface Moving {
  start: DurationTerm[];
  end: DurationTerm[];
  offset: DurationTerm[];
  seeded: boolean;
}

/**
 * Switch to `Segment.models[model]` (an `Edit`): target variable i / parameter
 * q takes the incoming x[srcX[i]] / p[srcP[q]], or for -1 (a name the target
 * adds) the next of `defaults` (x slots, then p slots). With sensitivities
 * `lowerSegment` appends the added names' dp/dθ rows (a fit's 0, refusing
 * one θ feeds; forward and adjoint wires as MxlPy's). Needs no rows pending
 * and no open `push`.
 */
export interface SwitchOp {
  op: "switch";
  model: number;
  srcX: number[];
  srcP: number[];
  defaults: number[];
}

export interface SegmentNode {
  /** Index of the parent node in the segment (preorder), -1 for a root. */
  parent: number;
  /** Index into `Segment.models` the node starts in: a child's is its parent's end model. */
  model: number;
  ops: SegmentOp[];
  /** Hand on the final state (the host continues the tree from it in another segment). */
  checkpoint: boolean;
  /** Record its rows (default true; a forward run's `from` prefix doesn't). */
  record?: boolean;
}

/** A root's start (in its start model). */
export interface SegmentRoot {
  x: number[];
  p: number[];
  offset: number;
  /** Forward: dx/dθ, one row per θ (default 0). */
  xSens?: number[][];
  /** Forward: dp/dθ, one row per θ (default: θ's own parameter 1). */
  pSens?: number[][];
  /** Forward: d offset / dθ, as moved by earlier calls' expression durations. */
  offsetSens?: number[];
}

export interface SolverSettings {
  /** A WASM method: radau5, dop853, dopri5, lsoda, cvode_bdf, cvode_adams. */
  method: string;
  rtol: number;
  atol: number;
}

export interface Segment {
  /** The structures: in each, x is `model.getNames()`, p `model.getAllAddressableNames()`. */
  models: ModelBuilderBase[];
  nodes: SegmentNode[];
  /** Each root's start, in root order. */
  roots: SegmentRoot[];
  solver: SolverSettings;
  /**
   * Forward sensitivities with respect to θ = these names (the op-tree fit
   * and forward analyses, `lowerSegment`; `wasmExecutor` runs values only).
   * θ feeds each model's parameter of its name, if it has one.
   */
  wrt?: string[];
  /**
   * Forward analyses: the parameter directions of the root's model (MxlPy's
   * `compiled_wrt`: θ's parameters, then those the scenario chain sets;
   * default θ's). Models a switch reaches get MxlPy's `switched_wrt`.
   */
  directions?: string[];
  /**
   * Forward analyses: the names of `wrt` that are fitted initial values
   * (default: the root model's variables). Another structure may have a
   * parameter of that name (a clamp), which θ doesn't feed.
   */
  wrtVariables?: string[];
}

/** Node status, as op_tree.h: OK, SKIPPED (an ancestor failed), or < 0 failed. */
export const NODE_OK = 0;
export const NODE_SKIPPED = 1;

export interface SegmentRow {
  node: number;
  /** Index of the recording op within its node. */
  op: number;
  /** Local (run-clock) time. */
  t: number;
  /** In the model of the recording op. */
  x: number[];
  p: number[];
}

export interface SegmentResult {
  /** Every emitted row, in order. */
  rows: SegmentRow[];
  status: number[];
  /** Why a failed node failed. */
  messages: Array<string | undefined>;
  /** Final states of the checkpoint nodes that succeeded, in each node's end model. */
  checkpoints: Map<number, { x: number[]; p: number[] }>;
}

export interface Executor {
  run(segment: Segment): Promise<SegmentResult>;
}

export type State = {
  variables: Map<string, number>;
  parameters: Map<string, number>;
};

/** A SET value: a number, or an expression over `param.` / `init.` of `state`. */
function setValue(v: number | Base, state: State): number {
  if (typeof v === "number") return v;
  const out = evaluate(v, (path) => {
    const [scope, ...rest] = path;
    const name = rest.join(".");
    const value =
      scope === "param"
        ? state.parameters.get(name)
        : scope === "init"
          ? state.variables.get(name)
          : undefined;
    if (value === undefined) {
      throw new Error(`Unknown reference "${path.join(".")}"`);
    }
    return value;
  });
  if (typeof out !== "number") throw new Error("A set value is not a number");
  return out;
}

/**
 * A SET as op_tree.h runs it: parameters (expressions read the incoming
 * state, constants), then `initialise` / `post` (from the incoming variables
 * and the new parameters), then the variables, also read before the op.
 * `initial(parameters)` gives the model's initial values for `initialise`.
 */
export function applySet(
  state: State,
  op: SetOp,
  initial?: (parameters: Map<string, number>) => Map<string, number>,
): State {
  const parameters = new Map(state.parameters);
  for (const [k, v] of Object.entries(op.parameters)) {
    if (!state.parameters.has(k)) throw new Error(`Unknown parameter "${k}"`);
    parameters.set(k, setValue(v, state));
  }
  const fixed = Object.entries(op.variables).map(
    ([k, v]) => [k, setValue(v, state)] as const,
  );
  let variables = new Map(state.variables);
  if (op.initialise) {
    if (!initial)
      throw new Error("initialise needs the model's initial values");
    variables = initial(parameters);
  }
  if (op.post) {
    const after = { variables: state.variables, parameters };
    const p = Object.entries(op.post.parameters ?? {}).map(
      ([k, v]) => [k, setValue(v, after)] as const,
    );
    const x = Object.entries(op.post.variables ?? {}).map(
      ([k, v]) => [k, setValue(v, after)] as const,
    );
    for (const [k, v] of p) {
      if (!parameters.has(k)) throw new Error(`Unknown parameter "${k}"`);
      parameters.set(k, v);
    }
    for (const [k, v] of x) {
      if (!variables.has(k)) throw new Error(`Unknown variable "${k}"`);
      variables.set(k, v);
    }
  }
  for (const [k, v] of fixed) {
    if (!variables.has(k)) throw new Error(`Unknown variable "${k}"`);
    variables.set(k, v);
  }
  return { variables, parameters };
}
