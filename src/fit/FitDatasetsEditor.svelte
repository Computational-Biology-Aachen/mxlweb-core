<!--
 @component
 The datasets of a joint fit (datasets.ts), one card each: its file and
 column mapping, and the conditions it was measured under (protocol,
 parameter values, initial values, pre-run) and its weight.

 Every change hands a new list to `onchange`; the datasets are never mutated.
-->

<script lang="ts">
  import { Button } from "@computational-biology-aachen/design";
  import type { ModelBuilderBase } from "../index";
  import { autoMapColumns, conditionParameters } from "./columnMapping";
  import { parseCsvFile } from "./csvParse";
  import { pooledScales, type FitDataset, type FitPreRun } from "./datasets";
  import FitMappingTable from "./FitMappingTable.svelte";
  import FitProtocolEditor, {
    type ProtocolPreset,
  } from "./FitProtocolEditor.svelte";
  import type { FitDataKind } from "./types";

  let {
    model,
    datasets,
    onchange,
    errors = {},
    protocolPresets = [],
    disabled = false,
  }: {
    model: ModelBuilderBase;
    datasets: FitDataset[];
    onchange: (datasets: FitDataset[]) => void;
    /** What is wrong with a dataset, by its id. */
    errors?: Record<string, string>;
    protocolPresets?: ProtocolPreset[];
    disabled?: boolean;
  } = $props();

  const uid = $props.id();

  let parameterNames = $derived(conditionParameters(model));
  let variableNames = $derived(model.getNames());
  let scales = $derived(pooledScales(datasets));
  let fileErrors = $state<Record<string, string>>({});

  function update(id: string, patch: Partial<FitDataset>) {
    onchange(datasets.map((d) => (d.id === id ? { ...d, ...patch } : d)));
  }

  function freshId(): string {
    let n = datasets.length + 1;
    while (datasets.some((d) => d.id === `dataset-${n}`)) n++;
    return `dataset-${n}`;
  }

  function add() {
    onchange([
      ...datasets,
      {
        id: freshId(),
        name: `Dataset ${datasets.length + 1}`,
        kind: "timeCourse",
        targets: [],
      },
    ]);
  }

  function remove(d: FitDataset) {
    delete fileErrors[d.id];
    onchange(datasets.filter((x) => x !== d));
  }

  function duplicate(d: FitDataset) {
    const at = datasets.indexOf(d) + 1;
    onchange(
      datasets.toSpliced(at, 0, {
        ...d,
        id: freshId(),
        name: `${d.name} (copy)`,
      }),
    );
  }

  function setKind(d: FitDataset, kind: FitDataKind) {
    update(d.id, {
      kind,
      ...(d.csv
        ? autoMapColumns(d.csv, model, kind === "steadyState", d.timeColumn)
        : {}),
    });
  }

  async function setFile(d: FitDataset, input: HTMLInputElement) {
    const file = input.files?.[0];
    input.value = "";
    if (!file) return;
    delete fileErrors[d.id];
    try {
      const csv = await parseCsvFile(file);
      update(d.id, {
        csv,
        ...autoMapColumns(csv, model, d.kind === "steadyState"),
      });
    } catch (e) {
      fileErrors[d.id] = e instanceof Error ? e.message : "Failed to parse file";
    }
  }

  function setPreRun(d: FitDataset, kind: string) {
    const { parameters, initial } = d.preRun ?? {};
    const kept = {
      ...(parameters ? { parameters } : {}),
      ...(initial ? { initial } : {}),
    };
    update(d.id, {
      preRun:
        kind === "steadyState"
          ? { kind, ...kept }
          : kind === "duration"
            ? { kind, duration: 100, ...kept }
            : undefined,
    });
  }

  const defaultOf = (name: string) =>
    model.parameters.get(name)?.value ??
    model.resolveInitialValues()[variableNames.indexOf(name)] ??
    0;

  /** A dataset's residual scales: the pooled ones under its weight. */
  function scalesOf({ weight = 1 }: FitDataset): Record<string, number> {
    if (!(weight > 0)) return scales;
    return Object.fromEntries(
      Object.entries(scales).map(([k, s]) => [k, s / Math.sqrt(weight)]),
    );
  }
</script>

