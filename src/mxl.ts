/**
 * Import side of the shared mxl-schemas `.mxl.json` format: parse a document
 * (the inverse of {@link ModelBuilderBase.buildMxlJson}) into the matching model
 * builder. Dispatch is by the `kind` discriminator. The document is validated
 * against the vendored v1 JSON Schema before any builder is constructed.
 *
 * `model_id` and `description` are not builder state, so they are dropped on
 * import — supply them again at export time.
 *
 * @module
 */

import { Ajv2020, type ValidateFunction } from "ajv/dist/2020.js";
import { type Base, type JsonNode, nodeFromJson, Num } from "./mathml/index.js";
import { KineticModelBuilder, type Reaction } from "./kineticModelBuilder.js";
import {
  type MxlEntity,
  type MxlJsonDocument,
  type MxlNNLayer,
  type ModelBuilderBase,
  type NNBlockConfig,
  type SliderArgs,
} from "./modelBuilderBase.js";
import type { MxlDataDocument } from "./data.js";
import type { NNBlockLayer } from "./nnBlock.js";
import { OdeModelBuilder } from "./odeModelBuilder.js";
import { SteadyStateModelBuilder } from "./steadyStateModelBuilder.js";
import {
  kineticSchema,
  modelDataSchema,
  odeSchema,
  steadyStateSchema,
} from "./mxl/schemas.js";
import { type CustomUnit, Unit, type UnitJson } from "./units/index.js";

const ajv = new Ajv2020({ strict: false });
// compiled on first use: importing this module (analysis fits do) stays cheap
const schemas: Record<string, object> = {
  kinetic: kineticSchema,
  ode: odeSchema,
  "steady-state": steadyStateSchema,
};
const compiled = new Map<object, ValidateFunction>();
function validator(schema: object): ValidateFunction {
  let v = compiled.get(schema);
  if (!v) compiled.set(schema, (v = ajv.compile(schema)));
  return v;
}

/** Revive a slider config (string bounds preserve authored precision). */
function sliderFromEntry(slider: NonNullable<MxlEntity["slider"]>): SliderArgs {
  const out: SliderArgs = {
    min: slider.min,
    max: slider.max,
    step: slider.step,
  };
  if (slider.desc !== undefined) out.desc = slider.desc;
  return out;
}

/** Revive an initial/parameter value node; a bare `Num` collapses to a number. */
function valueFromNode(node: JsonNode): number | Base {
  const revived = nodeFromJson(node);
  return revived instanceof Num ? revived.value : revived;
}

/** Revive a parameter value, which the schema constrains to a numeric literal. */
function numberFromNode(id: string, node: JsonNode): number {
  const revived = nodeFromJson(node);
  if (!(revived instanceof Num)) {
    throw new Error(`parameter "${id}" must have a numeric value`);
  }
  return revived.value;
}

function meta(entry: MxlEntity): {
  unit?: Unit;
  displayName?: string;
  texName?: string;
} {
  const out: { unit?: Unit; displayName?: string; texName?: string } = {};
  // Kinds are checked against the registry and `model.units` by the
  // builder's add* methods (`ModelBuilderBase.withUnit`).
  if (entry.unit !== undefined) out.unit = Unit.fromJson(entry.unit);
  if (entry.displayName !== undefined) out.displayName = entry.displayName;
  if (entry.texName !== undefined) out.texName = entry.texName;
  return out;
}

function section(
  doc: MxlJsonDocument,
  name: string,
): Record<string, MxlEntity> {
  return doc.model[name] ?? {};
}

/** Declare `model.units` custom kinds — before any entity whose unit uses one. */
function addCustomUnits(builder: ModelBuilderBase, doc: MxlJsonDocument): void {
  for (const [id, entry] of Object.entries(section(doc, "units"))) {
    const unit: CustomUnit = {};
    if (entry.symbol !== undefined) unit.symbol = entry.symbol;
    if (entry.tex !== undefined) unit.tex = entry.tex;
    if (entry.description !== undefined) unit.description = entry.description;
    builder.addCustomUnit(id, unit);
  }
}

function addVariables(builder: ModelBuilderBase, doc: MxlJsonDocument): void {
  for (const [id, entry] of Object.entries(section(doc, "variables"))) {
    builder.addVariable(id, {
      value: valueFromNode(entry.value!),
      ...meta(entry),
      ...(entry.slider ? { slider: sliderFromEntry(entry.slider) } : {}),
    });
  }
}

