import type { Hono } from "hono";
import { streamSSE } from "hono/streaming";
import {
  existsSync,
  readFileSync,
  mkdirSync,
  unlinkSync,
  renameSync,
  rmSync,
  readdirSync,
  statSync,
  lstatSync,
} from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import { spawn } from "node:child_process";
import { dirname, join, resolve } from "node:path";
import type { StudioApiAdapter, RenderJobState } from "../types.js";
import type { RenderActivity } from "./activity.js";
import { VALID_CANVAS_RESOLUTIONS, type CanvasResolution } from "@hyperframes/parsers";
import { formatRenderOutputTimestamp, parseFps } from "@hyperframes/core";
import { resolveWithinProject } from "../helpers/safePath.js";
import { fileResponse } from "../helpers/fileResponse.js";
import { openInDefaultApp } from "../helpers/openInDefaultApp.js";
import { RenderQueue, type QueueStanding, type RenderTicket } from "../render/renderQueue.js";
import { isVariablesPayload, VARIABLES_PAYLOAD_ERROR } from "../helpers/variablesPayload.js";

const VALID_RESOLUTIONS = new Set<string>(VALID_CANVAS_RESOLUTIONS);

function contentDispositionHeader(disposition: "inline" | "attachment", filename: string): string {
  const fallback = filename.replace(/[^\x20-\x7e]|["\\]/g, "_");
  const encoded = encodeURIComponent(filename).replace(
    /[!'()*]/g,
    (character) => `%${character.charCodeAt(0).toString(16).toUpperCase()}`,
  );
  return `${disposition}; filename="${fallback}"; filename*=UTF-8''${encoded}`;
}

export interface RenderRouteOptions {
  /** Test seam for the "open in the OS default player" route. */
  openPath?: (path: string) => Promise<void>;
  /** Test seam: the render queue (default: the machine-wide one, `$OPENVIDS_RENDER_QUEUE_DIR` or `~/.openvids/render-queue`). */
  queue?: RenderQueue;
  /** Test seam: the native renderer binary (default: `$OPENVIDS_NATIVE_ENGINE`). */
  nativeBinary?: string;
}

type JobEntry = RenderJobState & { createdAt: number };

/** Resolves once `job` has stopped: the adapter says so, else when it leaves `rendering`. */
async function renderStopped(job: RenderJobState): Promise<void> {
  if (job.finished) {
    await job.finished.catch(() => undefined);
    return;
  }
  while (job.status === "rendering") await sleep(250, undefined, { ref: false });
}

export function registerRenderRoutes(
  api: Hono,
  adapter: StudioApiAdapter,
  options: RenderRouteOptions = {},
): RenderActivity {
  const openPath = options.openPath ?? openInDefaultApp;
  // Scoped job store — not shared across createStudioApi() calls
  const renderJobs = new Map<string, JobEntry>();
  const queue = options.queue ?? new RenderQueue();

  // TTL cleanup for completed jobs (5 minutes)
  const TTL_MS = 300_000;
  const CLEANUP_INTERVAL_MS = 60_000;
  let cleanupTimer: ReturnType<typeof setInterval> | null = null;

  const cleanupEnabled = () =>
    typeof process !== "undefined" &&
    process.env.NODE_ENV !== "production" &&
    !process.argv.includes("build");

  const cleanupFinishedJobs = () => {
    const now = Date.now();
    for (const [key, job] of renderJobs) {
      if (job.status !== "rendering" && job.status !== "queued" && now - job.createdAt > TTL_MS) {
        renderJobs.delete(key);
      }
    }
    if (renderJobs.size === 0 && cleanupTimer) {
      clearInterval(cleanupTimer);
      cleanupTimer = null;
    }
  };

  const ensureCleanupTimer = () => {
    if (cleanupTimer || !cleanupEnabled()) return;
    cleanupTimer = setInterval(cleanupFinishedJobs, CLEANUP_INTERVAL_MS);
    if (typeof cleanupTimer === "object" && "unref" in cleanupTimer) {
      cleanupTimer.unref();
    }
  };

  ensureCleanupTimer();

  function isRenderIdTaken(id: string, rendersDir: string): boolean {
    if (renderJobs.has(id)) return true;
    return [".mp4", ".webm", ".mov", ".meta.json"].some((suffix) =>
      existsSync(join(rendersDir, `${id}${suffix}`)),
    );
  }

  function claimJobId(projectId: string, rendersDir: string): string {
    const baseId = `${projectId}_${formatRenderOutputTimestamp(new Date())}`;
    let jobId = baseId;
    for (let attempt = 2; isRenderIdTaken(jobId, rendersDir); attempt++) {
      jobId = `${baseId}_${attempt}`;
    }
    return jobId;
  }

  function nativeBinaryPath(): string | undefined {
    const binary = options.nativeBinary ?? process.env.OPENVIDS_NATIVE_ENGINE;
    return binary && existsSync(binary) ? binary : undefined;
  }

  function signalNativeTree(pid: number | undefined, signal: "SIGTERM" | "SIGKILL"): void {
    if (!pid) return;
    const killer =
      process.platform === "win32"
        ? spawn("taskkill", ["/pid", String(pid), "/T", "/F"], {
            stdio: "ignore",
            windowsHide: true,
          })
        : spawn("pkill", [`-${signal === "SIGKILL" ? "KILL" : "TERM"}`, "-P", String(pid)], {
            stdio: "ignore",
            windowsHide: true,
          });
    // The process may already be gone; a missing pkill must not crash the server.
    killer.on("error", () => undefined);
  }

  function startNativeRenderJob(opts: {
    project: { id: string; dir: string };
    scenePath: string;
    outputPath: string;
    jobId: string;
    binary: string;
  }): RenderJobState {
    // Build in the project's scratch area and publish the MP4 into `renders/`
    // only on success, so a failed or cancelled render never shows up as a
    // truncated render.
    const workDir = join(opts.project.dir, ".hyperframes", "native-render");
    mkdirSync(workDir, { recursive: true });
    for (const name of readdirSync(workDir)) {
      const stale = join(workDir, name);
      try {
        if (name !== `${opts.jobId}.mp4` && Date.now() - statSync(stale).mtimeMs > 3_600_000) {
          rmSync(stale, { force: true });
        }
      } catch {
        // A file that vanished between listing and stat needs no sweep.
      }
    }
    const workingPath = join(workDir, `${opts.jobId}.mp4`);
    let resolveFinished: () => void = () => {};
    const finished = new Promise<void>((resolve) => {
      resolveFinished = resolve;
    });
    const child = spawn(opts.binary, [opts.scenePath, workingPath, "--progress-json"], {
      cwd: opts.project.dir,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
      // Not detached: when the app's sidecar group is reaped on quit, the
      // native renderer and its ffmpeg children go with it.
    });
    const job: RenderJobState = {
      id: opts.jobId,
      status: "rendering",
      progress: 0,
      stage: "native",
      outputPath: opts.outputPath,
      finished,
      cancel: () => {
        if (job.status !== "rendering") return;
        job.status = "cancelled";
        // The native process owns its FFmpeg children; take the children first
        // so SIGTERM cannot leave an orphan encoder writing the partial file.
        signalNativeTree(child.pid, "SIGTERM");
        child.kill();
        const killTimer = setTimeout(() => {
          signalNativeTree(child.pid, "SIGKILL");
          child.kill("SIGKILL");
        }, 2_000);
        killTimer.unref?.();
      },
    };
    let settled = false;
    let stdoutBuffer = "";
    let stderr = "";
    const settle = (status: RenderJobState["status"], error?: string) => {
      if (settled) return;
      settled = true;
      if (job.status !== "cancelled") {
        job.status = status;
        if (status === "complete") job.progress = 100;
        if (error) job.error = error;
      }
      resolveFinished();
    };
    child.stdout?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => {
      stdoutBuffer += chunk;
      let newline = stdoutBuffer.indexOf("\n");
      while (newline >= 0) {
        const line = stdoutBuffer.slice(0, newline).trim();
        stdoutBuffer = stdoutBuffer.slice(newline + 1);
        if (line.startsWith("{")) {
          try {
            const message: unknown = JSON.parse(line);
            if (
              typeof message === "object" &&
              message !== null &&
              "type" in message &&
              message.type === "progress" &&
              "total" in message &&
              typeof message.total === "number" &&
              "frame" in message &&
              typeof message.frame === "number" &&
              message.total > 0
            ) {
              job.progress = Math.min(99, Math.round((message.frame / message.total) * 100));
            }
          } catch {
            /* a non-JSON line from the renderer is not progress */
          }
        }
        newline = stdoutBuffer.indexOf("\n");
      }
    });
    child.stderr?.setEncoding("utf8");
    child.stderr?.on("data", (chunk: string) => {
      stderr = (stderr + chunk).slice(-8_192);
    });
    child.on("error", (error) => {
      settle("failed", error.message);
    });
    child.on("close", (code) => {
      if (job.status === "cancelled") {
        rmSync(workingPath, { force: true });
        settle("cancelled");
        return;
      }
      if (code === 0 && existsSync(workingPath)) {
        try {
          renameSync(workingPath, opts.outputPath);
          settle("complete");
        } catch (error) {
          rmSync(workingPath, { force: true });
          settle(
            "failed",
            `the native render could not be published: ${error instanceof Error ? error.message : String(error)}`,
          );
        }
      } else {
        rmSync(workingPath, { force: true });
        settle(
          "failed",
          stderr.trim() || `the native renderer exited with code ${code ?? "unknown"}`,
        );
      }
    });
    return job;
  }

  // Start a render
  api.post("/projects/:id/render", async (c) => {
    const project = await adapter.resolveProject(c.req.param("id"));
    if (!project) return c.json({ error: "not found" }, 404);

    const body = (await c.req.json().catch(() => ({}))) as {
      // Polymorphic per design note in core.types.Fps:
      //   number → integer fps (e.g. 30)
      //   string → rational fps (e.g. "30000/1001" for NTSC 29.97)
      // Decimals are rejected on purpose so the exact denominator stays
      // unambiguous (29.97 ≠ 30000/1001 when ffmpeg consumes them).
      fps?: number | string;
      quality?: string;
      format?: string;
      resolution?: string;
      composition?: string;
      // Composition-variable overrides ({variableId: value}), injected as
      // window.__hfVariables — same channel as `hyperframes render --variables`.
      variables?: Record<string, unknown>;
    };
    const VALID_FORMATS = new Set(["mp4", "webm", "mov"]);
    const FORMAT_EXT: Record<string, string> = { mp4: ".mp4", webm: ".webm", mov: ".mov" };
    const format = VALID_FORMATS.has(body.format ?? "") ? (body.format as string) : "mp4";

    // Default to 30 fps when unset or unparseable. The route stays lenient on
    // invalid fps values (matching the lenient handling of `resolution` and
    // `quality` already in this file) — the producer surfaces a clearer error
    // message if the caller really did mean to fail loudly.
    const fpsParse = body.fps === undefined ? null : parseFps(body.fps);
    const fps = fpsParse && fpsParse.ok ? fpsParse.value : { num: 30, den: 1 };
    const quality = ["draft", "standard", "high"].includes(body.quality ?? "")
      ? (body.quality as string)
      : "standard";
    const outputResolution = VALID_RESOLUTIONS.has(body.resolution ?? "")
      ? (body.resolution as CanvasResolution)
      : undefined;
    let composition: string | undefined;
    if (typeof body.composition === "string" && body.composition.length > 0) {
      // `body.composition` is attacker-controlled (from c.req.json()).
      // resolveWithinProject dereferences symlinks, so an in-project symlink
      // pointing outside the root can't smuggle the render target out.
      if (!resolveWithinProject(project.dir, body.composition)) {
        return c.json({ error: "composition path must be within the project directory" }, 400);
      }
      composition = body.composition;
    }

    // Unlike fps/quality (lenient with safe fallbacks), a malformed variables
    // payload means the user's values would be silently dropped — fail loudly.
    let variables: Record<string, unknown> | undefined;
    if (body.variables !== undefined) {
      if (!isVariablesPayload(body.variables)) {
        return c.json({ error: VARIABLES_PAYLOAD_ERROR }, 400);
      }
      variables = body.variables;
    }

    const rendersDir = adapter.rendersDir(project);
    if (!existsSync(rendersDir)) mkdirSync(rendersDir, { recursive: true });
    const ext = FORMAT_EXT[format] ?? ".mp4";
    // The id doubles as the output file stem (the list view derives ids from file names), so it is unique against
    // the jobs of this session AND the files already on disk, not just the clock's second. No await below, so
    // two requests cannot both claim the same candidate.
    const jobId = claimJobId(project.id, rendersDir);
    const outputPath = join(rendersDir, `${jobId}${ext}`);
    const startOptions = {
      project,
      outputPath,
      format: format as "mp4" | "webm" | "mov",
      fps,
      quality,
      jobId,
      outputResolution,
      composition,
      variables,
    };

    // The job exists (and its id is taken) as `queued` before anything is awaited; the adapter's own job replaces
    // it when the render slot is granted. The slot is machine-wide: one render at a time, whoever asks.
    const entry: JobEntry = {
      id: jobId,
      status: "queued",
      progress: 0,
      outputPath,
      createdAt: Date.now(),
    };
    renderJobs.set(jobId, entry);
    let ticket: RenderTicket;
    try {
      ticket = await queue.enqueue(project.title ?? project.id);
    } catch (error) {
      renderJobs.delete(jobId);
      const detail = error instanceof Error ? error.message : String(error);
      return c.json({ error: `could not join the render queue: ${detail}` }, 503);
    }
    entry.cancel = () => ticket.release();
    const follow = (standing: QueueStanding) => {
      entry.queuePosition = standing.position;
      entry.queueHolder = standing.holder ? { projectName: standing.holder } : undefined;
    };
    follow(ticket.standing());
    const unfollow = ticket.onChange(follow);

    const begin = (): void => {
      unfollow();
      if (entry.status !== "queued") {
        // Cancelled while it waited (or while it joined): nothing starts.
        ticket.release();
        return;
      }
      let job: JobEntry;
      try {
        job = Object.assign(adapter.startRender(startOptions), { createdAt: entry.createdAt });
      } catch (error) {
        entry.status = "failed";
        entry.error = error instanceof Error ? error.message : String(error);
        ticket.release();
        return;
      }
      renderJobs.set(jobId, job);
      void renderStopped(job).then(() => ticket.release());
    };
    if (ticket.standing().held || entry.status !== "queued") begin();
    else void ticket.granted.then((granted) => (granted ? begin() : unfollow()));

    ensureCleanupTimer();

    const current = renderJobs.get(jobId) ?? entry;
    return c.json({
      jobId,
      status: current.status,
      ...(current.status === "queued" && {
        queuePosition: current.queuePosition,
        queueHolder: current.queueHolder,
      }),
    });
  });

  // A native scene is the project's `native/scene.json`. New native projects
  // author that file; HTML projects simply report it as unavailable.
  api.get("/projects/:id/native/scene", async (c) => {
    const project = await adapter.resolveProject(c.req.param("id"));
    if (!project) return c.json({ error: "not found" }, 404);
    const scenePath = join(project.dir, "native", "scene.json");
    const engineAvailable = nativeBinaryPath() !== undefined;
    if (!existsSync(scenePath)) {
      return c.json({ available: false, engineAvailable });
    }
    try {
      const scene: unknown = JSON.parse(readFileSync(scenePath, "utf8"));
      return c.json({
        available: true,
        engineAvailable,
        path: join("native", "scene.json"),
        scene,
      });
    } catch (error) {
      return c.json({
        available: true,
        engineAvailable,
        path: join("native", "scene.json"),
        error: error instanceof Error ? error.message : String(error),
      });
    }
  });

  // Render the project's native scene. It shares the render queue and SSE
  // progress stream with the HTML renderer, so a machine still runs one render
  // at a time and the existing Renders panel can follow it.
  api.post("/projects/:id/native-render", async (c) => {
    const project = await adapter.resolveProject(c.req.param("id"));
    if (!project) return c.json({ error: "not found" }, 404);
    const binary = nativeBinaryPath();
    if (!binary) {
      return c.json(
        {
          error: "native_engine_unavailable",
          message:
            "the native renderer is not bundled with this build (run the desktop build, or set OPENVIDS_NATIVE_ENGINE)",
        },
        503,
      );
    }
    const scenePath = join(project.dir, "native", "scene.json");
    if (!existsSync(scenePath)) {
      return c.json(
        {
          error: "native_scene_missing",
          message: "this project has no native/scene.json",
        },
        404,
      );
    }

    const rendersDir = adapter.rendersDir(project);
    if (!existsSync(rendersDir)) mkdirSync(rendersDir, { recursive: true });
    const jobId = claimJobId(project.id, rendersDir);
    const outputPath = join(rendersDir, `${jobId}.mp4`);
    const entry: JobEntry = {
      id: jobId,
      status: "queued",
      progress: 0,
      outputPath,
      createdAt: Date.now(),
    };
    renderJobs.set(jobId, entry);
    let ticket: RenderTicket;
    try {
      ticket = await queue.enqueue(project.title ?? project.id);
    } catch (error) {
      renderJobs.delete(jobId);
      const detail = error instanceof Error ? error.message : String(error);
      return c.json({ error: `could not join the render queue: ${detail}` }, 503);
    }
    entry.cancel = () => ticket.release();
    const follow = (standing: QueueStanding) => {
      entry.queuePosition = standing.position;
      entry.queueHolder = standing.holder ? { projectName: standing.holder } : undefined;
    };
    follow(ticket.standing());
    const unfollow = ticket.onChange(follow);

    const begin = (): void => {
      unfollow();
      if (entry.status !== "queued") {
        ticket.release();
        return;
      }
      let job: JobEntry;
      try {
        job = Object.assign(
          startNativeRenderJob({
            project,
            scenePath,
            outputPath,
            jobId,
            binary,
          }),
          { createdAt: entry.createdAt },
        );
      } catch (error) {
        entry.status = "failed";
        entry.error = error instanceof Error ? error.message : String(error);
        ticket.release();
        return;
      }
      renderJobs.set(jobId, job);
      void renderStopped(job).then(() => ticket.release());
    };
    if (ticket.standing().held || entry.status !== "queued") begin();
    else void ticket.granted.then((granted) => (granted ? begin() : unfollow()));

    ensureCleanupTimer();

    const current = renderJobs.get(jobId) ?? entry;
    return c.json({
      jobId,
      status: current.status,
      ...(current.status === "queued" && {
        queuePosition: current.queuePosition,
        queueHolder: current.queueHolder,
      }),
    });
  });

  // SSE progress stream
  api.get("/render/:jobId/progress", (c) => {
    const { jobId } = c.req.param();
    const job = renderJobs.get(jobId);
    if (!job) return c.json({ error: "not found" }, 404);

    return streamSSE(c, async (stream) => {
      while (true) {
        const current = renderJobs.get(jobId);
        if (!current) break;
        await stream.writeSSE({
          event: "progress",
          data: JSON.stringify({
            progress: current.progress,
            status: current.status,
            stage: current.stage,
            error: current.error,
            queuePosition: current.queuePosition,
            queueHolder: current.queueHolder,
          }),
        });
        if (current.status !== "rendering" && current.status !== "queued") break;
        await stream.sleep(500);
      }
    });
  });

  // Cancel a queued or in-flight render. Marks the job cancelled immediately (so the
  // SSE stream terminates) and invokes the cancel hook when present: for a queued job
  // that gives up its place in the queue, for a running one the adapter's abort.
  api.post("/render/:jobId/cancel", (c) => {
    const { jobId } = c.req.param();
    const job = renderJobs.get(jobId);
    if (!job) return c.json({ error: "not found" }, 404);
    if (job.status === "rendering" || job.status === "queued") {
      job.status = "cancelled";
      job.cancel?.();
    }
    return c.json({ status: job.status });
  });

  const RENDER_MIME: Record<string, string> = {
    ".mp4": "video/mp4",
    ".webm": "video/webm",
    ".mov": "video/quicktime",
  };
  const RENDER_EXTENSIONS = Object.keys(RENDER_MIME);

  function isRenderLeafName(name: string): boolean {
    return (
      name.length > 0 &&
      !/[\\/]/.test(name) &&
      RENDER_EXTENSIONS.some((ext) => name.endsWith(ext) && name.length > ext.length)
    );
  }

  function renderBasename(filePath: string): string {
    // `outputPath` is built with `join()` on this machine, so it carries this
    // OS's separators — but a job registered from disk (or a path with mixed
    // separators) may carry the other kind. Split on both so the
    // Content-Disposition filename is the leaf on Windows too.
    return filePath.split(/[\\/]/).pop() || "render.mp4";
  }

  function renderContentType(filePath: string): string {
    const ext = RENDER_EXTENSIONS.find((e) => filePath.endsWith(e));
    return (ext && RENDER_MIME[ext]) ?? "video/mp4";
  }

  // Serve render inline (for in-browser playback — opens in a new tab)
  api.get("/render/:jobId/view", (c) => {
    const { jobId } = c.req.param();
    const job = renderJobs.get(jobId);
    if (!job?.outputPath || !existsSync(job.outputPath)) {
      return c.json({ error: "not found" }, 404);
    }
    const contentType = renderContentType(job.outputPath);
    const filename = renderBasename(job.outputPath);
    return fileResponse(job.outputPath, c.req.header("Range"), {
      "Content-Type": contentType,
      "Content-Disposition": contentDispositionHeader("inline", filename),
    });
  });

  // Download render
  api.get("/render/:jobId/download", (c) => {
    const { jobId } = c.req.param();
    const job = renderJobs.get(jobId);
    if (!job?.outputPath || !existsSync(job.outputPath)) {
      return c.json({ error: "not found" }, 404);
    }
    const contentType = renderContentType(job.outputPath);
    const filename = renderBasename(job.outputPath);
    return fileResponse(job.outputPath, c.req.header("Range"), {
      "Content-Type": contentType,
      "Content-Disposition": contentDispositionHeader("attachment", filename),
    });
  });

  // Delete render
  api.delete("/render/:jobId", (c) => {
    const { jobId } = c.req.param();
    for (const [, state] of renderJobs) {
      if (state.id === jobId && state.outputPath) {
        const dir = dirname(state.outputPath);
        for (const ext of [".mp4", ".webm", ".mov", ".meta.json"]) {
          const fp = join(dir, `${jobId}${ext}`);
          if (existsSync(fp)) unlinkSync(fp);
        }
        break;
      }
    }
    renderJobs.delete(jobId);
    return c.json({ deleted: true });
  });

  // Serve render file directly from disk (no in-memory map dependency)
  api.get("/projects/:id/renders/file/*", async (c) => {
    const project = await adapter.resolveProject(c.req.param("id"));
    if (!project) return c.json({ error: "not found" }, 404);
    const filename = c.req.path.split("/renders/file/")[1];
    if (!filename) return c.json({ error: "missing filename" }, 400);
    const rendersDir = adapter.rendersDir(project);
    // Containment guard: the filename is attacker-controlled wildcard input, so
    // route it through the same chokepoint every other project-scoped path uses.
    // Literal `..` is collapsed upstream by the URL parser, but a bare join() +
    // readFileSync still followed an in-rendersDir symlink pointing outside the
    // dir; resolveWithinProject canonicalizes with realpath before serving.
    const fp = resolveWithinProject(rendersDir, filename);
    if (!fp) return c.json({ error: "forbidden" }, 403);
    if (!existsSync(fp)) return c.json({ error: "not found" }, 404);
    const contentType = renderContentType(fp);
    return fileResponse(fp, c.req.header("Range"), {
      "Content-Type": contentType,
      "Content-Disposition": contentDispositionHeader("inline", filename),
    });
  });

  // Open a finished render in the OS default player. The OpenVids desktop
  // shell's webview drops a loopback `window.open` (only `https:` addresses
  // reach the default browser), so the render file has to be opened by the
  // loopback server that owns it — see helpers/openInDefaultApp.ts. Studio
  // only calls this when it runs inside the shell; a plain browser keeps
  // opening the file URL in a tab. POST, so no prefetch or link preview can
  // launch a player, and the path is confined to the project's renders dir.
  api.post("/projects/:id/renders/:filename/open", async (c) => {
    const project = await adapter.resolveProject(c.req.param("id"));
    if (!project) return c.json({ error: "not found" }, 404);
    const filename = c.req.param("filename");
    const rendersDir = adapter.rendersDir(project);
    const fp = resolveWithinProject(rendersDir, filename);
    if (!fp) return c.json({ error: "forbidden" }, 403);
    // Only what the render queue produces: a leaf name with a render container
    // extension. Anything else under renders/ (a script, a shortcut, a document
    // a project script wrote there) would run or open arbitrary content in the
    // OS handler for its type.
    if (!isRenderLeafName(filename)) {
      return c.json({ error: "not a render file" }, 400);
    }
    let stats;
    try {
      stats = lstatSync(fp);
    } catch {
      return c.json({ error: "not found" }, 404);
    }
    // A link could point at any file on disk; the pipeline writes plain files.
    if (!stats.isFile()) return c.json({ error: "not a render file" }, 400);
    try {
      await openPath(fp);
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      return c.json({ error: `could not open the render: ${detail}` }, 500);
    }
    return c.json({ opened: true });
  });

  // Source-level fast-capture answer for the Export panel. This does not launch
  // Chrome; the adapter mirrors the compile-time gates and returns the blockers
  // with the file/line an agent needs to fix them.
  api.get("/projects/:id/fast-capture", async (c) => {
    const project = await adapter.resolveProject(c.req.param("id"));
    if (!project) return c.json({ error: "not found" }, 404);
    if (!adapter.checkFastCapture) return c.json({ error: "not_supported" }, 501);
    const composition = c.req.query("composition") || undefined;
    if (composition && !resolveWithinProject(project.dir, composition)) {
      return c.json({ error: "composition path must be within the project directory" }, 400);
    }
    const resolution = c.req.query("resolution") || undefined;
    try {
      return c.json(await adapter.checkFastCapture({ project, composition, resolution }));
    } catch (error) {
      return c.json(
        {
          error: "check_failed",
          message: error instanceof Error ? error.message : String(error),
        },
        500,
      );
    }
  });

  // List renders
  api.get("/projects/:id/renders", async (c) => {
    const project = await adapter.resolveProject(c.req.param("id"));
    if (!project) return c.json({ error: "not found" }, 404);
    const rendersDir = adapter.rendersDir(project);
    if (!existsSync(rendersDir)) return c.json({ renders: [] });
    const files = readdirSync(rendersDir)
      .filter((f) => f.endsWith(".mp4") || f.endsWith(".webm") || f.endsWith(".mov"))
      .map((f) => {
        const fp = join(rendersDir, f);
        const stat = statSync(fp);
        const rid = f.replace(/\.(mp4|webm|mov)$/, "");
        const metaPath = join(rendersDir, `${rid}.meta.json`);
        let status: "complete" | "failed" = "complete";
        let durationMs: number | undefined;
        if (existsSync(metaPath)) {
          try {
            const meta = JSON.parse(readFileSync(metaPath, "utf-8"));
            // A stale failed sidecar can remain after a retry succeeds. An
            // existing output artifact is authoritative for the list view;
            // don't present a downloadable render as failed solely because
            // an earlier attempt left behind failed metadata.
            if (meta.status === "failed" && !existsSync(fp)) status = "failed";
            if (meta.durationMs) durationMs = meta.durationMs;
          } catch {
            /* ignore */
          }
        }
        return {
          id: rid,
          filename: f,
          size: stat.size,
          createdAt: stat.mtimeMs,
          status,
          durationMs,
        };
      })
      .sort((a, b) => b.createdAt - a.createdAt);
    // Register on-disk renders that aren't in the current session's job map
    // so they remain downloadable after a server restart.
    for (const file of files) {
      if (!renderJobs.has(file.id)) {
        renderJobs.set(file.id, {
          id: file.id,
          status: file.status,
          progress: 100,
          outputPath: join(rendersDir, file.filename),
          createdAt: file.createdAt,
        } as RenderJobState & { createdAt: number });
      }
    }
    return c.json({ renders: files });
  });

  return {
    activeRenders(project) {
      const rendersDir = resolve(adapter.rendersDir(project));
      let count = 0;
      for (const job of renderJobs.values()) {
        const live = job.status === "rendering" || job.status === "queued";
        if (live && resolve(dirname(job.outputPath)) === rendersDir) count++;
      }
      return count;
    },
  };
}
