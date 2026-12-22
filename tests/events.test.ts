/** `addEvent`: its checks, the lowering to the C solvers' roots, and `simulate` with events. */
import { beforeAll, describe, expect, it } from "vitest";
import {
  compileModelNode,
  loadRadauNode,
} from "../src/backends/wasm/nodeLoader.js";
import { simulate } from "../src/backends/wasm/simulate.js";
import type { EmscriptenModule } from "../src/backends/wasm/wasmLoader.js";
import type { ModelEvent } from "../src/events.js";
import type { SimulationRequest } from "../src/index.js";
import { KineticModelBuilder } from "../src/kineticModelBuilder.js";
import {
  And,
  type Base,
  Floor,
  GreaterThan,
  LessThan,
  Minus,
  Mul,
  Name,
  Num,
  Or,
  parseExpression as e,
} from "../src/mathml/index.js";
import type { ModelBuilderBase } from "../src/modelBuilderBase.js";
import { OdeModelBuilder } from "../src/odeModelBuilder.js";
import { SteadyStateModelBuilder } from "../src/steadyStateModelBuilder.js";

/** x' = -k x, x0 = 2. */
const decay = () =>
  new KineticModelBuilder()
    .addParameter("k", { value: 0.5 })
    .addParameter("dose", { value: 3 })
    .addVariable("x", { value: 2 })
    .addAssignment("double", { fn: e("2 * x") })
    .addReaction("v", {
      fn: e("k * x"),
      stoichiometry: [{ name: "x", value: new Num(-1) }],
    });
const doseAt = (t: Base): ModelEvent => ({
  trigger: new Minus([new Name("time"), t]),
  assignments: { x: e("x + dose") },
});

describe("addEvent", () => {
  it("refuses taken ids, unknown names and derived targets", () => {
    const m = decay().addEvent("dosing", doseAt(new Num(1)));
    expect(() => m.addEvent("dosing", doseAt(new Num(2)))).toThrow(/taken/);
    expect(() =>
      m.addTerm("dosing", {
        target: "v",
        targetKind: "reaction",
        fn: new Num(1),
        mechanism: new Num(1),
      }),
    ).toThrow(/taken/);
    expect(() => m.updateEvent("other", doseAt(new Num(2)))).toThrow(
      /no event/,
    );
    expect(() =>
      decay().addEvent("late", { ...doseAt(new Num(1)), delay: -1 }),
    ).toThrow(/delay must be finite and not negative/);

    const lowered = (event: Partial<ModelEvent>) =>
      decay()
        .addEvent("ev", { ...doseAt(new Num(1)), ...event })
        .buildWatEvents();
    expect(() => lowered({ assignments: { y: new Num(1) } })).toThrow(
      /"ev" assigns "y", which is not a variable or parameter/,
    );
    expect(() => lowered({ assignments: { double: new Num(1) } })).toThrow(
      /"ev" assigns "double", which is a derived value/,
    );
    expect(() => lowered({ trigger: e("time - t1") })).toThrow(
      /"ev" reads unknown name "t1"/,
    );
  });

  it("is refused by a steady-state model", () => {
    const m = new SteadyStateModelBuilder().addParameter("k", { value: 1 });
    expect(() => m.addEvent("ev", doseAt(new Num(1)))).toThrow(
      /a steady-state model has no events/,
    );
  });

  it("is copied by clone", () => {
    const m = decay().addEvent("dosing", doseAt(new Num(1)));
    const copy = m.clone();
    copy.removeEvent("dosing");
    expect([...m.events.keys()]).toEqual(["dosing"]);
    expect(copy.buildWatEvents()).toBeUndefined();
  });
});

describe("the lowered triggers", () => {
  const tables = (trigger: Base) => {
    const wire = decay()
      .addEvent("ev", { trigger, assignments: { x: new Num(1) } })
      .buildWatEvents()!;
    return wire.rootFlags;
  };
  const time = new Name("time");
  const x = new Name("x");

  it("have a root per relation, exact where affine in time", () => {
    expect(tables(e("time - 2 * dose"))).toEqual([1]);
    expect(tables(e("time * time - 2"))).toEqual([0]);
    expect(tables(e("double - 3"))).toEqual([0]);
    expect(tables(new Floor(time))).toEqual([2]);
    expect(
      tables(
        new Or([
          new And([
            new GreaterThan([time, new Num(1)]),
            new LessThan([x, new Num(1)]),
          ]),
          new GreaterThan([time, new Name("dose")]),
          // reads neither the state nor time
          new GreaterThan([new Name("k"), new Num(1)]),
        ]),
      ),
    ).toEqual([1, 0, 1]);
    // a chained relation: one per pair
    expect(tables(new LessThan([new Num(1), time, new Num(2)]))).toEqual([
      1, 1,
    ]);
  });

  it("have no derivative as a step in the state", () => {
    const m = decay().addEvent("ev", {
      trigger: new Minus([new Floor(x), new Num(1)]),
      assignments: { x: new Num(5) },
    });
    expect(m.buildWatEvents()).toBeDefined();
    expect(() => m.buildWatEvents({ gradients: true })).toThrow(
      /"ev" are steps in the state or a parameter/,
    );
  });
});

