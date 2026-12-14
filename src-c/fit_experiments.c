/*
 * fit_experiments.c — see fit_experiments.h.
 */
#include "fit_experiments.h"

#include "op_tree.h"

#include <math.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>

/* ------------------------------------------------------------------ */
/* Exported from radau5_wrapper.c — called directly, in-process.      */
/* ------------------------------------------------------------------ */
extern void set_model_fn_ptr(ModelFn fn);
extern void init_output(int capacity, int dim);
extern void set_output_grid(const double *t, int n);
extern void free_output(void);
extern int get_out_n(void);
extern double *get_out_t(void);
extern double *get_out_y(void);
extern int run_radau5_fit(int n, double t_start, double t_end, double *y, double *rpar,
                       double rtol, double atol, double h_init, int nmax);
extern int run_dop853(int n, double t_start, double t_end, double *y, double *rpar,
                       double rtol, double atol, double h_init, int nmax);
extern int run_dopri5(int n, double t_start, double t_end, double *y, double *rpar,
                       double rtol, double atol, double h_init, int nmax);
extern int run_lsoda(int n, double t_start, double t_end, double *y, double *rpar,
                       double rtol, double atol, double h_init, int nmax);
extern void eval_rhs(int n, double t, double *y, double *dydt, double *pars);
/* cvodes_wrapper.c */
extern int run_cvode(int n, double t_start, double t_end, double *y, double *rpar, double rtol,
                     double atol, double h_init, int nmax, int adams);
extern int run_cvode_sens(int n_y, int n_s, ModelFn f, ModelFn jac, ModelFn aug, int ism,
                          int adams, double t_start, double t_end, double *y_aug, double *rpar,
                          double rtol, double atol, double h_init, int nmax, double *stats);
/* The sensitivity corrector of SOLVER_CVODE_*'s augmented walks: CVS_SIMULTANEOUS (1) of
 * cvodes_wrapper.h. Benchmarked against staggered (MxlPy #233, 2026-12-08: n in {2,20,100} x
 * m in {2,10,50,200}): as fast natively, and staggered stalled on a stiff case simultaneous solves. */
#define FIT_CVODE_ISM 1

DerivedFn g_derived_fn = NULL;
DerivedFn g_derived_grad_fn = NULL;

void set_derived_fn(intptr_t table_idx) { g_derived_fn = (DerivedFn)(intptr_t)table_idx; }
void set_derived_grad_fn(intptr_t table_idx) {
  g_derived_grad_fn = (DerivedFn)(intptr_t)table_idx;
}

void exp_problem_free(ExpProblem *P) {
  free(P->y0);
  free(P->target_kind);
  free(P->target_index);
  free(P->target_scale);
  free(P->ovr_idx);
  free(P->exp_kind);
  free(P->exp_n_seg);
  free(P->exp_seg_off);
  free(P->exp_n_points);
  free(P->exp_pt_off);
  free(P->seg_t_end);
  free(P->seg_ovr);
  free(P->data_t);
  free(P->data_y);
  free(P->ot_start);
  free(P->ot_count);
  free(P->ot_code);
  free(P->ot_iarg);
  free(P->ot_darg);
  free(P->ot_seg);
  free(P->ot_iargs);
  free(P->ot_dargs);
  memset(P, 0, sizeof(*P));
}

/* ------------------------------------------------------------------ */
/* Lowering onto op trees (op_tree.h)                                  */
/* ------------------------------------------------------------------ */
/* One pass counts (P->ot_* NULL), the second writes. */
typedef struct {
  ExpProblem *P;
  int n_ops, n_iargs, n_dargs;
  int write;
} Lower;

