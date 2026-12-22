/**
 * Public entry point for `@computational-biology-aachen/mxlweb-core`.
 *
 * Re-exports the model builders ({@link ModelBuilderBase}, the kinetic, ODE, and
 * steady-state builders), the intermediate representation, the JS integrator
 * types, and the UDE/NODE correction-term generator ({@link buildNNBlock},
 * ADR 0005 in the mxlweb repo), and
 * defines the message protocol exchanged with the compute web workers
 * ({@link SimulationRequest} / {@link SimulationResult} / {@link SimulationError}).
 *
 * @module
 */

import type { EventsWire } from "./events.js";
import type { TreeFitWire } from "./backends/wasm/treeFit.js";

export * from "./data.js";
export * from "./events.js";
export * from "./modelBuilderBase.js";
export * from "./units/index.js";
export * from "./modelIr.js";
export * from "./kineticModelBuilder.js";
export * from "./nnBlock.js";
export * from "./identifiers.js";
export * from "./pyString.js";
export * from "./odeModelBuilder.js";
export * from "./steadyStateModelBuilder.js";
export type { TreeFitPrior, TreeFitWire } from "./backends/wasm/treeFit.js";
export type { TreeFitHost } from "./analysis/fitHost.js";

/**
 * A request posted to a compute worker to run one simulation.
 *
 * The model is shipped as source strings — `rhsWat` (the right-hand side as
 * WAT, run by the C solvers in WASM) — plus the functions for
 * computing and selecting derived quantities, the initial state, parameters,
 * time span and chosen `method`. An optional `protocol` splits the run into
 * segments whose entries override named parameters (e.g. a changing light
 * intensity); `rtol`/`atol` tune solver tolerances. `requestId` correlates the
 * matching {@link SimulationResult}.
 */
export interface SimulationRequest {
  // Required; don't change!
  requestId: string;
  /** WAT module string of the right-hand side (method 'radau5', 'dop853', 'dopri5', 'lsoda', 'cvode_bdf' or 'cvode_adams') */
  rhsWat: string;
  allDerivedFn: string;
  selectDerivedFn: string;
  initialValues: number[];
  rhsNames: Array<string>;
  allDerivedNames: Array<string>;
  selectDerivedNames: Array<string>;
  tEnd: number;
  nTimePoints: number;
  pars: number[];
  method: string;
  calculateDerived: boolean;
  // Optional
  type?: string;
  parNames?: string[];
  protocol?: Array<{ t_end: number } & Record<string, number>>;
  /** Relative solver tolerance (default 1e-6). */
  rtol?: number;
  /** Absolute solver tolerance (default 1e-8). */
  atol?: number;
  /**
   * Output exactly these ascending times, inside [0, tEnd], from the solver's
   * own dense output, instead of `nTimePoints` interpolated ones. Times outside the span or out of order are an error.
   */
  tEval?: number[];
  /**
   * Start time of the integration (default 0), so a model reading `time` sees
   * it: `tEval` then lies inside [tStart, tEnd], and a steady state starts its
   * windows there. Not with `protocol`.
   */
  tStart?: number;
  /** Integrate until steady, returning that one state. */
  steadyState?: { tol?: number; tMax?: number };
  /** Also return dy/dt at each output point. */
  returnRhs?: boolean;
  /**
   * The model's events (`buildWatEvents`): without them the run ignores the
   * events. An output time on an event has the state after it. Not with a
   * `tStart` other than 0.
   */
  events?: EventsWire;
}

/**
 * A user-facing error from a failed simulation: a `message`, actionable `hints`,
 * and — when the failure is a non-finite derivative — the offending `dxdt` and
 * `args` values to aid debugging.
 */
export interface SimulationError {
  message: string;
  hints: Array<string>;
  dxdt?: Array<{ name: string; val: number }>;
  args?: Array<{ name: string; val: number }>;
}

/**
 * The result posted back from a worker: the sampled `time` points and state
 * `values`, the `requestId` of the originating {@link SimulationRequest}, and an
 * `err` if the run failed.
 */
export interface SimulationResult {
  time: number[];
  values: number[][];
  requestId?: string;
  err?: SimulationError;
  /** dy/dt per output point, if `returnRhs` was requested. */
  rhs?: number[][];
  /** The state at the end of integration (WASM), for chaining runs. */
  finalState?: number[];
}

