/**
 * Vendored copy of the canonical mxl-schemas `v0` JSON Schemas
 * (https://github.com/Computational-Biology-Aachen/mxl-schemas). Used by
 * {@link mxlJsonToModel} to validate an `.mxl.json` document before building.
 *
 * These are a copy and can drift from upstream; `schemas.drift.test.ts` fetches
 * the canonical files and fails if this copy diverges. Regenerate rather than
 * hand-edit.
 *
 * @module
 */

/** A JSON Schema document (kept loosely typed; consumed only by Ajv). */
export type JsonSchema = Record<string, unknown>;

export const kineticSchema: JsonSchema = {
  $schema: "https://json-schema.org/draft/2020-12/schema",
  $id: "https://raw.githubusercontent.com/Computational-Biology-Aachen/mxl-schemas/main/v0/kinetic-model.schema.json",
  title: "Mxl kinetic model format",
  description:
    "Version-controllable JSON representation of a kinetic mechanistic model, shared between mxlpy and mxlweb. The time derivative of each variable is computed from the reaction rates and stoichiometry (dx/dt = N*v). Rate expressions are stored as trees of math nodes from the shared MathML node set.",
  type: "object",
  required: ["spec_version", "kind", "model_id", "model"],
  properties: {
    $schema: {
      type: "string",
      description: "URI of this schema, for editor tooling.",
    },
    spec_version: {
      type: "string",
      description:
        "Version of the .mxl.json format (pre-1.0: a minor bump may break, see ADR 0011). 0.2 adds units, 0.3 adds data (`data_ref`), 0.4 array-valued derived quantities that depend on parameters, variables or time (ADR 0015), 0.5 terms and hidden-state nn_blocks (ADR 0008 §6), 0.6 events (ADR 0017); earlier files remain valid.",
      enum: ["0.1", "0.2", "0.3", "0.4", "0.5", "0.6"],
    },
    kind: {
      type: "string",
      description:
        "Discriminator identifying the model formulation; selects which schema applies.",
      const: "kinetic",
    },
    model_id: {
      type: "string",
      description: "Identifier of the model.",
    },
    description: {
      type: "string",
      description: "Human-readable description of the model.",
    },
    data_ref: {
      type: "string",
      minLength: 1,
      description:
        "Path, relative to this file, of the model's data sidecar (model-data.schema.json): named 1-D arrays such as spectra (ADR 0014). Math reaches data only through array nodes (`Simpson`, `Sum`, `Index`, ...) whose subtrees reference nothing but data and numbers, so every such subtree is a constant. Present iff the model has data.",
    },
    model: {
      type: "object",
      required: ["variables", "parameters", "reactions", "derived", "readouts"],
      additionalProperties: false,
      properties: {
        variables: {
          type: "object",
          description: "State variables keyed by name.",
          additionalProperties: {
            $ref: "#/$defs/variable",
          },
        },
        parameters: {
          type: "object",
          description: "Constant parameters keyed by name.",
          additionalProperties: {
            $ref: "#/$defs/parameter",
          },
        },
        reactions: {
          type: "object",
          description: "Reactions keyed by name.",
          additionalProperties: {
            $ref: "#/$defs/reaction",
          },
        },
        derived: {
          type: "object",
          description: "Derived quantities keyed by name.",
          additionalProperties: {
            $ref: "#/$defs/derived",
          },
        },
        readouts: {
          type: "object",
          description: "Readouts keyed by name.",
          additionalProperties: {
            $ref: "#/$defs/readout",
          },
        },
        nn_blocks: {
          type: "object",
          description:
            "UDE/NODE correction terms keyed by name (mxlweb ADR 0005, v2 layout). Trained weight/bias values are never stored as ordinary parameters or inline here — they live in an external per-block JSON sidecar file (see nn-weights.schema.json) referenced by each block's weights_ref, keeping numeric weights structurally separate from parameters that carry kinetic/biological meaning. This section records the architecture and composition needed to regenerate, re-edit, or evaluate a block, and is optional — a document with no NN blocks simply omits it. On one target, all terms apply before any nn_blocks entry, each section in its own order.",
          additionalProperties: {
            $ref: "#/$defs/nnBlock",
          },
        },
        units: {
          type: "object",
          description:
            "Custom unit kinds used by this model's units, keyed by id. Ids must not collide with registry kinds in units.json.",
          propertyNames: {
            pattern: "^[A-Za-z_][A-Za-z0-9_]*$",
          },
          additionalProperties: {
            $ref: "#/$defs/customUnit",
          },
        },
        terms: {
          type: "object",
          description:
            "Terms keyed by name, in composition order (spec_version 0.5). Like nn_blocks, a consumer must interpret them to simulate the model.",
          additionalProperties: {
            $ref: "#/$defs/term",
          },
        },
        events: {
          type: "object",
          description:
            "Events keyed by name, in declaration order (spec_version 0.6, ADR 0017). A consumer that can't run them must reject the document. The order decides between simultaneous events of equal priority.",
          additionalProperties: {
            $ref: "#/$defs/event",
          },
        },
      },
    },
  },
  $defs: {
    nnBlock: {
      type: "object",
      description:
        "A UDE/NODE correction term: a stack of layers (only `dense` exists today) added onto one or more existing variables' dynamics via `mechanism`. Each layer carries its own optional activation (see `nnLayer`) — there is no separate block-level activation field.",
      required: [
        "inputs",
        "layers",
        "seed",
        "target_kind",
        "targets",
        "trained",
        "mechanism",
      ],
      additionalProperties: false,
      properties: {
        inputs: {
          type: "array",
          description:
            "Names of existing variables/parameters/derived quantities the block reads.",
          items: {
            type: "string",
          },
        },
        layers: {
          type: "array",
          description:
            "The network's layer stack, input-to-output order. The final layer's width is the number of outputs (must match the length of targets).",
          minItems: 1,
          items: {
            $ref: "#/$defs/nnLayer",
          },
        },
        seed: {
          type: "integer",
          description:
            "Seed for reproducible Glorot-uniform weight initialization, used once when the block is (re-)generated and whenever trained is false (no weights_ref to load instead).",
        },
        target_kind: {
          type: "string",
          enum: ["variable", "reaction"],
          description:
            "What targets names. \"variable\" corrects a state variable's dx/dt directly, composing mechanism onto the purely mechanistic dx/dt. \"reaction\" corrects a named reaction's rate law instead, composing mechanism onto that reaction's fn before the model's own stoichiometry fans it out into dx/dt — one correction then applies consistently across every variable that reaction's stoichiometry touches, exactly like the mechanistic rate law itself.",
        },
        targets: {
          type: "array",
          description:
            "Which existing variable(s) or reaction(s) (per target_kind) this block corrects — one entry per output, in order.",
          items: {
            type: "string",
          },
        },
        trained: {
          type: "boolean",
          description:
            "Whether this block has been fit. true requires weights_ref (load trained values); false forbids it (initialize from seed instead).",
        },
        weights_ref: {
          type: "string",
          description:
            "Relative path, resolved against this .mxl.json file's own location, to a JSON sidecar file (nn-weights.schema.json) holding this block's trained weight/bias values. Required when trained is true; must be absent when trained is false.",
        },
        scale: {
          type: "number",
          description:
            "Initial value for the block's single trainable output-scaling factor, referenced as `nde` inside mechanism after being applied: NN(x,θ) is scaled by this factor before mechanism composes it onto the mechanistic term, shared across all of the block's outputs. Required without hidden_states; optional with them (absent: no scaling).",
        },
        mechanism: {
          $ref: "#/$defs/mechanismNode",
          description:
            "How this block's (scaled) output composes onto the mechanistic dynamics of its target(s), as a math expression over exactly two named placeholders: `ode` (the pre-existing dx/dt term for this target) and `nde` (this block's scaled network output). E.g. additive: Add(ode, nde) -- dx/dt = f(x,p,t) + scale*NN(x,θ). relative_multiply: Mul(ode, Add(1, nde)) -- dx/dt = f(x,p,t) * (1 + scale*NN(x,θ)); a near-zero/untrained network leaves f unchanged. multiply: Mul(ode, nde) -- dx/dt = f(x,p,t) * scale*NN(x,θ); a bare product with no such safeguard, a near-zero/untrained network zeroes out both f and the gradient w.r.t. every mechanistic parameter. When a variable has multiple blocks, they compose sequentially in insertion order: the first block's mechanism takes the purely mechanistic dx/dt as ode; each subsequent block's mechanism takes the previous block's already-composed result as its ode. This is the only well-defined generalization once mechanism is an arbitrary expression rather than a fixed set of categories -- unlike the old closed enum, block order is now numerically significant whenever more than one block targets the same variable.",
        },
        hidden_states: {
          type: "integer",
          minimum: 1,
          description:
            "Number of hidden states h owned by the block (spec_version 0.5, ADR 0008 §6). With hidden states the network is dh/dt = NN(inputs / input_scales, h): it reads the block's own states after `inputs`, and its final layer's width is hidden_states, not the number of targets. Each target k then gets the readout (W h)_k, times `scale` if given, as `nde`. The states are named `{block}_h{i}` (0-indexed), are part of the state vector after the model's variables, and start at the sidecar's `h0` (0 for an untrained block). Without hidden states the block is a Markovian correction and `scale` is required.",
        },
        input_scales: {
          type: "array",
          items: {
            type: "number",
            exclusiveMinimum: 0,
          },
          description:
            "Constants the inputs are divided by before the first layer, one per entry of `inputs` (spec_version 0.5). Absent means 1 for every input.",
        },
        output_scales: {
          type: "array",
          items: {
            type: "number",
            exclusiveMinimum: 0,
          },
          description:
            "Constants each target's `nde` is multiplied by, one per entry of `targets` (spec_version 0.5), e.g. a characteristic rate so that the weights stay dimensionless. Absent means 1 for every target.",
        },
      },
      allOf: [
        {
          if: {
            properties: {
              trained: {
                const: true,
              },
            },
          },
          then: {
            required: ["weights_ref"],
          },
        },
        {
          if: {
            properties: {
              trained: {
                const: false,
              },
            },
          },
          then: {
            not: {
              required: ["weights_ref"],
            },
          },
        },
        {
          if: {
            not: {
              required: ["hidden_states"],
            },
          },
          then: {
            required: ["scale"],
          },
        },
      ],
    },
    nnLayer: {
      type: "object",
      description:
        "One layer of an nn_block's stack. type selects the layer kind; only dense exists today, but every layer is tagged so a downstream library can map future kinds to the right constructor without guessing from shape alone.",
      required: ["type", "width"],
      additionalProperties: false,
      properties: {
        type: {
          type: "string",
          enum: ["dense"],
          description: "Layer kind discriminator.",
        },
        width: {
          type: "integer",
          description:
            "Number of output units of this layer (a dense layer's fan-out).",
          minimum: 1,
        },
        activation: {
          $ref: "#/$defs/nnActivation",
          description:
            "Activation applied elementwise to this layer's output. Absent means identity/linear (so this layer's output can take any real value) — the common case for the final layer, but any layer, including the final one, may carry a non-identity activation.",
        },
      },
    },
    nnActivation: {
      type: "object",
      description:
        "A named activation function with a portable math definition, applied elementwise.",
      required: ["name", "expression"],
      additionalProperties: false,
      properties: {
        name: {
          type: "string",
          description:
            'Recognized name (e.g. "softplus") so a backend with its own native, optimized implementation can use it directly instead of evaluating expression node-by-node.',
        },
        expression: {
          $ref: "#/$defs/activationNode",
          description:
            "Portable definition over the single placeholder `x` (the pre-activation value), usable by any consumer regardless of whether it recognizes name.",
        },
      },
    },
    variable: {
      type: "object",
      description:
        "A state variable. Its time derivative is determined by the reactions; only the initial value is stored here.",
      required: ["value"],
      additionalProperties: false,
      properties: {
        value: {
          $ref: "#/$defs/node",
          description:
            "Initial value: a constant (Num node) or an initial-assignment expression.",
        },
        unit: {
          $ref: "#/$defs/unit",
          description: "Physical unit of the entity.",
        },
        displayName: {
          type: "string",
          description: "Human-readable label for UI and code generation.",
        },
        texName: {
          type: "string",
          description: "LaTeX rendering of the symbol.",
        },
        slider: {
          $ref: "#/$defs/slider",
        },
      },
    },
    parameter: {
      type: "object",
      description: "A constant parameter.",
      required: ["value"],
      additionalProperties: false,
      properties: {
        value: {
          $ref: "#/$defs/node",
          description:
            "Value: a constant (Num node) or an initial-assignment expression.",
        },
        unit: {
          $ref: "#/$defs/unit",
          description: "Physical unit of the entity.",
        },
        displayName: {
          type: "string",
          description: "Human-readable label for UI and code generation.",
        },
        texName: {
          type: "string",
          description: "LaTeX rendering of the symbol.",
        },
        slider: {
          $ref: "#/$defs/slider",
        },
      },
    },
    derived: {
      type: "object",
      description:
        "A quantity computed from other model entities at each time point.",
      required: ["fn"],
      additionalProperties: false,
      properties: {
        fn: {
          $ref: "#/$defs/node",
          description: "Expression computing the derived value.",
        },
        unit: {
          $ref: "#/$defs/unit",
          description: "Physical unit of the entity.",
        },
        displayName: {
          type: "string",
          description: "Human-readable label for UI and code generation.",
        },
        texName: {
          type: "string",
          description: "LaTeX rendering of the symbol.",
        },
      },
    },
    readout: {
      type: "object",
      description:
        "A quantity computed for reporting only; it does not feed back into the dynamics.",
      required: ["fn"],
      additionalProperties: false,
      properties: {
        fn: {
          $ref: "#/$defs/node",
          description: "Expression computing the readout value.",
        },
        unit: {
          $ref: "#/$defs/unit",
          description: "Physical unit of the entity.",
        },
        displayName: {
          type: "string",
          description: "Human-readable label for UI and code generation.",
        },
        texName: {
          type: "string",
          description: "LaTeX rendering of the symbol.",
        },
      },
    },
    reaction: {
      type: "object",
      description:
        "A reaction with a rate function and the stoichiometry it acts on.",
      required: ["fn", "stoichiometry"],
      additionalProperties: false,
      properties: {
        fn: {
          $ref: "#/$defs/node",
          description: "Rate expression of the reaction.",
        },
        stoichiometry: {
          type: "object",
          description:
            "Per-variable stoichiometric coefficient as a node tree (constant or dynamic).",
          additionalProperties: {
            $ref: "#/$defs/node",
          },
        },
        unit: {
          $ref: "#/$defs/unit",
          description: "Physical unit of the entity.",
        },
        displayName: {
          type: "string",
          description: "Human-readable label for UI and code generation.",
        },
        texName: {
          type: "string",
          description: "LaTeX rendering of the symbol.",
        },
      },
    },
    slider: {
      type: "object",
      description:
        "Interactive-slider configuration (mxlweb UI). Bounds are strings so the authored precision is preserved verbatim.",
      required: ["min", "max", "step"],
      additionalProperties: false,
      properties: {
        min: {
          type: "string",
          description: "Lower bound of the slider.",
        },
        max: {
          type: "string",
          description: "Upper bound of the slider.",
        },
        step: {
          type: "string",
          description: "Increment between slider positions.",
        },
        desc: {
          type: "string",
          description: "Optional tooltip / description for the slider.",
        },
      },
    },
    node: {
      type: "object",
      description:
        "A math expression node. The 'type' discriminator selects the operand fields. Besides the Content MathML operators, the array nodes of ADR 0014 (Sum, Mean, Std, MaxOf, MinOf, Index, Slice, At, Simpson; operands in `children`) reduce or select from 1-D data.",
      required: ["type"],
      properties: {
        type: {
          type: "string",
        },
        value: {
          type: ["number", "string", "boolean"],
          description: "Payload of a leaf node (Num/Name/Bool).",
        },
        child: {
          $ref: "#/$defs/node",
        },
        base: {
          $ref: "#/$defs/node",
        },
        left: {
          $ref: "#/$defs/node",
        },
        right: {
          $ref: "#/$defs/node",
        },
        children: {
          type: "array",
          items: {
            $ref: "#/$defs/node",
          },
        },
      },
      allOf: [
        {
          if: {
            properties: {
              type: {
                const: "Num",
              },
            },
          },
          then: {
            required: ["value"],
            properties: {
              value: {
                type: "number",
              },
            },
          },
        },
        {
          if: {
            properties: {
              type: {
                const: "Name",
              },
            },
          },
          then: {
            required: ["value"],
            properties: {
              value: {
                type: "string",
              },
            },
          },
        },
        {
          if: {
            properties: {
              type: {
                const: "Bool",
              },
            },
          },
          then: {
            required: ["value"],
            properties: {
              value: {
                type: "boolean",
              },
            },
          },
        },
      ],
    },
    mechanismNode: {
      type: "object",
      description:
        "A node in a `mechanism` expression tree. Identical to `node`, except a Name leaf's value is restricted to the two mechanism placeholders (`ode`, `nde`) and every operand recurses into mechanismNode rather than the unrestricted node, so the restriction holds at every depth.",
      required: ["type"],
      properties: {
        type: {
          type: "string",
        },
        value: {
          type: ["number", "string", "boolean"],
          description: "Payload of a leaf node (Num/Name/Bool).",
        },
        child: {
          $ref: "#/$defs/mechanismNode",
        },
        base: {
          $ref: "#/$defs/mechanismNode",
        },
        left: {
          $ref: "#/$defs/mechanismNode",
        },
        right: {
          $ref: "#/$defs/mechanismNode",
        },
        children: {
          type: "array",
          items: {
            $ref: "#/$defs/mechanismNode",
          },
        },
      },
      allOf: [
        {
          if: {
            properties: {
              type: {
                const: "Num",
              },
            },
          },
          then: {
            required: ["value"],
            properties: {
              value: {
                type: "number",
              },
            },
          },
        },
        {
          if: {
            properties: {
              type: {
                const: "Name",
              },
            },
          },
          then: {
            required: ["value"],
            properties: {
              value: {
                type: "string",
                enum: ["ode", "nde"],
              },
            },
          },
        },
        {
          if: {
            properties: {
              type: {
                const: "Bool",
              },
            },
          },
          then: {
            required: ["value"],
            properties: {
              value: {
                type: "boolean",
              },
            },
          },
        },
      ],
    },
    activationNode: {
      type: "object",
      description:
        "A node in an `activation.expression` tree. Identical to `node`, except a Name leaf's value is restricted to the single activation placeholder (`x`) and every operand recurses into activationNode rather than the unrestricted node, so the restriction holds at every depth.",
      required: ["type"],
      properties: {
        type: {
          type: "string",
        },
        value: {
          type: ["number", "string", "boolean"],
          description: "Payload of a leaf node (Num/Name/Bool).",
        },
        child: {
          $ref: "#/$defs/activationNode",
        },
        base: {
          $ref: "#/$defs/activationNode",
        },
        left: {
          $ref: "#/$defs/activationNode",
        },
        right: {
          $ref: "#/$defs/activationNode",
        },
        children: {
          type: "array",
          items: {
            $ref: "#/$defs/activationNode",
          },
        },
      },
      allOf: [
        {
          if: {
            properties: {
              type: {
                const: "Num",
              },
            },
          },
          then: {
            required: ["value"],
            properties: {
              value: {
                type: "number",
              },
            },
          },
        },
        {
          if: {
            properties: {
              type: {
                const: "Name",
              },
            },
          },
          then: {
            required: ["value"],
            properties: {
              value: {
                type: "string",
                enum: ["x"],
              },
            },
          },
        },
        {
          if: {
            properties: {
              type: {
                const: "Bool",
              },
            },
          },
          then: {
            required: ["value"],
            properties: {
              value: {
                type: "boolean",
              },
            },
          },
        },
      ],
    },
    unit: {
      type: "object",
      description:
        "Physical unit as a product of factors (the SBML unitDefinition model): multiplier * prod((10^prefix.scale * kind)^exponent). An empty `factors` list means dimensionless. See units.json for the shared kind/prefix vocabulary.",
      required: ["factors"],
      additionalProperties: false,
      properties: {
        factors: {
          type: "array",
          items: {
            $ref: "#/$defs/unitFactor",
          },
        },
        multiplier: {
          type: "number",
          exclusiveMinimum: 0,
          default: 1,
          description:
            "Scale not expressible by prefixes. Applied once to the whole unit.",
        },
      },
    },
    unitFactor: {
      type: "object",
      required: ["kind", "exponent"],
      additionalProperties: false,
      properties: {
        kind: {
          type: "string",
          pattern: "^[A-Za-z_][A-Za-z0-9_]*$",
          description:
            "A kind id from units.json, or the id of a custom unit declared in model.units.",
        },
        prefix: {
          enum: [
            "yotta",
            "zetta",
            "exa",
            "peta",
            "tera",
            "giga",
            "mega",
            "kilo",
            "hecto",
            "deca",
            "deci",
            "centi",
            "milli",
            "micro",
            "nano",
            "pico",
            "femto",
            "atto",
            "zepto",
            "yocto",
          ],
          description: "SI prefix applied to the kind before exponentiation.",
        },
        exponent: {
          type: "integer",
          not: {
            const: 0,
          },
        },
      },
    },
    customUnit: {
      type: "object",
      description:
        "A model-specific unit kind with no entry in the shared registry (e.g. OD600, cells). Treated as an opaque base dimension.",
      additionalProperties: false,
      properties: {
        symbol: {
          type: "string",
          description: "Plain-text symbol; defaults to the id.",
        },
        tex: {
          type: "string",
          description: "LaTeX rendering; defaults to \\mathrm{<id>}.",
        },
        description: {
          type: "string",
        },
      },
    },
    term: {
      type: "object",
      description:
        "A term rewriting a variable's dx/dt or (kinetic only) a reaction's rate through `mechanism` (spec_version 0.5, ADR 0008 §6). Terms on the same target compose in section order, each taking the previous result as `ode`; all terms of a target apply before its nn_blocks. A variable term acts on the assembled dx/dt (all reaction rates, including those corrected by reaction terms, times their stoichiometry); a reaction term rewrites the rate before the stoichiometry fans it out. Terms never enter the stoichiometric matrix. The term's contribution, mechanism(prev, term) - prev, is a quantity named after the term that readouts can read.",
      required: ["fn", "target", "target_kind", "mechanism"],
      additionalProperties: false,
      properties: {
        fn: {
          $ref: "#/$defs/node",
          description: "Expression of the term value, the `nde` of mechanism.",
        },
        target: {
          type: "string",
          description: "Name of the variable or reaction the term acts on.",
        },
        target_kind: {
          type: "string",
          enum: ["variable", "reaction"],
          description: "What target names.",
        },
        mechanism: {
          $ref: "#/$defs/mechanismNode",
          description:
            "How the term combines with its target, over the placeholders `ode` (the target's value so far) and `nde` (the term value). E.g. additive: Add(ode, nde); relative: Mul(ode, Add(1, nde)).",
        },
        unit: {
          $ref: "#/$defs/unit",
          description: "Physical unit of the term value.",
        },
        displayName: {
          type: "string",
          description: "Human-readable label for UI and code generation.",
        },
        texName: {
          type: "string",
          description: "LaTeX rendering of the symbol.",
        },
      },
    },
    event: {
      type: "object",
      description:
        "A discontinuity: when `trigger` crosses zero in `direction`, the variables and parameters in `assignments` get new values (spec_version 0.6, ADR 0017). Expressions may read variables, parameters, derived quantities, reaction rates and `time`.",
      required: ["trigger", "assignments"],
      additionalProperties: false,
      properties: {
        trigger: {
          $ref: "#/$defs/node",
          description:
            "Function whose zero crossing triggers the event. A boolean expression counts as -1 (false) and 1 (true).",
        },
        assignments: {
          type: "array",
          description:
            "The new values, applied together but written in order: an entry that reads the target of an earlier one reads its new value. Derived quantities and rates have their values from before the event.",
          items: {
            type: "object",
            required: ["target", "fn"],
            additionalProperties: false,
            properties: {
              target: {
                type: "string",
                description:
                  "Name of a variable or parameter; at most one entry per target.",
              },
              fn: {
                $ref: "#/$defs/node",
                description: "Its new value.",
              },
            },
          },
        },
        direction: {
          type: "string",
          enum: ["rising", "falling", "both"],
          description:
            "Which crossings trigger: `rising` from negative to positive. Absent means `both`.",
        },
        once: {
          type: "boolean",
          description: "Fires at most once per run. Absent means false.",
        },
        delay: {
          $ref: "#/$defs/node",
          description:
            "Time from the trigger to the assignments, evaluated at the trigger; must not be negative. Absent means 0.",
        },
        condition: {
          $ref: "#/$defs/node",
          description:
            "Exact boolean form of the trigger, for state checks: at the initial time, after another event's assignments, and for `persistent_trigger`. A number is true unless it is 0. Absent means `trigger > 0`, `trigger < 0` for a falling event.",
        },
        priority: {
          $ref: "#/$defs/node",
          description:
            "Among events executing at the same time the highest priority runs first, those without one last, ties in declaration order.",
        },
        fire_at_initial_time: {
          type: "boolean",
          description:
            "Fires at the start of a run if the condition holds there. Absent means false.",
        },
        values_at: {
          type: "string",
          enum: ["trigger", "execution"],
          description:
            "Whether a delayed event's values are computed at the trigger or at the execution. Absent means `trigger`.",
        },
        persistent_trigger: {
          type: "boolean",
          description:
            "False: a pending execution is cancelled if the condition turns false before it. Absent means true.",
        },
        displayName: {
          type: "string",
          description: "Human-readable label for UI and code generation.",
        },
      },
    },
  },
};

