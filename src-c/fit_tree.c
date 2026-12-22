/*
 * fit_tree.c — see fit_tree.h.
 */
#include "fit_tree.h"

#include <math.h>
#include <stdlib.h>
#include <string.h>

struct TreeProblem {
  int n_models;
  OtModel *models;
  /* the tree (owned copies) */
  int n_nodes, n_ops, n_iargs, n_dargs;
  int *parent, *node_model, *flags, *op_start, *op_count;
  int *op_model; /* the model each op runs in (ot_models_of): a row's targets are its op's */
  int *op_code, *op_flags, *op_tau, *op_iarg, *op_darg, *iargs;
  double *dargs;
  /* roots */
  int n_roots;
  int *root_node;
  size_t *root_x_off, *root_p_off;
  double *root_x, *root_p;
  /* fitted parameters and targets, per model */
  int n_theta;
  int *theta_idx;
  /* dargs slots of fitted parameters a SWITCH adds: θ[fed_theta[i]] goes into
   * dargs[fed_slot[i]] before every run (feed_switches) */
  int n_fed;
  int *fed_slot, *fed_theta;
  int n_targets;
  int *target_kind, *target_index;
  double *target_scale;
  /* observations per node */
  int *obs_off, *obs_n;
  int n_points;
  double *data_y;
  int solver_id;
  double rtol, atol;
  /* scratch for one evaluation */
  OtState *states;
  double *p_work, *P_work, *S_work;
  int *rows_seen;
  int max_derived, max_g;
  double *derived, *grad;
  /* host experiments (tree_problem_set_host) */
  int n_host, host_rows;
  int *host_m, *host_off;
  HostExpFn host_fn;
  double *host_res, *host_jac;
  /* models with events: the last evaluation's Jacobian (tree_residuals) */
  int has_events;
  double *cache, *cache_theta; /* (n_targets * n_points) x n_theta, natural θ */
  int cached;
};

void tree_problem_free(TreeProblem *Q) {
  if (!Q) return;
  free(Q->models);
  free(Q->parent);
  free(Q->node_model);
  free(Q->op_model);
  free(Q->flags);
  free(Q->op_start);
  free(Q->op_count);
  free(Q->op_code);
  free(Q->op_iarg);
  free(Q->op_darg);
  free(Q->op_flags);
  free(Q->op_tau);
  free(Q->iargs);
  free(Q->dargs);
  free(Q->root_node);
  free(Q->root_x_off);
  free(Q->root_p_off);
  free(Q->root_x);
  free(Q->root_p);
  free(Q->theta_idx);
  free(Q->fed_slot);
  free(Q->fed_theta);
  free(Q->target_kind);
  free(Q->target_index);
  free(Q->target_scale);
  free(Q->obs_off);
  free(Q->obs_n);
  free(Q->data_y);
  free(Q->states);
  free(Q->p_work);
  free(Q->P_work);
  free(Q->S_work);
  free(Q->rows_seen);
  free(Q->derived);
  free(Q->grad);
  free(Q->host_m);
  free(Q->host_off);
  free(Q->host_res);
  free(Q->host_jac);
  free(Q->cache);
  free(Q->cache_theta);
  free(Q);
}

int tree_m(const TreeProblem *Q) { return Q->n_targets * Q->n_points + Q->host_rows; }

int tree_problem_set_host(TreeProblem *Q, int n_host, const int *host_m, intptr_t fn) {
  if (!Q || n_host < 0 || (n_host > 0 && (!host_m || !fn)) || Q->n_host > 0) return -3;
  int rows = 0, max_m = 0;
  for (int h = 0; h < n_host; h++) {
    if (host_m[h] < 0) return -3;
    rows += host_m[h];
    if (host_m[h] > max_m) max_m = host_m[h];
  }
  const size_t nh = (size_t)(n_host > 0 ? n_host : 1);
  Q->host_m = (int *)malloc(nh * sizeof(int));
  Q->host_off = (int *)malloc(nh * sizeof(int));
  Q->host_res = (double *)malloc((size_t)(max_m > 0 ? max_m : 1) * sizeof(double));
  Q->host_jac = (double *)malloc((size_t)(max_m > 0 ? max_m : 1) *
                                 (size_t)(Q->n_theta > 0 ? Q->n_theta : 1) * sizeof(double));
  if (!Q->host_m || !Q->host_off || !Q->host_res || !Q->host_jac) return -1;
  int off = Q->n_targets * Q->n_points;
  for (int h = 0; h < n_host; h++) {
    Q->host_m[h] = host_m[h];
    Q->host_off[h] = off;
    off += host_m[h];
  }
  Q->n_host = n_host;
  Q->host_rows = rows;
  Q->host_fn = (HostExpFn)fn;
  return 0;
}