/**
 * Fitting a model's parameters to uploaded data (ADR 0004 in the mxlweb repo)
 * runs entirely inside the WASM backend: `fitWorker.ts` vendors cminpack's
 * `lmdif` alongside the Radau5/DOP853/DOPRI5/LSODA integrators (mxlweb-core's
 * `build:wasm`), so the fit's inner loop never crosses the JS↔WASM boundary
 * per trial parameter set. Fitting runs in chunks — call {@link FitChunkRequest}
 * repeatedly and report {@link FitProgress} between chunks — so the caller can
 * show live progress and cancel by simply not requesting the next chunk.
 */
export type FitSolver = "radau5" | "dop853" | "dopri5" | "lsoda";

/**
 * Which algorithm actually ran a fit session (ADR 0005). Chosen once, inside
 * `fit_init`, and never user-facing — see {@link FlatFitInitRequest.backend}.
 */
export type FitBackend = "lm" | "adjoint";

/**
 * Backend-agnostic reason a fit session stopped (ADR 0005 §2.5). `lmdif`'s
 * raw `info` code is mapped onto this in `fitWorker.ts` rather than surfaced
 * directly, so callers never need to know which backend ran:
 *
 * | `info`            | MINPACK meaning                         | reason                |
 * | ------------------ | --------------------------------------- | --------------------- |
 * | 1, 3               | sum-of-squares reduction below `ftol`   | `converged_residual`  |
 * | 2                  | solution change below `xtol`            | `converged_step`      |
 * | 4, 8               | residuals ⊥ Jacobian columns (`gtol`)   | `converged_gradient`  |
 * | 6, 7               | `ftol`/`xtol` too small to improve      | `plateau`              |
 * | 5                  | `maxIterations` exhausted               | `budget_reached`      |
 * | -2 (custom)        | `targetResidualNorm` crossed            | `target_reached`      |
 * | 0, other negative  | bad input / genuine failure             | `error`                |
 *
 * `converged_step` has no "adjoint" equivalent (a first-order optimizer's
 * step size reflects its learning-rate schedule, not solution proximity) and
 * is never emitted on that path.
 */
export type FitStopReason =
  | "converged_residual"
  | "converged_gradient"
  | "converged_step"
  | "plateau"
  | "target_reached"
  | "budget_reached"
  | "error";

/**
 * One fit target: either a raw state variable or a derived quantity computed
 * by `derivedWat` (see {@link FitInitRequest}). `scale` normalizes this
 * target's residuals (e.g. `max(|data|)` for its column) so targets of very
 * different magnitude (a concentration vs. a flux) contribute comparably to
 * the fit's loss.
 */
export interface FitTarget {
  kind: "state" | "derived";
  /** Index into y[] (kind="state") or derivedWat's output buffer (kind="derived"). */
  index: number;
  scale: number;
}

/**
 * One block of fit data (ADR 0009). Every experiment starts from the same
 * `y0`; their residuals are concatenated into one least-squares problem.
 *
 * - `timeCourse`: data at ascending `dataT`, integrated from t=0. With a
 *   `protocol`, parameters are overridden piecewise-constant per segment
 *   (same shape and semantics as {@link SimulationRequest.protocol}; every
 *   `dataT` must be <= the last segment's `t_end`).
 * - `steadyState`: one observation per target at the steady state reached
 *   under `overrides` (parameter name -> value), integrated to convergence.
 *
 * `dataY` is target-major within the experiment: `dataY[k * nPoints + j]`
 * is target k's value at point j (nPoints = `dataT.length`, or 1 for a
 * steady state). NaN marks a missing observation.
 *
 * Overrides (protocol entries and steady-state conditions alike) replace a
 * fitted parameter's trial value, the same as MxlPy.
 */
export type FitExperiment =
  | {
      kind: "timeCourse";
      dataT: number[];
      dataY: number[];
      protocol?: Array<{ t_end: number } & Record<string, number>>;
    }
  | {
      kind: "steadyState";
      overrides: Record<string, number>;
      dataY: number[];
    };

/**
 * One-time setup for a fit session: the flat experiment layout
 * ({@link FlatFitInitRequest}, the default) or scenario conditions as one op
 * tree ({@link TreeFitInitRequest}). Follow with one or more
 * {@link FitChunkRequest}s, then a {@link FitFreeRequest}; chunks, progress
 * and free work the same for both.
 */
export type FitInitRequest = FlatFitInitRequest | TreeFitInitRequest;

/**
 * Scenario conditions through the C op-tree fit (`jacobian_init_tree`):
 * `analysis`'s `buildTreeFit` builds the wire on the main thread, the worker
 * only registers the models and starts the session. Levenberg–Marquardt with
 * forward sensitivities; `FitProgress.params` are the θ values, in
 * `thetaNames` order.
 */