export const odeSchema: JsonSchema = {
  $schema: "https://json-schema.org/draft/2020-12/schema",
  $id: "https://raw.githubusercontent.com/Computational-Biology-Aachen/mxl-schemas/main/v0/ode-model.schema.json",
  title: "Mxl ode model format",
  description:
    "Version-controllable JSON representation of an ODE mechanistic model, shared between mxlpy and mxlweb. The time derivative of each variable is encoded directly on the variable (dx/dt) rather than derived from reactions. Rate expressions are stored as trees of math nodes from the shared MathML node set.",
  type: "object",
  required: ["spec_version", "kind", "model_id", "model"],
  properties: {
    $schema: {
      type: "string",
      description: "URI of this schema, for editor tooling.",
    },
    spec_version: {
      type: "string",
      description:
        "Version of the .mxl.json format (pre-1.0: a minor bump may break, see ADR 0011). 0.2 adds units, 0.3 adds data (`data_ref`), 0.4 array-valued derived quantities that depend on parameters, variables or time (ADR 0015), 0.5 terms and hidden-state nn_blocks (ADR 0008 §6); earlier files remain valid.",
      enum: ["0.1", "0.2", "0.3", "0.4", "0.5"],
    },
    kind: {
      type: "string",
      description:
        "Discriminator identifying the model formulation; selects which schema applies.",
      const: "ode",
    },
    model_id: {
      type: "string",
      description: "Identifier of the model.",
    },
    description: {
      type: "string",
      description: "Human-readable description of the model.",
    },
    data_ref: {
      type: "string",
      minLength: 1,
      description:
        "Path, relative to this file, of the model's data sidecar (model-data.schema.json): named 1-D arrays such as spectra (ADR 0014). Math reaches data only through array nodes (`Simpson`, `Sum`, `Index`, ...) whose subtrees reference nothing but data and numbers, so every such subtree is a constant. Present iff the model has data.",
    },
    model: {
      type: "object",
      required: ["variables", "parameters", "derived", "readouts"],
      additionalProperties: false,
      properties: {
        variables: {
          type: "object",
          description: "State variables keyed by name.",
          additionalProperties: {
            $ref: "#/$defs/variable",
          },
        },
        parameters: {
          type: "object",
          description: "Constant parameters keyed by name.",
          additionalProperties: {
            $ref: "#/$defs/parameter",
          },
        },
        derived: {
          type: "object",
          description: "Derived quantities keyed by name.",
          additionalProperties: {
            $ref: "#/$defs/derived",
          },
        },
        readouts: {
          type: "object",
          description: "Readouts keyed by name.",
          additionalProperties: {
            $ref: "#/$defs/readout",
          },
        },
        nn_blocks: {
          type: "object",
          description:
            "UDE/NODE correction terms keyed by name (mxlweb ADR 0005, v2 layout). Trained weight/bias values are never stored as ordinary parameters or inline here — they live in an external per-block JSON sidecar file (see nn-weights.schema.json) referenced by each block's weights_ref, keeping numeric weights structurally separate from parameters that carry kinetic/biological meaning. This section records the architecture and composition needed to regenerate, re-edit, or evaluate a block, and is optional — a document with no NN blocks simply omits it. On one target, all terms apply before any nn_blocks entry, each section in its own order.",
          additionalProperties: {
            $ref: "#/$defs/nnBlock",
          },
        },
        units: {
          type: "object",
          description:
            "Custom unit kinds used by this model's units, keyed by id. Ids must not collide with registry kinds in units.json.",
          propertyNames: {
            pattern: "^[A-Za-z_][A-Za-z0-9_]*$",
          },
          additionalProperties: {
            $ref: "#/$defs/customUnit",
          },
        },
        terms: {
          type: "object",
          description:
            "Terms keyed by name, in composition order (spec_version 0.5). Like nn_blocks, a consumer must interpret them to simulate the model.",
          additionalProperties: {
            $ref: "#/$defs/term",
          },
        },
      },
    },
  },
  $defs: {
    nnBlock: {
      type: "object",
      description:
        "A UDE/NODE correction term: a stack of layers (only `dense` exists today) added onto one or more existing variables' dynamics via `mechanism`. Each layer carries its own optional activation (see `nnLayer`) — there is no separate block-level activation field.",
      required: [
        "inputs",
        "layers",
        "seed",
        "target_kind",
        "targets",
        "trained",
        "mechanism",
      ],
      additionalProperties: false,
      properties: {
        inputs: {
          type: "array",
          description:
            "Names of existing variables/parameters/derived quantities the block reads.",
          items: {
            type: "string",
          },
        },
        layers: {
          type: "array",
          description:
            "The network's layer stack, input-to-output order. The final layer's width is the number of outputs (must match the length of targets).",
          minItems: 1,
          items: {
            $ref: "#/$defs/nnLayer",
          },
        },
        seed: {
          type: "integer",
          description:
            "Seed for reproducible Glorot-uniform weight initialization, used once when the block is (re-)generated and whenever trained is false (no weights_ref to load instead).",
        },
        target_kind: {
          type: "string",
          enum: ["variable"],
          description:
            'What targets names — always "variable" for an ode-model (dx/dt is authored directly, per-equation; there is no reaction/stoichiometry concept to correct at a finer grain here). Present, not omitted, for schema symmetry with kinetic-model.schema.json, which also allows "reaction".',
        },
        targets: {
          type: "array",
          description:
            "Which existing variable(s) this block corrects — one entry per output, in order.",
          items: {
            type: "string",
          },
        },
        trained: {
          type: "boolean",
          description:
            "Whether this block has been fit. true requires weights_ref (load trained values); false forbids it (initialize from seed instead).",
        },
        weights_ref: {
          type: "string",
          description:
            "Relative path, resolved against this .mxl.json file's own location, to a JSON sidecar file (nn-weights.schema.json) holding this block's trained weight/bias values. Required when trained is true; must be absent when trained is false.",
        },
        scale: {
          type: "number",
          description:
            "Initial value for the block's single trainable output-scaling factor, referenced as `nde` inside mechanism after being applied: NN(x,θ) is scaled by this factor before mechanism composes it onto the mechanistic term, shared across all of the block's outputs. Required without hidden_states; optional with them (absent: no scaling).",
        },
        mechanism: {
          $ref: "#/$defs/mechanismNode",
          description:
            "How this block's (scaled) output composes onto the mechanistic dynamics of its target(s), as a math expression over exactly two named placeholders: `ode` (the pre-existing dx/dt term for this target) and `nde` (this block's scaled network output). E.g. additive: Add(ode, nde) -- dx/dt = f(x,p,t) + scale*NN(x,θ). relative_multiply: Mul(ode, Add(1, nde)) -- dx/dt = f(x,p,t) * (1 + scale*NN(x,θ)); a near-zero/untrained network leaves f unchanged. multiply: Mul(ode, nde) -- dx/dt = f(x,p,t) * scale*NN(x,θ); a bare product with no such safeguard, a near-zero/untrained network zeroes out both f and the gradient w.r.t. every mechanistic parameter. When a variable has multiple blocks, they compose sequentially in insertion order: the first block's mechanism takes the purely mechanistic dx/dt as ode; each subsequent block's mechanism takes the previous block's already-composed result as its ode. This is the only well-defined generalization once mechanism is an arbitrary expression rather than a fixed set of categories -- unlike the old closed enum, block order is now numerically significant whenever more than one block targets the same variable.",
        },
        hidden_states: {
          type: "integer",
          minimum: 1,
          description:
            "Number of hidden states h owned by the block (spec_version 0.5, ADR 0008 §6). With hidden states the network is dh/dt = NN(inputs / input_scales, h): it reads the block's own states after `inputs`, and its final layer's width is hidden_states, not the number of targets. Each target k then gets the readout (W h)_k, times `scale` if given, as `nde`. The states are named `{block}_h{i}` (0-indexed), are part of the state vector after the model's variables, and start at the sidecar's `h0` (0 for an untrained block). Without hidden states the block is a Markovian correction and `scale` is required.",
        },
        input_scales: {
          type: "array",
          items: {
            type: "number",
            exclusiveMinimum: 0,
          },
          description:
            "Constants the inputs are divided by before the first layer, one per entry of `inputs` (spec_version 0.5). Absent means 1 for every input.",
        },
        output_scales: {
          type: "array",
          items: {
            type: "number",
            exclusiveMinimum: 0,
          },
          description:
            "Constants each target's `nde` is multiplied by, one per entry of `targets` (spec_version 0.5), e.g. a characteristic rate so that the weights stay dimensionless. Absent means 1 for every target.",
        },
      },
      allOf: [
        {
          if: {
            properties: {
              trained: {
                const: true,
              },
            },
          },
          then: {
            required: ["weights_ref"],
          },
        },
        {
          if: {
            properties: {
              trained: {
                const: false,
              },
            },
          },
          then: {
            not: {
              required: ["weights_ref"],
            },
          },
        },
        {
          if: {
            not: {
              required: ["hidden_states"],
            },
          },
          then: {
            required: ["scale"],
          },
        },
      ],
    },
    nnLayer: {
      type: "object",
      description:
        "One layer of an nn_block's stack. type selects the layer kind; only dense exists today, but every layer is tagged so a downstream library can map future kinds to the right constructor without guessing from shape alone.",
      required: ["type", "width"],
      additionalProperties: false,
      properties: {
        type: {
          type: "string",
          enum: ["dense"],
          description: "Layer kind discriminator.",
        },
        width: {
          type: "integer",
          description:
            "Number of output units of this layer (a dense layer's fan-out).",
          minimum: 1,
        },
        activation: {
          $ref: "#/$defs/nnActivation",
          description:
            "Activation applied elementwise to this layer's output. Absent means identity/linear (so this layer's output can take any real value) — the common case for the final layer, but any layer, including the final one, may carry a non-identity activation.",
        },
      },
    },
    nnActivation: {
      type: "object",
      description:
        "A named activation function with a portable math definition, applied elementwise.",
      required: ["name", "expression"],
      additionalProperties: false,
      properties: {
        name: {
          type: "string",
          description:
            'Recognized name (e.g. "softplus") so a backend with its own native, optimized implementation can use it directly instead of evaluating expression node-by-node.',
        },
        expression: {
          $ref: "#/$defs/activationNode",
          description:
            "Portable definition over the single placeholder `x` (the pre-activation value), usable by any consumer regardless of whether it recognizes name.",
        },
      },
    },
    variable: {
      type: "object",
      description:
        "A state variable with an initial value and its time derivative (dx/dt) encoded directly.",
      required: ["value", "fn"],
      additionalProperties: false,
      properties: {
        value: {
          $ref: "#/$defs/node",
          description:
            "Initial value: a constant (Num node) or an initial-assignment expression.",
        },
        fn: {
          $ref: "#/$defs/node",
          description: "Time derivative dx/dt of the variable.",
        },
        unit: {
          $ref: "#/$defs/unit",
          description: "Physical unit of the entity.",
        },
        displayName: {
          type: "string",
          description: "Human-readable label for UI and code generation.",
        },
        texName: {
          type: "string",
          description: "LaTeX rendering of the symbol.",
        },
        slider: {
          $ref: "#/$defs/slider",
        },
      },
    },
    parameter: {
      type: "object",
      description: "A constant parameter.",
      required: ["value"],
      additionalProperties: false,
      properties: {
        value: {
          $ref: "#/$defs/node",
          description:
            "Value: a constant (Num node) or an initial-assignment expression.",
        },
        unit: {
          $ref: "#/$defs/unit",
          description: "Physical unit of the entity.",
        },
        displayName: {
          type: "string",
          description: "Human-readable label for UI and code generation.",
        },
        texName: {
          type: "string",
          description: "LaTeX rendering of the symbol.",
        },
        slider: {
          $ref: "#/$defs/slider",
        },
      },
    },
    derived: {
      type: "object",
      description:
        "A quantity computed from other model entities at each time point.",
      required: ["fn"],
      additionalProperties: false,
      properties: {
        fn: {
          $ref: "#/$defs/node",
          description: "Expression computing the derived value.",
        },
        unit: {
          $ref: "#/$defs/unit",
          description: "Physical unit of the entity.",
        },
        displayName: {
          type: "string",
          description: "Human-readable label for UI and code generation.",
        },
        texName: {
          type: "string",
          description: "LaTeX rendering of the symbol.",
        },
      },
    },
    readout: {
      type: "object",
      description:
        "A quantity computed for reporting only; it does not feed back into the dynamics.",
      required: ["fn"],
      additionalProperties: false,
      properties: {
        fn: {
          $ref: "#/$defs/node",
          description: "Expression computing the readout value.",
        },
        unit: {
          $ref: "#/$defs/unit",
          description: "Physical unit of the entity.",
        },
        displayName: {
          type: "string",
          description: "Human-readable label for UI and code generation.",
        },
        texName: {
          type: "string",
          description: "LaTeX rendering of the symbol.",
        },
      },
    },
    slider: {
      type: "object",
      description:
        "Interactive-slider configuration (mxlweb UI). Bounds are strings so the authored precision is preserved verbatim.",
      required: ["min", "max", "step"],
      additionalProperties: false,
      properties: {
        min: {
          type: "string",
          description: "Lower bound of the slider.",
        },
        max: {
          type: "string",
          description: "Upper bound of the slider.",
        },
        step: {
          type: "string",
          description: "Increment between slider positions.",
        },
        desc: {
          type: "string",
          description: "Optional tooltip / description for the slider.",
        },
      },
    },
    node: {
      type: "object",
      description:
        "A math expression node. The 'type' discriminator selects the operand fields. Besides the Content MathML operators, the array nodes of ADR 0014 (Sum, Mean, Std, MaxOf, MinOf, Index, Slice, At, Simpson; operands in `children`) reduce or select from 1-D data.",
      required: ["type"],
      properties: {
        type: {
          type: "string",
        },
        value: {
          type: ["number", "string", "boolean"],
          description: "Payload of a leaf node (Num/Name/Bool).",
        },
        child: {
          $ref: "#/$defs/node",
        },
        base: {
          $ref: "#/$defs/node",
        },
        left: {
          $ref: "#/$defs/node",
        },
        right: {
          $ref: "#/$defs/node",
        },
        children: {
          type: "array",
          items: {
            $ref: "#/$defs/node",
          },
        },
      },
      allOf: [
        {
          if: {
            properties: {
              type: {
                const: "Num",
              },
            },
          },
          then: {
            required: ["value"],
            properties: {
              value: {
                type: "number",
              },
            },
          },
        },
        {
          if: {
            properties: {
              type: {
                const: "Name",
              },
            },
          },
          then: {
            required: ["value"],
            properties: {
              value: {
                type: "string",
              },
            },
          },
        },
        {
          if: {
            properties: {
              type: {
                const: "Bool",
              },
            },
          },
          then: {
            required: ["value"],
            properties: {
              value: {
                type: "boolean",
              },
            },
          },
        },
      ],
    },
    mechanismNode: {
      type: "object",
      description:
        "A node in a `mechanism` expression tree. Identical to `node`, except a Name leaf's value is restricted to the two mechanism placeholders (`ode`, `nde`) and every operand recurses into mechanismNode rather than the unrestricted node, so the restriction holds at every depth.",
      required: ["type"],
      properties: {
        type: {
          type: "string",
        },
        value: {
          type: ["number", "string", "boolean"],
          description: "Payload of a leaf node (Num/Name/Bool).",
        },
        child: {
          $ref: "#/$defs/mechanismNode",
        },
        base: {
          $ref: "#/$defs/mechanismNode",
        },
        left: {
          $ref: "#/$defs/mechanismNode",
        },
        right: {
          $ref: "#/$defs/mechanismNode",
        },
        children: {
          type: "array",
          items: {
            $ref: "#/$defs/mechanismNode",
          },
        },
      },
      allOf: [
        {
          if: {
            properties: {
              type: {
                const: "Num",
              },
            },
          },
          then: {
            required: ["value"],
            properties: {
              value: {
                type: "number",
              },
            },
          },
        },
        {
          if: {
            properties: {
              type: {
                const: "Name",
              },
            },
          },
          then: {
            required: ["value"],
            properties: {
              value: {
                type: "string",
                enum: ["ode", "nde"],
              },
            },
          },
        },
        {
          if: {
            properties: {
              type: {
                const: "Bool",
              },
            },
          },
          then: {
            required: ["value"],
            properties: {
              value: {
                type: "boolean",
              },
            },
          },
        },
      ],
    },
    activationNode: {
      type: "object",
      description:
        "A node in an `activation.expression` tree. Identical to `node`, except a Name leaf's value is restricted to the single activation placeholder (`x`) and every operand recurses into activationNode rather than the unrestricted node, so the restriction holds at every depth.",
      required: ["type"],
      properties: {
        type: {
          type: "string",
        },
        value: {
          type: ["number", "string", "boolean"],
          description: "Payload of a leaf node (Num/Name/Bool).",
        },
        child: {
          $ref: "#/$defs/activationNode",
        },
        base: {
          $ref: "#/$defs/activationNode",
        },
        left: {
          $ref: "#/$defs/activationNode",
        },
        right: {
          $ref: "#/$defs/activationNode",
        },
        children: {
          type: "array",
          items: {
            $ref: "#/$defs/activationNode",
          },
        },
      },
      allOf: [
        {
          if: {
            properties: {
              type: {
                const: "Num",
              },
            },
          },
          then: {
            required: ["value"],
            properties: {
              value: {
                type: "number",
              },
            },
          },
        },
        {
          if: {
            properties: {
              type: {
                const: "Name",
              },
            },
          },
          then: {
            required: ["value"],
            properties: {
              value: {
                type: "string",
                enum: ["x"],
              },
            },
          },
        },
        {
          if: {
            properties: {
              type: {
                const: "Bool",
              },
            },
          },
          then: {
            required: ["value"],
            properties: {
              value: {
                type: "boolean",
              },
            },
          },
        },
      ],
    },
    unit: {
      type: "object",
      description:
        "Physical unit as a product of factors (the SBML unitDefinition model): multiplier * prod((10^prefix.scale * kind)^exponent). An empty `factors` list means dimensionless. See units.json for the shared kind/prefix vocabulary.",
      required: ["factors"],
      additionalProperties: false,
      properties: {
        factors: {
          type: "array",
          items: {
            $ref: "#/$defs/unitFactor",
          },
        },
        multiplier: {
          type: "number",
          exclusiveMinimum: 0,
          default: 1,
          description:
            "Scale not expressible by prefixes. Applied once to the whole unit.",
        },
      },
    },
    unitFactor: {
      type: "object",
      required: ["kind", "exponent"],
      additionalProperties: false,
      properties: {
        kind: {
          type: "string",
          pattern: "^[A-Za-z_][A-Za-z0-9_]*$",
          description:
            "A kind id from units.json, or the id of a custom unit declared in model.units.",
        },
        prefix: {
          enum: [
            "yotta",
            "zetta",
            "exa",
            "peta",
            "tera",
            "giga",
            "mega",
            "kilo",
            "hecto",
            "deca",
            "deci",
            "centi",
            "milli",
            "micro",
            "nano",
            "pico",
            "femto",
            "atto",
            "zepto",
            "yocto",
          ],
          description: "SI prefix applied to the kind before exponentiation.",
        },
        exponent: {
          type: "integer",
          not: {
            const: 0,
          },
        },
      },
    },
    customUnit: {
      type: "object",
      description:
        "A model-specific unit kind with no entry in the shared registry (e.g. OD600, cells). Treated as an opaque base dimension.",
      additionalProperties: false,
      properties: {
        symbol: {
          type: "string",
          description: "Plain-text symbol; defaults to the id.",
        },
        tex: {
          type: "string",
          description: "LaTeX rendering; defaults to \\mathrm{<id>}.",
        },
        description: {
          type: "string",
        },
      },
    },
    term: {
      type: "object",
      description:
        "A term rewriting a variable's dx/dt or (kinetic only) a reaction's rate through `mechanism` (spec_version 0.5, ADR 0008 §6). Terms on the same target compose in section order, each taking the previous result as `ode`; all terms of a target apply before its nn_blocks. A variable term acts on the assembled dx/dt (all reaction rates, including those corrected by reaction terms, times their stoichiometry); a reaction term rewrites the rate before the stoichiometry fans it out. Terms never enter the stoichiometric matrix. The term's contribution, mechanism(prev, term) - prev, is a quantity named after the term that readouts can read.",
      required: ["fn", "target", "target_kind", "mechanism"],
      additionalProperties: false,
      properties: {
        fn: {
          $ref: "#/$defs/node",
          description: "Expression of the term value, the `nde` of mechanism.",
        },
        target: {
          type: "string",
          description: "Name of the variable or reaction the term acts on.",
        },
        target_kind: {
          type: "string",
          enum: ["variable"],
          description: "What target names.",
        },
        mechanism: {
          $ref: "#/$defs/mechanismNode",
          description:
            "How the term combines with its target, over the placeholders `ode` (the target's value so far) and `nde` (the term value). E.g. additive: Add(ode, nde); relative: Mul(ode, Add(1, nde)).",
        },
        unit: {
          $ref: "#/$defs/unit",
          description: "Physical unit of the term value.",
        },
        displayName: {
          type: "string",
          description: "Human-readable label for UI and code generation.",
        },
        texName: {
          type: "string",
          description: "LaTeX rendering of the symbol.",
        },
      },
    },
  },
};

