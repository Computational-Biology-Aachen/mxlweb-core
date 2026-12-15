/**
 * Moving conditions (step durations reading a fitted parameter) as host
 * experiments of the tree fit (analysis/fitHost.ts, `jacobian_tree_host`):
 * a pulse x' = u - k x whose switch time τ moves during the fit, so that
 * observations cross the boundary.
 *
 * - the host rows' Jacobian against central differences near a crossing;
 * - fits of (k, τ) and of τ = 2 k back to data made by a fixed protocol at
 *   the true values (a plain tree condition, no host), from θ0 with the
 *   boundary on either side of observations and exactly on one;
 * - a duration invalid at the start: rejected by `buildTreeFit`, and -9
 *   naming the condition from `jacobian_init_tree`.
 */
import { beforeAll, describe, expect, it } from "vitest";
import {
  buildTreeFit,
  type FitCondition,
  type Scenario,
  type TreeFitOptions,
} from "../../src/analysis/index.js";
import { HostCondition } from "../../src/analysis/fitHost.js";
import {
  compileModelNode,
  loadRadauNode,
} from "../../src/backends/wasm/nodeLoader.js";
import { runTree } from "../../src/backends/wasm/opTree.js";
import {
  freeTreeFit,
  initTreeFit,
  treeFitRows,
  type TreeFitWire,
} from "../../src/backends/wasm/treeFit.js";
import type { EmscriptenModule } from "../../src/backends/wasm/wasmLoader.js";
import { KineticModelBuilder } from "../../src/kineticModelBuilder.js";
import { Mul, Name, Num } from "../../src/mathml/index.js";

const TRUTH = { k: 0.8, tau: 1.6 };
/** Observations: 1.4 and 1.5 lie in the second step at τ0 = 1.2, in the first at τ = 1.6. */
const TIMES = [0.5, 1, 1.4, 1.5, 1.75, 2, 2.5];
const SOLVER: TreeFitOptions["solver"] = {
  method: "radau5",
  rtol: 1e-10,
  atol: 1e-12,
};

function pulse(): KineticModelBuilder {
  return new KineticModelBuilder()
    .addParameter("k", { value: TRUTH.k })
    .addParameter("u", { value: 0 })
    .addParameter("tau", { value: TRUTH.tau })
    .addVariable("x", { value: 4 })
    .addReaction("inflow", {
      fn: new Name("u"),
      stoichiometry: [{ name: "x", value: new Num(1) }],
    })
    .addReaction("outflow", {
      fn: new Mul([new Name("k"), new Name("x")]),
      stoichiometry: [{ name: "x", value: new Num(-1) }],
    });
}

const protocol = (first: number | string): Scenario => ({
  simulate: {
    kind: "protocol",
    steps: [
      { duration: first, set: { u: 1 } },
      { duration: 1.5, set: { u: 0 } },
    ],
  },
});

let radau: EmscriptenModule;
beforeAll(async () => {
  radau = await loadRadauNode();
});
const compile = (wat: string) => compileModelNode(wat, radau);
const read = (ptr: number, n: number) =>
  Array.from(radau.HEAPF64.subarray(ptr / 8, ptr / 8 + n));

/** x at TIMES under the fixed protocol at the true values, through a plain tree fit. */
async function truthData(): Promise<number[]> {
  const b = buildTreeFit(
    [
      {
        name: "fixed",
        model: pulse(),
        scenario: "fixed",
        scenarios: { fixed: protocol(TRUTH.tau) },
        data: { time: TIMES, values: { x: TIMES.map(() => 0) } },
      },
    ],
    { theta: ["k"], theta0: [TRUTH.k], solver: SOLVER },
  );
  if (!b.ok) throw new Error(JSON.stringify(b.rejected));
  expect(b.wire.hosts).toEqual([]);
  const started = await initTreeFit(radau, b.wire, compile);
  if (!started.ok) throw new Error(started.message);
  const out = radau._malloc(TIMES.length * 8);
  try {
    radau._jacobian_get_predictions(out);
    return read(out, TIMES.length);
  } finally {
    radau._free(out);
    freeTreeFit(radau, started.session);
  }
}

function moving(first: string, x: number[]): FitCondition {
  return {
    name: "moving",
    model: pulse(),
    scenario: "pulse",
    scenarios: { pulse: protocol(first) },
    data: { time: TIMES, values: { x } },
  };
}

function build(c: FitCondition[], options: TreeFitOptions): TreeFitWire {
  const b = buildTreeFit(c, { solver: SOLVER, ...options });
  if (!b.ok) throw new Error(JSON.stringify(b.rejected));
  return b.wire;
}

/** Fits `wire` from its θ0; θ̂ and the stop code. */
async function fit(wire: TreeFitWire) {
  const started = await initTreeFit(radau, wire, compile);
  if (!started.ok) throw new Error(started.message);
  const n = wire.thetaNames.length;
  const out = radau._malloc(n * 8);
  let info = 5;
  try {
    for (let c = 0; c < 100 && info === 5; c++)
      info = radau._jacobian_chunk(20);
    radau._jacobian_get_params(out);
    return { info, theta: read(out, n) };
  } finally {
    radau._free(out);
    freeTreeFit(radau, started.session);
  }
}

