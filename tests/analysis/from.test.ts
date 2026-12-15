/**
 * `from` continuations (mxl-schemas ADR 0016), the host's splitting and the
 * expression step durations, on the wasm executor.
 */
import { beforeAll, describe, expect, it } from "vitest";
import {
  bindDurations,
  durationReads,
  type Executor,
  lower,
  runValidation,
  type Segment,
  type Scenario,
  type Validation,
  wasmExecutor,
} from "../../src/analysis/index.js";
import {
  compileModelNode,
  loadRadauNode,
} from "../../src/backends/wasm/nodeLoader.js";
import { runTree } from "../../src/backends/wasm/opTree.js";
import type { EmscriptenModule } from "../../src/backends/wasm/wasmLoader.js";
import { KineticModelBuilder } from "../../src/kineticModelBuilder.js";
import { Minus, Mul, Name, Num } from "../../src/mathml/index.js";

/** x' = L - k x, y' = k x - y / 2: steady state x = L / k, y = 2 L. */
function initModel(): KineticModelBuilder {
  return new KineticModelBuilder()
    .addParameter("L", { value: 1 })
    .addParameter("k", { value: 0.5 })
    .addParameter("tau", { value: 2 })
    .addVariable("x", { value: 0 })
    .addVariable("y", { value: new Mul([new Num(2), new Name("L")]) })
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
    });
}

const grid = (from: number, to: number, n: number) =>
  Array.from({ length: n }, (_, i) => from + ((to - from) * i) / (n - 1));

let mod: EmscriptenModule;
beforeAll(async () => {
  mod = await loadRadauNode();
});

/** The executor, counting its segments. */
function counting(make: () => Executor) {
  const segments: Segment[] = [];
  const inner = make();
  return {
    segments,
    executor: {
      run: (s: Segment) => (segments.push(s), inner.run(s)),
    } as Executor,
  };
}

const executors: Record<string, () => Executor> = {
  wasm: () =>
    wasmExecutor((req) =>
      runTree(mod, req, (wat) => compileModelNode(wat, mod)),
    ),
};

const plots: Validation["plots"] = [];

