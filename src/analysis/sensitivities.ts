/**
 * Forward and adjoint analyses of scenarios on the C op tree: the wires
 * MxlPy's `_conditions.sensitivities` (one forward call per node of a
 * scenario's `from` chain, `_native_tree.run_forward`) and
 * `scenario_pullback` (one taped call over every scenario,
 * `adjoint_sensitivities._native_tree.native_tree`) make, built on the
 * values lowering (tree.ts, pieces.ts) and `lowerSegment`. A root's leading
 * `edit` + `initialise` (and, forward, a `from` child's leading `set`) run
 * on the host, with their chain rule. `./analysis` exports the adjoint
 * side (`adjointTree`, `adjointGradient`); the forward chain stays internal.
 */
import type {
  AdjointGradient,
  TreeAdjointRequest,
} from "../backends/wasm/treeAdjoint.js";
import {
  opTreeStatus,
  type TreeRequest,
  type TreeResult,
} from "../backends/wasm/opTree.js";
import { Base, gradient } from "../mathml/index.js";
import type { ModelBuilderBase } from "../modelBuilderBase.js";
import { durationRow } from "./durations.js";
import {
  applySet,
  type DurationTerm,
  type Segment,
  type SegmentOp,
  type SolverSettings,
  type State,
} from "./executor.js";
import { evaluate } from "./expr.js";
import {
  fromChain,
  initialValuesAt,
  lowerPieces,
  parameterValues,
  type Piece,
  rootStart,
  segmentOf,
  type Structure,
  structureTable,
  type StructureTable,
  zip,
} from "./pieces.js";
import { bindDurations, lower, type SetOp } from "./tree.js";
import type { ModelEdit, Scenario, Simulation } from "./types.js";
import {
  initialRow,
  lowerSegment,
  parameterRow,
  type RunTree,
  switchedDirections,
} from "./wasmExecutor.js";

export interface SensitivityOptions {
  /** The model with these edits applied (a fresh copy). */
  modelFor(edits: ModelEdit[]): ModelBuilderBase;
  solver: SolverSettings;
  /** The analysis' default simulation. */
  simulate?: Simulation;
  /**
   * Structures kept across calls (a fit's host lowering one condition at
   * many θ compiles each once); default a fresh `structureTable(modelFor)`.
   */
  table?: StructureTable;
  /**
   * Parameter values bound over the model's (a fit's trial θ): the step
   * durations read them, and they are every structure's defaults.
   */
  bind?: ReadonlyMap<string, number>;
  /**
   * Every steady state's tolerance, maximum integration time and criterion,
   * winning over the scenarios' (a tree fit's, as its nodes).
   */
  steady?: {
    tol: number;
    tMax: number;
    criterion?: "windows" | "rhs";
  };
  /**
   * The derived values the rows carry (forward: `TreeResult.rowDerived`) or
   * cotangents weight (adjoint), in every structure that has them.
   */
  derived?: string[];
}

/** The derived values of `names` that `model` has, in `names`' order. */
export function ownDerived(model: ModelBuilderBase, names: string[]): string[] {
  const own = new Set(model.derivedNames());
  return names.filter((k) => own.has(k));
}

/** The structures of a chain's pieces: each piece's start and its switches' targets. */
export function structuresOn(path: Piece[], byId: Structure[]): Structure[] {
  return [
    ...new Set(
      path.flatMap((p) => [
        p.structure,
        ...p.ops.flatMap((o) => (o.op === "switch" ? [byId[o.model]] : [])),
      ]),
    ),
  ];
}

/** The scenarios lowered with sensitivity grids and moving boundaries. */
function sensitivityPieces(
  scenarios: Record<string, Scenario>,
  opts: SensitivityOptions,
) {
  const base = opts.modelFor([]);
  const defaults = parameterValues(base);
  const bind = opts.bind ?? new Map<string, number>();
  for (const [k, v] of bind) if (defaults.has(k)) defaults.set(k, v);
  // durations at the model's values: those reading θ move (`opTau`)
  const bound = bindDurations(scenarios, (id) => defaults.get(id), {
    ...(opts.simulate ? { simulate: opts.simulate } : {}),
  });
  const trees = lower(bound.scenarios, bound.simulate);
  const table = opts.table ?? structureTable(opts.modelFor);
  const structureFor = (edits: ModelEdit[]) => {
    const s = table.structureFor(edits);
    for (const [k, v] of bind) {
      if (s.defaults.parameters.has(k)) s.defaults.parameters.set(k, v);
    }
    return s;
  };
  const { pieces, rootPieces } = lowerPieces(
    trees,
    structureFor,
    () => ({ ...opts.solver }),
    { sensitivities: true },
  );
  return { trees, pieces, rootPieces, structures: table.byId };
}

