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
  treeFitPredictions,
  treeFitUnsupported,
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

function built(c: FitCondition[], theta0?: number[]) {
  const b = buildTreeFit(c, { ...OPTIONS, ...(theta0 ? { theta0 } : {}) });
  if (!b.ok) throw new Error(JSON.stringify(b.rejected));
  return b;
}

const build = (c: FitCondition[], theta0?: number[]): TreeFitWire =>
  built(c, theta0).wire;

/** Each condition's model values at θ0, per column in its data's row order. */
async function predicted(c: FitCondition[], theta0?: number[]) {
  const { wire, layout } = built(c, theta0);
  const { pred, norm } = await evaluate(wire);
  return { values: treeFitPredictions(layout, pred), norm, wire };
}

/** Largest |a - b| / |b|. */
const relative = (a: number[], b: number[]) =>
  Math.max(...a.map((v, i) => Math.abs(v - b[i]) / Math.abs(b[i])));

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
    const norm = radau._jacobian_get_residual_norm();
    if (!jacobian) return { pred, norm, jac: [] };
    radau._jacobian_get_jacobian(out);
    return { pred, norm, jac: read(out, m * n) };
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
    const { values } = await predicted(conditions(isomer(), decay()), truth);
    const value = (c: number, name: string, j: number) => values[c][name][j];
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

  it("fits a parameter an edit drops and a later one adds back", async () => {
    const run = { kind: "timeCourse" as const, tEval: [0, 1] };
    const readd = (value?: (name: string, j: number) => number) => {
      const c: FitCondition = {
        name: "readd",
        model: isomer(),
        scenario: "readd",
        scenarios: {
          readd: {
            stages: [
              { simulate: run },
              {
                edits: [{ parameterToAssignment: "kr", to: "0.1" }],
                simulate: run,
              },
              { simulate: run },
            ],
          },
        },
        data: {
          time: [0, 1, 2, 3],
          values: Object.fromEntries(
            ["A", "fracB"].map((k) => [
              k,
              [0, 1, 2, 3].map((j) => value?.(k, j) ?? 0),
            ]),
          ),
        },
      };
      return [c];
    };
    // A under each stage's rates: kr, 0.1, kr again (total 1.5, A0 = 1)
    const closed = ([kf, kr]: number[]) => {
      const A = [1];
      for (const r of [kr, 0.1, kr]) {
        A.push(isomerAt(1, kf, r, A[A.length - 1]).A);
      }
      return { A, fracB: A.map((a) => (1.5 - a) / 1.5) };
    };
    // the model's defaults (0.5, 0.3) are the wire's: θ0 is elsewhere
    const theta0 = [0.65, 0.4];
    const { values } = await predicted(readd(), theta0);
    const want = closed(theta0);
    expect(relative(values[0].A, want.A)).toBeLessThan(1e-8);
    expect(relative(values[0].fracB, want.fracB)).toBeLessThan(1e-8);

    const truth = [0.7, 0.45];
    const data = closed(truth);
    const wire = build(
      readd((k, j) => data[k as "A" | "fracB"][j]),
      theta0,
    );
    const { jac } = await evaluate(wire, true);
    const m = treeFitRows(wire);
    const h = 1e-5;
    for (let r = 0; r < 2; r++) {
      const at = (d: number) => {
        const p = closed(theta0.map((t, q) => (q === r ? t + d : t)));
        return [...p.A, ...p.fracB];
      };
      const [hi, lo] = [at(h), at(-h)];
      const chain = wire.logFlags[r] ? theta0[r] : 1;
      const fd = hi.map((v, i) => ((v - lo[i]) / (2 * h)) * chain);
      // max |jac - fd| / max |fd|, per parameter
      const err = fd.map((d, i) => Math.abs(jac[r * m + i] - d));
      expect(Math.max(...err) / Math.max(...fd.map(Math.abs))).toBeLessThan(
        1e-6,
      );
    }

    const started = await initTreeFit(radau, wire, compile);
    if (!started.ok) throw new Error(started.message);
    const out = radau._malloc(16);
    try {
      let info = 5;
      for (let c = 0; c < 100 && info === 5; c++)
        info = radau._jacobian_chunk(20);
      expect(info).toBeGreaterThanOrEqual(1);
      expect(info).toBeLessThanOrEqual(4);
      radau._jacobian_get_params(out);
      expect(relative(read(out, 2), truth)).toBeLessThan(1e-6);
    } finally {
      radau._free(out);
      freeTreeFit(radau, started.session);
    }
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
          steps: [{ duration: "2 * param.kf + init.A", set: {} }],
        },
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
    expect(why.moving).toMatch(/a step duration reads "init.A"/);
    expect(why.rows).toMatch(/2 rows don't map onto the run's 3 rows/);
    expect(why.missing).toMatch(/no "C"/);
    expect(treeFitUnsupported(assigned)).toBe(
      "the model has initial assignments",
    );
    expect(treeFitUnsupported(iso)).toBeUndefined();
  });
});

/** The isomer at `t` from A = 1, B = 0.5: the closed form. */
function isomerAt(t: number, kf: number, kr: number, A0 = 1, total = 1.5) {
  const steady = (kr * total) / (kf + kr);
  const A = steady + (A0 - steady) * Math.exp(-(kf + kr) * t);
  return { A, B: total - A };
}

