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
import {
  NODE_OK,
  NODE_SKIPPED,
  applySet,
  type Executor,
  type Segment,
  type SegmentNode,
  type SegmentRow,
  type SolverSettings,
  type State,
} from "./executor.js";
import type { Frame } from "./ops.js";
import {
  lowerPieces,
  makeStructure,
  type Piece,
  stableKey,
  type Structure,
  zip,
} from "./pieces.js";
import type { TreeNode } from "./tree.js";
import type { ModelEdit, Scenario } from "./types.js";

export { DEFAULT_SS_TOL, switchGather } from "./pieces.js";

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
      s = makeStructure(opts.modelFor(edits), byId.length);
      structures.set(key, s);
      byId.push(s);
    }
    return s;
  };
  const { pieces, rootPieces } = lowerPieces(
    roots,
    structureFor,
    opts.solverFor,
  );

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
