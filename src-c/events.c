/*
 * events.c — see events.h.
 */
#include "events.h"

#include <float.h>
#include <math.h>
#include <stdlib.h>
#include <string.h>

#include "interrupt.h"
#include "solver_common.h"

static size_t nz(int n) { return (size_t)(n > 0 ? n : 1); }

/* 0 for a NaN too: no information. */
static int sgn(double v) { return (v > 0.0) - (v < 0.0); }

int ot_check_events(const OtEvents *E, int n_y, int n_pars) {
  if (!E) return 0;
  if (E->n_events < 0 || E->n_roots < 0) return OT_BAD_TREE;
  if (E->n_events == 0) return 0;
  if (!E->flags || !E->assign_start || (E->n_roots > 0 && (!E->root_event || !E->root_flags)))
    return OT_BAD_TREE;
  if (!E->trigger.fn || !E->condition || (E->n_roots > 0 && !E->root.fn)) return OT_UNSUPPORTED;
  for (int e = 0; e < E->n_events; e++) {
    if (!(E->flags[e] & (OT_EV_RISING | OT_EV_FALLING))) return OT_BAD_TREE;
    if ((E->flags[e] & OT_EV_DELAYED) && !E->delay.fn) return OT_UNSUPPORTED;
    if ((E->flags[e] & OT_EV_PRIORITY) && !E->priority) return OT_UNSUPPORTED;
    if (E->assign_start[e + 1] < E->assign_start[e]) return OT_BAD_TREE;
  }
  if (E->assign_start[0] != 0) return OT_BAD_TREE;
  const int na = E->assign_start[E->n_events];
  if (na > 0 && (!E->target || !E->assign.fn)) return OT_BAD_TREE;
  for (int k = 0; k < na; k++)
    if (E->target[k] < 0 || E->target[k] >= n_y + n_pars) return OT_BAD_TREE;
  for (int r = 0; r < E->n_roots; r++)
    if (E->root_event[r] < 0 || E->root_event[r] >= E->n_events) return OT_BAD_TREE;
  return 0;
}

/* ------------------------------------------------------------------ */
/* State carried over                                                  */
/* ------------------------------------------------------------------ */
void ot_event_state_free(OtEventState *st) {
  if (!st) return;
  free(st->fired);
  free(st->cond);
  free(st->ignore);
  free(st->ahead);
  free(st->trigger);
  free(st->p_set);
  free(st->p_value);
  free(st->pend_event);
  free(st->pend_fire);
  free(st->pend_trigger);
  free(st->pend_values);
  free(st);
}

void ot_event_state_clear(OtEventState *st) {
  st->t0_done = st->started = st->n_pending = st->n_executed = 0;
  for (int e = 0; e < st->n_events; e++) {
    st->fired[e] = st->cond[e] = st->ahead[e] = 0;
    st->ignore[e] = -INFINITY;
    st->trigger[e] = 0.0;
  }
  for (int q = 0; q < st->n_pars; q++) {
    st->p_set[q] = 0;
    st->p_value[q] = 0.0;
  }
}

OtEventState *ot_event_state_new(const OtModel *M) {
  OtEventState *st = (OtEventState *)calloc(1, sizeof *st);
  if (!st) return NULL;
  st->n_events = M->events ? M->events->n_events : 0;
  st->n_pars = M->n_pars;
  st->n_assign = st->n_events > 0 ? M->events->assign_start[st->n_events] : 0;
  st->fired = (int *)malloc(nz(st->n_events) * sizeof(int));
  st->cond = (int *)malloc(nz(st->n_events) * sizeof(int));
  st->ignore = (double *)malloc(nz(st->n_events) * sizeof(double));
  st->ahead = (int *)malloc(nz(st->n_events) * sizeof(int));
  st->trigger = (double *)malloc(nz(st->n_events) * sizeof(double));
  st->p_set = (int *)malloc(nz(st->n_pars) * sizeof(int));
  st->p_value = (double *)malloc(nz(st->n_pars) * sizeof(double));
  if (!st->fired || !st->cond || !st->ignore || !st->ahead || !st->trigger || !st->p_set ||
      !st->p_value) {
    ot_event_state_free(st);
    return NULL;
  }
  ot_event_state_clear(st);
  return st;
}

static int grow(void **ptr, size_t elem, int cap) {
  void *q = realloc(*ptr, nz(cap) * (elem > 0 ? elem : 1));
  if (!q) return -1;
  *ptr = q;
  return 0;
}

static int pending_reserve(OtEventState *st, int n) {
  if (n <= st->cap_pending) return 0;
  int cap = st->cap_pending ? st->cap_pending : 4;
  while (cap < n) cap *= 2;
  if (grow((void **)&st->pend_event, sizeof(int), cap) ||
      grow((void **)&st->pend_fire, sizeof(double), cap) ||
      grow((void **)&st->pend_trigger, sizeof(double), cap) ||
      grow((void **)&st->pend_values, (size_t)st->n_assign * sizeof(double), cap))
    return OT_NO_MEMORY;
  st->cap_pending = cap;
  return 0;
}

static void pending_remove(OtEventState *st, int i) {
  const int last = --st->n_pending;
  const size_t na = (size_t)st->n_assign;
  /* order kept: declaration order breaks ties of the rest */
  for (int k = i; k < last; k++) {
    st->pend_event[k] = st->pend_event[k + 1];
    st->pend_fire[k] = st->pend_fire[k + 1];
    st->pend_trigger[k] = st->pend_trigger[k + 1];
    memcpy(st->pend_values + (size_t)k * na, st->pend_values + (size_t)(k + 1) * na,
           na * sizeof(double));
  }
}

