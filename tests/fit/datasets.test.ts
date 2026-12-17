/**
 * Joint fits (src/fit/datasets.ts) through radau5.wasm, against closed forms
 * and the flat fit. The model relaxes: dY/dt = vin * u - kout * Y, read out
 * as `twice` = 2 Y. From Y(0): Y(t) = S + (Y(0) - S) e^{-kout t}, S = vin u / kout.
 */
import { beforeAll, describe, expect, it } from "vitest";
import {
  compileModelNode,
  loadRadauNode,
} from "../../src/backends/wasm/nodeLoader";
import { flattenExperiments } from "../../src/backends/wasm/fitExperiments";
import {
  runTree as runTreeIn,
  type TreeRequest,
} from "../../src/backends/wasm/opTree";
import { freeTreeFit, initTreeFit } from "../../src/backends/wasm/treeFit";
import type { EmscriptenModule } from "../../src/backends/wasm/wasmLoader";
import type { ParsedCsv } from "../../src/fit/csvParse";
import {
  buildDatasetFit,
  datasetCurve,
  datasetPredictions,
  datasetFitSource,
  pooledScales,
  startFailures,
  type DatasetFit,
  type FitDataset,
} from "../../src/fit/datasets";
import {
  buildFitConfig,
  fitInitPayload,
  predictionsByTarget,
} from "../../src/fit/fitConfig";
import { KineticModelBuilder } from "../../src/kineticModelBuilder";
import { Mul, Name, Num } from "../../src/mathml/index";
import { initModel as matuszynska2016 } from "../analysis/models/matuszynska2016/model";

const VIN = 0.8;
const KOUT = 0.5;

function model(vin = VIN, kout = KOUT): KineticModelBuilder {
  return new KineticModelBuilder()
    .addParameter("u", { value: 1 })
    .addParameter("vin", { value: vin })
    .addParameter("kout", { value: kout })
    .addVariable("Y", { value: 0.2 })
    .addReaction("in", {
      fn: new Mul([new Name("vin"), new Name("u")]),
      stoichiometry: [{ name: "Y", value: new Num(1) }],
    })
    .addReaction("out", {
      fn: new Mul([new Name("kout"), new Name("Y")]),
      stoichiometry: [{ name: "Y", value: new Num(-1) }],
    })
    .addAssignment("twice", { fn: new Mul([new Num(2), new Name("Y")]) });
}

/** Y at `t` from `y0` under `u`. */
const Y = (t: number, u = 1, y0 = 0.2, vin = VIN, kout = KOUT) => {
  const s = (vin * u) / kout;
  return s + (y0 - s) * Math.exp(-kout * t);
};

function csvOf(columns: Record<string, number[]>): ParsedCsv {
  const headers = Object.keys(columns);
  return { headers, columns, rowCount: columns[headers[0]].length };
}

const observesY = [{ column: "Y", key: "Y", kind: "state" as const }];

const trace = (
  time: number[],
  y: number[],
  rest: Partial<FitDataset> = {},
): FitDataset => ({
  id: "trace",
  name: "Trace",
  kind: "timeCourse",
  csv: csvOf({ time, Y: y }),
  timeColumn: "time",
  targets: observesY,
  ...rest,
});

const doses = (
  u: number[],
  y: number[],
  rest: Partial<FitDataset> = {},
): FitDataset => ({
  id: "dose",
  name: "Dose response",
  kind: "steadyState",
  csv: csvOf({ u, Y: y }),
  targets: observesY,
  conditionColumns: [{ column: "u", parameter: "u" }],
  ...rest,
});

const FIT = [
  { id: "vin", fit: true, logSpace: true },
  { id: "kout", fit: true, logSpace: true },
];

let radau: EmscriptenModule;
beforeAll(async () => {
  radau = await loadRadauNode();
});
const compile = (wat: string) => compileModelNode(wat, radau);
const runTree = (req: TreeRequest) => runTreeIn(radau, req, compile);
const addFunction = async (wat: string) =>
  radau.addFunction(
    (await compile(wat)).exports.fcn as (...args: unknown[]) => unknown,
    "vidiii",
  );

function built(
  datasets: FitDataset[],
  {
    m = model(),
    fit = FIT,
  }: { m?: KineticModelBuilder; fit?: typeof FIT } = {},
): DatasetFit {
  const b = buildDatasetFit({ model: m, datasets, fitParameters: fit });
  if (!b.ok) throw new Error(JSON.stringify(b));
  return b.fit;
}

