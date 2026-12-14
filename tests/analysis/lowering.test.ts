/**
 * MxlPy's scenario-level lowering vectors (tests/vendor/conformance/lowering,
 * vendored by mxl-solvers' scripts/vendor.sh): each switch's `from` / `to`
 * edit lists are applied to the vector's model as an analysis does
 * (run.ts `editedModel`), and host.ts `switchGather` must match MxlPy's
 * lowering by name: each target variable / parameter's source name (null:
 * added), the added names' defaults and, for the vector's `wrt`, their rows
 * d default / dθ. A `wrt` name that is a variable of the model is a fitted
 * initial value; the rest are fitted parameters.
 */
import { readdirSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { switchGather, type ModelEdit } from "../../src/analysis/index.js";
import { editedModel } from "../../src/analysis/run.js";
import { KineticModelBuilder } from "../../src/kineticModelBuilder.js";
import { Num, parseExpression } from "../../src/mathml/index.js";

interface LoweringVector {
  name: string;
  definition: {
    variables: Record<string, { rhs: string; initial: number }>;
    parameters: Record<string, number>;
  };
  wrt: string[];
  switches: Array<{
    from: ModelEdit[];
    to: ModelEdit[];
    expected: {
      variables: Record<string, string | null>;
      parameters: Record<string, string | null>;
      defaults: Record<string, number>;
      default_rows: Record<string, number[]>;
    };
  }>;
}

const DIR = new URL("../vendor/conformance/lowering/", import.meta.url);
const vectors = readdirSync(DIR)
  .filter((f) => f.endsWith(".json"))
  .map(
    (f) => JSON.parse(readFileSync(new URL(f, DIR), "utf8")) as LoweringVector,
  );

/** The vector's model, with each variable's rhs as a reaction of its own. */
function buildModel(v: LoweringVector): KineticModelBuilder {
  const m = new KineticModelBuilder();
  for (const [k, value] of Object.entries(v.definition.parameters)) {
    m.addParameter(k, { value });
  }
  for (const [k, d] of Object.entries(v.definition.variables)) {
    m.addVariable(k, { value: d.initial });
  }
  for (const [k, d] of Object.entries(v.definition.variables)) {
    m.addReaction(`d_${k}`, {
      fn: parseExpression(d.rhs),
      stoichiometry: [{ name: k, value: new Num(1) }],
    });
  }
  return m;
}

describe("scenario-level lowering vectors", () => {
  it("are all vendored", () => {
    expect(vectors.length).toBeGreaterThan(0);
  });

  const cases = vectors.flatMap((v) =>
    v.switches.map((sw, i) => ({ v, sw, id: `${v.name}/${i}` })),
  );

  it.each(cases)("$id", ({ v, sw }) => {
    const base = buildModel(v);
    const from = editedModel(base, sw.from, undefined);
    const to = editedModel(base, sw.to, undefined);
    const initialValues = new Set(
      v.wrt.filter((k) => k in v.definition.variables),
    );
    const got = switchGather(from, to, { wrt: v.wrt, initialValues });
    const fromX = from.getNames();
    const fromP = from.getParameterNames();
    const toX = to.getNames();
    const toP = to.getParameterNames();
    const source = (names: string[], src: number[]) =>
      src.map((j) => (j < 0 ? null : names[j]));
    expect(
      Object.fromEntries(toX.map((k, i) => [k, source(fromX, got.srcX)[i]])),
    ).toEqual(sw.expected.variables);
    expect(
      Object.fromEntries(toP.map((k, q) => [k, source(fromP, got.srcP)[q]])),
    ).toEqual(sw.expected.parameters);
    const added = [
      ...toX.filter((_, i) => got.srcX[i] < 0),
      ...toP.filter((_, q) => got.srcP[q] < 0),
    ];
    expect(
      Object.fromEntries(added.map((k, a) => [k, got.defaults[a]])),
    ).toEqual(sw.expected.defaults);
    expect(
      Object.fromEntries(added.map((k, a) => [k, got.defaultRows![a]])),
    ).toEqual(sw.expected.default_rows);
  });

  it("refuses an added initial value computed from fitted names", () => {
    const model = (withY: boolean) => {
      const m = new KineticModelBuilder()
        .addParameter("k", { value: 2 })
        .addVariable("x", { value: 1 });
      if (withY) m.addVariable("y", { value: parseExpression("2 * k") });
      return m;
    };
    const sens = { wrt: ["k"], initialValues: new Set<string>() };
    expect(() => switchGather(model(false), model(true), sens)).toThrow(
      /initial value computed from "k"/,
    );
    // values only, or not reading a fitted name: no gradient needed
    expect(switchGather(model(false), model(true)).defaults).toEqual([4]);
    expect(
      switchGather(model(false), model(true), {
        wrt: ["x"],
        initialValues: new Set(["x"]),
      }).defaultRows,
    ).toEqual([[0]]);
  });
});
