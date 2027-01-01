<!--
 @component
 Fit a model's parameters to uploaded data, single-model or ensemble
 (ADR 0004, ADR 0006).

 Runs entirely against the WASM backend (radau5): fitWorker.ts vendors
 cminpack's lmdif alongside the integrators so the fit's inner loop never
 leaves WASM. Fitting is chunked — see docs/adrs/0004-fit-model-to-data.md —
 so progress can be shown and the run cancelled mid-fit. Ensemble mode runs N
 independent, non-interacting FitSessions from randomly-drawn starting
 points — see docs/adrs/0006-ensemble-fitting.md.

 Three kinds of data (ADR 0009, mxlweb-core docs/adrs): a plain time course,
 a time course under a piecewise-constant parameter protocol (e.g. a PAM/NPQ
 light protocol — FitProtocolEditor.svelte), and multi-condition steady
 states (one CSV row per condition; some columns set parameters). Several
 datasets of these kinds can also be fitted together, each under its own
 conditions (ADR 0009 §2.7, datasets.ts, FitDatasetsEditor.svelte).

 Shared by mxl-web and green-sloth; every ADR referenced here (0004/0005/0006)
 lives in mxl-web's docs/adrs.
-->

<script lang="ts">
  import { untrack } from "svelte";
  import {
    Button,
    InputNumberOptional,
    Row,
  } from "@computational-biology-aachen/design";
  import H2 from "@computational-biology-aachen/design/H2.svelte";
  import {
    buildNNBlock,
    nnBlockSpec,
    type ModelBuilderBase,
  } from "../index";
  import {
    autoMapColumns,
    candidateTargets,
    conditionParameters,
    type ColumnMapping,
  } from "./columnMapping";
  import { parseCsvFile, type ParsedCsv } from "./csvParse";
  import {
    defaultCurriculum,
    finalStageBudget,
    type CurriculumStage,
  } from "./curriculum";
  import {
    flatFitSource,
    runCurriculumFit,
    runFitSource,
    type CurriculumRunHandle,
    type FitSource,
  } from "./curriculumRunner";
  import CurriculumStagesEditor from "./CurriculumStagesEditor.svelte";
  import {
    buildDatasetFit,
    datasetCurve,
    datasetFitSource,
    datasetPredictions,
    startFailures,
    type DatasetCurve,
    type DatasetFit,
    type FitDataset,
  } from "./datasets";
  import FitDatasetsChart from "./FitDatasetsChart.svelte";
  import FitDatasetsEditor from "./FitDatasetsEditor.svelte";
  import FitMappingTable from "./FitMappingTable.svelte";
  import {
    buildFitConfig,
    predictionsByTarget,
    residualPerPoint,
    truncateProtocol,
    type BackendChoice,
    type FitConfig,
  } from "./fitConfig";
  import FitProtocolEditor, {
    type ProtocolPreset,
  } from "./FitProtocolEditor.svelte";
  import {
    createAnalysisPool,
    treeFitUnsupported,
    type AnalysisPool,
  } from "../analysis/index";
  import type { ProtocolStep } from "../pam";
  import type {
    FitConditionMapping,
    FitDataKind,
    FitParameterConfig,
    FitPreset,
    FitTargetMapping,
  } from "./types";
  import LineChart, { type PhaseRegion } from "./FitLineChart.svelte";
  import {
    mulberry32,
    sampleDistribution,
    type FitDistribution,
    type FitDistributionFamily,
  } from "./random";
  import SimErrDisplay from "./SimErrDisplay.svelte";
  import {
    WorkerManager,
    type SimulationBackend,
    type SimulationError,
    type SimulationResult,
    type WorkerPool,
  } from "../workers";
  import { arrayColumn, paletteColor } from "./utils";

  let {
    model,
    backend,
    createPool,
    popovertarget,
    onApply,
    protocolPresets = [],
    preset,
  }: {
    model: ModelBuilderBase;
    /** The site's WASM radau5 backend — previews run on its shared pool. */
    backend: SimulationBackend;
    /** Creates a fresh, caller-owned WASM pool of the given size (ensemble
     * previews; terminated when the run ends). */
    createPool: (size: number) => WorkerPool;
    popovertarget: string;
    /** Called after this popover writes into model.parameters — "Apply
     * fitted parameters", or editing a non-fitted parameter's fixed value —
     * wired by the dashboard to re-run every other analysis box. */
    onApply?: () => void;
    /** Offered first in the protocol editor — e.g. the model's own PAM
     * analysis protocol(s), so fitting a measured NPQ trace needs no
     * protocol re-entry. */
    protocolPresets?: ProtocolPreset[];
    /** Data to start with already loaded, as if uploaded — for showcase
     * pages. Applied once, when the popover is created. */
    preset?: FitPreset;
  } = $props();
  const uid = $props.id();

  // Every field below is this popover's own transient config — fitting is
  // never persisted (not in .mxl.json, no localStorage/URL) and this popover
  // is a dashboard-wide singleton, not one of several DynBoxRow boxes, so
  // there's no parent object to thread these through any more.
  let chosenMode = $state<"single" | "ensemble">("single");
  // Several datasets fitted together: a single fit, on the op-tree path. The
  // one-file state below stays as it is meanwhile.
  let joint = $state(false);
  let mode = $derived(joint ? "single" : chosenMode);
  // Purely cosmetic: how many evaluations/steps pass between chart/preview
  // refreshes. Deliberately *not* the same thing as chunkMaxfev (below,
  // computed) — that's the optimizer's own per-chunk budget, a correctness
  // concern for "lm"/"lm-jacobian" (see chunkMaxfev's own doc comment) that
  // users should never need to touch. This value is sent to the worker as
  // FitInitRequest.progressUpdateInterval, which fires a genuine mid-chunk
  // FitProgress (`intermediate: true`) from inside the C driver's own
  // evaluation loop every N evals/steps — independent of chunkMaxfev — so
  // the UI actually redraws at the requested cadence instead of only once
  // per (much coarser) chunk.
  let progressUpdateInterval = $state(5);
  let targetResidualNorm = $state(1e-1);
  let maxFunctionEvaluations = $state(1000);

  // Patience-based early stopping (single-fit and ensemble alike): lmdif's
  // own chunked `done` flag only reflects true convergence (ftol/xtol/gtol)
  // or a hard error, so a run stuck near a flat/degenerate Jacobian can
  // report "chunk exhausted, not done" forever without ever tripping that
  // flag — burning the rest of maxFunctionEvaluations for no improvement.
  // Counts consecutive *chunks*, not evaluations, so it scales with
  // chunkMaxfev (computed below), not progressUpdateInterval above.
  const FIT_PATIENCE_CHUNKS = 20;
  const FIT_MIN_DELTA = 1e-3;

  let yMaxValue = $state(10);
  let yMaxAuto = $state(true);
  let yMax = $derived(yMaxAuto ? undefined : yMaxValue);

  function withAlpha(hex: string, alpha: number): string {
    const r = parseInt(hex.slice(1, 3), 16);
    const g = parseInt(hex.slice(3, 5), 16);
    const b = parseInt(hex.slice(5, 7), 16);
    return `rgba(${r}, ${g}, ${b}, ${alpha})`;
  }

  // ---- Data upload + column mapping --------------------------------------

  let dataKind = $state<FitDataKind>("timeCourse");
  let isSteadyState = $derived(dataKind === "steadyState");
  let csv = $state<ParsedCsv | null>(null);
  let timeColumn = $state<string | undefined>(undefined);
  let targets = $state<FitTargetMapping[]>([]);
  // Steady-state mode: columns whose per-row values set a parameter,
  // defining that row's condition.
  let conditionColumns = $state<FitConditionMapping[]>([]);
  // Protocol mode: written by FitProtocolEditor.
  let protocol = $state<ProtocolStep[] | undefined>(undefined);
  let fitParameters = $state<FitParameterConfig[]>([]);
  // Steady-state convergence (FlatFitInitRequest.ssTol/ssTMax).
  let ssTol = $state(1e-6);
  let ssTMax = $state(1e6);

  let parameterNames = $derived(conditionParameters(model));

  // Candidate fit targets: state variables + derived quantities — the same
  // source TimeCourse.svelte uses for its "select derived" UI.
  let candidateKeys = $derived(candidateTargets(model));

  function setMapping(mapping: ColumnMapping) {
    ({ timeColumn, targets, conditionColumns } = mapping);
  }

  function autoMap() {
    if (csv) setMapping(autoMapColumns(csv, model, isSteadyState, timeColumn));
  }

  // ---- Several datasets ---------------------------------------------------

  let datasets = $state.raw<FitDataset[]>([]);
  /** What is wrong with a dataset, by its id. */
  let datasetErrors = $state.raw<Record<string, string>>({});
  /** The joint fit being shown, and the model's values and curves in it. */
  let jointFit = $state.raw<DatasetFit | null>(null);
  let jointPredictions = $state.raw<Array<Record<string, number[]>>>([]);
  let jointCurves = $state<
    Record<string, { curve: DatasetCurve } | { err: SimulationError }>
  >({});
  let jointUnsupported = $derived(treeFitUnsupported(model));

  function setDatasets(next: FitDataset[]) {
    // an edited dataset's problem may be solved: it shows again on the next run
    datasetErrors = Object.fromEntries(
      Object.entries(datasetErrors).filter(([id]) =>
        next.some((d) => d.id === id && datasets.includes(d)),
      ),
    );
    datasets = next;
  }

  /** `d`'s index in the shown fit, unless its data changed since. */
  function shownIndex(d: FitDataset): number {
    return (
      jointFit?.datasets.findIndex(
        (f) =>
          f.id === d.id &&
          f.csv === d.csv &&
          f.kind === d.kind &&
          f.timeColumn === d.timeColumn &&
          f.targets === d.targets &&
          f.conditionColumns === d.conditionColumns,
      ) ?? -1
    );
  }

  function selectData(kind: FitDataKind | "datasets") {
    errorMsg = null;
    joint = kind === "datasets";
    if (kind !== "datasets" && kind !== dataKind) setDataKind(kind);
  }

  function setDataKind(kind: FitDataKind) {
    dataKind = kind;
    trajectory = { time: [], values: [] };
    predictions = null;
    autoMap();
  }

  // Overrides win over fitted values (FitExperiment's doc comment) — so a
  // fitted parameter that's also a condition column or protocol key never
  // actually varies during the fit.
  let overriddenFitParams = $derived.by(() => {
    const overridden = new Set<string>(
      dataKind === "steadyState"
        ? conditionColumns.map((c) => c.parameter)
        : dataKind === "protocol"
          ? (protocol ?? []).flatMap((step) =>
              Object.keys(step).filter((k) => k !== "t_end"),
            )
          : [],
    );
    return fitParameters
      .filter((p) => p.fit && overridden.has(p.id))
      .map((p) => p.id);
  });

  let fileInput = $state<HTMLInputElement | null>(null);
  let fileError = $state<string | null>(null);

  // Drops the uploaded data and everything derived from it (column mapping,
  // preview trajectory) — fit results already computed stay, so "Apply
  // fitted parameters" keeps working.
  function removeData() {
    csv = null;
    timeColumn = undefined;
    targets = [];
    conditionColumns = [];
    predictions = null;
    fileError = null;
    trajectory = { time: [], values: [] };
    trajectoryErr = undefined;
  }

  async function handleFile(event: Event) {
    fileError = null;
    const input = event.target as HTMLInputElement;
    const file = input.files?.[0];
    if (!file) return;
    try {
      csv = await parseCsvFile(file);
      autoMap();
    } catch (e) {
      fileError = e instanceof Error ? e.message : "Failed to parse file";
    }
    input.value = "";
  }

  // ---- Parameter selection -------------------------------------------

  // An NN block's own scale is a Parameter but never an individual table
  // row (ADR 0005 §2.1.3) — fitting it is the block's own "trained" toggle
  // (TableNNBlocks), not a per-row checkbox here. Weights/biases need no
  // such exclusion any more: they live in model.nnWeights, structurally
  // separate from model.parameters (mxl-schemas nn_blocks v2), so a 6×64
  // block's ≈20,800 of them were never candidates for this list to begin
  // with.
  let nnBlockScaleParams = $derived(model.nnBlockScaleParameterNames());
  let trainedBlockKeys = $derived(
    [...model.nnBlocks.entries()]
      .filter(([, config]) => config.trained)
      .map(([key]) => key),
  );
  let hasTrainedNNBlock = $derived(trainedBlockKeys.length > 0);

  // ---- Fit backend (ADR 0005 §2.3 amendment) --------------------------

  // ADR 0005 §2.3 originally forced "adjoint" unconditionally on any
  // trained NN block and hid the choice entirely ("the audience should
  // never need to know an optimizer choice exists"). Now that
  // mxlweb-core also has an analytic-Jacobian LM path (jacobianWat,
  // jacobian_wrapper.c) that's both faster and numerically more reliable
  // than finite-difference "lm" for a small block, and than "adjoint"'s
  // per-step cost, there's a real choice worth exposing rather than
  // guessing silently — all three are user-selectable, defaulting to a
  // suggested one per model (below), not forced. (BackendChoice itself now
  // lives in ./fit/fitConfig.ts, shared with FitNde.svelte/FitUde.svelte.)

  // Both "adjoint" and "lm-jacobian" are v1-restricted to state-variable
  // fit targets — each needs a *second* generated gradient/Jacobian graph
  // over derived_fn's own expression tree to support a derived-quantity
  // target, which doesn't exist yet (adjoint_wrapper.c's and
  // jacobian_wrapper.c's own doc comments in mxlweb-core). Straightforward
  // to add later (mirrors the existing state-target graph, just built over
  // a different expression tree) — not done yet.
  let hasDerivedTarget = $derived(targets.some((t) => t.kind === "derived"));

  // Total scalar fit-parameters (weights + the block's own scale) across
  // every *trained* block — the actual cost driver for "lm-jacobian"'s
  // augmented system (sized n_y*(1+n_theta)) and for "adjoint"'s per-step
  // cost, not block count.
  let trainedNNParamCount = $derived(
    trainedBlockKeys.reduce(
      (sum, key) =>
        sum +
        (model.nnBlocks.get(key)?.scale === undefined ? 0 : 1) +
        model.nnBlockWeightNames(key).size,
      0,
    ),
  );

  // Placeholder threshold, deliberately uncalibrated against real models
  // (same caveat as ADR 0005 §2.4's own unimplemented mechanistic
  // heuristic) — chosen only to comfortably cover this session's proven
  // case (a 1-hidden-layer-of-4 block, ~20 fit params, converges reliably
  // in 30-300 evals under "lm-jacobian") while staying orders of magnitude
  // below ADR 0005 §2.3's "obviously intractable" example (a 6×64 block's
  // ≈20,800 weights).
  const SMALL_NN_BLOCK_PARAM_THRESHOLD = 50;

  // Fitting a mechanistic parameter *alongside* a trained NN block hits a
  // real bug in buildJacobianGraph's codegen (modelIr.ts) — confirmed
  // empirically: the UDE showcase's default Alpha+Beta+NN-block fit throws
  // "Maximum call stack size exceeded" under "lm-jacobian" (caught by
  // buildFitConfig's own try/catch, so it fails as a visible error rather
  // than crashing, but it's still a bad default) while "adjoint" handles
  // the exact same fit fine. Root cause is presumably buildJacobianGraph's
  // n_y independent reverse-mode passes lacking buildAdjointGraph's
  // memoization across passes — not fixed here, just avoided as a
  // suggestion trigger until it is.
  let hasMechanisticFitParam = $derived(fitParameters.some((p) => p.fit));

  function suggestBackend(): BackendChoice {
    if (!hasTrainedNNBlock) return "lm";
    if (hasDerivedTarget) return "adjoint"; // lm-jacobian can't do this yet
    if (hasMechanisticFitParam) return "adjoint"; // lm-jacobian's codegen bug
    return trainedNNParamCount <= SMALL_NN_BLOCK_PARAM_THRESHOLD
      ? "lm-jacobian"
      : "adjoint";
  }

  // Every fit-parameter, mechanistic + NN (weights + each trained block's
  // own scale) — the count that actually matters for chunkMaxfev below, not
  // just the NN side trainedNNParamCount alone covers.
  let totalFitParamCount = $derived(
    fitParameters.filter((p) => p.fit).length + trainedNNParamCount,
  );

  // The optimizer's own per-chunk budget — *not* user-facing (see
  // progressUpdateInterval above for the field that used to conflate the
  // two). Always computed live from the current fit-parameter count, not a
  // one-time per-model suggestion: unlike backendChoice, there's no
  // legitimate reason for a user to override this downward (it's not a
  // preference, it's a correctness floor) or upward (more room never hurts,
  // so there's nothing to trade off), so it just tracks totalFitParamCount
  // directly and stays correct even if the user toggles more parameters
  // into the fit mid-session.
  //
  // "lm"/"lm-jacobian" can't make any real progress in a chunk whose budget
  // doesn't comfortably exceed the fit-parameter count: lmdif's own fdjac2
  // needs n extra evals per outer iteration just for its finite-difference
  // Jacobian (fit_wrapper.c's fit_chunk hard-requires budgetLeft > n before
  // even attempting one — a smaller chunk returns "improper input" without
  // ever calling lmdif); lmder doesn't have that same hard requirement, but
  // a chunk that tight still starves its trust region of room to make real
  // progress before the next chunk cold-restarts it from scratch. Confirmed
  // empirically: the UDE showcase's default 25-parameter fit (Alpha+Beta+NN
  // block) silently failed outright under "lm" with a flat default of 5
  // (never cleared fit_chunk's own budgetLeft>n guard) and stalled flat
  // under "lm-jacobian" (5 evals/chunk, nowhere near enough room) — raising
  // it to 60 (> the 25 fit params there) made both converge below target.
  // Harmless overkill for "adjoint", which has no such requirement, so this
  // doesn't need to be backend-specific. Deliberately uncalibrated margin
  // (same caveat as SMALL_NN_BLOCK_PARAM_THRESHOLD above) — just
  // comfortably clears the hard minimum with room for a few outer
  // iterations, not tuned against real models.
  let chunkMaxfev = $derived(Math.max(5, totalFitParamCount + 20));

  // The curriculum stage editor's own x-axis — independent of buildFitConfig
  // succeeding (targets need not be mapped yet), so the schedule can be set
  // up before or while picking fit targets. Falls back to a placeholder
  // scale before any data is loaded; existing stage cutoffs get reinterpreted
  // against the real range once it is, via resolveCutoffT's own clamping.
  let curriculumTEnd = $derived.by(() => {
    if (!csv || timeColumn === undefined) return 100;
    const values = (csv.columns[timeColumn] ?? []).filter((t) =>
      Number.isFinite(t),
    );
    return values.length > 0 ? Math.max(...values) : 100;
  });

  function backendLabel(choice: BackendChoice): string {
    switch (choice) {
      case "lm":
        return "Levenberg-Marquardt";
      case "lm-jacobian":
        return "Levenberg-Marquardt (analytic Jacobian)";
      case "adjoint":
        return "adjoint";
    }
  }

  // One suggestion per model, not a forced/re-forced decision: re-runs only
  // when `model` itself changes identity (this popover is a dashboard-wide
  // singleton reused across "Load"s, ADR 0006 §2.4's own framing) — every
  // other reactive read inside is untracked so toggling an NN block's
  // "trained" state or remapping a target afterward never silently
  // overwrites the user's own choice.
  let backendChoice = $state<BackendChoice>("lm");
  $effect(() => {
    void model;
    untrack(() => {
      backendChoice = suggestBackend();
    });
  });

  // Not all parameters fit by default (ADR 0004 §2.4) — a parameter not yet
  // in fitParameters defaults to unchecked.
  let paramRows = $derived(
    [...model.parameters.keys()]
      .filter((id) => !nnBlockScaleParams.has(id))
      .map((id) => {
        const existing = fitParameters.find((p) => p.id === id);
        return existing ?? { id, fit: false, logSpace: true };
      }),
  );

  function updateParamRow(id: string, update: Partial<FitParameterConfig>) {
    const current = fitParameters.find((p) => p.id === id) ?? {
      id,
      fit: false,
      logSpace: true,
    };
    fitParameters = [
      ...fitParameters.filter((p) => p.id !== id),
      { ...current, ...update },
    ];
  }

  untrack(() => {
    if (!preset) return;
    dataKind = preset.dataKind ?? "timeCourse";
    csv = preset.csv ?? null;
    autoMap();
    if (preset.datasets) {
      datasets = preset.datasets;
      joint = true;
    }
    for (const id of preset.fit ?? []) updateParamRow(id, { fit: true });
  });

  // A parameter not selected for fitting keeps a fixed value during the fit
  // — editing it here writes straight into the model (same SvelteMap.set()
  // pattern as applyFittedParameters), so it's also what the rest of the
  // dashboard simulates with afterwards.
  function setFixedValue(id: string, value: number) {
    const current = model.parameters.get(id);
    if (!current || !Number.isFinite(value)) return;
    model.parameters = model.parameters.set(id, { ...current, value });
    onApply?.();
  }

  // ---- Ensemble distribution defaults & editing ---------------------------

  // Relative, not absolute, defaults (ADR 0006 §2.1) — mxlbricks/mxlmodels'
  // kinetic constants span many orders of magnitude, so a fixed absolute
  // std/range would be wrong for nearly every row out of the box.
  function defaultNormal(value: number): FitDistribution {
    return {
      family: "normal",
      mean: value,
      std: Math.max(Math.abs(value) * 0.2, 1e-9),
    };
  }
  function defaultUniform(value: number): FitDistribution {
    const a = value * 0.5;
    const b = value * 2;
    return { family: "uniform", min: Math.min(a, b), max: Math.max(a, b) };
  }
  function defaultLogUniform(value: number): FitDistribution {
    const magnitude = Math.max(Math.abs(value), 1e-9);
    return { family: "logUniform", min: magnitude * 0.5, max: magnitude * 2 };
  }
  // Same 20% magnitude as defaultNormal, abs+floored like defaultLogUniform
  // — log-normal requires a strictly positive median, so a zero/negative
  // live parameter value falls back to its magnitude rather than a
  // different family entirely.
  function defaultLogNormal(value: number): FitDistribution {
    return {
      family: "logNormal",
      mean: Math.max(Math.abs(value), 1e-9),
      std: Math.max(Math.abs(value) * 0.2, 1e-9),
    };
  }
  // Log-normal is the default for a fresh row (never goes negative, same
  // relative spread for every parameter regardless of its magnitude) —
  // Normal stays fully selectable, just no longer what a new row starts as.
  function defaultDistributionFor(id: string): FitDistribution {
    return defaultLogNormal(model.parameters.get(id)?.value ?? 0);
  }
  function setDistributionFamily(id: string, family: FitDistributionFamily) {
    const value = model.parameters.get(id)?.value ?? 0;
    const distribution =
      family === "normal"
        ? defaultNormal(value)
        : family === "logNormal"
          ? defaultLogNormal(value)
          : family === "uniform"
            ? defaultUniform(value)
            : defaultLogUniform(value);
    updateParamRow(id, { distribution });
  }
  function updateDistributionField(id: string, field: string, value: number) {
    const row = fitParameters.find((p) => p.id === id);
    const distribution = row?.distribution;
    if (!distribution) return;
    updateParamRow(id, {
      distribution: { ...distribution, [field]: value } as FitDistribution,
    });
  }

  // Distribution inputs are edited as % of a reference value rather than
  // absolute numbers (kinetic constants span many orders of magnitude, same
  // reasoning as defaultNormal/defaultUniform/defaultLogUniform's own 20%/
  // 50%/200% defaults) — storage stays absolute throughout, only the input
  // boxes convert at the UI edge.
  const PERCENT_EPSILON = 1e-9;

  function toPercent(absolute: number, reference: number): number {
    return Math.abs(reference) < PERCENT_EPSILON
      ? 0
      : (absolute / reference) * 100;
  }

  // Spinner/arrow-key step for an absolute-value input, one decade finer
  // than the value's own magnitude — step="any" falls back to a default
  // step of 1, which for a value like 0.1 jumps to 1.1 on a single
  // keypress. 10 presses now traverse one decade (0.1 -> 0.11 -> ... -> 0.2)
  // instead.
  function magnitudeStep(value: number): number {
    const magnitude = Math.abs(value);
    if (magnitude === 0 || !Number.isFinite(magnitude)) return 1;
    return 10 ** (Math.floor(Math.log10(magnitude)) - 1);
  }

  // Uniform/logUniform have no stored "center" the way normal has `mean` —
  // their defaults scale off the model's live current parameter value
  // instead, so that's the reference their % inputs use too. logUniform
  // uses its magnitude (defaultLogUniform's own baseline), uniform keeps the
  // sign (defaultUniform's value*0.5/value*2 scaling).
  function distributionPercentReference(
    id: string,
    distribution: FitDistribution,
  ): number {
    const value = model.parameters.get(id)?.value ?? 0;
    return distribution.family === "logUniform" ? Math.abs(value) : value;
  }

  function updateDistributionPercentField(
    id: string,
    field: string,
    percent: number,
    reference: number,
  ) {
    if (Math.abs(reference) < PERCENT_EPSILON) return;
    updateDistributionField(id, field, (percent / 100) * reference);
  }

  const MAX_ENSEMBLE_SIZE = 16;

  let ensembleSize = $state(8);
  let ensembleSeed = $state(Math.floor(Math.random() * 2 ** 31));
  let filterOutliers = $state(true);

  function clampEnsembleSize(n: number): number {
    return Math.max(1, Math.min(Math.round(n) || 1, MAX_ENSEMBLE_SIZE));
  }

  // ---- Shared fit-config building (single + ensemble) --------------------
  // FitTargetEntry/FitConfig/buildFitConfig now live in ./fit/fitConfig.ts,
  // shared with FitNde.svelte/FitUde.svelte and every curriculum stage
  // (./fit/curriculumRunner.ts).

  // ---- Curriculum schedule (optional; a single 100%-cutoff stage
  // reproduces a plain fit exactly) — see ./fit/curriculum.ts. The single
  // default stage's own `maxIterations` is a placeholder (it's always the
  // *final* stage, whose iteration budget the runner ignores in favor of
  // maxFunctionEvaluations/targetResidualNorm below) — not read from
  // maxFunctionEvaluations itself, so this doesn't need to stay in sync
  // with it.
  let stages = $state<CurriculumStage[]>(defaultCurriculum(1000));
  // A steady-state fit has no time axis for a curriculum to grow along, and
  // several datasets have no common one — always a single plain stage,
  // whatever the (hidden) editor holds.
  let runStages = $derived(
    isSteadyState || joint
      ? defaultCurriculum(maxFunctionEvaluations)
      : stages,
  );

  // Consecutive mid-chunk solver failures tolerated — via perturb-and-retry
  // — before giving up on a curriculum stage; see curriculumRunner.ts.
  const MAX_CONSECUTIVE_SOLVER_ERRORS = 10;
  const PERTURBATION_SCALE = 1e-3;

  // ---- Single-model fit run ------------------------------------------

  let session: CurriculumRunHandle | null = null;
  let running = $state(false);
  let errorMsg = $state<string | null>(null);
  let nfev = $state(0);
  let residualNorm = $state<number | null>(null);
  // Current best-fit full parameter vector, id -> value — a run result, not
  // a saved config choice, so it lives here rather than in FitParameterConfig
  // (ADR 0004 §2.11). null until the first chunk's progress has landed.
  let fittedValues = $state<Record<string, number> | null>(null);
  // One entry per chunk response across the *whole* curriculum run — reset
  // only at runFit()'s own start, never per stage, so nfev is a true
  // cumulative step count rather than restarting at 0 (and the chart
  // appearing to snap back to the left edge) at every stage transition.
  let residualHistory = $state<{ nfev: number; residualNorm: number }[]>([]);
  const PHASE_COLORS = ["rgba(0, 97, 101, 0.08)", "rgba(246, 168, 0, 0.08)"];
  function phaseColor(index: number): string {
    return PHASE_COLORS[index % PHASE_COLORS.length];
  }
  // Deterministic, event-independent stage windows shared by single-fit and
  // ensemble mode alike — each stage's *nominal* budget window (mirroring
  // stageBudget's own per-stage calc below), fixed and in stage order
  // regardless of how a run actually behaves (an early convergence, a
  // solver-error retry, ...). Unlike residualHistory, this deliberately
  // doesn't track a run's own live progress — shading transitions from
  // actual runtime events made them jump around under retries/early
  // convergence, and for ensemble mode there's no single such timeline to
  // begin with (members progress through stages at genuinely different
  // real paces).
  let phaseRegions = $derived.by(() => {
    // A single stage is a plain (non-curriculum) fit — shading "Stage 1
    // (final)" over the entire chart says nothing and just looks like an
    // unexplained tint.
    if (runStages.length <= 1) return [];
    const regions: PhaseRegion[] = [];
    let cumulative = 0;
    for (let i = 0; i < runStages.length; i++) {
      const budget =
        i < runStages.length - 1
          ? runStages[i].maxIterations
          : finalStageBudget(runStages, maxFunctionEvaluations);
      regions.push({
        start: cumulative,
        end: cumulative + budget,
        color: phaseColor(i),
        label: `Stage ${i + 1}${i === runStages.length - 1 ? " (final)" : ""}`,
      });
      cumulative += budget;
    }
    return regions;
  });
  // Which curriculum stage is currently running, 0-indexed, and how many
  // stages the schedule has — 1-of-1 for a plain (non-curriculum) fit, so
  // the UI only needs to show this when stageCount > 1.
  let stageIndex = $state(0);
  let stageCount = $state(1);
  // A non-final stage's progress is bounded by its own share of the fixed
  // total budget; the final stage gets whatever's left of it (see
  // ./fit/curriculum.ts's finalStageBudget / ./fit/curriculumRunner.ts).
  let stageBudget = $derived(
    stageIndex < runStages.length - 1
      ? runStages[stageIndex].maxIterations
      : finalStageBudget(runStages, maxFunctionEvaluations),
  );
  let progressFraction = $derived(Math.min(nfev / Math.max(stageBudget, 1), 1));
  // True once a run has stopped because it's genuinely finished (converged,
  // hit the residual target, or hit the max-evaluations cap) — as opposed to
  // still running or cancelled. Forces the progress bar to 100%: nfev/max
  // alone is misleading on completion, since a fit that converges well
  // under the cap would otherwise show a small, seemingly-unfinished bar.
  let fitComplete = $state(false);
  // True when the run stopped because of patience-based stalling (below),
  // not genuine lmdif convergence — lmdif's own chunked `done` flag only
  // reflects true convergence (ftol/xtol/gtol) or a hard error, so a run
  // stuck near a flat/degenerate Jacobian can report "chunk exhausted, not
  // done" forever without ever tripping that flag. Distinguished from plain
  // "converged" in the targetMissed message below, rather than folded into
  // it, since a stuck-in-a-local-minimum stop deserves a clearer flag than
  // wording that could read as a mild success.
  let fitStalled = $state(false);
  // A finished fit can stop short of targetResidualNorm — e.g. lmdif's own
  // convergence criteria decide there's no further improvement to be had, or
  // maxFunctionEvaluations runs out first — without that being an error.
  // Surfaced in the UI rather than silently showing a residual norm that
  // looks like it should have kept improving.
  let targetMissed = $derived(
    fitComplete && residualNorm !== null && residualNorm > targetResidualNorm,
  );

  let trajectory = $state<{ time: number[]; values: number[][] }>({
    time: [],
    values: [],
  });
  let trajectoryErr = $state<SimulationError | undefined>(undefined);
  let previewRequestId: string | null = null;
  // Model values behind every residual at the current estimate
  // (FitProgress.predictions), one array per target — the steady-state
  // chart's model series, which has no trajectory to preview instead.
  let predictions = $state<number[][] | null>(null);
  // The config of the run currently being displayed — predictionsByTarget
  // needs its layout, and the chart its conditions.
  let shownConfig = $state<FitConfig | null>(null);
  let shownTargets = $state<FitTargetMapping[]>([]);

  // Simulation-worker fields a preview needs on top of backend.buildRequest:
  // a plain 0..tEnd run, or the (stage-truncated) fit protocol. Uniform
  // resampling is per segment under a protocol (wasmWorker.ts), so many
  // short segments (an NPQ protocol's pulses) get fewer points each.
  function previewSpan(
    config: FitConfig,
    tEnd: number,
  ): { tEnd: number; nTimePoints: number; protocol?: ProtocolStep[] } {
    if (config.kind !== "protocol" || !config.protocol) {
      return { tEnd, nTimePoints: 200 };
    }
    const segments = truncateProtocol(config.protocol, tEnd);
    return {
      tEnd: 0,
      protocol: segments,
      nTimePoints: Math.max(10, Math.ceil(400 / segments.length)),
    };
  }

  function previewTrajectory(
    parValues: number[],
    tEnd: number,
    config: FitConfig,
  ) {
    if (config.kind === "steadyState") return;
    const requestId = WorkerManager.generateRequestId();
    previewRequestId = requestId;
    const order = [
      ...model.sortDependencies(),
      ...model.sortReadoutDependencies(),
    ];
    const req = backend.buildRequest(model, {
      derivedSelection: order,
    });
    backend.getPool().postMessage({
      ...req,
      pars: parValues,
      // Matches parValues' own indexing: this is only ever called with
      // progress.params (below), itself indexed against
      // getAllAddressableNames() — the array actually submitted to the fit
      // session (runFit()'s pars/parNames, same reasoning).
      parNames: model.getAllAddressableNames(),
      initialValues: model.resolveInitialValues(),
      rhsNames: model.getNames(),
      allDerivedNames: order,
      selectDerivedNames: order,
      ...previewSpan(config, tEnd),
      requestId,
      calculateDerived: true,
    });
  }

  $effect(() => {
    const unsub = backend.getPool().onMessage((data: SimulationResult) => {
      if (data.requestId !== previewRequestId) return;
      if (data.err) {
        trajectoryErr = data.err;
      } else {
        trajectoryErr = undefined;
        trajectory = { time: data.time, values: data.values };
      }
    });
    return unsub;
  });

  function buildConfig() {
    return buildFitConfig({
      model,
      fitParameters,
      csv,
      timeColumn,
      targets,
      candidateKeys,
      backendChoice,
      hasTrainedNNBlock,
      dataKind,
      protocol,
      conditionColumns,
      ssTol,
      ssTMax,
    });
  }

  /** A single fit's run as the popover shows it, whichever data it has. */
  type Run = {
    source: FitSource;
    pars: number[];
    /** The id behind each entry of the run's parameter vector. */
    parNames: string[];
    /** The residual norm per data point ({@link residualPerPoint}). */
    perPoint: (residualNorm: number, cutoffT: number) => number;
    showPredictions: (values: number[]) => void;
    /** A better estimate than the last one. */
    onEstimate?: (pars: number[], cutoffT: number) => void;
    onStartFailed?: (failedNode: number) => void;
    onEnd?: () => void;
  };
  let endRun: (() => void) | undefined;

  export function runFit() {
    stopCurves();
    const run = joint ? jointRun() : flatRun();
    if (!run) return;

    errorMsg = null;
    running = true;
    fitComplete = false;
    fitStalled = false;
    nfev = 0;
    residualNorm = null;
    fittedValues = null;
    residualHistory = [];
    stageIndex = 0;
    stageCount = runStages.length;
    endRun = run.onEnd;

    // Cumulative step offset across the whole curriculum — see
    // residualHistory's own doc comment. Plain closure state, not
    // reactive: only residualHistory itself needs to drive the chart.
    let cumulativeOffset = 0;
    let lastStageNfev = 0;

    const stop = () => {
      running = false;
      session = null;
      run.onEnd?.();
    };

    session = runFitSource(
      run.source,
      run.pars,
      runStages,
      // A getter, not a plain object: re-read live on every init/chunk
      // decision inside the runner, so editing "Stop once residual norm
      // reaches"/"Maximum total function evaluations" etc. mid-run takes
      // effect on the next chunk — a snapshot taken once here would freeze
      // them for the whole run instead.
      () => ({
        targetResidualNorm,
        maxFunctionEvaluations,
        chunkMaxfev,
        progressUpdateInterval,
        patienceChunks: FIT_PATIENCE_CHUNKS,
        minDelta: FIT_MIN_DELTA,
        maxConsecutiveSolverErrors: MAX_CONSECUTIVE_SOLVER_ERRORS,
        perturbationScale: PERTURBATION_SCALE,
      }),
      {
        onInitError: (message, failedNode) => {
          errorMsg = message;
          if (failedNode !== undefined) run.onStartFailed?.(failedNode);
          stop();
        },
        onStageInit: ({
          initialResidualNorm,
          initialPredictions,
          stageIndex: i,
          stageCount: n,
          stageCutoffT,
        }) => {
          // Every FIT_INIT resets progress.nfev to start counting from 0
          // again for that attempt — a same-stage retry after a solver
          // error (curriculumRunner.ts's perturb-and-retry) included, not
          // just a genuine transition to the next stage — so the offset
          // folds in unconditionally, or a retry's fresh progress.nfev
          // would read as jumping backward on the chart.
          cumulativeOffset += lastStageNfev;
          lastStageNfev = 0;
          stageIndex = i;
          stageCount = n;
          nfev = 0;
          if (initialPredictions) run.showPredictions(initialPredictions);
          // Anchor the convergence plot at this stage's own start with its
          // pre-chunk residual, rather than starting from wherever the
          // first chunk happens to land.
          if (initialResidualNorm !== undefined) {
            residualHistory = [
              ...residualHistory,
              {
                nfev: cumulativeOffset,
                residualNorm: run.perPoint(initialResidualNorm, stageCutoffT),
              },
            ];
          }
        },
        onProgress: ({
          progress,
          stageIndex: i,
          stageCount: n,
          stageCutoffT,
        }) => {
          nfev = progress.nfev;
          residualNorm = progress.residualNorm;
          stageIndex = i;
          stageCount = n;
          lastStageNfev = progress.nfev;
          fittedValues = Object.fromEntries(
            run.parNames.map((id, i) => [id, progress.params[i]]),
          );
          residualHistory = [
            ...residualHistory,
            {
              nfev: cumulativeOffset + progress.nfev,
              residualNorm: run.perPoint(progress.residualNorm, stageCutoffT),
            },
          ];
          if (progress.predictions) run.showPredictions(progress.predictions);
          run.onEstimate?.(progress.params, stageCutoffT);
        },
        onRunError: (message) => {
          errorMsg = message;
          stop();
        },
        onDone: ({ stalled }) => {
          fitComplete = true;
          fitStalled = stalled;
          stop();
        },
      },
    );
  }

  function flatRun(): Run | undefined {
    const result = buildConfig();
    if (!result.ok) {
      errorMsg = result.error;
      return undefined;
    }
    const config = result.config;
    shownConfig = config;
    shownTargets = [...targets];
    predictions = null;
    return {
      source: flatFitSource(config),
      // A per-row "initial guess" override (edited in the param table) starts
      // the fit from a value other than the model's current live parameter —
      // falls back to that live value where no override was set. NN weights
      // have no such override — they start from their current (Glorot-
      // initialized or previously-fitted) value, like any un-overridden row.
      pars: model
        .resolveAllAddressableValues()
        .map(
          (v, i) =>
            fitParameters.find((p) => p.id === config.parNames[i])
              ?.initialGuess ?? v,
        ),
      parNames: config.parNames,
      perPoint: (norm, cutoffT) => residualPerPoint(norm, cutoffT, config),
      showPredictions: (values) =>
        (predictions = predictionsByTarget(config, values)),
      onEstimate: (pars, cutoffT) => previewTrajectory(pars, cutoffT, config),
    };
  }

  function jointRun(): Run | undefined {
    const result = buildDatasetFit({
      model,
      datasets,
      fitParameters: $state.snapshot(fitParameters),
      ssTol,
      ssTMax,
    });
    datasetErrors = result.ok ? {} : result.errors;
    if (!result.ok) {
      errorMsg = result.error ?? "Some datasets can't be fitted: see above.";
      return undefined;
    }
    const fit = result.fit;
    jointFit = fit;
    jointPredictions = [];
    jointCurves = {};
    return {
      source: datasetFitSource(fit),
      pars: fit.theta0,
      parNames: fit.theta,
      perPoint: (norm) => norm / Math.sqrt(Math.max(fit.nObservations, 1)),
      showPredictions: (values) =>
        (jointPredictions = datasetPredictions(fit, values)),
      onStartFailed: (node) => (datasetErrors = startFailures(fit, node)),
      onEnd: () => {
        const values = fittedValues;
        if (values) void drawCurves(fit, fit.theta.map((id) => values[id]));
      },
    };
  }

  let curvePool: AnalysisPool | null = null;

  function stopCurves() {
    curvePool?.terminate();
    curvePool = null;
  }

  /** The dense model curves at the fit's result, one dataset at a time. */
  async function drawCurves(fit: DatasetFit, theta: number[]) {
    stopCurves();
    const pool = createAnalysisPool(createPool(1));
    curvePool = pool;
    for (const [i, d] of fit.datasets.entries()) {
      let shown: (typeof jointCurves)[string] | undefined;
      try {
        const curve = await datasetCurve(fit, i, theta, pool.runTree);
        if (curve) shown = { curve };
      } catch (e) {
        const message = e instanceof Error ? e.message : String(e);
        shown = { err: { message, hints: [] } };
      }
      // a new run or a closed popover ended the pool
      if (curvePool !== pool) return;
      if (shown) jointCurves[d.id] = shown;
    }
    stopCurves();
  }

  $effect(() => () => {
    session?.cancel();
    session = null;
    stopCurves();
  });

  export function cancelFit() {
    if (!session) return;
    session.cancel();
    session = null;
    running = false;
    endRun?.();
  }

  // Writes the current best-fit values into model.parameters/model.nnWeights
  // — the same SvelteMap.set() pattern AnalysesDashboard's parameter
  // sliders already use to mutate the shared, reactive model — then lets
  // the dashboard re-run every other analysis box (ADR 0004 §2.12).
  function applyFittedParameters() {
    if (!fittedValues) return;
    for (const row of paramRows) {
      if (!row.fit) continue;
      const value = fittedValues[row.id];
      if (value === undefined) continue;
      const current = model.parameters.get(row.id);
      if (!current) continue;
      model.parameters = model.parameters.set(row.id, { ...current, value });
    }
    // Trained NN blocks' scale/weights have no paramRows entry (§2.1.3) —
    // written back separately, for every trained block, unconditionally.
    // scale is still an ordinary Parameter; weights/biases go to nnWeights
    // instead (mxl-schemas nn_blocks v2 — they never live in `parameters`).
    for (const [key, config] of model.nnBlocks) {
      if (!config.trained) continue;
      const scaleName = `${key}_scale`;
      const scaleValue = fittedValues[scaleName];
      if (scaleValue !== undefined) {
        const current = model.parameters.get(scaleName);
        if (current) {
          model.parameters = model.parameters.set(scaleName, {
            ...current,
            value: scaleValue,
          });
        }
      }
      for (const name of model.nnBlockWeightNames(key)) {
        const value = fittedValues[name];
        if (value === undefined) continue;
        model.nnWeights = model.nnWeights.set(name, value);
      }
    }
    onApply?.();
  }

  // ---- Ensemble fit run (ADR 0006) ---------------------------------------

  type EnsembleMember = {
    nfev: number;
    residualNorm: number | null;
    fittedValues: Record<string, number> | null;
    residualHistory: { nfev: number; residualNorm: number }[];
    trajectory: { time: number[]; values: number[][] };
    /** See the single-fit `predictions`. */
    predictions: number[][] | null;
    previewRequestId: string | null;
    done: boolean;
    errored: boolean;
  };

  function emptyMember(): EnsembleMember {
    return {
      nfev: 0,
      residualNorm: null,
      fittedValues: null,
      residualHistory: [],
      trajectory: { time: [], values: [] },
      predictions: null,
      previewRequestId: null,
      done: false,
      errored: false,
    };
  }

  let members = $state<EnsembleMember[]>([]);
  // Run handles live outside $state, deliberately — matching single-fit
  // mode's own plain `session` variable.
  let memberSessions: (CurriculumRunHandle | null)[] = [];
  let ensembleRunning = $state(false);
  let ensembleErrorMsg = $state<string | null>(null);
  let ensemblePreviewPool: WorkerPool | null = null;
  let unsubEnsemblePreview: (() => void) | null = null;

  // Distinct from members.filter((m) => !m.errored).length (non-errored
  // count, used for the "k member(s) failed" note): this is how many
  // members have actually stopped — converged, hit their target, cancelled,
  // or errored — vs. still running, for the "N/M members completed"
  // readout.
  let ensembleDoneCount = $derived(members.filter((m) => m.done).length);

  // Residual-norm outlier filter: a member stuck in a worse local minimum
  // than the rest of the ensemble shouldn't drag down the mean/spread shown
  // to the user. Robust to scale (residual norms span orders of magnitude)
  // and to the outlier itself skewing the threshold, unlike a mean/stddev
  // cutoff — median absolute deviation (MAD) of log10(residualNorm), one-
  // sided (only *worse*, i.e. higher, residuals are ever flagged). Only
  // `done` members are ever judged — a still-running member's residualNorm
  // is provisional and hasn't converged yet.
  const OUTLIER_MIN_DONE = 4;
  const OUTLIER_MAD_K = 3;
  const OUTLIER_MAD_EPSILON = 1e-9;

  function medianOf(sorted: number[]): number {
    const values = sorted.toSorted((a, b) => a - b);
    const mid = Math.floor(values.length / 2);
    return values.length % 2 === 0
      ? (values[mid - 1] + values[mid]) / 2
      : values[mid];
  }

  let outlierMemberIndices = $derived.by(() => {
    if (!filterOutliers) return new Set<number>();
    const eligible = members
      .map((m, i) => ({ m, i, logVal: Math.log10(m.residualNorm ?? NaN) }))
      .filter(({ m }) => !m.errored && m.done && m.residualNorm !== null);
    if (eligible.length < OUTLIER_MIN_DONE) return new Set<number>();
    const median = medianOf(eligible.map((e) => e.logVal));
    const mad = medianOf(eligible.map((e) => Math.abs(e.logVal - median)));
    const madFloor = Math.max(mad, OUTLIER_MAD_EPSILON);
    return new Set(
      eligible
        .filter(({ logVal }) => (logVal - median) / madFloor > OUTLIER_MAD_K)
        .map(({ i }) => i),
    );
  });

  // Non-errored members minus outlier-flagged ones — feeds the ensemble
  // stats/band chart/apply-fitted-parameters, but NOT the residual
  // convergence chart (which stays a complete diagnostic view of every
  // non-errored member, outliers included, just dashed — see
  // ensembleResidualData) or the completion bookkeeping above.
  let nonOutlierMembers = $derived(
    members.filter((m, i) => !m.errored && !outlierMemberIndices.has(i)),
  );

  let ensembleAnyProgress = $derived(
    nonOutlierMembers.some((m) => m.fittedValues !== null),
  );
  // Members run independent, non-synchronized chunk loops (ADR 0006 §2.4) —
  // there's no single shared nfev the way single-fit mode has one. Summing
  // across members would read like "0..N*maxFunctionEvaluations", which
  // doesn't match the convergence chart's own per-member x-axis
  // (0..maxFunctionEvaluations) and isn't a meaningful number on its own.
  //
  // The minimum *still-running* member's nfev is: every member still doing
  // work has reported progress to at least this point — the ensemble's own
  // "synced" communication point. A member that already stopped (converged,
  // hit its target, errored) is excluded from that min once it's done —
  // otherwise, the very first member to finish early would freeze this
  // number for the rest of the run while every other member keeps working
  // well past it, which reads as the run having stalled. Once every member
  // is done there's nothing left running to take a min over, so it falls
  // back to the min across all of them — a legitimate summary at that
  // point ("every member reached at least this many evals"), not a
  // mid-run freeze.
  let ensembleNfev = $derived.by(() => {
    const running = members.filter((m) => !m.done);
    const pool = running.length > 0 ? running : members;
    return pool.length > 0 ? Math.min(...pool.map((m) => m.nfev)) : 0;
  });
  let ensembleProgressFraction = $derived(
    Math.min(ensembleNfev / Math.max(maxFunctionEvaluations, 1), 1),
  );
  let ensembleAllDone = $derived(
    members.length > 0 && members.every((m) => m.done),
  );

  function ensembleParamStats(
    id: string,
  ): { mean: number; std: number } | null {
    const values = nonOutlierMembers
      .map((m) => m.fittedValues?.[id])
      .filter((v): v is number => v !== undefined);
    if (values.length === 0) return null;
    const mean = values.reduce((a, b) => a + b, 0) / values.length;
    const variance =
      values.reduce((a, b) => a + (b - mean) ** 2, 0) / values.length;
    return { mean, std: Math.sqrt(variance) };
  }

  function ensembleStatsLabel(id: string): string {
    const stats = ensembleParamStats(id);
    return stats
      ? `${stats.mean.toExponential(2)} ± ${stats.std.toExponential(1)}`
      : "—";
  }

  function teardownEnsembleWorkers() {
    memberSessions.forEach((s) => s?.cancel());
    memberSessions = [];
    ensemblePreviewPool?.terminate();
    ensemblePreviewPool = null;
    unsubEnsemblePreview?.();
    unsubEnsemblePreview = null;
  }

  function checkEnsembleDone() {
    if (members.every((m) => m.done)) {
      ensembleRunning = false;
      teardownEnsembleWorkers();
    }
  }

  function previewEnsembleTrajectory(
    m: number,
    parValues: number[],
    tEnd: number,
    config: FitConfig,
  ) {
    if (!ensemblePreviewPool || config.kind === "steadyState") return;
    const requestId = WorkerManager.generateRequestId();
    members = members.map((mem, i) =>
      i === m ? { ...mem, previewRequestId: requestId } : mem,
    );
    const order = [
      ...model.sortDependencies(),
      ...model.sortReadoutDependencies(),
    ];
    const req = backend.buildRequest(model, {
      derivedSelection: order,
    });
    ensemblePreviewPool.postMessage({
      ...req,
      pars: parValues,
      parNames: model.getAllAddressableNames(),
      initialValues: model.resolveInitialValues(),
      rhsNames: model.getNames(),
      allDerivedNames: order,
      selectDerivedNames: order,
      ...previewSpan(config, tEnd),
      requestId,
      calculateDerived: true,
    });
  }

  function startEnsembleMember(m: number, config: FitConfig, pars: number[]) {
    const setMember = (patch: Partial<EnsembleMember>) => {
      members = members.map((mem, i) => (i === m ? { ...mem, ...patch } : mem));
    };

    // Cumulative step offset across this member's own curriculum — mirrors
    // runFit()'s identically-named closure vars — so residualHistory keeps
    // rising across stage transitions instead of resetting to 0 (member.nfev
    // itself, used by the progress bar, deliberately stays per-stage/raw).
    let cumulativeOffset = 0;
    let lastStageNfev = 0;

    memberSessions[m] = runCurriculumFit(
      config,
      pars,
      runStages,
      // A getter, not a plain object: re-read live on every init/chunk
      // decision inside runCurriculumFit, so editing "Stop once residual
      // norm reaches"/"Maximum total function evaluations" etc. mid-run
      // takes effect on the next chunk, same as before curriculum learning
      // existed — a snapshot taken once here would freeze them for the
      // whole run instead.
      () => ({
        targetResidualNorm,
        maxFunctionEvaluations,
        chunkMaxfev,
        progressUpdateInterval,
        patienceChunks: FIT_PATIENCE_CHUNKS,
        minDelta: FIT_MIN_DELTA,
        maxConsecutiveSolverErrors: MAX_CONSECUTIVE_SOLVER_ERRORS,
        perturbationScale: PERTURBATION_SCALE,
      }),
      {
        onInitError: () => {
          setMember({ errored: true, done: true });
          memberSessions[m] = null;
          checkEnsembleDone();
        },
        onStageInit: ({ initialResidualNorm, initialPredictions }) => {
          // Every FIT_INIT resets progress.nfev to start counting from 0
          // again for that attempt — a same-stage retry after a solver
          // error (curriculumRunner.ts's perturb-and-retry) included, not
          // just a genuine transition to the next stage — so the offset
          // folds in unconditionally, or a retry's fresh progress.nfev
          // would read as jumping backward on the chart.
          cumulativeOffset += lastStageNfev;
          lastStageNfev = 0;
          const member = members[m];
          setMember({
            nfev: 0,
            predictions: initialPredictions
              ? predictionsByTarget(config, initialPredictions)
              : member.predictions,
            residualHistory:
              initialResidualNorm !== undefined
                ? [
                    ...member.residualHistory,
                    {
                      nfev: cumulativeOffset,
                      residualNorm: initialResidualNorm,
                    },
                  ]
                : member.residualHistory,
          });
        },
        onProgress: ({ progress, stageCutoffT }) => {
          const member = members[m];
          const fittedValues = Object.fromEntries(
            config.parNames.map((id, i) => [id, progress.params[i]]),
          );
          lastStageNfev = progress.nfev;
          const cumulativeNfev = cumulativeOffset + progress.nfev;
          const nextHistory = [
            ...member.residualHistory,
            { nfev: cumulativeNfev, residualNorm: progress.residualNorm },
          ];
          setMember({
            nfev: progress.nfev,
            residualNorm: progress.residualNorm,
            residualHistory: nextHistory,
            fittedValues,
            predictions: progress.predictions
              ? predictionsByTarget(config, progress.predictions)
              : member.predictions,
          });
          previewEnsembleTrajectory(m, progress.params, stageCutoffT, config);
        },
        onRunError: () => {
          setMember({ errored: true, done: true });
          memberSessions[m] = null;
          checkEnsembleDone();
        },
        onDone: () => {
          setMember({ done: true });
          memberSessions[m] = null;
          checkEnsembleDone();
        },
      },
    );
  }

  export function runEnsembleFit() {
    const result = buildConfig();
    if (!result.ok) {
      ensembleErrorMsg = result.error;
      return;
    }
    const config = result.config;
    shownConfig = config;
    shownTargets = [...targets];

    teardownEnsembleWorkers();
    ensembleErrorMsg = null;
    ensembleRunning = true;

    const N = clampEnsembleSize(ensembleSize);
    const rng = mulberry32(ensembleSeed);
    const currentValues = model.resolveAllAddressableValues();
    const fitIdxSet = new Set(config.combinedFitIdx);

    ensemblePreviewPool = createPool(
      Math.min(N, navigator.hardwareConcurrency || 4),
    );
    unsubEnsemblePreview = ensemblePreviewPool.onMessage(
      (data: SimulationResult) => {
        const idx = members.findIndex(
          (m) => m.previewRequestId === data.requestId,
        );
        if (idx === -1) return;
        if (!data.err) {
          members = members.map((mem, i) =>
            i === idx
              ? { ...mem, trajectory: { time: data.time, values: data.values } }
              : mem,
          );
        }
      },
    );

    members = Array.from({ length: N }, emptyMember);
    memberSessions = Array.from({ length: N }, () => null);

    // Fresh, independently-seeded weight init per member for every trained
    // NN block (ADR 0006 §2.8) — reruns mxlweb-core's own `buildNNBlock`
    // (the exact generator `addNNBlock` itself calls) with a seed drawn from
    // the ensemble's own rng, rather than perturbing around the current
    // (possibly already-fitted) weights. A block's own `scale` parameter is
    // deliberately left untouched below: perturbing it broke the "starts
    // small" invariant ADR 0005 relies on, since scale's default (0.01) is
    // ~2 orders of magnitude smaller than a Glorot-initialized weight.
    const memberWeights: Map<string, number>[] = Array.from(
      { length: N },
      () => {
        // eslint-disable-next-line svelte/prefer-svelte-reactivity
        const weights = new Map<string, number>();
        for (const [key, blockConfig] of config.nnBlockConfigs) {
          const seed = Math.floor(rng() * 2 ** 31);
          const result = buildNNBlock({
            ...nnBlockSpec(key, blockConfig),
            seed,
          });
          for (const [name, value] of result.weights) weights.set(name, value);
        }
        return weights;
      },
    );

    const memberPars: number[][] = Array.from({ length: N }, (_, m) =>
      currentValues.map((v, i) => {
        if (!fitIdxSet.has(i)) return v;
        const name = config.parNames[i];
        const freshWeight = memberWeights[m].get(name);
        if (freshWeight !== undefined) return freshWeight;
        // A trained block's own `scale` name — left at its current value,
        // not drawn (ADR 0006 §2.8).
        if (config.nnBlockOwner.has(name)) return v;
        const row = fitParameters.find((p) => p.id === name);
        const distribution = row?.distribution ?? defaultNormal(v);
        return sampleDistribution(distribution, rng);
      }),
    );

    for (let m = 0; m < N; m++) {
      startEnsembleMember(m, config, memberPars[m]);
    }
  }

  export function cancelEnsembleFit() {
    teardownEnsembleWorkers();
    ensembleRunning = false;
    members = members.map((m) => (m.done ? m : { ...m, done: true }));
  }

  $effect(() => {
    return () => teardownEnsembleWorkers();
  });

  // Ensemble counterpart to applyFittedParameters (ADR 0004 §2.12, ADR 0006
  // §2.10): writes the empirical mean across surviving members, gated on
  // "any member has reported first progress" rather than full completion.
  function applyEnsembleFittedParameters() {
    if (!ensembleAnyProgress) return;
    for (const row of paramRows) {
      if (!row.fit) continue;
      const stats = ensembleParamStats(row.id);
      if (!stats) continue;
      const current = model.parameters.get(row.id);
      if (!current) continue;
      model.parameters = model.parameters.set(row.id, {
        ...current,
        value: stats.mean,
      });
    }
    for (const [key, config] of model.nnBlocks) {
      if (!config.trained) continue;
      const scaleName = `${key}_scale`;
      const scaleStats = ensembleParamStats(scaleName);
      if (scaleStats) {
        const current = model.parameters.get(scaleName);
        if (current) {
          model.parameters = model.parameters.set(scaleName, {
            ...current,
            value: scaleStats.mean,
          });
        }
      }
      for (const name of model.nnBlockWeightNames(key)) {
        const stats = ensembleParamStats(name);
        if (stats) model.nnWeights = model.nnWeights.set(name, stats.mean);
      }
    }
    onApply?.();
  }

  // ---- Chart -------------------------------------------------------------

  // Steady-state x axis: the condition parameter's value when exactly one
  // column defines the conditions (a dose-response / light-response curve),
  // otherwise just the row number.
  let ssXParameter = $derived(
    conditionColumns.length === 1 ? conditionColumns[0] : undefined,
  );
  let xAxisLabel = $derived(
    isSteadyState
      ? ssXParameter
        ? ssXParameter.parameter
        : "Condition (row)"
      : "Time / unit",
  );

  function ssDataPoints(column: string): { x: number; y: number }[] {
    if (!csv) return [];
    return csv.columns[column].map((y, i) => ({
      x: ssXParameter ? csv!.columns[ssXParameter.column][i] : i + 1,
      y,
    }));
  }

  // One {x, y} series per target from per-condition model values (a single
  // fit's predictions, or an ensemble statistic), sorted along x so the
  // line reads as a response curve.
  function ssModelPoints(values: number[]): { x: number; y: number }[] {
    const config = shownConfig;
    if (!config || config.kind !== "steadyState" || !config.conditions)
      return [];
    return config.conditions
      .map((condition, j) => ({
        x: ssXParameter ? condition[ssXParameter.parameter] : j + 1,
        y: values[j],
      }))
      .sort((a, b) => a.x - b.x);
  }

  function meanStd(values: number[]): { mean: number; std: number } | null {
    const finite = values.filter((v) => Number.isFinite(v));
    if (finite.length === 0) return null;
    const mean = finite.reduce((a, b) => a + b, 0) / finite.length;
    const variance =
      finite.reduce((a, b) => a + (b - mean) ** 2, 0) / finite.length;
    return { mean, std: Math.sqrt(variance) };
  }

  let steadyStateLineData = $derived.by(() => {
    const displayNames = model.getDisplayNames();
    const label = (key: string) => displayNames.get(key) ?? key;
    const showModel = shownConfig?.kind === "steadyState";
    const datasets = targets.flatMap((t, ti) => {
      const color = paletteColor(ti);
      // shownConfig.fitTargetsList is in shownTargets' order.
      const k = shownTargets.findIndex((st) => st.column === t.column);
      const data = {
        label: `${label(t.key)} (data)`,
        data: ssDataPoints(t.column),
        showLine: false,
        pointRadius: 4,
        borderColor: color,
        backgroundColor: color,
      };
      if (!showModel || k < 0) return [data];
      if (mode === "single") {
        if (!predictions) return [data];
        return [
          {
            label: `${label(t.key)} (model)`,
            data: ssModelPoints(predictions[k]),
            pointRadius: 3,
            borderColor: color,
            backgroundColor: color,
          },
          data,
        ];
      }
      const memberValues = nonOutlierMembers
        .map((m) => m.predictions?.[k])
        .filter((v): v is number[] => v !== undefined);
      if (memberValues.length === 0) return [data];
      const nConditions = memberValues[0].length;
      const stats = Array.from({ length: nConditions }, (_, j) =>
        meanStd(memberValues.map((v) => v[j])),
      );
      return [
        {
          label: "",
          data: ssModelPoints(stats.map((st) => (st ? st.mean - st.std : NaN))),
          borderWidth: 0,
          pointRadius: 0,
          fill: false,
          borderColor: "transparent",
        },
        {
          label: "",
          data: ssModelPoints(stats.map((st) => (st ? st.mean + st.std : NaN))),
          borderWidth: 0,
          pointRadius: 0,
          fill: "-1",
          backgroundColor: withAlpha(color, 0.15),
          borderColor: "transparent",
        },
        {
          label: `${label(t.key)} (mean)`,
          data: ssModelPoints(stats.map((st) => st?.mean ?? NaN)),
          pointRadius: 3,
          borderColor: color,
          backgroundColor: color,
        },
        data,
      ];
    });
    return { labels: [], datasets };
  });

  let lineData = $derived.by(() => {
    const displayNames = model.getDisplayNames();
    const nVars = model.getNames().length;
    const order = [
      ...model.sortDependencies(),
      ...model.sortReadoutDependencies(),
    ];

    const modelDatasets = targets.map((t) => {
      const idx =
        t.kind === "state"
          ? model.getNames().indexOf(t.key)
          : nVars + order.indexOf(t.key);
      return {
        label: `${displayNames.get(t.key) ?? t.key} (model)`,
        data: arrayColumn(trajectory.values, idx) as number[],
      };
    });

    const dataDatasets =
      csv && timeColumn !== undefined
        ? targets.map((t) => ({
            label: `${displayNames.get(t.key) ?? t.key} (data)`,
            data: csv!.columns[timeColumn!].map((x, i) => ({
              x,
              y: csv!.columns[t.column][i],
            })),
            showLine: false,
            pointRadius: 4,
          }))
        : [];

    return {
      labels: trajectory.time as number[],
      datasets: [...modelDatasets, ...dataDatasets],
    };
  });

  let residualHistoryData = $derived({
    labels: residualHistory.map((h) => h.nfev),
    datasets: [
      {
        label: "Residual norm",
        data: residualHistory.map((h) => h.residualNorm),
      },
    ],
  });

  // Per target: an invisible lower-bound line, an invisible upper-bound line
  // filled back to the lower one (the shaded ±1 std band), then the visible
  // mean line — the two boundary datasets use label:"" so LineChart's
  // existing `legend.labels.filter(item => item.text !== "")` keeps them out
  // of the legend (ADR 0006 §2.6).
  let ensembleLineData = $derived.by(() => {
    const displayNames = model.getDisplayNames();
    const nVars = model.getNames().length;
    const order = [
      ...model.sortDependencies(),
      ...model.sortReadoutDependencies(),
    ];
    const trajectories = nonOutlierMembers
      .map((m) => m.trajectory)
      .filter((t) => t.time.length > 0);
    const timeLabels = trajectories[0]?.time ?? [];
    const nT = timeLabels.length;

    const bandDatasets = targets.flatMap((t, ti) => {
      const idx =
        t.kind === "state"
          ? model.getNames().indexOf(t.key)
          : nVars + order.indexOf(t.key);
      const color = paletteColor(ti);
      const meanArr: number[] = [];
      const lowerArr: number[] = [];
      const upperArr: number[] = [];
      for (let step = 0; step < nT; step++) {
        const vals = trajectories
          .map((traj) => traj.values[step]?.[idx])
          .filter((v): v is number => v !== undefined && Number.isFinite(v));
        if (vals.length === 0) {
          meanArr.push(NaN);
          lowerArr.push(NaN);
          upperArr.push(NaN);
          continue;
        }
        const mean = vals.reduce((a, b) => a + b, 0) / vals.length;
        const variance =
          vals.reduce((a, b) => a + (b - mean) ** 2, 0) / vals.length;
        const std = Math.sqrt(variance);
        meanArr.push(mean);
        lowerArr.push(mean - std);
        upperArr.push(mean + std);
      }
      return [
        {
          label: "",
          data: lowerArr,
          borderWidth: 0,
          pointRadius: 0,
          fill: false,
          borderColor: "transparent",
        },
        {
          label: "",
          data: upperArr,
          borderWidth: 0,
          pointRadius: 0,
          fill: "-1",
          backgroundColor: withAlpha(color, 0.15),
          borderColor: "transparent",
        },
        {
          label: `${displayNames.get(t.key) ?? t.key} (mean)`,
          data: meanArr,
          borderColor: color,
          backgroundColor: color,
          pointRadius: 0,
        },
      ];
    });

    const dataDatasets =
      csv && timeColumn !== undefined
        ? targets.map((t, ti) => ({
            label: `${displayNames.get(t.key) ?? t.key} (data)`,
            data: csv!.columns[timeColumn!].map((x, i) => ({
              x,
              y: csv!.columns[t.column][i],
            })),
            showLine: false,
            pointRadius: 4,
            borderColor: paletteColor(ti),
            backgroundColor: paletteColor(ti),
          }))
        : [];

    return { labels: timeLabels, datasets: [...bandDatasets, ...dataDatasets] };
  });

  // One line per member, points as {x: nfev, y: residualNorm} rather than
  // shared `labels` — members' nfev sequences diverge since they run
  // independent chunk loops (ADR 0006 §2.4, §2.6).
  let ensembleResidualData = $derived({
    labels: [],
    datasets: members.map((m, i) => ({
      label: `member ${i + 1}${m.errored ? " (errored)" : ""}`,
      data: m.residualHistory.map((h) => ({ x: h.nfev, y: h.residualNorm })),
      borderColor: paletteColor(i),
      backgroundColor: paletteColor(i),
      pointRadius: 0,
      borderDash: outlierMemberIndices.has(i) ? [6, 4] : [],
    })),
  });

  // A fixed y-axis ceiling, derived once from the uploaded data rather than
  // the live-updating model trajectory: with no explicit `yMax` set, letting
  // Chart.js auto-scale to the current trajectory's own max makes the axis
  // (and so every point on the line) visibly rescale on each progress tick —
  // the "jumping" a live-updating fit chart must not do.
  let dataYMax = $derived.by(() => {
    if (!csv || (!isSteadyState && timeColumn === undefined)) return undefined;
    if (targets.length === 0) return undefined;
    const values = targets
      .flatMap((t) => csv!.columns[t.column] ?? [])
      .filter((v) => Number.isFinite(v));
    if (values.length === 0) return undefined;
    return Math.max(...values) * 1.2;
  });

  // The host may open this inside a popover or a modal <dialog> (design
  // Popover `modal`); close whichever it is.
  function closeContainer() {
    const el = document.getElementById(popovertarget);
    if (el instanceof HTMLDialogElement && el.open && !el.matches(":popover-open"))
      el.close();
    else el?.hidePopover();
  }
