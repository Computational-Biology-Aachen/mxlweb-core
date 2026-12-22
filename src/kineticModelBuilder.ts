import { SvelteMap } from "svelte/reactivity";
import type { DataSet } from "./data.js";
import {
  Add,
  Base,
  type JsonNode,
  Minus,
  Mul,
  Name,
  Num,
} from "./mathml/index.js";
import {
  type Assign,
  defaultTexName,
  type IntermediateDef,
  ModelBuilderBase,
  type MxlEntity,
  type MxlKind,
  nnBlockWeightMatrices,
  type Parameter,
  type Term,
  type Variable,
  type WithUnitInput,
} from "./modelBuilderBase.js";
import {
  buildNNBlockMxlpySource,
  nnBlockMxlpyImportNames,
  planNNBlockMxlpy,
} from "./nnBlockMxlpy.js";
import { asBase, eventCondition, eventTrigger } from "./events.js";
import { pyFloat, pyMetaKwargs, usesSlider } from "./pyString.js";
import type { Unit } from "./units/index.js";

/**
 * Reaction-based kinetic model builder and its LaTeX rendering helpers.
 *
 * A model is a set of named reactions, each with a rate expression and a
 * stoichiometry; {@link KineticModelBuilder} assembles the system of ODEs
 * `dx/dt = N · v` from them. The free functions here render that model (and its
 * stoichiometry) to aligned LaTeX for display.
 *
 * @module
 */

/** One entry of a reaction's stoichiometry: a species `name` and its coefficient `value` (an expression, usually a {@link Num}). */
export type Stoich = {
  name: string;
  value: Base;
};
/** A reaction's full stoichiometry — the list of species coefficients it affects. */
export type Stoichiometry = Array<Stoich>;

/** A reaction: a rate expression `fn`, its `stoichiometry`, and optional display/LaTeX names. */
export type Reaction = {
  fn: Base;
  stoichiometry: Stoichiometry;
  unit?: Unit;
  displayName?: string;
  texName?: string;
};

/** Maximum LaTeX line length before {@link renderTerms} wraps onto a new aligned row. */
const LINE_LIMIT = 60;

/**
 * Render a list of signed `coeff · term` contributions to LaTeX, normalising
 * signs (so negatives become subtractions) and dropping unit coefficients.
 * Long sums are wrapped across multiple lines at {@link LINE_LIMIT} characters.
 * Returns one string per line (`["0"]` when empty).
 */
export function renderTerms(
  terms: { tex: string; value: Base }[],
  texNames: Map<string, string>,
): string[] {
  if (terms.length === 0) return ["0"];

  type SignedTerm = { sign: "+" | "-"; tex: string };
  const signed: SignedTerm[] = terms.map(({ tex, value }) => {
    let sign: "+" | "-" = "+";
    let coeff: Base = value;

    if (value instanceof Num && value.value < 0) {
      sign = "-";
      coeff = new Num(-value.value);
    } else if (value instanceof Minus && value.children.length === 1) {
      sign = "-";
      coeff = value.children[0];
    }

    const isNum = coeff instanceof Num;

    if (!isNum) {
      return { sign, tex: `${coeff.toTex(texNames)} \\cdot ${tex}` };
    }

    const isOne = coeff instanceof Num && coeff.value === 1;
    const rendered = isOne ? tex : `${coeff.toTex(texNames)} \\cdot ${tex}`;
    return { sign, tex: rendered };
  });

  const lines: string[] = [];
  let currentLine = "";

  for (let i = 0; i < signed.length; i++) {
    const { sign, tex } = signed[i];
    if (i === 0) {
      currentLine = sign === "-" ? `- ${tex}` : tex;
    } else {
      const addition = ` ${sign} ${tex}`;
      if (currentLine.length + addition.length > LINE_LIMIT) {
        lines.push(currentLine);
        currentLine = `${sign} ${tex}`;
      } else {
        currentLine += addition;
      }
    }
  }
  if (currentLine) lines.push(currentLine);

  return lines;
}

/**
 * Render a reaction's stoichiometry to LaTeX (zero coefficients dropped). A
 * single species renders inline as `species: coeff`; multiple species become an
 * aligned `species : coeff` column.
 */
