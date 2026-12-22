/**
 * Runs an analysis (a validation) against a pristine model: lowers its
 * scenarios to op trees (tree.ts), runs them on an {@link Executor}
 * (host.ts), then applies ops and derived columns. The integration happens
 * in the C op-tree executor in radau5.wasm or cvode.wasm ({@link wasmExecutor}).
 */
import { KineticModelBuilder } from "../kineticModelBuilder.js";
import type { ModelBuilderBase } from "../modelBuilderBase.js";
import { SteadyStateModelBuilder } from "../steadyStateModelBuilder.js";
import type { Executor, SolverSettings } from "./executor.js";
import { evaluate, parse, toMathml, type Value } from "./expr.js";
import { eigenvalues } from "./eigen.js";
import { expandScans, MCA_DEFAULTS, radau5Tolerances } from "./helpers.js";
import { executeTrees, type ScenarioOutcome } from "./host.js";
import { evalColumn, OPS, type Frame } from "./ops.js";
import {
  parameterValues,
  setParameterValue,
  stableKey,
  structureTable,
  type StructureTable,
} from "./pieces.js";
import { bindDurations, lower } from "./tree.js";
import type {
  Mca,
  ModelEdit,
  PointSetup,
  ProtocolStep,
  Scenario,
  ScenarioValue,
  Validation,
} from "./types.js";

export { protocolGrid } from "./tree.js";

/**
 * A steady-state model has no variables: its "simulation" is evaluating its
 * assignments at the scenario's parameters, without a solver.
 */
export type ValidationModel = KineticModelBuilder | SteadyStateModelBuilder;

export type RunOptions = {
  /** Executor calls at once (e.g. the workers of a pool). */
  concurrency?: number;
  /** Called as scenarios finish. */
  onProgress?: (done: number, total: number) => void;
  /** The WASM method every scenario integrates with; default radau5. */
  method?: string;
  /**
   * Compiled structures shared by the calls given it ({@link runCache}): e.g.
   * a scan's batches compile each structure once. The base model must not
   * change while calls share the cache.
   */
  cache?: RunCache;
};

/** Compiled structures per base model and data, shared by `runValidation` calls. */
export interface RunCache {
  /** The structure table of `base` with `data`, made from `modelFor` on first use. */
  tableFor(
    base: ValidationModel,
    data: Validation["data"],
    modelFor: (edits: ModelEdit[]) => ModelBuilderBase,
  ): StructureTable;
}

/** A {@link RunCache}: pass it as `RunOptions.cache` to every call that shares it. */
export function runCache(): RunCache {
  const noData = {};
  const tables = new WeakMap<object, WeakMap<object, StructureTable>>();
  return {
    tableFor(base, data, modelFor) {
      let byData = tables.get(base);
      if (!byData) tables.set(base, (byData = new WeakMap()));
      const key = data ?? noData;
      let table = byData.get(key);
      if (!table) byData.set(key, (table = structureTable(modelFor)));
      return table;
    },
  };
}

export interface ValidationResult {
  /** Resolves an expression over every scenario, op and derived column. */
  value(expr: string): Value;
  column(expr: string): number[];
}

type ScenarioState = {
  frame: Frame;
  ops: Record<string, Frame>;
  protocol: ProtocolStep[] | undefined;
  params: Map<string, number>;
  init: Map<string, number>;
};

function scenarioValue(
  v: ScenarioValue,
  params: Map<string, number>,
  init: Map<string, number>,
): number {
  if (typeof v === "number") return v;
  const out = evaluate(parse(v), ([scope, name]) => {
    const value = (scope === "param" ? params : init).get(name);
    if ((scope !== "param" && scope !== "init") || value === undefined) {
      throw new Error(`Unknown reference "${scope}.${name}" in "${v}"`);
    }
    return value;
  });
  if (typeof out !== "number") throw new Error(`"${v}" is not a number`);
  return out;
}

