/**
 * wasmLoader.ts — shared Emscripten module loading + WAT-JIT-compile helpers.
 *
 * Used by both wasmWorker.ts (simulation) and fitWorker.ts (fitting, ADR 0004
 * in the mxlweb repo) — each Worker gets its own module-level cache since
 * Workers don't share JS realms, so this is safe to import from both.
 */
import { mathImports } from "./wat-codegen.js";

/** What `simulate()` needs from either runtime: the model slot and output
 * buffer of solver_common.c, plus Emscripten's memory and function table. */
export interface SimulationModule {
  addFunction(fn: (...args: unknown[]) => unknown, sig: string): number;
  removeFunction(idx: number): void;
  _malloc(size: number): number;
  _free(ptr: number): void;
  _set_model_fn(tableIdx: number): void;
  _init_output(capacity: number, dim: number): void;
  _free_output(): void;
  _get_out_n(): number;
  _get_out_t(): number; // pointer
  _get_out_y(): number; // pointer
  /** Record the next `run_radau5`, `run_lsoda` or `run_cvode` at these times only. */
  _set_output_grid(tPtr: number, n: number): void;
  HEAPF64: Float64Array;
  wasmMemory: WebAssembly.Memory;
}

/** static/wasm/radau5.{js,wasm}: Hairer's solvers, LSODA, the fit drivers and
 * the op-tree executor (op_tree.h). CVODES is only in cvode.wasm
 * ({@link CvodeModule}): CVODE solver ids fail here (-1000 from the
 * no_cvodes.c stubs, OT_UNSUPPORTED -103 for taped runs). */
