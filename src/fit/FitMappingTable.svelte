<!--
 @component
 How the columns of a data file map onto the model: the time axis, observed
 quantities and, for steady states, the parameters that set each row's
 condition (columnMapping.ts).
-->

<script lang="ts">
  import type { ModelBuilderBase } from "../index";
  import {
    candidateTargets,
    conditionParameters,
    mapCondition,
    mapTarget,
    unmapColumn,
    type ColumnMapping,
  } from "./columnMapping";
  import type { ParsedCsv } from "./csvParse";

  let {
    model,
    csv,
    mapping,
    steadyState,
    onchange,
    scales,
    disabled = false,
  }: {
    model: ModelBuilderBase;
    csv: ParsedCsv;
    mapping: ColumnMapping;
    steadyState: boolean;
    onchange: (mapping: ColumnMapping) => void;
    /** Per model quantity, what its residuals are divided by. */
    scales?: Record<string, number>;
    disabled?: boolean;
  } = $props();

  let candidates = $derived(candidateTargets(model));
  let parameters = $derived(conditionParameters(model));

  /** "" ignores the column, `target:<id>` observes, `param:<id>` sets. */
  function setColumn(column: string, value: string) {
    if (value.startsWith("param:")) {
      onchange(mapCondition(mapping, column, value.slice(6)));
      return;
    }
    const target = candidates.find((c) => `target:${c.key}` === value);
    onchange(
      target
        ? mapTarget(mapping, column, target)
        : unmapColumn(mapping, column),
    );
  }
</script>

<table>
  <thead>
    <tr>
      <th scope="col">Column</th>
      <th scope="col">Maps to</th>
      {#if scales}
        <th
          scope="col"
          title="Residuals are divided by this: the quantity's largest measured value over all datasets, over the square root of the dataset's weight"
          >Scale</th
        >
      {/if}
    </tr>
  </thead>
  <tbody>
    {#each csv.headers as header (header)}
      {@const target = mapping.targets.find((t) => t.column === header)}
      {@const condition = mapping.conditionColumns.find(
        (c) => c.column === header,
      )}
      <tr>
        <td>{header}</td>
        <td>
          {#if !steadyState && header === mapping.timeColumn}
            <span class="time-badge">time axis</span>
          {:else}
            <select
              aria-label="Column {header} maps to"
              disabled={disabled}
              value={target
                ? `target:${target.key}`
                : steadyState && condition
                  ? `param:${condition.parameter}`
                  : ""}
              onchange={(e) => setColumn(header, e.currentTarget.value)}
            >
              <option value="">(ignore)</option>
              {#if steadyState}
                <optgroup label="Condition (sets parameter)">
                  {#each parameters as id (id)}
                    <option value={`param:${id}`}>{id}</option>
                  {/each}
                </optgroup>
                <optgroup label="Observed steady state">
                  {@render targetOptions()}
                </optgroup>
              {:else}
                {@render targetOptions()}
              {/if}
            </select>
            {#if !steadyState}
              <button
                type="button"
                class="time-link"
                disabled={disabled}
                onclick={() =>
                  onchange({
                    ...unmapColumn(mapping, header),
                    timeColumn: header,
                  })}>use as time</button
              >
            {/if}
          {/if}
        </td>
        {#if scales}
          <td class="scale"
            >{target && scales[target.key] !== undefined
              ? scales[target.key].toPrecision(3)
              : ""}</td
          >
        {/if}
      </tr>
    {/each}
  </tbody>
</table>

{#snippet targetOptions()}
  {#each candidates as c (c.key)}
    <option value={`target:${c.key}`}>{c.key} ({c.kind})</option>
  {/each}
{/snippet}

<style>
  table {
    border-collapse: collapse;
    width: 100%;
    text-align: left;
  }
  th,
  td {
    padding: 0.5rem 0.75rem;
    font-size: 0.875rem;
  }
  th {
    background-color: var(--color-border, #e5e7eb);
    font-weight: var(--weight-bold);
    font-size: 0.7rem;
    text-transform: uppercase;
  }
  select {
    border: var(--border);
    border-radius: var(--radius-lg);
    background-color: transparent;
    padding: 0.35rem 0.5rem;
    max-width: 100%;
    font-size: inherit;
    font-family: inherit;
  }
  select:hover:enabled {
    border: var(--border-primary);
  }
  select:disabled {
    opacity: 0.4;
    cursor: not-allowed;
    border-style: dashed;
  }
  .time-badge {
    color: var(--color-primary);
    font-weight: 600;
  }
  .time-link {
    cursor: pointer;
    margin-left: 0.5rem;
    border: none;
    background: none;
    color: var(--color-text-muted);
    font-size: 0.75rem;
    text-decoration: underline;
  }
  .scale {
    font-variant-numeric: tabular-nums;
  }
</style>