function applyEdit(
  model: ModelBuilderBase,
  edit: ModelEdit,
  data: Validation["data"],
) {
  if (
    model instanceof SteadyStateModelBuilder &&
    ("removeReaction" in edit || "clampVariable" in edit)
  ) {
    throw new Error("A steady-state model has no reactions or variables");
  }
  if ("removeReaction" in edit) {
    if (!(model instanceof KineticModelBuilder)) {
      throw new Error("removeReaction needs a model with reactions");
    }
    model.removeReaction(edit.removeReaction);
  } else if ("addParameter" in edit) {
    // an NN weight's name overrides the weight, as it would a parameter
    if (model.nnWeights.has(edit.addParameter)) {
      setParameterValue(model, edit.addParameter, edit.value);
    } else {
      model.addParameter(edit.addParameter, { value: edit.value });
    }
  } else if ("clampVariable" in edit) {
    model.removeVariable(edit.clampVariable);
    model.addParameter(edit.clampVariable, { value: edit.to });
  } else if ("setData" in edit) {
    const current = model.data.get(edit.setData);
    if (!current) throw new Error(`Unknown model data "${edit.setData}"`);
    const values = evaluate(parse(edit.to), ([scope, name]) => {
      const col = scope === "data" ? data?.[name] : undefined;
      if (!col) throw new Error(`Unknown reference "${scope}.${name}"`);
      return col;
    });
    if (!Array.isArray(values) || values.length !== current.values.length) {
      throw new Error(
        `"${edit.to}" must give ${current.values.length} values for "${edit.setData}"`,
      );
    }
    model.updateData(edit.setData, { ...current, values });
  } else if ("parameterToAssignment" in edit) {
    model.removeParameter(edit.parameterToAssignment);
    model.nnWeights.delete(edit.parameterToAssignment);
    model.addAssignment(edit.parameterToAssignment, {
      fn: toMathml(parse(edit.to)),
    });
  } else {
    const current = model.assignments.get(edit.setAssignment);
    if (!current) {
      throw new Error(`Unknown assignment "${edit.setAssignment}"`);
    }
    model.updateAssignment(edit.setAssignment, {
      ...current,
      fn: toMathml(parse(edit.to)),
    });
  }
}

function buildScenario<M extends ValidationModel>(
  base: M,
  scenario: Scenario,
  data: Validation["data"],
  { params, init } = baseValues(base),
) {
  const model = base.clone() as M;

  for (const [id, v] of Object.entries(scenario.parameters ?? {})) {
    setParameterValue(model, id, scenarioValue(v, params, init));
  }
  scenario.edits?.forEach((edit) => applyEdit(model, edit, data));
  for (const [id, v] of Object.entries(scenario.initial ?? {})) {
    const vari = model.variables.get(id);
    if (!vari) throw new Error(`Unknown variable "${id}"`);
    model.updateVariable(id, {
      ...vari,
      value: scenarioValue(v, params, init),
    });
  }
  return { model, params, init };
}

type Fn = (time: number, y: number[], pars: number[]) => number[];
const compile = <T>(src: string) => new Function(`return (${src})`)() as T;

/**
 * A steady-state model's assignments, compiled: a one-row frame at the values
 * of `model` or of any model of its structure (the same edits).
 */
function assignmentsEvaluator(
  model: SteadyStateModelBuilder,
): (at: SteadyStateModelBuilder) => Frame {
  const names = model.derivedNames();
  const { allDerived, selectDerived } = model.buildJsDerived(names);
  const all = compile<Fn>(allDerived);
  const select = compile<(all: number[]) => number[]>(selectDerived);
  return (at) => {
    const row = select(all(0, [], at.resolveAllAddressableValues()));
    const frame: Frame = { time: [0] };
    names.forEach((name, j) => {
      frame[name] = [row[j]];
    });
    return frame;
  };
}

/** A model's rhs and derived values at any state, without integrating. */
function evaluator(model: KineticModelBuilder) {
  const rhs = compile<Fn>(model.buildJs());
  const outputs = model.derivedNames();
  const { allDerived, selectDerived } = model.buildJsDerived(outputs);
  const all = compile<Fn>(allDerived);
  const select = compile<(all: number[]) => number[]>(selectDerived);
  return {
    variables: model.getNames(),
    parNames: model.getAllAddressableNames(),
    outputs,
    rhs: (y: number[], pars: number[]) => rhs(0, y, pars),
    derived: (y: number[], pars: number[]) => select(all(0, y, pars)),
  };
}

