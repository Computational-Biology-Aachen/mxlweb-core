/**
 * A sweep's points differ in values only: the engine compiles its model once
 * and evaluates every point with it, as each point alone would.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  type Executor,
  type ModelEdit,
  runValidation,
  type Scan,
  type Segment,
} from "../../src/analysis/index.js";
import { KineticModelBuilder } from "../../src/kineticModelBuilder.js";
import { Add, Divide, Mul, Name, Num } from "../../src/mathml/index.js";
import { SteadyStateModelBuilder } from "../../src/steadyStateModelBuilder.js";

/** v = Vmax S / (Km + S), w = 2 v. */
function initModel(): SteadyStateModelBuilder {
  return new SteadyStateModelBuilder()
    .addParameter("S", { value: 1 })
    .addParameter("Vmax", { value: 2 })
    .addParameter("Km", { value: 0.5 })
    .addAssignment("v", {
      fn: new Divide([
        new Mul([new Name("Vmax"), new Name("S")]),
        new Add([new Name("Km"), new Name("S")]),
      ]),
    })
    .addAssignment("w", { fn: new Mul([new Num(2), new Name("v")]) });
}

const noExecutor: Executor = {
  run() {
    throw new Error("A steady-state model doesn't integrate");
  },
};
const values = Array.from({ length: 12 }, (_, i) => i / 2);

const sweep = (scan: Partial<Scan>) =>
  runValidation(
    {
      id: "t",
      title: "",
      plots: [],
      scans: {
        scan: {
          over: { S: values },
          columns: ["v", "w"],
          simulate: { kind: "steadyState" },
          ...scan,
        },
      },
    },
    initModel(),
    noExecutor,
  );

const michaelis = (s: number, vmax = 2, km = 0.5) => (vmax * s) / (km + s);

describe("a steady-state model's sweep", () => {
  afterEach(() => vi.restoreAllMocks());

  it("compiles the model once and gives each point's own values", async () => {
    const compiled = vi.spyOn(
      SteadyStateModelBuilder.prototype,
      "buildJsDerived",
    );
    const all = await sweep({});
    expect(compiled).toHaveBeenCalledTimes(1);
    const v = all.column("scan.v");
    expect(v).toEqual(values.map((s) => michaelis(s)));
    expect(all.column("scan.w")).toEqual(v.map((x) => 2 * x));
    for (const [i, s] of values.entries()) {
      const one = await sweep({ over: { S: [s] }, x: [s] });
      expect(one.column("scan.v")).toEqual([v[i]]);
    }
  });

  it("compiles once per edit list", async () => {
    const compiled = vi.spyOn(
      SteadyStateModelBuilder.prototype,
      "buildJsDerived",
    );
    const at = (edits?: ModelEdit[], S = 3) => ({
      parameters: { S, Vmax: "2 * param.Vmax" },
      ...(edits ? { edits } : {}),
    });
    const km: ModelEdit[] = [{ parameterToAssignment: "Km", to: "S / 2" }];
    const result = await runValidation(
      {
        id: "t",
        title: "",
        plots: [],
        simulate: { kind: "steadyState" },
        scenarios: {
          a: at(),
          b: at(km),
          c: at(undefined, 5),
          d: at(km, 5),
          // the edit's value wins over the scenario's, as without the cache
          e: at([{ addParameter: "Vmax", value: 7 }]),
          f: at([{ addParameter: "Vmax", value: 8 }]),
        },
      },
      initModel(),
      noExecutor,
    );
    expect(compiled).toHaveBeenCalledTimes(4);
    expect(["a", "b", "c", "d", "e", "f"].map((k) => result.value(`${k}.v`)))
      // prettier-ignore
      .toEqual([
        [michaelis(3, 4)],
        [michaelis(3, 4, 1.5)],
        [michaelis(5, 4)],
        [michaelis(5, 4, 2.5)],
        [michaelis(3, 7)],
        [michaelis(3, 8)],
      ]);
  });
});

describe("an ODE model's sweep", () => {
  afterEach(() => vi.restoreAllMocks());

  /** The segments a sweep of k runs, and its calls of `resolveInitialValues`. */
  const rootsOf = async (x0: number | Name, n: number) => {
    const model = new KineticModelBuilder()
      .addParameter("k", { value: 1 })
      .addVariable("x", { value: x0 })
      .addReaction("v", {
        fn: new Mul([new Name("k"), new Name("x")]),
        stoichiometry: [{ name: "x", value: new Num(-1) }],
      });
    const resolved = vi.spyOn(
      KineticModelBuilder.prototype,
      "resolveInitialValues",
    );
    const segments: Segment[] = [];
    await runValidation(
      {
        id: "t",
        title: "",
        plots: [],
        scans: {
          scan: {
            over: { k: values.slice(0, n) },
            x: values.slice(0, n),
            columns: [],
            simulate: { kind: "steadyState" },
            allowFailure: true,
          },
        },
      },
      model,
      {
        run(segment) {
          segments.push(segment);
          return Promise.resolve({
            rows: [],
            status: segment.nodes.map(() => -1),
            messages: segment.nodes.map(() => "not run"),
            checkpoints: new Map(),
          });
        },
      },
    );
    const calls = resolved.mock.calls.length;
    resolved.mockRestore();
    return { roots: segments.flatMap((s) => s.roots), calls };
  };

  it("resolves plain initial values once, not per point", async () => {
    const few = await rootsOf(4, 2);
    const many = await rootsOf(4, 12);
    expect(many.calls - few.calls).toBe(0);
    expect(many.roots.map((r) => r.x)).toEqual(values.map(() => [4]));
    expect(many.roots.map((r) => r.p)).toEqual(values.map((k) => [k]));
  });

  it("still follows the swept parameter in initial assignments", async () => {
    const { roots } = await rootsOf(new Name("k"), 12);
    expect(roots.map((r) => r.x)).toEqual(values.map((k) => [k]));
  });
});