int ot_event_state_get(const OtEventState *st, double *b) {
  const int ne = st->n_events, np = st->n_pars, na = st->n_assign;
  const int len = 3 + 5 * ne + 2 * np + st->n_pending * (3 + na);
  if (!b) return len;
  *b++ = st->t0_done;
  *b++ = st->started;
  *b++ = st->n_pending;
  for (int e = 0; e < ne; e++) *b++ = st->fired[e];
  for (int e = 0; e < ne; e++) *b++ = st->cond[e];
  for (int e = 0; e < ne; e++) *b++ = st->ignore[e];
  for (int e = 0; e < ne; e++) *b++ = st->ahead[e];
  for (int e = 0; e < ne; e++) *b++ = st->trigger[e];
  for (int q = 0; q < np; q++) *b++ = st->p_set[q];
  for (int q = 0; q < np; q++) *b++ = st->p_value[q];
  for (int i = 0; i < st->n_pending; i++) {
    *b++ = st->pend_event[i];
    *b++ = st->pend_fire[i];
    *b++ = st->pend_trigger[i];
    memcpy(b, st->pend_values + (size_t)i * na, (size_t)na * sizeof(double));
    b += na;
  }
  return len;
}

int ot_event_state_set(OtEventState *st, const double *b, int len) {
  const int ne = st->n_events, np = st->n_pars, na = st->n_assign;
  const int head = 3 + 5 * ne + 2 * np;
  if (len < head || !(b[2] >= 0.0) || b[2] > (double)(len - head) / (3 + na) ||
      len != head + (int)b[2] * (3 + na))
    return -1;
  const int n = (int)b[2];
  for (int i = 0; i < n; i++) {
    const double e = b[head + i * (3 + na)];
    if (!(e >= 0.0 && e < ne)) return -1;
  }
  if (pending_reserve(st, n) != 0) return OT_NO_MEMORY;
  st->t0_done = b[0] != 0.0;
  st->started = b[1] != 0.0;
  st->n_pending = n;
  b += 3;
  for (int e = 0; e < ne; e++) st->fired[e] = *b++ != 0.0;
  for (int e = 0; e < ne; e++) st->cond[e] = *b++ != 0.0;
  for (int e = 0; e < ne; e++) st->ignore[e] = *b++;
  for (int e = 0; e < ne; e++) st->ahead[e] = sgn(*b++);
  for (int e = 0; e < ne; e++) st->trigger[e] = *b++;
  for (int q = 0; q < np; q++) st->p_set[q] = *b++ != 0.0;
  for (int q = 0; q < np; q++) st->p_value[q] = *b++;
  for (int i = 0; i < n; i++) {
    st->pend_event[i] = (int)*b++;
    st->pend_fire[i] = *b++;
    st->pend_trigger[i] = *b++;
    memcpy(st->pend_values + (size_t)i * na, b, (size_t)na * sizeof(double));
    b += na;
  }
  return 0;
}

void ot_event_state_params(const OtEventState *st, const double *p, double *out) {
  for (int q = 0; q < st->n_pars; q++) out[q] = st->p_set[q] ? st->p_value[q] : p[q];
}

int ot_event_state_rebase(const OtModel *M, OtEventState *st, double t, double *x,
                          const double *p) {
  double *w = (double *)malloc(nz(M->n_pars + st->n_events) * sizeof(double));
  if (!w) return OT_NO_MEMORY;
  double *v = w + M->n_pars;
  ot_event_state_params(st, p, w);
  M->events->condition(M->n_y, t, x, v, w);
  for (int e = 0; e < st->n_events; e++) {
    st->cond[e] = v[e] != 0.0;
    st->ignore[e] = -INFINITY;
    st->ahead[e] = 0;
  }
  M->events->trigger.fn(M->n_y, t, x, st->trigger, w);
  st->started = 1;
  free(w);
  return 0;
}

/* ------------------------------------------------------------------ */
/* Rows                                                                */
/* ------------------------------------------------------------------ */
void ot_event_rows_free(OtEventRows *r) {
  free(r->t);
  free(r->x);
  free(r->pt);
  free(r->snap);
  free(r->p);
  memset(r, 0, sizeof *r);
}

/* ------------------------------------------------------------------ */
/* One integration                                                     */
/* ------------------------------------------------------------------ */
typedef struct {
  const OtModel *M;
  const OtEvents *E;
  OtEventState *st;
  int n_y, n_pars, ne, nr, na;
  double rtol;
  double *p; /* the parameters in force */
  /* where the integration is */
  double t, h; /* h: the last accepted step (0: none) */
  double *x;
  int *rside, *tside;  /* the sign of each root / trigger, 0: not known yet */
  double *x_back;      /* the state at t - back: the slope at the last step's end */
  double back;         /* 0: none */
  /* found by the last look at an instant */
  int *hit;    /* events that fired: the side their trigger goes to, else 0 */
  int any_hit;
  double t_hit;
  double *x_hit;
  /* rows */
  OtEventRows *rows;
  int n_grid, k; /* k: the next grid time */
  const double *grid;
  int row0;      /* this integration's first row */
  int snap;      /* the snapshot of p, -1: none yet */
  int executed0; /* the state's n_executed at the start */
  int rc;        /* a failure inside the step hook */
  /* scratch */
  double *r_t, *r_lo, *r_mid, *trig, *trig_w, *cond, *x_w, *x_mid;
  double *trig0; /* the triggers before the instant's executions */
  double *cond0; /* and the conditions there, then or one window later */
} Run;

