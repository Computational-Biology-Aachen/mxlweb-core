/**
 * Every `package.json` export target resolves to a file: `src/` targets exist,
 * `dist/` targets (built by `tsc`, not checked in) have their `src/` source.
 * Catches an export left behind when a module is removed.
 */
import { existsSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const ROOT = new URL("../", import.meta.url);
const pkg = JSON.parse(readFileSync(new URL("package.json", ROOT), "utf8")) as {
  exports: Record<string, string | Record<string, string>>;
};

/** The file a target stands for: dist/x.js is built from src/x.ts. */
const source = (target: string) =>
  target.startsWith("./dist/")
    ? target.replace(/^\.\/dist\//, "./src/").replace(/\.js$/, ".ts")
    : target;

const targets = Object.entries(pkg.exports).flatMap(([key, value]) =>
  typeof value === "string"
    ? [{ key, condition: "", target: value }]
    : Object.entries(value).map(([condition, target]) => ({
        key,
        condition,
        target,
      })),
);

describe("package.json exports", () => {
  it.each(targets)("$key ($condition) → $target", ({ target }) => {
    expect(existsSync(new URL(source(target), ROOT))).toBe(true);
  });
});
