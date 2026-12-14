/*
 * op_tree.c — see op_tree.h and docs/design/op-tree.md.
 */
#include "op_tree.h"

#include <float.h>
#include <math.h>
#include <stdlib.h>
#include <string.h>

#include "finite_jacobian.h"

/* radau5_wrapper.c / solver_common.c / cvodes_wrapper.c, called in-process. */
extern void set_model_fn_ptr(ModelFn fn);
extern void init_output(int capacity, int dim);
extern void set_output_grid(const double *t, int n);
extern void free_output(void);
extern int get_out_n(void);
extern double *get_out_t(void);
extern double *get_out_y(void);
extern int run_radau5_fit(int n, double t_start, double t_end, double *y, double *rpar, double rtol,
                          double atol, double h_init, int nmax);
extern int run_dop853(int n, double t_start, double t_end, double *y, double *rpar, double rtol,
                      double atol, double h_init, int nmax);
extern int run_dopri5(int n, double t_start, double t_end, double *y, double *rpar, double rtol,
                      double atol, double h_init, int nmax);
extern int run_lsoda(int n, double t_start, double t_end, double *y, double *rpar, double rtol,
                     double atol, double h_init, int nmax);
extern int run_cvode(int n, double t_start, double t_end, double *y, double *rpar, double rtol,
                     double atol, double h_init, int nmax, int adams);
extern int run_cvode_sens(int n_y, int n_s, ModelFn f, ModelFn jac, ModelFn aug, int ism,
                          int adams, double t_start, double t_end, double *y_aug, double *rpar,
                          double rtol, double atol, double h_init, int nmax, double *stats);

/* CVS_SIMULTANEOUS, as fit_experiments.c's FIT_CVODE_ISM. */
#define OT_CVODE_ISM 1
#define OT_DEFAULT_NMAX 500000
#define OT_SS_MAX_WINDOWS 1000
#define OT_SS_DEFAULT_WINDOW 100.0

static size_t nz(int n) { return (size_t)(n > 0 ? n : 1); }

/* ------------------------------------------------------------------ */
/* Checks                                                              */
/* ------------------------------------------------------------------ */

/* Reads the SET layout at iargs + off; fills the counts / index pointers. 0 or -1. */
typedef struct {
  int pre_fn, post_fn;
  int n_fp, n_fx, n_cp, n_cx, n_qp, n_qx;
  const int *fp, *fx, *cp, *cx, *qp, *qx;
  int len; /* iargs used */
} SetLayout;

static int set_layout(const OtTree *T, int off, SetLayout *L) {
  const int *a = T->iargs;
  int i = off, end = T->n_iargs;
#define TAKE(dst)              \
  do {                         \
    if (i >= end) return -1;   \
    (dst) = a[i++];            \
  } while (0)
#define LIST(count, ptr)                             \
  do {                                               \
    TAKE(count);                                     \
    if ((count) < 0 || (count) > end - i) return -1; \
    (ptr) = a + i;                                   \
    i += (count);                                    \
  } while (0)
  TAKE(L->pre_fn);
  TAKE(L->post_fn);
  LIST(L->n_fp, L->fp);
  LIST(L->n_fx, L->fx);
  LIST(L->n_cp, L->cp);
  LIST(L->n_cx, L->cx);
  LIST(L->n_qp, L->qp);
  LIST(L->n_qx, L->qx);
#undef TAKE
#undef LIST
  L->len = i - off;
  return 0;
}

static int idx_ok(int n, const int *idx, int bound) {
  for (int k = 0; k < n; k++)
    if (idx[k] < 0 || idx[k] >= bound) return 0;
  return 1;
}

static int check_op(const OtModel *M, const OtTree *T, const OtOptions *opt, int o) {
  const int code = T->op_code[o];
  const int ia = T->op_iarg[o], da = T->op_darg[o];
  if ((T->op_flags && T->op_flags[o] != 0) || (T->op_tau && T->op_tau[o] != -1))
    return OT_UNSUPPORTED;
  if (code < 0 || code >= OT_N_OPS) return OT_BAD_TREE;
  if (ia < 0 || ia > T->n_iargs || da < 0 || da > T->n_dargs) return OT_BAD_TREE;
  switch (code) {
    case OT_SET: {
      SetLayout L;
      if (set_layout(T, ia, &L) != 0) return OT_BAD_TREE;
      if (L.n_fp + L.n_fx > 0 && L.pre_fn < 0) return OT_BAD_TREE;
      if (L.n_fp + L.n_fx > M->n_y + M->n_pars || L.n_qp + L.n_qx > M->n_y + M->n_pars)
        return OT_BAD_TREE;
      if (L.n_qp + L.n_qx > 0 && L.post_fn < 0) return OT_BAD_TREE;
      if (L.pre_fn >= M->n_fns || L.post_fn >= M->n_fns) return OT_BAD_TREE;
      if (L.pre_fn >= 0 && (!M->fns[L.pre_fn].fn || (opt->n_wrt > 0 && !M->fns[L.pre_fn].grad)))
        return OT_UNSUPPORTED;
      if (L.post_fn >= 0 &&
          (!M->fns[L.post_fn].fn || (opt->n_wrt > 0 && !M->fns[L.post_fn].grad)))
        return OT_UNSUPPORTED;
      if (!idx_ok(L.n_fp, L.fp, M->n_pars) || !idx_ok(L.n_cp, L.cp, M->n_pars) ||
          !idx_ok(L.n_qp, L.qp, M->n_pars) || !idx_ok(L.n_fx, L.fx, M->n_y) ||
          !idx_ok(L.n_cx, L.cx, M->n_y) || !idx_ok(L.n_qx, L.qx, M->n_y))
        return OT_BAD_TREE;
      if (da + L.n_cp + L.n_cx > T->n_dargs) return OT_BAD_TREE;
      return 0;
    }
    case OT_INTEGRATE: {
      if (ia + 1 > T->n_iargs || da + 1 > T->n_dargs) return OT_BAD_TREE;
      const int n = T->iargs[ia];
      if (n < 0 || da + 1 + n > T->n_dargs) return OT_BAD_TREE;
      const double *g = T->dargs + da + 1;
      if (!isfinite(T->dargs[da])) return OT_BAD_TREE;
      for (int k = 0; k < n; k++) {
        if (!isfinite(g[k]) || g[k] > T->dargs[da] || (k > 0 && g[k] < g[k - 1]))
          return OT_BAD_TREE;
      }
      return 0;
    }
    case OT_STEADY: {
      if (ia + 5 > T->n_iargs || da + 2 > T->n_dargs) return OT_BAD_TREE;
      const int crit = T->iargs[ia], sens = T->iargs[ia + 2], rows = T->iargs[ia + 3];
      if ((crit != OT_SS_WINDOWS && crit != OT_SS_RHS) ||
          (sens != OT_SS_SENS_IFT && sens != OT_SS_SENS_INTEGRATE) || rows < 0)
        return OT_BAD_TREE;
      if (!(T->dargs[da] > 0.0)) return OT_BAD_TREE;
      return 0;
    }
    case OT_EMIT:
      return da + 1 > T->n_dargs ? OT_BAD_TREE : 0;
    default:
      return 0;
  }
}

