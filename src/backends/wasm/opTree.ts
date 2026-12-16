/**
 * opTree.ts — one call of mxl-solvers' op-tree executor (op_tree.h,
 * `ot_run_tree`) on radau5.wasm or cvode.wasm, independent of how the runtime was loaded:
 * wasmWorker.ts runs it for `{type: "opTree"}` messages, nodeLoader.ts makes it
 * usable headless. The request is the flat wire format, built by
 * `analysis/wasmExecutor.ts`; values only (n_wrt = 0), `addTreeModels` also
 * registers the sensitivity functions the op-tree fit (treeFit.ts) needs and
 * the adjoint functions of taped runs (treeAdjoint.ts). Every model structure
 * the tree uses is compiled and registered before the call; a node starts in
 * `nodeModel[k]` and an `OT.SWITCH` moves it to another one.
 */
import type { EmscriptenModule, Runtime } from "./wasmLoader.js";

/** op_tree.h's op codes. */
export const OT = {
  SET: 0,
  RESTART: 1,
  INTEGRATE: 2,
  STEADY: 3,
  PUSH: 4,
  POP: 5,
  EMIT: 6,
  EMIT_STATE: 7,
  DISCARD: 8,
  SWITCH: 9,
} as const;

/** op_tree.h's node flags, steady-state criteria and node status. */
export const OT_NODE_RECORD = 1;
export const OT_NODE_CHECKPOINT = 2;
export const OT_SS_WINDOWS = 0;
export const OT_SS_RHS = 1;
export const OT_SS_SENS_IFT = 0;
export const OT_SS_SENS_INTEGRATE = 1;
export const OT_OK = 0;
export const OT_SKIPPED = 1;

/** A failed node's status as text (negative solver codes are passed through). */
export function opTreeStatus(code: number): string {
  const known: Record<number, string> = {
    [-100]: "the steady state wasn't reached",
    [-101]: "out of memory",
    [-102]: "a bad op tree",
    [-103]: "unsupported",
    [-104]: "a parameter without a sensitivity direction moved",
    [-105]: "a singular steady-state Jacobian",
    [-106]: "non-finite values",
    [-107]: "Pop without Push",
    [-108]: "the adjoint tape of one integration exceeds max_tape_bytes",
    [-1000]: "CVODE isn't linked into radau5.wasm",
  };
  return known[code] ?? `the solver failed (code ${code})`;
}

/** The solver ids of the methods the op-tree executor runs (fit_experiments.h
 * SOLVER_*). CVODE's run in cvode.wasm, the rest in radau5.wasm
 * ({@link runtimeForSolver}). */
export const OT_SOLVERS: Record<string, number> = {
  radau5: 0,
  dop853: 1,
  dopri5: 2,
  lsoda: 3,
  cvode_bdf: 4,
  cvode_adams: 5,
};

/** The module an executor call with this solver id runs in: CVODE's need
 * cvode.wasm (a superset of radau5.wasm), every other one runs in radau5.wasm. */
export function runtimeForSolver(solverId: number): Runtime {
  return solverId >= OT_SOLVERS.cvode_bdf ? "cvode" : "radau5";
}

/** One model structure of a tree: its RHS (`buildWat`) and SET value functions (`buildWatValues`). */
export interface TreeModel {
  rhsWat: string;
  fnWats: string[];
  nY: number;
  nPars: number;
  /** Forward sensitivities (op_tree.h `OtModel`); the op-tree fit needs them. */
  sens?: TreeModelSens;
  /**
   * Derived fit targets: `buildWatDerived(names)`, its gradient [d/dx, d/dp]
   * per output and (`buildWatDerivedDt`; a taped run with moving output
   * offsets) its ∂/∂time, left out if none reads time.
   */
  derived?: { n: number; wat: string; gradWat: string; dtWat?: string };
  /** What taped runs (treeAdjoint.ts) need besides; derived values there need `derived` too. */
  adjoint?: TreeModelAdjoint;
}

/** A structure's adjoint functions (op_tree.h `OtModel.jac`, `vjp`, `OtValueFn.grad`). */
export interface TreeModelAdjoint {
  /** `buildStateJacobianWat()`: df/dx, column-major. */
  jacWat: string;
  /** `buildAdjointWat(every parameter)`: dlam = -(df/dx)^T lam, dtheta = -lam^T df/dp. */
  vjpWat: string;
  /** Per SET value function (`fnWats`), its gradient (`buildWatValuesGrad`). */
  fnGradWats: string[];
  /** Conserved totals (n_link rows of n_y) for steady states' transposed implicit function theorem. */
  link: number[][];
}

