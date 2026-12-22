/*
 * cvodes_wrapper.c — SUNDIALS CVODES drivers with the contract of radau5_wrapper.c's run_*
 * functions: input checks, the output buffer of solver_common.c (every step, or exactly the
 * grid times of set_output_grid from CVODES' interpolant), y overwritten with the state at
 * t_end, 1 on success.
 *
 *   - run_cvode: the states alone, RHS g_model_fn (set_model_fn_ptr), as the other run_*
 *     functions. BDF with Newton iteration and a dense difference-quotient Jacobian, or with
 *     adams != 0 Adams-Moulton with fixed-point iteration (as MxlPy's Native CVODE).
 *   - run_cvode_sens: the states and n_s forward sensitivities S_j = dy/dtheta_j, integrated
 *     by CVODES' own sensitivity corrector (staggered or simultaneous, ism) instead of as one
 *     augmented system of n_y (1 + n_s) equations, so the Newton matrix stays n_y x n_y. The
 *     state vector y_aug is [y, S_0, ..., S_{n_s-1}] (parameter-major), the layout of the
 *     augmented RHS `aug` (n_y (1 + n_s) outputs: f, then J S_j + df/dtheta_j), which serves
 *     as CVODES' all-directions sensitivity RHS fS: one call per fS evaluation, so its shared
 *     partial derivatives (MxlPy's differentiate.augmented, mxlweb-core's jacobianWat) are
 *     evaluated once for all directions. Recorded rows have that layout too, so callers walk
 *     them like an augmented solve's (fit_experiments.c's exp_walk).
 *
 * Sensitivities: user-supplied fS (never CVODES' difference quotients), the error test on
 * them (errconS) with the states' rtol and atol (pbar = 1, as the augmented system's single
 * atol), at most 10 convergence failures per step, shared with the states. The nonlinear
 * solver mirrors the states': Newton (on CVODES' block-diagonal / per-sensitivity matrix,
 * the same dense LU) for BDF, fixed point (SUNNonlinSol_FixedPointSens) for Adams.
 *
 * Only one solve runs at a time per process (the output buffer is global), like the others.
 */
#include "cvodes_wrapper.h"
#include "interrupt.h"
#include "finite_jacobian.h"
#include <cvodes/cvodes.h>
#include <float.h>
#include <math.h>
#include <nvector/nvector_serial.h>
#include <stdlib.h>
#include <string.h>
#include <sunlinsol/sunlinsol_dense.h>
#include <sunmatrix/sunmatrix_dense.h>
#include <sunnonlinsol/sunnonlinsol_fixedpoint.h>

#define DEFAULT_NMAX 100000

typedef struct {
  ModelFn f, jac, aug;
  int n_y, n_s;
  double *pars;
  double *in, *out; /* aug's input and output, n_y (1 + n_s) each */
} CvsCtx;

static int all_finite(int n, const double *v) {
  for (int i = 0; i < n; i++) {
    if (!isfinite(v[i])) return 0;
  }
  return 1;
}

static int cvs_rhs(sunrealtype t, N_Vector y, N_Vector ydot, void *user_data) {
  CvsCtx *c = (CvsCtx *)user_data;
  double *f = N_VGetArrayPointer(ydot);
  c->f(c->n_y, t, N_VGetArrayPointer(y), f, c->pars);
  return all_finite(c->n_y, f) ? 0 : 1; /* recoverable: CVODES retries with a smaller step */
}

static int cvs_jac(sunrealtype t, N_Vector y, N_Vector fy, SUNMatrix J, void *user_data, N_Vector tmp1,
                   N_Vector tmp2, N_Vector tmp3) {
  (void)fy; (void)tmp1; (void)tmp2; (void)tmp3;
  CvsCtx *c = (CvsCtx *)user_data;
  /* column-major, like SUNDIALS' dense matrix */
  return finite_jacobian(c->f, c->jac, c->n_y, t, N_VGetArrayPointer(y), SM_DATA_D(J), c->pars) < 0 ? -1 : 0;
}

/* All directions in one call of the augmented RHS (this file's header). */
static int cvs_sens_rhs(int Ns, sunrealtype t, N_Vector y, N_Vector ydot, N_Vector *yS, N_Vector *ySdot,
                        void *user_data, N_Vector tmp1, N_Vector tmp2) {
  (void)ydot; (void)tmp1; (void)tmp2;
  CvsCtx *c = (CvsCtx *)user_data;
  const int n = c->n_y;
  const size_t bytes = (size_t)n * sizeof(double);
  memcpy(c->in, N_VGetArrayPointer(y), bytes);
  for (int j = 0; j < Ns; j++) memcpy(c->in + (size_t)n * (size_t)(1 + j), N_VGetArrayPointer(yS[j]), bytes);
  c->aug(n * (1 + Ns), t, c->in, c->out, c->pars);
  for (int j = 0; j < Ns; j++) {
    const double *src = c->out + (size_t)n * (size_t)(1 + j);
    if (!all_finite(n, src)) return 1; /* recoverable, as the states' RHS */
    memcpy(N_VGetArrayPointer(ySdot[j]), src, bytes);
  }
  return 0;
}

