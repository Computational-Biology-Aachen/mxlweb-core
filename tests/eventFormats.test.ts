/** Events through every export and import: the same tables and compiled functions, or a named error. */
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { JSDOM } from "jsdom";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  compileModelNode,
  loadRadauNode,
} from "../src/backends/wasm/nodeLoader.js";
import { simulate } from "../src/backends/wasm/simulate.js";
import type { ModelEvent } from "../src/events.js";
import * as core from "../src/index.js";
import { KineticModelBuilder } from "../src/kineticModelBuilder.js";
import * as mathml from "../src/mathml/index.js";
import {
  And,
  GreaterThan,
  LessThan,
  Name,
  Num,
  parseExpression as e,
} from "../src/mathml/index.js";
import type {
  ModelBuilderBase,
  MxlJsonDocument,
} from "../src/modelBuilderBase.js";
import { mxlJsonToModel } from "../src/mxl.js";
import { OdeModelBuilder } from "../src/odeModelBuilder.js";
import { modelToSbml, sbmlToModel } from "../src/sbml.js";

const EVENTS: Record<string, ModelEvent> = {
  dose: {
    trigger: e("time - t_dose"),
    direction: "rising",
    // `log` reads the new x
    assignments: { x: e("x + 3"), log: e("x + k") },
    displayName: "Dose #1",
  },
  reset: {
    trigger: e("x - 0.5"),
    direction: "falling",
    assignments: { k: e("k / 2") },
    delay: e("2 * k"),
    priority: 3,
    fireAtInitialTime: true,
    valuesAt: "execution",
    persistentTrigger: false,
  },
  window: {
    trigger: new And([
      new GreaterThan([new Name("time"), new Num(1)]),
      new LessThan([new Name("v"), new Num(2)]),
    ]),
    direction: "rising",
    assignments: { log: new Num(7) },
    delay: 0.25,
  },
};
const model = (events = EVENTS) => {
  const m = new KineticModelBuilder()
    .addParameter("k", { value: 0.5 })
    .addParameter("t_dose", { value: 1.5 })
    .addVariable("x", { value: 2 })
    .addVariable("log", { value: 0 })
    .addReaction("v", {
      fn: e("k * x"),
      stoichiometry: [{ name: "x", value: new Num(-1) }],
    });
  for (const [id, ev] of Object.entries(events)) m.addEvent(id, ev);
  return m;
};

/** The builder a `buildMxlweb` module makes. */
function evaluateTs(source: string): ModelBuilderBase {
  const body = source
    .replace(/import[\s\S]*?;\n/g, "")
    .replace(/export function initModel\(\): \w+/, "function initModel()");
  const names = [...Object.keys(core), ...Object.keys(mathml)];
  const scope = { ...core, ...mathml } as Record<string, unknown>;
  const unique = [...new Set(names)];
  return new Function(...unique, `${body}\nreturn initModel();`)(
    ...unique.map((k) => scope[k]),
  ) as ModelBuilderBase;
}

describe("model.ts", () => {
  it("keeps the events", () => {
    const m = model();
    const again = evaluateTs(m.buildMxlweb());
    expect(again.buildWatEvents({ gradients: true })).toEqual(
      m.buildWatEvents({ gradients: true }),
    );
    expect(again.events.get("dose")!.displayName).toBe("Dose #1");
    expect(again.buildMxlweb()).toBe(m.buildMxlweb());
  });
});

describe(".mxl.json", () => {
  it("keeps the events, as spec_version 0.6", () => {
    const m = model();
    const json = m.buildMxlJson("m");
    expect(JSON.parse(json).spec_version).toBe("0.6");
    const again = mxlJsonToModel(json);
    expect(again.buildMxlJson("m")).toBe(json);
    expect(again.buildWatEvents()).toEqual(m.buildWatEvents());
    expect(JSON.parse(model({}).buildMxlJson("m")).spec_version).toBe("0.2");
  });

  it("has no events in ODE models", () => {
    const m = new OdeModelBuilder()
      .addVariable("x", { value: 1 })
      .addEvent("ev", { trigger: e("x - 2"), assignments: { x: new Num(0) } });
    expect(() => m.buildMxlJson("m")).toThrow(/events only in kinetic models/);
  });
});

