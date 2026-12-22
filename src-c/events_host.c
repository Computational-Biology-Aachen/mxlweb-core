/*
 * events_host.c — mxlweb-core's own file, not vendored: ot_model_set_events (op_tree.h) with
 * flat arguments, so JS needn't know the layout of OtEvents.
 */
#include <stddef.h>
#include <stdint.h>

#include "op_tree.h"

/*
 * Sets a handle's events (copied). fns: 14 functions, 0 for one that is missing: roots, d roots,
 * roots_dt, trigger, d trigger, trigger_dt, condition, delay, d delay, delay_dt, priority,
 * assignments, d assignments, assignments_dt (d: the gradient [d/dx, d/dp] per output; it and
 * the _dt ones are for sensitivities only). 0, -1 for no handle or out of memory, -2 invalid.
 */
int mxw_model_set_events(int handle, int n_events, const int *flags, int n_roots,
                         const int *root_event, const int *root_flags, const int *assign_start,
                         const int *target, const int *reads_start, const int *reads,
                         const intptr_t *fns) {
  DerivedFn f[14];
  for (int i = 0; i < 14; i++) f[i] = (DerivedFn)fns[i];
  const OtEvents ev = {.n_events = n_events,
                       .flags = flags,
                       .n_roots = n_roots,
                       .root_event = root_event,
                       .root_flags = root_flags,
                       .root = {f[0], f[1]},
                       .root_dt = f[2],
                       .trigger = {f[3], f[4]},
                       .trigger_dt = f[5],
                       .condition = f[6],
                       .delay = {f[7], f[8]},
                       .delay_dt = f[9],
                       .priority = f[10],
                       .assign_start = assign_start,
                       .target = target,
                       .assign = {f[11], f[12]},
                       .assign_dt = f[13],
                       .reads_start = reads_start,
                       .reads = reads};
  return ot_model_set_events(handle, &ev);
}
