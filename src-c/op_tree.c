/*
 * op_tree.c — see op_tree.h and docs/design/op-tree.md.
 */
#include "op_tree.h"

#include <float.h>
#include <math.h>
#include <stdlib.h>
#include <string.h>

#include "discrete_adjoint.h"
#include "events.h"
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

static int check_op(const OtModel *M, const OtTree *T, const OtOptions *opt, int o, int taped) {
  const int code = T->op_code[o];
  const int ia = T->op_iarg[o], da = T->op_darg[o];
  if (code < 0 || code >= OT_N_OPS) return OT_BAD_TREE;
  const int fl = T->op_flags ? T->op_flags[o] : 0, tau = T->op_tau ? T->op_tau[o] : -1;
  if (!taped) {
    if (fl != 0) return OT_UNSUPPORTED;
  } else {
    /* all or none (v1): every INTEGRATE / STEADY is taped, nothing else is flagged */
    if (fl != ((code == OT_INTEGRATE || code == OT_STEADY) ? OT_FLAG_TAPE : 0))
      return OT_UNSUPPORTED;
  }
  if (tau != -1) {
    /* moving boundaries or output offset: forward (ot_run) or transposed (ot_backward) */
    if (code != OT_INTEGRATE) return OT_UNSUPPORTED;
    if (tau < 0 || tau > T->n_dargs || opt->n_wrt > (T->n_dargs - tau) / 3) return OT_BAD_TREE;
    for (int k = 0; k < 3 * opt->n_wrt; k++)
      if (!isfinite(T->dargs[tau + k])) return OT_BAD_TREE;
  }
  const int need_grad = opt->n_wrt > 0 || taped;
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
      if (L.pre_fn >= 0 && (!M->fns[L.pre_fn].fn || (need_grad && !M->fns[L.pre_fn].grad)))
        return OT_UNSUPPORTED;
      if (L.post_fn >= 0 && (!M->fns[L.post_fn].fn || (need_grad && !M->fns[L.post_fn].grad)))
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

static int check_tree(const OtModel *models, int n_models, const OtTree *T, const OtOptions *opt,
                      int taped) {
  if (!T || !opt || opt->n_wrt < 0 || n_models < 1 || !models) return OT_BAD_TREE;
  if (taped) {
    /* solvers with a discrete adjoint (discrete_adjoint.h) */
    const int sid = opt->solver_id;
    if (sid == SOLVER_DOP853 || sid == SOLVER_DOPRI5) return OT_UNSUPPORTED;
#ifdef MXS_NO_CVODES
    if (sid == SOLVER_CVODE_BDF || sid == SOLVER_CVODE_ADAMS) return OT_UNSUPPORTED;
#endif
  }
  for (int m = 0; m < n_models; m++) {
    const OtModel *M = &models[m];
    if (M->n_y < 0 || M->n_pars < 0 || !M->rhs || M->n_fns < 0 || (M->n_fns > 0 && !M->fns) ||
        M->n_link < 0 || (M->n_link > 0 && !M->link))
      return OT_BAD_TREE;
    if (M->events && M->events->n_events > 0) {
      const int erc = ot_check_events(M->events, M->n_y, M->n_pars);
      if (erc != 0) return erc;
      if (taped || opt->n_wrt > 0) return OT_UNSUPPORTED; /* values only so far */
    }
    if (taped && (!M->vjp || !M->jac)) return OT_UNSUPPORTED;
    if (opt->n_wrt > 0 && !taped) {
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
      const int rc = check_op(&models[cur], T, opt, o, taped);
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

int ot_check(const OtModel *models, int n_models, const OtTree *T, const OtOptions *opt) {
  return check_tree(models, n_models, T, opt, 0);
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
  int *pt;     /* the row's point in its op (an INTEGRATE's grid index, else -1) */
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
  free(r->pt);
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
      grow((void **)&r->snap, sizeof(int), cap) || grow((void **)&r->pt, sizeof(int), cap) ||
      (r->n_wrt > 0 && grow((void **)&r->S, (size_t)r->n_y * r->n_wrt * sizeof(double), cap)))
    return -1;
  r->cap = cap;
  return 0;
}

/* Appends one row (S may be NULL when n_wrt = 0). Call rows_reserve first. */
static void rows_push(Rows *r, double t, const double *x, const double *S, int snap, int pt) {
  r->t[r->n] = t;
  r->pt[r->n] = pt;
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
/* Adjoint tapes (ot_run_taped / ot_backward)                          */
/* ------------------------------------------------------------------ */
/* What the backward pass needs of one op, recorded by the taped forward. */
typedef struct {
  double clock, t_end;
  double *x_in;   /* SET / INTEGRATE / EMIT_STATE: the incoming state; STEADY: the steady state */
  double *p;      /* the parameters in force (a SET's: the incoming ones) */
  double *p_mid;  /* SET: after its parameters, before post_fn */
  int n_pts;      /* INTEGRATE: its recorded grid points, then t_end */
  double *pts;
  double *pred;   /* the states at pts (n_pts x n_y) */
  DaTape *da;     /* NULL: zero length, or re-recorded by the backward (recompute mode) */
} OpRec;

struct OtTape {
  int n_models;
  OtModel *models;
  OtTree T; /* copies of the tree's arrays */
  int *own_i[12];
  double *own_d;
  OtOptions opt;
  int *op_model;
  OpRec *rec; /* per op */
  int n_roots;
  double *root_P;     /* each root's n_wrt x n_pars, concatenated */
  int *root_of_node;  /* root index of a root node, else -1 */
  size_t *root_P_off, *root_x_off;
  int failed_node, failed_rc;
  int recompute;
  double held;     /* bytes of the INTEGRATE tapes held */
  double held_cap; /* above it: the recompute mode (INFINITY: no limit) */
  /* the emitted rows, in order */
  int n_rows, cap_rows;
  int *row_op, *row_pt;
  double *row_t;
  size_t *row_x_off, *row_p_off;
  double *row_x, *row_p;
  size_t row_x_len, row_x_cap, row_p_len, row_p_cap;
  int cot_len;
};

static int append_doubles(double **buf, size_t *len, size_t *cap, const double *src, size_t n) {
  if (*len + n > *cap) {
    size_t c = *cap ? *cap : 64;
    while (c < *len + n) c *= 2;
    double *b = (double *)realloc(*buf, c * sizeof(double));
    if (!b) return -1;
    *buf = b;
    *cap = c;
  }
  if (n > 0) memcpy(*buf + *len, src, n * sizeof(double));
  *len += n;
  return 0;
}

static double *dup_d(const double *src, int n) {
  double *d = (double *)malloc(nz(n) * sizeof(double));
  if (d && n > 0) memcpy(d, src, (size_t)n * sizeof(double));
  return d;
}

/* One emitted row of op o (pt: its point, -1 for a STEADY / EMIT_STATE row). */
static int tape_row(OtTape *tp, int o, int pt, double t, const double *x, const double *p) {
  const OtModel *M = &tp->models[tp->op_model[o]];
  if (tp->n_rows == tp->cap_rows) {
    const int cap = tp->cap_rows ? 2 * tp->cap_rows : 16;
    if (grow((void **)&tp->row_op, sizeof(int), cap) ||
        grow((void **)&tp->row_pt, sizeof(int), cap) ||
        grow((void **)&tp->row_t, sizeof(double), cap) ||
        grow((void **)&tp->row_x_off, sizeof(size_t), cap) ||
        grow((void **)&tp->row_p_off, sizeof(size_t), cap))
      return OT_NO_MEMORY;
    tp->cap_rows = cap;
  }
  const int r = tp->n_rows;
  tp->row_op[r] = o;
  tp->row_pt[r] = pt;
  tp->row_t[r] = t;
  tp->row_x_off[r] = tp->row_x_len;
  tp->row_p_off[r] = tp->row_p_len;
  if (append_doubles(&tp->row_x, &tp->row_x_len, &tp->row_x_cap, x, (size_t)M->n_y) ||
      append_doubles(&tp->row_p, &tp->row_p_len, &tp->row_p_cap, p, (size_t)M->n_pars))
    return OT_NO_MEMORY;
  tp->n_rows++;
  tp->cot_len += M->n_y + M->n_derived;
  return 0;
}

/* The op's incoming state (x, p, clock); p_mid too for a SET. */
static int tape_state(OtTape *tp, int o, const OtModel *M, const State *s, int mid) {
  OpRec *R = &tp->rec[o];
  R->clock = s->clock;
  R->x_in = dup_d(s->x, M->n_y);
  R->p = dup_d(s->p, M->n_pars);
  if (mid) R->p_mid = dup_d(s->p, M->n_pars);
  return R->x_in && R->p && (!mid || R->p_mid) ? 0 : OT_NO_MEMORY;
}

static void tape_drop_all(OtTape *tp) {
  for (int o = 0; o < tp->T.n_ops; o++) {
    da_free(tp->rec[o].da);
    tp->rec[o].da = NULL;
  }
  tp->held = 0.0;
}

static int da_method_of(int solver_id) {
  switch (solver_id) {
    case SOLVER_LSODA:
      return DA_METHOD_LSODA;
    case SOLVER_CVODE_BDF:
      return DA_METHOD_CVODE_BDF;
    case SOLVER_CVODE_ADAMS:
      return DA_METHOD_CVODE_ADAMS;
    default:
      return DA_METHOD_RADAU5;
  }
}

/* The discrete-adjoint tape of an INTEGRATE from its start (R->x_in, R->p at R->clock)
 * over R->pts; the states there into pred. */
/* discrete_adjoint.h's codes as the executor's (solver codes pass through). */
static int ot_of_da(int rc) {
  switch (rc) {
    case DA_TAPE_TOO_LARGE: return OT_TAPE_TOO_LARGE;
    case DA_NO_MEMORY: return OT_NO_MEMORY;
    case DA_NOT_FINITE: return OT_NONFINITE;
    case DA_SINGULAR: return OT_SINGULAR;
    case DA_BAD_INPUT: return OT_BAD_TREE;
    default: return rc;
  }
}

static int tape_record(const OtTape *tp, const OtModel *M, const OpRec *R, double *pred,
                       DaTape **da) {
  const int n = M->n_y;
  int *kind = (int *)calloc(nz(n), sizeof(int)), *idx = (int *)malloc(nz(n) * sizeof(int));
  if (!kind || !idx) {
    free(kind);
    free(idx);
    return OT_NO_MEMORY;
  }
  for (int i = 0; i < n; i++) idx[i] = i;
  const int nmax = tp->opt.nmax > 0 ? tp->opt.nmax : OT_DEFAULT_NMAX;
  double t_end = R->t_end;
  int rc = da_forward((intptr_t)M->rhs, (intptr_t)M->jac, 0, da_method_of(tp->opt.solver_id), n,
                      R->clock, R->x_in, M->n_pars, 1, &t_end, R->p, R->n_pts, R->pts, n, kind,
                      idx, 0, tp->opt.rtol, tp->opt.atol, nmax, DA_FORWARD_JAC, 1.0,
                      tp->opt.max_tape_bytes, pred, da);
  free(kind);
  free(idx);
  return ot_of_da(rc);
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
  OtTape *tape;   /* ot_run_taped: the tape being recorded, else NULL */
  OtEventState *ev; /* the current run's events; NULL: the current model has none */
  double *p_ev;     /* the parameters in force with them (n_pars of the model) */
} Exec;

/* The parameters in force: the SETs' (s->p) with those the run's events assigned over them. */
static double *params_of(Exec *E, State *s) {
  if (!E->ev) return s->p;
  ot_event_state_params(E->ev, s->p, E->p_ev);
  return E->p_ev;
}

/* A SET of parameter q: it wins over an event's value. p: params_of's. */
static void set_param(Exec *E, State *s, double *p, int q, double v) {
  s->p[q] = p[q] = v;
  if (E->ev) E->ev->p_set[q] = 0;
}

/* A fresh event state for model M (a node's start, a SWITCH). */
static int events_for(Exec *E, const OtModel *M) {
  ot_event_state_free(E->ev);
  free(E->p_ev);
  E->ev = NULL;
  E->p_ev = NULL;
  if (!M->events || M->events->n_events == 0) return 0;
  E->ev = ot_event_state_new(M);
  E->p_ev = (double *)malloc(nz(M->n_pars) * sizeof(double));
  return E->ev && E->p_ev ? 0 : OT_NO_MEMORY;
}

/* The run is over (or a new one starts): its events' state is dropped. */
static void events_reset(Exec *E) {
  if (E->ev) ot_event_state_clear(E->ev);
}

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
  double *p = params_of(E, s); /* s->p itself without events */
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
    F->fn(n, s->clock, s->x, vals, p);
    memcpy(pre_v, vals, (size_t)n_pre * sizeof(double));
    if (w > 0) F->grad(n, s->clock, s->x, grads, p);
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
    set_param(E, s, p, L.fp[k], pre_v[k]);
    for (int r = 0; r < w; r++) s->P[(size_t)r * np + L.fp[k]] = pre_rows[(size_t)r * n_pre + k];
  }
  for (int k = 0; k < L.n_cp; k++) {
    set_param(E, s, p, L.cp[k], consts[k]);
    for (int r = 0; r < w; r++) s->P[(size_t)r * np + L.cp[k]] = 0.0;
  }
  if (E->tape) memcpy(E->tape->rec[o].p_mid, s->p, (size_t)np * sizeof(double));
  /* 3. post_fn after the parameters: assigned parameters, then (initialise) the variables */
  const int n_post = L.n_qp + L.n_qx;
  if (n_post > 0) {
    const OtValueFn *F = &M->fns[L.post_fn];
    F->fn(n, s->clock, s->x, vals, p);
    if (w > 0) F->grad(n, s->clock, s->x, grads, p);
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
      set_param(E, s, p, L.qp[k], vals[k]);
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

static int any_nonzero(const double *v, int n) {
  for (int i = 0; i < n; i++)
    if (v[i] != 0.0) return 1;
  return 0;
}

/* S += sign f(x, t) dτ, per direction r (S in wrt space: after unpack, the chain applied).
 * f: n_y scratch. */
static void shift_rows(const OtModel *M, int w, double t, double *x, double *p, double *S,
                       const double *dtau, double sign, double *f) {
  const int n = M->n_y;
  if (!any_nonzero(dtau, w)) return;
  M->rhs(n, t, x, f, p);
  for (int r = 0; r < w; r++) {
    const double c = sign * dtau[r];
    if (c == 0.0) continue;
    for (int i = 0; i < n; i++) S[(size_t)r * n + i] += c * f[i];
  }
}

/* Integrates s to t_end, recording the grid into E->rows if record. d_off: NULL, or dO/dθ of
 * the run's start on the output clock; a recorded row at a fixed output time gets
 * S - f(x_row, t_row) dO, the carried S doesn't. */
static int integrate_op(Exec *E, const OtModel *M, State *s, int node, int o, int record,
                        const double *d_off) {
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
    const size_t nS = (size_t)M->n_y * w;
    double *Sr = E->z2; /* the same row every time: the carried state at the clock */
    if (w > 0) memcpy(Sr, s->S, nS * sizeof(double));
    if (d_off) shift_rows(M, w, s->clock, s->x, s->p, Sr, d_off, -1.0, E->vals);
    for (int k = 0; k < n_grid; k++) rows_push(&E->rows, grid[k], s->x, Sr, snap, k);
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
      if (d_off) shift_rows(M, w, grid[k], xr, s->p, Sr, d_off, -1.0, E->vals);
      rows_push(&E->rows, grid[k], xr, Sr, snap, k);
    }
  }
  free_output();
  unpack(M, &L, w, E->chain, E->z, s->x, s->S);
  s->clock = t_end;
  return 0;
}

/* integrate_op with op_tau's block (op_tree.h), all on the run's clock: S -= f dτ_start
 * before, S += f dτ_end after the rows, so a row exactly on the end is the left limit (MxlPy
 * ForwardCarrier.integrate). dO is applied to the recorded rows only. Every path of
 * integrate_op (the zero-length step too) goes through here. */
static int integrate_shifted(Exec *E, const OtModel *M, State *s, int node, int o, int record) {
  const OtTree *T = E->T;
  const int tau = T->op_tau ? T->op_tau[o] : -1, w = s->n_wrt;
  if (tau < 0 || w == 0) return integrate_op(E, M, s, node, o, record, NULL);
  const double *d = T->dargs + tau; /* dτ_start, dτ_end, dO */
  shift_rows(M, w, s->clock, s->x, s->p, s->S, d, -1.0, E->vals);
  const int rc = integrate_op(E, M, s, node, o, record, d + 2 * (size_t)w);
  if (rc != 0) return rc;
  shift_rows(M, w, s->clock, s->x, s->p, s->S, d + w, 1.0, E->vals);
  return 0;
}

/* integrate_op of a taped run: values only, through the op's own discrete-adjoint tape
 * (a fresh IVP from the carried state at the clock), which also gives the grid rows. */
static int integrate_taped(Exec *E, const OtModel *M, State *s, int o, int record) {
  const OtTree *T = E->T;
  const double *d = T->dargs + T->op_darg[o];
  const double t_end = d[0];
  const int n_grid = T->iargs[T->op_iarg[o]];
  const double *grid = d + 1;
  if (t_end < s->clock || (n_grid > 0 && grid[0] < s->clock)) return OT_BAD_TREE;
  OtTape *tp = E->tape;
  OpRec *R = &tp->rec[o];
  const int n = M->n_y, ng = record ? n_grid : 0;
  int rc = tape_state(tp, o, M, s, 0);
  if (rc != 0) return rc;
  R->t_end = t_end;
  R->n_pts = ng + 1;
  R->pts = (double *)malloc(nz(R->n_pts) * sizeof(double));
  R->pred = (double *)malloc(nz(R->n_pts * n) * sizeof(double));
  if (!R->pts || !R->pred) return OT_NO_MEMORY;
  if (ng > 0) memcpy(R->pts, grid, (size_t)ng * sizeof(double));
  R->pts[ng] = t_end;
  if (t_end == s->clock) {
    /* a zero-length step: every point is the carried state */
    for (int k = 0; k < R->n_pts; k++) memcpy(R->pred + (size_t)k * n, s->x, (size_t)n * sizeof(double));
  } else {
    if ((rc = tape_record(tp, M, R, R->pred, &R->da)) != 0) return rc;
    if (tp->recompute) {
      da_free(R->da);
      R->da = NULL;
    } else {
      tp->held += da_tape_bytes(R->da);
      if (tp->held > tp->held_cap) {
        /* together too large: keep only the start states, re-record per op backwards */
        tape_drop_all(tp);
        tp->recompute = 1;
      }
    }
  }
  if (ng > 0) {
    const int snap = rows_snapshot(&E->rows, s, o);
    if (snap < 0 || rows_reserve(&E->rows, ng) != 0) return OT_NO_MEMORY;
    for (int k = 0; k < ng; k++) rows_push(&E->rows, grid[k], R->pred + (size_t)k * n, NULL, snap, k);
  }
  memcpy(s->x, R->pred + (size_t)ng * n, (size_t)n * sizeof(double));
  s->clock = t_end;
  return 0;
}

/* One solve of the states for events.c. */
typedef struct {
  const OtModel *M;
  const OtOptions *opt;
} EventSolve;

static int event_solve(void *ctx, double t0, double t1, double *x, double *p) {
  const EventSolve *S = (const EventSolve *)ctx;
  const Layout L = {S->M->rhs, 0, 0, S->M->n_y};
  init_output(0, L.n);
  const int rc = solve(S->M, S->opt, &L, t0, t1, x, p);
  free_output();
  return rc;
}

/* integrate_op of a model with events (events.h); values only. */
static int integrate_events(Exec *E, const OtModel *M, State *s, int o, int record) {
  const OtTree *T = E->T;
  const double *d = T->dargs + T->op_darg[o];
  const int n_grid = T->iargs[T->op_iarg[o]];
  if (d[0] < s->clock || (n_grid > 0 && d[1] < s->clock)) return OT_BAD_TREE;
  if (record && E->sink->traj) return OT_UNSUPPORTED;
  EventSolve S = {M, E->opt};
  OtEventRows got;
  memset(&got, 0, sizeof got);
  int rc = ot_integrate_events(M, E->ev, event_solve, &S, E->opt->rtol, s->clock, d[0], s->x, s->p,
                               record ? n_grid : 0, d + 1, record ? &got : NULL);
  if (rc == 0 && got.n > 0) {
    /* one snapshot per set of parameters */
    int from = -1, snap = -1;
    if (rows_reserve(&E->rows, got.n) != 0) rc = OT_NO_MEMORY;
    for (int k = 0; k < got.n && rc == 0; k++) {
      if (got.snap[k] != from) {
        State at = *s;
        at.p = got.p + (size_t)got.snap[k] * M->n_pars;
        from = got.snap[k];
        if ((snap = rows_snapshot(&E->rows, &at, o)) < 0) {
          rc = OT_NO_MEMORY;
          break;
        }
      }
      rows_push(&E->rows, got.t[k], got.x + (size_t)k * M->n_y, NULL, snap, got.pt[k]);
    }
  }
  ot_event_rows_free(&got);
  if (rc != 0) return rc;
  s->clock = d[0];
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
    for (int k = 0; k < n_rows; k++)
      rows_push(&E->rows, at_end ? t : s->clock, s->x, s->S, snap, -1);
  }
  return 0;
}

/* steady_op of a model with events: the same windows through the event loop. A window in which an
 * event executed doesn't count as converged (periodic events can bring the state back at every
 * window's end); an event later than the window that converges isn't waited for. A delayed one
 * could still be pending at the steady state, so those are refused. */
static int steady_events(Exec *E, const OtModel *M, State *s, int o, int record) {
  const OtTree *T = E->T;
  const int *a = T->iargs + T->op_iarg[o];
  const double *d = T->dargs + T->op_darg[o];
  const int crit = a[0], rel = a[1], n_rows = a[3], at_end = a[4], n = M->n_y;
  const double tol = d[0];
  if (record && E->sink->traj) return OT_UNSUPPORTED;
  for (int e = 0; e < M->events->n_events; e++)
    if (M->events->flags[e] & OT_EV_DELAYED) return OT_UNSUPPORTED;
  EventSolve S = {M, E->opt};
  const Layout L = {M->rhs, 0, 0, n};
  double t = s->clock;
  int converged = 0;
  /* the start's events, before any criterion looks at the state */
  int rc = ot_integrate_events(M, E->ev, event_solve, &S, E->opt->rtol, t, t, s->x, s->p, 0, NULL,
                               NULL);
  if (crit == OT_SS_WINDOWS) {
    const double win = d[1] > 0.0 ? d[1] : OT_SS_DEFAULT_WINDOW;
    double *y1 = E->z2;
    for (int k = 0; k < OT_SS_MAX_WINDOWS && !converged && rc == 0; k++) {
      memcpy(y1, s->x, (size_t)n * sizeof(double));
      const int executed = E->ev->n_executed;
      rc = ot_integrate_events(M, E->ev, event_solve, &S, E->opt->rtol, t, t + win, s->x, s->p, 0,
                               NULL, NULL);
      t += win;
      double s2 = 0.0;
      for (int i = 0; i < n; i++) {
        const double diff = rel ? (s->x[i] - y1[i]) / y1[i] : s->x[i] - y1[i];
        s2 += diff * diff;
      }
      converged = sqrt(s2) < tol && E->ev->n_executed == executed;
    }
  } else {
    const double t_max = d[1], t0 = t;
    converged = rc == 0 && rhs_small(&L, t, s->x, params_of(E, s), E->z2, tol);
    for (double next = 1.0; rc == 0 && !converged && t - t0 < t_max; next *= 10.0) {
      if (next > t_max) next = t_max;
      int executed = E->ev->n_executed;
      const double len = t0 + next - t;
      rc = ot_integrate_events(M, E->ev, event_solve, &S, E->opt->rtol, t, t + len, s->x, s->p, 0,
                               NULL, NULL);
      t += len;
      converged = rc == 0 && rhs_small(&L, t, s->x, params_of(E, s), E->z2, tol);
      if (converged && E->ev->n_executed != executed) {
        /* the same length again has to stay free of events (t_max doesn't limit this check) */
        executed = E->ev->n_executed;
        rc = ot_integrate_events(M, E->ev, event_solve, &S, E->opt->rtol, t, t + len, s->x, s->p, 0,
                                 NULL, NULL);
        t += len;
        converged = rc == 0 && E->ev->n_executed == executed;
      }
    }
  }
  if (rc != 0 || !converged) return rc != 0 ? rc : OT_NOT_CONVERGED;
  if (record && n_rows > 0) {
    State at = *s;
    at.p = params_of(E, s);
    const int snap = rows_snapshot(&E->rows, &at, o);
    if (snap < 0 || rows_reserve(&E->rows, n_rows) != 0) return OT_NO_MEMORY;
    for (int k = 0; k < n_rows; k++)
      rows_push(&E->rows, at_end ? t : s->clock, s->x, NULL, snap, -1);
  }
  /* the clock doesn't move: the run goes on from it */
  return ot_event_state_rebase(M, E->ev, s->clock, s->x, s->p);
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
  return events_for(E, N);
}

/* Hands the run's rows to the sink, at output times offset + local time. */
static int flush_rows(Exec *E, int node, double offset) {
  const Rows *r = &E->rows;
  for (int k = 0; E->tape && k < r->n; k++) {
    const int sn = r->snap[k];
    const int rc = tape_row(E->tape, r->snap_op[sn], r->pt[k], r->t[k], r->x + (size_t)k * r->n_y,
                            r->p + (size_t)sn * r->n_pars);
    if (rc != 0) return rc;
  }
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
  int ev_rc = events_for(E, M);
  if (ev_rc != 0) return ev_rc;
  for (int o = T->op_start[k]; o < T->op_start[k] + T->op_count[k]; o++) {
    int rc = 0;
    switch (T->op_code[o]) {
      case OT_SET:
        if (E->tape && (rc = tape_state(E->tape, o, M, s, 1)) != 0) break;
        rc = set_op(E, M, s, o);
        break;
      case OT_RESTART:
        s->clock = 0.0;
        simulated = 0;
        rows_clear(rows);
        events_reset(E);
        break;
      case OT_INTEGRATE:
        rc = E->ev     ? integrate_events(E, M, s, o, record)
             : E->tape ? integrate_taped(E, M, s, o, record)
                       : integrate_shifted(E, M, s, k, o, record);
        simulated = 1;
        break;
      case OT_STEADY:
        rc = E->ev ? steady_events(E, M, s, o, record) : steady_op(E, M, s, k, o, record);
        /* the steady state (x_in) and its parameters */
        if (rc == 0 && E->tape) rc = tape_state(E->tape, o, M, s, 0);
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
          if (rc == OT_NO_MEMORY) return rc;
          E->abort_rc = rc;
          return OT_ABORTED;
        }
        rows_clear(rows);
        events_reset(E);
        const double shift = T->dargs[T->op_darg[o]];
        s->offset += isnan(shift) ? s->clock : shift;
        rc = 0;
        break;
      }
      case OT_EMIT_STATE:
        if (E->tape) {
          if ((rc = tape_state(E->tape, o, M, s, 0)) != 0) break;
          if (record && (rc = tape_row(E->tape, o, -1, s->clock, s->x, s->p)) != 0) break;
        }
        if (record && E->sink->row) {
          rc = E->sink->row(E->sink->ctx, k, o, s->offset, 0.0, s->x, s->S, params_of(E, s), s->P);
          if (rc != 0) {
            E->abort_rc = rc;
            return OT_ABORTED;
          }
        }
        break;
      case OT_DISCARD:
        rows_clear(rows);
        events_reset(E);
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

static int run_tree(const OtModel *models, int n_models, const OtTree *T, const OtStart *start,
                    const OtOptions *opt, const OtSink *sink, OtTape *tape) {
  int rc = check_tree(models, n_models, T, opt, tape != NULL);
  if (rc != 0) return rc;
  int n_roots = 0;
  for (int k = 0; k < T->n_nodes; k++) n_roots += T->parent[k] < 0;
  if (!start || start->n_roots != n_roots || (n_roots > 0 && !start->states)) return OT_BAD_TREE;
  static const OtSink no_sink = {NULL, NULL, NULL, NULL};
  if (!sink) sink = &no_sink;

  if (tape && sink->traj) return OT_UNSUPPORTED;
  /* a taped run is values only; its n_wrt only sizes the directions' dargs */
  const int w = tape ? 0 : opt->n_wrt;
  int n_y, n_pars, n_z, n_dir_p;
  max_model(models, n_models, w, &n_y, &n_pars, &n_z, &n_dir_p);
  const int n_vals = n_y + n_pars;
  Exec E;
  memset(&E, 0, sizeof E);
  E.models = models;
  E.T = T;
  E.opt = opt;
  E.sink = sink;
  E.tape = tape;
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
      if (tape && status < 0 && tape->failed_node < 0) {
        tape->failed_node = k;
        tape->failed_rc = status;
      }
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
  ot_event_state_free(E.ev);
  free(E.p_ev);
  return rc;
}

int ot_run(const OtModel *models, int n_models, const OtTree *T, const OtStart *start,
           const OtOptions *opt, const OtSink *sink) {
  return run_tree(models, n_models, T, start, opt, sink, NULL);
}

/* ------------------------------------------------------------------ */
/* Taped forward                                                       */
/* ------------------------------------------------------------------ */

void ot_tape_free(OtTape *tp) {
  if (!tp) return;
  for (int o = 0; tp->rec && o < tp->T.n_ops; o++) {
    OpRec *R = &tp->rec[o];
    free(R->x_in);
    free(R->p);
    free(R->p_mid);
    free(R->pts);
    free(R->pred);
    da_free(R->da);
  }
  free(tp->rec);
  free(tp->models);
  for (size_t i = 0; i < sizeof tp->own_i / sizeof tp->own_i[0]; i++) free(tp->own_i[i]);
  free(tp->own_d);
  free(tp->op_model);
  free(tp->root_P);
  free(tp->root_of_node);
  free(tp->root_P_off);
  free(tp->root_x_off);
  free(tp->row_op);
  free(tp->row_pt);
  free(tp->row_t);
  free(tp->row_x_off);
  free(tp->row_p_off);
  free(tp->row_x);
  free(tp->row_p);
  free(tp);
}

static int *dup_i(const int *src, int n) {
  if (!src) return NULL;
  int *d = (int *)malloc(nz(n) * sizeof(int));
  if (d && n > 0) memcpy(d, src, (size_t)n * sizeof(int));
  return d;
}

/* A tape with copies of the models, the tree and the roots' P (n_roots checked). */
static OtTape *tape_new(const OtModel *models, int n_models, const OtTree *T,
                        const OtStart *start, const OtOptions *opt) {
  OtTape *tp = (OtTape *)calloc(1, sizeof(OtTape));
  if (!tp) return NULL;
  tp->failed_node = -1;
  tp->opt = *opt;
  tp->n_models = n_models;
  tp->models = (OtModel *)malloc((size_t)n_models * sizeof(OtModel));
  const int nn = T->n_nodes, no = T->n_ops;
  const int *src[12] = {T->parent, T->model,  T->flags,   T->op_start, T->op_count, T->op_code,
                        T->op_flags, T->op_tau, T->op_iarg, T->op_darg, T->iargs, NULL};
  const int len[12] = {nn, nn, nn, nn, nn, no, no, no, no, no, T->n_iargs, 0};
  int ok = tp->models != NULL;
  for (int i = 0; i < 11; i++) {
    tp->own_i[i] = dup_i(src[i], len[i]);
    if (src[i] && !tp->own_i[i]) ok = 0;
  }
  tp->own_d = dup_d(T->dargs, T->n_dargs);
  tp->op_model = (int *)malloc(nz(no) * sizeof(int));
  tp->rec = (OpRec *)calloc(nz(no), sizeof(OpRec));
  tp->root_of_node = (int *)malloc(nz(nn) * sizeof(int));
  if (!ok || !tp->own_d || !tp->op_model || !tp->rec || !tp->root_of_node) {
    ot_tape_free(tp);
    return NULL;
  }
  memcpy(tp->models, models, (size_t)n_models * sizeof(OtModel));
  OtTree C = {nn,          tp->own_i[0], tp->own_i[1], tp->own_i[2], tp->own_i[3],
              tp->own_i[4], no,          tp->own_i[5], tp->own_i[6], tp->own_i[7],
              tp->own_i[8], tp->own_i[9], T->n_iargs,  tp->own_i[10], T->n_dargs,
              tp->own_d};
  tp->T = C;
  ot_models_of(&tp->T, n_models, tp->op_model, NULL);
  int n_roots = 0;
  for (int k = 0; k < nn; k++) tp->root_of_node[k] = T->parent[k] < 0 ? n_roots++ : -1;
  tp->n_roots = n_roots;
  tp->root_P_off = (size_t *)malloc(nz(n_roots + 1) * sizeof(size_t));
  tp->root_x_off = (size_t *)malloc(nz(n_roots + 1) * sizeof(size_t));
  if (!tp->root_P_off || !tp->root_x_off) {
    ot_tape_free(tp);
    return NULL;
  }
  const int w = opt->n_wrt;
  size_t po = 0, xo = 0;
  for (int k = 0, r = 0; k < nn; k++) {
    if (T->parent[k] >= 0) continue;
    const OtModel *M = &models[T->model[k]];
    tp->root_P_off[r] = po;
    tp->root_x_off[r] = xo;
    po += (size_t)w * M->n_pars;
    xo += (size_t)M->n_y;
    r++;
  }
  tp->root_P_off[n_roots] = po;
  tp->root_x_off[n_roots] = xo;
  tp->root_P = (double *)calloc(nz((int)po), sizeof(double));
  if (!tp->root_P) {
    ot_tape_free(tp);
    return NULL;
  }
  for (int k = 0, r = 0; k < nn; k++) {
    if (T->parent[k] >= 0) continue;
    const OtModel *M = &models[T->model[k]];
    if (start->states[r].P && w > 0)
      memcpy(tp->root_P + tp->root_P_off[r], start->states[r].P,
             (size_t)w * M->n_pars * sizeof(double));
    r++;
  }
  return tp;
}

int ot_run_taped(const OtModel *models, int n_models, const OtTree *T, const OtStart *start,
                 const OtOptions *opt, const OtSink *sink, OtTape **out) {
  const double cap = opt && opt->max_tape_bytes > 0 ? opt->max_tape_bytes : INFINITY;
  return ot_run_taped_held(models, n_models, T, start, opt, sink, cap, out);
}

int ot_run_taped_held(const OtModel *models, int n_models, const OtTree *T,
                      const OtStart *start, const OtOptions *opt, const OtSink *sink,
                      double max_held_bytes, OtTape **out) {
  if (!out) return OT_BAD_TREE;
  *out = NULL;
  int rc = check_tree(models, n_models, T, opt, 1);
  if (rc != 0) return rc;
  int n_roots = 0;
  for (int k = 0; k < T->n_nodes; k++) n_roots += T->parent[k] < 0;
  if (!start || start->n_roots != n_roots || (n_roots > 0 && !start->states)) return OT_BAD_TREE;
  OtTape *tp = tape_new(models, n_models, T, start, opt);
  if (!tp) return OT_NO_MEMORY;
  tp->held_cap = max_held_bytes >= 0 ? max_held_bytes : INFINITY;
  rc = run_tree(models, n_models, T, start, opt, sink, tp);
  if (rc != 0) {
    ot_tape_free(tp);
    return rc;
  }
  *out = tp;
  return 0;
}

int ot_tape_rows(const OtTape *tp) { return tp ? tp->n_rows : 0; }
int ot_tape_cot_len(const OtTape *tp) { return tp ? tp->cot_len : 0; }
int ot_tape_failed_node(const OtTape *tp) { return tp ? tp->failed_node : -1; }
double ot_tape_bytes(const OtTape *tp) { return tp ? tp->held : 0.0; }
int ot_tape_recomputes(const OtTape *tp) { return tp ? tp->recompute : 0; }

/* ------------------------------------------------------------------ */
/* Backward                                                            */
/* ------------------------------------------------------------------ */

/* v = (A^+)^T mu for A m x n column-major of full column rank (overwritten): with the
 * pivoted Householder QR A P = Q R of lstsq, A^+ = P R^-1 Q^T, so v = Q R^-T P^T mu.
 * work: 3n. Returns 0 or OT_SINGULAR. */
static int lstsq_t(int m, int n, double *A, const double *mu, double *v, int *perm,
                   double *work) {
  double *rdiag = work, *vhead = work + n, *vv = work + 2 * n;
  double rmax = 0.0;
  for (int j = 0; j < n; j++) perm[j] = j;
  for (int c = 0; c < n; c++) {
    int best = c;
    double bn = -1.0;
    for (int j = c; j < n; j++) {
      double s = 0.0;
      for (int i = c; i < m; i++) s += A[(size_t)j * m + i] * A[(size_t)j * m + i];
      if (s > bn) {
        bn = s;
        best = j;
      }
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
    a[c] -= alpha;
    double s2 = 0.0;
    for (int i = c; i < m; i++) s2 += a[i] * a[i];
    for (int j = c + 1; j < n; j++) {
      double *b = A + (size_t)j * m, d = 0.0;
      for (int i = c; i < m; i++) d += a[i] * b[i];
      d = 2.0 * d / s2;
      for (int i = c; i < m; i++) b[i] -= d * a[i];
    }
    rdiag[c] = alpha;
    vhead[c] = a[c];
    vv[c] = s2;
  }
  /* R^T z = P^T mu (R's strict upper part in A above the diagonal), z into v[0, n) */
  for (int c = 0; c < n; c++) {
    double s = mu[perm[c]];
    for (int i = 0; i < c; i++) s -= A[(size_t)c * m + i] * v[i];
    v[c] = s / rdiag[c];
  }
  for (int i = n; i < m; i++) v[i] = 0.0;
  /* v = Q z = H_0 H_1 ... H_{n-1} z */
  for (int c = n - 1; c >= 0; c--) {
    const double *a = A + (size_t)c * m;
    double d = vhead[c] * v[c];
    for (int i = c + 1; i < m; i++) d += a[i] * v[i];
    d = 2.0 * d / vv[c];
    v[c] -= d * vhead[c];
    for (int i = c + 1; i < m; i++) v[i] -= d * a[i];
  }
  return 0;
}

/* Scratch of the backward pass, sized for the largest model. */
typedef struct {
  OtTape *tp;
  double **cot;  /* per op: its rows' state cotangents (INTEGRATE: n_pts x n_y), or NULL */
  double **cotp; /* per op: its rows' derived cotangents' d/dp (n_pars), or NULL */
  double *grad;  /* dθ */
  double *G, *f, *f2, *v, *v2, *work, *mat, *mat2;
  int *perm;
} Back;

static void add_to(double *dst, const double *src, int n) {
  for (int i = 0; src && i < n; i++) dst[i] += src[i];
}

static double dot(const double *a, const double *b, int n) {
  double s = 0.0;
  for (int i = 0; i < n; i++) s += a[i] * b[i];
  return s;
}

static int set_vjp(Back *B, const OtModel *M, int o, double *lx, double *lp) {
  const OtTree *T = &B->tp->T;
  OpRec *R = &B->tp->rec[o];
  SetLayout L;
  set_layout(T, T->op_iarg[o], &L);
  const int n = M->n_y, np = M->n_pars, g = n + np;
  const int n_pre = L.n_fp + L.n_fx, n_post = L.n_qp + L.n_qx;
  double *wpre = B->v, *wpost = B->v2;
  memset(wpre, 0, nz(n_pre) * sizeof(double));
  memset(wpost, 0, nz(n_post) * sizeof(double));
  /* 4. variables: the constants, then pre_fn's (cx overrides fx) */
  for (int k = 0; k < L.n_cx; k++) lx[L.cx[k]] = 0.0;
  for (int k = 0; k < L.n_fx; k++) {
    wpre[L.n_fp + k] += lx[L.fx[k]];
    lx[L.fx[k]] = 0.0;
  }
  /* 3. post_fn at (x_in, p_mid): set simultaneously */
  for (int k = 0; k < L.n_qp; k++) wpost[k] = lp[L.qp[k]];
  for (int k = 0; k < L.n_qx; k++) wpost[L.n_qp + k] = lx[L.qx[k]];
  for (int k = 0; k < L.n_qp; k++) lp[L.qp[k]] = 0.0;
  for (int k = 0; k < L.n_qx; k++) lx[L.qx[k]] = 0.0;
  if (n_post > 0) {
    M->fns[L.post_fn].grad(n, R->clock, R->x_in, B->G, R->p_mid);
    for (int k = 0; k < n_post; k++) {
      if (wpost[k] == 0.0) continue;
      const double *gk = B->G + (size_t)k * g;
      for (int i = 0; i < n; i++) lx[i] += wpost[k] * gk[i];
      for (int q = 0; q < np; q++) lp[q] += wpost[k] * gk[n + q];
    }
  }
  /* 2. parameters: the constants cut, pre_fn's pass on (cp overrides fp) */
  for (int k = 0; k < L.n_cp; k++) lp[L.cp[k]] = 0.0;
  for (int k = 0; k < L.n_fp; k++) {
    wpre[k] += lp[L.fp[k]];
    lp[L.fp[k]] = 0.0;
  }
  /* 1. pre_fn at the incoming (x, p) */
  if (n_pre > 0) {
    M->fns[L.pre_fn].grad(n, R->clock, R->x_in, B->G, R->p);
    for (int k = 0; k < n_pre; k++) {
      if (wpre[k] == 0.0) continue;
      const double *gk = B->G + (size_t)k * g;
      for (int i = 0; i < n; i++) lx[i] += wpre[k] * gk[i];
      for (int q = 0; q < np; q++) lp[q] += wpre[k] * gk[n + q];
    }
  }
  for (int i = 0; i < n; i++)
    if (!isfinite(lx[i])) return OT_NONFINITE;
  for (int q = 0; q < np; q++)
    if (!isfinite(lp[q])) return OT_NONFINITE;
  return 0;
}

/* grad -= at_rows dO, per θ that moves the offset (at_rows may be infinite, e.g. ∂h/∂t of
 * sqrt(t) at a run's start: that is no contribution to the others). */
static void sub_moved(double *grad, double at_rows, const double *d_off, int w) {
  for (int r = 0; r < w; r++)
    if (d_off[r] != 0.0) grad[r] -= at_rows * d_off[r];
}

static int integrate_vjp(Back *B, const OtModel *M, int o, double *lx, double *lp) {
  OtTape *tp = B->tp;
  OpRec *R = &tp->rec[o];
  const int n = M->n_y, np = M->n_pars, w = tp->opt.n_wrt, m = R->n_pts;
  double *c = (double *)calloc(nz(m * n), sizeof(double));
  double *lam0 = (double *)calloc(nz(n), sizeof(double));
  double *grad = (double *)calloc(nz(np), sizeof(double));
  double *pred = NULL;
  DaTape *tmp = NULL;
  int rc = 0;
  if (!c || !lam0 || !grad) {
    rc = OT_NO_MEMORY;
    goto done;
  }
  if (B->cot[o]) memcpy(c, B->cot[o], (size_t)m * n * sizeof(double));
  for (int i = 0; i < n; i++) c[(size_t)(m - 1) * n + i] += lx[i];
  if (R->t_end == R->clock) {
    for (int k = 0; k < m; k++) add_to(lam0, c + (size_t)k * n, n);
  } else {
    DaTape *da = R->da;
    if (!da) {
      /* the recompute mode: this op's tape again (same steps: a deterministic solver) */
      pred = (double *)malloc(nz(m * n) * sizeof(double));
      if (!pred) {
        rc = OT_NO_MEMORY;
        goto done;
      }
      if ((rc = tape_record(tp, M, R, pred, &tmp)) != 0) goto done;
      da = tmp;
    }
    rc = ot_of_da(da_backward(da, (intptr_t)M->vjp, 0, np, c, grad, lam0));
    if (rc != 0) goto done;
  }
  const int *tau_of = tp->T.op_tau;
  if (tau_of && tau_of[o] >= 0 && w > 0) {
    /* moving boundaries: S -= f dτ_start, S += f dτ_end, transposed; λ after the op without
     * its own rows' cotangents at the end, as MxlPy's _integrate_vjp */
    const double *dtau = tp->T.dargs + tau_of[o];
    M->rhs(n, R->t_end, R->pred + (size_t)(m - 1) * n, B->f, R->p);
    M->rhs(n, R->clock, R->x_in, B->f2, R->p);
    const double at_end = dot(lx, B->f, n), at_start = dot(lam0, B->f2, n);
    for (int r = 0; r < w; r++) B->grad[r] += at_end * dtau[w + r] - at_start * dtau[r];
    /* the output offset: each row S - f(x_row, t_row) dO, transposed on the rows' own
     * cotangents (no λ of later ops) */
    const double *d_off = dtau + 2 * (size_t)w;
    const int moves = any_nonzero(d_off, w);
    double at_rows = 0.0;
    for (int k = 0; moves && B->cot[o] && k < m - 1; k++) {
      const double *ck = B->cot[o] + (size_t)k * n;
      if (!any_nonzero(ck, n)) continue;
      M->rhs(n, R->pts[k], R->pred + (size_t)k * n, B->f, R->p);
      at_rows += dot(ck, B->f, n);
    }
    sub_moved(B->grad, at_rows, d_off, w);
  }
  add_to(lp, grad, np);
  add_to(lp, B->cotp[o], np);
  memcpy(lx, lam0, (size_t)n * sizeof(double));
done:
  da_free(tmp);
  free(pred);
  free(c);
  free(lam0);
  free(grad);
  return rc;
}

/* The transposed implicit function theorem: forward [J; L] S = [-df/dp dp; L S_in], so for
 * a cotangent mu of the steady state, v = [J; L]^+T mu gives λ_in = L^T v_L and
 * λ_p = -df/dp^T v_J (vjp). */
static int steady_vjp(Back *B, const OtModel *M, int o, double *lx, double *lp) {
  OpRec *R = &B->tp->rec[o];
  const int n = M->n_y, nl = M->n_link, m = n + nl;
  double *mu = B->f, *A = B->mat, *J = B->mat2, *v = B->v;
  for (int i = 0; i < n; i++) mu[i] = lx[i] + (B->cot[o] ? B->cot[o][i] : 0.0);
  if (jacobian_at(M, R->clock, R->x_in, R->p, J) != 0) return OT_NO_MEMORY;
  for (int c = 0; c < n; c++) {
    for (int i = 0; i < n; i++) A[(size_t)c * m + i] = J[(size_t)c * n + i];
    for (int l = 0; l < nl; l++) A[(size_t)c * m + n + l] = M->link[(size_t)l * n + c];
  }
  int rc = lstsq_t(m, n, A, mu, v, B->perm, B->work);
  if (rc != 0) return rc;
  for (int i = 0; i < n; i++) {
    double s = 0.0;
    for (int l = 0; l < nl; l++) s += M->link[(size_t)l * n + i] * v[n + l];
    lx[i] = s;
  }
  M->vjp(n, R->clock, R->x_in, v, R->p, B->f2, B->v2);
  for (int q = 0; q < M->n_pars; q++) {
    if (!isfinite(B->v2[q])) return OT_NONFINITE;
    lp[q] += B->v2[q];
  }
  add_to(lp, B->cotp[o], M->n_pars);
  for (int i = 0; i < n; i++)
    if (!isfinite(lx[i])) return OT_NONFINITE;
  return 0;
}

/* SWITCH: the target's cotangents back to their source slots, added slots' into dθ through
 * their default rows. (tx, tp) in the target model, (sx, sp) in the source. */
static void switch_vjp(Back *B, int o, const double *tx, const double *tpar, double *sx,
                       double *sp) {
  const OtTape *tp = B->tp;
  const OtTree *T = &tp->T;
  const int *a = T->iargs + T->op_iarg[o];
  const OtModel *N = &tp->models[a[0]], *S = &tp->models[tp->op_model[o]];
  const int *src = a + 1;
  const double *d = T->dargs + T->op_darg[o];
  const int w = tp->opt.n_wrt;
  int n_add = 0;
  for (int i = 0; i < N->n_y + N->n_pars; i++) n_add += src[i] < 0;
  const double *rows = d + n_add;
  memset(sx, 0, nz(S->n_y) * sizeof(double));
  memset(sp, 0, nz(S->n_pars) * sizeof(double));
  int slot = 0;
  for (int i = 0; i < N->n_y + N->n_pars; i++) {
    const int is_x = i < N->n_y;
    const double lam = is_x ? tx[i] : tpar[i - N->n_y];
    if (src[i] >= 0) {
      (is_x ? sx : sp)[src[i]] += lam;
    } else {
      for (int r = 0; r < w; r++) B->grad[r] += lam * rows[(size_t)slot * w + r];
      slot++;
    }
  }
}

/* Every row's cotangent onto its op: states into cot (an INTEGRATE's at its point), a
 * derived value's through derived_grad into cot and cotp, and -dO ∂h/∂t (derived_dt) into
 * dθ where the op's output offset moves. */
static int scatter_rows(Back *B, const double *row_cot) {
  OtTape *tp = B->tp;
  size_t off = 0;
  for (int r = 0; r < tp->n_rows && row_cot; r++) {
    const int o = tp->row_op[r], code = tp->T.op_code[o];
    const OtModel *M = &tp->models[tp->op_model[o]];
    const int n = M->n_y, np = M->n_pars, nd = M->n_derived;
    const double *c = row_cot + off;
    off += (size_t)(n + nd);
    const int pts = code == OT_INTEGRATE ? tp->rec[o].n_pts : 1;
    if (!B->cot[o] && !(B->cot[o] = (double *)calloc(nz(pts * n), sizeof(double))))
      return OT_NO_MEMORY;
    double *dst = B->cot[o] + (size_t)(code == OT_INTEGRATE ? tp->row_pt[r] : 0) * n;
    add_to(dst, c, n);
    if (!any_nonzero(c + n, nd)) continue;
    /* derived cotangents: not of an EMIT_STATE (MxlPy: weight variables only there) */
    if (code == OT_EMIT_STATE || !M->derived_grad) return OT_UNSUPPORTED;
    if (!B->cotp[o] && !(B->cotp[o] = (double *)calloc(nz(np), sizeof(double))))
      return OT_NO_MEMORY;
    M->derived_grad(n, tp->row_t[r], tp->row_x + tp->row_x_off[r], B->G,
                    tp->row_p + tp->row_p_off[r]);
    for (int d = 0; d < nd; d++) {
      const double cd = c[n + d];
      if (cd == 0.0) continue;
      const double *gd = B->G + (size_t)d * (n + np);
      for (int i = 0; i < n; i++) dst[i] += cd * gd[i];
      for (int q = 0; q < np; q++) B->cotp[o][q] += cd * gd[n + q];
    }
    const int tau = tp->T.op_tau ? tp->T.op_tau[o] : -1, w = tp->opt.n_wrt;
    const double *d_off = tau >= 0 ? tp->T.dargs + tau + 2 * (size_t)w : NULL;
    if (d_off && M->derived_dt && any_nonzero(d_off, w)) {
      M->derived_dt(n, tp->row_t[r], tp->row_x + tp->row_x_off[r], B->G,
                    tp->row_p + tp->row_p_off[r]);
      double s = 0.0;
      for (int d = 0; d < nd; d++)
        if (c[n + d] != 0.0) s += c[n + d] * B->G[d];
      sub_moved(B->grad, s, d_off, w);
    }
  }
  return 0;
}

int ot_backward(OtTape *tp, const double *row_cot, double *out_grad, double *out_root_lam) {
  if (!tp || (tp->opt.n_wrt > 0 && !out_grad)) return OT_BAD_TREE;
  if (tp->failed_node >= 0) return tp->failed_rc;
  const OtTree *T = &tp->T;
  const int w = tp->opt.n_wrt, nn = T->n_nodes;
  int n_y = 0, n_pars = 0, n_g = 0, n_link = 0;
  for (int m = 0; m < tp->n_models; m++) {
    const OtModel *M = &tp->models[m];
    if (M->n_y > n_y) n_y = M->n_y;
    if (M->n_pars > n_pars) n_pars = M->n_pars;
    if (M->n_link > n_link) n_link = M->n_link;
    const int outs = (M->n_y + M->n_pars > M->n_derived ? M->n_y + M->n_pars : M->n_derived);
    if (outs * (M->n_y + M->n_pars) > n_g) n_g = outs * (M->n_y + M->n_pars);
  }
  const int big = n_y + n_pars + n_link;
  Back B;
  memset(&B, 0, sizeof B);
  B.tp = tp;
  B.cot = (double **)calloc(nz(T->n_ops), sizeof(double *));
  B.cotp = (double **)calloc(nz(T->n_ops), sizeof(double *));
  B.grad = (double *)calloc(nz(w), sizeof(double));
  B.G = (double *)malloc(nz(n_g) * sizeof(double));
  B.f = (double *)malloc(nz(big) * sizeof(double));
  B.f2 = (double *)malloc(nz(big) * sizeof(double));
  B.v = (double *)malloc(nz(big) * sizeof(double));
  B.v2 = (double *)malloc(nz(big) * sizeof(double));
  B.work = (double *)malloc(nz(3 * n_y) * sizeof(double));
  B.mat = (double *)malloc(nz((n_y + n_link) * n_y) * sizeof(double));
  B.mat2 = (double *)malloc(nz(n_y * n_y) * sizeof(double));
  B.perm = (int *)malloc(nz(n_y) * sizeof(int));
  /* per node the cotangent of its final state, summed over its children (from) */
  double **acc_x = (double **)calloc(nz(nn), sizeof(double *));
  double **acc_p = (double **)calloc(nz(nn), sizeof(double *));
  int *end_model = (int *)malloc(nz(nn) * sizeof(int));
  /* working cotangents (two pairs: a SWITCH maps one onto the other) and the POP stack */
  double *lx = (double *)malloc(nz(n_y) * sizeof(double));
  double *lp = (double *)malloc(nz(n_pars) * sizeof(double));
  double *lx2 = (double *)malloc(nz(n_y) * sizeof(double));
  double *lp2 = (double *)malloc(nz(n_pars) * sizeof(double));
  double *stack = (double *)malloc(nz(n_pars * (T->n_ops > 0 ? T->n_ops : 1)) * sizeof(double));
  int rc = 0;
  if (!B.cot || !B.cotp || !B.grad || !B.G || !B.f || !B.f2 || !B.v || !B.v2 || !B.work ||
      !B.mat || !B.mat2 || !B.perm || !acc_x || !acc_p || !end_model || !lx || !lp || !lx2 ||
      !lp2 || !stack) {
    rc = OT_NO_MEMORY;
    goto done;
  }
  ot_models_of(T, tp->n_models, NULL, end_model);
  for (int k = 0; k < nn; k++) {
    const OtModel *M = &tp->models[end_model[k]];
    acc_x[k] = (double *)calloc(nz(M->n_y), sizeof(double));
    acc_p[k] = (double *)calloc(nz(M->n_pars), sizeof(double));
    if (!acc_x[k] || !acc_p[k]) {
      rc = OT_NO_MEMORY;
      goto done;
    }
  }
  if ((rc = scatter_rows(&B, row_cot)) != 0) goto done;
  if (out_root_lam) memset(out_root_lam, 0, tp->root_x_off[tp->n_roots] * sizeof(double));
  /* children follow their parents (preorder): every node's children are done before it */
  for (int k = nn - 1; k >= 0 && rc == 0; k--) {
    const OtModel *M = &tp->models[end_model[k]];
    memcpy(lx, acc_x[k], (size_t)M->n_y * sizeof(double));
    memcpy(lp, acc_p[k], (size_t)M->n_pars * sizeof(double));
    int depth = 0;
    for (int o = T->op_start[k] + T->op_count[k] - 1; o >= T->op_start[k] && rc == 0; o--) {
      const OtModel *Mo = &tp->models[tp->op_model[o]];
      switch (T->op_code[o]) {
        case OT_SET:
          rc = set_vjp(&B, Mo, o, lx, lp);
          break;
        case OT_INTEGRATE:
          rc = integrate_vjp(&B, Mo, o, lx, lp);
          break;
        case OT_STEADY:
          rc = steady_vjp(&B, Mo, o, lx, lp);
          break;
        case OT_POP:
          /* the restored values' cotangents go back to the matching PUSH */
          memcpy(stack + (size_t)depth * n_pars, lp, (size_t)Mo->n_pars * sizeof(double));
          depth++;
          memset(lp, 0, (size_t)Mo->n_pars * sizeof(double));
          break;
        case OT_PUSH:
          depth--;
          add_to(lp, stack + (size_t)depth * n_pars, Mo->n_pars);
          break;
        case OT_EMIT_STATE:
          add_to(lx, B.cot[o], Mo->n_y);
          break;
        case OT_SWITCH: {
          switch_vjp(&B, o, lx, lp, lx2, lp2);
          double *t = lx;
          lx = lx2;
          lx2 = t;
          t = lp;
          lp = lp2;
          lp2 = t;
          break;
        }
        default:
          break;
      }
    }
    if (rc != 0) break;
    const OtModel *M0 = &tp->models[T->model[k]];
    const int par = T->parent[k];
    if (par >= 0) {
      add_to(acc_x[par], lx, M0->n_y);
      add_to(acc_p[par], lp, M0->n_pars);
    } else {
      const int r = tp->root_of_node[k];
      const double *P = tp->root_P + tp->root_P_off[r];
      for (int j = 0; j < w; j++) B.grad[j] += dot(P + (size_t)j * M0->n_pars, lp, M0->n_pars);
      if (out_root_lam)
        memcpy(out_root_lam + tp->root_x_off[r], lx, (size_t)M0->n_y * sizeof(double));
    }
  }
  for (int j = 0; rc == 0 && j < w; j++) {
    if (!isfinite(B.grad[j])) rc = OT_NONFINITE;
    out_grad[j] = B.grad[j];
  }
done:
  for (int o = 0; B.cot && o < T->n_ops; o++) free(B.cot[o]);
  for (int o = 0; B.cotp && o < T->n_ops; o++) free(B.cotp[o]);
  for (int k = 0; acc_x && k < nn; k++) free(acc_x[k]);
  for (int k = 0; acc_p && k < nn; k++) free(acc_p[k]);
  free(B.cot);
  free(B.cotp);
  free(B.grad);
  free(B.G);
  free(B.f);
  free(B.f2);
  free(B.v);
  free(B.v2);
  free(B.work);
  free(B.mat);
  free(B.mat2);
  free(B.perm);
  free(acc_x);
  free(acc_p);
  free(end_model);
  free(lx);
  free(lp);
  free(lx2);
  free(lp2);
  free(stack);
  return rc;
}