/* Host experiment h at θ: its residual rows into fvec (0 if it failed) and, with fjac, its
 * Jacobian rows (log chain applied; 0 if it failed). Returns 1 if it failed. */
static int host_eval(TreeProblem *Q, int h, const double *theta, double *fvec,
                     const int *log_flags, double *fjac, int ldfjac) {
  const int m = Q->host_m[h], off = Q->host_off[h], w = Q->n_theta;
  double *r = Q->host_res;
  int bad = Q->host_fn(h, w, theta, fjac != NULL, r, fjac ? Q->host_jac : NULL) != 0;
  for (int i = 0; i < m && !bad; i++) bad = !isfinite(r[i]);
  for (int i = 0; fjac && i < m * w && !bad; i++) bad = !isfinite(Q->host_jac[i]);
  for (int i = 0; fvec && i < m; i++) fvec[off + i] = bad ? 0.0 : r[i];
  for (int c = 0; fjac && c < w; c++) {
    for (int i = 0; i < m; i++) {
      double d = bad ? 0.0 : Q->host_jac[(size_t)c * m + i];
      if (log_flags && log_flags[c]) d *= theta[c];
      fjac[(size_t)(off + i) + (size_t)c * ldfjac] = d;
    }
  }
  return bad;
}

static void *dup(const void *src, size_t bytes) {
  void *p = malloc(bytes > 0 ? bytes : 1);
  if (p && src && bytes > 0) memcpy(p, src, bytes);
  return p;
}

static size_t data_index(const TreeProblem *Q, int k, int t, int j) {
  return (size_t)Q->n_targets * Q->obs_off[k] + (size_t)t * Q->obs_n[k] + j;
}

/* Whether target t exists in a model node k hands rows on in: the models of its recording
 * ops (INTEGRATE / STEADY with rows, EMIT_STATE) whose rows an EMIT hands on, statically;
 * the node's start model if it hands none on (it then fails at run time anyway). */
static int node_has_target(const TreeProblem *Q, int k, int t) {
  const int s = Q->op_start[k], e = s + Q->op_count[k];
  int any = 0, buf = s; /* first op whose rows are still in the buffer */
  for (int o = s; o < e; o++) {
    const int code = Q->op_code[o];
    if (code == OT_RESTART || code == OT_DISCARD) buf = o + 1;
    if (code != OT_EMIT && code != OT_EMIT_STATE) continue;
    const int from = code == OT_EMIT ? buf : o, to = code == OT_EMIT ? o : o + 1;
    for (int r = from; r < to; r++) {
      const int *a = Q->iargs + Q->op_iarg[r];
      const int rows = Q->op_code[r] == OT_INTEGRATE ? a[0]
                       : Q->op_code[r] == OT_STEADY  ? a[3]
                                                     : Q->op_code[r] == OT_EMIT_STATE;
      if (rows <= 0) continue;
      any = 1;
      if (Q->target_index[Q->op_model[r] * Q->n_targets + t] >= 0) return 1;
    }
    if (code == OT_EMIT) buf = o + 1;
  }
  return !any && Q->target_index[Q->node_model[k] * Q->n_targets + t] >= 0;
}

/* The fitted parameters the tree's SWITCHes add (src_p = -1, fed by θ in the target model):
 * their dargs slots, with the default's row set to the unit row of its θ. Called after
 * ot_check, which checks the nodes' ops only. Returns 0, -1 out of memory. */
