// RuntimeSlot rebuilds the solver instance after a WebAssembly trap, since a
// trap mid-call can leave the C globals inconsistent (MxlPy's rule, #278).
import { describe, expect, it } from "vitest";
import { OT_SOLVERS, runtimeForSolver } from "../src/backends/wasm/opTree.js";
import { fitRoute } from "../src/backends/wasm/treeFit.js";
import {
  isWasmTrap,
  RuntimeSlot,
  RuntimeSlots,
} from "../src/backends/wasm/wasmLoader.js";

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

describe("RuntimeSlots (the workers' radau5 / cvode routing)", () => {
  /** Fake runtimes that count their loads per kind. */
  function slots(failCvode = 0) {
    const loads = { radau5: 0, cvode: 0 };
    let cvodeFailures = failCvode;
    const s = new RuntimeSlots<{ kind: string; id: number }>({
      radau5: async () => ({ kind: "radau5", id: ++loads.radau5 }),
      cvode: async () => {
        if (cvodeFailures-- > 0) throw new Error("fetch failed");
        return { kind: "cvode", id: ++loads.cvode };
      },
    });
    return { s, loads };
  }

  it("routes op-tree and fit solver ids: CVODE to cvode.wasm", async () => {
    expect([0, 1, 2, 3].map(runtimeForSolver)).toEqual(Array(4).fill("radau5"));
    expect([4, 5].map(runtimeForSolver)).toEqual(["cvode", "cvode"]);
    expect(OT_SOLVERS.cvode_bdf).toBe(4);
    expect(OT_SOLVERS.cvode_adams).toBe(5);
    const { s } = slots();
    for (const [id, kind] of [
      [0, "radau5"],
      [4, "cvode"],
      [5, "cvode"],
      [3, "radau5"],
    ] as const) {
      expect((await s.slot(runtimeForSolver(id)).run((m) => m)).kind).toBe(
        kind,
      );
    }
  });

  it("loads cvode lazily and keeps both resident", async () => {
    const { s, loads } = slots();
    await s.slot("radau5").run((m) => m);
    expect(loads).toEqual({ radau5: 1, cvode: 0 });
    const c = await s.slot("cvode").run((m) => m);
    const r = await s.slot("radau5").run((m) => m);
    expect(await s.slot("cvode").run((m) => m)).toBe(c);
    expect(r.id).toBe(1);
    expect(loads).toEqual({ radau5: 1, cvode: 1 });
  });

  it("drops only the runtime that trapped", async () => {
    const { s, loads } = slots();
    const r = await s.slot("radau5").get();
    await s.slot("cvode").get();
    await expect(
      s.slot("cvode").run(() => {
        throw new WebAssembly.RuntimeError("unreachable");
      }),
    ).rejects.toBeInstanceOf(WebAssembly.RuntimeError);
    expect(await s.slot("radau5").get()).toBe(r);
    expect((await s.slot("cvode").get()).id).toBe(2);
    expect(loads).toEqual({ radau5: 1, cvode: 2 });
  });

  it("loads again after a failed load", async () => {
    const { s } = slots(1);
    await expect(s.slot("cvode").get()).rejects.toThrow("fetch failed");
    expect((await s.slot("cvode").get()).kind).toBe("cvode");
  });

  it("keeps a fit session in the module it started in", () => {
    const none = { runtime: "radau5" as const, session: false };
    const cvodeInit = {
      type: "FIT_INIT" as const,
      layout: "tree" as const,
      solverId: 4,
    };
    expect(fitRoute(cvodeInit, none)).toEqual({
      runtime: "cvode",
      freeIn: null,
    });
    expect(
      fitRoute(
        { type: "FIT_INIT", layout: "tree", solverId: 3 },
        { runtime: "cvode", session: false },
      ),
    ).toEqual({ runtime: "radau5", freeIn: null });
    expect(fitRoute({ type: "FIT_INIT" }, none).runtime).toBe("radau5");
    // chunks and free follow the session's module
    const onCvode = { runtime: "cvode" as const, session: true };
    expect(fitRoute({ type: "FIT_CHUNK" }, onCvode)).toEqual({
      runtime: "cvode",
      freeIn: null,
    });
    expect(fitRoute({ type: "FIT_FREE" }, onCvode).runtime).toBe("cvode");
    // a session left without FIT_FREE (flat or tree) is freed where it lives
    expect(fitRoute(cvodeInit, { runtime: "radau5", session: true })).toEqual({
      runtime: "cvode",
      freeIn: "radau5",
    });
    expect(fitRoute({ type: "FIT_INIT" }, onCvode)).toEqual({
      runtime: "radau5",
      freeIn: "cvode",
    });
    expect(fitRoute(cvodeInit, onCvode).freeIn).toBeNull();
  });
});
