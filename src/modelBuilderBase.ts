import { SvelteMap } from "svelte/reactivity";
import {
  ARRAY_NODE_TYPES,
  Base,
  evaluate,
  Minus,
  nameRenamer,
  Name,
  substituteName,
  type JsonNode,
  type Value,
} from "./mathml/index.js";
import { arrayLengths, normaliseArrays, usesArrays } from "./arrays.js";
import {
  asBase,
  eventCondition,
  type EventIR,
  eventExprs,
  type EventsWire,
  irToWatEvents,
  lowerEvent,
  mapEvent,
  type ModelEvent,
} from "./events.js";
import {
  evalInitialAssignment,
  irToAdjointWat,
  irToDerivedDtWat,
  irToDerivedGradWat,
  irToJacobianWat,
  irToStateJacobianWat,
  irToJs,
  irToJsDerived,
  irToPython,
  irToWat,
  irToWatDerived,
  irToWatValues,
  irToWatValuesGrad,
  renameIR,
  type ModelIR,
} from "./modelIr.js";
import {
  buildNNBlock,
  hiddenStateNames,
  type NNBlockLayer,
  type NNBlockSpec,
} from "./nnBlock.js";
import { type DataSet, foldData, type MxlDataDocument } from "./data.js";
import { canonicalIdentifierMap } from "./identifiers.js";
import { pyFloat, pyMetaKwargs } from "./pyString.js";
import {
  type CustomUnit,
  parseUnit,
  Unit,
  type UnitJson,
  unitKind,
  unitsPyImports,
} from "./units/index.js";

export type SliderArgs = {
  min: string;
  max: string;
  step: string;
  desc?: string;
};

export type Variable = {
  value: number | Base;
  unit?: Unit;
  displayName?: string;
  texName?: string;
  slider?: SliderArgs;
};
export type Parameter = {
  value: number;
  unit?: Unit;
  displayName?: string;
  texName?: string;
  slider?: SliderArgs;
};
export type Assign = {
  fn: Base;
  unit?: Unit;
  displayName?: string;
  texName?: string;
};

/**
 * `T` as accepted by the `add*`/`update*` methods: `unit` may also be authored
 * text, which is parsed via {@link parseUnit} (against the builder's custom
 * units) before it is stored — so an unrepresentable unit fails right there,
 * never at export time.
 */
export type WithUnitInput<T extends { unit?: Unit }> = Omit<T, "unit"> & {
  unit?: Unit | string;
};

/**
 * A UDE/NODE correction term (ADR 0005 in the mxlweb repo, §2.1/§2.1.3;
 * mxl-schemas nn_blocks v2 redesign). Architecture and identity only — the
 * generated weight/bias values live in {@link ModelBuilderBase.nnWeights},
 * structurally separate from {@link ModelBuilderBase.parameters} (they carry
 * no biological/kinetic meaning the way a real parameter does); only the
 * block's own `scale` remains an ordinary `Parameter`. The generated
 * expression is recomputed fresh from this config wherever it's needed
 * rather than stored, since it's a pure function of the architecture (see
 * {@link ModelBuilderBase.composeNNBlocks}).
 */
export type NNBlockConfig = {
  /** Names of existing variables/parameters/derived quantities the block reads. */
  inputs: string[];
  /** Layer stack, input-to-output order — see `nnBlock.ts`'s {@link NNBlockSpec.layers}. */
  layers: NNBlockLayer[];
  /** Seed for reproducible Glorot initialization (used once, at `addNNBlock` time, and whenever the block has no trained weights to load instead). */
  seed: number;
  /**
   * What `targets` names. `"variable"` corrects a state variable's dx/dt
   * directly, composing `mechanism` onto the purely mechanistic dx/dt
   * (`ModelBuilderBase.composeNNBlocks`, at `lower()` time). `"reaction"`
   * corrects a named reaction's rate law instead, composing `mechanism`
   * onto that reaction's `fn` *before* the model's own stoichiometry fans
   * it out into dx/dt (`KineticModelBuilder.extraIntermediates`) — one
   * correction then applies consistently across every variable that
   * reaction's stoichiometry touches, exactly like the mechanistic rate
   * law itself. Only `KineticModelBuilder` has reactions to target:
   * `OdeModelBuilder.wireNNBlockOutputs` throws if this is ever
   * `"reaction"` there, mirroring `SteadyStateModelBuilder`'s existing
   * throw-on-`addNNBlock` pattern.
   */
  targetKind: "variable" | "reaction";
  /** Which existing variable(s) or reaction(s) (per {@link targetKind}) this block corrects — one per output, so its length *is* the block's output count. */
  targets: string[];
  /** Whether this block's weights (and its `scale`) are included when fitting (ADR 0005 §2.1.3's per-block toggle) — a UI/fit-config concern downstream (`mxl-web`), not interpreted here. */
  trained: boolean;
  /**
   * Initial value for the block's single trainable output-scaling factor —
   * referenced as `nde` inside `mechanism` after being applied: `dx/dt =
   * mechanism(f(x,p,t), scale · NN(x,θ))` — shared across all of the
   * block's outputs. Needed in practice, not just cosmetically: a freshly
   * Glorot-initialized network's raw output can be large enough to blow up
   * the very first fit iteration on a bigger block; starting small (default
   * `0.1`, chosen — not derived — as a conservative starting point) and
   * letting the scale itself train fixes that without capping the
   * network's own expressiveness. Like `seed`, this is only the value
   * `addNNBlock` seeds the generated `${key}_scale` Parameter with — from
   * then on the live value in `this.parameters` is authoritative (fitting
   * or a direct edit updates it there, same as any weight/bias). Required
   * without `hiddenStates`; optional with them (absent: no scaling, no
   * `${key}_scale` parameter).
   */
  scale?: number;
  /**
   * Number of hidden states `${key}_h{i}` the block owns (mxl-schemas 0.5,
   * ADR 0008 §6). They're appended to the state vector after the model's
   * variables ({@link ModelBuilderBase.getNames}), evolve as `dh/dt =
   * NN(inputs / inputScales, h)` (the last layer's width is this number),
   * and target `k` gets `(W h)_k` (times `scale`, if given) as `nde`. The
   * readout `W` lives in `nnWeights` as `${key}_W_{k}_{i}`; the initial
   * values in {@link ModelBuilderBase.nnHiddenInitials}.
   */
  hiddenStates?: number;
  /** Constants the inputs are divided by before the first layer, one per input (absent: 1). */
  inputScales?: number[];
  /** Constants each target's `nde` is multiplied by, one per target (absent: 1). */
  outputScales?: number[];
  /**
   * How this block's (scaled) output composes onto its target(s)'
   * mechanistic dx/dt (grill-me follow-up to ADR 0005 §2.1, generalized
   * from a closed enum to an arbitrary expression in the nn_blocks v2
   * redesign): an expression over exactly two placeholders, `ode` (the
   * pre-existing dx/dt term) and `nde` (this block's scaled network
   * output). E.g. additive is `Add(ode, nde)`; relative_multiply is
   * `Mul(ode, Add(1, nde))` — a near-zero/untrained network leaves `ode`
   * unchanged; multiply is `Mul(ode, nde)` — a bare product with no such
   * safeguard, offered anyway for cases where that's the intended model,
   * not an initialization hazard. These three are common presets, not the
   * only legal values — see `nnBlock.ts`'s preset factories.
   *
   * Composed in `ModelBuilderBase.composeNNBlocks`, not by either builder's
   * own `dxdtExpr` — an arbitrary `mechanism` can't be expressed as one
   * more stoichiometric reaction term, so this can't be "just another
   * reaction" the way an additive `KineticModelBuilder` block used to be;
   * every mechanism, for both builders, composes at the same shared
   * `lower()` stage instead. When a variable has multiple blocks, they
   * compose sequentially in insertion order — the first block's mechanism
   * takes the purely mechanistic term as `ode`, each subsequent block's
   * mechanism takes the *previous* block's already-composed result as its
   * `ode` (see `composeNNBlocks`'s doc comment for why this, not the old
   * enum's type-grouped ordering, is the only well-defined generalization).
   */
  mechanism: Base;
};

/**
 * A term rewriting a variable's dx/dt or (kinetic only) a reaction's rate
 * (mxl-schemas 0.5, ADR 0008 §6): `mechanism` over the placeholders `ode`
 * (the target's value so far) and `nde` (this term's `fn`). Terms on one
 * target compose in insertion order, all before any NN block. A variable
 * term acts on the assembled dx/dt; a reaction term rewrites the rate
 * before the stoichiometry fans it out. Its contribution `mechanism(prev,
 * fn) − prev` is a derived output named after the term.
 */
export type Term = {
  fn: Base;
  target: string;
  targetKind: "variable" | "reaction";
  mechanism: Base;
  unit?: Unit;
  displayName?: string;
  texName?: string;
};

/**
 * Whether `name` is a weight or bias generated for NN block `blockKey` —
 * the generator's naming convention is `${blockKey}_w${layerIdx}_${i}_${j}`,
 * `${blockKey}_b${layerIdx}_${i}` (`nnBlock.ts`), so a bare `startsWith`
 * prefix check is unsafe: a hand-authored name like `corr_water_temp`
 * would false-positive match block `"corr"`'s `_w` prefix. Requiring a
 * digit (the layer index) immediately after the weight/bias prefix rules
 * that out, since every real generated name has one there and essentially
 * no hand-typed name does. Checked against `ModelBuilderBase.nnWeights`
 * only — unlike the pre-v2 version of this function, `scale` is never
 * ambiguous (it is the *only* nn_block-generated entry left in
 * `parameters`, under its own exact `${blockKey}_scale` name) so it needs
 * no pattern match. Exported so a caller that already has a specific block
 * key in hand (e.g. `Fit.svelte` collecting one *trained* block's fittable
 * weights) doesn't need its own copy of this check.
 */
export function isNNBlockOwnedWeightName(
  name: string,
  blockKey: string,
): boolean {
  for (const infix of ["_w", "_b", "_W_"]) {
    const prefix = `${blockKey}${infix}`;
    if (name.startsWith(prefix) && /^\d/.test(name.slice(prefix.length))) {
      return true;
    }
  }
  return false;
}

export function defaultValue(a: string | undefined, b: string): string {
  if (a === undefined) return b;
  return a;
}

/** One layer's weight matrix (`[out_features, in_features]`) and bias vector, reshaped from {@link ModelBuilderBase.nnWeights}' flat naming — see {@link nnBlockWeightMatrices}. */
export type NNBlockWeightMatrix = { w: number[][]; b: number[] };

/**
 * Reshapes NN block `key`'s current live weight/bias values (fitted or not)
 * from `nnWeights`' flat `Name`-addressable naming (`${key}_w${layerIdx}_
 * ${i}_${j}` / `${key}_b${layerIdx}_${i}`) into one `{ w, b }` matrix per
 * layer, in `config.layers` order — the same reshape
 * {@link ModelBuilderBase.buildNNWeightsFile}'s `.mxl.json` sidecar needs
 * (there renamed to the schema's 1-indexed `w{n}`/`b{n}` keys) and
 * `nnBlockMxlpy.ts`'s `eqx.tree_at` weight injection needs too — extracted
 * once so both share it rather than reimplementing the same loop.
 */
export function nnBlockWeightMatrices(
  key: string,
  config: NNBlockConfig,
  nnWeights: Map<string, number>,
): NNBlockWeightMatrix[] {
  const out: NNBlockWeightMatrix[] = [];
  let fanIn = config.inputs.length + (config.hiddenStates ?? 0);
  config.layers.forEach((layer, layerIdx) => {
    const fanOut = layer.width;
    const w: number[][] = [];
    const b: number[] = [];
    for (let i = 0; i < fanOut; i++) {
      b.push(nnWeights.get(`${key}_b${layerIdx}_${i}`) ?? 0);
      const row: number[] = [];
      for (let j = 0; j < fanIn; j++) {
        row.push(nnWeights.get(`${key}_w${layerIdx}_${i}_${j}`) ?? 0);
      }
      w.push(row);
    }
    out.push({ w, b });
    fanIn = fanOut;
  });
  return out;
}

/** The readout `W` (`[targets, hiddenStates]`) of a hidden-state block, from {@link ModelBuilderBase.nnWeights}; empty without hidden states. */
export function nnBlockReadout(
  key: string,
  config: NNBlockConfig,
  nnWeights: Map<string, number>,
): number[][] {
  const n = config.hiddenStates ?? 0;
  if (n === 0) return [];
  return config.targets.map((_, k) =>
    Array.from(
      { length: n },
      (_, i) => nnWeights.get(`${key}_W_${k}_${i}`) ?? 0,
    ),
  );
}

