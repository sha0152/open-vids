import { afterEach, describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { checkFastCaptureCompatibility } from "./fastCaptureCheck.js";

const roots: string[] = [];

function project(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), "hf-fast-capture-"));
  roots.push(dir);
  for (const [path, body] of Object.entries(files)) {
    const absolute = join(dir, path);
    mkdirSync(dirname(absolute), { recursive: true });
    writeFileSync(absolute, body);
  }
  return dir;
}

function cleanComposition(scriptExtra = "", bodyExtra = ""): string {
  return `<!doctype html><html><head>
<script src="https://cdn.example/gsap.js"></script>
</head><body>
<div data-composition-id="clean" data-width="1920" data-height="1080">
  <div class="card">Hello</div>
  <script>
    const tl = gsap.timeline({ paused: true });
    tl.to(".card", { opacity: 1, duration: 1 });
    window.__timelines = window.__timelines || {};
    window.__timelines.clean = tl;
    ${scriptExtra}
  </script>
  ${bodyExtra}
</div>
</body></html>`;
}

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe("checkFastCaptureCompatibility", () => {
  it("reports a clean GSAP composition as fast-capture ready", () => {
    const dir = project({ "index.html": cleanComposition() });
    const status = checkFastCaptureCompatibility({ projectDir: dir });
    expect(status.available).toBe(true);
    expect(status.canFix).toBe(false);
    expect(status.reasons).toEqual([]);
    expect(status.workerCount).toBeGreaterThanOrEqual(1);
  });

  it("flags a raw requestAnimationFrame loop with its line and snippet", () => {
    const dir = project({
      "index.html": cleanComposition("requestAnimationFrame(function tick() {});"),
    });
    const status = checkFastCaptureCompatibility({ projectDir: dir });
    expect(status.available).toBe(false);
    const reason = status.reasons.find((r) => r.code === "requestAnimationFrame");
    expect(reason).toBeDefined();
    expect(reason?.file).toBe("index.html");
    expect(reason?.line).toBeGreaterThan(0);
    expect(reason?.snippet).toContain("requestAnimationFrame");
    expect(reason?.fixable).toBe(true);
  });

  it("flags an iframe", () => {
    const dir = project({
      "index.html": cleanComposition("", '<iframe src="https://example.com"></iframe>'),
    });
    const status = checkFastCaptureCompatibility({ projectDir: dir });
    expect(status.reasons.map((r) => r.code)).toContain("iframe");
  });

  it("flags mix-blend-mode and a blurred filter", () => {
    const dir = project({
      "index.html": cleanComposition("").replace(
        "</head>",
        "<style>.glow { mix-blend-mode: screen; filter: blur(4px); }</style></head>",
      ),
    });
    const codes = checkFastCaptureCompatibility({ projectDir: dir }).reasons.map((r) => r.code);
    expect(codes).toContain("mix_blend_mode");
    expect(codes).toContain("css_filter_blur");
  });

  it("flags a 3D context declared only in a linked stylesheet", () => {
    const dir = project({
      "index.html": cleanComposition("").replace(
        "</head>",
        '<link rel="stylesheet" href="styles/base.css"></head>',
      ),
      "styles/base.css": ".flip { transform-style: preserve-3d; perspective: 1000px; }",
    });
    const status = checkFastCaptureCompatibility({ projectDir: dir });
    expect(status.reasons.map((r) => r.code)).toContain("three_d_transform");
  });

  it("flags GSAP tweens of compositor-only properties", () => {
    const dir = project({
      "index.html": cleanComposition('tl.to(".card", { rotationY: 180, duration: 1 }, 0);'),
    });
    const status = checkFastCaptureCompatibility({ projectDir: dir });
    const reason = status.reasons.find((r) => r.code === "at_risk_timeline");
    expect(reason).toBeDefined();
    expect(reason?.snippet).toContain("rotationY");
  });

  it("flags a GSAP filter tween", () => {
    const dir = project({
      "index.html": cleanComposition('tl.to(".card", { filter: "blur(8px)", duration: 1 }, 0);'),
    });
    const status = checkFastCaptureCompatibility({ projectDir: dir });
    const reason = status.reasons.find((r) => r.code === "at_risk_timeline");
    expect(reason?.message).toContain("CSS filter");
  });

  it("flags an ancestor background image", () => {
    const dir = project({
      "index.html": cleanComposition("").replace(
        "<body>",
        '<body style="background-image: linear-gradient(red, blue)">',
      ),
    });
    const status = checkFastCaptureCompatibility({ projectDir: dir });
    expect(status.reasons.map((r) => r.code)).toContain("ancestor_background_image");
  });

  it("flags supersampling above the composition size", () => {
    const dir = project({
      "index.html": cleanComposition()
        .replace('data-width="1920"', 'data-width="960"')
        .replace('data-height="1080"', 'data-height="540"'),
    });
    const status = checkFastCaptureCompatibility({
      projectDir: dir,
      resolution: "landscape-4k",
    });
    const reason = status.reasons.find((r) => r.code === "supersampling");
    expect(reason).toBeDefined();
    expect(reason?.fixable).toBe(false);
  });

  it("checks every reachable sub-composition", () => {
    const dir = project({
      "index.html": cleanComposition(
        "",
        '<div data-composition-src="compositions/inner.html"></div>',
      ),
      "compositions/inner.html": cleanComposition("", "<iframe></iframe>"),
    });
    const status = checkFastCaptureCompatibility({ projectDir: dir });
    expect(status.reasons.some((r) => r.code === "iframe" && r.file?.includes("inner"))).toBe(true);
  });

  it("returns a not-found status when the composition is missing", () => {
    const dir = project({ "index.html": cleanComposition() });
    const status = checkFastCaptureCompatibility({
      projectDir: dir,
      composition: "does-not-exist.html",
    });
    expect(status.available).toBe(false);
    expect(status.canFix).toBe(false);
    expect(status.reasons[0]?.code).toBe("missing_composition");
  });
});
