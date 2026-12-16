/* See models.h. Every model writes its RHS, its Jacobian, and one augmented RHS that serves
 * both layouts: direction j < n_dir gets J s_j + df/dp[dir_par[j]], the rest J s_j. */
#include "models.h"

#include <math.h>
#include <string.h>

/* Directions per model: the augmented RHS has no context argument, so each model reads its
 * own statics (a switch vector sets up two models at once). */
enum { M_DECAY, M_CONSERVED, M_GROWTH, M_ISOMER, M_FORCED, M_DRIVEN, M_SEPARABLE, N_MODELS };
#define MAX_DIR 16
static int g_n_dir[N_MODELS];
static int g_dir_par[N_MODELS][MAX_DIR];

/* Whether direction j of model m is parameter q's. */
static int is_dir(int m, int j, int q) { return j < g_n_dir[m] && g_dir_par[m][j] == q; }

/* ---------------------------------------------------------------- */
/* decay: x' = -k x;  p = [k, x0, a]                                 */
/* ---------------------------------------------------------------- */
static void decay_rhs(int n, double t, double *y, double *f, double *p) {
  (void)n;
  (void)t;
  f[0] = -p[0] * y[0];
}
static void decay_jac(int n, double t, double *y, double *J, double *p) {
  (void)n;
  (void)t;
  (void)y;
  J[0] = -p[0];
}
static void decay_aug(int n_total, double t, double *z, double *out, double *p) {
  decay_rhs(1, t, z, out, p);
  const int dirs = n_total - 1;
  for (int j = 0; j < dirs; j++) {
    double v = -p[0] * z[1 + j];
    if (is_dir(M_DECAY, j, 0)) v += -z[0];
    out[1 + j] = v;
  }
}
/* adjoint: dlam = -J^T lam, dtheta = -lam^T df/dp over [k, x0, a] */
static void decay_vjp(int n, double t, double *y, double *lam, double *p, double *dlam,
                      double *dth) {
  (void)n, (void)t;
  dlam[0] = p[0] * lam[0];
  dth[0] = y[0] * lam[0], dth[1] = 0, dth[2] = 0;
}
/* init: x = x0 */
static void decay_init(int n, double t, double *y, double *o, double *p) {
  (void)n, (void)t, (void)y;
  o[0] = p[1];
}
static void decay_init_g(int n, double t, double *y, double *g, double *p) {
  (void)n, (void)t, (void)y, (void)p;
  g[0] = 0, g[1] = 0, g[2] = 1, g[3] = 0;
}
/* double_k: k = 2 k */
static void decay_double_k(int n, double t, double *y, double *o, double *p) {
  (void)n, (void)t, (void)y;
  o[0] = 2 * p[0];
}
static void decay_double_k_g(int n, double t, double *y, double *g, double *p) {
  (void)n, (void)t, (void)y, (void)p;
  g[0] = 0, g[1] = 2, g[2] = 0, g[3] = 0;
}
/* double_x: x = 2 x */
static void decay_double_x(int n, double t, double *y, double *o, double *p) {
  (void)n, (void)t, (void)p;
  o[0] = 2 * y[0];
}
static void decay_double_x_g(int n, double t, double *y, double *g, double *p) {
  (void)n, (void)t, (void)y, (void)p;
  g[0] = 2, g[1] = 0, g[2] = 0, g[3] = 0;
}
/* a_from_k: a = 3 k (an initial assignment of a parameter) */
static void decay_a_from_k(int n, double t, double *y, double *o, double *p) {
  (void)n, (void)t, (void)y;
  o[0] = 3 * p[0];
}
static void decay_a_from_k_g(int n, double t, double *y, double *g, double *p) {
  (void)n, (void)t, (void)y, (void)p;
  g[0] = 0, g[1] = 3, g[2] = 0, g[3] = 0;
}
/* k_from_x: k = x / 4 (reads the incoming state: `param.k = init.x / 4`) */
static void decay_k_from_x(int n, double t, double *y, double *o, double *p) {
  (void)n, (void)t, (void)p;
  o[0] = y[0] / 4;
}
static void decay_k_from_x_g(int n, double t, double *y, double *g, double *p) {
  (void)n, (void)t, (void)y, (void)p;
  g[0] = 0.25, g[1] = 0, g[2] = 0, g[3] = 0;
}
static const OtValueFn decay_fns[] = {
    {decay_init, decay_init_g},         {decay_double_k, decay_double_k_g},
    {decay_double_x, decay_double_x_g}, {decay_a_from_k, decay_a_from_k_g},
    {decay_k_from_x, decay_k_from_x_g},
};
/* derived kx = k x (the fit vectors' derived target): [d/dx, d/dk, d/dx0, d/da] */
static void decay_kx(int n, double t, double *y, double *o, double *p) {
  (void)n, (void)t;
  o[0] = p[0] * y[0];
}
static void decay_kx_g(int n, double t, double *y, double *g, double *p) {
  (void)n, (void)t;
  g[0] = p[0], g[1] = y[0], g[2] = 0, g[3] = 0;
}
static const char *decay_derived[] = {"kx", NULL};
static const char *decay_fn_names[] = {"init", "double_k", "double_x", "a_from_k", "k_from_x",
                                       NULL};