export interface EmscriptenModule extends SimulationModule {
  _run_radau5(
    n: number,
    tStart: number,
    tEnd: number,
    yPtr: number,
    rparPtr: number,
    rtol: number,
    atol: number,
    hInit: number,
    nmax: number,
  ): number;
  _run_dop853(
    n: number,
    tStart: number,
    tEnd: number,
    yPtr: number,
    rparPtr: number,
    rtol: number,
    atol: number,
    hInit: number,
    nmax: number,
  ): number;
  _run_dopri5(
    n: number,
    tStart: number,
    tEnd: number,
    yPtr: number,
    rparPtr: number,
    rtol: number,
    atol: number,
    hInit: number,
    nmax: number,
  ): number;
  /** SciPy's C LSODA, vendored from mxl-solvers. Same contract as `_run_radau5`. */
  _run_lsoda(
    n: number,
    tStart: number,
    tEnd: number,
    yPtr: number,
    rparPtr: number,
    rtol: number,
    atol: number,
    hInit: number,
    nmax: number,
  ): number;
  /** Fit-only exports (fit_wrapper.c) — unused by the plain simulation worker. */
  _set_derived_fn(tableIdx: number): void;
  /** Derived-target gradients for the gradient fit backends (ADR 0009). */
  _set_derived_grad_fn(tableIdx: number): void;
  _fit_init(
    nY: number,
    y0Ptr: number,
    nPars: number,
    parsPtr: number,
    nFit: number,
    fitIdxPtr: number,
    logFlagsPtr: number,
    nTargets: number,
    targetKindPtr: number,
    targetIndexPtr: number,
    targetScalePtr: number,
    nOvr: number,
    ovrIdxPtr: number,
    nExp: number,
    expKindPtr: number,
    expNSegPtr: number,
    expNPointsPtr: number,
    nSegTotal: number,
    segTEndPtr: number,
    segOvrPtr: number,
    nPoints: number,
    dataTPtr: number,
    dataYPtr: number,
    nDerived: number,
    solverId: number,
    rtol: number,
    atol: number,
    ssTol: number,
    ssTMax: number,
    targetResidualNorm: number,
    progressInterval: number,
  ): number;
  _fit_chunk(maxfev: number): number;
  _fit_get_nfev(): number;
  _fit_get_residual_norm(): number;
  _fit_get_params(outPtr: number): void;
  /** Model values behind every residual entry at the current estimate
   * (fit_wrapper.c's own doc comment); 0 on success. */
  _fit_get_predictions(outPtr: number): number;
  _fit_free(): void;
  /** Fires the registered callback every `progressInterval` evaluations
   * *within* a chunk — mid-chunk progress, independent of fit_chunk's own
   * (correctness-mandated) budget. Registered once, globally, not per fit
   * session — fitWorker.ts's own doc comment. */
  _fit_set_progress_fn(tableIdx: number): void;
  /** Adjoint-only exports (adjoint_wrapper.c, ADR 0005 §2.3.3) — unused by "lm" fits and the plain simulation worker. */
  _set_forward_model_fn(tableIdx: number): void;
  _set_adjoint_fn(tableIdx: number): void;
  /** fit_init's experiment arguments (minus logFlags), then Adam's. */
  _adjoint_init(
    nY: number,
    y0Ptr: number,
    nPars: number,
    parsPtr: number,
    nTheta: number,
    thetaIdxPtr: number,
    nTargets: number,
    targetKindPtr: number,
    targetIndexPtr: number,
    targetScalePtr: number,
    nOvr: number,
    ovrIdxPtr: number,
    nExp: number,
    expKindPtr: number,
    expNSegPtr: number,
    expNPointsPtr: number,
    nSegTotal: number,
    segTEndPtr: number,
    segOvrPtr: number,
    nPoints: number,
    dataTPtr: number,
    dataYPtr: number,
    nDerived: number,
    solverId: number,
    rtol: number,
    atol: number,
    ssTol: number,
    ssTMax: number,
    lr: number,
    beta1: number,
    beta2: number,
    eps: number,
    targetResidualNorm: number,
    gradNormTol: number,
    plateauPatience: number,
    plateauMinDelta: number,
    progressInterval: number,
  ): number;
  _adjoint_chunk(maxIterations: number): number;
  _adjoint_get_steps(): number;
  _adjoint_get_residual_norm(): number;
  _adjoint_get_grad_norm(): number;
  _adjoint_get_grad(outPtr: number): void;
  _adjoint_get_params(outPtr: number): void;
  _adjoint_free(): void;
  /** Model values behind every residual entry from the last forward pass;
   * 0 on success. */
  _adjoint_get_predictions(outPtr: number): number;
  /** See `_fit_set_progress_fn`'s doc comment — same mechanism, one Adam
   * step per unit instead of one evaluation. */
  _adjoint_set_progress_fn(tableIdx: number): void;
  /** Analytic-Jacobian "lm" exports (jacobian_wrapper.c) — used when a fit
   * session's fitted set includes a small trained NN block, in place of
   * fit_wrapper.c's finite-difference lmdif path. */
  _jacobian_set_plain_fn(tableIdx: number): void;
  _jacobian_set_augmented_fn(tableIdx: number): void;
  /** Exactly fit_init's arguments (theta = the fitted parameters). */
  _jacobian_init(
    nY: number,
    y0Ptr: number,
    nPars: number,
    parsPtr: number,
    nTheta: number,
    thetaIdxPtr: number,
    logFlagsPtr: number,
    nTargets: number,
    targetKindPtr: number,
    targetIndexPtr: number,
    targetScalePtr: number,
    nOvr: number,
    ovrIdxPtr: number,
    nExp: number,
    expKindPtr: number,
    expNSegPtr: number,
    expNPointsPtr: number,
    nSegTotal: number,
    segTEndPtr: number,
    segOvrPtr: number,
    nPoints: number,
    dataTPtr: number,
    dataYPtr: number,
    nDerived: number,
    solverId: number,
    rtol: number,
    atol: number,
    ssTol: number,
    ssTMax: number,
    targetResidualNorm: number,
    progressInterval: number,
  ): number;
  _jacobian_chunk(maxfev: number): number;
  _jacobian_get_nfev(): number;
  _jacobian_get_residual_norm(): number;
  _jacobian_get_params(outPtr: number): void;
  _jacobian_free(): void;
  /** Same as `_fit_get_predictions`. */
  _jacobian_get_predictions(outPtr: number): number;
  /** See `_fit_set_progress_fn`'s doc comment. */
  _jacobian_set_progress_fn(tableIdx: number): void;
  /**
   * An `i()` function polled after every evaluation: non-zero stops the
   * chunk with FIT_CANCELLED (-3), the parameters at the last accepted
   * point (jacobian_wrapper.c; 0 never cancels).
   */
  _jacobian_set_cancel_fn(tableIdx: number): void;
  /** The residual Jacobian at the current estimate (m x n_theta, column-major, in x's log space). */
  _jacobian_get_jacobian(outPtr: number): number;
  /** The prior rows of the next `_jacobian_init*` (jacobian_wrapper.c; n = 0 clears them). */
  _jacobian_set_priors(
    n: number,
    colPtr: number,
    transformPtr: number,
    loPtr: number,
    hiPtr: number,
    scalePtr: number,
    multPtr: number,
  ): number;
  /** A `int(void)` table index polled after every evaluation (nonzero stops); 0 clears it. */
  _jacobian_set_cancel_fn(tableIdx: number): void;
  /**
   * Host experiments for the next `_jacobian_init_tree` (consumed by it, also
   * when it fails): `nHost` conditions with `hostM[h]` residual rows each,
   * evaluated by the `iiiiiii` table index `fn`
   * (`int fn(exp, n_theta, theta*, want_jac, res*, jac*)`). 0, -1 out of
   * memory, -3 invalid arguments.
   */
  _jacobian_tree_host(nHost: number, hostMPtr: number, fn: number): number;
  /** `jacobian_init` for op-tree experiments (fit_tree.h); see treeFit.ts. */
  _jacobian_init_tree(
    nHandles: number,
    handlesPtr: number,
    nNodes: number,
    parentPtr: number,
    nodeModelPtr: number,
    opStartPtr: number,
    opCountPtr: number,
    nOps: number,
    opCodePtr: number,
    opFlagsPtr: number,
    opTauPtr: number,
    opIargPtr: number,
    opDargPtr: number,
    nIargs: number,
    iargsPtr: number,
    nDargs: number,
    dargsPtr: number,
    rootXPtr: number,
    rootPPtr: number,
    nTheta: number,
    theta0Ptr: number,
    thetaIdxPtr: number,
    logFlagsPtr: number,
    nTargets: number,
    targetKindPtr: number,
    targetIndexPtr: number,
    targetScalePtr: number,
    obsOffPtr: number,
    obsNPtr: number,
    nPoints: number,
    dataYPtr: number,
    solverId: number,
    rtol: number,
    atol: number,
    targetResidualNorm: number,
    progressInterval: number,
  ): number;
  /** The experiment whose evaluation failed (a failed start: `*_init` -9, or
   * `*_chunk` -4 after 8 rejected steps in a row); -1 if none. */
  _fit_failed_experiment(): number;
  _jacobian_failed_experiment(): number;
  /** Op-tree executor (op_tree.h): model handles, `ot_run_tree`, its results. */
  _ot_model_add(
    nY: number,
    nPars: number,
    rhs: number,
    jac: number,
    nDirP: number,
    dirParPtr: number,
    augDirect: number,
    augGeneral: number,
    nLink: number,
    linkPtr: number,
    nFns: number,
    fnsPtr: number,
    gradsPtr: number,
    nDerived: number,
    derived: number,
    derivedGrad: number,
  ): number;
  _ot_model_remove(handle: number): number;
  _ot_model_clear(): void;
  _ot_run_tree(
    nHandles: number,
    handlesPtr: number,
    nNodes: number,
    parentPtr: number,
    nodeModelPtr: number,
    flagsPtr: number,
    opStartPtr: number,
    opCountPtr: number,
    nOps: number,
    opCodePtr: number,
    opFlagsPtr: number,
    opTauPtr: number,
    opIargPtr: number,
    opDargPtr: number,
    nIargs: number,
    iargsPtr: number,
    nDargs: number,
    dargsPtr: number,
    rootXPtr: number,
    rootPPtr: number,
    rootSPtr: number,
    rootPPtrSens: number,
    rootOffsetPtr: number,
    solverId: number,
    rtol: number,
    atol: number,
    nmax: number,
    nWrt: number,
  ): number;
  _ot_result_rows(): number;
  _ot_result_x_len(): number;
  _ot_result_p_len(): number;
  _ot_result_get_rows(
    nodePtr: number,
    opPtr: number,
    tOutPtr: number,
    tLocalPtr: number,
    xPtr: number,
    pPtr: number,
    sPtr: number,
    pSensPtr: number,
  ): void;
  _ot_result_get_status(statusPtr: number): void;
  _ot_result_get_checkpoint(
    k: number,
    xPtr: number,
    pPtr: number,
    sPtr: number,
    pSensPtr: number,
    offsetClockPtr: number,
  ): number;
  _ot_result_free(): void;
  /** Op-tree adjoints (op_tree.h "Adjoints"): the model's VJP, the taped run, its backward. */
  _ot_model_set_vjp(handle: number, vjp: number): number;
  /** ∂/∂time of the model's derived outputs (op_tree.h `derived_dt`). */
  _ot_model_set_derived_dt(handle: number, derivedDt: number): number;
  /** A model's events (src-c/events_host.c); `fnsPtr`: a function per `EVENT_SLOTS`. */
  _mxw_model_set_events(
    handle: number,
    nEvents: number,
    flagsPtr: number,
    nRoots: number,
    rootEventPtr: number,
    rootFlagsPtr: number,
    assignStartPtr: number,
    targetPtr: number,
    readsStartPtr: number,
    readsPtr: number,
    fnsPtr: number,
  ): number;
  _ot_run_tree_taped(
    nHandles: number,
    handlesPtr: number,
    nNodes: number,
    parentPtr: number,
    nodeModelPtr: number,
    flagsPtr: number,
    opStartPtr: number,
    opCountPtr: number,
    nOps: number,
    opCodePtr: number,
    opFlagsPtr: number,
    opTauPtr: number,
    opIargPtr: number,
    opDargPtr: number,
    nIargs: number,
    iargsPtr: number,
    nDargs: number,
    dargsPtr: number,
    rootXPtr: number,
    rootPPtr: number,
    rootPPtrSens: number,
    rootOffsetPtr: number,
    solverId: number,
    rtol: number,
    atol: number,
    nmax: number,
    nWrt: number,
    maxTapeBytes: number,
    outTapePtr: number,
  ): number;
  _ot_backward_flat(
    tape: number,
    rowCotPtr: number,
    gradPtr: number,
    rootLamPtr: number,
  ): number;
  _ot_tape_failed_node_flat(tape: number): number;
  _ot_tape_bytes_flat(tape: number): number;
  _ot_tape_cot_len_flat(tape: number): number;
  _ot_tape_free_flat(tape: number): void;
  HEAP32: Int32Array;
}

