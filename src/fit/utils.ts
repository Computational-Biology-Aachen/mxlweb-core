export function arrayColumn<T>(arr: Array<Array<T>>, n: number): Array<T> {
  return arr.map((x) => x[n]);
}

/**
 * Serialize a map of CSS custom-property overrides into an inline `style`
 * attribute value, e.g. `{ "--foo": "1px" }` -> `"--foo:1px"`. Skips
 * undefined values so callers can spread optional overrides directly in.
 */
export function toStyleString(
  vars: Record<string, string | undefined>,
): string {
  return Object.entries(vars)
    .filter(([, v]) => v !== undefined)
    .map(([k, v]) => `${k}:${v}`)
    .join(";");
}

/** Series colours, stable per index (Chart.js' own cycle shifts with the number of series). */
const CHART_PALETTE = [
  "#4e79a7",
  "#f28e2b",
  "#e15759",
  "#76b7b2",
  "#59a14f",
  "#edc948",
  "#b07aa1",
  "#ff9da7",
  "#9c755f",
  "#bab0ac",
];
export function paletteColor(i: number): string {
  return CHART_PALETTE[i % CHART_PALETTE.length];
}
