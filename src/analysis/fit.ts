/**
 * Scenario fits through the C op-tree fit (mxl-solvers fit_tree.h,
 * `jacobian_init_tree`): the main-thread builder of a `FitInitRequest` with
 * `layout: "tree"`, the counterpart of MxlPy's `fit/_native_tree.py`.
 *
 * A condition is a model, a scenario (with its `from` chain) and data. Each
 * condition's chain lowers onto one op tree: its prefixes are unrecorded
 * nodes, shared by content between conditions (one run per evaluation), and
 * the observed scenario, retimed to the data's times, is a recorded node
 * whose rows are exactly the data rows. Every structure (a base model with
 * some edits) is compiled once with its sensitivity functions; conditions on
 * different base models share θ through each model's θ map (a fitted name
 * feeds the parameter of the same name). Levenberg–Marquardt with forward
 * sensitivities only.
 *
 * A condition whose step durations read a fitted parameter (moving switch
 * times) is a host experiment instead (fitHost.ts): the C fit calls it back
 * at every trial θ, and it is lowered again there and run as a forward
 * analysis. Its rows follow the tree's data rows.
 *
 * Conditions the C tree can't run are rejected here, each with its reason:
 * NN blocks, initial assignments, fitted initial values, an edit that adds
 * back a fitted parameter, data that doesn't map onto the run's rows, a
 * moving condition whose lowering fails at θ0 (a duration reading the state,
 * a derived target, ...). There is no other backend to hand them to.
 */
import { DEFAULT_SS_T_MAX } from "../backends/wasm/fitExperiments.js";
import { OT_SOLVERS } from "../backends/wasm/opTree.js";
import type { TreeFitPrior, TreeFitWire } from "../backends/wasm/treeFit.js";
import { Base } from "../mathml/index.js";
import type { MxlDataDocument } from "../data.js";
import type { ModelBuilderBase } from "../modelBuilderBase.js";
import type { Segment, SegmentNode, SegmentOp } from "./executor.js";
import {
  DEFAULT_SS_TOL,
  fromChain,
  lowerPieces,
  makeStructure,
  type Piece,
  stableKey,
  type Structure,
} from "./pieces.js";
import {
  HostCondition,
  hostRows,
  retimed,
  sameTime as same,
  timeOrder,
  type TreeFitHost,
} from "./fitHost.js";
import { bindDurations, durationReads, lower, type TreeNode } from "./tree.js";
import type { ModelEdit, Scenario, Simulation } from "./types.js";
import { editedModel } from "./run.js";
import { checkAddedBack, lowerSegment, wrtFeeds } from "./wasmExecutor.js";

/** Observations of one condition: rows at `time`, columns by target name (NaN: missing). */
export interface FitData {
  /** Output times (the scenario's, after its `from` chain); one row for a steady state. */
  time: number[];
  values: Record<string, number[]>;
  /** Per target, its residuals' scale (default 1). */
  scale?: Record<string, number>;
}

export interface FitCondition {
  /** In messages (default: the scenario's id). */
  name?: string;
  model: ModelBuilderBase;
  /** The observed scenario's id in `scenarios`. */
  scenario: string;
  /** The observed scenario and every one its `from` chain names. */
  scenarios: Record<string, Scenario>;
  data: FitData;
  /** Columns a `setData` edit reads (`data.<name>`, as an analysis' `data`). */
  modelData?: Record<string, number[]>;
}

export interface TreeFitOptions {
  /** The fitted parameters; each feeds the parameter of its name in every model that has it. */
  theta: string[];
  /** Start values (default: the value of the first condition's model that has it). */
  theta0?: number[];
  /** Per θ: fit ln θ (θ0 > 0). Default false. */
  log?: boolean[];
  /** Prior rows; scale 0 makes [lo, hi] a hard box. */
  priors?: Array<Omit<TreeFitPrior, "theta"> & { theta: string }>;
  /**
   * One solver for every condition (default radau5, rtol 1e-8, atol 1e-10);
   * it wins over a scenario's own rtol / atol.
   */
  solver?: { method: TreeFitSolver; rtol: number; atol: number };
  /**
   * Steady-state tolerance and maximum integration time of every steady
   * state of the fit, which win over a scenario's own `tol` (default 1e-6
   * and 1e6, as the flat fit).
   */
  ssTol?: number;
  ssTMax?: number;
  /** The default simulation of scenarios without one. */
  simulate?: Simulation;
}

