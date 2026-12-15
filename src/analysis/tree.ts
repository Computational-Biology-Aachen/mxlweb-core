/**
 * The op tree scenarios lower to: a port of MxlPy's `analysis._ops.lower`
 * (#288 Phase 1, MxlPy #296). One root per scenario without `from`; a
 * scenario with `from` is a child of the scenario it continues (mxl-schemas
 * ADR 0016), so a shared prefix runs once. A run (`restart` ... `emit` /
 * `discard`) integrates on its own clock from 0; recorded output is shifted by
 * the output offset, which moves on to the run's last output time.
 */
import { Add, type Base, Num } from "../mathml/index.js";
import { evaluate, parse, refs } from "./expr.js";
import type {
  ExpressionStep,
  ModelEdit,
  ProtocolStep,
  Scenario,
  Simulation,
} from "./types.js";

/** A SET value: a constant, or an expression over `param.<id>` / `init.<id>`. */
export type SetValue = number | Base;

export interface SetOp {
  op: "set";
  /** Read from the state before the op (constants cut any dependence). */
  parameters: Record<string, SetValue>;
  variables: Record<string, SetValue>;
  /**
   * Evaluated after the parameters are set, all from the same state: assigned
   * parameters, then variables (op_tree.h's post function).
   */
  post?: {
    parameters?: Record<string, Base>;
    variables?: Record<string, Base>;
  };
  /** Reset the variables to the model's initial values under the new parameters first. */
  initialise?: boolean;
}

export type Op =
  | { op: "edit"; edits: ModelEdit[] }
  | SetOp
  | { op: "restart" }
  /**
   * Integrate to `tEnd` on the run's clock: `steps` intervals, or at `tEval`.
   * `start` / `end`: the op's boundaries on the run's clock as expressions
   * over `param.<id>` (a protocol with expression durations, MxlPy's
   * `IntegrateTo.start` / `end`); they move with the parameters they read.
   */
  | {
      op: "integrate";
      tEnd: number;
      steps?: number;
      tEval?: number[];
      start?: Base;
      end?: Base;
    }
  /** Integrate to a steady state; the clock doesn't move. */
  | { op: "steady"; tol?: number }
  | { op: "push" }
  | { op: "pop" }
  /** End a recorded run: its output (at `keep`, if given) goes to `scenario`. */
  | {
      op: "emit";
      scenario: string;
      keep?: number[];
      first: boolean;
      steadyState: boolean;
    }
  /** One row of the current state for `scenario` (a pure prefix). */
  | { op: "emitState"; scenario: string }
  | { op: "discard" };

export interface TreeNode {
  id: string;
  scenario: Scenario;
  ops: Op[];
  /** Scenarios continuing from this one's final state. */
  children: TreeNode[];
}

/** `pointsPerStep`'s default, as MxlPy's `time_points_per_step`. */
export const DEFAULT_POINTS_PER_STEP = 10;
/** `simulate(t_end)` without `steps`: 100 points. */
const DEFAULT_POINTS = 100;

const values = (
  table: Record<string, number | string> | undefined,
): Record<string, SetValue> =>
  Object.fromEntries(
    Object.entries(table ?? {}).map(([k, v]) => [
      k,
      typeof v === "number" ? v : parse(v),
    ]),
  );

/**
 * A step `bindDurations` evaluated: `durationExpr` is the expression its
 * `duration` came from (MxlPy's `durationExpr`), whose boundaries move with
 * the parameters it reads. Internal: bound scenarios carry it on their
 * steps, the schema's `ProtocolStep` doesn't.
 */
interface BoundStep extends ProtocolStep {
  durationExpr?: string;
}

/** The steps of a protocol with every duration a number. */
function numericSteps(
  steps: Array<BoundStep | ExpressionStep>,
  id: string,
): BoundStep[] {
  return steps.map((step) => {
    if (typeof step.duration !== "number") {
      throw new Error(`${id}: unbound step duration "${step.duration}"`);
    }
    return { ...step, duration: step.duration };
  });
}