static int find_fed(TreeProblem *Q) {
  const int w = Q->n_theta;
  size_t cap = 1;
  for (int k = 0; k < Q->n_nodes; k++)
    for (int o = Q->op_start[k]; o < Q->op_start[k] + Q->op_count[k]; o++)
      cap += Q->op_code[o] == OT_SWITCH ? (size_t)w : 0;
  Q->fed_slot = (int *)malloc(cap * sizeof(int));
  Q->fed_theta = (int *)malloc(cap * sizeof(int));
  if (!Q->fed_slot || !Q->fed_theta) return -1;
  for (int k = 0; k < Q->n_nodes; k++) {
    for (int o = Q->op_start[k]; o < Q->op_start[k] + Q->op_count[k]; o++) {
      if (Q->op_code[o] != OT_SWITCH) continue;
      const int *a = Q->iargs + Q->op_iarg[o];
      const int target = a[0], n_y = Q->models[target].n_y, n_pars = Q->models[target].n_pars;
      const int *src_p = a + 1 + n_y;
      int n_add = 0, slot = 0;
      for (int i = 0; i < n_y + n_pars; i++) n_add += a[1 + i] < 0;
      for (int i = 0; i < n_y; i++) slot += a[1 + i] < 0;
      for (int q = 0; q < n_pars; q++) {
        if (src_p[q] >= 0) continue;
        for (int r = 0; r < w; r++) {
          if (Q->theta_idx[target * w + r] != q) continue;
          double *row = Q->dargs + Q->op_darg[o] + n_add + (size_t)slot * w;
          for (int c = 0; c < w; c++) row[c] = c == r ? 1.0 : 0.0;
          Q->fed_slot[Q->n_fed] = Q->op_darg[o] + slot;
          Q->fed_theta[Q->n_fed++] = r;
        }
        slot++;
      }
    }
  }
  return 0;
}

/* Writes θ into the fitted parameters SWITCHes add (the problem's own dargs). */
static void feed_switches(TreeProblem *Q, const double *theta) {
  for (int i = 0; i < Q->n_fed; i++) Q->dargs[Q->fed_slot[i]] = theta[Q->fed_theta[i]];
}

