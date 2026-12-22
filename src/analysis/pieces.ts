/**
 * The host side of the op-tree lowering (host.ts, analysis/fit.ts): scenario
 * trees (tree.ts) cut into pieces, one per tree node, whose ops are
 * {@link SegmentOp}s. An `Edit` that changes the model structure lowers to a
 * `switch` op (a gather by name, MxlPy `_edit` semantics); grids, emit
 * shifts and output offsets are computed here, so executors only integrate.
 * Internal: not exported from `./analysis`.
 */
import { Base } from "../mathml/index.js";
import type { ModelBuilderBase } from "../modelBuilderBase.js";
import {
  applySet,
  type DurationTerm,
  type Segment,
  type SegmentNode,
  type SegmentOp,
  type SegmentRoot,
  type SegmentRow,
  type SolverSettings,
  type State,
  type SwitchOp,
} from "./executor.js";
import { integrateGrid, type SetOp, type TreeNode } from "./tree.js";
import type { ModelEdit, Scenario } from "./types.js";

/** MxlPy's steady-state tolerance without one of its own. */
export const DEFAULT_SS_TOL = 1e-6;

type Fn = (time: number, y: number[], pars: number[]) => number[];
const compile = <T>(src: string) => new Function(`return (${src})`)() as T;

/** One model structure: the base model with some edits applied. */
export interface Structure {
  /** Index into the host's structures (a `switch` op's model until a segment renumbers it). */
  id: number;
  model: ModelBuilderBase;
  varNames: string[];
  /** The compiled parameter order: the parameters, then the NN blocks' weights. */
  parNames: string[];
  defaults: State;
  derivedNames: string[];
  derived: Fn;
  rhs: Fn;
}

export type EmitMeta = { structure: Structure; op: number; offset: number } & (
  | { kind: "emit"; keep?: number[]; first: boolean; steadyState: boolean }
  | { kind: "state" }
);

/** One tree node as the host runs it. */
export interface Piece {
  node: TreeNode;
  /** The structure it starts in, and the one it ends in (its children's start). */
  structure: Structure;
  end: Structure;
  solver: SolverSettings;
  solverKey: string;
  /** `switch` ops name host structure ids. */
  ops: SegmentOp[];
  emits: EmitMeta[];
  parent?: Piece;
  /** A root scenario's leading `initialise`. */
  rootSet?: SetOp;
  startOffset: number;
  /** The output offset's moving terms at its end: its children start there. */
  endTerms: DurationTerm[];
  children: Piece[];
  checkpoint: boolean;
  start?: { x: number[]; p: number[]; offset: number };
  status?: number;
  message?: string;
  rows: SegmentRow[];
}

/** JSON with sorted keys: one key per structure, whatever the authoring order. */
export function stableKey(value: unknown): string {
  return JSON.stringify(value, (_, v: unknown) =>
    v && typeof v === "object" && !Array.isArray(v)
      ? Object.fromEntries(
          Object.entries(v as Record<string, unknown>).sort(([a], [b]) =>
            a < b ? -1 : a > b ? 1 : 0,
          ),
        )
      : v,
  );
}

export const zip = (names: string[], values: number[]) =>
  new Map(names.map((k, i) => [k, values[i]]));

/**
 * The `switch` from structure `from` to `to` (an `Edit`, MxlPy
 * `Executor._edit`): each of `to`'s variables / parameters comes from the
 * one of the same name in `from` (a parameter only ever from a parameter),
 * or is added at `to`'s default. Values: with sensitivities, lowerSegment
 * appends the default rows.
 */
export function switchGather(
  from: Pick<Structure, "varNames" | "parNames">,
  to: Pick<Structure, "varNames" | "parNames" | "defaults">,
): Omit<SwitchOp, "op" | "model"> {
  const fromX = new Map(from.varNames.map((k, i) => [k, i]));
  const fromP = new Map(from.parNames.map((k, i) => [k, i]));
  const srcX = to.varNames.map((k) => fromX.get(k) ?? -1);
  const srcP = to.parNames.map((k) => fromP.get(k) ?? -1);
  const defaults = [
    ...to.varNames
      .filter((_, i) => srcX[i] < 0)
      .map((k) => to.defaults.variables.get(k)!),
    ...to.parNames
      .filter((_, q) => srcP[q] < 0)
      .map((k) => to.defaults.parameters.get(k)!),
  ];
  return { srcX, srcP, defaults };
}

const MEMOIZED = Symbol("memoized codegen");

/**
 * `model` with its codegen memoized (by arguments, expressions by their JS):
 * a structure's model never changes, so the hosts lowering it again (a fit
 * at every θ, a scan's batches sharing a `RunCache`) generate its code once.
 * Idempotent; the model must not change afterwards.
 */
