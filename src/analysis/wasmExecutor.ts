/**
 * The C executor: each segment is one `ot_run_tree` call of mxl-solvers'
 * op-tree executor in radau5.wasm or cvode.wasm (backends/wasm/opTree.ts). SET expressions
 * over `init.` / `param.` are compiled by the model's codegen into value
 * functions (`buildWatValues`, op_tree.h's pre / post functions) of the
 * model current at the op; constants travel as (index, value) pairs. Every
 * structure of the segment is its own model handle; a `switch` op is
 * OT_SWITCH. The executor runs values only; `lowerSegment` with
 * `mode` `fit` / `forward` also lowers the sensitivity functions over
 * `Segment.wrt`, for the op-tree fit (fit.ts) and forward analyses, and
 * `adjoint` a taped run's wire
 * (sensitivities.ts).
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
import type { TreeAdjointRequest } from "../backends/wasm/treeAdjoint.js";
import { Base, nameRenamer } from "../mathml/index.js";
import type { ModelBuilderBase } from "../modelBuilderBase.js";
import type {
  DurationTerm,
  Executor,
  Moving,
  Segment,
  SegmentResult,
  SegmentRow,
} from "./executor.js";
import { durationRow } from "./durations.js";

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
 * Per model of `segment`, the parameter each θ (`segment.wrt`) feeds: its
 * own name, null where the model has none.
 */
export function wrtFeeds(segment: Segment): Array<Array<string | null>> {
  const wrt = segment.wrt ?? [];
  return segment.models.map((model) => {
    const pars = new Set(model.getAllAddressableNames());
    return wrt.map((k) => (pars.has(k) ? k : null));
  });
}

/**
 * What a wire lowers (`LowerOptions.mode`):
 * - `values`: the executor's run (no `Segment.wrt`).
 * - `fit`: a tree fit over `Segment.wrt`: every model carries its
 *   sensitivity functions, its parameter directions the parameters θ feeds,
 *   in θ's order, so `aug_direct` applies where θ feeds one of its
 *   parameters each; a switch's added parameter θ feeds gets its unit row
 *   (C writes θ into its default, as into the roots), other added names 0.
 * - `forward`: a forward analysis over `Segment.wrt`, as MxlPy's
 *   `run_forward`: directions per model (`Segment.directions`, then
 *   `switched_wrt`), a switch's added names their default rows
 *   (`forward_switch_rows`), the roots' S / dp/dθ seeds and `opTau` rows.
 * - `adjoint`: a taped run's wire (treeAdjoint.ts), as MxlPy's adjoint
 *   `Lowering`: θ is every parameter name of the segment's models per root
 *   ("root:name", `theta`; no `Segment.wrt`), each root's dp/dθ its
 *   identity block, a switch's added parameter a unit row of its root's
 *   block, and moving step boundaries `opTau` rows; the roots' host-side
 *   starts are pulled back by the caller.
 */
export type LowerMode = "values" | "fit" | "forward" | "adjoint";

/** What {@link lowerSegment} lowers. */
export interface LowerOptions {
  /** The wire's kind (default `values`), see {@link LowerMode}. */
  mode?: LowerMode;
  /** Per model, derived values its rows carry (fit targets, cotangents). */
  derived?: string[][];
  /**
   * An adjoint's parameter names per root block (default every parameter of
   * the segment's models): the others are constants of the taped run.
   */
  theta?: string[];
}

/**
 * The flat wire format of `segment` (op_tree.h `OtTree` + roots), as
 * `mode` (see {@link LowerMode}). Sensitivity wires' models carry SET value
 * functions' gradients, steady states the model's conserved totals; an
 * adjoint's models carry what taped runs need: df/dx and its VJP over every
 * parameter.
 */
