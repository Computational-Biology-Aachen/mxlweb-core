import type { EventsWire } from "../events.js";
import type { ModelBuilderBase } from "../modelBuilderBase.js";
import type { WorkerPool } from "./workerPool.js";

export type BuildOpts = {
  userParameters?: string[];
  derivedSelection?: string[];
};

export type BackendRequest = {
  rhsWat: string;
  /** `model.buildWatEvents()`; required, so no backend forgets a model's events. */
  events: EventsWire | undefined;
  allDerivedFn: string;
  selectDerivedFn: string;
  pars: number[];
  parNames?: string[];
  method: string;
};

/** One compute backend: a pool of WASM workers plus how to build its
 * requests (one per solver method), defined per site. */
export interface SimulationBackend {
  id: string;
  label: string;
  method: string;
  getPool(): WorkerPool;
  buildRequest(model: ModelBuilderBase, opts: BuildOpts): BackendRequest;
}
