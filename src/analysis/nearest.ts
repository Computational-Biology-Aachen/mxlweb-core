import type { SegmentRow } from "./executor.js";

/**
 * For each `keep` time the first row of `run` nearest to it. Rows sorted by
 * time take a binary search (O(K log N)) instead of a scan of every row per
 * kept time, which took minutes for a dense `tEval`; unsorted rows still scan.
 */
export function nearestRows(run: SegmentRow[], keep: number[]): SegmentRow[] {
  const sorted = run.every((r, i) => i === 0 || run[i - 1].t <= r.t);
  return keep.map((k) => {
    if (!sorted) {
      let best = run[0];
      for (const r of run)
        if (Math.abs(r.t - k) < Math.abs(best.t - k)) best = r;
      return best;
    }
    // hi = the first row with t >= k
    let lo = 0;
    let hi = run.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (run[mid].t < k) lo = mid + 1;
      else hi = mid;
    }
    if (hi === 0) return run[0];
    // the first of the rows sharing the time of the last row before k
    let below = hi - 1;
    while (below > 0 && run[below - 1].t === run[below].t) below--;
    if (hi === run.length) return run[below];
    return Math.abs(run[below].t - k) <= Math.abs(run[hi].t - k)
      ? run[below]
      : run[hi];
  });
}
