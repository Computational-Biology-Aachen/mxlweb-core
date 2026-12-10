/**
 * Runs op trees (tree.ts) on an {@link Executor}: the host side of MxlPy's
 * `_native_tree` (MxlPy #296).
 *
 * Every node is cut at each `Edit` that changes the model structure (also
 * below roots, e.g. a stage chain with edits). The pieces form a forest; each
 * connected run of pieces with one structure and one solver setting is one
 * segment, executed by one `Executor.run` call. A segment root starts from
 * its parent's checkpoint, mapped by name with MxlPy `_edit` semantics
 * (variables and parameters kept by name, new ones from the edited model's
 * defaults). A root scenario's leading `Edit` + `initialise` run here. All
 * times are known up front: grids (`integrateGrid`), emit shifts and output
 * offsets are computed while cutting, so the executors only integrate.
 */
import type { ModelBuilderBase } from "../modelBuilderBase.js";
import {
  NODE_OK,
  NODE_SKIPPED,
  applySet,
  type Executor,
  type Segment,
  type SegmentNode,
  type SegmentOp,
  type SegmentRow,
  type SolverSettings,
  type State,
} from "./executor.js";
import type { Frame } from "./ops.js";
import { integrateGrid, type SetOp, type TreeNode } from "./tree.js";
import type { ModelEdit, Scenario } from "./types.js";

/** MxlPy's steady-state tolerance without one of its own. */
export const DEFAULT_SS_TOL = 1e-6;

type Fn = (time: number, y: number[], pars: number[]) => number[];
const compile = <T>(src: string) => new Function(`return (${src})`)() as T;

/** One model structure: the base model with some edits applied. */
interface Structure {
  key: string;
  model: ModelBuilderBase;
  varNames: string[];
  parNames: string[];
  defaults: State;
  derivedNames: string[];
  derived: Fn;
  rhs: Fn;
}

type EmitMeta =
  | {
      kind: "emit";
      op: number;
      keep?: number[];
      first: boolean;
      steadyState: boolean;
      offset: number;
    }
  | { kind: "state"; op: number; offset: number };

