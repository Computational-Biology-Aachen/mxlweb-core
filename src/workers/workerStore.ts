import type { SimulationRequest, SimulationResult } from "../index.js";
import type { TreeRequest } from "../backends/wasm/opTree.js";
import { getWorkerBasePath, isBrowser } from "./env.js";

export type {
  SimulationError,
  SimulationRequest,
  SimulationResult,
} from "../index.js";

export type MessageHandler = (data: SimulationResult) => void;
export type ErrorHandler = (error: ErrorEvent) => void;

export class WorkerManager {
  private worker: Worker | null = null;
  private messageHandlers = new Set<MessageHandler>();
  private errorHandlers = new Set<ErrorHandler>();
  private initialized = false;

  constructor(private workerUrl: URL) {
    if (isBrowser) {
      this.initialize();
    }
  }

  private initialize() {
    if (this.initialized) return;

    this.worker = new Worker(this.workerUrl, {
      type: "module",
    });
    // Send initialization message with base path (the worker appends "/wasm/..." itself)
    this.worker.postMessage({
      type: "__INIT__",
      basePath: getWorkerBasePath(),
    });

    this.worker.onmessage = (e: MessageEvent) => {
      this.messageHandlers.forEach((handler) => handler(e.data));
    };

    this.worker.onerror = (e: ErrorEvent) => {
      console.error(`Worker error:`, e);
      this.errorHandlers.forEach((handler) => handler(e));
    };

    this.initialized = true;
  }

  onMessage(handler: MessageHandler) {
    this.messageHandlers.add(handler);
    return () => {
      this.messageHandlers.delete(handler);
    };
  }

  onError(handler: ErrorHandler) {
    this.errorHandlers.add(handler);
    return () => {
      this.errorHandlers.delete(handler);
    };
  }

  postMessage(data: SimulationRequest | TreeRequest) {
    if (!this.worker) {
      console.error("Worker not initialized");
      return;
    }
    this.worker.postMessage(data);
  }

  static generateRequestId(): string {
    return `${Date.now()}-${Math.random().toString(36).substr(2, 9)}`;
  }

  terminate() {
    if (this.worker) {
      this.worker.terminate();
      this.worker = null;
      this.initialized = false;
      this.messageHandlers.clear();
      this.errorHandlers.clear();
    }
  }

  get isReady() {
    return this.initialized && this.worker !== null;
  }
}
