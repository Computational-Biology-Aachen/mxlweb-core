import {
  type Base,
  Divide,
  GreaterThan,
  LessThan,
  Minus,
  Mul,
  Name,
  nameSubstituter,
  Not,
  NotEqual,
  Num,
  Piecewise,
} from "./mathml/index.js";
import {
  irArrayLengths,
  irToDerivedDtWat,
  irToDerivedGradWat,
  irToWatDerived,
  type ModelIR,
} from "./modelIr.js";

/**
 * A discontinuity of a model: when `trigger` crosses zero, the variables and
 * parameters in `assignments` get new values. The rules (simultaneous events,
 * cascades, delays) are mxl-solvers' (`src-c/events.h`), the fields and their
 * defaults MxlPy's `Event`.
 */
export type ModelEvent = {
  /**
   * Fires the event when it crosses zero in `direction`. A boolean counts as
   * -1 (false) and 1 (true).
   */
  trigger: Base;
  /**
   * The new values by variable or parameter id, applied together. A later one
   * that reads an earlier target reads its new value.
   */
  assignments: Record<string, Base>;
  /** `rising`: negative to positive. Default `both`. */
  direction?: "rising" | "falling" | "both";
  /** Fires only once per run (default false). */
  once?: boolean;
  /** Time from the trigger to the assignments, evaluated at the trigger (default 0). */
  delay?: number | Base;
  /**
   * The exact boolean form of the trigger, for state checks: at the initial
   * time, after another event's assignments, for `persistentTrigger`. Default
   * `trigger > 0` (`< 0` for a falling event).
   */
  condition?: Base;
  /** Of simultaneous events the highest runs first, those without one last. */
  priority?: number | Base;
  /** Fires at the start of a run if the condition holds there (default false). */
  fireAtInitialTime?: boolean;
  /** Whether the assigned values are computed at the `trigger` (default) or at the `execution`. */
  valuesAt?: "trigger" | "execution";
  /** False: a queued execution is cancelled when the condition turns false (default true). */
  persistentTrigger?: boolean;
  displayName?: string;
};

/** An event as every backend reads it: defaults filled in, chained assignments written out. */
export interface EventIR {
  name: string;
  direction: "rising" | "falling" | "both";
  once: boolean;
  fireAtInitialTime: boolean;
  valuesAt: "trigger" | "execution";
  persistentTrigger: boolean;
  trigger: Base;
  condition?: Base;
  delay?: Base;
  priority?: Base;
  targets: string[];
  /** Per target its new value, over the values before the event. */
  values: Base[];
}

/** The event functions a wasm model gets, in the order of `mxw_model_set_events` (events_host.c). */
export const EVENT_SLOTS = [
  "root",
  "rootGrad",
  "rootDt",
  "trigger",
  "triggerGrad",
  "triggerDt",
  "condition",
  "delay",
  "delayGrad",
  "delayDt",
  "priority",
  "assign",
  "assignGrad",
  "assignDt",
] as const;
export type EventSlot = (typeof EVENT_SLOTS)[number];

/** A model's events for the C solvers (op_tree.h `OtEvents`): the tables, and the functions as WAT. */
export interface EventsWire {
  names: string[];
  flags: number[];
  rootEvent: number[];
  rootFlags: number[];
  assignStart: number[];
  /** Variables by index, then parameters (n_y + index). */
  target: number[];
  readsStart: number[];
  reads: number[];
  fns: Partial<Record<EventSlot, string>>;
}

// op_tree.h
const EV = {
  rising: 1,
  falling: 2,
  both: 3,
  once: 4,
  initial: 8,
  notPersistent: 16,
  atExecution: 32,
  priority: 64,
  delayed: 128,
};
const ROOT_TIME = 1;
const ROOT_STEP = 2;

/** Inlined triggers with more nodes than this keep one root, as in MxlPy. */
const MAX_NODES = 5000;

const RELATIONS = new Set([
  "Eq",
  "NotEqual",
  "GreaterThan",
  "GreaterEqual",
  "LessThan",
  "LessEqual",
]);
const BOOLEANS = new Set([
  ...RELATIONS,
  "Bool",
  "And",
  "Or",
  "Xor",
  "Not",
  "Implies",
]);
const STEPS = new Set(["Floor", "Ceiling", "IntDivide"]);

