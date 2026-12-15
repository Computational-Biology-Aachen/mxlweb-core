/**
 * The host side of `TreeAdjoint.backward` for a wire of
 * `lowerSegment(..., { adjoint: true })`: its θ back onto names.
 * `runTreeAdjoint` stays the low-level API. Internal: not exported from
 * `./analysis` until a site uses it.
 */

/**
 * The gradient over `wrt` (parameter names) of an adjoint's dθ over
 * `theta` ("root:name", `lowerSegment`): each name's blocks summed, i.e.
 * θ feeding every root's parameter of its name and every switch default
 * of it. The roots' starts count as given: a host-side `initialise` or
 * `set` before a root (a scenario's own `parameters` / `initial`) isn't
 * pulled back here.
 */
export function wrtGradient(
  theta: string[],
  grad: ArrayLike<number>,
  wrt: string[],
): number[] {
  const out = wrt.map(() => 0);
  theta.forEach((label, j) => {
    const q = wrt.indexOf(label.slice(label.indexOf(":") + 1));
    if (q >= 0) out[q] += grad[j];
  });
  return out;
}