export function stoichToTex(
  stoich: Stoichiometry,
  texNames: Map<string, string>,
): string {
  const filtered = stoich.filter(({ value }) =>
    value instanceof Num ? value.value !== 0 : true,
  );
  if (filtered.length === 0) return "0";

  // A single species renders inline; multiple species become a
  // stoichiometric-matrix column (species : coeff), one per aligned row.
  if (filtered.length === 1) {
    const { name, value } = filtered[0];
    return `${texNames.get(name) || name}: ${value.toTex(texNames)}`;
  }
  const lines = filtered.map(
    ({ name, value }) =>
      `&${texNames.get(name) || name} : ${value.toTex(texNames)}`,
  );
  return `\\begin{aligned}${lines.join(" \\\\ ")}\\end{aligned}`;
}

/**
 * Build the symbol → LaTeX-name lookup used by the `toTex` serialisers, drawing
 * explicit `texName`s from every variable, parameter, assignment and reaction
 * (falling back to {@link defaultTexName}). Symbols without a `texName` are
 * omitted, so callers render them by their raw name.
 */
export function getTexNames(
  variables: Iterable<[string, Variable]>,
  parameters: Iterable<[string, Parameter]>,
  assignments: Iterable<[string, Assign]>,
  reactions: Iterable<[string, Reaction]>,
  data: Iterable<[string, DataSet]>,
): Map<string, string> {
  const texNames: Map<string, string> = new Map();

  for (const [name, variable] of variables) {
    if (variable.texName) {
      texNames.set(name, variable.texName || defaultTexName(name));
    }
  }
  for (const [name, parameter] of parameters) {
    if (parameter.texName) {
      texNames.set(name, parameter.texName || defaultTexName(name));
    }
  }
  for (const [name, ass] of assignments) {
    if (ass.texName) {
      texNames.set(name, ass.texName || defaultTexName(name));
    }
  }
  for (const [name, rxn] of reactions) {
    if (rxn.texName) {
      texNames.set(name, rxn.texName || defaultTexName(name));
    }
  }
  for (const [name, ds] of data) {
    if (ds.texName) {
      texNames.set(name, ds.texName || defaultTexName(name));
    }
  }
  return texNames;
}

// Build a single additive term `coeff · v(rxn)` as an AST, simplifying the
// common ±1 / unary-minus cases so generated code stays readable.
function reactionTerm(coeff: Base, rxnName: string): Base {
  const ref = new Name(rxnName);
  if (coeff instanceof Num) {
    if (coeff.value === 1) return ref;
    if (coeff.value === -1) return new Minus([ref]);
    return new Mul([new Num(coeff.value), ref]);
  }
  if (coeff instanceof Minus && coeff.children.length === 1) {
    return new Minus([reactionTerm(coeff.children[0], rxnName)]);
  }
  return new Mul([coeff, ref]);
}

/**
 * Reaction/stoichiometry model builder: dx/dt = N · v.
 *
 * State changes are expressed as reactions (a rate expression `fn` plus a
 * stoichiometry mapping each species to its coefficient). The per-variable
 * dx/dt is assembled by summing `stoich · rate` over all reactions.
 */
export class KineticModelBuilder extends ModelBuilderBase {
  readonly builderType = "KineticModelBuilder";
  reactions: SvelteMap<string, Reaction> = new SvelteMap();
  /** Report-only quantities computed after simulation finishes — see `ModelBuilderBase.extraReadouts`'s doc comment (mxlweb-core issue #6). */
  readouts: SvelteMap<string, Assign> = new SvelteMap();

  constructor() {
    super();
  }

  /**
   * The conserved totals: a basis of the rows L with L N = 0 (N the
   * stoichiometry, variables x reactions, in {@link getNames} order), as
   * MxlPy's `structural.conservation_laws`. op_tree.h's steady-state
   * sensitivities (OT_SS_SENS_IFT) need them, else a conserved moiety makes
   * the steady-state Jacobian singular. None if a coefficient isn't a number
   * or something besides the reactions moves the variables (terms, NN blocks).
   */
  conservationLaws(): number[][] {
    if (this.terms.size > 0 || this.nnBlocks.size > 0) return [];
    const names = this.getNames();
    const row = new Map(names.map((k, i) => [k, i]));
    // Nᵀ: one row per reaction
    const nt: number[][] = [];
    for (const rxn of this.reactions.values()) {
      const r = new Array<number>(names.length).fill(0);
      for (const { name, value } of rxn.stoichiometry) {
        const i = row.get(name);
        if (i === undefined || !(value instanceof Num)) return [];
        r[i] += value.value;
      }
      nt.push(r);
    }
    return nullSpace(nt, names.length);
  }

