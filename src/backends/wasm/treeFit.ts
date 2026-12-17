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
 *
 * Moving conditions (`TreeFitWire.hosts`) are the C fit's host experiments
 * (`jacobian_tree_host`): one `iiiiiii` callback lowers a condition at the
 * trial θ (analysis/fitHost.ts) and runs its forward calls on the same
 * instance, with model handles compiled once at the start.
 */
import { HostCondition, type TreeFitHost } from "../../analysis/fitHost.js";
import {
  addTreeModels,
  runTreeOn,
  runtimeForSolver,
  type TreeModel,
  type TreeModelHandles,
  type TreeRequest,
  type TreeResult,
} from "./opTree.js";
import {
  isWasmTrap,
  type EmscriptenModule,
  type Runtime,
} from "./wasmLoader.js";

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
  /**
   * Moving conditions, the fit's host experiments (`n_nodes + h` in
   * jacobian_failed_experiment); their rows follow the data rows.
   */
  hosts?: TreeFitHost[];
}

/**
 * A failed `jacobian_init_tree` as a message (`failedNode`:
 * jacobian_failed_experiment, a host experiment after the nodes; `reason`:
 * why a host experiment failed).
 */
export function treeFitInitError(
  rc: number,
  wire: TreeFitWire,
  failedNode: number,
  reason?: string,
): string {
  const names = [...wire.nodeNames, ...(wire.hosts ?? []).map((h) => h.name)];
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
      return `The model fails at the start values in condition "${names[failedNode] ?? failedNode}"${reason ? `: ${reason}` : ""}.`;
    default:
      return `jacobian_init_tree failed (code ${rc}).`;
  }
}

/** A started tree fit: free it with {@link freeTreeFit}. */
export interface TreeFitSession {
  handles: TreeModelHandles;
  /** Its host experiments' callback and models. */
  hosts?: TreeFitHosts;
}

/** The host experiments of a fit: their callback's table index and model handles. */
interface TreeFitHosts {
  conditions: HostCondition[];
  fnIdx: number;
  /** A trap in a nested run: the instance is unusable, the fit must fail with it. */
  trap(): WebAssembly.RuntimeError | undefined;
  release(): void;
}

/** Runs a host evaluation's forward calls with `run` (MxlPy's native host). */
function drive<T>(
  calls: Generator<TreeRequest, T, TreeResult>,
  run: (req: TreeRequest) => TreeResult,
): T {
  let step = calls.next();
  while (!step.done) step = calls.next(run(step.value));
  return step.value;
}

/**
 * The host experiments of `wire` on `mod`: each condition is evaluated once
 * at θ0 to compile the models its forward calls use (the callback can't
 * await), then one callback evaluates any of them at the fit's trial θ. It
 * never throws into C: a failure returns 1 (a rejected step, -9 at the
 * start) and keeps its reason in `lastError`. A trap (or Emscripten abort)
 * in a nested run is kept instead (`trap`), every later call returns 1 at
 * once, and the caller rethrows it when C returns ({@link throwHostTrap}):
 * the instance is dropped, as after a trap in the fit itself.
 */