/* The window at t after a step h (events.h). */
static double window(const Run *R, double t) {
  const double scale = fabs(t) + fabs(R->h);
  return fmax(100.0 * DBL_EPSILON, fmin(R->rtol, 1e-6)) * scale;
}

static int row_push(Run *R, double t, const double *x, int pt) {
  OtEventRows *r = R->rows;
  if (!r) return 0;
  const size_t n = (size_t)R->n_y, np = (size_t)R->n_pars;
  if (R->snap < 0) {
    if (r->n_snap == r->cap_snap) {
      const int cap = r->cap_snap ? 2 * r->cap_snap : 4;
      if (grow((void **)&r->p, np * sizeof(double), cap)) return OT_NO_MEMORY;
      r->cap_snap = cap;
    }
    memcpy(r->p + (size_t)r->n_snap * np, R->p, np * sizeof(double));
    R->snap = r->n_snap++;
  }
  if (r->n == r->cap) {
    const int cap = r->cap ? 2 * r->cap : 16;
    if (grow((void **)&r->t, sizeof(double), cap) ||
        grow((void **)&r->x, n * sizeof(double), cap) ||
        grow((void **)&r->pt, sizeof(int), cap) || grow((void **)&r->snap, sizeof(int), cap))
      return OT_NO_MEMORY;
    r->cap = cap;
  }
  r->t[r->n] = t;
  memcpy(r->x + (size_t)r->n * n, x, n * sizeof(double));
  r->pt[r->n] = pt;
  r->snap[r->n] = R->snap;
  r->n++;
  return 0;
}

/* The grid times up to t from the step's dense output (NULL: x is the state for all). */
static int rows_until(Run *R, double t, const double *x, const MxsDense *dense) {
  for (; R->k < R->n_grid && R->grid[R->k] <= t; R->k++) {
    const double tg = R->grid[R->k];
    const double *xr = x;
    if (dense && tg != t) {
      dense->at(tg, R->x_mid, dense->ctx);
      xr = R->x_mid;
    }
    const int rc = row_push(R, tg, xr, R->k);
    if (rc != 0) return rc;
  }
  return 0;
}

/* An event at t: the grid rows from one window before it on are recorded again after it. */
static void rows_retract(Run *R, double t) {
  if (!R->rows || R->rows->both || R->n_grid < 0) return;
  const double from = t - window(R, t);
  while (R->k > 0 && R->rows->n > R->row0 && R->grid[R->k - 1] >= from) {
    R->k--;
    R->rows->n--;
  }
}

/* Whether event e can still fire. */
static int armed(const Run *R, int e) {
  return !((R->E->flags[e] & OT_EV_ONCE) && R->st->fired[e]);
}

/* Whether e has an execution pending that its condition turning false cancels. */
static int cancellable(const Run *R, int e) {
  if (!(R->E->flags[e] & OT_EV_NOT_PERSISTENT)) return 0;
  for (int i = 0; i < R->st->n_pending; i++)
    if (R->st->pend_event[i] == e) return 1;
  return 0;
}

/* The state just after an instant at te: on the step's dense output, beyond its end along the
 * slope of its last bit (the RHS isn't used: right after a jump it can be a fast transient's). */
static void state_after(Run *R, double te, double w, double t, const double *y,
                        const MxsDense *dense) {
  const double tw = te + w;
  if (dense && tw <= t) {
    dense->at(tw, R->x_w, dense->ctx);
    return;
  }
  const double c = R->back > 0.0 ? (tw - t) / R->back : 0.0;
  for (int i = 0; i < R->n_y; i++) R->x_w[i] = y[i] + c * (y[i] - R->x_back[i]);
}

/*
 * Looks at the instant te (state xe; xw one window later): the events whose trigger changed sign
 * by then in their direction go into hit, unless the change is still their last firing's. Every
 * trigger's side is updated, except those of the hits, whose side the state after the
 * executions decides. Pending executions whose condition turned false are dropped.
 */
static void look(Run *R, double te, const double *xe, const double *xw) {
  const OtEvents *E = R->E;
  OtEventState *st = R->st;
  const double w = window(R, te);
  E->trigger.fn(R->n_y, te, (double *)xe, R->trig, R->p);
  E->trigger.fn(R->n_y, te + w, (double *)xw, R->trig_w, R->p);
  R->any_hit = 0;
  for (int e = 0; e < R->ne; e++) {
    R->hit[e] = 0;
    const int s = R->tside[e], s0 = sgn(R->trig[e]), sw = sgn(R->trig_w[e]);
    if (s == 0) {
      R->tside[e] = sw;
      continue;
    }
    if (s0 != -s && sw != -s) continue;
    const int dir = E->flags[e] & (s < 0 ? OT_EV_RISING : OT_EV_FALLING);
    if (dir && armed(R, e) && te > st->ignore[e] && st->ahead[e] != -s) {
      R->hit[e] = -s;
      R->any_hit = 1;
    } else {
      R->tside[e] = -s;
      st->ahead[e] = 0;
    }
  }
  if (st->n_pending == 0) return;
  double *cw = R->trig_w; /* no longer needed */
  E->condition(R->n_y, te, (double *)xe, R->cond, R->p);
  E->condition(R->n_y, te + w, (double *)xw, cw, R->p);
  for (int i = st->n_pending - 1; i >= 0; i--) {
    const int e = st->pend_event[i];
    if ((E->flags[e] & OT_EV_NOT_PERSISTENT) && te > st->ignore[e] &&
        (R->cond[e] == 0.0 || cw[e] == 0.0))
      pending_remove(st, i);
  }
}