/** A taped run of every scenario: its wire and what reads its rows. */
export interface AdjointTree {
  segment: Segment;
  req: TreeAdjointRequest;
  /** The tree's pieces in node order (`order[k].node.id`: node k's scenario). */
  order: Piece[];
  /** Per model of the wire, its row's observables: variables, then `derived`. */
  observables: string[][];
  /** The names {@link adjointGradient} may ask for (`adjointTree`'s `wrt`); unset: every one. */
  wrt?: string[];
}

/**
 * The taped call of `scenarios` (MxlPy `scenario_pullback` with a Native
 * integrator): one root per scenario without `from`, every node recorded,
 * θ every parameter name per root (`lowerSegment`'s adjoint). `derived`:
 * the derived values cotangents may weight, per model (those it has). The
 * roots' starts run on the host: {@link adjointGradient} pulls a backward
 * through them onto names. `wrt` (parameters, or variables for their initial
 * values): the names the gradient may be taken over; θ then carries only its
 * parameters and those a root's `set` assigns (their cotangents reach what
 * the set values read), e.g. not an NN block's weights.
 */
export function adjointTree(
  scenarios: Record<string, Scenario>,
  opts: SensitivityOptions & { requestId?: string; wrt?: string[] },
): AdjointTree {
  const { rootPieces, structures } = sensitivityPieces(scenarios, opts);
  for (const p of rootPieces) p.start = rootStart(p);
  const { segment, order } = segmentOf(rootPieces, structures);
  const derived = segment.models.map((m) => ownDerived(m, opts.derived ?? []));
  let theta: string[] | undefined;
  if (opts.wrt) {
    const parameters = new Set(
      segment.models.flatMap((m) => m.getAllAddressableNames()),
    );
    const variables = new Set(rootPieces.flatMap((p) => p.structure.varNames));
    for (const k of opts.wrt) {
      if (!parameters.has(k) && !variables.has(k)) {
        throw new Error(`"${k}" is neither a parameter nor a variable`);
      }
    }
    theta = [
      ...new Set([
        ...opts.wrt.filter((k) => parameters.has(k)),
        ...rootPieces.flatMap((p) => Object.keys(p.rootSet?.parameters ?? {})),
      ]),
    ];
  }
  const req = lowerSegment(segment, opts.requestId ?? "adjoint", {
    mode: "adjoint",
    derived,
    ...(theta ? { theta } : {}),
  });
  return {
    segment,
    req,
    order,
    observables: segment.models.map((m, i) => [...m.getNames(), ...derived[i]]),
    ...(opts.wrt ? { wrt: [...opts.wrt] } : {}),
  };
}

/**
 * The gradient over `wrt` (parameters, or variables for their initial
 * values) of a backward over `tree`'s tape, as MxlPy's
 * `NativeTree.vjp` + `ScenarioPullback.__call__`: each root's θ block
 * ("root:name") and λ pulled back through its host-side start
 * ({@link rootVjp}), summed over the roots.
 */
export function adjointGradient(
  tree: AdjointTree,
  g: AdjointGradient,
  wrt: string[],
): number[] {
  const theta = tree.req.theta!;
  const roots = tree.order.filter((p) => !p.parent);
  const known = new Set([
    ...theta.map((label) => label.slice(label.indexOf(":") + 1)),
    ...roots.flatMap((p) => p.structure.varNames),
  ]);
  for (const k of wrt) {
    if (tree.wrt && !tree.wrt.includes(k)) {
      throw new Error(`"${k}" isn't in the adjoint tree's wrt`);
    }
    if (!known.has(k)) {
      throw new Error(`"${k}" is neither a parameter nor a variable`);
    }
  }
  const out = wrt.map(() => 0);
  roots.forEach((p, b) => {
    const block = new Map<string, number>();
    theta.forEach((label, j) => {
      const at = label.indexOf(":");
      if (label.slice(0, at) === String(b)) {
        block.set(label.slice(at + 1), g.grad[j]);
      }
    });
    const lam = new Map(
      p.structure.varNames.map((k, i) => [k, g.rootLambda[b][i]]),
    );
    const grads = rootVjp(p, block, lam, wrt);
    wrt.forEach((k, q) => (out[q] += grads.get(k) ?? 0));
  });
  return out;
}