  clone(): KineticModelBuilder {
    const cl = new KineticModelBuilder();
    cl.parameters = new SvelteMap(this.parameters);
    cl.variables = new SvelteMap(this.variables);
    cl.assignments = new SvelteMap(this.assignments);
    cl.data = new SvelteMap(this.data);
    cl.reactions = new SvelteMap(this.reactions);
    cl.readouts = new SvelteMap(this.readouts);
    cl.nnBlocks = new SvelteMap(this.nnBlocks);
    cl.nnWeights = new SvelteMap(this.nnWeights);
    cl.nnHiddenInitials = new SvelteMap(this.nnHiddenInitials);
    cl.terms = new SvelteMap(this.terms);
    cl.events = new SvelteMap(this.events);
    cl.customUnits = new SvelteMap(this.customUnits);
    return cl;
  }

  protected *allUnits(): Generator<[string, Unit]> {
    yield* super.allUnits();
    for (const [id, rxn] of this.reactions) {
      if (rxn.unit !== undefined) yield [id, rxn.unit];
    }
  }

  // Readouts
  addReadout(key: string, readout: WithUnitInput<Assign>) {
    if (key === "time") throw new Error('"time" is a reserved identifier');
    this.readouts.set(key, this.withUnit(readout));
    return this;
  }
  updateReadout(key: string, readout: WithUnitInput<Assign>) {
    this.readouts.set(key, this.withUnit(readout));
    return this;
  }
  removeReadout(key: string) {
    this.readouts.delete(key);
    return this;
  }

  protected extraReadouts(): Map<string, IntermediateDef> {
    return new Map(
      [...this.readouts.entries()].map(([key, ro]) => [
        key,
        {
          fn: ro.fn,
          unit: ro.unit,
          displayName: ro.displayName,
          texName: ro.texName,
        },
      ]),
    );
  }

  // NN block wiring uses ModelBuilderBase's default no-op — see
  // NNBlockConfig.mechanism's doc comment for why a block is no longer an
  // ordinary reaction here (a multiplicative block can't be one).

  // Reactions
  addReaction(key: string, reaction: WithUnitInput<Reaction>) {
    if (key === "time") throw new Error('"time" is a reserved identifier');
    this.reactions.set(key, this.withUnit(reaction));
    return this;
  }
  updateReaction(key: string, reaction: WithUnitInput<Reaction>) {
    this.reactions.set(key, this.withUnit(reaction));
    return this;
  }
  /** Also removes the terms targeting the reaction, like MxlPy. */
  removeReaction(key: string) {
    this.reactions.delete(key);
    this.removeTermsTargeting(key, "reaction");
    return this;
  }

  protected extraMxlwebChains(collect: (expr: Base) => void): string[] {
    // this.reactions never contains a block-owned entry (NN blocks aren't
    // wired as reactions at all anymore — NNBlockConfig.mechanism's doc
    // comment), so every entry here is a genuine hand-authored reaction.
    const chains: string[] = [];
    for (const [id, rxn] of this.reactions) {
      collect(rxn.fn);
      const stoich = rxn.stoichiometry.map((s) => {
        collect(s.value);
        return `{ name: ${JSON.stringify(s.name)}, value: ${s.value.toTs()} }`;
      });
      const opts = this.tsFields([
        ["fn", rxn.fn.toTs()],
        ["stoichiometry", `[${stoich.join(", ")}]`],
        ["unit", rxn.unit?.toTs()],
        ["displayName", this.tsString(rxn.displayName)],
        ["texName", this.tsString(rxn.texName)],
      ]);
      chains.push(`    .addReaction(${JSON.stringify(id)}, ${opts})`);
    }
    for (const [id, ro] of this.readouts) {
      collect(ro.fn);
      chains.push(
        `    .addReadout(${JSON.stringify(id)}, ${this.tsAssign(ro)})`,
      );
    }
    return chains;
  }

  protected scalarIntermediates(): Set<string> {
    return new Set(this.reactions.keys());
  }

  protected rawReactionFns(): Map<string, Base> {
    return new Map(
      [...this.reactions.entries()].map(([key, rxn]) => [key, rxn.fn]),
    );
  }

  protected checkTermTarget(key: string, term: Term): void {
    if (term.targetKind === "variable") {
      super.checkTermTarget(key, term);
    } else if (!this.reactions.has(term.target)) {
      throw new Error(
        `addTerm: "${key}" targets unknown reaction "${term.target}"`,
      );
    }
  }