describe("targets shared between conditions", () => {
  const steady = (i: number): FitCondition => ({
    name: `row ${i + 1}`,
    model: isomer(),
    scenario: "run",
    scenarios: {
      run: {
        parameters: { kr: 0.1 + 0.05 * i },
        simulate: { kind: "steadyState" },
      },
    },
    data: {
      time: [0],
      values: { A: [0.5], B: [0.9], fracB: [0.6] },
      scale: { A: 1, B: 1, fracB: 1 },
    },
  });
  const trace: FitCondition = {
    name: "trace",
    model: isomer(),
    scenario: "run",
    scenarios: { run: { simulate: { kind: "timeCourse", tEval: [1] } } },
    data: { time: [0.5, 1, 2], values: { B: [0.6, 0.7, 0.8] } },
  };
  const all = [...Array.from({ length: 30 }, (_, i) => steady(i)), trace];

  it("has one target per quantity, not per condition and column", () => {
    const wire = build(all);
    expect(wire.targets.map((t) => t.kind)).toEqual([
      "state",
      "state",
      "derived",
    ]);
    expect(treeFitRows(wire)).toBe(3 * 33);
    // the trace doesn't observe A or fracB
    expect(wire.dataY.filter(Number.isFinite).length).toBe(30 * 3 + 3);
  });

  it("gives the residual norm and predictions of unshared targets", async () => {
    const shared = await predicted(all);
    // scales a few ulp apart keep every condition's targets its own
    const ulp = all.map((c, i) => ({
      ...c,
      data: {
        ...c.data,
        scale: Object.fromEntries(
          Object.keys(c.data.values).map((k) => [
            k,
            1 + (i + 1) * Number.EPSILON,
          ]),
        ),
      },
    }));
    const own = await predicted(ulp);
    expect(own.wire.targets.length).toBe(30 * 3 + 1);
    expect(Math.abs(shared.norm - own.norm) / own.norm).toBeLessThan(1e-12);
    shared.values.forEach((columns, c) => {
      for (const [k, values] of Object.entries(columns)) {
        expect(relative(values, own.values[c][k])).toBeLessThan(1e-12);
      }
    });
  });

  it("keeps scales, and a name that is a state here and derived there, apart", () => {
    const derivedB = new KineticModelBuilder()
      .addParameter("kf", { value: 0.5 })
      .addVariable("A", { value: 1 })
      .addReaction("v", {
        fn: new Mul([new Name("kf"), new Name("A")]),
        stoichiometry: [{ name: "A", value: new Num(-1) }],
      })
      .addAssignment("B", { fn: new Mul([new Num(2), new Name("A")]) });
    const wire = build([
      trace,
      { ...trace, name: "derived", model: derivedB },
      { ...trace, name: "scaled", data: { ...trace.data, scale: { B: 2 } } },
    ]);
    expect(wire.targets.map((t) => [t.kind, t.scale, t.index])).toEqual([
      ["state", 1, [1, -1]],
      ["derived", 1, [-1, 0]],
      ["state", 2, [1, -1]],
    ]);
  });
});

describe("rows of the data", () => {
  const [kf, kr] = [0.5, 0.3];
  const condition = (time: number[], scenario: Scenario): FitCondition => ({
    model: isomer(),
    scenario: "run",
    scenarios: { run: scenario },
    data: {
      time,
      values: { B: time.map(() => 0.5), A: time.map(() => 0.5) },
    },
  });

  it("come back in the data's order, replicates included", async () => {
    const time = [2, 0.5, 2, 0, 1, 0.5, 0, 2];
    const { values } = await predicted([
      condition(time, { simulate: { kind: "timeCourse", tEval: [1] } }),
    ]);
    for (const k of ["A", "B"] as const) {
      const want = time.map((t) => isomerAt(t, kf, kr)[k]);
      const err = relative(values[0][k], want);
      console.log(`replicates, time course: max relative error ${err}`);
      expect(err).toBeLessThan(1e-7);
    }
  });

  it("can repeat under a protocol, at a step's end and at its start too", async () => {
    // 0.1 + 0.2 isn't 0.3: the data's 0.3 is still the first step pair's end
    const steps = [
      { duration: 0.1, set: { kr: 1 } },
      { duration: 0.2, set: { kr: 1 } },
      { duration: 1.1, set: { kr: 0.2 } },
    ];
    const time = [1.4, 0.3, 0, 0.3, 0.7, 1.4, 0.7, 0.7, 0.1];
    const { values } = await predicted([
      condition(time, { simulate: { kind: "protocol", steps } }),
    ]);
    const first = isomerAt(0.3, kf, 1).A;
    const want = time.map((t) =>
      t <= 0.3 ? isomerAt(t, kf, 1).A : isomerAt(t - 0.3, kf, 0.2, first).A,
    );
    const err = relative(values[0].A, want);
    console.log(`replicates, protocol: max relative error ${err}`);
    expect(err).toBeLessThan(1e-7);
  });

  it("have the sensitivities of the single row", async () => {
    const at = async (time: number[]) => {
      const wire = build([
        condition(time, { simulate: { kind: "timeCourse", tEval: [1] } }),
      ]);
      const { jac } = await evaluate(wire, true);
      return jac;
    };
    // two targets, two θ; B's and A's rows per θ
    const one = await at([1, 2]);
    const two = await at([1, 2, 2]);
    const rows = [0, 1, 1, 2, 3, 3, 4, 5, 5, 6, 7, 7];
    expect(
      relative(
        two,
        rows.map((i) => one[i]),
      ),
    ).toBeLessThan(1e-12);
  });

  it("can't repeat a steady state", () => {
    const b = buildTreeFit(
      [condition([0, 0], { simulate: { kind: "steadyState" } })],
      OPTIONS,
    );
    expect(b.ok ? "" : b.rejected[0].reason).toMatch(/several rows/);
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
