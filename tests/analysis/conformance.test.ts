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
 * `definition` (OdeModelBuilder + the model codegen), so the C executor calls
 * the same WAT functions as any analysis. The executor carries values only:
 * the S / P columns of the sensitivity vectors are not compared, their values
 * are. A row passes with |a - b| <= rtol |b| + atol (the vector's).
 */
import { readdirSync, readFileSync } from "node:fs";
import { beforeAll, describe, expect, it } from "vitest";
import {
  type Executor,
  type Segment,
  type SegmentOp,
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
interface Vector {
  name: string;
  model: string;
  definition: {
    variables: Record<string, { rhs: string; initial: number }>;
    parameters: Values;
    fns: Record<string, Record<string, string>>;
  };
  wrt: string[];
  solvers: number[];
  solver_rtol: number;
  solver_atol: number;
  rtol: number;
  atol: number;
  roots: Array<{ x: Values; p: Values; offset: number }>;
  nodes: Array<{ parent: number; checkpoint: boolean; ops: VectorOp[] }>;
  expected: {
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
];

function buildModel(v: Vector): OdeModelBuilder {
  const m = new OdeModelBuilder();
  for (const [k, value] of Object.entries(v.definition.parameters)) {
    m.addParameter(k, { value });
  }
  for (const [k, def] of Object.entries(v.definition.variables)) {
    m.addVariable(k, { value: def.initial });
  }
  for (const [k, def] of Object.entries(v.definition.variables)) {
    m.setDifferential(k, parseExpression(def.rhs));
  }
  return m;
}

/** The vector's tree as a segment, and every row's output-time offset. */
function toSegment(v: Vector, method: string, rtol: number, atol: number) {
  const model = buildModel(v);
  const vars = new Set(Object.keys(v.definition.variables));
  const scoped = nameRenamer(
    new Map(
      [...vars, ...Object.keys(v.definition.parameters)].map((k) => [
        k,
        vars.has(k) ? `init.${k}` : `param.${k}`,
      ]),
    ),
  );
  const fnValue = (fn: unknown, target: string): Base =>
    scoped(parseExpression(v.definition.fns[fn as string][target]));
  const offsets: number[][] = [];
  const ends: number[] = [];
  let root = 0;
  const nodes = v.nodes.map((node, k) => {
    let offset = node.parent < 0 ? v.roots[root++].offset : ends[node.parent];
    let clock = 0;
    const at: number[] = [];
    const ops = node.ops.map((o): SegmentOp => {
      at.push(offset);
      switch (o.op) {
        case "set": {
          const pick = (names: unknown) =>
            Object.fromEntries(
              (names as string[]).map((t) => [t, fnValue(o.pre, t)] as const),
            );
          const post = (names: unknown) =>
            Object.fromEntries(
              (names as string[]).map((t) => [t, fnValue(o.post, t)] as const),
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
        default:
          return { op: o.op as "push" | "pop" | "discard" };
      }
    });
    offsets[k] = at;
    ends[k] = offset;
    return { parent: node.parent, ops, checkpoint: node.checkpoint };
  });
  const varNames = model.getNames();
  const parNames = model.getParameterNames();
  const segment: Segment = {
    model,
    nodes,
    roots: v.roots.map((r) => ({
      x: varNames.map((k) => r.x[k]),
      p: parNames.map((k) => r.p[k]),
      offset: r.offset,
    })),
    solver: { method, rtol, atol },
  };
  return { segment, offsets, ends, varNames, parNames };
}

const close = (a: number, b: number, v: Vector) =>
  Math.abs(a - b) <= v.rtol * Math.abs(b) + v.atol;

async function check(v: Vector, executor: Executor, method: string) {
  const { segment, offsets, ends, varNames, parNames } = toSegment(
    v,
    method,
    v.solver_rtol,
    v.solver_atol,
  );
  const res = await executor.run(segment);
  const status = res.status.map((s) =>
    s === 0 ? "ok" : s === 1 ? "skipped" : "failed",
  );
  expect(status).toEqual(v.expected.status);
  expect(res.rows).toHaveLength(v.expected.rows.length);
  const bad: string[] = [];
  v.expected.rows.forEach((want, r) => {
    const got = res.rows[r];
    const t = offsets[got.node][got.op] + got.t;
    if (got.node !== want.node || !close(t, want.t, v)) {
      bad.push(
        `row ${r}: node ${got.node} t ${t}, want node ${want.node} t ${want.t}`,
      );
    }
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
