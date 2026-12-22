/*
 * op_tree_host.c — what hosts call: model handles and ot_run_tree's flat entry point with
 * its result buffer (op_tree.h). The handle table, the last result and the flat adjoint
 * tapes are the only globals.
 */
#include <math.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>

#include "events.h"
#include "op_tree.h"

/* ------------------------------------------------------------------ */
/* Model handles                                                       */
/* ------------------------------------------------------------------ */
typedef struct {
  int used;
  OtModel m;
  int *dir_par;
  double *link;
  OtValueFn *fns;
  OtEvents *ev; /* a copy with its own arrays; on the heap, since g_slots moves as it grows */
} Slot;

static Slot *g_slots = NULL;
static int g_n_slots = 0;

static void events_free(OtEvents *ev) {
  if (!ev) return;
  free((void *)ev->flags);
  free((void *)ev->root_event);
  free((void *)ev->root_flags);
  free((void *)ev->assign_start);
  free((void *)ev->target);
  free((void *)ev->reads_start);
  free((void *)ev->reads);
  free(ev);
}

static void slot_free(Slot *s) {
  events_free(s->ev);
  free(s->dir_par);
  free(s->link);
  free(s->fns);
  memset(s, 0, sizeof *s);
}

int ot_model_add(int n_y, int n_pars, intptr_t rhs, intptr_t jac, int n_dir_p,
                 const int *dir_par, intptr_t aug_direct, intptr_t aug_general, int n_link,
                 const double *link, int n_fns, const intptr_t *fns, const intptr_t *grads,
                 int n_derived, intptr_t derived, intptr_t derived_grad) {
  if (n_y < 0 || n_pars < 0 || !rhs || n_dir_p < 0 || n_link < 0 || n_fns < 0 || n_derived < 0 ||
      (n_dir_p > 0 && !dir_par) || (n_link > 0 && !link) || (n_fns > 0 && !fns))
    return -2;
  for (int j = 0; j < n_dir_p; j++)
    if (dir_par[j] < 0 || dir_par[j] >= n_pars) return -2;
  int h = 0;
  while (h < g_n_slots && g_slots[h].used) h++;
  if (h == g_n_slots) {
    Slot *s = (Slot *)realloc(g_slots, (size_t)(g_n_slots + 1) * sizeof(Slot));
    if (!s) return -1;
    g_slots = s;
    memset(&g_slots[g_n_slots], 0, sizeof(Slot));
    g_n_slots++;
  }
  Slot *s = &g_slots[h];
  s->dir_par = (int *)malloc((size_t)(n_dir_p > 0 ? n_dir_p : 1) * sizeof(int));
  s->link = (double *)malloc((size_t)(n_link * n_y > 0 ? n_link * n_y : 1) * sizeof(double));
  s->fns = (OtValueFn *)malloc((size_t)(n_fns > 0 ? n_fns : 1) * sizeof(OtValueFn));
  if (!s->dir_par || !s->link || !s->fns) {
    slot_free(s);
    return -1;
  }
  if (n_dir_p > 0) memcpy(s->dir_par, dir_par, (size_t)n_dir_p * sizeof(int));
  if (n_link > 0) memcpy(s->link, link, (size_t)n_link * n_y * sizeof(double));
  for (int k = 0; k < n_fns; k++) {
    s->fns[k].fn = (DerivedFn)fns[k];
    s->fns[k].grad = grads ? (DerivedFn)grads[k] : NULL;
  }
  OtModel *m = &s->m;
  m->n_y = n_y;
  m->n_pars = n_pars;
  m->rhs = (ModelFn)rhs;
  m->jac = (ModelFn)jac;
  m->n_dir_p = n_dir_p;
  m->dir_par = s->dir_par;
  m->aug_direct = (ModelFn)aug_direct;
  m->aug_general = (ModelFn)aug_general;
  m->n_link = n_link;
  m->link = s->link;
  m->n_fns = n_fns;
  m->fns = s->fns;
  m->n_derived = n_derived;
  m->derived = (DerivedFn)derived;
  m->derived_grad = (DerivedFn)derived_grad;
  s->used = 1;
  return h;
}

int ot_model_set_vjp(int handle, intptr_t vjp) {
  if (handle < 0 || handle >= g_n_slots || !g_slots[handle].used) return -1;
  g_slots[handle].m.vjp = (OtVjpFn)vjp;
  return 0;
}

