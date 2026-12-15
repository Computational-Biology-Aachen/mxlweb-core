/**
 * The C executor: each segment is one `ot_run_tree` call of mxl-solvers'
 * op-tree executor in radau5.wasm or cvode.wasm (backends/wasm/opTree.ts). SET expressions
 * over `init.` / `param.` are compiled by the model's codegen into value
 * functions (`buildWatValues`, op_tree.h's pre / post functions) of the
 * model current at the op; constants travel as (index, value) pairs. Every
 * structure of the segment is its own model handle; a `switch` op is
 * OT_SWITCH. The executor runs values only; `lowerSegment` with
 * `Segment.wrt` also lowers the sensitivity functions, for the op-tree fit
 * (fit.ts).
 */
import {
  OT,
  OT_NODE_CHECKPOINT,
  OT_NODE_RECORD,
  OT_SOLVERS,
  OT_SS_RHS,
  OT_SS_SENS_IFT,
  OT_SS_WINDOWS,
  modelsOf,
  opTreeStatus,
  type TreeModel,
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

/**
 * Per model of `segment`, the parameter each θ (`segment.wrt`) feeds, null
 * where it feeds none (`Segment.wrtParameters`, else θ's own name).
 */
/**
 * Throws if a switch to a structure with parameters `parNames` (sources
 * `srcP`, -1: added at its default) adds back a parameter θ feeds (`fed`):
 * its default would be θ's start, as C writes θ into the roots only (MxlPy
 * refuses it too).
 */
export function checkAddedBack(
  parNames: string[],
  srcP: number[],
  fed: ReadonlySet<string | null>,
): void {
  const back = parNames.filter((k, q) => srcP[q] < 0 && fed.has(k));
  if (back.length > 0) {
    throw new Error(
      `an edit adds back the fitted parameters ${back.map((k) => `"${k}"`).join(", ")}`,
    );
  }
}

export function wrtFeeds(segment: Segment): Array<Array<string | null>> {
  const wrt = segment.wrt ?? [];
  return segment.models.map((model, m) => {
    const pars = new Set(model.getParameterNames());
    const feeds =
      segment.wrtParameters?.[m] ?? wrt.map((k) => (pars.has(k) ? k : null));
    if (feeds.length !== wrt.length) {
      throw new Error(
        `Model ${m}: ${feeds.length} θ parameters, not ${wrt.length}`,
      );
    }
    const seen = new Set<string>();
    for (const k of feeds) {
      if (k === null) continue;
      if (!pars.has(k)) throw new Error(`Model ${m} has no parameter "${k}"`);
      if (seen.has(k)) {
        throw new Error(`Model ${m}: two fitted names feed parameter "${k}"`);
      }
      seen.add(k);
    }
    return feeds;
  });
}

/**
 * The flat wire format of `segment` (op_tree.h `OtTree` + roots). With
 * `segment.wrt` every model carries its sensitivity functions (op_tree.h's
 * `OtModel`): its parameter directions are the parameters θ feeds, in θ's
 * order, so `aug_direct` applies where θ feeds one of its parameters each;
 * SET value functions get their gradients, steady states the model's
 * conserved totals, and a switch's added names dp/dθ rows of 0. With
 * `adjoint` every model also carries what taped runs need (treeAdjoint.ts):
 * df/dx, its VJP over every parameter and the SET value functions' gradients.
 */
export function lowerSegment(
  segment: Segment,
  requestId = "",
  { adjoint = false }: { adjoint?: boolean } = {},
): TreeRequest {
  const { nodes, solver } = segment;
  const solverId = OT_SOLVERS[solver.method];
  if (solverId === undefined) {
    throw new Error(
      `"${solver.method}" doesn't run in the op-tree executor (methods: ${Object.keys(OT_SOLVERS).join(", ")})`,
    );
  }
  const nWrt = segment.wrt?.length ?? 0;
  const feeds = nWrt > 0 ? wrtFeeds(segment) : [];
  const models = segment.models.map((model, m) => {
    const varNames = model.getNames();
    const parNames = model.getParameterNames();
    const wire: TreeModel = {
      rhsWat: model.buildWat(),
      fnWats: [],
      nY: varNames.length,
      nPars: parNames.length,
    };
    if (nWrt > 0) {
      const dirs = feeds[m].filter((k): k is string => k !== null);
      wire.sens = {
        dirPar: dirs.map((k) => parNames.indexOf(k)),
        ...(dirs.length === nWrt
          ? { augDirectWat: model.buildJacobianWat(dirs) }
          : {}),
        augGeneralWat: model.buildJacobianWat(dirs, nWrt),
        link: model.conservationLaws(),
        fnGradWats: [],
      };
    }
    if (adjoint) {
      wire.adjoint = {
        jacWat: model.buildStateJacobianWat(),
        vjpWat: model.buildAdjointWat(parNames),
        fnGradWats: [],
        link: model.conservationLaws(),
      };
    }
    return {
      model,
      varIdx: new Map(varNames.map((k, i) => [k, i])),
      parIdx: new Map(parNames.map((k, i) => [k, i])),
      fed: new Set(feeds[m] ?? []),
      wire,
    };
  });
  const index = (table: Map<string, number>, kind: string, k: string) => {
    const i = table.get(k);
    if (i === undefined) throw new Error(`Unknown ${kind} "${k}"`);
    return i;
  };
  const req: TreeRequest = {
    type: "opTree",
    requestId,
    models: models.map((m) => m.wire),
    parent: [],
    nodeModel: [],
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
  const endModel: number[] = [];
  for (const node of nodes) {
    let current = models[node.model];
    if (!current) throw new Error(`Unknown model ${node.model}`);
    const fn = (exprs: Base[]) => {
      if (exprs.length === 0) return -1;
      const { wire } = current;
      const plain = plainIds(exprs);
      wire.fnWats.push(current.model.buildWatValues(plain));
      if (wire.sens || wire.adjoint) {
        const grad = current.model.buildWatValuesGrad(plain);
        wire.sens?.fnGradWats.push(grad);
        wire.adjoint?.fnGradWats.push(grad);
      }
      return wire.fnWats.length - 1;
    };
    req.parent.push(node.parent);
    req.nodeModel.push(node.model);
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
            const i = index(current.parIdx, "parameter", k);
            if (typeof v === "number") {
              cp.push([i, v]);
            } else {
              fp.push(i);
              pre.push(v);
            }
          }
          const preX: Base[] = [];
          for (const [k, v] of Object.entries(o.variables)) {
            const i = index(current.varIdx, "variable", k);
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
              ...qp.map(([k]) => index(current.parIdx, "parameter", k)),
              qx.length,
              ...qx.map(([k]) => index(current.varIdx, "variable", k)),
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
        case "switch": {
          const target = models[o.model];
          if (!target) throw new Error(`Unknown model ${o.model}`);
          const added = [...o.srcX, ...o.srcP].filter((i) => i < 0).length;
          if (
            o.srcX.length !== target.wire.nY ||
            o.srcP.length !== target.wire.nPars ||
            o.defaults.length !== added
          ) {
            throw new Error(
              "A switch must give every target variable and parameter a source or a default",
            );
          }
          // with sensitivities: a dp/dθ row per added name, 0 (a constant
          // default). One θ feeds would take θ's start value, as C writes θ
          // into the roots only (MxlPy refuses it too).
          checkAddedBack(target.model.getParameterNames(), o.srcP, target.fed);
          op(
            OT.SWITCH,
            [o.model, ...o.srcX, ...o.srcP],
            [...o.defaults, ...new Array<number>(added * nWrt).fill(0)],
          );
          current = target;
          break;
        }
      }
    }
    endModel.push(models.indexOf(current));
    req.opCount.push(req.opCode.length - req.opStart[req.opStart.length - 1]);
  }
  nodes.forEach((node, k) => {
    if (node.parent >= 0 && node.model !== endModel[node.parent]) {
      throw new Error(
        `Node ${k} starts in model ${node.model}, its parent ends in ${endModel[node.parent]}`,
      );
    }
  });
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
      const { opModel } = modelsOf(req);
      let xAt = 0;
      let pAt = 0;
      const rows: SegmentRow[] = res.node.map((node, r) => {
        const { nY, nPars } = req.models[opModel[res.op[r]]];
        const row = {
          node,
          op: res.op[r] - req.opStart[node],
          t: res.tLocal[r],
          x: res.x.slice(xAt, xAt + nY),
          p: res.p.slice(pAt, pAt + nPars),
        };
        xAt += nY;
        pAt += nPars;
        return row;
      });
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