export function memoCodegen<M extends ModelBuilderBase>(model: M): M {
  const marked = model as M & { [MEMOIZED]?: true };
  if (marked[MEMOIZED]) return model;
  const methods = [
    "buildWat",
    "buildJacobianWat",
    "buildStateJacobianWat",
    "buildAdjointWat",
    "buildWatValues",
    "buildWatValuesGrad",
    "buildWatDerived",
    "buildWatDerivedGrad",
    "buildWatDerivedDt",
    "buildWatEvents",
    "conservationLaws",
  ] as const;
  const key = (args: unknown[]) =>
    JSON.stringify(args, (_, v: unknown) =>
      v instanceof Base ? `expr:${v.toJs()}` : v,
    );
  for (const name of methods) {
    const fn = (model[name] as (...a: unknown[]) => unknown).bind(model);
    const cache = new Map<string, unknown>();
    Object.defineProperty(model, name, {
      value: (...args: unknown[]) => {
        const k = key(args);
        if (!cache.has(k)) cache.set(k, fn(...args));
        return cache.get(k);
      },
    });
  }
  Object.defineProperty(model, MEMOIZED, { value: true });
  return model;
}

/** A structure (`id`: its index among the caller's) of `model`, its codegen memoized. */
export function makeStructure(model: ModelBuilderBase, id: number): Structure {
  memoCodegen(model);
  const varNames = model.getNames();
  const parNames = model.getAllAddressableNames();
  const derivedNames = model.derivedNames();
  const { allDerived, selectDerived } = model.buildJsDerived(derivedNames);
  const all = compile<Fn>(allDerived);
  const select = compile<(all: number[]) => number[]>(selectDerived);
  return {
    id,
    model,
    varNames,
    parNames,
    defaults: {
      variables: zip(varNames, model.resolveInitialValues()),
      parameters: zip(parNames, model.resolveAllAddressableValues()),
    },
    derivedNames,
    derived: (t, y, p) => select(all(t, y, p)),
    rhs: compile<Fn>(model.buildJs()),
  };
}

/** Structures by edit list, ids in first-use order. */
export interface StructureTable {
  byId: Structure[];
  structureFor: (edits: ModelEdit[]) => Structure;
}

/** Structures by edit list (`modelFor`), ids in first-use order. */
export function structureTable(
  modelFor: (edits: ModelEdit[]) => ModelBuilderBase,
): StructureTable {
  const byKey = new Map<string, Structure>();
  const byId: Structure[] = [];
  const structureFor = (edits: ModelEdit[]): Structure => {
    const key = stableKey(edits);
    let s = byKey.get(key);
    if (!s) {
      s = makeStructure(modelFor(edits), byId.length);
      byKey.set(key, s);
      byId.push(s);
    }
    return s;
  };
  return { byId, structureFor };
}

/** The scenarios of `run`'s `from` chain, root first. */
export function fromChain(
  scenarios: Record<string, Scenario>,
  run: string,
): string[] {
  const out: string[] = [];
  for (let at: string | undefined = run; at !== undefined;) {
    if (out.includes(at)) throw new Error(`a cycle of \`from\` at "${at}"`);
    if (!scenarios[at]) throw new Error(`Unknown scenario "${at}"`);
    out.unshift(at);
    at = scenarios[at].from;
  }
  return out;
}

/**
 * The run-clock times a forward or adjoint run records for an integrate op
 * from `start` (MxlPy `_native_tree._forward_grid`, `ForwardCarrier`): every
 * op records its start too. With `steps`, `Simulator`'s points (`steps`
 * intervals; MxlPy's carrier takes `steps` points there).
 */
export function sensitivityGrid(
  op: { tEnd: number; steps?: number; tEval?: number[] },
  start: number,
): number[] {
  let grid: number[];
  if (op.tEval !== undefined) grid = [...op.tEval];
  else if (op.steps !== undefined) grid = integrateGrid(op, start, true);
  else grid = [op.tEnd];
  if (grid.length === 0 || grid[0] !== start) grid.unshift(start);
  if (grid[0] < start || grid.some((t, i) => i > 0 && t < grid[i - 1])) {
    throw new Error("time points before the step's start or out of order");
  }
  if (grid[grid.length - 1] !== op.tEnd) {
    throw new Error("time points that end before the step");
  }
  return grid;
}

/**
 * Cuts the trees `roots` into pieces: each node's ops as segment ops in the
 * structures `structureFor` gives per edit list (a `switch` names its
 * structure's id), its emits' metadata and output offsets. A root's leading
 * `edit` + `initialise` stay out of its ops (`rootSet`). `sensitivities`:
 * the grids forward and adjoint runs record ({@link sensitivityGrid}), and
 * every integration's moving boundaries (`moving`, MxlPy `Lowering.node`).
 */