/** How scenarios run: the executor and the analysis they belong to. */
type Context = {
  validation: Validation;
  base: KineticModelBuilder;
  executor: Executor;
  options: RunOptions;
};

/** The model with `edits` applied, on a copy. */
export function editedModel<M extends ModelBuilderBase>(
  base: M,
  edits: ModelEdit[],
  data: Validation["data"],
): M {
  const model = base.clone() as M;
  edits.forEach((edit) => applyEdit(model, edit, data));
  return model;
}

/** Runs `scenarios` (with `from` continuations) through the executor. */
function execute(
  ctx: Context,
  scenarios: Record<string, Scenario>,
  onProgress?: RunOptions["onProgress"],
): Promise<Map<string, ScenarioOutcome>> {
  const { validation, base, executor, options } = ctx;
  const modelFor = (edits: ModelEdit[]) =>
    editedModel(base, edits, validation.data);
  return executeTrees(lower(scenarios, validation.simulate), {
    modelFor,
    ...(options.cache
      ? { table: options.cache.tableFor(base, validation.data, modelFor) }
      : {}),
    solverFor: (s): SolverSettings => {
      const method = options.method ?? "radau5";
      const rtol = s.rtol ?? validation.rtol ?? 1e-8;
      const atol = s.atol ?? validation.atol ?? 1e-8;
      // RADAU5 runs at the file's tolerances, as in MxlPy
      const [r, a] =
        method === "radau5" ? radau5Tolerances(rtol, atol) : [rtol, atol];
      return { method, rtol: r, atol: a };
    },
    executor,
    concurrency: options.concurrency ?? 1,
    returnRhs: validation.returnRhs ?? false,
    ...(onProgress ? { onProgress } : {}),
  });
}

/** The state a point analysis is evaluated at. */
async function pointState(
  name: string,
  setup: PointSetup,
  model: KineticModelBuilder,
  at: "initial" | "steadyState",
  ctx: Context,
): Promise<number[]> {
  if (at === "initial") return model.resolveInitialValues();
  const scenario = {
    ...setupScenario(setup),
    simulate: { kind: "steadyState" } as const,
  };
  const out = (await execute(ctx, { [name]: scenario })).get(name)!;
  if (!out.ok) throw new Error(`${name}: ${out.message}`);
  return model.getNames().map((id) => out.frame[id][0]);
}

const setupScenario = (setup: PointSetup): Scenario => ({
  ...(setup.set ? { parameters: setup.set } : {}),
  ...(setup.initial ? { initial: setup.initial } : {}),
  ...(setup.edits ? { edits: setup.edits } : {}),
});

/** Elasticities as MxlPy's `mca.*_elasticities`, by central differences. */
async function elasticities(
  name: string,
  mca: Mca,
  ctx: Context,
): Promise<Frame> {
  const { normalized, displacement: d } = { ...MCA_DEFAULTS, ...mca };
  const { model } = buildScenario(
    ctx.base,
    setupScenario(mca),
    ctx.validation.data,
  );
  const f = evaluator(model);
  const y = await pointState(name, mca, model, mca.at ?? "initial", ctx);
  const pars = model.resolveAllAddressableValues();
  const index = (names: string[], id: string) => {
    const i = names.indexOf(id);
    if (i < 0) throw new Error(`${name}: unknown "${id}"`);
    return i;
  };
  const rows = mca.outputs.map((out) => index(f.outputs, out));
  const reference = f.derived(y, pars);
  const columns = mca.outputs.map((): number[] => []);
  for (const id of mca.wrt) {
    const byVariable = mca.type === "variableElasticities";
    const j = index(byVariable ? f.variables : f.parNames, id);
    const old = byVariable ? y[j] : pars[j];
    const at = (factor: number) => {
      const ys = [...y];
      const ps = [...pars];
      (byVariable ? ys : ps)[j] = old * factor;
      return f.derived(ys, ps);
    };
    const upper = at(1 + d);
    const lower = at(1 - d);
    rows.forEach((r, k) => {
      const coef = (upper[r] - lower[r]) / (2 * d * old);
      columns[k].push(normalized ? (coef * old) / reference[r] : coef);
    });
  }
  return {
    x: mca.wrt.map((_, i) => i),
    ...Object.fromEntries(mca.outputs.map((out, k) => [out, columns[k]])),
  };
}