int tree_problem_init(TreeProblem **out, int n_handles, const int *handles, int n_nodes,
                      const int *parent, const int *node_model, const int *op_start,
                      const int *op_count, int n_ops, const int *op_code, const int *op_flags,
                      const int *op_tau, const int *op_iarg, const int *op_darg, int n_iargs, const int *iargs, int n_dargs,
                      const double *dargs, const double *root_x, const double *root_p,
                      int n_theta, const int *theta_idx, int n_targets, const int *target_kind,
                      const int *target_index, const double *target_scale, const int *obs_off,
                      const int *obs_n, int n_points, const double *data_y, int solver_id,
                      double rtol, double atol) {
  *out = NULL;
  if (n_handles < 1 || n_nodes < 0 || n_theta < 0 || n_targets < 0 || n_points < 0) return -3;
  TreeProblem *Q = (TreeProblem *)calloc(1, sizeof(TreeProblem));
  if (!Q) return -1;
  Q->n_models = n_handles;
  Q->models = (OtModel *)malloc((size_t)n_handles * sizeof(OtModel));
  if (!Q->models) {
    tree_problem_free(Q);
    return -1;
  }
  for (int i = 0; i < n_handles; i++) {
    const OtModel *m = ot_model_get(handles[i]);
    if (!m) {
      tree_problem_free(Q);
      return -3;
    }
    Q->models[i] = *m;
    if (m->n_derived > Q->max_derived) Q->max_derived = m->n_derived;
    if (m->n_y + m->n_pars > Q->max_g) Q->max_g = m->n_y + m->n_pars;
  }
  const size_t ni = sizeof(int), nd = sizeof(double), nn = (size_t)n_nodes;
  Q->n_nodes = n_nodes;
  Q->n_ops = n_ops;
  Q->n_iargs = n_iargs;
  Q->n_dargs = n_dargs;
  Q->parent = (int *)dup(parent, nn * ni);
  Q->node_model = (int *)dup(node_model, nn * ni);
  Q->flags = (int *)calloc(nn > 0 ? nn : 1, ni);
  Q->op_start = (int *)dup(op_start, nn * ni);
  Q->op_count = (int *)dup(op_count, nn * ni);
  Q->op_code = (int *)dup(op_code, (size_t)n_ops * ni);
  Q->op_model = (int *)calloc(n_ops > 0 ? (size_t)n_ops : 1, ni);
  Q->op_iarg = (int *)dup(op_iarg, (size_t)n_ops * ni);
  Q->op_darg = (int *)dup(op_darg, (size_t)n_ops * ni);
  Q->op_flags = op_flags ? (int *)dup(op_flags, (size_t)n_ops * ni) : NULL;
  Q->op_tau = op_tau ? (int *)dup(op_tau, (size_t)n_ops * ni) : NULL;
  Q->iargs = (int *)dup(iargs, (size_t)n_iargs * ni);
  Q->dargs = (double *)dup(dargs, (size_t)n_dargs * nd);
  Q->n_theta = n_theta;
  Q->theta_idx = (int *)dup(theta_idx, (size_t)n_handles * n_theta * ni);
  Q->n_targets = n_targets;
  Q->target_kind = (int *)dup(target_kind, (size_t)n_targets * ni);
  Q->target_index = (int *)dup(target_index, (size_t)n_handles * n_targets * ni);
  Q->target_scale = (double *)dup(target_scale, (size_t)n_targets * nd);
  Q->obs_off = (int *)dup(obs_off, nn * ni);
  Q->obs_n = (int *)dup(obs_n, nn * ni);
  Q->n_points = n_points;
  Q->data_y = (double *)dup(data_y, (size_t)n_targets * n_points * nd);
  Q->solver_id = solver_id;
  Q->rtol = rtol;
  Q->atol = atol;
  Q->rows_seen = (int *)calloc(nn > 0 ? nn : 1, ni);
  Q->derived = (double *)malloc((size_t)(Q->max_derived > 0 ? Q->max_derived : 1) * nd);
  Q->grad = (double *)malloc((size_t)(Q->max_derived * Q->max_g > 0 ? Q->max_derived * Q->max_g : 1) * nd);
  if (!Q->parent || !Q->node_model || !Q->flags || !Q->op_start || !Q->op_count || !Q->op_code ||
      !Q->op_model ||
      !Q->op_iarg || !Q->op_darg || (op_flags && !Q->op_flags) || (op_tau && !Q->op_tau) || !Q->iargs || !Q->dargs || !Q->theta_idx || !Q->target_kind ||
      !Q->target_index || !Q->target_scale || !Q->obs_off || !Q->obs_n || !Q->data_y ||
      !Q->rows_seen || !Q->derived || !Q->grad) {
    tree_problem_free(Q);
    return -1;
  }
  /* checks: models, targets, θ, observations */
  int rc = 0;
  for (int k = 0; k < n_nodes && rc == 0; k++) {
    if (node_model[k] < 0 || node_model[k] >= n_handles) rc = -3;
    else if (obs_n[k] < 0 || (obs_n[k] > 0 && (obs_off[k] < 0 || obs_off[k] + obs_n[k] > n_points)))
      rc = -3;
    if (rc == 0 && obs_n[k] > 0) Q->flags[k] = OT_NODE_RECORD;
  }
  for (int t = 0; t < n_targets && rc == 0; t++) {
    if (!isfinite(target_scale[t]) || target_scale[t] == 0.0) rc = -3;
    for (int m = 0; m < n_handles && rc == 0; m++) {
      const OtModel *M = &Q->models[m];
      const int i = target_index[m * n_targets + t];
      const int bound = target_kind[t] == TARGET_STATE ? M->n_y : M->n_derived;
      if (i < -1 || i >= bound) rc = -3;
      if (rc == 0 && i >= 0 && target_kind[t] == TARGET_DERIVED && (!M->derived || !M->derived_grad))
        rc = -5;
    }
  }
  for (int m = 0; m < n_handles && rc == 0; m++) {
    for (int r = 0; r < n_theta && rc == 0; r++) {
      const int q = theta_idx[m * n_theta + r];
      if (q < -1 || q >= Q->models[m].n_pars) rc = -3;
      for (int r2 = 0; r2 < r && rc == 0; r2++)
        if (q >= 0 && theta_idx[m * n_theta + r2] == q) rc = -3;
    }
  }
  /* observation blocks must not overlap: every point belongs to one node */
  if (rc == 0) {
    int *seen = (int *)calloc((size_t)(n_points > 0 ? n_points : 1), ni);
    if (!seen) rc = -1;
    for (int k = 0; k < n_nodes && rc == 0; k++)
      for (int j = 0; j < obs_n[k] && rc == 0; j++)
        if (seen[obs_off[k] + j]++) rc = -3;
    for (int j = 0; j < n_points && rc == 0; j++)
      if (!seen[j]) rc = -3;
    free(seen);
  }
  if (rc == 0) {
    OtTree T = {n_nodes, Q->parent, Q->node_model, Q->flags, Q->op_start, Q->op_count, n_ops,
                Q->op_code, Q->op_flags, Q->op_tau, Q->op_iarg, Q->op_darg, n_iargs, Q->iargs, n_dargs,
                Q->dargs};
    OtOptions opt = {solver_id, rtol, atol, 0, n_theta, 0.0};
    if (ot_check(Q->models, n_handles, &T, &opt) != 0) rc = -3;
    else {
      ot_models_of(&T, n_handles, Q->op_model, NULL);
      rc = find_fed(Q);
    }
  }
  /* op_tau's dO needs ∂h/∂t of derived targets, which the fit doesn't evaluate */
  for (int t = 0; t < n_targets && rc == 0; t++)
    for (int o = 0; o < n_ops && rc == 0 && target_kind[t] == TARGET_DERIVED && op_tau; o++)
      for (int r = 0; r < n_theta && op_tau[o] >= 0; r++)
        if (dargs[op_tau[o] + 2 * n_theta + r] != 0.0) rc = -3;
  /* A target no model of a node's rows has must have no data there. One missing in some
   * stages only (an edit dropped it) is skipped in those rows whatever their data, as
   * MxlPy's residuals skip a stage's non-finite prediction. */
  for (int k = 0; k < n_nodes && rc == 0; k++) {
    for (int t = 0; t < n_targets && rc == 0; t++) {
      if (obs_n[k] == 0 || node_has_target(Q, k, t)) continue;
      for (int j = 0; j < obs_n[k]; j++)
        if (!isnan(data_y[data_index(Q, k, t, j)])) rc = -3;
    }
  }
  if (rc != 0) {
    tree_problem_free(Q);
    return rc;
  }
  /* roots */
  for (int k = 0; k < n_nodes; k++) Q->n_roots += parent[k] < 0;
  const size_t nr = (size_t)(Q->n_roots > 0 ? Q->n_roots : 1);
  Q->root_node = (int *)malloc(nr * ni);
  Q->root_x_off = (size_t *)malloc(nr * sizeof(size_t));
  Q->root_p_off = (size_t *)malloc(nr * sizeof(size_t));
  Q->states = (OtState *)calloc(nr, sizeof(OtState));
  size_t xs = 0, ps = 0;
  int ri = 0;
  for (int k = 0; k < n_nodes && Q->root_node; k++) {
    if (parent[k] >= 0) continue;
    const OtModel *M = &Q->models[node_model[k]];
    Q->root_node[ri] = k;
    if (Q->root_x_off) Q->root_x_off[ri] = xs;
    if (Q->root_p_off) Q->root_p_off[ri] = ps;
    xs += (size_t)M->n_y;
    ps += (size_t)M->n_pars;
    ri++;
  }
  Q->root_x = (double *)dup(root_x, xs * nd);
  Q->root_p = (double *)dup(root_p, ps * nd);
  const size_t w = (size_t)(n_theta > 0 ? n_theta : 1);
  Q->p_work = (double *)malloc((ps > 0 ? ps : 1) * nd);
  Q->P_work = (double *)calloc((ps > 0 ? ps : 1) * w, nd);
  Q->S_work = (double *)calloc((xs > 0 ? xs : 1) * w, nd);
  if (!Q->root_node || !Q->root_x_off || !Q->root_p_off || !Q->states || !Q->root_x ||
      !Q->root_p || !Q->p_work || !Q->P_work || !Q->S_work) {
    tree_problem_free(Q);
    return -1;
  }
  for (int m = 0; m < n_handles; m++) Q->has_events |= Q->models[m].events != NULL;
  if (Q->has_events) {
    const size_t rows = (size_t)n_targets * n_points;
    Q->cache = (double *)calloc((rows > 0 ? rows : 1) * w, nd);
    Q->cache_theta = (double *)malloc(w * nd);
    if (!Q->cache || !Q->cache_theta) {
      tree_problem_free(Q);
      return -1;
    }
  }
  *out = Q;
  return 0;
}

