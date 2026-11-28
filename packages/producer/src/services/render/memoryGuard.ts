import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { ProducerLogger } from "../../logger.js";

const KB_PER_MB = 1024;

/**
 * Stop the render before macOS is forced into swap (and the user sees the
 * "your system has run out of application memory" panel). The cap applies to
 * the whole render tree — Node, every Chrome and every ffmpeg child — because
 * a 60 fps render with several capture workers is exactly the shape that used
 * to consume all of a 16 GB machine.
 */
export class RenderMemoryLimitError extends Error {
  readonly totalMb: number;
  readonly limitMb: number;
  constructor(totalMb: number, limitMb: number) {
    super(
      `Render stopped before it could exhaust system memory: OpenVids and its capture browsers reached ${totalMb} MB (limit ${limitMb} MB). ` +
        "Export at 30 fps, close other heavy apps, or raise HF_RENDER_MEMORY_LIMIT_MB if this machine has headroom.",
    );
    this.name = "RenderMemoryLimitError";
    this.totalMb = totalMb;
    this.limitMb = limitMb;
  }
}

export function resolveRenderMemoryLimitMb(
  totalMemoryMb: number,
  env: Readonly<Record<string, string | undefined>> = process.env,
): number {
  const raw = env.HF_RENDER_MEMORY_LIMIT_MB?.trim().toLowerCase();
  if (raw === "0" || raw === "off" || raw === "false") return 0;
  const requested = raw ? Number(raw) : Number.NaN;
  if (Number.isFinite(requested) && requested > 0) return Math.floor(requested);
  // 70% leaves room for the OS, WindowServer, the user's other apps and the
  // compressed-memory pool. A render that cannot fit under it is safer failed
  // than allowed to drive the whole machine into the force-quit panel.
  return Math.max(2048, Math.floor(totalMemoryMb * 0.7));
}

export interface ProcessTreeRssSample {
  totalMb: number;
  rootMb: number;
  childrenMb: number;
  processes: number;
}

interface PsRow {
  pid: number;
  ppid: number;
  rssKb: number;
}

export function parsePsProcessTree(stdout: string): PsRow[] {
  const rows: PsRow[] = [];
  for (const line of stdout.split("\n")) {
    const match = /^\s*(\d+)\s+(\d+)\s+(\d+)\s*$/.exec(line);
    if (!match) continue;
    rows.push({ pid: Number(match[1]), ppid: Number(match[2]), rssKb: Number(match[3]) });
  }
  return rows;
}

export function sumProcessTreeRss(
  rootPid: number,
  rows: readonly PsRow[],
): ProcessTreeRssSample | null {
  const byPid = new Map(rows.map((row) => [row.pid, row]));
  if (!byPid.has(rootPid)) return null;
  const children = new Map<number, number[]>();
  for (const row of rows) {
    const list = children.get(row.ppid);
    if (list) list.push(row.pid);
    else children.set(row.ppid, [row.pid]);
  }
  const seen = new Set<number>();
  const queue = [rootPid];
  let totalKb = 0;
  let rootKb = 0;
  while (queue.length > 0) {
    const pid = queue.pop();
    if (pid === undefined || seen.has(pid)) continue;
    seen.add(pid);
    const row = byPid.get(pid);
    if (!row) continue;
    totalKb += row.rssKb;
    if (pid === rootPid) rootKb = row.rssKb;
    for (const child of children.get(pid) ?? []) queue.push(child);
  }
  const totalMb = Math.round(totalKb / KB_PER_MB);
  const rootMb = Math.round(rootKb / KB_PER_MB);
  return { totalMb, rootMb, childrenMb: Math.max(0, totalMb - rootMb), processes: seen.size };
}

type ExecFileLike = (file: string, args: readonly string[]) => Promise<{ stdout: string }>;

const defaultExec: ExecFileLike = async (file, args) => {
  const execFileP = promisify(execFile);
  const { stdout } = await execFileP(file, [...args], { windowsHide: true, timeout: 5_000 });
  return { stdout: String(stdout) };
};

/**
 * Whole render-tree RSS. POSIX only: Windows has no cheap equivalent of
 * `ps` (and the reported incident is macOS). A null result makes the guard
 * fall back to the parent process's own RSS instead of guessing.
 */
export async function sampleProcessTreeRss(
  rootPid: number,
  exec: ExecFileLike = defaultExec,
  platform: NodeJS.Platform = process.platform,
): Promise<ProcessTreeRssSample | null> {
  if (platform === "win32") return null;
  try {
    const { stdout } = await exec("ps", ["-axo", "pid=,ppid=,rss="]);
    return sumProcessTreeRss(rootPid, parsePsProcessTree(stdout));
  } catch {
    return null;
  }
}

export interface RenderMemoryGuard {
  stop: () => void;
  /** Last successful sample; exposed for diagnostics and tests. */
  last: () => ProcessTreeRssSample | null;
}

export interface RenderMemoryGuardOptions {
  limitMb: number;
  log: ProducerLogger;
  onExceed: (sample: ProcessTreeRssSample) => void;
  intervalMs?: number;
  logEveryMs?: number;
  sample?: (rootPid: number) => Promise<ProcessTreeRssSample | null>;
  parentRssMb?: () => number;
}

const DEFAULT_INTERVAL_MS = 1_000;
const DEFAULT_LOG_EVERY_MS = 15_000;

export function startRenderMemoryGuard(options: RenderMemoryGuardOptions): RenderMemoryGuard {
  if (options.limitMb <= 0) return { stop: () => {}, last: () => null };
  const sample = options.sample ?? ((rootPid: number) => sampleProcessTreeRss(rootPid));
  const parentRssMb =
    options.parentRssMb ?? (() => Math.round(process.memoryUsage().rss / (1024 * 1024)));
  const intervalMs = options.intervalMs ?? DEFAULT_INTERVAL_MS;
  const logEveryMs = options.logEveryMs ?? DEFAULT_LOG_EVERY_MS;
  let lastSample: ProcessTreeRssSample | null = null;
  let lastLogAt = 0;
  let tripped = false;
  let inFlight = false;
  let stopped = false;

  const takeSample = async (): Promise<void> => {
    if (stopped || tripped || inFlight) return;
    inFlight = true;
    try {
      const tree = await sample(process.pid);
      if (stopped) return;
      const nodeMb = parentRssMb();
      const measured = tree ?? { totalMb: nodeMb, rootMb: nodeMb, childrenMb: 0, processes: 1 };
      lastSample = measured;
      const now = Date.now();
      if (now - lastLogAt >= logEveryMs) {
        lastLogAt = now;
        options.log.info(
          `[Render] memory: ${measured.totalMb} MB total (node ${measured.rootMb} MB, children ${measured.childrenMb} MB, ${measured.processes} processes), limit ${options.limitMb} MB`,
        );
      }
      if (measured.totalMb > options.limitMb) {
        tripped = true;
        options.log.error(
          `[Render] memory limit reached — stopping the render before the system is forced to swap`,
          { totalMb: measured.totalMb, limitMb: options.limitMb },
        );
        options.onExceed(measured);
      }
    } catch {
      // Memory sampling is a safety net, never a render dependency.
    } finally {
      inFlight = false;
    }
  };

  void takeSample();
  const timer = setInterval(() => {
    void takeSample();
  }, intervalMs);
  timer.unref();
  return {
    stop: () => {
      stopped = true;
      clearInterval(timer);
    },
    last: () => lastSample,
  };
}