/**
 * VJP of a root's leading `set` + `initialise` (`rootStart`), as MxlPy's
 * `_set_values_vjp`: from the cotangents at the root's start (θ by name,
 * λ by variable) to `wrt`. The initial values are computed at the new
 * parameters, so the untouched variables' λ first reaches the parameters
 * through the initial assignments (d x0 / dp at the new parameters, by
 * central differences as MxlPy's `_chain_factors`): a parameter the root
 * leaves alone takes it directly, a set one adds it to its in-force θ.
 * A set parameter then cuts θ's own name and passes that cotangent on to
 * what its value reads, a set variable likewise its λ. What the values put
 * on the state before the set reaches `wrt` as the initial values' λ does
 * (the root's start is its initial values): to a variable's own name and
 * through the initial assignments at the parameters before the set, where
 * the values read them.
 */
function rootVjp(
  p: Piece,
  theta: Map<string, number>,
  lam: Map<string, number>,
  wrt: string[],
): Map<string, number> {
  const s = p.structure;
  const op = p.rootSet!;
  if (op.post) throw new Error(`${p.node.id}: a root's set with post values`);
  const before = s.defaults;
  const add = (m: Map<string, number>, k: string, d: number) =>
    m.set(k, (m.get(k) ?? 0) + d);
  const setParameters = new Set(Object.keys(op.parameters));
  // λ of the initialised values the set leaves alone
  const untouched = new Map(lam);
  for (const k of Object.keys(op.variables)) untouched.set(k, 0);
  const assigned = s.varNames.filter(
    (k) => s.model.variables.get(k)?.value instanceof Base,
  );
  const { parameters } = applySet(before, op, (pars) =>
    initialValuesAt(s, pars),
  );
  /** (k, weight) → Σ_x weight_x d x0 / d p_k at the parameters `at` (assigned x only). */
  const through = (at: Map<string, number>) => {
    const slopes = new Map<string, Map<string, number>>();
    return (k: string, weight: Map<string, number>) => {
      if (!at.has(k)) return 0;
      if (!assigned.some((x) => weight.get(x))) return 0;
      let slope = slopes.get(k);
      if (!slope) {
        const value = at.get(k)!;
        const h = value !== 0 ? 1e-3 * Math.abs(value) : 1e-3;
        const up = initialValuesAt(s, new Map(at).set(k, value + h));
        const down = initialValuesAt(s, new Map(at).set(k, value - h));
        slope = new Map(
          assigned.map((x) => [x, (up.get(x)! - down.get(x)!) / (2 * h)]),
        );
        slopes.set(k, slope);
      }
      let d = 0;
      for (const x of assigned) d += (weight.get(x) ?? 0) * slope.get(x)!;
      return d;
    };
  };
  const throughInitial = through(parameters);
  const throughBefore = through(before.parameters);
  const out = new Map<string, number>();
  for (const k of wrt) {
    if (!setParameters.has(k)) {
      out.set(
        k,
        (theta.get(k) ?? 0) +
          (untouched.get(k) ?? 0) +
          throughInitial(k, untouched),
      );
    }
  }
  // the set values, weighted by their in-force cotangents
  const onBefore = new Map<string, number>();
  const sets = [
    ...Object.entries(op.parameters).map(
      ([k, v]) =>
        [(theta.get(k) ?? 0) + throughInitial(k, untouched), v] as const,
    ),
    ...Object.entries(op.variables).map(
      ([k, v]) => [lam.get(k) ?? 0, v] as const,
    ),
  ];
  for (const [weight, v] of sets) {
    if (weight === 0 || typeof v === "number") continue;
    for (const [scope, name, d] of valueGradient(v, before)) {
      add(scope === "param" ? out : onBefore, name, weight * d);
    }
  }
  for (const k of wrt) {
    add(out, k, (onBefore.get(k) ?? 0) + throughBefore(k, onBefore));
  }
  return new Map(wrt.map((k) => [k, out.get(k) ?? 0]));
}

/** One forward call of a scenario chain: its node's piece, wire and result. */
export interface ForwardCall {
  piece: Piece;
  segment: Segment;
  req: TreeRequest;
  result: TreeResult;
}

