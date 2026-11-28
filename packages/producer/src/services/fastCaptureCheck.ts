/**
 * Static fast-capture compatibility check.
 *
 * The verified drawElement path is gated by the composition's source: raw
 * requestAnimationFrame, iframes, CSS 3D/blend/effects and a few animated
 * properties all route the render to the slower screenshot path. The render
 * pipeline discovers these while it runs; the Export panel has to know before
 * the click so it can name the blocker and offer a fix.
 *
 * This check mirrors the pipeline's compile-time gates and the engine's
 * seek-free CSS/timeline gates without launching Chrome or downloading assets.
 * It is deliberately conservative: a declared effect gates the render even if
 * a given run would not hit it, because a false "available" is worse than a
 * false "unavailable" for a long render.
 */

import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";
import { totalmem } from "node:os";
import {
  detectAncestorBackgroundImage,
  detectMixBlendModeUsage,
  detectRenderModeHints,
  detectShaderTransitionUsage,
  detectThreeDTransformUsage,
} from "./htmlCompiler.js";
import {
  CANVAS_DIMENSIONS,
  checkOutputResolutionCompatibility,
  type CanvasResolution,
} from "@hyperframes/core";

export interface FastCaptureReason {
  code: string;
  message: string;
  /** How an editor can remove this blocker without changing the intended look. */
  fixHint: string;
  /** True when the fix is a composition/settings edit, not an environment limit. */
  fixable: boolean;
  file?: string;
  line?: number;
  snippet?: string;
}

export interface FastCaptureStatus {
  available: boolean;
  /** True when at least one blocker can be fixed by editing the composition. */
  canFix: boolean;
  /** Long-render worker count the machine will use on the drawElement path. */
  workerCount: number;
  reasons: FastCaptureReason[];
}

export interface FastCaptureCheckInput {
  projectDir: string;
  /** Entry file relative to projectDir; defaults to index.html. */
  composition?: string;
  /** Output resolution preset; when it supersamples, drawElement is disabled. */
  resolution?: string;
}

