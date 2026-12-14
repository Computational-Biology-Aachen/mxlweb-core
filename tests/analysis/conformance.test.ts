/**
 * mxl-solvers' op-tree conformance vectors (tests/vendor/conformance, vendored
 * by its scripts/vendor.sh) through the C executor in radau5.wasm
 * (`wasmExecutor`), at the vector's solver tolerances.
 *
 * radau5.wasm stubs CVODES (no_cvodes.c), so the CVODE runs are skipped; the
 * C and MxlPy runners still cover them. SKIPPED pins the exact list, so a new
 * CVODE vector fails here until it is acknowledged (or the op-tree executor
 * is linked into cvode.wasm).
 *
 * The vectors' test models (models.c) are mirrored in TS from each vector's
 * `definition` (or each of its `models`, for the ones that switch structure;
 * OdeModelBuilder + the model codegen), so the C executor calls the same WAT
 * functions as any analysis. A switch's gather is mapped onto the TS models
 * by name. The executor carries values only: the S / P columns of the
 * sensitivity vectors are not compared, their values are, and failures only
 * sensitivities have (VALUES_ONLY) are pinned. A row passes with
 * |a - b| <= rtol |b| + atol (the vector's); its values are named in the
 * model of the op that recorded it.
 */
import { readdirSync, readFileSync } from "node:fs";
import { beforeAll, describe, expect, it } from "vitest";
import {
  type Executor,
  type Segment,
  type SegmentOp,
  type SwitchOp,
  wasmExecutor,
} from "../../src/analysis/index.js";
import {
  compileModelNode,
  loadRadauNode,
} from "../../src/backends/wasm/nodeLoader.js";
import { runTree } from "../../src/backends/wasm/opTree.js";
import type { EmscriptenModule } from "../../src/backends/wasm/wasmLoader.js";
import {
  type Base,
  nameRenamer,
  parseExpression,
} from "../../src/mathml/index.js";
import { OdeModelBuilder } from "../../src/odeModelBuilder.js";

type Values = Record<string, number>;
type VectorOp = { op: string } & Record<string, unknown>;
interface Definition {
  variables: Record<string, { rhs: string; initial: number }>;
  parameters: Values;
  fns: Record<string, Record<string, string>>;
}
interface Vector {
  name: string;
  model: string;
  definition: Definition;
  /** Every structure of a vector that switches, by name. */
  models?: Record<string, { definition: Definition }>;
  wrt: string[];
  solvers: number[];
  solver_rtol: number;
  solver_atol: number;
  rtol: number;
  atol: number;
  roots: Array<{ x: Values; p: Values; offset: number }>;
  nodes: Array<{
    parent: number;
    checkpoint: boolean;
    model?: string;
    ops: VectorOp[];
  }>;
  expected: {
    /** "bad_tree": ot_run refuses the tree. */
    rc?: string;
    status: string[];
    rows: Array<{ node: number; t: number; x: Values }>;
    checkpoints: Array<{ node: number; x: Values; p: Values; offset: number }>;
  };
}

const DIR = new URL("../vendor/conformance/", import.meta.url);
const vectors = readdirSync(DIR)
  .filter((f) => f.endsWith(".json"))
  .map((f) => JSON.parse(readFileSync(new URL(f, DIR), "utf8")) as Vector);

const METHODS = [
  "radau5",
  "dop853",
  "dopri5",
  "lsoda",
  "cvode_bdf",
  "cvode_adams",
];
/** Why the wasm executor can't run a solver, or undefined. */
const skipReason = (solver: number) =>
  solver >= 4
    ? "CVODES isn't linked into radau5.wasm (no_cvodes.c)"
    : undefined;