describe("lowering", () => {
  it("makes a scenario with `from` a child of the one it continues", () => {
    const roots = lower({
      a: { simulate: { kind: "timeCourse", tEval: [0, 1] } },
      b: { from: "a", parameters: { k: 2 } },
    });
    expect(roots.map((r) => r.id)).toEqual(["a"]);
    expect(roots[0].children.map((c) => c.id)).toEqual(["b"]);
    expect(roots[0].children[0].ops.map((o) => o.op)).toEqual([
      "set",
      "emitState",
    ]);
  });

  it("refuses cycles and edits across `from`", () => {
    expect(() => lower({ a: { from: "b" }, b: { from: "a" } })).toThrow(
      /cycle/,
    );
    expect(() =>
      lower({ a: {}, b: { from: "a", edits: [{ removeReaction: "out" }] } }),
    ).toThrow(/can't have edits/);
  });
});

describe("expression step durations", () => {
  const sim = (duration: number | string): Scenario["simulate"] => ({
    kind: "protocol",
    steps: [
      typeof duration === "number"
        ? { duration, set: { L: 2 } }
        : { duration, set: { L: 2 } },
    ],
  });

  it("are evaluated at the model's parameter values", () => {
    const { scenarios } = bindDurations(
      { a: { simulate: sim("2 * param.tau") } },
      (id) => (id === "tau" ? 2 : undefined),
    );
    expect(scenarios.a.simulate).toEqual({
      kind: "protocol",
      steps: [{ duration: 4, durationExpr: "2 * param.tau", set: { L: 2 } }],
    });
    // binding again re-evaluates the kept expression
    const again = bindDurations(scenarios, (id) =>
      id === "tau" ? 3 : undefined,
    );
    expect(again.scenarios.a.simulate).toEqual({
      kind: "protocol",
      steps: [{ duration: 6, durationExpr: "2 * param.tau", set: { L: 2 } }],
    });
  });

  it("can't read a parameter the scenario chain sets", () => {
    const value = () => 2;
    expect(() =>
      bindDurations(
        {
          a: { parameters: { tau: 3 } },
          b: { from: "a", simulate: sim("param.tau") },
        },
        value,
      ),
    ).toThrow(/which its scenario sets/);
  });

  it("names the parameters step durations read", () => {
    expect([
      ...durationReads(
        {
          a: { simulate: sim("2 * param.tau + param.k") },
          b: { pre: [sim("init.x")!] },
          c: {},
        },
        sim("param.d")!,
      ),
    ]).toEqual(["tau", "k", "d"]);
  });
});

describe.each(Object.keys(executors))("%s executor", (backend) => {
  it("continues from the final state, as the same protocol in one run", async () => {
    const { segments, executor } = counting(executors[backend]);
    const validation: Validation = {
      id: "from",
      title: "",
      plots,
      scenarios: {
        prefix: { simulate: { kind: "timeCourse", tEval: grid(0, 10, 11) } },
        light: {
          from: "prefix",
          parameters: { L: 2 },
          simulate: { kind: "timeCourse", tEval: grid(0, 5, 6) },
        },
        bolus: {
          from: "prefix",
          initial: { x: "init.x * 2" },
          simulate: { kind: "timeCourse", tEval: grid(0, 5, 6) },
        },
        whole: {
          simulate: {
            kind: "protocol",
            steps: [
              { duration: 10, set: {} },
              { duration: 5, set: { L: 2 } },
            ],
            tEval: grid(0, 15, 16),
          },
        },
      },
    };
    const result = await runValidation(validation, initModel(), executor);
    expect(result.column("light.time")).toEqual(grid(10, 15, 6));
    const whole = result.column("whole.x").slice(10);
    result
      .column("light.x")
      .forEach((v, i) => expect(v).toBeCloseTo(whole[i], 6));
    expect(result.column("bolus.x")[0]).toBeCloseTo(
      2 * result.column("prefix.x")[10],
      10,
    );
    // one call: the roots prefix and whole, the prefix's two children once each
    expect(segments).toHaveLength(1);
    expect(segments[0].roots).toHaveLength(2);
    expect(segments[0].nodes.map((n) => n.parent)).toEqual([-1, 0, 0, -1]);
  });

  it("runs a protocol whose step duration reads a parameter", async () => {
    const result = await runValidation(
      {
        id: "tau",
        title: "",
        plots,
        scenarios: {
          a: {
            simulate: {
              kind: "protocol",
              steps: [{ duration: "param.tau * 3", set: { L: 2 } }],
              pointsPerStep: 3,
            },
          },
        },
      },
      initModel(),
      executors[backend](),
    );
    expect(result.column("a.time")).toEqual([0, 2, 4, 6]);
  });

  it("records a pure prefix as one row at its offset", async () => {
    const result = await runValidation(
      {
        id: "pure",
        title: "",
        plots,
        scenarios: {
          run: { simulate: { kind: "timeCourse", tEval: [0, 2] } },
          state: { from: "run", parameters: { k: "param.k * 2" } },
        },
      },
      initModel(),
      executors[backend](),
    );
    expect(result.column("state.time")).toEqual([2]);
    expect(result.column("state.x")).toEqual([result.column("run.x")[1]]);
  });

  it("switches structure at edits below a root, mapping the state by name", async () => {
    const { segments, executor } = counting(executors[backend]);
    const result = await runValidation(
      {
        id: "split",
        title: "",
        plots,
        scenarios: {
          chain: {
            stages: [
              { simulate: { kind: "timeCourse", tEval: [0, 1, 2] } },
              {
                edits: [{ clampVariable: "x", to: 1 }],
                simulate: { kind: "timeCourse", tEval: [0, 1, 2] },
              },
            ],
          },
          after: {
            from: "chain",
            simulate: { kind: "timeCourse", tEval: [0, 1] },
          },
        },
      },
      initModel(),
      executor,
    );
    // one call over both structures: unedited, clamped (and `after` on the clamped one)
    expect(segments).toHaveLength(1);
    expect(segments[0].models).toHaveLength(2);
    expect(segments[0].nodes.map((n) => n.model)).toEqual([0, 1]);
    expect(segments[0].nodes[0].ops.filter((o) => o.op === "switch")).toEqual([
      { op: "switch", model: 1, srcX: [1], srcP: [0, 1, 2, -1], defaults: [1] },
    ]);
    expect(result.column("chain.time")).toEqual([0, 1, 2, 3, 4]);
    expect(result.column("chain.x").slice(3).every(Number.isNaN)).toBe(true);
    expect(result.column("after.time")).toEqual([4, 5]);
  });

  it("fails the continuations of a failed scenario", async () => {
    const run = (allowFailure: boolean) =>
      runValidation(
        {
          id: "fail",
          title: "",
          plots,
          scenarios: {
            never: {
              edits: [{ removeReaction: "out" }],
              simulate: { kind: "steadyState" },
              allowFailure: true,
            },
            child: { from: "never", parameters: { L: 2 }, allowFailure },
          },
        },
        initModel(),
        executors[backend](),
      );
    const result = await run(true);
    expect(result.column("never.y").every(Number.isNaN)).toBe(true);
    expect(result.column("child.y").every(Number.isNaN)).toBe(true);
    await expect(run(false)).rejects.toThrow(
      /child: it continues from "never"/,
    );
  });
});