int ot_model_set_derived_dt(int handle, intptr_t derived_dt) {
  if (handle < 0 || handle >= g_n_slots || !g_slots[handle].used) return -1;
  g_slots[handle].m.derived_dt = (DerivedFn)derived_dt;
  return 0;
}

static int *copy_ints(const int *src, int n, int *ok) {
  int *d = (int *)malloc((size_t)(n > 0 ? n : 1) * sizeof(int));
  if (!d) *ok = 0;
  else if (n > 0) memcpy(d, src, (size_t)n * sizeof(int));
  return d;
}

int ot_model_set_events(int handle, const OtEvents *events) {
  if (handle < 0 || handle >= g_n_slots || !g_slots[handle].used) return -1;
  Slot *s = &g_slots[handle];
  OtEvents *c = NULL;
  if (events && events->n_events != 0) {
    if (ot_check_events(events, s->m.n_y, s->m.n_pars) != 0) return -2;
    const int ne = events->n_events, nr = events->n_roots, na = events->assign_start[ne];
    if (!(c = (OtEvents *)malloc(sizeof *c))) return -1;
    int ok = 1;
    *c = *events;
    c->flags = copy_ints(events->flags, ne, &ok);
    c->root_event = copy_ints(events->root_event, nr, &ok);
    c->root_flags = copy_ints(events->root_flags, nr, &ok);
    c->assign_start = copy_ints(events->assign_start, ne + 1, &ok);
    c->target = copy_ints(events->target, na, &ok);
    const int has_reads = events->reads_start && events->reads;
    c->reads_start = has_reads ? copy_ints(events->reads_start, ne + 1, &ok) : NULL;
    c->reads = has_reads ? copy_ints(events->reads, events->reads_start[ne], &ok) : NULL;
    if (!ok) {
      events_free(c);
      return -1;
    }
  }
  events_free(s->ev);
  s->ev = c;
  s->m.events = c;
  return 0;
}

static void tapes_free_using(int handle);

/* Removing a handle frees every flat tape run with it (they borrow the handle's fns / link
 * / dir_par). */
int ot_model_remove(int handle) {
  if (handle < 0 || handle >= g_n_slots || !g_slots[handle].used) return -1;
  tapes_free_using(handle);
  slot_free(&g_slots[handle]);
  return 0;
}

void ot_model_clear(void) {
  tapes_free_using(-1);
  for (int h = 0; h < g_n_slots; h++) slot_free(&g_slots[h]);
  free(g_slots);
  g_slots = NULL;
  g_n_slots = 0;
}

const OtModel *ot_model_get(int handle) {
  if (handle < 0 || handle >= g_n_slots || !g_slots[handle].used) return NULL;
  return &g_slots[handle].m;
}

/* ------------------------------------------------------------------ */
/* ot_run_tree and its results                                         */
/* ------------------------------------------------------------------ */
typedef struct {
  int n_wrt;
  const OtModel *models;
  int *op_model; /* the model of each op (ot_models_of), during the run */
  /* rows */
  int n, cap;
  int *node, *op;
  double *t_out, *t_local;
  size_t x_len, x_cap, p_len, p_cap, s_len, s_cap, pp_len, pp_cap;
  double *x, *p, *S, *P;
  /* nodes */
  int n_nodes;
  int *status;
  int *has_cp;
  size_t *cp_x_off, *cp_p_off;
  int *cp_nx, *cp_np; /* each node's end model's n_y / n_pars */
  double *cp_x, *cp_p, *cp_S, *cp_P, *cp_oc;
  size_t cp_x_len, cp_p_len;
} Result;

static Result g_res;

void ot_result_free(void) {
  free(g_res.op_model);
  free(g_res.node);
  free(g_res.op);
  free(g_res.t_out);
  free(g_res.t_local);
  free(g_res.x);
  free(g_res.p);
  free(g_res.S);
  free(g_res.P);
  free(g_res.status);
  free(g_res.has_cp);
  free(g_res.cp_x_off);
  free(g_res.cp_p_off);
  free(g_res.cp_nx);
  free(g_res.cp_np);
  free(g_res.cp_x);
  free(g_res.cp_p);
  free(g_res.cp_S);
  free(g_res.cp_P);
  free(g_res.cp_oc);
  memset(&g_res, 0, sizeof g_res);
}