const failed = (
  datasets: FitDataset[],
  fit: Array<{ id: string; fit: boolean; logSpace: boolean }> = FIT,
  m = model(),
) => {
  const b = buildDatasetFit({ model: m, datasets, fitParameters: fit });
  if (b.ok) throw new Error("expected a rejection");
  return b;
};

function readout(call: (ptr: number) => void, n: number): number[] {
  const ptr = radau._malloc(n * 8);
  call(ptr);
  const out = Array.from(radau.HEAPF64.subarray(ptr / 8, ptr / 8 + n));
  radau._free(ptr);
  return out;
}

/** Starts `fit`, optionally runs it to convergence, and reads its state. */
async function run(fit: DatasetFit, converge = false) {
  const s = await initTreeFit(radau, fit.wire, compile);
  if (!s.ok) throw new Error(s.message);
  try {
    let info = 5;
    for (let c = 0; converge && info === 5 && c < 100; c++)
      info = radau._jacobian_chunk(20);
    const predictions = readout(
      (p) => radau._jacobian_get_predictions(p),
      fit.wire.dataY.length,
    );
    return {
      theta: readout((p) => radau._jacobian_get_params(p), fit.theta.length),
      norm: radau._jacobian_get_residual_norm(),
      raw: predictions,
      values: datasetPredictions(fit, predictions),
    };
  } finally {
    freeTreeFit(radau, s.session);
  }
}

/** The flat fit of one dataset at the model's parameters. */
async function flat(d: FitDataset) {
  const m = model();
  const config = buildFitConfig({
    model: m,
    fitParameters: FIT,
    csv: d.csv!,
    timeColumn: d.timeColumn,
    targets: d.targets,
    candidateKeys: [
      { key: "Y", kind: "state" },
      { key: "twice", kind: "derived" },
    ],
    backendChoice: "lm",
    hasTrainedNNBlock: false,
    dataKind: d.kind,
    protocol: d.protocol,
    conditionColumns: d.conditionColumns,
  });
  if (!config.ok) throw new Error(config.error);
  const req = {
    ...fitInitPayload(config.config, m.resolveAllAddressableValues(), {
      targetResidualNorm: -1,
      progressUpdateInterval: 0,
    }),
    requestId: "flat",
  };
  const e = flattenExperiments(req);
  if (typeof e === "string") throw new Error(e);
  const ptrs: number[] = [];
  const f64 = (v: number[]) => {
    const p = radau._malloc(Math.max(v.length, 1) * 8);
    radau.HEAPF64.set(v, p / 8);
    ptrs.push(p);
    return p;
  };
  const i32 = (v: number[]) => {
    const p = radau._malloc(Math.max(v.length, 1) * 4);
    radau.HEAP32.set(v, p / 4);
    ptrs.push(p);
    return p;
  };
  const fns = [await addFunction(req.rhsWat)];
  radau._set_model_fn(fns[0]);
  if (req.derivedWat) {
    fns.push(await addFunction(req.derivedWat));
    radau._set_derived_fn(fns[1]);
  }
  const rc = radau._fit_init(
    req.y0.length,
    f64(req.y0),
    req.pars.length,
    f64(req.pars),
    req.fitIdx.length,
    i32(req.fitIdx),
    i32(req.logFlags.map(Number)),
    req.targets.length,
    i32(req.targets.map((t) => (t.kind === "derived" ? 1 : 0))),
    i32(req.targets.map((t) => t.index)),
    f64(req.targets.map((t) => t.scale)),
    e.ovrIdx.length,
    i32(e.ovrIdx),
    e.expKind.length,
    i32(e.expKind),
    i32(e.expNSeg),
    i32(e.expNPoints),
    e.segTEnd.length,
    f64(e.segTEnd),
    f64(e.segOvr),
    e.dataT.length,
    f64(e.dataT),
    f64(e.dataY),
    req.nDerived,
    0,
    1e-8,
    1e-10,
    1e-6,
    1e6,
    -1,
    0,
  );
  try {
    if (rc !== 0) throw new Error(`fit_init: ${rc}`);
    const norm = radau._fit_get_residual_norm();
    const predictions = predictionsByTarget(
      config.config,
      readout((p) => radau._fit_get_predictions(p), e.dataY.length),
    );
    return { norm, predictions, sortedT: config.config.sortedT };
  } finally {
    radau._fit_free();
    ptrs.forEach((p) => radau._free(p));
    fns.forEach((i) => radau.removeFunction(i));
  }
}

