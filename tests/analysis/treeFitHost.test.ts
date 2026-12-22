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
 *   naming the condition from `jacobian_init_tree`;
 * - a host evaluation throwing mid-fit is a rejected step (the fit still
 *   converges), a trap in its nested run fails the fit;
 * - a steady pre-run solved with the fit's ssTol / ssTMax / ssCriterion, as a
 *   tree node;
 * - derived targets (also after a moving end and across a switch) and a
 *   fitted parameter only an edit adds: their Jacobian against central
 *   differences and MxlPy's, and a fit.
 */
import { beforeAll, describe, expect, it } from "vitest";
import {
  buildTreeFit,
  type FitCondition,
  type Scenario,
  type Simulation,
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
  treeFitChunk,
  treeFitRows,
  type TreeFitWire,
} from "../../src/backends/wasm/treeFit.js";
import type { EmscriptenModule } from "../../src/backends/wasm/wasmLoader.js";
import { KineticModelBuilder } from "../../src/kineticModelBuilder.js";
import { Mul, Name, Num, parseExpression } from "../../src/mathml/index.js";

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

/** Fits `wire` from its θ0 (`patch`: the started session's host conditions); θ̂ and the stop code. */
async function fit(
  wire: TreeFitWire,
  patch?: (hosts: HostCondition[]) => void,
) {
  const started = await initTreeFit(radau, wire, compile);
  if (!started.ok) throw new Error(started.message);
  patch?.(started.session.hosts!.conditions);
  const n = wire.thetaNames.length;
  const out = radau._malloc(n * 8);
  let info = 5;
  try {
    for (let c = 0; c < 100 && info === 5; c++)
      info = treeFitChunk(radau, started.session, 20);
    radau._jacobian_get_params(out);
    return { info, theta: read(out, n) };
  } finally {
    radau._free(out);
    freeTreeFit(radau, started.session);
  }
}

const maxRelative = (got: number[], want: number[]) =>
  Math.max(...got.map((g, r) => Math.abs(g - want[r]) / Math.abs(want[r])));

