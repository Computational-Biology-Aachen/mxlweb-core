import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { FitProgress } from "../../src/index";

// FitSession's worker life cycle on a scripted Worker and fake timers.

class FakeWorker {
  static all: FakeWorker[] = [];
  sent: Array<{ type: string; budgetMs?: number }> = [];
  terminated = false;
  onmessage: ((e: { data: unknown }) => void) | null = null;
  constructor() {
    FakeWorker.all.push(this);
  }
  postMessage(m: { type: string }) {
    this.sent.push(m);
  }
  terminate() {
    this.terminated = true;
  }
  reply(data: unknown) {
    this.onmessage?.({ data });
  }
  types() {
    return this.sent.map((m) => m.type);
  }
}

vi.stubGlobal("window", {});
vi.stubGlobal("Worker", FakeWorker);
vi.mock(
  "@computational-biology-aachen/mxlweb-core/backends/wasm/fitWorker.ts?worker&url",
  () => ({ default: "http://localhost/fitWorker.js" }),
);
const { FitSession } = await import("../../src/workers/fitSession");

function started(cancellable: boolean) {
  const session = new FitSession();
  const worker = FakeWorker.all.at(-1)!;
  const progress: FitProgress[] = [];
  session.onProgress((p) => progress.push(p));
  session.init({} as Parameters<typeof session.init>[0]);
  worker.reply({ type: "FIT_INIT_RESULT", ok: true, cancellable });
  return { session, worker, progress };
}

const report = { type: "FIT_PROGRESS", nfev: 1, residualNorm: 1, params: [1] };

beforeEach(() => {
  vi.useFakeTimers();
  FakeWorker.all.length = 0;
});
afterEach(() => vi.useRealTimers());

describe("FitSession", () => {
  it("terminates an overrunning chunk after 2 × budget + 1 s, and init starts a new worker", () => {
    const { session, worker, progress } = started(true);
    session.chunk(10, 100);
    vi.advanceTimersByTime(1199);
    expect(worker.terminated).toBe(false);
    vi.advanceTimersByTime(1);
    expect(worker.terminated).toBe(true);
    expect(progress).toHaveLength(1);
    expect(progress[0].budgetSpent).toBe(true);
    expect(progress[0].err).toBeDefined();

    session.init({} as Parameters<typeof session.init>[0]);
    expect(FakeWorker.all).toHaveLength(2);
    expect(FakeWorker.all[1].types()).toEqual(["__INIT__", "FIT_INIT"]);
  });

  it("doesn't arm the timer, or send a budget, where the worker ignores it", () => {
    const { session, worker } = started(false);
    session.chunk(10, 100);
    expect(worker.sent.at(-1)!.budgetMs).toBeUndefined();
    vi.advanceTimersByTime(1e6);
    expect(worker.terminated).toBe(false);
  });

  it("cancel during a budgeted chunk frees the session before ending the worker", () => {
    const { session, worker, progress } = started(true);
    session.chunk(10, 100);
    session.cancel();
    expect(worker.types().at(-1)).toBe("FIT_FREE");
    expect(worker.terminated).toBe(false);
    worker.reply({ ...report, done: false, budgetSpent: true });
    expect(worker.terminated).toBe(false);
    worker.reply({ type: "FIT_FREE_RESULT" });
    expect(worker.terminated).toBe(true);
    expect(progress).toHaveLength(0);
    session.init({} as Parameters<typeof session.init>[0]);
    expect(FakeWorker.all).toHaveLength(1);
  });

  it("cancel doesn't wait for a long budget", () => {
    const { session, worker, progress } = started(true);
    session.chunk(10, 32_000);
    session.cancel();
    vi.advanceTimersByTime(1000);
    expect(worker.terminated).toBe(true);
    expect(progress).toHaveLength(0);
  });

  it("cancel during an unbudgeted chunk terminates at once", () => {
    const { session, worker } = started(true);
    session.chunk(10);
    session.cancel();
    expect(worker.terminated).toBe(true);
  });

  it("a freed session that never answers is terminated after the grace", () => {
    const { session, worker } = started(true);
    session.cancel();
    vi.advanceTimersByTime(1000);
    expect(worker.terminated).toBe(true);
  });
});
