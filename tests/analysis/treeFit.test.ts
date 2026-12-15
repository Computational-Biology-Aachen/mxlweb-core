/**
 * `buildTreeFit` (analysis/fit.ts) through `initTreeFit` (jacobian_init_tree
 * in radau5.wasm) on kinetic models of its own, so the tree fit doesn't rest
 * on the MxlPy-generated conformance vectors alone:
 *
 * - the residual Jacobian at θ0 (forward sensitivities) against central
 *   differences of the predictions, built again at θ0 ± h;
 * - a fit from θ0 to data made at θ_true;
 * - the conditions the C tree can't run, rejected with their reasons.
 *
 * Two base models share θ: an isomerisation A <-> B (conserved A + B, kf, kr)
 * with a derived target `fracB`, and a decay A -> 0 (kf). The conditions
 * cover a `from` prefix shared by two conditions, a SET override, a steady
 * pre-run (the IFT with the conserved total), a stage chain whose edit
 * switches structure (clampVariable) and a protocol.
 */
import { beforeAll, describe, expect, it } from "vitest";
import {
  buildTreeFit,
  type FitCondition,
  type Scenario,
  type TreeFitOptions,
} from "../../src/analysis/index.js";
import {
  compileModelNode,
  loadRadauNode,
} from "../../src/backends/wasm/nodeLoader.js";
import {
  freeTreeFit,
  initTreeFit,
  treeFitRows,
  type TreeFitWire,
} from "../../src/backends/wasm/treeFit.js";
import type { EmscriptenModule } from "../../src/backends/wasm/wasmLoader.js";
import { KineticModelBuilder } from "../../src/kineticModelBuilder.js";
import { Add, Divide, Mul, Name, Num } from "../../src/mathml/index.js";
import { OdeModelBuilder } from "../../src/odeModelBuilder.js";

function isomer(): KineticModelBuilder {
  return new KineticModelBuilder()
    .addParameter("kf", { value: 0.5 })
    .addParameter("kr", { value: 0.3 })
    .addVariable("A", { value: 1 })
    .addVariable("B", { value: 0.5 })
    .addReaction("vf", {
      fn: new Mul([new Name("kf"), new Name("A")]),
      stoichiometry: [
        { name: "A", value: new Num(-1) },
        { name: "B", value: new Num(1) },
      ],
    })
    .addReaction("vr", {
      fn: new Mul([new Name("kr"), new Name("B")]),
      stoichiometry: [
        { name: "A", value: new Num(1) },
        { name: "B", value: new Num(-1) },
      ],
    })
    .addAssignment("fracB", {
      fn: new Divide([new Name("B"), new Add([new Name("A"), new Name("B")])]),
    });
}

function decay(): KineticModelBuilder {
  return new KineticModelBuilder()
    .addParameter("kf", { value: 0.5 })
    .addVariable("A", { value: 2 })
    .addReaction("v", {
      fn: new Mul([new Name("kf"), new Name("A")]),
      stoichiometry: [{ name: "A", value: new Num(-1) }],
    });
}

const scenarios: Record<string, Scenario> = {
  base: { simulate: { kind: "timeCourse", tEval: [0.5, 1, 2] } },
  // continues base at t = 2, kr held at a constant (cuts its dp/dθ)
  later: {
    from: "base",
    parameters: { kr: 0.8 },
    simulate: { kind: "timeCourse", tEval: [0.5, 1, 2] },
  },
  again: {
    from: "base",
    initial: { A: "2 * init.A" },
    simulate: { kind: "timeCourse", tEval: [1, 2] },
  },
  pre: {
    pre: [{ kind: "steadyState", set: { kr: 0.1 } }],
    simulate: { kind: "timeCourse", tEval: [0.5, 1.5] },
  },
  staged: {
    stages: [
      { simulate: { kind: "timeCourse", tEval: [0, 1] } },
      {
        edits: [{ clampVariable: "B", to: 0.3 }],
        simulate: { kind: "timeCourse", tEval: [0, 1] },
      },
    ],
  },
  protocol: {
    simulate: {
      kind: "protocol",
      steps: [
        { duration: 1, set: { kr: 1.0 } },
        { duration: 1, set: { kr: 0.2 } },
      ],
    },
  },
};

