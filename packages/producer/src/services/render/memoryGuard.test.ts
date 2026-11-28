import { describe, expect, it, vi } from "vitest";
import {
  RenderMemoryLimitError,
  parsePsProcessTree,
  resolveRenderMemoryLimitMb,
  startRenderMemoryGuard,
  sumProcessTreeRss,
  type ProcessTreeRssSample,
} from "./memoryGuard.js";
import type { ProducerLogger } from "../../logger.js";
import { RenderExecutionContext } from "./renderExecutionContext.js";

const log: ProducerLogger = {
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  debug: vi.fn(),
};

describe("resolveRenderMemoryLimitMb", () => {
  it("keeps 70% of RAM by default so the OS and other apps have headroom", () => {
    expect(resolveRenderMemoryLimitMb(16384, {})).toBe(11468);
    expect(resolveRenderMemoryLimitMb(32768, {})).toBe(22937);
  });

  it("honours an explicit limit and the off switch", () => {
    expect(resolveRenderMemoryLimitMb(16384, { HF_RENDER_MEMORY_LIMIT_MB: "8192" })).toBe(8192);
    expect(resolveRenderMemoryLimitMb(16384, { HF_RENDER_MEMORY_LIMIT_MB: "0" })).toBe(0);
    expect(resolveRenderMemoryLimitMb(16384, { HF_RENDER_MEMORY_LIMIT_MB: "off" })).toBe(0);
  });

  it("never sets a sub-2 GB limit on tiny machines", () => {
    expect(resolveRenderMemoryLimitMb(2048, {})).toBe(2048);
  });
});

describe("process tree RSS", () => {
  it("sums the root and every descendant, ignoring unrelated processes", () => {
    const rows = parsePsProcessTree(
      [
        "  100  1  100000",
        "  101  100  500000",
        "  102  100  200000",
        "  103  101  300000",
        "  999  1  900000",
      ].join("\n"),
    );
    const sample = sumProcessTreeRss(100, rows);
    expect(sample).toEqual({
      totalMb: Math.round((100000 + 500000 + 200000 + 300000) / 1024),
      rootMb: Math.round(100000 / 1024),
      childrenMb: 976,
      processes: 4,
    });
  });

  it("returns null when the root is gone", () => {
    expect(sumProcessTreeRss(42, parsePsProcessTree("1 0 10"))).toBeNull();
  });
});

describe("startRenderMemoryGuard", () => {
  const heavy: ProcessTreeRssSample = {
    totalMb: 12000,
    rootMb: 1000,
    childrenMb: 11000,
    processes: 12,
  };

  it("trips once when the tree exceeds the limit", async () => {
    const onExceed = vi.fn();
    const guard = startRenderMemoryGuard({
      limitMb: 10000,
      log,
      onExceed,
      intervalMs: 5,
      sample: async () => heavy,
    });
    await vi.waitFor(() => expect(onExceed).toHaveBeenCalledTimes(1), { timeout: 200 });
    expect(onExceed).toHaveBeenCalledWith(heavy);
    guard.stop();
  });

  it("does nothing when the render stays under the limit", async () => {
    const onExceed = vi.fn();
    const guard = startRenderMemoryGuard({
      limitMb: 20000,
      log,
      onExceed,
      intervalMs: 5,
      sample: async () => heavy,
    });
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(onExceed).not.toHaveBeenCalled();
    guard.stop();
  });

  it("is a no-op when the limit is disabled", () => {
    const guard = startRenderMemoryGuard({
      limitMb: 0,
      log,
      onExceed: vi.fn(),
      sample: async () => heavy,
    });
    expect(guard.last()).toBeNull();
  });
});

describe("RenderExecutionContext memory stop", () => {
  it("surfaces the memory error instead of a user cancellation", () => {
    const ctx = new RenderExecutionContext({
      request: { renderJobId: "r", projectDir: "p", outputPath: "o" },
      logger: log,
    });
    ctx.abort(new RenderMemoryLimitError(12000, 10000));
    expect(() => ctx.assertActive()).toThrow(RenderMemoryLimitError);
  });
});
