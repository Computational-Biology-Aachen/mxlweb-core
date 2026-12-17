# ADR 0009: Fit Experiments — Time Courses, Protocols, Steady States

**Status:** Implemented
**Scope:** `src-c/fit_experiments.{h,c}`; `src-c/{fit,jacobian,adjoint}_wrapper.c`;
`src-c/radau5_wrapper.c` (`record_point`, `eval_rhs`); `src/modelIr.ts`
(`buildDerivedGradGraph`, `liftSubexpressions`);
`src/index.ts` (`FitExperiment`, `FitInitRequest.experiments`,
`FitProgress.predictions`); `src/backends/wasm/{fitExperiments,fitWorker}.ts`;
`src/fit/{fitConfig.ts,Fit.svelte,FitProtocolEditor.svelte}`;
§2.7: `src/analysis/fit.ts`, `src/fit/{datasets.ts,FitDatasetsEditor.svelte,FitDatasetsChart.svelte}`

---

## 1. Context

The fit pipeline (mxlweb ADR 0004) could only fit one kind of data: a time series
from a single integration over `0 → t_end` with constant parameters. Two further
kinds of measurement are routine for the photosynthesis models this package
serves, and MxlPy already fits both (`fit.steady_state`/`group_steady_state`,
`fit.protocol_time_course`):

- **Steady states under several conditions** — e.g. a light-response curve: one
  observation per condition, each condition setting some parameters (PPFD).
- **Protocol time courses** — a time series under piecewise-constant parameter
  changes at control points, e.g. a PAM/NPQ measurement (actinic light plus
  saturating pulses).

## 2. Decision

### 2.1 One residual over a list of experiments

`fit_init` takes a list of **experiments** whose residual blocks are concatenated
into one least-squares problem. Every experiment starts from the same `y0`:

| kind          | segments                                  | points               |
| ------------- | ----------------------------------------- | -------------------- |
| `timeCourse`  | ≥ 1 (`t_end` + parameter overrides each)  | ascending data times |
| `steadyState` | exactly 1 (its overrides = the condition) | one                  |

A plain time course is the one-segment, no-override special case — the original
behavior is not a second code path. Overrides are one shared list of parameter
indices plus one value row per segment (NaN = keep the trial value), and they
**replace a fitted parameter's trial value**, the same as MxlPy; the UI warns when
a fitted parameter is also overridden, since the fit can then never move it.

NaN observations are missing data and contribute a zero residual, so a
multi-condition table may have gaps.

### 2.2 Protocol semantics match the simulation workers

Segments are integrated in order, carrying the state across boundaries. A data
point at `t` belongs to the segment with `t_prev < t ≤ t_end` (a boundary point
belongs to the _earlier_ segment — the simulation workers drop each later
segment's first sample, so previews and the fit agree), and derived targets are
evaluated with that segment's parameters (`wasmWorker.ts`'s per-point `allPars`).
Integration stops after the segment containing the last data point; data past the
protocol's end is rejected at `fit_init` (`-3`) and, earlier, by `buildFitConfig`.

### 2.3 Steady state by integrating to convergence

Each condition is integrated in growing windows ending at `t = 1, 10, 100, …`
(capped at `ssTMax`, default 1e6), checking `‖dy/dt‖₂ / max(‖y‖₂, 1) < ssTol`
(default 1e-6) after each via `eval_rhs`. A condition whose integration fails or
never converges gets the same finite penalty residual as a failed time course,
so LM's trust region backs away rather than the fit aborting. Newton on
`f(y) = 0` was rejected: it needs a Jacobian, ignores conserved moieties (a
singular system for most of these models), and can converge to unstable or
non-physical roots.

### 2.4 Every backend, sensitivities included

The experiment layout lives in `src-c/fit_experiments.{h,c}` (`ExpProblem`,
`exp_walk`, `exp_residuals`), shared by all three drivers. The analytic-Jacobian
(`lm-jacobian`) and adjoint backends differentiate through it:

- **Protocols.** Segment end times are fixed and the state is continuous, so the
  forward sensitivities `s = ∂y/∂θ` and the adjoint `λ` carry over a boundary
  unchanged. Each piece integrates with its segment's own parameters; the adjoint's
  backward pass also stops at every boundary and Hermite-interpolates only within
  that segment's checkpoints (`f` jumps there).
