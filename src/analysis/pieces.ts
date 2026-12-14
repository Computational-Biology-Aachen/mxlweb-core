/**
 * The host side of the op-tree lowering (host.ts, analysis/fit.ts): scenario
 * trees (tree.ts) cut into pieces, one per tree node, whose ops are
 * {@link SegmentOp}s. An `Edit` that changes the model structure lowers to a
 * `switch` op (a gather by name, MxlPy `_edit` semantics); grids, emit
 * shifts and output offsets are computed here, so executors only integrate.
 * Internal: not exported from `./analysis`.
 */
import type { ModelBuilderBase } from "../modelBuilderBase.js";
import type {
  SegmentOp,
  SegmentRow,
  SolverSettings,
  State,
  SwitchOp,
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
 * appends the default rows (zero; an added fitted parameter is refused).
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

/** A structure (`id`: its index among the caller's) of `model`. */
export function makeStructure(model: ModelBuilderBase, id: number): Structure {
  const varNames = model.getNames();
  const parNames = model.getParameterNames();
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
      parameters: zip(parNames, model.resolveParameters()),
    },
    derivedNames,
    derived: (t, y, p) => select(all(t, y, p)),
    rhs: compile<Fn>(model.buildJs()),
  };
}

/**
 * Cuts the trees `roots` into pieces: each node's ops as segment ops in the
 * structures `structureFor` gives per edit list (a `switch` names its
 * structure's id), its emits' metadata and output offsets. A root's leading
 * `edit` + `initialise` stay out of its ops (`rootSet`).
 */
export function lowerPieces(
  roots: TreeNode[],
  structureFor: (edits: ModelEdit[]) => Structure,
  solverFor: (scenario: Scenario) => SolverSettings,
): { pieces: Map<TreeNode, Piece>; rootPieces: Piece[] } {
  // Lower every node: edits become switch ops
  const pieces = new Map<TreeNode, Piece>();
  const rootPieces: Piece[] = [];
  type Walk = {
    structure: Structure;
    clock: number;
    first: boolean;
    offset: number;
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
          piece.ops.push(op);
          break;
        case "integrate":
          if (op.tEnd < w.clock) {
            throw new Error(
              `${node.id}: integrating back from ${w.clock} to ${op.tEnd}`,
            );
          }
          piece.ops.push({
            op: "integrate",
            tEnd: op.tEnd,
            grid: integrateGrid(op, w.clock, w.first),
          });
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
    for (const child of node.children) cut(child, piece, { ...w });
  };
  for (const root of roots) {
    cut(root, undefined, {
      structure: undefined as unknown as Structure,
      clock: 0,
      first: true,
      offset: 0,
    });
  }
  return { pieces, rootPieces };
}
