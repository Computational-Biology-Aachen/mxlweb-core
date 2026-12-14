# ADR 0010: C Solvers Only — No JS or Pyodide Simulation Backends

**Status:** Implemented
**Scope:** `src/backends/wasm/`, `src/analysis/` (`Executor`, `wasmExecutor`,
`createAnalysisPool`); removes `src/backends/js/`, `src/backends/py/` and the per-op
analysis executor. Supersedes [ADR 0004](0004-three-backends-evolution.md).

---

## 1. Context

[ADR 0004](0004-three-backends-evolution.md) kept three compute backends: pure-JS
integrators, the WASM build of the C solvers, and a Pyodide worker running SciPy. The
analysis layer (`./analysis`) added a second split on top: the C op-tree executor
(`wasmExecutor`, one `ot_run_tree` call in radau5.wasm per segment) and a per-op
executor (`simulateExecutor`) that re-implemented every op in TS over any `simulate`
backend.

## 2. Decision

mxlweb-core simulates only with the C solvers of mxl-solvers, compiled to wasm
(RADAU5, DOP853, DOPRI5, LSODA in radau5.wasm; CVODES BDF/Adams in cvode.wasm), and
runs analyses only with the C op-tree executor. The JS integrators, the Pyodide worker
and the per-op executor are removed, with their package exports.

Codegen stays: `buildJs`, `buildJsDerived` and `buildPython` still produce derived
values, evaluators, code export and green-sloth's codegen, and `pyodide` stays a
devDependency for the tests that run `buildPython` output.

## 3. Rationale

- **Capabilities.** Sensitivities, adjoints and fits exist only in the C solvers; the
  JS and Pyodide backends could only produce values.
- **Matching MxlPy.** Pyodide's SciPy integrators did not reproduce MxlPy's numbers,
  while MxlPy's native integrator (mxlpy-native) builds the same C solvers as
  radau5.wasm. One solver code base gives the same results in Python and the browser.
- **One implementation per op.** The per-op executor meant every op tree semantics was
  written twice (C and TS) and drifted; the C executor alone runs mxl-solvers'
  conformance vectors.

## 4. Consequences

- `Executor` stays as an interface with `wasmExecutor` as its only implementation, so
  the host (`host.ts`) can change without touching callers.
- **CVODE op-tree gap.** The op-tree executor is linked only into radau5.wasm, which
  stubs CVODES (`no_cvodes.c`). `wasmExecutor` therefore can't run op trees with the
  CVODE methods; `tests/analysis/conformance.test.ts` pins the exact list of skipped
  CVODE vectors (the C and MxlPy runners still cover them). Plain `simulate` requests
  run CVODE through cvode.wasm. Closing the gap means linking the op-tree executor into
  cvode.wasm and routing by method.
- Sites pick among the wasm methods only; a dashboard that moves to op trees has to
  hide the CVODE methods until the gap is closed.