export function lowerSegment(
  segment: Segment,
  requestId: string,
  options: LowerOptions & { mode: "adjoint" },
): TreeAdjointRequest;
export function lowerSegment(
  segment: Segment,
  requestId?: string,
  options?: LowerOptions,
): TreeRequest;
export function lowerSegment(
  segment: Segment,
  requestId = "",
  { mode = "values", derived = [], theta: thetaNames }: LowerOptions = {},
): TreeRequest {
  const { nodes, solver } = segment;
  const solverId = OT_SOLVERS[solver.method];
  if (solverId === undefined) {
    throw new Error(
      `"${solver.method}" doesn't run in the op-tree executor (methods: ${Object.keys(OT_SOLVERS).join(", ")})`,
    );
  }
  const wrt = segment.wrt ?? [];
  const fit = mode === "fit";
  const forward = mode === "forward";
  const adjoint = mode === "adjoint";
  if ((fit || forward) !== wrt.length > 0) {
    throw new Error(
      fit || forward
        ? `A ${mode} wire needs Segment.wrt`
        : `A ${mode} wire takes no Segment.wrt`,
    );
  }
  if (thetaNames && !adjoint) {
    throw new Error(`A ${mode} wire takes no theta (Segment.wrt)`);
  }
  const varNames = segment.models.map((m) => m.getNames());
  const parNames = segment.models.map((m) => m.getAllAddressableNames());

  // each node's root, each root's node
  const rootOf: number[] = [];
  const rootNode: number[] = [];
  nodes.forEach((n, k) => {
    if (n.parent < 0) rootNode.push(k);
    rootOf.push(n.parent < 0 ? rootNode.length - 1 : rootOf[n.parent]);
  });
  if (rootNode.length !== segment.roots.length) {
    throw new Error(
      `${rootNode.length} root nodes, ${segment.roots.length} root starts`,
    );
  }

  // θ: the adjoint's (root, name) blocks, or wrt
  const allNames = new Set(parNames.flat());
  for (const k of thetaNames ?? []) {
    if (!allNames.has(k)) throw new Error(`Unknown parameter "${k}" in theta`);
  }
  const names = adjoint
    ? [...new Set(thetaNames ?? allNames)].sort((a, b) =>
        a < b ? -1 : a > b ? 1 : 0,
      )
    : [];
  const nameIdx = new Map(names.map((k, i) => [k, i]));
  const theta = adjoint
    ? rootNode.flatMap((_, b) => names.map((k) => `${b}:${k}`))
    : wrt;
  const nWrt = theta.length;
  const unit = (j: number) => {
    const row = new Array<number>(nWrt).fill(0);
    row[j] = 1;
    return row;
  };

  const wrtVariables = fittedVariables(segment, varNames);
  // parameter directions per model
  const feeds = fit ? wrtFeeds(segment) : [];
  const dirs: string[][] = fit
    ? feeds.map((f, m) => [
        ...new Set([
          ...f.filter((k): k is string => k !== null),
          ...segment.models[m].eventParameters(),
        ]),
      ])
    : forward
      ? forwardDirections(segment, parNames, varNames)
      : [];

  const models = segment.models.map((model, m) => {
    const wire: TreeModel = {
      rhsWat: model.buildWat(),
      fnWats: [],
      nY: varNames[m].length,
      nPars: parNames[m].length,
    };
    const events = model.buildWatEvents({ gradients: mode !== "values" });
    if (events) wire.events = events;
    if (fit || forward) {
      const d = dirs[m];
      wire.sens = {
        dirPar: d.map((k) => parNames[m].indexOf(k)),
        ...(d.length === nWrt
          ? { augDirectWat: model.buildJacobianWat(d) }
          : {}),
        augGeneralWat: model.buildJacobianWat(d, nWrt),
        link: model.conservationLaws(),
        fnGradWats: [],
      };
    }
    if (adjoint) {
      wire.adjoint = {
        jacWat: model.buildStateJacobianWat(),
        vjpWat: model.buildAdjointWat(parNames[m]),
        fnGradWats: [],
        link: model.conservationLaws(),
      };
    }
    const out = derived[m] ?? [];
    if (out.length > 0) {
      wire.derived = {
        n: out.length,
        wat: model.buildWatDerived(out),
        gradWat: model.buildWatDerivedGrad(out, parNames[m]),
      };
    }
    return {
      model,
      varIdx: new Map(varNames[m].map((k, i) => [k, i])),
      parIdx: new Map(parNames[m].map((k, i) => [k, i])),
      wire,
    };
  });
  const index = (table: Map<string, number>, kind: string, k: string) => {
    const i = table.get(k);
    if (i === undefined) throw new Error(`Unknown ${kind} "${k}"`);
    return i;
  };

  // the roots' seeds: forward S and dp/dθ, the adjoint's identity blocks
  const rootPSens: number[][][] = segment.roots.map((r, b) => {
    const m = nodes[rootNode[b]].model;
    const pars = parNames[m] ?? [];
    if (adjoint) {
      return theta.map((_, j) =>
        pars.map((q) => {
          const i = nameIdx.get(q);
          return i !== undefined && b * names.length + i === j ? 1 : 0;
        }),
      );
    }
    if (!forward) return [];
    const p =
      r.pSens ??
      wrt.map((k) => pars.map((q) => (q === k && dirs[m].includes(k) ? 1 : 0)));
    if (p.length !== nWrt || p.some((row) => row.length !== pars.length)) {
      throw new Error(`Root ${b}: dp/dθ isn't ${nWrt} rows of ${pars.length}`);
    }
    return p;
  });
  const rootS: number[][][] = forward
    ? segment.roots.map((r, b) => {
        const nY = varNames[nodes[rootNode[b]].model].length;
        const s = r.xSens ?? wrt.map(() => new Array<number>(nY).fill(0));
        if (s.length !== nWrt || s.some((row) => row.length !== nY)) {
          throw new Error(`Root ${b}: dx/dθ isn't ${nWrt} rows of ${nY}`);
        }
        return s;
      })
    : [];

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
  // parameters set on the path to each node, its own ops included
  const setOnPath: Array<Set<string>> = [];
  const taus: Array<{ o: number; k: number; moving: Moving }> = [];
  nodes.forEach((node, k) => {
    let current = models[node.model];
    if (!current) throw new Error(`Unknown model ${node.model}`);
    const sets = new Set(node.parent >= 0 ? setOnPath[node.parent] : []);
    for (const q of current.model.eventParameters()) sets.add(q);
    setOnPath.push(sets);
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
    req.flags.push(
      (node.record === false ? 0 : OT_NODE_RECORD) |
        (node.checkpoint ? OT_NODE_CHECKPOINT : 0),
    );
    req.opStart.push(req.opCode.length);
    for (const o of node.ops) {
      switch (o.op) {
        case "set": {
          const fp: number[] = [];
          const fx: number[] = [];
          const pre: Base[] = [];
          const cp: Array<[number, number]> = [];
          const cx: Array<[number, number]> = [];
          for (const [key, v] of Object.entries(o.parameters)) {
            const i = index(current.parIdx, "parameter", key);
            sets.add(key);
            if (typeof v === "number") {
              cp.push([i, v]);
            } else {
              fp.push(i);
              pre.push(v);
            }
          }
          const preX: Base[] = [];
          for (const [key, v] of Object.entries(o.variables)) {
            const i = index(current.varIdx, "variable", key);
            if (typeof v === "number") {
              cx.push([i, v]);
            } else {
              fx.push(i);
              preX.push(v);
            }
          }
          const qp = Object.entries(o.post?.parameters ?? {});
          const qx = Object.entries(o.post?.variables ?? {});
          for (const [key] of qp) sets.add(key);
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
              ...qp.map(([key]) => index(current.parIdx, "parameter", key)),
              qx.length,
              ...qx.map(([key]) => index(current.varIdx, "variable", key)),
            ],
            [...cp.map(([, v]) => v), ...cx.map(([, v]) => v)],
          );
          break;
        }
        case "restart":
          op(OT.RESTART);
          break;
        case "integrate":
          if ((forward || adjoint) && o.moving) {
            taus.push({ o: req.opCode.length, k, moving: o.moving });
          }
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
              (o.atEnd ?? mode === "values") ? 1 : 0,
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
          // a forward run hands on no state rows (MxlPy `Lowering.node`)
          if (!forward) op(OT.EMIT_STATE);
          break;
        case "discard":
          op(OT.DISCARD);
          break;
        case "switch": {
          const target = models[o.model];
          if (!target) throw new Error(`Unknown model ${o.model}`);
          const tx = varNames[o.model];
          const tp = parNames[o.model];
          const addedX = tx.filter((_, i) => o.srcX[i] < 0);
          const addedP = tp.filter((_, q) => o.srcP[q] < 0);
          if (
            o.srcX.length !== tx.length ||
            o.srcP.length !== tp.length ||
            o.defaults.length !== addedX.length + addedP.length
          ) {
            throw new Error(
              "A switch must give every target variable and parameter a source or a default",
            );
          }
          let rows: number[][] = [];
          if (fit) {
            // θ feeds a fitted name wherever a structure has it (fit_tree.h):
            // C replaces its default by θ, with the unit row
            rows = [
              ...addedX.map(() => new Array<number>(nWrt).fill(0)),
              ...addedP.map((q) => {
                const r = feeds[o.model].indexOf(q);
                return r < 0 ? new Array<number>(nWrt).fill(0) : unit(r);
              }),
            ];
          } else if (forward) {
            rows = [
              ...addedX.map((x) =>
                initialRow(target.model, x, wrt, wrtVariables),
              ),
              ...addedP.map((q) => parameterRow(q, wrt, wrtVariables)),
            ];
          } else if (adjoint) {
            const block = rootOf[k] * names.length;
            rows = [
              ...addedX.map(() => new Array<number>(nWrt).fill(0)),
              ...addedP.map((q) => {
                const i = nameIdx.get(q);
                return i === undefined
                  ? new Array<number>(nWrt).fill(0)
                  : unit(block + i);
              }),
            ];
          }
          op(
            OT.SWITCH,
            [o.model, ...o.srcX, ...o.srcP],
            [...o.defaults, ...rows.flat()],
          );
          current = target;
          for (const q of target.model.eventParameters()) sets.add(q);
          break;
        }
      }
    }
    endModel.push(models.indexOf(current));
    req.opCount.push(req.opCode.length - req.opStart[req.opStart.length - 1]);
  });
  nodes.forEach((node, k) => {
    if (node.parent >= 0 && node.model !== endModel[node.parent]) {
      throw new Error(
        `Node ${k} starts in model ${node.model}, its parent ends in ${endModel[node.parent]}`,
      );
    }
  });
  if (!forward && !adjoint) return req;

  // moving step boundaries: their rows after every op's dargs (MxlPy `fill_tau`)
  const opTau = req.opCode.map(() => -1);
  // an adjoint's root dp/dθ is its identity block, so one chain rule serves both
  const row = (terms: DurationTerm[], k: number): number[] | undefined => {
    if (terms.length === 0) return undefined;
    const b = rootOf[k];
    const m = nodes[rootNode[b]].model;
    return durationRow(
      terms,
      {
        model: m,
        parNames: parNames[m],
        p: segment.roots[b].p,
        fixed: setOnPath[k],
      },
      rootPSens[b],
    );
  };
  let shifted = false;
  for (const { o, k, moving } of taus) {
    const start = row(moving.start, k);
    const end = row(moving.end, k);
    let offset = row(moving.offset, k);
    const seed = forward ? segment.roots[rootOf[k]].offsetSens : undefined;
    if (moving.seeded && seed) {
      offset = offset ? offset.map((v, r) => v + seed[r]) : [...seed];
    }
    if (!start && !end && !offset) continue;
    shifted ||= offset !== undefined;
    opTau[o] = req.dargs.length;
    const zero = new Array<number>(nWrt).fill(0);
    req.dargs.push(...(start ?? zero), ...(end ?? zero), ...(offset ?? zero));
  }
  if (shifted || forward) {
    // derived values that read time: ∂h/∂t of rows whose run's start moves
    // (always in a forward wire: a fit's host compiles its models once, so
    // they must not depend on θ)
    models.forEach(({ model, wire }, m) => {
      const dtWat = wire.derived && model.buildWatDerivedDt(derived[m]);
      if (wire.derived && dtWat) wire.derived.dtWat = dtWat;
    });
  }
  return {
    ...req,
    nWrt,
    theta,
    ...(forward ? { rootS: rootS.flatMap((s) => s.flat()) } : {}),
    rootPSens: rootPSens.flatMap((p) => p.flat()),
    opTau,
  };
}