/** MxlPy's sampling: `points` intervals per step, boundaries not repeated. */
export function protocolGrid(
  steps: ProtocolStep[],
  perStep = DEFAULT_POINTS_PER_STEP,
): number[] {
  const out: number[] = [];
  let t = 0;
  steps.forEach((step, s) => {
    const points = step.points ?? perStep;
    const end = t + step.duration;
    for (let i = s === 0 ? 0 : 1; i < points; i++) {
      out.push(t + (i / points) * step.duration);
    }
    out.push(end);
    t = end;
  });
  return out;
}

function cumulative(xs: number[]): number[] {
  let t = 0;
  return xs.map((x) => (t += x));
}

/**
 * The steps' ends τ_i = Σ_{j≤i} d_j on the run's clock as expressions, if a
 * step has an expression duration (MxlPy `_switch_times.end_expressions`).
 */
function endExpressions(steps: BoundStep[]): Base[] | undefined {
  if (!steps.some((s) => s.durationExpr !== undefined)) return undefined;
  const terms: Base[] = [];
  return steps.map((s) => {
    terms.push(
      s.durationExpr === undefined
        ? new Num(s.duration)
        : parse(s.durationExpr),
    );
    return new Add([...terms]);
  });
}

/** The ops of one run, and the output times it keeps (MxlPy `_run_ops`). */
function runOps(sim: Simulation, id: string): { ops: Op[]; keep?: number[] } {
  if (sim.kind === "timeCourse") {
    const tEval = sim.tEval;
    return {
      ops: [{ op: "integrate", tEnd: tEval[tEval.length - 1], tEval }],
      keep: tEval,
    };
  }
  if (sim.kind === "steadyState") {
    return {
      ops: [
        { op: "steady", ...(sim.tol === undefined ? {} : { tol: sim.tol }) },
      ],
    };
  }
  const steps = numericSteps(sim.steps, id);
  const ends = cumulative(steps.map((s) => s.duration));
  const moving = endExpressions(steps);
  const bounds = (i: number) =>
    moving
      ? { ...(i > 0 ? { start: moving[i - 1] } : {}), end: moving[i] }
      : {};
  const ops: Op[] = [];
  if (sim.tEval) {
    const grid = [...new Set([...ends, ...sim.tEval])].sort((a, b) => a - b);
    let start = 0;
    steps.forEach((step, i) => {
      const end = ends[i];
      ops.push(
        { op: "set", parameters: { ...step.set }, variables: {} },
        {
          op: "integrate",
          tEnd: end,
          tEval: grid.filter((t) => t > start && t <= end),
          ...bounds(i),
        },
      );
      start = end;
    });
    return { ops, keep: sim.tEval };
  }
  const perStep = sim.pointsPerStep ?? DEFAULT_POINTS_PER_STEP;
  steps.forEach((step, i) => {
    ops.push(
      { op: "set", parameters: { ...step.set }, variables: {} },
      {
        op: "integrate",
        tEnd: ends[i],
        steps: step.points ?? perStep,
        ...bounds(i),
      },
    );
  });
  return { ops };
}

/** A scenario's own ops (after its prefix), as MxlPy's `_scenario_ops`. */
function scenarioOps(
  id: string,
  s: Scenario,
  sim: Simulation | undefined,
): Op[] {
  const ops: Op[] = [];
  if (s.from === undefined) {
    ops.push(
      { op: "edit", edits: s.edits ?? [] },
      {
        op: "set",
        parameters: values(s.parameters),
        variables: values(s.initial),
        initialise: true,
      },
    );
  } else if (s.parameters || s.initial) {
    ops.push({
      op: "set",
      parameters: values(s.parameters),
      variables: values(s.initial),
    });
  }
  for (const pre of s.pre ?? []) {
    ops.push(
      { op: "push" },
      { op: "set", parameters: { ...pre.set }, variables: {} },
      { op: "restart" },
      ...runOps(pre, `${id} (pre)`).ops,
      { op: "discard" },
      { op: "pop" },
    );
  }
  if (s.stages) {
    s.stages.forEach((stage, i) => {
      if (stage.simulate.kind === "steadyState") {
        throw new Error(`${id}: a steady state can't be a stage of a chain`);
      }
      const run = runOps(stage.simulate, id);
      ops.push(
        { op: "edit", edits: [...(s.edits ?? []), ...(stage.edits ?? [])] },
        { op: "restart" },
        ...run.ops,
        {
          op: "emit",
          scenario: id,
          ...(run.keep ? { keep: run.keep } : {}),
          first: i === 0,
          steadyState: false,
        },
      );
    });
  } else if (sim) {
    const run = runOps(sim, id);
    ops.push({ op: "restart" }, ...run.ops, {
      op: "emit",
      scenario: id,
      ...(run.keep ? { keep: run.keep } : {}),
      first: true,
      steadyState: sim.kind === "steadyState",
    });
  } else {
    ops.push({ op: "emitState", scenario: id });
  }
  return ops;
}