/** The {@link buildNNBlock} spec of block `key`. */
export function nnBlockSpec(key: string, config: NNBlockConfig): NNBlockSpec {
  return {
    name: key,
    inputs: config.inputs,
    layers: config.layers,
    seed: config.seed,
    scale: config.scale,
    hiddenStates: config.hiddenStates,
    nTargets: config.targets.length,
    inputScales: config.inputScales,
    outputScales: config.outputScales,
  };
}

/** Throws for a block config the schema (or the math) can't represent. */
function checkNNBlockConfig(key: string, config: NNBlockConfig): void {
  const fail = (msg: string) => {
    throw new Error(`addNNBlock: "${key}" ${msg}`);
  };
  const n = config.hiddenStates;
  if (n !== undefined && (!Number.isInteger(n) || n < 1)) {
    fail(`needs a positive integer hiddenStates (got ${n})`);
  }
  if (n === undefined && config.scale === undefined) {
    fail("needs a scale (only blocks with hidden states may omit it)");
  }
  const last = config.layers[config.layers.length - 1];
  const width = n ?? config.targets.length;
  if (last !== undefined && last.width !== width) {
    fail(
      `has a last layer of width ${last.width}, expected ${width} (${n === undefined ? "one per target" : "one per hidden state"})`,
    );
  }
  for (const [field, scales, count] of [
    ["inputScales", config.inputScales, config.inputs.length],
    ["outputScales", config.outputScales, config.targets.length],
  ] as const) {
    if (scales === undefined) continue;
    if (scales.length !== count) {
      fail(`has ${scales.length} ${field} for ${count} entries`);
    }
    if (scales.some((v) => !(v > 0))) fail(`needs positive ${field}`);
  }
}

/**
 * Escapes characters KaTeX treats specially even inside `\text{...}` —
 * contrary to plain LaTeX, KaTeX's text mode does *not* accept a bare `_`
 * literally (`\text{a_b}` throws "Expected 'EOF', got '_'", not a rendered
 * underscore), and likewise for `{`/`}`/`#`/`$`/`%`/`&`/`~`/`^`/`\`. Apply
 * to any arbitrary/user-provided string before it lands inside `\text{}` —
 * every generated `displayName` (e.g. an NN block's weight/bias names,
 * always containing `_`) needs this, not just user-typed ones.
 */
export function texEscape(s: string): string {
  return s.replace(/[\\{}_#$%&~^]/g, (c) => {
    if (c === "\\") return "\\textbackslash{}";
    if (c === "~") return "\\textasciitilde{}";
    if (c === "^") return "\\textasciicircum{}";
    return `\\${c}`;
  });
}

export function defaultTexName(name: string): string {
  return `\\text{${texEscape(name)}}`;
}

/** A derived computation that becomes a named local during code generation. */
export type IntermediateDef = {
  fn: Base;
  unit?: Unit;
  displayName?: string;
  texName?: string;
};

/** The model-formulation discriminator written to (and selecting) an `.mxl.json` schema. */
export type MxlKind = "kinetic" | "ode" | "steady-state";

/** JSON-shaped `nnBlock.layers[i]` — mirrors {@link NNBlockLayer} but with a `JsonNode` expression (not a live `Base`) inside `activation`, same split as every other `Base`-carrying field in {@link MxlEntity}. */
export type MxlNNLayer = {
  type: "dense";
  width: number;
  activation?: { name: string; expression: JsonNode };
};

/** {@link NNBlockLayer} -> {@link MxlNNLayer}: revives nothing, only converts each layer's optional `activation.expression` from a live `Base` to a `JsonNode` via `.toJson()`. */
function mxlNNLayer(layer: NNBlockLayer): MxlNNLayer {
  if (layer.activation === undefined) {
    return { type: layer.type, width: layer.width };
  }
  return {
    type: layer.type,
    width: layer.width,
    activation: {
      name: layer.activation.name,
      expression: layer.activation.expression.toJson(),
    },
  };
}

/** One entity (variable/parameter/derived/reaction/nn_block/custom unit) in the `.mxl.json` model section. */
export type MxlEntity = {
  value?: JsonNode;
  unit?: UnitJson;
  fn?: JsonNode;
  stoichiometry?: Record<string, JsonNode>;
  displayName?: string;
  texName?: string;
  slider?: { min: string; max: string; step: string; desc?: string };
  /** `nn_blocks` entries only — see {@link NNBlockConfig}. */
  inputs?: string[];
  layers?: MxlNNLayer[];
  seed?: number;
  target_kind?: "variable" | "reaction";
  targets?: string[];
  trained?: boolean;
  weights_ref?: string;
  scale?: number;
  mechanism?: JsonNode;
  hidden_states?: number;
  input_scales?: number[];
  output_scales?: number[];
  /** `terms` entries only (with `fn`, `target_kind`, `mechanism`). */
  target?: string;
  /** `events` entries only (with `displayName`) — see {@link ModelEvent}. */
  trigger?: JsonNode;
  assignments?: Array<{ target: string; fn: JsonNode }>;
  direction?: ModelEvent["direction"];
  once?: boolean;
  delay?: JsonNode;
  condition?: JsonNode;
  priority?: JsonNode;
  fire_at_initial_time?: boolean;
  values_at?: ModelEvent["valuesAt"];
  persistent_trigger?: boolean;
  /** `units` (custom unit) entries only — see {@link CustomUnit}. */
  symbol?: string;
  tex?: string;
  description?: string;
};

/** A complete `.mxl.json` document, as emitted by {@link ModelBuilderBase.buildMxlJson}. */
export type MxlJsonDocument = {
  $schema: string;
  spec_version: "0.1" | "0.2" | "0.3" | "0.4" | "0.5" | "0.6";
  kind: MxlKind;
  model_id: string;
  description?: string;
  /** Path of the data sidecar (`model-data.schema.json`), relative to the model file; present iff the model has data. */
  data_ref?: string;
  model: Record<string, Record<string, MxlEntity>>;
};

/** One event in LaTeX, see {@link ModelBuilderBase.eventTex}. */
export type EventTex = {
  id: string;
  /** Display name or id, as plain text. */
  name: string;
  when: string;
  assignments: string[];
};

/**
 * Shared state and code generation for every model builder.
 *
 * Subclasses differ only in how a variable's right-hand side is formed:
 *  - {@link extraIntermediates} contributes builder-specific named locals
 *    (the kinetic builder exposes its reactions here; the ODE builder none),
 *  - {@link dxdtExpr} returns the lowered dx/dt expression per variable.
 *
 * Everything else — dependency ordering, initial values, and the JS/Python/WAT
 * backends — is computed once from the resulting {@link ModelIR}.
 */
export abstract class ModelBuilderBase {
  /**
   * The `initModel(): X` / `new X()` identifier {@link buildMxlweb} emits.
   * Explicit rather than `this.constructor.name`: consuming sites minify this
   * package's source into their own bundle, and their bundler may rename
   * classes (esbuild does this by default), which would otherwise corrupt the
   * generated code.
   */
  abstract readonly builderType: string;

  parameters: SvelteMap<string, Parameter> = new SvelteMap();
  variables: SvelteMap<string, Variable> = new SvelteMap();
  assignments: SvelteMap<string, Assign> = new SvelteMap();
  nnBlocks: SvelteMap<string, NNBlockConfig> = new SvelteMap();
  /**
   * Named 1-D arrays (mxl-schemas ADR 0014), e.g. spectra. Reachable only
   * through array nodes (`Simpson`, `Sum`, …) whose subtrees reference
   * nothing but data and numbers; {@link lower} folds each such subtree to
   * its number, so no backend ever sees an array. Serialised to a sidecar
   * file (`buildDataFile`), never inline in `.mxl.json`.
   */
  data: SvelteMap<string, DataSet> = new SvelteMap();
  /**
   * Every NN block's generated weight/bias values, keyed by the generator's
   * naming convention (`nnBlock.ts`). Deliberately not `parameters`: a
   * weight carries no biological/kinetic meaning the way a real parameter
   * does (mxl-schemas nn_blocks v2), so it must never appear in the
   * parameter table, the ordinary fit picker, or `mxlParameters()`'s
   * `.mxl.json` output. Still `Name`-addressable for codegen exactly like a
   * parameter — {@link lower} merges this into `ModelIR.parNames`/
   * `paramValues` alongside `parameters`, which is what makes a weight
   * differentiable/fittable at all (`modelIr.ts`'s WAT/adjoint backends
   * resolve every `Name` against that merged, flat array).
   */
  nnWeights: SvelteMap<string, number> = new SvelteMap();
  /**
   * Initial values of every hidden-state block's states, keyed by state name
   * (`${key}_h{i}`, `NNBlockConfig.hiddenStates`): the sidecar's `h0`, 0 for
   * an untrained block. Not addressable (not fittable) for now.
   */
  nnHiddenInitials: SvelteMap<string, number> = new SvelteMap();
  /** Terms in composition order — see {@link Term}. */
  terms: SvelteMap<string, Term> = new SvelteMap();
  /** Events in declaration order, see {@link ModelEvent}. */
  events: SvelteMap<string, ModelEvent> = new SvelteMap();
  /**
   * Model-specific unit kinds with no entry in the shared registry (e.g.
   * `OD600`), serialised as `.mxl.json` `model.units`. Declare one before any
   * unit uses it — unit validation rejects undeclared kinds.
   */
  customUnits: SvelteMap<string, CustomUnit> = new SvelteMap();

  /**
   * Builder-specific intermediate computations, beyond assignments, that must
   * be evaluated (and may be exposed as derived quantities). Insertion order is
   * preserved for tie-breaking; topological order is resolved separately.
   */
  protected abstract extraIntermediates(): Map<string, IntermediateDef>;

  /**
   * Intermediates that must be numbers even in a model with arrays (mxl-schemas
   * ADR 0015), e.g. reaction rates. Readouts and right-hand sides always are.
   */
  protected scalarIntermediates(): Set<string> {
    return new Set();
  }

  /**
   * Readouts — report-only quantities computed after simulation finishes,
   * never available to {@link dxdtExpr}/{@link extraIntermediates} or any
   * other readout that sorts before them (mxlweb-core issue #6). Default
   * empty: only {@link KineticModelBuilder} and {@link OdeModelBuilder}
   * carry an actual `readouts` map (and `addReadout`/`updateReadout`/
   * `removeReadout`) — `SteadyStateModelBuilder` has no such map or methods
   * at all, matching its `.mxl.json` schema, which has no `readouts` key.
   * Concrete (not abstract) so `SteadyStateModelBuilder` needs no override.
   */
  protected extraReadouts(): Map<string, IntermediateDef> {
    return new Map();
  }

  /**
   * The *mechanistic* dx/dt expression for a single state variable — never
   * includes any NN block's contribution. `lower()` composes every
   * targeting block on top of this afterward, via {@link composeNNBlocks}
   * — see `NNBlockConfig.mechanism`'s doc comment for why that composition
   * can't happen inside `dxdtExpr` itself (a multiplicative block can't be
   * expressed as one more stoichiometric reaction term the way an additive
   * `KineticModelBuilder` block used to be, so both mechanisms, for both
   * builders, need the same shared post-`dxdtExpr` stage).
   */
  protected abstract dxdtExpr(varName: string): Base;

  /**
   * Builder-specific wiring for a freshly-added NN block's output
   * expressions. Default no-op: neither `KineticModelBuilder` nor
   * `OdeModelBuilder` needs any stored wiring — `composeNNBlocks`/
   * `composeReactionNNBlocks` handle every block uniformly at `lower()`/
   * `extraIntermediates()` time instead (this used to have
   * `KineticModelBuilder` add one ordinary reaction per output; retired
   * once a multiplicative block made that impossible to keep doing
   * consistently — see `NNBlockConfig.mechanism`'s doc comment).
   * `SteadyStateModelBuilder` overrides this to throw instead (no dx/dt for
   * a correction term to feed into); `OdeModelBuilder` overrides it to
   * throw only for a `targetKind: "reaction"` block (no reactions to
   * correct there either, but `"variable"` is fine). `config` is passed
   * (unused by the default no-op) so those overrides can inspect
   * `targetKind` without `addNNBlock` needing a separate validation hook.
   */
  protected wireNNBlockOutputs(_config: NNBlockConfig): void {}
  /** Inverse of {@link wireNNBlockOutputs}, called by {@link removeNNBlock}. Default no-op for the same reason. */
  protected unwireNNBlockOutputs(): void {}

  /**
   * Throws unless `term`'s target exists. The base class knows variables
   * only; `KineticModelBuilder` adds reactions, `SteadyStateModelBuilder`
   * rejects every term (no dynamics to rewrite).
   */
  protected checkTermTarget(key: string, term: Term): void {
    if (term.targetKind !== "variable") {
      throw new Error(
        `addTerm: "${key}" targets a reaction, but this model has no reactions`,
      );
    }
    if (!this.variables.has(term.target)) {
      throw new Error(
        `addTerm: "${key}" targets unknown variable "${term.target}"`,
      );
    }
  }

