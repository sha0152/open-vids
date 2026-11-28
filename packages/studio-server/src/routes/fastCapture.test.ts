import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Hono } from "hono";
import { registerRenderRoutes } from "./render";
import type { FastCaptureStatus, StudioApiAdapter } from "../types";

const dirs: string[] = [];

function buildApp(checkFastCapture?: StudioApiAdapter["checkFastCapture"]): {
  app: Hono;
  projectDir: string;
} {
  const projectDir = mkdtempSync(join(tmpdir(), "hf-fast-capture-route-"));
  dirs.push(projectDir);
  const adapter: StudioApiAdapter = {
    listProjects: () => [],
    resolveProject: async (id) => ({ id, dir: projectDir }),
    bundle: async () => null,
    lint: async () => ({ findings: [] }),
    ...(checkFastCapture ? { checkFastCapture } : {}),
    runtimeUrl: "/api/runtime.js",
    rendersDir: () => join(projectDir, "renders"),
    startRender: (opts) => ({
      id: opts.jobId,
      status: "complete",
      progress: 100,
      outputPath: opts.outputPath,
    }),
  };
  const app = new Hono();
  registerRenderRoutes(app, adapter);
  return { app, projectDir };
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const READY: FastCaptureStatus = {
  available: true,
  canFix: false,
  workerCount: 2,
  reasons: [],
};

describe("GET /projects/:id/fast-capture", () => {
  it("passes the composition and resolution to the adapter", async () => {
    const check = vi.fn(async () => READY);
    const { app } = buildApp(check);
    const res = await app.request(
      "http://localhost/projects/demo/fast-capture?composition=compositions%2Fmain.html&resolution=landscape-4k",
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual(READY);
    expect(check).toHaveBeenCalledWith({
      project: expect.objectContaining({ id: "demo" }),
      composition: "compositions/main.html",
      resolution: "landscape-4k",
    });
  });

  it("rejects a composition outside the project directory", async () => {
    const check = vi.fn(async () => READY);
    const { app } = buildApp(check);
    const res = await app.request(
      "http://localhost/projects/demo/fast-capture?composition=..%2Fsecret.html",
    );
    expect(res.status).toBe(400);
    expect(check).not.toHaveBeenCalled();
  });

  it("answers not_supported for an older adapter", async () => {
    const { app } = buildApp();
    const res = await app.request("http://localhost/projects/demo/fast-capture");
    expect(res.status).toBe(501);
  });

  it("answers check_failed with the message when the adapter throws", async () => {
    const { app } = buildApp(async () => {
      throw new Error("composition vanished");
    });
    const res = await app.request("http://localhost/projects/demo/fast-capture");
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({
      error: "check_failed",
      message: "composition vanished",
    });
  });
});