static int append(double **buf, size_t *len, size_t *cap, const double *src, size_t n) {
  if (*len + n > *cap) {
    size_t c = *cap ? *cap : 64;
    while (c < *len + n) c *= 2;
    double *b = (double *)realloc(*buf, c * sizeof(double));
    if (!b) return -1;
    *buf = b;
    *cap = c;
  }
  if (n > 0) {
    if (src)
      memcpy(*buf + *len, src, n * sizeof(double));
    else
      memset(*buf + *len, 0, n * sizeof(double));
  }
  *len += n;
  return 0;
}

static int res_row(void *ctx, int node, int op, double t_out, double t_local, const double *x,
                   const double *S, const double *p, const double *P) {
  Result *r = (Result *)ctx;
  const OtModel *M = &r->models[r->op_model[op]];
  if (r->n == r->cap) {
    int c = r->cap ? 2 * r->cap : 64;
    int *a = (int *)realloc(r->node, (size_t)c * sizeof(int));
    if (!a) return OT_NO_MEMORY;
    r->node = a;
    if (!(a = (int *)realloc(r->op, (size_t)c * sizeof(int)))) return OT_NO_MEMORY;
    r->op = a;
    double *d = (double *)realloc(r->t_out, (size_t)c * sizeof(double));
    if (!d) return OT_NO_MEMORY;
    r->t_out = d;
    if (!(d = (double *)realloc(r->t_local, (size_t)c * sizeof(double)))) return OT_NO_MEMORY;
    r->t_local = d;
    r->cap = c;
  }
  r->node[r->n] = node;
  r->op[r->n] = op;
  r->t_out[r->n] = t_out;
  r->t_local[r->n] = t_local;
  r->n++;
  const size_t w = (size_t)r->n_wrt;
  if (append(&r->x, &r->x_len, &r->x_cap, x, (size_t)M->n_y) ||
      append(&r->p, &r->p_len, &r->p_cap, p, (size_t)M->n_pars) ||
      (w > 0 && (append(&r->S, &r->s_len, &r->s_cap, S, w * M->n_y) ||
                 append(&r->P, &r->pp_len, &r->pp_cap, P, w * M->n_pars))))
    return OT_NO_MEMORY;
  return 0;
}

static int res_node(void *ctx, int node, int status, const OtState *st) {
  Result *r = (Result *)ctx;
  r->status[node] = status;
  r->has_cp[node] = st != NULL;
  if (!st) return 0;
  const size_t w = (size_t)r->n_wrt, ny = (size_t)r->cp_nx[node], np = (size_t)r->cp_np[node];
  /* checkpoint slots are laid out per node (its end model) by ot_run_tree */
  memcpy(r->cp_x + r->cp_x_off[node], st->x, ny * sizeof(double));
  memcpy(r->cp_p + r->cp_p_off[node], st->p, np * sizeof(double));
  if (w > 0 && st->S) {
    /* (a taped run is values only: its checkpoints keep S = P = 0) */
    memcpy(r->cp_S + w * r->cp_x_off[node], st->S, w * ny * sizeof(double));
    memcpy(r->cp_P + w * r->cp_p_off[node], st->P, w * np * sizeof(double));
  }
  r->cp_oc[2 * node] = st->offset;
  r->cp_oc[2 * node + 1] = st->clock;
  return 0;
}

/* The live flat tapes, in creation order (ids increasing). */
typedef struct {
  int id;
  OtTape *tape;
  int *handles; /* the handles it was run with */
  int n_handles;
  double bytes; /* its ot_tape_bytes when stored */
} TapeSlot;

static TapeSlot *g_tapes = NULL;
static int g_n_tapes = 0, g_cap_tapes = 0;
static int g_next_tape = 0;
static double g_live_tape_bytes = 0.0; /* sum of the live tapes' bytes */

static TapeSlot *tape_find(int id) {
  for (int i = 0; i < g_n_tapes; i++)
    if (g_tapes[i].id == id) return &g_tapes[i];
  return NULL;
}

static void tape_drop(int i) {
  TapeSlot *t = &g_tapes[i];
  ot_tape_free(t->tape);
  free(t->handles);
  g_live_tape_bytes -= t->bytes;
  memmove(t, t + 1, (size_t)(g_n_tapes - i - 1) * sizeof(TapeSlot));
  if (--g_n_tapes == 0) g_live_tape_bytes = 0.0;
}