export function lowerPieces(
  roots: TreeNode[],
  structureFor: (edits: ModelEdit[]) => Structure,
  solverFor: (scenario: Scenario) => SolverSettings,
  { sensitivities = false }: { sensitivities?: boolean } = {},
): { pieces: Map<TreeNode, Piece>; rootPieces: Piece[] } {
  // Lower every node: edits become switch ops
  const pieces = new Map<TreeNode, Piece>();
  const rootPieces: Piece[] = [];
  type Walk = {
    structure: Structure;
    clock: number;
    first: boolean;
    offset: number;
    /** The output offset's moving terms (MxlPy's `offset_terms`). */
    terms: DurationTerm[];
  };
  const cut = (node: TreeNode, parent: Piece | undefined, w: Walk) => {
    const solver = solverFor(node.scenario);
    let ops = node.ops;
    let rootSet: SetOp | undefined;
    if (!parent) {
      const [edit, set] = ops;
      if (edit?.op !== "edit" || set?.op !== "set" || !set.initialise) {
        throw new Error(
          `${node.id}: a root starts with its edits and initial values`,
        );
      }
      w.structure = structureFor(edit.edits);
      rootSet = set;
      ops = ops.slice(2);
    }
    const piece: Piece = {
      node,
      structure: w.structure,
      end: w.structure,
      solver,
      solverKey: stableKey(solver),
      ops: [],
      emits: [],
      startOffset: w.offset,
      endTerms: [],
      children: [],
      checkpoint: false,
      rows: [],
      ...(parent ? { parent } : {}),
      ...(rootSet ? { rootSet } : {}),
    };
    if (parent) parent.children.push(piece);
    else rootPieces.push(piece);
    pieces.set(node, piece);
    // op_tree.h's SWITCH preconditions: no rows pending, no open push
    let pending = false;
    let depth = 0;
    // the run clock's moving terms (MxlPy's `clock_terms`)
    let clockTerms: DurationTerm[] = [];
    for (const op of ops) {
      switch (op.op) {
        case "edit": {
          const next = structureFor(op.edits);
          if (next === w.structure) break;
          if (pending || depth > 0) {
            throw new Error(
              `${node.id}: an edit ${pending ? "with recorded rows not yet emitted" : "inside a push"} (the model structure changes only between runs)`,
            );
          }
          piece.ops.push({
            op: "switch",
            model: next.id,
            ...switchGather(w.structure, next),
          });
          w.structure = next;
          break;
        }
        case "set":
          if (op.initialise)
            throw new Error(`${node.id}: initialise below a root`);
          piece.ops.push({
            op: "set",
            parameters: op.parameters,
            variables: op.variables,
            ...(op.post ? { post: op.post } : {}),
          });
          break;
        case "restart":
          w.clock = 0;
          w.first = true;
          pending = false;
          clockTerms = [];
          piece.ops.push(op);
          break;
        case "integrate":
          if (op.tEnd < w.clock) {
            throw new Error(
              `${node.id}: integrating back from ${w.clock} to ${op.tEnd}`,
            );
          }
          if (sensitivities) {
            const term = (expr: Base | undefined): DurationTerm[] =>
              expr ? [{ expr, model: w.structure.id }] : [];
            clockTerms = term(op.end);
            piece.ops.push({
              op: "integrate",
              tEnd: op.tEnd,
              grid: sensitivityGrid(op, w.clock),
              moving: {
                start: term(op.start),
                end: clockTerms,
                offset: depth === 0 ? w.terms : [],
                seeded: depth === 0,
              },
            });
          } else {
            piece.ops.push({
              op: "integrate",
              tEnd: op.tEnd,
              grid: integrateGrid(op, w.clock, w.first),
            });
          }
          w.clock = op.tEnd;
          w.first = false;
          pending = true;
          break;
        case "steady":
          piece.ops.push({ op: "steady", tol: op.tol ?? DEFAULT_SS_TOL });
          w.first = false;
          pending = true;
          break;
        case "emit": {
          const shift = op.keep ? op.keep[op.keep.length - 1] : w.clock;
          piece.emits.push({
            kind: "emit",
            structure: w.structure,
            op: piece.ops.length,
            ...(op.keep ? { keep: op.keep } : {}),
            first: op.first,
            steadyState: op.steadyState,
            offset: w.offset,
          });
          piece.ops.push({ op: "emit", shift });
          w.offset += shift;
          if (!op.keep && depth === 0) w.terms = [...w.terms, ...clockTerms];
          pending = false;
          break;
        }
        case "emitState":
          piece.emits.push({
            kind: "state",
            structure: w.structure,
            op: piece.ops.length,
            offset: w.offset,
          });
          piece.ops.push({ op: "emitState" });
          break;
        case "discard":
          pending = false;
          piece.ops.push(op);
          break;
        case "push":
          depth++;
          piece.ops.push(op);
          break;
        case "pop":
          depth--;
          piece.ops.push(op);
          break;
      }
    }
    piece.end = w.structure;
    piece.endTerms = w.terms;
    for (const child of node.children) cut(child, piece, { ...w });
  };
  for (const root of roots) {
    cut(root, undefined, {
      structure: undefined as unknown as Structure,
      clock: 0,
      first: true,
      offset: 0,
      terms: [],
    });
  }
  return { pieces, rootPieces };
}