interface Piece {
  node: TreeNode;
  structure: Structure;
  solver: SolverSettings;
  solverKey: string;
  ops: SegmentOp[];
  emits: EmitMeta[];
  parent?: Piece;
  /** Starts on another structure than its parent's: its start is mapped. */
  mapped: boolean;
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

export type ScenarioOutcome =
  { ok: true; frame: Frame } | { ok: false; message: string };

export interface HostOptions {
  /** The model with these edits applied (a fresh copy). */
  modelFor(edits: ModelEdit[]): ModelBuilderBase;
  solverFor(scenario: Scenario): SolverSettings;
  executor: Executor;
  /** Executor calls at once. */
  concurrency?: number;
  /** Also give `ddt.<variable>` columns. */
  returnRhs?: boolean;
  /** Called when scenarios finish. */
  onProgress?: (done: number, total: number) => void;
}

/** JSON with sorted keys: one key per structure, whatever the authoring order. */
function stableKey(value: unknown): string {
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

const zip = (names: string[], values: number[]) =>
  new Map(names.map((k, i) => [k, values[i]]));

/** The model's initial values with these parameter values. */
function initialValuesAt(
  s: Structure,
  parameters: Map<string, number>,
): Map<string, number> {
  const changed = [...parameters].filter(
    ([k, v]) => s.defaults.parameters.get(k) !== v,
  );
  if (changed.length === 0) return new Map(s.defaults.variables);
  const m = s.model.clone();
  for (const [k, v] of changed) {
    m.updateParameter(k, { ...m.parameters.get(k)!, value: v });
  }
  return zip(s.varNames, m.resolveInitialValues());
}

async function mapLimited<T>(
  items: T[],
  limit: number,
  fn: (item: T) => Promise<void>,
): Promise<void> {
  let next = 0;
  const worker = async () => {
    while (next < items.length) await fn(items[next++]);
  };
  await Promise.all(
    Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, worker),
  );
}

/** Runs the op trees `roots`; every scenario's frame or failure. */
export async function executeTrees(
  roots: TreeNode[],
  opts: HostOptions,
): Promise<Map<string, ScenarioOutcome>> {
  const structures = new Map<string, Structure>();
  const structureFor = (edits: ModelEdit[]): Structure => {
    const key = stableKey(edits);
    let s = structures.get(key);
    if (!s) {
      const model = opts.modelFor(edits);
      const varNames = model.getNames();
      const parNames = model.getParameterNames();
      const derivedNames = model.derivedNames();
      const { allDerived, selectDerived } = model.buildJsDerived(derivedNames);
      const all = compile<Fn>(allDerived);
      const select = compile<(all: number[]) => number[]>(selectDerived);
      s = {
        key,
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
      structures.set(key, s);
    }
    return s;
  };

  // Cut the trees into pieces
  const piecesOf = new Map<TreeNode, Piece[]>();
  const rootPieces: Piece[] = [];
  type Walk = {
    structure: Structure;
    clock: number;
    first: boolean;
    offset: number;
  };
  const cut = (node: TreeNode, parent: Piece | undefined, w: Walk) => {
    const solver = opts.solverFor(node.scenario);
    const solverKey = stableKey(solver);
    const make = (
      structure: Structure,
      from: Piece | undefined,
      mapped: boolean,
    ): Piece => {
      const piece: Piece = {
        node,
        structure,
        solver,
        solverKey,
        ops: [],
        emits: [],
        mapped,
        startOffset: w.offset,
        children: [],
        checkpoint: false,
        rows: [],
        ...(from ? { parent: from } : {}),
      };
      if (from) from.children.push(piece);
      (piecesOf.get(node) ?? piecesOf.set(node, []).get(node)!).push(piece);
      return piece;
    };
    let ops = node.ops;
    let piece: Piece;
    if (!parent) {
      const [edit, set] = ops;
      if (edit?.op !== "edit" || set?.op !== "set" || !set.initialise) {
        throw new Error(
          `${node.id}: a root starts with its edits and initial values`,
        );
      }
      w.structure = structureFor(edit.edits);
      piece = make(w.structure, undefined, false);
      piece.rootSet = set;
      rootPieces.push(piece);
      ops = ops.slice(2);
    } else {
      piece = make(w.structure, parent, false);
    }
    for (const op of ops) {
      switch (op.op) {
        case "edit": {
          const next = structureFor(op.edits);
          if (next.key !== w.structure.key) {
            w.structure = next;
            piece = make(next, piece, true);
          }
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
          break;
        case "steady":
          piece.ops.push({ op: "steady", tol: op.tol ?? DEFAULT_SS_TOL });
          w.first = false;
          break;
        case "emit": {
          const shift = op.keep ? op.keep[op.keep.length - 1] : w.clock;
          piece.emits.push({
            kind: "emit",
            op: piece.ops.length,
            ...(op.keep ? { keep: op.keep } : {}),
            first: op.first,
            steadyState: op.steadyState,
            offset: w.offset,
          });
          piece.ops.push({ op: "emit", shift });
          w.offset += shift;
          break;
        }
        case "emitState":
          piece.emits.push({
            kind: "state",
            op: piece.ops.length,
            offset: w.offset,
          });
          piece.ops.push({ op: "emitState" });
          break;
        default:
          piece.ops.push(op);
      }
    }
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

  const isSegmentRoot = (p: Piece) =>
    !p.parent || p.mapped || p.parent.solverKey !== p.solverKey;
  for (const pieces of piecesOf.values()) {
    for (const p of pieces)
      if (p.parent && isSegmentRoot(p)) p.parent.checkpoint = true;
  }

  const skip = (p: Piece) => {
    p.status ??= NODE_SKIPPED;
    p.children.forEach(skip);
  };

  // Root starts: the leading initialise, here
  let ready: Piece[] = rootPieces.map((p) => {
    const s = p.structure;
    let state: State;
    try {
      state = applySet(s.defaults, p.rootSet!, (pars) =>
        initialValuesAt(s, pars),
      );
    } catch (e) {
      throw new Error(
        `${p.node.id}: ${e instanceof Error ? e.message : String(e)}`,
        {
          cause: e,
        },
      );
    }
    p.start = {
      x: s.varNames.map((k) => state.variables.get(k)!),
      p: s.parNames.map((k) => state.parameters.get(k)!),
      offset: 0,
    };
    return p;
  });

  const nodes = [...piecesOf.keys()];
  let reported = 0;
  const progress = () => {
    if (!opts.onProgress) return;
    const done = nodes.filter((n) =>
      piecesOf.get(n)!.every((p) => p.status !== undefined),
    ).length;
    if (done > reported) opts.onProgress((reported = done), nodes.length);
  };

  const runSegment = async (segRoots: Piece[]) => {
    const order: Piece[] = [];
    const segNodes: SegmentNode[] = [];
    const visit = (p: Piece, parent: number) => {
      const k = order.length;
      order.push(p);
      segNodes.push({ parent, ops: p.ops, checkpoint: p.checkpoint });
      for (const c of p.children) if (!isSegmentRoot(c)) visit(c, k);
    };
    segRoots.forEach((r) => visit(r, -1));
    const first = segRoots[0];
    const segment: Segment = {
      model: first.structure.model,
      nodes: segNodes,
      roots: segRoots.map((r) => r.start!),
      solver: first.solver,
    };
    const res = await opts.executor.run(segment);
    order.forEach((p, k) => {
      p.status = res.status[k];
      p.message = res.messages[k];
    });
    for (const row of res.rows) order[row.node].rows.push(row);
    const next: Piece[] = [];
    order.forEach((p, k) => {
      for (const c of p.children) {
        if (!isSegmentRoot(c)) continue;
        const cp = res.checkpoints.get(k);
        if (p.status !== NODE_OK || !cp) {
          skip(c);
          continue;
        }
        const s = c.structure;
        const vars = zip(p.structure.varNames, cp.x);
        const pars = zip(p.structure.parNames, cp.p);
        c.start = {
          x: s.varNames.map((n) => vars.get(n) ?? s.defaults.variables.get(n)!),
          p: s.parNames.map(
            (n) => pars.get(n) ?? s.defaults.parameters.get(n)!,
          ),
          offset: c.startOffset,
        };
        next.push(c);
      }
    });
    progress();
    return next;
  };

  const concurrency = Math.max(1, opts.concurrency ?? 1);
  while (ready.length > 0) {
    const groups = new Map<string, Piece[]>();
    for (const p of ready) {
      const key = `${p.structure.key}\u0000${p.solverKey}`;
      (groups.get(key) ?? groups.set(key, []).get(key)!).push(p);
    }
    const tasks: Piece[][] = [];
    for (const members of groups.values()) {
      const chunks = Math.min(concurrency, members.length);
      for (let c = 0; c < chunks; c++) {
        tasks.push(members.filter((_, i) => i % chunks === c));
      }
    }
    const next: Piece[] = [];
    await mapLimited(tasks, concurrency, async (task) => {
      next.push(...(await runSegment(task)));
    });
    ready = next;
  }

  const out = new Map<string, ScenarioOutcome>();
  for (const [node, pieces] of piecesOf) {
    const failed = pieces.find((p) => p.status !== undefined && p.status < 0);
    if (failed) {
      out.set(node.id, { ok: false, message: failed.message ?? "failed" });
      continue;
    }
    if (pieces.some((p) => p.status !== NODE_OK)) {
      out.set(node.id, {
        ok: false,
        message: `it continues from "${node.scenario.from}", which failed`,
      });
      continue;
    }
    out.set(node.id, {
      ok: true,
      frame: assemble(pieces, opts.returnRhs ?? false),
    });
  }
  return out;
}

/** A scenario's emitted rows as one frame, as MxlPy's `Executor._output`. */
function assemble(pieces: Piece[], returnRhs: boolean): Frame {
  const parts: Array<Record<string, number[]>> = [];
  for (const piece of pieces) {
    const s = piece.structure;
    const rows = piece.rows;
    let at = 0;
    for (const meta of piece.emits) {
      let run: SegmentRow[];
      if (meta.kind === "state") {
        run = rows[at]?.op === meta.op ? [rows[at++]] : [];
      } else {
        run = [];
        while (at < rows.length && rows[at].op < meta.op) run.push(rows[at++]);
      }
      let times: number[];
      let picked: SegmentRow[];
      if (meta.kind === "state") {
        picked = run;
        times = run.map(() => meta.offset);
      } else if (meta.keep) {
        picked = meta.keep.map((k) => {
          let best = run[0];
          for (const r of run)
            if (Math.abs(r.t - k) < Math.abs(best.t - k)) best = r;
          return best;
        });
        times = meta.keep.map((k) => k + meta.offset);
      } else {
        picked = run;
        times = run.map((r) => (meta.steadyState ? 0 : r.t) + meta.offset);
      }
      if (picked.some((r) => r === undefined)) {
        throw new Error("An emitted run has no rows");
      }
      const local = (r: SegmentRow) =>
        meta.kind === "state" ? meta.offset : r.t;
      const part: Record<string, number[]> = { time: times };
      s.varNames.forEach((name, j) => (part[name] = picked.map((r) => r.x[j])));
      const derived = picked.map((r) => s.derived(local(r), r.x, r.p));
      s.derivedNames.forEach(
        (name, j) => (part[name] = derived.map((d) => d[j])),
      );
      if (returnRhs) {
        const rhs = picked.map((r) => s.rhs(local(r), r.x, r.p));
        s.varNames.forEach(
          (name, j) => (part[`ddt.${name}`] = rhs.map((d) => d[j])),
        );
      }
      if (meta.kind === "emit" && !meta.first && parts.length > 0) {
        for (const k of Object.keys(part)) part[k] = part[k].slice(1);
      }
      parts.push(part);
    }
  }
  const columns = new Set(parts.flatMap((p) => Object.keys(p)));
  const frame: Frame = {};
  for (const c of columns) {
    frame[c] = parts.flatMap((p) => p[c] ?? p.time.map(() => NaN));
  }
  return frame;
}