// absent in a standalone checkout
const FIXTURES = resolve(
  process.cwd(),
  "../../misc/mxl-schemas/tests/events.fixtures.json",
);
describe.skipIf(!existsSync(FIXTURES))("the shared fixtures", () => {
  const {
    model: doc,
    rows,
    errors,
  } = JSON.parse(existsSync(FIXTURES) ? readFileSync(FIXTURES, "utf8") : "{}");

  it("have the same time course", async () => {
    const m = mxlJsonToModel(doc);
    const mod = await loadRadauNode();
    const out = await simulate(
      mod,
      {
        requestId: "t",
        rhsWat: m.buildWat(),
        events: m.buildWatEvents(),
        allDerivedFn: "",
        selectDerivedFn: "",
        initialValues: m.resolveInitialValues(),
        rhsNames: m.getNames(),
        allDerivedNames: [],
        selectDerivedNames: [],
        tEnd: rows.at(-1).time,
        nTimePoints: 1,
        tEval: rows.map((r: { time: number }) => r.time),
        pars: m.resolveAllAddressableValues(),
        parNames: m.getAllAddressableNames(),
        method: "radau5",
        calculateDerived: false,
        rtol: 1e-10,
        atol: 1e-12,
      },
      (wat) => compileModelNode(wat, mod),
    );
    rows.forEach((row: Record<string, number>, k: number) =>
      m.getNames().forEach((name, i) => {
        // |a - b| <= 1e-6 |b|
        expect(
          Math.abs(out.values[k][i] - row[name]),
          `${name} at ${row.time}`,
        ).toBeLessThanOrEqual(1e-6 * Math.abs(row[name]));
      }),
    );
  });

  it.each(Object.entries(errors ?? {}))("%s is refused", (_, bad) => {
    expect(() =>
      mxlJsonToModel(bad as MxlJsonDocument).buildWatEvents(),
    ).toThrow();
  });
});