/* The root states at θ: p with θ written in; with sens, S = 0 and dp/dθ the selection. */
static void root_states(TreeProblem *Q, const double *theta, int sens) {
  const int w = Q->n_theta;
  for (int i = 0; i < Q->n_roots; i++) {
    const int m = Q->node_model[Q->root_node[i]];
    const OtModel *M = &Q->models[m];
    double *p = Q->p_work + Q->root_p_off[i];
    memcpy(p, Q->root_p + Q->root_p_off[i], (size_t)M->n_pars * sizeof(double));
    double *P = Q->P_work + w * Q->root_p_off[i];
    double *S = Q->S_work + w * Q->root_x_off[i];
    if (sens) {
      memset(P, 0, (size_t)w * M->n_pars * sizeof(double));
      memset(S, 0, (size_t)w * M->n_y * sizeof(double));
    }
    for (int r = 0; r < w; r++) {
      const int q = Q->theta_idx[m * w + r];
      if (q < 0) continue;
      p[q] = theta[r];
      if (sens) P[(size_t)r * M->n_pars + q] = 1.0;
    }
    Q->states[i].x = Q->root_x + Q->root_x_off[i];
    Q->states[i].p = p;
    Q->states[i].S = sens ? S : NULL;
    Q->states[i].P = sens ? P : NULL;
    Q->states[i].offset = 0.0;
    Q->states[i].clock = 0.0;
  }
}

