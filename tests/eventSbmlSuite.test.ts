/**
 * The SBML test suite's files with events (tests/assets), imported and
 * simulated against the suite's results. Left out are the files with features
 * `sbmlToModel` doesn't have with or without events ({@link UNSUPPORTED}).
 * It has no compartments either: here their sizes (1) are parameters.
 */
import { readdirSync, readFileSync } from "node:fs";
import { JSDOM } from "jsdom";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  compileModelNode,
  loadRadauNode,
} from "../src/backends/wasm/nodeLoader.js";
import { simulate } from "../src/backends/wasm/simulate.js";
import type { EmscriptenModule } from "../src/backends/wasm/wasmLoader.js";
import { sbmlToModel } from "../src/sbml.js";

const DIR = new URL("./assets/", import.meta.url);
const read = (id: string, file: string) =>
  readFileSync(new URL(`${id}/${id}-${file}`, DIR), "utf8");

const ids = (xml: string, element: RegExp) =>
  new Set([...xml.matchAll(element)].map((m) => m[1]));

const UNSUPPORTED: Array<(xml: string) => boolean> = [
  (xml) =>
    /<algebraicRule|<functionDefinition|conversionFactor=|<comp:|symbols\/(delay|rateOf)|<initialAssignment/.test(
      xml,
    ),
  // stoichiometries with an id
  (xml) => /<speciesReference [^>]*\bid=/.test(xml),
  // compartments of another size or changing
  (xml) =>
    [...xml.matchAll(/<compartment\b[^>]*>/g)].some(
      ([c]) => !/ size="1(\.0*)?"/.test(c) || /constant="false"/.test(c),
    ),
  // assignment rules, whose targets the file also declares
  (xml) => /<assignmentRule /.test(xml),
  // rate rules of parameters
  (xml) => {
    const species = ids(xml, /<species [^>]*?\bid="([^"]*)"/g);
    return [...ids(xml, /<rateRule [^>]*variable="([^"]*)"/g)].some(
      (v) => !species.has(v),
    );
  },
  // local parameters that share a name
  (xml) => {
    const local = [...xml.matchAll(/<localParameter id="([^"]*)"/g)];
    const all = ids(xml, /<(?:localParameter|parameter) id="([^"]*)"/g);
    const global = ids(xml, /<parameter id="([^"]*)"/g);
    return local.length + global.size > all.size;
  },
];

const files = readdirSync(DIR).flatMap((id) => {
  try {
    const xml = read(id, "sbml-l3v2.xml");
    return xml.includes("<event ") && !UNSUPPORTED.some((has) => has(xml))
      ? [{ id, xml }]
      : [];
  } catch {
    return [];
  }
});

/** What `addEvent` can't take, by the error the import ends with. */
const REFUSED = /from each other's old values|is a derived value/;

function withCompartments(xml: string): string {
  const parameters = [...ids(xml, /<compartment [^>]*?\bid="([^"]*)"/g)]
    .map((c) => `<parameter id="${c}" value="1" constant="true"/>`)
    .join("");
  return xml.includes("<listOfParameters>")
    ? xml.replace("<listOfParameters>", `<listOfParameters>${parameters}`)
    : xml.replace(
        /<listOf(Rules|Constraints|Reactions|Events)>/,
        (next) => `<listOfParameters>${parameters}</listOfParameters>${next}`,
      );
}

describe("SBML test suite files with events", () => {
  let mod: EmscriptenModule;
  beforeAll(async () => {
    vi.stubGlobal("DOMParser", new JSDOM("").window.DOMParser);
    mod = await loadRadauNode();
  });
  afterAll(() => vi.unstubAllGlobals());

  const refused: string[] = [];
  it.each(files)("$id", async ({ id, xml }) => {
    let model;
    try {
      model = sbmlToModel(withCompartments(xml));
    } catch (e) {
      expect((e as Error).message).toMatch(REFUSED);
      refused.push(id);
      return;
    }
    const [header, ...lines] = read(id, "results.csv")
      .trim()
      .split(/\r?\n/)
      .map((l) => l.split(",").map((c) => c.trim()));
    const rows = lines.map((l) => l.map(Number));
    const names = model.derivedNames();
    const { allDerived, selectDerived } = model.buildJsDerived(names);
    const out = await simulate(
      mod,
      {
        requestId: id,
        rhsWat: model.buildWat(),
        events: model.buildWatEvents(),
        allDerivedFn: allDerived,
        selectDerivedFn: selectDerived,
        initialValues: model.resolveInitialValues(),
        rhsNames: model.getNames(),
        allDerivedNames: names,
        selectDerivedNames: names,
        tEnd: rows[rows.length - 1][0],
        nTimePoints: 2,
        tEval: rows.map((r) => r[0]),
        pars: model.resolveAllAddressableValues(),
        parNames: model.getAllAddressableNames(),
        method: "radau5",
        calculateDerived: true,
        rtol: 1e-9,
        atol: 1e-12,
      },
      (wat) => compileModelNode(wat, mod),
    );
    // the suite's tolerances: |a - b| <= absolute + relative |b|
    const settings = read(id, "settings.txt");
    const tolerance = (k: string) =>
      Number(new RegExp(`^${k}: *(\\S+)`, "m").exec(settings)![1]);
    const absolute = tolerance("absolute");
    const relative = tolerance("relative");
    const columns = [...model.getNames(), ...names];
    const bad: string[] = [];
    header.forEach((name, j) => {
      const i = columns.indexOf(name);
      if (i < 0) return;
      rows.forEach((row, k) => {
        const got = out.values[k][i];
        if (
          !(Math.abs(got - row[j]) <= absolute + relative * Math.abs(row[j]))
        ) {
          bad.push(`${name} at ${row[0]}: ${got} vs ${row[j]}`);
        }
      });
    });
    expect(bad).toEqual([]);
  });

  it("are mostly imported", () => {
    expect(files.length).toBeGreaterThan(150);
    expect(refused.length).toBeLessThan(files.length / 20);
  });
});