/** Eigenvalues of the Jacobian at the steady state; central differences. */
async function stability(
  name: string,
  setup: PointSetup,
  ctx: Context,
): Promise<Frame> {
  const { model } = buildScenario(
    ctx.base,
    setupScenario(setup),
    ctx.validation.data,
  );
  const f = evaluator(model);
  const y = await pointState(name, setup, model, "steadyState", ctx);
  const pars = model.resolveAllAddressableValues();
  const columns = y.map((yj, j) => {
    const h = 1e-6 * Math.max(Math.abs(yj), 1e-9);
    const shifted = (by: number) => f.rhs(y.with(j, yj + by), pars);
    const upper = shifted(h);
    const lower = shifted(-h);
    return upper.map((u, i) => (u - lower[i]) / (2 * h));
  });
  const jacobian = y.map((_, i) => columns.map((col) => col[i]));
  const { real, imag } = eigenvalues(jacobian);
  return { x: real.map((_, i) => i), real, imag };
}

/** The pristine model's parameter and initial values, as `param.` / `init.`. */
function baseValues(base: ValidationModel) {
  const names = base.getNames();
  const initial = base.resolveInitialValues();
  return {
    params: parameterValues(base),
    init: new Map(names.map((id, i) => [id, initial[i]])),
  };
}

/** Every scenario's frame, in the order of `validation.scenarios`. */
async function runScenarios(
  validation: Validation & { scenarios: Record<string, Scenario> },
  base: ValidationModel,
  executor: Executor,
  options: RunOptions,
): Promise<ScenarioState[]> {
  const ids = Object.keys(validation.scenarios);
  const values = baseValues(base);
  const { params, init } = values;
  const protocolOf = (s: Scenario): ProtocolStep[] | undefined => {
    const sim = s.stages ? undefined : (s.simulate ?? validation.simulate);
    return sim?.kind === "protocol" ? (sim.steps as ProtocolStep[]) : undefined;
  };
  if (base instanceof SteadyStateModelBuilder) {
    // compiled once per edit list: a sweep's points differ in values only
    const compiled = new Map<string, ReturnType<typeof assignmentsEvaluator>>();
    return ids.map((id) => {
      const scenario = validation.scenarios[id];
      const sim = scenario.simulate ?? validation.simulate;
      if (
        sim?.kind !== "steadyState" ||
        scenario.stages ||
        scenario.pre ||
        scenario.from
      ) {
        throw new Error(
          `${id}: a steady-state model only takes a steadyState simulation`,
        );
      }
      const { model } = buildScenario(base, scenario, validation.data, values);
      const key = stableKey(scenario.edits ?? []);
      let evaluateAt = compiled.get(key);
      if (!evaluateAt) {
        evaluateAt = assignmentsEvaluator(model);
        compiled.set(key, evaluateAt);
      }
      options.onProgress?.(ids.indexOf(id) + 1, ids.length);
      return {
        frame: evaluateAt(model),
        ops: {},
        protocol: undefined,
        params,
        init,
      };
    });
  }
  const ctx: Context = { validation, base, executor, options };
  const outcomes = await execute(ctx, validation.scenarios, options.onProgress);
  return ids.map((id) => {
    const scenario = validation.scenarios[id];
    const out = outcomes.get(id)!;
    let frame: Frame;
    if (out.ok) {
      frame = out.frame;
    } else if (scenario.allowFailure) {
      let root = scenario;
      while (root.from !== undefined) root = validation.scenarios[root.from];
      const model = editedModel(base, root.edits ?? [], validation.data);
      frame = { time: [NaN] };
      for (const name of [...model.getNames(), ...model.derivedNames()]) {
        frame[name] = [NaN];
      }
    } else {
      throw new Error(`${id}: ${out.message}`);
    }
    return { frame, ops: {}, protocol: protocolOf(scenario), params, init };
  });
}