/* A SWITCH from model M (index range of its gather, sizes of its dargs) against models. */
static int check_switch(const OtModel *models, int n_models, const OtModel *M, const OtTree *T,
                        const OtOptions *opt, int o) {
  const int ia = T->op_iarg[o], da = T->op_darg[o];
  if (ia + 1 > T->n_iargs) return OT_BAD_TREE;
  const int target = T->iargs[ia];
  if (target < 0 || target >= n_models) return OT_BAD_TREE;
  const OtModel *N = &models[target];
  if (N->n_y + N->n_pars > T->n_iargs - ia - 1) return OT_BAD_TREE;
  const int *src = T->iargs + ia + 1;
  int n_add = 0;
  for (int i = 0; i < N->n_y + N->n_pars; i++) {
    const int bound = i < N->n_y ? M->n_y : M->n_pars;
    if (src[i] < -1 || src[i] >= bound) return OT_BAD_TREE;
    n_add += src[i] < 0;
  }
  if (n_add * (1 + opt->n_wrt) > T->n_dargs - da) return OT_BAD_TREE;
  for (int k = 0; k < n_add * (1 + opt->n_wrt); k++)
    if (!isfinite(T->dargs[da + k])) return OT_BAD_TREE;
  return 0;
}

/* The model a SWITCH op moves to, or `cur` for another op (or an invalid target). */
static int next_model(const OtTree *T, int n_models, int o, int cur) {
  if (T->op_code[o] != OT_SWITCH) return cur;
  const int ia = T->op_iarg[o];
  if (ia < 0 || ia >= T->n_iargs) return cur;
  const int target = T->iargs[ia];
  return target >= 0 && target < n_models ? target : cur;
}

void ot_models_of(const OtTree *T, int n_models, int *op_model, int *end_model) {
  for (int k = 0; k < T->n_nodes; k++) {
    int cur = T->model[k];
    const int s = T->op_start[k], c = T->op_count[k];
    for (int o = s; o >= 0 && o < s + c && o < T->n_ops; o++) {
      if (op_model) op_model[o] = cur;
      cur = next_model(T, n_models, o, cur);
    }
    if (end_model) end_model[k] = cur;
  }
}

/* The model node k ends in (a checked node). */
static int end_model_of(const OtTree *T, int n_models, int k) {
  int cur = T->model[k];
  for (int o = T->op_start[k]; o < T->op_start[k] + T->op_count[k]; o++)
    cur = next_model(T, n_models, o, cur);
  return cur;
}

int ot_check(const OtModel *models, int n_models, const OtTree *T, const OtOptions *opt) {
  if (!T || !opt || opt->n_wrt < 0 || n_models < 1 || !models) return OT_BAD_TREE;
  for (int m = 0; m < n_models; m++) {
    const OtModel *M = &models[m];
    if (M->n_y < 0 || M->n_pars < 0 || !M->rhs || M->n_fns < 0 || (M->n_fns > 0 && !M->fns) ||
        M->n_link < 0 || (M->n_link > 0 && !M->link))
      return OT_BAD_TREE;
    if (opt->n_wrt > 0) {
      if (M->n_dir_p < 0 || (M->n_dir_p > 0 && !M->dir_par) ||
          !idx_ok(M->n_dir_p, M->dir_par, M->n_pars))
        return OT_BAD_TREE;
      if (!M->aug_general && !(M->aug_direct && M->n_dir_p == opt->n_wrt)) return OT_UNSUPPORTED;
    }
  }
  if (T->n_nodes < 0 || T->n_ops < 0) return OT_BAD_TREE;
  int ops_end = 0; /* nodes' op ranges are disjoint, in node order (rows are sized by their op's
                      model, so an op shared by nodes in different models would misread them) */
  for (int k = 0; k < T->n_nodes; k++) {
    const int par = T->parent[k];
    if (par >= k || par < -1) return OT_BAD_TREE;
    if (T->model[k] < 0 || T->model[k] >= n_models) return OT_BAD_TREE;
    /* a parent is checked already: its end model is well defined */
    if (par >= 0 && end_model_of(T, n_models, par) != T->model[k]) return OT_BAD_TREE;
    const int s = T->op_start[k], c = T->op_count[k];
    if (s < 0 || c < 0 || s + c > T->n_ops) return OT_BAD_TREE;
    if (c > 0) {
      if (s < ops_end) return OT_BAD_TREE;
      ops_end = s + c;
    }
    int depth = 0, cur = T->model[k];
    int pending = 0; /* rows in the run's buffer: none at the node's start */
    for (int o = s; o < s + c; o++) {
      const int rc = check_op(&models[cur], T, opt, o);
      if (rc != 0) return rc;
      switch (T->op_code[o]) {
        case OT_PUSH:
          depth++;
          break;
        case OT_POP:
          if (--depth < 0) return OT_BAD_TREE;
          break;
        case OT_INTEGRATE:
        case OT_STEADY:
          pending = 1;
          break;
        case OT_RESTART:
        case OT_EMIT:
        case OT_DISCARD:
          pending = 0;
          break;
        case OT_SWITCH: {
          /* the row buffer and the PUSH stack hold the old model's sizes */
          if (pending || depth != 0) return OT_BAD_TREE;
          const int src = check_switch(models, n_models, &models[cur], T, opt, o);
          if (src != 0) return src;
          cur = T->iargs[T->op_iarg[o]];
          break;
        }
        default:
          break;
      }
    }
    /* `pre` runs are balanced within their node; a checkpoint holds no stack */
    if (depth != 0) return OT_BAD_TREE;
  }
  return 0;
}

/* ------------------------------------------------------------------ */
/* Working state                                                       */
/* ------------------------------------------------------------------ */
typedef struct {
  int n_y, n_pars, n_wrt;
  double *x, *p, *S, *P;
  double offset, clock;
} State;

static void state_free(State *s) {
  free(s->x);
  free(s->p);
  free(s->S);
  free(s->P);
  memset(s, 0, sizeof *s);
}

static int state_alloc(State *s, int n_y, int n_pars, int n_wrt) {
  memset(s, 0, sizeof *s);
  s->n_y = n_y;
  s->n_pars = n_pars;
  s->n_wrt = n_wrt;
  s->x = (double *)malloc(nz(n_y) * sizeof(double));
  s->p = (double *)malloc(nz(n_pars) * sizeof(double));
  if (n_wrt > 0) {
    s->S = (double *)calloc(nz(n_y * n_wrt), sizeof(double));
    s->P = (double *)calloc(nz(n_pars * n_wrt), sizeof(double));
  }
  if (!s->x || !s->p || (n_wrt > 0 && (!s->S || !s->P))) {
    state_free(s);
    return -1;
  }
  return 0;
}

static void state_copy(State *dst, const State *src) {
  memcpy(dst->x, src->x, (size_t)src->n_y * sizeof(double));
  memcpy(dst->p, src->p, (size_t)src->n_pars * sizeof(double));
  if (src->n_wrt > 0) {
    memcpy(dst->S, src->S, (size_t)src->n_y * src->n_wrt * sizeof(double));
    memcpy(dst->P, src->P, (size_t)src->n_pars * src->n_wrt * sizeof(double));
  }
  dst->offset = src->offset;
  dst->clock = src->clock;
}

