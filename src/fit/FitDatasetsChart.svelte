<!--
 @component
 One dataset of a joint fit: its measured values, and the model at the
 measured points while the fit runs or as a dense curve once it ended. Steady
 states have markers only.
-->

<script lang="ts">
  import type { SimulationError } from "../workers";
  import type { DatasetCurve, FitDataset } from "./datasets";
  import LineChart from "./FitLineChart.svelte";
  import SimErrDisplay from "./SimErrDisplay.svelte";
  import { paletteColor } from "./utils";

  let {
    dataset,
    displayNames,
    predictions,
    curve,
    err,
    yMax,
  }: {
    dataset: FitDataset;
    displayNames: Map<string, string>;
    /** Per quantity, the model's value for every row of the data. */
    predictions?: Record<string, number[]>;
    curve?: DatasetCurve;
    /** Why the dense curve failed. */
    err?: SimulationError;
    /** Default: a fifth above the largest measured value. */
    yMax?: number;
  } = $props();

  let steadyState = $derived(dataset.kind === "steadyState");
  // one condition column makes a response curve; otherwise the row number
  let xColumn = $derived.by(() => {
    if (!steadyState) return dataset.timeColumn;
    const conditions = dataset.conditionColumns ?? [];
    return conditions.length === 1 ? conditions[0].column : undefined;
  });
  let xLabel = $derived(
    !steadyState
      ? "Time / unit"
      : (dataset.conditionColumns?.find((c) => c.column === xColumn)
          ?.parameter ?? "Condition (row)"),
  );

  function points(values: number[]): { x: number; y: number }[] {
    const x = xColumn === undefined ? undefined : dataset.csv?.columns[xColumn];
    return values
      .map((y, i) => ({ x: x ? x[i] : i + 1, y }))
      .sort((a, b) => a.x - b.x);
  }

  let measured = $derived(
    dataset.targets
      .flatMap((t) => dataset.csv?.columns[t.column] ?? [])
      .filter(Number.isFinite),
  );

  let data = $derived({
    labels: [],
    datasets: dataset.targets.flatMap((t, i) => {
      const color = { borderColor: paletteColor(i), backgroundColor: paletteColor(i) };
      const label = displayNames.get(t.key) ?? t.key;
      const atData = predictions?.[t.key];
      const dense = curve?.columns[t.key];
      const model = dense
        ? {
            data: curve!.time.map((x, j) => ({ x, y: dense[j] })),
            pointRadius: 0,
            pointStyle: "line",
          }
        : atData && {
            data: points(atData),
            pointRadius: 4,
            pointStyle: "triangle",
            showLine: !steadyState,
          };
      return [
        ...(model ? [{ label: `${label} (model)`, ...color, ...model }] : []),
        {
          label: `${label} (data)`,
          data: points(dataset.csv?.columns[t.column] ?? []),
          showLine: false,
          pointRadius: 4,
          pointStyle: "circle",
          ...color,
        },
      ];
    }),
  });
</script>

<figure>
  <figcaption>{dataset.name}</figcaption>
  {#if err}
    <SimErrDisplay err={err} />
  {/if}
  <LineChart
    data={data}
    loading={false}
    symbolLegend={true}
    yMin={Math.min(0, ...measured)}
    yMax={yMax ??
      (measured.length > 0 ? Math.max(...measured, 0) * 1.2 || undefined : undefined)}
    xLabel={xLabel}
  />
</figure>

<style>
  figure {
    margin: 0;
    min-width: 0;
  }
  figcaption {
    font-weight: var(--weight-bold);
    font-size: 0.875rem;
  }
</style>