export const steadyStateSchema: JsonSchema = {
  $schema: "https://json-schema.org/draft/2020-12/schema",
  $id: "https://raw.githubusercontent.com/Computational-Biology-Aachen/mxl-schemas/main/v0/steady-state-model.schema.json",
  title: "Mxl steady-state model format",
  description:
    "Version-controllable JSON representation of an algebraic (steady-state) model, shared between mxlpy and mxlweb. There are no state variables and no time integration: the outputs are closed-form derived quantities of the parameters. Expressions are stored as trees of math nodes from the shared MathML node set.",
  type: "object",
  required: ["spec_version", "kind", "model_id", "model"],
  properties: {
    $schema: {
      type: "string",
      description: "URI of this schema, for editor tooling.",
    },
    spec_version: {
      type: "string",
      description:
        "Version of the .mxl.json format (pre-1.0: a minor bump may break, see ADR 0011). 0.2 adds units, 0.3 adds data (`data_ref`), 0.4 array-valued derived quantities that depend on parameters, variables or time (ADR 0015); earlier files remain valid.",
      enum: ["0.1", "0.2", "0.3", "0.4"],
    },
    kind: {
      type: "string",
      description:
        "Discriminator identifying the model formulation; selects which schema applies.",
      const: "steady-state",
    },
    model_id: {
      type: "string",
      description: "Identifier of the model.",
    },
    description: {
      type: "string",
      description: "Human-readable description of the model.",
    },
    data_ref: {
      type: "string",
      minLength: 1,
      description:
        "Path, relative to this file, of the model's data sidecar (model-data.schema.json): named 1-D arrays such as spectra (ADR 0014). Math reaches data only through array nodes (`Simpson`, `Sum`, `Index`, ...) whose subtrees reference nothing but data and numbers, so every such subtree is a constant. Present iff the model has data.",
    },
    model: {
      type: "object",
      required: ["parameters", "derived"],
      additionalProperties: false,
      properties: {
        parameters: {
          type: "object",
          description:
            "Constant parameters keyed by name. Any parameter can be swept as the independent axis.",
          additionalProperties: {
            $ref: "#/$defs/parameter",
          },
        },
        derived: {
          type: "object",
          description:
            "Derived quantities keyed by name — the algebraic outputs of the model.",
          additionalProperties: {
            $ref: "#/$defs/derived",
          },
        },
        units: {
          type: "object",
          description:
            "Custom unit kinds used by this model's units, keyed by id. Ids must not collide with registry kinds in units.json.",
          propertyNames: {
            pattern: "^[A-Za-z_][A-Za-z0-9_]*$",
          },
          additionalProperties: {
            $ref: "#/$defs/customUnit",
          },
        },
      },
    },
  },
  $defs: {
    parameter: {
      type: "object",
      description: "A constant parameter.",
      required: ["value"],
      additionalProperties: false,
      properties: {
        value: {
          $ref: "#/$defs/node",
          description:
            "Value: a constant (Num node) or an initial-assignment expression.",
        },
        unit: {
          $ref: "#/$defs/unit",
          description: "Physical unit of the entity.",
        },
        displayName: {
          type: "string",
          description: "Human-readable label for UI and code generation.",
        },
        texName: {
          type: "string",
          description: "LaTeX rendering of the symbol.",
        },
        slider: {
          $ref: "#/$defs/slider",
        },
      },
    },
    derived: {
      type: "object",
      description:
        "A quantity computed from the parameters — an output of the model.",
      required: ["fn"],
      additionalProperties: false,
      properties: {
        fn: {
          $ref: "#/$defs/node",
          description: "Expression computing the derived value.",
        },
        unit: {
          $ref: "#/$defs/unit",
          description: "Physical unit of the entity.",
        },
        displayName: {
          type: "string",
          description: "Human-readable label for UI and code generation.",
        },
        texName: {
          type: "string",
          description: "LaTeX rendering of the symbol.",
        },
      },
    },
    slider: {
      type: "object",
      description:
        "Interactive-slider configuration (mxlweb UI). Bounds are strings so the authored precision is preserved verbatim.",
      required: ["min", "max", "step"],
      additionalProperties: false,
      properties: {
        min: {
          type: "string",
          description: "Lower bound of the slider.",
        },
        max: {
          type: "string",
          description: "Upper bound of the slider.",
        },
        step: {
          type: "string",
          description: "Increment between slider positions.",
        },
        desc: {
          type: "string",
          description: "Optional tooltip / description for the slider.",
        },
      },
    },
    node: {
      type: "object",
      description:
        "A math expression node. The 'type' discriminator selects the operand fields. Besides the Content MathML operators, the array nodes of ADR 0014 (Sum, Mean, Std, MaxOf, MinOf, Index, Slice, At, Simpson; operands in `children`) reduce or select from 1-D data.",
      required: ["type"],
      properties: {
        type: {
          type: "string",
        },
        value: {
          type: ["number", "string", "boolean"],
          description: "Payload of a leaf node (Num/Name/Bool).",
        },
        child: {
          $ref: "#/$defs/node",
        },
        base: {
          $ref: "#/$defs/node",
        },
        left: {
          $ref: "#/$defs/node",
        },
        right: {
          $ref: "#/$defs/node",
        },
        children: {
          type: "array",
          items: {
            $ref: "#/$defs/node",
          },
        },
      },
      allOf: [
        {
          if: {
            properties: {
              type: {
                const: "Num",
              },
            },
          },
          then: {
            required: ["value"],
            properties: {
              value: {
                type: "number",
              },
            },
          },
        },
        {
          if: {
            properties: {
              type: {
                const: "Name",
              },
            },
          },
          then: {
            required: ["value"],
            properties: {
              value: {
                type: "string",
              },
            },
          },
        },
        {
          if: {
            properties: {
              type: {
                const: "Bool",
              },
            },
          },
          then: {
            required: ["value"],
            properties: {
              value: {
                type: "boolean",
              },
            },
          },
        },
      ],
    },
    unit: {
      type: "object",
      description:
        "Physical unit as a product of factors (the SBML unitDefinition model): multiplier * prod((10^prefix.scale * kind)^exponent). An empty `factors` list means dimensionless. See units.json for the shared kind/prefix vocabulary.",
      required: ["factors"],
      additionalProperties: false,
      properties: {
        factors: {
          type: "array",
          items: {
            $ref: "#/$defs/unitFactor",
          },
        },
        multiplier: {
          type: "number",
          exclusiveMinimum: 0,
          default: 1,
          description:
            "Scale not expressible by prefixes. Applied once to the whole unit.",
        },
      },
    },
    unitFactor: {
      type: "object",
      required: ["kind", "exponent"],
      additionalProperties: false,
      properties: {
        kind: {
          type: "string",
          pattern: "^[A-Za-z_][A-Za-z0-9_]*$",
          description:
            "A kind id from units.json, or the id of a custom unit declared in model.units.",
        },
        prefix: {
          enum: [
            "yotta",
            "zetta",
            "exa",
            "peta",
            "tera",
            "giga",
            "mega",
            "kilo",
            "hecto",
            "deca",
            "deci",
            "centi",
            "milli",
            "micro",
            "nano",
            "pico",
            "femto",
            "atto",
            "zepto",
            "yocto",
          ],
          description: "SI prefix applied to the kind before exponentiation.",
        },
        exponent: {
          type: "integer",
          not: {
            const: 0,
          },
        },
      },
    },
    customUnit: {
      type: "object",
      description:
        "A model-specific unit kind with no entry in the shared registry (e.g. OD600, cells). Treated as an opaque base dimension.",
      additionalProperties: false,
      properties: {
        symbol: {
          type: "string",
          description: "Plain-text symbol; defaults to the id.",
        },
        tex: {
          type: "string",
          description: "LaTeX rendering; defaults to \\mathrm{<id>}.",
        },
        description: {
          type: "string",
        },
      },
    },
  },
};

export const modelDataSchema: JsonSchema = {
  $schema: "https://json-schema.org/draft/2020-12/schema",
  $id: "https://raw.githubusercontent.com/Computational-Biology-Aachen/mxl-schemas/main/v0/model-data.schema.json",
  title: "Mxl model data sidecar",
  description:
    "The data of one model, referenced by its `data_ref` (kinetic-model.schema.json / ode-model.schema.json / steady-state-model.schema.json): named 1-D arrays such as spectra (ADR 0014). Kept out of the model file so that file stays small and diffable, as nn weights are (ADR 0008). A table is stored as one array per column; arrays sampled on a shared axis (e.g. wavelength) list that axis as an array of its own.",
  type: "object",
  propertyNames: {
    pattern: "^[A-Za-z_][A-Za-z0-9_]*$",
  },
  additionalProperties: {
    type: "object",
    required: ["values"],
    additionalProperties: false,
    properties: {
      values: {
        type: "array",
        items: {
          type: "number",
        },
        minItems: 1,
        description: "The array's values.",
      },
      unit: {
        description:
          "Unit of every value, in the representation of the model formats' `$defs/unit` (units.json).",
      },
      description: {
        type: "string",
        description: "What the array holds.",
      },
    },
  },
};
