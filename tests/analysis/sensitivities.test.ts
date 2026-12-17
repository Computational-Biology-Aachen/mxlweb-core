/**
 * Where the TS forward / adjoint lowering of expression step durations
 * (src/analysis/sensitivities.ts, `lowerSegment`'s `opTau`) stops: the
 * cases MxlPy runs on its Python carriers throw, naming the duration. And
 * `adjointGradient` through the roots' host-side starts against MxlPy's
 * `scenario_pullback`.
 */
import { beforeAll, describe, expect, it } from "vitest";
import type { ModelEdit, Scenario } from "../../src/analysis/index.js";
import { createAnalysisPool } from "../../src/analysis/pool.js";
import {
  rowCotangents,
  runAdjoint,
  type AdjointRunMessage,
  type AdjointRunReply,
} from "../../src/analysis/pullback.js";
import { editedModel } from "../../src/analysis/run.js";
import {
  adjointGradient,
  adjointTree,
  forwardChain,
} from "../../src/analysis/sensitivities.js";
import {
  compileModelNode,
  loadRadauNode,
} from "../../src/backends/wasm/nodeLoader.js";
import { runTree } from "../../src/backends/wasm/opTree.js";
import { runTreeAdjoint } from "../../src/backends/wasm/treeAdjoint.js";
import type { EmscriptenModule } from "../../src/backends/wasm/wasmLoader.js";
import type { WorkerPool } from "../../src/workers/workerPool.js";
import { parseExpression } from "../../src/mathml/index.js";
import { buildModel } from "./vectorSegment.js";

const base = buildModel({
  variables: { x: { rhs: "u - k * x", initial: 4 } },
  parameters: { k: 0.5, u: 0 },
  fns: {},
});
const opts = {
  modelFor: (edits: ModelEdit[]) => editedModel(base, edits, undefined),
  solver: { method: "radau5", rtol: 1e-8, atol: 1e-8 },
};
const pulse = (duration: string) => ({
  kind: "protocol" as const,
  steps: [
    { duration, set: { u: 1 } },
    { duration: 1, set: { u: 0 } },
  ],
});

describe("moving step boundaries", () => {
  it("read after an edit need MxlPy", async () => {
    const scenarios: Record<string, Scenario> = {
      s: {
        stages: [
          { simulate: { kind: "timeCourse", tEval: [0, 1] } },
          {
            edits: [{ addParameter: "m", value: 2 }],
            simulate: pulse("2 * param.k"),
          },
        ],
      },
    };
    expect(() => adjointTree(scenarios, opts)).toThrow(
      /moving step boundary "[^"]*param\.k[^"]*" is read after an edit: MxlPy/,
    );
    await expect(
      forwardChain(scenarios, "s", ["k"], {
        ...opts,
        runTree: () => Promise.reject(new Error("not run")),
      }),
    ).rejects.toThrow(/is read after an edit: MxlPy/);
  });

  it("move with θ in a forward wire, also over parameters θ doesn't name", async () => {
    const calls = await forwardChain(
      { p: { simulate: pulse("2 * param.k") } },
      "p",
      ["u"],
      {
        ...opts,
        runTree: () =>
          Promise.resolve({
            node: [],
            op: [],
            tLocal: [],
            x: [],
            p: [],
            status: [0],
            checkpoints: {},
          }),
      },
    );
    const { req } = calls[0];
    // k isn't a direction: its boundary doesn't move with θ = u
    const taus = req.opTau!.filter((t) => t >= 0);
    expect(taus).toHaveLength(2);
    for (const t of taus) expect(req.dargs.slice(t, t + 2)).toEqual([0, 0]);
  });
});