/* The first time in (lo, hi] at which root r has left the side s, on the step's dense output:
 * the right end of a bracket a few ulps wide. Illinois, with a bisection whenever three steps
 * didn't halve the bracket (always, for a step function). */
static double locate(Run *R, int r, int s, double lo, double g_lo, double hi, double g_hi,
                     const MxsDense *dense) {
  const int step = R->E->root_flags[r] & OT_ROOT_STEP;
  const double tol = 4.0 * DBL_EPSILON * (fmax(fabs(lo), fabs(hi)) + (hi - lo));
  double ref = hi - lo;
  int last = 0, slow = 0;
  for (int it = 0; it < 200 && hi - lo > tol && g_hi != 0.0; it++) {
    double m = lo + 0.5 * (hi - lo);
    if (!step && slow < 3 && isfinite(g_lo) && isfinite(g_hi)) {
      m = hi - g_hi * (hi - lo) / (g_hi - g_lo);
      /* off the ends, so that both of them move */
      m = fmin(fmax(m, lo + 0.25 * tol), hi - 0.25 * tol);
    }
    if (!(m > lo && m < hi)) break;
    dense->at(m, R->x_mid, dense->ctx);
    R->E->root.fn(R->n_y, m, R->x_mid, R->r_mid, R->p);
    const double g = R->r_mid[r];
    if (sgn(g) == s || g == 0.0 || isnan(g)) {
      lo = m;
      g_lo = g;
      if (last < 0) g_hi *= 0.5;
      last = -1;
    } else {
      hi = m;
      g_hi = g;
      if (last > 0) g_lo *= 0.5;
      last = 1;
    }
    if (hi - lo <= 0.5 * ref) {
      ref = hi - lo;
      slow = 0;
    } else {
      slow++;
    }
  }
  return hi;
}

/* The step hook: records the grid, follows the roots over the step and stops at the first
 * instant at which an event fires. */
static int on_step(void *ctx, double t_old, double t, const double *y, const MxsDense *dense) {
  Run *R = (Run *)ctx;
  const OtEvents *E = R->E;
  const int n = R->n_y;
  R->h = t - t_old;
  /* the slope at t, for looks beyond it */
  R->back = fmin(fmax(window(R, t), 4.0 * DBL_EPSILON * fabs(t)), R->h);
  dense->at(t - R->back, R->x_back, dense->ctx);
  if (R->nr > 0) E->root.fn(n, t, (double *)y, R->r_t, R->p);
  double lo = t_old;
  int have_lo = 0;
  for (int guard = 0; guard <= 64 * (R->nr + 1); guard++) {
    double te = INFINITY;
    for (int r = 0; r < R->nr; r++) {
      const int e = E->root_event[r], s = R->rside[r], s1 = sgn(R->r_t[r]);
      if ((E->root_flags[r] & OT_ROOT_TIME) || s == 0 || s1 == s || isnan(R->r_t[r])) continue;
      if (!armed(R, e) && !cancellable(R, e)) continue;
      if (!have_lo) {
        dense->at(lo, R->x_mid, dense->ctx);
        E->root.fn(n, lo, R->x_mid, R->r_lo, R->p);
        have_lo = 1;
      }
      /* a value at lo that isn't on side s (rounding of the dense output): the change is there */
      const double tr = sgn(R->r_lo[r]) == s ? locate(R, r, s, lo, R->r_lo[r], t, R->r_t[r], dense)
                                             : nextafter(lo, INFINITY);
      te = fmin(te, fmin(tr, t));
    }
    if (!isfinite(te)) break;
    double *xe = R->x_hit;
    if (te == t)
      memcpy(xe, y, (size_t)n * sizeof(double));
    else
      dense->at(te, xe, dense->ctx);
    state_after(R, te, window(R, te), t, y, dense);
    /* the roots' signs from here on */
    E->root.fn(n, te, xe, R->r_mid, R->p);
    for (int r = 0; r < R->nr; r++) {
      if (E->root_flags[r] & OT_ROOT_TIME) continue;
      const int s = sgn(R->r_mid[r]);
      /* a 0 at the step's end stays undecided: the next step sees which way it goes */
      if (s != 0) R->rside[r] = s;
      else if (te != t) R->rside[r] = -R->rside[r];
    }
    look(R, te, xe, R->x_w);
    if (R->any_hit) {
      R->t_hit = te;
      if (R->rows && !R->rows->both && R->n_grid >= 0) {
        /* only the rows before the window: the others are the state's after the event */
        R->rc = rows_until(R, nextafter(te - window(R, te), -INFINITY), y, dense);
      } else if (R->rows && R->n_grid >= 0) {
        R->rc = rows_until(R, te, xe, dense);
      } else if (R->rows) {
        R->rc = row_push(R, te, xe, -1);
      }
      return 1;
    }
    if (te == t) break;
    lo = te;
    have_lo = 0;
  }
  for (int r = 0; r < R->nr; r++)
    if (!(E->root_flags[r] & OT_ROOT_TIME) && sgn(R->r_t[r]) != 0) R->rside[r] = sgn(R->r_t[r]);
  for (int e = 0; e < R->ne; e++) {
    if (R->tside[e] != 0) continue;
    E->trigger.fn(n, t, (double *)y, R->trig, R->p);
    for (int q = e; q < R->ne; q++)
      if (R->tside[q] == 0) R->tside[q] = sgn(R->trig[q]);
    break;
  }
  if (R->rows)
    R->rc = R->n_grid < 0 ? row_push(R, t, y, -1) : rows_until(R, t, y, dense);
  return R->rc != 0;
}

