/**
 * treeFit.ts — the op-tree fit (mxl-solvers fit_tree.h through
 * jacobian_wrapper.c's `jacobian_init_tree`) on radau5.wasm or cvode.wasm, independent of
 * how the runtime was loaded: fitWorker.ts runs it for a
 * `FitInitRequest` with `layout: "tree"`, tests call it headless.
 *
 * The request is built on the main thread by `analysis/fit.ts`
 * (`buildTreeFit`): scenario conditions lowered to one op tree whose
 * recorded nodes are the conditions' observations, every structure compiled
 * with its sensitivity functions. Levenberg–Marquardt with forward
 * sensitivities (the augmented RHS); chunks, progress and the getters are
 * the shared `jacobian_*` session's.
 */
import {
  addTreeModels,
  runtimeForSolver,
  type TreeModel,
  type TreeModelHandles,
} from "./opTree.js";
import type { EmscriptenModule, Runtime } from "./wasmLoader.js";

/**
 * Where a fit worker message runs (fitWorker.ts). A FIT_INIT picks its module
 * by solver id: a tree fit's by `runtimeForSolver`, the flat layout's is
 * radau5.wasm. FIT_CHUNK / FIT_FREE go to the module the session started in
 * (`current`). A session left without FIT_FREE in the other module is freed
 * there first (`freeIn`), so no handle or table index crosses modules.
 */
export function fitRoute(
  msg:
    | { type: "FIT_INIT"; layout: "tree"; solverId: number }
    | { type: "FIT_INIT"; layout?: "flat" }
    | { type: "FIT_CHUNK" | "FIT_FREE" },
  current: { runtime: Runtime; session: boolean },
): { runtime: Runtime; freeIn: Runtime | null } {
  if (msg.type !== "FIT_INIT")
    return { runtime: current.runtime, freeIn: null };
  const runtime =
    msg.layout === "tree" ? runtimeForSolver(msg.solverId) : "radau5";
  const leftover = current.session && current.runtime !== runtime;
  return { runtime, freeIn: leftover ? current.runtime : null };
}

/** A prior row (jacobian_wrapper.c's `jacobian_set_priors`) on fitted parameter `theta`. */
export interface TreeFitPrior {
  /** Index into `thetaNames`. */
  theta: number;
  /** Where the bounds apply: on θ, ln θ or log10 θ. Default "identity". */
  transform?: "identity" | "ln" | "log10";
  /**
   * (u - hi) / scale above hi, (u - lo) / scale below lo, 0 between; lo = hi
   * is a Normal prior. scale 0 makes [lo, hi] a hard box (no residual row).
   */
  lo: number;
  hi: number;
  scale: number;
  /** The row's weight (default 1). */
  mult?: number;
}

/** The tree-layout fit: op_tree.h's wire tree plus fit_tree.h's maps and data. */
export interface TreeFitWire {
  /** The seam for adjoints (#288 Phase 2); only forward-sensitivity LM runs. */
  method: "lm-forward";
  /** Every structure, compiled with its sensitivity functions; nodeModel indexes them. */
  models: TreeModel[];
  parent: number[];
  nodeModel: number[];
  opStart: number[];
  opCount: number[];
  opCode: number[];
  opIarg: number[];
  opDarg: number[];
  iargs: number[];
  dargs: number[];
  /**
   * Per op -1, or (an INTEGRATE) the offset into `dargs` of its moving step
   * boundary's dτ_start/dθ then dτ_end/dθ (2 · nTheta doubles, thetaNames
   * order; op_tree.h `op_tau`). Omitted: no moving boundaries. `buildTreeFit`
   * doesn't lower expression durations yet.
   */
  opTau?: number[];
  /** Each root's x / p in its start model, concatenated in root order. */
  rootX: number[];
  rootP: number[];
  thetaNames: string[];
  /** Start values (natural, not log). */
  theta0: number[];
  logFlags: boolean[];
  /** thetaIdx[m * nTheta + r]: θ r's parameter index in model m, -1 if it has none. */
  thetaIdx: number[];
  /**
   * Per target: state or derived (`models[m].derived`), its index in every
   * model (-1: none, skipped in that model's rows) and its scale.
   */
  targets: Array<{
    kind: "state" | "derived";
    index: number[];
    scale: number;
  }>;
  /** Observations per node (0: an unrecorded prefix). */
  obsN: number[];
  /** n_targets * Σ obsN, node-major then target-major (fit_tree.h); NaN = missing. */
  dataY: number[];
  priors: TreeFitPrior[];
  solverId: number;
  rtol: number;
  atol: number;
  /** Each node's condition, for messages (a failed start names it). */
  nodeNames: string[];
}

