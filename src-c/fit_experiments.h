/*
 * fit_experiments.h — the experiment layout shared by all three fit drivers
 * (fit_wrapper.c lmdif, jacobian_wrapper.c lmder, adjoint_wrapper.c Adam):
 * a list of time courses (piecewise-constant parameter protocols) and steady
 * states (per-condition parameter overrides), all starting from y0 — see
 * fit_wrapper.c's fit_init doc comment for the flat-array layout. Every experiment is
 * lowered onto an op tree (op_tree.h) by exp_problem_init and walked by the op-tree
 * executor, the one walk implementation (MxlPy #296).
 */
#ifndef FIT_EXPERIMENTS_H
#define FIT_EXPERIMENTS_H

#include <stddef.h>

typedef void (*ModelFn)(int, double, double *, double *, double *);

/* Same calling convention as ModelFn ("vidiii"):
 * void derived_fn(int n_y, double t, double* y, double* out, double* pars) */
typedef ModelFn DerivedFn;

/* Registered via set_derived_fn / set_derived_grad_fn — shared by every
 * driver, since only one fit session exists per worker at a time. The
 * gradient function writes, per derived target d, [∂d/∂y (n_y), ∂d/∂θ
 * (n_theta)] (modelIr.ts's buildDerivedGradGraph). */
extern DerivedFn g_derived_fn;
extern DerivedFn g_derived_grad_fn;

/* Exported from radau5_wrapper.c. */
extern ModelFn get_model_fn(void);

/* SOLVER_CVODE_*: CVODES (cvodes_wrapper.c), BDF or Adams-Moulton. An augmented walk
 * (n = n_y (1 + n_s)) with it integrates the sensitivities with CVODES' own corrector
 * (run_cvode_sens), the augmented RHS as its sensitivity RHS, if plain_fn is set. */
enum {
  SOLVER_RADAU5 = 0,
  SOLVER_DOP853 = 1,
  SOLVER_DOPRI5 = 2,
  SOLVER_LSODA = 3,
  SOLVER_CVODE_BDF = 4,
  SOLVER_CVODE_ADAMS = 5
};

#define TARGET_STATE 0
#define TARGET_DERIVED 1

#define EXP_TIME_COURSE 0
#define EXP_STEADY_STATE 1

/* exp_walk's failure codes, besides a negative integrator IDID (and the other negative
 * OT_* codes of op_tree.h, whose values these equal). */
#define EXP_NOT_CONVERGED (-100)
#define EXP_NO_MEMORY (-101)

/* adjoint_wrapper.c: the squared-residual penalty of a failed steady state in its loss.
 * The LM drivers reject a failed evaluation as a step instead (exp_residuals' *failed). */
#define EXP_PENALTY 1.0e3

typedef struct {
  int n_y;
  double *y0; /* length n_y, shared by every experiment */
  int n_pars; /* length of every parameter vector */

  int n_targets;
  int *target_kind;     /* length n_targets, TARGET_STATE | TARGET_DERIVED */
  int *target_index;    /* index into y[] or the derived_fn output */
  double *target_scale; /* normalization divisor */
  int n_derived;        /* derived_fn output length, 0 if unused */

  /* Parameter overrides: one shared list of parameter indices; every
   * segment carries one value per entry (NaN = keep the trial value). */
  int n_ovr;
  int *ovr_idx;

  int n_exp;
  int *exp_kind;
  int *exp_n_seg;
  int *exp_seg_off; /* derived: offset into seg_t_end */
  int *exp_n_points;
  int *exp_pt_off; /* derived: offset into data_t */

  int n_seg_total;
  double *seg_t_end; /* ascending within an experiment */
  double *seg_ovr;   /* n_seg_total * n_ovr */

  int n_points;
  double *data_t;
  /* n_targets * n_points: experiment e's block starts at
   * n_targets * exp_pt_off[e] and is target-major within it. NaN = missing. */
  double *data_y;

  int solver_id;
  /* The states' RHS for SOLVER_CVODE_*'s sensitivity solves (NULL: an augmented walk
   * integrates the augmented system as it is). Set by the caller after exp_problem_init. */
  ModelFn plain_fn;
  double rtol, atol;
  double ss_tol;   /* steady state: ||f|| / max(||y||, 1) below this */
  double ss_t_max; /* steady state: give up past this time */

  /* The fitted parameters, the directions of an augmented exp_walk (n = n_y (1 + n_fit),
   * fn the augmented RHS; borrowed). Set by the caller after exp_problem_init. */
  int n_fit;
  const int *fit_idx;

  /* The experiments as op trees (op_tree.h), one node each, built by exp_problem_init:
   * experiment e's ops are ot_start[e] .. ot_start[e] + ot_count[e]; ot_seg maps an op to
   * its global segment. */
  int *ot_start, *ot_count;
  int ot_n_ops;
  int *ot_code, *ot_iarg, *ot_darg, *ot_seg;
  int ot_n_iargs;
  int *ot_iargs;
  int ot_n_dargs;
  double *ot_dargs;
} ExpProblem;