/**
 * A structure's sensitivity functions, op_tree.h's convention: the augmented
 * RHS has n_y (1 + n_dir) values, direction-major; direction j < n_dir_p
 * gets J s_j + df/dp[dirPar[j]], the rest J s_j.
 */
export interface TreeModelSens {
  /** The parameter indices of the parameter directions (n_dir_p). */
  dirPar: number[];
  /** `buildJacobianWat(names)`: used while dp/dθ maps direction r to dirPar[r] (n_wrt = n_dir_p). */
  augDirectWat?: string;
  /** `buildJacobianWat(names, nWrt)`: n_dir_p parameter directions, then nWrt state ones. */
  augGeneralWat: string;
  /** Conserved totals (n_link rows of n_y) for steady-state sensitivities. */
  link: number[][];
  /** Per SET value function (`fnWats`), its gradient (`buildWatValuesGrad`). */
  fnGradWats: string[];
}

/** Registered model handles and their table slots; `release` frees both. */
export interface TreeModelHandles {
  handles: number[];
  release(): void;
}

/**
 * `ot_model_add` of every model (in order: handle i is models[i]), each
 * function compiled by `compile` into the function table. On a failure the
 * models registered so far are released and the error is rethrown.
 */
export async function addTreeModels(
  mod: EmscriptenModule,
  models: TreeModel[],
  compile: (wat: string) => Promise<WebAssembly.Instance>,
): Promise<TreeModelHandles> {
  const fnIdxs: number[] = [];
  const handles: number[] = [];
  const release = () => {
    for (const handle of handles.splice(0)) mod._ot_model_remove(handle);
    for (const idx of fnIdxs.splice(0)) mod.removeFunction(idx);
  };
  const register = async (wat: string, sig = "vidiii") => {
    const instance = await compile(wat);
    const idx = mod.addFunction(
      instance.exports.fcn as (...args: unknown[]) => unknown,
      sig,
    );
    fnIdxs.push(idx);
    return idx;
  };
  const { i32, f64, free } = heapArgs(mod);
  try {
    for (const m of models) {
      const rhs = await register(m.rhsWat);
      const fns: number[] = [];
      for (const wat of m.fnWats) fns.push(await register(wat));
      const sens = m.sens;
      const gradWats = sens?.fnGradWats ?? m.adjoint?.fnGradWats;
      const grads: number[] = [];
      for (const wat of gradWats ?? []) grads.push(await register(wat));
      const jac = m.adjoint ? await register(m.adjoint.jacWat) : 0;
      const direct = sens?.augDirectWat ? await register(sens.augDirectWat) : 0;
      const general = sens ? await register(sens.augGeneralWat) : 0;
      const derived = m.derived ? await register(m.derived.wat) : 0;
      const derivedGrad = m.derived ? await register(m.derived.gradWat) : 0;
      const link = sens?.link ?? m.adjoint?.link ?? [];
      const handle = mod._ot_model_add(
        m.nY,
        m.nPars,
        rhs,
        jac,
        sens?.dirPar.length ?? 0,
        i32(sens?.dirPar ?? []),
        direct,
        general,
        link.length,
        f64(link.flat()),
        fns.length,
        i32(fns),
        gradWats ? i32(grads) : 0,
        m.derived?.n ?? 0,
        derived,
        derivedGrad,
      );
      if (handle < 0) {
        throw new Error(`ot_model_add refused the model (code ${handle})`);
      }
      handles.push(handle);
      if (m.derived?.dtWat) {
        mod._ot_model_set_derived_dt(handle, await register(m.derived.dtWat));
      }
      if (m.adjoint) {
        mod._ot_model_set_vjp(
          handle,
          await register(m.adjoint.vjpWat, "vidiiiii"),
        );
      }
    }
  } catch (e) {
    release();
    throw e;
  } finally {
    free();
  }
  return { handles, release };
}