static void emit_op(Lower *L, int code, int seg) {
  if (L->write) {
    L->P->ot_code[L->n_ops] = code;
    L->P->ot_iarg[L->n_ops] = L->n_iargs;
    L->P->ot_darg[L->n_ops] = L->n_dargs;
    L->P->ot_seg[L->n_ops] = seg;
  }
  L->n_ops++;
}
static void emit_i(Lower *L, int v) {
  if (L->write) L->P->ot_iargs[L->n_iargs] = v;
  L->n_iargs++;
}
static void emit_d(Lower *L, double v) {
  if (L->write) L->P->ot_dargs[L->n_dargs] = v;
  L->n_dargs++;
}

/* The overrides of global segment seg: an OT_SET of constants (none if all NaN). */
static void emit_overrides(Lower *L, int seg) {
  const ExpProblem *P = L->P;
  const double *ovr = P->seg_ovr + (size_t)seg * P->n_ovr;
  int n = 0;
  for (int i = 0; i < P->n_ovr; i++) n += !isnan(ovr[i]);
  if (n == 0) return;
  emit_op(L, OT_SET, seg);
  emit_i(L, -1); /* pre_fn */
  emit_i(L, -1); /* post_fn */
  emit_i(L, 0);  /* fp */
  emit_i(L, 0);  /* fx */
  emit_i(L, n);  /* cp */
  for (int i = 0; i < P->n_ovr; i++)
    if (!isnan(ovr[i])) emit_i(L, P->ovr_idx[i]);
  emit_i(L, 0); /* cx */
  emit_i(L, 0); /* qp */
  emit_i(L, 0); /* qx */
  for (int i = 0; i < P->n_ovr; i++)
    if (!isnan(ovr[i])) emit_d(L, ovr[i]);
}

static void lower_experiment(Lower *L, int e) {
  const ExpProblem *P = L->P;
  const int n_e = P->exp_n_points[e];
  const double *t_data = P->data_t + P->exp_pt_off[e];
  if (L->write) L->P->ot_start[e] = L->n_ops;
  const int first = L->n_ops;
  if (P->exp_kind[e] == EXP_STEADY_STATE) {
    const int seg = P->exp_seg_off[e];
    emit_op(L, OT_RESTART, seg);
    emit_overrides(L, seg);
    emit_op(L, OT_STEADY, seg);
    emit_i(L, OT_SS_RHS);
    emit_i(L, 0); /* rel_norm */
    emit_i(L, OT_SS_SENS_INTEGRATE);
    emit_i(L, n_e); /* every point gets the steady state, */
    emit_i(L, 1);   /* at T* */
    emit_d(L, P->ss_tol);
    emit_d(L, P->ss_t_max);
    emit_op(L, OT_EMIT, seg);
    emit_d(L, NAN);
  } else if (n_e > 0) {
    /* Each segment's overrides apply to the trial parameters, not to the previous
     * segment's: PUSH the trial values once, POP + PUSH them back before each segment. */
    emit_op(L, OT_RESTART, -1);
    emit_op(L, OT_PUSH, -1);
    int j = 0;
    for (int g = 0; g < P->exp_n_seg[e] && j < n_e; g++) {
      const int seg = P->exp_seg_off[e] + g;
      const double t_end = P->seg_t_end[seg];
      if (g > 0) {
        emit_op(L, OT_POP, seg);
        emit_op(L, OT_PUSH, seg);
      }
      emit_overrides(L, seg);
      int k = j;
      while (k < n_e && t_data[k] <= t_end) k++;
      emit_op(L, OT_INTEGRATE, seg);
      emit_i(L, k - j);
      emit_d(L, t_end);
      for (; j < k; j++) emit_d(L, t_data[j]);
    }
    emit_op(L, OT_POP, -1);
    emit_op(L, OT_EMIT, -1);
    emit_d(L, NAN);
  }
  if (L->write) L->P->ot_count[e] = L->n_ops - first;
}

