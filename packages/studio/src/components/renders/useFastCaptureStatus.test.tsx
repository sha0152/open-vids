// @vitest-environment happy-dom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useFastCaptureStatus, type FastCaptureCheck } from "./useFastCaptureStatus";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

let root: Root | null = null;
let latest: FastCaptureCheck | null = null;

function Harness(props: {
  projectId: string;
  composition: string | null | undefined;
  resolution?: string;
  refreshKey?: number;
}) {
  latest = useFastCaptureStatus(
    props.projectId,
    props.composition,
    props.resolution,
    props.refreshKey ?? 0,
  );
  return null;
}

function mount(props: Parameters<typeof Harness>[0]) {
  const host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  act(() => {
    root?.render(<Harness {...props} />);
  });
}

const flush = () => act(async () => void (await new Promise((resolve) => setTimeout(resolve, 0))));

beforeEach(() => {
  latest = null;
});

afterEach(() => {
  if (root) act(() => root?.unmount());
  root = null;
  document.body.innerHTML = "";
  vi.unstubAllGlobals();
});

describe("useFastCaptureStatus", () => {
  it("passes the composition and resolution and publishes the answer", async () => {
    const body = { available: true, canFix: false, workerCount: 2, reasons: [] };
    const fetchMock = vi.fn(
      async (_input: RequestInfo | URL) => new Response(JSON.stringify(body), { status: 200 }),
    );
    vi.stubGlobal("fetch", fetchMock);
    mount({
      projectId: "demo",
      composition: "compositions/main.html",
      resolution: "landscape-1080p",
    });
    await flush();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url] = fetchMock.mock.calls[0]!;
    expect(String(url)).toContain("/api/projects/demo/fast-capture?");
    expect(String(url)).toContain("composition=compositions%2Fmain.html");
    expect(String(url)).toContain("resolution=landscape-1080p");
    expect(latest?.checking).toBe(false);
    expect(latest?.status?.available).toBe(true);
  });

  it("treats a 501 as an unsupported server, not an error", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("{}", { status: 501 })),
    );
    mount({ projectId: "demo", composition: "index.html" });
    await flush();
    expect(latest?.supported).toBe(false);
    expect(latest?.error).toBe(false);
  });

  it("sets the error flag when the request or body fails", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("not json", { status: 500 })),
    );
    mount({ projectId: "demo", composition: "index.html" });
    await flush();
    expect(latest?.error).toBe(true);
    expect(latest?.status).toBeNull();
  });

  it("does not fetch when no composition prop is supplied", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    mount({ projectId: "demo", composition: undefined });
    await flush();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("re-runs when the check is asked for again", async () => {
    const fetchMock = vi.fn(
      async () =>
        new Response(
          JSON.stringify({ available: true, canFix: false, workerCount: 2, reasons: [] }),
        ),
    );
    vi.stubGlobal("fetch", fetchMock);
    mount({ projectId: "demo", composition: "index.html" });
    await flush();
    act(() => latest?.recheck());
    await flush();
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});
