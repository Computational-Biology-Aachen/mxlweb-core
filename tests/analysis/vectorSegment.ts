/**
 * The op-tree conformance vectors (tests/vendor/conformance) on the TS side:
 * their test models built from each vector's `definition` (OdeModelBuilder +
 * the model codegen, with the definition's conserved totals) and a vector's
 * tree as a {@link Segment}, its switches' gathers mapped onto the TS models
 * by name and its moving boundaries' rows dτ/dθ as linear durations
 * Σ row_k · param.k.
 */
import type {
  DurationTerm,
  Segment,
  SegmentOp,
  SwitchOp,
} from "../../src/analysis/index.js";
import type { ModelEvent } from "../../src/events.js";
import {
  Add,
  And,
  type Base,
  GreaterEqual,
  GreaterThan,
  LessEqual,
  LessThan,
  Max,
  Min,
  Mul,
  Name,
  nameRenamer,
  nameSubstituter,
  Num,
  parseExpression,
  Piecewise,
} from "../../src/mathml/index.js";
import { OdeModelBuilder } from "../../src/odeModelBuilder.js";

export type Values = Record<string, number>;
export type VectorOp = { op: string } & Record<string, unknown>;
export interface Definition {
  variables: Record<string, { rhs: string; initial: number }>;
  parameters: Values;
  fns: Record<string, Record<string, string>>;
  link?: number[][];
  events?: VectorEvent[];
}
export interface VectorEvent {
  trigger: string;
  roots: Array<{ expr: string; kind: "time" | "state" | "step" }>;
  condition: string;
  direction: "rising" | "falling" | "both";
  once: boolean;
  initial: boolean;
  persistent: boolean;
  values_at: "trigger" | "execution";
  priority: string | null;
  delay: string | null;
  assign: Record<string, string>;
}
export interface Vector {
  name: string;
  model: string;
  definition: Definition;
  /** Every structure of a vector that switches, by name. */
  models?: Record<
    string,
    { definition: Definition; derived?: Record<string, string> }
  >;
  wrt: string[];
  solvers: number[];
  solver_rtol: number;
  solver_atol: number;
  rtol: number;
  atol: number;
  roots: Array<{ x: Values; p: Values; offset?: number }>;
  nodes: Array<{
    parent: number;
    checkpoint: boolean;
    model?: string;
    ops: VectorOp[];
  }>;
  expected: {
    /** "bad_tree": ot_run refuses the tree. */
    rc?: string;
    status: string[];
    rows: Array<{ node: number; t: number; x: Values }>;
    checkpoints: Array<{ node: number; x: Values; p: Values; offset: number }>;
  };
}