/* Copies every array. Returns 0, -1 on allocation failure, -3 if the
 * experiment layout is inconsistent (fit_init's doc comment) or a target or
 * override index, or a target scale (zero, non-finite), is invalid. */
int exp_problem_init(ExpProblem *P, int n_y, const double *y0, int n_pars, int n_targets,
                     const int *target_kind, const int *target_index,
                     const double *target_scale, int n_derived, int n_ovr, const int *ovr_idx,
                     int n_exp, const int *exp_kind, const int *exp_n_seg,
                     const int *exp_n_points, int n_seg_total, const double *seg_t_end,
                     const double *seg_ovr, int n_points, const double *data_t,
                     const double *data_y, int solver_id, double rtol, double atol,
                     double ss_tol, double ss_t_max);
void exp_problem_free(ExpProblem *P);

/* Residual vector length, n_targets * n_points. */
static inline int exp_m(const ExpProblem *P) { return P->n_targets * P->n_points; }

/* Index of (experiment e, target k, point j) into data_y / the residual. */
static inline size_t exp_index(const ExpProblem *P, int e, int k, int j) {
  return (size_t)P->n_targets * P->exp_pt_off[e] + (size_t)k * P->exp_n_points[e] + j;
}

/* 0, or -6 if a fitted parameter index is out of range or repeated (a
 * repeated one would give lmdif / lmder a zero Jacobian column). */
int exp_check_fit_idx(const ExpProblem *P, int n_fit, const int *fit_idx);

/* 1 if some segment overrides one of the n_fit parameters fit_idx — the
 * gradient backends can't differentiate through an override. */
int exp_overrides_fitted(const ExpProblem *P, int n_fit, const int *fit_idx);

/* pars_seg = pars_trial with global segment seg's overrides applied. */
void exp_apply_overrides(const ExpProblem *P, int seg, const double *pars_trial,
                         double *pars_seg);

/* Start time of global segment seg of experiment e (0 for its first). */
double exp_seg_start(const ExpProblem *P, int e, int seg);

/* Linear interpolation of dense integrator output (dimension n) at t. */
void exp_interp_at(int n, int out_n, const double *out_t, const double *out_y, double t,
                   double *y_out);

/* Integrates y (dimension n) from t0 to t1 with fn and the problem's solver.
 * Records steps into radau5_wrapper.c's output buffer only if the caller
 * init_output'ed one. Returns the solver's IDID (< 0 = failure). */
int exp_integrate(const ExpProblem *P, ModelFn fn, int n, double t0, double t1, double *y,
                  double *pars);

/* Called for each data point j of experiment e with the state y (dimension
 * n, interpolated for a time course, the converged state for a steady state)
 * and the parameters of global segment seg it falls in. */
typedef void (*ExpPointFn)(void *ctx, int e, int seg, int j, double t, const double *y,
                           const double *pars_seg);