export interface TreeFitInitRequest extends TreeFitWire {
  layout: "tree";
  requestId: string;
  /** As {@link FlatFitInitRequest.targetResidualNorm}. */
  targetResidualNorm?: number;
  /** As {@link FlatFitInitRequest.progressUpdateInterval}. */
  progressUpdateInterval?: number;
}

/**
 * The flat experiment layout (ADR 0009): compiles `rhsWat` (and
 * `derivedWat`, if any target has kind="derived") and calls the WASM
 * `fit_init` (or its gradient variants).
 */
export interface FlatFitInitRequest {
  layout?: "flat";
  requestId: string;
  rhsWat: string;
  /** Required iff some target has kind="derived" — see `irToWatDerived`. */
  derivedWat?: string;
  /** Size of derivedWat's output buffer (0 if derivedWat is omitted). */
  nDerived: number;
  /**
   * The backward/VJP WAT module (ADR 0005 §2.3.4, `ModelBuilderBase.
   * buildAdjointWat`) — required iff `backend === "adjoint"`, generated
   * lazily by the caller only when actually requesting that backend
   * (mirrors `derivedWat`'s own optional/on-demand pattern). Ignored under
   * `"lm"`, which has no use for analytic derivatives at all. Derived
   * targets additionally need `derivedGradWat`.
   */
  adjointWat?: string;
  /**
   * The forward-sensitivity augmented-system WAT module (`ModelBuilderBase.
   * buildJacobianWat`, `modelIr.ts`'s `buildJacobianGraph`) — when present,
   * the `"lm"` backend uses `jacobian_wrapper.c`'s analytic-Jacobian `lmder`
   * path instead of `fit_wrapper.c`'s finite-difference `lmdif`, in place of
   * (not alongside) `backend: "adjoint"`: small trained NN blocks make
   * finite differences numerically unreliable (a `scale`-damped output can
   * fall below the perturbation noise floor) without needing Adam's much
   * slower per-step convergence. Ignored under `backend: "adjoint"`.
   * Reported to the caller as an ordinary `"lm"` result either way (`ADR
   * 0005 §2.4`'s "the audience should never need to know an optimizer
   * choice exists" — this is one more such choice, not a new backend).
   * Derived targets additionally need `derivedGradWat`.
   */
  jacobianWat?: string;
  /**
   * Gradients of the derived targets with respect to the state and to the
   * fitted parameters (`ModelBuilderBase.buildWatDerivedGrad`, in `fitIdx`
   * order) — required iff `adjointWat` or `jacobianWat` is used with a
   * `kind: "derived"` target. Ignored by the finite-difference path.
   */
  derivedGradWat?: string;
  y0: number[];
  /** Full parameter vector — fixed values stay put; fitted values (selected
   * by `fitIdx`) are the initial guess. */
  pars: number[];
  /** Indices into `pars` of the parameters being fit. */
  fitIdx: number[];
  /** Per fit parameter: true = fit in log-space (requires pars[fitIdx[i]] > 0
   * — guarantees positivity without a bounded solver; see ADR 0004 §2.4). */
  logFlags: boolean[];
  targets: FitTarget[];
  /** The data to fit (ADR 0009) — every backend handles every experiment
   * kind, but `"adjoint"` and the `jacobianWat` path reject a fitted
   * parameter that a protocol/condition also overrides. */
  experiments: FitExperiment[];
  /** Names matching `pars`, used to resolve protocol/condition override
   * keys to indices. Required iff any experiment overrides a parameter. */
  parNames?: string[];
  /** Steady-state convergence: ||dy/dt|| / max(||y||, 1) below this.
   * Default 1e-6. */
  ssTol?: number;
  /** Steady-state experiments that haven't converged by this time count as
   * failed (penalty residual). Default 1e6. */
  ssTMax?: number;
  solver: FitSolver;
  rtol: number;
  atol: number;
  /** Stop as soon as the residual norm drops to or below this (reported as
   * `reason: "target_reached"`) — undefined relies on the backend's own
   * convergence criteria only. Shared across both backends (ADR 0005 §2.5). */
  targetResidualNorm?: number;
  /** "adjoint" backend only: stop once the loss gradient's norm drops below
   * this. Ignored under "lm" (see `FitStopReason`'s `converged_gradient`,
   * which "lm" derives from `lmdif`'s own `gtol` instead). */
  gradNormTol?: number;
  /** "adjoint" backend only: stop if the loss hasn't improved by at least
   * `minDelta` for `patience` consecutive iterations. */
  plateau?: { patience: number; minDelta: number };
  /** Escape hatch for tests/debugging only — never wired into `FitEditor`.
   * Omitted, backend selection is automatic and made entirely client-side
   * (ADR 0005 §2.4): any active NN block forces `"adjoint"` unconditionally;
   * a purely mechanistic model with many fitted parameters falls back to a
   * measured-cost check against `fitIdx.length` and the wall-clock cost of
   * one forward solve. Either way the decision (and, when `"adjoint"`,
   * generating `adjointWat`) happens before this request is even built. */
  backend?: FitBackend;
  /** Fires an extra {@link FitProgress} (`intermediate: true`) every this
   * many evaluations/steps *within* a chunk — independent of the actual
   * per-chunk budget a backend needs for correctness (ADR 0005 §2.5's own
   * `chunkMaxfev`, which for "lm"/"lm-jacobian" has to stay large enough
   * for the optimizer to make real progress, often far more than a UI
   * would want between redraws). Undefined or <=0 disables mid-chunk
   * reporting — the caller only ever sees the one `FitProgress` per actual
   * `FitChunkRequest`, as before this field existed. */
  progressUpdateInterval?: number;
}

