/**
 * Executors of single-structure op trees ("segments"), values only.
 *
 * The host (host.ts) splits every scenario tree at each `Edit` that changes the
 * model structure and runs each single-structure piece as one segment: nodes
 * in preorder, each starting from its parent's final state, roots from given
 * states. Two executors implement the same op semantics (op_tree.h):
 *
 * - {@link wasmExecutor} (wasmExecutor.ts): one `ot_run_tree` call of
 *   mxl-solvers' C executor in radau5.wasm per segment.
 * - {@link simulateExecutor} (here): op by op over a {@link Simulate}
 *   callback, for backends without the C executor. Its `Simulate` must honour
 *   `tStart`, `tEval` exactly, `steadyState` and return `finalState`
 *   (mxlweb-core's WASM `simulate` does).
 */
import type { SimulationRequest } from "../index.js";
import type { ModelBuilderBase } from "../modelBuilderBase.js";
import type { Base } from "../mathml/index.js";
import { evaluate } from "./expr.js";
import type { SetOp } from "./tree.js";

/** One op of a segment: times are numbers, grids explicit (tree.ts `integrateGrid`). */
export type SegmentOp =
  | Omit<SetOp, "initialise">
  | { op: "restart" }
  /** Integrate to `tEnd`, recording exactly `grid` (local times in [clock, tEnd]). */
  | { op: "integrate"; tEnd: number; grid: number[] }
  /**
   * A steady state: windows of `tMax` (0: 100) until the state moves by less
   * than `tol` over one (at most 1000), or (`rhs`) windows ending at 1, 10,
   * 100, ... up to `tMax` until |f(x)| / max(|x|, 1) < tol. One row at the clock.
   */
  | { op: "steady"; tol: number; criterion?: "windows" | "rhs"; tMax?: number }
  | { op: "push" }
  | { op: "pop" }
  /** Hand on the run's rows; the output offset moves by `shift`. */
  | { op: "emit"; shift: number }
  | { op: "emitState" }
  | { op: "discard" };

export interface SegmentNode {
  /** Index of the parent node in the segment (preorder), -1 for a root. */
  parent: number;
  ops: SegmentOp[];
  /** Hand on the final state (the host continues a split tree from it). */
  checkpoint: boolean;
}

export interface SolverSettings {
  /** A WASM method: radau5, dop853, dopri5, lsoda, cvode_bdf, cvode_adams. */
  method: string;
  rtol: number;
  atol: number;
}

export interface Segment {
  /** The structure: x is `model.getNames()`, p `model.getParameterNames()`. */
  model: ModelBuilderBase;
  nodes: SegmentNode[];
  /** Each root's start, in root order. */
  roots: Array<{ x: number[]; p: number[]; offset: number }>;
  solver: SolverSettings;
  /** Forward sensitivities with respect to these parameters (none yet: values only). */
  wrt?: string[];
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
  x: number[];
  p: number[];
}

export interface SegmentResult {
  /** Every emitted row, in order. */
  rows: SegmentRow[];
  status: number[];
  /** Why a failed node failed. */
  messages: Array<string | undefined>;
  /** Final states of the checkpoint nodes that succeeded. */
  checkpoints: Map<number, { x: number[]; p: number[] }>;
}

export interface Executor {
  run(segment: Segment): Promise<SegmentResult>;
}

/** A simulation backend: one {@link SimulationRequest}, its output. */
export type SimulateResult = {
  time: number[];
  values: number[][];
  finalState?: number[];
  rhs?: number[][];
  err?: { message: string };
};
export type Simulate = (req: SimulationRequest) => Promise<SimulateResult>;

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

const zip = (names: string[], values: number[]) =>
  new Map(names.map((k, i) => [k, values[i]]));

const SS_WINDOW = 100;

/**
 * The per-op executor: walks each node's ops in TS and integrates through
 * `simulate`, one request per integrate / steady op (a fresh IVP from the
 * carried state, as the C executor). Values only.
 */