const MAX_COMPOSITION_FILES = 64;
const INLINE_SCRIPT = /<script\b([^>]*)>([\s\S]*?)<\/script>/gi;
const SCRIPT_SRC = /\bsrc\s*=/i;
const COMPOSITION_SRC = /<[^>]*\bdata-composition-src\s*=\s*["']([^"']+)["'][^>]*>/gi;
const IFRAME = /<iframe\b[^>]*>/i;
const HTML_IN_CANVAS = /<canvas\b[^>]*\blayoutsubtree\b[^>]*>/i;
const RAF = /requestAnimationFrame\s*\(/;
const STYLE_TAG = /<style\b[^>]*>([\s\S]*?)<\/style>/gi;
const INLINE_STYLE_ATTR = /\bstyle\s*=\s*["']([^"']*)["']/gi;
const LINK_STYLESHEET =
  /<link\b(?=[^>]*\brel\s*=\s*["'][^"']*stylesheet)[^>]*\bhref\s*=\s*["']([^"']+)["'][^>]*>/gi;
const CSS_EFFECT = [
  {
    code: "css_backdrop_filter",
    pattern: /backdrop-filter\s*:\s*(?!none)/gi,
    message: "backdrop-filter",
  },
  {
    code: "css_filter_blur",
    pattern: /(?:^|[^-])filter\s*:[^;{}]*blur\(/gi,
    message: "filter: blur",
  },
  {
    code: "css_filter_drop_shadow",
    pattern: /(?:^|[^-])filter\s*:[^;{}]*drop-shadow\(/gi,
    message: "filter: drop-shadow",
  },
  { code: "mix_blend_mode", pattern: /mix-blend-mode\s*:/gi, message: "mix-blend-mode" },
  {
    code: "three_d_transform",
    pattern:
      /transform-style\s*:\s*preserve-3d|backface-visibility\s*:|perspective\s*:\s*[0-9]|perspective\s*\(|matrix3d\s*\(|rotate3d\s*\(|\btransformPerspective\b/gi,
    message: "a CSS 3D rendering context",
  },
] as const;
const CSS_ANIMATION =
  /(?:^|[;{])\s*(?:-webkit-)?animation(?:-name|-duration)?\s*:[^;}]*(?:\d|s\b)/gi;
const AT_RISK_TWEEN_PROPS =
  /\b(?:backdropFilter|backdrop-filter|mixBlendMode|mix-blend-mode|rotationX|rotationY|rotateX|rotateY|translateZ|clipPath|clip-path|maskImage|mask|z)\s*:/;
const AT_RISK_FILTER_TWEEN = /\bfilter\s*:\s*["'`][^"'`]*(?:blur|drop-shadow)\(/i;
const COMPOSITION_ROOT = /<[^>]*\bdata-composition-id\s*=\s*["'][^"']*["'][^>]*>/i;
const DATA_WIDTH = /\bdata-width\s*=\s*["']([^"']+)["']/i;
const DATA_HEIGHT = /\bdata-height\s*=\s*["']([^"']+)["']/i;
const RESOLUTION_PRESET = /^(?:landscape|portrait|square)-(?:1080p|4k)$/;

function lineAt(source: string, index: number): number {
  let line = 1;
  for (let i = 0; i < index; i++) if (source.charCodeAt(i) === 10) line += 1;
  return line;
}

function snippetAt(source: string, index: number, length = 160): string {
  return source
    .slice(index, index + length)
    .replace(/\s+/g, " ")
    .trim();
}

function resolveInside(projectDir: string, path: string): string | null {
  const absolute = resolve(projectDir, path);
  const rel = relative(projectDir, absolute);
  if (rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) return null;
  return absolute;
}

function readOptional(path: string): string {
  try {
    return existsSync(path) && statSync(path).isFile() ? readFileSync(path, "utf8") : "";
  } catch {
    return "";
  }
}

function localCss(html: string, htmlPath: string, projectDir: string): string {
  const parts: string[] = [];
  for (const match of html.matchAll(STYLE_TAG)) parts.push(match[1] ?? "");
  for (const match of html.matchAll(INLINE_STYLE_ATTR)) parts.push(`{${match[1] ?? ""}}`);
  for (const match of html.matchAll(LINK_STYLESHEET)) {
    const href = match[1] ?? "";
    if (!href || /^(?:[a-z]+:)?\/\//i.test(href) || href.startsWith("data:")) continue;
    const absolute = resolve(dirname(htmlPath), href);
    const rel = relative(projectDir, absolute);
    if (rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) continue;
    parts.push(readOptional(absolute));
  }
  return parts.join("\n");
}

/** The entry file plus every local `data-composition-src` reachable from it. */
function collectCompositionFiles(projectDir: string, entryPath: string): string[] {
  const files: string[] = [];
  const seen = new Set<string>();
  const queue = [entryPath];
  while (queue.length > 0 && files.length < MAX_COMPOSITION_FILES) {
    const current = queue.shift();
    if (!current || seen.has(current) || !existsSync(current)) continue;
    seen.add(current);
    files.push(current);
    const html = readOptional(current);
    for (const match of html.matchAll(COMPOSITION_SRC)) {
      const src = match[1] ?? "";
      if (!src || /^[a-z]+:/i.test(src)) continue;
      const absolute = resolveInside(projectDir, src);
      if (absolute && !seen.has(absolute)) queue.push(absolute);
    }
  }
  return files;
}

function workerCountForThisMachine(): number {
  const configured = Number(process.env.HF_DE_PARALLEL_WORKERS);
  if (Number.isFinite(configured) && configured > 0) return Math.floor(configured);
  return totalmem() / 1024 ** 3 >= 24 ? 3 : 2;
}

/** One file's source-level blockers, with line/snippet where a single site exists. */
function inspectFile(html: string, file: string, projectDir: string): FastCaptureReason[] {
  const reasons: FastCaptureReason[] = [];
  const add = (reason: Omit<FastCaptureReason, "file">) => {
    if (reasons.some((existing) => existing.code === reason.code)) return;
    reasons.push({ ...reason, file });
  };

  const hints = detectRenderModeHints(html);
  for (const hint of hints.reasons) {
    if (hint.code === "requestAnimationFrame") {
      const index = html.search(RAF);
      add({
        code: "requestAnimationFrame",
        message:
          "Raw requestAnimationFrame() runs on wall-clock time, so the renderer cannot step it deterministically.",
        fixHint:
          "Replace the raw requestAnimationFrame loop with a paused GSAP timeline registered on window.__timelines, keeping the same animation.",
        fixable: true,
        ...(index >= 0 && { line: lineAt(html, index), snippet: snippetAt(html, index) }),
      });
    } else if (hint.code === "iframe") {
      const match = IFRAME.exec(html);
      add({
        code: "iframe",
        message:
          "An <iframe> is embedded in the composition; drawElementImage cannot paint a nested document.",
        fixHint:
          "Replace the iframe with native DOM (or render its content to a video and use a <video> element).",
        fixable: true,
        ...(match && { line: lineAt(html, match.index), snippet: snippetAt(html, match.index) }),
      });
    } else if (hint.code === "htmlInCanvas") {
      const match = HTML_IN_CANVAS.exec(html);
      add({
        code: "htmlInCanvas",
        message:
          "A canvas[layoutsubtree] html-in-canvas element cannot run concurrent drawElement workers.",
        fixHint: "Remove the canvas[layoutsubtree] element and render that content as normal DOM.",
        fixable: true,
        ...(match && { line: lineAt(html, match.index), snippet: snippetAt(html, match.index) }),
      });
    }
  }

  if (detectThreeDTransformUsage(html)) {
    add({
      code: "three_d_transform",
      message:
        "The composition uses a CSS 3D rendering context (perspective / preserve-3d / backface-visibility).",
      fixHint:
        "Rewrite the 3D flip/perspective effect as a 2D transform, or pre-render it as a video, to use fast capture.",
      fixable: true,
    });
  }
  if (detectMixBlendModeUsage(html)) {
    add({
      code: "mix_blend_mode",
      message:
        "The composition uses mix-blend-mode, which drawElementImage captures before the blend is resolved.",
      fixHint:
        "Replace mix-blend-mode with layered opacity or a pre-composited image so the blend is baked in.",
      fixable: true,
    });
  }
  if (detectAncestorBackgroundImage(html)) {
    add({
      code: "ancestor_background_image",
      message: "A background-image on <body>/<html>/a wrapper sits behind the composition root.",
      fixHint:
        "Move the gradient/background image onto the composition root or an element inside it, so drawElement paints it with the subtree.",
      fixable: true,
    });
  }
  if (detectShaderTransitionUsage(html)) {
    add({
      code: "shader_transitions",
      message:
        "The composition uses shader transitions; page-side compositing is the faster path for them.",
      fixHint:
        "Shader transitions cannot use drawElement fast capture. Keep page-side compositing, or replace the transition with a CSS/GSAP transition.",
      fixable: true,
    });
  }

  const css = localCss(html, resolve(projectDir, file), projectDir);
  for (const effect of CSS_EFFECT) {
    effect.pattern.lastIndex = 0;
    if (!effect.pattern.test(css)) continue;
    const index = html.search(effect.pattern);
    add({
      code: effect.code,
      message: `The composition uses ${effect.message}, which drawElementImage cannot reproduce.`,
      fixHint: `Remove or replace the ${effect.message} effect (pre-composite it into an image/video if it must stay).`,
      fixable: true,
      ...(index >= 0 && { line: lineAt(html, index), snippet: snippetAt(html, index) }),
    });
  }
  CSS_ANIMATION.lastIndex = 0;
  if (CSS_ANIMATION.test(css)) {
    add({
      code: "css_animation",
      message:
        "The composition uses a CSS animation, which is not driven by the deterministic GSAP timeline.",
      fixHint:
        "Move the CSS animation into a paused GSAP timeline registered on window.__timelines.",
      fixable: true,
    });
  }

  for (const match of html.matchAll(INLINE_SCRIPT)) {
    if (SCRIPT_SRC.test(match[1] ?? "")) continue;
    const body = match[2] ?? "";
    const atRisk = AT_RISK_TWEEN_PROPS.exec(body);
    const filterTween = atRisk ? null : AT_RISK_FILTER_TWEEN.exec(body);
    const found = atRisk ?? filterTween;
    if (!found) continue;
    const offset = (match.index ?? 0) + (match[0]?.indexOf(body) ?? 0) + found.index;
    add({
      code: "at_risk_timeline",
      message: atRisk
        ? `A GSAP tween animates ${atRisk[0].replace(/\s*:$/, "")}, which drawElementImage can drop mid-animation.`
        : "A GSAP tween animates a CSS filter (blur / drop-shadow), which drawElementImage cannot reproduce mid-animation.",
      fixHint:
        "Retarget that tween to x/y/scale/opacity (when the look allows) or pre-render the affected element so the animation is not a compositor-only property.",
      fixable: true,
      line: lineAt(html, offset),
      snippet: snippetAt(html, offset),
    });
    break;
  }

  return reasons;
}

function supersamplingReason(
  projectDir: string,
  entryPath: string,
  resolution: string | undefined,
): FastCaptureReason | null {
  if (!resolution || resolution === "auto" || !RESOLUTION_PRESET.test(resolution)) return null;
  const html = readOptional(entryPath);
  const root = COMPOSITION_ROOT.exec(html);
  if (!root) return null;
  const width = Number(DATA_WIDTH.exec(root[0])?.[1]);
  const height = Number(DATA_HEIGHT.exec(root[0])?.[1]);
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) return null;
  const output = resolution as CanvasResolution;
  const compatibility = checkOutputResolutionCompatibility({
    compositionWidth: width,
    compositionHeight: height,
    outputResolution: output,
    hdrRequested: false,
    alphaRequested: false,
  });
  if (!compatibility.ok) return null;
  const scale = CANVAS_DIMENSIONS[output].width / width;
  if (scale <= 1) return null;
  return {
    code: "supersampling",
    message: `Rendering at ${resolution} supersamples a ${width}×${height} composition, and drawElementImage captures at 1×.`,
    fixHint:
      "Choose Auto (or the composition's native size) to keep fast capture; a larger output always uses screenshot capture.",
    fixable: false,
  };
}

/**
 * Check a composition without launching Chrome. Returns an explicit `available`
 * value and every blocker the render pipeline would act on at compile/init.
 */
export function checkFastCaptureCompatibility(input: FastCaptureCheckInput): FastCaptureStatus {
  const entryFile = input.composition?.trim() || "index.html";
  const entryPath = resolveInside(input.projectDir, entryFile);
  const workerCount = workerCountForThisMachine();
  if (!entryPath || !existsSync(entryPath)) {
    return {
      available: false,
      canFix: false,
      workerCount,
      reasons: [
        {
          code: "missing_composition",
          message: `The composition ${entryFile} was not found.`,
          fixHint: "Pick an existing composition file.",
          fixable: false,
          file: entryFile,
        },
      ],
    };
  }

  const reasons: FastCaptureReason[] = [];
  const seen = new Set<string>();
  for (const absolute of collectCompositionFiles(input.projectDir, entryPath)) {
    const file = relative(input.projectDir, absolute).split("\\").join("/");
    for (const reason of inspectFile(readOptional(absolute), file, input.projectDir)) {
      const key = `${reason.code}\0${reason.file ?? ""}`;
      if (seen.has(key)) continue;
      seen.add(key);
      reasons.push(reason);
    }
  }
  const supersampling = supersamplingReason(input.projectDir, entryPath, input.resolution);
  if (supersampling) reasons.push(supersampling);

  return {
    available: reasons.length === 0,
    canFix: reasons.some((reason) => reason.fixable),
    workerCount,
    reasons,
  };
}
