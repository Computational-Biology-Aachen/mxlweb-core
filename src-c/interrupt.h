/*
 * interrupt.h — stopping a running solve from outside.
 *
 * Set mxs_interrupt nonzero from another thread (or from the RHS) and every driver stops within
 * about one step with MXS_INTERRUPTED: run_* (radau5_wrapper.c, cvodes_wrapper.c), da_forward,
 * da_backward and da_replay, and what is built on them (op trees: the node's status; adjoint_vjp: -1000 plus
 * the code; a fit: a rejected step, so a fit also needs its cancel function). It is polled once
 * per accepted step, which costs nothing measurable and doesn't change the steps. While it is
 * set, new solves stop at once; the host resets it. y and the output buffer then hold what was
 * computed so far.
 *
 * One flag per process (per wasm instance), like the solvers' other global state. A plain
 * volatile int instead of C11 atomics (MSVC has none in C by default): an aligned int is
 * written whole on every supported platform, and nothing else is synchronised through it.
 */
#ifndef MXS_INTERRUPT_H
#define MXS_INTERRUPT_H

/* Defined in solver_common.c. */
extern volatile int mxs_interrupt;

/* No solver's own code, nor an OT_*, EXP_*, CVS_* or DA_* one. */
#define MXS_INTERRUPTED (-97)

#endif /* MXS_INTERRUPT_H */
