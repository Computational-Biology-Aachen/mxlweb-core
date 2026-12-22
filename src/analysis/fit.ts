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
 * NN blocks, initial assignments, fitted initial values, data that doesn't
 * map onto the run's rows, a moving condition whose lowering fails at θ0 (a
 * duration reading the state, ...). There is no other backend to hand them to.
 *
 * θ feeds its parameter wherever a structure has it: at the roots, and when an
 * edit adds it (back). An edit's own value for it is only a default.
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
  sortedRows,
  type TreeFitHost,
} from "./fitHost.js";
import { bindDurations, durationReads, lower, type TreeNode } from "./tree.js";
import type { ModelEdit, Scenario, Simulation } from "./types.js";
import { editedModel } from "./run.js";
import { lowerSegment, wrtFeeds } from "./wasmExecutor.js";

/** Observations of one condition: rows at `time`, columns by target name (NaN: missing). */
export interface FitData {
  /**
   * Output times (the scenario's, after its `from` chain), in any order and
   * with repeats (replicates; not for a moving condition); one row for a
   * steady state.
   */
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
  /**
   * When a steady state is reached. "windows" (default, as simulations and
   * MxlPy): the state moves by less than `ssTol` over a window of `ssTMax`.
   * "rhs" (as the flat fit): ‖dy/dt‖ / max(‖y‖, 1) < `ssTol`, checked at
   * growing times up to `ssTMax`.
   */
  ssCriterion?: "windows" | "rhs";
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
  | { ok: true; wire: TreeFitWire; layout: TreeFitLayout }
  | { ok: false; rejected: RejectedCondition[] };

export interface RejectedCondition {
  /** Its name. */
  condition: string;
  /** Its index in `buildTreeFit`'s conditions. */
  index: number;
  reason: string;
}

/** Where each condition's values are in a fit's predictions ({@link treeFitPredictions}). */
export interface TreeFitLayout {
  nTargets: number;
  /** Per condition, in `buildTreeFit`'s order. */
  conditions: Array<{
    /** Its first recorded row in the tree; absent for a moving condition, whose rows the C fit has no predictions for. */
    offset?: number;
    /** Its recorded node of the tree; absent as `offset`. */
    node?: number;
    /** The data row of each of its recorded rows. */
    rows: number[];
    /** Per data column, its target. */
    targets: Record<string, number>;
  }>;
}

/**
 * The model values in `predictions` (`FitProgress.predictions`,
 * `FitInitResult.initialPredictions`) per condition and data column, in the
 * condition's own data row order. NaN where a run failed, and in every row
 * of a moving condition.
 */
export function treeFitPredictions(
  layout: TreeFitLayout,
  predictions: number[],
): Array<Record<string, number[]>> {
  return layout.conditions.map(({ offset, rows, targets }) =>
    Object.fromEntries(
      Object.entries(targets).map(([name, t]) => {
        const values = new Array<number>(rows.length).fill(NaN);
        if (offset !== undefined) {
          const at = layout.nTargets * offset + t * rows.length;
          rows.forEach((row, j) => (values[row] = predictions[at + j]));
        }
        return [name, values];
      }),
    ),
  );
}

/** Why `model` can't be in a tree fit at all, whatever the condition, or undefined. */
export function treeFitUnsupported(
  model: ModelBuilderBase,
): string | undefined {
  if (model.nnBlocks.size > 0) return "the model has NN blocks";
  if ([...model.variables.values()].some((v) => v.value instanceof Base)) {
    return "the model has initial assignments";
  }
  return undefined;
}

/** Why condition `c` can't run in the C tree, or undefined. */
function reason(c: FitCondition, theta: string[]): string | undefined {
  const unsupported = treeFitUnsupported(c.model);
  if (unsupported) return unsupported;
  const vars = new Set(c.model.getNames());
  const fittedInitial = theta.filter((k) => vars.has(k));
  if (fittedInitial.length > 0) {
    return `initial values are fitted (${fittedInitial.join(", ")})`;
  }
  return undefined;
}

/**
 * The recorded piece's ops with grids cut to the rows the scenario's frame
 * keeps (an emit's `keep`, a later stage's first row dropped, as host.ts
 * `assemble`), and each row's output time (NaN: a steady state's) and op.
 */
function recordedRows(p: Piece): {
  ops: SegmentOp[];
  times: number[];
  opOf: number[];
} {
  const ops = p.ops.map((o) =>
    o.op === "integrate" ? { ...o, grid: [...o.grid] } : o,
  );
  const times: number[] = [];
  const opOf: number[] = [];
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
        opOf.push(i);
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
        runs.forEach((r, k) => {
          const rows =
            r.op === "integrate" ? r.grid.map((t) => t + meta.offset) : [NaN];
          times.push(...rows);
          opOf.push(...rows.map(() => pending[k]));
        });
        pending = [];
        break;
      }
    }
  });
  return { ops, times, opOf };
}