export interface FitInitResult {
  requestId: string;
  ok: boolean;
  error?: string;
  /** Tree fits whose model fails at the start: the first observed node that
   * fails (a moving condition: after the nodes). A failing unrecorded prefix
   * isn't reported itself, only the first node run from it. */
  failedNode?: number;
  /** Residual norm at the initial guess, before any fit_chunk call — present
   * iff ok=true. Lets a progress/convergence plot anchor at nfev=0 instead
   * of starting from whatever the first chunk happens to reach. */
  initialResidualNorm?: number;
  /** Like {@link FitProgress.predictions}, at the initial guess. */
  initialPredictions?: number[];
  /**
   * The session's chunks honour {@link FitChunkRequest.budgetMs} (the
   * analytic-Jacobian "lm" driver: flat fits with `jacobianWat`, every tree
   * fit); false when they don't, absent when `ok` is false.
   */
  cancellable?: boolean;
}

/**
 * Runs the active backend for at most `maxIterations` more units of work,
 * continuing from wherever the previous chunk left off (a restart, not a
 * true resume — see ADR 0004 §2.7). The unit is backend-specific: function
 * evaluations under "lm" (this field was `maxfev` before ADR 0005), optimizer
 * steps under "adjoint". Send another `FitChunkRequest` while the resulting
 * {@link FitProgress}'s `done` is false to keep going; simply stop sending
 * them to cancel.
 */
export interface FitChunkRequest {
  requestId: string;
  maxIterations: number;
  /**
   * Wall-clock budget of this chunk in ms, from its start
   * (`performance.now()`): the chunk stops after the evaluation that spends
   * it, `done: false`, and the next chunk resumes from the best parameters
   * so far. Only where {@link FitInitResult.cancellable}; absent: no budget.
   * One evaluation (a solve) can still overrun it.
   */
  budgetMs?: number;
}

/**
 * Progress/result from one chunk — shape shared by both backends (ADR 0005
 * §2.5), so callers never need to know which one ran. `done` is false only
 * when `reason` is undefined (still running); see {@link FitStopReason} for
 * every way a session can finish, including the `lmdif`→reason mapping.
 */
export interface FitProgress {
  requestId: string;
  backend: FitBackend;
  nfev: number;
  residualNorm: number;
  /** "adjoint" backend only; absent under "lm". */
  gradNorm?: number;
  params: number[];
  /** "lm" (finite-difference) backend only: the model value behind every
   * residual entry at `params`, concatenated per experiment in the same
   * layout as each {@link FitExperiment}'s `dataY`. NaN where an
   * experiment's integration failed or never reached steady state. */
  predictions?: number[];
  done: boolean;
  /** Present iff done. */
  reason?: FitStopReason;
  err?: SimulationError;
  /** True for a mid-chunk report fired by `progressUpdateInterval`
   * (`FitInitRequest`'s own doc comment) — purely a display signal, not a
   * "this chunk is finished" one. Always paired with `done: false` and no
   * `reason`/`err`; a caller should update its display from these but
   * never treat one as reason to decide whether to request another chunk,
   * run stall/patience tracking, or otherwise treat the fit session as
   * having advanced a real step — that bookkeeping belongs only on the
   * ordinary (non-intermediate) `FitProgress` a `FitChunkRequest` itself
   * resolves with. Absent (not just `false`) on every other report. */
  intermediate?: boolean;
  /** True when {@link FitChunkRequest.budgetMs} cut the chunk short
   * (`done: false`): it ran out of wall clock, not of `maxIterations`. With
   * `err`: it overran the budget and `FitSession` terminated the worker. */
  budgetSpent?: boolean;
}

export interface FitFreeRequest {
  requestId: string;
}