/** Largest |a - b| / |b|. */
const relative = (a: number[], b: number[]) => {
  expect(a.length).toBe(b.length);
  return Math.max(...a.map((v, i) => Math.abs(v - b[i]) / Math.abs(b[i])));
};

describe("one dataset", () => {
  const time = [3, 0, 1, 1, 2, 3];
  const both = [
    ...observesY,
    { column: "twice", key: "twice", kind: "derived" as const },
  ];
  const csv = csvOf({
    time,
    Y: [1, 0.3, NaN, 0.8, 1.1, 1.2],
    twice: [2, 0.5, 1.5, 1.4, NaN, 2.2],
  });
  const cases: Record<string, FitDataset> = {
    "time course with replicates": trace([], [], { csv, targets: both }),
    "protocol with replicates": trace([], [], {
      csv,
      targets: both,
      kind: "protocol",
      protocol: [
        { t_end: 1, u: 3 },
        { t_end: 2, vin: 0.4 },
        { t_end: 5, u: 0.1 },
      ],
    }),
    "steady states": doses([0.5, 1, 4], [0.7, 1.5, 6]),
  };

  for (const [name, d] of Object.entries(cases)) {
    it(`is the flat fit: ${name}`, { timeout: 20_000 }, async () => {
      const tree = await run(built([d]));
      const want = await flat(d);
      const order =
        d.kind === "steadyState"
          ? d.csv!.columns.u.map((_, i) => i)
          : time.map((_, i) => i).sort((a, b) => time[a] - time[b]);
      const err = Math.max(
        ...d.targets.map((t, k) =>
          relative(
            order.map((i) => tree.values[0][t.key][i]),
            want.predictions[k],
          ),
        ),
      );
      const norm = Math.abs(tree.norm - want.norm) / want.norm;
      console.log(
        `${name}: max relative error of predictions ${err.toExponential(1)}, of the residual norm ${norm.toExponential(1)}`,
      );
      expect(err).toBeLessThan(1e-5);
      expect(norm).toBeLessThan(1e-5);
    });
  }
});

describe("a joint fit", () => {
  // a washout (u = 0) decays at kout alone; a steady state is vin u / kout
  const t = [0, 1, 2, 4];
  const washout = trace(
    t,
    t.map((x) => 2 * Math.exp(-KOUT * x)),
    { name: "Washout", parameters: { u: 0 }, initial: { Y: 2 } },
  );
  const u = [0.5, 1, 2];
  const dose = doses(
    u,
    u.map((x) => (VIN * x) / KOUT),
  );

  it(
    "recovers two parameters neither dataset determines alone",
    { timeout: 20_000 },
    async () => {
      const start = model(0.2, 1.5);
      const { theta, norm } = await run(
        built([washout, dose], { m: start }),
        true,
      );
      const err = relative(theta, [VIN, KOUT]);
      console.log(`joint fit: max relative θ error ${err.toExponential(1)}`);
      expect(err).toBeLessThan(1e-5);
      expect(norm).toBeLessThan(1e-5);
      for (const alone of [washout, dose]) {
        const one = await run(built([alone], { m: start }), true);
        expect(relative(one.theta, [VIN, KOUT])).toBeGreaterThan(0.05);
      }
    },
  );

  it("doesn't change the model it was built from", async () => {
    const m = model(0.2, 1.5);
    const fit = built([washout], { m });
    await datasetCurve(fit, 0, [VIN, KOUT], runTree);
    expect(m.resolveParameters()).toEqual([1, 0.2, 1.5]);
    expect(fit.model.resolveParameters()).toEqual([1, 0.2, 1.5]);
  });
});