/**
 * Forward analyses: the parameter directions of each model (MxlPy's
 * `ForwardCarrier.switched_wrt`): the root models' `Segment.directions`;
 * a switch's target its fitted parameters, the source's directions it
 * still has, then the parameters it adds.
 */
function forwardDirections(
  segment: Segment,
  parNames: string[][],
  varNames: string[][],
): string[][] {
  const wrt = segment.wrt ?? [];
  const dirs: Array<string[] | undefined> = segment.models.map(() => undefined);
  const reach = (m: number, d: string[]) => {
    const had = dirs[m];
    if (had && had.join("\0") !== d.join("\0")) {
      throw new Error(
        `A structure reached with other sensitivity directions ([${had.join(", ")}], [${d.join(", ")}]): MxlPy runs this scenario`,
      );
    }
    dirs[m] = d;
  };
  const wrtVariables = fittedVariables(segment, varNames);
  const end: number[] = [];
  segment.nodes.forEach((node) => {
    let current = node.model;
    if (node.parent < 0) {
      const own = parNames[current];
      for (const k of segment.directions ?? []) {
        if (!own.includes(k)) {
          throw new Error(`A direction "${k}" the root's model doesn't have`);
        }
      }
      reach(
        current,
        segment.directions ?? [
          ...new Set([
            ...wrt.filter((k) => own.includes(k) && !wrtVariables.has(k)),
            ...segment.models[current].eventParameters(),
          ]),
        ],
      );
    } else {
      current = end[node.parent];
    }
    for (const o of node.ops) {
      if (o.op !== "switch") continue;
      reach(
        o.model,
        switchedDirections(
          wrt,
          wrtVariables,
          dirs[current]!,
          parNames[current],
          parNames[o.model],
          segment.models[o.model].eventParameters(),
        ),
      );
      current = o.model;
    }
    end.push(current);
  });
  return dirs.map((d) => d ?? []);
}

