/**
 * The internal pullback helpers (src/analysis/pullback.ts): cotangents by
 * (time × observable) onto a taped tree's rows, as MxlPy's
 * `NativeTree._cotangents`, and an adjoint's (root, name) θ back onto names.
 */
import { describe, expect, it } from "vitest";
import { rowCotangents, wrtGradient } from "../../src/analysis/pullback.js";
import { OT, type TreeRequest } from "../../src/backends/wasm/opTree.js";

/**
 * Node 0 (a root at offset 0): two integrations recording [0, 1] and [1, 2]
 * (a forward grid repeats the step boundary), EMIT shifting by 2; node 1 (its
 * child, at offset 2): one integration recording [0, 1], EMIT by 1.
 */
const req: TreeRequest = {
  type: "opTree",
  requestId: "",
  models: [{ rhsWat: "", fnWats: [], nY: 2, nPars: 1 }],
  parent: [-1, 0],
  nodeModel: [0, 0],
  flags: [1, 1],
  opStart: [0, 4],
  opCount: [4, 3],
  opCode: [
    OT.RESTART,
    OT.INTEGRATE,
    OT.INTEGRATE,
    OT.EMIT,
    OT.RESTART,
    OT.INTEGRATE,
    OT.EMIT,
  ],
  opIarg: [0, 0, 1, 2, 2, 2, 3],
  opDarg: [0, 0, 3, 6, 7, 7, 10],
  iargs: [2, 2, 2],
  dargs: [1, 0, 1, 2, 1, 2, 2, 1, 0, 1, 1],
  rootX: [0, 0],
  rootP: [0],
  rootOffset: [0],
  solverId: 0,
  rtol: 1e-8,
  atol: 1e-8,
  nmax: 0,
};
const result = {
  node: [0, 0, 0, 0, 1, 1],
  op: [1, 1, 2, 2, 5, 5],
  tLocal: [0, 1, 1, 2, 0, 1],
};
const observables = [["x", "y"]];
const scenarioOf = ["a", "b"];

describe("rowCotangents", () => {
  it("sums replicates onto the first row at their time, NaN weighting nothing", () => {
    const rows = rowCotangents(req, result, observables, scenarioOf, {
      a: { time: [1, 1, 2], values: { x: [1, 2, 4], y: [NaN, 1, 0] } },
      b: { time: [3, 2], values: { x: [5, 7] } },
    });
    expect(rows).toEqual([
      [0, 0],
      [3, 1],
      [0, 0],
      [4, 0],
      [7, 0],
      [5, 0],
    ]);
  });

  it("puts a steady state's (NaN time) cotangent on the first row", () => {
    const rows = rowCotangents(req, result, observables, scenarioOf, {
      b: { time: [NaN], values: { y: [2] } },
    });
    expect(rows[4]).toEqual([0, 2]);
  });

  it("refuses times that aren't output times, and unknown names", () => {
    expect(() =>
      rowCotangents(req, result, observables, scenarioOf, {
        a: { time: [1.5], values: { x: [1] } },
      }),
    ).toThrow(/Cotangent times 1.5 of "a" aren't output times/);
    expect(() =>
      rowCotangents(req, result, observables, scenarioOf, {
        a: { time: [1], values: { z: [1] } },
      }),
    ).toThrow(/weight "z", not an output/);
    expect(() =>
      rowCotangents(req, result, observables, scenarioOf, {
        c: { time: [1], values: { x: [1] } },
      }),
    ).toThrow(/"c", which no node outputs/);
  });
});

describe("wrtGradient", () => {
  it("sums each name's blocks over the roots", () => {
    expect(
      wrtGradient(["0:a", "0:k", "1:a", "1:k"], [1, 2, 3, 4], ["k", "a", "z"]),
    ).toEqual([6, 4, 0]);
  });
});