</script>

<div class="fit-panel">
  <Row
    stack
    justify="between"
    gap="0.5rem"
  >
    <H2>Fit to data</H2>
    <div class="actions">
      <Button
        disabled={mode === "single" ? !fittedValues : !ensembleAnyProgress}
        onclick={mode === "single"
          ? applyFittedParameters
          : applyEnsembleFittedParameters}>Apply fitted parameters</Button
      >
      <Button onclick={closeContainer}>Close</Button>
    </div>
  </Row>

  <div class="mode-row">
    <label>
      Mode:
      <select
        bind:value={() => mode, (value) => (chosenMode = value)}
        disabled={joint}
        title={joint ? "Several datasets run as a single fit" : undefined}
      >
        <option value="single">Single fit</option>
        <option value="ensemble">Ensemble fit</option>
      </select>
    </label>
    <label>
      Data:
      <select
        value={joint ? "datasets" : dataKind}
        disabled={running || ensembleRunning}
        onchange={(e) =>
          selectData(
            (e.target as HTMLSelectElement).value as FitDataKind | "datasets",
          )}
      >
        <option value="timeCourse">Time course</option>
        <option value="protocol">Protocol time course</option>
        <option value="steadyState">Steady states</option>
        <option
          value="datasets"
          disabled={jointUnsupported !== undefined}
          >Several datasets{jointUnsupported
            ? ` (${jointUnsupported})`
            : ""}</option
        >
      </select>
    </label>
  </div>

  <div class="config-row">
    <div class="config-col">
      <h3>Fit settings</h3>
      <table class="settings-table">
        <thead>
          <tr>
            <th>Setting</th>
            <th>Value</th>
          </tr>
        </thead>
        <tbody>
          <tr hidden={joint}>
            <td><label for="{uid}-backend">Fit backend</label></td>
            <td>
              <select
                id="{uid}-backend"
                bind:value={backendChoice}
              >
                <option value="lm">Levenberg-Marquardt</option>
                <option value="lm-jacobian"
                  >Levenberg-Marquardt (analytic Jacobian)</option
                >
                <option value="adjoint">Adjoint</option>
              </select>
            </td>
          </tr>
          <tr>
            <td><label for="{uid}-progress">Function evaluations per progress update</label></td>
            <td>
              <input
                id="{uid}-progress"
                type="number"
                step="any"
                bind:value={progressUpdateInterval}
              />
            </td>
          </tr>
          <tr>
            <td><label for="{uid}-maxfev">Maximum total function evaluations</label></td>
            <td>
              <input
                id="{uid}-maxfev"
                type="number"
                step="any"
                bind:value={maxFunctionEvaluations}
              />
            </td>
          </tr>
          <tr>
            <td><label for="{uid}-target">Stop once residual norm reaches</label></td>
            <td>
              <input
                id="{uid}-target"
                type="number"
                step="any"
                bind:value={targetResidualNorm}
              />
            </td>
          </tr>
          {#if isSteadyState || joint}
            <tr>
              <td
                title="A condition counts as steady once ‖dy/dt‖ / max(‖y‖, 1) drops below this"
                ><label for="{uid}-sstol">Steady-state tolerance</label></td
              >
              <td>
                <input
                  id="{uid}-sstol"
                  type="number"
                  step="any"
                  min="0"
                  bind:value={ssTol}
                />
              </td>
            </tr>
            <tr>
              <td
                title="A condition that hasn't reached steady state by this time counts as a failed simulation"
                ><label for="{uid}-sstmax">Steady-state max. time</label></td
              >
              <td>
                <input
                  id="{uid}-sstmax"
                  type="number"
                  step="any"
                  min="0"
                  bind:value={ssTMax}
                />
              </td>
            </tr>
          {/if}
          {#if mode === "ensemble"}
            <tr>
              <td><label for="{uid}-ensemble">Ensemble size</label></td>
              <td>
                <input
                  id="{uid}-ensemble"
                  type="number"
                  step="1"
                  min="1"
                  max={MAX_ENSEMBLE_SIZE}
                  value={ensembleSize}
                  onchange={(e) =>
                    (ensembleSize = clampEnsembleSize(
                      Number((e.target as HTMLInputElement).value),
                    ))}
                />
              </td>
            </tr>
            <tr>
              <td><label for="{uid}-seed">Random seed</label></td>
              <td>
                <input
                  id="{uid}-seed"
                  type="number"
                  step="1"
                  value={ensembleSeed}
                  onchange={(e) =>
                    (ensembleSeed = Number(
                      (e.target as HTMLInputElement).value,
                    ))}
                />
                <button
                  type="button"
                  class="time-link"
                  onclick={() =>
                    (ensembleSeed = Math.floor(Math.random() * 2 ** 31))}
                  >re-roll</button
                >
              </td>
            </tr>
            <tr>
              <td><label for="{uid}-outliers">Filter residual outliers</label></td>
              <td>
                <input
                  id="{uid}-outliers"
                  type="checkbox"
                  checked={filterOutliers}
                  onchange={(e) =>
                    (filterOutliers = (e.target as HTMLInputElement).checked)}
                />
              </td>
            </tr>
          {/if}
        </tbody>
      </table>
      {#if !isSteadyState && !joint}
        <CurriculumStagesEditor
          bind:stages={stages}
          tEnd={curriculumTEnd}
          budgetScale={maxFunctionEvaluations}
          minBudgetWarn={chunkMaxfev}
        />
      {/if}
    </div>
    {#if joint}
      <div class="config-col datasets-col">
        <h3>Datasets</h3>
        <FitDatasetsEditor
          model={model}
          datasets={datasets}
          onchange={setDatasets}
          errors={datasetErrors}
          protocolPresets={protocolPresets}
          disabled={running}
        />
      </div>
    {/if}
    <!-- hidden, not unmounted: the protocol editor holds its own state -->
    <div
      class="config-col"
      hidden={joint}
    >
      <h3>Data</h3>
      <input
        type="file"
        accept=".csv,.tsv,.txt"
        bind:this={fileInput}
        onchange={handleFile}
        style="display:none"
      />
      {#if fileError}
        <p class="error">{fileError}</p>
      {/if}

      {#if csv}
        <FitMappingTable
          model={model}
          csv={csv}
          mapping={{ timeColumn, targets, conditionColumns }}
          steadyState={isSteadyState}
          onchange={setMapping}
        />
        <div class="file-row">
          <span class="file-info"
            >{csv.rowCount} rows, {csv.headers.length} columns</span
          >
          <Button
            variant="secondary"
            disabled={running || ensembleRunning}
            onclick={removeData}>Remove data</Button
          >
        </div>
      {:else}
        {#if isSteadyState}
          <p class="nn-note">
            One row per condition: map the columns that set parameters (e.g.
            light intensity) as conditions, and the measured steady-state
            values as observations. Empty cells count as missing.
          </p>
        {/if}
        <Button
          variant="secondary"
          onclick={() => fileInput?.click()}>Upload data (csv)</Button
        >
      {/if}
      {#if dataKind === "protocol"}
        <h3>Protocol</h3>
        <FitProtocolEditor
          parameterNames={parameterNames}
          presets={preset?.protocol
            ? [preset.protocol, ...protocolPresets]
            : protocolPresets}
          bind:protocol={protocol}
          disabled={running || ensembleRunning}
        />
      {/if}
    </div>
  </div>

  <h3>Plot options</h3>
  <InputNumberOptional
    id="fit-yMax"
    valueLabel="yMax: "
    condLabel="Auto?"
    bind:value={yMaxValue}
    bind:condition={yMaxAuto}
  />

  {#snippet fixedValueInput(id: string)}
    {@const value = model.parameters.get(id)?.value ?? 0}
    <input
      type="number"
      step={magnitudeStep(value)}
      value={value}
      aria-label="Fixed value"
      title="Not fitted — held at this value during the fit"
      disabled={running || ensembleRunning}
      onchange={(e) =>
        setFixedValue(id, Number((e.target as HTMLInputElement).value))}
    />
  {/snippet}

  <div class="param-table-wrap">
    <table class="param-table">
      <thead>
        <tr>
          <th>Parameter</th>
          <th>Fit</th>
          <th>Log-space</th>
          {#if mode === "single"}
            <th>Initial guess / fixed value</th>
            <th>Fitted value</th>
          {:else}
            <th>Distribution / fixed value</th>
            <th>Fitted (mean ± std)</th>
          {/if}
        </tr>
      </thead>
      <tbody>
        {#each paramRows as row (row.id)}
          {@const name = model.getDisplayNames().get(row.id) ?? row.id}
          <tr class:not-fitted={!row.fit}>
            <td>{name}</td>
            <td>
              <input
                type="checkbox"
                aria-label="Fit {name}"
                checked={row.fit}
                onchange={(e) =>
                  updateParamRow(row.id, {
                    fit: (e.target as HTMLInputElement).checked,
                  })}
              />
            </td>
            <td>
              <input
                type="checkbox"
                aria-label="Log-space {name}"
                checked={row.logSpace}
                disabled={!row.fit}
                title={row.fit
                  ? undefined
                  : "Only applies to fitted parameters"}
                onchange={(e) =>
                  updateParamRow(row.id, {
                    logSpace: (e.target as HTMLInputElement).checked,
                  })}
              />
            </td>
            {#if !row.fit}
              <td>{@render fixedValueInput(row.id)}</td>
              <td><span class="fitted-value">—</span></td>
            {:else if mode === "single"}
              {@const initialGuess =
                row.initialGuess ?? model.parameters.get(row.id)?.value ?? 0}
              <td>
                <input
                  type="number"
                  step={magnitudeStep(initialGuess)}
                  value={initialGuess}
                  aria-label="Initial guess"
                  title="Initial guess the fit starts from"
                  onchange={(e) =>
                    updateParamRow(row.id, {
                      initialGuess: Number(
                        (e.target as HTMLInputElement).value,
                      ),
                    })}
                />
              </td>
              <td
                ><span class="fitted-value"
                  >{fittedValues
                    ? (fittedValues[row.id]?.toExponential(2) ?? "—")
                    : "—"}</span
                ></td
              >
            {:else}
              {@const distribution =
                row.distribution ?? defaultDistributionFor(row.id)}
              <td>
                <div class="dist-editor">
                  <select
                    value={distribution.family}
                    onchange={(e) =>
                      setDistributionFamily(
                        row.id,
                        (e.target as HTMLSelectElement)
                          .value as FitDistributionFamily,
                      )}
                  >
                    <option value="logNormal">Log-normal</option>
                    <option value="normal">Normal</option>
                    <option value="uniform">Uniform</option>
                    <option value="logUniform">Log-uniform</option>
                  </select>
                  {#if distribution.family === "normal" || distribution.family === "logNormal"}
                    <span class="dist-field-label"
                      >{distribution.family === "logNormal"
                        ? "median"
                        : "mean"}</span
                    >
                    <input
                      type="number"
                      step={magnitudeStep(distribution.mean)}
                      aria-label={distribution.family === "logNormal"
                        ? "median"
                        : "mean"}
                      value={distribution.mean}
                      onchange={(e) =>
                        updateDistributionField(
                          row.id,
                          "mean",
                          Number((e.target as HTMLInputElement).value),
                        )}
                    />
                    <span class="dist-field-label">std</span>
                    <input
                      type="number"
                      step="any"
                      aria-label="std %"
                      value={toPercent(
                        distribution.std,
                        distribution.mean,
                      ).toPrecision(3)}
                      onchange={(e) =>
                        updateDistributionPercentField(
                          row.id,
                          "std",
                          Number((e.target as HTMLInputElement).value),
                          distribution.mean,
                        )}
                    />
                    <span>%</span>
                  {:else}
                    {@const ref = distributionPercentReference(
                      row.id,
                      distribution,
                    )}
                    <span class="dist-field-label">min</span>
                    <input
                      type="number"
                      step="any"
                      aria-label="min %"
                      value={toPercent(distribution.min, ref).toPrecision(3)}
                      onchange={(e) =>
                        updateDistributionPercentField(
                          row.id,
                          "min",
                          Number((e.target as HTMLInputElement).value),
                          ref,
                        )}
                    />
                    <span>%</span>
                    <span class="dist-field-label">max</span>
                    <input
                      type="number"
                      step="any"
                      aria-label="max %"
                      value={toPercent(distribution.max, ref).toPrecision(3)}
                      onchange={(e) =>
                        updateDistributionPercentField(
                          row.id,
                          "max",
                          Number((e.target as HTMLInputElement).value),
                          ref,
                        )}
                    />
                    <span>%</span>
                  {/if}
                </div>
              </td>
              <td>
                <span class="fitted-value fitted-value-wide"
                  >{ensembleStatsLabel(row.id)}</span
                >
              </td>
            {/if}
          </tr>
        {/each}
      </tbody>
    </table>
  </div>

  {#if hasTrainedNNBlock}
    {#if mode === "ensemble"}
      <p class="nn-note">
        Also training {trainedBlockKeys.length} NN block(s) using the {backendLabel(
          backendChoice,
        )} backend. Each ensemble member trains from its own independently Glorot-initialized
        weights (same architecture, seeded from the ensemble's own random seed) —
        the block's own output scale stays fixed at its current value for every member.
      </p>
    {:else}
      <p class="nn-note">
        Also training {trainedBlockKeys.length} NN block(s) using the {backendLabel(
          backendChoice,
        )} backend.
      </p>
    {/if}
  {/if}

  {#if joint}
    {#each jointFit?.notes ?? [] as note (note)}
      <p class="target-missed">{note}</p>
    {/each}
  {:else if overriddenFitParams.length > 0}
    <p class="target-missed">
      {overriddenFitParams.join(", ")}
      {overriddenFitParams.length === 1 ? "is" : "are"} also set by the {isSteadyState
        ? "conditions"
        : "protocol"}, which overrides the fitted value — {backendChoice ===
      "lm"
        ? `so the fit can't change ${overriddenFitParams.length === 1 ? "it" : "them"}.`
        : `which the ${backendChoice === "adjoint" ? "adjoint" : "analytic-Jacobian"} backend can't differentiate through. Stop fitting ${overriddenFitParams.length === 1 ? "it" : "them"}, or pick Levenberg-Marquardt.`}
    </p>
  {/if}

  {#if mode === "single"}
    <div class="run-row">
      {#if !running}
        <button
          type="button"
          class="run-button"
          onclick={runFit}>Run fit</button
        >
      {:else}
        <button
          type="button"
          class="cancel-button"
          onclick={cancelFit}>Stop</button
        >
      {/if}
      {#if stageCount > 1 && (running || fitComplete)}
        <span class="progress-info">stage {stageIndex + 1} of {stageCount}</span
        >
      {/if}
      {#if residualNorm !== null}
        <span class="progress-info"
          >evals: {nfev} · residual norm: {residualNorm.toExponential(3)}</span
        >
      {/if}
    </div>
    {#if targetMissed}
      <p class="target-missed">
        Stopped before reaching the target residual norm ({targetResidualNorm.toExponential(
          1,
        )}) — {nfev >= maxFunctionEvaluations
          ? "hit the maximum function evaluations."
          : fitStalled
            ? `stopped after ${FIT_PATIENCE_CHUNKS} chunks with no meaningful improvement — likely stuck in a local minimum.`
            : "the fit converged and couldn't improve further."}
      </p>
    {/if}
    {#if nfev > 0}
      <progress
        class="progress-bar"
        aria-label="Fit progress"
        title="{nfev} / {stageBudget} evaluations"
        max="1"
        value={fitComplete ? 1 : progressFraction}
      ></progress>
    {/if}
    {#if errorMsg}
      <p class="error">{errorMsg}</p>
    {/if}

    <div class="charts-row">
      {#if joint}
        <div class="chart-cell dataset-charts">
          {#each datasets.filter((d) => d.csv) as d (d.id)}
            {@const i = shownIndex(d)}
            {@const end = i < 0 ? undefined : jointCurves[d.id]}
            <FitDatasetsChart
              dataset={d}
              displayNames={model.getDisplayNames()}
              predictions={i < 0 ? undefined : jointPredictions[i]}
              curve={end && "curve" in end ? end.curve : undefined}
              err={end && "err" in end ? end.err : undefined}
              yMax={yMax}
            />
          {/each}
        </div>
      {:else if trajectoryErr}
        <SimErrDisplay err={trajectoryErr} />
      {:else}
        <div class="chart-cell">
          <LineChart
            data={isSteadyState ? steadyStateLineData : lineData}
            loading={false}
            yMax={yMax ?? dataYMax}
            xLabel={xAxisLabel}
          />
        </div>
      {/if}

      <div class="chart-cell">
        <LineChart
          data={residualHistoryData}
          loading={false}
          yScale="logarithmic"
          yMin={undefined}
          xMax={maxFunctionEvaluations}
          xLabel="Function evaluations (cumulative across stages)"
          yLabel="Residual norm (per data point)"
          phases={phaseRegions}
        />
      </div>
    </div>
  {:else}
    <div class="run-row">
      {#if !ensembleRunning}
        <button
          type="button"
          class="run-button"
          onclick={runEnsembleFit}>Run ensemble fit</button
        >
      {:else}
        <button
          type="button"
          class="cancel-button"
          onclick={cancelEnsembleFit}>Stop</button
        >
      {/if}
      {#if members.length > 0}
        <span class="progress-info"
          >evals: {ensembleNfev} · {ensembleDoneCount}/{members.length}
          members completed</span
        >
      {/if}
    </div>
    {#if members.length > 0}
      <progress
        class="progress-bar"
        aria-label="Ensemble progress"
        title="{ensembleNfev} / {maxFunctionEvaluations} evaluations"
        max="1"
        value={ensembleAllDone ? 1 : ensembleProgressFraction}
      ></progress>
    {/if}
    {#if members.some((m) => m.errored)}
      <p class="target-missed">
        {members.filter((m) => m.errored).length} member(s) failed and were dropped
        from the ensemble statistics.
      </p>
    {/if}
    {#if ensembleErrorMsg}
      <p class="error">{ensembleErrorMsg}</p>
    {/if}

    <div class="charts-row">
      <div class="chart-cell">
        <LineChart
          data={isSteadyState ? steadyStateLineData : ensembleLineData}
          loading={false}
          yMax={yMax ?? dataYMax}
          xLabel={xAxisLabel}
        />
      </div>
      <div class="chart-cell">
        <LineChart
          data={ensembleResidualData}
          loading={false}
          yScale="logarithmic"
          yMin={undefined}
          xMax={maxFunctionEvaluations}
          xLabel="Function evaluations (cumulative across stages)"
          yLabel="Residual norm"
          phases={phaseRegions}
        />
      </div>
    </div>
  {/if}
</div>

<style>
  /* Global styles */

  input,
  select {
    border: var(--border);
    border-radius: var(--radius-lg);
    background-color: transparent;
    padding: 0.35rem 0.5rem;
    width: auto;
    font-size: 0.875rem;
  }
  input:hover,
  select:hover {
    border: var(--border-primary);
  }
  /* Local styles */
  .fit-panel {
    display: flex;
    flex-direction: column;
    gap: 1rem;
    width: 100%;
  }
  .actions {
    display: flex;
    gap: 0.5rem;
  }
  .mode-row {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 0.5rem 1.5rem;
  }
  .mode-row label {
    display: flex;
    align-items: center;
    gap: 0.5rem;
    font-size: 0.875rem;
  }
  .config-row {
    display: flex;
    flex-direction: column;
    gap: 1rem;
    width: 100%;

    @media (min-width: 768px) {
      flex-direction: row;
      align-items: flex-start;
    }
  }
  .config-col {
    display: flex;
    flex: 1;
    flex-direction: column;
    gap: 0.75rem;
    min-width: 0;
  }
  /* Form controls don't inherit the page font or size by default — without
     this every input/select in these tables renders in the browser's UI
     font/size instead of matching the surrounding table text. */
  input,
  select {
    font-size: inherit;
    font-family: inherit;
  }
  .config-col[hidden] {
    display: none;
  }
  .datasets-col {
    flex: 2;
  }
  .dataset-charts {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(min(100%, 18rem), 1fr));
    gap: 1rem;
  }
  .dist-editor {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 0.35rem;
  }
  .dist-editor input {
    width: 6rem;
  }
  .dist-field-label {
    color: var(--color-text-muted);
    font-size: 0.75rem;
  }
  .charts-row {
    display: flex;
    flex-direction: column;
    gap: 1rem;
    width: 100%;

    @media (min-width: 768px) {
      flex-direction: row;
      align-items: flex-start;
    }
  }
  .chart-cell {
    width: 100%;
    min-width: 0;
  }
  /* Native <progress> (implicit progressbar role + value for assistive
     tech), fully restyled. The -webkit- and -moz- fill rules must stay
     separate: grouping them invalidates the whole rule. */
  .progress-bar {
    display: block;
    appearance: none;
    border: 0 solid;
    border-radius: var(--radius-full, 999px);
    background: var(--color-border, #e5e7eb);
    width: 100%;
    height: 0.5rem;
    overflow: clip;
  }
  .progress-bar::-webkit-progress-bar {
    background: transparent;
  }
  .progress-bar::-webkit-progress-value {
    transition: inline-size 200ms ease;
    background: var(--color-primary);
  }
  .progress-bar::-moz-progress-bar {
    background: var(--color-primary);
  }
  @media (prefers-reduced-motion: reduce) {
    .progress-bar::-webkit-progress-value {
      transition: none;
    }
  }
  .error {
    margin: 0;
    color: var(--color-danger);
    font-size: 0.875rem;
  }
  table {
    border-collapse: collapse;
    width: 100%;
    text-align: left;
  }
  th,
  td {
    padding: 0.5rem 0.75rem;
    font-size: 0.875rem;
  }
  th {
    background-color: var(--color-border, #e5e7eb);
    font-weight: var(--weight-bold);
    font-size: 0.7rem;
    text-transform: uppercase;
  }
  .param-table input[type="number"],
  .settings-table input[type="number"] {
    width: 8rem;
  }
  /* A large model's parameter list would otherwise push the run button and
     charts far below the fold — scroll the table instead, header pinned. */
  .param-table-wrap {
    border: var(--border);
    border-radius: var(--radius-lg);
    max-height: 24rem;
    overflow: auto;
  }
  .param-table th {
    position: sticky;
    top: 0;
    z-index: 1;
  }
  /* Controls that would be a no-op for the row (log-space of a non-fitted
     parameter, anything while a run is in flight) — visibly inert rather
     than just unresponsive. */
  input:disabled,
  select:disabled {
    opacity: 0.4;
    cursor: not-allowed;
    border-style: dashed;
  }
  input:disabled:hover,
  select:disabled:hover {
    border: var(--border);
    border-style: dashed;
  }
  .param-table tr.not-fitted td:first-child {
    color: var(--color-text-muted);
  }
  .file-row {
    display: flex;
    flex-wrap: wrap;
    justify-content: space-between;
    align-items: center;
    gap: 0.5rem;
  }
  /* Fixed width + tabular figures so a changing "Fitted value"/"Fitted
     (mean ± std)" during a running fit doesn't reflow the column (and so
     the whole param table) on every progress tick — toPrecision()'s output
     length varies with the number's sign/magnitude/exponent notation, and
     table-layout:auto resizes columns to fit whatever's currently in them. */
  .fitted-value {
    display: inline-block;
    vertical-align: middle;
    width: 8rem;
    overflow: hidden;
    font-variant-numeric: tabular-nums;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .fitted-value-wide {
    width: 13rem;
  }
  .run-row {
    display: flex;
    align-items: center;
    gap: 1rem;
  }
  .run-button,
  .cancel-button {
    cursor: pointer;
    border: var(--border);
    border-radius: var(--radius-lg);
    padding: 0.5rem 1.25rem;
    font-size: 0.875rem;
  }
  .run-button {
    background: var(--color-primary);
    color: white;
  }
  .cancel-button {
    background: var(--color-danger);
    color: white;
  }
  .progress-info {
    color: var(--color-text-muted);
    font-size: 0.8rem;
  }
  .target-missed {
    margin: 0;
    color: var(--color-accent);
    font-size: 0.875rem;
  }
  .nn-note {
    margin: 0;
    color: var(--color-text-muted);
    font-size: 0.875rem;
  }
  .file-info {
    color: var(--color-text-muted);
    font-size: 0.875rem;
  }
  .time-link {
    cursor: pointer;
    margin-left: 0.5rem;
    border: none;
    background: none;
    color: var(--color-text-muted);
    font-size: 0.75rem;
    text-decoration: underline;
  }
</style>