static void state_from(State *dst, const OtState *src) {
  memcpy(dst->x, src->x, (size_t)dst->n_y * sizeof(double));
  memcpy(dst->p, src->p, (size_t)dst->n_pars * sizeof(double));
  if (dst->n_wrt > 0) {
    if (src->S)
      memcpy(dst->S, src->S, (size_t)dst->n_y * dst->n_wrt * sizeof(double));
    else
      memset(dst->S, 0, (size_t)dst->n_y * dst->n_wrt * sizeof(double));
    if (src->P)
      memcpy(dst->P, src->P, (size_t)dst->n_pars * dst->n_wrt * sizeof(double));
    else
      memset(dst->P, 0, (size_t)dst->n_pars * dst->n_wrt * sizeof(double));
  }
  dst->offset = src->offset;
  dst->clock = src->clock;
}

static OtState state_view(const State *s) {
  OtState v = {s->x, s->p, s->S, s->P, s->offset, s->clock};
  return v;
}

/* ------------------------------------------------------------------ */
/* The run's row buffer                                                */
/* ------------------------------------------------------------------ */
/* Rows of the current run, handed on by EMIT. Each row refers to the snapshot (p, P) of
 * the op that recorded it. */
typedef struct {
  int n_y, n_pars, n_wrt;
  int n, cap;
  double *t;   /* local time */
  double *x;   /* n_y per row */
  double *S;   /* n_y n_wrt per row */
  int *snap;   /* snapshot per row */
  int n_snap, cap_snap;
  int *snap_op; /* op per snapshot */
  double *p;   /* n_pars per snapshot */
  double *P;   /* n_pars n_wrt per snapshot */
} Rows;

static void rows_free(Rows *r) {
  free(r->t);
  free(r->x);
  free(r->S);
  free(r->snap);
  free(r->snap_op);
  free(r->p);
  free(r->P);
  memset(r, 0, sizeof *r);
}

static void rows_clear(Rows *r) { r->n = r->n_snap = 0; }

/* Sizes the (empty) buffer for a model: its arrays have a per-row stride, so they're
 * dropped when the sizes change (a node in another model, a SWITCH). */
static void rows_shape(Rows *r, int n_y, int n_pars, int n_wrt) {
  if (r->n_y != n_y || r->n_pars != n_pars || r->n_wrt != n_wrt) rows_free(r);
  r->n_y = n_y;
  r->n_pars = n_pars;
  r->n_wrt = n_wrt;
  rows_clear(r);
}

static int grow(void **ptr, size_t elem, int cap) {
  void *q = realloc(*ptr, nz(cap) * elem);
  if (!q) return -1;
  *ptr = q;
  return 0;
}

/* Takes a snapshot of (p, P) for op o; returns its index or -1. */
static int rows_snapshot(Rows *r, const State *s, int o) {
  if (r->n_snap == r->cap_snap) {
    int cap = r->cap_snap ? 2 * r->cap_snap : 4;
    if (grow((void **)&r->snap_op, sizeof(int), cap) ||
        grow((void **)&r->p, (size_t)r->n_pars * sizeof(double), cap) ||
        (r->n_wrt > 0 &&
         grow((void **)&r->P, (size_t)r->n_pars * r->n_wrt * sizeof(double), cap)))
      return -1;
    r->cap_snap = cap;
  }
  memcpy(r->p + (size_t)r->n_snap * r->n_pars, s->p, (size_t)r->n_pars * sizeof(double));
  if (r->n_wrt > 0)
    memcpy(r->P + (size_t)r->n_snap * r->n_pars * r->n_wrt, s->P,
           (size_t)r->n_pars * r->n_wrt * sizeof(double));
  r->snap_op[r->n_snap] = o;
  return r->n_snap++;
}

static int rows_reserve(Rows *r, int extra) {
  if (r->n + extra <= r->cap) return 0;
  int cap = r->cap ? r->cap : 16;
  while (cap < r->n + extra) cap *= 2;
  if (grow((void **)&r->t, sizeof(double), cap) ||
      grow((void **)&r->x, (size_t)r->n_y * sizeof(double), cap) ||
      grow((void **)&r->snap, sizeof(int), cap) ||
      (r->n_wrt > 0 && grow((void **)&r->S, (size_t)r->n_y * r->n_wrt * sizeof(double), cap)))
    return -1;
  r->cap = cap;
  return 0;
}

/* Appends one row (S may be NULL when n_wrt = 0). Call rows_reserve first. */
static void rows_push(Rows *r, double t, const double *x, const double *S, int snap) {
  r->t[r->n] = t;
  memcpy(r->x + (size_t)r->n * r->n_y, x, (size_t)r->n_y * sizeof(double));
  if (r->n_wrt > 0)
    memcpy(r->S + (size_t)r->n * r->n_y * r->n_wrt, S, (size_t)r->n_y * r->n_wrt * sizeof(double));
  r->snap[r->n] = snap;
  r->n++;
}

/* ------------------------------------------------------------------ */
/* Integration                                                         */
/* ------------------------------------------------------------------ */

/* The augmented layout of one integration: z = [x, directions...]. */
typedef struct {
  ModelFn fn; /* the RHS integrated: rhs or an augmented one */
  int n_dir;  /* 0: values only */
  int general;
  int n;      /* length of z */
} Layout;

/* dp/dθ of the direction parameters: chain[r * n_dir_p + j] = P[r][dir_par[j]]. Returns 1
 * if it maps direction r to dir_par[r] exactly (aug_direct applies). */
static int chain_of(const OtModel *M, const State *s, double *chain) {
  int identity = M->n_dir_p == s->n_wrt;
  for (int r = 0; r < s->n_wrt; r++) {
    for (int j = 0; j < M->n_dir_p; j++) {
      const double v = s->P[(size_t)r * s->n_pars + M->dir_par[j]];
      chain[(size_t)r * M->n_dir_p + j] = v;
      if (v != (r == j ? 1.0 : 0.0)) identity = 0;
    }
  }
  return identity;
}

static Layout layout_of(const OtModel *M, const State *s, const double *chain_identity) {
  Layout L = {M->rhs, 0, 0, M->n_y};
  if (s->n_wrt == 0) return L;
  if (*chain_identity != 0.0 && M->aug_direct) {
    L.fn = M->aug_direct;
    L.n_dir = M->n_dir_p;
  } else {
    L.fn = M->aug_general;
    L.n_dir = M->n_dir_p + s->n_wrt;
    L.general = 1;
  }
  L.n = M->n_y * (1 + L.n_dir);
  return L;
}

/* z from (x, S): direct seeds the parameter directions with S, general starts them from 0
 * and seeds the state directions with S. */
static void pack(const OtModel *M, const Layout *L, const State *s, double *z) {
  const int n = M->n_y;
  memcpy(z, s->x, (size_t)n * sizeof(double));
  if (L->n_dir == 0) return;
  if (!L->general) {
    memcpy(z + n, s->S, (size_t)n * s->n_wrt * sizeof(double));
    return;
  }
  memset(z + n, 0, (size_t)n * M->n_dir_p * sizeof(double));
  memcpy(z + (size_t)n * (1 + M->n_dir_p), s->S, (size_t)n * s->n_wrt * sizeof(double));
}

