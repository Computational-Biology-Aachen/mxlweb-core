import { describe, expect, it } from "vitest";
import type { SegmentRow } from "../../src/analysis/executor";
import { nearestRows } from "../../src/analysis/nearest";

/** The first row nearest to each kept time, by scanning every row. */
const scan = (run: SegmentRow[], keep: number[]) =>
  keep.map((k) => {
    let best = run[0];
    for (const r of run) if (Math.abs(r.t - k) < Math.abs(best.t - k)) best = r;
    return best;
  });

const rows = (ts: number[]): SegmentRow[] =>
  ts.map((t, i) => ({ node: 0, op: 0, t, x: [i], p: [] }));

/** Deterministic pseudo-random numbers (mulberry32). */
function random(seed: number) {
  return () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let z = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    z = (z + Math.imul(z ^ (z >>> 7), 61 | z)) ^ z;
    return ((z ^ (z >>> 14)) >>> 0) / 4294967296;
  };
}

describe("nearestRows", () => {
  it("picks the first nearest row on ties and duplicate times", () => {
    const run = rows([0, 1, 1, 2, 4]);
    // 0.5 ties 0 and 1 -> the earlier; 1 has two rows -> the first; 3 ties 2 and 4
    expect(nearestRows(run, [0.5, 1, 1.4, 3, -1, 9])).toEqual(
      scan(run, [0.5, 1, 1.4, 3, -1, 9]),
    );
    expect(nearestRows(run, [1]).map((r) => r.x[0])).toEqual([1]);
  });

  it("matches a scan of every row on random sorted and unsorted runs", () => {
    const rand = random(7);
    for (let trial = 0; trial < 200; trial++) {
      const n = 1 + Math.floor(rand() * 30);
      // coarse grid, so duplicate times and exact ties are common
      let ts = Array.from({ length: n }, () => Math.round(rand() * 20) / 4);
      if (trial % 3 !== 0) ts = ts.sort((a, b) => a - b);
      const keep = Array.from(
        { length: 1 + Math.floor(rand() * 20) },
        () => Math.round(rand() * 24 - 2) / 8,
      );
      const run = rows(ts);
      expect(nearestRows(run, keep)).toEqual(scan(run, keep));
    }
  });

  it("returns undefined for an empty run, as the scan did", () => {
    expect(nearestRows([], [1])).toEqual([undefined]);
  });
});