/** One `ot_run_tree` call: a tree over `models` as op_tree.h's flat arrays. */
export interface TreeRequest {
  type: "opTree";
  requestId: string;
  models: TreeModel[];
  parent: number[];
  /** The model each node starts in (a child: its parent's end model). */
  nodeModel: number[];
  flags: number[];
  opStart: number[];
  opCount: number[];
  opCode: number[];
  opIarg: number[];
  opDarg: number[];
  iargs: number[];
  dargs: number[];
  /** Each root's x / p (its start model's sizes, concatenated in root order) and output offset. */
  rootX: number[];
  rootP: number[];
  rootOffset: number[];
  solverId: number;
  rtol: number;
  atol: number;
  /** Steps per integration; <= 0: 500000. */
  nmax: number;
  /** Forward sensitivities and adjoints: the number of directions θ (default 0). */
  nWrt?: number;
  /** What each θ is (`lowerSegment`: θ's names, or "root:parameter" of an adjoint). */
  theta?: string[];
  /** Forward: each root's dx/dθ (nWrt rows of its start model's nY, S[r nY + i]), concatenated in root order. */
  rootS?: number[];
  /** Each root's dp/dθ (nWrt rows of its start model's nPars, P[r nPars + q]), concatenated in root order. */
  rootPSens?: number[];
  /**
   * Per op, -1 or (an INTEGRATE) an offset into dargs of 3 nWrt values:
   * dτ_start/dθ and dτ_end/dθ of a moving step boundary on the run's clock,
   * then dO/dθ of the run's start on the output clock. Default: all -1.
   */
  opTau?: number[];
}

export interface TreeResult {
  requestId?: string;
  /** Every emitted row: node, op, local time, x and p (concatenated; each row its op's model's nY / nPars: {@link modelsOf}). */
  node: number[];
  op: number[];
  tLocal: number[];
  /** Output time (the emitting op's output offset + local time); `readTreeResult` fills it. */
  tOut?: number[];
  x: number[];
  p: number[];
  /** With sensitivities (`runTree`): each row's dx/dθ, nWrt rows of its nY (S[r nY + i]), concatenated. */
  rowS?: number[];
  /** OT_OK, OT_SKIPPED or a negative failure code, per node. */
  status: number[];
  /**
   * Final states of the OT_NODE_CHECKPOINT nodes that succeeded (in each
   * node's end model); with `nWrt > 0` (`runTree`) also S and P (as
   * `rootS` / `rootPSens`), the output offset and the run's clock.
   */
  checkpoints: Record<
    number,
    {
      x: number[];
      p: number[];
      s?: number[];
      pSens?: number[];
      offset?: number;
      clock?: number;
    }
  >;
  err?: { message: string };
}

/**
 * The model in effect at each op (of a SWITCH: the one it leaves) and at
 * each node's end, as op_tree.h's `ot_models_of`.
 */
export function modelsOf(req: TreeRequest): {
  opModel: number[];
  endModel: number[];
} {
  const opModel = new Array<number>(req.opCode.length).fill(0);
  const endModel = new Array<number>(req.parent.length).fill(0);
  req.parent.forEach((_, k) => {
    let m = req.nodeModel[k];
    const start = req.opStart[k];
    for (let o = start; o < start + req.opCount[k]; o++) {
      opModel[o] = m;
      if (req.opCode[o] === OT.SWITCH) m = req.iargs[req.opIarg[o]];
    }
    endModel[k] = m;
  });
  return { opModel, endModel };
}

/**
 * Runs `req` on `mod` (radau5.wasm, or cvode.wasm for a CVODE solver id). `compile` turns WAT into an instance
 * sharing `mod`'s memory. Throws if the executor refuses the tree; node
 * failures come back per node in `status`.
 */
export async function runTree(
  mod: EmscriptenModule,
  req: TreeRequest,
  compile: (wat: string) => Promise<WebAssembly.Instance>,
): Promise<TreeResult> {
  const { handles, release } = await addTreeModels(mod, req.models, compile);
  try {
    return runTreeOn(mod, req, handles);
  } finally {
    release();
  }
}

/**
 * {@link runTree} on registered model handles (`handles[i]`: `req.models[i]`),
 * synchronously: a fit's host experiment runs it inside a C callback. The
 * result also carries each row's S (`rowS`) with `req.nWrt > 0`.
 */
export function runTreeOn(
  mod: EmscriptenModule,
  req: TreeRequest,
  handles: number[],
): TreeResult {
  const { i32, f64, free } = heapArgs(mod);
  try {
    const nNodes = req.parent.length;
    const rc = mod._ot_run_tree(
      handles.length,
      i32(handles),
      nNodes,
      i32(req.parent),
      i32(req.nodeModel),
      i32(req.flags),
      i32(req.opStart),
      i32(req.opCount),
      req.opCode.length,
      i32(req.opCode),
      0,
      req.opTau ? i32(req.opTau) : 0,
      i32(req.opIarg),
      i32(req.opDarg),
      req.iargs.length,
      i32(req.iargs),
      req.dargs.length,
      f64(req.dargs),
      f64(req.rootX),
      f64(req.rootP),
      req.rootS ? f64(req.rootS) : 0,
      req.rootPSens ? f64(req.rootPSens) : 0,
      f64(req.rootOffset),
      req.solverId,
      req.rtol,
      req.atol,
      req.nmax,
      req.nWrt ?? 0,
    );
    if (rc !== 0) {
      throw new Error(
        `the op-tree executor refused the tree (${opTreeStatus(rc)})`,
      );
    }
    return readTreeResult(mod, req, { sens: true });
  } finally {
    mod._ot_result_free();
    free();
  }
}