/** Makes the `n`-th evaluation of `c` (counted from the patch) throw `error`. */
function failOnce(c: HostCondition, n: number, error: Error): () => number {
  const evaluate = c.evaluate.bind(c);
  let calls = 0;
  c.evaluate = function* (theta: number[]) {
    if (++calls === n) throw error;
    return yield* evaluate(theta);
  };
  return () => calls;
}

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

  it("gives the Jacobian after a moving prefix in a model that reads time", async () => {
    // every run restarts the model's time: the drive's phase moves with the offset
    const driven = pulse().addReaction("drive", {
      fn: parseExpression("1.5 * sin(2 * time) * x"),
      stoichiometry: [{ name: "x", value: new Num(-1) }],
    });
    const times = [2.3, 2.6, 3.1, 4];
    const wire = build(
      [
        {
          name: "driven",
          model: driven,
          scenario: "after",
          scenarios: {
            lead: {
              simulate: {
                kind: "protocol",
                steps: [{ duration: "param.tau", set: { u: 1 } }],
              },
            },
            after: {
              from: "lead",
              simulate: { kind: "timeCourse", tEval: [0, 1] },
            },
          },
          data: { time: times, values: { x: times.map(() => 0) } },
        },
      ],
      { theta: ["k", "tau"] },
    );
    const host = new HostCondition(wire.hosts![0], wire.thetaNames);
    const theta = [0.7, 1.45];
    const { jac } = await hostRowsAt(host, theta);
    const h = 1e-4;
    const fd: number[] = [];
    for (let r = 0; r < theta.length; r++) {
      const at = (d: number) => theta.map((t, q) => (q === r ? t + d : t));
      const hi = (await hostRowsAt(host, at(h))).res;
      const lo = (await hostRowsAt(host, at(-h))).res;
      times.forEach((_, i) => fd.push((hi[i] - lo[i]) / (2 * h)));
      // max |jac - fd| / max |fd|, per parameter
      const own = fd.slice(-times.length);
      const err = own.map((d, i) => Math.abs(jac[r * times.length + i] - d));
      expect(Math.max(...err) / Math.max(...own.map(Math.abs))).toBeLessThan(
        1e-5,
      );
    }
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
        index: 0,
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
  it("rejects a step whose host evaluation throws mid-fit, and converges", async () => {
    const data = await truthData();
    const wire = build([moving("param.tau", data)], {
      theta: ["k", "tau"],
      theta0: [0.6, 1.2],
    });
    let calls = () => 0;
    const { info, theta } = await fit(wire, ([c]) => {
      calls = failOnce(c, 3, new Error("injected"));
    });
    expect(calls()).toBeGreaterThan(3);
    expect(info).toBeGreaterThanOrEqual(1);
    expect(info).toBeLessThanOrEqual(4);
    expect(maxRelative(theta, [TRUTH.k, TRUTH.tau])).toBeLessThan(1e-6);
  });

  it("fails the fit with a trap in a host's nested run", async () => {
    const wire = build(
      [
        moving(
          "param.tau",
          TIMES.map(() => 1),
        ),
      ],
      {
        theta: ["k", "tau"],
        theta0: [0.6, 1.2],
      },
    );
    const started = await initTreeFit(radau, wire, compile);
    if (!started.ok) throw new Error(started.message);
    failOnce(
      started.session.hosts!.conditions[0],
      2,
      new WebAssembly.RuntimeError("unreachable"),
    );
    try {
      let error: unknown;
      try {
        for (let c = 0; c < 10; c++) treeFitChunk(radau, started.session, 20);
      } catch (e) {
        error = e;
      }
      expect(error).toBeInstanceOf(WebAssembly.RuntimeError);
      expect((error as Error).message).toMatch(
        /condition "moving": unreachable/,
      );
    } finally {
      freeTreeFit(radau, started.session);
    }
  });

  it("solves a host's steady states with the fit's ssTol / ssTMax / ssCriterion, as tree nodes", async () => {
    // a steady pre-run (u = 1: x = 1 / k), loose enough to stop early
    const pre = (first: number | string): Scenario => ({
      ...protocol(first),
      pre: [{ kind: "steadyState", set: { u: 1 } }],
    });
    const loose = { ssTol: 0.1, ssTMax: 0.5 };
    const rows = async (
      ss: Pick<TreeFitOptions, "ssTol" | "ssTMax" | "ssCriterion">,
    ) => {
      // the host (data 0: its residuals are x)
      const wire = build(
        [
          {
            ...moving(
              "param.tau",
              TIMES.map(() => 0),
            ),
            scenarios: { pulse: pre("param.tau") },
          },
        ],
        { theta: ["k", "tau"], ...ss },
      );
      const host = new HostCondition(wire.hosts![0], wire.thetaNames);
      const { res } = await hostRowsAt(host, [TRUTH.k, TRUTH.tau]);
      // the same run as a tree node
      const tree = build(
        [
          {
            name: "fixed",
            model: pulse(),
            scenario: "fixed",
            scenarios: { fixed: pre(TRUTH.tau) },
            data: { time: TIMES, values: { x: TIMES.map(() => 0) } },
          },
        ],
        { theta: ["k"], ...ss },
      );
      const started = await initTreeFit(radau, tree, compile);
      if (!started.ok) throw new Error(started.message);
      const out = radau._malloc(TIMES.length * 8);
      try {
        radau._jacobian_get_predictions(out);
        return { host: res, tree: read(out, TIMES.length) };
      } finally {
        radau._free(out);
        freeTreeFit(radau, started.session);
      }
    };
    const a = await rows(loose);
    const b = await rows({});
    const moved = maxRelative(a.host, b.host);
    console.log(
      `steady pre-run, ssTol 0.1 / ssTMax 0.5 vs the defaults: rows move by ${moved.toExponential(2)} (max relative); host vs tree ${maxRelative(a.host, a.tree).toExponential(2)}`,
    );
    expect(moved).toBeGreaterThan(1e-3);
    expect(maxRelative(a.host, a.tree)).toBeLessThan(1e-8);
    expect(maxRelative(b.host, b.tree)).toBeLessThan(1e-8);
    // a window of 1e6 settles completely, ‖dy/dt‖ < 0.1 stops before that
    const settings = { ssTol: 0.1, ssTMax: 1e6 };
    const windows = await rows(settings);
    const c = await rows({ ...settings, ssCriterion: "rhs" });
    expect(maxRelative(c.host, windows.host)).toBeGreaterThan(1e-4);
    expect(maxRelative(c.host, c.tree)).toBeLessThan(1e-8);
  });

  describe("derived targets and parameters an edit adds", () => {
    /** The pulse with its outflow and an output of the model's time as derived values. */
    const rich = () =>
      new KineticModelBuilder()
        .addParameter("k", { value: TRUTH.k })
        .addParameter("u", { value: 0 })
        .addParameter("tau", { value: TRUTH.tau })
        .addVariable("x", { value: 4 })
        .addAssignment("loss", { fn: parseExpression("k * x") })
        .addAssignment("wave", {
          fn: parseExpression("x * sin(3 * time) + k * u"),
        })
        .addReaction("inflow", {
          fn: new Name("u"),
          stoichiometry: [{ name: "x", value: new Num(1) }],
        })
        .addReaction("outflow", {
          fn: new Name("loss"),
          stoichiometry: [{ name: "x", value: new Num(-1) }],
        });
    const COLUMNS = ["x", "loss", "wave"];
    const zeros = (time: number[], columns = COLUMNS) => ({
      time,
      values: Object.fromEntries(columns.map((c) => [c, time.map(() => 0)])),
    });
    const lead: Record<string, Scenario> = {
      lead: {
        simulate: {
          kind: "protocol",
          steps: [{ duration: "param.tau", set: { u: 1 } }],
        },
      },
      after: {
        from: "lead",
        parameters: { u: 0.3 },
        simulate: { kind: "timeCourse", tEval: [0, 1] },
      },
    };
    // the switch moves within the first stage, whose end is fixed at 2; the
    // second stage's edit adds `leak`
    const staged: Record<string, Scenario> = {
      staged: {
        stages: [
          {
            simulate: {
              kind: "protocol",
              tEval: [0.5, 1, 1.75, 2],
              steps: [
                { duration: "param.tau", set: { u: 1 } },
                { duration: "2 - param.tau", set: { u: 0 } },
              ],
            },
          },
          {
            edits: [
              { addParameter: "leak", value: 0.4 },
              { setAssignment: "loss", to: "(k + leak) * x" },
            ],
            simulate: { kind: "timeCourse", tEval: [0, 0.5, 1] },
          },
        ],
      },
    };
    // after `staged`, whose last stage has the edits: a child without stages
    // continues in its structure, a stage without edits goes back to the base
    const moved: Simulation = {
      kind: "protocol",
      steps: [
        { duration: "param.tau", set: { u: 1 } },
        { duration: 1.5, set: { u: 0 } },
      ],
    };
    const chains: Record<string, Scenario> = {
      ...staged,
      edited: { from: "staged", parameters: { u: 0.3 }, simulate: moved },
      last: {
        from: "edited",
        simulate: { kind: "timeCourse", tEval: [0, 1] },
      },
      base: {
        from: "staged",
        stages: [{ simulate: { ...moved, tEval: [0.5, 1, 2, 2.75] } }],
      },
    };
    const cases: Array<{
      name: string;
      scenario: string;
      scenarios: Record<string, Scenario>;
      time: number[];
      names: string[];
      theta: number[];
      /** Whether the edits hold at an output time (default never). */
      leaks?: (t: number) => boolean;
    }> = [
      {
        name: "in a moving run",
        scenario: "pulse",
        scenarios: { pulse: protocol("param.tau") },
        time: TIMES,
        names: ["k", "tau"],
        theta: [0.7, 1.45],
      },
      {
        name: "in a `from` child after a moving end (reads time)",
        scenario: "after",
        scenarios: lead,
        time: [2.3, 2.6, 3.1, 4],
        names: ["k", "tau"],
        theta: [0.7, 1.45],
      },
      {
        name: "across a switch whose edit adds a fitted parameter",
        scenario: "staged",
        scenarios: staged,
        time: [0.5, 1, 1.75, 2, 2.5, 3],
        names: ["k", "tau", "leak"],
        theta: [0.7, 1.45, 0.55],
        leaks: (t) => t > 2,
      },
      {
        name: "in a `from` child continuing in an edited structure",
        scenario: "edited",
        scenarios: chains,
        time: [3.5, 4, 5, 5.75],
        names: ["k", "tau", "leak"],
        theta: [0.7, 1.45, 0.55],
        leaks: () => true,
      },
      {
        name: "after a moving end in an edited structure",
        scenario: "last",
        scenarios: chains,
        time: [6.1, 6.4, 6.9],
        names: ["k", "tau", "leak"],
        theta: [0.7, 1.45, 0.55],
        leaks: () => true,
      },
      {
        name: "in a `from` child going back to the base structure",
        scenario: "base",
        scenarios: chains,
        time: [3.5, 4, 5, 5.75],
        names: ["k", "tau", "leak"],
        theta: [0.7, 1.45, 0.55],
      },
    ];
    const wireOf = (c: (typeof cases)[number]) =>
      build(
        [
          {
            name: c.name,
            model: rich(),
            scenario: c.scenario,
            scenarios: c.scenarios,
            data: zeros(c.time),
          },
        ],
        { theta: c.names },
      );

    it.each(cases)("gives their Jacobian $name", async (c) => {
      const wire = wireOf(c);
      const host = new HostCondition(wire.hosts![0], wire.thetaNames);
      const { res, jac } = await hostRowsAt(host, c.theta);
      const n = c.time.length;
      const m = n * COLUMNS.length;
      // the data are 0: the rows are the values, loss = k x (+ leak x)
      c.time.forEach((t, j) => {
        const k = c.theta[0] + (c.leaks?.(t) ? c.theta[2] : 0);
        expect(Math.abs(res[n + j] / (k * res[j]) - 1)).toBeLessThan(1e-12);
      });
      // fourth-order central differences: solver noise and truncation ~1e-7
      const h = 5e-3;
      for (let r = 0; r < c.theta.length; r++) {
        const at = async (d: number) => {
          const theta = c.theta.map((t, q) => (q === r ? t + d : t));
          return (await hostRowsAt(host, theta)).res;
        };
        const [a, b] = [await at(h), await at(-h)];
        const [a2, b2] = [await at(2 * h), await at(-2 * h)];
        COLUMNS.forEach((col, i) => {
          const fd = c.time.map((_, j) => {
            const q = i * n + j;
            return (8 * (a[q] - b[q]) - (a2[q] - b2[q])) / (12 * h);
          });
          const own = fd.map((d, j) => Math.abs(jac[r * m + i * n + j] - d));
          // max |jac - fd| / max |fd|, per parameter and column
          expect(
            Math.max(...own) / Math.max(...fd.map(Math.abs)),
            `d ${col} / d ${c.names[r]}`,
          ).toBeLessThan(1e-6);
        });
      }
    });

    it("gives MxlPy's derivatives of derived values after a moving end", async () => {
      // MxlPy _conditions.sensitivities (Native Radau, rtol 1e-10, atol 1e-12)
      const mxlpy = {
        loss: {
          value: [
            1.0458915019482742, 0.9046079001089695, 0.7260599859281966,
            0.5269160554293616,
          ],
          k: [
            -0.3561639900219249, -0.47008329231688784, -0.544292091367393,
            -0.49410995426169735,
          ],
          tau: [
            0.27026565745769104, 0.21907308395423483, 0.1543781929577259,
            0.08222055989126309,
          ],
        },
        wave: {
          value: [
            1.0432523725637228, -0.18226578629581766, -0.7980856127049389,
            0.9471313103743854,
          ],
          k: [
            -1.1741131864572993, 1.064222257063778, 2.4958353813657776,
            -1.4442818138391678,
          ],
          tau: [
            3.9359436750402343, 3.598975539388608, -0.9467768300887469,
            -0.3424231853709303,
          ],
        },
      };
      const wire = wireOf(cases[1]);
      const host = new HostCondition(wire.hosts![0], wire.thetaNames);
      const { res, jac } = await hostRowsAt(host, cases[1].theta);
      const close = (got: number[], want: number[]) =>
        expect(
          Math.max(...got.map((g, i) => Math.abs(g - want[i]))) /
            Math.max(...want.map(Math.abs)),
        ).toBeLessThan(1e-7);
      const m = 4 * COLUMNS.length;
      for (const [i, col] of [
        [1, "loss"],
        [2, "wave"],
      ] as const) {
        close(res.slice(4 * i, 4 * i + 4), mxlpy[col].value);
        close(jac.slice(4 * i, 4 * i + 4), mxlpy[col].k);
        close(jac.slice(m + 4 * i, m + 4 * i + 4), mxlpy[col].tau);
      }
    });

    it("fits them in the C session", async () => {
      const c = cases[2];
      const truth = [TRUTH.k, TRUTH.tau, 0.4];
      const wire = wireOf(c);
      // θ0 defaults to the models' values, of `leak` the edit's
      expect(wire.theta0).toEqual(truth);
      const host = new HostCondition(wire.hosts![0], wire.thetaNames);
      const { res } = await hostRowsAt(host, truth);
      const n = c.time.length;
      const data = {
        time: c.time,
        values: {
          loss: res.slice(n, 2 * n),
          wave: res.slice(2 * n, 3 * n),
        },
      };
      const started = build(
        [
          {
            name: "staged",
            model: rich(),
            scenario: "staged",
            scenarios: staged,
            data,
          },
        ],
        { theta: c.names, theta0: [0.6, 1.2, 0.7] },
      );
      const { info, theta } = await fit(started);
      expect(info).toBeGreaterThanOrEqual(1);
      expect(info).toBeLessThanOrEqual(4);
      expect(maxRelative(theta, truth)).toBeLessThan(1e-6);
    });

    it("rejects data of a column no recorded structure has", () => {
      const b = buildTreeFit(
        [
          {
            name: "moving",
            model: rich(),
            scenario: "pulse",
            scenarios: { pulse: protocol("param.tau") },
            data: { time: [1], values: { nope: [1] } },
          },
        ],
        { theta: ["k", "tau"], solver: SOLVER },
      );
      expect(b.ok).toBe(false);
      if (b.ok) return;
      expect(b.rejected[0].reason).toBe(`the run's model has no "nope"`);
    });
  });
});