/* (x, S) from z: S = D_p chain + D_s in the general layout. */
static void unpack(const OtModel *M, const Layout *L, int n_wrt, const double *chain,
                   const double *z, double *x, double *S) {
  const int n = M->n_y;
  memcpy(x, z, (size_t)n * sizeof(double));
  if (L->n_dir == 0) return;
  if (!L->general) {
    memcpy(S, z + n, (size_t)n * n_wrt * sizeof(double));
    return;
  }
  const double *dp = z + n, *ds = z + (size_t)n * (1 + M->n_dir_p);
  memcpy(S, ds, (size_t)n * n_wrt * sizeof(double));
  for (int r = 0; r < n_wrt; r++) {
    for (int j = 0; j < M->n_dir_p; j++) {
      const double c = chain[(size_t)r * M->n_dir_p + j];
      if (c == 0.0) continue;
      for (int i = 0; i < n; i++) S[(size_t)r * n + i] += c * dp[(size_t)j * n + i];
    }
  }
}

/* One solve of z from t0 to t1 with the options' solver. Records into the output buffer
 * if the caller init_output'ed one. Returns the solver's code (< 0 failure). */
static int solve(const OtModel *M, const OtOptions *opt, const Layout *L, double t0, double t1,
                 double *z, double *p) {
  const int nmax = opt->nmax > 0 ? opt->nmax : OT_DEFAULT_NMAX;
  set_model_fn_ptr(L->fn);
  switch (opt->solver_id) {
    case SOLVER_DOP853:
      return run_dop853(L->n, t0, t1, z, p, opt->rtol, opt->atol, 0.0, nmax);
    case SOLVER_DOPRI5:
      return run_dopri5(L->n, t0, t1, z, p, opt->rtol, opt->atol, 0.0, nmax);
    case SOLVER_LSODA:
      return run_lsoda(L->n, t0, t1, z, p, opt->rtol, opt->atol, 0.0, nmax);
    case SOLVER_CVODE_BDF:
    case SOLVER_CVODE_ADAMS: {
      const int adams = opt->solver_id == SOLVER_CVODE_ADAMS;
      if (L->n_dir > 0)
        return run_cvode_sens(M->n_y, L->n_dir, M->rhs, M->jac, L->fn, OT_CVODE_ISM, adams, t0,
                              t1, z, p, opt->rtol, opt->atol, 0.0, nmax, NULL);
      return run_cvode(L->n, t0, t1, z, p, opt->rtol, opt->atol, 0.0, nmax, adams);
    }
    default:
      return run_radau5_fit(L->n, t0, t1, z, p, opt->rtol, opt->atol, 0.0, nmax);
  }
}

/* Every parameter with dp/dθ != 0 must have a direction, or its df/dp would be missing. */
static int chain_covered(const OtModel *M, const State *s, const unsigned char *is_dir) {
  for (int r = 0; r < s->n_wrt; r++)
    for (int q = 0; q < s->n_pars; q++)
      if (!is_dir[q] && s->P[(size_t)r * s->n_pars + q] != 0.0) return 0;
  (void)M;
  return 1;
}

/* ------------------------------------------------------------------ */
/* Steady-state sensitivities: [J; L] dx* / dθ = [-df/dp chain; L S_pre]  */
/* ------------------------------------------------------------------ */

/* df/dx at (t, x): the compiled Jacobian (non-finite columns differenced), or central
 * differences of the RHS. J column-major n x n. 0 or -1. */
static int jacobian_at(const OtModel *M, double t, const double *x, double *p, double *J) {
  const int n = M->n_y;
  if (M->jac) return finite_jacobian(M->rhs, M->jac, n, t, x, J, p) < 0 ? -1 : 0;
  double *w = (double *)malloc(nz(3 * n) * sizeof(double));
  if (!w) return -1;
  double *xh = w, *up = w + n, *down = w + 2 * n;
  memcpy(xh, x, (size_t)n * sizeof(double));
  const double rel = cbrt(DBL_EPSILON);
  for (int j = 0; j < n; j++) {
    const double h = rel * fmax(fabs(x[j]), 1e-5);
    xh[j] = x[j] + h;
    M->rhs(n, t, xh, up, p);
    xh[j] = x[j] - h;
    M->rhs(n, t, xh, down, p);
    xh[j] = x[j];
    for (int i = 0; i < n; i++) J[(size_t)j * n + i] = (up[i] - down[i]) / (2.0 * h);
  }
  free(w);
  return 0;
}

/* Least squares A X = B by Householder QR with column pivoting (A m x n column-major,
 * m >= n, B m x k column-major; both overwritten, X in B's first n rows). Returns 0, or
 * OT_SINGULAR if A's numerical rank is below n. */
static int lstsq(int m, int n, double *A, int k, double *B, int *perm, double *norms) {
  for (int j = 0; j < n; j++) {
    perm[j] = j;
    double s = 0.0;
    for (int i = 0; i < m; i++) s += A[(size_t)j * m + i] * A[(size_t)j * m + i];
    norms[j] = s;
  }
  double rmax = 0.0;
  for (int c = 0; c < n; c++) {
    /* pivot: the remaining column of largest norm */
    int best = c;
    for (int j = c; j < n; j++) {
      double s = 0.0;
      for (int i = c; i < m; i++) s += A[(size_t)j * m + i] * A[(size_t)j * m + i];
      norms[j] = s;
      if (norms[j] > norms[best]) best = j;
    }
    if (best != c) {
      for (int i = 0; i < m; i++) {
        double t = A[(size_t)c * m + i];
        A[(size_t)c * m + i] = A[(size_t)best * m + i];
        A[(size_t)best * m + i] = t;
      }
      int t = perm[c];
      perm[c] = perm[best];
      perm[best] = t;
    }
    double *a = A + (size_t)c * m;
    double alpha = 0.0;
    for (int i = c; i < m; i++) alpha += a[i] * a[i];
    alpha = sqrt(alpha);
    if (c == 0) rmax = alpha;
    if (!(alpha > 1e-12 * rmax) || !(rmax > 0.0)) return OT_SINGULAR;
    if (a[c] > 0) alpha = -alpha;
    /* v = a[c..m) - alpha e_c, H = I - 2 v v^T / v^T v */
    a[c] -= alpha;
    double vv = 0.0;
    for (int i = c; i < m; i++) vv += a[i] * a[i];
    for (int j = c + 1; j < n; j++) {
      double *b = A + (size_t)j * m, d = 0.0;
      for (int i = c; i < m; i++) d += a[i] * b[i];
      d = 2.0 * d / vv;
      for (int i = c; i < m; i++) b[i] -= d * a[i];
    }
    for (int j = 0; j < k; j++) {
      double *b = B + (size_t)j * m, d = 0.0;
      for (int i = c; i < m; i++) d += a[i] * b[i];
      d = 2.0 * d / vv;
      for (int i = c; i < m; i++) b[i] -= d * a[i];
    }
    /* store R's diagonal in place of v's head (the rest of v isn't needed again) */
    a[c] = alpha;
  }
  /* back substitution R y = (Q^T B)[0..n), then undo the pivoting */
  double *y = norms; /* n scratch */
  for (int j = 0; j < k; j++) {
    double *b = B + (size_t)j * m;
    for (int c = n - 1; c >= 0; c--) {
      double s = b[c];
      for (int i = c + 1; i < n; i++) s -= A[(size_t)i * m + c] * y[i];
      y[c] = s / A[(size_t)c * m + c];
    }
    for (int c = 0; c < n; c++) b[perm[c]] = y[c];
  }
  return 0;
}

