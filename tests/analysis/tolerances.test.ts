import { describe, expect, it } from "vitest";
import { radau5Tolerances } from "../../src/analysis/helpers.js";

describe("radau5Tolerances", () => {
  it("is the inverse of RADAU5's 0.1 rtol^(2/3), as MxlPy's", () => {
    const [r, a] = radau5Tolerances(1e-8, 1e-10);
    // MxlPy: (10 * 1e-8) ** 1.5 = 3.1623e-11
    expect(r / 1e-11).toBeCloseTo(Math.sqrt(10), 12);
    expect(0.1 * r ** (2 / 3)).toBeCloseTo(1e-8, 20);
    expect(a / r).toBeCloseTo(1e-10 / 1e-8, 14);
  });

  it("stays above RADAU5's lower limit", () => {
    expect(radau5Tolerances(1e-12, 1e-12)[0]).toBe(1e-14);
  });
});
