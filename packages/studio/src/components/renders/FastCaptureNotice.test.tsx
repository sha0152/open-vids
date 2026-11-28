// @vitest-environment happy-dom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { FastCaptureStatus } from "@hyperframes/studio-server";
import { FastCaptureNotice } from "./FastCaptureNotice";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

let root: Root | null = null;
let host: HTMLElement;

afterEach(() => {
  if (root) act(() => root?.unmount());
  root = null;
  document.body.innerHTML = "";
});

function render(props: Partial<Parameters<typeof FastCaptureNotice>[0]> = {}) {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  act(() => {
    root?.render(
      <FastCaptureNotice
        status={null}
        checking={false}
        error={false}
        supported
        onRecheck={vi.fn()}
        onFixWithAi={vi.fn()}
        {...props}
      />,
    );
  });
  return host;
}

const BLOCKED: FastCaptureStatus = {
  available: false,
  canFix: true,
  workerCount: 2,
  reasons: [
    {
      code: "requestAnimationFrame",
      message: "Raw requestAnimationFrame() runs on wall-clock time.",
      fixHint: "Use a GSAP timeline.",
      fixable: true,
      file: "index.html",
      line: 42,
    },
    {
      code: "three_d_transform",
      message: "A 3D context keeps drawElement on the slow path.",
      fixHint: "Flatten the effect.",
      fixable: true,
      file: "index.html",
      line: 50,
    },
    {
      code: "mix_blend_mode",
      message: "mix-blend-mode is not reproducible.",
      fixHint: "Pre-composite.",
      fixable: true,
      file: "index.html",
    },
    {
      code: "supersampling",
      message: "4K supersamples the composition.",
      fixHint: "Choose Auto.",
      fixable: false,
    },
  ],
};

describe("FastCaptureNotice", () => {
  it("shows the ready state with the worker count", () => {
    const view = render({
      status: { available: true, canFix: false, workerCount: 3, reasons: [] },
    });
    expect(view.textContent).toContain("Ready");
    expect(view.textContent).toContain("3 workers");
    expect(view.textContent).not.toContain("Fix with AI");
  });

  it("lists the first blockers, how many more there are, and offers the agent fix", () => {
    const onFix = vi.fn();
    const view = render({ status: BLOCKED, onFixWithAi: onFix });
    expect(view.textContent).toContain("index.html:42");
    expect(view.textContent).toContain("1 more blocker");
    const fix = Array.from(view.querySelectorAll("button")).find((button) =>
      button.textContent?.includes("Fix with AI"),
    );
    expect(fix).toBeDefined();
    act(() => void fix?.dispatchEvent(new MouseEvent("click", { bubbles: true })));
    expect(onFix).toHaveBeenCalledTimes(1);
  });

  it("hides the agent fix when no blocker is a source edit", () => {
    const view = render({
      status: {
        available: false,
        canFix: false,
        workerCount: 2,
        reasons: [BLOCKED.reasons[3]!],
      },
    });
    expect(view.textContent).not.toContain("Fix with AI");
    expect(view.textContent).toContain("Check again");
  });

  it("renders nothing against a server without the adapter", () => {
    expect(render({ supported: false }).textContent).toBe("");
  });

  it("keeps a retry available when the check fails", () => {
    const view = render({ error: true });
    expect(view.textContent).toContain("Could not check fast capture");
    expect(view.textContent).toContain("Check again");
  });
});