/** dx/dθ (θ rows of the variables) and dp/dθ by direction name, at a state of `structure`. */
interface Carried {
  structure: Structure;
  state: State;
  s: number[][];
  chain: Map<string, number[]>;
}

/**
 * ∂ (a SET value) / ∂ (what it reads) at `before`: [scope ("param" /
 * "init"), name, derivative] per reference (MxlPy `value_gradient`).
 */
function valueGradient(
  v: Base,
  before: State,
): Array<[scope: string, name: string, d: number]> {
  const symbols = [...v.getSymbols(new Set())];
  const grads = gradient(v, symbols);
  const at = (path: string[]) => {
    const name = path.slice(1).join(".");
    const value =
      path[0] === "param"
        ? before.parameters.get(name)
        : path[0] === "init"
          ? before.variables.get(name)
          : undefined;
    if (value === undefined) {
      throw new Error(`Unknown reference "${path.join(".")}"`);
    }
    return value;
  };
  return symbols.map((s) => {
    const g = evaluate(grads.get(s)!, at);
    if (typeof g !== "number") throw new Error("A set value is not a number");
    const [scope, ...rest] = s.split(".");
    return [scope, rest.join("."), g];
  });
}

/** D (a SET value) / dθ through the state's S and chain rows (MxlPy `ForwardCarrier._row`). */
function valueRow(
  v: number | Base,
  before: State,
  varNames: string[],
  carried: Carried,
  nWrt: number,
): number[] {
  const row = new Array<number>(nWrt).fill(0);
  if (typeof v === "number") return row;
  for (const [scope, name, g] of valueGradient(v, before)) {
    const source =
      scope === "param"
        ? carried.chain.get(name)
        : carried.s.map((r) => r[varNames.indexOf(name)]);
    source?.forEach((d, r) => (row[r] += g * d));
  }
  return row;
}

/**
 * A leading switch to structure `to` on the host with its chain rule (MxlPy
 * `Executor._edit`, `ForwardCarrier._switch`): kept names keep their values
 * and rows, added ones take `to`'s defaults and their rows.
 */
function switchWithRows(
  carried: Carried,
  to: Structure,
  wrt: string[],
  wrtVariables: ReadonlySet<string>,
): Carried {
  const from = carried.structure;
  const { variables, parameters } = carried.state;
  const added = to.varNames.map((k) =>
    from.varNames.includes(k)
      ? undefined
      : initialRow(to.model, k, wrt, wrtVariables),
  );
  const directions = switchedDirections(
    wrt,
    wrtVariables,
    [...carried.chain.keys()],
    from.parNames,
    to.parNames,
    to.model.eventParameters(),
  );
  return {
    structure: to,
    state: {
      variables: new Map(
        to.varNames.map((k) => [
          k,
          variables.get(k) ?? to.defaults.variables.get(k)!,
        ]),
      ),
      parameters: new Map(
        to.parNames.map((k) => [
          k,
          parameters.get(k) ?? to.defaults.parameters.get(k)!,
        ]),
      ),
    },
    s: wrt.map((_, r) =>
      to.varNames.map(
        (k, i) => added[i]?.[r] ?? carried.s[r][from.varNames.indexOf(k)],
      ),
    ),
    chain: new Map(
      directions.map((k) => [
        k,
        carried.chain.get(k) ??
          (parameters.has(k)
            ? wrt.map(() => 0)
            : parameterRow(k, wrt, wrtVariables)),
      ]),
    ),
  };
}

/**
 * A leading SET on the host with its chain rule (MxlPy
 * `ForwardCarrier.set_values`): parameters it sets get their values' rows
 * (a constant cuts the dependence), `initialise` resets S to the initial
 * values' (a fitted initial value 1), variables get their values' rows.
 */