  protected extraIntermediates(): Map<string, IntermediateDef> {
    // Reaction-mode terms and NN blocks correct a reaction's rate law here,
    // before dxdtExpr's stoichiometry sum ever runs — see NNBlockConfig.
    // targetKind's doc comment. Variable-mode ones are unaffected: they
    // compose later, in ModelBuilderBase.lower(), onto dxdtExpr's output.
    const composedFns = this.composeReactionNNBlocks(this.rawReactionFns());
    return new Map(
      [...this.reactions.entries()].map(([key, rxn]) => [
        key,
        {
          fn: composedFns.get(key)!,
          displayName: rxn.displayName,
          texName: rxn.texName,
        },
      ]),
    );
  }

  protected mxlKind(): MxlKind {
    return "kinetic";
  }

  protected mxlModel(): Record<string, Record<string, MxlEntity>> {
    return {
      variables: this.mxlVariables(),
      parameters: this.mxlParameters(),
      reactions: this.mxlReactions(),
      derived: this.mxlDerived(),
      readouts: this.mxlReadouts(),
      nn_blocks: this.mxlNNBlocks(),
      ...this.mxlTermsSection(),
      ...(this.events.size > 0 ? { events: this.mxlEvents() } : {}),
    };
  }

  private mxlEvents(): Record<string, MxlEntity> {
    const node = (v: number | Base | undefined) =>
      v === undefined ? undefined : asBase(v).toJson();
    return Object.fromEntries(
      [...this.events].map(([id, ev]): [string, MxlEntity] => [
        id,
        {
          trigger: ev.trigger.toJson(),
          assignments: Object.entries(ev.assignments).map(([target, fn]) => ({
            target,
            fn: fn.toJson(),
          })),
          direction: ev.direction,
          once: ev.once,
          delay: node(ev.delay),
          condition: node(ev.condition),
          priority: node(ev.priority),
          fire_at_initial_time: ev.fireAtInitialTime,
          values_at: ev.valuesAt,
          persistent_trigger: ev.persistentTrigger,
          displayName: ev.displayName,
        },
      ]),
    );
  }

  private mxlReactions(): Record<string, MxlEntity> {
    const out: Record<string, MxlEntity> = {};
    for (const [id, rxn] of this.reactions) {
      const stoichiometry: Record<string, JsonNode> = {};
      for (const { name, value } of rxn.stoichiometry) {
        stoichiometry[name] = value.toJson();
      }
      const entry: MxlEntity = { fn: rxn.fn.toJson(), stoichiometry };
      this.mxlApplyMeta(entry, rxn.unit, rxn.displayName, rxn.texName);
      out[id] = entry;
    }
    return out;
  }

  protected dxdtExpr(varName: string): Base {
    const terms: Base[] = [];
    for (const [rxnName, rxn] of this.reactions) {
      for (const { name, value } of rxn.stoichiometry) {
        if (name !== varName) continue;
        if (value instanceof Num && value.value === 0) continue;
        terms.push(reactionTerm(value, rxnName));
      }
    }
    if (terms.length === 0) return new Num(0);
    if (terms.length === 1) return terms[0];
    return new Add(terms);
  }

  protected texNames(): Map<string, string> {
    return getTexNames(
      this.variables.entries(),
      this.parameters.entries(),
      this.assignments.entries(),
      this.reactions.entries(),
      this.data.entries(),
    );
  }

