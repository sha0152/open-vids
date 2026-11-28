import { homedir } from "node:os";
import { join } from "node:path";

/** Disk budget for the persistent source-frame cache. */
export const DEFAULT_RENDER_CACHE_MAX_BYTES = 16 * 1024 ** 3;

export interface RenderAcceleration {
  /** Chrome GPU probing and FFmpeg hardware encoding are both on. */
  accelerated: boolean;
  browserGpuMode: "auto" | "software";
  useGpu: boolean;
  /** Extraction cache root; undefined when caching is disabled. */
  extractCacheDir: string | undefined;
  extractCacheMaxBytes: number;
}

function disabled(value: string | undefined): boolean {
  const raw = value?.trim().toLowerCase();
  return raw === "0" || raw === "false" || raw === "off" || raw === "no";
}

/**
 * Studio's render defaults. Hardware capture and encoding are on out of the box (the CLI already defaults to
 * `browserGpuMode: "auto"`); `OPENVIDS_RENDER_ACCELERATION=0` restores the old software path. Source-video frames
 * are cached under `~/.openvids/render-cache` so a re-render does not extract them again; set
 * `OPENVIDS_RENDER_CACHE_MAX_MB=0` to disable that cache.
 */
export function resolveRenderAcceleration(
  env: NodeJS.ProcessEnv = process.env,
): RenderAcceleration {
  const accelerated = !disabled(env.OPENVIDS_RENDER_ACCELERATION);
  const rawMaxMb = env.OPENVIDS_RENDER_CACHE_MAX_MB?.trim();
  const maxMb = rawMaxMb ? Number(rawMaxMb) : Number.NaN;
  const cacheMb =
    Number.isFinite(maxMb) && maxMb >= 0 ? maxMb : DEFAULT_RENDER_CACHE_MAX_BYTES / 1024 ** 2;
  const cacheDir =
    env.OPENVIDS_RENDER_CACHE_DIR?.trim() || join(homedir(), ".openvids", "render-cache");
  return {
    accelerated,
    browserGpuMode: accelerated ? "auto" : "software",
    useGpu: accelerated,
    extractCacheDir: cacheMb > 0 ? cacheDir : undefined,
    extractCacheMaxBytes: cacheMb * 1024 ** 2,
  };
}