function setWithRows(carried: Carried, op: SetOp, wrt: string[]): Carried {
  if (op.post) throw new Error("A leading set with post values");
  const s = carried.structure;
  const before = carried.state;
  const nWrt = wrt.length;
  const rows = new Map(
    Object.entries(op.parameters)
      .filter(([k]) => carried.chain.has(k))
      .map(([k, v]) => [k, valueRow(v, before, s.varNames, carried, nWrt)]),
  );
  let next: Carried = carried;
  if (op.initialise) {
    const assigned = s.varNames.filter(
      (k) => s.model.variables.get(k)?.value instanceof Base,
    );
    if (assigned.length > 0) {
      throw new Error(
        `Initial assignments (${assigned.join(", ")}): their sensitivities need MxlPy`,
      );
    }
    next = {
      structure: s,
      state: before,
      s: wrt.map((k) => s.varNames.map((x) => (x === k ? 1 : 0))),
      chain: new Map(
        [...carried.chain.keys()].map((k) => [
          k,
          wrt.map((w) => (w === k ? 1 : 0)),
        ]),
      ),
    };
  }
  const chain = new Map(next.chain);
  for (const [k, row] of rows) chain.set(k, row);
  const xRows = Object.entries(op.variables).map(
    ([k, v]) =>
      [
        s.varNames.indexOf(k),
        valueRow(v, before, s.varNames, next, nWrt),
      ] as const,
  );
  const sens = next.s.map((r) => [...r]);
  for (const [i, row] of xRows) {
    if (i < 0) throw new Error("Unknown variable in a set");
    row.forEach((d, r) => (sens[r][i] = d));
  }
  const state = applySet(before, op, (pars) => initialValuesAt(s, pars));
  return { structure: s, state, s: sens, chain };
}

/**
 * Forward sensitivities of scenario `run` w.r.t. `wrt` (parameters, or
 * variables for their initial values), as MxlPy's
 * `_conditions.sensitivities` with a Native integrator: one `runTree` call
 * per node of its `from` chain, each continuing from the previous call's
 * end (x, p, S, dp/dθ and the output offset's row). Only the last node is
 * recorded. The directions are θ's parameters and those the chain sets;
 * moving step boundaries are `opTau` rows. A node starts in the structure
 * its parent ends in; its leading edit runs on the host ({@link switchWithRows}),
 * later ones are switches of its call. A parameter only an edit of the chain
 * adds has zero seeds at the root and its unit row from the switch on.
 * Throws where MxlPy runs the
 * scenario in Python (named), or for a failed node.
 */
export async function forwardChain(
  scenarios: Record<string, Scenario>,
  run: string,
  wrt: string[],
  opts: SensitivityOptions & { runTree: RunTree },
): Promise<ForwardCall[]> {
  const calls = forwardCalls(scenarios, run, wrt, opts);
  let step = calls.next();
  while (!step.done) step = calls.next(await opts.runTree(step.value));
  return step.value;
}

/**
 * {@link forwardChain} as a generator: it yields each call's wire and takes
 * its result, so a caller can run the calls synchronously (a fit's host
 * experiment runs them inside a C callback).
 */