/** Every `name/method` run skipped: a new one must be acknowledged here. */
const SKIPPED = [
  "assigned_parameter/cvode_bdf",
  "assigned_parameter/cvode_adams",
  "conserved_steady_state_ift/cvode_bdf",
  "conserved_steady_state_ift/cvode_adams",
  "conserved_steady_state_integrate/cvode_bdf",
  "conserved_steady_state_integrate/cvode_adams",
  "decay_sensitivities/cvode_bdf",
  "decay_sensitivities/cvode_adams",
  "decay_values/cvode_bdf",
  "decay_values/cvode_adams",
  "emit_state_and_shift/cvode_bdf",
  "emit_state_and_shift/cvode_adams",
  "failure_skips_descendants/cvode_bdf",
  "failure_skips_descendants/cvode_adams",
  "from_branch/cvode_bdf",
  "from_branch/cvode_adams",
  "protocol_left_limit/cvode_bdf",
  "protocol_left_limit/cvode_adams",
  "push_pop_pre/cvode_bdf",
  "push_pop_pre/cvode_adams",
  "set_reads_state/cvode_bdf",
  "set_reads_state/cvode_adams",
  "switch_add_drop_direct/cvode_bdf",
  "switch_add_drop_direct/cvode_adams",
  "switch_add_drop_general/cvode_bdf",
  "switch_add_drop_general/cvode_adams",
  "switch_bad_tree_push_open/cvode_bdf",
  "switch_bad_tree_push_open/cvode_adams",
  "switch_bad_tree_rows_pending/cvode_bdf",
  "switch_bad_tree_rows_pending/cvode_adams",
  "switch_default_rows/cvode_bdf",
  "switch_default_rows/cvode_adams",
  "switch_failures/cvode_bdf",
  "switch_failures/cvode_adams",
  "switch_in_branches/cvode_bdf",
  "switch_in_branches/cvode_adams",
  "switch_then_assigned/cvode_bdf",
  "switch_then_assigned/cvode_adams",
  "switch_then_steady/cvode_bdf",
  "switch_then_steady/cvode_adams",
];

/**
 * Runs whose expected failures only sensitivities have: the executor carries
 * values, so those nodes run. Their status and rows are not compared.
 */
const VALUES_ONLY: Record<string, string> = {
  switch_failures: "OT_CHAIN (dp/dθ without a direction) needs sensitivities",
};

function buildModel(def: Definition): OdeModelBuilder {
  const m = new OdeModelBuilder();
  for (const [k, value] of Object.entries(def.parameters)) {
    m.addParameter(k, { value });
  }
  for (const [k, d] of Object.entries(def.variables)) {
    m.addVariable(k, { value: d.initial });
  }
  for (const [k, d] of Object.entries(def.variables)) {
    m.setDifferential(k, parseExpression(d.rhs));
  }
  return m;
}

interface Structure {
  definition: Definition;
  model: OdeModelBuilder;
  varNames: string[];
  parNames: string[];
}