/* S at the steady state x: J S = -df/dp chain, L S = L S_pre. */
static int steady_sensitivities(const OtModel *M, State *s, const double *chain_buf,
                                const Layout *L) {
  const int n = M->n_y, nl = M->n_link, m = n + nl, w = s->n_wrt;
  const int nd = L->n_dir;
  double *J = (double *)malloc(nz(n * n) * sizeof(double));
  double *A = (double *)malloc(nz(m * n) * sizeof(double));
  double *B = (double *)calloc(nz(m * w), sizeof(double));
  double *z = (double *)calloc(nz(L->n), sizeof(double));
  double *f = (double *)malloc(nz(L->n) * sizeof(double));
  int *perm = (int *)malloc(nz(n) * sizeof(int));
  double *norms = (double *)malloc(nz(n) * sizeof(double));
  int rc = OT_NO_MEMORY;
  if (!J || !A || !B || !z || !f || !perm || !norms) goto done;
  if (jacobian_at(M, s->clock, s->x, s->p, J) != 0) goto done;
  /* df/dp_j: the parameter directions of the augmented RHS at S = 0 */
  memcpy(z, s->x, (size_t)n * sizeof(double));
  L->fn(L->n, s->clock, z, f, s->p);
  (void)nd;
  for (int c = 0; c < n; c++) {
    for (int i = 0; i < n; i++) A[(size_t)c * m + i] = J[(size_t)c * n + i];
    for (int l = 0; l < nl; l++) A[(size_t)c * m + n + l] = M->link[(size_t)l * n + c];
  }
  for (int r = 0; r < w; r++) {
    double *b = B + (size_t)r * m;
    for (int j = 0; j < M->n_dir_p; j++) {
      const double c = chain_buf[(size_t)r * M->n_dir_p + j];
      if (c == 0.0) continue;
      const double *dfdp = f + (size_t)n * (1 + j);
      for (int i = 0; i < n; i++) b[i] -= c * dfdp[i];
    }
    for (int l = 0; l < nl; l++) {
      double t = 0.0;
      for (int i = 0; i < n; i++) t += M->link[(size_t)l * n + i] * s->S[(size_t)r * n + i];
      b[n + l] = t;
    }
  }
  rc = lstsq(m, n, A, w, B, perm, norms);
  if (rc == 0) {
    for (int r = 0; r < w; r++) {
      for (int i = 0; i < n; i++) {
        const double v = B[(size_t)r * m + i];
        if (!isfinite(v)) rc = OT_NONFINITE;
        s->S[(size_t)r * n + i] = v;
      }
    }
  }
done:
  free(J);
  free(A);
  free(B);
  free(z);
  free(f);
  free(perm);
  free(norms);
  return rc;
}

/* ------------------------------------------------------------------ */
/* The executor                                                        */
/* ------------------------------------------------------------------ */
typedef struct {
  const OtModel *models;
  const OtTree *T;
  const OtOptions *opt;
  const OtSink *sink;
  /* scratch, sized for the largest model */
  double *z, *z2, *chain, *vals, *grads, *newv;
  unsigned char *is_dir;
  Rows rows;
  int abort_rc; /* a sink's nonzero return, ending ot_run */
  /* PUSH stack of (p, P), stack_np parameters per entry */
  int depth, cap_depth, stack_np;
  double *stack_p, *stack_P;
  int n_pars_max; /* length of is_dir */
} Exec;

static int max_model(const OtModel *models, int n_models, int n_wrt, int *n_y, int *n_pars,
                     int *n_z, int *n_dir_p) {
  *n_y = *n_pars = *n_z = *n_dir_p = 0;
  for (int m = 0; m < n_models; m++) {
    const OtModel *M = &models[m];
    if (M->n_y > *n_y) *n_y = M->n_y;
    if (M->n_pars > *n_pars) *n_pars = M->n_pars;
    if (M->n_dir_p > *n_dir_p) *n_dir_p = M->n_dir_p;
    const int dirs = n_wrt > 0 ? M->n_dir_p + n_wrt : 0;
    if (M->n_y * (1 + dirs) > *n_z) *n_z = M->n_y * (1 + dirs);
  }
  return 0;
}

