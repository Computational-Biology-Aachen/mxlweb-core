/**
 * MxlPy's scenario-level lowering vectors (tests/vendor/conformance/lowering,
 * vendored by mxl-solvers' scripts/vendor.sh): each switch's `from` / `to`
 * edit lists are applied to the vector's model as an analysis does
 * (run.ts `editedModel`), and host.ts `switchGather` must match MxlPy's
 * lowering by name: each target variable / parameter's source name (null:
 * added) and the added names' defaults. The vectors' default rows
 * (d default / dθ) are checked by MxlPy only: the TS analyses lower values.
 */
import { readdirSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { switchGather, type ModelEdit } from "../../src/analysis/index.js";
import { editedModel } from "../../src/analysis/run.js";
import { KineticModelBuilder } from "../../src/kineticModelBuilder.js";
import type { ModelBuilderBase } from "../../src/modelBuilderBase.js";
import { Num, parseExpression } from "../../src/mathml/index.js";

interface LoweringVector {
  name: string;
  definition: {
    variables: Record<string, { rhs: string; initial: number }>;
    parameters: Record<string, number>;
  };
  switches: Array<{
    from: ModelEdit[];
    to: ModelEdit[];
    expected: {
      variables: Record<string, string | null>;
      parameters: Record<string, string | null>;
      defaults: Record<string, number>;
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

/** The structure host.ts builds for a model: names and default values. */
function structure(m: ModelBuilderBase) {
  const varNames = m.getNames();
  const parNames = m.getParameterNames();
  const zip = (names: string[], values: number[]) =>
    new Map(names.map((k, i) => [k, values[i]]));
  return {
    varNames,
    parNames,
    defaults: {
      variables: zip(varNames, m.resolveInitialValues()),
      parameters: zip(parNames, m.resolveParameters()),
    },
  };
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
    const got = switchGather(structure(from), structure(to));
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
  });

  it("adds a computed initial value at the target's default", () => {
    const model = (withY: boolean) => {
      const m = new KineticModelBuilder()
        .addParameter("k", { value: 2 })
        .addVariable("x", { value: 1 });
      if (withY) m.addVariable("y", { value: parseExpression("2 * k") });
      return m;
    };
    expect(
      switchGather(structure(model(false)), structure(model(true))).defaults,
    ).toEqual([4]);
  });
});
