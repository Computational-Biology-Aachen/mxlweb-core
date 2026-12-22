/*
 * op_tree.h — the op-tree executor shared by MxlPy (mxlpy-native) and mxlweb-core (wasm).
 *
 * C port of MxlPy's Python `analysis._ops.Executor`, op by op (MxlPy #296, ADR 0015 §4,
 * docs/design/op-tree.md). A scenario tree is lowered by the host (Python or TS) to flat
 * arrays: nodes in preorder, each with a range of ops. ot_run walks the tree depth first;
 * every node starts from its parent's final state (a `from` continuation), so a shared
 * prefix runs once. Each node carries:
 *
 *   x       the state (n_y)
 *   p       the parameter vector (n_pars)
 *   S       forward sensitivities dx/dθ (n_wrt x n_y, direction-major: S[r * n_y + i])
 *   P       parameter sensitivities dp/dθ (n_wrt x n_pars, P[r * n_pars + q])
 *   offset  the output clock's offset; clock = the run's local time (0 after RESTART)
 *   stack   (p, P) saved by PUSH
 *
 * Structures: a node starts in model[k] (a child in its parent's end model) and an
 * OT_SWITCH op moves it to another model handle (an Edit: the host compiles every structure
 * and the gather between them beforehand). The other ops never change n_y or n_pars. Times
 * are numbers (the host resolves expression times first).
 *
 * Semantics, as the Python executor:
 *   - Each INTEGRATE / STEADY is a fresh IVP from the carried state. Ops are not coalesced.
 *   - An INTEGRATE records exactly its grid (local times in [clock, t_end], ascending); a
 *     time on a step's end belongs to that step (left limit), since the host gives each op
 *     its own grid. A zero-length step (t_end == clock) records the carried state.
 *   - Rows of a run are buffered and handed on by EMIT (with output time offset + local
 *     time), dropped by DISCARD. EMIT then moves the offset by its shift (NaN: the clock).
 *   - A model with events (OtModel.events) runs its INTEGRATE / STEADY ops through the event
 *     loop of events.h. Event state lives as long as a run: from RESTART (or the node's start)
 *     to EMIT / DISCARD. Within it pending executions and `once` carry over the ops, a
 *     parameter an event assigned keeps that value until a SET assigns it, and a SET that turns
 *     a condition true fires the event at the next integration's start. After it, parameters
 *     have the values the SETs gave them again, and only the variables carry on.
 *     Forward sensitivities go through the events (events.h): an event on the way to a steady
 *     state makes OT_SS_SENS_IFT start from the S integrated up to the converged state.
 *   - A failed op fails its node; its descendants are skipped (OT_SKIPPED).
 *
 * Derivatives (Phase 1): values only (n_wrt = 0) or forward sensitivities. A SET op
 * carries S and P through compiled value functions and their gradients; an INTEGRATE
 * integrates the augmented system from the carried (x, S); a STEADY uses the implicit
 * function theorem with the conserved totals of the incoming state (or integrates the
 * augmented system to convergence, the fit_experiments.h lowering).
 *
 * Adjoints (Phase 2): ot_run_taped runs the tree values only and records a tape per op
 * (every INTEGRATE / STEADY carries OT_FLAG_TAPE); ot_backward then pulls cotangents of
 * the emitted rows back to dθ (the n_wrt directions: root P seeds and SWITCH default
 * rows) and λ at every root, op by op in reverse: an INTEGRATE through the discrete
 * adjoint of its own fresh IVP (discrete_adjoint.h), a STEADY by the transposed implicit
 * function theorem, a SET through its value functions' gradients. An INTEGRATE's tau
 * offset adds the boundary terms of moving step ends (dτ/dθ given by the host).
 */
#ifndef OP_TREE_H
#define OP_TREE_H

#include <stdint.h>

#include "fit_experiments.h"