static const char *decay_vars[] = {"x", NULL};
static const char *decay_pars[] = {"k", "x0", "a", NULL};

/* ---------------------------------------------------------------- */
/* conserved: A <-> B;  A' = -kf A + kr B, B' = kf A - kr B;          */
/* p = [kf, kr, A0, B0]; A + B is conserved                           */
/* ---------------------------------------------------------------- */
static void cons_rhs(int n, double t, double *y, double *f, double *p) {
  (void)n, (void)t;
  const double v = p[0] * y[0] - p[1] * y[1];
  f[0] = -v;
  f[1] = v;
}
static void cons_jac(int n, double t, double *y, double *J, double *p) {
  (void)n, (void)t, (void)y;
  J[0] = -p[0], J[1] = p[0]; /* column A */
  J[2] = p[1], J[3] = -p[1]; /* column B */
}
static void cons_aug(int n_total, double t, double *z, double *out, double *p) {
  cons_rhs(2, t, z, out, p);
  const int dirs = n_total / 2 - 1;
  for (int j = 0; j < dirs; j++) {
    const double *s = z + 2 * (1 + j);
    double dv = p[0] * s[0] - p[1] * s[1];
    if (is_dir(M_CONSERVED, j, 0)) dv += z[0];
    if (is_dir(M_CONSERVED, j, 1)) dv -= z[1];
    out[2 * (1 + j)] = -dv;
    out[2 * (1 + j) + 1] = dv;
  }
}
static void cons_vjp(int n, double t, double *y, double *lam, double *p, double *dlam,
                     double *dth) {
  (void)n, (void)t;
  const double d = lam[1] - lam[0]; /* lam^T f = d v */
  dlam[0] = -d * p[0];
  dlam[1] = d * p[1];
  dth[0] = -d * y[0], dth[1] = d * y[1], dth[2] = 0, dth[3] = 0;
}
static void cons_init(int n, double t, double *y, double *o, double *p) {
  (void)n, (void)t, (void)y;
  o[0] = p[2];
  o[1] = p[3];
}
static void cons_init_g(int n, double t, double *y, double *g, double *p) {
  (void)n, (void)t, (void)y, (void)p;
  /* per output [dA, dB, dkf, dkr, dA0, dB0] */
  const double g0[] = {0, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0, 1};
  memcpy(g, g0, sizeof g0);
}
static const OtValueFn cons_fns[] = {{cons_init, cons_init_g}};
static const char *cons_fn_names[] = {"init", NULL};
static const char *cons_vars[] = {"A", "B", NULL};
static const char *cons_pars[] = {"kf", "kr", "A0", "B0", NULL};
static const double cons_link[] = {1.0, 1.0};

/* ---------------------------------------------------------------- */
/* growth: x' = r (never steady);  p = [r]                            */
/* ---------------------------------------------------------------- */
static void growth_rhs(int n, double t, double *y, double *f, double *p) {
  (void)n, (void)t, (void)y;
  f[0] = p[0];
}
static void growth_jac(int n, double t, double *y, double *J, double *p) {
  (void)n, (void)t, (void)y, (void)p;
  J[0] = 0.0;
}
static void growth_vjp(int n, double t, double *y, double *lam, double *p, double *dlam,
                       double *dth) {
  (void)n, (void)t, (void)y, (void)p;
  dlam[0] = 0.0;
  dth[0] = -lam[0];
}
static void growth_aug(int n_total, double t, double *z, double *out, double *p) {
  growth_rhs(1, t, z, out, p);
  for (int j = 0; j < n_total - 1; j++) out[1 + j] = is_dir(M_GROWTH, j, 0) ? 1.0 : 0.0;
}
static const char *growth_vars[] = {"x", NULL};
static const char *growth_pars[] = {"r", NULL};
static const char *no_fns[] = {NULL};

