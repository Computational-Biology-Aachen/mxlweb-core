/** Fits of models with events: the times and sizes of their jumps have exact derivatives. */
import { beforeAll, describe, expect, it } from "vitest";
import {
  buildTreeFit,
  type FitCondition,
  type TreeFitOptions,
} from "../../src/analysis/index.js";
import {
  compileModelNode,
  loadRadauNode,
} from "../../src/backends/wasm/nodeLoader.js";
import { freeTreeFit, initTreeFit } from "../../src/backends/wasm/treeFit.js";
import type { EmscriptenModule } from "../../src/backends/wasm/wasmLoader.js";
import { KineticModelBuilder } from "../../src/kineticModelBuilder.js";
import { Num, parseExpression as e } from "../../src/mathml/index.js";

/** x' = -k x, x0 = 2; `t_dose` adds 3, below `th` x is reset to 4. */
const model = (events: Array<"dose" | "reset">) => {
  const m = new KineticModelBuilder()
    .addParameter("k", { value: 0.5 })
    .addParameter("t_dose", { value: 1.5 })
    .addParameter("th", { value: 1 })
    .addVariable("x", { value: 2 })
    .addReaction("v", {
      fn: e("k * x"),
      stoichiometry: [{ name: "x", value: new Num(-1) }],
    });
  if (events.includes("dose")) {
    m.addEvent("dose", {
      trigger: e("time - t_dose"),
      assignments: { x: e("x + 3") },
    });
  }
  if (events.includes("reset")) {
    m.addEvent("reset", {
      trigger: e("x - th"),
      direction: "falling",
      assignments: { x: new Num(4) },
    });
  }
  return m;
};
const dosed = (t: number, k: number, at: number) =>
  2 * Math.exp(-k * t) + (t >= at ? 3 * Math.exp(-k * (t - at)) : 0);
/** Reset to 4 whenever it falls to th. */
const reset = (t: number, k: number, th: number) => {
  const first = Math.log(2 / th) / k;
  if (t < first) return 2 * Math.exp(-k * t);
  return 4 * Math.exp(-k * ((t - first) % (Math.log(4 / th) / k)));
};

describe("fits of models with events", () => {
  let mod: EmscriptenModule;
  beforeAll(async () => {
    mod = await loadRadauNode();
  });

  // the same equations with other events: they must not share a structure
  it("recover a dose time and a threshold", async () => {
    const truth = { k: 0.6, t_dose: 1.7, th: 0.9 };
    const time = [0.5, 1, 1.4, 2.2, 3, 4, 5];
    const scenarios = {
      run: { simulate: { kind: "timeCourse" as const, tEval: time } },
    };
    const condition = (
      event: "dose" | "reset",
      value: (t: number) => number,
    ): FitCondition => ({
      name: event,
      model: model([event]),
      scenario: "run",
      scenarios,
      data: { time, values: { x: time.map(value) } },
    });
    const options: TreeFitOptions = {
      theta: ["k", "t_dose", "th"],
      log: [true, false, false],
      solver: { method: "radau5", rtol: 1e-10, atol: 1e-12 },
    };
    const fit = buildTreeFit(
      [
        condition("dose", (t) => dosed(t, truth.k, truth.t_dose)),
        condition("reset", (t) => reset(t, truth.k, truth.th)),
      ],
      options,
    );
    if (!fit.ok) throw new Error(JSON.stringify(fit.rejected));
    expect(fit.wire.models).toHaveLength(2);
    const started = await initTreeFit(mod, fit.wire, (wat) =>
      compileModelNode(wat, mod),
    );
    if (!started.ok) throw new Error(started.message);
    const out = mod._malloc(24);
    let info = 5;
    let got: number[];
    try {
      for (let c = 0; c < 100 && info === 5; c++) {
        info = mod._jacobian_chunk(20);
      }
      mod._jacobian_get_params(out);
      got = Array.from(mod.HEAPF64.subarray(out / 8, out / 8 + 3));
    } finally {
      mod._free(out);
      freeTreeFit(mod, started.session);
    }
    // |a - b| / |b|
    Object.values(truth).forEach((want, i) =>
      expect(Math.abs(got[i] - want) / want).toBeLessThan(1e-5),
    );
  });
});