/* ------------------------------------------------------------------ */
/* Ops                                                                 */
/* ------------------------------------------------------------------ */
enum {
  /* Set parameters, then variables. iargs:
   *   [pre_fn, post_fn,
   *    n_fp, fp_idx[n_fp],  n_fx, fx_idx[n_fx],     values of pre_fn, read before the op
   *    n_cp, cp_idx[n_cp],  n_cx, cx_idx[n_cx],     constants, dargs[0 .. n_cp + n_cx)
   *    n_qp, qp_idx[n_qp],  n_qx, qx_idx[n_qx]]     values of post_fn
   * pre_fn (-1: none) is a function of the incoming (x, p) whose outputs are the fp, then
   * the fx entries. post_fn (-1: none) is evaluated after the parameters (pre_fn's, then
   * the constants) are set: the parameters an initial assignment computes, and with an
   * `initialise` every variable's initial value. Variables (fx, cx) are set last, so a
   * SET reads everything from the state before it, like the Python `_set`. */
  OT_SET = 0,
  /* A run starts: clock = 0, the row buffer is emptied. */
  OT_RESTART = 1,
  /* Integrate to dargs[0] = t_end, recording the grid dargs[1 .. 1 + n] (iargs[0] = n). */
  OT_INTEGRATE = 2,
  /* Integrate to a steady state; the clock doesn't move. iargs: [criterion, rel_norm,
   * sens, n_rows, at_end]; dargs: [tol, t_max]. n_rows copies of the steady state are
   * recorded at the clock, or with at_end at the local time the windows ended (T*:
   * fit_experiments.h, whose adjoint integrates back from there). */
  OT_STEADY = 3,
  OT_PUSH = 4,       /* save (p, P) */
  OT_POP = 5,        /* restore the last saved (p, P) */
  OT_EMIT = 6,       /* hand on the run's rows; offset += dargs[0] (NaN: the clock) */
  OT_EMIT_STATE = 7, /* one row of the current state at the output time offset */
  OT_DISCARD = 8,    /* drop the run's rows */
  /* Switch to another model structure (an Edit), by a gather. iargs:
   *   [target, src_x[n_y'], src_p[n_pars']]   (n_y', n_pars': the target model's)
   * src_x[i] / src_p[q] is the index of the target's variable i / parameter q in the
   * incoming x / p, or -1 for a name the target adds. dargs: the added names' values (x
   * slots, then p slots: n_add of them), then, with n_wrt > 0, their rows d value / dθ
   * (n_wrt per added slot, same order): 0 for a constant default, a unit row for a fitted
   * name that is back at its fitted default. S and P rows of kept names are copied, the
   * clock and offset carry on. Needs an empty row buffer (no INTEGRATE / STEADY since the
   * last RESTART, EMIT or DISCARD, or the node's start) and no open PUSH, else ot_check
   * gives OT_BAD_TREE. A carried parameter with dp/dθ != 0 that isn't a direction of the
   * target fails its next INTEGRATE / STEADY with OT_CHAIN, as any other. */
  OT_SWITCH = 9,
  OT_N_OPS
};

/* OT_STEADY criteria. */
#define OT_SS_WINDOWS 0 /* MxlPy Native: windows of t_max (default 100) until
                           ||y(t + w) - y(t)||_2 < tol (relative: ||(y2 - y1) / y1||_2),
                           at most 1000 windows */
#define OT_SS_RHS 1     /* fit_experiments.h: windows ending at 1, 10, 100, ... (capped at
                           t_max) until ||f(y)|| / max(||y||, 1) < tol */
/* OT_STEADY sensitivities. */
#define OT_SS_SENS_IFT 0       /* implicit function theorem with the model's link matrix */
#define OT_SS_SENS_INTEGRATE 1 /* the augmented system integrated to convergence */

/* Op flags. OT_FLAG_TAPE: record an adjoint tape (ot_run_taped). All or none in v1: every
 * INTEGRATE / STEADY of a taped tree has it, no other op; ot_run takes no flags. */
#define OT_FLAG_TAPE 1

/* Node flags. */
#define OT_NODE_RECORD 1     /* hand its emitted rows to the sink */
#define OT_NODE_CHECKPOINT 2 /* hand its final state to the sink */