static int lower(ExpProblem *P) {
  Lower L = {P, 0, 0, 0, 0};
  for (int e = 0; e < P->n_exp; e++) lower_experiment(&L, e);
  const size_t no = (size_t)(L.n_ops > 0 ? L.n_ops : 1);
  P->ot_start = (int *)malloc((size_t)(P->n_exp > 0 ? P->n_exp : 1) * sizeof(int));
  P->ot_count = (int *)malloc((size_t)(P->n_exp > 0 ? P->n_exp : 1) * sizeof(int));
  P->ot_code = (int *)malloc(no * sizeof(int));
  P->ot_iarg = (int *)malloc(no * sizeof(int));
  P->ot_darg = (int *)malloc(no * sizeof(int));
  P->ot_seg = (int *)malloc(no * sizeof(int));
  P->ot_iargs = (int *)malloc((size_t)(L.n_iargs > 0 ? L.n_iargs : 1) * sizeof(int));
  P->ot_dargs = (double *)malloc((size_t)(L.n_dargs > 0 ? L.n_dargs : 1) * sizeof(double));
  if (!P->ot_start || !P->ot_count || !P->ot_code || !P->ot_iarg || !P->ot_darg || !P->ot_seg ||
      !P->ot_iargs || !P->ot_dargs)
    return -1;
  P->ot_n_ops = L.n_ops;
  P->ot_n_iargs = L.n_iargs;
  P->ot_n_dargs = L.n_dargs;
  Lower W = {P, 0, 0, 0, 1};
  for (int e = 0; e < P->n_exp; e++) lower_experiment(&W, e);
  return 0;
}

int exp_problem_init(ExpProblem *P, int n_y, const double *y0, int n_pars, int n_targets,
                     const int *target_kind, const int *target_index,
                     const double *target_scale, int n_derived, int n_ovr, const int *ovr_idx,
                     int n_exp, const int *exp_kind, const int *exp_n_seg,
                     const int *exp_n_points, int n_seg_total, const double *seg_t_end,
                     const double *seg_ovr, int n_points, const double *data_t,
                     const double *data_y, int solver_id, double rtol, double atol,
                     double ss_tol, double ss_t_max) {
  memset(P, 0, sizeof(*P));

#define ALLOC_COPY(field, src, count, type)                          \
  do {                                                               \
    size_t bytes_ = (size_t)(count) * sizeof(type);                  \
    P->field = (type *)malloc(bytes_ > 0 ? bytes_ : 1);              \
    if (!P->field) {                                                 \
      exp_problem_free(P);                                           \
      return -1;                                                     \
    }                                                                \
    if ((src) && bytes_ > 0) memcpy(P->field, (src), bytes_);         \
  } while (0)

  ALLOC_COPY(y0, y0, n_y, double);
  ALLOC_COPY(target_kind, target_kind, n_targets, int);
  ALLOC_COPY(target_index, target_index, n_targets, int);
  ALLOC_COPY(target_scale, target_scale, n_targets, double);
  ALLOC_COPY(ovr_idx, ovr_idx, n_ovr, int);
  ALLOC_COPY(exp_kind, exp_kind, n_exp, int);
  ALLOC_COPY(exp_n_seg, exp_n_seg, n_exp, int);
  ALLOC_COPY(exp_n_points, exp_n_points, n_exp, int);
  ALLOC_COPY(exp_seg_off, NULL, n_exp, int);
  ALLOC_COPY(exp_pt_off, NULL, n_exp, int);
  ALLOC_COPY(seg_t_end, seg_t_end, n_seg_total, double);
  ALLOC_COPY(seg_ovr, seg_ovr, (size_t)n_seg_total * n_ovr, double);
  ALLOC_COPY(data_t, data_t, n_points, double);
  ALLOC_COPY(data_y, data_y, (size_t)n_targets * n_points, double);
#undef ALLOC_COPY

  P->n_y = n_y;
  P->n_pars = n_pars;
  P->n_targets = n_targets;
  P->n_derived = n_derived;
  P->n_ovr = n_ovr;
  P->n_exp = n_exp;
  P->n_seg_total = n_seg_total;
  P->n_points = n_points;
  P->solver_id = solver_id;
  P->rtol = rtol;
  P->atol = atol;
  P->ss_tol = ss_tol;
  P->ss_t_max = ss_t_max;

  /* Every target must index an existing state or derived output and have a finite, nonzero
   * scale (it divides the residual); every override must name a parameter. */
  for (int k = 0; k < n_targets; k++) {
    const int bound = target_kind[k] == TARGET_STATE ? n_y : n_derived;
    if (target_index[k] < 0 || target_index[k] >= bound || !isfinite(target_scale[k]) ||
        target_scale[k] == 0.0) {
      exp_problem_free(P);
      return -3;
    }
  }
  for (int i = 0; i < n_ovr; i++) {
    if (ovr_idx[i] < 0 || ovr_idx[i] >= n_pars) {
      exp_problem_free(P);
      return -3;
    }
  }

  int seg_off = 0, pt_off = 0;
  for (int e = 0; e < n_exp; e++) {
    P->exp_seg_off[e] = seg_off;
    P->exp_pt_off[e] = pt_off;
    if (exp_n_seg[e] < 1 || (exp_kind[e] == EXP_STEADY_STATE && exp_n_seg[e] != 1)) {
      exp_problem_free(P);
      return -3;
    }
    seg_off += exp_n_seg[e];
    pt_off += exp_n_points[e];
    if (seg_off > n_seg_total || pt_off > n_points) {
      exp_problem_free(P);
      return -3;
    }
    if (exp_kind[e] == EXP_TIME_COURSE && exp_n_points[e] > 0 &&
        data_t[pt_off - 1] > seg_t_end[seg_off - 1]) {
      exp_problem_free(P);
      return -3;
    }
  }
  if (seg_off != n_seg_total || pt_off != n_points) {
    exp_problem_free(P);
    return -3;
  }
  if (lower(P) != 0) {
    exp_problem_free(P);
    return -1;
  }
  return 0;
}