/* The sides at the current state; a value of exactly 0 takes the side it moves to. */
static void set_sides(Run *R) {
  const OtEvents *E = R->E;
  const int n = R->n_y;
  int zero = 0;
  if (R->nr > 0) E->root.fn(n, R->t, R->x, R->r_t, R->p);
  E->trigger.fn(n, R->t, R->x, R->trig, R->p);
  for (int r = 0; r < R->nr; r++) zero |= (R->rside[r] = sgn(R->r_t[r])) == 0;
  for (int e = 0; e < R->ne; e++) zero |= (R->tside[e] = sgn(R->trig[e])) == 0;
  if (!zero) return;
  /* a step along the RHS small enough that no variable moves by more than 1e-7 of itself */
  double *f = R->x_mid, d = 1e-7 * (1.0 + fabs(R->t));
  R->M->rhs(n, R->t, R->x, f, R->p);
  for (int i = 0; i < n; i++)
    if (f[i] != 0.0 && isfinite(f[i])) d = fmin(d, 1e-7 * (1.0 + fabs(R->x[i])) / fabs(f[i]));
  for (int i = 0; i < n; i++) R->x_w[i] = R->x[i] + (isfinite(f[i]) ? d * f[i] : 0.0);
  if (R->nr > 0) E->root.fn(n, R->t + d, R->x_w, R->r_t, R->p);
  E->trigger.fn(n, R->t + d, R->x_w, R->trig, R->p);
  for (int r = 0; r < R->nr; r++)
    if (R->rside[r] == 0) R->rside[r] = sgn(R->r_t[r]);
  for (int e = 0; e < R->ne; e++)
    if (R->tside[e] == 0) R->tside[e] = sgn(R->trig[e]);
}

/* The next stop after t + w: the end, a pending execution or a root affine in time. */
static double next_stop(Run *R, double t1, double w) {
  const OtEvents *E = R->E;
  double stop = t1;
  for (int i = 0; i < R->st->n_pending; i++)
    if (R->st->pend_fire[i] < stop) stop = R->st->pend_fire[i];
  int timed = 0;
  for (int r = 0; r < R->nr; r++)
    timed |= (E->root_flags[r] & OT_ROOT_TIME) &&
             (armed(R, E->root_event[r]) || cancellable(R, E->root_event[r]));
  if (!timed) return stop;
  /* g(s) = a + b s from two points, then corrected at its zero */
  const double d = fmax(1.0, fabs(t1 - R->t));
  E->root.fn(R->n_y, R->t, R->x, R->r_t, R->p);
  E->root.fn(R->n_y, R->t + d, R->x, R->r_lo, R->p);
  for (int r = 0; r < R->nr; r++) {
    const int e = E->root_event[r];
    if (!(E->root_flags[r] & OT_ROOT_TIME) || (!armed(R, e) && !cancellable(R, e))) continue;
    const double b = (R->r_lo[r] - R->r_t[r]) / d;
    double s = R->t - R->r_t[r] / b;
    if (!isfinite(s) || s <= R->t + w || s > t1 + fabs(d)) continue;
    for (int it = 0; it < 2; it++) {
      E->root.fn(R->n_y, s, R->x, R->r_mid, R->p);
      const double next = s - R->r_mid[r] / b;
      if (isfinite(next)) s = next;
    }
    if (s > R->t + w && s < stop) stop = s;
  }
  return stop;
}

/* ------------------------------------------------------------------ */
/* One instant                                                         */
/* ------------------------------------------------------------------ */
/* The events queued at one instant, each at most once at a time. */
typedef struct {
  int n;
  int *event;
  double *delay, *values; /* values: na per entry, computed when it was queued */
} Queue;

static void values_at(Run *R, double *delay, int e, double *values) {
  const OtEvents *E = R->E;
  if (E->flags[e] & OT_EV_DELAYED) {
    E->delay.fn(R->n_y, R->t, R->x, R->trig, R->p);
    *delay = R->trig[e];
  } else {
    *delay = 0.0;
  }
  if (R->na > 0) E->assign.fn(R->n_y, R->t, R->x, values, R->p);
}

static void enqueue(Run *R, Queue *Q, int e) {
  const int i = Q->n++;
  Q->event[i] = e;
  values_at(R, &Q->delay[i], e, Q->values + (size_t)i * R->na);
}

static void dequeue(Queue *Q, int i, int na) {
  Q->n--;
  for (int k = i; k < Q->n; k++) {
    Q->event[k] = Q->event[k + 1];
    Q->delay[k] = Q->delay[k + 1];
    memcpy(Q->values + (size_t)k * na, Q->values + (size_t)(k + 1) * na,
           (size_t)na * sizeof(double));
  }
}