/* Node status. */
#define OT_OK 0
#define OT_SKIPPED 1 /* an ancestor failed (or was never run) */
/* Failures: a negative solver code (-97: interrupted, interrupt.h), or one of these. */
#define OT_NOT_CONVERGED (-100) /* no steady state within the windows */
#define OT_NO_MEMORY (-101)
#define OT_BAD_TREE (-102)      /* inconsistent arrays, an index out of range */
#define OT_UNSUPPORTED (-103)   /* a reserved slot is used, a function is missing */
#define OT_CHAIN (-104)         /* dp/dθ of a parameter without a compiled direction */
#define OT_SINGULAR (-105)      /* steady-state sensitivities: [J; L] is rank deficient */
#define OT_NONFINITE (-106)     /* a SET value or its gradient isn't finite */
#define OT_POP_EMPTY (-107)
#define OT_TAPE_TOO_LARGE (-108) /* one op's adjoint tape alone exceeds max_tape_bytes */
/* Events (events.h). */
#define OT_EVENT_CASCADE (-110)  /* more than OT_MAX_INSTANT executions at one instant */
#define OT_EVENT_LIMIT (-111)    /* more than OT_MAX_EVENTS executions in one integration */
#define OT_EVENT_VALUE (-112)    /* a delay < 0 or not finite, an assigned value not finite */
#define OT_EVENT_GRAZING (-113)  /* derivatives: the trigger is tangent to zero */
#define OT_EVENT_TIED (-114)     /* derivatives: dependent simultaneous events */
#define OT_EVENT_STEADY (-115)   /* adjoint: an event fired on the way to a steady state */
#define OT_ABORTED (-199)       /* internal: a sink returned nonzero */

/* ------------------------------------------------------------------ */
/* Model handles                                                       */
/* ------------------------------------------------------------------ */

/* A value function of a SET (DerivedFn's calling convention: fn(n_y, t, x, out, p)) and
 * its gradient, which writes per output [d/dx (n_y), d/dp (n_pars)]. grad may be NULL
 * for values-only runs. */
typedef struct {
  DerivedFn fn;
  DerivedFn grad;
} OtValueFn;

/* The adjoint RHS of discrete_adjoint.h's da_backward: writes dlam = -(df/dx)^T lam (n_y)
 * and dtheta = -lam^T df/dp over all n_pars parameters. */
typedef void (*OtVjpFn)(int n, double t, double *x, double *lam, double *p, double *dlam,
                        double *dtheta);

/* Event flags. */
#define OT_EV_RISING 1        /* fires when the trigger turns positive */
#define OT_EV_FALLING 2       /* fires when it turns negative; both bits: either way */
#define OT_EV_ONCE 4          /* fires once per run */
#define OT_EV_INITIAL 8       /* fires at a run's first integration if its condition holds */
#define OT_EV_NOT_PERSISTENT 16 /* a queued execution is cancelled when the condition turns false */
#define OT_EV_AT_EXECUTION 32 /* the assigned values are computed at execution, not at the trigger */
#define OT_EV_PRIORITY 64     /* priority's output is used (else: after all with a priority) */
#define OT_EV_DELAYED 128     /* delay's output is used */
/* Root flags. */
#define OT_ROOT_TIME 1 /* affine in time, reads no state: solved exactly, a stop time */
#define OT_ROOT_STEP 2 /* piecewise constant (a relation the host couldn't split): bisection */

/*
 * The events of a model. Every function is a DerivedFn, fn(n_y, t, x, out, p); a grad writes
 * per output [d/dx (n_y), d/dp (n_pars)], a _dt the partial derivative by time. The gradients
 * may be NULL for runs of values; derivatives need those of root, delay and assign (and
 * the _dt of one that reads time), forward sensitivities also aug_general with a direction for every assigned parameter.
 *
 * trigger decides *whether* an event fires: its sign changes in the event's direction (0 is no
 * sign, so a boolean trigger is lowered to -1 / 1). The roots only say *where* to look: a
 * trigger built of min / max / and / or has one per relation, any other is its own root. A sign
 * change of a trigger without one of its roots is missed. condition (nonzero: true) is the exact
 * boolean form used for state checks: initial-time events, chaining, cancellation.
 */