/** The vector's tree as a segment, and every row's output-time offset. */
function toSegment(v: Vector, method: string, rtol: number, atol: number) {
  const definitions = v.models
    ? Object.entries(v.models).map(([k, m]) => [k, m.definition] as const)
    : [[v.model, v.definition] as const];
  const names = definitions.map(([k]) => k);
  const structures: Structure[] = definitions.map(([, definition]) => {
    const model = buildModel(definition);
    return {
      definition,
      model,
      varNames: model.getNames(),
      parNames: model.getParameterNames(),
    };
  });
  const modelIndex = (name: string | undefined) => {
    const i = names.indexOf(name ?? v.model);
    if (i < 0) throw new Error(`unknown model ${name}`);
    return i;
  };
  const fnValue = (s: Structure, fn: unknown, target: string): Base => {
    const vars = new Set(Object.keys(s.definition.variables));
    const scoped = nameRenamer(
      new Map(
        [...vars, ...Object.keys(s.definition.parameters)].map((k) => [
          k,
          vars.has(k) ? `init.${k}` : `param.${k}`,
        ]),
      ),
    );
    return scoped(parseExpression(s.definition.fns[fn as string][target]));
  };
  /** A vector's switch (indices in the definitions' order) on the TS models. */
  const switchOp = (from: Structure, o: VectorOp): SwitchOp => {
    const model = modelIndex(o.model as string);
    const to = structures[model];
    const fromX = Object.keys(from.definition.variables);
    const fromP = Object.keys(from.definition.parameters);
    const toX = Object.keys(to.definition.variables);
    const toP = Object.keys(to.definition.parameters);
    const srcX = o.src_x as number[];
    const srcP = o.src_p as number[];
    const defaults = o.defaults as number[];
    // the vector's added slots in its own order: x slots, then p slots
    const added = [
      ...toX.filter((_, i) => srcX[i] < 0),
      ...toP.filter((_, q) => srcP[q] < 0).map((k) => `p:${k}`),
    ];
    const gather = (
      names: string[],
      own: string[],
      src: number[],
      source: string[],
      tsSource: string[],
    ) =>
      names.map((k) => {
        const j = src[own.indexOf(k)];
        return j < 0 ? -1 : tsSource.indexOf(source[j]);
      });
    const tsX = gather(to.varNames, toX, srcX, fromX, from.varNames);
    const tsP = gather(to.parNames, toP, srcP, fromP, from.parNames);
    return {
      op: "switch",
      model,
      srcX: tsX,
      srcP: tsP,
      defaults: [
        ...to.varNames.filter((_, i) => tsX[i] < 0),
        ...to.parNames.filter((_, q) => tsP[q] < 0).map((k) => `p:${k}`),
      ].map((k) => defaults[added.indexOf(k)]),
    };
  };
  const offsets: number[][] = [];
  const ends: number[] = [];
  /** The structure of each node's ops (of a switch: the one it leaves), and its end. */
  const opStructure: Structure[][] = [];
  const endStructure: Structure[] = [];
  let root = 0;
  const nodes = v.nodes.map((node, k) => {
    let offset = node.parent < 0 ? v.roots[root++].offset : ends[node.parent];
    let clock = 0;
    const model = modelIndex(node.model);
    let current = structures[model];
    const at: number[] = [];
    const opIn: Structure[] = [];
    const ops = node.ops.map((o): SegmentOp => {
      at.push(offset);
      opIn.push(current);
      const s = current;
      switch (o.op) {
        case "set": {
          const pick = (names: unknown) =>
            Object.fromEntries(
              (names as string[]).map(
                (t) => [t, fnValue(s, o.pre, t)] as const,
              ),
            );
          const post = (names: unknown) =>
            Object.fromEntries(
              (names as string[]).map(
                (t) => [t, fnValue(s, o.post, t)] as const,
              ),
            );
          return {
            op: "set",
            parameters: { ...(o.params as Values), ...pick(o.pre_params) },
            variables: { ...(o.variables as Values), ...pick(o.pre_variables) },
            post: {
              parameters: post(o.post_params),
              variables: post(o.post_variables),
            },
          };
        }
        case "restart":
          clock = 0;
          return { op: "restart" };
        case "integrate":
          clock = o.t_end as number;
          return {
            op: "integrate",
            tEnd: clock,
            grid: (o.grid as number[] | undefined) ?? [],
          };
        case "steady":
          return {
            op: "steady",
            tol: o.tol as number,
            criterion: o.criterion as "windows" | "rhs",
            tMax: o.t_max as number,
          };
        case "emit": {
          const shift = (o.shift as number | null) ?? clock;
          offset += shift;
          return { op: "emit", shift };
        }
        case "emit_state":
          return { op: "emitState" };
        case "switch": {
          const sw = switchOp(s, o);
          current = structures[sw.model];
          return sw;
        }
        default:
          return { op: o.op as "push" | "pop" | "discard" };
      }
    });
    offsets[k] = at;
    ends[k] = offset;
    opStructure[k] = opIn;
    endStructure[k] = current;
    return { parent: node.parent, model, ops, checkpoint: node.checkpoint };
  });
  const rootNodes = v.nodes.filter((n) => n.parent < 0);
  const segment: Segment = {
    models: structures.map((s) => s.model),
    nodes,
    roots: v.roots.map((r, i) => {
      const s = structures[modelIndex(rootNodes[i].model)];
      return {
        x: s.varNames.map((k) => r.x[k]),
        p: s.parNames.map((k) => r.p[k]),
        offset: r.offset,
      };
    }),
    solver: { method, rtol, atol },
  };
  return { segment, offsets, ends, opStructure, endStructure };
}

