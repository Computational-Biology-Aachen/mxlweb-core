/**
 * A fit chunk's wall-clock budget (backends/wasm/fitBudget.ts) through
 * jacobian_wrapper.c's cancel hook, on a tree fit (the path fitWorker.ts
 * takes for every "lm-jacobian" session, flat or tree). The clock is a
 * counter advanced on every read, so a budget of b stops a chunk at its
 * b-th evaluation: deterministic, no wall clock.
 */
import { beforeAll, describe, expect, it } from "vitest";
import {
  buildTreeFit,
  type FitCondition,
  type Scenario,
} from "../../src/analysis/index.js";
import {
  ChunkBudget,
  FIT_CANCELLED,
} from "../../src/backends/wasm/fitBudget.js";
import {
  compileModelNode,
  loadRadauNode,
} from "../../src/backends/wasm/nodeLoader.js";
import {
  freeTreeFit,
  initTreeFit,
  treeFitChunk,
  type TreeFitSession,
  type TreeFitWire,
} from "../../src/backends/wasm/treeFit.js";
import type { EmscriptenModule } from "../../src/backends/wasm/wasmLoader.js";
import { KineticModelBuilder } from "../../src/kineticModelBuilder.js";
import { Mul, Name, Num } from "../../src/mathml/index.js";

const scenarios: Record<string, Scenario> = {
  base: { simulate: { kind: "timeCourse", tEval: [0.5, 1, 2, 3] } },
};
const time = [0.5, 1, 2, 3];

function isomer(): KineticModelBuilder {
  return new KineticModelBuilder()
    .addParameter("kf", { value: 0.5 })
    .addParameter("kr", { value: 0.3 })
    .addVariable("A", { value: 1 })
    .addVariable("B", { value: 0.5 })
    .addReaction("vf", {
      fn: new Mul([new Name("kf"), new Name("A")]),
      stoichiometry: [
        { name: "A", value: new Num(-1) },
        { name: "B", value: new Num(1) },
      ],
    })
    .addReaction("vr", {
      fn: new Mul([new Name("kr"), new Name("B")]),
      stoichiometry: [
        { name: "A", value: new Num(1) },
        { name: "B", value: new Num(-1) },
      ],
    });
}

/** A(t) at kf = 0.7, kr = 0.45 with a few percent of fixed noise: a nonzero optimum. */
function wire(): TreeFitWire {
  const kf = 0.7;
  const kr = 0.45;
  const k = kf + kr;
  const eq = (1.5 * kr) / k;
  const a = time.map(
    (t, j) => (eq + (1 - eq) * Math.exp(-k * t)) * (1 + 0.03 * Math.sin(3 * j)),
  );
  const conditions: FitCondition[] = [
    {
      name: "base",
      model: isomer(),
      scenario: "base",
      scenarios,
      data: { time, values: { A: a } },
    },
  ];
  const b = buildTreeFit(conditions, {
    theta: ["kf", "kr"],
    log: [true, false],
    theta0: [0.5, 0.3],
    solver: { method: "radau5", rtol: 1e-10, atol: 1e-12 },
  });
  if (!b.ok) throw new Error(JSON.stringify(b.rejected));
  return b.wire;
}

let mod: EmscriptenModule;
let clock = 0;
let reads = 0;
const budget = new ChunkBudget(() => {
  reads++;
  return clock++;
});

beforeAll(async () => {
  mod = await loadRadauNode();
  budget.register(mod);
});

async function start(): Promise<TreeFitSession> {
  const started = await initTreeFit(mod, wire(), (wat) =>
    compileModelNode(wat, mod),
  );
  if (!started.ok) throw new Error(started.message);
  return started.session;
}

function params(): number[] {
  const out = mod._malloc(16);
  try {
    mod._jacobian_get_params(out);
    return Array.from(mod.HEAPF64.subarray(out / 8, out / 8 + 2));
  } finally {
    mod._free(out);
  }
}

/** Chunks of `maxfev` (each with `budgetMs`) until the fit stops: its infos. */
function fit(session: TreeFitSession, budgetMs?: number): number[] {
  const infos: number[] = [];
  for (let c = 0; c < 2000; c++) {
    const info = budget.run(budgetMs, () => treeFitChunk(mod, session, 20));
    infos.push(info);
    if (info !== 5 && info !== FIT_CANCELLED) return infos;
  }
  throw new Error("the fit never stopped");
}

describe("a fit chunk's budget", () => {
  it("of 0 stops after one evaluation, and the session resumes", async () => {
    const session = await start();
    try {
      const before = params();
      reads = 0;
      const info = budget.run(0, () => treeFitChunk(mod, session, 20));
      // one read starts the budget, one is the poll after the first evaluation
      expect(reads).toBe(2);
      expect(info).toBe(FIT_CANCELLED);
      expect(params()).toEqual(before);
      const infos = fit(session);
      const last = infos[infos.length - 1];
      expect(last).toBeGreaterThanOrEqual(1);
      expect(last).toBeLessThanOrEqual(4);
      expect(params()).not.toEqual(before);
    } finally {
      freeTreeFit(mod, session);
    }
  });

  it("interrupting every chunk reaches the uninterrupted fit's cost", async () => {
    const plain = await start();
    let want: number;
    let wantInfo: number;
    try {
      wantInfo = fit(plain).at(-1)!;
      want = mod._jacobian_get_residual_norm();
    } finally {
      freeTreeFit(mod, plain);
    }
    const session = await start();
    let got: number;
    let infos: number[];
    try {
      infos = fit(session, 5);
      got = mod._jacobian_get_residual_norm();
    } finally {
      freeTreeFit(mod, session);
    }
    expect(wantInfo).toBeGreaterThanOrEqual(1);
    expect(wantInfo).toBeLessThanOrEqual(4);
    // every chunk but the last was cut by its budget
    expect(infos.length).toBeGreaterThan(2);
    expect(infos.slice(0, -1).every((i) => i === FIT_CANCELLED)).toBe(true);
    expect(want).toBeGreaterThan(1e-4);
    // |got - want| / |want|
    expect(Math.abs(got - want) / want).toBeLessThan(1e-6);
  });
});
