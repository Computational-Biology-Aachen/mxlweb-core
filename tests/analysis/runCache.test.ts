/**
 * `RunOptions.cache`: `runValidation` calls sharing a `runCache()` (a scan's
 * batches) compile each structure once and give what fresh calls give.
 */
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  runCache,
  runValidation,
  type Executor,
  type Validation,
  wasmExecutor,
} from "../../src/analysis/index.js";
import {
  compileModelNode,
  loadRadauNode,
} from "../../src/backends/wasm/nodeLoader.js";
import { runTree } from "../../src/backends/wasm/opTree.js";
import { KineticModelBuilder } from "../../src/kineticModelBuilder.js";
import { Minus, Mul, Name, Num } from "../../src/mathml/index.js";

/** -> x ->, influx L, outflux k x. */
function initModel(): KineticModelBuilder {
  return new KineticModelBuilder()
    .addParameter("L", { value: 1 })
    .addParameter("k", { value: 0.5 })
    .addVariable("x", { value: 0.3 })
    .addReaction("influx", {
      fn: new Name("L"),
      stoichiometry: [{ name: "x", value: new Num(1) }],
    })
    .addReaction("out", {
      fn: new Mul([new Name("k"), new Name("x")]),
      stoichiometry: [{ name: "x", value: new Minus([new Num(1)]) }],
    });
}

const batch = (values: number[]): Validation => ({
  id: "scan",
  title: "",
  plots: [],
  scans: {
    scan: {
      over: { L: values },
      x: values.map((_, i) => i),
      columns: [],
      simulate: { kind: "timeCourse", tEval: [0, 1, 2] },
    },
  },
});

let executor: Executor;
beforeAll(async () => {
  const mod = await loadRadauNode();
  executor = wasmExecutor((req) =>
    runTree(mod, req, (wat) => compileModelNode(wat, mod)),
  );
});
afterEach(() => vi.restoreAllMocks());

describe("runValidation with a cache", () => {
  const batches = [
    [1, 2],
    [3, 4],
  ];
  const run = async (cached: boolean) => {
    const model = initModel();
    const cache = cached ? runCache() : undefined;
    const columns: number[][] = [];
    for (const values of batches) {
      const result = await runValidation(batch(values), model, executor, {
        ...(cache ? { cache } : {}),
      });
      values.forEach((_, i) => columns.push(result.column(`scan_${i}.x`)));
    }
    return columns;
  };

  it("compiles a scan's structure once over its batches", async () => {
    const wat = vi.spyOn(KineticModelBuilder.prototype, "buildWat");
    const js = vi.spyOn(KineticModelBuilder.prototype, "buildJs");
    await run(true);
    expect(wat).toHaveBeenCalledTimes(1);
    expect(js).toHaveBeenCalledTimes(1);
    vi.restoreAllMocks();
    const fresh = vi.spyOn(KineticModelBuilder.prototype, "buildWat");
    await run(false);
    expect(fresh).toHaveBeenCalledTimes(batches.length);
  });

  it("gives what fresh calls give", async () => {
    expect(await run(true)).toEqual(await run(false));
  });

  it("keeps a table per base model", async () => {
    const cache = runCache();
    const one = initModel();
    const two = initModel().addParameter("extra", { value: 1 });
    const modelFor = () => one.clone();
    expect(cache.tableFor(one, undefined, modelFor)).toBe(
      cache.tableFor(one, undefined, modelFor),
    );
    expect(cache.tableFor(two, undefined, modelFor)).not.toBe(
      cache.tableFor(one, undefined, modelFor),
    );
  });
});