/* Frees every tape that uses handle (-1: all, and the table). */
static void tapes_free_using(int handle) {
  for (int i = g_n_tapes - 1; i >= 0; i--) {
    int uses = handle < 0;
    for (int k = 0; !uses && k < g_tapes[i].n_handles; k++) uses = g_tapes[i].handles[k] == handle;
    if (uses) tape_drop(i);
  }
  if (handle < 0) {
    free(g_tapes);
    g_tapes = NULL;
    g_cap_tapes = 0;
  }
}

/* ot_run_tree, or (tape != NULL) ot_run_taped_held into *tape. */
static int run_flat(int n_handles, const int *handles, int n_nodes, const int *parent,
                    const int *node_model, const int *flags, const int *op_start,
                    const int *op_count, int n_ops, const int *op_code, const int *op_flags,
                    const int *op_tau, const int *op_iarg, const int *op_darg, int n_iargs,
                    const int *iargs, int n_dargs, const double *dargs, const double *root_x,
                    const double *root_p, const double *root_S, const double *root_P,
                    const double *root_offset, int solver_id, double rtol, double atol,
                    int nmax, int n_wrt, OtTape **tape, double max_tape_bytes,
                    double max_held_bytes) {
  ot_result_free();
  if (n_handles < 1 || n_nodes < 0 || n_wrt < 0) return OT_BAD_TREE;
  OtModel *models = (OtModel *)malloc((size_t)n_handles * sizeof(OtModel));
  if (!models) return OT_NO_MEMORY;
  for (int i = 0; i < n_handles; i++) {
    const OtModel *m = ot_model_get(handles[i]);
    if (!m) {
      free(models);
      return OT_BAD_TREE;
    }
    models[i] = *m;
  }
  for (int k = 0; k < n_nodes; k++) {
    if (node_model[k] < 0 || node_model[k] >= n_handles) {
      free(models);
      return OT_BAD_TREE;
    }
  }
  /* roots, and the checkpoint layout */
  int n_roots = 0;
  for (int k = 0; k < n_nodes; k++) n_roots += parent[k] < 0;
  OtState *roots = (OtState *)calloc((size_t)(n_roots > 0 ? n_roots : 1), sizeof(OtState));
  Result *r = &g_res;
  r->n_wrt = n_wrt;
  r->models = models;
  r->n_nodes = n_nodes;
  const size_t nn = (size_t)(n_nodes > 0 ? n_nodes : 1);
  r->op_model = (int *)calloc(n_ops > 0 ? (size_t)n_ops : 1, sizeof(int));
  int *end_model = (int *)calloc(nn, sizeof(int));
  r->status = (int *)calloc(nn, sizeof(int));
  r->has_cp = (int *)calloc(nn, sizeof(int));
  r->cp_x_off = (size_t *)calloc(nn, sizeof(size_t));
  r->cp_p_off = (size_t *)calloc(nn, sizeof(size_t));
  r->cp_nx = (int *)calloc(nn, sizeof(int));
  r->cp_np = (int *)calloc(nn, sizeof(int));
  r->cp_oc = (double *)calloc(2 * nn, sizeof(double));
  if (!roots || !r->status || !r->has_cp || !r->cp_x_off || !r->cp_p_off || !r->cp_nx || !r->cp_np ||
      !r->cp_oc || !r->op_model || !end_model) {
    free(roots);
    free(models);
    free(end_model);
    ot_result_free();
    return OT_NO_MEMORY;
  }
  /* each op's and node end's model (ot_run checks the tree; out-of-range op ranges are
   * left to it) */
  for (int k = 0; k < n_nodes; k++) {
    if (op_start[k] < 0 || op_count[k] < 0 || op_start[k] + op_count[k] > n_ops) {
      free(roots);
      free(models);
      free(end_model);
      ot_result_free();
      return OT_BAD_TREE;
    }
  }
  {
    OtTree V = {n_nodes, parent, node_model, flags, op_start, op_count, n_ops, op_code,
                op_flags, op_tau, op_iarg, op_darg, n_iargs, iargs, n_dargs, dargs};
    ot_models_of(&V, n_handles, r->op_model, end_model);
  }
  size_t xo = 0, po = 0;
  for (int k = 0; k < n_nodes; k++) {
    const OtModel *M = &models[end_model[k]];
    r->cp_x_off[k] = xo;
    r->cp_p_off[k] = po;
    r->cp_nx[k] = M->n_y;
    r->cp_np[k] = M->n_pars;
    if (flags[k] & OT_NODE_CHECKPOINT) {
      xo += (size_t)M->n_y;
      po += (size_t)M->n_pars;
    }
  }
  r->cp_x_len = xo;
  r->cp_p_len = po;
  const size_t w = (size_t)n_wrt;
  r->cp_x = (double *)calloc(xo > 0 ? xo : 1, sizeof(double));
  r->cp_p = (double *)calloc(po > 0 ? po : 1, sizeof(double));
  r->cp_S = (double *)calloc(w * xo > 0 ? w * xo : 1, sizeof(double));
  r->cp_P = (double *)calloc(w * po > 0 ? w * po : 1, sizeof(double));
  free(end_model);
  if (!r->cp_x || !r->cp_p || !r->cp_S || !r->cp_P) {
    free(roots);
    free(models);
    ot_result_free();
    return OT_NO_MEMORY;
  }
  size_t rx = 0, rp = 0;
  int ri = 0;
  for (int k = 0; k < n_nodes; k++) {
    if (parent[k] >= 0) continue;
    const OtModel *M = &models[node_model[k]];
    roots[ri].x = (double *)root_x + rx;
    roots[ri].p = (double *)root_p + rp;
    roots[ri].S = root_S ? (double *)root_S + w * rx : NULL;
    roots[ri].P = root_P ? (double *)root_P + w * rp : NULL;
    roots[ri].offset = root_offset ? root_offset[ri] : 0.0;
    roots[ri].clock = 0.0;
    rx += (size_t)M->n_y;
    rp += (size_t)M->n_pars;
    ri++;
  }
  OtTree T = {n_nodes, parent, node_model, flags, op_start, op_count, n_ops, op_code,
              op_flags, op_tau, op_iarg, op_darg, n_iargs, iargs, n_dargs, dargs};
  OtStart start = {n_roots, roots};
  OtOptions opt = {solver_id, rtol, atol, nmax, n_wrt, max_tape_bytes};
  OtSink sink = {r, res_row, res_node, NULL};
  const int rc = tape ? ot_run_taped_held(models, n_handles, &T, &start, &opt, &sink,
                                          max_held_bytes, tape)
                      : ot_run(models, n_handles, &T, &start, &opt, &sink);
  free(roots);
  free(models);
  r->models = NULL; /* only valid during the run */
  free(r->op_model);
  r->op_model = NULL;
  return rc;
}