/* ---------------------------------------------------------------- */
/* isomer: x <-> y, v = k x - r y;  y' = v, x' = -v                   */
/* variables [y, x] (y first), p = [r, k, x0]; y + x is conserved     */
/* ---------------------------------------------------------------- */
static void iso_rhs(int n, double t, double *y, double *f, double *p) {
  (void)n, (void)t;
  const double v = p[1] * y[1] - p[0] * y[0];
  f[0] = v;
  f[1] = -v;
}
static void iso_jac(int n, double t, double *y, double *J, double *p) {
  (void)n, (void)t, (void)y;
  J[0] = -p[0], J[1] = p[0]; /* column y */
  J[2] = p[1], J[3] = -p[1]; /* column x */
}
static void iso_aug(int n_total, double t, double *z, double *out, double *p) {
  iso_rhs(2, t, z, out, p);
  const int dirs = n_total / 2 - 1;
  for (int j = 0; j < dirs; j++) {
    const double *s = z + 2 * (1 + j);
    double dv = p[1] * s[1] - p[0] * s[0];
    if (is_dir(M_ISOMER, j, 0)) dv -= z[0];
    if (is_dir(M_ISOMER, j, 1)) dv += z[1];
    out[2 * (1 + j)] = dv;
    out[2 * (1 + j) + 1] = -dv;
  }
}
static void iso_vjp(int n, double t, double *y, double *lam, double *p, double *dlam,
                    double *dth) {
  (void)n, (void)t;
  const double d = lam[0] - lam[1]; /* lam^T f = d v, v = k x - r y */
  dlam[0] = d * p[0];
  dlam[1] = -d * p[1];
  dth[0] = d * y[0], dth[1] = -d * y[1], dth[2] = 0;
}
/* r_from_k: r = k / 2 */
static void iso_r_from_k(int n, double t, double *y, double *o, double *p) {
  (void)n, (void)t, (void)y;
  o[0] = p[1] / 2;
}
static void iso_r_from_k_g(int n, double t, double *y, double *g, double *p) {
  (void)n, (void)t, (void)y, (void)p;
  /* [dy, dx, dr, dk, dx0] */
  g[0] = 0, g[1] = 0, g[2] = 0, g[3] = 0.5, g[4] = 0;
}
/* derived kx = k x: [d/dy, d/dx, d/dr, d/dk, d/dx0] */
static void iso_kx(int n, double t, double *y, double *o, double *p) {
  (void)n, (void)t;
  o[0] = p[1] * y[1];
}
static void iso_kx_g(int n, double t, double *y, double *g, double *p) {
  (void)n, (void)t;
  g[0] = 0, g[1] = p[1], g[2] = 0, g[3] = y[1], g[4] = 0;
}
static const char *iso_derived[] = {"kx", NULL};
static const OtValueFn iso_fns[] = {{iso_r_from_k, iso_r_from_k_g}};
static const char *iso_fn_names[] = {"r_from_k", NULL};
static const char *iso_vars[] = {"y", "x", NULL};
static const char *iso_pars[] = {"r", "k", "x0", NULL};
static const double iso_link[] = {1.0, 1.0};

/* ---------------------------------------------------------------- */
/* forced: x' = a t - k x (non-autonomous);  p = [k, a]               */
/* ---------------------------------------------------------------- */
static void forced_rhs(int n, double t, double *y, double *f, double *p) {
  (void)n;
  f[0] = p[1] * t - p[0] * y[0];
}
static void forced_jac(int n, double t, double *y, double *J, double *p) {
  (void)n, (void)t, (void)y;
  J[0] = -p[0];
}
static void forced_aug(int n_total, double t, double *z, double *out, double *p) {
  forced_rhs(1, t, z, out, p);
  for (int j = 0; j < n_total - 1; j++) {
    double v = -p[0] * z[1 + j];
    if (is_dir(M_FORCED, j, 0)) v += -z[0];
    if (is_dir(M_FORCED, j, 1)) v += t;
    out[1 + j] = v;
  }
}
static void forced_vjp(int n, double t, double *y, double *lam, double *p, double *dlam,
                       double *dth) {
  (void)n;
  dlam[0] = p[0] * lam[0];
  dth[0] = y[0] * lam[0], dth[1] = -t * lam[0];
}
static const char *forced_vars[] = {"x", NULL};
static const char *forced_pars[] = {"k", "a", NULL};

