/**
 * green-sloth's validations, through ./analysis: a selection of its models
 * (copied with their `validation.ts` and frozen goldens into models/, imports
 * pointed at src) must still reproduce their goldens, on both executors. The
 * selection covers scans, protocols, `pre` runs, edits, stage chains with
 * edits (split below a root), MCA, stability, ops, `returnRhs`, allowFailure
 * and a steady-state model.
 */
import { readdirSync, readFileSync } from "node:fs";
import { beforeAll, describe, expect, it } from "vitest";
import {
  compareValidation,
  type Executor,
  type GoldenFile,
  runValidation,
  simulateExecutor,
  type Validation,
  type ValidationModel,
  wasmExecutor,
} from "../../src/analysis/index.js";
import {
  compileModelNode,
  loadRadauNode,
} from "../../src/backends/wasm/nodeLoader.js";
import { runTree } from "../../src/backends/wasm/opTree.js";
import { simulate } from "../../src/backends/wasm/simulate.js";
import type { EmscriptenModule } from "../../src/backends/wasm/wasmLoader.js";

const MODELS = new URL("./models/", import.meta.url);
const slugs = readdirSync(MODELS);

let mod: EmscriptenModule;
beforeAll(async () => {
  mod = await loadRadauNode();
});

const executors: Record<string, () => Executor> = {
  wasm: () =>
    wasmExecutor((req) =>
      runTree(mod, req, (wat) => compileModelNode(wat, mod)),
    ),
  "per-op": () =>
    simulateExecutor((req) =>
      simulate(mod, req, (wat) => compileModelNode(wat, mod)),
    ),
};

describe.each(Object.keys(executors))("%s executor", (backend) => {
  it.each(slugs)(
    "%s reproduces its goldens",
    { timeout: 600_000 },
    async (slug) => {
      const { initModel } = (await import(
        new URL(`${slug}/model.ts`, MODELS).href
      )) as {
        initModel(): ValidationModel;
      };
      const { validations } = (await import(
        new URL(`${slug}/validation.ts`, MODELS).href
      )) as { validations: Validation[] };
      const golden = JSON.parse(
        readFileSync(new URL(`${slug}/validation.golden.json`, MODELS), "utf8"),
      ) as GoldenFile;
      const failed: string[] = [];
      let compared = 0;
      for (const validation of validations) {
        const started = Date.now();
        const result = await runValidation(
          validation,
          initModel(),
          executors[backend](),
        );
        const rows = compareValidation(validation, result, golden);
        compared += rows.length;
        console.log(
          `${backend} ${slug}/${validation.id}: ${(Date.now() - started) / 1000}s`,
        );
        for (const r of rows) {
          const line = `${r.figure}/${r.series}: max rel. error ${r.relativeError.toExponential(2)} at x=${r.atX} (tolerance ${r.tolerance})`;
          if (!r.passed) failed.push(line);
        }
      }
      expect(failed).toEqual([]);
      expect(compared).toBeGreaterThan(0);
    },
  );
});
