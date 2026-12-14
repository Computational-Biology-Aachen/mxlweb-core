/**
 * The op-tree fit's model functions against op_tree.h's `OtModel` convention,
 * checked by central finite differences of the plain RHS (JS codegen):
 *
 * - `buildJacobianWat(names, nExtra)`: the augmented RHS, n_y (1 + n_dir)
 *   values, direction-major (`z[n_y + j n_y + k]` = s_{k,j}). Direction j <
 *   names.length gets J s_j + df/dp[names[j]], the nExtra after it J s_j
 *   (`aug_general`'s state-only directions).
 * - `buildWatValuesGrad(values)`: per SET value [d/dx (n_y), d/dp (n_pars)].
 */
import { KineticModelBuilder } from "../src/kineticModelBuilder.js";
import { mathImports } from "../src/backends/wasm/wat-codegen.js";
import { Mul, Name, Num, parseExpression } from "../src/mathml/index.js";
import wat2wasm from "wat-compiler";
import { describe, expect, it } from "vitest";

type Fn = (t: number, y: number[], p: number[]) => number[];

/** A `fcn(n, t, y, out, pars)` WAT module as y, p -> out (nOut values). */
function compile(
  wat: string,
  nIn: number,
  nOut: number,
  nPars: number,
): (y: number[], p: number[]) => number[] {
  const memory = new WebAssembly.Memory({ initial: 4 });
  const instance = new WebAssembly.Instance(
    new WebAssembly.Module(wat2wasm(wat)),
    { env: { memory }, math: mathImports() },
  );
  const fcn = instance.exports.fcn as (
    n: number,
    t: number,
    y: number,
    f: number,
    p: number,
  ) => void;
  const heap = new Float64Array(memory.buffer);
  const yAt = 0;
  const fAt = nIn;
  const pAt = nIn + nOut;
  return (y, p) => {
    heap.set(y, yAt);
    heap.set(p, pAt);
    fcn(nIn, 0, yAt * 8, fAt * 8, pAt * 8);
    return Array.from(heap.subarray(fAt, fAt + nOut));
  };
  void nPars;
}

const diff = (g: (x: number[]) => number, x: number[], i: number, h = 1e-6) => {
  const hi = [...x];
  const lo = [...x];
  hi[i] += h;
  lo[i] -= h;
  return (g(hi) - g(lo)) / (2 * h);
};

/** A <-> B, B -> C with parameters [k1, k2, k3]: dp directions out of order. */
function model() {
  return new KineticModelBuilder()
    .addVariable("A", { value: 1 })
    .addVariable("B", { value: 1 })
    .addVariable("C", { value: 0 })
    .addParameter("k1", { value: 0.7 })
    .addParameter("k2", { value: 0.3 })
    .addParameter("k3", { value: 1.9 })
    .addReaction("v1", {
      fn: new Mul([new Name("k1"), new Name("A"), new Name("A")]),
      stoichiometry: [
        { name: "A", value: new Num(-1) },
        { name: "B", value: new Num(1) },
      ],
    })
    .addReaction("v2", {
      fn: new Mul([new Name("k2"), new Name("k3"), new Name("B")]),
      stoichiometry: [
        { name: "B", value: new Num(-1) },
        { name: "C", value: new Num(1) },
      ],
    });
}

describe("buildJacobianWat: op_tree.h's augmented layout", () => {
  for (const nExtra of [0, 2]) {
    it(`direction-major, df/dp on the parameter directions only (nExtra ${nExtra})`, () => {
      const m = model();
      const rhs = new Function(`return (${m.buildJs()})`)() as Fn;
      const names = ["k3", "k1"];
      const nY = 3;
      const nDir = names.length + nExtra;
      const nAug = nY * (1 + nDir);
      const pars = m.resolveParameters();
      const parNames = m.getParameterNames();
      const run = compile(m.buildJacobianWat(names, nExtra), nAug, nAug, 3);
      const y = [1.3, 0.6, 0.2];
      const s = Array.from({ length: nDir }, (_, j) =>
        Array.from({ length: nY }, (_, k) => 0.3 * (j + 1) - 0.7 * k),
      );
      const out = run([...y, ...s.flat()], pars);
      const f = rhs(0, y, pars);
      for (let k = 0; k < nY; k++) {
        expect(out[k]).toBeCloseTo(f[k], 12);
        for (let j = 0; j < nDir; j++) {
          let want = 0;
          for (let m2 = 0; m2 < nY; m2++) {
            want += diff((yy) => rhs(0, yy, pars)[k], y, m2) * s[j][m2];
          }
          if (j < names.length) {
            const q = parNames.indexOf(names[j]);
            want += diff((pp) => rhs(0, y, pp)[k], pars, q);
          }
          expect(out[nY + j * nY + k]).toBeCloseTo(want, 7);
        }
      }
    });
  }
});

describe("buildWatValuesGrad: SET value gradients", () => {
  it("[d/dx, d/dp] per value equals finite differences", () => {
    const m = model();
    const exprs = ["k1 * A + B^2", "k3 / C", "2 * k2"].map((e) =>
      parseExpression(e),
    );
    const nY = 3;
    const nP = 3;
    const values = compile(m.buildWatValues(exprs), nY, exprs.length, nP);
    const grads = compile(
      m.buildWatValuesGrad(exprs),
      nY,
      exprs.length * (nY + nP),
      nP,
    );
    const y = [1.3, 0.6, 0.2];
    const p = [0.7, 0.3, 1.9];
    const g = grads(y, p);
    exprs.forEach((_, i) => {
      const xp = [...y, ...p];
      for (let j = 0; j < nY + nP; j++) {
        const want = diff((v) => values(v.slice(0, nY), v.slice(nY))[i], xp, j);
        expect(g[i * (nY + nP) + j]).toBeCloseTo(want, 6);
      }
    });
  });
});

describe("KineticModelBuilder.conservationLaws", () => {
  it("spans the left null space of the stoichiometry", () => {
    // A -> B -> C: one law, A + B + C; with C -> 0 none
    const m = model();
    expect(m.conservationLaws()).toEqual([[1, 1, 1]]);
    m.addReaction("out", {
      fn: new Name("C"),
      stoichiometry: [{ name: "C", value: new Num(-1) }],
    });
    expect(m.conservationLaws()).toEqual([]);
  });

  it("is empty when a coefficient isn't a number", () => {
    const m = model();
    m.addReaction("v3", {
      fn: new Name("A"),
      stoichiometry: [{ name: "A", value: new Name("k1") }],
    });
    expect(m.conservationLaws()).toEqual([]);
  });
});
