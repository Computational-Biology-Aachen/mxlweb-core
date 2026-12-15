/**
 * A fit chunk's wall-clock budget (`FitChunkRequest.budgetMs`), through
 * jacobian_wrapper.c's cancel hook (`jacobian_set_cancel_fn`): the C driver
 * polls it after every evaluation and stops the chunk with
 * {@link FIT_CANCELLED} once the budget is spent, its parameters at lmder's
 * last accepted point. The session stays resumable: the next chunk restarts
 * from them. The hook is polled only between evaluations, so one stuck solve
 * still overruns the budget (`FitSession` terminates the worker then).
 *
 * Only the "lm-jacobian" driver has the hook: flat fits with a
 * `jacobianWat` and every tree fit (`layout: "tree"`).
 */
import type { EmscriptenModule } from "./wasmLoader.js";

/** jacobian_wrapper.c's FIT_CANCELLED: the cancel hook stopped the chunk. */
export const FIT_CANCELLED = -3;

export class ChunkBudget {
  private deadline: number | null = null;
  private readonly registered = new WeakSet<EmscriptenModule>();

  /** `now`: the clock, in ms (a test's deterministic one). */
  constructor(private readonly now: () => number = () => performance.now()) {}

  /** Registers the cancel hook in `mod` (once per instance: a rebuilt one registers again). */
  register(mod: EmscriptenModule): void {
    if (this.registered.has(mod)) return;
    const idx = mod.addFunction(() => (this.spent() ? 1 : 0), "i");
    mod._jacobian_set_cancel_fn(idx);
    this.registered.add(mod);
  }

  /** The running chunk's budget is spent (none: never). */
  spent(): boolean {
    return this.deadline !== null && this.now() >= this.deadline;
  }

  /**
   * Runs `chunk` with `budgetMs` from now (undefined: no budget). A budget of
   * 0 stops it after its first evaluation.
   */
  run<T>(budgetMs: number | undefined, chunk: () => T): T {
    this.deadline = budgetMs === undefined ? null : this.now() + budgetMs;
    try {
      return chunk();
    } finally {
      this.deadline = null;
    }
  }
}