/**
 * The rows, statuses and checkpoints of the last `ot_run_tree` /
 * `ot_run_tree_taped` call of `req` on `mod`, copied out of its result buffer.
 */
export function readTreeResult(
  mod: EmscriptenModule,
  req: TreeRequest,
  { sens = false }: { sens?: boolean } = {},
): TreeResult {
  const { out, ints, doubles, free } = heapArgs(mod);
  try {
    const nNodes = req.parent.length;
    const n = mod._ot_result_rows();
    const nx = mod._ot_result_x_len();
    const np = mod._ot_result_p_len();
    const nodePtr = out(n, 4);
    const opPtr = out(n, 4);
    const tPtr = out(n, 8);
    const tOutPtr = out(n, 8);
    const xPtr = out(nx, 8);
    const pPtr = out(np, 8);
    const nWrt = sens ? (req.nWrt ?? 0) : 0;
    const sPtr = nWrt > 0 ? out(nWrt * nx, 8) : 0;
    mod._ot_result_get_rows(nodePtr, opPtr, tOutPtr, tPtr, xPtr, pPtr, sPtr, 0);
    const statusPtr = out(nNodes, 4);
    mod._ot_result_get_status(statusPtr);
    const checkpoints: TreeResult["checkpoints"] = {};
    const { endModel } = modelsOf(req);
    const maxY = Math.max(...req.models.map((m) => m.nY));
    const maxP = Math.max(...req.models.map((m) => m.nPars));
    const cx = out(maxY, 8);
    const cp = out(maxP, 8);
    const cs = nWrt > 0 ? out(nWrt * maxY, 8) : 0;
    const cP = nWrt > 0 ? out(nWrt * maxP, 8) : 0;
    const oc = out(2, 8);
    for (let k = 0; k < nNodes; k++) {
      if (!(req.flags[k] & OT_NODE_CHECKPOINT)) continue;
      const { nY, nPars } = req.models[endModel[k]];
      if (mod._ot_result_get_checkpoint(k, cx, cp, cs, cP, oc) === 0) {
        const [offset, clock] = doubles(oc, 2);
        checkpoints[k] = {
          x: doubles(cx, nY),
          p: doubles(cp, nPars),
          ...(nWrt > 0
            ? {
                s: doubles(cs, nWrt * nY),
                pSens: doubles(cP, nWrt * nPars),
                offset,
                clock,
              }
            : {}),
        };
      }
    }
    return {
      node: ints(nodePtr, n),
      op: ints(opPtr, n),
      tLocal: doubles(tPtr, n),
      tOut: doubles(tOutPtr, n),
      x: doubles(xPtr, nx),
      p: doubles(pPtr, np),
      ...(nWrt > 0 ? { rowS: doubles(sPtr, nWrt * nx) } : {}),
      status: ints(statusPtr, nNodes),
      checkpoints,
    };
  } finally {
    free();
  }
}

/**
 * Arguments in `mod`'s heap: `i32` / `f64` copy values in, `out` reserves n
 * values of `bytes` each, `ints` / `doubles` copy them back out; `free`
 * releases every pointer handed out.
 */
export function heapArgs(mod: EmscriptenModule) {
  const ptrs: number[] = [];
  const out = (n: number, bytes: number) => {
    const ptr = mod._malloc(Math.max(n, 1) * bytes);
    ptrs.push(ptr);
    return ptr;
  };
  return {
    out,
    i32(values: ArrayLike<number>) {
      const ptr = out(values.length, 4);
      mod.HEAP32.set(values, ptr / 4);
      return ptr;
    },
    f64(values: ArrayLike<number>) {
      const ptr = out(values.length, 8);
      mod.HEAPF64.set(values, ptr / 8);
      return ptr;
    },
    ints: (ptr: number, len: number) =>
      Array.from(mod.HEAP32.subarray(ptr / 4, ptr / 4 + len)),
    doubles: (ptr: number, len: number) =>
      Array.from(mod.HEAPF64.subarray(ptr / 8, ptr / 8 + len)),
    free() {
      for (const ptr of ptrs.splice(0)) mod._free(ptr);
    },
  };
}