/** A vector's (Python) expression: `**` and cos, which the expression syntax lacks. */
const vectorExpression = (src: string) =>
  parseExpression(
    src.replaceAll("**", "^").replace(/\bcos\(/g, `sin(${Math.PI / 2} + `),
  );

const COMPARISONS = {
  ">=": GreaterEqual,
  "<=": LessEqual,
  ">": GreaterThan,
  "<": LessThan,
};

/** `src` split at `sep` outside parentheses. */
function splitOutside(src: string, sep: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let from = 0;
  for (let i = 0; i < src.length; i++) {
    if (src[i] === "(") depth++;
    else if (src[i] === ")") depth--;
    else if (depth === 0 && src.startsWith(sep, i)) {
      parts.push(src.slice(from, i));
      from = i + sep.length;
      i = from - 1;
    }
  }
  return [...parts, src.slice(from)].map((p) => p.trim());
}

/**
 * An event's (Python) expression: `and`, comparisons, `min` / `max` of two
 * and numbers scaling one parenthesised comparison, on top of
 * {@link vectorExpression}.
 */
export function eventExpression(src: string): Base {
  const ands = splitOutside(src, " and ");
  if (ands.length > 1) return new And(ands.map(eventExpression));
  for (const [op, Node] of Object.entries(COMPARISONS)) {
    const sides = splitOutside(src, op);
    if (sides.length > 1) return new Node(sides.map(eventExpression));
  }
  const call = /^(min|max)\((.*)\)$/.exec(src);
  if (call) {
    const args = splitOutside(call[2], ",").map(eventExpression);
    return call[1] === "min" ? new Min(args) : new Max(args);
  }
  const inner = /\(([^()]*[<>][^()]*)\)/.exec(src);
  if (inner) {
    const step = new Piecewise([
      new Num(1),
      eventExpression(inner[1]),
      new Num(0),
    ]);
    return nameSubstituter(new Map([["__step", step]]))(
      vectorExpression(src.replace(inner[0], "__step")),
    );
  }
  const group = /^\((.*)\)$/.exec(src);
  if (group && /min|max/.test(src)) return eventExpression(group[1]);
  return vectorExpression(src);
}

/** The vector's event through the builder's fields. */
export function vectorEvent(e: VectorEvent): ModelEvent {
  return {
    trigger: eventExpression(e.trigger),
    assignments: Object.fromEntries(
      Object.entries(e.assign).map(([k, v]) => [k, eventExpression(v)]),
    ),
    condition: eventExpression(e.condition),
    direction: e.direction,
    once: e.once,
    fireAtInitialTime: e.initial,
    persistentTrigger: e.persistent,
    valuesAt: e.values_at,
    ...(e.priority === null ? {} : { priority: eventExpression(e.priority) }),
    ...(e.delay === null ? {} : { delay: eventExpression(e.delay) }),
  };
}

/** The vector's model; `derived`: assignments by expression (a fit vector's derived targets). */
export function buildModel(
  def: Definition,
  derived: Record<string, string> = {},
): OdeModelBuilder {
  const m = new OdeModelBuilder();
  for (const [k, value] of Object.entries(def.parameters)) {
    m.addParameter(k, { value });
  }
  for (const [k, d] of Object.entries(def.variables)) {
    m.addVariable(k, { value: d.initial });
  }
  for (const [k, d] of Object.entries(def.variables)) {
    m.setDifferential(k, vectorExpression(d.rhs));
  }
  for (const [k, e] of Object.entries(derived)) {
    m.addAssignment(k, { fn: vectorExpression(e) });
  }
  def.events?.forEach((e, i) => m.addEvent(`event_${i}`, vectorEvent(e)));
  // conserved totals an ODE model can't derive (a kinetic model would)
  const link = def.link;
  if (link) m.conservationLaws = () => link;
  return m;
}

export interface Structure {
  definition: Definition;
  model: OdeModelBuilder;
  varNames: string[];
  parNames: string[];
}

/** The vector's tree as a segment, and every row's output-time offset. */
export function toSegment(
  v: Vector,
  method: string,
  rtol: number,
  atol: number,
) {
  const definitions = v.models
    ? Object.entries(v.models).map(
        ([k, m]) => [k, m.definition, m.derived] as const,
      )
    : [[v.model, v.definition, undefined] as const];
  const names = definitions.map(([k]) => k);
  const structures: Structure[] = definitions.map(([, definition, derived]) => {
    const model = buildModel(definition, derived);
    return {
      definition,
      model,
      varNames: model.getNames(),
      parNames: model.getParameterNames(),
    };
  });
  const modelIndex = (name: string | undefined) => {
    const i = names.indexOf(name ?? v.model);
    if (i < 0) throw new Error(`unknown model ${name}`);
    return i;
  };
  const fnValue = (s: Structure, fn: unknown, target: string): Base => {
    const vars = new Set(Object.keys(s.definition.variables));
    const scoped = nameRenamer(
      new Map(
        [...vars, ...Object.keys(s.definition.parameters)].map((k) => [
          k,
          vars.has(k) ? `init.${k}` : `param.${k}`,
        ]),
      ),
    );
    return scoped(parseExpression(s.definition.fns[fn as string][target]));
  };
  /** A vector's switch (indices in the definitions' order) on the TS models. */
  const switchOp = (from: Structure, o: VectorOp): SwitchOp => {
    const model = modelIndex(o.model as string);
    const to = structures[model];
    const fromX = Object.keys(from.definition.variables);
    const fromP = Object.keys(from.definition.parameters);
    const toX = Object.keys(to.definition.variables);
    const toP = Object.keys(to.definition.parameters);
    const srcX = o.src_x as number[];
    const srcP = o.src_p as number[];
    const defaults = o.defaults as number[];
    // the vector's added slots in its own order: x slots, then p slots
    const added = [
      ...toX.filter((_, i) => srcX[i] < 0),
      ...toP.filter((_, q) => srcP[q] < 0).map((k) => `p:${k}`),
    ];
    const gather = (
      names: string[],
      own: string[],
      src: number[],
      source: string[],
      tsSource: string[],
    ) =>
      names.map((k) => {
        const j = src[own.indexOf(k)];
        return j < 0 ? -1 : tsSource.indexOf(source[j]);
      });
    const tsX = gather(to.varNames, toX, srcX, fromX, from.varNames);
    const tsP = gather(to.parNames, toP, srcP, fromP, from.parNames);
    return {
      op: "switch",
      model,
      srcX: tsX,
      srcP: tsP,
      defaults: [
        ...to.varNames.filter((_, i) => tsX[i] < 0),
        ...to.parNames.filter((_, q) => tsP[q] < 0).map((k) => `p:${k}`),
      ].map((k) => defaults[added.indexOf(k)]),
    };
  };
  const offsets: number[][] = [];
  const ends: number[] = [];
  /** The structure of each node's ops (of a switch: the one it leaves), and its end. */
  const opStructure: Structure[][] = [];
  const endStructure: Structure[] = [];
  let root = 0;
  const nodes = v.nodes.map((node, k) => {
    let offset =
      node.parent < 0 ? (v.roots[root++].offset ?? 0) : ends[node.parent];
    let clock = 0;
    const model = modelIndex(node.model);
    let current = structures[model];
    const at: number[] = [];
    const opIn: Structure[] = [];
    const ops = node.ops.map((o): SegmentOp => {
      at.push(offset);
      opIn.push(current);
      const s = current;
      switch (o.op) {
        case "set": {
          const pick = (names: unknown) =>
            Object.fromEntries(
              ((names ?? []) as string[]).map(
                (t) => [t, fnValue(s, o.pre, t)] as const,
              ),
            );
          const post = (names: unknown) =>
            Object.fromEntries(
              ((names ?? []) as string[]).map(
                (t) => [t, fnValue(s, o.post, t)] as const,
              ),
            );
          return {
            op: "set",
            parameters: { ...(o.params as Values), ...pick(o.pre_params) },
            variables: { ...(o.variables as Values), ...pick(o.pre_variables) },
            post: {
              parameters: post(o.post_params),
              variables: post(o.post_variables),
            },
          };
        }
        case "restart":
          clock = 0;
          return { op: "restart" };
        case "integrate": {
          clock = o.t_end as number;
          const tau = o.tau as
            { start: Values; end: Values; offset: Values } | undefined;
          const linear = (row: Values): DurationTerm[] => {
            const terms = Object.entries(row).map(
              ([k, v]) => new Mul([new Num(v), new Name(`param.${k}`)]),
            );
            return terms.length > 0
              ? [{ expr: new Add(terms), model: structures.indexOf(s) }]
              : [];
          };
          return {
            op: "integrate",
            tEnd: clock,
            grid: (o.grid as number[] | undefined) ?? [],
            ...(tau
              ? {
                  moving: {
                    start: linear(tau.start),
                    end: linear(tau.end),
                    offset: linear(tau.offset),
                    seeded: true,
                  },
                }
              : {}),
          };
        }
        case "steady":
          return {
            op: "steady",
            tol: o.tol as number,
            criterion: o.criterion as "windows" | "rhs",
            tMax: o.t_max as number,
            atEnd: Boolean(o.at_end ?? 0),
          };
        case "emit": {
          const shift = (o.shift as number | null) ?? clock;
          offset += shift;
          return { op: "emit", shift };
        }
        case "emit_state":
          return { op: "emitState" };
        case "switch": {
          const sw = switchOp(s, o);
          current = structures[sw.model];
          return sw;
        }
        default:
          return { op: o.op as "push" | "pop" | "discard" };
      }
    });
    offsets[k] = at;
    ends[k] = offset;
    opStructure[k] = opIn;
    endStructure[k] = current;
    return { parent: node.parent, model, ops, checkpoint: node.checkpoint };
  });
  const rootNodes = v.nodes.filter((n) => n.parent < 0);
  const segment: Segment = {
    models: structures.map((s) => s.model),
    nodes,
    roots: v.roots.map((r, i) => {
      const s = structures[modelIndex(rootNodes[i].model)];
      return {
        x: s.varNames.map((k) => r.x[k]),
        p: s.parNames.map((k) => r.p[k]),
        offset: r.offset ?? 0,
      };
    }),
    solver: { method, rtol, atol },
  };
  return { segment, structures, offsets, ends, opStructure, endStructure };
}