/** static/wasm/cvode.{js,wasm}: a superset of radau5.wasm with SUNDIALS'
 * CVODES linked in (cvodes_wrapper.c), loaded only when a `cvode_*` method
 * runs. The op tree, its fits and adjoints run CVODE solver ids (4, 5) here. */
export interface CvodeModule extends EmscriptenModule {
  /** Same contract as `_run_lsoda`; `adams` = 1 for Adams-Moulton, 0 for BDF. */
  _run_cvode(
    n: number,
    tStart: number,
    tEnd: number,
    yPtr: number,
    rparPtr: number,
    rtol: number,
    atol: number,
    hInit: number,
    nmax: number,
    adams: number,
  ): number;
}

/** The Emscripten runtimes under static/wasm/, by file name and the factory
 * name their glue defines (EXPORT_NAME in scripts/build-wasm.sh). */
export const RUNTIMES = {
  radau5: "RadauModule",
  cvode: "CvodeModule",
} as const;
export type Runtime = keyof typeof RUNTIMES;

async function loadRuntime<T>(base: string, runtime: Runtime): Promise<T> {
  const glueUrl = `${base}/wasm/${runtime}.js`;
  const response = await fetch(glueUrl);
  if (!response.ok) {
    throw new Error(`Failed to load ${runtime} WASM glue from ${glueUrl}`);
  }
  const js = await response.text();
  // Emscripten MODULARIZE=1 output: eval returns a factory function
  const factory = new Function(`${js}\nreturn ${RUNTIMES[runtime]};`)();
  return factory({ locateFile: (f: string) => `${base}/wasm/${f}` });
}