typedef struct {
  TreeProblem *Q;
  double *fvec;      /* residuals */
  double *model_out; /* or NULL */
  double *fjac;      /* Jacobian mode */
  const int *log_flags;
  const double *theta;
  int ldfjac;
  int failed;        /* first failed node */
} Ctx;

static void fail(Ctx *c, int k) {
  if (c->failed < 0 || k < c->failed) c->failed = k;
}

static int on_row(void *vctx, int k, int op, double t_out, double t_local, const double *x,
                  const double *S, const double *p, const double *P) {
  (void)t_out;
  Ctx *c = (Ctx *)vctx;
  TreeProblem *Q = c->Q;
  const int j = Q->rows_seen[k]++;
  if (j >= Q->obs_n[k]) {
    fail(c, k);
    return 0;
  }
  const int m = Q->op_model[op]; /* the row's structure: its op's model */
  const OtModel *M = &Q->models[m];
  /* derived values (and their gradients) once per row */
  int any_derived = 0;
  for (int t = 0; t < Q->n_targets; t++)
    any_derived |= Q->target_kind[t] == TARGET_DERIVED && Q->target_index[m * Q->n_targets + t] >= 0;
  if (any_derived) {
    M->derived(M->n_y, t_local, (double *)x, Q->derived, (double *)p);
    if (c->fjac) M->derived_grad(M->n_y, t_local, (double *)x, Q->grad, (double *)p);
  }
  for (int t = 0; t < Q->n_targets; t++) {
    const size_t idx = data_index(Q, k, t, j);
    const double data = Q->data_y[idx];
    if (Q->target_index[m * Q->n_targets + t] < 0) {
      /* not in this row's structure: skipped (init checked the node has it somewhere) */
      if (c->fvec) c->fvec[idx] = 0.0;
      if (c->model_out) c->model_out[idx] = NAN;
      continue;
    }
    const int ti = Q->target_index[m * Q->n_targets + t];
    const int derived = Q->target_kind[t] == TARGET_DERIVED;
    const double v = derived ? Q->derived[ti] : x[ti];
    const double *g = derived ? Q->grad + (size_t)ti * (M->n_y + M->n_pars) : NULL;
    if (c->fvec) {
      const int bad = !isnan(data) && !isfinite(v);
      c->fvec[idx] = isnan(data) || bad ? 0.0 : (v - data) / Q->target_scale[t];
      if (bad) fail(c, k);
    }
    if (c->model_out) c->model_out[idx] = v;
    if (c->fjac && !isnan(data)) {
      const int i = ti;
      for (int r = 0; r < Q->n_theta; r++) {
        double d;
        const double *Sr = S + (size_t)r * M->n_y, *Pr = P + (size_t)r * M->n_pars;
        if (Q->target_kind[t] == TARGET_STATE) {
          d = Sr[i];
        } else {
          d = 0.0;
          for (int a = 0; a < M->n_y; a++) d += g[a] * Sr[a];
          for (int q = 0; q < M->n_pars; q++)
            if (g[M->n_y + q] != 0.0) d += g[M->n_y + q] * Pr[q];
        }
        d /= Q->target_scale[t];
        if (c->log_flags && c->log_flags[r]) d *= c->theta[r];
        c->fjac[idx + (size_t)r * c->ldfjac] = d;
      }
    }
  }
  return 0;
}

