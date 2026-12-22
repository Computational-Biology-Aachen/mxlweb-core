# ADR 0011: Events

**Status:** Accepted
**Scope:** `src/events.ts`, `src-c/events_host.c`, `ModelBuilderBase.addEvent`, `SimulationRequest.events`

## Context

Models with discontinuities (doses, resets, switches) could not be built, and SBML files with events were refused. The C code both wasm modules already contain (mxl-solvers `events.c`) handles events, and MxlPy uses it through its Native integrator.

## Decision

- **The rules stay in C** (`src-c/events.h`): root location, trigger state, delays, priorities, cancellation, derivatives. TypeScript compiles the expressions and passes tables (`EventsWire`), through `events_host.c`, mxlweb-core's own file.
- **The API is MxlPy's `Event`** (same fields and defaults), so a model has the same time course on both sides. A later assignment of an event reads an earlier one's new value.
- **One row per time:** the state after the event. MxlPy also returns the row before it.
- **A run with events is an op tree**, also in `simulate`; a run without them takes the path it always did. Its clock starts at 0, so `tStart` other than 0 throws.
- **`BackendRequest.events` is required** (`EventsWire | undefined`): a site that builds requests itself fails its type check rather than simulating without the events.
- **Nothing drops events silently.** An export or fit path that can't have them throws and names them: `.mxl.json` and MxlPy code of ODE models, SBML for `once` or `direction: "both"`, the flat fit (use the op-tree fit). `buildPython` returns only the right-hand side and names the omitted events in a comment.

## Consequences

- Every parameter an event assigns needs a sensitivity direction, also when it isn't differentiated by.
- Not differentiable, refused by name: a trigger that jumps at a time depending on the state or a parameter, and the adjoint of a steady state an event fired on the way to.
- A delayed event can't run on the way to a steady state.
- SBML assigns simultaneously: the importer puts readers first and refuses events that swap values.
