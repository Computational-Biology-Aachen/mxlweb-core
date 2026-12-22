/**
 * mxl-solvers' event vectors (tests/vendor/conformance/events) through the C
 * executor, their models built with `addEvent`: the triggers are split into
 * roots here (the vectors' own `roots` check that), values and, with `wrt`,
 * S and P are compared: |a - b| <= rtol |b| + atol (the vector's).
 */
import { readdirSync, readFileSync } from "node:fs";
import { beforeAll, describe, expect, it } from "vitest";
import { lowerSegment } from "../../src/analysis/wasmExecutor.js";
import {
  compileModelNode,
  loadCvodeNode,
  loadRadauNode,
} from "../../src/backends/wasm/nodeLoader.js";
import {
  OT,
  OT_SOLVERS,
  OT_SS_SENS_INTEGRATE,
  runTree,
  runtimeForSolver,
} from "../../src/backends/wasm/opTree.js";
import {
  runTreeAdjoint,
  TapeTooLargeError,
} from "../../src/backends/wasm/treeAdjoint.js";
import { Name } from "../../src/mathml/index.js";
import type { EmscriptenModule } from "../../src/backends/wasm/wasmLoader.js";
import {
  buildModel,
  toSegment,
  type Values,
  type Vector,
} from "./vectorSegment.js";

type Row = {
  node: number;
  t: number;
  x: Values;
  p?: Values;
  S?: Record<string, Values>;
  P?: Record<string, Values>;
};
type EventVector = Omit<Vector, "expected" | "roots" | "wrt"> & {
  wrt?: string[];
  expected: {
    status: string[];
    codes: Record<string, string>;
    rows: Row[];
    checkpoints: Array<{ node: number; x: Values; p: Values }>;
  };
};

const DIR = new URL("../vendor/conformance/events/", import.meta.url);
const vectors = readdirSync(DIR).map(
  (f) => JSON.parse(readFileSync(new URL(f, DIR), "utf8")) as EventVector,
);
const METHODS = Object.keys(OT_SOLVERS);
const CODES: Record<string, number> = {
  not_converged: -100,
  unsupported: -103,
  cascade: -110,
  limit: -111,
  value: -112,
  grazing: -113,
  tied: -114,
};

let mods: Record<"radau5" | "cvode", EmscriptenModule>;
beforeAll(async () => {
  mods = { radau5: await loadRadauNode(), cvode: await loadCvodeNode() };
});

/** The vector's tree on models built with `addEvent`. */
function eventSegment(v: EventVector, method: string) {
  const { variables, parameters } = v.definition;
  const start = {
    x: Object.fromEntries(
      Object.entries(variables).map(([k, d]) => [k, d.initial]),
    ),
    p: parameters,
  };
  return toSegment(
    {
      ...v,
      wrt: v.wrt ?? [],
      roots: v.nodes.filter((n) => n.parent < 0).map(() => start),
    } as unknown as Vector,
    method,
    v.solver_rtol,
    v.solver_atol,
  );
}

async function check(v: EventVector, method: string) {
  const wrt = v.wrt ?? [];
  const { segment, structures, offsets } = eventSegment(v, method);
  const [{ varNames, parNames }] = structures;
  if (wrt.length > 0) {
    // rows only carry P for a model with derived values
    structures[0].model.addAssignment("probe", { fn: new Name(varNames[0]) });
    segment.wrt = wrt;
    for (const root of segment.roots) {
      root.xSens = wrt.map((w) => varNames.map((k) => (k === w ? 1 : 0)));
    }
  }
  const req = lowerSegment(segment, v.name, {
    mode: wrt.length > 0 ? "forward" : "values",
    derived: wrt.length > 0 ? [["probe"]] : [],
  });
  // lowerSegment always differentiates steady states implicitly
  const steady = v.nodes.flatMap((n) => n.ops).filter((o) => o.op === "steady");
  if (steady.some((o) => o.sens === "integrate")) {
    req.opCode.forEach((c, o) => {
      if (c === OT.STEADY) req.iargs[req.opIarg[o] + 2] = OT_SS_SENS_INTEGRATE;
    });
  }
  const mod = mods[runtimeForSolver(req.solverId)];
  const res = await runTree(mod, req, (wat) => compileModelNode(wat, mod));
  expect(res.err).toBeUndefined();
  expect(
    res.status.map((s) => (s === 0 ? "ok" : s === 1 ? "skipped" : "failed")),
  ).toEqual(v.expected.status);
  for (const [k, code] of Object.entries(v.expected.codes)) {
    expect(res.status[Number(k)]).toBe(CODES[code]);
  }
  expect(res.node).toHaveLength(v.expected.rows.length);

  const bad: string[] = [];
  const compare = (what: string, got: number, want: number) => {
    if (!(Math.abs(got - want) <= v.rtol * Math.abs(want) + v.atol)) {
      bad.push(`${what}: ${got} vs ${want}`);
    }
  };
  const nY = varNames.length;
  const nP = parNames.length;
  v.expected.rows.forEach((want, r) => {
    const node = res.node[r];
    expect(node).toBe(want.node);
    const op = res.op[r] - req.opStart[node];
    compare(`row ${r} t`, offsets[node][op] + res.tLocal[r], want.t);
    for (const [k, x] of Object.entries(want.x)) {
      compare(`row ${r} ${k}`, res.x[r * nY + varNames.indexOf(k)], x);
    }
    for (const [k, p] of Object.entries(want.p ?? {})) {
      compare(`row ${r} ${k}`, res.p[r * nP + parNames.indexOf(k)], p);
    }
    wrt.forEach((w, j) => {
      for (const [k, s] of Object.entries(want.S?.[w] ?? {})) {
        const i = (r * wrt.length + j) * nY + varNames.indexOf(k);
        compare(`row ${r} d${k}/d${w}`, res.rowS![i], s);
      }
      for (const [k, s] of Object.entries(want.P?.[w] ?? {})) {
        const i = (r * wrt.length + j) * nP + parNames.indexOf(k);
        compare(`row ${r} d${k}/d${w}`, res.rowP![i], s);
      }
    });
  });
  for (const want of v.expected.checkpoints) {
    const got = res.checkpoints[want.node];
    for (const [k, x] of Object.entries(want.x)) {
      compare(`end ${k}`, got.x[varNames.indexOf(k)], x);
    }
    for (const [k, p] of Object.entries(want.p)) {
      compare(`end ${k}`, got.p[parNames.indexOf(k)], p);
    }
  }
  expect(bad).toEqual([]);
}