export function loadRadau(base: string): Promise<EmscriptenModule> {
  return loadRuntime(base, "radau5");
}

/** Fetches cvode.wasm (~150 kB gzip) on first use only, so sites that never pick
 * a CVODE method never download it. */
export function loadCvode(base: string): Promise<CvodeModule> {
  return loadRuntime(base, "cvode");
}

/** Whether `e` is a WebAssembly trap (unreachable, out-of-bounds access, ...,
 * and Emscripten's `abort()`, which throws the same type). */
export function isWasmTrap(e: unknown): e is WebAssembly.RuntimeError {
  return e instanceof WebAssembly.RuntimeError;
}

/**
 * A lazily instantiated runtime that is rebuilt after a trap. A trap aborts the
 * C code mid-call, so its globals (fit sessions, static buffers, the output
 * slot) may be half updated: the instance is dropped and the next call
 * instantiates a fresh one (MxlPy's rule for its wasm solver, since #278).
 * Pointers, table indices and sessions of the old instance are gone with it.
 * A failed load isn't kept either: the next call loads again.
 */
export class RuntimeSlot<T> {
  private promise: Promise<T> | null = null;

  constructor(private readonly load: () => Promise<T>) {}

  /** The current instance, instantiating one on first use or after `drop`. */
  get(): Promise<T> {
    if (this.promise) return this.promise;
    const promise = this.load();
    this.promise = promise;
    promise.catch(() => {
      if (this.promise === promise) this.promise = null;
    });
    return promise;
  }