typedef struct {
  int n_events;
  const int *flags; /* OT_EV_* per event, in declaration order */
  int n_roots;
  const int *root_event; /* owner of each root */
  const int *root_flags; /* OT_ROOT_* */
  OtValueFn root;        /* n_roots outputs */
  DerivedFn root_dt;
  OtValueFn trigger; /* n_events outputs */
  DerivedFn trigger_dt;
  DerivedFn condition; /* n_events outputs */
  OtValueFn delay;     /* n_events outputs; NULL if no event is delayed */
  DerivedFn delay_dt;
  DerivedFn priority; /* n_events outputs; NULL if no event has one */
  /* Event e assigns target[k] = output k for assign_start[e] <= k < assign_start[e + 1]; a
   * target below n_y is a variable, else parameter target - n_y. The values of one event are
   * applied together: the host inlines an assignment that reads an earlier one's result. */
  const int *assign_start; /* n_events + 1 */
  const int *target;
  OtValueFn assign; /* assign_start[n_events] outputs */
  DerivedFn assign_dt;
  /* What event e reads (its x and p slots, numbered as target), for derivatives of
   * simultaneous events: reads[reads_start[e] .. reads_start[e + 1]). May be NULL. */
  const int *reads_start;
  const int *reads;
} OtEvents;

/* One model structure: everything the executor calls. Borrowed, never freed by ot_run. */
typedef struct {
  int n_y;
  int n_pars;
  ModelFn rhs; /* f(x, p), n_y outputs */
  ModelFn jac; /* df/dx, column-major n_y x n_y; NULL: finite differences */
  /* Forward sensitivities (unused when n_wrt = 0). Directions of the augmented RHS
   * (n_y (1 + n_dir) values, direction-major): direction j < n_dir_p gets
   * J s_j + df/dp[dir_par[j]], the rest J s_j. */
  int n_dir_p;
  const int *dir_par;   /* n_dir_p parameter indices */
  ModelFn aug_direct;   /* n_dir_p directions; used while dp/dθ maps direction r to
                           dir_par[r] exactly (n_wrt == n_dir_p), seeded with S */
  ModelFn aug_general;  /* n_dir_p + n_wrt directions: the parameter directions from 0,
                           the state directions seeded with S, S = D_p (dp/dθ) + D_s */
  /* Conserved totals (OT_SS_SENS_IFT): n_link x n_y, row-major. */
  int n_link;
  const double *link;
  int n_fns;
  const OtValueFn *fns; /* SET's value functions */
  /* Derived values of fit targets (fit_experiments.h's DerivedFn and its gradient
   * [d/dx (n_y), d/dp (n_pars)] per output); unused by ot_run. */
  int n_derived;
  DerivedFn derived, derived_grad;
  /* Adjoints (ot_run_taped / ot_backward; NULL otherwise). jac is needed there too. */
  OtVjpFn vjp;
  /* ∂(derived)/∂t at fixed x and p, n_derived outputs; NULL: no derived value reads time.
   * ot_backward needs it where op_tau's dO isn't 0 (it can't tell that it is missing). */
  DerivedFn derived_dt;
  /* NULL: no events (events.h has the rules). sink->traj is OT_UNSUPPORTED with a model that has
   * events, and so are derivatives (n_wrt > 0, taped runs) without the events' gradients. */
  const OtEvents *events;
} OtModel;

/* ------------------------------------------------------------------ */
/* The tree                                                            */
/* ------------------------------------------------------------------ */
typedef struct {
  int n_nodes;
  const int *parent;   /* preorder: parent[k] < k, -1 for a root */
  const int *model;    /* model index each node starts in (a child: its parent's end model) */
  const int *flags;    /* OT_NODE_* */
  const int *op_start; /* first op of node k (ranges disjoint, in node order) */
  const int *op_count;
  int n_ops;
  const int *op_code;
  const int *op_flags; /* OT_FLAG_*, NULL: all 0 */
  /* -1, or (an INTEGRATE only) an offset into dargs of 3 n_wrt doubles:
   *   dτ_start/dθ, dτ_end/dθ  the step's boundaries on the run's clock
   *   dO/dθ                   the run's start on the output clock (0 in a run off it)
   * ot_run: S -= f dτ_start before the op, S += f dτ_end after its rows; a recorded row gets
   * S_row = S - f(x_row, t_row) dO, the carried S and checkpoints don't. ot_backward: the
   * transpose, and -dO ∂h/∂t of derived values (derived_dt). A host writes the block if a
   * boundary moves or dO isn't 0: an op with fixed boundaries after a moving prefix has zero
   * dτ rows and a nonzero dO. NULL: all -1. */
  const int *op_tau;
  const int *op_iarg;  /* offset into iargs */
  const int *op_darg;  /* offset into dargs */
  int n_iargs;
  const int *iargs;
  int n_dargs;
  const double *dargs;
} OtTree;