  /** Render the model's equations as LaTeX (formulation-specific). */
  abstract buildTex(): string;

  /** A deep copy of the builder, preserving its concrete type. */
  abstract clone(): ModelBuilderBase;

  /** The `.mxl.json` discriminator for this formulation. */
  protected abstract mxlKind(): MxlKind;

  /** Build the formulation-specific `model` section of the `.mxl.json` document. */
  protected abstract mxlModel(): Record<string, Record<string, MxlEntity>>;

  // Custom units
  /**
   * Declare a custom unit kind usable in any unit of this model. Its id must
   * be a valid identifier and must not shadow a registry kind.
   */
  addCustomUnit(id: string, unit: CustomUnit = {}) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(id)) {
      throw new Error(`invalid custom unit id "${id}"`);
    }
    if (unitKind(id) !== undefined) {
      throw new Error(
        `custom unit "${id}" would shadow the registry unit of the same id`,
      );
    }
    this.customUnits.set(id, unit);
    return this;
  }
  /** Remove a custom unit kind; throws while any unit in the model still uses it. */
  removeCustomUnit(id: string) {
    for (const [owner, unit] of this.allUnits()) {
      if (unit.kinds().has(id)) {
        throw new Error(
          `custom unit "${id}" is still used by the unit of "${owner}"`,
        );
      }
    }
    this.customUnits.delete(id);
    return this;
  }

  /** Every `[ownerId, unit]` set anywhere in the model. Subclasses add their own entity kinds. */
  protected *allUnits(): Generator<[string, Unit]> {
    for (const map of [this.variables, this.parameters, this.assignments]) {
      for (const [id, e] of map) {
        if (e.unit !== undefined) yield [id, e.unit];
      }
    }
    for (const [id, def] of this.extraReadouts()) {
      if (def.unit !== undefined) yield [id, def.unit];
    }
    for (const [id, term] of this.terms) {
      if (term.unit !== undefined) yield [id, term.unit];
    }
  }

  /** Normalise an `add*`/`update*` argument: parse a string unit, validate a `Unit` against the registry and {@link customUnits}. */
  protected withUnit<T extends { unit?: Unit }>(value: WithUnitInput<T>): T {
    const { unit, ...rest } = value;
    if (unit === undefined) return rest as unknown as T;
    const resolved =
      typeof unit === "string"
        ? parseUnit(unit, this.customUnits)
        : unit.validate(this.customUnits);
    return { ...rest, unit: resolved } as unknown as T;
  }

  // Variables
  addVariable(key: string, value: WithUnitInput<Variable>) {
    if (key === "time") throw new Error('"time" is a reserved identifier');
    this.variables.set(key, this.withUnit(value));
    return this;
  }
  updateVariable(key: string, value: WithUnitInput<Variable>) {
    this.variables.set(key, this.withUnit(value));
    return this;
  }
  /** Also removes the terms targeting the variable, like MxlPy. */
  removeVariable(key: string) {
    this.variables.delete(key);
    this.removeTermsTargeting(key, "variable");
    return this;
  }

  /** Drop every term targeting `target` — its target is gone. */
  protected removeTermsTargeting(
    target: string,
    kind: "variable" | "reaction",
  ): void {
    for (const [key, term] of this.terms) {
      if (term.target === target && term.targetKind === kind) {
        this.terms.delete(key);
      }
    }
  }

  /**
   * Every id already in use: entities, reactions, readouts, terms, hidden
   * states and block contributions. New terms and blocks must not reuse one,
   * since their generated outputs share one namespace with them.
   */
  protected takenIds(): Set<string> {
    return new Set([
      "time",
      ...this.variables.keys(),
      ...this.parameters.keys(),
      ...this.assignments.keys(),
      ...this.extraIntermediates().keys(),
      ...this.extraReadouts().keys(),
      ...this.terms.keys(),
      ...this.events.keys(),
      ...this.data.keys(),
      ...this.getHiddenStateNames(),
      ...[...this.nnBlocks].flatMap(([key, config]) =>
        config.targets.map((target) => `${key}_${target}`),
      ),
    ]);
  }

  // Parameters
  addParameter(key: string, value: WithUnitInput<Parameter>) {
    if (key === "time") throw new Error('"time" is a reserved identifier');
    this.parameters.set(key, this.withUnit(value));
    return this;
  }
  updateParameter(key: string, value: WithUnitInput<Parameter>) {
    this.parameters.set(key, this.withUnit(value));
    return this;
  }
  removeParameter(key: string) {
    this.parameters.delete(key);
    return this;
  }

  // Data
  addData(key: string, value: WithUnitInput<DataSet>) {
    if (key === "time") throw new Error('"time" is a reserved identifier');
    this.data.set(key, this.withUnit(value));
    return this;
  }
  updateData(key: string, value: WithUnitInput<DataSet>) {
    this.data.set(key, this.withUnit(value));
    return this;
  }
  removeData(key: string) {
    this.data.delete(key);
    return this;
  }

  /** `expr` with every data subtree folded to its number (see {@link foldData}); `where` names the owner in errors. */
  protected foldData(expr: Base, where: string): Base {
    return foldData(expr, this.data, `"${where}"`);
  }

  // Assignments
  addAssignment(key: string, assignment: WithUnitInput<Assign>) {
    if (key === "time") throw new Error('"time" is a reserved identifier');
    this.assignments.set(key, this.withUnit(assignment));
    return this;
  }
  updateAssignment(key: string, assignment: WithUnitInput<Assign>) {
    this.assignments.set(key, this.withUnit(assignment));
    return this;
  }
  removeAssignment(key: string) {
    this.assignments.delete(key);
    return this;
  }

  // NN blocks (ADR 0005 §2.1/§2.1.3; mxl-schemas nn_blocks v2)
  /**
   * Generates the block's architecture via `buildNNBlock` (Glorot-
   * initialized from `config.seed`), stores every resulting weight/bias in
   * {@link nnWeights} (never `parameters`), adds the block's own `scale` as
   * an ordinary `Parameter`, records `config` for later re-editing, and
   * wires the outputs in via the builder-specific hook.
   *
   * `trainedWeights`, when given, overrides the freshly Glorot-initialized
   * values with already-trained ones (e.g. loaded from a `.mxl.json`'s
   * `weights_ref` sidecar) — its key set must exactly match the
   * architecture's generated weight names, since `buildNNBlock` is still
   * run first (unconditionally) to determine that expected shape and to
   * build the block's output expressions either way.
   */
  addNNBlock(
    key: string,
    config: NNBlockConfig,
    trainedWeights?: Map<string, number>,
    h0?: number[],
  ) {
    if (key === "time") throw new Error('"time" is a reserved identifier');
    checkNNBlockConfig(key, config);
    // Only the generated shape is needed here now: `wireNNBlockOutputs` no
    // longer takes the generated output expressions (composeNNBlocks
    // regenerates them fresh at lower() time instead — NNBlockConfig.
    // mechanism's doc comment), so there's nothing left to build for
    // `wireNNBlockOutputs` to consume, only for it to run as a
    // builder-specific validation hook (SteadyStateModelBuilder's throw).
    const { weights, scale } = buildNNBlock(nnBlockSpec(key, config));
    if (trainedWeights !== undefined) {
      const expected = new Set(weights.keys());
      const provided = new Set(trainedWeights.keys());
      const mismatched =
        expected.size !== provided.size ||
        ![...expected].every((name) => provided.has(name));
      if (mismatched) {
        throw new Error(
          `addNNBlock: trained weights for "${key}" don't match its architecture`,
        );
      }
    }
    const states = hiddenStateNames(key, config.hiddenStates);
    const taken = this.takenIds();
    const clash = [
      ...states,
      ...config.targets.map((target) => `${key}_${target}`),
    ].filter((id) => taken.has(id));
    if (clash.length > 0) {
      throw new Error(
        `addNNBlock: "${key}" would generate ids that are already taken: ${clash.join(", ")}`,
      );
    }
    if (h0 !== undefined && h0.length !== states.length) {
      throw new Error(
        `addNNBlock: "${key}" has ${states.length} hidden states but ${h0.length} initial values`,
      );
    }
    // Wire first, mutate second: SteadyStateModelBuilder's override throws
    // (no dx/dt for a correction term to feed into) — calling it before
    // touching `nnWeights`/`parameters`/`nnBlocks` means that throw leaves
    // the builder completely untouched instead of half-mutated.
    this.wireNNBlockOutputs(config);
    for (const [name, value] of trainedWeights ?? weights) {
      this.nnWeights.set(name, value);
    }
    states.forEach((h, i) => this.nnHiddenInitials.set(h, h0?.[i] ?? 0));
    if (scale !== undefined) this.addParameter(`${key}_scale`, scale);
    this.nnBlocks.set(key, config);
    return this;
  }
  /**
   * Re-architects an existing block — equivalent to remove-then-add, so
   * existing weight values are discarded and freshly Glorot-initialized
   * rather than preserved (a changed layer stack/input count generally
   * changes which weight even corresponds to which, so there's nothing
   * meaningful to carry over).
   */
  updateNNBlock(key: string, config: NNBlockConfig) {
    // Validate first, so an invalid config leaves the old block in place.
    checkNNBlockConfig(key, config);
    this.removeNNBlock(key);
    return this.addNNBlock(key, config);
  }
  removeNNBlock(key: string) {
    const config = this.nnBlocks.get(key);
    if (!config) return this;
    this.unwireNNBlockOutputs();
    for (const name of this.nnWeights.keys()) {
      if (isNNBlockOwnedWeightName(name, key)) {
        this.nnWeights.delete(name);
      }
    }
    for (const h of hiddenStateNames(key, config.hiddenStates)) {
      this.nnHiddenInitials.delete(h);
    }
    this.removeParameter(`${key}_scale`);
    this.nnBlocks.delete(key);
    return this;
  }

  /** Every hidden state of every block, in block order — appended to the state vector after the variables. */
  getHiddenStateNames(): string[] {
    return [...this.nnBlocks].flatMap(([key, config]) =>
      hiddenStateNames(key, config.hiddenStates),
    );
  }

  // Terms (mxl-schemas 0.5)
  addTerm(key: string, term: WithUnitInput<Term>) {
    if (this.takenIds().has(key)) {
      throw new Error(`addTerm: "${key}" is already taken`);
    }
    const t = this.withUnit(term);
    this.checkTermTarget(key, t);
    this.terms.set(key, t);
    return this;
  }
  /** Replaces an existing term in place, keeping its position in the composition order. */
  updateTerm(key: string, term: WithUnitInput<Term>) {
    if (!this.terms.has(key)) {
      throw new Error(`updateTerm: no term "${key}"`);
    }
    const t = this.withUnit(term);
    this.checkTermTarget(key, t);
    this.terms.set(key, t);
    return this;
  }
  removeTerm(key: string) {
    this.terms.delete(key);
    return this;
  }

  // Events
  /** Its targets and the names it reads are checked when the model is lowered. */
  addEvent(key: string, event: ModelEvent) {
    if (this.takenIds().has(key)) {
      throw new Error(`addEvent: "${key}" is already taken`);
    }
    this.setEvent(key, event);
    return this;
  }
  /** Replaces an existing event in place, keeping its position in the order. */
  updateEvent(key: string, event: ModelEvent) {
    if (!this.events.has(key)) {
      throw new Error(`updateEvent: no event "${key}"`);
    }
    this.setEvent(key, event);
    return this;
  }
  removeEvent(key: string) {
    this.events.delete(key);
    return this;
  }

  protected setEvent(key: string, event: ModelEvent): void {
    const { delay } = event;
    if (typeof delay === "number" && !(delay >= 0 && Number.isFinite(delay))) {
      throw new Error(
        `Event "${key}": the delay must be finite and not negative, got ${delay}`,
      );
    }
    this.events.set(key, event);
  }

  /** Each event in LaTeX (math mode), for a table: when it fires with its settings, and its assignments. */
  eventTex(): EventTex[] {
    const texNames = this.texNames();
    const tex = (v: number | Base) => asBase(v).toTex(texNames);
    return [...this.events].map(([id, ev]) => {
      const when =
        (ev.direction ?? "both") === "both"
          ? `${tex(ev.trigger)} \\text{ changes its sign}`
          : `${tex(eventCondition(ev))} \\text{ becomes true}`;
      const notes = [
        ev.once ? "\\text{only once}" : undefined,
        ev.fireAtInitialTime ? "\\text{also at the start}" : undefined,
        ev.delay ? `\\text{after a delay of } ${tex(ev.delay)}` : undefined,
        ev.valuesAt === "execution"
          ? "\\text{values computed at the execution}"
          : undefined,
        ev.persistentTrigger === false
          ? "\\text{cancelled if it turns false}"
          : undefined,
        ev.priority === undefined
          ? undefined
          : `\\text{priority } ${tex(ev.priority)}`,
      ].filter((n) => n !== undefined);
      return {
        id,
        name: ev.displayName ?? id,
        when: [when, ...notes].join(",\\ "),
        assignments: Object.entries(ev.assignments).map(
          ([k, v]) => `${new Name(k).toTex(texNames)} \\leftarrow ${tex(v)}`,
        ),
      };
    });
  }

  /**
   * The events as a LaTeX `align*` block (empty without any), apart from
   * {@link buildTex}'s equations: when each one fires, then its assignments.
   */
  buildTexEvents(): string {
    const rows = this.eventTex().flatMap(({ name, when, assignments }) => {
      const title = name.replace(/[\\^~]/g, " ").replace(/[{}$&#_%]/g, "\\$&");
      return [
        `\\text{${title}: } & \\text{when } ${when}`,
        ...assignments.map((a) => `& ${a}`),
      ];
    });
    if (rows.length === 0) return "";
    return `\\begin{align*}\n  ${rows.join(" \\\\\n  ")}\n\\end{align*}`;
  }

  /** The LaTeX names of the model's ids that have one. */
  protected texNames(): Map<string, string> {
    const named = [
      ...this.variables,
      ...this.parameters,
      ...this.assignments,
      ...this.data,
    ];
    return new Map(
      named.flatMap(([id, { texName }]) => (texName ? [[id, texName]] : [])),
    );
  }

  /** The parameters events assign, sorted: a run's sensitivities need their directions. */
  eventParameters(): string[] {
    const variables = new Set(this.getNames());
    const targets = [...this.events.values()].flatMap((e) =>
      Object.keys(e.assignments),
    );
    return [...new Set(targets)].filter((k) => !variables.has(k)).sort();
  }

  /** The events over the model's ids with data folded; throws for one that names something the model doesn't have. */
  lowerEvents(): EventIR[] {
    const targets = new Set([
      ...this.getNames(),
      ...this.getAllAddressableNames(),
    ]);
    const derived = new Set([
      ...this.intermediateDefs().keys(),
      ...this.allReadouts().keys(),
    ]);
    return [...this.events].map(([name, event]) => {
      const ev = mapEvent(lowerEvent(name, event), (e) =>
        this.foldData(e, name),
      );
      for (const target of ev.targets) {
        if (derived.has(target) || !targets.has(target)) {
          throw new Error(
            `Event "${name}" assigns "${target}", which is ${derived.has(target) ? "a derived value" : "not a variable or parameter of the model"}`,
          );
        }
      }
      for (const expr of eventExprs(ev)) {
        for (const s of expr.getSymbols(new Set())) {
          if (
            s !== "time" &&
            !targets.has(s) &&
            !derived.has(s) &&
            !this.data.has(s)
          ) {
            throw new Error(`Event "${name}" reads unknown name "${s}"`);
          }
        }
      }
      return ev;
    });
  }

  /**
   * Every NN block's own `scale` parameter name (ADR 0005 §2.1.3) — a block
   * is authored/resized as one unit in its own UI, never expanded into
   * individual parameter-table rows, fit checkboxes, scan-target options, or
   * sliders, and `scale` is no exception even though (unlike weights/biases)
   * it does remain an ordinary `Parameter`. Every mxl-web surface that lists
   * `parameters` for one of those purposes must exclude this set rather than
   * reimplementing the naming-convention match itself.
   */
  nnBlockScaleParameterNames(): Set<string> {
    return new Set(
      [...this.nnBlocks]
        .filter(([, config]) => config.scale !== undefined)
        .map(([key]) => `${key}_scale`),
    );
  }

  /** Every current {@link nnWeights} name generated by NN block `key` — a thin, memoized-nothing convenience over {@link isNNBlockOwnedWeightName} for callers (e.g. `Fit.svelte`) that need a trained block's full fittable weight set. */
  nnBlockWeightNames(key: string): Set<string> {
    const owned = new Set<string>();
    for (const name of this.nnWeights.keys()) {
      if (isNNBlockOwnedWeightName(name, key)) owned.add(name);
    }
    return owned;
  }

  /**
   * Every `Name`-addressable numeric symbol, in the exact order `lower()`
   * uses for `ModelIR.parNames` — `parameters` first, then `nnWeights`.
   * Unlike {@link getParameterNames} (kinetic parameters + every block's
   * `scale`, the UI-facing set), this is the full flat array layout the
   * WAT/adjoint backends compile against (`modelIr.ts`), so a caller
   * building a fit session's `pars`/`fitIdx` (e.g. `Fit.svelte`) must index
   * against *this*, not `getParameterNames()`, once any block has weights.
   */
  getAllAddressableNames(): string[] {
    return [...this.parameters.keys(), ...this.nnWeights.keys()];
  }
  /** Values matching {@link getAllAddressableNames}, same order. */
  resolveAllAddressableValues(): number[] {
    return [
      ...[...this.parameters.values()].map((p) => p.value),
      ...this.nnWeights.values(),
    ];
  }

  /**
   * Abbreviated LaTeX for one NN block's contribution to a `buildTex()` row
   * — deliberately not the fully expanded expression tree. A 6×64 block
   * (ADR 0005 §2.1's own cited scale) prints ~20,800 nested `\max`/`\ln`
   * terms, which is unreadable regardless of whether it parses, and isn't
   * how the UDE/Neural-ODE literature notates this term anyway: standard
   * practice (e.g. Rackauckas et al., "Universal Differential Equations for
   * Scientific Machine Learning") writes the mechanistic/learned split as
   * `f(x,p,t) + NN(x,θ)` — one labeled function of the state, not its
   * internals. A block's inputs are always every state variable (no
   * per-block input picker), so `\vec{x}` is exactly accurate, not a
   * simplification. The leading `s_{block} \cdot` mirrors the block's own
   * generated expression (`buildNNBlock` multiplies every output by
   * `${key}_scale`) — showing it here is the whole point of exposing the
   * scale as a trainable, user-facing knob rather than baking it silently
   * into the network.
   */
  protected nnBlockTexTerm(blockKey: string, targetIdx = 0): string {
    const escaped = texEscape(blockKey);
    const config = this.nnBlocks.get(blockKey);
    if (config?.hiddenStates === undefined) {
      return `s_{${escaped}} \\cdot NN_{${escaped}}(\\vec{x})`;
    }
    // Hidden-state blocks: the readout, not the network (its own row is
    // `hiddenStateTexRows`).
    const readout = `(W_{${escaped}} \\vec{h}_{${escaped}})_{${targetIdx}}`;
    return config.scale === undefined
      ? readout
      : `s_{${escaped}} \\cdot ${readout}`;
  }

  /** One `dh/dt = NN(x, h)` row per hidden-state block, for `buildTex`. */
  protected hiddenStateTexRows(): string[] {
    return [...this.nnBlocks]
      .filter(([, config]) => config.hiddenStates !== undefined)
      .map(([key]) => {
        const escaped = texEscape(key);
        return `\\frac{d \\vec{h}_{${escaped}}}{dt} &= NN_{${escaped}}(\\vec{x}, \\vec{h}_{${escaped}})`;
      });
  }

  /**
   * Assembles one variable's already-rendered mechanistic tex with every
   * targeting block's contribution, folded sequentially in the same
   * insertion order as `composeNNBlocks` (`NNBlockConfig.mechanism`'s doc
   * comment on why sequential threading, not the old enum's type-grouped
   * ordering, is what generalizes to an arbitrary mechanism). Each step
   * renders `config.mechanism.toTex` with `ode` bound to the running tex so
   * far and `nde` bound to that block's abbreviated term
   * (`nnBlockTexTerm`) — reusing `Base.toTex`'s existing symbol-substitution
   * contract rather than hand-formatting per mechanism shape, so this
   * renders any legal `mechanism`, not just the three presets.
   *
   * Both substitutions are unconditionally parenthesized. `Base.toTex`
   * decides per-child parenthesization (e.g. `Mul`'s "wrap this child if
   * it's an `Add`") by inspecting the *AST* before substitution — but `ode`
   * and `nde` are plain `Name` leaves there, never `instanceof Add`, no
   * matter how compound the string substituted in for them turns out to
   * be. Skipping the parens would render `k \cdot x` embedded under a
   * `Mul` mechanism correctly only by coincidence (multiplication is
   * associative); for a mechanism mixing precedences — a future
   * subtraction-shaped one, say — it would be silently wrong. This drops
   * the old enum-based version's "omit a redundant `0 +` prefix for a
   * pure-NODE variable" cosmetic, which relied on structurally recognizing
   * "no mechanistic term, no product factor" — not something an arbitrary
   * `mechanism` can be classified into any more (same reasoning as
   * `composeNNBlocks`'s move to sequential threading).
   */
  protected composeNNBlockTex(
    varName: string,
    mechanisticTex: string,
    texNames: Map<string, string> = new Map(),
  ): string {
    return this.composeNNBlockTexByKind(
      varName,
      mechanisticTex,
      "variable",
      texNames,
    );
  }

  /**
   * {@link composeNNBlockTex}'s sibling for a reaction's rate-law tex,
   * called from `KineticModelBuilder.buildTex` with a reaction's own key
   * instead of a variable's — the two are identical except which
   * `targetKind` of block they fold in, since a reaction-mode block's
   * `targets` names reactions rather than variables (`NNBlockConfig.
   * targetKind`'s doc comment).
   */
  protected composeReactionNNBlockTex(
    rxnName: string,
    mechanisticTex: string,
    texNames: Map<string, string> = new Map(),
  ): string {
    return this.composeNNBlockTexByKind(
      rxnName,
      mechanisticTex,
      "reaction",
      texNames,
    );
  }

  private composeNNBlockTexByKind(
    targetName: string,
    mechanisticTex: string,
    kind: "variable" | "reaction",
    texNames: Map<string, string>,
  ): string {
    // Same order as composeNNBlocksByKind: terms, then blocks.
    const steps: { mechanism: Base; nde: string }[] = [];
    for (const term of this.terms.values()) {
      if (term.targetKind !== kind || term.target !== targetName) continue;
      steps.push({
        mechanism: term.mechanism,
        nde: term.fn.toTex(texNames),
      });
    }
    for (const [key, config] of this.nnBlocks) {
      if (config.targetKind !== kind) continue;
      const idx = config.targets.indexOf(targetName);
      if (idx < 0) continue;
      steps.push({
        mechanism: config.mechanism,
        nde: this.nnBlockTexTerm(key, idx),
      });
    }

    let running = mechanisticTex;
    for (const { mechanism, nde } of steps) {
      running = mechanism.toTex(
        new Map([
          ["ode", `(${running})`],
          ["nde", `(${nde})`],
        ]),
      );
    }
    return running;
  }

  /**
   * Composes every NN block's contribution onto the purely-mechanistic
   * dx/dt `dxdtExpr` computed per variable — shared between both builders
   * (`lower()` calls this once, after building the mechanistic map) since
   * neither has a way to express an arbitrary `mechanism` as one more
   * reaction/stoichiometry term (`NNBlockConfig.mechanism`'s doc comment).
   *
   * When a variable has multiple blocks targeting it — the common case, not
   * an edge case, since every block targets every variable and there's no
   * per-block picker — they compose *sequentially in insertion order*: the
   * first block's `mechanism` takes the purely mechanistic `dxdtExpr` as
   * `ode`; each later block's `mechanism` takes the *previous* block's
   * already-composed result as its `ode`. This is a deliberate departure
   * from the pre-v2 enum's order-independent "all multiplicative first,
   * then additive" grouping: that grouping only worked because the enum had
   * exactly three known algebraic categories to sort blocks into, and
   * there's no way to classify an arbitrary `mechanism` expression that
   * way. Sequential threading is the simplest generalization that's
   * well-defined for *any* mechanism, and is provably equivalent to the old
   * grouping for a same-typed sequence of blocks — but for a mix of
   * multiplicative- and additive-shaped mechanisms, block order is now
   * numerically significant in a way it wasn't before.
   *
   * `Name` substitution (`substituteName`) instantiates each `mechanism`'s
   * `ode`/`nde` placeholders — see mxl-schemas' `nnBlock.mechanism` for the
   * schema-level contract this implements.
   *
   * Recomputes every block's output expressions fresh on every call rather
   * than cached: the expression *shape* is a pure function of each block's
   * config (weight/bias `Name` references, not their current values —
   * those live in `this.nnWeights` and are what fitting actually mutates),
   * so regenerating is correct, and only runs on structural edits/compiles
   * via `lower()`, not per fit-iteration or per value edit (see ADR 0005
   * §2.2's note on `buildModelWat`'s structure-only dependency) — fine for
   * the handful of blocks a model realistically has, not optimized further
   * for now.
   */
  protected composeNNBlocks(mechanistic: Map<string, Base>): Map<string, Base> {
    return this.composeNNBlocksByKind(mechanistic, "variable");
  }

  /**
   * {@link composeNNBlocks}'s sibling for reaction rate laws, called from
   * `KineticModelBuilder.extraIntermediates` with each reaction's own `fn`
   * instead of `dxdtExpr`'s per-variable map — a reaction-mode block's
   * `targets` names reactions rather than variables (`NNBlockConfig.
   * targetKind`'s doc comment), so the corrected rate becomes the
   * reaction's intermediate value and flows through `dxdtExpr`'s existing,
   * unchanged stoichiometry sum unmodified.
   */
  protected composeReactionNNBlocks(
    reactionFns: Map<string, Base>,
  ): Map<string, Base> {
    return this.composeNNBlocksByKind(reactionFns, "reaction");
  }

  private composeNNBlocksByKind(
    mechanistic: Map<string, Base>,
    kind: "variable" | "reaction",
    contributions?: Map<string, Base>,
  ): Map<string, Base> {
    // Per target, every term first (insertion order), then every block.
    type Step = { name: string; nde: Base; mechanism: Base };
    const steps = new Map<string, Step[]>();
    const push = (target: string, step: Step) => {
      const existing = steps.get(target);
      if (existing) existing.push(step);
      else steps.set(target, [step]);
    };
    for (const [key, term] of this.terms) {
      if (term.targetKind !== kind) continue;
      push(term.target, { name: key, nde: term.fn, mechanism: term.mechanism });
    }
    for (const [key, config] of this.nnBlocks) {
      if (config.targetKind !== kind) continue;
      const { outputs } = buildNNBlock(nnBlockSpec(key, config));
      outputs.forEach((output, i) => {
        const target = config.targets[i];
        push(target, {
          name: `${key}_${target}`,
          nde: output,
          mechanism: config.mechanism,
        });
      });
    }
    if (steps.size === 0) return mechanistic;

    const composed = new Map<string, Base>();
    for (const [name, expr] of mechanistic) {
      let result = expr;
      for (const step of steps.get(name) ?? []) {
        const next = substituteName(
          substituteName(step.mechanism, "ode", result),
          "nde",
          step.nde,
        );
        contributions?.set(step.name, new Minus([next, result]));
        result = next;
      }
      composed.set(name, result);
    }
    return composed;
  }

  /**
   * Raw (uncorrected) reaction rate laws — the `ode` a reaction-targeted
   * term or block first composes onto. Empty for builders without reactions.
   */
  protected rawReactionFns(): Map<string, Base> {
    return new Map();
  }

  /**
   * Every term's and block target's contribution `mechanism(prev, nde) −
   * prev` (mxl-schemas 0.5), as report-only outputs: a term's is named after
   * the term, a block's `${block}_${target}` (MxlPy's naming).
   */
  private contributionReadouts(): Map<string, IntermediateDef> {
    if (this.terms.size === 0 && this.nnBlocks.size === 0) return new Map();
    const contributions = new Map<string, Base>();
    this.composeNNBlocksByKind(
      this.rawReactionFns(),
      "reaction",
      contributions,
    );
    this.composeNNBlocksByKind(
      new Map([...this.variables.keys()].map((k) => [k, this.dxdtExpr(k)])),
      "variable",
      contributions,
    );
    return new Map(
      [...contributions].map(([name, fn]) => {
        const term = this.terms.get(name);
        return [
          name,
          {
            fn,
            ...(term?.unit !== undefined ? { unit: term.unit } : {}),
            ...(term?.displayName !== undefined
              ? { displayName: term.displayName }
              : {}),
            ...(term?.texName !== undefined ? { texName: term.texName } : {}),
          },
        ];
      }),
    );
  }

  /** {@link extraReadouts} plus the term/block contributions: every report-only output. */
  private allReadouts(): Map<string, IntermediateDef> {
    return new Map([...this.extraReadouts(), ...this.contributionReadouts()]);
  }

  private intermediateDefs(): Map<string, IntermediateDef> {
    return new Map<string, IntermediateDef>([
      ...this.assignments.entries(),
      ...this.extraIntermediates().entries(),
    ]);
  }

  /** {@link intermediateDefs} with data folded: the form every numeric consumer uses. */
  private foldedIntermediateDefs(): Map<string, IntermediateDef> {
    const defs = this.intermediateDefs();
    if (this.data.size === 0) return defs;
    return new Map(
      [...defs].map(([id, def]) => [
        id,
        { ...def, fn: this.foldData(def.fn, id) },
      ]),
    );
  }

  /** {@link extraReadouts} with data folded. */
  private foldedReadouts(): Map<string, IntermediateDef> {
    const defs = this.allReadouts();
    if (this.data.size === 0) return defs;
    return new Map(
      [...defs].map(([id, def]) => [
        id,
        { ...def, fn: this.foldData(def.fn, id) },
      ]),
    );
  }

  resolveInitialValues(): number[] {
    // Evaluated as JS, so through the same canonical names as every backend.
    const names = this.getCodegenNames();
    const rename = nameRenamer(names);
    const known = new Map(
      [...this.parameters.entries()].map(([k, v]) => [names.get(k)!, v.value]),
    );
    known.set("time", 0);
    for (const [id, v] of this.variables) {
      if (!(v.value instanceof Base)) known.set(names.get(id)!, v.value);
    }
    // Initial expressions may use assignments, which may use each other and
    // other variables' initial values, so settle whatever is ready repeatedly.
    let pending: Array<[string, Base]> = [
      ...[...this.assignments].map(
        ([id, a]) =>
          [names.get(id)!, rename(this.foldData(a.fn, id))] as [string, Base],
      ),
      ...[...this.variables]
        .filter(([, v]) => v.value instanceof Base)
        .map(
          ([id, v]) =>
            [names.get(id)!, rename(this.foldData(v.value as Base, id))] as [
              string,
              Base,
            ],
        ),
    ];
    // NN weights, only those read: `known` becomes each expression's arguments.
    if (this.nnWeights.size > 0) {
      const read = new Set<string>();
      for (const [, expr] of pending) expr.getSymbols(read);
      for (const [id, value] of this.nnWeights) {
        const name = names.get(id)!;
        if (read.has(name)) known.set(name, value);
      }
    }
    // With data, assignments may be arrays (mxl-schemas ADR 0015): those go
    // through the array-aware evaluator instead of generated JS.
    const arrays = new Map<string, Value>(
      [...this.data].map(([id, d]) => [names.get(id)!, d.values]),
    );
    const evalWithArrays = (expr: Base): Value =>
      evaluate(expr, (name) => {
        const v = known.get(name) ?? arrays.get(name);
        if (v === undefined) throw new Error(`unknown symbol "${name}"`);
        return v;
      });
    while (pending.length > 0) {
      const waiting = pending.filter(([name, expr]) => {
        const ready = [...expr.getSymbols(new Set())].every(
          (s) => known.has(s) || arrays.has(s),
        );
        if (ready) {
          if (arrays.size === 0) {
            known.set(name, evalInitialAssignment(expr, known));
          } else {
            const value = evalWithArrays(expr);
            if (typeof value === "number") known.set(name, value);
            else arrays.set(name, value);
          }
        }
        return !ready;
      });
      if (waiting.length === pending.length) break;
      pending = waiting;
    }
    return [
      ...[...this.variables.keys()].map((id) => {
        const value = known.get(names.get(id)!);
        if (value === undefined) {
          throw new Error(`Can't resolve the initial value of "${id}"`);
        }
        return value;
      }),
      ...this.getHiddenStateNames().map(
        (h) => this.nnHiddenInitials.get(h) ?? 0,
      ),
    ];
  }

  /**
   * Shared worklist topological sort: sweep `toSort` repeatedly, settling
   * each element once its `args` are all already in `available` (adding its
   * own name to `available` in turn). Throws if a sweep settles nothing while
   * elements remain — an unknown symbol or a dependency cycle — rather than
   * dropping them, since every backend would otherwise silently miscompute
   * (WAT has no runtime check for an undefined symbol). `available` is
   * mutated in place.
   */
  private static topoSort(
    available: Set<string>,
    toSort: Array<{ k: string; args: Set<string> }>,
  ): string[] {
    const order: string[] = [];
    let remaining = toSort;
    while (remaining.length > 0) {
      const stuck: typeof remaining = [];
      for (const el of remaining) {
        if (el.args.isSubsetOf(available)) {
          available.add(el.k);
          order.push(el.k);
        } else {
          stuck.push(el);
        }
      }
      if (stuck.length === remaining.length) {
        const details = stuck
          .map(({ k, args }) => {
            const missing = [...args].filter((a) => !available.has(a));
            return `${k} (needs ${missing.join(", ")})`;
          })
          .join("; ");
        throw new Error(
          `Unresolvable dependencies (unknown symbol or cycle): ${details}`,
        );
      }
      remaining = stuck;
    }
    return order;
  }

  // Topologically order the intermediates so each only depends on already
  // available symbols (time, parameters, variables, earlier intermediates).
  sortDependencies(): string[] {
    const available: Set<string> = new Set([
      "time",
      ...this.parameters.keys(),
      ...this.variables.keys(),
      // A reaction-mode NN block's mechanism is composed onto its
      // reaction's `fn` *before* this runs (KineticModelBuilder.
      // extraIntermediates), so that reaction's dependency set can
      // legitimately include generated weight/bias names — addressable via
      // nnWeights (NNBlockConfig.targetKind's doc comment), never ordinary
      // `parameters`, so they'd otherwise never resolve and topoSort would
      // throw.
      ...this.nnWeights.keys(),
      ...this.getHiddenStateNames(),
      // Arrays over variables or parameters keep their data (ADR 0015).
      ...this.data.keys(),
    ]);
    const toSort = [...this.foldedIntermediateDefs().entries()].map(
      ([key, val]) => ({
        k: key,
        args: val.fn.getSymbols(new Set()),
      }),
    );
    return ModelBuilderBase.topoSort(available, toSort);
  }

  /**
   * Topologically order `extraReadouts()` — a readout may depend on
   * parameters, variables, any assignment/reaction (`intermediateDefs()`),
   * or another readout that sorts before it, but nothing in
   * `intermediateDefs()` may ever depend on a readout (mxlweb-core issue
   * #6): that direction simply isn't in `available` here. Empty for a
   * builder with no `extraReadouts()` override (`SteadyStateModelBuilder`).
   */
  sortReadoutDependencies(): string[] {
    const available: Set<string> = new Set([
      "time",
      ...this.parameters.keys(),
      ...this.variables.keys(),
      ...this.intermediateDefs().keys(),
      ...this.nnWeights.keys(),
      ...this.getHiddenStateNames(),
      ...this.data.keys(),
    ]);
    const toSort = [...this.foldedReadouts().entries()].map(([key, val]) => ({
      k: key,
      args: val.fn.getSymbols(new Set()),
    }));
    return ModelBuilderBase.topoSort(available, toSort);
  }

  /**
   * The derived outputs a simulation can report, in evaluation order:
   * {@link sortDependencies} then {@link sortReadoutDependencies}, without the
   * array-valued intermediates (mxl-schemas ADR 0015), which are internal.
   * The order `buildJsDerived`'s `allDerived` returns them in.
   */
  derivedNames(): string[] {
    const order = [
      ...this.sortDependencies(),
      ...this.sortReadoutDependencies(),
    ];
    if (this.data.size === 0) return order;
    const defs = [
      ...this.foldedIntermediateDefs(),
      ...this.foldedReadouts(),
    ].map(([name, def]) => ({ name, expr: def.fn }));
    const arrays = arrayLengths(defs, this.dataValues());
    return order.filter((k) => !arrays.has(k));
  }

  /**
   * The conserved totals of the state (rows L with L dx/dt = 0, n_link x
   * n_y), for steady-state sensitivities: none here, {@link
   * KineticModelBuilder} derives them from its stoichiometry.
   */
  conservationLaws(): number[][] {
    return [];
  }

  /** The state vector: the variables, then every block's hidden states. */
  getNames(): Array<string> {
    return [...this.variables.keys(), ...this.getHiddenStateNames()];
  }

  getDisplayNames(): Map<string, string> {
    const names: Map<string, string> = new Map();
    for (const [id, variable] of this.variables) {
      names.set(id, variable.displayName || id);
    }
    for (const [id, parameter] of this.parameters) {
      names.set(id, parameter.displayName || id);
    }
    for (const [id, def] of this.intermediateDefs()) {
      names.set(id, def.displayName || id);
    }
    for (const [id, def] of this.allReadouts()) {
      names.set(id, def.displayName || id);
    }
    for (const h of this.getHiddenStateNames()) names.set(h, h);
    return names;
  }

  /**
   * Every id (plus every NN weight) mapped to its canonical identifier —
   * the names every code backend (JS, WAT, Python, mxlpy) emits, so they are
   * valid in each language and match the mxlpy model the builder was
   * generated from. Ids themselves stay as authored; display names travel
   * separately as metadata. Throws if two ids map to the same identifier.
   */
  protected getCodegenNames(): Map<string, string> {
    return canonicalIdentifierMap(
      [
        ...this.data.keys(),
        ...this.getDisplayNames().keys(),
        ...this.nnWeights.keys(),
      ].map((id): [string, string] => [id, id]),
    );
  }

  /** {@link lower}, renamed through {@link getCodegenNames}: what every code backend consumes. */
  protected codegenIR(): { ir: ModelIR; names: (ids: string[]) => string[] } {
    const names = this.getCodegenNames();
    return {
      ir: renameIR(this.lower(), names),
      names: (ids) => ids.map((id) => names.get(id) ?? id),
    };
  }

  getParameterNames(): string[] {
    return [...this.parameters.keys()];
  }

  resolveParameters(): number[] {
    return [...this.parameters.values()].map((p) => p.value);
  }

  /** Lower the builder to the shared IR consumed by all numeric backends. */
  lower(): ModelIR {
    const order = this.sortDependencies();
    const defs = this.foldedIntermediateDefs();
    const intermediates = order.map((name) => ({
      name,
      expr: defs.get(name)!.fn,
    }));
    const readoutOrder = this.sortReadoutDependencies();
    const readoutDefs = this.foldedReadouts();
    const readouts = readoutOrder.map((name) => ({
      name,
      expr: readoutDefs.get(name)!.fn,
    }));
    const mechanistic = new Map(
      [...this.variables.keys()].map((name) => [
        name,
        this.foldData(this.dxdtExpr(name), `d${name}/dt`),
      ]),
    );
    let dxdt = this.composeNNBlocks(mechanistic);
    for (const [key, config] of this.nnBlocks) {
      if (config.hiddenStates === undefined) continue;
      const { hiddenDerivatives } = buildNNBlock(nnBlockSpec(key, config));
      hiddenStateNames(key, config.hiddenStates).forEach((h, i) => {
        dxdt.set(h, hiddenDerivatives[i]);
      });
    }
    const initialValues = this.resolveInitialValues();
    let events = this.lowerEvents();
    // Arrays that depend on more than data (mxl-schemas ADR 0015): check the
    // rules and rewrite the array nodes for the loop-emitting backends.
    let data: Map<string, number[]> | undefined;
    if (this.data.size > 0) {
      const values = this.dataValues();
      const rhs = [...dxdt].map(([k, expr]) => ({ name: `d${k}/dt`, expr }));
      const eventDefs = events
        .flatMap(eventExprs)
        .map((expr, i) => ({ name: `__event_${i}`, expr }));
      const all = [...intermediates, ...readouts, ...rhs, ...eventDefs];
      if (
        usesArrays(
          all.map((d) => d.expr),
          values,
        )
      ) {
        arrayLengths(
          all,
          values,
          new Set([
            ...this.scalarIntermediates(),
            ...readouts.map((r) => r.name),
            ...rhs.map((r) => r.name),
            ...eventDefs.map((r) => r.name),
          ]),
        );
        const normal = normaliseArrays(
          [...intermediates, ...readouts],
          [...rhs, ...eventDefs],
          values,
        );
        const eventOutputs = normal.outputs.slice(rhs.length);
        events = events.map((ev) =>
          mapEvent(ev, () => eventOutputs.shift()!.expr),
        );
        intermediates.splice(
          0,
          intermediates.length,
          ...normal.defs.slice(0, intermediates.length),
        );
        readouts.splice(
          0,
          readouts.length,
          ...normal.defs.slice(intermediates.length),
        );
        dxdt = new Map(
          [...dxdt.keys()].map((k, i) => [k, normal.outputs[i].expr]),
        );
        data = normal.data;
      }
    }
    const varNames = this.getNames();
    return {
      varNames,
      // `parameters` first, then `nnWeights` — every WAT/adjoint `Name`
      // resolution (`modelIr.ts`) is positional against this array, and
      // `getAllAddressableNames()`/`resolveAllAddressableValues()` must
      // stay in exact lockstep with it for a caller (e.g. `Fit.svelte`)
      // building a fit session against the compiled WAT module.
      parNames: this.getAllAddressableNames(),
      paramValues: new Map<string, number>([
        ...[...this.parameters.entries()].map(
          ([k, v]) => [k, v.value] as const,
        ),
        ...this.nnWeights.entries(),
      ]),
      // Resolved here: an initial value may depend on assignments.
      initialValues: new Map(varNames.map((k, i) => [k, initialValues[i]])),
      intermediates,
      // Post-simulation-only report outputs — never folded into
      // `intermediates`/`dxdt` above, so `irToJs`/`irToWat` (the actual RHS
      // the integrator steps) never sees a readout at all. Only the
      // "selectable derived output" backends (`irToJsDerived`,
      // `irToWatDerived`, `irToPython`) read this field.
      readouts,
      dxdt,
      displayNames: this.getDisplayNames(),
      ...(data === undefined ? {} : { data }),
      ...(events.length === 0 ? {} : { events }),
    };
  }

  /** Every data set's values, by id. */
  private dataValues(): Map<string, number[]> {
    return new Map([...this.data].map(([k, d]) => [k, d.values]));
  }

  buildJs(): string {
    return irToJs(this.codegenIR().ir);
  }

  buildJsDerived(selectedDerived?: string[]): {
    allDerived: string;
    selectDerived: string;
  } {
    const { ir, names } = this.codegenIR();
    return irToJsDerived(
      ir,
      selectedDerived === undefined ? undefined : names(selectedDerived),
    );
  }

  buildPython(userParameters: string[], selectedDerived?: string[]): string {
    const { ir, names } = this.codegenIR();
    const python = irToPython(
      ir,
      names(userParameters),
      selectedDerived === undefined ? undefined : names(selectedDerived),
    );
    const events = (ir.events ?? []).map((ev) => ev.name);
    if (events.length === 0) return python;
    return `# Right-hand side only: the model's events (${events.join(", ")}) aren't included.\n${python}`;
  }

  buildWat(): string {
    return irToWat(this.codegenIR().ir);
  }

  /**
   * The adjoint RHS WAT module for the given fitted parameter names (ADR
   * 0005 §2.3.4) — call only when actually starting an `"adjoint"` fit
   * session; `wasmWorker.ts` and an `"lm"` fit never call this at all.
   */
  buildAdjointWat(thetaNames: string[]): string {
    const { ir, names } = this.codegenIR();
    return irToAdjointWat(ir, names(thetaNames));
  }

  /**
   * The forward-sensitivity augmented-system WAT module for the given fitted
   * parameter names (`modelIr.ts`'s `buildJacobianGraph`) — call only when
   * actually starting an `"lm"` fit session with a small trained NN block,
   * where an analytic Jacobian beats both finite-difference lmdif and
   * adjoint+Adam.
   */
  buildJacobianWat(thetaNames: string[], nExtra = 0): string {
    const { ir, names } = this.codegenIR();
    return irToJacobianWat(ir, names(thetaNames), nExtra);
  }

  /**
   * df/dx (n_y² outputs, column-major) as a model-shaped WAT module: the
   * `jac` of op_tree.h's `OtModel`, which taped op-tree runs need.
   */
  buildStateJacobianWat(): string {
    return irToStateJacobianWat(this.codegenIR().ir);
  }

  /**
   * WAT module computing the gradients of the derived fit targets
   * `selectedDerived` with respect to the state and to `thetaNames`
   * (`modelIr.ts`'s `buildDerivedGradGraph`) — for derived targets under
   * the `"adjoint"`/`"lm-jacobian"` fit backends (ADR 0009).
   */
  buildWatDerivedGrad(selectedDerived: string[], thetaNames: string[]): string {
    const { ir, names } = this.codegenIR();
    return irToDerivedGradWat(ir, names(selectedDerived), names(thetaNames));
  }

  /**
   * WAT module computing ∂/∂time of the derived values `selectedDerived` at
   * fixed state and parameters (`modelIr.ts`'s `irToDerivedDtWat`);
   * undefined if none of them reads time.
   */
  buildWatDerivedDt(selectedDerived: string[]): string | undefined {
    const { ir, names } = this.codegenIR();
    return irToDerivedDtWat(ir, names(selectedDerived));
  }

  /**
   * WAT module computing `values`, expressions over this model's variable and
   * parameter ids (op-tree SET value functions, `irToWatValues`).
   */
  buildWatValues(values: Base[]): string {
    const ids = this.getCodegenNames();
    const rename = nameRenamer(ids);
    return irToWatValues(this.codegenIR().ir, values.map(rename));
  }

  /**
   * The gradients of {@link buildWatValues}' `values`: per value, d/dx then
   * d/dp over every variable and parameter (op_tree.h `OtValueFn.grad`).
   */
  buildWatValuesGrad(values: Base[]): string {
    const rename = nameRenamer(this.getCodegenNames());
    return irToWatValuesGrad(this.codegenIR().ir, values.map(rename));
  }

  /**
   * The events for the C solvers, undefined without any. Every simulation, op
   * tree and fit of {@link buildWat}'s model needs them too. `gradients`:
   * with the derivatives sensitivities need.
   */
  buildWatEvents(
    options: { gradients?: boolean } = {},
  ): EventsWire | undefined {
    return irToWatEvents(this.codegenIR().ir, options);
  }

  /** WAT module computing `selectedDerived` (see ADR 0004 in the mxlweb repo). */
  buildWatDerived(selectedDerived: string[]): string {
    const { ir, names } = this.codegenIR();
    return irToWatDerived(ir, names(selectedDerived));
  }

  /**
   * Serialise the builder to a `model.ts` source file: an `initModel()` factory
   * that reconstructs this model with the same fluent `addParameter` /
   * `addVariable` / `addAssignment` (and subclass-specific) calls. Mathml
   * expressions are emitted as their constructor source via {@link Base.toTs};
   * imports are derived from the constructors each expression uses.
   */
  buildMxlweb(dataPath = "./model.data.json"): string {
    const ctors = new Set<string>();
    const collect = (expr: Base) => {
      expr.getCtors(ctors);
    };

    const chains: string[] = [];
    // Custom units before anything whose unit may reference them.
    for (const [id, u] of this.customUnits) {
      chains.push(
        `    .addCustomUnit(${JSON.stringify(id)}, ${JSON.stringify(u)})`,
      );
    }
    // Data from the sidecar (`buildDataFile`), imported below.
    for (const id of this.data.keys()) {
      const key = JSON.stringify(id);
      chains.push(`    .addData(${key}, data[${key}])`);
    }
    // NN blocks first, deliberately: addNNBlock always Glorot-reinitializes
    // its weights fresh from `seed` unless given an explicit trained-weights
    // map — passed here from `this.nnWeights`' *current* live values, so a
    // block's weights come out correct immediately rather than depending on
    // a later overwrite. `scale` still relies on the parameter loop below
    // running second: it's emitted here as only `config.scale`'s *initial*
    // value (like `seed`, not necessarily its current, possibly
    // fitting-updated one — NNBlockConfig.scale's doc comment), and
    // `addNNBlock` always adds it as an ordinary `${id}_scale` `Parameter`,
    // so the parameter loop's `.addParameter()` call for that same key
    // overwrites it back to the live value afterward.
    for (const [id, b] of this.nnBlocks) {
      const h0 =
        b.hiddenStates === undefined
          ? ""
          : `, ${JSON.stringify(hiddenStateNames(id, b.hiddenStates).map((h) => this.nnHiddenInitials.get(h) ?? 0))}`;
      chains.push(
        `    .addNNBlock(${JSON.stringify(id)}, ${this.tsNNBlock(b, collect)}, ${this.tsNNBlockWeights(id)}${h0})`,
      );
    }
    for (const [id, p] of this.parameters) {
      chains.push(
        `    .addParameter(${JSON.stringify(id)}, ${this.tsParameter(p)})`,
      );
    }
    for (const [id, v] of this.variables) {
      if (v.value instanceof Base) collect(v.value);
      chains.push(
        `    .addVariable(${JSON.stringify(id)}, ${this.tsVariable(v)})`,
      );
    }
    for (const [id, a] of this.assignments) {
      collect(a.fn);
      chains.push(
        `    .addAssignment(${JSON.stringify(id)}, ${this.tsAssign(a)})`,
      );
    }
    chains.push(...this.extraMxlwebChains(collect));
    // Terms last: their targets (variables, reactions) must exist.
    for (const [id, t] of this.terms) {
      collect(t.fn);
      collect(t.mechanism);
      const opts = this.tsFields([
        ["fn", t.fn.toTs()],
        ["target", JSON.stringify(t.target)],
        ["targetKind", JSON.stringify(t.targetKind)],
        ["mechanism", t.mechanism.toTs()],
        ["unit", t.unit?.toTs()],
        ["displayName", this.tsString(t.displayName)],
        ["texName", this.tsString(t.texName)],
      ]);
      chains.push(`    .addTerm(${JSON.stringify(id)}, ${opts})`);
    }

    for (const [id, ev] of this.events) {
      chains.push(
        `    .addEvent(${JSON.stringify(id)}, ${this.tsEvent(ev, collect)})`,
      );
    }

    const className = this.builderType;
    const coreNames =
      [...this.allUnits()].length > 0 ? `${className}, Unit` : className;
    const mathmlNames = [...ctors].sort();
    const mathmlImport =
      mathmlNames.length > 0
        ? `import {\n${mathmlNames
            .map((n) => `  ${n},`)
            .join(
              "\n",
            )}\n} from "@computational-biology-aachen/mxlweb-core/mathml";\n`
        : "";

    const dataImport =
      this.data.size > 0
        ? `import data from ${JSON.stringify(dataPath)};\n`
        : "";

    return `import { ${coreNames} } from "@computational-biology-aachen/mxlweb-core";
${mathmlImport}${dataImport}
export function initModel(): ${className} {
  return new ${className}()
${chains.join("\n")};
}
`;
  }

  /**
   * Subclass-specific fluent calls appended after parameters/variables/
   * assignments (the ODE builder's `setDifferential`, the kinetic builder's
   * `addReaction`). `collect` must be called on every emitted expression so its
   * constructors are imported. Default: none.
   */
  protected extraMxlwebChains(_collect: (expr: Base) => void): string[] {
    return [];
  }

  /**
   * Serialise the builder to the shared mxl-schemas `.mxl.json` format: a
   * version-controllable, schema-validated data file describing the model as
   * trees of math nodes (see {@link MxlJsonDocument}). The `kind` discriminator
   * and `model` section are formulation-specific ({@link mxlKind} /
   * {@link mxlModel}); everything else is the common envelope. `modelId` is
   * required (the schema mandates it); `description` is omitted when absent.
   */
  buildMxlJson(
    modelId: string,
    description?: string,
    dataRef = "model.data.json",
  ): string {
    const kind = this.mxlKind();
    const model = this.mxlModel();
    if (this.customUnits.size > 0) {
      model.units = Object.fromEntries(
        [...this.customUnits].map(([id, u]) => [id, { ...u }]),
      );
    }
    const doc: MxlJsonDocument = {
      $schema: `https://raw.githubusercontent.com/Computational-Biology-Aachen/mxl-schemas/main/v0/${kind}-model.schema.json`,
      // 0.3 adds `data_ref`; without data the document stays valid 0.2.
      // 0.4: arrays that depend on more than data (mxl-schemas ADR 0015).
      // 0.5: terms, hidden-state blocks, input/output scales (ADR 0008 §6).
      // 0.6: events (ADR 0017).
      spec_version:
        this.events.size > 0
          ? "0.6"
          : this.usesSpec05()
            ? "0.5"
            : this.data.size === 0
              ? "0.2"
              : this.hasDynamicArrays()
                ? "0.4"
                : "0.3",
      kind,
      model_id: modelId,
      ...(description !== undefined ? { description } : {}),
      ...(this.data.size > 0 ? { data_ref: dataRef } : {}),
      model,
    };
    return JSON.stringify(doc, null, 2);
  }

  /** Whether the model needs mxl-schemas 0.5: terms, or a block with hidden states or input/output scales. */
  private usesSpec05(): boolean {
    return (
      this.terms.size > 0 ||
      [...this.nnBlocks.values()].some(
        (b) =>
          b.hiddenStates !== undefined ||
          b.inputScales !== undefined ||
          b.outputScales !== undefined,
      )
    );
  }

  /**
   * Throws for what MxlPy code generation (and SBML) can't represent yet:
   * terms and hidden-state/scaled blocks. MxlPy loads such models from
   * `.mxl.json` directly.
   */
  protected assertNoSpec05(target: string): void {
    if (this.usesSpec05()) {
      throw new Error(
        `${target}: terms, hidden-state NN blocks and input/output scales can't be exported this way yet — export as .mxl.json instead (MxlPy reads it with mxlpy.serialize.load)`,
      );
    }
  }

  /**
   * Whether an array depends on more than data and numbers (mxl-schemas ADR
   * 0015): some intermediate is an array, or an array node references a
   * variable, parameter or intermediate.
   */
  private hasDynamicArrays(): boolean {
    const values = this.dataValues();
    const defs = [...this.intermediateDefs(), ...this.extraReadouts()].map(
      ([name, def]) => ({ name, expr: def.fn }),
    );
    if (arrayLengths(defs, values).size > 0) return true;
    const dynamic = (e: Base): boolean => {
      if (
        ARRAY_NODE_TYPES.has(e.nodeType) &&
        [...e.getSymbols(new Set())].some((s) => !values.has(s))
      ) {
        return true;
      }
      const n = e as unknown as {
        child?: Base;
        base?: Base;
        left?: Base;
        right?: Base;
        children?: Base[];
      };
      return [n.child, n.base, n.left, n.right, ...(n.children ?? [])].some(
        (c) => c instanceof Base && dynamic(c),
      );
    };
    return defs.some((d) => dynamic(d.expr));
  }

  /**
   * The data sidecar (mxl-schemas `model-data.schema.json`) that
   * {@link buildMxlJson}'s `data_ref` and {@link buildMxlweb}'s import name:
   * every data set keyed by its id. Undefined for a model without data.
   */
  buildDataFile(): string | undefined {
    if (this.data.size === 0) return undefined;
    const doc: MxlDataDocument = {};
    for (const [id, d] of this.data) {
      doc[id] = {
        values: [...d.values],
        ...(d.unit !== undefined ? { unit: d.unit.toJson() } : {}),
        ...(d.description !== undefined ? { description: d.description } : {}),
      };
    }
    return `${JSON.stringify(doc, null, 2)}\n`;
  }

  /** Serialise an initial/parameter value to a node: a bare number becomes a `Num` node. */
  protected mxlValueNode(value: number | Base): JsonNode {
    return value instanceof Base ? value.toJson() : { type: "Num", value };
  }

  /** Attach the optional presentation fields (display/LaTeX names, slider) to an entity. */
  protected mxlApplyMeta(
    entry: MxlEntity,
    unit: Unit | undefined,
    displayName: string | undefined,
    texName: string | undefined,
    slider?: SliderArgs,
  ): void {
    if (unit !== undefined) entry.unit = unit.toJson();
    if (displayName !== undefined) entry.displayName = displayName;
    if (texName !== undefined) entry.texName = texName;
    if (slider !== undefined) {
      entry.slider = { min: slider.min, max: slider.max, step: slider.step };
      if (slider.desc !== undefined) entry.slider.desc = slider.desc;
    }
  }

  /**
   * Serialise the state variables. `extra` contributes formulation-specific
   * fields per variable (the ODE builder adds its `fn` derivative); it is
   * applied after `value` and before the presentation metadata.
   */
  protected mxlVariables(
    extra?: (id: string, v: Variable) => Partial<MxlEntity>,
  ): Record<string, MxlEntity> {
    const out: Record<string, MxlEntity> = {};
    for (const [id, v] of this.variables) {
      const entry: MxlEntity = { value: this.mxlValueNode(v.value) };
      if (extra !== undefined) Object.assign(entry, extra(id, v));
      this.mxlApplyMeta(entry, v.unit, v.displayName, v.texName, v.slider);
      out[id] = entry;
    }
    return out;
  }

  /** Serialise the constant parameters. */
  protected mxlParameters(): Record<string, MxlEntity> {
    const out: Record<string, MxlEntity> = {};
    for (const [id, p] of this.parameters) {
      const entry: MxlEntity = { value: { type: "Num", value: p.value } };
      this.mxlApplyMeta(entry, p.unit, p.displayName, p.texName, p.slider);
      out[id] = entry;
    }
    return out;
  }

  /** Shared `fn`/displayName/texName shape behind both `derived` and `readouts` — see {@link mxlDerived}/{@link mxlReadouts}. */
  private mxlIntermediateEntities(
    defs: Iterable<[string, IntermediateDef]>,
  ): Record<string, MxlEntity> {
    const out: Record<string, MxlEntity> = {};
    for (const [id, def] of defs) {
      const entry: MxlEntity = { fn: def.fn.toJson() };
      this.mxlApplyMeta(entry, def.unit, def.displayName, def.texName);
      out[id] = entry;
    }
    return out;
  }

  /** Serialise the assignments as the `derived` section. */
  protected mxlDerived(): Record<string, MxlEntity> {
    return this.mxlIntermediateEntities(this.assignments);
  }

  /**
   * Serialise `extraReadouts()` as the `readouts` section — real content for
   * `KineticModelBuilder`/`OdeModelBuilder`, `{}` for any builder without an
   * override (matching `SteadyStateModelBuilder`'s schema, which allows no
   * `readouts` key at all — its `mxlModel()` simply never calls this).
   */
  protected mxlReadouts(): Record<string, MxlEntity> {
    return this.mxlIntermediateEntities(this.extraReadouts());
  }

  /**
   * Serialise `nnBlocks` as the `nn_blocks` section — architecture and
   * composition only. Weight/bias *values* never round-trip here or in
   * `parameters` (mxl-schemas nn_blocks v2): a trained block's `weights_ref`
   * names an external sidecar file (`${id}.weights.json`), whose content
   * {@link buildNNWeightsFile} produces — the caller (e.g. a "download"
   * button) is responsible for writing it out alongside the `.mxl.json`
   * this method contributes to; an untrained block has no `weights_ref` at
   * all (mxl-schemas' `trained`/`weights_ref` invariant), and a consumer
   * initializes it from `seed` instead. Not called by
   * `SteadyStateModelBuilder`, whose schema has no `nn_blocks` section.
   *
   * Deliberately additive, not a replacement: `KineticModelBuilder.
   * mxlReactions` still serialises a block's wired reaction(s) in full,
   * literal expression tree and all — unlike `buildMxlweb`'s TS source
   * (only ever consumed by this package, where re-deriving the reaction via
   * `addNNBlock` makes the literal tree pure waste), `.mxl.json` is a
   * cross-tool-family interchange format. A consumer that doesn't
   * understand `nn_blocks` at all (e.g. a version of MxlPy predating this
   * section) must still be able to simulate the model faithfully from the
   * ordinary `reactions`/`parameters` sections alone.
   */
  protected mxlNNBlocks(): Record<string, MxlEntity> {
    const out: Record<string, MxlEntity> = {};
    for (const [id, b] of this.nnBlocks) {
      const entry: MxlEntity = {
        inputs: b.inputs,
        layers: b.layers.map((layer) => mxlNNLayer(layer)),
        seed: b.seed,
        target_kind: b.targetKind,
        targets: b.targets,
        trained: b.trained,
        mechanism: b.mechanism.toJson(),
      };
      if (b.scale !== undefined) entry.scale = b.scale;
      if (b.hiddenStates !== undefined) entry.hidden_states = b.hiddenStates;
      if (b.inputScales !== undefined) entry.input_scales = b.inputScales;
      if (b.outputScales !== undefined) entry.output_scales = b.outputScales;
      if (b.trained) entry.weights_ref = `${id}.weights.json`;
      out[id] = entry;
    }
    return out;
  }

  /** `{ terms }` for spreading into a `model` section, or `{}` without terms. */
  protected mxlTermsSection(): { terms?: Record<string, MxlEntity> } {
    const terms = this.mxlTerms();
    return terms === undefined ? {} : { terms };
  }

  /**
   * Serialise `terms` (mxl-schemas 0.5), or undefined without terms so a
   * model without them keeps a pre-0.5 `model` section.
   */
  protected mxlTerms(): Record<string, MxlEntity> | undefined {
    if (this.terms.size === 0) return undefined;
    const out: Record<string, MxlEntity> = {};
    for (const [id, t] of this.terms) {
      const entry: MxlEntity = {
        fn: t.fn.toJson(),
        target: t.target,
        target_kind: t.targetKind,
        mechanism: t.mechanism.toJson(),
      };
      this.mxlApplyMeta(entry, t.unit, t.displayName, t.texName);
      out[id] = entry;
    }
    return out;
  }

  /**
   * The content of `key`'s external weights sidecar file (mxl-schemas
   * nn-weights.schema.json): `${key}`'s current live weight/bias values
   * (fitted or not), reshaped from `nnWeights`' flat `Name`-addressable
   * naming into the schema's nested per-layer matrices — `w{n}`/`b{n}`,
   * 1-indexed, matrix shape `[out_features, in_features]`
   * (PyTorch/equinox-native). Call only for a block whose `.mxl.json`
   * `weights_ref` was actually written (`mxlNNBlocks` only sets it when
   * `trained` is true) — the caller pairs this with `buildMxlJson()`'s
   * output to produce the full multi-file export.
   */
  buildNNWeightsFile(key: string): string {
    const config = this.nnBlocks.get(key);
    if (!config) {
      throw new Error(`buildNNWeightsFile: no such NN block "${key}"`);
    }
    const out: Record<string, number[][] | number[]> = {};
    nnBlockWeightMatrices(key, config, this.nnWeights).forEach(
      ({ w, b }, layerIdx) => {
        out[`w${layerIdx + 1}`] = w;
        out[`b${layerIdx + 1}`] = b;
      },
    );
    if (config.hiddenStates !== undefined) {
      out.W = nnBlockReadout(key, config, this.nnWeights);
      out.h0 = hiddenStateNames(key, config.hiddenStates).map(
        (h) => this.nnHiddenInitials.get(h) ?? 0,
      );
    }
    return JSON.stringify(out, null, 2);
  }

  /**
   * The `buildMxlpy()` preamble shared by every builder: `declOrder`/
   * `emitFn`/`argList`/`initialValueSource` machinery, `add_parameter`
   * emission, and deferred `emitAssignments()` / `emitReadouts()` for `add_derived` / `add_readout` emission.
   * Variable emission is deliberately *not* included here — the Python-side
   * builders disagree on its shape: `KineticModelBuilder.add_variable(name,
   * initial)` is separate from any reaction, but `OdeModelBuilder` has no
   * `add_variable` at all — a diff_eq's `add_diff_eq(name, initial, fn,
   * args=[...])` declares the variable and its dynamics together
   * (`_ode_builder.py:1317`). Each builder therefore emits its own variable
   * line(s) into the returned `body` (using `initialValueSource` for the
   * shared literal-or-`InitialAssignment` logic), in original declaration
   * order right after `add_parameter` and before calling `emitAssignments()`
   * — matching the `parameters, variables, derived, reactions` body order
   * `KineticModelBuilder.buildMxlpy()`'s existing tests already pin.
   *
   * `extraDeclOrderIds` extends the declaration-order index
   * (`variables`, `parameters`, `assignments`, then these, then readouts) used to order a
   * generated function's arguments — `KineticModelBuilder` passes its
   * reaction ids so a reaction's own args sort after everything declared
   * before it; `OdeModelBuilder` has no separate id space to add (a diff_eq
   * is keyed by its variable's own id, already covered) and passes none.
   *
   * Every emitted name goes through {@link getPyNames}, so prose display
   * names become valid, unique Python identifiers.
   */
  protected buildMxlpyPreamble(extraDeclOrderIds: string[] = []): {
    defs: string[];
    body: string[];
    emitFn: (fnName: string, expr: Base) => string[];
    argList: (args: string[]) => string;
    name: (id: string) => string;
    /** The `InitialAssignment(...)` snippet for an expression-valued `value`, or its plain numeric literal — flips {@link usesInitial} when it emits the former. */
    initialValueSource: (id: string, value: number | Base) => string;
    usesInitial: () => boolean;
    /** Emits every `assignments` entry as `m.add_derived(...)` into `body`, at the call site's position — call once, wherever derived quantities belong in the builder's own declaration order. */
    emitAssignments: () => void;
    /** Emits every readout as `m.add_readout(...)` into `body`, in dependency order (`sortReadoutDependencies`), matching mxlpy's own readout sort and keeping the module readable top to bottom — call after everything a readout may read has been declared. */
    emitReadouts: () => void;
  } {
    const displayNames = this.getCodegenNames();
    const name = (id: string) => displayNames.get(id) ?? id;

    // Declaration-order index, used to order generated-function arguments.
    const declOrder = new Map<string, number>();
    for (const id of [
      ...this.data.keys(),
      ...this.variables.keys(),
      ...this.parameters.keys(),
      ...this.assignments.keys(),
      ...extraDeclOrderIds,
      ...this.extraReadouts().keys(),
    ]) {
      declOrder.set(id, declOrder.size);
    }

    const orderArgs = (expr: Base): string[] => {
      const symbols = [...expr.getSymbols(new Set<string>())];
      const known = symbols
        .filter((s) => s !== "time")
        .sort(
          (a, b) =>
            (declOrder.get(a) ?? Infinity) - (declOrder.get(b) ?? Infinity),
        );
      return symbols.includes("time") ? ["time", ...known] : known;
    };

    const argList = (args: string[]) =>
      args.map((a) => `"${name(a)}"`).join(", ");

    const defs: string[] = [];
    // Emit a module-level `def <fnName>(...): return <expr>` and return the
    // ordered arg ids so the call site can build a matching `args=[...]`.
    const emitFn = (fnName: string, expr: Base): string[] => {
      const args = orderArgs(expr);
      const params = args.map(name).join(", ");
      defs.push(
        `def ${fnName}(${params}):\n    return ${expr.toPy(displayNames)}`,
      );
      return args;
    };

    let usesInitial = false;
    const initialValueSource = (id: string, value: number | Base): string => {
      if (value instanceof Base) {
        usesInitial = true;
        const fnName = `_init_${name(id)}`;
        const args = emitFn(fnName, value);
        return `InitialAssignment(fn=${fnName}, args=[${argList(args)}])`;
      }
      return `${value}`;
    };

    const body: string[] = [];
    for (const [id, d] of this.data) {
      body.push(
        `m.add_data("${name(id)}", pd.Series([${d.values.map(pyFloat).join(", ")}], dtype=float))`,
      );
    }
    for (const [id, p] of this.parameters) {
      body.push(`m.add_parameter("${name(id)}", ${p.value}${pyMetaKwargs(p)})`);
    }

    const emitAssignments = () => {
      for (const [id, ass] of this.assignments) {
        const fnName = `_derived_${name(id)}`;
        const args = emitFn(fnName, ass.fn);
        body.push(
          `m.add_derived("${name(id)}", ${fnName}, args=[${argList(args)}]${pyMetaKwargs(ass)})`,
        );
      }
    };

    const emitReadouts = () => {
      const readouts = this.extraReadouts();
      // Term/block contributions are mxlweb-side outputs, not model readouts.
      for (const id of this.sortReadoutDependencies()) {
        const readout = readouts.get(id);
        if (readout === undefined) continue;
        const fnName = `_readout_${name(id)}`;
        const args = emitFn(fnName, readout.fn);
        body.push(
          `m.add_readout("${name(id)}", ${fnName}, args=[${argList(args)}]${pyMetaKwargs(readout)})`,
        );
      }
    };

    return {
      defs,
      body,
      emitFn,
      argList,
      name,
      initialValueSource,
      usesInitial: () => usesInitial,
      emitAssignments,
      emitReadouts,
    };
  }

  /** Import lines the `unit=` arguments of {@link buildMxlpy} need, joined with a trailing newline (empty without units). */
  protected pyUnitImportBlock(): string {
    const lines = unitsPyImports([...this.allUnits()].map(([, u]) => u));
    return lines.length > 0 ? `${lines.join("\n")}\n` : "";
  }

  /** Import lines {@link buildMxlpy}'s data needs (`pd.Series`, and `simpson` for the `Simpson` node), with a trailing newline (empty without data). */
  protected pyDataImportBlock(): string {
    if (this.data.size === 0) return "";
    return "import pandas as pd\nfrom scipy.integrate import simpson\n";
  }

  protected tsSlider(s: SliderArgs): string {
    const parts = [
      `min: ${JSON.stringify(s.min)}`,
      `max: ${JSON.stringify(s.max)}`,
      `step: ${JSON.stringify(s.step)}`,
    ];
    if (s.desc !== undefined) parts.push(`desc: ${JSON.stringify(s.desc)}`);
    return `{ ${parts.join(", ")} }`;
  }

  protected tsFields(entries: Array<[string, string | undefined]>): string {
    const parts = entries
      .filter(([, v]) => v !== undefined)
      .map(([k, v]) => `${k}: ${v}`);
    return `{ ${parts.join(", ")} }`;
  }

  private tsParameter(p: Parameter): string {
    return this.tsFields([
      ["value", `${p.value}`],
      ["unit", p.unit?.toTs()],
      ["displayName", this.tsString(p.displayName)],
      ["texName", this.tsString(p.texName)],
      ["slider", p.slider !== undefined ? this.tsSlider(p.slider) : undefined],
    ]);
  }

  private tsVariable(v: Variable): string {
    return this.tsFields([
      ["value", v.value instanceof Base ? v.value.toTs() : `${v.value}`],
      ["unit", v.unit?.toTs()],
      ["displayName", this.tsString(v.displayName)],
      ["texName", this.tsString(v.texName)],
      ["slider", v.slider !== undefined ? this.tsSlider(v.slider) : undefined],
    ]);
  }

  protected tsAssign(a: Assign): string {
    return this.tsFields([
      ["fn", a.fn.toTs()],
      ["unit", a.unit?.toTs()],
      ["displayName", this.tsString(a.displayName)],
      ["texName", this.tsString(a.texName)],
    ]);
  }

  private tsEvent(ev: ModelEvent, collect: (expr: Base) => void): string {
    const number = (v: number | Base | undefined) => {
      if (!(v instanceof Base)) return v === undefined ? undefined : `${v}`;
      collect(v);
      return v.toTs();
    };
    const flag = (v: boolean | undefined) =>
      v === undefined ? undefined : `${v}`;
    return this.tsFields([
      ["trigger", number(ev.trigger)],
      [
        "assignments",
        this.tsFields(
          Object.entries(ev.assignments).map(([k, v]) => [
            JSON.stringify(k),
            number(v),
          ]),
        ),
      ],
      ["direction", this.tsString(ev.direction)],
      ["once", flag(ev.once)],
      ["delay", number(ev.delay)],
      ["condition", number(ev.condition)],
      ["priority", number(ev.priority)],
      ["fireAtInitialTime", flag(ev.fireAtInitialTime)],
      ["valuesAt", this.tsString(ev.valuesAt)],
      ["persistentTrigger", flag(ev.persistentTrigger)],
      ["displayName", this.tsString(ev.displayName)],
    ]);
  }

  protected tsString(value: string | undefined): string | undefined {
    return value !== undefined ? JSON.stringify(value) : undefined;
  }

  /** `collect` must see `mechanism`/every layer's `activation.expression` so their constructors are imported — same contract as every other `Base`-emitting `ts*` helper. */
  private tsNNBlock(b: NNBlockConfig, collect: (expr: Base) => void): string {
    collect(b.mechanism);
    return this.tsFields([
      ["inputs", JSON.stringify(b.inputs)],
      ["layers", this.tsNNLayers(b.layers, collect)],
      ["seed", `${b.seed}`],
      ["targetKind", JSON.stringify(b.targetKind)],
      ["targets", JSON.stringify(b.targets)],
      ["trained", `${b.trained}`],
      ["scale", b.scale === undefined ? undefined : `${b.scale}`],
      ["mechanism", b.mechanism.toTs()],
      [
        "hiddenStates",
        b.hiddenStates === undefined ? undefined : `${b.hiddenStates}`,
      ],
      [
        "inputScales",
        b.inputScales === undefined ? undefined : JSON.stringify(b.inputScales),
      ],
      [
        "outputScales",
        b.outputScales === undefined
          ? undefined
          : JSON.stringify(b.outputScales),
      ],
    ]);
  }

  /** `layers` as a TS array literal — unlike a plain `JSON.stringify`, each layer's optional `activation.expression` is a live `Base` and must be emitted via `.toTs()` (and passed to `collect`), not serialized as JSON. */
  private tsNNLayers(
    layers: NNBlockLayer[],
    collect: (expr: Base) => void,
  ): string {
    const entries = layers.map((layer) => {
      if (layer.activation === undefined) {
        return `{ type: ${JSON.stringify(layer.type)}, width: ${layer.width} }`;
      }
      collect(layer.activation.expression);
      return `{ type: ${JSON.stringify(layer.type)}, width: ${layer.width}, activation: { name: ${JSON.stringify(layer.activation.name)}, expression: ${layer.activation.expression.toTs()} } }`;
    });
    return `[${entries.join(", ")}]`;
  }

  /** `key`'s current live weight/bias values as a TS `Map` literal — the third `addNNBlock` argument `buildMxlweb` emits, so the regenerated source reconstructs the block with its actual (possibly fitting-updated) weights rather than a fresh Glorot reinitialization. */
  private tsNNBlockWeights(key: string): string {
    const entries = [...this.nnBlockWeightNames(key)]
      .map((name) => `[${JSON.stringify(name)}, ${this.nnWeights.get(name)}]`)
      .join(", ");
    return `new Map([${entries}])`;
  }
}