/* [y, S_0, ..., S_{n_s-1}] at t into row: from the current step (at == 0) or the
 * interpolant. */
static void assemble_row(void *mem, const CvsCtx *c, double t, int at_step, N_Vector y, N_Vector tmp, N_Vector *yS,
                         double *row) {
  const size_t bytes = (size_t)c->n_y * sizeof(double);
  if (at_step) {
    memcpy(row, N_VGetArrayPointer(y), bytes);
  } else {
    CVodeGetDky(mem, t, 0, tmp);
    memcpy(row, N_VGetArrayPointer(tmp), bytes);
  }
  if (c->n_s > 0) {
    CVodeGetSensDky(mem, t, 0, yS);
    for (int j = 0; j < c->n_s; j++) memcpy(row + (size_t)c->n_y * (size_t)(1 + j), N_VGetArrayPointer(yS[j]), bytes);
  }
}

/* Records the grid times up to t (inclusive, in the direction of integration), or the step
 * at t itself without a grid. */
static void record_until(void *mem, const CvsCtx *c, double t, N_Vector y, N_Vector tmp, N_Vector *yS, double *row) {
  if (!grid_t) {
    assemble_row(mem, c, t, 1, y, tmp, yS, row);
    record_point(t, row);
    return;
  }
  while (grid_i < grid_n && (grid_t[grid_i] - t) * grid_dir <= 0) {
    const double tg = grid_t[grid_i++];
    assemble_row(mem, c, tg, tg == t, y, tmp, yS, row);
    record_point(tg, row);
  }
}

/* The state (and sensitivities) inside the current step, for the step hook. */
typedef struct {
  void *mem;
  const CvsCtx *c;
  N_Vector tmp, *yS;
} CvsDense;

static void cvs_dense(double t, double *out, void *ctx) {
  CvsDense *d = (CvsDense *)ctx;
  assemble_row(d->mem, d->c, t, 0, NULL, d->tmp, d->yS, out);
}