/**
 * `rec`'s ops recording row i `counts[i]` times (replicates): its grid entry
 * is repeated, so the solver stops there once and the sensitivities are
 * integrated once. Only an integration can repeat a row.
 */
function repeatRows(
  rec: ReturnType<typeof recordedRows>,
  counts: number[],
): SegmentOp[] {
  if (counts.every((n) => n === 1)) return rec.ops;
  return rec.ops.map((o, i) => {
    const own = counts.filter((_, row) => rec.opOf[row] === i);
    if (own.every((n) => n === 1)) return o;
    if (o.op !== "integrate") {
      throw new Error("the data has several rows for one state");
    }
    return {
      ...o,
      grid: o.grid.flatMap((t, k) => new Array<number>(own[k]).fill(t)),
    };
  });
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
  const ssCriterion = options.ssCriterion ?? "windows";
  const rejected: RejectedCondition[] = [];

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
      edited.buildWatEvents() ?? null,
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
  // per prefix node, the conditions running it (its name in messages)
  const users = new Map<number, string[]>();
  // θ feeds the parameter of its name (wrtFeeds)
  const fitted = new Set(theta);
  const solverFor = () => ({ ...solver });
  // moving conditions: host experiments, after the tree's
  const hosts: TreeFitHost[] = [];
  const hostConditions: number[] = [];
  // the models their edits make: no C model of the tree, but θ may feed them
  const hostModels: ModelBuilderBase[] = [];

  conditions.forEach((c, ci) => {
    const name = c.name ?? c.scenario;
    const why = reason(c, theta);
    if (why) {
      rejected.push({ condition: name, index: ci, reason: why });
      return;
    }
    try {
      const chain = fromChain(c.scenarios, c.scenario);
      const chainScenarios = Object.fromEntries(
        chain.map((k) => [k, c.scenarios[k]]),
      );
      const reads = durationReads(chainScenarios, options.simulate);
      if ([...reads].some((k) => fitted.has(k))) {
        // jacobian_init_tree needs a model handle, also for a fit of moving
        // conditions alone
        structureFor(c)([]);
        // a fitted name may be a parameter only an edit adds; the host
        // compiles the edited models itself
        for (const s of Object.values(chainScenarios)) {
          for (const stage of s.stages ?? [{ edits: [] }]) {
            const edits = [...(s.edits ?? []), ...(stage.edits ?? [])];
            if (edits.length === 0) continue;
            hostModels.push(editedModel(c.model, edits, c.modelData));
          }
        }
        const file = c.model.buildDataFile();
        hostConditions.push(ci);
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
          ssCriterion,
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
      // the data rows in time order, then the scenario retimed to their
      // distinct times (`counts`: the rows at each)
      const order = sortedRows(c.data);
      const times: number[] = [];
      const counts: number[] = [];
      for (const i of order) {
        const t = c.data.time[i];
        if (times.length > 0 && same(times[times.length - 1], t)) {
          counts[counts.length - 1]++;
        } else {
          times.push(t);
          counts.push(1);
        }
      }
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
          `the data's ${times.length} rows${order.length > times.length ? " at distinct times" : ""} don't map onto the run's ${rec.times.length} rows`,
        );
      }
      if (!rec.times.every((t, i) => Number.isNaN(t) || same(t, times[i]))) {
        throw new Error("the data's times aren't the run's output times");
      }
      const recOps = repeatRows(rec, counts);
      // prefixes: shared by content (structure, start, parent, ops)
      let parent = -1;
      const pieceOps = (p: Piece) => {
        const ops = p === last ? recOps : p.ops;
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
            ? {
                op: "steady" as const,
                tol: ssTol,
                tMax: ssTMax,
                criterion: ssCriterion,
              }
            : o,
        );
      };
      const key = (p: Piece, ops: SegmentOp[]) =>
        JSON.stringify([p.structure.id, parent, ops], (_, v: unknown) =>
          v instanceof Base ? `expr:${v.toJs()}` : v,
        );
      const switches = (ops: SegmentOp[]) =>
        ops.flatMap((o) => (o.op === "switch" ? [o.model] : []));
      // every column: a variable or derived value of the run's models
      const runModels = new Set([last.structure.id, ...switches(recOps)]);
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
        obsN.push(isLast ? order.length : 0);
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
        index: ci,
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
        if (s) return s.defaults.parameters.get(k)!;
      }
      const model =
        c?.model ?? hostModels.find((x) => x.getParameterNames().includes(k));
      if (!model) return NaN;
      return model.resolveParameters()[model.getParameterNames().indexOf(k)];
    });
  // each host's lowering at θ0, before its forward runs
  for (const [i, h] of hosts.entries()) {
    try {
      new HostCondition(h, theta).evaluate(theta0).next();
    } catch (e) {
      rejected.push({
        condition: h.name,
        index: hostConditions[i],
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

  // targets: one per quantity (a state or a derived value) and scale, shared
  // by the conditions observing it: the residual has a row per target in
  // every recorded row
  const targets: TreeFitWire["targets"] = [];
  const targetNames: string[] = [];
  const targetOf: Array<{ t: number; node: number; column: number[] }> = [];
  const byQuantity = new Map<string, number>();
  const derivedOf = structures.map(() => new Set<string>());
  const layout: TreeFitLayout = {
    nTargets: 0,
    conditions: conditions.map((c) => ({
      rows: c.data.time.map((_, i) => i),
      targets: Object.fromEntries(
        Object.keys(c.data.values).map((name) => [name, -1]),
      ),
    })),
  };
  const off: number[] = [];
  let nPoints = 0;
  for (const n of obsN) {
    off.push(nPoints);
    nPoints += n;
  }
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
      const kind = asState ? "state" : "derived";
      const scale = c.data.scale?.[name] ?? 1;
      const key = JSON.stringify([kind, name, scale]);
      let t = byQuantity.get(key);
      if (t === undefined) {
        t = targets.length;
        byQuantity.set(key, t);
        targets.push({ kind, index: [], scale });
        targetNames.push(name);
      }
      layout.conditions[o.condition].targets[name] = t;
      targetOf.push({ t, node: o.node, column: o.rows.map((i) => values[i]) });
    }
    layout.conditions[o.condition].offset = off[o.node];
    layout.conditions[o.condition].node = o.node;
    layout.conditions[o.condition].rows = o.rows;
  }
  const derivedNames = derivedOf.map((s) => [...s].sort());
  targets.forEach((target, t) => {
    target.index = structures.map((s, m) =>
      target.kind === "state"
        ? s.varNames.indexOf(targetNames[t])
        : derivedNames[m].indexOf(targetNames[t]),
    );
  });
  const nT = targets.length;
  layout.nTargets = nT;
  const dataY = new Array<number>(nT * nPoints).fill(NaN);
  targetOf.forEach(({ t, node, column }) => {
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
  const unfed = theta.filter(
    (k, r) =>
      feeds.every((f) => f[r] === null) &&
      !hostModels.some((m) => m.getParameterNames().includes(k)),
  );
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
    layout,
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
