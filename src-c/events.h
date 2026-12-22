/*
 * events.h — integrating a model with events (OtEvents, op_tree.h): the loop behind the op
 * tree's INTEGRATE and STEADY, callable for a single integration too.
 *
 * Rules:
 *   - Location. After every accepted step the roots' signs are compared with those they had
 *     before; a change is located on the solver's dense output, at the right end of the bracket.
 *     Roots affine in time are solved exactly and are stop times. After an event the integration
 *     restarts as a fresh IVP. Two sign changes of a root within one step are missed.
 *   - The window at t after a step h: max(100 eps, min(rtol, 1e-6)) (|t| + |h|).
 *     Events whose triggers change sign within the window after the located time are
 *     simultaneous, and an event ignores sign changes within the window after it fired. So a
 *     bounce whose period shrinks below the window is lost. An event within the window of the
 *     end of an integration fires in it (and not again in the next one).
 *   - One instant: due delayed executions first (fire time, trigger time, declaration order),
 *     then the fired events by priority (re-evaluated after every execution; none: last;
 *     declaration order). After each execution, an event whose condition turned true is queued
 *     too, a queued OT_EV_NOT_PERSISTENT one whose condition turned false is dropped. An event
 *     that fired counts by its condition one window later (`time > 1` is false at 1 itself); if
 *     that is false too when it fires, as true until an assignment moves its trigger back.
 *   - Integrating on: an event whose condition is true now and wasn't at the end of the last
 *     integration with the same state (the caller changed x or p) fires at the start.
 *   - Rows: a grid time from one window before an event on gets the state after it.
 *
 * Forward sensitivities S = dx/dtheta (at fixed times) and P = dp/dtheta through an event:
 *   D = g_x f- + g_t of the root g that crossed, dtau = -(g_x S + g_p P) / D. An event at the start
 *   of an integration has that start's dtau, one set off by another event that event's.
 *   T = S + f- dtau (the state as it moves with the event); an assigned slot's row is
 *   h_x T + h_p P + h_t dtau, a variable's then S+ = row - f+ dtau, a parameter's P+ = row. Events
 *   of one instant run one after the other, each with its own dtau.
 *   A delayed execution's dtau2 = dtau + d_x T + d_p P + d_t dtau.
 *   Failures: OT_EVENT_GRAZING where D vanishes (|D| < 1e-8 of the sum of its absolute terms);
 *   OT_EVENT_TIED for simultaneous events with different dtau if one writes what the other reads
 *   or writes (their order, and so the derivative, changes with theta). A step root counts as
 *   fixed in time: a host refuses one that reads the state or parameters.
 *   Taped, the same steps are logged and transposed (OtEventLog); the solves in between are
 *   discrete-adjoint tapes whose end, the event's time, is a point of the last step's dense output.
 *   At an event exactly on a grid time or on an op's moving end the derivative is one-sided.
 */
#ifndef MXS_EVENTS_H
#define MXS_EVENTS_H

#include "op_tree.h"

#define OT_MAX_INSTANT 10000
#define OT_MAX_EVENTS 100000

/*
 * The log of a taped integration (adjoints): every linear step the sensitivities take, on S (at
 * fixed or an event's times), P and registers (a dtau, a delay's or an assigned value's row), each
 * written once. A taped run executes the code of the forward sensitivities with one direction whose
 * rows hold register numbers; register 0 is 0. ot_event_log_vjp transposes it backwards. Registers
 * live across the integrations of a run: a pending execution's and an assigned parameter's.
 *
 * Equal dtau can't be told from their values here: two are equal if they are the same register, or
 * the same combination of S and P. So OT_EVENT_TIED can be more strict than forward.
 */
typedef struct {
  int n, cap;     /* entries */
  size_t *off;    /* entry -> its doubles: code, then what the code needs */
  double *d;
  size_t len, cap_d;
  int n_reg, cap_reg;
  int *reg_entry; /* the entry that wrote a register, -1: another module */
} OtEventLog;
void ot_event_log_free(OtEventLog *log);
/* The next register (its cotangent is the caller's to use), or OT_NO_MEMORY. */
int ot_event_log_register(OtEventLog *log);
/* S += (dtau of register to - dtau of register from) f(t, x, p). 0 or OT_NO_MEMORY. */
int ot_event_log_move(OtEventLog *log, const OtModel *M, double t, double *x, double *p, int from,
                      int to);
/*
 * Transposes the entries [from, to) in reverse: lam (n_y) and mu (n_pars, of the parameters in
 * force) are the cotangents after them on entry and before them on return, reg the registers'.
 * at is called for every solve (stretch >= 0: the number ot_integrate_events' solve got it as)
 * and for every state rows were taken from between solves (stretch -1). 0 or at's nonzero code.
 */
int ot_event_log_vjp(const OtEventLog *log, int from, int to, int n_y, int n_pars, double *lam,
                     double *mu, double *reg,
                     int (*at)(void *ctx, int entry, int stretch, double *lam, double *mu), void *ctx);