static int on_node(void *vctx, int k, int status, const OtState *st) {
  (void)st;
  Ctx *c = (Ctx *)vctx;
  if (status != OT_OK && c->Q->obs_n[k] > 0) fail(c, k);
  return 0;
}

/* Runs the tree; marks failed nodes. Returns 0 or -1 (out of memory). */
static int run(TreeProblem *Q, Ctx *c, int sens) {
  memset(Q->rows_seen, 0, (size_t)(Q->n_nodes > 0 ? Q->n_nodes : 1) * sizeof(int));
  root_states(Q, c->theta, sens);
  feed_switches(Q, c->theta);
  OtTree T = {Q->n_nodes, Q->parent, Q->node_model, Q->flags, Q->op_start, Q->op_count,
              Q->n_ops, Q->op_code, Q->op_flags, Q->op_tau, Q->op_iarg, Q->op_darg, Q->n_iargs, Q->iargs,
              Q->n_dargs, Q->dargs};
  OtStart start = {Q->n_roots, Q->states};
  OtOptions opt = {Q->solver_id, Q->rtol, Q->atol, 0, sens ? Q->n_theta : 0, 0.0};
  OtSink sink = {c, on_row, on_node, NULL};
  const int rc = ot_run(Q->models, Q->n_models, &T, &start, &opt, &sink);
  if (rc != 0) return -1; /* out of memory: ot_check passed at init */
  for (int k = 0; k < Q->n_nodes; k++)
    if (Q->obs_n[k] > 0 && Q->rows_seen[k] != Q->obs_n[k]) fail(c, k);
  return 0;
}

/* Zeroes (and NaNs) every observation of the failed nodes. */
static void clear_failed(const TreeProblem *Q, double *fvec, double *model_out, double *fjac,
                         int ldfjac, const int *status_failed) {
  for (int k = 0; k < Q->n_nodes; k++) {
    if (!status_failed[k]) continue;
    for (int t = 0; t < Q->n_targets; t++) {
      for (int j = 0; j < Q->obs_n[k]; j++) {
        const size_t idx = data_index(Q, k, t, j);
        if (fvec) fvec[idx] = 0.0;
        if (model_out) model_out[idx] = NAN;
        for (int r = 0; fjac && r < Q->n_theta; r++) fjac[idx + (size_t)r * ldfjac] = 0.0;
      }
    }
  }
}