/* ---------------------------------------------------------------- */
/* driven: x' = b cos(w t) - k x (non-autonomous);  p = [k, b, w]     */
/* ---------------------------------------------------------------- */
static void driven_rhs(int n, double t, double *y, double *f, double *p) {
  (void)n;
  f[0] = p[1] * cos(p[2] * t) - p[0] * y[0];
}
static void driven_jac(int n, double t, double *y, double *J, double *p) {
  (void)n, (void)t, (void)y;
  J[0] = -p[0];
}
static void driven_aug(int n_total, double t, double *z, double *out, double *p) {
  driven_rhs(1, t, z, out, p);
  for (int j = 0; j < n_total - 1; j++) {
    double v = -p[0] * z[1 + j];
    if (is_dir(M_DRIVEN, j, 0)) v += -z[0];
    if (is_dir(M_DRIVEN, j, 1)) v += cos(p[2] * t);
    if (is_dir(M_DRIVEN, j, 2)) v += -p[1] * t * sin(p[2] * t);
    out[1 + j] = v;
  }
}
static void driven_vjp(int n, double t, double *y, double *lam, double *p, double *dlam,
                       double *dth) {
  (void)n;
  dlam[0] = p[0] * lam[0];
  dth[0] = y[0] * lam[0];
  dth[1] = -cos(p[2] * t) * lam[0];
  dth[2] = p[1] * t * sin(p[2] * t) * lam[0];
}
/* derived drive = b cos(w t), drive_x = drive x (reads time through drive);
 * gradients [d/dx, d/dk, d/db, d/dw] */
static void driven_der(int n, double t, double *y, double *o, double *p) {
  (void)n;
  o[0] = p[1] * cos(p[2] * t);
  o[1] = o[0] * y[0];
}
static void driven_der_g(int n, double t, double *y, double *g, double *p) {
  (void)n;
  const double c = cos(p[2] * t), dw = -p[1] * t * sin(p[2] * t);
  g[0] = 0, g[1] = 0, g[2] = c, g[3] = dw;
  g[4] = p[1] * c, g[5] = 0, g[6] = c * y[0], g[7] = dw * y[0];
}
static void driven_der_dt(int n, double t, double *y, double *o, double *p) {
  (void)n;
  o[0] = -p[1] * p[2] * sin(p[2] * t);
  o[1] = o[0] * y[0];
}
static const char *driven_derived[] = {"drive", "drive_x", NULL};
static const char *driven_vars[] = {"x", NULL};
static const char *driven_pars[] = {"k", "b", "w", NULL};

/* ---------------------------------------------------------------- */
/* separable: x' = -k x^2 (1 + b sin(w t));  p = [k, b, w]            */
/* ---------------------------------------------------------------- */
static void sep_rhs(int n, double t, double *y, double *f, double *p) {
  (void)n;
  f[0] = -p[0] * y[0] * y[0] * (1.0 + p[1] * sin(p[2] * t));
}
static void sep_jac(int n, double t, double *y, double *J, double *p) {
  (void)n;
  J[0] = -2.0 * p[0] * y[0] * (1.0 + p[1] * sin(p[2] * t));
}
/* df/d[k, b, w] */
static void sep_dp(double t, const double *y, const double *p, double *d) {
  const double x2 = y[0] * y[0];
  d[0] = -x2 * (1.0 + p[1] * sin(p[2] * t));
  d[1] = -p[0] * x2 * sin(p[2] * t);
  d[2] = -p[0] * x2 * p[1] * t * cos(p[2] * t);
}
static void sep_aug(int n_total, double t, double *z, double *out, double *p) {
  double J, d[3];
  sep_rhs(1, t, z, out, p);
  sep_jac(1, t, z, &J, p);
  sep_dp(t, z, p, d);
  for (int j = 0; j < n_total - 1; j++) {
    double v = J * z[1 + j];
    for (int q = 0; q < 3; q++)
      if (is_dir(M_SEPARABLE, j, q)) v += d[q];
    out[1 + j] = v;
  }
}
static void sep_vjp(int n, double t, double *y, double *lam, double *p, double *dlam,
                    double *dth) {
  double J, d[3];
  sep_jac(n, t, y, &J, p);
  sep_dp(t, y, p, d);
  dlam[0] = -J * lam[0];
  for (int q = 0; q < 3; q++) dth[q] = -lam[0] * d[q];
}