export async function runValidation(
  spec: Validation,
  base: ValidationModel,
  executor: Executor,
  options: RunOptions = {},
): Promise<ValidationResult> {
  const expanded = expandScans(spec);
  const defaults = parameterValues(base);
  const bound = bindDurations(expanded.scenarios, (id) => defaults.get(id), {
    ...(expanded.simulate ? { simulate: expanded.simulate } : {}),
  });
  const validation = {
    ...expanded,
    scenarios: bound.scenarios,
    ...(bound.simulate ? { simulate: bound.simulate } : {}),
  };
  const ids = Object.keys(validation.scenarios);
  const states = await runScenarios(validation, base, executor, options);
  const scenarios = Object.fromEntries(ids.map((id, i) => [id, states[i]]));
  const derived: Frame = {};
  const tables: Record<string, Frame> = {};

  const data = (name: string) => {
    const col = validation.data?.[name];
    if (!col) throw new Error(`Unknown data column "${name}"`);
    return col;
  };

  const inScenario = (state: ScenarioState) => (path: string[]) => {
    const [a, b] = path;
    if (a === "data") return data(b);
    if (a === "param" || a === "init") {
      const value = (a === "param" ? state.params : state.init).get(b);
      if (value === undefined) throw new Error(`Unknown ${path.join(".")}`);
      return value;
    }
    if (a in state.ops) {
      const col = state.ops[a][b ?? "value"];
      if (col) return col;
    } else if (a === "ddt" && `ddt.${b}` in state.frame) {
      return state.frame[`ddt.${b}`];
    } else if (path.length === 1 && a in state.frame) {
      return state.frame[a];
    }
    throw new Error(`Unknown column "${path.join(".")}"`);
  };

  const global = (path: string[]): Value => {
    if (path.length === 1 && path[0] in derived) return derived[path[0]];
    if (path[0] === "data") return data(path[1]);
    const table = tables[path[0]];
    if (table) {
      if (path[1] in table) return table[path[1]];
      throw new Error(`Unknown column "${path.join(".")}"`);
    }
    const state = scenarios[path[0]];
    if (state) return inScenario(state)(path.slice(1));
    if (path[0] === "param" || path[0] === "init") {
      return inScenario(states[0])(path);
    }
    throw new Error(
      `Unknown reference "${path.join(".")}": not a scenario or derived column`,
    );
  };

  for (const state of states) {
    for (const [name, src] of Object.entries(validation.deriveEach ?? {})) {
      state.frame[name] = evalColumn(src, inScenario(state));
    }
  }
  for (const opSpec of validation.ops ?? []) {
    for (const id of opSpec.scenario ? [opSpec.scenario] : ids) {
      const state = scenarios[id];
      const resolve = inScenario(state);
      if (opSpec.op === "column") {
        state.frame[opSpec.as] = evalColumn(opSpec.expr as string, resolve);
        continue;
      }
      const def = OPS[opSpec.op];
      if (!def) throw new Error(`Unknown op "${opSpec.op}"`);
      const out = def.run(opSpec, {
        protocol: state.protocol,
        column: (src) => evalColumn(src, resolve),
      });
      state.ops[opSpec.as] = out;
      if (opSpec.into) state.frame[opSpec.as] = out.value;
    }
  }
  const needsKinetic = Object.keys({
    ...validation.mca,
    ...validation.stability,
  }).length;
  if (needsKinetic && !(base instanceof KineticModelBuilder)) {
    throw new Error("MCA and stability need a kinetic model");
  }
  const ctx: Context = {
    validation,
    base: base as KineticModelBuilder,
    executor,
    options,
  };
  for (const [name, mca] of Object.entries(validation.mca ?? {})) {
    if (mca.type === "responseCoefficients") continue;
    tables[name] = await elasticities(name, mca, ctx);
  }
  for (const [name, setup] of Object.entries(validation.stability ?? {})) {
    tables[name] = await stability(name, setup, ctx);
  }
  for (const [name, table] of Object.entries(validation.collect ?? {})) {
    const frame: Frame = { x: table.x };
    for (const [col, exprs] of Object.entries(table.columns)) {
      frame[col] = exprs.map((src) => {
        const v = evaluate(parse(src), global);
        if (typeof v !== "number") throw new Error(`"${src}" is not a number`);
        return v;
      });
    }
    tables[name] = frame;
  }
  for (const [name, src] of Object.entries(validation.derive ?? {})) {
    derived[name] = evalColumn(src, global);
  }

  return {
    value: (src) => evaluate(parse(src), global),
    column: (src) => evalColumn(src, global),
  };
}