export function* forwardCalls(
  scenarios: Record<string, Scenario>,
  run: string,
  wrt: string[],
  opts: SensitivityOptions,
): Generator<TreeRequest, ForwardCall[], TreeResult> {
  const ids = fromChain(scenarios, run);
  const { rootPieces, structures } = sensitivityPieces(
    Object.fromEntries(ids.map((k) => [k, scenarios[k]])),
    opts,
  );
  const path: Piece[] = [];
  for (let p: Piece | undefined = rootPieces[0]; p; p = p.children[0]) {
    path.push(p);
  }
  const s0 = path[0].structure;
  const reached = structuresOn(path, structures);
  for (const k of wrt) {
    if (
      !s0.varNames.includes(k) &&
      !reached.some((s) => s.parNames.includes(k))
    ) {
      throw new Error(`"${k}" is neither a parameter nor a variable`);
    }
  }
  // MxlPy's compiled_wrt: θ's parameters, then (sorted) those the chain and events set
  const sets = new Set(reached.flatMap((s) => s.model.eventParameters()));
  for (const p of path) {
    for (const o of [...(p.rootSet ? [p.rootSet] : []), ...p.ops]) {
      if (o.op === "set") Object.keys(o.parameters).forEach((k) => sets.add(k));
    }
  }
  const own = wrt.filter(
    (k) => s0.parNames.includes(k) && !s0.varNames.includes(k),
  );
  const directions = [
    ...own,
    ...[...sets]
      .filter((k) => s0.parNames.includes(k) && !own.includes(k))
      .sort(),
  ];
  const wrtVariables = new Set(wrt.filter((k) => s0.varNames.includes(k)));
  let carried: Carried = {
    structure: s0,
    state: s0.defaults,
    s: wrt.map(() => s0.varNames.map(() => 0)),
    chain: new Map(
      directions.map((k) => [k, wrt.map((w) => (w === k ? 1 : 0))]),
    ),
  };
  let offset = 0;
  let offsetSens: number[] | undefined;
  const calls: ForwardCall[] = [];
  for (const [i, p] of path.entries()) {
    let ops = p.ops;
    // MxlPy's `_lead`: a node's first edit, then a set
    if (i > 0 && ops[0]?.op === "switch") {
      const to = structures[ops[0].model];
      carried = switchWithRows(carried, to, wrt, wrtVariables);
      ops = ops.slice(1);
    }
    const st = carried.structure;
    const lead =
      i === 0 ? p.rootSet : ops[0]?.op === "set" ? ops[0] : undefined;
    if (i > 0 && lead) ops = ops.slice(1);
    checkForwardEligible(p.node.id, ops);
    if (lead) carried = setWithRows(carried, lead as SetOp, wrt);
    // the parent's output-offset terms are the root's offsetSens here
    const inherited = p.parent ? p.parent.endTerms.length : 0;
    const own = (terms: DurationTerm[]) => terms.slice(inherited);
    const steady = opts.steady;
    ops = ops.map((o): SegmentOp => {
      if (o.op === "steady" && steady) {
        return { op: "steady", ...steady };
      }
      return o.op === "integrate" && o.moving?.seeded
        ? {
            ...o,
            moving: {
              ...o.moving,
              offset: own(o.moving.offset),
            },
          }
        : o;
    });
    const pSens = wrt.map((_, r) =>
      st.parNames.map((q) => carried.chain.get(q)?.[r] ?? 0),
    );
    const start = {
      x: st.varNames.map((k) => carried.state.variables.get(k)!),
      p: st.parNames.map((k) => carried.state.parameters.get(k)!),
      offset,
      xSens: carried.s,
      pSens,
      ...(offsetSens ? { offsetSens } : {}),
    };
    const { segment } = segmentOf(
      [{ ...p, structure: st, ops, start, children: [] }],
      structures,
    );
    segment.nodes[0].checkpoint = true;
    segment.nodes[0].record = i === path.length - 1;
    segment.wrt = wrt;
    segment.directions = [...carried.chain.keys()];
    segment.wrtVariables = [...wrtVariables];
    const req = lowerSegment(segment, `forward-${p.node.id}`, {
      mode: "forward",
      derived: segment.models.map((m) => ownDerived(m, opts.derived ?? [])),
    });
    const result = yield req;
    if (result.err) throw new Error(result.err.message);
    if (result.status[0] !== 0) {
      throw new Error(`${p.node.id}: ${opTreeStatus(result.status[0])}`);
    }
    calls.push({ piece: p, segment, req, result });
    const cp = result.checkpoints[0];
    if (i === path.length - 1) break;
    if (!cp?.s || !cp.pSens) {
      throw new Error(`${p.node.id}: no end state to continue from`);
    }
    const end = p.end;
    const nY = end.varNames.length;
    const nP = end.parNames.length;
    const { dirPar } = req.models[segment.models.indexOf(end.model)].sens!;
    carried = {
      structure: end,
      state: {
        variables: zip(end.varNames, cp.x),
        parameters: zip(end.parNames, cp.p),
      },
      s: wrt.map((_, r) => cp.s!.slice(r * nY, (r + 1) * nY)),
      chain: new Map(
        dirPar.map((q) => [
          end.parNames[q],
          wrt.map((_, r) => cp.pSens![r * nP + q]),
        ]),
      ),
    };
    // the output offset moves on by the node's moving run ends
    const moved = own(p.endTerms);
    if (moved.length > 0) {
      const row = durationRow(
        moved,
        { model: st.id, parNames: st.parNames, p: start.p, fixed: sets },
        pSens,
      );
      const prev = offsetSens;
      offsetSens = prev ? row.map((v, r) => v + prev[r]) : row;
    }
    offset = cp.offset ?? offset;
  }
  return calls;
}

/** MxlPy's `forward_eligible` after a node's leading ops. */
function checkForwardEligible(id: string, ops: SegmentOp[]): void {
  let depth = 0;
  let restarted = false;
  for (const o of ops) {
    if ((o.op === "integrate" || o.op === "steady") && !restarted) {
      throw new Error(
        `${id}: a run continuing the parent's clock: MxlPy runs its sensitivities`,
      );
    }
    if (o.op === "restart") restarted = true;
    if (o.op === "push") depth++;
    if (o.op === "pop" && --depth < 0) {
      throw new Error(`${id}: a pop of a parent's push`);
    }
  }
  if (depth !== 0) throw new Error(`${id}: a push without pop`);
}