async function startHosts(
  mod: EmscriptenModule,
  wire: TreeFitWire,
  compile: (wat: string) => Promise<WebAssembly.Instance>,
): Promise<TreeFitHosts> {
  const models = new Map<string, TreeModelHandles>();
  const release = () => {
    for (const h of models.values()) h.release();
    models.clear();
  };
  const run = (req: TreeRequest) => {
    const own = req.models.map((m) => {
      const h = models.get(JSON.stringify(m));
      if (!h) throw new Error("a model its start didn't compile");
      return h;
    });
    return runTreeOn(
      mod,
      req,
      own.map((h) => h.handles[0]),
      own.map((h) => h.derived[0]),
    );
  };
  const conditions = (wire.hosts ?? []).map(
    (h) => new HostCondition(h, wire.thetaNames),
  );
  try {
    // a failed lowering or run fails again in the start's callback (-9, named)
    for (const c of conditions) {
      const calls = c.evaluate(wire.theta0);
      let step: IteratorResult<TreeRequest, unknown>;
      try {
        step = calls.next();
      } catch {
        continue;
      }
      while (!step.done) {
        for (const m of step.value.models) {
          const key = JSON.stringify(m);
          if (!models.has(key)) {
            models.set(key, await addTreeModels(mod, [m], compile));
          }
        }
        try {
          step = calls.next(run(step.value));
        } catch (e) {
          if (isWasmTrap(e)) throw e;
          break;
        }
      }
    }
  } catch (e) {
    release();
    throw e;
  }
  let trap: WebAssembly.RuntimeError | undefined;
  const fn = (
    exp: number,
    nTheta: number,
    thetaPtr: number,
    wantJac: number,
    resPtr: number,
    jacPtr: number,
  ): number => {
    const c = conditions[exp];
    if (trap) return 1;
    try {
      const theta = Array.from(
        mod.HEAPF64.subarray(thetaPtr / 8, thetaPtr / 8 + nTheta),
      );
      const { res, jac } = drive(c.evaluate(theta), run);
      // the nested runs may have grown the memory: a fresh view
      const heap = mod.HEAPF64;
      heap.set(res, resPtr / 8);
      if (wantJac) heap.set(jac, jacPtr / 8);
      delete c.lastError;
      return 0;
    } catch (e) {
      c.lastError = e instanceof Error ? e.message : String(e);
      if (isWasmTrap(e)) {
        trap = new WebAssembly.RuntimeError(
          `condition "${c.name}": ${c.lastError}`,
        );
      }
      return 1;
    }
  };
  const fnIdx = mod.addFunction(
    fn as unknown as (...args: unknown[]) => unknown,
    "iiiiiii",
  );
  return {
    conditions,
    fnIdx,
    trap: () => trap,
    release() {
      mod.removeFunction(fnIdx);
      release();
    },
  };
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
  | { ok: false; rc: number; message: string; failedNode?: number }
> {
  if (wire.method !== "lm-forward") {
    throw new Error(`Unknown tree fit method "${String(wire.method)}"`);
  }
  const handles = await addTreeModels(mod, wire.models, compile);
  let hosts: TreeFitHosts | undefined;
  try {
    if (wire.hosts?.length) hosts = await startHosts(mod, wire, compile);
  } catch (e) {
    handles.release();
    throw e;
  }
  const releaseAll = () => {
    hosts?.release();
    handles.release();
  };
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
    if (rc === 0 && hosts) {
      rc = mod._jacobian_tree_host(
        wire.hosts!.length,
        i32(wire.hosts!.map((h) => h.rows)),
        hosts.fnIdx,
      );
    }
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
        0,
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
    releaseAll();
    throw e;
  } finally {
    for (const ptr of ptrs) mod._free(ptr);
  }
  const trap = hosts?.trap();
  if (trap) throw trap;
  if (rc !== 0) {
    const failed = mod._jacobian_failed_experiment();
    const host = hosts?.conditions[failed - wire.nodeNames.length];
    releaseAll();
    return {
      ok: false,
      rc,
      message: treeFitInitError(rc, wire, failed, host?.lastError),
      ...(rc === -9 ? { failedNode: failed } : {}),
    };
  }
  return { ok: true, session: { handles, ...(hosts ? { hosts } : {}) } };
}

/**
 * Throws the trap a host experiment's nested run hit during the last call
 * into the session (`jacobian_init_tree`, `jacobian_chunk`, the getters
 * that evaluate): the instance is unusable, so the fit fails with it.
 */
export function throwHostTrap(session: TreeFitSession): void {
  const trap = session.hosts?.trap();
  if (trap) throw trap;
}

/** `jacobian_chunk(maxfev)` of a tree fit, failing with a host experiment's trap. */
export function treeFitChunk(
  mod: EmscriptenModule,
  session: TreeFitSession,
  maxfev: number,
): number {
  const info = mod._jacobian_chunk(maxfev);
  throwHostTrap(session);
  return info;
}

/** Frees the fit session and every model handle and table slot it registered. */
export function freeTreeFit(
  mod: EmscriptenModule,
  session: TreeFitSession,
): void {
  mod._jacobian_free();
  session.hosts?.release();
  session.handles.release();
}

/**
 * The number of residual rows before the priors: fit_tree.h's data rows,
 * then the host experiments' (their predictions are NaN).
 */
export function treeFitRows(wire: TreeFitWire): number {
  const hosts = (wire.hosts ?? []).reduce((a, h) => a + h.rows, 0);
  return wire.targets.length * wire.obsN.reduce((a, b) => a + b, 0) + hosts;
}