int exp_check_fit_idx(const ExpProblem *P, int n_fit, const int *fit_idx) {
  for (int i = 0; i < n_fit; i++) {
    if (fit_idx[i] < 0 || fit_idx[i] >= P->n_pars) return -6;
    for (int j = 0; j < i; j++)
      if (fit_idx[j] == fit_idx[i]) return -6;
  }
  return 0;
}

int exp_overrides_fitted(const ExpProblem *P, int n_fit, const int *fit_idx) {
  for (int i = 0; i < P->n_ovr; i++) {
    int fitted = 0;
    for (int c = 0; c < n_fit; c++) fitted |= fit_idx[c] == P->ovr_idx[i];
    if (!fitted) continue;
    for (int seg = 0; seg < P->n_seg_total; seg++) {
      if (!isnan(P->seg_ovr[(size_t)seg * P->n_ovr + i])) return 1;
    }
  }
  return 0;
}

void exp_apply_overrides(const ExpProblem *P, int seg, const double *pars_trial,
                         double *pars_seg) {
  memcpy(pars_seg, pars_trial, (size_t)P->n_pars * sizeof(double));
  const double *ovr = P->seg_ovr + (size_t)seg * P->n_ovr;
  for (int i = 0; i < P->n_ovr; i++) {
    if (!isnan(ovr[i])) pars_seg[P->ovr_idx[i]] = ovr[i];
  }
}

double exp_seg_start(const ExpProblem *P, int e, int seg) {
  return seg == P->exp_seg_off[e] ? 0.0 : P->seg_t_end[seg - 1];
}

/* C port of wasmWorker.ts's resampleUniform, generalized from uniform to
 * arbitrary (still ascending) query times. */
