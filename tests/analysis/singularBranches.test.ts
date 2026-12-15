/**
 * Adjoints of models that are singular where a guard keeps the singular
 * branch from being taken: an empty pool's fractions, `s > 0 ? a / s : 0`.
 */
import {
  Add,
  Divide,
  GreaterThan,
  Minus,
  Mul,
  Name,
  Num,
  Piecewise,
  Pow,
} from "../../src/mathml/index.js";
import { describe, expect, it } from "vitest";
import { runAdjoint } from "../../src/analysis/pullback.js";
import { editedModel } from "../../src/analysis/run.js";
import {
  adjointGradient,
  adjointTree,
} from "../../src/analysis/sensitivities.js";
import {
  compileModelNode,
  loadRadauNode,
} from "../../src/backends/wasm/nodeLoader.js";
import { OdeModelBuilder } from "../../src/index.js";

const n = (name: string) => new Name(name);

/** x decays by k, and gains v · y / pool where there's a pool. */
function pooled(named: boolean, pool: number): OdeModelBuilder {
  const gain = new Divide([new Mul([n("v"), n("y")]), n("pool")]);
  const guarded = new Piecewise([
    named ? n("gain") : gain,
    new GreaterThan([n("pool"), new Num(0)]),
    new Num(0),
  ]);
  const m = new OdeModelBuilder();
  for (const [k, value] of Object.entries({ k: 0.5, v: 2, pool, h: 3 })) {
    m.addParameter(k, { value });
  }
  m.addVariable("x", { value: 1 });
  m.addVariable("y", { value: 0 });
  if (named) m.addAssignment("gain", { fn: gain });
  m.addAssignment("used", { fn: guarded });
  m.setDifferential(
    "x",
    new Add([
      new Minus([new Mul([n("k"), n("x")])]),
      n("used"),
      new Pow(n("y"), n("h")),
    ]),
  );
  m.setDifferential("y", new Mul([n("pool"), new Minus([n("y")])]));
  return m;
}

async function gradient(model: OdeModelBuilder) {
  const tree = adjointTree(
    { s: { simulate: { kind: "timeCourse", tEval: [0, 2] } } },
    {
      modelFor: (edits) => editedModel(model, edits, undefined),
      solver: { method: "radau5", rtol: 1e-10, atol: 1e-10 },
    },
  );
  const mod = await loadRadauNode();
  const { gradient } = await runAdjoint(
    mod,
    tree.req,
    {
      observables: tree.observables,
      scenarioOf: tree.order.map((p) => p.node.id),
      cotangents: { s: { time: [2], values: { x: [1] } } },
    },
    (wat) => compileModelNode(wat, mod),
  );
  return adjointGradient(tree, gradient, ["k", "v", "h", "pool", "x"]);
}

describe("adjoints around singular branches", () => {
  it.each([
    ["inline", false],
    ["as a named assignment", true],
  ])("an empty pool's guarded fraction, %s", async (_, named) => {
    // x = exp(-k t): d/dk = -t exp(-k t), d/dx0 = exp(-k t)
    const g = Object.values(await gradient(pooled(named, 0)));
    const want = [-2 * Math.exp(-1), 0, 0, 0, Math.exp(-1)];
    g.forEach((v, i) => expect(v).toBeCloseTo(want[i], 8));
    const taken = Object.values(await gradient(pooled(named, 1)));
    // dx/dv is 0 as y stays 0, dx/dk and dx/dx0 are as before
    const same = [0, 1, 4];
    same.forEach((i) => expect(taken[i]).toBeCloseTo(want[i], 8));
    taken.forEach((v) => expect(Number.isFinite(v)).toBe(true));
  });
});

describe("the WAT compiler", () => {
  it("encodes a module too large for a call's arguments", async () => {
    const mod = await loadRadauNode();
    const body = "(drop (f64.const 1.5))".repeat(60_000); // 600 kB of code
    const wat = `(module (import "env" "memory" (memory 1)) (func (export "fcn") ${body}))`;
    const instance = await compileModelNode(wat, mod);
    expect(instance.exports.fcn).toBeDefined();
  }, 60_000);
});