describe("a pre-run", () => {
  const t = [0, 0.5, 2];
  const steady = (u: number) => (VIN * u) / KOUT;

  const cases: Array<[string, Partial<FitDataset>, (x: number) => number]> = [
    [
      "to steady state, its own parameters reverted after it",
      { preRun: { kind: "steadyState", parameters: { u: 3 } } },
      (x) => Y(x, 1, steady(3)),
    ],
    [
      "under the dataset's parameters",
      { preRun: { kind: "steadyState" }, parameters: { u: 2 } },
      (x) => Y(x, 2, steady(2)),
    ],
    [
      "whose own value wins over the dataset's",
      {
        preRun: { kind: "steadyState", parameters: { u: 3 } },
        parameters: { u: 2 },
      },
      (x) => Y(x, 2, steady(3)),
    ],
    [
      "followed by the dataset's initial values",
      {
        preRun: { kind: "steadyState", parameters: { u: 3 } },
        initial: { Y: 5 },
      },
      (x) => Y(x, 1, 5),
    ],
    [
      "of a fixed duration from its own starting values",
      {
        preRun: {
          kind: "duration",
          duration: 1.5,
          parameters: { u: 4 },
          initial: { Y: 0.9 },
        },
      },
      (x) => Y(x, 1, Y(1.5, 4, 0.9)),
    ],
  ];
  for (const [name, rest, want] of cases) {
    it(name, async () => {
      const { values } = await run(
        built([
          trace(
            t,
            t.map(() => 1),
            rest,
          ),
        ]),
      );
      const err = relative(values[0].Y, t.map(want));
      console.log(
        `pre-run ${name}: max relative error ${err.toExponential(1)}`,
      );
      expect(err).toBeLessThan(1e-5);
    });
  }

  it("works per row of a steady-state table", async () => {
    const { values } = await run(
      built([
        doses([1, 2], [1, 1], {
          preRun: { kind: "duration", duration: 1 },
          initial: { Y: 4 },
        }),
      ]),
    );
    expect(relative(values[0].Y, [steady(1), steady(2)])).toBeLessThan(1e-5);
  });

  it("that never settles names the datasets using it", async () => {
    const grows = model(VIN, KOUT);
    const preRun = { kind: "steadyState" as const, parameters: { kout: -1 } };
    const one = trace(t, [1, 1, 1], { name: "Wild type", preRun });
    const fit = built(
      [
        one,
        { ...one, id: "b", name: "Mutant", initial: { Y: 1 } },
        { ...one, id: "c", name: "Other", preRun: undefined },
      ],
      { m: grows, fit: [FIT[0]] },
    );
    const s = await initTreeFit(radau, fit.wire, compile);
    if (s.ok) throw new Error("expected a failed start");
    expect(s.message).toMatch(/fails at the start values.*Wild type/);
    expect(startFailures(fit, s.failedNode!)).toEqual({
      trace: "The model fails at the start values.",
      b: 'The model fails at the start values in "Wild type", maybe in the pre-run it shares with this dataset.',
    });
  });
});

describe("datasetFitSource", () => {
  it("restarts the same wire from other parameters", () => {
    const fit = built([trace([0, 1], [1, 2])]);
    const settings = {
      targetResidualNorm: 0.1,
      maxFunctionEvaluations: 100,
      chunkMaxfev: 20,
      progressUpdateInterval: 5,
      patienceChunks: 3,
      minDelta: 1e-3,
      maxConsecutiveSolverErrors: 2,
      perturbationScale: 1e-3,
    };
    const source = datasetFitSource(fit);
    expect(source.init([2, 3], settings, source.tEnd)).toEqual({
      ...fit.wire,
      layout: "tree",
      theta0: [2, 3],
      targetResidualNorm: 0.1,
      progressUpdateInterval: 5,
    });
    expect(fit.wire.theta0).toEqual([VIN, KOUT]);
  });
});

describe("the cost of many conditions", () => {
  it(
    "stays in seconds for 30 steady states of matuszynska2016",
    { timeout: 120_000 },
    async () => {
      const ppfd = Array.from({ length: 30 }, (_, i) => 20 + 40 * i);
      const start = performance.now();
      const fit = built(
        [
          doses([], [], {
            csv: csvOf({ PPFD: ppfd, atp: ppfd.map(() => 1) }),
            targets: [{ column: "atp", key: "atp", kind: "state" }],
            conditionColumns: [{ column: "PPFD", parameter: "PPFD" }],
          }),
        ],
        {
          m: matuszynska2016(),
          fit: ["k_Cytb6f", "k_ATPsynth"].map((id) => ({
            id,
            fit: true,
            logSpace: true,
          })),
        },
      );
      const lowered = performance.now();
      const s = await initTreeFit(radau, fit.wire, compile);
      if (!s.ok) throw new Error(s.message);
      const started = performance.now();
      radau._jacobian_chunk(1);
      const done = performance.now();
      freeTreeFit(radau, s.session);
      console.log(
        `30 steady states of matuszynska2016: build ${((lowered - start) / 1e3).toFixed(2)} s, start ${((started - lowered) / 1e3).toFixed(2)} s, one step ${((done - started) / 1e3).toFixed(2)} s`,
      );
      expect(done - start).toBeLessThan(60_000);
    },
  );
});