/* A state, as handed to roots and back to the sink. S and P are NULL when n_wrt = 0. */
typedef struct {
  double *x;
  double *p;
  double *S;
  double *P;
  double offset;
  double clock;
} OtState;

/* The start of each root, in root order (borrowed, read only). */
typedef struct {
  int n_roots;
  const OtState *states;
} OtStart;

typedef struct {
  int solver_id; /* SOLVER_* of fit_experiments.h */
  double rtol, atol;
  int nmax;  /* steps per integration, <= 0: 500000 */
  int n_wrt; /* 0: values only */
  /* ot_run_taped: the bytes its INTEGRATE tapes may hold together (<= 0: no limit). Above
   * it the backward re-records one op's tape at a time; one op over it alone fails its node
   * with OT_TAPE_TOO_LARGE. ot_run_tree_taped: the budget of all live flat tapes. */
  double max_tape_bytes;
} OtOptions;

/* What ot_run hands back, in tree order. Any callback may be NULL. */
typedef struct {
  void *ctx;
  /* One emitted row of a recorded node, in order (EMIT flushes the run's rows, EMIT_STATE
   * and STEADY's rows count as the op's run). op recorded it; t_out = offset + t_local; p
   * and P are those of that op. Nonzero aborts ot_run with that value. */
  int (*row)(void *ctx, int node, int op, double t_out, double t_local, const double *x,
             const double *S, const double *p, const double *P);
  /* After a node: its status and, if OT_NODE_CHECKPOINT and it succeeded, its final
   * state (else NULL). Every node is reported, skipped ones too. */
  int (*node_done)(void *ctx, int node, int status, const OtState *state);
  /* fit_experiments.h's ExpTrajFn: if set, every INTEGRATE / STEADY of a recorded node
   * records every accepted step (all windows of a steady state) instead of its grid and
   * passes them here; the grid rows are then interpolated linearly between the steps (the
   * adjoint's trajectory). A zero-length INTEGRATE passes none (out_n = 0). */
  int (*traj)(void *ctx, int node, int op, const double *p, int out_n, const double *out_t,
              const double *out_y);
} OtSink;

/* Checks the tree against the models and options: 0 or OT_BAD_TREE / OT_UNSUPPORTED. */
int ot_check(const OtModel *models, int n_models, const OtTree *tree, const OtOptions *opt);

/* The model in effect at each op (op_model[o], n_ops; of a SWITCH: the one it leaves) and
 * at each node's end (end_model[k], n_nodes; the model of its final state). Either may be
 * NULL. Hosts size an op's rows and a node's checkpoint by them. A SWITCH target outside
 * [0, n_models) is ignored here (ot_check rejects it). */
void ot_models_of(const OtTree *tree, int n_models, int *op_model, int *end_model);

/* Runs the tree. Returns 0 (node failures are reported per node through the sink), a
 * nonzero sink return value, OT_NO_MEMORY, or ot_check's code. */
int ot_run(const OtModel *models, int n_models, const OtTree *tree, const OtStart *start,
           const OtOptions *opt, const OtSink *sink);

/* ------------------------------------------------------------------ */
/* Adjoints                                                            */
/* ------------------------------------------------------------------ */
typedef struct OtTape OtTape;

/*
 * ot_run_taped — ot_run values only (the sink's S and P are NULL) that records the tape
 * of ot_backward. opt->n_wrt is the number of directions θ (the root P seeds and SWITCH
 * default rows are read with it, as ot_run's). Needs OT_FLAG_TAPE on every INTEGRATE /
 * STEADY, vjp, jac and every SET function's grad, and a solver with a discrete adjoint
 * (RADAU5, LSODA, CVODE BDF / Adams; not DOP853 / DOPRI5, not CVODE where CVODES isn't
 * compiled in): else OT_UNSUPPORTED. An op of a model with events has one tape per stretch
 * between events; a STEADY on whose way one fires fails its node with OT_EVENT_STEADY. The tape copies the tree and the model structs (the
 * functions and arrays they point to must outlive it). Returns ot_run's code; on 0 *out
 * gets the tape (also when nodes failed: ot_backward then reports the first).
 */