/** The solvers of an op-tree fit (CVODE's in cvode.wasm, the rest in radau5.wasm). */
export type TreeFitSolver =
  "radau5" | "dop853" | "dopri5" | "lsoda" | "cvode_bdf" | "cvode_adams";

/**
 * Per-condition problems come back in `rejected`; a call that can't be right
 * for any data (an unknown solver, a fitted name no model has, a prior on a
 * name that isn't fitted, no conditions) throws.
 */
export type TreeFitBuild =
  | { ok: true; wire: TreeFitWire }
  | { ok: false; rejected: Array<{ condition: string; reason: string }> };

/** Why condition `c` can't run in the C tree, or undefined. */
function reason(c: FitCondition, theta: string[]): string | undefined {
  const m = c.model;
  if (m.nnBlocks.size > 0) return "the model has NN blocks";
  if ([...m.variables.values()].some((v) => v.value instanceof Base)) {
    return "the model has initial assignments";
  }
  const vars = new Set(m.getNames());
  const fittedInitial = theta.filter((k) => vars.has(k));
  if (fittedInitial.length > 0) {
    return `initial values are fitted (${fittedInitial.join(", ")})`;
  }
  return undefined;
}

/**
 * The recorded piece's ops with grids cut to the rows the scenario's frame
 * keeps (an emit's `keep`, a later stage's first row dropped, as host.ts
 * `assemble`), and the output time of each row (NaN: a steady state's).
 */
function recordedRows(p: Piece): { ops: SegmentOp[]; times: number[] } {
  const ops = p.ops.map((o) =>
    o.op === "integrate" ? { ...o, grid: [...o.grid] } : o,
  );
  const times: number[] = [];
  let pending: number[] = [];
  let at = 0;
  ops.forEach((o, i) => {
    switch (o.op) {
      case "restart":
      case "discard":
        pending = [];
        break;
      case "integrate":
      case "steady":
        pending.push(i);
        break;
      case "emitState":
        times.push(p.emits[at++].offset);
        break;
      case "emit": {
        const meta = p.emits[at++];
        if (meta.kind !== "emit") break;
        const runs = pending.map((j) => ops[j]);
        if (meta.keep) {
          const keep = meta.keep;
          for (const r of runs) {
            if (r.op === "integrate") {
              r.grid = r.grid.filter((t) => keep.some((k) => same(k, t)));
            }
          }
        }
        if (!meta.first) {
          const r = runs.find((x) => x.op !== "integrate" || x.grid.length > 0);
          if (r?.op === "integrate") r.grid = r.grid.slice(1);
        }
        for (const r of runs) {
          if (r.op === "integrate")
            times.push(...r.grid.map((t) => t + meta.offset));
          else times.push(NaN);
        }
        pending = [];
        break;
      }
    }
  });
  return { ops, times };
}

/**
 * The tree fit of `conditions`: the wire `initTreeFit` / the fit worker
 * (`layout: "tree"`) take, or every rejected condition with its reason.
 */