/**
 * dL/dθ of L = Σ_r Σ_i w_ri x_i(row r) by the taped backward, against the same
 * sum over the vector's S: max_i |a - b| / max_i |b|. A tape just over the
 * budget is recorded again by the backward.
 */
async function checkAdjoint(v: EventVector, method: string) {
  const wrt = v.wrt!;
  const { segment, structures } = eventSegment(v, method);
  const [{ varNames }] = structures;
  const wire = lowerSegment(segment, v.name, { mode: "adjoint" });
  const mod = mods[runtimeForSolver(wire.solverId)];
  const weight = (r: number, i: number) => Math.cos(1 + 3 * r + 7 * i);
  const cotangents = v.expected.rows.map((_, r) =>
    varNames.map((_, i) => weight(r, i)),
  );
  const want = wrt.map((w) =>
    v.expected.rows.reduce(
      (sum, row, r) =>
        sum + varNames.reduce((s, k, i) => s + weight(r, i) * row.S![w][k], 0),
      0,
    ),
  );
  let limit: number | undefined;
  for (const pass of ["held", "recorded again"]) {
    const adjoint = await runTreeAdjoint(
      mod,
      { ...wire, ...(limit ? { maxTapeBytes: limit } : {}) },
      (wat) => compileModelNode(wat, mod),
    );
    try {
      if (pass === "held") limit = adjoint.tapeBytes * 0.999;
      const { grad, rootLambda } = adjoint.backward(cotangents);
      const got = wrt.map((w) => {
        const i = varNames.indexOf(w);
        return i >= 0
          ? rootLambda.reduce((s, lam) => s + lam[i], 0)
          : wire.theta!.reduce(
              (s, k, j) => (k.endsWith(`:${w}`) ? s + grad[j] : s),
              0,
            );
      });
      const error =
        Math.max(...got.map((g, j) => Math.abs(g - want[j]))) /
        Math.max(...want.map(Math.abs));
      expect(error, `${pass}: ${got} vs ${want}`).toBeLessThan(1e-5);
    } catch (e) {
      // one integration alone may not fit the smaller budget
      if (pass === "held" || !(e instanceof TapeTooLargeError)) throw e;
    } finally {
      adjoint.free();
    }
  }
}

describe("event adjoints against the vectors' forward sensitivities", () => {
  it.each(
    vectors
      .filter((v) => v.wrt && v.expected.status.every((s) => s === "ok"))
      .flatMap((v) =>
        ["radau5", "lsoda", "cvode_bdf"].map((method) => ({
          v,
          method,
          id: `${v.name}/${method}`,
        })),
      ),
  )("$id", async ({ v, method }) => {
    // C's limit: the events of these runs fire on the way to the steady state
    if (/_steady_(continuum|ift|integrate)/.test(v.name)) {
      await expect(checkAdjoint(v, method)).rejects.toThrow(
        /an event on the way to the steady state, which has no adjoint/,
      );
    } else await checkAdjoint(v, method);
  });
});

describe("event conformance vectors", () => {
  it("are all vendored", () => {
    expect(vectors.length).toBeGreaterThan(50);
  });

  // a step (bisected in the vectors) has its relations as roots here
  it.each(vectors)("$name: the roots of its triggers", (v) => {
    const { rootEvent, rootFlags } = buildModel(v.definition).buildWatEvents()!;
    v.definition.events!.forEach((e, i) => {
      const own = rootFlags.filter((_, r) => rootEvent[r] === i);
      if (e.roots.some((r) => r.kind === "step")) return;
      expect(own.map((f) => (f & 1 ? "time" : "state"))).toEqual(
        e.roots.map((r) => r.kind),
      );
    });
  });

  it.each(
    vectors.flatMap((v) =>
      v.solvers.map((s) => ({ v, id: `${v.name}/${METHODS[s]}`, s })),
    ),
  )("$id", async ({ v, s }) => {
    await check(v, METHODS[s]);
  });
});