/* Applies event e's values (its slots of an assign output). */
static int assign_values(Run *R, int e, const double *values) {
  const OtEvents *E = R->E;
  for (int k = E->assign_start[e]; k < E->assign_start[e + 1]; k++)
    if (!isfinite(values[k])) return OT_EVENT_VALUE;
  for (int k = E->assign_start[e]; k < E->assign_start[e + 1]; k++) {
    const int j = E->target[k];
    if (j < R->n_y) {
      R->x[j] = values[k];
    } else {
      R->st->p_set[j - R->n_y] = 1;
      R->st->p_value[j - R->n_y] = R->p[j - R->n_y] = values[k];
      R->snap = -1; /* later rows have these parameters */
    }
  }
  return 0;
}

/* The conditions now. An event that fired may sit a hair short of its exact condition: for it
 * the condition one window later counts. Where even that was false when it fired, the event
 * holds until an assignment moves its trigger back from the side it fired to. */
static void conditions(Run *R, const int *firing, int *now) {
  const OtEvents *E = R->E;
  int any = 0;
  E->condition(R->n_y, R->t, R->x, R->cond, R->p);
  for (int e = 0; e < R->ne; e++) {
    now[e] = R->cond[e] != 0.0;
    any |= firing[e];
  }
  if (!any) return;
  E->condition(R->n_y, R->t + window(R, R->t), R->x, R->cond, R->p);
  E->trigger.fn(R->n_y, R->t, R->x, R->trig, R->p);
  for (int e = 0; e < R->ne; e++)
    if (firing[e])
      now[e] = now[e] || R->cond[e] != 0.0 ||
               (R->cond0[e] == 0.0 && sgn(R->trig0[e]) != firing[e] && !(firing[e] * (R->trig[e] - R->trig0[e]) < 0.0));
}

/* The queue entry that runs next: highest priority, none last, then declaration order. */
static int next_queued(Run *R, const Queue *Q) {
  const OtEvents *E = R->E;
  if (E->priority) E->priority(R->n_y, R->t, R->x, R->trig, R->p);
  int best = 0;
  for (int i = 1; i < Q->n; i++) {
    const int a = Q->event[i], b = Q->event[best];
    const int pa = (E->flags[a] & OT_EV_PRIORITY) != 0, pb = (E->flags[b] & OT_EV_PRIORITY) != 0;
    if (pa != pb ? pa : pa && R->trig[a] != R->trig[b] ? R->trig[a] > R->trig[b] : a < b)
      best = i;
  }
  return best;
}

/* Executes everything at R->t: the pending executions due within the window, then the events in
 * firing and what they set off (events.h). *jumped: an assignment was applied. */
static int run_instant(Run *R, const int *firing, int *jumped) {
  const OtEvents *E = R->E;
  OtEventState *st = R->st;
  const int ne = R->ne, na = R->na;
  const double w = window(R, R->t);
  int rc = 0;
  Queue Q = {0, NULL, NULL, NULL};
  int *iw = (int *)malloc(nz(4 * ne) * sizeof(int));
  double *dw = (double *)malloc(nz(ne + ne * na + na) * sizeof(double));
  if (!iw || !dw) {
    rc = OT_NO_MEMORY;
    goto done;
  }
  int *cond0 = iw, *now = iw + ne, *prev = iw + 2 * ne;
  Q.event = iw + 3 * ne;
  Q.delay = dw;
  Q.values = dw + ne;
  double *vals = dw + ne + (size_t)ne * na;
  const double ignore = R->t + w;

  conditions(R, firing, cond0);
  /* 1. due executions. New ones can't join: only the queue below adds any. */
  for (;;) {
    int i = -1;
    for (int k = 0; k < st->n_pending; k++) {
      if (st->pend_fire[k] > R->t + w) continue;
      if (i < 0 || st->pend_fire[k] < st->pend_fire[i] ||
          (st->pend_fire[k] == st->pend_fire[i] &&
           (st->pend_trigger[k] < st->pend_trigger[i] ||
            (st->pend_trigger[k] == st->pend_trigger[i] &&
             st->pend_event[k] < st->pend_event[i]))))
        i = k;
    }
    if (i < 0) break;
    const int e = st->pend_event[i];
    if (na > 0) memcpy(vals, st->pend_values + (size_t)i * na, (size_t)na * sizeof(double));
    pending_remove(st, i);
    conditions(R, firing, now);
    if ((E->flags[e] & OT_EV_NOT_PERSISTENT) && !now[e]) continue;
    if (++st->n_executed - R->executed0 > OT_MAX_EVENTS) {
      rc = OT_EVENT_LIMIT;
      goto done;
    }
    if ((E->flags[e] & OT_EV_AT_EXECUTION) && na > 0)
      E->assign.fn(R->n_y, R->t, R->x, vals, R->p);
    if ((rc = assign_values(R, e, vals)) != 0) goto done;
    *jumped = 1;
  }
  /* 2. the events that fired, and those a due execution turned true (their trigger is past
   * zero when the integration restarts, so no root would report them) */
  conditions(R, firing, now);
  for (int e = 0; e < ne; e++)
    if (firing[e]) enqueue(R, &Q, e);
  for (int e = 0; e < ne; e++)
    if (!firing[e] && now[e] && !cond0[e] && armed(R, e)) enqueue(R, &Q, e);
  for (int e = 0; e < ne; e++) prev[e] = now[e] || firing[e];
  /* 3. by priority */
  for (int n_exec = 0; Q.n > 0; n_exec++) {
    if (mxs_interrupt) {
      rc = MXS_INTERRUPTED;
      goto done;
    }
    if (n_exec >= OT_MAX_INSTANT) {
      rc = OT_EVENT_CASCADE;
      goto done;
    }
    const int i = next_queued(R, &Q), e = Q.event[i], fl = E->flags[e];
    const double delay = Q.delay[i];
    if (na > 0) memcpy(vals, Q.values + (size_t)i * na, (size_t)na * sizeof(double));
    dequeue(&Q, i, na);
    if (fl & OT_EV_NOT_PERSISTENT) {
      conditions(R, firing, now);
      if (!now[e]) continue;
    }
    if (fl & OT_EV_ONCE) st->fired[e] = 1;
    st->ignore[e] = ignore;
    if (!isfinite(delay) || delay < 0.0) {
      rc = OT_EVENT_VALUE;
      goto done;
    }
    if (delay > 0.0 ? st->n_pending >= OT_MAX_EVENTS
                    : ++st->n_executed - R->executed0 > OT_MAX_EVENTS) {
      rc = OT_EVENT_LIMIT;
      goto done;
    }
    if (delay > 0.0) {
      if ((rc = pending_reserve(st, st->n_pending + 1)) != 0) goto done;
      const int k = st->n_pending++;
      st->pend_event[k] = e;
      st->pend_fire[k] = R->t + delay;
      st->pend_trigger[k] = R->t;
      if (na > 0)
        memcpy(st->pend_values + (size_t)k * na, vals, (size_t)na * sizeof(double));
      continue;
    }
    if ((fl & OT_EV_AT_EXECUTION) && na > 0) E->assign.fn(R->n_y, R->t, R->x, vals, R->p);
    if ((rc = assign_values(R, e, vals)) != 0) goto done;
    *jumped = 1;
    conditions(R, firing, now);
    for (int c = 0; c < ne; c++) {
      int at = -1;
      for (int k = 0; k < Q.n; k++)
        if (Q.event[k] == c) at = k;
      if (!prev[c] && now[c] && armed(R, c) && at < 0)
        enqueue(R, &Q, c);
      else if (prev[c] && !now[c] && (E->flags[c] & OT_EV_NOT_PERSISTENT) && at >= 0)
        dequeue(&Q, at, na);
    }
    memcpy(prev, now, (size_t)ne * sizeof(int));
  }
done:
  free(iw);
  free(dw);
  return rc;
}

