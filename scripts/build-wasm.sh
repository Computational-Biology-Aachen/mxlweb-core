#!/usr/bin/env bash
# Build the Emscripten runtimes the WASM backend fetches from <base>/wasm/ at runtime:
#   static/wasm/radau5.{js,wasm}  RADAU5, DOP853, DOPRI5, LSODA, fitting and the op-tree
#                                 executor with its adjoints (always loaded; CVODES stubbed by
#                                 src-c/no_cvodes.c, compiled out of the adjoints by MXS_NO_CVODES)
#   static/wasm/cvode.{js,wasm}   SUNDIALS CVODES (loaded only when a cvode_* method runs)
#   static/wasm/THIRD-PARTY-LICENCES.txt  licences of the solvers compiled into them
# Sites copy static/wasm/ wholesale, so everything here is deployed next to each other.
# Needs emcc on PATH.
set -euo pipefail
cd "$(dirname "$0")/.."
command -v emcc >/dev/null || { echo "emcc not found; install and activate emsdk first" >&2; exit 1; }

COMMON=(-s WASM=1 -s MODULARIZE=1 -s ALLOW_TABLE_GROWTH=1 -s ALLOW_MEMORY_GROWTH=1
  -s RESERVED_FUNCTION_POINTERS=8 -O2 -Wno-deprecated-non-prototype
  -s 'EXPORTED_RUNTIME_METHODS=["addFunction","removeFunction","ccall","cwrap","HEAPF64","HEAP32","wasmMemory"]')
OUTPUT_FNS='"_set_model_fn","_init_output","_free_output","_get_out_n","_get_out_t","_get_out_y","_set_output_grid","_malloc","_free"'

S=src-c
RADAU_FNS='"_run_radau5","_run_dop853","_run_dopri5","_run_lsoda","_set_derived_fn","_set_derived_grad_fn",'
RADAU_FNS+='"_fit_init","_fit_chunk","_fit_get_nfev","_fit_get_residual_norm","_fit_get_params","_fit_get_predictions","_fit_free","_fit_set_progress_fn",'
RADAU_FNS+='"_set_forward_model_fn","_set_adjoint_fn","_adjoint_init","_adjoint_chunk","_adjoint_get_steps","_adjoint_get_residual_norm","_adjoint_get_grad_norm","_adjoint_get_grad","_adjoint_get_params","_adjoint_free","_adjoint_get_predictions","_adjoint_set_progress_fn",'
RADAU_FNS+='"_jacobian_set_plain_fn","_jacobian_set_augmented_fn","_jacobian_init","_jacobian_chunk","_jacobian_get_nfev","_jacobian_get_residual_norm","_jacobian_get_params","_jacobian_free","_jacobian_get_predictions","_jacobian_get_jacobian","_jacobian_set_progress_fn",'
RADAU_FNS+='"_fit_failed_experiment","_jacobian_failed_experiment",'
# The op-tree fit (fit_tree.h through jacobian_wrapper.c), its priors and cancel hook
RADAU_FNS+='"_jacobian_init_tree","_jacobian_set_priors","_jacobian_set_cancel_fn",'
# The op-tree executor (op_tree.h): model handles, the flat run, its results
RADAU_FNS+='"_ot_model_add","_ot_model_remove","_ot_model_clear","_ot_run_tree","_ot_result_rows","_ot_result_x_len","_ot_result_p_len","_ot_result_get_rows","_ot_result_get_status","_ot_result_get_checkpoint","_ot_result_free",'
# Its adjoints (op_tree.h "Adjoints"): the taped forward, the backward, the model's VJP
RADAU_FNS+='"_ot_run_tree_taped","_ot_backward_flat","_ot_tape_failed_node_flat","_ot_tape_bytes_flat","_ot_tape_cot_len_flat","_ot_tape_free_flat","_ot_model_set_vjp"'
emcc $S/radau5.c $S/dc_decsol.c $S/decsol.c $S/dop853.c $S/dopri5.c $S/lsoda.c $S/mxs_lapack.c \
  $S/radau5_wrapper.c $S/solver_common.c $S/libf2c_stubs.c $S/fit_experiments.c $S/fit_wrapper.c \
  $S/adjoint_wrapper.c $S/jacobian_wrapper.c $S/fit_tree.c $S/op_tree.c $S/op_tree_host.c $S/discrete_adjoint.c $S/no_cvodes.c \
  $S/minpack/{lmdif,lmder,dpmpar,enorm,fdjac2,qrfac,lmpar,qrsolv}.c \
  -DMXS_NO_CVODES -I $S -o static/wasm/radau5.js -s EXPORT_NAME=RadauModule "${COMMON[@]}" \
  -s "EXPORTED_FUNCTIONS=[$RADAU_FNS,$OUTPUT_FNS]"

# Every SUNDIALS file mxl-solvers vendors is needed (CVODES only).
mapfile -t SUNDIALS < <(find $S/sundials/src -name '*.c' | LC_ALL=C sort)
emcc $S/cvodes_wrapper.c $S/solver_common.c "${SUNDIALS[@]}" \
  -I $S -I $S/sundials/include -I $S/sundials/src/sundials \
  -o static/wasm/cvode.js -s EXPORT_NAME=CvodeModule "${COMMON[@]}" \
  -s "EXPORTED_FUNCTIONS=[\"_run_cvode\",$OUTPUT_FNS]"

{
  echo "Third-party code compiled into radau5.wasm and cvode.wasm, with its licences."
  echo "radau5.wasm: RADAU5, DOP853, DOPRI5 (Hairer & Wanner), LSODA (SciPy) and cminpack."
  echo "cvode.wasm: CVODES from SUNDIALS v7.9.0 (https://github.com/LLNL/sundials)."
  for f in $S/HAIRER-LICENCE.txt $S/SCIPY-LICENCE.txt $S/minpack/COPYRIGHT.txt \
    $S/SUNDIALS-LICENCE.txt $S/SUNDIALS-NOTICE.txt; do
    printf '\n==== %s ====\n\n' "${f#"$S"/}"
    cat "$f"
  done
} > static/wasm/THIRD-PARTY-LICENCES.txt
ls -l static/wasm/

# cvode.wasm is fetched on demand; a re-vendor must not bloat it unnoticed. The limit is
# against the size committed before this build (git HEAD).
if old=$(git cat-file -s HEAD:static/wasm/cvode.wasm 2>/dev/null); then
  new=$(stat -c %s static/wasm/cvode.wasm)
  echo "cvode.wasm: $old -> $new bytes, $(awk "BEGIN { printf \"%+.1f\", ($new - $old) / 1024 }") KB ($(( (new - old) * 100 / old ))%)"
  if (( new * 2 > old * 3 )); then
    echo "cvode.wasm grew by more than 50% over HEAD's" >&2
    exit 1
  fi
fi
