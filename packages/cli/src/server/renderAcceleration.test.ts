import { describe, expect, it } from "vitest";
import { DEFAULT_RENDER_CACHE_MAX_BYTES, resolveRenderAcceleration } from "./renderAcceleration.js";

describe("resolveRenderAcceleration", () => {
  it("defaults to hardware probing, hardware encoding and the persistent cache", () => {
    const config = resolveRenderAcceleration({});
    expect(config.accelerated).toBe(true);
    expect(config.browserGpuMode).toBe("auto");
    expect(config.useGpu).toBe(true);
    expect(config.extractCacheDir?.replaceAll("\\", "/")).toContain(".openvids/render-cache");
    expect(config.extractCacheMaxBytes).toBe(DEFAULT_RENDER_CACHE_MAX_BYTES);
  });

  it("restores the software path with the kill switch", () => {
    for (const value of ["0", "false", "off", "no", " OFF "]) {
      const config = resolveRenderAcceleration({ OPENVIDS_RENDER_ACCELERATION: value });
      expect(config.accelerated).toBe(false);
      expect(config.browserGpuMode).toBe("software");
      expect(config.useGpu).toBe(false);
    }
  });

  it("honors cache overrides", () => {
    const config = resolveRenderAcceleration({
      OPENVIDS_RENDER_CACHE_DIR: "/tmp/openvids-cache",
      OPENVIDS_RENDER_CACHE_MAX_MB: "2048",
    });
    expect(config.extractCacheDir).toBe("/tmp/openvids-cache");
    expect(config.extractCacheMaxBytes).toBe(2048 * 1024 ** 2);
  });

  it("disables the cache at 0 MB", () => {
    const config = resolveRenderAcceleration({ OPENVIDS_RENDER_CACHE_MAX_MB: "0" });
    expect(config.extractCacheDir).toBeUndefined();
  });

  it("ignores an invalid cache size", () => {
    const config = resolveRenderAcceleration({ OPENVIDS_RENDER_CACHE_MAX_MB: "not-a-number" });
    expect(config.extractCacheMaxBytes).toBe(DEFAULT_RENDER_CACHE_MAX_BYTES);
  });
});