const OPTIONS: TreeFitOptions = {
  theta: ["kf", "kr"],
  log: [true, false],
  solver: { method: "radau5", rtol: 1e-10, atol: 1e-12 },
  ssTol: 1e-10,
};

/** The conditions with data from `values` (the predictions at θ_true), or zeros. */
function conditions(
  iso: KineticModelBuilder,
  dec: KineticModelBuilder,
  values?: (c: number, name: string, j: number) => number,
): FitCondition[] {
  const spec: Array<[string, KineticModelBuilder, number[], string[]]> = [
    ["base", iso, [0.5, 1, 2], ["A", "fracB"]],
    ["later", iso, [2.5, 3, 4], ["B"]],
    ["again", iso, [3, 4], ["A"]],
    ["pre", iso, [0.5, 1.5], ["A", "fracB"]],
    ["staged", iso, [0, 1, 2], ["A"]],
    ["protocol", iso, [1, 2], ["B"]],
    ["base", dec, [0.5, 1, 2], ["A"]],
  ];
  return spec.map(([scenario, model, time, columns], c) => ({
    name: `${scenario}/${c}`,
    model,
    scenario,
    scenarios,
    data: {
      time,
      values: Object.fromEntries(
        columns.map((k) => [
          k,
          time.map((_, j) => (values ? values(c, k, j) : 0)),
        ]),
      ),
      scale: { fracB: 0.5 },
    },
  }));
}

let radau: EmscriptenModule;
beforeAll(async () => {
  radau = await loadRadauNode();
});

const compile = (wat: string) => compileModelNode(wat, radau);
const read = (ptr: number, n: number) =>
  Array.from(radau.HEAPF64.subarray(ptr / 8, ptr / 8 + n));

function build(c: FitCondition[], theta0?: number[]): TreeFitWire {
  const b = buildTreeFit(c, { ...OPTIONS, ...(theta0 ? { theta0 } : {}) });
  if (!b.ok) throw new Error(JSON.stringify(b.rejected));
  return b.wire;
}

/** Predictions (and with `jacobian`, the Jacobian) of `wire` at its θ0. */
async function evaluate(wire: TreeFitWire, jacobian = false) {
  const started = await initTreeFit(radau, wire, compile);
  if (!started.ok) throw new Error(started.message);
  const m = treeFitRows(wire);
  const n = wire.thetaNames.length;
  const out = radau._malloc(m * n * 8);
  try {
    radau._jacobian_get_predictions(out);
    const pred = read(out, m);
    if (!jacobian) return { pred, jac: [] };
    radau._jacobian_get_jacobian(out);
    return { pred, jac: read(out, m * n) };
  } finally {
    radau._free(out);
    freeTreeFit(radau, started.session);
  }
}