const maxRelative = (got: number[], want: number[]) =>
  Math.max(...got.map((g, r) => Math.abs(g - want[r]) / Math.abs(want[r])));

/** A host condition's residual rows and Jacobian at θ, its calls run headless. */
async function hostRowsAt(c: HostCondition, theta: number[]) {
  const calls = c.evaluate(theta);
  let step = calls.next();
  while (!step.done)
    step = calls.next(await runTree(radau, step.value, compile));
  return step.value;
}

describe("moving conditions as host experiments", () => {
  it("buildTreeFit makes a moving condition a host experiment", () => {
    const wire = build(
      [
        moving(
          "param.tau",
          TIMES.map(() => 1),
        ),
      ],
      {
        theta: ["k", "tau"],
      },
    );
    expect(wire.obsN).toEqual([]);
    expect(wire.hosts!.map((h) => [h.name, h.rows])).toEqual([
      ["moving", TIMES.length],
    ]);
    // the host's structure gives the session its one model handle
    expect(wire.models.length).toBe(1);
    expect(treeFitRows(wire)).toBe(TIMES.length);
  });

  it("gives the Jacobian of central differences near a crossing", async () => {
    const wire = build(
      [
        moving(
          "param.tau",
          TIMES.map(() => 0),
        ),
      ],
      {
        theta: ["k", "tau"],
      },
    );
    const host = new HostCondition(wire.hosts![0], wire.thetaNames);
    // τ = 1.45: between the observations at 1.4 and 1.5
    const theta = [0.7, 1.45];
    const { jac } = await hostRowsAt(host, theta);
    const m = TIMES.length;
    const h = 1e-4;
    const fd: number[] = [];
    for (let r = 0; r < theta.length; r++) {
      const at = (d: number) => theta.map((t, q) => (q === r ? t + d : t));
      const hi = (await hostRowsAt(host, at(h))).res;
      const lo = (await hostRowsAt(host, at(-h))).res;
      for (let i = 0; i < m; i++) fd.push((hi[i] - lo[i]) / (2 * h));
    }
    // max-abs relative: the largest deviation over the largest entry
    const worst =
      Math.max(...fd.map((d, i) => Math.abs(jac[i] - d))) /
      Math.max(...fd.map(Math.abs));
    console.log(
      `host rows' Jacobian vs central differences: max-abs relative error ${worst.toExponential(2)}`,
    );
    expect(worst).toBeLessThan(1e-4);
  });

  it.each([
    ["(k, τ), observations crossed", "param.tau", ["k", "tau"], [0.6, 1.2]],
    ["(k, τ), τ0 on an observation", "param.tau", ["k", "tau"], [0.6, 1.5]],
    ["τ = 2 k", "2 * param.k", ["k"], [0.7]],
  ])("fits %s back to the truth", async (_, first, theta, theta0) => {
    const data = await truthData();
    // the moving condition and a plain one sharing k
    const plain: FitCondition = {
      name: "plain",
      model: pulse(),
      scenario: "plain",
      scenarios: { plain: protocol(TRUTH.tau) },
      data: { time: [0.5, 2.5], values: { x: [data[0], data[6]] } },
    };
    const wire = build([moving(first, data), plain], {
      theta,
      theta0,
    });
    expect(wire.hosts!.length).toBe(1);
    expect(wire.obsN).toEqual([2]);
    const { info, theta: fitted } = await fit(wire);
    const truth = theta.map((k) => (k === "k" ? TRUTH.k : TRUTH.tau));
    const err = maxRelative(fitted, truth);
    console.log(
      `moving fit ${first} [${theta.join(", ")}] from [${theta0.join(", ")}]: θ̂ = [${fitted.join(", ")}], max relative error ${err.toExponential(2)}`,
    );
    expect(info).toBeGreaterThanOrEqual(1);
    expect(info).toBeLessThanOrEqual(4);
    expect(err).toBeLessThan(1e-6);
  });

  it("names the condition a duration fails at the start", async () => {
    const x = TIMES.map(() => 1);
    const b = buildTreeFit([moving("param.tau - 2", x)], {
      theta: ["k", "tau"],
      solver: SOLVER,
    });
    expect(b.ok).toBe(false);
    if (b.ok) return;
    expect(b.rejected).toEqual([
      {
        condition: "moving",
        reason: expect.stringMatching(/step duration of -0\.39/),
      },
    ]);

    // valid at the wire's θ0, invalid at the session's
    const wire = build([moving("param.tau - 1", x)], { theta: ["k", "tau"] });
    for (const [tau, why] of [
      [0.5, /condition "moving": a step duration of -0\.5/],
      [1.2, /condition "moving": the run doesn't reach the data time 1\.75/],
    ] as const) {
      const started = await initTreeFit(
        radau,
        { ...wire, theta0: [TRUTH.k, tau] },
        compile,
      );
      expect(started.ok).toBe(false);
      if (started.ok) continue;
      expect(started.rc).toBe(-9);
      expect(started.message).toMatch(why);
    }
  });
});