static int cvs_run(CvsCtx *c, int adams, int ism, double t_start, double t_end, double *y_aug, double rtol,
                   double atol, double h_init, int nmax, double *stats) {
  const int n = c->n_y, n_s = c->n_s, n_aug = n * (1 + n_s);
  if (stats) memset(stats, 0, CVS_N_STATS * sizeof(double));
  reset_hook_stopped();
  if (check_run_input(n_aug, t_start, t_end, y_aug, rtol, atol, h_init) || (n_s > 0 && ism != CVS_SIMULTANEOUS &&
                                                                          ism != CVS_STAGGERED)) {
    clear_output_grid();
    return CV_ILL_INPUT;
  }
  if (n == 0 || t_start == t_end) {
    record_trivial_run(t_start, t_end, y_aug);
    int failed = output_failed();
    clear_output_grid();
    return failed ? CVS_FAILED : 1;
  }
  if (nmax <= 0) nmax = DEFAULT_NMAX;

  SUNContext ctx = NULL;
  void *mem = NULL;
  N_Vector v = NULL, tmp = NULL, *yS = NULL;
  SUNMatrix A = NULL;
  SUNLinearSolver ls = NULL;
  SUNNonlinearSolver nls = NULL, nlsS = NULL;
  double *row = (double *)malloc((size_t)n_aug * sizeof(double));
  double *atolS = n_s > 0 ? (double *)malloc((size_t)n_s * sizeof(double)) : NULL;
  c->in = n_s > 0 ? (double *)malloc((size_t)n_aug * sizeof(double)) : NULL;
  c->out = n_s > 0 ? (double *)malloc((size_t)n_aug * sizeof(double)) : NULL;
  int flag = row && (n_s == 0 || (atolS && c->in && c->out)) ? CV_SUCCESS : CVS_FAILED;
  if (flag == CV_SUCCESS && grid_t && !(grid_y = (double *)malloc((size_t)n_aug * sizeof(double)))) flag = CVS_FAILED;
  if (flag == CV_SUCCESS && SUNContext_Create(SUN_COMM_NULL, &ctx) != 0) flag = CVS_FAILED;
  if (flag == CV_SUCCESS) {
    v = N_VMake_Serial(n, y_aug, ctx); /* the states, in place */
    tmp = N_VNew_Serial(n, ctx);
    mem = CVodeCreate(adams ? CV_ADAMS : CV_BDF, ctx);
    if (!v || !tmp || !mem) flag = CVS_FAILED;
  }
  if (flag == CV_SUCCESS) flag = CVodeInit(mem, cvs_rhs, t_start, v);
  if (flag == CV_SUCCESS) flag = CVodeSetUserData(mem, c);
  if (flag == CV_SUCCESS) flag = CVodeSStolerances(mem, rtol, atol);
  /* Never step past t_end: models needn't be defined beyond it. */
  if (flag == CV_SUCCESS) flag = CVodeSetStopTime(mem, t_end);
  if (flag == CV_SUCCESS && h_init > 0) flag = CVodeSetInitStep(mem, t_end >= t_start ? h_init : -h_init);
  if (flag == CV_SUCCESS && adams) {
    nls = SUNNonlinSol_FixedPoint(v, 0, ctx);
    flag = nls ? CVodeSetNonlinearSolver(mem, nls) : CVS_FAILED;
  } else if (flag == CV_SUCCESS) {
    A = SUNDenseMatrix(n, n, ctx);
    ls = A ? SUNLinSol_Dense(v, A, ctx) : NULL;
    flag = ls ? CVodeSetLinearSolver(mem, ls, A) : CVS_FAILED;
    if (flag == CV_SUCCESS && c->jac) flag = CVodeSetJacFn(mem, cvs_jac);
  }
  if (flag == CV_SUCCESS && n_s > 0) {
    yS = N_VCloneVectorArray(n_s, v);
    if (!yS) flag = CVS_FAILED;
    for (int j = 0; flag == CV_SUCCESS && j < n_s; j++) {
      memcpy(N_VGetArrayPointer(yS[j]), y_aug + (size_t)n * (size_t)(1 + j), (size_t)n * sizeof(double));
      atolS[j] = atol;
    }
    if (flag == CV_SUCCESS) flag = CVodeSensInit(mem, n_s, ism, cvs_sens_rhs, yS);
    if (flag == CV_SUCCESS) flag = CVodeSensSStolerances(mem, rtol, atolS);
    if (flag == CV_SUCCESS) flag = CVodeSetSensErrCon(mem, SUNTRUE);
    if (flag == CV_SUCCESS) flag = CVodeSetMaxConvFails(mem, 10);
    if (flag == CV_SUCCESS && adams) {
      nlsS = SUNNonlinSol_FixedPointSens(ism == CVS_SIMULTANEOUS ? n_s + 1 : n_s, v, 0, ctx);
      if (!nlsS) flag = CVS_FAILED;
      else if (ism == CVS_SIMULTANEOUS) flag = CVodeSetNonlinearSolverSensSim(mem, nlsS);
      else flag = CVodeSetNonlinearSolverSensStg(mem, nlsS);
    }
  }

  /* One step at a time (CV_ONE_STEP, never past the stop time): the same steps as
   * CV_NORMAL, but a step that no longer moves t (a singularity, or a right-hand side that
   * is non-finite beyond some t, which CVODES retries with ever smaller steps) is caught
   * after MXHNIL = 10 such steps instead of using up nmax (as mxlpy-native's mxn_cvode). */
  const double dir = t_end >= t_start ? 1.0 : -1.0;
  double t = t_start;
  int tiny_steps = 0;
  if (flag == CV_SUCCESS) {
    if (grid_t) {
      while (grid_i < grid_n && grid_t[grid_i] == t_start) {
        memcpy(row, y_aug, (size_t)n_aug * sizeof(double));
        record_point(grid_t[grid_i++], row);
      }
    } else {
      record_point(t_start, y_aug);
    }
  }
  while (flag >= 0 && (t_end - t) * dir > 0) {
    if (mxs_interrupt) {
      flag = MXS_INTERRUPTED;
      break;
    }
    long int steps = 0;
    CVodeGetNumSteps(mem, &steps);
    if (steps >= nmax) {
      flag = CV_TOO_MUCH_WORK;
      break;
    }
    const double t_old = t;
    flag = CVode(mem, t_end, v, &t, CV_ONE_STEP);
    if (flag < 0) break;
    record_until(mem, c, t, v, tmp, yS, row);
    if (step_hook) {
      CvsDense d = {mem, c, tmp, yS};
      assemble_row(mem, c, t, 1, v, tmp, yS, row);
      if (call_step_hook(t_old, t, row, cvs_dense, &d)) break;
    }
    double h = 0;
    CVodeGetLastStep(mem, &h);
    if (fabs(h) <= 4 * DBL_EPSILON * fabs(t) && ++tiny_steps >= 10) flag = CVS_STALLED;
  }
  if (flag >= 0 && n_s > 0) {
    CVodeGetSens(mem, &t, yS);
    for (int j = 0; j < n_s; j++) {
      memcpy(y_aug + (size_t)n * (size_t)(1 + j), N_VGetArrayPointer(yS[j]), (size_t)n * sizeof(double));
    }
  }
  if (stats && mem) {
    long int v1 = 0, v2 = 0;
    CVodeGetNumSteps(mem, &v1);
    CVodeGetNumRhsEvals(mem, &v2);
    stats[0] = (double)v1;
    stats[1] = (double)v2;
    if (n_s > 0 && yS) {
      long int a = 0, b = 0, d = 0, e = 0;
      CVodeGetSensNumRhsEvals(mem, &a);
      CVodeGetSensNumErrTestFails(mem, &b);
      CVodeGetNumStepSensSolveFails(mem, &d);
      CVodeGetSensNumNonlinSolvConvFails(mem, &e);
      stats[2] = (double)a;
      stats[3] = (double)b;
      stats[4] = (double)d;
      stats[5] = (double)e;
    }
  }

  if (yS) N_VDestroyVectorArray(yS, n_s);
  CVodeFree(&mem);
  SUNNonlinSolFree(nlsS);
  SUNNonlinSolFree(nls);
  SUNLinSolFree(ls);
  SUNMatDestroy(A);
  N_VDestroy(tmp);
  N_VDestroy(v);
  if (ctx) SUNContext_Free(&ctx);
  free(row);
  free(atolS);
  free(c->in);
  free(c->out);
  c->in = c->out = NULL;
  if (flag >= 0 && output_failed()) flag = CVS_FAILED;
  clear_output_grid();
  if (flag < 0) return flag;
  if (!all_finite(n_aug, y_aug)) return CVS_FAILED;
  return hook_stopped() ? MXS_HOOK_STOP : 1;
}

