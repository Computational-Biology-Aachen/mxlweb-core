/**
 * treeAdjoint.ts — adjoint sensitivities of an op tree (op_tree.h
 * "Adjoints": `ot_run_tree_taped`, `ot_backward_flat`) on radau5.wasm or
 * cvode.wasm, independent of how the runtime was loaded.
 *
 * The taped forward runs the tree values only, as `runTree`, and keeps a
 * tape; `backward` then pulls cotangents of the emitted rows back to dθ (the
 * `nWrt` directions: the roots' dp/dθ seeds and the switches' default rows)
 * and λ at every root. One tape serves any number of backward calls; the
 * caller frees it (and the model handles it borrows) with `free`, in a
 * `finally`. A module holds one tape at a time, so a second
 * `runTreeAdjoint` on the same module needs the first freed.
 *
 * Every INTEGRATE / STEADY is taped (all or none, op_tree.h OT_FLAG_TAPE).
 * Solvers: RADAU5, LSODA and (in cvode.wasm, {@link runtimeForSolver}) CVODE
 * BDF / Adams; DOP853 / DOPRI5 have no discrete adjoint, and a CVODE id in
 * radau5.wasm is refused ({@link AdjointUnsupportedError}).
 */
import {
  addTreeModels,
  heapArgs,
  modelsOf,
  OT,
  opTreeStatus,
  readTreeResult,
  type TreeModelHandles,
  type TreeRequest,
  type TreeResult,
} from "./opTree.js";
import type { EmscriptenModule } from "./wasmLoader.js";

/** op_tree.h's op flag: record an adjoint tape. */
export const OT_FLAG_TAPE = 1;
const OT_UNSUPPORTED = -103;
const OT_TAPE_TOO_LARGE = -108;

/**
 * A taped tree: `runTree`'s request, every model with its `adjoint`
 * functions (`lowerSegment(segment, id, { adjoint: true })`). With
 * `nWrt > 0` a switch's dargs carry its added names' dp/dθ rows, as for
 * forward sensitivities (op_tree.h OT_SWITCH).
 */
export interface TreeAdjointRequest extends TreeRequest {
  /** The number of directions θ. */
  nWrt: number;
  /** Each root's dp/dθ (nWrt rows of its start model's nPars, P[r nPars + q]), concatenated in root order. */
  rootPSens: number[];
  /**
   * Per op, -1 or (an INTEGRATE) an offset into dargs of 2 nWrt values:
   * dτ_start/dθ, then dτ_end/dθ of a moving step boundary. Default: all -1.
   */
  opTau?: number[];
  /** Bytes the integration tapes may hold together (default `DEFAULT_MAX_TAPE_BYTES`, as MxlPy's `Native`; <= 0: no limit); above it the backward re-records them one at a time. */
  maxTapeBytes?: number;
}

/** A failed taped run or backward: op_tree.h's code and the failed node (-1: none). */
export class OpTreeAdjointError extends Error {
  constructor(
    message: string,
    readonly code: number,
    readonly node = -1,
  ) {
    super(message);
    this.name = new.target.name;
  }
}

/** The default tape limit (1 GiB), as MxlPy's `Native.max_tape_bytes`. */
export const DEFAULT_MAX_TAPE_BYTES = 2 ** 30;

/** One integration's tape alone exceeds `maxTapeBytes` (OT_TAPE_TOO_LARGE). */
export class TapeTooLargeError extends OpTreeAdjointError {}

/** The tree, a model or the solver has no adjoint here (OT_UNSUPPORTED). */
export class AdjointUnsupportedError extends OpTreeAdjointError {}

/** A node of the taped forward failed: no gradient (`node`, `code`). */
export class AdjointNodeFailedError extends OpTreeAdjointError {}

function adjointError(
  what: string,
  code: number,
  node: number,
): OpTreeAdjointError {
  const at = node >= 0 ? ` (node ${node})` : "";
  const message = `${what}: ${opTreeStatus(code)}${at}`;
  if (code === OT_TAPE_TOO_LARGE) {
    return new TapeTooLargeError(message, code, node);
  }
  if (code === OT_UNSUPPORTED) {
    return new AdjointUnsupportedError(message, code, node);
  }
  if (node >= 0) return new AdjointNodeFailedError(message, code, node);
  return new OpTreeAdjointError(message, code, node);
}

/** The gradient of Σ cotangent · row: dθ (nWrt) and each root's λ (its model's nY). */
export interface AdjointGradient {
  grad: number[];
  rootLambda: number[][];
}

/** A taped run: its rows, the backward over its tape, and `free`. */
export interface TreeAdjoint {
  /** The forward's rows, statuses and checkpoints, as `runTree`'s. */
  result: TreeResult;
  /** Per row, the length of its cotangent: its op's model's nY, then its derived values. */
  rowWidths: number[];
  /** Bytes of the integration tapes held (0 when the backward re-records them). */
  tapeBytes: number;
  /**
   * dθ and root λ of Σ_r rowCotangents[r] · row r (states, then derived
   * values). Throws an {@link OpTreeAdjointError} (a failed node, an
   * oversized tape, a derived cotangent on an EmitState row).
   */
  backward(rowCotangents: ArrayLike<number>[]): AdjointGradient;
  /** Frees the tape and the model handles; idempotent. */
  free(): void;
}

/** Modules holding a tape (or recording one). */
const taped = new WeakSet<EmscriptenModule>();

