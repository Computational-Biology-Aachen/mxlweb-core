import { KineticModelBuilder } from "@computational-biology-aachen/mxlweb-core";
import { Name } from "@computational-biology-aachen/mxlweb-core/mathml";
import { describe, expect, it } from "vitest";
import {
  autoMapColumns,
  mapCondition,
  mapTarget,
  unmapColumn,
} from "../../src/fit/columnMapping";

const model = new KineticModelBuilder()
  .addParameter("k", { value: 1 })
  .addVariable("S", { value: 1, displayName: "Substrate" })
  .addVariable("P", { value: 0 })
  .addAssignment("total", { fn: new Name("S") });

const csv = (headers: string[]) => ({
  headers,
  columns: Object.fromEntries(headers.map((h) => [h, [1]])),
  rowCount: 1,
});

describe("column mapping", () => {
  it("maps ids and display names, ignoring case, next to the time column", () => {
    expect(
      autoMapColumns(
        csv(["Time", "substrate", "TOTAL", "k", "x"]),
        model,
        false,
      ),
    ).toEqual({
      timeColumn: "Time",
      targets: [
        { column: "substrate", key: "S", kind: "state" },
        { column: "TOTAL", key: "total", kind: "derived" },
      ],
      conditionColumns: [],
    });
  });

  it("falls back to the first column as time and keeps a chosen one", () => {
    expect(autoMapColumns(csv(["a", "S"]), model, false).timeColumn).toBe("a");
    expect(
      autoMapColumns(csv(["time", "b"]), model, false, "b").timeColumn,
    ).toBe("b");
  });

  it("maps parameter columns to conditions for steady states", () => {
    expect(autoMapColumns(csv(["k", "P"]), model, true)).toEqual({
      timeColumn: undefined,
      targets: [{ column: "P", key: "P", kind: "state" }],
      conditionColumns: [{ column: "k", parameter: "k" }],
    });
  });

  it("takes the first of several columns for one quantity", () => {
    const { targets } = autoMapColumns(
      csv(["time", "substrate", "S", "s"]),
      model,
      false,
    );
    expect(targets.map((t) => t.column)).toEqual(["substrate"]);
  });

  it("moves a quantity between columns and a column between roles", () => {
    const start = autoMapColumns(csv(["k", "S", "P"]), model, true);
    const moved = mapTarget(start, "k", { key: "S", kind: "state" });
    expect(moved.targets.map((t) => [t.column, t.key])).toEqual([
      ["P", "P"],
      ["k", "S"],
    ]);
    expect(moved.conditionColumns).toEqual([]);
    const back = mapCondition(moved, "k", "k");
    expect(back.targets.map((t) => t.column)).toEqual(["P"]);
    expect(back.conditionColumns).toEqual([{ column: "k", parameter: "k" }]);
    expect(unmapColumn(back, "k").conditionColumns).toEqual([]);
  });
});