const isBoolean = (e: Base) => BOOLEANS.has(e.nodeType);

function operands(e: Base): Base[] {
  const n = e as { child?: Base; base?: Base; left?: Base; right?: Base } & {
    children?: Base[];
  };
  return [n.child, n.base, n.left, n.right, ...(n.children ?? [])].filter(
    (c) => c !== undefined,
  );
}

const symbols = (e: Base) => e.getSymbols(new Set());
const has = (e: Base, types: ReadonlySet<string>): boolean =>
  types.has(e.nodeType) || operands(e).some((c) => has(c, types));

const signOf = (e: Base) => new Piecewise([new Num(1), e, new Num(-1)]);

/** A trigger or condition as a boolean: a number is true unless it is 0. */
const asBoolean = (e: Base) =>
  isBoolean(e) ? e : new NotEqual([e, new Num(0)]);

export const asBase = (v: number | Base) =>
  typeof v === "number" ? new Num(v) : v;

/** The values of `assignments` over the state before the event: a later one reads an earlier target's new value. */
export function chainedValues(assignments: Record<string, Base>): Base[] {
  const now = new Map<string, Base>();
  return Object.entries(assignments).map(([target, fn]) => {
    const value = nameSubstituter(now)(fn);
    now.set(target, value);
    return value;
  });
}

/** When the event is triggered, as a boolean: its condition, or the default one. */
export function eventCondition(
  event: Pick<ModelEvent, "trigger" | "condition" | "direction">,
): Base {
  const { trigger, condition } = event;
  if (condition !== undefined) return asBoolean(condition);
  const falling = event.direction === "falling";
  if (isBoolean(trigger)) return falling ? new Not([trigger]) : trigger;
  const sides = [trigger, new Num(0)];
  return falling ? new LessThan(sides) : new GreaterThan(sides);
}

/** `trigger` as a number: a boolean is 1 or -1. */
export const eventTrigger = (trigger: Base): Base =>
  isBoolean(trigger) ? signOf(trigger) : trigger;

/** A new value, delay or priority as a number: a boolean is 1 or 0. */
const asNumber = (v: number | Base): Base => {
  const e = asBase(v);
  return isBoolean(e) ? new Piecewise([new Num(1), e, new Num(0)]) : e;
};

/** Fills in `event`'s defaults (see {@link EventIR}). */
export function lowerEvent(name: string, event: ModelEvent): EventIR {
  const { delay, priority, condition } = event;
  return {
    name,
    direction: event.direction ?? "both",
    once: event.once ?? false,
    fireAtInitialTime: event.fireAtInitialTime ?? false,
    valuesAt: event.valuesAt ?? "trigger",
    persistentTrigger: event.persistentTrigger ?? true,
    trigger: event.trigger,
    ...(condition === undefined ? {} : { condition }),
    ...(delay === undefined || delay === 0 ? {} : { delay: asNumber(delay) }),
    ...(priority === undefined ? {} : { priority: asNumber(priority) }),
    targets: Object.keys(event.assignments),
    values: chainedValues(event.assignments).map(asNumber),
  };
}

/** `event` with every expression mapped through `f`, always in the same order. */
export function mapEvent(event: EventIR, f: (expr: Base) => Base): EventIR {
  const { condition, delay, priority } = event;
  return {
    ...event,
    trigger: f(event.trigger),
    ...(condition === undefined ? {} : { condition: f(condition) }),
    ...(delay === undefined ? {} : { delay: f(delay) }),
    ...(priority === undefined ? {} : { priority: f(priority) }),
    values: event.values.map(f),
  };
}

/** Every expression of `event`. */
export function eventExprs(event: EventIR): Base[] {
  const out: Base[] = [];
  mapEvent(event, (e) => {
    out.push(e);
    return e;
  });
  return out;
}

/** Left minus right side of every relation in `e` (one per adjacent pair of a chained one). */
function relations(e: Base): Base[] {
  const inner = operands(e).flatMap(relations);
  if (!RELATIONS.has(e.nodeType)) return inner;
  const sides = operands(e);
  return [...sides.slice(1).map((r, i) => new Minus([sides[i], r])), ...inner];
}