  /** Forget the instance (or a failed load): the next `get` loads a new one. */
  drop(): void {
    this.promise = null;
  }

  /** Runs `fn` on the instance; a trap drops it, then is rethrown. */
  async run<R>(fn: (mod: T) => R | Promise<R>): Promise<R> {
    const promise = this.get();
    const mod = await promise;
    try {
      return await fn(mod);
    } catch (e) {
      // Only drop the instance that trapped, not one a later call already rebuilt
      if (isWasmTrap(e) && this.promise === promise) this.promise = null;
      throw e;
    }
  }
}

/**
 * A worker's two runtimes, each a {@link RuntimeSlot} loaded on first use.
 * Requests pick theirs by method or solver id (`runtimeFor`,
 * `runtimeForSolver`), never by what is already loaded, so a result doesn't
 * depend on the worker's history; once loaded, both stay resident. A trap
 * drops only the runtime that ran the request.
 */
export class RuntimeSlots<R> {
  readonly radau5: RuntimeSlot<R>;
  readonly cvode: RuntimeSlot<R>;

  constructor(load: { radau5: () => Promise<R>; cvode: () => Promise<R> }) {
    this.radau5 = new RuntimeSlot(load.radau5);
    this.cvode = new RuntimeSlot(load.cvode);
  }

  slot(runtime: Runtime): RuntimeSlot<R> {
    return runtime === "cvode" ? this.cvode : this.radau5;
  }
}

// ------------------------------------------------------------
// WAT text → WASM binary, via the vendored `wat-compiler` CJS bundle
// (static/wasm/wat-compiler.js).
//
// wat-compiler ships a class method literally named `import(...)`, which
// Vite's dev-server import scanner (es-module-lexer) can't distinguish from
// a dynamic `import()` call — it rewrites the method into invalid JS
// (`import(__vite__injectQuery(...), ...)`) the moment the module is served,
// throwing "Unexpected token '('"/"missing ) after formal parameters" on
// every simulation. Loading it via fetch + Function, like `loadRadau` above
// does for the Emscripten glue, sidesteps Vite's transform pipeline entirely.
// ------------------------------------------------------------
let watCompilerPromise: Promise<(code: string) => Uint8Array> | null = null;