int ot_run_taped(const OtModel *models, int n_models, const OtTree *tree, const OtStart *start,
                 const OtOptions *opt, const OtSink *sink, OtTape **out);
/* ot_run_taped whose INTEGRATE tapes may hold max_held_bytes together (< 0: no limit; 0:
 * the recompute mode from the first op with a tape) instead of opt->max_tape_bytes, which
 * still bounds each op's own tape (OT_TAPE_TOO_LARGE; with events each stretch's).
 * ot_run_tree_taped's budget share. */
int ot_run_taped_held(const OtModel *models, int n_models, const OtTree *tree,
                      const OtStart *start, const OtOptions *opt, const OtSink *sink,
                      double max_held_bytes, OtTape **out);
/*
 * Gradient of sum(row_cot * rows) over the rows the taped run emitted, in their order:
 * per row n_y + n_derived values of its op's model (states, then derived values; NULL: no
 * cotangents). out_grad (n_wrt) gets dθ, out_root_lam (each root model's n_y, in root order;
 * may be NULL) λ at every root. Callable more than once. Returns 0, the code of the first
 * failed node (ot_tape_failed_node), OT_UNSUPPORTED for a derived cotangent of an
 * EMIT_STATE row, OT_SINGULAR, OT_NO_MEMORY or a solver / discrete-adjoint code.
 */
int ot_backward(OtTape *tape, const double *row_cot, double *out_grad, double *out_root_lam);
/* Rows the taped run emitted; the length of a full row_cot (sum of n_y + n_derived). */
int ot_tape_rows(const OtTape *tape);
int ot_tape_cot_len(const OtTape *tape);
/* The first node that failed in the taped run, -1 if none. */
int ot_tape_failed_node(const OtTape *tape);
/* Bytes of the INTEGRATE tapes held (0 in the recompute mode). An op whose own tape
 * exceeds max_tape_bytes fails its node with OT_TAPE_TOO_LARGE before its tape is
 * complete, so the bytes it would need aren't known. */
double ot_tape_bytes(const OtTape *tape);
int ot_tape_recomputes(const OtTape *tape);
void ot_tape_free(OtTape *tape);

/* ------------------------------------------------------------------ */
/* Model handles                                                       */
/* ------------------------------------------------------------------ */
/* A host registers each compiled model structure once and refers to it by handle (ABI 9:
 * replaces the single model of the global setters). Functions are function pointers
 * natively and table indices in wasm. The arrays are copied. Returns the handle (>= 0), -1
 * out of memory, -2 invalid arguments. */
int ot_model_add(int n_y, int n_pars, intptr_t rhs, intptr_t jac, int n_dir_p,
                 const int *dir_par, intptr_t aug_direct, intptr_t aug_general, int n_link,
                 const double *link, int n_fns, const intptr_t *fns, const intptr_t *grads,
                 int n_derived, intptr_t derived, intptr_t derived_grad);
/* Sets the adjoint function of a handle (ABI 12): 0, or -1 if it isn't one. */
int ot_model_set_vjp(int handle, intptr_t vjp);
/* Sets d(derived)/dt at fixed x, p (a DerivedFn, n_derived outputs; ABI 14), 0: no derived
 * value reads time, directly or through other derived values. 0, or -1 for no handle. */
int ot_model_set_derived_dt(int handle, intptr_t derived_dt);
/* Sets a handle's events (ABI 17), copying the arrays; NULL or n_events = 0 removes them. 0, -1
 * for no handle or out of memory, -2 invalid arguments. Not while a run uses the handle. */
int ot_model_set_events(int handle, const OtEvents *events);
/* Frees a handle (its slot is reused). 0, or -1 if it isn't one. */
int ot_model_remove(int handle);
void ot_model_clear(void);
/* The model of a handle, NULL if it isn't one. */
const OtModel *ot_model_get(int handle);

