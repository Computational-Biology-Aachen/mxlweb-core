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
import { type Executor, wasmExecutor } from "../../src/analysis/index.js";
import {
  compileModelNode,
  loadRadauNode,
} from "../../src/backends/wasm/nodeLoader.js";
import { runTree } from "../../src/backends/wasm/opTree.js";
import type { EmscriptenModule } from "../../src/backends/wasm/wasmLoader.js";
import { type Vector, toSegment } from "./vectorSegment.js";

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