function addParameters(builder: ModelBuilderBase, doc: MxlJsonDocument): void {
  for (const [id, entry] of Object.entries(section(doc, "parameters"))) {
    builder.addParameter(id, {
      value: numberFromNode(id, entry.value!),
      ...meta(entry),
      ...(entry.slider ? { slider: sliderFromEntry(entry.slider) } : {}),
    });
  }
}

function addDerived(builder: ModelBuilderBase, doc: MxlJsonDocument): void {
  for (const [id, entry] of Object.entries(section(doc, "derived"))) {
    builder.addAssignment(id, { fn: nodeFromJson(entry.fn!), ...meta(entry) });
  }
}

/** `addReadout` only exists on `KineticModelBuilder`/`OdeModelBuilder` — `buildSteadyState` never calls this (its schema has no `readouts` key). */
function addReadouts(
  builder: KineticModelBuilder | OdeModelBuilder,
  doc: MxlJsonDocument,
): void {
  for (const [id, entry] of Object.entries(section(doc, "readouts"))) {
    builder.addReadout(id, { fn: nodeFromJson(entry.fn!), ...meta(entry) });
  }
}

/**
 * A `weights_ref` sidecar file's already-parsed content (mxl-schemas
 * nn-weights.schema.json): `w{n}`/`b{n}`, 1-indexed by layer, matrix shape
 * `[out_features, in_features]`. `mxlJsonToModel` never reads a file
 * itself — the caller resolves and parses every `weights_ref` path
 * (relative to wherever the main document came from) and supplies the
 * results here, since file access is a browser/fs/network concern this
 * package stays agnostic of.
 */
export type NNWeightsFile = Record<string, number[][] | number[]>;

/** The readout `W` of a hidden-state block's sidecar as flat `${blockKey}_W_{k}_{i}` names (empty without one). */
function flattenNNReadout(
  blockKey: string,
  sidecar: NNWeightsFile,
): Map<string, number> {
  const flat = new Map<string, number>();
  ((sidecar.W ?? []) as number[][]).forEach((row, k) => {
    row.forEach((value, i) => flat.set(`${blockKey}_W_${k}_${i}`, value));
  });
  return flat;
}

/**
 * Reshape a `weights_ref` sidecar's nested per-layer matrices back into the
 * flat `Name`-addressable naming `buildNNBlock`/`ModelBuilderBase.nnWeights`
 * use (`${blockKey}_w{layerIdx}_{i}_{j}` / `${blockKey}_b{layerIdx}_{i}`,
 * 0-indexed) — the inverse of `ModelBuilderBase.buildNNWeightsFile`.
 */
function flattenNNWeights(
  blockKey: string,
  sidecar: NNWeightsFile,
): Map<string, number> {
  const flat = new Map<string, number>();
  let layerIdx = 0;
  while (`w${layerIdx + 1}` in sidecar) {
    const w = sidecar[`w${layerIdx + 1}`] as number[][];
    const b = sidecar[`b${layerIdx + 1}`] as number[];
    w.forEach((row, i) => {
      if (b[i] !== undefined) {
        flat.set(`${blockKey}_b${layerIdx}_${i}`, b[i]);
      }
      row.forEach((value, j) => {
        flat.set(`${blockKey}_w${layerIdx}_${i}_${j}`, value);
      });
    });
    layerIdx++;
  }
  return flat;
}

/**
 * Revive `nn_blocks` — deliberately *before* `addParameters` in both
 * `buildKinetic`/`buildOde` below: `addNNBlock` always adds the block's
 * `scale` at `config.scale`'s *initial* value (like `seed`, not necessarily
 * its current, possibly fitting-updated one — `NNBlockConfig.scale`'s doc
 * comment), so importing it after `parameters` would clobber the
 * document's actual scale value with that initial one. Running
 * `addParameters` second lets its `parameters` section — which includes
 * every block's `${id}_scale`, serialised alongside `mxlNNBlocks` by its
 * sibling `mxlParameters` — overwrite it back to the correct value, the
 * same trick `buildMxlweb`'s export uses. Weight/bias values need no such
 * trick: they never touch `parameters` at all (mxl-schemas nn_blocks v2)
 * and are instead passed straight into `addNNBlock`'s `trainedWeights`
 * argument, reshaped from `weightsByRef`.
 */