export function buildTreeFit(
  conditions: FitCondition[],
  options: TreeFitOptions,
): TreeFitBuild {
  const theta = options.theta;
  const solver = options.solver ?? {
    method: "radau5",
    rtol: 1e-8,
    atol: 1e-10,
  };
  const solverId = OT_SOLVERS[solver.method];
  if (solverId === undefined) {
    throw new Error(
      `"${solver.method}" doesn't run in the op-tree fit (methods: ${Object.keys(OT_SOLVERS).join(", ")})`,
    );
  }
  const ssTol = options.ssTol ?? DEFAULT_SS_TOL;
  const ssTMax = options.ssTMax ?? DEFAULT_SS_T_MAX;
  const rejected: Array<{ condition: string; reason: string }> = [];

  // structures, deduplicated by content: the compiled RHS and the defaults
  // (as MxlPy's handles), so conditions on equal models share them and their
  // prefixes; their index is a segment model. Edited models are cached per
  // (base model, its setData columns, edit list).
  const structures: Structure[] = [];
  const byContent = new Map<string, Structure>();
  const byEdits = new Map<ModelBuilderBase, Map<string, Structure>>();
  const structureFor = (c: FitCondition) => (edits: ModelEdit[]) => {
    const table =
      byEdits.get(c.model) ?? byEdits.set(c.model, new Map()).get(c.model)!;
    const key = stableKey([edits, c.modelData ?? null]);
    const cached = table.get(key);
    if (cached) return cached;
    const edited = editedModel(c.model, edits, c.modelData);
    const content = JSON.stringify([
      edited.buildWat(),
      edited.getNames(),
      edited.resolveInitialValues(),
      edited.getParameterNames(),
      edited.resolveParameters(),
      edited.derivedNames(),
    ]);
    let s = byContent.get(content);
    if (!s) {
      s = makeStructure(edited, structures.length);
      byContent.set(content, s);
      structures.push(s);
    }
    table.set(key, s);
    return s;
  };

  const nodes: SegmentNode[] = [];
  const roots: Segment["roots"] = [];
  const nodeNames: string[] = [];
  const obsN: number[] = [];
  // per recorded node: (condition, its data rows in time order)
  const observed: Array<{
    condition: number;
    node: number;
    rows: number[];
    models: Set<number>;
  }> = [];
  const prefixes = new Map<string, number>();
  // per prefix node, the conditions running it (its name in a -9 message)
  const users = new Map<number, string[]>();
  // θ feeds the parameter of its name (wrtFeeds)
  const fitted = new Set(theta);
  const solverFor = () => ({ ...solver });
  // moving conditions: host experiments, after the tree's
  const hosts: TreeFitHost[] = [];

  conditions.forEach((c, ci) => {
    const name = c.name ?? c.scenario;
    const why = reason(c, theta);
    if (why) {
      rejected.push({ condition: name, reason: why });
      return;
    }
    try {
      const chain = fromChain(c.scenarios, c.scenario);
      const chainScenarios = Object.fromEntries(
        chain.map((k) => [k, c.scenarios[k]]),
      );
      const reads = durationReads(chainScenarios, options.simulate);
      if ([...reads].some((k) => fitted.has(k))) {
        // its base structure joins the tree's models: jacobian_init_tree
        // needs a model handle, also for a fit of moving conditions alone
        structureFor(c)([]);
        const file = c.model.buildDataFile();
        hosts.push({
          name,
          model: c.model.buildMxlJson(name),
          ...(file ? { modelFile: JSON.parse(file) as MxlDataDocument } : {}),
          scenario: c.scenario,
          scenarios: chainScenarios,
          data: c.data,
          ...(c.modelData ? { modelData: c.modelData } : {}),
          ...(options.simulate ? { simulate: options.simulate } : {}),
          solver: { ...solver },
          ssTol,
          ssTMax,
          rows: hostRows(c.data),
        });
        return;
      }
      const parameter = (k: string) => c.model.parameters.get(k)?.value;
      const bound = bindDurations(chainScenarios, parameter, {
        ...(options.simulate ? { simulate: options.simulate } : {}),
      });
      const lowerChain = (scenarios: Record<string, Scenario>) => {
        const trees = lower(scenarios, bound.simulate);
        const sf = structureFor(c);
        const { pieces } = lowerPieces(trees, sf, solverFor);
        const path: Piece[] = [];
        for (let n: TreeNode | undefined = trees[0]; n;) {
          path.push(pieces.get(n)!);
          n = n.children[0];
        }
        return path;
      };
      // the data rows in time order, then the scenario retimed to them
      const order = timeOrder(c.data);
      const times = order.map((i) => c.data.time[i]);
      const target = chain[chain.length - 1];
      const start = lowerChain(bound.scenarios).at(-1)!.startOffset;
      if (times.length > 0 && times[0] < start && !same(times[0], start)) {
        throw new Error(
          `the data starts at ${times[0]}, before the scenario's start ${start}`,
        );
      }
      const path = lowerChain({
        ...bound.scenarios,
        [target]: retimed(
          bound.scenarios[target],
          times.map((t) => t - start),
          bound.simulate,
        ),
      });
      const last = path[path.length - 1];
      const rec = recordedRows(last);
      if (rec.times.length !== times.length) {
        throw new Error(
          `the data's ${times.length} rows don't map onto the run's ${rec.times.length} rows`,
        );
      }
      if (!rec.times.every((t, i) => Number.isNaN(t) || same(t, times[i]))) {
        throw new Error("the data's times aren't the run's output times");
      }
      // prefixes: shared by content (structure, start, parent, ops)
      let parent = -1;
      const pieceOps = (p: Piece) => {
        const ops = p === last ? rec.ops : p.ops;
        const head: SegmentOp[] = p.rootSet
          ? [
              {
                op: "set",
                parameters: p.rootSet.parameters,
                variables: p.rootSet.variables,
                ...(p.rootSet.post ? { post: p.rootSet.post } : {}),
              },
            ]
          : [];
        return [...head, ...ops].map((o) =>
          o.op === "steady"
            ? { op: "steady" as const, tol: ssTol, tMax: ssTMax }
            : o,
        );
      };
      const key = (p: Piece, ops: SegmentOp[]) =>
        JSON.stringify([p.structure.id, parent, ops], (_, v: unknown) =>
          v instanceof Base ? `expr:${v.toJs()}` : v,
        );
      const switches = (ops: SegmentOp[]) =>
        ops.flatMap((o) => (o.op === "switch" ? [o.model] : []));
      // per condition, before lowerSegment refuses the whole segment
      for (const p of path) {
        for (const o of p.ops) {
          if (o.op === "switch") {
            checkAddedBack(structures[o.model].parNames, o.srcP, fitted);
          }
        }
      }
      // every column: a variable or derived value of the run's models
      const runModels = new Set([last.structure.id, ...switches(rec.ops)]);
      for (const [col, values] of Object.entries(c.data.values)) {
        if (values.length !== c.data.time.length) {
          throw new Error(
            `column "${col}" has ${values.length} rows, time ${c.data.time.length}`,
          );
        }
        const has = [...runModels].some(
          (m) =>
            structures[m].varNames.includes(col) ||
            structures[m].derivedNames.includes(col),
        );
        if (!has && values.some(Number.isFinite)) {
          throw new Error(`the run's model has no "${col}"`);
        }
      }
      for (const p of path) {
        const ops = pieceOps(p);
        const isLast = p === last;
        const k = key(p, ops);
        const found = isLast ? undefined : prefixes.get(k);
        if (found !== undefined) {
          users.get(found)!.push(name);
          parent = found;
          continue;
        }
        const node = nodes.length;
        nodes.push({ parent, model: p.structure.id, ops, checkpoint: false });
        if (parent < 0) {
          const s = p.structure;
          roots.push({
            x: s.varNames.map((v) => s.defaults.variables.get(v)!),
            p: s.parNames.map((v) => s.defaults.parameters.get(v)!),
            offset: 0,
          });
        }
        nodeNames.push(isLast ? name : p.node.id);
        obsN.push(isLast ? times.length : 0);
        if (isLast) {
          observed.push({
            condition: ci,
            node,
            rows: order,
            models: new Set([p.structure.id, ...switches(ops)]),
          });
        } else {
          prefixes.set(k, node);
          users.set(node, [name]);
        }
        parent = node;
      }
    } catch (e) {
      rejected.push({
        condition: name,
        reason: e instanceof Error ? e.message : String(e),
      });
    }
  });
  const theta0 =
    options.theta0 ??
    theta.map((k) => {
      const c = conditions.find((x) => x.model.parameters.has(k));
      if (!c) {
        // only an edit adds it: that structure's default
        const s = structures.find((x) => x.defaults.parameters.has(k));
        return s?.defaults.parameters.get(k) ?? NaN;
      }
      const names = c.model.getParameterNames();
      return c.model.resolveParameters()[names.indexOf(k)];
    });
  // each host's lowering at θ0, before its forward runs
  for (const h of hosts) {
    try {
      new HostCondition(h, theta).evaluate(theta0).next();
    } catch (e) {
      rejected.push({
        condition: h.name,
        reason: e instanceof Error ? e.message : String(e),
      });
    }
  }
  if (rejected.length > 0) return { ok: false, rejected };
  if (nodes.length === 0 && hosts.length === 0) {
    throw new Error("No conditions to fit");
  }
  for (const [node, names] of users) {
    nodeNames[node] = `${names.join(", ")} (its "${nodeNames[node]}" prefix)`;
  }

  // targets: per condition, per data column
  const targets: TreeFitWire["targets"] = [];
  const targetOf: Array<{ node: number; column: number[] }> = [];
  const derivedOf = structures.map(() => new Set<string>());
  const pending: Array<{ t: number; name: string; models: Set<number> }> = [];
  for (const o of observed) {
    const c = conditions[o.condition];
    for (const [name, values] of Object.entries(c.data.values)) {
      // a state where one of the run's models has it as one (MxlPy)
      const asState = [...o.models].some((m) =>
        structures[m].varNames.includes(name),
      );
      if (!asState) {
        for (const m of o.models) {
          if (structures[m].derivedNames.includes(name)) derivedOf[m].add(name);
        }
      }
      pending.push({ t: targets.length, name, models: o.models });
      targets.push({
        kind: asState ? "state" : "derived",
        index: [],
        scale: c.data.scale?.[name] ?? 1,
      });
      targetOf.push({ node: o.node, column: o.rows.map((i) => values[i]) });
    }
  }
  const derivedNames = derivedOf.map((s) => [...s].sort());
  for (const { t, name } of pending) {
    targets[t].index = structures.map((s, m) =>
      targets[t].kind === "state"
        ? s.varNames.indexOf(name)
        : derivedNames[m].indexOf(name),
    );
  }
  const nT = targets.length;
  const off: number[] = [];
  let nPoints = 0;
  for (const n of obsN) {
    off.push(nPoints);
    nPoints += n;
  }
  const dataY = new Array<number>(nT * nPoints).fill(NaN);
  targetOf.forEach(({ node, column }, t) => {
    column.forEach((v, j) => (dataY[nT * off[node] + t * obsN[node] + j] = v));
  });

  // θ: every name must feed some model
  const segment: Segment = {
    models: structures.map((s) => s.model),
    nodes,
    roots,
    solver,
    wrt: theta,
  };
  const feeds = wrtFeeds(segment);
  const unfed = theta.filter((_, r) => feeds.every((f) => f[r] === null));
  if (unfed.length > 0) {
    throw new Error(`Fitted names no model has: ${unfed.join(", ")}`);
  }
  const req = lowerSegment(segment, "", { mode: "fit" });
  structures.forEach((s, m) => {
    const names = derivedNames[m];
    if (names.length > 0) {
      req.models[m].derived = {
        n: names.length,
        wat: s.model.buildWatDerived(names),
        gradWat: s.model.buildWatDerivedGrad(names, s.parNames),
      };
    }
  });
  return {
    ok: true,
    wire: {
      method: "lm-forward",
      models: req.models,
      parent: req.parent,
      nodeModel: req.nodeModel,
      opStart: req.opStart,
      opCount: req.opCount,
      opCode: req.opCode,
      opIarg: req.opIarg,
      opDarg: req.opDarg,
      iargs: req.iargs,
      dargs: req.dargs,
      rootX: req.rootX,
      rootP: req.rootP,
      thetaNames: theta,
      theta0,
      logFlags: options.log ?? theta.map(() => false),
      thetaIdx: feeds.flatMap((row, m) =>
        row.map((k) => (k === null ? -1 : structures[m].parNames.indexOf(k))),
      ),
      targets,
      obsN,
      dataY,
      priors: (options.priors ?? []).map((p) => {
        const r = theta.indexOf(p.theta);
        if (r < 0)
          throw new Error(`A prior on "${p.theta}", which isn't fitted`);
        return { ...p, theta: r };
      }),
      solverId,
      rtol: solver.rtol,
      atol: solver.atol,
      nodeNames,
      hosts,
    },
  };
}
