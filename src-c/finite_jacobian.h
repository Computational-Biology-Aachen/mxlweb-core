/*
 * finite_jacobian.h — evaluate a model's compiled Jacobian, with finite
 * differences for the columns it can't evaluate.
 *
 * A Jacobian derived symbolically can be NaN or inf where the model itself is
 * finite: d/dx of 1 / (1 + exp(x)) is exp(x) / (1 + exp(x))^2 = inf / inf once
 * exp(x) overflows, d/dx of x^a with 0 < a < 1 is inf at x = 0. Solvers would
 * fail on such a Jacobian although finite differences of the model work, so
 * every column holding a non-finite entry is replaced by central differences
 * of the model. Columns that stay non-finite are left for the solver to fail on.
 *
 * Header-only, so each translation unit that calls compiled Jacobians can use
 * it without linking another object.
 */
#ifndef FINITE_JACOBIAN_H
#define FINITE_JACOBIAN_H

#include <float.h>
#include <math.h>
#include <stdlib.h>
#include <string.h>

typedef void (*FjModelFn)(int, double, double *, double *, double *);

/* Writes df/dy at (t, y) to J (column-major n x n) with jac, then replaces the
 * columns with a non-finite entry by central differences of model, with step
 * h = cbrt(eps) max(|y_j|, 1e-5). A column whose central difference has a
 * non-finite entry is retried with the forward difference (f(y + h1) - f(y)) / h1,
 * then the backward one (f(y) - f(y - h1)) / h1, with h1 = sqrt(eps) max(|y_j|, 1e-5)
 * (error-optimal for one-sided differences); the first fully finite one is kept,
 * otherwise the central one. f(y) is evaluated at most once, and only if some
 * column needs it. y isn't modified. Returns the number of replaced columns
 * (including those that stayed non-finite), or -1 if their scratch space
 * couldn't be allocated (J then holds jac's values). */
static inline int finite_jacobian(FjModelFn model, FjModelFn jac, int n, double t,
                                  const double *y, double *J, double *pars) {
  jac(n, t, (double *)y, J, pars);
  int first_bad = -1;
  for (int k = 0; k < n * n && first_bad < 0; k++) {
    if (!isfinite(J[k])) first_bad = k / n;
  }
  if (first_bad < 0) return 0;
  double *work = (double *)malloc((size_t)4 * (size_t)n * sizeof(double));
  if (!work) return -1;
  double *yh = work, *up = work + n, *down = work + 2 * n, *f0 = work + 3 * n;
  memcpy(yh, y, (size_t)n * sizeof(double));
  const double rel = cbrt(DBL_EPSILON), rel1 = sqrt(DBL_EPSILON);
  int have_f0 = 0, replaced = 0;
  for (int j = first_bad; j < n; j++) {
    double *col = J + (size_t)j * n;
    int finite = 1;
    for (int i = 0; i < n && finite; i++) finite = isfinite(col[i]);
    if (finite) continue;
    const double h = rel * fmax(fabs(y[j]), 1e-5);
    yh[j] = y[j] + h;
    model(n, t, yh, up, pars);
    yh[j] = y[j] - h;
    model(n, t, yh, down, pars);
    yh[j] = y[j];
    finite = 1;
    for (int i = 0; i < n; i++) {
      col[i] = (up[i] - down[i]) / (2.0 * h);
      finite = finite && isfinite(col[i]);
    }
    replaced++;
    if (finite) continue;
    /* One-sided differences, written to up / down and copied only if finite */
    if (!have_f0) {
      model(n, t, yh, f0, pars);
      have_f0 = 1;
    }
    const double h1 = rel1 * fmax(fabs(y[j]), 1e-5);
    for (int side = 0; side < 2; side++) {
      double *d = side == 0 ? up : down;
      yh[j] = side == 0 ? y[j] + h1 : y[j] - h1;
      model(n, t, yh, d, pars);
      yh[j] = y[j];
      finite = 1;
      for (int i = 0; i < n; i++) {
        d[i] = side == 0 ? (d[i] - f0[i]) / h1 : (f0[i] - d[i]) / h1;
        finite = finite && isfinite(d[i]);
      }
      if (finite) {
        memcpy(col, d, (size_t)n * sizeof(double));
        break;
      }
    }
  }
  free(work);
  return replaced;
}

#endif /* FINITE_JACOBIAN_H */