/**
 * The op trees of `scenarios`: one root per scenario without `from`.
 * `simulate` is the analysis' default simulation. Step durations must be
 * numbers ({@link bindDurations}).
 */
export function lower(
  scenarios: Record<string, Scenario>,
  simulate?: Simulation,
): TreeNode[] {
  const nodes = new Map<string, TreeNode>();
  const visiting = new Set<string>();
  const roots: TreeNode[] = [];
  const node = (id: string): TreeNode => {
    const done = nodes.get(id);
    if (done) return done;
    const s = scenarios[id];
    if (!s) throw new Error(`Unknown scenario "${id}"`);
    if (visiting.has(id)) throw new Error(`${id}: a cycle of \`from\``);
    visiting.add(id);
    if (s.from !== undefined && s.edits?.length) {
      throw new Error(`${id}: a scenario with \`from\` can't have edits`);
    }
    const parent = s.from === undefined ? undefined : node(s.from);
    const sim = s.stages ? undefined : (s.simulate ?? simulate);
    const n: TreeNode = {
      id,
      scenario: s,
      ops: scenarioOps(id, s, sim),
      children: [],
    };
    nodes.set(id, n);
    visiting.delete(id);
    (parent ? parent.children : roots).push(n);
    return n;
  };
  Object.keys(scenarios).forEach(node);
  return roots;
}

/** The parameters a scenario chain sets (MxlPy `_conditions._set_names`). */
function setNames(
  id: string,
  scenarios: Record<string, Scenario>,
  simulate: Simulation | undefined,
): Set<string> {
  const out = new Set<string>();
  for (let at: string | undefined = id; at !== undefined;) {
    const s: Scenario = scenarios[at];
    Object.keys(s.parameters ?? {}).forEach((k) => out.add(k));
    const runs = [
      ...(s.pre ?? []),
      ...(s.stages?.map((st) => st.simulate) ?? []),
      ...(s.stages ? [] : [s.simulate ?? simulate]),
    ];
    for (const run of runs) {
      if (run && "set" in run)
        Object.keys(run.set ?? {}).forEach((k) => out.add(k));
      if (run?.kind === "protocol") {
        run.steps.forEach((st) =>
          Object.keys(st.set).forEach((k) => out.add(k)),
        );
      }
    }
    at = s.from;
  }
  return out;
}

export interface BindOptions {
  /** The default simulation of the analysis. */
  simulate?: Simulation;
}

/** A step's duration expression: its own, or the one it was bound from. */
const durationSource = (step: BoundStep | ExpressionStep) =>
  typeof step.duration === "string"
    ? step.duration
    : (step as BoundStep).durationExpr;

/**
 * The parameters the expression step durations of `scenarios` read (with
 * `simulate`, the analysis' default simulation, where a scenario runs it):
 * a fit moves the step boundaries of the conditions whose durations read a
 * fitted one.
 */
export function durationReads(
  scenarios: Record<string, Scenario>,
  simulate?: Simulation,
): Set<string> {
  const out = new Set<string>();
  for (const s of Object.values(scenarios)) {
    const runs = [
      ...(s.pre ?? []),
      ...(s.stages?.map((st) => st.simulate) ?? []),
      ...(s.stages ? [] : [s.simulate ?? simulate]),
    ];
    for (const run of runs) {
      if (run?.kind !== "protocol") continue;
      for (const step of run.steps) {
        const text = durationSource(step);
        if (text === undefined) continue;
        for (const path of refs(parse(text))) {
          if (path[0] === "param") out.add(path.slice(1).join("."));
        }
      }
    }
  }
  return out;
}