/** A failed `jacobian_init_tree` as a message (`failedNode`: jacobian_failed_experiment). */
export function treeFitInitError(
  rc: number,
  wire: TreeFitWire,
  failedNode: number,
): string {
  switch (rc) {
    case -1:
      return "Out of memory setting up the fit.";
    case -2:
      return "A start value is invalid: not finite, not positive for a log-fitted parameter, or outside a prior's support.";
    case -3:
      return "The op tree or its observation layout is inconsistent (data on a target no run has?).";
    case -5:
      return "Derived fit targets without derived functions.";
    case -7:
      return "Fewer observations than fitted parameters.";
    case -8:
      return "An invalid prior table.";
    case -9:
      return `The model fails at the start values in condition "${wire.nodeNames[failedNode] ?? failedNode}".`;
    default:
      return `jacobian_init_tree failed (code ${rc}).`;
  }
}

/** A started tree fit: free it with {@link freeTreeFit}. */
export interface TreeFitSession {
  handles: TreeModelHandles;
}

/**
 * Registers the models, sets the priors and calls `jacobian_init_tree`.
 * Returns the session, or the init's error code (everything released, as
 * after {@link freeTreeFit}). `compile` turns WAT into an instance sharing
 * `mod`'s memory.
 */
export async function initTreeFit(
  mod: EmscriptenModule,
  wire: TreeFitWire,
  compile: (wat: string) => Promise<WebAssembly.Instance>,
  opts: { targetResidualNorm?: number; progressInterval?: number } = {},
): Promise<
  | { ok: true; session: TreeFitSession }
  | { ok: false; rc: number; message: string }
> {
  if (wire.method !== "lm-forward") {
    throw new Error(`Unknown tree fit method "${String(wire.method)}"`);
  }
  const handles = await addTreeModels(mod, wire.models, compile);
  const ptrs: number[] = [];
  const f64 = (values: number[]) => {
    const ptr = mod._malloc(Math.max(values.length, 1) * 8);
    mod.HEAPF64.set(values, ptr / 8);
    ptrs.push(ptr);
    return ptr;
  };
  const i32 = (values: number[]) => {
    const ptr = mod._malloc(Math.max(values.length, 1) * 4);
    mod.HEAP32.set(values, ptr / 4);
    ptrs.push(ptr);
    return ptr;
  };
  let rc: number;
  try {
    const p = wire.priors;
    const transform = { identity: 0, ln: 1, log10: 2 } as const;
    rc = mod._jacobian_set_priors(
      p.length,
      i32(p.map((r) => r.theta)),
      i32(p.map((r) => transform[r.transform ?? "identity"])),
      f64(p.map((r) => r.lo)),
      f64(p.map((r) => r.hi)),
      f64(p.map((r) => r.scale)),
      f64(p.map((r) => r.mult ?? 1)),
    );
    if (rc === 0) {
      const nTargets = wire.targets.length;
      const obsOff: number[] = [];
      let nPoints = 0;
      for (const n of wire.obsN) {
        obsOff.push(nPoints);
        nPoints += n;
      }
      const index: number[] = [];
      wire.models.forEach((_, m) =>
        wire.targets.forEach((t) => index.push(t.index[m])),
      );
      rc = mod._jacobian_init_tree(
        handles.handles.length,
        i32(handles.handles),
        wire.parent.length,
        i32(wire.parent),
        i32(wire.nodeModel),
        i32(wire.opStart),
        i32(wire.opCount),
        wire.opCode.length,
        i32(wire.opCode),
        0,
        wire.opTau ? i32(wire.opTau) : 0,
        i32(wire.opIarg),
        i32(wire.opDarg),
        wire.iargs.length,
        i32(wire.iargs),
        wire.dargs.length,
        f64(wire.dargs),
        f64(wire.rootX),
        f64(wire.rootP),
        wire.thetaNames.length,
        f64(wire.theta0),
        i32(wire.thetaIdx),
        i32(wire.logFlags.map((b) => (b ? 1 : 0))),
        nTargets,
        i32(wire.targets.map((t) => (t.kind === "derived" ? 1 : 0))),
        i32(index),
        f64(wire.targets.map((t) => t.scale)),
        i32(obsOff),
        i32(wire.obsN),
        nPoints,
        f64(wire.dataY),
        wire.solverId,
        wire.rtol,
        wire.atol,
        opts.targetResidualNorm ?? -1,
        opts.progressInterval ?? 0,
      );
    }
  } catch (e) {
    handles.release();
    throw e;
  } finally {
    for (const ptr of ptrs) mod._free(ptr);
  }
  if (rc !== 0) {
    const failed = mod._jacobian_failed_experiment();
    handles.release();
    return { ok: false, rc, message: treeFitInitError(rc, wire, failed) };
  }
  return { ok: true, session: { handles } };
}

/** Frees the fit session and every model handle and table slot it registered. */
export function freeTreeFit(
  mod: EmscriptenModule,
  session: TreeFitSession,
): void {
  mod._jacobian_free();
  session.handles.release();
}

/** The number of observation rows (fit_tree.h's data rows; priors come after). */
export function treeFitRows(wire: TreeFitWire): number {
  return wire.targets.length * wire.obsN.reduce((a, b) => a + b, 0);
}