describe("SBML", () => {
  beforeAll(() => {
    vi.stubGlobal("DOMParser", new JSDOM("").window.DOMParser);
  });
  afterAll(() => vi.unstubAllGlobals());

  it("keeps the events", () => {
    const m = model();
    const xml = modelToSbml(m, "m");
    expect(xml).toContain(
      '<parameter id="k" name="k" value="0.5" constant="false"/>',
    );
    expect(xml).toContain(
      'id="t_dose" name="t_dose" value="1.5" constant="true"',
    );
    const again = sbmlToModel(xml);
    const [want, got] = [m, again].map((x) => x.buildWatEvents()!);
    for (const key of [
      "names",
      "rootEvent",
      "rootFlags",
      "readsStart",
      "reads",
    ] as const) {
      expect(got[key], key).toEqual(want[key]);
    }
    // SBML has no falling events: their trigger is negated
    expect(got.flags.map((f) => f & ~3)).toEqual(want.flags.map((f) => f & ~3));
    expect(again.events.get("dose")!.displayName).toBe("Dose #1");
    // applied at once in SBML: log's value reads the old x
    expect(again.buildWatEvents()!.assignStart).toEqual([0, 2, 3, 4]);
    expect(xml).toContain('variable="log"');
    expect(modelToSbml(again, "m")).toContain('persistent="false"');
  });

  it("refuses what it can't express", () => {
    const both = model({ ev: { ...EVENTS.dose, direction: "both" } });
    expect(() => modelToSbml(both, "m")).toThrow(
      /"ev" fires in both directions/,
    );
    const once = model({ ev: { ...EVENTS.dose, once: true } });
    expect(() => modelToSbml(once, "m")).toThrow(/"ev" fires only once/);
  });

  const imported = (event: string) =>
    sbmlToModel(`<sbml xmlns="http://www.sbml.org/sbml/level3/version2/core"><model>
      <listOfSpecies><species id="a" initialAmount="1"/><species id="b" initialAmount="2"/></listOfSpecies>
      <listOfEvents>${event}</listOfEvents></model></sbml>`);
  const assign = (target: string, math: string) =>
    `<eventAssignment variable="${target}"><math>${math}</math></eventAssignment>`;
  const after1 =
    '<trigger><math><apply><gt/><csymbol definitionURL="http://www.sbml.org/sbml/symbols/time">t</csymbol><cn>1</cn></apply></math></trigger>';

  it("puts assignments that read a target before it", () => {
    const m = imported(
      `<event>${after1}<listOfEventAssignments>${assign("a", '<cn type="rational">1<sep/>500</cn>')}${assign("b", "<ci>a</ci>")}</listOfEventAssignments></event>`,
    );
    const ev = m.events.get("event_1")!;
    expect(Object.keys(ev.assignments)).toEqual(["b", "a"]);
    expect((ev.assignments.a as Num).value).toBe(1 / 500);
    expect(ev.fireAtInitialTime).toBe(false);
  });

  it("names the event it can't import", () => {
    expect(() =>
      imported(
        `<event id="swap">${after1}<listOfEventAssignments>${assign("a", "<ci>b</ci>")}${assign("b", "<ci>a</ci>")}</listOfEventAssignments></event>`,
      ),
    ).toThrow(/event "swap" assigns "a", "b" from each other's old values/);
    expect(() =>
      imported(
        `<event id="f">${after1}<listOfEventAssignments>${assign("a", "<apply><ci>f</ci><ci>b</ci></apply>")}</listOfEventAssignments></event>`,
      ),
    ).toThrow(/event "f", assignment to "a": Unknown MathML operator/);
    expect(() =>
      imported(
        `<event id="c">${after1}<listOfEventAssignments>${assign("cell", "<cn>1</cn>")}</listOfEventAssignments></event>`,
      ),
    ).toThrow(/"c" assigns "cell", which is not a variable or parameter/);
  });
});

describe("Python and LaTeX", () => {
  it("writes MxlPy's add_event", () => {
    const py = model().buildMxlpy();
    expect(py).toContain(
      'm.add_event("dose", _trigger_dose, trigger_args=["time", "t_dose"], assignments={"x": Derived(fn=_assign_dose__x, args=["x"]), "log": Derived(fn=_assign_dose__log, args=["x", "k"])}, direction="rising")',
    );
    expect(py).toContain("from mxlpy import Derived, Model");
    expect(py).toContain(
      'direction="falling", delay=Derived(fn=_delay_reset, args=["k"]), priority=3, fire_at_initial_time=True, values_at="execution", persistent_trigger=False)',
    );
    expect(py).toContain("condition=Derived(fn=_condition_window");
  });

  it("names the events a plain Python export leaves out", () => {
    expect(model().buildPython([])).toMatch(
      /^# .*events \(dose, reset, window\) aren't included/,
    );
  });

  it("is refused for MxlPy's ODE models", () => {
    const m = new OdeModelBuilder()
      .addVariable("x", { value: 1 })
      .addEvent("ev", { trigger: e("x - 2"), assignments: { x: new Num(0) } });
    expect(() => m.buildMxlpy()).toThrow(
      /OdeModelBuilder has no events \(ev\)/,
    );
  });

  it("lists the events in LaTeX", () => {
    expect(new KineticModelBuilder().buildTexEvents()).toBe("");
    const tex = model().buildTexEvents();
    const [first] = model().eventTex();
    expect(first.name).toBe("Dose #1");
    expect(tex).toContain(first.when);
    expect(tex).toContain("\\text{Dose \\#1: } & \\text{when }");
    expect(tex).toContain("\\text{after a delay of }");
    expect(tex).toContain("& log \\leftarrow x + k");
    expect(model().buildTex()).not.toContain("leftarrow");
  });
});
