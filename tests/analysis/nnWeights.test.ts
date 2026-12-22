/**
 * The analysis engine binds an NN block's weights and biases itself
 * (`ModelBuilderBase.nnWeights`): a model with a block gives what the same
 * model gives with its weights turned into ordinary parameters, and its
 * weights are θ only where asked for.
 */
import { beforeAll, describe, expect, it } from "vitest";
import {
  adjointGradient,
  adjointTree,
  buildTreeFit,
  type ModelEdit,
  runValidation,
  type Scenario,
  type Validation,
  wasmExecutor,
} from "../../src/analysis/index.js";
import { runAdjoint } from "../../src/analysis/pullback.js";
import { editedModel } from "../../src/analysis/run.js";
import { forwardChain } from "../../src/analysis/sensitivities.js";
import {
  compileModelNode,
  loadRadauNode,
} from "../../src/backends/wasm/nodeLoader.js";
import { runTree } from "../../src/backends/wasm/opTree.js";
import type { EmscriptenModule } from "../../src/backends/wasm/wasmLoader.js";
import { KineticModelBuilder } from "../../src/kineticModelBuilder.js";
import { Minus, Mul, Name, Num } from "../../src/mathml/index.js";
import { additiveMechanism, softplusActivation } from "../../src/nnBlock.js";

/** L -> x -> y ->, with a block adding to dx/dt. */
function initModel(): KineticModelBuilder {
  return new KineticModelBuilder()
    .addParameter("L", { value: 1 })
    .addParameter("k", { value: 0.5 })
    .addVariable("x", { value: 0.3 })
    .addVariable("y", { value: 2 })
    .addReaction("influx", {
      fn: new Name("L"),
      stoichiometry: [{ name: "x", value: new Num(1) }],
    })
    .addReaction("conv", {
      fn: new Mul([new Name("k"), new Name("x")]),
      stoichiometry: [
        { name: "x", value: new Minus([new Num(1)]) },
        { name: "y", value: new Num(1) },
      ],
    })
    .addReaction("out", {
      fn: new Mul([new Num(0.5), new Name("y")]),
      stoichiometry: [{ name: "y", value: new Minus([new Num(1)]) }],
    })
    .addNNBlock("corr", {
      inputs: ["x", "y"],
      layers: [
        { type: "dense", width: 2, activation: softplusActivation() },
        { type: "dense", width: 1 },
      ],
      seed: 1,
      targetKind: "variable",
      targets: ["x"],
      trained: true,
      scale: 0.1,
      mechanism: additiveMechanism(),
    });
}

const WEIGHT = "corr_w0_0_0";
const BIAS = "corr_b1_0";

/** `model` with its weights as ordinary parameters. */
function asParameters(model: KineticModelBuilder): KineticModelBuilder {
  const copy = model.clone();
  for (const [name, value] of copy.nnWeights) {
    copy.parameters.set(name, { value });
  }
  copy.nnWeights.clear();
  return copy;
}

const tEval = [0, 0.5, 1, 2, 4];
const simulate = { kind: "timeCourse" as const, tEval };
const scenarios: Record<string, Scenario> = {
  plain: { simulate },
  setsWeight: {
    parameters: { [WEIGHT]: `2 * param.${WEIGHT}`, k: `param.${BIAS} + 0.7` },
    simulate,
  },
  continued: { from: "setsWeight", simulate },
  protocol: {
    simulate: {
      kind: "protocol",
      steps: [
        { duration: 1, set: { L: 2 } },
        { duration: 2, set: { [BIAS]: 0.4 } },
      ],
      pointsPerStep: 4,
    },
  },
  steady: { simulate: { kind: "steadyState" } },
  edited: {
    stages: [
      { simulate },
      { edits: [{ addParameter: "extra", value: 3 }], simulate },
      { edits: [{ clampVariable: "y", to: 1.5 }], simulate },
      { simulate },
    ],
  },
  editsWeights: {
    edits: [
      { addParameter: WEIGHT, value: 0.9 },
      { parameterToAssignment: BIAS, to: "0.2 * k" },
    ],
    simulate,
  },
};

let mod: EmscriptenModule;
beforeAll(async () => {
  mod = await loadRadauNode();
});
const compile = (wat: string) => compileModelNode(wat, mod);

