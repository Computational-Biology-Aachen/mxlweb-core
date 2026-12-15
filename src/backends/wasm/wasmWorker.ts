/**
 * wasmWorker.ts — native WASM backend (radau5 / dop853 / dopri5 / lsoda /
 * cvode_bdf / cvode_adams)
 *
 * Architecture:
 *   1. On __INIT__: load Emscripten module from static/wasm/radau5.js
 *      (contains RADAU5, DOP853, DOPRI5 — compiled from Fortran via f2c — and
 *      SciPy's C LSODA, all vendored from mxl-solvers). SUNDIALS' CVODE lives
 *      in its own static/wasm/cvode.js, fetched only by the first cvode_*
 *      request, so sites that never pick CVODE never download it.
 *   2. Per request:
 *      a. JIT-compile WAT string → model WASM (shares that runtime's memory)
 *      b. Register model function in function table
 *      c. Call run_<solver>() — dispatched by SimulationRequest.method
 *      d. Read time-series from output buffer
 *      e. Evaluate derived variables in JS
 *      f. Protocol: repeat per segment with updated pars
 *   3. Post SimulationResult
 *
 * A `{type: "opTree"}` message (opTree.ts `TreeRequest`) runs one call of the
 * op-tree executor instead and posts a `TreeResult`: on cvode.wasm (a superset
 * of radau5.wasm) for a CVODE solver id, else on radau5.wasm
 * (`runtimeForSolver`).
 *
 * A `{type: "runAdjoint"}` message (analysis/pullback.ts `AdjointRunMessage`)
 * runs a taped op tree, its rows' cotangents and the backward, and frees the
 * tape, all here: the tape never crosses threads. It posts an
 * `AdjointRunReply` (the rows and the wire's gradient, or the error).
 */

import type {
  SimulationError,
  SimulationRequest,
  SimulationResult,
} from "../../index.js";
import {
  compileModel,
  loadCvode,
  loadRadau,
  RuntimeSlots,
  type EmscriptenModule,
} from "./wasmLoader.js";
import {
  runTree,
  runtimeForSolver,
  type TreeRequest,
  type TreeResult,
} from "./opTree.js";
import { runtimeFor, simulate } from "./simulate.js";
import {
  runAdjoint,
  type AdjointRunMessage,
  type AdjointRunReply,
} from "../../analysis/pullback.js";
export {}; // make it a module

let basePath = "";
// Each rebuilt after a trap (RuntimeSlot), so a trapped solve can't poison the next
const slots = new RuntimeSlots<EmscriptenModule>({
  radau5: () => loadRadau(basePath),
  cvode: () => loadCvode(basePath),
});

function postError(requestId: string, err: SimulationError) {
  postMessage({ time: [], values: [], requestId, err } as SimulationResult);
}

onmessage = async function (event: MessageEvent) {
  if (event.data.type === "__INIT__") {
    basePath = event.data.basePath || "";
    slots.radau5.drop();
    slots.cvode.drop();
    void slots.radau5.get().catch(() => {}); // reported by the first request
    return;
  }

  if (event.data.type === "opTree") {
    const req = event.data as TreeRequest;
    try {
      const slot = slots.slot(runtimeForSolver(req.solverId));
      const result = await slot.run((m) =>
        runTree(m, req, (wat) => compileModel(wat, m, basePath)),
      );
      postMessage({ ...result, requestId: req.requestId } as TreeResult);
    } catch (e) {
      postMessage({
        requestId: req.requestId,
        err: { message: e instanceof Error ? e.message : String(e) },
      });
    }
    return;
  }

  if (event.data.type === "runAdjoint") {
    const msg = event.data as AdjointRunMessage;
    const { requestId, req, ...cot } = msg;
    let reply: AdjointRunReply;
    try {
      const slot = slots.slot(runtimeForSolver(req.solverId));
      const run = await slot.run((m) =>
        runAdjoint(m, req, cot, (wat) => compileModel(wat, m, basePath)),
      );
      reply = { requestId, ...run };
    } catch (e) {
      reply = {
        requestId,
        err:
          e instanceof Error
            ? { message: e.message, name: e.name }
            : { message: String(e), name: "Error" },
      };
    }
    postMessage(reply);
    return;
  }

  const req = event.data as SimulationRequest;
  const { requestId } = req;
  const runtime = runtimeFor(req.method);
  const slot = slots.slot(runtime);

  let mod: EmscriptenModule | null;
  try {
    mod = await slot.get();
  } catch (e) {
    console.error(e);
    mod = null;
  }
  if (!mod) {
    postError(requestId, {
      message: `${runtime} WASM module not loaded`,
      hints: [
        `static/wasm/${runtime}.js and ${runtime}.wasm must be present (run npm run build:wasm)`,
        "Check the browser console for fetch errors",
      ],
    });
    return;
  }

  try {
    const result = await slot.run((m) =>
      simulate(m, req, (wat) => compileModel(wat, m, basePath)),
    );
    const message: SimulationResult = { ...result, requestId };
    postMessage(message);
  } catch (e) {
    postError(requestId, {
      message: e instanceof Error ? e.message : String(e),
      hints: ["Check the browser console for details"],
    });
  }
};