  /** Render the full ODE system `dx/dt = N · v` as a LaTeX `align*` block, one row per variable. */
  buildTex(): string {
    const texNames = this.texNames();

    // Collect rhs terms per variable — this.reactions never contains a
    // block-owned entry (NNBlockConfig.mechanism's doc comment), so this is
    // purely the mechanistic, hand-authored contribution, with any
    // reaction-mode NN block's correction folded into that reaction's own
    // tex first (composeReactionNNBlockTex) — the same rate-law-level
    // composition extraIntermediates applies numerically, so the rendered
    // equation matches what actually simulates.
    const rhs: Record<string, { tex: string; value: Base }[]> =
      Object.fromEntries([...this.variables.entries()].map(([k]) => [k, []]));
    this.reactions.entries().forEach(([rxnKey, rxn]) => {
      const mechanisticRxnTex = rxn.fn.toTex(texNames);
      const composedRxnTex = this.composeReactionNNBlockTex(
        rxnKey,
        mechanisticRxnTex,
        texNames,
      );
      // renderTerms below builds `coeff \cdot term`/`- term` by string
      // interpolation, not through Base.toTex's own precedence-aware
      // parenthesization (it has no AST to inspect — `tex` is already a
      // rendered string) — safe for a raw rate law's tex (rxn.fn.toTex
      // already parenthesizes any of its own sub-expressions that need it
      // when embedded as a single term), but composeReactionNNBlockTex can
      // return a top-level sum (e.g. additiveMechanism's `f + NN(x)`) that
      // itself needs wrapping before a sign/coefficient is prepended to it.
      // Comparing against the untouched mechanisticRxnTex (returned
      // byte-identical when no reaction-mode block targets rxnKey) limits
      // the extra parens to exactly the reactions composition actually
      // changed, leaving every model with no such block's rendering
      // pixel-identical to before this existed.
      const rxnTex =
        composedRxnTex === mechanisticRxnTex
          ? composedRxnTex
          : `(${composedRxnTex})`;
      rxn.stoichiometry.forEach(({ name: varName, value: stoich }) => {
        rhs[varName].push({ tex: rxnTex, value: stoich });
      });
    });

    // Finalize rhs, composing every targeting NN block's contribution on top.
    const rhsString = Object.entries(rhs)
      .map(([name, terms]) => {
        const lines = renderTerms(terms, texNames);
        const mechanisticTex = lines.join(" \\\\\n  & ");
        const rendered = this.composeNNBlockTex(name, mechanisticTex, texNames);
        return `\\frac{d ${texNames.get(name) || name}}{dt} &= ${rendered}`;
      })
      .concat(this.hiddenStateTexRows())
      .join(" \\\\ \n  ");

    return String.raw`\begin{align*}
  ${rhsString}
\end{align*}`;
  }