void exp_interp_at(int n, int out_n, const double *out_t, const double *out_y, double t,
                   double *y_out) {
  if (out_n <= 0) {
    memset(y_out, 0, (size_t)n * sizeof(double));
    return;
  }
  if (out_n == 1 || t <= out_t[0]) {
    memcpy(y_out, out_y, (size_t)n * sizeof(double));
    return;
  }
  if (t >= out_t[out_n - 1]) {
    memcpy(y_out, out_y + (size_t)(out_n - 1) * n, (size_t)n * sizeof(double));
    return;
  }
  int lo = 0, hi = out_n - 1;
  while (hi - lo > 1) {
    int mid = (lo + hi) >> 1;
    if (out_t[mid] <= t)
      lo = mid;
    else
      hi = mid;
  }
  double t_lo = out_t[lo], t_hi = out_t[hi];
  double alpha = (t_hi > t_lo) ? (t - t_lo) / (t_hi - t_lo) : 0.0;
  const double *y_lo = out_y + (size_t)lo * n;
  const double *y_hi = out_y + (size_t)hi * n;
  for (int i = 0; i < n; i++) y_out[i] = y_lo[i] + alpha * (y_hi[i] - y_lo[i]);
}

int exp_integrate(const ExpProblem *P, ModelFn fn, int n, double t0, double t1, double *y,
                  double *pars) {
  set_model_fn_ptr(fn);
  switch (P->solver_id) {
    case SOLVER_DOP853:
      return run_dop853(n, t0, t1, y, pars, P->rtol, P->atol, 0.0, 500000);
    case SOLVER_DOPRI5:
      return run_dopri5(n, t0, t1, y, pars, P->rtol, P->atol, 0.0, 500000);
    case SOLVER_LSODA:
      return run_lsoda(n, t0, t1, y, pars, P->rtol, P->atol, 0.0, 500000);
    case SOLVER_CVODE_BDF:
    case SOLVER_CVODE_ADAMS: {
      const int adams = P->solver_id == SOLVER_CVODE_ADAMS;
      if (P->plain_fn && P->n_y > 0 && n > P->n_y && n % P->n_y == 0) {
        return run_cvode_sens(P->n_y, n / P->n_y - 1, P->plain_fn, NULL, fn, FIT_CVODE_ISM, adams,
                              t0, t1, y, pars, P->rtol, P->atol, 0.0, 500000, NULL);
      }
      return run_cvode(n, t0, t1, y, pars, P->rtol, P->atol, 0.0, 500000, adams);
    }
    default:
      return run_radau5_fit(n, t0, t1, y, pars, P->rtol, P->atol, 0.0, 500000);
  }
}

/* ------------------------------------------------------------------ */
/* exp_walk: the experiment's op tree on the executor                  */
/* ------------------------------------------------------------------ */
typedef struct {
  const ExpProblem *P;
  int e, j, n;
  ExpPointFn on_point;
  ExpTrajFn on_traj;
  void *ctx;
  double *y;      /* the caller's state, overwritten with the final one */
  double *packed; /* [x, S] of a row */
  double t_final;
  int status; /* the node's */
} WalkCtx;

static int walk_row(void *vctx, int node, int op, double t_out, double t_local, const double *x,
                    const double *S, const double *p, const double *Pm) {
  (void)node, (void)t_out, (void)Pm;
  WalkCtx *w = (WalkCtx *)vctx;
  const int n_y = w->P->n_y;
  memcpy(w->packed, x, (size_t)n_y * sizeof(double));
  if (w->n > n_y) memcpy(w->packed + n_y, S, (size_t)(w->n - n_y) * sizeof(double));
  w->on_point(w->ctx, w->e, w->P->ot_seg[op], w->j++, t_local, w->packed, p);
  return 0;
}

static int walk_traj(void *vctx, int node, int op, const double *p, int out_n, const double *out_t,
                     const double *out_y) {
  (void)node;
  WalkCtx *w = (WalkCtx *)vctx;
  return w->on_traj(w->ctx, w->e, w->P->ot_seg[op], p, out_n, out_t, out_y) != 0;
}

