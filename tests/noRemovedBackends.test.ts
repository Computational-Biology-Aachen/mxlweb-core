/**
 * mxlweb-core simulates only with the C solvers (ADR 0010). The current docs
 * and the sources must not point at the removed JS / Pyodide backends or the
 * per-op executor (nor ship Pyodide's static/main.py). ADR history and tests are not checked (pyodide stays a
 * devDependency of the codegen tests).
 */
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { describe, expect, it } from "vitest";

const ROOT = new URL("../", import.meta.url);
const REMOVED = /backends\/js|backends\/py|simulateExecutor|pyodide/;

function files(dir: URL): URL[] {
  return readdirSync(dir).flatMap((name) => {
    const url = new URL(name, dir);
    return statSync(url).isDirectory()
      ? files(new URL(`${name}/`, dir))
      : [url];
  });
}

const checked = [
  new URL("README.md", ROOT),
  new URL("docs/llms.txt", ROOT),
  new URL("docs/adrs/CONTEXT.md", ROOT),
  ...files(new URL("src/", ROOT)),
];

describe("no references to the removed backends", () => {
  it("ships no Pyodide script", () => {
    expect(existsSync(new URL("static/main.py", ROOT))).toBe(false);
  });

  it.each(checked.map((url) => ({ url, path: url.pathname })))(
    "$path",
    ({ url }) => {
      const hits = readFileSync(url, "utf8")
        .split("\n")
        .map((line, i) => ({ line: i + 1, text: line.trim() }))
        .filter(({ text }) => REMOVED.test(text));
      expect(hits).toEqual([]);
    },
  );
});
