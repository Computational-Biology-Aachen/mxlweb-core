/**
 * The C executor: each segment is one `ot_run_tree` call of mxl-solvers'
 * op-tree executor in radau5.wasm (backends/wasm/opTree.ts). SET expressions
 * over `init.` / `param.` are compiled by the model's codegen into value
 * functions (`buildWatValues`, op_tree.h's pre / post functions); constants
 * travel as (index, value) pairs. Values only.
 */
import {
  OT,
  OT_NODE_CHECKPOINT,
  OT_NODE_RECORD,
  OT_SOLVERS,
  OT_SS_RHS,
  OT_SS_SENS_IFT,
  OT_SS_WINDOWS,
  opTreeStatus,
  type TreeRequest,
  type TreeResult,
} from "../backends/wasm/opTree.js";
import { type Base, nameRenamer } from "../mathml/index.js";
import type {
  Executor,
  Segment,
  SegmentResult,
  SegmentRow,
} from "./executor.js";

/** One op-tree call, e.g. through a worker (pool.ts) or headless (opTree.ts `runTree`). */
export type RunTree = (req: TreeRequest) => Promise<TreeResult>;

/** `param.<id>` / `init.<id>` → `<id>`, for the model's codegen. */
function plainIds(exprs: Base[]): Base[] {
  const names = new Map<string, string>();
  for (const e of exprs) {
    for (const s of e.getSymbols(new Set())) {
      const [scope, ...rest] = s.split(".");
      if ((scope === "param" || scope === "init") && rest.length > 0) {
        names.set(s, rest.join("."));
      } else {
        throw new Error(`Unknown reference "${s}" in a set value`);
      }
    }
  }
  const rename = nameRenamer(names);
  return exprs.map(rename);
}

/** The flat wire format of `segment` (op_tree.h `OtTree` + roots). */
export function lowerSegment(segment: Segment, requestId = ""): TreeRequest {
  const { model, nodes, solver } = segment;
  const solverId = OT_SOLVERS[solver.method];
  if (solverId === undefined) {
    throw new Error(
      `"${solver.method}" doesn't run in the op-tree executor (radau5.wasm runs ${Object.keys(OT_SOLVERS).join(", ")})`,
    );
  }
  const varNames = model.getNames();
  const parNames = model.getParameterNames();
  const varIdx = new Map(varNames.map((k, i) => [k, i]));
  const parIdx = new Map(parNames.map((k, i) => [k, i]));
  const index = (table: Map<string, number>, kind: string, k: string) => {
    const i = table.get(k);
    if (i === undefined) throw new Error(`Unknown ${kind} "${k}"`);
    return i;
  };
  const req: TreeRequest = {
    type: "opTree",
    requestId,
    rhsWat: model.buildWat(),
    fnWats: [],
    nY: varNames.length,
    nPars: parNames.length,
    parent: [],
    flags: [],
    opStart: [],
    opCount: [],
    opCode: [],
    opIarg: [],
    opDarg: [],
    iargs: [],
    dargs: [],
    rootX: segment.roots.flatMap((r) => r.x),
    rootP: segment.roots.flatMap((r) => r.p),
    rootOffset: segment.roots.map((r) => r.offset),
    solverId,
    rtol: solver.rtol,
    atol: solver.atol,
    nmax: 0,
  };
  const op = (code: number, iargs: number[] = [], dargs: number[] = []) => {
    req.opCode.push(code);
    req.opIarg.push(req.iargs.length);
    req.opDarg.push(req.dargs.length);
    req.iargs.push(...iargs);
    req.dargs.push(...dargs);
  };
  const fn = (exprs: Base[]) => {
    if (exprs.length === 0) return -1;
    req.fnWats.push(model.buildWatValues(plainIds(exprs)));
    return req.fnWats.length - 1;
  };
  for (const node of nodes) {
    req.parent.push(node.parent);
    req.flags.push(OT_NODE_RECORD | (node.checkpoint ? OT_NODE_CHECKPOINT : 0));
    req.opStart.push(req.opCode.length);
    for (const o of node.ops) {
      switch (o.op) {
        case "set": {
          const fp: number[] = [];
          const fx: number[] = [];
          const pre: Base[] = [];
          const cp: Array<[number, number]> = [];
          const cx: Array<[number, number]> = [];
          for (const [k, v] of Object.entries(o.parameters)) {
            const i = index(parIdx, "parameter", k);
            if (typeof v === "number") {
              cp.push([i, v]);
            } else {
              fp.push(i);
              pre.push(v);
            }
          }
          const preX: Base[] = [];
          for (const [k, v] of Object.entries(o.variables)) {
            const i = index(varIdx, "variable", k);
            if (typeof v === "number") {
              cx.push([i, v]);
            } else {
              fx.push(i);
              preX.push(v);
            }
          }
          const qp = Object.entries(o.post?.parameters ?? {});
          const qx = Object.entries(o.post?.variables ?? {});
          const preFn = fn([...pre, ...preX]);
          const postFn = fn([...qp, ...qx].map(([, v]) => v));
          op(
            OT.SET,
            [
              preFn,
              postFn,
              fp.length,
              ...fp,
              fx.length,
              ...fx,
              cp.length,
              ...cp.map(([i]) => i),
              cx.length,
              ...cx.map(([i]) => i),
              qp.length,
              ...qp.map(([k]) => index(parIdx, "parameter", k)),
              qx.length,
              ...qx.map(([k]) => index(varIdx, "variable", k)),
            ],
            [...cp.map(([, v]) => v), ...cx.map(([, v]) => v)],
          );
          break;
        }
        case "restart":
          op(OT.RESTART);
          break;
        case "integrate":
          op(OT.INTEGRATE, [o.grid.length], [o.tEnd, ...o.grid]);
          break;
        case "steady":
          op(
            OT.STEADY,
            [
              o.criterion === "rhs" ? OT_SS_RHS : OT_SS_WINDOWS,
              0,
              OT_SS_SENS_IFT,
              1,
              0,
            ],
            [o.tol, o.tMax ?? 0],
          );
          break;
        case "push":
          op(OT.PUSH);
          break;
        case "pop":
          op(OT.POP);
          break;
        case "emit":
          op(OT.EMIT, [], [o.shift]);
          break;
        case "emitState":
          op(OT.EMIT_STATE);
          break;
        case "discard":
          op(OT.DISCARD);
          break;
      }
    }
    req.opCount.push(req.opCode.length - req.opStart[req.opStart.length - 1]);
  }
  return req;
}

/** The executor running each segment as one {@link RunTree} call. */
export function wasmExecutor(runTree: RunTree): Executor {
  let calls = 0;
  return {
    async run(segment) {
      if (segment.wrt?.length) {
        throw new Error(
          "Forward sensitivities aren't wired into ./analysis yet",
        );
      }
      const req = lowerSegment(segment, `opTree-${calls++}`);
      const res = await runTree(req);
      if (res.err) throw new Error(res.err.message);
      const { nY, nPars } = req;
      const rows: SegmentRow[] = res.node.map((node, r) => ({
        node,
        op: res.op[r] - req.opStart[node],
        t: res.tLocal[r],
        x: res.x.slice(r * nY, (r + 1) * nY),
        p: res.p.slice(r * nPars, (r + 1) * nPars),
      }));
      const out: SegmentResult = {
        rows,
        status: res.status,
        messages: res.status.map((s) => (s < 0 ? opTreeStatus(s) : undefined)),
        checkpoints: new Map(
          Object.entries(res.checkpoints).map(([k, v]) => [Number(k), v]),
        ),
      };
      return out;
    },
  };
}