static int walk_done(void *vctx, int node, int status, const OtState *st) {
  (void)node;
  WalkCtx *w = (WalkCtx *)vctx;
  w->status = status;
  if (status == OT_OK && st) {
    const int n_y = w->P->n_y;
    memcpy(w->y, st->x, (size_t)n_y * sizeof(double));
    if (w->n > n_y) memcpy(w->y + n_y, st->S, (size_t)(w->n - n_y) * sizeof(double));
    w->t_final = st->clock;
  }
  return 0;
}

int exp_walk(const ExpProblem *P, int e, ModelFn fn, int n, double *y,
             const double *pars_trial, ExpPointFn on_point, ExpTrajFn on_traj, void *ctx,
             double *t_final) {
  const int n_y = P->n_y;
  const int n_wrt = n > n_y && n_y > 0 ? n / n_y - 1 : 0;
  if (n_wrt > 0 && (n != n_y * (1 + n_wrt) || n_wrt != P->n_fit || !P->fit_idx || !P->plain_fn))
    return OT_UNSUPPORTED;
  OtModel M;
  memset(&M, 0, sizeof M);
  M.n_y = n_y;
  M.n_pars = P->n_pars;
  M.rhs = n_wrt > 0 ? P->plain_fn : fn;
  if (n_wrt > 0) {
    /* overrides never touch a fitted parameter (the drivers' init refuses that), so dp/dθ
     * stays the identity and the augmented RHS integrates S directly */
    M.n_dir_p = n_wrt;
    M.dir_par = P->fit_idx;
    M.aug_direct = fn;
  }
  const int parent = -1, model = 0, flags = OT_NODE_RECORD | OT_NODE_CHECKPOINT;
  OtTree T = {1, &parent, &model, &flags, &P->ot_start[e], &P->ot_count[e], P->ot_n_ops,
              P->ot_code, NULL, NULL, P->ot_iarg, P->ot_darg, P->ot_n_iargs, P->ot_iargs,
              P->ot_n_dargs, P->ot_dargs};
  double *Pm = n_wrt > 0 ? (double *)calloc((size_t)n_wrt * (size_t)P->n_pars, sizeof(double)) : NULL;
  double *packed = (double *)malloc((size_t)(n > 0 ? n : 1) * sizeof(double));
  double *p0 = (double *)malloc((size_t)(P->n_pars > 0 ? P->n_pars : 1) * sizeof(double));
  if ((n_wrt > 0 && !Pm) || !packed || !p0) {
    free(Pm);
    free(packed);
    free(p0);
    return EXP_NO_MEMORY;
  }
  for (int r = 0; r < n_wrt; r++) Pm[(size_t)r * P->n_pars + P->fit_idx[r]] = 1.0;
  memcpy(p0, pars_trial, (size_t)P->n_pars * sizeof(double));
  OtState root = {y, p0, n_wrt > 0 ? y + n_y : NULL, Pm, 0.0, 0.0};
  OtStart start = {1, &root};
  OtOptions opt = {P->solver_id, P->rtol, P->atol, 500000, n_wrt, 0.0};
  WalkCtx w = {P, e, 0, n, on_point, on_traj, ctx, y, packed, 0.0, OT_OK};
  OtSink sink = {&w, walk_row, walk_done, on_traj ? walk_traj : NULL};
  int rc = ot_run(&M, 1, &T, &start, &opt, &sink);
  free(Pm);
  free(packed);
  free(p0);
  if (rc > 0) return EXP_NO_MEMORY; /* on_traj aborted */
  if (rc < 0) return rc;
  if (t_final) *t_final = w.t_final;
  return w.status;
}

/* ------------------------------------------------------------------ */
/* exp_residuals                                                       */
/* ------------------------------------------------------------------ */
typedef struct {
  const ExpProblem *P;
  double *fvec;
  double *model_out;
  double *derived_out;
  int nonfinite; /* a model value behind a non-NaN observation isn't finite */
} ResidualCtx;

