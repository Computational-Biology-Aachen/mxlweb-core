/*
 * cvodes_wrapper.h — CVODES drivers with the contract of radau5_wrapper.c's run_* functions
 * (solver_common.h's output buffer and grid), see cvodes_wrapper.c.
 */
#ifndef CVODES_WRAPPER_H
#define CVODES_WRAPPER_H

#include "solver_common.h"

/* The corrector of the sensitivities (CVODES' ism): CV_SIMULTANEOUS (1) or CV_STAGGERED (2). */
#define CVS_SIMULTANEOUS 1
#define CVS_STAGGERED 2

/* run_cvode / run_cvode_sens: the step size became negligible (a singularity, or a
 * right-hand side that stays non-finite), and allocation failure or a non-finite result.
 * Other failures are CVODES' own negative flags (cvodes.h). */
#define CVS_STALLED (-98)
#define CVS_FAILED (-99)

/* Length of run_cvode_sens' stats: steps, f evaluations, sensitivity-RHS evaluations,
 * sensitivity error-test failures, steps whose sensitivity solve failed, sensitivity
 * nonlinear convergence failures. The last three only count with CVS_STAGGERED. */
#define CVS_N_STATS 6

int run_cvode(int n, double t_start, double t_end, double *y, double *rpar, double rtol, double atol,
              double h_init, int nmax, int adams);

int run_cvode_sens(int n_y, int n_s, ModelFn f, ModelFn jac, ModelFn aug, int ism, int adams,
                   double t_start, double t_end, double *y_aug, double *rpar, double rtol,
                   double atol, double h_init, int nmax, double *stats);

#endif
