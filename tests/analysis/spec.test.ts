// Ported from green-sloth's tests/validationSpec.test.ts with the engine.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  compareSeries,
  decimate,
  eigenvalues,
  evaluate,
  OPS,
  parse,
  protocolGrid,
  toPython,
  type Frame,
} from "../../src/analysis/index.js";

describe("expressions", () => {
  const resolve = (path: string[]) =>
    path[0] === "a" ? [1, 2, 3] : path[0] === "k" ? 2 : [10, 100, 1000];

  it.each([
    ["a * k + 1", [3, 5, 7]],
    ["-k ^ 2", -4],
    ["2 ^ 3 ^ 2", 512],
    ["log10(b)", [1, 2, 3]],
    ["mean(a)", 2],
    ["std(a)", 1],
    ["last(a) - first(a)", 2],
    ["at(b, 2.2, a)", 100],
    ["(a - a) / k", [0, 0, 0]],
    ["1e-6 * 1e6", 1],
  ])("%s", (src, want) => {
    expect(evaluate(parse(src), resolve)).toEqual(want);
  });

  it.each(["a +", "nope(a)", "(a", "a b", "a $ b"])("rejects %s", (src) => {
    expect(() => parse(src)).toThrow();
  });

  it("refuses to broadcast columns of different lengths", () => {
    expect(() =>
      evaluate(parse("a + b"), (p) => (p[0] === "a" ? [1] : [1, 2])),
    ).toThrow(/length mismatch/);
  });

  it("keeps precedence when translated to Python", () => {
    expect(toPython(parse("-(a + 1) ^ 2"), (p) => p.join("."))).toBe(
      "- ((a + 1) ** (2))",
    );
  });
});

describe("ops match the numpy/scipy reference", () => {
  type Case = {
    op: string;
    args: Record<string, unknown>;
    frame: Frame;
    protocol?: Array<[number, Record<string, number>]>;
    expected: Frame;
  };
  const cases = JSON.parse(
    readFileSync(new URL("./ops.fixtures.json", import.meta.url), "utf8"),
  ) as Case[];

  it("covers every op", () => {
    expect(new Set(cases.map((c) => c.op))).toEqual(new Set(Object.keys(OPS)));
  });

  it.each(cases.map((c, i) => [`${c.op} #${i}`, c] as const))("%s", (_, c) => {
    const out = OPS[c.op].run(c.args, {
      column: (name) => c.frame[name],
      protocol: c.protocol?.map(([duration, set]) => ({ duration, set })),
    });
    for (const [col, want] of Object.entries(c.expected)) {
      expect(out[col]).toHaveLength(want.length);
      want.forEach((v, i) => expect(out[col][i]).toBeCloseTo(v, 9));
    }
  });
});

describe("eigenvalues", () => {
  it("finds real eigenvalues of a triangular matrix, sorted", () => {
    const { real, imag } = eigenvalues([
      [3, 1, 2],
      [0, -1, 4],
      [0, 0, 2],
    ]);
    real.forEach((v, i) => expect(v).toBeCloseTo([-1, 2, 3][i], 12));
    expect(imag).toEqual([0, 0, 0]);
  });

  it("finds a complex pair", () => {
    const { real, imag } = eigenvalues([
      [-1, -2],
      [2, -1],
    ]);
    real.forEach((v) => expect(v).toBeCloseTo(-1, 12));
    imag.forEach((v, i) => expect(v).toBeCloseTo([-2, 2][i], 12));
  });

  it("keeps the trace and the sum of squares of a full matrix", () => {
    // A fixed pseudo-random 6x6 matrix; sum(l) = tr(A), sum(l^2) = tr(A^2).
    let seed = 7;
    const rand = () => (seed = (seed * 16807) % 2147483647) / 2147483647 - 0.5;
    const a = Array.from({ length: 6 }, () => Array.from({ length: 6 }, rand));
    const { real, imag } = eigenvalues(a);
    const trace = a.reduce((t, row, i) => t + row[i], 0);
    const trace2 = a.reduce(
      (t, row, i) => t + row.reduce((u, v, k) => u + v * a[k][i], 0),
      0,
    );
    expect(real.reduce((t, v) => t + v, 0)).toBeCloseTo(trace, 12);
    expect(
      real.reduce((t, v, i) => t + v * v - imag[i] * imag[i], 0),
    ).toBeCloseTo(trace2, 12);
    expect(imag.reduce((t, v) => t + v, 0)).toBeCloseTo(0, 12);
  });
});

describe("decimate", () => {
  const x = Array.from({ length: 10000 }, (_, i) => i + 1);

  it("keeps a one-sample pulse", () => {
    const y = x.map((v) => (v === 5001 ? 100 : 0));
    const out = decimate(x, y, { buckets: 10 });
    expect(out.x.length).toBeLessThan(50);
    expect(Math.max(...out.y)).toBe(100);
  });

  it("keeps early detail on a log axis", () => {
    const out = decimate(x, x, { log: true, buckets: 10 });
    expect(out.x.filter((v) => v <= 10).length).toBeGreaterThan(3);
  });

  it("leaves short lines alone", () => {
    expect(decimate([1, 2], [3, 4]).x).toEqual([1, 2]);
  });
});

describe("comparison", () => {
  it("reports the relative error against the golden's range", () => {
    const { relativeError, atX } = compareSeries([0, 1], [1, 3.5], {
      x: [0, 1],
      y: [1, 3],
    });
    expect(relativeError).toBeCloseTo(0.25);
    expect(atX).toBe(1);
  });

  it("doesn't divide by the range of a series flat to rounding noise", () => {
    const { relativeError } = compareSeries([0, 1], [2, 2.0002], {
      x: [0, 1],
      y: [2, 2 + 1e-14],
    });
    expect(relativeError).toBeCloseTo(0.1);
  });

  it("can compare by position when peak times may differ by a sample", () => {
    const { relativeError } = compareSeries(
      [0.1, 1.1],
      [1, 3],
      { x: [0, 1], y: [1, 3] },
      true,
    );
    expect(relativeError).toBe(0);
  });

  it("fails on NaN", () => {
    const { relativeError } = compareSeries([0, 1], [1, NaN], {
      x: [0, 1],
      y: [1, 3],
    });
    expect(relativeError).toBeNaN();
  });

  it("fails when a golden sample was not simulated", () => {
    expect(() =>
      compareSeries([0, 1], [1, 3], { x: [0, 0.5], y: [1, 3] }),
    ).toThrow(/No simulated point/);
  });
});

it("samples protocols like MxlPy's time_points_per_step", () => {
  expect(
    protocolGrid(
      [
        { duration: 1, set: {} },
        { duration: 2, set: {} },
      ],
      2,
    ),
  ).toEqual([0, 0.5, 1, 2, 3]);
});
