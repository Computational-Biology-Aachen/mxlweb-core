/*
 * fit_tree.h — fit experiments as op trees (MxlPy #296): the residuals and their Jacobian
 * of a scenario tree run by the op-tree executor (op_tree.h), for jacobian_wrapper.c's
 * jacobian_init_tree.
 *
 * Every recorded node is one block of observations: its emitted rows, in order, are its
 * data points obs_off[k] .. obs_off[k] + obs_n[k]. Nodes refer to model handles
 * (ot_model_add), so conditions with different edits (structures) fit together, each
 * structure with its own parameter vector: the fitted parameters θ and the targets are
 * mapped per model (theta_idx, target_index). A shared `from` prefix runs once per
 * evaluation (ot_run's depth-first walk).
 *
 * Data layout as fit_experiments.h, with nodes as experiments: observation (node k, target
 * t, point j) is data_y[n_targets * obs_off[k] + t * obs_n[k] + j]; NaN is missing.
 *
 * Host experiments (tree_problem_set_host): conditions the executor can't run (an edit
 * inside a `from` chain, a moving step boundary, ...) are evaluated by the host (MxlPy's
 * Python executor) through one function. Each adds its host_m[h] residual rows after the
 * data rows, in order; a failed one is experiment n_nodes + h (*failed, as a node).
 */
#ifndef FIT_TREE_H
#define FIT_TREE_H

#include "op_tree.h"

typedef struct TreeProblem TreeProblem;

/* A host experiment's residuals at θ (natural values) and, with want_jac, their Jacobian
 * d residual / d θ (host_m[h] x n_theta, column-major, natural θ: the log chain is applied
 * here). res is always written; jac is NULL without want_jac. Returns 0, nonzero if the
 * experiment failed (as a failed node: a rejected step). A function pointer natively, a
 * table index in wasm. */
typedef int (*HostExpFn)(int exp, int n_theta, const double *theta, int want_jac,
                         double *res, double *jac);

/*
 * Copies everything. handles: the models (node_model indexes them). Roots start from
 * root_x / root_p (concatenated per root, each root's model's sizes); θ is written into
 * each root's p at theta_idx[model * n_theta + r] (-1: the model has no such parameter),
 * and dp/dθ starts as that selection. A fitted parameter a SWITCH adds (src_p = -1) is at θ
 * there too, with its unit row, whatever value and row the wire's dargs give it; a SET
 * overrides θ from then on. target_index[model * n_targets + t]: the state
 * (TARGET_STATE) or derived output (TARGET_DERIVED, the model's derived function) of
 * target t, -1 if the model has none. A row is read in the model of the op that recorded
 * it (ot_models_of: a SWITCH changes it within a node); a target its model lacks is skipped
 * there (residual 0, model value NaN, whatever the data: MxlPy drops a stage's non-finite
 * prediction too), but a node none of whose rows' models has it must have only NaN data
 * for it. Nodes with obs_n > 0 are recorded. op_flags / op_tau: ot_run's (NULL: 0 /
 * -1); op_tau's rows are constants, exact at theta0 only, and its dO isn't supported with
 * derived targets (-3: their ∂h/∂t isn't evaluated). Returns 0, -1 out of memory, -3 inconsistent (a bad handle, index, scale or
 * observation layout, a tree ot_check refuses, data of a target no row of its node has),
 * -5 derived targets of a model without derived functions.
 */
int tree_problem_init(TreeProblem **out, int n_handles, const int *handles, int n_nodes,
                      const int *parent, const int *node_model, const int *op_start,
                      const int *op_count, int n_ops, const int *op_code, const int *op_flags,
                      const int *op_tau, const int *op_iarg, const int *op_darg, int n_iargs, const int *iargs, int n_dargs,
                      const double *dargs, const double *root_x, const double *root_p,
                      int n_theta, const int *theta_idx, int n_targets, const int *target_kind,
                      const int *target_index, const double *target_scale, const int *obs_off,
                      const int *obs_n, int n_points, const double *data_y, int solver_id,
                      double rtol, double atol);
void tree_problem_free(TreeProblem *Q);

/* Adds n_host host experiments with host_m[h] rows each, evaluated by fn (copied). Call
 * before tree_m is read. Returns 0, -1 out of memory, -3 invalid arguments. */
int tree_problem_set_host(TreeProblem *Q, int n_host, const int *host_m, intptr_t fn);

/* Residual rows, n_targets * n_points plus every host experiment's. */
int tree_m(const TreeProblem *Q);

/* As exp_residuals, for θ (natural values): residuals (model - data) / scale (0 for NaN
 * data and for a failed node's observations), model values into model_out if non-NULL
 * (NaN for a failed node, and for every host experiment's rows). A node fails if its op
 * fails or it is skipped (an ancestor failed), its row count isn't obs_n, or a model value
 * behind non-NaN data isn't finite; a host experiment if fn returns nonzero or a
 * non-finite residual. *failed receives the first such node (host experiment h:
 * n_nodes + h), -1 if none. If a model has events, a call without model_out runs the
 * sensitivities too: a θ where an event has no derivative fails here (a rejected step), and
 * tree_jacobian at the same θ costs nothing for the nodes. Returns 0, or -1 out of memory. */
int tree_residuals(TreeProblem *Q, const double *theta, double *fvec, double *model_out,
                   int *failed);

/* The residuals' Jacobian w.r.t. x (θ = exp(x) where log_flags): fjac column-major with
 * ldfjac rows, the data and host rows only (the others untouched); a failed node's or
 * host experiment's rows are 0. *failed receives the first host experiment (n_nodes + h), or
 * node of a problem with events, whose Jacobian failed, -1 if none: zero rows would let the
 * fit stop there as if converged. Returns 0, or -1 out of memory. */
int tree_jacobian(TreeProblem *Q, const double *theta, const int *log_flags, double *fjac,
                  int ldfjac, int *failed);

#endif