/** {@link MxlNNLayer} -> {@link NNBlockLayer}: revives each layer's optional `activation.expression` from a `JsonNode` into a live `Base` via `nodeFromJson`. `activation` itself is genuinely optional per the schema (absent means linear), unlike this function's sibling fields. */
function nnBlockLayer(layer: MxlNNLayer): NNBlockLayer {
  if (layer.activation === undefined) {
    return { type: layer.type, width: layer.width };
  }
  return {
    type: layer.type,
    width: layer.width,
    activation: {
      name: layer.activation.name,
      expression: nodeFromJson(layer.activation.expression),
    },
  };
}

function addNNBlocks(
  builder: ModelBuilderBase,
  doc: MxlJsonDocument,
  weightsByRef: Map<string, NNWeightsFile>,
): void {
  for (const [id, entry] of Object.entries(section(doc, "nn_blocks"))) {
    // Every field is required by the schema, already validated by the time
    // this runs (mxlJsonToModel validates before calling buildKinetic/
    // buildOde) — non-null assertions are safe here, same as elsewhere in
    // this file (e.g. entry.fn!). Per-layer `activation` is the one
    // genuinely optional exception, handled by `nnBlockLayer`.
    const config: NNBlockConfig = {
      inputs: entry.inputs!,
      layers: entry.layers!.map((layer) => nnBlockLayer(layer)),
      seed: entry.seed!,
      targetKind: entry.target_kind!,
      targets: entry.targets!,
      trained: entry.trained!,
      mechanism: nodeFromJson(entry.mechanism!),
      ...(entry.scale !== undefined ? { scale: entry.scale } : {}),
      ...(entry.hidden_states !== undefined
        ? { hiddenStates: entry.hidden_states }
        : {}),
      ...(entry.input_scales !== undefined
        ? { inputScales: entry.input_scales }
        : {}),
      ...(entry.output_scales !== undefined
        ? { outputScales: entry.output_scales }
        : {}),
    };
    let trainedWeights: Map<string, number> | undefined;
    let h0: number[] | undefined;
    if (entry.trained) {
      if (entry.weights_ref === undefined) {
        throw new Error(
          `nn_block "${id}": trained is true but weights_ref is missing`,
        );
      }
      const sidecar = weightsByRef.get(entry.weights_ref);
      if (sidecar === undefined) {
        throw new Error(
          `nn_block "${id}": no weights file supplied for weights_ref "${entry.weights_ref}"`,
        );
      }
      trainedWeights = new Map([
        ...flattenNNWeights(id, sidecar),
        ...flattenNNReadout(id, sidecar),
      ]);
      if (config.hiddenStates !== undefined) {
        if (!Array.isArray(sidecar.W) || !Array.isArray(sidecar.h0)) {
          throw new Error(
            `nn_block "${id}": weights file "${entry.weights_ref}" needs "W" and "h0" for a block with hidden states`,
          );
        }
        h0 = sidecar.h0 as number[];
      }
    }
    builder.addNNBlock(id, config, trainedWeights, h0);
  }
}

/** Revive `terms` (mxl-schemas 0.5) — after the variables/reactions they target. */
function addTerms(
  builder: KineticModelBuilder | OdeModelBuilder,
  doc: MxlJsonDocument,
): void {
  for (const [id, entry] of Object.entries(section(doc, "terms"))) {
    builder.addTerm(id, {
      fn: nodeFromJson(entry.fn!),
      target: entry.target!,
      targetKind: entry.target_kind!,
      mechanism: nodeFromJson(entry.mechanism!),
      ...meta(entry),
    });
  }
}

/** Revive `events` (mxl-schemas 0.6). */
function addEvents(builder: KineticModelBuilder, doc: MxlJsonDocument): void {
  for (const [id, entry] of Object.entries(section(doc, "events"))) {
    const assignments = entry.assignments!;
    const targets = new Set(assignments.map((a) => a.target));
    if (targets.size < assignments.length) {
      throw new Error(`event "${id}" assigns a target twice`);
    }
    builder.addEvent(id, {
      trigger: nodeFromJson(entry.trigger!),
      assignments: Object.fromEntries(
        assignments.map((a) => [a.target, nodeFromJson(a.fn)]),
      ),
      direction: entry.direction,
      once: entry.once,
      delay: entry.delay && valueFromNode(entry.delay),
      condition: entry.condition && nodeFromJson(entry.condition),
      priority: entry.priority && valueFromNode(entry.priority),
      fireAtInitialTime: entry.fire_at_initial_time,
      valuesAt: entry.values_at,
      persistentTrigger: entry.persistent_trigger,
      displayName: entry.displayName,
    });
  }
}