/* A change of the state or parameters from triggers `before` to the ones now: where the value
 * differs, an early firing's crossing won't come any more. */
static void forget_ahead(Run *R, const double *before) {
  R->E->trigger.fn(R->n_y, R->t, R->x, R->trig, R->p);
  for (int e = 0; e < R->ne; e++)
    if (R->trig[e] != before[e]) R->st->ahead[e] = 0;
}

/* run_instant with its rows. */
static int fire(Run *R, const int *firing) {
  int rc, jumped = 0;
  R->E->trigger.fn(R->n_y, R->t, R->x, R->trig0, R->p);
  R->E->condition(R->n_y, R->t, R->x, R->cond0, R->p);
  R->E->condition(R->n_y, R->t + window(R, R->t), R->x, R->cond, R->p);
  for (int e = 0; e < R->ne; e++) R->cond0[e] = R->cond0[e] != 0.0 || R->cond[e] != 0.0;
  const int both = R->rows && (R->rows->both || R->n_grid < 0);
  if (both) {
    if ((rc = R->n_grid < 0 ? 0 : rows_until(R, R->t, R->x, NULL)) != 0) return rc;
  } else {
    rows_retract(R, R->t);
  }
  if ((rc = run_instant(R, firing, &jumped)) != 0) return rc;
  for (int e = 0; e < R->ne; e++)
    if (firing[e]) R->st->ahead[e] = sgn(R->trig0[e]) == -firing[e] ? firing[e] : 0;
  forget_ahead(R, R->trig0);
  if (both && jumped) {
    /* a row a hair before the event (a grid time on it) and this one share their time */
    const OtEventRows *r = R->rows;
    const double last = r->n > R->row0 ? r->t[r->n - 1] : -INFINITY;
    if ((rc = row_push(R, last >= R->t - window(R, R->t) ? last : R->t, R->x, -1)) != 0) return rc;
  }
  R->back = 0.0; /* the slope before doesn't hold after a jump */
  return R->rows && !both ? rows_until(R, R->t, R->x, NULL) : 0;
}

static int due_pending(const Run *R) {
  const double w = window(R, R->t);
  for (int i = 0; i < R->st->n_pending; i++)
    if (R->st->pend_fire[i] <= R->t + w) return 1;
  return 0;
}

/* The start: initial-time events, and events whose condition a change by the caller turned true. */
static int begin(Run *R) {
  const OtEvents *E = R->E;
  OtEventState *st = R->st;
  if (st->started) forget_ahead(R, st->trigger);
  E->condition(R->n_y, R->t, R->x, R->cond, R->p);
  int any = 0;
  for (int e = 0; e < R->ne; e++) {
    const int now = R->cond[e] != 0.0;
    const int fires = now && armed(R, e) &&
                      ((!st->t0_done && (E->flags[e] & OT_EV_INITIAL)) ||
                       (st->started && !st->cond[e]));
    R->hit[e] = !fires ? 0 : E->flags[e] & OT_EV_RISING ? 1 : -1;
    any |= fires;
  }
  /* a pending execution that change cancels */
  for (int i = st->n_pending - 1; i >= 0 && st->started; i--) {
    const int e = st->pend_event[i];
    if ((E->flags[e] & OT_EV_NOT_PERSISTENT) && st->cond[e] && R->cond[e] == 0.0)
      pending_remove(st, i);
  }
  st->t0_done = 1;
  return any ? fire(R, R->hit) : 0;
}

