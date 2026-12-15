/**
 * Moving step boundaries' rows dτ/dθ (expression step durations, MxlPy
 * `_native_tree.duration_gradient`), computed on the host at the run's
 * start with the AST derivative behind the models' gradient codegen
 * (`Base.pushGradient`, mathml `gradient`). Internal.
 */
import { gradient } from "../mathml/index.js";
import type { DurationTerm } from "./executor.js";
import { evaluate } from "./expr.js";

const plainName = (scoped: string): [string, string] => {
  const [scope, ...rest] = scoped.split(".");
  return [scope, rest.join(".")];
};

/**
 * D (a moving boundary's term) / d parameters at the root's start, gated
 * as MxlPy's `duration_gradient`: read in the root's start model, over its
 * parameters only, none set on the node's path. Where MxlPy falls back to
 * its Python carriers, this throws.
 */
export function durationGradient(
  term: DurationTerm,
  root: { model: number; parNames: string[]; p: number[]; fixed: Set<string> },
): Map<string, number> {
  const what = `the moving step boundary "${term.expr.toJs()}"`;
  if (term.model !== root.model) {
    throw new Error(
      `${what} is read after an edit: MxlPy runs its sensitivities`,
    );
  }
  const symbols = [...term.expr.getSymbols(new Set())];
  const reads = symbols.map((s) => {
    const [scope, name] = plainName(s);
    if (scope !== "param" || !root.parNames.includes(name)) {
      throw new Error(
        `${what} reads "${s}", not a parameter: MxlPy runs its sensitivities`,
      );
    }
    return name;
  });
  const set = reads.filter((k) => root.fixed.has(k));
  if (set.length > 0) {
    throw new Error(
      `${what} reads parameters its scenario sets (${set.join(", ")}): MxlPy runs its sensitivities`,
    );
  }
  const at = (path: string[]) => {
    const q = root.parNames.indexOf(path.slice(1).join("."));
    return root.p[q];
  };
  const grads = gradient(term.expr, symbols);
  const out = new Map<string, number>();
  symbols.forEach((s, i) => {
    const d = evaluate(grads.get(s)!, at);
    if (typeof d !== "number" || !Number.isFinite(d)) {
      throw new Error(`${what}: its gradient isn't a finite number`);
    }
    out.set(reads[i], (out.get(reads[i]) ?? 0) + d);
  });
  return out;
}

/**
 * D (the sum of `terms`) / dθ: each term's {@link durationGradient} times
 * the root's dp/dθ (`pSens`, θ rows over `root.parNames`).
 */
export function durationRow(
  terms: DurationTerm[],
  root: { model: number; parNames: string[]; p: number[]; fixed: Set<string> },
  pSens: number[][],
): number[] {
  const out = pSens.map(() => 0);
  for (const term of terms) {
    for (const [name, d] of durationGradient(term, root)) {
      const q = root.parNames.indexOf(name);
      pSens.forEach((pRow, r) => (out[r] += d * pRow[q]));
    }
  }
  return out;
}