int ot_run_tree(int n_handles, const int *handles, int n_nodes, const int *parent,
                const int *node_model, const int *flags, const int *op_start,
                const int *op_count, int n_ops, const int *op_code, const int *op_flags,
                const int *op_tau, const int *op_iarg, const int *op_darg, int n_iargs,
                const int *iargs, int n_dargs, const double *dargs, const double *root_x,
                const double *root_p, const double *root_S, const double *root_P,
                const double *root_offset, int solver_id, double rtol, double atol, int nmax,
                int n_wrt) {
  return run_flat(n_handles, handles, n_nodes, parent, node_model, flags, op_start, op_count,
                  n_ops, op_code, op_flags, op_tau, op_iarg, op_darg, n_iargs, iargs, n_dargs,
                  dargs, root_x, root_p, root_S, root_P, root_offset, solver_id, rtol, atol, nmax,
                  n_wrt, NULL, 0.0, 0.0);
}

int ot_run_tree_taped(int n_handles, const int *handles, int n_nodes, const int *parent,
                      const int *node_model, const int *flags, const int *op_start,
                      const int *op_count, int n_ops, const int *op_code, const int *op_flags,
                      const int *op_tau, const int *op_iarg, const int *op_darg, int n_iargs,
                      const int *iargs, int n_dargs, const double *dargs, const double *root_x,
                      const double *root_p, const double *root_P, const double *root_offset,
                      int solver_id, double rtol, double atol, int nmax, int n_wrt,
                      double max_tape_bytes, int *out_tape) {
  if (!out_tape) return OT_BAD_TREE;
  *out_tape = -1;
  /* this tape's share of the budget (none: no limit) */
  const double held = max_tape_bytes > 0 ? fmax(0.0, max_tape_bytes - g_live_tape_bytes) : -1.0;
  OtTape *tape = NULL;
  const int rc = run_flat(n_handles, handles, n_nodes, parent, node_model, flags, op_start,
                          op_count, n_ops, op_code, op_flags, op_tau, op_iarg, op_darg, n_iargs,
                          iargs, n_dargs, dargs, root_x, root_p, NULL, root_P, root_offset,
                          solver_id, rtol, atol, nmax, n_wrt, &tape, max_tape_bytes, held);
  if (!tape) return rc;
  if (g_n_tapes == g_cap_tapes) {
    const int cap = g_cap_tapes ? 2 * g_cap_tapes : 4;
    TapeSlot *t = (TapeSlot *)realloc(g_tapes, (size_t)cap * sizeof(TapeSlot));
    if (!t) {
      ot_tape_free(tape);
      return OT_NO_MEMORY;
    }
    g_tapes = t;
    g_cap_tapes = cap;
  }
  int *hs = (int *)malloc((size_t)n_handles * sizeof(int));
  if (!hs || g_next_tape == INT32_MAX) {
    free(hs);
    ot_tape_free(tape);
    return OT_NO_MEMORY;
  }
  memcpy(hs, handles, (size_t)n_handles * sizeof(int));
  TapeSlot *t = &g_tapes[g_n_tapes++];
  t->id = g_next_tape++;
  t->tape = tape;
  t->handles = hs;
  t->n_handles = n_handles;
  t->bytes = ot_tape_bytes(tape);
  g_live_tape_bytes += t->bytes;
  *out_tape = t->id;
  return rc;
}

