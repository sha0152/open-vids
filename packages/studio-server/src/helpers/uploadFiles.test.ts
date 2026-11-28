import { mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  DEFAULT_MAX_UPLOAD_BYTES,
  UploadTooLargeError,
  maxUploadBytes,
  publishUploadTemp,
  sweepUploadTemps,
  uploadTempPath,
  writeUploadToTemp,
  type UploadFileLike,
} from "./uploadFiles.js";

const roots: string[] = [];

function tempRoot(): string {
  const root = mkdtempSync(join(tmpdir(), "upload-files-"));
  roots.push(root);
  return root;
}

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
  vi.unstubAllEnvs();
});

function bytes(...chunks: string[]): Uint8Array[] {
  return chunks.map((chunk) => new TextEncoder().encode(chunk));
}

function source(chunks: Uint8Array[], { stream = true } = {}): UploadFileLike {
  return {
    name: "clip.mp4",
    size: chunks.reduce((total, chunk) => total + chunk.byteLength, 0),
    async arrayBuffer() {
      const out = new Uint8Array(chunks.reduce((total, chunk) => total + chunk.byteLength, 0));
      let offset = 0;
      for (const chunk of chunks) {
        out.set(chunk, offset);
        offset += chunk.byteLength;
      }
      return out.buffer;
    },
    ...(stream
      ? {
          stream() {
            return new ReadableStream<Uint8Array>({
              start(controller) {
                for (const chunk of chunks) controller.enqueue(chunk);
                controller.close();
              },
            });
          },
        }
      : {}),
  };
}

describe("maxUploadBytes", () => {
  it("defaults to no practical ceiling for long-form footage", () => {
    expect(DEFAULT_MAX_UPLOAD_BYTES).toBe(Number.MAX_SAFE_INTEGER);
    expect(maxUploadBytes()).toBe(DEFAULT_MAX_UPLOAD_BYTES);
  });

  it("reads the environment override and ignores unusable values", () => {
    vi.stubEnv("HYPERFRAMES_MAX_UPLOAD_BYTES", "2147483648");
    expect(maxUploadBytes()).toBe(2 * 1024 ** 3);
    vi.stubEnv("HYPERFRAMES_MAX_UPLOAD_BYTES", "nope");
    expect(maxUploadBytes()).toBe(DEFAULT_MAX_UPLOAD_BYTES);
    vi.stubEnv("HYPERFRAMES_MAX_UPLOAD_BYTES", "-1");
    expect(maxUploadBytes()).toBe(DEFAULT_MAX_UPLOAD_BYTES);
  });

  it("accepts the OPENVIDS_ alias", () => {
    vi.stubEnv("HYPERFRAMES_MAX_UPLOAD_BYTES", "");
    vi.stubEnv("OPENVIDS_MAX_UPLOAD_BYTES", "4096");
    expect(maxUploadBytes()).toBe(4096);
  });
});

describe("writeUploadToTemp", () => {
  it("streams the upload to disk", async () => {
    const root = tempRoot();
    const temp = join(root, "part.mp4");
    await writeUploadToTemp(source(bytes("hello ", "world")), temp, 1024);
    expect(readFileSync(temp, "utf8")).toBe("hello world");
  });

  it("falls back to arrayBuffer when the blob has no stream", async () => {
    const root = tempRoot();
    const temp = join(root, "part.mp4");
    await writeUploadToTemp(source(bytes("fallback"), { stream: false }), temp, 1024);
    expect(readFileSync(temp, "utf8")).toBe("fallback");
  });

  it("refuses a stream past the limit and leaves no staging file", async () => {
    const root = tempRoot();
    const temp = join(root, "part.mp4");
    await expect(
      writeUploadToTemp(source(bytes("12345", "67890")), temp, 8),
    ).rejects.toBeInstanceOf(UploadTooLargeError);
    expect(() => readFileSync(temp)).toThrow();
  });
});

describe("publishUploadTemp", () => {
  it("publishes without overwriting and removes the staging file", () => {
    const root = tempRoot();
    const temp = join(root, "part.mp4");
    const final = join(root, "clip.mp4");
    writeFileSync(temp, "new bytes");
    writeFileSync(final, "old bytes");

    expect(publishUploadTemp(temp, final)).toBe(false);
    expect(readFileSync(final, "utf8")).toBe("old bytes");

    rmSync(final);
    expect(publishUploadTemp(temp, final)).toBe(true);
    expect(readFileSync(final, "utf8")).toBe("new bytes");
    expect(() => readFileSync(temp)).toThrow();
  });
});

describe("upload staging", () => {
  it("keeps the extension and stays under the project's internal folder", () => {
    const root = tempRoot();
    const path = uploadTempPath(root, "interview.final.mp4");
    expect(path).toContain(join(".hyperframes", "upload-tmp"));
    expect(path.endsWith(".mp4")).toBe(true);
    // A dotfile has no extension to keep, so the staging name stays a plain hidden temp name.
    expect(basename(uploadTempPath(root, ".gitignore"))).toMatch(/^\.upload-[0-9a-f-]+$/);
  });

  it("sweeps only staging files a crash left behind", () => {
    const root = tempRoot();
    const fresh = uploadTempPath(root, "fresh.mp4");
    const stale = uploadTempPath(root, "stale.mp4");
    writeFileSync(fresh, "a");
    writeFileSync(stale, "b");
    const sixHoursAgo = Date.now() - 6 * 60 * 60 * 1000 - 1;

    sweepUploadTemps(root, Date.now());
    expect(readFileSync(fresh, "utf8")).toBe("a");
    expect(readFileSync(stale, "utf8")).toBe("b");

    utimesSync(stale, sixHoursAgo / 1000, sixHoursAgo / 1000);
    sweepUploadTemps(root);
    expect(readFileSync(fresh, "utf8")).toBe("a");
    expect(() => readFileSync(stale)).toThrow();
  });
});