/* The nodes whose rows are incomplete: failed or skipped ones (skipped nodes emit no rows),
 * as Ctx.failed only keeps the first. */
static void failed_nodes(const TreeProblem *Q, int *out) {
  for (int k = 0; k < Q->n_nodes; k++)
    out[k] = Q->obs_n[k] > 0 && Q->rows_seen[k] != Q->obs_n[k];
}

int tree_residuals(TreeProblem *Q, const double *theta, double *fvec, double *model_out,
                   int *failed) {
  /* An event can have no derivative at a θ whose values are fine (OT_EVENT_TIED, _GRAZING):
   * the fit must reject that θ before accepting it, so its evaluations run the sensitivities
   * too, and tree_jacobian takes them from here. Model values alone don't need them. */
  const int with = Q->has_events && !model_out && Q->n_theta > 0;
  const int rows = Q->n_targets * Q->n_points;
  if (with) {
    Q->cached = 0;
    memset(Q->cache, 0, (size_t)rows * Q->n_theta * sizeof(double));
  }
  Ctx c = {Q, fvec, model_out, with ? Q->cache : NULL, NULL, theta, rows, -1};
  if (run(Q, &c, with) != 0) return -1;
  int *bad = (int *)malloc((size_t)(Q->n_nodes > 0 ? Q->n_nodes : 1) * sizeof(int));
  if (!bad) return -1;
  failed_nodes(Q, bad);
  clear_failed(Q, fvec, model_out, NULL, 0, bad);
  free(bad);
  if (with && c.failed < 0) {
    memcpy(Q->cache_theta, theta, (size_t)Q->n_theta * sizeof(double));
    Q->cached = 1;
  }
  if (c.failed >= 0 && fvec) {
    /* non-finite values: the node's residuals are 0 already where they were bad; zero the
     * rest of that node too, as a failed experiment */
    for (int t = 0; t < Q->n_targets; t++)
      for (int j = 0; j < Q->obs_n[c.failed]; j++) fvec[data_index(Q, c.failed, t, j)] = 0.0;
  }
  for (int h = 0; h < Q->n_host; h++) {
    if (model_out)
      for (int i = 0; i < Q->host_m[h]; i++) model_out[Q->host_off[h] + i] = NAN;
    if (host_eval(Q, h, theta, fvec, NULL, NULL, 0) && c.failed < 0) c.failed = Q->n_nodes + h;
  }
  if (failed) *failed = c.failed;
  return 0;
}

int tree_jacobian(TreeProblem *Q, const double *theta, const int *log_flags, double *fjac,
                  int ldfjac, int *failed) {
  *failed = -1;
  if (Q->cached && memcmp(Q->cache_theta, theta, (size_t)Q->n_theta * sizeof(double)) == 0) {
    const int rows = Q->n_targets * Q->n_points;
    for (int r = 0; r < Q->n_theta; r++) {
      const double chain = log_flags && log_flags[r] ? theta[r] : 1.0;
      for (int i = 0; i < rows; i++)
        fjac[i + (size_t)r * ldfjac] = chain * Q->cache[i + (size_t)r * rows];
    }
  } else {
    Ctx c = {Q, NULL, NULL, fjac, log_flags, theta, ldfjac, -1};
    if (run(Q, &c, 1) != 0) return -1;
    int *bad = (int *)malloc((size_t)(Q->n_nodes > 0 ? Q->n_nodes : 1) * sizeof(int));
    if (!bad) return -1;
    failed_nodes(Q, bad);
    if (c.failed >= 0) bad[c.failed] = 1;
    clear_failed(Q, NULL, NULL, fjac, ldfjac, bad);
    free(bad);
    *failed = c.failed;
  }
  for (int h = 0; h < Q->n_host; h++)
    if (host_eval(Q, h, theta, NULL, log_flags, fjac, ldfjac) && *failed < 0)
      *failed = Q->n_nodes + h;
  return 0;
}