/*
 * run_cvode — same contract as run_lsoda (radau5_wrapper.c), with CVODES' BDF (adams == 0)
 * or Adams-Moulton: records every step, or exactly the grid times; nmax (<= 0: 100000)
 * caps the total number of steps. Returns 1 on success, CV_ILL_INPUT (-22) on bad input,
 * CVODES' negative flag (-1 too many steps, -3 repeated error-test failures, -4 repeated
 * convergence failures, -8 the RHS kept failing, ...), CVS_STALLED, CVS_FAILED or
 * MXS_INTERRUPTED (interrupt.h).
 */
int run_cvode(int n, double t_start, double t_end, double *y, double *rpar, double rtol, double atol,
              double h_init, int nmax, int adams) {
  CvsCtx c = {g_model_fn, NULL, NULL, n, 0, rpar, NULL, NULL};
  return cvs_run(&c, adams, CVS_STAGGERED, t_start, t_end, y, rtol, atol, h_init, nmax, NULL);
}

/*
 * run_cvode_sens — run_cvode for y_aug = [y, S_0, ..., S_{n_s-1}] (length n_y (1 + n_s)):
 * f is the states' RHS (n_y outputs), jac its compiled Jacobian (column-major, NULL for
 * difference quotients), aug the augmented RHS (this file's header), ism CVS_SIMULTANEOUS
 * or CVS_STAGGERED. The recorded rows have y_aug's layout. stats (CVS_N_STATS, may be NULL)
 * receives the counters of cvodes_wrapper.h, also on failure. With CVS_STAGGERED they tell a
 * failed sensitivity solve (stats[3..5] > 0) from a failed state solve; CVS_SIMULTANEOUS
 * counts every failure as the states' (CVODES' own counters), so stats[3..5] stay 0 there.
 * Additional failure flags:
 * CV_SRHSFUNC_FAIL (-41) and friends when the sensitivity RHS keeps failing.
 */
int run_cvode_sens(int n_y, int n_s, ModelFn f, ModelFn jac, ModelFn aug, int ism, int adams,
                   double t_start, double t_end, double *y_aug, double *rpar, double rtol,
                   double atol, double h_init, int nmax, double *stats) {
  if (!f || (n_s > 0 && !aug) || n_s < 0) {
    clear_output_grid();
    return CV_ILL_INPUT;
  }
  CvsCtx c = {f, jac, aug, n_y, n_s, rpar, NULL, NULL};
  return cvs_run(&c, adams, ism, t_start, t_end, y_aug, rtol, atol, h_init, nmax, stats);
}