- **Steady states, by integrating to convergence** — the same definition the residual
  uses. `lm-jacobian` integrates the augmented `[y; s]` system until `‖f_aug‖` settles,
  where `s` is the steady-state sensitivity; the adjoint treats the condition as a
  one-point time course at the convergence time `T*`. Both are exact for the
  integrate-from-`y0` steady state, so conserved moieties need no special handling.
  The implicit-function-theorem alternative (`J·S = −∂f/∂θ`) was rejected: `J` is
  singular for these models' conserved moieties. A condition that never settles keeps
  the penalty residual; `lm-jacobian` gives it zero Jacobian rows, and the adjoint
  gives it no gradient (Adam has no trust region to back away with).
- **Derived targets** need a third generated graph, `derivedGradWat`
  (`buildDerivedGradGraph`): per derived target, `∂d/∂y` and `∂d/∂θ` from one
  reverse pass. The Jacobian row is `∂d/∂y · s + ∂d/∂θ`; the adjoint jump is
  `(∂g/∂d)·∂d/∂y`, plus `(∂g/∂d)·∂d/∂θ` straight into the θ-gradient.
- **No fitted parameter may also be overridden** (`buildFitConfig`, C init `-4`): the
  generated derivatives would still differentiate the overridden value, whose true
  derivative is 0.
- **Gradient graphs are built in A-normal form** (`liftSubexpressions`): every numeric
  subexpression becomes a named intermediate before the reverse pass. Without it, the
  pass copies the forward subtree below each node into its local derivative, so nested
  expressions blow up super-linearly. The NPQ model's 15 KB RHS produced a ~700 KB
  Jacobian module, which `wat-compiler` cannot encode; with lifting it is ~100 KB.

### 2.5 Predictions for display

`fit_get_predictions` re-evaluates the residual at the current estimate and
returns the model value behind every residual entry (NaN for a penalized
experiment). The worker attaches it to every chunk-end `FitProgress` (and
`FitInitResult.initialPredictions`). The steady-state chart plots these directly
— there is no trajectory to preview — so it shows exactly what the optimizer
compared against the data.

### 2.6 Output buffer growth

The integrators' step buffer used to drop steps silently beyond its initial
capacity (2000). Long protocols exceed that easily, so `record_point` now doubles
the buffer instead; `init_output(0, dim)` disables recording for callers that
only need the final state (the steady-state windows).

### 2.7 Several datasets in one fit

The popover's fourth kind, "Several datasets", fits time courses, protocol time
courses and steady-state tables together for one set of parameters. Each dataset has
its own parameter values, initial values, optional unrecorded pre-run and weight. It
runs on the op-tree fit (`buildTreeFit`), not on the flat experiment layout, which has
no pre-runs or per-experiment initial values; `buildDatasetFit` lowers the datasets.

- **Conditions.** A time course or protocol is one scenario; a steady-state table is
  one per row. The measured clock starts at 0, after the pre-run; earlier data is an
  error.
- **Initial values apply after the pre-run**, and what they don't name carries over.
  A scenario's own `initial` applies before its `pre`, so a dataset with a pre-run is
  a chain: a scenario that only hands on the pre-run's final state, and the run `from`
  it. Equal pre-runs are one node of the tree, run once. The dataset's parameter values
  hold during the pre-run too, unless it sets the same name.
- **A value a dataset sets wins over a fitted one** there, with a note; it is an error
  only if every phase of every dataset sets it, as the fit could then never change it.
- **Scale.** One per model quantity, its largest measured magnitude over all datasets
  (one σ per quantity). Rejected: one per dataset, which gives one quantity different
  noise in each, and weighting by the number of points. A dataset's `weight` multiplies
  its squared residuals instead.
- **One backend, one stage.** Forward-sensitivity LM on radau5; no ensemble, no
  curriculum (the datasets share no time axis).
- **Display.** While it runs, the model values at the measured points (§2.5); when it
  ends or is stopped, one dense curve per time course from the fit's own scenarios.
- **Not for** models with NN blocks or initial assignments (`treeFitUnsupported`).

## 3. Consequences

- Protocol and steady-state fits run entirely in WASM under every backend. Recovering
  `k_deprot` from a 2.5× start on the NPQ model's 31-segment, 241-point `Fluo` trace
  takes ~0.2 s with `lm` and ~0.4 s with `lm-jacobian`. The adjoint takes ~13 s for 400
  Adam steps, because it updates in linear space at `lr = 1e-4`.
- Fitting NPQ _values_ directly is out of scope: NPQ is a whole-trace transform
  (`computeNpq` over the Fm′ peaks). Fit the fluorescence trace instead.
- The C layer already supports several time-course experiments (e.g. replicate
  protocols); the UI's one-file kinds use one per fit, and §2.7 goes through the op tree.
- Curriculum stages truncate time-course and protocol data by time as before; a
  steady-state fit always runs as a single stage.
