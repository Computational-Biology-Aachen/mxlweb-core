import type {
  FitChunkRequest,
  FitFreeRequest,
  FitInitRequest,
  FitInitResult,
  FitProgress,
} from "../index.js";
import { getWorkerBasePath, isBrowser } from "./env.js";
// A bare package self-reference rather than a relative path: Vite resolves
// it to this same file, and tsc matches it against the `*?worker&url`
// ambient declaration in vite-env.d.ts (relative paths never match one).
import fitWorkerUrlString from "@computational-biology-aachen/mxlweb-core/backends/wasm/fitWorker.ts?worker&url";

const fitWorkerUrl = isBrowser
  ? new URL(fitWorkerUrlString, import.meta.url)
  : new URL("http://localhost");

let nextRequestId = 0;
function generateRequestId(): string {
  nextRequestId += 1;
  return `fit-${nextRequestId}`;
}

/** Time the worker gets to answer FIT_FREE after `cancel()` before it is terminated. */
const FREE_GRACE_MS = 1000;

/**
 * One dedicated fitWorker.ts instance for a single fit session (ADR 0004,
 * mxlweb-core). Unlike WorkerPool (used for plain simulations), a fit's WASM
 * session lives inside one specific worker across every chunk — it can't be
 * load-balanced across a pool. Starting another fit creates a fresh one.
 *
 * Chunks with a `budgetMs` (on a {@link FitInitResult.cancellable} session)
 * stop themselves once it is spent; one overrunning it by 2× + 1 s (a stuck
 * solve: the budget is polled between evaluations) terminates the worker
 * and reports an error with `budgetSpent`; `init()` then starts a new worker.
 * `cancel()` sends no more chunks: between chunks or
 * during a budgeted one it frees the session (FIT_FREE) and then ends the
 * worker, otherwise (an init or an unbudgeted chunk running) it terminates
 * the worker outright.
 */
export class FitSession {
  private worker: Worker | null = null;
  private requestId = generateRequestId();
  private cancellable = false;
  /** What the worker is running: nothing, a budgeted chunk, or anything unbounded. */
  private running: "idle" | "budgeted" | "unbounded" = "idle";
  private closing = false;
  private watchdog: ReturnType<typeof setTimeout> | null = null;

  private progressHandlers = new Set<(p: FitProgress) => void>();
  private initHandlers = new Set<(r: FitInitResult) => void>();

  constructor() {
    this.spawn();
  }

  private spawn() {
    if (!isBrowser) return;
    this.worker = new Worker(fitWorkerUrl, { type: "module" });
    // the worker appends "/wasm/..." itself, so hand it the base path without the trailing slash
    this.worker.postMessage({
      type: "__INIT__",
      basePath: getWorkerBasePath(),
    });
    this.worker.onmessage = (e: MessageEvent) => {
      const data = e.data as (FitInitResult | FitProgress) & { type: string };
      switch (data.type) {
        case "FIT_INIT_RESULT": {
          const result = data as FitInitResult;
          this.running = "idle";
          this.cancellable = result.ok && result.cancellable === true;
          if (!this.closing) this.initHandlers.forEach((h) => h(result));
          break;
        }
        case "FIT_PROGRESS": {
          const progress = data as FitProgress;
          if (!progress.intermediate) {
            this.running = "idle";
            this.disarm();
            if (this.closing) this.arm(FREE_GRACE_MS, () => this.terminate());
          }
          if (!this.closing) this.progressHandlers.forEach((h) => h(progress));
          break;
        }
        case "FIT_FREE_RESULT":
          if (this.closing) this.terminate();
          break;
        default:
          break;
      }
    };
  }

  private arm(ms: number, fire: () => void) {
    this.disarm();
    this.watchdog = setTimeout(fire, ms);
  }

  private disarm() {
    if (this.watchdog !== null) clearTimeout(this.watchdog);
    this.watchdog = null;
  }

  private terminate() {
    this.disarm();
    this.worker?.terminate();
    this.worker = null;
    this.running = "idle";
  }

  onInitResult(handler: (r: FitInitResult) => void): () => void {
    this.initHandlers.add(handler);
    return () => this.initHandlers.delete(handler);
  }

  onProgress(handler: (p: FitProgress) => void): () => void {
    this.progressHandlers.add(handler);
    return () => this.progressHandlers.delete(handler);
  }

  /** Either layout (`layout: "tree"`: `analysis`'s `buildTreeFit`). */
  init(
    req: FitInitRequest extends infer R
      ? R extends FitInitRequest
        ? Omit<R, "requestId">
        : never
      : never,
  ) {
    if (this.closing) return;
    if (!this.worker) this.spawn(); // an overrun ended the last one
    if (!this.worker) return;
    this.cancellable = false;
    this.running = "unbounded";
    this.worker.postMessage({
      type: "FIT_INIT",
      requestId: this.requestId,
      ...req,
    });
  }

  /**
   * At most `maxIterations` more evaluations, and at most `budgetMs` of wall
   * clock where the session is cancellable (else the budget is ignored).
   */
  chunk(maxIterations: number, budgetMs?: number) {
    if (!this.worker || this.closing) return;
    const budget = this.cancellable ? budgetMs : undefined;
    const req: FitChunkRequest & { type: string } = {
      type: "FIT_CHUNK",
      requestId: this.requestId,
      maxIterations,
      ...(budget === undefined ? {} : { budgetMs: budget }),
    };
    this.worker.postMessage(req);
    if (budget !== undefined) {
      this.running = "budgeted";
      this.arm(2 * budget + 1000, () => this.overrun());
    } else {
      this.running = "unbounded";
    }
  }

  /** A budgeted chunk that never came back: terminate, and report it unless cancelled. */
  private overrun() {
    this.terminate();
    if (this.closing) return;
    const progress: FitProgress = {
      requestId: this.requestId,
      backend: "lm",
      nfev: 0,
      residualNorm: 0,
      params: [],
      done: true,
      reason: "error",
      budgetSpent: true,
      err: {
        message: "A fit chunk overran its time budget; the fit was stopped.",
        hints: ["A single simulation may be stuck: try a stiff solver."],
      },
    };
    this.progressHandlers.forEach((h) => h(progress));
  }

  free() {
    const req: FitFreeRequest & { type: string } = {
      type: "FIT_FREE",
      requestId: this.requestId,
    };
    this.worker?.postMessage(req);
  }

  /**
   * Stops the fit: no more chunks and no more reports. A budgeted chunk
   * finishes within its budget, then the session is freed and the worker
   * ended; an init or unbudgeted chunk in flight is terminated at once.
   */
  cancel() {
    if (!this.worker || this.closing) return;
    this.closing = true;
    if (this.running === "unbounded") {
      this.terminate();
      return;
    }
    this.free();
    // a budgeted chunk keeps its watchdog; its progress arms the grace
    if (this.running === "idle") {
      this.arm(FREE_GRACE_MS, () => this.terminate());
    }
  }
}
