/**
 * mxl-solvers' op-tree conformance vectors (tests/vendor/conformance, vendored
 * by its scripts/vendor.sh) through both executors of ./analysis:
 *
 * - the C executor in radau5.wasm (`wasmExecutor`), at the vector's solver
 *   tolerances;
 * - the per-op executor over the WASM `simulate` (`simulateExecutor`), at
 *   solver tolerances a factor PER_OP_FACTOR tighter (floored at 1e-12).
 *
 * The vectors' test models (models.c) are mirrored in TS from each vector's
 * `definition` (OdeModelBuilder + the model codegen), so the C executor calls
 * the same WAT functions as any analysis. Both executors carry values only:
 * the S / P columns of the sensitivity vectors are not compared, their values
 * are. A row passes with |a - b| <= rtol |b| + atol (the vector's).
 */
import { readdirSync, readFileSync } from "node:fs";
import { beforeAll, describe, expect, it } from "vitest";
import {
  type Executor,
  type Segment,
  type SegmentOp,
  simulateExecutor,
  wasmExecutor,
} from "../../src/analysis/index.js";
import {
  compileModelNode,
  loadCvodeNode,
  loadRadauNode,
} from "../../src/backends/wasm/nodeLoader.js";
import { runTree } from "../../src/backends/wasm/opTree.js";
import { runtimeFor, simulate } from "../../src/backends/wasm/simulate.js";
import type {
  CvodeModule,
  EmscriptenModule,
} from "../../src/backends/wasm/wasmLoader.js";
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
/** How much tighter the per-op executor integrates than the vector asks. */
const PER_OP_FACTOR = 1e4;

/** Why a backend can't run a vector with a solver, or undefined. */
const SKIP: Record<string, (v: Vector, solver: number) => string | undefined> =
  {
    wasm: (_, solver) =>
      solver >= 4
        ? "CVODES isn't linked into radau5.wasm (no_cvodes.c)"
        : undefined,
    "per-op": (v) =>
      v.nodes.some((n) =>
        n.ops.some((o) => o.op === "steady" && o.criterion === "rhs"),
      )
        ? "the per-op executor's steady state has the windows criterion only"
        : undefined,
  };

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

async function check(
  v: Vector,
  executor: Executor,
  method: string,
  factor: number,
) {
  const rtol = Math.max(v.solver_rtol / factor, 1e-12);
  const atol = Math.max(v.solver_atol / factor, 1e-12);
  const { segment, offsets, ends, varNames, parNames } = toSegment(
    v,
    method,
    rtol,
    atol,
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
let cvode: CvodeModule;
const executors: Record<string, () => Executor> = {
  wasm: () =>
    wasmExecutor((req) =>
      runTree(radau, req, (wat) => compileModelNode(wat, radau)),
    ),
  "per-op": () =>
    simulateExecutor(async (req) => {
      const mod = runtimeFor(req.method) === "cvode" ? cvode : radau;
      return simulate(mod, req, (wat) => compileModelNode(wat, mod));
    }),
};

beforeAll(async () => {
  radau = await loadRadauNode();
  cvode = await loadCvodeNode();
});

const cases = Object.keys(executors).flatMap((backend) =>
  vectors.flatMap((v) =>
    v.solvers.map((solver) => ({
      backend,
      v,
      solver,
      name: `${backend} ${v.name} ${METHODS[solver]}`,
      skip: SKIP[backend](v, solver),
    })),
  ),
);

const skipped = cases.filter((c) => c.skip);
console.log(
  `op-tree conformance: ${cases.length - skipped.length} of ${cases.length} runs; S / P columns not compared (values only)\n` +
    skipped.map((c) => `  skip ${c.name}: ${c.skip}`).join("\n"),
);

describe("op-tree conformance vectors", () => {
  it("are all vendored", () => {
    expect(vectors.length).toBeGreaterThan(0);
  });

  it.each(cases.filter((c) => !c.skip))(
    "$name",
    async ({ backend, v, solver }) => {
      await check(
        v,
        executors[backend](),
        METHODS[solver],
        backend === "wasm" ? 1 : PER_OP_FACTOR,
      );
    },
  );
});