describe("the objective", () => {
  it("has one scale per quantity, its largest value over all datasets", () => {
    const datasets = [trace([0, 1], [0.5, -4]), doses([1], [2])];
    expect(pooledScales(datasets)).toEqual({ Y: 4 });
    expect(built(datasets).wire.targets.map((x) => x.scale)).toEqual([4]);
    expect(pooledScales([trace([0, 1], [0, NaN])])).toEqual({ Y: 1e-12 });
  });

  it("weights a dataset's squared residuals", async () => {
    const d = trace([0, 1], [1, 2]);
    const one = built([d]);
    const four = built([{ ...d, weight: 4 }]);
    expect(four.wire.targets[0].scale).toBe(one.wire.targets[0].scale / 2);
    const ratio = (await run(four)).norm / (await run(one)).norm;
    expect(Math.abs(ratio - 2) / 2).toBeLessThan(1e-12);
  });
});

describe("a fitted parameter the datasets set", () => {
  it("keeps the set value there, with a note naming the datasets", async () => {
    const t = [0, 1, 2];
    const fit = built([
      trace(t, [1, 1, 1]),
      trace(t, [1, 1, 1], {
        id: "b",
        name: "Knockdown",
        parameters: { vin: 0.1 },
      }),
    ]);
    expect(fit.notes).toEqual([
      "vin is fitted, but Knockdown sets it: the set value is used there.",
    ]);
    const { values } = await run(fit);
    expect(
      relative(
        values[1].Y,
        t.map((x) => Y(x, 1, 0.2, 0.1)),
      ),
    ).toBeLessThan(1e-6);
  });

  it("is an error only where every phase of every dataset sets it", () => {
    const set = trace([0, 1], [1, 1], { parameters: { vin: 1 } });
    expect(failed([set]).error).toMatch(/^vin: set by every dataset/);
    // the fitted value still rules the protocol's first step
    const protocol = trace([0, 1, 2], [1, 1, 1], {
      id: "p",
      kind: "protocol",
      protocol: [{ t_end: 1 }, { t_end: 2, vin: 1 }],
    });
    expect(built([set, protocol]).notes).toHaveLength(1);
    const both = { ...protocol, protocol: [{ t_end: 2, vin: 1 }] };
    expect(failed([set, both]).error).toMatch(/vin/);
    // ... or a pre-run
    expect(
      failed([
        {
          ...set,
          preRun: { kind: "steadyState", parameters: { vin: 2 } },
        },
      ]).error,
    ).toMatch(/vin/);
  });
});

describe("the steady-state settings", () => {
  it("are the flat fit's: a slow one fails by its maximum time", async () => {
    const b = buildDatasetFit({
      model: model(),
      datasets: [doses([1], [1.6])],
      fitParameters: FIT,
      ssTMax: 1,
    });
    if (!b.ok) throw new Error(JSON.stringify(b));
    expect((await initTreeFit(radau, b.fit.wire, compile)).ok).toBe(false);
  });

  it("are the dense curve's too, for a slow pre-run", async () => {
    const [vin, kout] = [1e-5, 1e-5];
    const time = [0, 50, 100];
    const fit = built(
      [trace(time, [1, 1, 1], { preRun: { kind: "steadyState" } })],
      { m: model(vin, kout) },
    );
    const { values } = await run(fit);
    const curve = (await datasetCurve(fit, 0, [vin, kout], runTree))!;
    const at = time.map((x) => curve.columns.Y[curve.time.indexOf(x)]);
    expect(relative(at, values[0].Y)).toBeLessThan(1e-5);
  });
});

