/**
 * A tree whose segments run in different modules: a CVODE BDF parent in
 * cvode.wasm and a RADAU5 child in radau5.wasm, routed per executor call by
 * solver id (`runtimeForSolver`), as the worker pool does. The child starts
 * from the parent's checkpoint {x, p}, so it gives the same rows as running
 * it by hand from that state.
 */
import { beforeAll, describe, expect, it } from "vitest";
import {
  executeTrees,
  lower,
  type Scenario,
  type ScenarioOutcome,
  type Segment,
  type SolverSettings,
  wasmExecutor,
} from "../../src/analysis/index.js";
import {
  compileModelNode,
  loadCvodeNode,
  loadRadauNode,
} from "../../src/backends/wasm/nodeLoader.js";
import { runTree, runtimeForSolver } from "../../src/backends/wasm/opTree.js";
import type { EmscriptenModule } from "../../src/backends/wasm/wasmLoader.js";
import { KineticModelBuilder } from "../../src/kineticModelBuilder.js";
import { Minus, Mul, Name, Num } from "../../src/mathml/index.js";

/** x' = L - k x, y' = k x - y / 2. */
function model(): KineticModelBuilder {
  return new KineticModelBuilder()
    .addParameter("L", { value: 1 })
    .addParameter("k", { value: 0.5 })
    .addVariable("x", { value: 0 })
    .addVariable("y", { value: 0.3 })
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

const T = [0, 0.5, 1, 2, 3];
const TOL = { rtol: 1e-9, atol: 1e-12 };

let mods: Record<"radau5" | "cvode", EmscriptenModule>;
beforeAll(async () => {
  mods = { radau5: await loadRadauNode(), cvode: await loadCvodeNode() };
});

/** Runs `scenarios`, with `method(id)` per scenario, recording the modules used. */
async function run(
  scenarios: Record<string, Scenario>,
  method: (scenario: Scenario) => string,
) {
  const used: string[] = [];
  const outcomes = await executeTrees(lower(scenarios), {
    modelFor: () => model(),
    solverFor: (s): SolverSettings => ({ method: method(s), ...TOL }),
    executor: {
      run: (segment: Segment) =>
        wasmExecutor((req) => {
          const runtime = runtimeForSolver(req.solverId);
          used.push(`${segment.solver.method}@${runtime}`);
          const mod = mods[runtime];
          return runTree(mod, req, (wat) => compileModelNode(wat, mod));
        }).run(segment),
    },
  });
  return { outcomes, used };
}

const frame = (o: ScenarioOutcome | undefined) => {
  if (!o?.ok) throw new Error(o ? o.message : "no outcome");
  return o.frame;
};

describe("segments across modules", () => {
  it("hand a CVODE parent's checkpoint to a RADAU5 child", async () => {
    const parent: Scenario = {
      parameters: { L: 2 },
      simulate: { kind: "timeCourse", tEval: T },
    };
    const child: Scenario = {
      from: "parent",
      parameters: { k: 2 },
      simulate: { kind: "timeCourse", tEval: T },
    };
    const mixed = await run({ parent, child }, (s) =>
      s.from ? "radau5" : "cvode_bdf",
    );
    expect(mixed.used).toEqual(["cvode_bdf@cvode", "radau5@radau5"]);
    const p = frame(mixed.outcomes.get("parent"));
    const c = frame(mixed.outcomes.get("child"));

    // the parent alone, on cvode.wasm: the same rows
    const alone = await run({ parent }, () => "cvode_bdf");
    expect(frame(alone.outcomes.get("parent"))).toEqual(p);

    // the child by hand: a root at the parent's end state, k = 2, on RADAU5
    const end = (name: string) => p[name][p[name].length - 1];
    const byHand = await run(
      {
        child: {
          parameters: { L: 2, k: 2 },
          initial: { x: end("x"), y: end("y") },
          simulate: { kind: "timeCourse", tEval: T },
        },
      },
      () => "radau5",
    );
    const h = frame(byHand.outcomes.get("child"));
    for (const name of ["x", "y"]) {
      expect(c[name].length).toBe(h[name].length);
      c[name].forEach((v, i) => {
        expect(Math.abs(v - h[name][i])).toBeLessThanOrEqual(
          1e-12 * Math.abs(h[name][i]) + 1e-14,
        );
      });
    }
  });
});