/**
 * Revive the data a document's `data_ref` names, from the already-parsed
 * sidecar `data` (the caller resolves and reads the file, as for
 * `weights_ref`). Throws if the document has a `data_ref` but no sidecar was
 * supplied.
 */
function addData(
  builder: ModelBuilderBase,
  doc: MxlJsonDocument,
  data: MxlDataDocument | undefined,
): void {
  if (doc.data_ref === undefined) return;
  if (data === undefined) {
    throw new Error(`no data file supplied for data_ref "${doc.data_ref}"`);
  }
  const validateData = validator(modelDataSchema);
  if (!validateData(data)) {
    throw new Error(
      `invalid data file "${doc.data_ref}": ${ajv.errorsText(validateData.errors)}`,
    );
  }
  for (const [id, entry] of Object.entries(data)) {
    builder.addData(id, {
      values: entry.values,
      ...(entry.unit !== undefined
        ? { unit: Unit.fromJson(entry.unit as UnitJson) }
        : {}),
      ...(entry.description !== undefined
        ? { description: entry.description }
        : {}),
    });
  }
}

function buildKinetic(
  doc: MxlJsonDocument,
  weightsByRef: Map<string, NNWeightsFile>,
  data: MxlDataDocument | undefined,
): KineticModelBuilder {
  const builder = new KineticModelBuilder();
  addCustomUnits(builder, doc);
  addData(builder, doc, data);
  addVariables(builder, doc);
  addNNBlocks(builder, doc, weightsByRef);
  addParameters(builder, doc);
  for (const [id, entry] of Object.entries(section(doc, "reactions"))) {
    const reaction: Reaction = {
      fn: nodeFromJson(entry.fn!),
      stoichiometry: Object.entries(entry.stoichiometry ?? {}).map(
        ([name, value]) => ({ name, value: nodeFromJson(value) }),
      ),
      ...meta(entry),
    };
    builder.addReaction(id, reaction);
  }
  addTerms(builder, doc);
  addDerived(builder, doc);
  addReadouts(builder, doc);
  addEvents(builder, doc);
  return builder;
}

function buildOde(
  doc: MxlJsonDocument,
  weightsByRef: Map<string, NNWeightsFile>,
  data: MxlDataDocument | undefined,
): OdeModelBuilder {
  const builder = new OdeModelBuilder();
  addCustomUnits(builder, doc);
  addData(builder, doc, data);
  addVariables(builder, doc);
  addNNBlocks(builder, doc, weightsByRef);
  addParameters(builder, doc);
  for (const [id, entry] of Object.entries(section(doc, "variables"))) {
    if (entry.fn !== undefined) {
      builder.setDifferential(id, nodeFromJson(entry.fn));
    }
  }
  addTerms(builder, doc);
  addDerived(builder, doc);
  addReadouts(builder, doc);
  return builder;
}

function buildSteadyState(
  doc: MxlJsonDocument,
  data: MxlDataDocument | undefined,
): SteadyStateModelBuilder {
  const builder = new SteadyStateModelBuilder();
  addCustomUnits(builder, doc);
  addData(builder, doc, data);
  addParameters(builder, doc);
  addDerived(builder, doc);
  return builder;
}

/**
 * Parse an mxl-schemas `.mxl.json` document (a JSON string or the already-parsed
 * object) into the model builder selected by its `kind`. Throws on an unknown
 * `kind`, on a document that fails schema validation, or on an unknown math node
 * type within an expression.
 */
export function mxlJsonToModel(
  doc: string | MxlJsonDocument,
  weightsByRef: Map<string, NNWeightsFile> = new Map(),
  data?: MxlDataDocument,
): ModelBuilderBase {
  const parsed: MxlJsonDocument =
    typeof doc === "string" ? JSON.parse(doc) : doc;

  const kind = parsed.kind;
  const schema = Object.hasOwn(schemas, kind) ? schemas[kind] : undefined;
  const validate = schema && validator(schema);
  if (validate === undefined) {
    throw new Error(`unknown mxl model kind: ${String(kind)}`);
  }
  if (!validate(parsed)) {
    throw new Error(
      `invalid ${kind} .mxl.json: ${ajv.errorsText(validate.errors)}`,
    );
  }

  switch (kind) {
    case "kinetic":
      return buildKinetic(parsed, weightsByRef, data);
    case "ode":
      return buildOde(parsed, weightsByRef, data);
    case "steady-state":
      return buildSteadyState(parsed, data);
  }
}