  /**
   * Generate an [mxlpy](https://github.com/Computational-Biology-Aachen/mxlpy)
   * model module as Python source: a `get_model() -> Model` factory plus the
   * module-level rate/derived/initial-assignment functions it references.
   *
   * Each reaction, assignment and expression-valued initial value becomes its
   * own generated `def` (body `return <expr>`); the factory then wires them up
   * via `add_parameter` / `add_variable` / `add_derived` / `add_reaction`.
   * Numeric stoichiometry coefficients are emitted as floats; non-numeric ones
   * become `Derived` entries. Function arguments follow model declaration order
   * (variables, parameters, derived, reactions), with mxlpy's reserved `time`
   * argument placed first.
   */
  buildMxlpy(): string {
    this.assertNoSpec05("buildMxlpy");
    const nnPlan = planNNBlockMxlpy(
      this.nnBlocks,
      [...this.variables.keys()],
      [...this.reactions.keys()],
    );

    const {
      defs,
      body,
      emitFn,
      argList,
      name,
      initialValueSource,
      usesInitial,
      emitAssignments,
      emitReadouts,
    } = this.buildMxlpyPreamble([...this.reactions.keys()]);

    for (const [id, v] of this.variables) {
      body.push(
        `m.add_variable("${name(id)}", ${initialValueSource(id, v.value)}${pyMetaKwargs(v)})`,
      );
    }
    emitAssignments();

    let usesDerived = false;
    for (const [id, rxn] of this.reactions) {
      const fnName = `_rate_${name(id)}`;
      const args = emitFn(fnName, rxn.fn);

      const stoich: string[] = [];
      for (const { name: species, value } of rxn.stoichiometry) {
        if (value instanceof Num) {
          if (value.value === 0) continue;
          stoich.push(`"${name(species)}": ${value.value}`);
        } else {
          usesDerived = true;
          const sFn = `_stoich_${name(id)}_${name(species)}`;
          const sArgs = emitFn(sFn, value);
          stoich.push(
            `"${name(species)}": Derived(fn=${sFn}, args=[${argList(sArgs)}])`,
          );
        }
      }

      body.push(
        [
          `m.add_reaction(`,
          `        "${name(id)}",`,
          `        ${fnName},`,
          `        args=[${argList(args)}],`,
          `        stoichiometry={${stoich.join(", ")}}${pyMetaKwargs(rxn, ",\n        ")},`,
          `    )`,
        ].join("\n"),
      );
    }

    emitReadouts();

    const derivedSource = (fnName: string, expr: Base) => {
      usesDerived = true;
      return `Derived(fn=${fnName}, args=[${argList(emitFn(fnName, expr))}])`;
    };
    for (const [id, ev] of this.events) {
      const numberOrFn = (field: string, v: number | Base) =>
        v instanceof Base
          ? derivedSource(`_${field}_${name(id)}`, v)
          : pyFloat(v);
      const triggerFn = `_trigger_${name(id)}`;
      const triggerArgs = emitFn(triggerFn, eventTrigger(ev.trigger));
      const assignments = Object.entries(ev.assignments).map(
        ([target, v]) =>
          `"${name(target)}": ${derivedSource(`_assign_${name(id)}__${name(target)}`, v)}`,
      );
      // a boolean trigger is exact, its -1 / 1 only marks the change
      const condition =
        ev.condition !== undefined || eventTrigger(ev.trigger) !== ev.trigger
          ? eventCondition(ev)
          : undefined;
      const options = [
        `trigger_args=[${argList(triggerArgs)}]`,
        `assignments={${assignments.join(", ")}}`,
        `direction="${ev.direction ?? "both"}"`,
        ev.once ? "once=True" : undefined,
        ev.delay ? `delay=${numberOrFn("delay", ev.delay)}` : undefined,
        condition
          ? `condition=${derivedSource(`_condition_${name(id)}`, condition)}`
          : undefined,
        ev.priority === undefined
          ? undefined
          : `priority=${numberOrFn("priority", ev.priority)}`,
        ev.fireAtInitialTime ? "fire_at_initial_time=True" : undefined,
        ev.valuesAt === "execution" ? 'values_at="execution"' : undefined,
        ev.persistentTrigger === false ? "persistent_trigger=False" : undefined,
      ].filter((o) => o !== undefined);
      body.push(
        `m.add_event("${name(id)}", ${triggerFn}, ${options.join(", ")})`,
      );
    }

    const imports = ["Model"];
    if (usesDerived) imports.push("Derived");
    if (usesInitial()) imports.push("InitialAssignment");
    if (usesSlider([...this.parameters.values(), ...this.variables.values()])) {
      imports.push("Slider");
    }
    imports.sort();

    const defsBlock = defs.length > 0 ? `${defs.join("\n\n")}\n\n` : "";
    const factory = ["m = Model()", ...body, "return m"]
      .map((line) => `    ${line}`)
      .join("\n");

    let jaxImportBlock = "";
    let nnBlock = "";
    if (nnPlan) {
      const matrices = nnBlockWeightMatrices(
        nnPlan.key,
        nnPlan.config,
        this.nnWeights,
      );
      jaxImportBlock = `
import equinox as eqx
import jax
import jax.numpy as jnp

from mxlpy.jax.models import ${nnBlockMxlpyImportNames(nnPlan.kind).join(", ")}
`;
      nnBlock = `\n\n${buildNNBlockMxlpySource(nnPlan, matrices)}`;
    }

    return `import math

import numpy as np
${this.pyUnitImportBlock()}${this.pyDataImportBlock()}
from mxlpy import ${imports.join(", ")}
${jaxImportBlock}
${defsBlock}def get_model() -> Model:
${factory}
${nnBlock}`;
  }
}

/**
 * A basis of the null space of `a` (rows x n): reduced row echelon form with
 * partial pivoting, one basis vector per free column, scaled so its largest
 * entry is 1.
 */
function nullSpace(a: number[][], n: number): number[][] {
  const m = a.map((r) => [...r]);
  const tol = 1e-10;
  const pivots: number[] = [];
  let r = 0;
  for (let c = 0; c < n && r < m.length; c++) {
    let best = r;
    for (let i = r + 1; i < m.length; i++) {
      if (Math.abs(m[i][c]) > Math.abs(m[best][c])) best = i;
    }
    if (Math.abs(m[best][c]) <= tol) continue;
    [m[r], m[best]] = [m[best], m[r]];
    const p = m[r][c];
    for (let j = 0; j < n; j++) m[r][j] /= p;
    for (let i = 0; i < m.length; i++) {
      if (i === r || m[i][c] === 0) continue;
      const f = m[i][c];
      for (let j = 0; j < n; j++) m[i][j] -= f * m[r][j];
    }
    pivots.push(c);
    r++;
  }
  const out: number[][] = [];
  for (let free = 0; free < n; free++) {
    if (pivots.includes(free)) continue;
    const v = new Array<number>(n).fill(0);
    v[free] = 1;
    pivots.forEach((c, i) => (v[c] = -m[i][free]));
    const big = Math.max(...v.map(Math.abs));
    out.push(v.map((x) => (Math.abs(x) <= tol ? 0 : x / big)));
  }
  return out;
}