typedef struct {
  int id; /* its direction statics */
  const char *name;
  int n_y, n_pars;
  ModelFn rhs, jac, aug;
  int n_link;
  const double *link;
  int n_fns;
  const OtValueFn *fns;
  const char **vars, **pars, **fn_names;
  ModelFn derived, derived_grad; /* NULL: none */
  const char **derived_names;
  OtVjpFn vjp;
  DerivedFn derived_dt; /* NULL: no derived value reads time */
} Def;

static const Def defs[] = {
    {M_DECAY, "decay", 1, 3, decay_rhs, decay_jac, decay_aug, 0, NULL, 5, decay_fns, decay_vars,
     decay_pars, decay_fn_names, decay_kx, decay_kx_g, decay_derived, decay_vjp, NULL},
    {M_CONSERVED, "conserved", 2, 4, cons_rhs, cons_jac, cons_aug, 1, cons_link, 1, cons_fns,
     cons_vars, cons_pars, cons_fn_names, NULL, NULL, no_fns, cons_vjp, NULL},
    {M_GROWTH, "growth", 1, 1, growth_rhs, growth_jac, growth_aug, 0, NULL, 0, NULL,
     growth_vars, growth_pars, no_fns, NULL, NULL, no_fns, growth_vjp, NULL},
    {M_ISOMER, "isomer", 2, 3, iso_rhs, iso_jac, iso_aug, 1, iso_link, 1, iso_fns, iso_vars,
     iso_pars, iso_fn_names, iso_kx, iso_kx_g, iso_derived, iso_vjp, NULL},
    {M_FORCED, "forced", 1, 2, forced_rhs, forced_jac, forced_aug, 0, NULL, 0, NULL,
     forced_vars, forced_pars, no_fns, NULL, NULL, no_fns, forced_vjp, NULL},
    {M_DRIVEN, "driven", 1, 3, driven_rhs, driven_jac, driven_aug, 0, NULL, 0, NULL,
     driven_vars, driven_pars, no_fns, driven_der, driven_der_g, driven_derived, driven_vjp,
     driven_der_dt},
    {M_SEPARABLE, "separable", 1, 3, sep_rhs, sep_jac, sep_aug, 0, NULL, 0, NULL, driven_vars,
     driven_pars, no_fns, NULL, NULL, no_fns, sep_vjp, NULL},
};

static const Def *find(const char *name) {
  for (size_t i = 0; i < sizeof defs / sizeof defs[0]; i++)
    if (strcmp(defs[i].name, name) == 0) return &defs[i];
  return NULL;
}

int conformance_model(const char *name, int n_dir, const int *dir_par, OtModel *out) {
  const Def *d = find(name);
  if (!d || n_dir < 0 || n_dir > MAX_DIR) return -1;
  g_n_dir[d->id] = n_dir;
  for (int j = 0; j < n_dir; j++) g_dir_par[d->id][j] = dir_par[j];
  memset(out, 0, sizeof *out);
  out->n_y = d->n_y;
  out->n_pars = d->n_pars;
  out->rhs = d->rhs;
  out->jac = d->jac;
  out->n_dir_p = n_dir;
  out->dir_par = g_dir_par[d->id];
  out->aug_direct = d->aug;
  out->aug_general = d->aug;
  out->n_link = d->n_link;
  out->link = d->link;
  out->n_fns = d->n_fns;
  out->fns = d->fns;
  for (const char **q = d->derived_names; *q; q++) out->n_derived++;
  out->derived = d->derived;
  out->derived_grad = d->derived_grad;
  out->vjp = d->vjp;
  out->derived_dt = d->derived_dt;
  return 0;
}

static const char *nth(const char **list, int i) {
  for (int k = 0; list[k]; k++)
    if (k == i) return list[k];
  return NULL;
}
const char *conformance_variable(const char *name, int i) {
  const Def *d = find(name);
  return d && i >= 0 ? nth(d->vars, i) : NULL;
}
const char *conformance_parameter(const char *name, int i) {
  const Def *d = find(name);
  return d && i >= 0 ? nth(d->pars, i) : NULL;
}
const char *conformance_fn_name(const char *name, int i) {
  const Def *d = find(name);
  return d && i >= 0 ? nth(d->fn_names, i) : NULL;
}
const char *conformance_derived(const char *name, int i) {
  const Def *d = find(name);
  return d && i >= 0 ? nth(d->derived_names, i) : NULL;
}
