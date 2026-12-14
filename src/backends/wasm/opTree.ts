/**
 * opTree.ts — one call of mxl-solvers' op-tree executor (op_tree.h,
 * `ot_run_tree`) on radau5.wasm, independent of how the runtime was loaded:
 * wasmWorker.ts runs it for `{type: "opTree"}` messages, nodeLoader.ts makes it
 * usable headless. The request is the flat wire format, built by
 * `analysis/wasmExecutor.ts`; values only (n_wrt = 0), `addTreeModels` also
 * registers the sensitivity functions the op-tree fit (treeFit.ts) needs. Every model structure
 * the tree uses is compiled and registered before the call; a node starts in
 * `nodeModel[k]` and an `OT.SWITCH` moves it to another one.
 */
import type { EmscriptenModule } from "./wasmLoader.js";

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
    [-1000]: "CVODE isn't linked into radau5.wasm",
  };
  return known[code] ?? `the solver failed (code ${code})`;
}

/** The radau5.wasm solver ids of the methods it runs (op_tree.h / fit_experiments.h). */
export const OT_SOLVERS: Record<string, number> = {
  radau5: 0,
  dop853: 1,
  dopri5: 2,
  lsoda: 3,
};

/** One model structure of a tree: its RHS (`buildWat`) and SET value functions (`buildWatValues`). */
export interface TreeModel {
  rhsWat: string;
  fnWats: string[];
  nY: number;
  nPars: number;
  /** Forward sensitivities (op_tree.h `OtModel`); the op-tree fit needs them. */
  sens?: TreeModelSens;
  /** Derived fit targets: `buildWatDerived(names)` and its gradient [d/dx, d/dp] per output. */
  derived?: { n: number; wat: string; gradWat: string };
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
  const register = async (wat: string) => {
    const instance = await compile(wat);
    const idx = mod.addFunction(
      instance.exports.fcn as (...args: unknown[]) => unknown,
      "vidiii",
    );
    fnIdxs.push(idx);
    return idx;
  };
  const ptrs: number[] = [];
  const i32 = (values: number[]) => {
    const ptr = mod._malloc(Math.max(values.length, 1) * 4);
    mod.HEAP32.set(values, ptr / 4);
    ptrs.push(ptr);
    return ptr;
  };
  const f64 = (values: number[]) => {
    const ptr = mod._malloc(Math.max(values.length, 1) * 8);
    mod.HEAPF64.set(values, ptr / 8);
    ptrs.push(ptr);
    return ptr;
  };
  try {
    for (const m of models) {
      const rhs = await register(m.rhsWat);
      const fns: number[] = [];
      for (const wat of m.fnWats) fns.push(await register(wat));
      const sens = m.sens;
      const grads: number[] = [];
      for (const wat of sens?.fnGradWats ?? []) grads.push(await register(wat));
      const direct = sens?.augDirectWat ? await register(sens.augDirectWat) : 0;
      const general = sens ? await register(sens.augGeneralWat) : 0;
      const derived = m.derived ? await register(m.derived.wat) : 0;
      const derivedGrad = m.derived ? await register(m.derived.gradWat) : 0;
      const link = sens?.link ?? [];
      const handle = mod._ot_model_add(
        m.nY,
        m.nPars,
        rhs,
        0,
        sens?.dirPar.length ?? 0,
        i32(sens?.dirPar ?? []),
        direct,
        general,
        link.length,
        f64(link.flat()),
        fns.length,
        i32(fns),
        sens ? i32(grads) : 0,
        m.derived?.n ?? 0,
        derived,
        derivedGrad,
      );
      if (handle < 0) {
        throw new Error(`ot_model_add refused the model (code ${handle})`);
      }
      handles.push(handle);
    }
  } catch (e) {
    release();
    throw e;
  } finally {
    for (const ptr of ptrs) mod._free(ptr);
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
}

export interface TreeResult {
  requestId?: string;
  /** Every emitted row: node, op, local time, x and p (concatenated; each row its op's model's nY / nPars: {@link modelsOf}). */
  node: number[];
  op: number[];
  tLocal: number[];
  x: number[];
  p: number[];
  /** OT_OK, OT_SKIPPED or a negative failure code, per node. */
  status: number[];
  /** Final states of the OT_NODE_CHECKPOINT nodes that succeeded (in each node's end model). */
  checkpoints: Record<number, { x: number[]; p: number[] }>;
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
 * Runs `req` on `mod` (radau5.wasm). `compile` turns WAT into an instance
 * sharing `mod`'s memory. Throws if the executor refuses the tree; node
 * failures come back per node in `status`.
 */
export async function runTree(
  mod: EmscriptenModule,
  req: TreeRequest,
  compile: (wat: string) => Promise<WebAssembly.Instance>,
): Promise<TreeResult> {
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
  const out = (n: number, bytes: number) => {
    const ptr = mod._malloc(Math.max(n, 1) * bytes);
    ptrs.push(ptr);
    return ptr;
  };
  const { handles, release } = await addTreeModels(mod, req.models, compile);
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
      0,
      i32(req.opIarg),
      i32(req.opDarg),
      req.iargs.length,
      i32(req.iargs),
      req.dargs.length,
      f64(req.dargs),
      f64(req.rootX),
      f64(req.rootP),
      0,
      0,
      f64(req.rootOffset),
      req.solverId,
      req.rtol,
      req.atol,
      req.nmax,
      0,
    );
    if (rc !== 0) {
      throw new Error(
        `the op-tree executor refused the tree (${opTreeStatus(rc)})`,
      );
    }
    const n = mod._ot_result_rows();
    const nx = mod._ot_result_x_len();
    const np = mod._ot_result_p_len();
    const nodePtr = out(n, 4);
    const opPtr = out(n, 4);
    const tPtr = out(n, 8);
    const xPtr = out(nx, 8);
    const pPtr = out(np, 8);
    mod._ot_result_get_rows(nodePtr, opPtr, 0, tPtr, xPtr, pPtr, 0, 0);
    const statusPtr = out(nNodes, 4);
    mod._ot_result_get_status(statusPtr);
    const ints = (ptr: number, len: number) =>
      Array.from(mod.HEAP32.subarray(ptr / 4, ptr / 4 + len));
    const doubles = (ptr: number, len: number) =>
      Array.from(mod.HEAPF64.subarray(ptr / 8, ptr / 8 + len));
    const checkpoints: TreeResult["checkpoints"] = {};
    const { endModel } = modelsOf(req);
    const cx = out(Math.max(...req.models.map((m) => m.nY)), 8);
    const cp = out(Math.max(...req.models.map((m) => m.nPars)), 8);
    const oc = out(2, 8);
    for (let k = 0; k < nNodes; k++) {
      if (!(req.flags[k] & OT_NODE_CHECKPOINT)) continue;
      const { nY, nPars } = req.models[endModel[k]];
      if (mod._ot_result_get_checkpoint(k, cx, cp, 0, 0, oc) === 0) {
        checkpoints[k] = { x: doubles(cx, nY), p: doubles(cp, nPars) };
      }
    }
    return {
      node: ints(nodePtr, n),
      op: ints(opPtr, n),
      tLocal: doubles(tPtr, n),
      x: doubles(xPtr, nx),
      p: doubles(pPtr, np),
      status: ints(statusPtr, nNodes),
      checkpoints,
    };
  } finally {
    mod._ot_result_free();
    release();
    for (const ptr of ptrs) mod._free(ptr);
  }
}
