// RuntimeSlot rebuilds the solver instance after a WebAssembly trap, since a
// trap mid-call can leave the C globals inconsistent (MxlPy's rule, #278).
import { describe, expect, it } from "vitest";
import { isWasmTrap, RuntimeSlot } from "../src/backends/wasm/wasmLoader.js";

/** A slot whose factory hands out numbered fake instances. */
function countingSlot() {
  let created = 0;
  const slot = new RuntimeSlot(async () => ({ id: ++created }));
  return { slot, created: () => created };
}

describe("RuntimeSlot", () => {
  it("instantiates lazily and reuses the instance", async () => {
    const { slot, created } = countingSlot();
    expect(created()).toBe(0);
    const a = await slot.get();
    const b = await slot.run((m) => m);
    expect(b).toBe(a);
    expect(created()).toBe(1);
  });

  it("drops the instance after a trap and rethrows it", async () => {
    const { slot, created } = countingSlot();
    const first = await slot.get();
    const trap = new WebAssembly.RuntimeError("unreachable");
    await expect(
      slot.run(() => {
        throw trap;
      }),
    ).rejects.toBe(trap);
    const next = await slot.run((m) => m);
    expect(next).not.toBe(first);
    expect(next.id).toBe(2);
    expect(created()).toBe(2);
  });

  it("drops the instance after an async trap", async () => {
    const { slot } = countingSlot();
    const first = await slot.get();
    await expect(
      slot.run(async () => {
        throw new WebAssembly.RuntimeError("memory access out of bounds");
      }),
    ).rejects.toBeInstanceOf(WebAssembly.RuntimeError);
    expect(await slot.get()).not.toBe(first);
  });

  it("keeps the instance after an ordinary error", async () => {
    const { slot, created } = countingSlot();
    const first = await slot.get();
    await expect(
      slot.run(() => {
        throw new Error("bad request");
      }),
    ).rejects.toThrow("bad request");
    expect(await slot.get()).toBe(first);
    expect(created()).toBe(1);
  });

  it("doesn't drop an instance rebuilt by a later call", async () => {
    const { slot } = countingSlot();
    await slot.get();
    let release!: () => void;
    let started!: () => void;
    const running = new Promise<void>((r) => (started = r));
    const pending = slot.run(async () => {
      const gate = new Promise<void>((r) => (release = r));
      started();
      await gate;
      throw new WebAssembly.RuntimeError("unreachable");
    });
    await running;
    slot.drop();
    const rebuilt = await slot.get();
    release();
    await expect(pending).rejects.toBeInstanceOf(WebAssembly.RuntimeError);
    expect(await slot.get()).toBe(rebuilt);
  });

  it("recognises real traps from a wasm module", async () => {
    // (module (func (export "f") unreachable))
    const bytes = new Uint8Array([
      0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00, 0x01, 0x04, 0x01, 0x60,
      0x00, 0x00, 0x03, 0x02, 0x01, 0x00, 0x07, 0x05, 0x01, 0x01, 0x66, 0x00,
      0x00, 0x0a, 0x05, 0x01, 0x03, 0x00, 0x00, 0x0b,
    ]);
    const { instance } = await WebAssembly.instantiate(bytes);
    const f = instance.exports.f as () => void;
    let caught: unknown;
    try {
      f();
    } catch (e) {
      caught = e;
    }
    expect(isWasmTrap(caught)).toBe(true);
    expect(isWasmTrap(new Error("x"))).toBe(false);
  });
});