describe("buildTreeFit", () => {
  it("lowers every condition onto one tree, sharing the `from` prefix", () => {
    const wire = build(conditions(isomer(), decay()));
    // base is a prefix of later and again (one unrecorded copy) and recorded
    // itself; 7 recorded nodes
    expect(wire.obsN.filter((n) => n > 0)).toEqual([3, 3, 2, 2, 3, 2, 3]);
    expect(wire.obsN.length).toBe(8);
    // the isomer, its clamped structure and the decay
    expect(wire.models.length).toBe(3);
    expect(wire.models.map((m) => m.sens!.link.length)).toEqual([1, 0, 0]);
  });

  it("gives the Jacobian of central differences", async () => {
    const theta0 = [0.5, 0.3];
    const wire = build(conditions(isomer(), decay()), theta0);
    const { jac } = await evaluate(wire, true);
    const m = treeFitRows(wire);
    // solver noise (rtol 1e-10) over 2h stays below 1e-7, the truncation error h² too
    const h = 1e-3;
    let worst = 0;
    for (let r = 0; r < theta0.length; r++) {
      // x = ln θ for the log-fitted kf
      const at = (sign: number) =>
        theta0.map((t, q) =>
          q !== r
            ? t
            : wire.logFlags[q]
              ? t * Math.exp(sign * h)
              : t + sign * h,
        );
      const hi = (await evaluate(build(conditions(isomer(), decay()), at(1))))
        .pred;
      const lo = (await evaluate(build(conditions(isomer(), decay()), at(-1))))
        .pred;
      for (let i = 0; i < m; i++) {
        if (Number.isNaN(wire.dataY[i])) continue;
        const fd = (hi[i] - lo[i]) / (2 * h);
        const want = fd / targetScale(wire, i);
        const err =
          Math.abs(jac[r * m + i] - want) / Math.max(Math.abs(want), 1e-3);
        worst = Math.max(worst, err);
      }
    }
    console.log(
      `tree fit Jacobian vs central differences: max relative error ${worst.toExponential(2)}`,
    );
    expect(worst).toBeLessThan(1e-5);
  });

  it("fits θ back from data made at θ_true", async () => {
    const truth = [0.7, 0.45];
    const at = build(conditions(isomer(), decay()), truth);
    const { pred } = await evaluate(at);
    // the data: the predictions in each condition's own layout
    const value = rowValue(at, pred);
    const wire = build(conditions(isomer(), decay(), value), [0.5, 0.3]);
    const started = await initTreeFit(radau, wire, compile);
    if (!started.ok) throw new Error(started.message);
    const out = radau._malloc(16);
    let info = 5;
    let theta: number[];
    try {
      for (let c = 0; c < 100 && info === 5; c++)
        info = radau._jacobian_chunk(20);
      radau._jacobian_get_params(out);
      theta = read(out, 2);
    } finally {
      radau._free(out);
      freeTreeFit(radau, started.session);
    }
    expect(info).toBeGreaterThanOrEqual(1);
    expect(info).toBeLessThanOrEqual(4);
    theta.forEach((t, r) =>
      expect(Math.abs(t - truth[r]) / truth[r]).toBeLessThan(1e-6),
    );
  });

  it("shifts the Jacobian by a moving step boundary's opTau rows", async () => {
    // the protocol condition alone, its first step's duration D: a hand-set
    // dD/dθ = c moves the first step's end and both ends of the second, so
    // J = J_fixed + (∂ pred / ∂D) c (θ_r for the log-fitted kf), ∂ pred / ∂D
    // by a one-sided second-order difference (D, D + h, D + 2h): the row at
    // t = 1 is on the boundary, the first step's left limit
    const theta0 = [0.5, 0.3];
    const c = [0.3, -0.2];
    const at = (d: number) => {
      const cond = conditions(isomer(), decay())[5];
      const protocol = scenarios.protocol.simulate;
      if (protocol?.kind !== "protocol") throw new Error("protocol");
      const steps = protocol.steps.map((s, i) =>
        i === 0 ? { ...s, duration: d } : s,
      );
      return build(
        [
          {
            ...cond,
            scenarios: {
              ...scenarios,
              protocol: { simulate: { kind: "protocol", steps } },
            },
          },
        ],
        theta0,
      );
    };
    const fixed = at(1);
    const integrates = fixed.opCode.flatMap((code, o) =>
      code === 2 ? [o] : [],
    );
    expect(integrates.length).toBe(2);
    const zero = c.map(() => 0);
    const opTau = fixed.opCode.map(() => -1);
    const dargs = [...fixed.dargs];
    integrates.forEach((o, i) => {
      opTau[o] = dargs.length;
      dargs.push(...(i === 0 ? zero : c), ...c);
    });
    const moving = { ...fixed, opTau, dargs };
    const j0 = (await evaluate(fixed, true)).jac;
    const j1 = (await evaluate(moving, true)).jac;
    const h = 1e-3;
    const [p0, p1, p2] = [
      (await evaluate(fixed)).pred,
      (await evaluate(at(1 + h))).pred,
      (await evaluate(at(1 + 2 * h))).pred,
    ];
    const m = treeFitRows(fixed);
    let worst = 0;
    for (let r = 0; r < c.length; r++) {
      const chain = fixed.logFlags[r] ? theta0[r] : 1;
      for (let i = 0; i < m; i++) {
        const dD = (-3 * p0[i] + 4 * p1[i] - p2[i]) / (2 * h);
        const want =
          j0[r * m + i] + (dD / targetScale(fixed, i)) * c[r] * chain;
        const err =
          Math.abs(j1[r * m + i] - want) / Math.max(Math.abs(want), 1e-3);
        worst = Math.max(worst, err);
      }
    }
    console.log(
      `tree fit Jacobian with opTau vs one-sided differences: max relative error ${worst.toExponential(2)}`,
    );
    expect(worst).toBeLessThan(1e-5);
  });

  it("rejects what the C tree can't run, naming the condition and the reason", () => {
    const iso = isomer();
    const assigned = isomer();
    assigned.updateVariable("B", {
      ...assigned.variables.get("B")!,
      value: new Mul([new Num(2), new Name("kr")]),
    });
    const moving: Record<string, Scenario> = {
      moving: {
        simulate: {
          kind: "protocol",
          steps: [{ duration: "2 * param.kf", set: {} }],
        },
      },
    };
    const readd: Record<string, Scenario> = {
      readd: {
        edits: [{ clampVariable: "A", to: 1 }],
        stages: [
          { simulate: { kind: "timeCourse", tEval: [0, 1] } },
          {
            edits: [{ parameterToAssignment: "kr", to: "0.1" }],
            simulate: { kind: "timeCourse", tEval: [0, 1] },
          },
          { simulate: { kind: "timeCourse", tEval: [0, 1] } },
        ],
      },
    };
    const data = { time: [1], values: { B: [0.5] } };
    const b = buildTreeFit(
      [
        {
          name: "assigned",
          model: assigned,
          scenario: "base",
          scenarios,
          data,
        },
        {
          name: "initial",
          model: new OdeModelBuilder()
            .addVariable("kr", { value: 1 })
            .addParameter("kf", { value: 1 }),
          scenario: "base",
          scenarios,
          data,
        },
        {
          name: "moving",
          model: iso,
          scenario: "moving",
          scenarios: moving,
          data,
        },
        {
          name: "readd",
          model: iso,
          scenario: "readd",
          scenarios: readd,
          data: { time: [0, 1, 2, 3], values: { B: [1, 1, 1, 1] } },
        },
        {
          name: "rows",
          model: iso,
          scenario: "staged",
          scenarios,
          data: { time: [0, 1], values: { B: [1, 1] } },
        },
        {
          name: "missing",
          model: iso,
          scenario: "base",
          scenarios,
          data: { time: [0.5, 1, 2], values: { C: [1, 1, 1] } },
        },
      ],
      OPTIONS,
    );
    expect(b.ok).toBe(false);
    if (b.ok) return;
    const why = Object.fromEntries(
      b.rejected.map((r) => [r.condition, r.reason]),
    );
    expect(why.assigned).toMatch(/initial assignments/);
    expect(why.initial).toMatch(/initial values are fitted \(kr\)/);
    expect(why.moving).toMatch(/fitted parameter "kf"/);
    expect(why.readd).toMatch(/adds back the fitted parameters "kr"/);
    expect(why.rows).toMatch(/2 rows don't map onto the run's 3 rows/);
    expect(why.missing).toMatch(/no "C"/);
  });
});