static void residual_point(void *vctx, int e, int seg, int j, double t, const double *y,
                           const double *pars_seg) {
  (void)seg;
  ResidualCtx *c = (ResidualCtx *)vctx;
  const ExpProblem *P = c->P;
  if (P->n_derived > 0) g_derived_fn(P->n_y, t, (double *)y, c->derived_out, (double *)pars_seg);
  for (int k = 0; k < P->n_targets; k++) {
    double model_v = P->target_kind[k] == TARGET_STATE ? y[P->target_index[k]]
                                                        : c->derived_out[P->target_index[k]];
    size_t idx = exp_index(P, e, k, j);
    double data_v = P->data_y[idx];
    /* A non-finite model value (e.g. a derived target at log(0)) fails the experiment
     * like a failed integration: NaN or Inf in fvec would break lmdif's / lmder's QR. */
    const int bad = !isnan(data_v) && !isfinite(model_v);
    c->fvec[idx] = isnan(data_v) || bad ? 0.0 : (model_v - data_v) / P->target_scale[k];
    c->nonfinite |= bad;
    if (c->model_out) c->model_out[idx] = model_v;
  }
}

int exp_residuals(const ExpProblem *P, ModelFn fn, const double *pars_trial, double *fvec,
                  double *model_out, int *failed) {
  ResidualCtx c = {P, fvec, model_out, NULL, 0};
  double *y = (double *)malloc((size_t)(P->n_y > 0 ? P->n_y : 1) * sizeof(double));
  if (P->n_derived > 0) c.derived_out = (double *)malloc((size_t)P->n_derived * sizeof(double));
  if (!y || (P->n_derived > 0 && !c.derived_out)) {
    free(y);
    free(c.derived_out);
    return -1;
  }
  int rc = 0;
  if (failed) *failed = -1;
  for (int e = 0; e < P->n_exp; e++) {
    memcpy(y, P->y0, (size_t)P->n_y * sizeof(double));
    c.nonfinite = 0;
    int ok = exp_walk(P, e, fn, P->n_y, y, pars_trial, residual_point, NULL, &c, NULL);
    if (ok == EXP_NO_MEMORY) {
      rc = -1;
      break;
    }
    if (ok < 0 || c.nonfinite) {
      for (int k = 0; k < P->n_targets; k++) {
        for (int j = 0; j < P->exp_n_points[e]; j++) {
          size_t idx = exp_index(P, e, k, j);
          fvec[idx] = 0.0;
          if (model_out && ok < 0) model_out[idx] = NAN;
        }
      }
      if (failed && *failed < 0) *failed = e;
    }
  }
  free(y);
  free(c.derived_out);
  return rc;
}

/* ------------------------------------------------------------------ */
/* Rejected steps                                                      */
/* ------------------------------------------------------------------ */
void exp_rejection_init(ExpRejection *r) {
  r->infeasible_value = 1e5;
  r->consecutive = 0;
  r->failed_exp = -1;
}

int exp_rejection_apply(ExpRejection *r, int m, double *fvec, int failed, int infeasible) {
  if (failed < 0 && !infeasible) {
    double big = 1.0;
    int finite = 1;
    for (int k = 0; k < m; k++) {
      if (!isfinite(fvec[k]))
        finite = 0;
      else if (fabs(fvec[k]) > big)
        big = fabs(fvec[k]);
    }
    if (finite) {
      if (1e3 * big > r->infeasible_value) r->infeasible_value = 1e3 * big;
      r->consecutive = 0;
      return 0;
    }
    /* exp_residuals never writes a non-finite residual; a prior row could */
  }
  for (int k = 0; k < m; k++) fvec[k] = r->infeasible_value;
  if (failed >= 0) {
    r->failed_exp = failed;
    if (++r->consecutive >= EXP_MAX_REJECTED) return EXP_EVAL_FAILED;
  }
  return 0;
}
