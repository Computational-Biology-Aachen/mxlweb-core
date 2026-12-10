/*
 * no_cvodes.c — mxlweb-core's own file, not vendored: radau5.wasm links the op-tree executor
 * and the fit drivers (which call CVODES for solver ids 4 and 5) without SUNDIALS, which
 * stays in cvode.wasm. Both entry points fail with NO_CVODES; the TS hosts never pass a
 * CVODE solver id to radau5.wasm.
 */
#include "fit_experiments.h"

#define NO_CVODES (-1000)

int run_cvode(int n, double t_start, double t_end, double *y, double *rpar, double rtol,
              double atol, double h_init, int nmax, int adams) {
  (void)n, (void)t_start, (void)t_end, (void)y, (void)rpar, (void)rtol, (void)atol;
  (void)h_init, (void)nmax, (void)adams;
  return NO_CVODES;
}

int run_cvode_sens(int n_y, int n_s, ModelFn f, ModelFn jac, ModelFn aug, int ism, int adams,
                   double t_start, double t_end, double *y_aug, double *rpar, double rtol,
                   double atol, double h_init, int nmax, double *stats) {
  (void)n_y, (void)n_s, (void)f, (void)jac, (void)aug, (void)ism, (void)adams, (void)t_start;
  (void)t_end, (void)y_aug, (void)rpar, (void)rtol, (void)atol, (void)h_init, (void)nmax;
  (void)stats;
  return NO_CVODES;
}