/* Called with the integrator's recorded steps before the points they cover:
 * once per time-course segment, once (all windows) for a steady state.
 * Returns 0, or nonzero to abort the walk (EXP_NO_MEMORY). */
typedef int (*ExpTrajFn)(void *ctx, int e, int seg, const double *pars_seg, int out_n,
                         const double *out_t, const double *out_y);

/*
 * Integrates experiment e with fn (dimension n, y = the initial state on
 * entry, overwritten) and reports every data point through on_point:
 *   - time course: segment by segment, carrying the state across
 *     boundaries; a point with t_prev < t <= t_end belongs to that segment
 *     (a boundary point to the earlier one, matching the simulation
 *     workers). Stops after the segment containing the last point.
 *   - steady state: windows ending at t = 1, 10, 100, ... (capped at
 *     ss_t_max) until ||fn(y)|| / max(||y||, 1) < ss_tol.
 * on_traj may be NULL (steady-state windows then record nothing).
 * *t_final (if non-NULL) receives the time the walk ended at.
 * Returns 0, a negative IDID, EXP_NOT_CONVERGED or EXP_NO_MEMORY.
 */
int exp_walk(const ExpProblem *P, int e, ModelFn fn, int n, double *y,
             const double *pars_trial, ExpPointFn on_point, ExpTrajFn on_traj, void *ctx,
             double *t_final);

/*
 * The residual (model - data) / scale for every observation under
 * pars_trial (0 for NaN data and for every observation of a failed
 * experiment), plus the raw model values (NaN for a failed walk) into
 * model_out if non-NULL. An experiment fails if its walk fails or a model
 * value behind a non-NaN observation isn't finite; *failed (if non-NULL)
 * receives the first failed experiment, -1 if none. The LM drivers reject
 * such an evaluation as a step. fn is the forward model; derived targets use
 * g_derived_fn. Returns 0, or -1 on allocation failure.
 */
int exp_residuals(const ExpProblem *P, ModelFn fn, const double *pars_trial, double *fvec,
                  double *model_out, int *failed);

/* ------------------------------------------------------------------ */
/* Rejected steps (the LM drivers)                                     */
/* ------------------------------------------------------------------ */
/* A trial point whose evaluation fails (exp_residuals' *failed, or an infeasible prior row)
 * is a rejected step: every residual becomes infeasible_value, which lmdif / lmder always
 * reject (actred = -1), so they shrink the trust region and try a shorter step. After
 * EXP_MAX_REJECTED failed evaluations in a row the driver stops with EXP_EVAL_FAILED (as
 * pyPESTO / scipy's TRF give up on a non-finite objective). Replaces the EXP_PENALTY rows,
 * whose plateau lmdif / lmder could converge on. Each rejection cuts the trust region at
 * least 10x, so MINPACK's xtol test (delta <= xtol ||x||) can end the run first, with info
 * 2 at the last accepted point: after a run of rejections that means the fit is boxed in by
 * failing evaluations, not converged. The cap is low so it usually comes first. */
#define EXP_MAX_REJECTED 8
/* fit_chunk / jacobian_chunk: failed evaluations kept coming (see exp_rejection_failed). */
#define EXP_EVAL_FAILED (-4)

typedef struct {
  /* At least 1e3 times the largest residual of any feasible evaluation, 1e5 at least; grows
   * only, so it stays above the residuals of the accepted point across chunks. */
  double infeasible_value;
  int consecutive; /* failed evaluations in a row */
  int failed_exp;  /* experiment of the last failed evaluation, -1 */
} ExpRejection;

void exp_rejection_init(ExpRejection *r);
/* After an evaluation of m residuals into fvec: failed is exp_residuals' *failed (-1:
 * none), infeasible 1 for an infeasible prior row. A feasible evaluation raises
 * infeasible_value and resets the count; a failed one overwrites fvec with
 * infeasible_value. Returns 0, or EXP_EVAL_FAILED once EXP_MAX_REJECTED failed
 * evaluations came in a row. */
int exp_rejection_apply(ExpRejection *r, int m, double *fvec, int failed, int infeasible);

#endif