const close = (a: number, b: number, v: Vector) =>
  Math.abs(a - b) <= v.rtol * Math.abs(b) + v.atol;

async function check(v: Vector, executor: Executor, method: string) {
  const { segment, offsets, ends, opStructure, endStructure } = toSegment(
    v,
    method,
    v.solver_rtol,
    v.solver_atol,
  );
  if (v.expected.rc === "bad_tree") {
    await expect(executor.run(segment)).rejects.toThrow(/a bad op tree/);
    return;
  }
  const res = await executor.run(segment);
  const status = res.status.map((s) =>
    s === 0 ? "ok" : s === 1 ? "skipped" : "failed",
  );
  // values only: the nodes a sensitivity-only failure fails or skips run
  const compared = new Set(
    v.expected.status.flatMap((s, k) =>
      !VALUES_ONLY[v.name] || s === "ok" ? [k] : [],
    ),
  );
  if (VALUES_ONLY[v.name]) expect(status.every((s) => s === "ok")).toBe(true);
  else expect(status).toEqual(v.expected.status);
  const rows = res.rows.filter((r) => compared.has(r.node));
  expect(rows).toHaveLength(v.expected.rows.length);
  const bad: string[] = [];
  v.expected.rows.forEach((want, r) => {
    const got = rows[r];
    const t = offsets[got.node][got.op] + got.t;
    if (got.node !== want.node || !close(t, want.t, v)) {
      bad.push(
        `row ${r}: node ${got.node} t ${t}, want node ${want.node} t ${want.t}`,
      );
    }
    const { varNames } = opStructure[got.node][got.op];
    expect(varNames.slice().sort()).toEqual(Object.keys(want.x).sort());
    varNames.forEach((k, i) => {
      if (!close(got.x[i], want.x[k], v))
        bad.push(`row ${r} ${k}: ${got.x[i]} vs ${want.x[k]}`);
    });
  });
  for (const want of v.expected.checkpoints) {
    const got = res.checkpoints.get(want.node);
    if (!got) {
      bad.push(`no checkpoint of node ${want.node}`);
      continue;
    }
    const { varNames, parNames } = endStructure[want.node];
    varNames.forEach((k, i) => {
      if (!close(got.x[i], want.x[k], v))
        bad.push(`checkpoint x ${k}: ${got.x[i]} vs ${want.x[k]}`);
    });
    parNames.forEach((k, i) => {
      if (!close(got.p[i], want.p[k], v))
        bad.push(`checkpoint p ${k}: ${got.p[i]} vs ${want.p[k]}`);
    });
    if (!close(ends[want.node], want.offset, v))
      bad.push(`checkpoint offset ${ends[want.node]}`);
  }
  expect(bad).toEqual([]);
}

let radau: EmscriptenModule;
const executor = (): Executor =>
  wasmExecutor((req) =>
    runTree(radau, req, (wat) => compileModelNode(wat, radau)),
  );

beforeAll(async () => {
  radau = await loadRadauNode();
});

const cases = vectors.flatMap((v) =>
  v.solvers.map((solver) => ({
    v,
    solver,
    id: `${v.name}/${METHODS[solver]}`,
    skip: skipReason(solver),
  })),
);

const skipped = cases.filter((c) => c.skip);
console.log(
  `op-tree conformance: ${cases.length - skipped.length} of ${cases.length} runs; S / P columns not compared (values only)\n` +
    skipped.map((c) => `  skip ${c.id}: ${c.skip}`).join("\n"),
);

describe("op-tree conformance vectors", () => {
  it("are all vendored", () => {
    expect(vectors.length).toBeGreaterThan(0);
  });

  it("skip exactly the acknowledged CVODE runs", () => {
    expect(skipped.map((c) => c.id).sort()).toEqual([...SKIPPED].sort());
  });

  it.each(cases.filter((c) => !c.skip))("$id", async ({ v, solver }) => {
    await check(v, executor(), METHODS[solver]);
  });
});