export function simulateExecutor(simulate: Simulate): Executor {
  return {
    async run(segment) {
      if (segment.wrt?.length) {
        throw new Error(
          "An analysis with sensitivities needs the wasm backend",
        );
      }
      const { model, nodes, solver } = segment;
      const varNames = model.getNames();
      const parNames = model.getParameterNames();
      const base = {
        rhsWat: model.buildWat(),
        rhsFn: model.buildJs(),
        allDerivedFn: "",
        selectDerivedFn: "",
        rhsNames: varNames,
        allDerivedNames: [],
        selectDerivedNames: [],
        nTimePoints: 2,
        parNames,
        method: solver.method,
        calculateDerived: false,
        rtol: solver.rtol,
        atol: solver.atol,
      };
      const call = async (req: Partial<SimulationRequest>) => {
        const res = await simulate({
          ...base,
          requestId: "",
          initialValues: [],
          pars: [],
          tEnd: 0,
          ...req,
        });
        if (res.err) throw new Error(res.err.message);
        if (!res.finalState)
          throw new Error("The backend gives no final state");
        return res;
      };

      const rows: SegmentRow[] = [];
      const status: number[] = nodes.map(() => NODE_SKIPPED);
      const messages: Array<string | undefined> = nodes.map(() => undefined);
      const checkpoints = new Map<number, { x: number[]; p: number[] }>();
      const finals = new Map<number, { x: number[]; p: number[] }>();
      let root = 0;
      for (const [k, node] of nodes.entries()) {
        let start: { x: number[]; p: number[] } | undefined;
        if (node.parent < 0) {
          start = segment.roots[root++];
        } else if (status[node.parent] === NODE_OK) {
          start = finals.get(node.parent);
        }
        if (!start) continue;
        let x = [...start.x];
        let p = [...start.p];
        let clock = 0;
        const stack: number[][] = [];
        let run: SegmentRow[] = [];
        try {
          for (const [o, op] of node.ops.entries()) {
            switch (op.op) {
              case "set": {
                const next = applySet(
                  { variables: zip(varNames, x), parameters: zip(parNames, p) },
                  op,
                );
                x = varNames.map((n) => next.variables.get(n)!);
                p = parNames.map((n) => next.parameters.get(n)!);
                break;
              }
              case "restart":
                clock = 0;
                run = [];
                break;
              case "integrate": {
                if (
                  op.tEnd < clock ||
                  (op.grid.length > 0 && op.grid[0] < clock)
                ) {
                  throw new Error("a bad op tree (a time before the clock)");
                }
                if (op.tEnd === clock) {
                  for (const t of op.grid)
                    run.push({ node: k, op: o, t, x: [...x], p: [...p] });
                  break;
                }
                const res = await call({
                  initialValues: x,
                  pars: p,
                  tStart: clock,
                  tEnd: op.tEnd,
                  tEval: op.grid.length > 0 ? op.grid : [op.tEnd],
                });
                if (op.grid.length > 0) {
                  res.time.forEach((t, i) =>
                    run.push({
                      node: k,
                      op: o,
                      t,
                      x: res.values[i].slice(0, x.length),
                      p: [...p],
                    }),
                  );
                }
                x = res.finalState!;
                clock = op.tEnd;
                break;
              }
              case "steady": {
                if (
                  (op.criterion ?? "windows") !== "windows" ||
                  (op.tMax || SS_WINDOW) !== SS_WINDOW
                ) {
                  throw new Error(
                    "The per-op executor runs steady states in windows of 100 only",
                  );
                }
                const res = await call({
                  initialValues: x,
                  pars: p,
                  tStart: clock,
                  steadyState: { tol: op.tol },
                });
                x = res.finalState!;
                run.push({ node: k, op: o, t: clock, x: [...x], p: [...p] });
                break;
              }
              case "push":
                stack.push([...p]);
                break;
              case "pop": {
                const top = stack.pop();
                if (!top) throw new Error("Pop without Push");
                p = top;
                break;
              }
              case "emit":
                rows.push(...run);
                run = [];
                break;
              case "emitState":
                rows.push({ node: k, op: o, t: 0, x: [...x], p: [...p] });
                break;
              case "discard":
                run = [];
                break;
            }
          }
          status[k] = NODE_OK;
          finals.set(k, { x, p });
          if (node.checkpoint) checkpoints.set(k, { x, p });
        } catch (e) {
          status[k] = -1;
          messages[k] = e instanceof Error ? e.message : String(e);
          // rows of a failed node are dropped, as the C executor never emits them
          const keep = rows.filter((r) => r.node !== k);
          rows.length = 0;
          rows.push(...keep);
        }
      }
      return { rows, status, messages, checkpoints };
    },
  };
}