/** Whether `e`, outside its relations, reads one of `moving`. */
function movesOutsideRelations(e: Base, moving: ReadonlySet<string>): boolean {
  if (RELATIONS.has(e.nodeType)) return false;
  if (e instanceof Name) return moving.has(e.name);
  return operands(e).some((c) => movesOutsideRelations(c, moving));
}

const reads = (e: Base, names: ReadonlySet<string>) =>
  [...symbols(e)].some((s) => names.has(s));

/** Whether `e` only changes where a relation in it does. */
const isStep = (e: Base, moving: ReadonlySet<string>) =>
  relations(e).some((r) => reads(r, moving)) &&
  !movesOutsideRelations(e, moving);

/**
 * Functions one of which crosses zero wherever `e` changes its sign: the
 * solver's search needs one that crosses, not a step.
 */
function roots(e: Base, moving: ReadonlySet<string>): Base[] {
  const split = (x: Base): Base[] => {
    if (isBoolean(x) || isStep(x, moving)) return relations(x);
    if (x.nodeType === "Min" || x.nodeType === "Max") {
      return operands(x).flatMap(split);
    }
    if (x instanceof Piecewise) {
      const pairs = Math.floor(x.children.length / 2);
      const isCondition = (i: number) => i < 2 * pairs && i % 2 === 1;
      return x.children.flatMap((c, i) =>
        isCondition(i) ? relations(c) : split(c),
      );
    }
    return [x];
  };
  const found = new Map<string, Base>();
  for (const r of split(e)) {
    if (!reads(r, moving)) continue;
    const key = JSON.stringify(r.toJson());
    if (!found.has(key)) found.set(key, r);
  }
  return [...found.values()];
}

/** Whether `e` is affine in time (sufficient, not necessary). */
function affineInTime(e: Base): boolean {
  if (!symbols(e).has("time") || e instanceof Name) return true;
  const parts = operands(e);
  const moving = parts.filter((c) => symbols(c).has("time"));
  if (e.nodeType === "Add" || e instanceof Minus) {
    return moving.every(affineInTime);
  }
  if (e instanceof Mul || (e instanceof Divide && moving[0] === parts[0])) {
    return moving.length === 1 && affineInTime(moving[0]);
  }
  return false;
}

function rootFlag(e: Base, variables: ReadonlySet<string>): number {
  if (has(e, STEPS)) return ROOT_STEP;
  return !reads(e, variables) && affineInTime(e) ? ROOT_TIME : 0;
}

/**
 * The events of `ir` for the C solvers. `gradients`: with the derivatives
 * sensitivities, fits and adjoints need.
 *
 * A trigger's sign decides whether its event fires, its roots only say where
 * to look: one per relation of a boolean, `Min` / `Max` or `Piecewise`
 * trigger. Roots affine in time that read no state are solved exactly.
 */
