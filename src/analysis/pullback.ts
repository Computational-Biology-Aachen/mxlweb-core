/**
 * Cotangents of scenario outputs onto a taped op tree's rows, and its θ back
 * onto names: the host side of `TreeAdjoint.backward` for a wire of
 * `lowerSegment(..., { mode: "adjoint" })`, as MxlPy's `NativeTree._cotangents`
 * (`adjoint_sensitivities/_native_tree.py`). `runTreeAdjoint` stays the
 * low-level API. `./analysis` exports `rowCotangents`.
 */
import { modelsOf, OT, type TreeRequest } from "../backends/wasm/opTree.js";
import type { TreeResult } from "../backends/wasm/opTree.js";
import {
  runTreeAdjoint,
  type AdjointGradient,
  type TreeAdjointRequest,
} from "../backends/wasm/treeAdjoint.js";
import type { EmscriptenModule } from "../backends/wasm/wasmLoader.js";

/**
 * d loss / d (a scenario's outputs): rows at `time` (output times; NaN: a
 * steady state's one row), columns by observable (a variable or derived
 * value of the row's model). NaN weights nothing; replicates (rows at one
 * time) are summed.
 */
export interface Cotangent {
  time: number[];
  values: Record<string, number[]>;
}

/** MxlPy's `_close`: |a - b| <= 1e-9 max(1, |b|). */
const close = (a: number, b: number) =>
  Math.abs(a - b) <= 1e-9 * Math.max(1, Math.abs(b));

/**
 * Per row of `result` (a taped run of `req`), its cotangent: the row's
 * model's observables (`observables[m]`: its variables, then the derived
 * values its wire carries, `TreeAdjoint.rowWidths`). `scenarioOf[k]` names
 * the scenario node k outputs (undefined: none). Each cotangent time goes
 * to the first row at that output time, in op order (a step's end row
 * belongs to that step, an earlier stage's end row wins over the next
 * stage's first); a time no row of the scenario has throws, as a name no
 * model of the tree observes. A row's model lacking a name skips it.
 */
export function rowCotangents(
  req: TreeRequest,
  result: Pick<TreeResult, "node" | "op" | "tLocal">,
  observables: string[][],
  scenarioOf: Array<string | undefined>,
  cotangents: Record<string, Cotangent>,
): number[][] {
  const { opModel } = modelsOf(req);
  const out = result.op.map((o) =>
    new Array<number>(observables[opModel[o]].length).fill(0),
  );
  const known = new Set(observables.flat());
  const named = new Set(scenarioOf.filter((s) => s !== undefined));
  for (const name of Object.keys(cotangents)) {
    if (!named.has(name)) {
      throw new Error(`Cotangents of "${name}", which no node outputs`);
    }
    for (const c of Object.keys(cotangents[name].values)) {
      if (!known.has(c)) {
        throw new Error(`Cotangents of "${name}" weight "${c}", not an output`);
      }
    }
  }
  // each node's rows by output (EMIT / EMIT_STATE in op order) and their offset
  const rowsOf = req.parent.map(() => [] as number[]);
  result.node.forEach((k, r) => rowsOf[k].push(r));
  const ends: number[] = [];
  let root = 0;
  req.parent.forEach((parent, k) => {
    let offset = parent < 0 ? req.rootOffset[root++] : ends[parent];
    const points: Array<{ offset: number; rows: number[] }> = [];
    const rows = rowsOf[k];
    let at = 0;
    for (let o = req.opStart[k]; o < req.opStart[k] + req.opCount[k]; o++) {
      if (req.opCode[o] === OT.EMIT_STATE) {
        points.push({ offset, rows: [rows[at++]] });
      } else if (req.opCode[o] === OT.EMIT) {
        let run: number[] = [];
        while (at < rows.length && result.op[rows[at]] < o) {
          const r = rows[at++];
          if (run.length > 0 && result.op[run[0]] !== result.op[r]) {
            points.push({ offset, rows: run });
            run = [];
          }
          run.push(r);
        }
        if (run.length > 0) points.push({ offset, rows: run });
        offset += req.dargs[req.opDarg[o]];
      }
    }
    ends.push(offset);
    const name = scenarioOf[k];
    const given = name === undefined ? undefined : cotangents[name];
    if (!given) return;
    const columns = Object.entries(given.values);
    for (const [c, v] of columns) {
      if (v.length !== given.time.length) {
        throw new Error(
          `Cotangents of "${name}": "${c}" has ${v.length} rows, time ${given.time.length}`,
        );
      }
    }
    const left = given.time.map(() => true);
    for (const point of points) {
      for (const r of point.rows) {
        const t = result.tLocal[r] + point.offset;
        const hit = given.time.map(
          (u, i) => left[i] && (Number.isNaN(u) || close(u, t)),
        );
        if (!hit.some(Boolean)) continue;
        const slots = observables[opModel[result.op[r]]];
        for (const [c, v] of columns) {
          const j = slots.indexOf(c);
          if (j < 0) continue;
          for (let i = 0; i < v.length; i++) {
            if (hit[i] && !Number.isNaN(v[i])) out[r][j] += v[i];
          }
        }
        hit.forEach((h, i) => h && (left[i] = false));
      }
    }
    const missed = given.time.filter((_, i) => left[i]);
    if (missed.length > 0) {
      throw new Error(
        `Cotangent times ${missed.join(", ")} of "${name}" aren't output times`,
      );
    }
  });
  return out;
}