int ot_backward_flat(int tape, const double *row_cot, double *out_grad, double *out_root_lam) {
  const TapeSlot *t = tape_find(tape);
  return t ? ot_backward(t->tape, row_cot, out_grad, out_root_lam) : OT_BAD_TREE;
}
int ot_tape_failed_node_flat(int tape) {
  const TapeSlot *t = tape_find(tape);
  return t ? ot_tape_failed_node(t->tape) : -1;
}
double ot_tape_bytes_flat(int tape) {
  const TapeSlot *t = tape_find(tape);
  return t ? ot_tape_bytes(t->tape) : 0.0;
}
int ot_tape_cot_len_flat(int tape) {
  const TapeSlot *t = tape_find(tape);
  return t ? ot_tape_cot_len(t->tape) : 0;
}
void ot_tape_free_flat(int tape) {
  const TapeSlot *t = tape_find(tape);
  if (t) tape_drop((int)(t - g_tapes));
}

int ot_result_rows(void) { return g_res.n; }
int ot_result_x_len(void) { return (int)g_res.x_len; }
int ot_result_p_len(void) { return (int)g_res.p_len; }

void ot_result_get_rows(int *node, int *op, double *t_out, double *t_local, double *x,
                        double *p, double *S, double *P) {
  const Result *r = &g_res;
  const size_t n = (size_t)r->n;
  if (node && n) memcpy(node, r->node, n * sizeof(int));
  if (op && n) memcpy(op, r->op, n * sizeof(int));
  if (t_out && n) memcpy(t_out, r->t_out, n * sizeof(double));
  if (t_local && n) memcpy(t_local, r->t_local, n * sizeof(double));
  if (x && r->x_len) memcpy(x, r->x, r->x_len * sizeof(double));
  if (p && r->p_len) memcpy(p, r->p, r->p_len * sizeof(double));
  if (S && r->s_len) memcpy(S, r->S, r->s_len * sizeof(double));
  if (P && r->pp_len) memcpy(P, r->P, r->pp_len * sizeof(double));
}

void ot_result_get_status(int *status) {
  if (status && g_res.n_nodes > 0)
    memcpy(status, g_res.status, (size_t)g_res.n_nodes * sizeof(int));
}

int ot_result_get_checkpoint(int k, double *x, double *p, double *S, double *P,
                             double *offset_clock) {
  const Result *r = &g_res;
  if (k < 0 || k >= r->n_nodes || !r->has_cp[k]) return -1;
  const size_t nx = (size_t)r->cp_nx[k], np = (size_t)r->cp_np[k];
  const size_t w = (size_t)r->n_wrt;
  if (x) memcpy(x, r->cp_x + r->cp_x_off[k], nx * sizeof(double));
  if (p) memcpy(p, r->cp_p + r->cp_p_off[k], np * sizeof(double));
  if (S && w) memcpy(S, r->cp_S + w * r->cp_x_off[k], w * nx * sizeof(double));
  if (P && w) memcpy(P, r->cp_P + w * r->cp_p_off[k], w * np * sizeof(double));
  if (offset_clock) {
    offset_clock[0] = r->cp_oc[2 * k];
    offset_clock[1] = r->cp_oc[2 * k + 1];
  }
  return 0;
}