/** Every value the compiled model reads as a parameter (NN weights too), by name. */
export function parameterValues(model: ModelBuilderBase): Map<string, number> {
  return zip(
    model.getAllAddressableNames(),
    model.resolveAllAddressableValues(),
  );
}

/** Sets an existing parameter's or NN weight's value, in place. */
export function setParameterValue(
  model: ModelBuilderBase,
  name: string,
  value: number,
): void {
  const parameter = model.parameters.get(name);
  if (parameter) model.updateParameter(name, { ...parameter, value });
  else if (model.nnWeights.has(name)) model.nnWeights.set(name, value);
  else throw new Error(`Unknown parameter "${name}"`);
}

/** The model's initial values with these parameter values. */
export function initialValuesAt(
  s: Structure,
  parameters: Map<string, number>,
): Map<string, number> {
  const changed = [...parameters].filter(
    ([k, v]) => s.defaults.parameters.get(k) !== v,
  );
  // plain numbers don't depend on the parameters: a sweep's points share them
  const assigned = [...s.model.variables.values()].some(
    (v) => v.value instanceof Base,
  );
  if (changed.length === 0 || !assigned) return new Map(s.defaults.variables);
  const m = s.model.clone();
  for (const [k, v] of changed) setParameterValue(m, k, v);
  return zip(s.varNames, m.resolveInitialValues());
}

/** A root piece's start: its leading `edit` + `initialise`, run on the host. */
export function rootStart(p: Piece): SegmentRoot {
  const s = p.structure;
  let state: State;
  try {
    state = applySet(s.defaults, p.rootSet!, (pars) =>
      initialValuesAt(s, pars),
    );
  } catch (e) {
    throw new Error(
      `${p.node.id}: ${e instanceof Error ? e.message : String(e)}`,
      { cause: e },
    );
  }
  return {
    x: s.varNames.map((k) => state.variables.get(k)!),
    p: s.parNames.map((k) => state.parameters.get(k)!),
    offset: 0,
  };
}

/**
 * The segment of the pieces `roots` (each with its `start`) and their
 * descendants `within` keeps, nodes in preorder (`order`): its models are
 * the structures it reaches (`structures` by id), renumbered.
 */
export function segmentOf(
  roots: Piece[],
  structures: Structure[],
  within: (p: Piece) => boolean = () => true,
): { segment: Segment; order: Piece[] } {
  const order: Piece[] = [];
  const nodes: SegmentNode[] = [];
  // structure id -> index into the segment's models
  const local = new Map<number, number>();
  const models: ModelBuilderBase[] = [];
  const modelOf = (id: number) => {
    let m = local.get(id);
    if (m === undefined) {
      local.set(id, (m = models.length));
      models.push(structures[id].model);
    }
    return m;
  };
  const visit = (p: Piece, parent: number) => {
    const k = order.length;
    order.push(p);
    nodes.push({
      parent,
      model: modelOf(p.structure.id),
      ops: p.ops.map((o) =>
        o.op === "switch"
          ? { ...o, model: modelOf(o.model) }
          : o.op === "integrate" && o.moving
            ? {
                ...o,
                moving: {
                  ...o.moving,
                  start: o.moving.start.map((t) => ({
                    ...t,
                    model: modelOf(t.model),
                  })),
                  end: o.moving.end.map((t) => ({
                    ...t,
                    model: modelOf(t.model),
                  })),
                  offset: o.moving.offset.map((t) => ({
                    ...t,
                    model: modelOf(t.model),
                  })),
                },
              }
            : o,
      ),
      checkpoint: p.checkpoint,
    });
    for (const c of p.children) if (within(c)) visit(c, k);
  };
  roots.forEach((r) => visit(r, -1));
  return {
    segment: {
      models,
      nodes,
      roots: roots.map((r) => r.start!),
      solver: roots[0].solver,
    },
    order,
  };
}