static int set_op(Exec *E, const OtModel *M, State *s, int o) {
  const OtTree *T = E->T;
  SetLayout L;
  set_layout(T, T->op_iarg[o], &L);
  const double *consts = T->dargs + T->op_darg[o];
  const int n = M->n_y, np = M->n_pars, w = s->n_wrt, g = n + np;
  double *vals = E->vals, *grads = E->grads;
  /* 1. pre_fn at the incoming state: values and their rows dθ */
  const int n_pre = L.n_fp + L.n_fx;
  double *pre_v = NULL, *pre_rows = NULL; /* n_pre values, w x n_pre rows */
  int rc = 0;
  if (n_pre > 0) {
    pre_v = (double *)malloc(nz(n_pre) * sizeof(double));
    pre_rows = (double *)malloc(nz(n_pre * w) * sizeof(double));
    if (!pre_v || !pre_rows) {
      rc = OT_NO_MEMORY;
      goto done;
    }
    const OtValueFn *F = &M->fns[L.pre_fn];
    F->fn(n, s->clock, s->x, vals, s->p);
    memcpy(pre_v, vals, (size_t)n_pre * sizeof(double));
    if (w > 0) F->grad(n, s->clock, s->x, grads, s->p);
    for (int k = 0; k < n_pre; k++) {
      if (!isfinite(pre_v[k])) {
        rc = OT_NONFINITE;
        goto done;
      }
      for (int r = 0; r < w; r++) {
        const double *gk = grads + (size_t)k * g;
        double d = 0.0;
        for (int i = 0; i < n; i++)
          if (gk[i] != 0.0) d += gk[i] * s->S[(size_t)r * n + i];
        for (int q = 0; q < np; q++)
          if (gk[n + q] != 0.0) d += gk[n + q] * s->P[(size_t)r * np + q];
        if (!isfinite(d)) {
          rc = OT_NONFINITE;
          goto done;
        }
        pre_rows[(size_t)r * n_pre + k] = d;
      }
    }
  }
  /* 2. parameters: pre_fn's, then the constants (which cut the dependence on θ) */
  for (int k = 0; k < L.n_fp; k++) {
    s->p[L.fp[k]] = pre_v[k];
    for (int r = 0; r < w; r++) s->P[(size_t)r * np + L.fp[k]] = pre_rows[(size_t)r * n_pre + k];
  }
  for (int k = 0; k < L.n_cp; k++) {
    s->p[L.cp[k]] = consts[k];
    for (int r = 0; r < w; r++) s->P[(size_t)r * np + L.cp[k]] = 0.0;
  }
  /* 3. post_fn after the parameters: assigned parameters, then (initialise) the variables */
  const int n_post = L.n_qp + L.n_qx;
  if (n_post > 0) {
    const OtValueFn *F = &M->fns[L.post_fn];
    F->fn(n, s->clock, s->x, vals, s->p);
    if (w > 0) F->grad(n, s->clock, s->x, grads, s->p);
    double *rows = E->newv; /* w x n_post */
    for (int k = 0; k < n_post; k++) {
      if (!isfinite(vals[k])) {
        rc = OT_NONFINITE;
        goto done;
      }
      for (int r = 0; r < w; r++) {
        const double *gk = grads + (size_t)k * g;
        double d = 0.0;
        for (int i = 0; i < n; i++)
          if (gk[i] != 0.0) d += gk[i] * s->S[(size_t)r * n + i];
        for (int q = 0; q < np; q++)
          if (gk[n + q] != 0.0) d += gk[n + q] * s->P[(size_t)r * np + q];
        if (!isfinite(d)) {
          rc = OT_NONFINITE;
          goto done;
        }
        rows[(size_t)r * n_post + k] = d;
      }
    }
    /* simultaneous: every row above read the state before any of these is set */
    for (int k = 0; k < L.n_qp; k++) {
      s->p[L.qp[k]] = vals[k];
      for (int r = 0; r < w; r++) s->P[(size_t)r * np + L.qp[k]] = rows[(size_t)r * n_post + k];
    }
    for (int k = 0; k < L.n_qx; k++) {
      s->x[L.qx[k]] = vals[L.n_qp + k];
      for (int r = 0; r < w; r++)
        s->S[(size_t)r * n + L.qx[k]] = rows[(size_t)r * n_post + L.n_qp + k];
    }
  }
  /* 4. variables, read before the op */
  for (int k = 0; k < L.n_fx; k++) {
    s->x[L.fx[k]] = pre_v[L.n_fp + k];
    for (int r = 0; r < w; r++)
      s->S[(size_t)r * n + L.fx[k]] = pre_rows[(size_t)r * n_pre + L.n_fp + k];
  }
  for (int k = 0; k < L.n_cx; k++) {
    s->x[L.cx[k]] = consts[L.n_cp + k];
    for (int r = 0; r < w; r++) s->S[(size_t)r * n + L.cx[k]] = 0.0;
  }
done:
  free(pre_v);
  free(pre_rows);
  return rc;
}

/* Integrates s to t_end, recording the grid into E->rows if record. */
static int integrate_op(Exec *E, const OtModel *M, State *s, int node, int o, int record) {
  const OtTree *T = E->T;
  const double *d = T->dargs + T->op_darg[o];
  const double t_end = d[0];
  const int n_grid = T->iargs[T->op_iarg[o]];
  const double *grid = d + 1;
  if (t_end < s->clock || (n_grid > 0 && grid[0] < s->clock)) return OT_BAD_TREE;
  const int w = s->n_wrt;
  double ident = 0.0;
  if (w > 0) {
    if (!chain_covered(M, s, E->is_dir)) return OT_CHAIN;
    ident = chain_of(M, s, E->chain) ? 1.0 : 0.0;
  }
  Layout L = layout_of(M, s, &ident);
  if (!L.fn) return OT_UNSUPPORTED;
  const int traj = record && E->sink->traj != NULL;
  int snap = -1;
  if (record && n_grid > 0) {
    if ((snap = rows_snapshot(&E->rows, s, o)) < 0 || rows_reserve(&E->rows, n_grid) != 0)
      return OT_NO_MEMORY;
  }
  if (traj && t_end == s->clock) {
    /* a zero-length step: no steps, the grid rows are the carried state */
    int rc = E->sink->traj(E->sink->ctx, node, o, s->p, 0, NULL, NULL);
    if (rc != 0) {
      E->abort_rc = rc;
      return OT_ABORTED;
    }
    for (int k = 0; k < n_grid; k++) rows_push(&E->rows, grid[k], s->x, s->S, snap);
    return 0;
  }
  if (traj) {
    init_output(2000, L.n);
  } else if (!record || n_grid == 0) {
    init_output(0, L.n);
  } else {
    init_output(n_grid, L.n);
    set_output_grid(grid, n_grid);
  }
  pack(M, &L, s, E->z);
  int rc = solve(M, E->opt, &L, s->clock, t_end, E->z, s->p);
  if (rc < 0) {
    free_output();
    return rc;
  }
  if (traj) {
    rc = E->sink->traj(E->sink->ctx, node, o, s->p, get_out_n(), get_out_t(), get_out_y());
    if (rc != 0) {
      free_output();
      E->abort_rc = rc;
      return OT_ABORTED;
    }
  }
  if (record && n_grid > 0) {
    const int out_n = get_out_n();
    const double *out_t = get_out_t(), *out_y = get_out_y();
    if (!traj && out_n != n_grid) {
      free_output();
      return OT_NO_MEMORY;
    }
    double *xr = E->newv, *Sr = E->z2 + L.n; /* scratch rows */
    for (int k = 0; k < n_grid; k++) {
      const double *zr;
      if (traj) {
        exp_interp_at(L.n, out_n, out_t, out_y, grid[k], E->z2);
        zr = E->z2;
      } else {
        zr = out_y + (size_t)k * L.n;
      }
      unpack(M, &L, w, E->chain, zr, xr, Sr);
      rows_push(&E->rows, grid[k], xr, Sr, snap);
    }
  }
  free_output();
  unpack(M, &L, w, E->chain, E->z, s->x, s->S);
  s->clock = t_end;
  return 0;
}

/* fit_experiments.c's rhs_converged over the integrated vector z. */
static int rhs_small(const Layout *L, double t, double *z, double *p, double *f, double tol) {
  L->fn(L->n, t, z, f, p);
  double f2 = 0.0, y2 = 0.0;
  for (int i = 0; i < L->n; i++) {
    if (!isfinite(f[i])) return 0;
    f2 += f[i] * f[i];
    y2 += z[i] * z[i];
  }
  const double yn = sqrt(y2);
  return sqrt(f2) / (yn > 1.0 ? yn : 1.0) < tol;
}