/**
 * The taped forward of `req` on `mod` (radau5.wasm, or cvode.wasm for a
 * CVODE solver id). `compile` turns WAT
 * into an instance sharing `mod`'s memory. Throws an
 * {@link OpTreeAdjointError} if the executor refuses the tree; node
 * failures come back in `result.status` and make `backward` throw.
 */
export async function runTreeAdjoint(
  mod: EmscriptenModule,
  req: TreeAdjointRequest,
  compile: (wat: string) => Promise<WebAssembly.Instance>,
): Promise<TreeAdjoint> {
  if (taped.has(mod)) {
    throw new Error("free the previous op-tree adjoint on this module first");
  }
  const missing = req.models.findIndex((m) => !m.adjoint);
  if (missing >= 0) {
    throw new Error(`model ${missing} has no adjoint functions`);
  }
  const { opModel } = modelsOf(req);
  const roots = req.parent.flatMap((p, k) => (p < 0 ? [k] : []));
  const rootNY = roots.map((k) => req.models[req.nodeModel[k]].nY);
  taped.add(mod);
  let handles: TreeModelHandles;
  try {
    handles = await addTreeModels(mod, req.models, compile);
  } catch (e) {
    taped.delete(mod);
    throw e;
  }
  const { release } = handles;
  const { i32, f64, free } = heapArgs(mod);
  let result: TreeResult;
  try {
    const rc = mod._ot_run_tree_taped(
      handles.handles.length,
      i32(handles.handles),
      req.parent.length,
      i32(req.parent),
      i32(req.nodeModel),
      i32(req.flags),
      i32(req.opStart),
      i32(req.opCount),
      req.opCode.length,
      i32(req.opCode),
      i32(
        req.opCode.map((c) =>
          c === OT.INTEGRATE || c === OT.STEADY ? OT_FLAG_TAPE : 0,
        ),
      ),
      i32(req.opTau ?? req.opCode.map(() => -1)),
      i32(req.opIarg),
      i32(req.opDarg),
      req.iargs.length,
      i32(req.iargs),
      req.dargs.length,
      f64(req.dargs),
      f64(req.rootX),
      f64(req.rootP),
      f64(req.rootPSens),
      f64(req.rootOffset),
      req.solverId,
      req.rtol,
      req.atol,
      req.nmax,
      req.nWrt,
      req.maxTapeBytes ?? DEFAULT_MAX_TAPE_BYTES,
    );
    if (rc !== 0) throw adjointError("the taped op-tree run failed", rc, -1);
    result = readTreeResult(mod, req);
  } catch (e) {
    mod._ot_tape_free_flat();
    release();
    taped.delete(mod);
    throw e;
  } finally {
    mod._ot_result_free();
    free();
  }
  const rowWidths = result.op.map((o) => {
    const m = req.models[opModel[o]];
    return m.nY + (m.derived?.n ?? 0);
  });
  const cotLength = mod._ot_tape_cot_len_flat();
  const tapeBytes = mod._ot_tape_bytes_flat();
  let freed = false;
  const adjoint: TreeAdjoint = {
    result,
    rowWidths,
    tapeBytes,
    backward(rowCotangents) {
      if (freed) throw new Error("the op-tree adjoint was freed");
      const failed = mod._ot_tape_failed_node_flat();
      if (failed >= 0) {
        // no gradient: the failed node's code, whatever the cotangents
        const heap = heapArgs(mod);
        try {
          const rc = mod._ot_backward_flat(
            0,
            heap.out(req.nWrt, 8),
            heap.out(
              rootNY.reduce((a, b) => a + b, 0),
              8,
            ),
          );
          throw adjointError("the op-tree backward failed", rc, failed);
        } finally {
          heap.free();
        }
      }
      if (rowCotangents.length !== rowWidths.length) {
        throw new Error(
          `${rowCotangents.length} row cotangents for ${rowWidths.length} rows`,
        );
      }
      const flat: number[] = [];
      rowCotangents.forEach((c, r) => {
        if (c.length !== rowWidths[r]) {
          throw new Error(
            `row ${r}'s cotangent has ${c.length} values, not ${rowWidths[r]}`,
          );
        }
        for (let i = 0; i < c.length; i++) flat.push(c[i]);
      });
      if (flat.length !== cotLength) {
        throw new Error(
          `the tape takes ${cotLength} cotangent values, not ${flat.length}`,
        );
      }
      const heap = heapArgs(mod);
      try {
        const gradPtr = heap.out(req.nWrt, 8);
        const lamLength = rootNY.reduce((a, b) => a + b, 0);
        const lamPtr = heap.out(lamLength, 8);
        const rc = mod._ot_backward_flat(heap.f64(flat), gradPtr, lamPtr);
        if (rc !== 0) {
          throw adjointError(
            "the op-tree backward failed",
            rc,
            mod._ot_tape_failed_node_flat(),
          );
        }
        const lam = heap.doubles(lamPtr, lamLength);
        let at = 0;
        return {
          grad: heap.doubles(gradPtr, req.nWrt),
          rootLambda: rootNY.map((n) => lam.slice(at, (at += n))),
        };
      } finally {
        heap.free();
      }
    },
    free() {
      if (freed) return;
      freed = true;
      mod._ot_tape_free_flat();
      release();
      taped.delete(mod);
    },
  };
  return adjoint;
}