int ot_integrate_events(const OtModel *M, OtEventState *st, OtSolveFn solve, void *ctx,
                        double rtol, double t0, double t1, double *x, const double *p,
                        int n_grid, const double *grid, OtEventRows *rows) {
  const OtEvents *E = M->events;
  if (!E || E->n_events != st->n_events || !(t1 >= t0)) return OT_BAD_TREE;
  if (n_grid > 0 && (grid[0] < t0 || grid[n_grid - 1] > t1)) return OT_BAD_TREE;
  Run R;
  memset(&R, 0, sizeof R);
  R.M = M, R.E = E, R.st = st;
  R.n_y = M->n_y, R.n_pars = M->n_pars, R.ne = E->n_events, R.nr = E->n_roots, R.na = st->n_assign;
  R.rtol = rtol;
  R.executed0 = st->n_executed;
  R.t = t0, R.x = x;
  R.rows = rows, R.n_grid = n_grid, R.grid = grid, R.snap = -1, R.row0 = rows ? rows->n : 0;
  const int n = R.n_y, ne = R.ne, nr = R.nr;
  double *d = (double *)calloc(nz(R.n_pars + 4 * n + 3 * nr + 5 * ne), sizeof(double));
  int *iw = (int *)calloc(nz(nr + 2 * ne), sizeof(int));
  int rc = 0;
  if (!d || !iw) {
    rc = OT_NO_MEMORY;
    goto done;
  }
  R.p = d;
  R.x_back = R.p + R.n_pars;
  R.x_hit = R.x_back + n;
  R.x_w = R.x_hit + n;
  R.x_mid = R.x_w + n;
  R.r_t = R.x_mid + n;
  R.r_lo = R.r_t + nr;
  R.r_mid = R.r_lo + nr;
  R.trig = R.r_mid + nr;
  R.trig_w = R.trig + ne;
  R.cond = R.trig_w + ne;
  R.trig0 = R.cond + ne;
  R.cond0 = R.trig0 + ne;
  R.rside = iw;
  R.tside = R.rside + nr;
  R.hit = R.tside + ne;
  ot_event_state_params(st, p, R.p);

  if (rows && n_grid < 0 && (rc = row_push(&R, t0, x, -1)) != 0) goto done;
  if ((rc = begin(&R)) != 0) goto done;
  set_sides(&R);
  int from_solve = 0; /* the state is a solve's end, so x_back holds its slope */
  for (;;) {
    if (mxs_interrupt) {
      rc = MXS_INTERRUPTED;
      goto done;
    }
    /* what happens within the window from here */
    const double w = window(&R, R.t);
    if (from_solve)
      state_after(&R, R.t, w, R.t, x, NULL);
    else
      memcpy(R.x_w, x, (size_t)n * sizeof(double));
    look(&R, R.t, x, R.x_w);
    from_solve = 0;
    if (R.any_hit || due_pending(&R)) {
      if ((rc = fire(&R, R.hit)) != 0) goto done;
      set_sides(&R);
      continue;
    }
    if (rows && n_grid >= 0 && (rc = rows_until(&R, R.t, x, NULL)) != 0) goto done;
    /* a solver can't step over a rest of a few ulps */
    if (t1 - R.t <= 100.0 * DBL_EPSILON * fmax(fabs(R.t), fabs(t1))) break;
    double stop = next_stop(&R, t1, w);
    if (t1 - stop <= 100.0 * DBL_EPSILON * fabs(t1)) stop = t1;
    set_step_hook(on_step, &R);
    const int code = solve(ctx, R.t, stop, x, R.p);
    set_step_hook(NULL, NULL);
    if (R.rc != 0) {
      rc = R.rc;
      goto done;
    }
    if (code < 0) {
      rc = code;
      goto done;
    }
    if (code == MXS_HOOK_STOP) {
      R.t = R.t_hit;
      memcpy(x, R.x_hit, (size_t)n * sizeof(double));
      if ((rc = fire(&R, R.hit)) != 0) goto done;
      set_sides(&R);
    } else {
      R.t = stop;
      from_solve = 1;
    }
  }
  /* the end: rows left within the last window, and the conditions the next one starts from */
  if (rows && n_grid >= 0 && (rc = rows_until(&R, INFINITY, x, NULL)) != 0) goto done;
  E->condition(n, t1, x, R.cond, R.p);
  for (int e = 0; e < ne; e++) {
    /* an event that fired a hair short of its condition counts as true */
    const int true_side = E->flags[e] & OT_EV_RISING ? 1 : -1;
    st->cond[e] = R.cond[e] != 0.0 ||
                  (st->ignore[e] >= t1 && (R.tside[e] == true_side || st->ahead[e] == true_side));
  }
  E->trigger.fn(n, t1, x, st->trigger, R.p);
  st->started = 1;
done:
  set_step_hook(NULL, NULL);
  free(d);
  free(iw);
  return rc;
}