describe("adjointGradient", () => {
  // x' = u - k x: x0 = 4, or the initial assignment x0 = 8 k
  const assigned = buildModel({
    variables: { x: { rhs: "u - k * x", initial: 4 } },
    parameters: { k: 0.5, u: 0 },
    fns: {},
  });
  assigned.updateVariable("x", { value: parseExpression("8 * k") });
  const wrt = ["k", "u", "x"];
  const tEval = [0, 0.5, 1, 1.5, 2];
  const cotangent = { time: tEval, values: { x: [1, 0.5, -0.25, 2, 1.5] } };
  const simulate = { kind: "timeCourse" as const, tEval };
  // MxlPy scenario_pullback (Native Radau, rtol = atol 1e-10,
  // discrete_adjoint) of the same model, scenario and cotangents (the last
  // two also within 6e-8 of its central differences)
  const cases: Array<{
    name: string;
    assigned?: boolean;
    scenario: Scenario;
    mxlpy: number[];
  }> = [
    {
      name: "plain",
      scenario: { simulate },
      mxlpy: [-10.255222040366784, 4.031360011434111, 2.734319994282944],
    },
    {
      name: "a root setting k",
      scenario: { parameters: { k: 0.9 }, simulate },
      mxlpy: [0, 3.073777204816573, 1.983600515665084],
    },
    {
      name: "a root setting u = 2k",
      scenario: { parameters: { u: "2 * param.k" }, simulate },
      mxlpy: [-5.12761109290525, 0, 2.7343199888463356],
    },
    {
      name: "a root setting x = 3k",
      scenario: { initial: { x: "3 * param.k" }, simulate },
      mxlpy: [4.357251789989123, 4.031360000484506, 0],
    },
    {
      name: "x0 = 8k",
      assigned: true,
      scenario: { simulate },
      mxlpy: [11.619337913895576, 4.031360011434111, 2.734319994282944],
    },
    {
      name: "x0 = 8k, a root setting u",
      assigned: true,
      scenario: { parameters: { u: 0.3 }, simulate },
      mxlpy: [10.738805159671948, 0, 2.734319992388594],
    },
    {
      // x0 reads the set k, not θ_k
      name: "x0 = 8k, a root setting k",
      assigned: true,
      scenario: { parameters: { k: 0.9 }, simulate },
      mxlpy: [0, 3.0737772047648577, 1.983600515711628],
    },
    {
      // d x0 / dk passes on to u through k's value
      name: "x0 = 8k, a root setting k = 2u + 0.1",
      assigned: true,
      scenario: { parameters: { k: "2 * param.u + 0.1" }, simulate },
      mxlpy: [0, 64.61364193115007, 4.1989174401504235],
    },
  ];

  let mod: EmscriptenModule;
  beforeAll(async () => {
    mod = await loadRadauNode();
  });

  const gradientOf = async (
    scenarios: Scenario | Record<string, Scenario>,
    isAssigned = false,
  ) => {
    const named: Record<string, Scenario> =
      "simulate" in scenarios ? { s: scenarios as Scenario } : scenarios;
    const tree = adjointTree(named, {
      modelFor: (edits: ModelEdit[]) =>
        editedModel(isAssigned ? assigned : base, edits, undefined),
      solver: { method: "radau5", rtol: 1e-10, atol: 1e-10 },
    });
    const adjoint = await runTreeAdjoint(mod, tree.req, (wat) =>
      compileModelNode(wat, mod),
    );
    try {
      const rows = rowCotangents(
        tree.req,
        adjoint.result,
        tree.observables,
        tree.order.map((p) => p.node.id),
        Object.fromEntries(Object.keys(named).map((k) => [k, cotangent])),
      );
      return adjointGradient(tree, adjoint.backward(rows), wrt);
    } finally {
      adjoint.free();
    }
  };

  it.each(cases)("pulls back $name as MxlPy", async (c) => {
    const got = await gradientOf(c.scenario, c.assigned);
    // max_i |a - b| / max(max_i |b|, 1e-12)
    const err =
      Math.max(...got.map((g, i) => Math.abs(g - c.mxlpy[i]))) /
      Math.max(...c.mxlpy.map(Math.abs), 1e-12);
    expect(err).toBeLessThan(1e-6);
  });

  // values of a root's sets read the parameters and initial values before
  // them; the model's own x0 = k^2 follows the new k
  it.each([
    ["z = 2 init.x, k = 2 k", true, { z: "2 * init.x" }, { k: "2 * param.k" }],
    ["z = 2 init.x, k = 4", true, { z: "2 * init.x" }, { k: 4 }],
    ["z = k, k = 2 k", false, { z: "param.k" }, { k: "2 * param.k" }],
    ["z = 2 init.x", true, { z: "2 * init.x" }, {}],
    [
      "z = k + init.x, k and q swapped",
      true,
      { z: "param.k + init.x" },
      { k: "param.q", q: "param.k" },
    ],
  ])("pulls back a root setting %s", async (_, isAssigned, initial, set) => {
    const names = ["k", "q"];
    const theta = [1.5, 0.7];
    const time = [0, 0.5, 1];
    const weights = { x: [1, 0.5, -0.25], z: [0.7, -1, 2] };
    const runAt = async (at: number[]) => {
      const model = buildModel({
        variables: {
          x: { rhs: "-0.2 * k * x", initial: 1 },
          z: { rhs: "-0.3 * q * z", initial: 0.3 },
        },
        parameters: { k: at[0], q: at[1] },
        fns: {},
      });
      if (isAssigned) {
        model.updateVariable("x", { value: parseExpression("k * k") });
      }
      const tree = adjointTree(
        {
          s: {
            initial,
            parameters: set,
            simulate: { kind: "timeCourse", tEval: time },
          },
        },
        {
          modelFor: (edits: ModelEdit[]) =>
            editedModel(model, edits, undefined),
          solver: { method: "radau5", rtol: 1e-11, atol: 1e-13 },
        },
      );
      const adjoint = await runTreeAdjoint(mod, tree.req, (wat) =>
        compileModelNode(wat, mod),
      );
      const rows = rowCotangents(
        tree.req,
        adjoint.result,
        tree.observables,
        tree.order.map((p) => p.node.id),
        { s: { time, values: weights } },
      );
      const gradient = adjointGradient(tree, adjoint.backward(rows), names);
      adjoint.free();
      const { x } = adjoint.result;
      const loss = time.reduce(
        (sum, _t, i) =>
          sum + weights.x[i] * x[2 * i] + weights.z[i] * x[2 * i + 1],
        0,
      );
      return { gradient, loss };
    };
    const { gradient } = await runAt(theta);
    const fd: number[] = [];
    for (let r = 0; r < theta.length; r++) {
      const h = 1e-4;
      const at = (d: number) => theta.map((t, q) => (q === r ? t + d : t));
      const hi = (await runAt(at(h))).loss;
      const lo = (await runAt(at(-h))).loss;
      fd.push((hi - lo) / (2 * h));
    }
    // max |got - want| / max |want|
    const err =
      Math.max(...gradient.map((g, i) => Math.abs(g - fd[i]))) /
      Math.max(...fd.map(Math.abs));
    expect(err).toBeLessThan(1e-6);
  });

  it("takes the rows of a root's sets at the parameters before them, forward", async () => {
    // z(0) = k, and k doubles: dz(0)/dk is 1, not 2
    const model = buildModel({
      variables: { z: { rhs: "-0.3 * k * z", initial: 0.3 } },
      parameters: { k: 1.5 },
      fns: {},
    });
    const [{ result }] = await forwardChain(
      {
        s: {
          initial: { z: "param.k" },
          parameters: { k: "2 * param.k" },
          simulate: { kind: "timeCourse", tEval: [0, 1] },
        },
      },
      "s",
      ["k"],
      {
        modelFor: (edits: ModelEdit[]) => editedModel(model, edits, undefined),
        solver: { method: "radau5", rtol: 1e-11, atol: 1e-13 },
        runTree: (req) =>
          runTree(mod, req, (wat) => compileModelNode(wat, mod)),
      },
    );
    // z(t) = k exp(-0.6 k t)
    const want = [1, (1 - 0.6 * 1.5) * Math.exp(-0.6 * 1.5)];
    want.forEach((w, i) => {
      expect(Math.abs(result.rowS![i] - w) / Math.abs(w)).toBeLessThan(1e-6);
    });
  });

  it("sums the roots' pullbacks", async () => {
    const got = await gradientOf({
      a: cases[1].scenario,
      b: cases[2].scenario,
    });
    const want = cases[1].mxlpy.map((g, i) => g + cases[2].mxlpy[i]);
    got.forEach((g, i) => expect(g).toBeCloseTo(want[i], 8));
  });

  it("pulls back rows after a moving prefix in a model that reads time", async () => {
    // derived values read time directly and through another derived value
    const driven = buildModel(
      {
        variables: {
          x: { rhs: "u - k * x * (1 + sin(2 * time))", initial: 4 },
        },
        parameters: { k: 0.5, u: 0.3 },
        fns: {},
      },
      { wave: "x * sin(3 * time)", double: "2 * wave + k" },
    );
    expect(driven.buildWatDerivedDt(["wave", "double"])).toBeDefined();
    expect(
      buildModel(
        {
          variables: { x: { rhs: "sin(time)", initial: 1 } },
          parameters: {},
          fns: {},
        },
        { twice: "2 * x" },
      ).buildWatDerivedDt(["twice"]),
    ).toBeUndefined();
    const times = [1.4, 1.9, 2.7, 3.3]; // output times, after 2 k = 1
    const weights = { x: [1, -0.5, 2, 0.7], double: [0.4, 1.1, -0.8, 0.6] };
    const runAt = async (k: number, u: number) => {
      const model = driven.clone();
      model.updateParameter("k", { ...model.parameters.get("k")!, value: k });
      model.updateParameter("u", { ...model.parameters.get("u")!, value: u });
      const tree = adjointTree(
        {
          lead: {
            simulate: {
              kind: "protocol",
              steps: [{ duration: "2 * param.k", set: { u: 1 } }],
            },
          },
          after: {
            from: "lead",
            parameters: { u: "0.5 * param.k" },
            simulate: {
              kind: "timeCourse",
              tEval: times.map((t) => t - 2 * k),
            },
          },
        },
        {
          modelFor: (edits: ModelEdit[]) =>
            editedModel(model, edits, undefined),
          solver: { method: "radau5", rtol: 1e-11, atol: 1e-11 },
          derived: ["double"],
        },
      );
      return {
        tree,
        adjoint: await runTreeAdjoint(mod, tree.req, (wat) =>
          compileModelNode(wat, mod),
        ),
      };
    };
    const loss = async (k: number, u: number) => {
      const { tree, adjoint } = await runAt(k, u);
      adjoint.free();
      const { node, tLocal, x } = adjoint.result;
      const ids = tree.order.map((p) => p.node.id);
      let sum = 0;
      times.forEach((t, i) => {
        const r = node.findIndex(
          (n, j) =>
            ids[n] === "after" && Math.abs(tLocal[j] + 2 * k - t) < 1e-9,
        );
        const wave = x[r] * Math.sin(3 * tLocal[r]);
        sum += weights.x[i] * x[r] + weights.double[i] * (2 * wave + k);
      });
      return sum;
    };
    const { tree, adjoint } = await runAt(0.5, 0.3);
    const rows = rowCotangents(
      tree.req,
      adjoint.result,
      tree.observables,
      tree.order.map((p) => p.node.id),
      { after: { time: times, values: weights } },
    );
    const got = adjointGradient(tree, adjoint.backward(rows), ["k"]);
    adjoint.free();
    const h = 1e-4;
    const fd =
      ((await loss(0.5 + h, 0.3)) - (await loss(0.5 - h, 0.3))) / (2 * h);
    expect(Math.abs(got[0] - fd) / Math.abs(fd)).toBeLessThan(1e-5);
  });

  /**
   * A one-worker pool whose worker is wasmWorker.ts' `runAdjoint` branch on
   * a module of its own, in-process: messages and replies structured-cloned
   * as postMessage does.
   */
  function inProcessPool() {
    const handlers: Array<(data: unknown) => void> = [];
    let workerMod: Promise<EmscriptenModule> | undefined;
    const fake = {
      poolSize: 1,
      onMessage(h: (data: unknown) => void) {
        handlers.push(h);
        return () => {};
      },
      onError: () => () => {},
      terminate() {},
      postMessage(data: unknown) {
        const msg = structuredClone(data) as AdjointRunMessage;
        void (async () => {
          const { requestId, req, ...cot } = msg;
          let reply: AdjointRunReply;
          try {
            const m = await (workerMod ??= loadRadauNode());
            const run = await runAdjoint(m, req, cot, (wat) =>
              compileModelNode(wat, m),
            );
            reply = { requestId, ...run };
          } catch (e) {
            const err = e as Error;
            reply = {
              requestId,
              err: { message: err.message, name: err.name },
            };
          }
          const cloned = structuredClone(reply);
          handlers.forEach((h) => h(cloned));
        })();
      },
    };
    return createAnalysisPool(fake as unknown as WorkerPool);
  }

  it.each(cases)(
    "$name: runAdjoint in a worker is bit-equal to runTreeAdjoint",
    async (c) => {
      const named = { s: c.scenario };
      const tree = adjointTree(named, {
        modelFor: (edits: ModelEdit[]) =>
          editedModel(c.assigned ? assigned : base, edits, undefined),
        solver: { method: "radau5", rtol: 1e-10, atol: 1e-10 },
      });
      const cot = {
        observables: tree.observables,
        scenarioOf: tree.order.map((p) => p.node.id),
        cotangents: { s: cotangent },
      };
      const adjoint = await runTreeAdjoint(mod, tree.req, (wat) =>
        compileModelNode(wat, mod),
      );
      let want;
      try {
        const rows = rowCotangents(
          tree.req,
          adjoint.result,
          cot.observables,
          cot.scenarioOf,
          cot.cotangents,
        );
        want = { result: adjoint.result, gradient: adjoint.backward(rows) };
      } finally {
        adjoint.free();
      }
      const pool = inProcessPool();
      const got = await pool.runAdjoint(tree.req, cot);
      expect(got.gradient).toStrictEqual(want.gradient);
      expect(got.result).toStrictEqual(want.result);
      expect(adjointGradient(tree, got.gradient, wrt)).toStrictEqual(
        adjointGradient(tree, want.gradient, wrt),
      );
    },
  );

  it("rejects with the worker's error, and the worker runs on", async () => {
    const tree = adjointTree({ s: { simulate } }, opts);
    const cot = {
      observables: tree.observables,
      scenarioOf: tree.order.map((p) => p.node.id),
      cotangents: { nope: cotangent },
    };
    const pool = inProcessPool();
    await expect(pool.runAdjoint(tree.req, cot)).rejects.toThrow(
      /Cotangents of "nope", which no node outputs/,
    );
    // the tape and model handles were freed: the next run in the module works
    const ok = await pool.runAdjoint(tree.req, {
      ...cot,
      cotangents: { s: cotangent },
    });
    expect(ok.gradient.grad.length).toBe(tree.req.nWrt);
  });

  it("rejects with the failed node's error, not its missing rows", async () => {
    // x' = k x^2 from 4 blows up at t = 0.25
    const m = buildModel({
      variables: { x: { rhs: "k * x * x", initial: 4 } },
      parameters: { k: 1 },
      fns: {},
    });
    const tree = adjointTree(
      { s: { simulate: { kind: "timeCourse", tEval: [0, 2] } } },
      {
        modelFor: (edits: ModelEdit[]) => editedModel(m, edits, undefined),
        solver: { method: "radau5", rtol: 1e-8, atol: 1e-8 },
      },
    );
    const failed = inProcessPool().runAdjoint(tree.req, {
      observables: tree.observables,
      scenarioOf: tree.order.map((p) => p.node.id),
      cotangents: { s: { time: [2], values: { x: [1] } } },
    });
    await expect(failed).rejects.toMatchObject({
      name: "AdjointNodeFailedError",
      message: expect.stringContaining("node 0"),
    });
  });

  it("refuses an unknown name", () => {
    const tree = adjointTree({ s: { simulate } }, opts);
    expect(() =>
      adjointGradient(tree, { grad: [], rootLambda: [] }, ["nope"]),
    ).toThrow(/"nope" is neither a parameter nor a variable/);
  });
});