async function loadWatCompiler(
  base: string,
): Promise<(code: string) => Uint8Array> {
  const url = `${base}/wasm/wat-compiler.js`;
  const response = await fetch(url);
  if (!response.ok) {
    throw new Error(`Failed to load wat-compiler from ${url}`);
  }
  const js = await response.text();
  const factory = new Function("module", "exports", js);
  const mod: { exports: { default?: (code: string) => Uint8Array } } = {
    exports: {},
  };
  factory(mod, mod.exports);
  const wat2wasm = mod.exports.default;
  if (!wat2wasm) {
    throw new Error("wat-compiler bundle did not export a default function");
  }
  return wat2wasm;
}

async function watToWasm(wat: string, basePath: string): Promise<Uint8Array> {
  // Loads lazily — only fetched when the first simulation/fit runs.
  watCompilerPromise ??= loadWatCompiler(basePath);
  const wat2wasm = await watCompilerPromise;
  return wat2wasm(wat);
}

// Cache compiled model modules keyed by a hash of the WAT — module-scoped per
// Worker realm (see file docstring).
const modelCache = new Map<string, WebAssembly.Module>();

/**
 * Two independent 32-bit hashes (polynomial, FNV-1a) and the length: a
 * collision would run another model's module, so one 32-bit hash isn't
 * enough. Not the WAT itself, which the cache would keep alive.
 */
function hashStr(s: string): string {
  let h = 0;
  let f = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    h = (Math.imul(31, h) + c) | 0;
    f = Math.imul(f ^ c, 0x01000193);
  }
  return `${(h >>> 0).toString(36)}.${(f >>> 0).toString(36)}.${s.length.toString(36)}`;
}

/** Compile + instantiate a WAT-generated model module, sharing the
 * Emscripten module's linear memory (see buildModelWat / buildDerivedWat). */
export async function compileModel(
  wat: string,
  emMod: SimulationModule,
  basePath: string,
): Promise<WebAssembly.Instance> {
  return compileModelWith(wat, emMod, (code) => watToWasm(code, basePath));
}

/** {@link compileModel} with the WAT compiler passed in, for callers that can't
 * fetch it (see nodeLoader.ts). */
export async function compileModelWith(
  wat: string,
  emMod: SimulationModule,
  toWasm: (wat: string) => Uint8Array | Promise<Uint8Array>,
): Promise<WebAssembly.Instance> {
  const key = hashStr(wat);
  let compiled = modelCache.get(key);
  if (!compiled) {
    const bytes = await toWasm(wat);
    compiled = await WebAssembly.compile(bytes.buffer as ArrayBuffer);
    modelCache.set(key, compiled);
  }
  const instance = await WebAssembly.instantiate(compiled, {
    env: { memory: emMod.wasmMemory },
    math: mathImports() as WebAssembly.ModuleImports,
  });
  placeArrays(instance, emMod, key);
  return instance;
}

// Array regions (mxl-schemas ADR 0015), one per module and runtime: every
// instance of a module shares it, since calls into a worker never interleave.
const arrayRegions = new WeakMap<SimulationModule, Map<string, number>>();

/**
 * A model with array-valued intermediates exports `arrays_bytes()` and
 * `init(base)` (see `watBody` in wat-codegen.ts): allocate its region in the
 * Emscripten heap once, then let `init` write the data there.
 */
function placeArrays(
  instance: WebAssembly.Instance,
  emMod: SimulationModule,
  key: string,
): void {
  const { init, arrays_bytes } = instance.exports as {
    init?: (base: number) => void;
    arrays_bytes?: () => number;
  };
  if (init === undefined || arrays_bytes === undefined) return;
  let regions = arrayRegions.get(emMod);
  if (regions === undefined) {
    regions = new Map();
    arrayRegions.set(emMod, regions);
  }
  let base = regions.get(key);
  if (base === undefined) {
    base = emMod._malloc(Math.max(arrays_bytes(), 8));
    regions.set(key, base);
  }
  init(base);
}
