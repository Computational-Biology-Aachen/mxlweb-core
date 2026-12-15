/**
 * An analysis run's `runTree` (the C op-tree executor, wasmExecutor.ts) and
 * taped adjoints (`runAdjoint`, pullback.ts) on a pool of WASM workers
 * (backends/wasm/wasmWorker.ts). Cancelling terminates the workers, which is
 * the only way to stop a solve (as `FitSession`): no SharedArrayBuffer, no
 * polling.
 */
import type { TreeRequest, TreeResult } from "../backends/wasm/opTree.js";
import { WorkerPool } from "../workers/workerPool.js";
import type {
  AdjointRunMessage,
  AdjointRunReply,
  RunAdjoint,
} from "./pullback.js";
import type { RunTree } from "./wasmExecutor.js";

export interface AnalysisPool {
  runTree: RunTree;
  /**
   * A taped run, its rows' cotangents and the backward in a worker (the
   * tape stays there); rejects with the worker's error, its `name` kept.
   * Pull the gradient back onto names with `adjointGradient`.
   */
  runAdjoint: RunAdjoint;
  /** The pool's size: pass it as `RunOptions.concurrency`. */
  concurrency: number;
  terminate(): void;
}

/** Wraps a pool of wasmWorker.ts workers; owns it (terminate ends both). */
export function createAnalysisPool(pool: WorkerPool): AnalysisPool {
  const pending = new Map<
    string,
    { resolve(r: unknown): void; reject(e: Error): void }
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
        resolve: resolve as (r: unknown) => void,
        reject,
      });
      pool.postMessage(message as Parameters<WorkerPool["postMessage"]>[0]);
    });

  return {
    concurrency: Math.max(1, pool.poolSize),
    runTree: (req: TreeRequest) =>
      post<TreeResult>({ ...req, requestId: WorkerPool.generateRequestId() }),
    async runAdjoint(req, cot) {
      const message: AdjointRunMessage = {
        type: "runAdjoint",
        requestId: WorkerPool.generateRequestId(),
        req,
        observables: cot.observables,
        scenarioOf: cot.scenarioOf,
        cotangents: cot.cotangents,
      };
      const reply = await post<AdjointRunReply>(message);
      if (reply.err) {
        const e = new Error(reply.err.message);
        e.name = reply.err.name;
        throw e;
      }
      return { result: reply.result, gradient: reply.gradient };
    },
    terminate() {
      terminated = true;
      pool.terminate();
      rejectAll("Cancelled");
    },
  };
}