static int steady_op(Exec *E, const OtModel *M, State *s, int node, int o, int record) {
  const OtTree *T = E->T;
  const int *a = T->iargs + T->op_iarg[o];
  const double *d = T->dargs + T->op_darg[o];
  const int crit = a[0], rel = a[1], sens = a[2], n_rows = a[3], at_end = a[4];
  const double tol = d[0];
  const int w = s->n_wrt, n = M->n_y;
  double ident = 0.0;
  if (w > 0) {
    if (!chain_covered(M, s, E->is_dir)) return OT_CHAIN;
    ident = chain_of(M, s, E->chain) ? 1.0 : 0.0;
  }
  /* IFT: integrate the states only */
  Layout full = layout_of(M, s, &ident);
  Layout vals = {M->rhs, 0, 0, n};
  const Layout *L = (w > 0 && sens == OT_SS_SENS_INTEGRATE) ? &full : &vals;
  if (!L->fn || (w > 0 && !full.fn)) return OT_UNSUPPORTED;
  if (L == &full) {
    pack(M, L, s, E->z);
  } else {
    memcpy(E->z, s->x, (size_t)n * sizeof(double));
  }
  const int traj = record && E->sink->traj != NULL;
  init_output(traj ? 2000 : 0, L->n);
  double t = s->clock;
  int converged = 0, rc = 0;
  if (crit == OT_SS_WINDOWS) {
    const double win = d[1] > 0.0 ? d[1] : OT_SS_DEFAULT_WINDOW;
    double *y1 = E->z2;
    memcpy(y1, E->z, (size_t)n * sizeof(double));
    for (int k = 0; k < OT_SS_MAX_WINDOWS && !converged; k++) {
      if ((rc = solve(M, E->opt, L, t, t + win, E->z, s->p)) < 0) break;
      rc = 0;
      t += win;
      double s2 = 0.0;
      for (int i = 0; i < n; i++) {
        const double diff = rel ? (E->z[i] - y1[i]) / y1[i] : E->z[i] - y1[i];
        s2 += diff * diff;
      }
      converged = sqrt(s2) < tol;
      memcpy(y1, E->z, (size_t)n * sizeof(double));
    }
  } else {
    const double t_max = d[1];
    /* windows end at 1, 10, 100, ... after the op's start */
    const double t0 = t;
    converged = rhs_small(L, t, E->z, s->p, E->z2, tol);
    for (double next = 1.0; !converged && t - t0 < t_max; next *= 10.0) {
      if (next > t_max) next = t_max;
      if ((rc = solve(M, E->opt, L, t, t0 + next, E->z, s->p)) < 0) break;
      rc = 0;
      t = t0 + next;
      converged = rhs_small(L, t, E->z, s->p, E->z2, tol);
    }
  }
  if (rc < 0 || !converged) {
    free_output();
    return rc < 0 ? rc : OT_NOT_CONVERGED;
  }
  if (traj && (rc = E->sink->traj(E->sink->ctx, node, o, s->p, get_out_n(), get_out_t(),
                                  get_out_y())) != 0) {
    free_output();
    E->abort_rc = rc;
    return OT_ABORTED;
  }
  free_output();
  if (L == &full) {
    unpack(M, L, w, E->chain, E->z, s->x, s->S);
  } else {
    memcpy(s->x, E->z, (size_t)n * sizeof(double));
    if (w > 0 && (rc = steady_sensitivities(M, s, E->chain, &full)) != 0) return rc;
  }
  /* the clock doesn't move */
  if (record && n_rows > 0) {
    int snap = rows_snapshot(&E->rows, s, o);
    if (snap < 0 || rows_reserve(&E->rows, n_rows) != 0) return OT_NO_MEMORY;
    for (int k = 0; k < n_rows; k++) rows_push(&E->rows, at_end ? t : s->clock, s->x, s->S, snap);
  }
  return 0;
}

static int push_op(Exec *E, State *s) {
  const int np = s->n_pars, w = s->n_wrt;
  if (E->depth == 0 && E->stack_np != np) {
    /* an empty stack in another model's size (an earlier node's, or before a SWITCH) */
    free(E->stack_p);
    free(E->stack_P);
    E->stack_p = E->stack_P = NULL;
    E->cap_depth = 0;
    E->stack_np = np;
  }
  if (E->depth == E->cap_depth) {
    int cap = E->cap_depth ? 2 * E->cap_depth : 2;
    if (grow((void **)&E->stack_p, (size_t)np * sizeof(double), cap) ||
        (w > 0 && grow((void **)&E->stack_P, (size_t)np * w * sizeof(double), cap)))
      return OT_NO_MEMORY;
    E->cap_depth = cap;
  }
  memcpy(E->stack_p + (size_t)E->depth * np, s->p, (size_t)np * sizeof(double));
  if (w > 0) memcpy(E->stack_P + (size_t)E->depth * np * w, s->P, (size_t)np * w * sizeof(double));
  E->depth++;
  return 0;
}

static int pop_op(Exec *E, State *s) {
  const int np = s->n_pars, w = s->n_wrt;
  if (E->depth == 0) return OT_POP_EMPTY;
  E->depth--;
  memcpy(s->p, E->stack_p + (size_t)E->depth * np, (size_t)np * sizeof(double));
  if (w > 0) memcpy(s->P, E->stack_P + (size_t)E->depth * np * w, (size_t)np * w * sizeof(double));
  return 0;
}

/* The directions of model M in E->is_dir. */
static void mark_directions(Exec *E, const OtModel *M, int n_wrt) {
  memset(E->is_dir, 0, (size_t)E->n_pars_max);
  for (int j = 0; n_wrt > 0 && j < M->n_dir_p; j++) E->is_dir[M->dir_par[j]] = 1;
}

/* SWITCH: the state in the target model by the gather (op_tree.h). The row buffer is empty
 * and no PUSH is open (ot_check). */
static int switch_op(Exec *E, const OtModel **Mp, State *s, int o) {
  const OtTree *T = E->T;
  const int *a = T->iargs + T->op_iarg[o];
  const OtModel *N = &E->models[a[0]];
  const int *src = a + 1; /* src_x, then src_p */
  const double *d = T->dargs + T->op_darg[o];
  const int w = s->n_wrt, ny = N->n_y, np = N->n_pars;
  int n_add = 0;
  for (int i = 0; i < ny + np; i++) n_add += src[i] < 0;
  const double *rows = d + n_add; /* w per added slot */
  State t;
  if (state_alloc(&t, ny, np, w) != 0) return OT_NO_MEMORY;
  int slot = 0;
  for (int i = 0; i < ny + np; i++) {
    const int is_x = i < ny, q = is_x ? i : i - ny, j = src[i];
    const int n_new = is_x ? ny : np, n_old = is_x ? s->n_y : s->n_pars;
    double *v = is_x ? t.x : t.p, *D = is_x ? t.S : t.P;
    const double *v0 = is_x ? s->x : s->p, *D0 = is_x ? s->S : s->P;
    if (j >= 0) {
      v[q] = v0[j];
      for (int r = 0; r < w; r++) D[(size_t)r * n_new + q] = D0[(size_t)r * n_old + j];
    } else {
      v[q] = d[slot];
      for (int r = 0; r < w; r++) D[(size_t)r * n_new + q] = rows[(size_t)slot * w + r];
      slot++;
    }
  }
  t.offset = s->offset;
  t.clock = s->clock;
  state_free(s);
  *s = t;
  *Mp = N;
  mark_directions(E, N, w);
  rows_shape(&E->rows, ny, np, w);
  return 0;
}

/* Hands the run's rows to the sink, at output times offset + local time. */
static int flush_rows(Exec *E, int node, double offset) {
  const Rows *r = &E->rows;
  if (!E->sink->row) return 0;
  for (int k = 0; k < r->n; k++) {
    const int sn = r->snap[k];
    const double *S = r->n_wrt > 0 ? r->S + (size_t)k * r->n_y * r->n_wrt : NULL;
    const double *P = r->n_wrt > 0 ? r->P + (size_t)sn * r->n_pars * r->n_wrt : NULL;
    const int rc = E->sink->row(E->sink->ctx, node, r->snap_op[sn], offset + r->t[k], r->t[k],
                                r->x + (size_t)k * r->n_y, S, r->p + (size_t)sn * r->n_pars, P);
    if (rc != 0) return rc;
  }
  return 0;
}