describe("simulate with events", () => {
  let mod: EmscriptenModule;
  beforeAll(async () => {
    mod = await loadRadauNode();
  });
  const run = (
    m: ModelBuilderBase,
    req: Partial<SimulationRequest>,
    events = m.buildWatEvents(),
  ) => {
    const names = m.derivedNames();
    const { allDerived, selectDerived } = m.buildJsDerived(names);
    return simulate(
      mod,
      {
        requestId: "t",
        rhsWat: m.buildWat(),
        allDerivedFn: allDerived,
        selectDerivedFn: selectDerived,
        initialValues: m.resolveInitialValues(),
        rhsNames: m.getNames(),
        allDerivedNames: names,
        selectDerivedNames: names,
        tEnd: 4,
        nTimePoints: 5,
        pars: m.resolveAllAddressableValues(),
        parNames: m.getAllAddressableNames(),
        method: "radau5",
        calculateDerived: true,
        rtol: 1e-10,
        atol: 1e-12,
        ...req,
        ...(events ? { events } : {}),
      },
      (wat) => compileModelNode(wat, mod),
    );
  };
  // max_i |a - b| / max_i |b|
  const error = (got: number[], want: number[]) => {
    expect(got).toHaveLength(want.length);
    return (
      Math.max(...got.map((g, i) => Math.abs(g - want[i]))) /
      Math.max(...want.map(Math.abs))
    );
  };
  const dosed = (t: number, k = 0.5) =>
    2 * Math.exp(-k * t) + (t >= 2 ? 3 * Math.exp(-k * (t - 2)) : 0);

  it("has the state after the event at its time, once", async () => {
    const m = decay().addEvent("dosing", doseAt(new Num(2)));
    for (const tEval of [undefined, [0, 1, 2, 3, 4]]) {
      const out = await run(m, { ...(tEval ? { tEval } : {}) });
      expect(out.time).toEqual([0, 1, 2, 3, 4]);
      expect(
        error(
          out.values.map((v) => v[0]),
          out.time.map((t) => dosed(t)),
        ),
      ).toBeLessThan(1e-8);
    }
  });

  it("derives values from the parameters an event set", async () => {
    const m = decay()
      .addAssignment("rate", { fn: e("k * x") })
      .addEvent("stop", {
        trigger: e("time - 2"),
        assignments: { k: new Num(0) },
      });
    const out = await run(m, { returnRhs: true });
    const at = [...m.getNames(), ...m.derivedNames()].indexOf("rate");
    expect(out.values.map((v) => v[at]).slice(2)).toEqual([0, 0, 0]);
    expect(out.values[1][at]).toBeCloseTo(Math.exp(-0.5), 8);
    expect(out.rhs!.slice(2).flat().map(Math.abs)).toEqual([0, 0, 0]);
    expect(out.finalState[0]).toBeCloseTo(2 * Math.exp(-1), 8);
  });

  it("runs protocols and steady states", async () => {
    const m = decay().addEvent("dosing", doseAt(new Num(2)));
    const stepped = await run(m, {
      protocol: [
        { t_end: 1, k: 0 },
        { t_end: 4, k: 0.5 },
      ],
      nTimePoints: 4,
    });
    const want = stepped.time.map((t) =>
      t <= 1
        ? 2
        : 2 * Math.exp(-0.5 * (t - 1)) +
          (t >= 2 ? 3 * Math.exp(-0.5 * (t - 2)) : 0),
    );
    expect(stepped.time).toHaveLength(7);
    expect(
      error(
        stepped.values.map((v) => v[0]),
        want,
      ),
    ).toBeLessThan(1e-8);

    // x' = a - k x; a is raised once x passes 1
    const filling = new OdeModelBuilder()
      .addParameter("a", { value: 1 })
      .addVariable("x", { value: 0 })
      .setDifferential("x", e("a - 0.5 * x"))
      .addEvent("boost", {
        trigger: e("x - 1"),
        assignments: { a: e("3 * a") },
      });
    const steady = await run(filling, { steadyState: {} });
    expect(steady.finalState[0]).toBeCloseTo(6, 4);
    const delayed = filling.clone();
    delayed.updateEvent("boost", { ...filling.events.get("boost")!, delay: 1 });
    await expect(run(delayed, { steadyState: {} })).rejects.toThrow(
      /unsupported/,
    );
  });

  it("keeps the order of an event's assignments", async () => {
    // y reads the new x
    const m = new OdeModelBuilder()
      .addVariable("x", { value: 1 })
      .addVariable("y", { value: 0 })
      .setDifferential("x", new Num(0))
      .setDifferential("y", new Num(0))
      .addEvent("ev", {
        trigger: e("time - 1"),
        assignments: {
          x: e("x + 1"),
          y: new Mul([new Name("x"), new Num(10)]),
        },
      });
    expect((await run(m, {})).finalState).toEqual([2, 20]);
  });

  it("starts at time 0", async () => {
    const m = decay().addEvent("dosing", doseAt(new Num(2)));
    await expect(run(m, { tStart: 1 })).rejects.toThrow(/starts at time 0/);
  });
});
