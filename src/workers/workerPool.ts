import { isBrowser } from "./env.js";
import type { TreeRequest } from "../backends/wasm/opTree.js";
import type {
  ErrorHandler,
  MessageHandler,
  SimulationRequest,
  SimulationResult,
} from "./workerStore.js";
import { WorkerManager } from "./workerStore.js";

export class WorkerPool {
  private workers: WorkerManager[] = [];
  private idleWorkers: WorkerManager[] = [];
  private jobQueue: Array<SimulationRequest | TreeRequest> = [];
  private messageHandlers = new Set<MessageHandler>();
  private errorHandlers = new Set<ErrorHandler>();

  constructor(workerUrl: URL, size?: number) {
    if (isBrowser) {
      const poolSize = size ?? Math.min(navigator.hardwareConcurrency ?? 2, 4);
      for (let i = 0; i < poolSize; i++) {
        const worker = new WorkerManager(workerUrl);
        this.workers.push(worker);
        this.idleWorkers.push(worker);
        worker.onMessage((data) => this.handleSimulationResult(worker, data));
        worker.onError((e) => this.errorHandlers.forEach((h) => h(e)));
      }
    }
  }

  private handleSimulationResult(
    worker: WorkerManager,
    data: SimulationResult,
  ) {
    this.messageHandlers.forEach((h) => h(data));
    this.idleWorkers.push(worker);
    this.dispatchNext();
  }

  private dispatchNext() {
    if (this.jobQueue.length === 0 || this.idleWorkers.length === 0) return;
    const worker = this.idleWorkers.shift()!;
    const job = this.jobQueue.shift()!;
    worker.postMessage(job);
  }

  postMessage(data: SimulationRequest | TreeRequest) {
    if (this.idleWorkers.length > 0) {
      const worker = this.idleWorkers.shift()!;
      worker.postMessage(data);
    } else {
      this.jobQueue.push(data);
    }
  }

  onMessage(handler: MessageHandler): () => void {
    this.messageHandlers.add(handler);
    return () => {
      this.messageHandlers.delete(handler);
    };
  }

  onError(handler: ErrorHandler): () => void {
    this.errorHandlers.add(handler);
    return () => {
      this.errorHandlers.delete(handler);
    };
  }

  get poolSize(): number {
    return this.workers.length;
  }

  get queueLength(): number {
    return this.jobQueue.length;
  }

  get isReady(): boolean {
    return this.workers.some((w) => w.isReady);
  }

  terminate() {
    this.workers.forEach((w) => w.terminate());
    this.workers = [];
    this.idleWorkers = [];
    this.jobQueue = [];
    this.messageHandlers.clear();
    this.errorHandlers.clear();
  }

  static generateRequestId(): string {
    return WorkerManager.generateRequestId();
  }
}