{#snippet values(
  label: string,
  names: string[],
  table: Record<string, number> | undefined,
  set: (table: Record<string, number>) => void,
  help?: string,
)}
  {@const rows = Object.entries(table ?? {})}
  <fieldset disabled={disabled}>
    <legend>{label}</legend>
    {#if help}<p class="help">{help}</p>{/if}
    {#each rows as [name, value] (name)}
      <div class="field">
        <label>
          <span class="field-name">{name}</span>
          <input
            type="number"
            step="any"
            required
            value={Number.isFinite(value) ? value : ""}
            onchange={(e) =>
              set({ ...table, [name]: e.currentTarget.valueAsNumber })}
          />
        </label>
        <button
          type="button"
          class="link"
          aria-label="Remove {name}"
          onclick={() =>
            set(Object.fromEntries(rows.filter(([k]) => k !== name)))}
          >remove</button
        >
      </div>
    {/each}
    <select
      aria-label="Add to {label.toLowerCase()}"
      value=""
      onchange={(e) => {
        const name = e.currentTarget.value;
        e.currentTarget.value = "";
        if (name) set({ ...table, [name]: defaultOf(name) });
      }}
    >
      <option value="">+ set a value…</option>
      {#each names.filter((n) => table?.[n] === undefined) as name (name)}
        <option value={name}>{name}</option>
      {/each}
    </select>
  </fieldset>
{/snippet}

<div class="datasets">
  {#each datasets as d (d.id)}
    {@const error = [fileErrors[d.id], errors[d.id]].filter(Boolean).join(" ")}
    {@const preRun = d.preRun}
    <section
      class={["card", error && "invalid"]}
      aria-label={d.name}
    >
      <div class="header">
        <label>
          Name
          <input
            type="text"
            autocomplete="off"
            value={d.name}
            disabled={disabled}
            onchange={(e) => update(d.id, { name: e.currentTarget.value })}
          />
        </label>
        <label>
          Kind
          <select
            value={d.kind}
            disabled={disabled}
            onchange={(e) =>
              setKind(d, e.currentTarget.value as FitDataKind)}
          >
            <option value="timeCourse">Time course</option>
            <option value="protocol">Protocol time course</option>
            <option value="steadyState">Steady states</option>
          </select>
        </label>
        <span class="actions">
          <button
            type="button"
            class="link"
            disabled={disabled}
            onclick={() => duplicate(d)}>duplicate</button
          >
          <button
            type="button"
            class="link"
            disabled={disabled}
            onclick={() => remove(d)}
            >remove</button
          >
        </span>
      </div>

      {#if error}
        <p
          class="error"
          role="alert">{error}</p
        >
      {/if}

      {#if d.csv}
        <div class="table-wrap">
          <FitMappingTable
            model={model}
            csv={d.csv}
            mapping={{
              timeColumn: d.timeColumn,
              targets: d.targets,
              conditionColumns: d.conditionColumns ?? [],
            }}
            steadyState={d.kind === "steadyState"}
            scales={scalesOf(d)}
            disabled={disabled}
            onchange={(mapping) => update(d.id, mapping)}
          />
        </div>
      {:else if d.kind === "steadyState"}
        <p class="help">
          One row per condition: some columns set parameters, the others are the
          measured steady states.
        </p>
      {/if}
      <label class="file">
        {d.csv
          ? `${d.csv.rowCount} rows, ${d.csv.headers.length} columns. Replace:`
          : "Data file (csv)"}
        <input
          type="file"
          accept=".csv,.tsv,.txt"
          disabled={disabled}
          onchange={(e) => setFile(d, e.currentTarget)}
        />
      </label>

      {#if d.kind === "protocol"}
        <h4>Protocol</h4>
        <div class="table-wrap">
          <FitProtocolEditor
            parameterNames={parameterNames}
            presets={protocolPresets}
            given={d.protocol}
            bind:protocol={
              () => d.protocol, (protocol) => update(d.id, { protocol })
            }
            disabled={disabled}
          />
        </div>
      {/if}

      <details>
        <summary>Conditions and weight</summary>
        <div class="conditions">
          {@render values(
            "Parameter values",
            parameterNames,
            d.parameters,
            (parameters) => update(d.id, { parameters }),
            "Held in this dataset only. They win over a fitted value.",
          )}
          {@render values(
            "Initial values",
            variableNames,
            d.initial,
            (initial) => update(d.id, { initial }),
            "At the data's t = 0, after the pre-run. The rest carries over from it, or is the model's.",
          )}
          <fieldset disabled={disabled}>
            <legend>Pre-run</legend>
            <p class="help">An unrecorded run before the data starts.</p>
            <label class="field">
              <span class="field-name">Run</span>
              <select
                value={preRun?.kind ?? ""}
                onchange={(e) => setPreRun(d, e.currentTarget.value)}
              >
                <option value="">none</option>
                <option value="steadyState">to steady state</option>
                <option value="duration">for a fixed duration</option>
              </select>
            </label>
            {#if preRun?.kind === "duration"}
              <label class="field">
                <span class="field-name">Duration</span>
                <input
                  type="number"
                  step="any"
                  min="0"
                  required
                  aria-describedby="{uid}-{d.id}-duration"
                  value={Number.isFinite(preRun.duration)
                    ? preRun.duration
                    : ""}
                  onchange={(e) =>
                    update(d.id, {
                      preRun: {
                        ...preRun,
                        duration: e.currentTarget.valueAsNumber,
                      },
                    })}
                />
              </label>
              <p
                class="help"
                id="{uid}-{d.id}-duration"
              >
                A rate that reads the time sees 0 to this duration, then 0 again
                at the data's start.
              </p>
            {/if}
          </fieldset>
          {#if preRun}
            {@const patch = (p: Partial<FitPreRun>) =>
              update(d.id, { preRun: { ...preRun, ...p } as FitPreRun })}
            {@render values(
              "Pre-run parameter values",
              parameterNames,
              preRun.parameters,
              (parameters) => patch({ parameters }),
              "Only during the pre-run. The dataset's values apply too.",
            )}
            {@render values(
              "Pre-run initial values",
              variableNames,
              preRun.initial,
              (initial) => patch({ initial }),
            )}
          {/if}
          <fieldset disabled={disabled}>
            <legend>Weight</legend>
            <label class="field">
              <span class="field-name">Weight</span>
              <input
                type="number"
                step="any"
                min="0"
                required
                aria-describedby="{uid}-{d.id}-weight"
                value={Number.isFinite(d.weight ?? 1) ? (d.weight ?? 1) : ""}
                onchange={(e) =>
                  update(d.id, { weight: e.currentTarget.valueAsNumber })}
              />
            </label>
            <p
              class="help"
              id="{uid}-{d.id}-weight"
            >
              Multiplies this dataset's squared residuals.
            </p>
          </fieldset>
        </div>
      </details>
    </section>
  {/each}
  <div>
    <Button
      variant="secondary"
      disabled={disabled}
      onclick={add}>Add dataset</Button
    >
  </div>
</div>

<style>
  .datasets {
    display: flex;
    flex-direction: column;
    gap: 1rem;
    font-size: 0.875rem;
  }
  .card {
    display: flex;
    flex-direction: column;
    gap: 0.75rem;
    border: var(--border);
    border-radius: var(--radius-lg);
    padding: 0.75rem;
    min-width: 0;
  }
  .card.invalid {
    border-color: var(--color-danger);
  }
  .header {
    display: flex;
    flex-wrap: wrap;
    align-items: end;
    gap: 0.5rem 1rem;
  }
  .header label {
    display: flex;
    flex-direction: column;
    gap: 0.25rem;
    min-width: 0;
  }
  .actions {
    margin-inline-start: auto;
  }
  .table-wrap {
    overflow-x: auto;
  }
  .file {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 0.5rem;
  }
  .conditions {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(min(100%, 15rem), 1fr));
    gap: 0.75rem;
    margin-top: 0.75rem;
  }
  summary {
    cursor: pointer;
  }
  fieldset {
    display: flex;
    flex-direction: column;
    align-items: flex-start;
    gap: 0.5rem;
    margin: 0;
    border: var(--border);
    border-radius: var(--radius-lg);
    padding: 0.5rem 0.75rem;
    min-width: 0;
  }
  legend {
    padding: 0 0.25rem;
    font-weight: var(--weight-bold);
  }
  .field,
  .field label {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 0.5rem;
  }
  .field-name {
    min-width: 5rem;
    overflow-wrap: anywhere;
  }
  input:not([type="file"]),
  select {
    border: var(--border);
    border-radius: var(--radius-lg);
    background-color: transparent;
    padding: 0.35rem 0.5rem;
    max-width: 100%;
    font-size: inherit;
    font-family: inherit;
  }
  input[type="number"] {
    width: 7rem;
  }
  input[type="file"] {
    max-width: 100%;
    font: inherit;
  }
  input:user-invalid {
    border-color: var(--color-danger);
  }
  input:disabled,
  select:disabled,
  button:disabled {
    opacity: 0.4;
    cursor: not-allowed;
  }
  .link {
    cursor: pointer;
    border: none;
    background: none;
    color: var(--color-text-muted);
    font-size: 0.75rem;
    text-decoration: underline;
  }
  p,
  h4 {
    margin: 0;
  }
  .help {
    color: var(--color-text-muted);
    font-size: 0.8rem;
  }
  .error {
    color: var(--color-danger);
  }
</style>