/**
 * `scenarios` (and `simulate`) with every expression step duration evaluated
 * at `parameter`'s values (the model's defaults, a fit's trial θ), as MxlPy's
 * `_switch_times.bind_durations`; each bound step keeps its expression
 * (`durationExpr`), so forward and adjoint analyses move its boundaries
 * (`lowerSegment`'s `opTau`). A duration reading a parameter its scenario
 * chain sets raises (MxlPy too).
 */
export function bindDurations(
  scenarios: Record<string, Scenario>,
  parameter: (id: string) => number | undefined,
  { simulate }: BindOptions = {},
): { scenarios: Record<string, Scenario>; simulate?: Simulation } {
  const bindSim = <S extends Simulation>(
    sim: S,
    forbidden: Set<string>,
    id: string,
  ): S => {
    // a bound step binds again from its expression, as MxlPy's
    if (
      sim.kind !== "protocol" ||
      sim.steps.every((s) => durationSource(s) === undefined)
    ) {
      return sim;
    }
    const steps = sim.steps.map((step) => {
      const text = durationSource(step);
      if (text === undefined) return step;
      const expr = parse(text);
      for (const path of refs(expr)) {
        const name = path.slice(1).join(".");
        if (path[0] !== "param") {
          throw new Error(
            `${id}: a step duration reads "${path.join(".")}", not a parameter`,
          );
        }
        if (forbidden.has(name)) {
          throw new Error(
            `${id}: a step duration reads "${name}", which its scenario sets; durations read the model's parameter values`,
          );
        }
      }
      const duration = evaluate(expr, (path) => {
        const v = parameter(path.slice(1).join("."));
        if (v === undefined)
          throw new Error(`${id}: unknown "${path.join(".")}"`);
        return v;
      });
      if (typeof duration !== "number") {
        throw new Error(`${id}: step duration "${text}" is not a number`);
      }
      const bound: BoundStep = { ...step, duration, durationExpr: text };
      return bound;
    });
    return { ...sim, steps };
  };
  const bound = Object.fromEntries(
    Object.entries(scenarios).map(([id, s]): [string, Scenario] => {
      const forbidden = setNames(id, scenarios, simulate);
      return [
        id,
        {
          ...s,
          ...(s.pre
            ? { pre: s.pre.map((p) => bindSim(p, forbidden, id)) }
            : {}),
          ...(s.stages
            ? {
                stages: s.stages.map((st) => ({
                  ...st,
                  simulate: bindSim(st.simulate, forbidden, id),
                })),
              }
            : {}),
          ...(s.simulate
            ? { simulate: bindSim(s.simulate, forbidden, id) }
            : {}),
          ...(!s.stages && !s.simulate && simulate
            ? { simulate: bindSim(simulate, forbidden, id) }
            : {}),
        },
      ];
    }),
  );
  return {
    scenarios: bound,
    ...(simulate ? { simulate: bindSim(simulate, new Set(), "simulate") } : {}),
  };
}

/**
 * The run-clock times `Simulator` records for an integrate op from `start`
 * (MxlPy `_native_tree.integrate_grid`): a run's first op records its start
 * too, later ones skip it.
 */
export function integrateGrid(
  op: { tEnd: number; steps?: number; tEval?: number[] },
  start: number,
  first: boolean,
): number[] {
  let grid: number[];
  if (op.tEval === undefined) {
    const n = op.steps === undefined ? DEFAULT_POINTS : op.steps + 1;
    // np.linspace: i * step + start, the last point exactly tEnd
    const step = (op.tEnd - start) / Math.max(n - 1, 1);
    grid = Array.from({ length: n }, (_, i) =>
      i === n - 1 && n > 1 ? op.tEnd : i * step + start,
    );
  } else {
    grid = [...op.tEval];
    if (grid.length === 0 || grid[0] !== start) grid.unshift(start);
  }
  return first ? grid : grid.slice(1);
}