/** The names of `segment.wrt` that are fitted initial values (`Segment.wrtVariables`). */
function fittedVariables(segment: Segment, varNames: string[][]): Set<string> {
  if (segment.wrtVariables) return new Set(segment.wrtVariables);
  const first = segment.nodes.find((n) => n.parent < 0);
  return new Set(
    first
      ? (segment.wrt ?? []).filter((k) => varNames[first.model].includes(k))
      : [],
  );
}

/**
 * The directions of a switch's target with parameters `free` (MxlPy
 * `ForwardCarrier.switched_wrt`): its fitted parameters, the source's
 * directions `from` it still has, then those it adds to the source's
 * parameters `before` and those its events assign (`assigned`).
 */
export function switchedDirections(
  wrt: string[],
  wrtVariables: ReadonlySet<string>,
  from: string[],
  before: string[],
  free: string[],
  assigned: string[],
): string[] {
  const had = new Set(before);
  return [
    ...new Set([
      ...wrt.filter((k) => free.includes(k) && !wrtVariables.has(k)),
      ...from.filter((k) => free.includes(k)),
      ...free.filter((k) => !had.has(k)),
      ...assigned,
    ]),
  ];
}

/** D (a parameter's default) / dθ, of a parameter a switch adds: fitted 1, else 0. */
export function parameterRow(
  name: string,
  wrt: string[],
  wrtVariables: ReadonlySet<string>,
): number[] {
  return wrt.map((k) => (k === name && !wrtVariables.has(k) ? 1 : 0));
}

/**
 * D (a variable's default initial value) / dθ, of a variable a switch adds
 * (MxlPy `ForwardCarrier._default_rows`): a fitted initial value 1, a
 * constant 0. MxlPy runs initial assignments (finite differences).
 */
export function initialRow(
  model: ModelBuilderBase,
  name: string,
  wrt: string[],
  wrtVariables: ReadonlySet<string>,
): number[] {
  const value = model.variables.get(name)?.value;
  if (value instanceof Base) {
    throw new Error(
      `An edit adds the variable "${name}" with an initial assignment: its sensitivities need MxlPy`,
    );
  }
  return wrt.map((k) => (k === name && wrtVariables.has(k) ? 1 : 0));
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
