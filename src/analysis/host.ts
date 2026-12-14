/**
 * Runs op trees (tree.ts) on an {@link Executor}: the host side of MxlPy's
 * `_native_tree` (MxlPy #296).
 *
 * An `Edit` that changes the model structure (also below roots, e.g. a stage
 * chain with edits) lowers to a `switch` op inside its node: a gather by name
 * with MxlPy `_edit` semantics (variables and parameters kept by name, new
 * ones from the edited model's defaults). A connected run of nodes with one
 * solver setting is one segment, executed by one `Executor.run` call over
 * every structure it uses. A root scenario's leading `Edit` + `initialise`
 * run here. All times are known up front: grids (`integrateGrid`), emit
 * shifts and output offsets are computed while lowering, so the executors
 * only integrate.
 */
import type { ModelBuilderBase } from "../modelBuilderBase.js";
import { Base } from "../mathml/index.js";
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
  type SwitchOp,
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

type EmitMeta = { structure: Structure; op: number; offset: number } & (
  | { kind: "emit"; keep?: number[]; first: boolean; steadyState: boolean }
  | { kind: "state" }
);

/** One tree node as the host runs it. */
interface Piece {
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

/** The names sensitivities are taken with respect to. */
export interface SensitivityNames {
  wrt: string[];
  /** The `wrt` names that are fitted initial values of variables (the rest are parameters). */
  initialValues: ReadonlySet<string>;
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

/**
 * The `switch` from structure `from` to `to` (an `Edit`, MxlPy
 * `Executor._edit`): each of `to`'s variables / parameters comes from the
 * one of the same name in `from` (a parameter only ever from a parameter),
 * or is added at `to`'s default. With `sens`, each added name's row
 * d default / dθ: a unit row for a fitted name back at its fitted default
 * (a fitted parameter, or a fitted initial value of a variable; a clamp's
 * parameter is never one), 0 for a constant. An initial value computed from
 * other names while there are sensitivities is refused (no gradient here).
 */
export function switchGather(
  from: ModelBuilderBase,
  to: ModelBuilderBase,
  sens?: SensitivityNames,
): Omit<SwitchOp, "op" | "model"> {
  const fromX = new Map(from.getNames().map((k, i) => [k, i]));
  const fromP = new Map(from.getParameterNames().map((k, i) => [k, i]));
  const varNames = to.getNames();
  const parNames = to.getParameterNames();
  const srcX = varNames.map((k) => fromX.get(k) ?? -1);
  const srcP = parNames.map((k) => fromP.get(k) ?? -1);
  const addedX = varNames.filter((_, i) => srcX[i] < 0);
  const addedP = parNames.filter((_, q) => srcP[q] < 0);
  let initial: number[] = [];
  if (addedX.length > 0) initial = to.resolveInitialValues();
  const parameters = to.resolveParameters();
  const defaults = [
    ...varNames.flatMap((_, i) => (srcX[i] < 0 ? [initial[i]] : [])),
    ...parNames.flatMap((_, q) => (srcP[q] < 0 ? [parameters[q]] : [])),
  ];
  if (!sens || sens.wrt.length === 0) return { srcX, srcP, defaults };
  const { wrt, initialValues } = sens;
  const unit = (name: string) => {
    const row = wrt.map(() => 0);
    row[wrt.indexOf(name)] = 1;
    return row;
  };
  const fittedParameters = new Set(wrt.filter((k) => !initialValues.has(k)));
  const xRow = (name: string) => {
    if (initialValues.has(name)) return unit(name);
    const value = to.variables.get(name)?.value;
    if (value instanceof Base) {
      const reads = [...value.getSymbols(new Set())].filter(
        (s) => !to.parameters.has(s) || fittedParameters.has(s),
      );
      if (reads.length > 0) {
        throw new Error(
          `An edit adds "${name}" back with an initial value computed from ${reads.map((s) => `"${s}"`).join(", ")}: its sensitivity with respect to the fitted names needs MxlPy`,
        );
      }
    }
    return wrt.map(() => 0);
  };
  const pRow = (name: string) =>
    fittedParameters.has(name) ? unit(name) : wrt.map(() => 0);
  return {
    srcX,
    srcP,
    defaults,
    defaultRows: [...addedX.map(xRow), ...addedP.map(pRow)],
  };
}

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
  const byId: Structure[] = [];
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
        id: byId.length,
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
      byId.push(s);
    }
    return s;
  };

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
    const solver = opts.solverFor(node.scenario);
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
            ...switchGather(w.structure.model, next.model),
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

  const isSegmentRoot = (p: Piece) =>
    !p.parent || p.parent.solverKey !== p.solverKey;
  for (const p of pieces.values()) {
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

  let reported = 0;
  const progress = () => {
    if (!opts.onProgress) return;
    let done = 0;
    for (const p of pieces.values()) if (p.status !== undefined) done++;
    if (done > reported) opts.onProgress((reported = done), pieces.size);
  };

  const runSegment = async (segRoots: Piece[]) => {
    const order: Piece[] = [];
    const segNodes: SegmentNode[] = [];
    // host structure id -> index into the segment's models
    const local = new Map<number, number>();
    const models: ModelBuilderBase[] = [];
    const modelOf = (id: number) => {
      let m = local.get(id);
      if (m === undefined) {
        local.set(id, (m = models.length));
        models.push(byId[id].model);
      }
      return m;
    };
    const visit = (p: Piece, parent: number) => {
      const k = order.length;
      order.push(p);
      segNodes.push({
        parent,
        model: modelOf(p.structure.id),
        ops: p.ops.map((o) =>
          o.op === "switch" ? { ...o, model: modelOf(o.model) } : o,
        ),
        checkpoint: p.checkpoint,
      });
      for (const c of p.children) if (!isSegmentRoot(c)) visit(c, k);
    };
    segRoots.forEach((r) => visit(r, -1));
    const segment: Segment = {
      models,
      nodes: segNodes,
      roots: segRoots.map((r) => r.start!),
      solver: segRoots[0].solver,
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
        c.start = { x: cp.x, p: cp.p, offset: c.startOffset };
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
      (
        groups.get(p.solverKey) ?? groups.set(p.solverKey, []).get(p.solverKey)!
      ).push(p);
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
  for (const [node, piece] of pieces) {
    if (piece.status !== undefined && piece.status < 0) {
      out.set(node.id, { ok: false, message: piece.message ?? "failed" });
      continue;
    }
    if (piece.status !== NODE_OK) {
      out.set(node.id, {
        ok: false,
        message: `it continues from "${node.scenario.from}", which failed`,
      });
      continue;
    }
    out.set(node.id, {
      ok: true,
      frame: assemble(piece, opts.returnRhs ?? false),
    });
  }
  return out;
}

/** A scenario's emitted rows as one frame, as MxlPy's `Executor._output`. */
function assemble(piece: Piece, returnRhs: boolean): Frame {
  const parts: Array<Record<string, number[]>> = [];
  const rows = piece.rows;
  let at = 0;
  for (const meta of piece.emits) {
    const s = meta.structure;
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
  const columns = new Set(parts.flatMap((p) => Object.keys(p)));
  const frame: Frame = {};
  for (const c of columns) {
    frame[c] = parts.flatMap((p) => p[c] ?? p.time.map(() => NaN));
  }
  return frame;
}