describe("a protocol whose step ends are sums", () => {
  it("takes data at its ends, the last one included", async () => {
    let end = 0;
    const protocol = Array.from({ length: 6 }, () => ({
      t_end: (end += 0.7),
      u: 2,
    }));
    for (const n of [3, 6]) {
      const time = Array.from({ length: n + 1 }, (_, i) => (7 * i) / 10);
      const { values } = await run(
        built([
          trace(
            time,
            time.map(() => 1),
            { kind: "protocol", protocol },
          ),
        ]),
      );
      const want = time.map((x) => Y(x, 2));
      expect(relative(values[0].Y, want)).toBeLessThan(1e-6);
    }
  });
});

describe("problems of a dataset", () => {
  const good = trace([0, 1], [1, 1]);
  const cases: Array<[string, FitDataset, RegExp]> = [
    ["no data", { ...good, csv: undefined }, /Upload/],
    ["nothing mapped", { ...good, targets: [] }, /Map at least one/],
    [
      "a stale mapping",
      { ...good, targets: [{ column: "Y", key: "gone", kind: "state" }] },
      /"gone" is no longer a valid target/,
    ],
    [
      "one quantity from two columns",
      {
        ...good,
        targets: [...observesY, { column: "time", key: "Y", kind: "state" }],
      },
      /"Y" is mapped from two columns/,
    ],
    ["data before 0", trace([-1, 1], [1, 1]), /starts at t=-1/],
    ["data at 0 only", trace([0, 0], [1, 1]), /no time after 0/],
    ["no protocol", { ...good, kind: "protocol" }, /Define a protocol/],
    ["a bad weight", { ...good, weight: 0 }, /weight/],
    ["an unknown parameter", { ...good, parameters: { x: 1 } }, /"x"/],
    ["an unknown variable", { ...good, initial: { vin: 1 } }, /variable "vin"/],
    [
      "a pre-run without a length",
      { ...good, preRun: { kind: "duration", duration: NaN } },
      /duration/,
    ],
    [
      "a table without conditions",
      { ...doses([1, 2], [1, 1]), conditionColumns: [] },
      /condition parameter/,
    ],
  ];
  for (const [name, d, message] of cases) {
    it(`goes by its id: ${name}`, () => {
      const b = failed([
        { ...good, id: "fine" },
        { ...d, id: "bad" },
      ]);
      expect(Object.keys(b.errors)).toEqual(["bad"]);
      expect(b.errors.bad).toMatch(message);
    });
  }

  it("is the whole fit's where no dataset is to blame", () => {
    expect(failed([]).error).toMatch(/Add at least one/);
    expect(failed([good], []).error).toMatch(/Select at least one/);
    expect(failed([good], FIT, model(0)).error).toMatch(/vin: .*log-space/);
  });
});

describe("the dense curve", () => {
  it("is the fit's own run, sampled finer", { timeout: 20_000 }, async () => {
    const theta = [VIN, KOUT];
    const preRun = {
      kind: "steadyState" as const,
      parameters: { u: 3 },
    };
    // times on the dense grids: 200 intervals, 200 per protocol step
    const time = [0, 0.5, 1, 2.5, 4];
    const protocol = [
      { t_end: 1, u: 2 },
      { t_end: 4, u: 0.5 },
    ];
    const ones = time.map(() => 1);
    const targets = [
      ...observesY,
      { column: "twice", key: "twice", kind: "derived" as const },
    ];
    const csv = csvOf({ time, Y: ones, twice: ones });
    const datasets = [
      trace([], [], { csv, targets, preRun, initial: { Y: 0.7 } }),
      trace([], [], {
        csv,
        targets,
        id: "p",
        kind: "protocol",
        protocol,
        preRun,
      }),
      doses([1], [1]),
    ];
    const fit = built(datasets);
    const { values } = await run(fit);
    for (const i of [0, 1]) {
      const curve = (await datasetCurve(fit, i, theta, runTree))!;
      const rows = time.map((x) =>
        curve.time.findIndex((y) => Math.abs(x - y) < 1e-9),
      );
      for (const key of ["Y", "twice"]) {
        const err = relative(
          rows.map((r) => curve.columns[key][r]),
          values[i][key],
        );
        console.log(
          `dense curve ${i}, ${key}: max relative error ${err.toExponential(1)}`,
        );
        expect(err).toBeLessThan(1e-5);
      }
      expect(curve.time.length).toBe(i === 0 ? 201 : 401);
    }
    expect(await datasetCurve(fit, 2, theta, runTree)).toBeUndefined();
  });
});