/* What carries over from one integration of a run to the next. Times are the integration's. */
typedef struct {
  int n_events, n_pars, n_assign; /* n_assign: assign_start[n_events] */
  int t0_done; /* the initial-time events were handled */
  int started; /* cond holds the end of an integration */
  int *fired;  /* n_events: a `once` event that fired */
  int *cond;   /* n_events: its condition at the end of the last integration */
  double *ignore; /* n_events: sign changes up to this time are the last firing's (-inf) */
  /* n_events: the side (-1 / 1) to which an event fired a hair before its trigger got there; the
   * trigger's next change to it is that firing's, whenever it comes. 0: none. Forgotten when an
   * assignment or the caller changes the trigger's value. */
  int *ahead;
  double *trigger; /* n_events: the triggers at the end of the last integration */
  /* parameters the events assigned; they override the caller's */
  int *p_set;      /* n_pars */
  double *p_value; /* n_pars */
  int n_wrt;       /* 0: values only. The rows below aren't in get / set */
  double *p_dp;    /* n_pars per direction: dp/dtheta of the set ones (taped: registers) */
  /* delayed executions; values: n_assign per entry, the event's own slots used */
  int n_pending, cap_pending;
  int *pend_event;
  double *pend_fire, *pend_trigger, *pend_values;
  double *pend_dtau, *pend_rows; /* n_wrt per entry; n_assign per direction and entry */
  int n_executed; /* executions since the state was new or cleared (not in get / set) */
} OtEventState;

/* A fresh state for a model's events, with room for n_wrt sensitivities; NULL out of memory. */
OtEventState *ot_event_state_new(const OtModel *M, int n_wrt);
void ot_event_state_free(OtEventState *st);
/* Back to a fresh run. */
void ot_event_state_clear(OtEventState *st);
/* The state as doubles, to hand it to another integrator or shift its times:
 *   [t0_done, started, n_pending, fired, cond, ignore, ahead, trigger (n_events each),
 *    p_set, p_value (n_pars each), per pending: event, fire, trigger, values (n_assign)]
 * get returns the length (buf may be NULL); set returns 0, -1 if buf doesn't fit the model,
 * OT_NO_MEMORY. */
int ot_event_state_get(const OtEventState *st, double *buf);
int ot_event_state_set(OtEventState *st, const double *buf, int len);
/* The parameters in force: p with the events' over it, into out (n_pars). */
void ot_event_state_params(const OtEventState *st, const double *p, double *out);
/* Their rows: the caller's P (n_pars per direction) with the events' over it. */
void ot_event_state_dparams(const OtEventState *st, const double *P, double *out);

/* Moves the end of the last integration to t with state x: a steady-state op's clock doesn't
 * advance. Pending executions must be empty. 0 or OT_NO_MEMORY. */
int ot_event_state_rebase(const OtModel *M, OtEventState *st, double t, double *x,
                          const double *p);

/* One solve of the states from t0 to t1 (x in place) with the caller's solver, one of the run_*
 * drivers: it must call the step hook (solver_common.h) and return its code. With sensitivities
 * x is the augmented state of M->aug_general (op_tree.h), n_y (1 + n_dir_p + n_wrt) long. */
typedef int (*OtSolveFn)(void *ctx, double t0, double t1, double *x, double *p);
/* A taped integration's solve is da_steps (discrete_adjoint.h) instead. */

/* The recorded rows: t, x (n_y each), the point they belong to (-1: none) and the parameters in
 * force (snap: a row of p). Start from {0}; an integration appends. */
typedef struct {
  int both; /* record an event's state before it (a grid time on it) and after it, at the same
               time if the grid time is within the window */
  int n, cap;
  double *t, *x;
  int *pt, *snap;
  int n_snap, cap_snap;
  double *p; /* n_pars per snapshot */
  double *S, *P; /* with sensitivities: n_y n_wrt per row, n_pars n_wrt per snapshot */
  int *entry, *mark; /* taped: the log entry of the row's solve or state, and its da_point (-1) */
} OtEventRows;
void ot_event_rows_free(OtEventRows *rows);

/* The sensitivities of one integration: S (n_y per direction) at fixed times, changed in place;
 * P the caller's dp/dtheta, not changed; dtau: the start's dtau (n_wrt; NULL: 0). */
typedef struct {
  double *S;
  const double *P;
  const double *dtau;
  /* Taped (with S and P NULL, st's n_wrt 1): the log, the register of the start's dtau, the number
   * of the next solve, and which of the caller's parameters depend on theta (n_pars). */
  OtEventLog *log;
  int start, n_stretch;
  const unsigned char *moves;
} OtEventSens;

/*
 * Integrates x from t0 to t1 >= t0 with M's events. p: the caller's parameters, not changed (st
 * holds the events'). Records the ascending grid in [t0, t1], or with n_grid < 0 every accepted
 * step and both sides of every event; rows NULL: nothing. A zero length handles the start.
 * sens: with st's n_wrt sensitivities, or taped (OT_UNSUPPORTED without M's gradients); NULL:
 * values.
 * Returns 0, a negative solver code or an OT_* one; x, st and rows are then those reached.
 */
int ot_integrate_events(const OtModel *M, OtEventState *st, OtSolveFn solve, void *ctx,
                        double rtol, double t0, double t1, double *x, const double *p,
                        int n_grid, const double *grid, OtEventRows *rows, OtEventSens *sens);

/* Checks an OtEvents against a model's sizes: 0 or OT_BAD_TREE / OT_UNSUPPORTED. */
int ot_check_events(const OtEvents *ev, int n_y, int n_pars);
/* Whether the model has the gradients the sensitivities of its events need. */
int ot_events_differentiable(const OtModel *M);

#endif