/* Runs node k's ops on s. Returns 0, a node failure (< 0, reported by the caller), or
 * OT_ABORTED with the sink's value in E->abort_rc. */
static int run_node(Exec *E, int k, State *s) {
  const OtTree *T = E->T;
  const OtModel *M = &E->models[T->model[k]];
  const int record = (T->flags[k] & OT_NODE_RECORD) != 0;
  Rows *rows = &E->rows;
  rows_shape(rows, M->n_y, M->n_pars, s->n_wrt);
  mark_directions(E, M, s->n_wrt);
  E->depth = 0;
  int simulated = 0;
  for (int o = T->op_start[k]; o < T->op_start[k] + T->op_count[k]; o++) {
    int rc = 0;
    switch (T->op_code[o]) {
      case OT_SET:
        rc = set_op(E, M, s, o);
        break;
      case OT_RESTART:
        s->clock = 0.0;
        simulated = 0;
        rows_clear(rows);
        break;
      case OT_INTEGRATE:
        rc = integrate_op(E, M, s, k, o, record);
        simulated = 1;
        break;
      case OT_STEADY:
        rc = steady_op(E, M, s, k, o, record);
        simulated = 1;
        break;
      case OT_PUSH:
        rc = push_op(E, s);
        break;
      case OT_POP:
        rc = pop_op(E, s);
        break;
      case OT_EMIT: {
        if (!simulated) return OT_BAD_TREE; /* "nothing was simulated" */
        if (record && (rc = flush_rows(E, k, s->offset)) != 0) {
          E->abort_rc = rc;
          return OT_ABORTED;
        }
        rows_clear(rows);
        const double shift = T->dargs[T->op_darg[o]];
        s->offset += isnan(shift) ? s->clock : shift;
        rc = 0;
        break;
      }
      case OT_EMIT_STATE:
        if (record && E->sink->row) {
          rc = E->sink->row(E->sink->ctx, k, o, s->offset, 0.0, s->x, s->S, s->p, s->P);
          if (rc != 0) {
            E->abort_rc = rc;
            return OT_ABORTED;
          }
        }
        break;
      case OT_DISCARD:
        rows_clear(rows);
        break;
      case OT_SWITCH:
        rc = switch_op(E, &M, s, o);
        break;
      default:
        rc = OT_BAD_TREE;
    }
    if (rc != 0) return rc;
  }
  return 0;
}

int ot_run(const OtModel *models, int n_models, const OtTree *T, const OtStart *start,
           const OtOptions *opt, const OtSink *sink) {
  int rc = ot_check(models, n_models, T, opt);
  if (rc != 0) return rc;
  int n_roots = 0;
  for (int k = 0; k < T->n_nodes; k++) n_roots += T->parent[k] < 0;
  if (!start || start->n_roots != n_roots || (n_roots > 0 && !start->states)) return OT_BAD_TREE;
  static const OtSink no_sink = {NULL, NULL, NULL, NULL};
  if (!sink) sink = &no_sink;

  const int w = opt->n_wrt;
  int n_y, n_pars, n_z, n_dir_p;
  max_model(models, n_models, w, &n_y, &n_pars, &n_z, &n_dir_p);
  const int n_vals = n_y + n_pars;
  Exec E;
  memset(&E, 0, sizeof E);
  E.models = models;
  E.T = T;
  E.opt = opt;
  E.sink = sink;
  E.z = (double *)malloc(nz(n_z) * sizeof(double));
  E.z2 = (double *)malloc(nz(2 * n_z) * sizeof(double));
  E.chain = (double *)malloc(nz(w * n_dir_p) * sizeof(double));
  E.vals = (double *)malloc(nz(n_vals) * sizeof(double));
  E.grads = (double *)malloc(nz(n_vals * (n_y + n_pars)) * sizeof(double));
  E.newv = (double *)malloc(nz(n_vals * (w > 1 ? w : 1)) * sizeof(double));
  E.is_dir = (unsigned char *)calloc(nz(n_pars), 1);
  E.n_pars_max = n_pars;
  /* depth-first: the final state of every node on the path from the root */
  State *path = (State *)calloc(nz(T->n_nodes), sizeof(State));
  int *path_node = (int *)malloc(nz(T->n_nodes) * sizeof(int));
  int *path_ok = (int *)malloc(nz(T->n_nodes) * sizeof(int));
  unsigned char *has_child = (unsigned char *)calloc(nz(T->n_nodes), 1);
  int top = 0, root = 0;
  rc = 0;
  if (!E.z || !E.z2 || !E.chain || !E.vals || !E.grads || !E.newv || !E.is_dir || !path ||
      !path_node || !path_ok || !has_child) {
    rc = OT_NO_MEMORY;
    goto done;
  }
  for (int k = 0; k < T->n_nodes; k++)
    if (T->parent[k] >= 0) has_child[T->parent[k]] = 1;

  for (int k = 0; k < T->n_nodes && rc == 0; k++) {
    const OtModel *M = &models[T->model[k]];
    const int par = T->parent[k];
    while (top > 0 && path_node[top - 1] != par) state_free(&path[--top]);
    State s;
    if (state_alloc(&s, M->n_y, M->n_pars, w) != 0) {
      rc = OT_NO_MEMORY;
      break;
    }
    int status;
    if (par < 0) {
      state_from(&s, &start->states[root++]);
      status = OT_OK;
    } else if (top == 0 || !path_ok[top - 1]) {
      status = OT_SKIPPED;
    } else {
      state_copy(&s, &path[top - 1]);
      status = OT_OK;
    }
    if (status == OT_OK) {
      const int node_rc = run_node(&E, k, &s);
      if (node_rc == OT_ABORTED) {
        rc = E.abort_rc;
        state_free(&s);
        break;
      }
      if (node_rc == OT_NO_MEMORY) {
        rc = OT_NO_MEMORY;
        state_free(&s);
        break;
      }
      status = node_rc;
    }
    if (sink->node_done) {
      OtState view = state_view(&s);
      const int give = status == OT_OK && (T->flags[k] & OT_NODE_CHECKPOINT);
      const int drc = sink->node_done(sink->ctx, k, status, give ? &view : NULL);
      if (drc != 0) {
        rc = drc;
        state_free(&s);
        break;
      }
    }
    if (has_child[k]) {
      path[top] = s;
      path_node[top] = k;
      path_ok[top] = status == OT_OK;
      top++;
    } else {
      state_free(&s);
    }
  }
done:
  while (top > 0) state_free(&path[--top]);
  free(path);
  free(path_node);
  free(path_ok);
  free(has_child);
  free(E.z);
  free(E.z2);
  free(E.chain);
  free(E.vals);
  free(E.grads);
  free(E.newv);
  free(E.is_dir);
  rows_free(&E.rows);
  free(E.stack_p);
  free(E.stack_P);
  return rc;
}
