/* The test models of the op-tree conformance vectors (the JSON files next to this one), defined in C.
 * Each vector names one by its `model`; every host (mxl-solvers, mxlpy-native, MxlPy,
 * mxlweb-core) builds the same model from the vector's `definition` (expressions) and runs
 * the vectors through its executor. */
#ifndef CONFORMANCE_MODELS_H
#define CONFORMANCE_MODELS_H

#include "op_tree.h"

/* The model called name with these sensitivity directions (parameter indices, n_dir of
 * them). The augmented RHS reads them from statics of its model, so different models can
 * be live at once (a switch vector's), but the same model only with one set of directions:
 * a second call for it changes the directions of the first one's OtModel too.
 * Returns 0, or -1 for an unknown name / too many directions. */
int conformance_model(const char *name, int n_dir, const int *dir_par, OtModel *out);
/* Names of the model's variables / parameters / SET value functions (the order of its x,
 * p and fns), NULL past the end. */
const char *conformance_variable(const char *name, int i);
const char *conformance_parameter(const char *name, int i);
const char *conformance_fn_name(const char *name, int i);
/* Names of the model's derived values (the fit vectors' derived targets: OtModel's
 * derived / derived_grad), NULL past the end. */
const char *conformance_derived(const char *name, int i);

#endif