/* ------------------------------------------------------------------ */
/* Flat entry point                                                    */
/* ------------------------------------------------------------------ */
/*
 * ot_run_tree — ot_run over the models of handles[node_model[k]] with flat arrays (the
 * OtTree fields; op_flags / op_tau may be NULL). Root r starts from root_x / root_p (each
 * root's model's n_y / n_pars values, concatenated in root order), root_S / root_P (n_wrt
 * times those, NULL: 0) and root_offset (NULL: 0). The results stay until ot_result_free
 * (or the next ot_run_tree): every emitted row and every node's status and final state.
 * Returns ot_run's code.
 */
int ot_run_tree(int n_handles, const int *handles, int n_nodes, const int *parent,
                const int *node_model, const int *flags, const int *op_start,
                const int *op_count, int n_ops, const int *op_code, const int *op_flags,
                const int *op_tau, const int *op_iarg, const int *op_darg, int n_iargs,
                const int *iargs, int n_dargs, const double *dargs, const double *root_x,
                const double *root_p, const double *root_S, const double *root_P,
                const double *root_offset, int solver_id, double rtol, double atol, int nmax,
                int n_wrt);
/* Rows of the last ot_run_tree, and the lengths of their x / p values summed over the rows
 * (each row has its op's model's n_y / n_pars: ot_models_of). */
int ot_result_rows(void);
int ot_result_x_len(void);
int ot_result_p_len(void);
/* Copies the rows out (any pointer may be NULL): node, op, output and local time per row;
 * x and p concatenated; S (n_wrt n_y per row) and P (n_wrt n_pars per row) concatenated. */
void ot_result_get_rows(int *node, int *op, double *t_out, double *t_local, double *x,
                        double *p, double *S, double *P);
/* Every node's status (OT_OK, OT_SKIPPED or a negative failure code). */
void ot_result_get_status(int *status);
/* The final state of node k if it had OT_NODE_CHECKPOINT and succeeded: x, p (its end
 * model's sizes), S, P (NULL to skip), offset and clock. 0, or -1 if there is none. */
int ot_result_get_checkpoint(int k, double *x, double *p, double *S, double *P,
                             double *offset_clock);
void ot_result_free(void);

/*
 * ot_run_tree_taped — ot_run_taped through the flat arrays of ot_run_tree (op_flags is
 * required; root_S is ignored). The rows land in the ot_result_* buffer (S / P zero). The
 * tape gets an id in *out_tape (-1 if no tape was made; a run whose nodes failed still has
 * one, for ot_tape_failed_node_flat): ids are increasing and never reused within the
 * process. Any number of tapes stay live, each until ot_tape_free_flat(id) or the removal
 * of one of its handles (ot_model_remove / ot_model_clear: a tape borrows their arrays);
 * a new run frees none. Like the model slots, the tape table is the caller's to lock.
 *
 * max_tape_bytes (> 0; <= 0: no limit) is a library-wide budget: the INTEGRATE tapes held
 * by all live tapes together (ot_tape_bytes_flat summed) stay within the value each run
 * passes. A new tape may hold max(0, max_tape_bytes - live bytes); above that share it
 * takes the recompute mode (keeps each op's start, the backward re-records one op at a
 * time: ot_run_taped_held). Each op's own tape is still bounded by max_tape_bytes alone
 * (OT_TAPE_TOO_LARGE), and a backward's re-recorded op tape is transient, not counted.
 * Returns ot_run_taped's code.
 */
int ot_run_tree_taped(int n_handles, const int *handles, int n_nodes, const int *parent,
                      const int *node_model, const int *flags, const int *op_start,
                      const int *op_count, int n_ops, const int *op_code, const int *op_flags,
                      const int *op_tau, const int *op_iarg, const int *op_darg, int n_iargs,
                      const int *iargs, int n_dargs, const double *dargs, const double *root_x,
                      const double *root_p, const double *root_P, const double *root_offset,
                      int solver_id, double rtol, double atol, int nmax, int n_wrt,
                      double max_tape_bytes, int *out_tape);
/* ot_backward / ot_tape_* of the flat tape with that id (unknown or freed: OT_BAD_TREE / -1
 * / 0; freeing it is a no-op). */
int ot_backward_flat(int tape, const double *row_cot, double *out_grad, double *out_root_lam);
int ot_tape_failed_node_flat(int tape);
double ot_tape_bytes_flat(int tape);
int ot_tape_cot_len_flat(int tape);
void ot_tape_free_flat(int tape);

#endif