/** Target t's scale of residual row i (fit_tree.h's layout). */
function targetScale(wire: TreeFitWire, i: number): number {
  const nT = wire.targets.length;
  let off = 0;
  for (const n of wire.obsN) {
    if (i < nT * (off + n)) {
      return wire.targets[Math.floor((i - nT * off) / n)].scale;
    }
    off += n;
  }
  throw new Error(`row ${i}`);
}

/** The predictions of `wire` per (condition, column, row in time order). */
function rowValue(wire: TreeFitWire, pred: number[]) {
  const nT = wire.targets.length;
  const nodes: number[] = [];
  const off: number[] = [];
  let at = 0;
  wire.obsN.forEach((n, k) => {
    off.push(at);
    at += n;
    if (n > 0) nodes.push(k);
  });
  // targets in condition order, a condition's columns in its data order
  const cols = conditions(isomer(), decay()).map((c) =>
    Object.keys(c.data.values),
  );
  let t = 0;
  const table = cols.map((names, c) =>
    Object.fromEntries(
      names.map((k) => {
        const node = nodes[c];
        const n = wire.obsN[node];
        const values = Array.from(
          { length: n },
          (_, j) => pred[nT * off[node] + t * n + j],
        );
        t++;
        return [k, values];
      }),
    ),
  );
  return (c: number, name: string, j: number) => table[c][name][j];
}