export function irToWatEvents(
  ir: ModelIR,
  { gradients = false }: { gradients?: boolean } = {},
): EventsWire | undefined {
  const events = ir.events ?? [];
  if (events.length === 0) return undefined;

  const variables = new Set(ir.varNames);
  const moving = new Set([...ir.varNames, "time"]);
  const index = new Map(
    [...ir.varNames, ...ir.parNames].map((k, i) => [k, i] as const),
  );
  const defs = new Map(
    [...ir.intermediates, ...ir.readouts].map((m) => [m.name, m.expr]),
  );
  const arrays = irArrayLengths(ir);

  // every name an expression reads, directly or through derived values
  const closure = (exprs: Base[]): Set<string> => {
    const seen = new Set<string>();
    const visit = (e: Base) => {
      for (const s of symbols(e)) {
        if (seen.has(s)) continue;
        seen.add(s);
        const def = defs.get(s);
        if (def) visit(def);
      }
    };
    exprs.forEach(visit);
    return seen;
  };
  // an expression over variables, parameters and time; undefined if it is too large or reads arrays
  const inlined = new Map<string, Base>();
  const inline = (e: Base): Base | undefined => {
    const names = closure([e]);
    if ([...names].some((s) => arrays.has(s))) return undefined;
    const sizes = new Map<Base, number>();
    const size = (n: Base): number => {
      let s = sizes.get(n);
      if (s === undefined) {
        s = operands(n).reduce((sum, c) => sum + size(c), 1);
        sizes.set(n, s);
      }
      return s;
    };
    // defs are in dependency order
    for (const [name, def] of defs) {
      if (!names.has(name) || inlined.has(name)) continue;
      const full = nameSubstituter(inlined)(def);
      if (size(full) > MAX_NODES) return undefined;
      inlined.set(name, full);
    }
    const full = nameSubstituter(inlined)(e);
    return size(full) > MAX_NODES ? undefined : full;
  };

  const wire: EventsWire = {
    names: events.map((e) => e.name),
    flags: [],
    rootEvent: [],
    rootFlags: [],
    assignStart: [0],
    target: [],
    readsStart: [0],
    reads: [],
    fns: {},
  };
  const out = {
    root: [] as Base[],
    trigger: [] as Base[],
    condition: [] as Base[],
    delay: [] as Base[],
    priority: [] as Base[],
    assign: [] as Base[],
  };
  const steps: string[] = [];
  events.forEach((ev, i) => {
    const falling = ev.direction === "falling";
    const { trigger } = ev;
    const boolean = isBoolean(trigger);
    const zero = new Num(0);
    const condition = eventCondition(ev);

    const full = inline(trigger);
    for (const r of full === undefined ? [trigger] : roots(full, moving)) {
      const flag = full === undefined ? 0 : rootFlag(r, variables);
      out.root.push(eventTrigger(r));
      wire.rootEvent.push(i);
      wire.rootFlags.push(flag);
      if (flag === ROOT_STEP && [...symbols(r)].some((s) => s !== "time")) {
        steps.push(ev.name);
      }
    }

    // only its sign counts: a boolean is -1 or 1, a step's 0 is "not triggered"
    out.trigger.push(
      boolean
        ? signOf(trigger)
        : full !== undefined && isStep(full, moving)
          ? new Piecewise([
              trigger,
              new NotEqual([trigger, zero]),
              new Num(falling ? 1 : -1),
            ])
          : trigger,
    );
    out.condition.push(new Piecewise([new Num(1), condition, zero]));
    out.delay.push(ev.delay ?? zero);
    out.priority.push(ev.priority ?? zero);
    out.assign.push(...ev.values);

    for (const target of ev.targets) wire.target.push(index.get(target)!);
    wire.assignStart.push(wire.target.length);
    wire.reads.push(
      ...[...closure([...eventExprs(ev), condition])]
        .map((s) => index.get(s))
        .filter((k) => k !== undefined)
        .sort((a, b) => a - b),
    );
    wire.readsStart.push(wire.reads.length);
    wire.flags.push(
      EV[ev.direction] |
        (ev.once ? EV.once : 0) |
        (ev.fireAtInitialTime ? EV.initial : 0) |
        (ev.persistentTrigger ? 0 : EV.notPersistent) |
        (ev.valuesAt === "execution" ? EV.atExecution : 0) |
        (ev.priority === undefined ? 0 : EV.priority) |
        (ev.delay === undefined ? 0 : EV.delayed),
    );
  });
  if (gradients && steps.length > 0) {
    throw new Error(
      `The triggers of the events ${[...new Set(steps)].map((k) => `"${k}"`).join(", ")} are steps in the state or a parameter: their times have no derivative`,
    );
  }
  if (events.every((ev) => ev.delay === undefined)) out.delay = [];
  if (events.every((ev) => ev.priority === undefined)) out.priority = [];

  // compiled as readouts, which may read every derived value
  const named = Object.entries(out).map(([slot, exprs]) => ({
    slot: slot as keyof typeof out,
    fns: exprs.map((expr, i) => ({ name: `__event_${slot}_${i}`, expr })),
  }));
  const withEvents: ModelIR = {
    ...ir,
    readouts: [...ir.readouts, ...named.flatMap((n) => n.fns)],
  };
  for (const { slot, fns } of named) {
    if (fns.length === 0) continue;
    const keys = fns.map((f) => f.name);
    wire.fns[slot] = irToWatDerived(withEvents, keys);
    if (!gradients) continue;
    if (slot === "root" || slot === "delay" || slot === "assign") {
      wire.fns[`${slot}Grad`] = irToDerivedGradWat(
        withEvents,
        keys,
        ir.parNames,
      );
      const dt = irToDerivedDtWat(withEvents, keys);
      if (dt !== undefined) wire.fns[`${slot}Dt`] = dt;
    }
  }
  return wire;
}
