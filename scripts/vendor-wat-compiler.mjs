// Copies wat-compiler's CJS bundle to static/wasm (wasmLoader.ts fetches it
// as text), with one patch: `ByteArray.write` spreads a whole module section
// into `push`'s arguments, which overflows a web worker's stack ("Maximum call
// stack size exceeded") for the adjoint modules of large models.
import fs from "node:fs";

const spread = "    this.push(...array);\n";
const loop = "    for (const byte of array) this.push(byte);\n";

const js = fs.readFileSync(
  "node_modules/wat-compiler/dist/cjs/index.js",
  "utf8",
);
if (js.split(spread).length !== 2) {
  throw new Error("wat-compiler changed: check the patch of ByteArray.write");
}
fs.writeFileSync("static/wasm/wat-compiler.js", js.replace(spread, loop));
