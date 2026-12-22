# @computational-biology-aachen/mxlweb-core

[![mxl-e2e](https://img.shields.io/github/actions/workflow/status/Computational-Biology-Aachen/mxlweb-core/e2e.yml?branch=main&label=mxl-e2e&style=flat-square)](https://github.com/Computational-Biology-Aachen/mxlweb-core/actions/workflows/e2e.yml)

Shared core for the MxlWeb browser-side ODE/kinetic model toolkit. Holds the model builders, the intermediate representation, the MathML → WAT pipeline, and the three compute backends — so that every site that runs models client-side builds on the same engine instead of re-implementing it.

All compute is client-side: there is no server component.

## What it ships

Subpath exports (consume via `@computational-biology-aachen/mxlweb-core/...`):

| Export                        | Contents                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| ----------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `.`                           | Model builders (`KineticModelBuilder`, `OdeModelBuilder`), model IR, and the `SimulationRequest` / `SimulationResult` / `SimulationError` types                                                                                                                                                                                                                                                                                                                                                                     |
| `./mathml`                    | MathML AST → MathML rendering **and** WAT (WebAssembly Text) codegen                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `./sbml`                      | SBML import/export                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `./pam`                       | PAM fluorescence model                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `./backends/wasm`             | Custom WASM backend built from C via Emscripten (RADAU5, DOP853, DOPRI5, LSODA; CVODES BDF/Adams in cvode.wasm), the only simulation backend + WAT codegen/context                                                                                                                                                                                                                                                                                                                                                  |
| `./backends/wasm/wasmWorker`  | WASM compute web worker                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `./backends/wasm/opTree`      | The C op-tree executor's request/result types and `runTree` (radau5.wasm, values only)                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `./backends/wasm/treeAdjoint` | Adjoint sensitivities of an op tree: `runTreeAdjoint` (taped forward, then `backward(rowCotangents)` → dθ and root λ; radau5.wasm, RADAU5 / LSODA)                                                                                                                                                                                                                                                                                                                                                                  |
| `./analysis`                  | Analyses (mxl-schemas ADR 0012) with `from` continuations (ADR 0016): `runValidation` (`runCache`: calls sharing compiled structures, e.g. a scan's batches), ops, comparisons, op-tree lowering, and the C op-tree executor `wasmExecutor`, run on WASM workers by `createAnalysisPool`; adjoint gradients over scenarios (`adjointTree` over every parameter or its `wrt`, `rowCotangents`, `AnalysisPool.runAdjoint` in a worker, `adjointGradient`); CVODE methods are not yet available on op trees (ADR 0010) |

## Used by

These sites in the [web-meta](https://github.com/Computational-Biology-Aachen) repo depend on `mxlweb-core` (each pulls it in via `github:Computational-Biology-Aachen/mxlweb-core`):

- [MxlWeb](https://github.com/Computational-Biology-Aachen/mxl-web) — browser-side ODE model explorer (`pages/mxlweb`)
- [ComPhot](https://github.com/Computational-Biology-Aachen/comphot) — educational photosynthesis site (`pages/comphot`)
- [GreenSloth](https://github.com/Computational-Biology-Aachen/green-sloth) — interactive simulation site (`pages/greensloth`)

## Tool family 🏠

`mxlweb-core` is part of a larger ecosystem:

- [MxlPy](https://github.com/Computational-Biology-Aachen/MxlPy) — Python package for mechanistic learning
- [MxlBricks](https://github.com/Computational-Biology-Aachen/mxl-bricks) — pre-defined reaction bricks on top of MxlPy
- [MxlModels](https://github.com/Computational-Biology-Aachen/mxl-models) — flat single-file model versions for easy inspection
- [pysbml](https://github.com/Computational-Biology-Aachen/pysbml) — SBML import/export for MxlPy
- [Parameteriser](https://gitlab.com/marvin.vanaalst/parameteriser) — kinetic parameter lookup from BRENDA and other databases

## Dev

```bash
npm install
npm run dev          # tsx watch on src/index.ts
npm run build        # tsc → dist/
npm run typecheck    # tsc --noEmit
npm run test         # vitest
npm run build:wasm   # emcc → static/wasm/{radau5,cvode}.{js,wasm} (requires Emscripten)
```

## WASM solvers

The WASM backend fetches its Emscripten runtimes from `<base>/wasm/` at runtime, so sites copy `static/wasm/` as is and bundlers never see (or tree-shake) them:

| File               | Solvers                                                                                                         | Loaded                                 |
| ------------------ | --------------------------------------------------------------------------------------------------------------- | -------------------------------------- |
| `radau5.{js,wasm}` | RADAU5, DOP853, DOPRI5 (Hairer & Wanner), LSODA (SciPy), plus the fit drivers and the op-tree executor          | when the worker starts                 |
| `cvode.{js,wasm}`  | CVODES BDF and Adams ([SUNDIALS](https://github.com/LLNL/sundials) v7.9.0), methods `cvode_bdf` / `cvode_adams` | only on the first `cvode_*` simulation |

The solvers are vendored from [mxl-solvers](https://github.com/Computational-Biology-Aachen/mxl-solvers) into `src-c/` (see `src-c/VENDORED`); its README lists the papers to cite for SUNDIALS. `static/wasm/THIRD-PARTY-LICENCES.txt` carries their licences next to the binaries. CVODE is simulation only: fits and op trees run in `radau5.wasm`, which links `src-c/no_cvodes.c` (the only local file there) instead of SUNDIALS, so they never use a CVODE solver id. `build:wasm` fails if `cvode.wasm` grows by more than 50% over the committed one.

Consumers import the `svelte` export condition (`src/`) at build time but resolve to `dist/` at runtime, so **run `npm run build` after editing `src/`** — `vitest` and dependent sites pick up `dist/`, not `src/`.

Requires Node `>=20`.
