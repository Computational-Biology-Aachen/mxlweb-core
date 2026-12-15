/**
 * Where the TS forward / adjoint lowering of expression step durations
 * (src/analysis/sensitivities.ts, `lowerSegment`'s `opTau`) stops: the
 * cases MxlPy runs on its Python carriers throw, naming the duration.
 */
import { describe, expect, it } from "vitest";
import type { ModelEdit, Scenario } from "../../src/analysis/index.js";
import { editedModel } from "../../src/analysis/run.js";
import { adjointTree, forwardChain } from "../../src/analysis/sensitivities.js";
import { buildModel } from "./vectorSegment.js";

const base = buildModel({
  variables: { x: { rhs: "u - k * x", initial: 4 } },
  parameters: { k: 0.5, u: 0 },
  fns: {},
});
const opts = {
  modelFor: (edits: ModelEdit[]) => editedModel(base, edits, undefined),
  solver: { method: "radau5", rtol: 1e-8, atol: 1e-8 },
};
const pulse = (duration: string) => ({
  kind: "protocol" as const,
  steps: [
    { duration, set: { u: 1 } },
    { duration: 1, set: { u: 0 } },
  ],
});

describe("moving step boundaries", () => {
  it("read after an edit need MxlPy", async () => {
    const scenarios: Record<string, Scenario> = {
      s: {
        stages: [
          { simulate: { kind: "timeCourse", tEval: [0, 1] } },
          {
            edits: [{ addParameter: "m", value: 2 }],
            simulate: pulse("2 * param.k"),
          },
        ],
      },
    };
    expect(() => adjointTree(scenarios, opts)).toThrow(
      /moving step boundary "[^"]*param\.k[^"]*" is read after an edit: MxlPy/,
    );
    await expect(
      forwardChain(scenarios, "s", ["k"], {
        ...opts,
        runTree: () => Promise.reject(new Error("not run")),
      }),
    ).rejects.toThrow(/is read after an edit: MxlPy/);
  });

  it("move with θ in a forward wire, also over parameters θ doesn't name", async () => {
    const calls = await forwardChain(
      { p: { simulate: pulse("2 * param.k") } },
      "p",
      ["u"],
      {
        ...opts,
        runTree: () =>
          Promise.resolve({
            node: [],
            op: [],
            tLocal: [],
            x: [],
            p: [],
            status: [0],
            checkpoints: {},
          }),
      },
    );
    const { req } = calls[0];
    // k isn't a direction: its boundary doesn't move with θ = u
    const taus = req.opTau!.filter((t) => t >= 0);
    expect(taus).toHaveLength(2);
    for (const t of taus) expect(req.dargs.slice(t, t + 2)).toEqual([0, 0]);
  });
});