/**
 * The gradient over `wrt` (parameter names) of an adjoint's dθ over
 * `theta` ("root:name", `lowerSegment`): each name's blocks summed, i.e.
 * θ feeding every root's parameter of its name and every switch default
 * of it. For a wire whose roots' starts are given; `adjointTree`'s roots
 * start on the host (a scenario's own `parameters` / `initial`), which
 * `adjointGradient` (sensitivities.ts) pulls back.
 */
export function wrtGradient(
  theta: string[],
  grad: ArrayLike<number>,
  wrt: string[],
): number[] {
  const out = wrt.map(() => 0);
  theta.forEach((label, j) => {
    const q = wrt.indexOf(label.slice(label.indexOf(":") + 1));
    if (q >= 0) out[q] += grad[j];
  });
  return out;
}

/** What reads a taped run's rows: {@link rowCotangents}' arguments after the result. */
export interface AdjointCotangents {
  observables: string[][];
  scenarioOf: Array<string | undefined>;
  cotangents: Record<string, Cotangent>;
}

/** A taped run's forward rows and the gradient of its cotangents. */
export interface AdjointRun {
  result: TreeResult;
  gradient: AdjointGradient;
}

/** {@link runAdjoint} wherever it runs (`AnalysisPool.runAdjoint`: in a worker). */
export type RunAdjoint = (
  req: TreeAdjointRequest,
  cot: AdjointCotangents,
) => Promise<AdjointRun>;

/** wasmWorker.ts' `runAdjoint` message: {@link runAdjoint}'s arguments. */
export interface AdjointRunMessage extends AdjointCotangents {
  type: "runAdjoint";
  requestId: string;
  req: TreeAdjointRequest;
}

/** Its reply: the run, or the error (`name`: an `OpTreeAdjointError` subclass's). */
export type AdjointRunReply = { requestId: string } & (
  | (AdjointRun & { err?: undefined })
  | { err: { message: string; name: string } }
);

/**
 * The taped forward of `req` on `mod`, its rows' cotangents
 * ({@link rowCotangents}) and the backward, freeing the tape even on error:
 * the tape never leaves the module (a worker's). The gradient is the
 * wire's dθ and root λ; `adjointGradient` pulls it back onto names.
 */
export async function runAdjoint(
  mod: EmscriptenModule,
  req: TreeAdjointRequest,
  cot: AdjointCotangents,
  compile: (wat: string) => Promise<WebAssembly.Instance>,
): Promise<AdjointRun> {
  const adjoint = await runTreeAdjoint(mod, req, compile);
  try {
    // a failed solve has no rows to weight: backward throws its node's error
    if (adjoint.result.status.some((s) => s < 0)) adjoint.backward([]);
    const rows = rowCotangents(
      req,
      adjoint.result,
      cot.observables,
      cot.scenarioOf,
      cot.cotangents,
    );
    return { result: adjoint.result, gradient: adjoint.backward(rows) };
  } finally {
    adjoint.free();
  }
}
