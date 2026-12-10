/**
 * An analysis run's backends on a WASM worker pool (backends/wasm/wasmWorker.ts):
 * `simulate` for the per-op executor and `runTree` for the C executor, both
 * through the same workers. Cancelling terminates the workers, which is the
 * only way to stop a solve (as `FitSession`): no SharedArrayBuffer, no polling.
 */
import type { SimulationResult } from "../index.js";
import type { TreeRequest, TreeResult } from "../backends/wasm/opTree.js";
import { WorkerPool } from "../workers/workerPool.js";
import type { Simulate, SimulateResult } from "./executor.js";
import type { RunTree } from "./wasmExecutor.js";

export interface AnalysisPool {
  simulate: Simulate;
  runTree: RunTree;
  /** The pool's size: pass it as `RunOptions.concurrency`. */
  concurrency: number;
  terminate(): void;
}

/** Wraps a pool of wasmWorker.ts workers; owns it (terminate ends both). */
export function createAnalysisPool(pool: WorkerPool): AnalysisPool {
  const pending = new Map<
    string,
    { resolve(r: SimulationResult | TreeResult): void; reject(e: Error): void }
  >();
  let terminated = false;
  const rejectAll = (message: string) => {
    for (const { reject } of pending.values()) reject(new Error(message));
    pending.clear();
  };
  pool.onMessage((data) => {
    const id = (data as { requestId?: string }).requestId;
    if (id === undefined) return;
    pending.get(id)?.resolve(data);
    pending.delete(id);
  });
  pool.onError(() => rejectAll("A simulation worker crashed"));

  const post = <R>(message: { requestId: string }) =>
    new Promise<R>((resolve, reject) => {
      if (terminated) {
        reject(new Error("Cancelled"));
        return;
      }
      pending.set(message.requestId, {
        resolve: resolve as (r: SimulationResult | TreeResult) => void,
        reject,
      });
      pool.postMessage(message as Parameters<WorkerPool["postMessage"]>[0]);
    });

  return {
    concurrency: Math.max(1, pool.poolSize),
    simulate: (req) =>
      post<SimulateResult>({
        ...req,
        requestId: WorkerPool.generateRequestId(),
      }),
    runTree: (req: TreeRequest) =>
      post<TreeResult>({ ...req, requestId: WorkerPool.generateRequestId() }),
    terminate() {
      terminated = true;
      pool.terminate();
      rejectAll("Cancelled");
    },
  };
}