/** max |a - b| / max |b|, 0 where they are equal */
const relative = (a: number[], b: number[]) => {
  const err = Math.max(...a.map((v, i) => Math.abs(v - b[i])));
  return err === 0 ? 0 : err / Math.max(...b.map(Math.abs));
};

/** Every column of `scenario`'s values in `spec`, by name. */
async function columns(
  model: KineticModelBuilder,
  spec: Partial<Validation>,
  names: string[],
) {
  const result = await runValidation(
    { id: "t", title: "", plots: [], ...spec },
    model,
    wasmExecutor((req) => runTree(mod, req, compile)),
  );
  return names.map((n) => result.column(n));
}

describe("NN weights in the analysis engine", () => {
  it.each(Object.keys(scenarios))(
    "gives the values of weights as parameters: %s",
    async (id) => {
      const chain = id === "continued" ? ["setsWeight", id] : [id];
      const spec = {
        returnRhs: true,
        scenarios: Object.fromEntries(chain.map((k) => [k, scenarios[k]])),
      };
      const names = ["time", "x", "conv", "ddt.x"].map((c) => `${id}.${c}`);
      const model = initModel();
      const got = await columns(model, spec, names);
      const want = await columns(asParameters(initModel()), spec, names);
      got.forEach((col, i) => {
        expect(col).toHaveLength(want[i].length);
        expect(col.every(Number.isFinite)).toBe(true);
        expect(relative(col, want[i])).toBeLessThan(1e-12);
      });
      // the caller's model keeps its weights where they were
      expect([...model.nnWeights]).toEqual([...initModel().nnWeights]);
      expect(model.getParameterNames()).toEqual(["L", "k", "corr_scale"]);
    },
  );

  it("starts from initial values that read a weight", async () => {
    const make = () =>
      initModel()
        .addAssignment("w2", { fn: new Mul([new Num(2), new Name(WEIGHT)]) })
        .updateVariable("y", { value: new Name("w2") });
    const spec = {
      scenarios: {
        a: { simulate },
        b: { parameters: { [WEIGHT]: 0.25 }, simulate },
      },
    };
    const names = ["a.y", "b.y"];
    const model = make() as KineticModelBuilder;
    const got = await columns(model, spec, names);
    const want = await columns(asParameters(model), spec, names);
    expect(got[0][0]).toBe(2 * model.nnWeights.get(WEIGHT)!);
    expect(got[1][0]).toBe(0.5);
    got.forEach((c, i) => expect(relative(c, want[i])).toBeLessThan(1e-12));
  });

  it("gives the MCA and stability tables of weights as parameters", async () => {
    const wrt = ["k", WEIGHT];
    const spec: Partial<Validation> = {
      mca: {
        elasticity: {
          type: "parameterElasticities",
          wrt: ["k"],
          outputs: ["conv"],
          set: { [WEIGHT]: 0.8 },
          at: "steadyState",
        },
        response: { type: "responseCoefficients", wrt, outputs: ["x"] },
      },
      stability: { jac: {} },
    };
    const names = ["elasticity.conv", "response.x", "jac.real"];
    const got = await columns(initModel(), spec, names);
    const want = await columns(asParameters(initModel()), spec, names);
    expect(got[1]).toHaveLength(2);
    got.forEach((c, i) => expect(relative(c, want[i])).toBeLessThan(1e-9));
  });

  const optionsFor = (model: KineticModelBuilder) => ({
    modelFor: (edits: ModelEdit[]) => editedModel(model, edits, undefined),
    solver: { method: "radau5", rtol: 1e-10, atol: 1e-10 },
    derived: ["conv"],
  });

  const pullback = async (
    model: KineticModelBuilder,
    run: Scenario,
    time: number[],
    wrt: string[],
    treeWrt?: string[],
  ) => {
    const tree = adjointTree(
      { run },
      { ...optionsFor(model), ...(treeWrt ? { wrt: treeWrt } : {}) },
    );
    const { gradient } = await runAdjoint(
      mod,
      tree.req,
      {
        observables: tree.observables,
        scenarioOf: tree.order.map((p) => p.node.id),
        cotangents: {
          run: { time, values: { x: time.map(() => 1), conv: [2] } },
        },
      },
      compile,
    );
    return { tree, grad: adjointGradient(tree, gradient, wrt) };
  };

  it.each<[string, Scenario, number]>([
    ["a time course", { simulate: { ...simulate, tEval: [4] } }, 4],
    ["a steady state", scenarios.steady, NaN],
    [
      "an added parameter",
      {
        edits: [{ addParameter: "extra", value: 3 }],
        parameters: { k: `param.${BIAS} + 0.7` },
        simulate: { ...simulate, tEval: [4] },
      },
      4,
    ],
  ])("pulls %s back as with weights as parameters", async (_, run, t) => {
    const wrt = ["L", "k", "corr_scale", "x", WEIGHT, BIAS];
    const { grad: got } = await pullback(initModel(), run, [t], wrt);
    const { grad: want } = await pullback(
      asParameters(initModel()),
      run,
      [t],
      wrt,
    );
    expect(got).toHaveLength(wrt.length);
    expect(Math.abs(got[4])).toBeGreaterThan(0);
    expect(relative(got, want)).toBeLessThan(1e-12);
  });

  const addedParameter: Scenario = {
    edits: [{ addParameter: "extra", value: 3 }],
    parameters: { k: `param.${BIAS} + 0.7` },
    simulate: { ...simulate, tEval: [4] },
  };

  it.each<[string, Scenario, number, string[]]>([
    [
      "a time course",
      { simulate: { ...simulate, tEval: [4] } },
      4,
      ["L", BIAS],
    ],
    ["a steady state", scenarios.steady, NaN, ["L", BIAS]],
    // the root sets k from the bias: k's cotangent reaches it
    ["a root set", addedParameter, 4, ["L", BIAS, "k"]],
  ])(
    "an adjoint tree over wrt pulls %s back as the full one",
    async (_, run, t, theta) => {
      const wrt = ["L", "x", BIAS];
      const full = await pullback(initModel(), run, [t], wrt);
      const got = await pullback(initModel(), run, [t], wrt, wrt);
      expect(got.tree.req.theta).toEqual(theta.toSorted().map((k) => `0:${k}`));
      expect(full.tree.req.nWrt).toBeGreaterThan(got.tree.req.nWrt!);
      expect(Math.abs(got.grad[2])).toBeGreaterThan(0);
      expect(relative(got.grad, full.grad)).toBeLessThan(1e-12);
    },
  );

  it("an adjoint tree over initial values alone has an empty θ", async () => {
    const run = { simulate: { ...simulate, tEval: [4] } };
    const full = await pullback(initModel(), run, [4], ["x", "y"]);
    const got = await pullback(initModel(), run, [4], ["x", "y"], ["x", "y"]);
    expect(got.tree.req.theta).toEqual([]);
    expect(relative(got.grad, full.grad)).toBeLessThan(1e-12);
  });

  it("an adjoint tree over wrt refuses other names", async () => {
    const run = { simulate: { ...simulate, tEval: [4] } };
    await expect(pullback(initModel(), run, [4], ["k"], ["L"])).rejects.toThrow(
      `"k" isn't in the adjoint tree's wrt`,
    );
    expect(() =>
      adjointTree({ run }, { ...optionsFor(initModel()), wrt: ["nope"] }),
    ).toThrow(`"nope" is neither a parameter nor a variable`);
  });

  it("gives forward sensitivities over the names asked for only", async () => {
    const forward = async (model: KineticModelBuilder, wrt: string[]) => {
      const calls = await forwardChain({ run: { simulate } }, "run", wrt, {
        ...optionsFor(model),
        runTree: (req) => runTree(mod, req, compile),
      });
      return calls[0];
    };
    const wrt = ["k", WEIGHT];
    const got = await forward(initModel(), wrt);
    const want = await forward(asParameters(initModel()), wrt);
    expect(relative(got.result.rowS!, want.result.rowS!)).toBeLessThan(1e-12);

    const plain = await forward(initModel(), ["k"]);
    expect(plain.req.nWrt).toBe(1);
    // k is the only parameter direction compiled
    expect(plain.req.models[0].sens!.dirPar).toEqual([1]);
    expect(plain.result.rowS).toHaveLength(tEval.length * 2);
  });

  it("still refuses a tree fit of a model with NN blocks", () => {
    const built = buildTreeFit(
      [
        {
          model: initModel(),
          scenario: "plain",
          scenarios,
          data: { time: [1], values: { x: [1] } },
        },
      ],
      { theta: ["k"] },
    );
    expect(built).toMatchObject({
      ok: false,
      rejected: [{ reason: "the model has NN blocks" }],
    });
  });
});
