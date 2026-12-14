/**
 * Benchmark gate of the op-tree fit (plan: `jac = null`, radau5 differences
 * the augmented system n_y (1 + n_θ) itself): one real mxl-model fit in Node
 * with a hard 120 s limit, its wall time and evaluations reported.
 *
 * matuszynska2016 (6 states, the NPQ model), three log-fitted rate constants,
 * two conditions: a dark steady pre-run then light, and the same at higher
 * light continued from the first (`from`). Data: the predictions at θ_true.
 */
import { beforeAll, describe, expect, it } from "vitest";
import {
  buildTreeFit,
  type FitCondition,
  type Scenario,
} from "../../src/analysis/index.js";
import {
  compileModelNode,
  loadRadauNode,
} from "../../src/backends/wasm/nodeLoader.js";
import {
  freeTreeFit,
  initTreeFit,
  treeFitRows,
} from "../../src/backends/wasm/treeFit.js";
import type { EmscriptenModule } from "../../src/backends/wasm/wasmLoader.js";
import { initModel } from "./models/matuszynska2016/model.js";

const THETA = ["k_Cytb6f", "k_ATPsynth", "k_deprot"];
const TIMES = [1, 2, 5, 10, 20, 40, 60];
const scenarios: Record<string, Scenario> = {
  light: {
    parameters: { PPFD: 500 },
    pre: [{ kind: "steadyState", set: { PPFD: 0 } }],
    simulate: { kind: "timeCourse", tEval: TIMES },
  },
  high: {
    from: "light",
    parameters: { PPFD: 1500 },
    simulate: { kind: "timeCourse", tEval: TIMES },
  },
};

let radau: EmscriptenModule;
beforeAll(async () => {
  radau = await loadRadauNode();
});

describe("op-tree fit benchmark", () => {
  it("fits matuszynska2016 within 120 s", { timeout: 120_000 }, async () => {
    const model = initModel();
    const defaults = THETA.map((k) => model.parameters.get(k)!.value);
    const truth = defaults.map((v) => 1.3 * v);
    const conditions = (
      data: (c: number, k: string) => number[],
    ): FitCondition[] =>
      ["light", "high"].map((scenario, c) => ({
        model,
        scenario,
        scenarios,
        data: {
          time: scenario === "light" ? TIMES : TIMES.map((t) => t + 60),
          values: { pq_red: data(c, "pq_red"), atp: data(c, "atp") },
        },
      }));
    const options = {
      theta: THETA,
      log: THETA.map(() => true),
      solver: { method: "radau5", rtol: 1e-8, atol: 1e-10 },
      ssTol: 1e-8,
    };
    const compile = (wat: string) => compileModelNode(wat, radau);
    const zero = () => TIMES.map(() => 0);
    // the data: predictions at θ_true (node-major, then target-major)
    const at = buildTreeFit(conditions(zero), { ...options, theta0: truth });
    if (!at.ok) throw new Error(JSON.stringify(at.rejected));
    const s0 = await initTreeFit(radau, at.wire, compile);
    if (!s0.ok) throw new Error(s0.message);
    const m = treeFitRows(at.wire);
    const out = radau._malloc(m * 8);
    radau._jacobian_get_predictions(out);
    const pred = Array.from(radau.HEAPF64.subarray(out / 8, out / 8 + m));
    radau._free(out);
    freeTreeFit(radau, s0.session);
    const recorded = at.wire.obsN.flatMap((n, k) => (n > 0 ? [k] : []));
    let off = 0;
    const offs = at.wire.obsN.map((n) => ((off += n), off - n));
    const nT = at.wire.targets.length;
    const data = (c: number, k: string) => {
      const node = recorded[c];
      const t = 2 * c + (k === "pq_red" ? 0 : 1);
      const n = at.wire.obsN[node];
      return pred.slice(nT * offs[node] + t * n, nT * offs[node] + (t + 1) * n);
    };

    const b = buildTreeFit(conditions(data), { ...options, theta0: defaults });
    if (!b.ok) throw new Error(JSON.stringify(b.rejected));
    const start = performance.now();
    const s = await initTreeFit(radau, b.wire, compile);
    if (!s.ok) throw new Error(s.message);
    let info = 5;
    const p = radau._malloc(THETA.length * 8);
    let theta: number[];
    let nfev: number;
    try {
      while (info === 5 && performance.now() - start < 110_000) {
        info = radau._jacobian_chunk(10);
      }
      radau._jacobian_get_params(p);
      theta = Array.from(radau.HEAPF64.subarray(p / 8, p / 8 + THETA.length));
      nfev = radau._jacobian_get_nfev();
    } finally {
      radau._free(p);
      freeTreeFit(radau, s.session);
    }
    const seconds = (performance.now() - start) / 1000;
    const err = Math.max(
      ...theta.map((t, r) => Math.abs(t - truth[r]) / truth[r]),
    );
    console.log(
      `tree fit benchmark (matuszynska2016, n_θ 3, ${m} residuals): ${seconds.toFixed(2)} s, nfev ${nfev}, info ${info}, max relative θ error ${err.toExponential(2)}`,
    );
    expect(info).toBeGreaterThanOrEqual(1);
    expect(info).toBeLessThanOrEqual(4);
    expect(err).toBeLessThan(1e-4);
  });
});
