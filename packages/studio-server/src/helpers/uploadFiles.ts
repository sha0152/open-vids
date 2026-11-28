import { randomUUID } from "node:crypto";
import {
  closeSync,
  constants,
  copyFileSync,
  linkSync,
  mkdirSync,
  openSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";

/**
 * The largest single upload. Long-form footage (multi-hour 4K masters) is limited by free disk space, not by an
 * arbitrary app ceiling; the environment override can still set a smaller limit.
 */
export const DEFAULT_MAX_UPLOAD_BYTES = Number.MAX_SAFE_INTEGER;

/**
 * The largest single upload, in bytes. `HYPERFRAMES_MAX_UPLOAD_BYTES` (or the `OPENVIDS_` alias) raises or lowers it
 * without a rebuild; anything that is not a positive integer is ignored.
 */
export function maxUploadBytes(): number {
  for (const name of ["HYPERFRAMES_MAX_UPLOAD_BYTES", "OPENVIDS_MAX_UPLOAD_BYTES"]) {
    const raw = process.env[name]?.trim();
    if (!raw) continue;
    const value = Number(raw);
    if (Number.isSafeInteger(value) && value > 0) return value;
  }
  return DEFAULT_MAX_UPLOAD_BYTES;
}

export class UploadTooLargeError extends Error {
  constructor() {
    super("upload is larger than the configured limit");
    this.name = "UploadTooLargeError";
  }
}

/** The blob-like value a multipart field carries (a `File` in Bun, Node and the browser). */
export interface UploadFileLike {
  readonly name: string;
  readonly size: number;
  arrayBuffer(): Promise<ArrayBuffer>;
  stream?(): ReadableStream<Uint8Array>;
}

function errorCode(error: unknown): string | undefined {
  if (typeof error !== "object" || error === null || !("code" in error)) return undefined;
  return typeof error.code === "string" ? error.code : undefined;
}

/**
 * Write chunks to `tempPath`; once the bytes pass `limit` nothing more is written, the rest is drained and the call
 * throws. The partial file is removed on failure.
 */
async function writeChunksToTemp(
  chunks: AsyncIterable<Uint8Array>,
  tempPath: string,
  limit: number,
): Promise<void> {
  const fd = openSync(tempPath, "wx", 0o600);
  let written = 0;
  let tooLarge = false;
  let failed = false;
  try {
    // Drain past the limit instead of leaving the stream early: the multipart parser only finishes when its
    // part is read to the end, and a destroyed part stalls the whole request.
    for await (const chunk of chunks) {
      if (!chunk || chunk.byteLength === 0) continue;
      if (tooLarge) continue;
      written += chunk.byteLength;
      if (written > limit) {
        tooLarge = true;
        continue;
      }
      writeFileSync(fd, chunk);
    }
    if (tooLarge) throw new UploadTooLargeError();
  } catch (error) {
    failed = true;
    throw error;
  } finally {
    closeSync(fd);
    if (failed) rmSync(tempPath, { force: true });
  }
}

/**
 * Write one upload to `tempPath` in a stream, so a multi-gigabyte video never has to sit in memory. Throws
 * {@link UploadTooLargeError} when the bytes pass `limit` (the request body limit normally catches it first).
 */
export async function writeUploadToTemp(
  source: UploadFileLike,
  tempPath: string,
  limit: number,
): Promise<void> {
  const stream = source.stream?.();
  if (!stream) {
    const buffer = Buffer.from(await source.arrayBuffer());
    if (buffer.byteLength > limit) throw new UploadTooLargeError();
    const fd = openSync(tempPath, "wx", 0o600);
    let failed = false;
    try {
      writeFileSync(fd, buffer);
    } catch (error) {
      failed = true;
      throw error;
    } finally {
      closeSync(fd);
      if (failed) rmSync(tempPath, { force: true });
    }
    return;
  }
  const reader = stream.getReader();
  async function* chunks(): AsyncGenerator<Uint8Array> {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) yield value;
    }
  }
  try {
    await writeChunksToTemp(chunks(), tempPath, limit);
  } catch (error) {
    await reader.cancel().catch(() => {});
    throw error;
  } finally {
    reader.releaseLock();
  }
}

/** Write a Node readable (a busboy file part) to `tempPath` without buffering it in memory. */
export async function writeNodeStreamToTemp(
  stream: AsyncIterable<Uint8Array>,
  tempPath: string,
  limit: number,
): Promise<void> {
  await writeChunksToTemp(stream, tempPath, limit);
}

/**
 * Move a staged upload to its final path without ever replacing a file that already exists. A hard link is atomic and
 * needs no second copy; filesystems without hard links fall back to an exclusive copy.
 */
export function publishUploadTemp(tempPath: string, finalPath: string): boolean {
  try {
    linkSync(tempPath, finalPath);
  } catch (error) {
    if (errorCode(error) === "EEXIST") return false;
    try {
      copyFileSync(tempPath, finalPath, constants.COPYFILE_EXCL);
    } catch (copyError) {
      if (errorCode(copyError) === "EEXIST") return false;
      throw copyError;
    }
  }
  try {
    rmSync(tempPath, { force: true });
  } catch {
    // The final file is published; a temp the sweep cannot remove is only wasted space.
  }
  return true;
}

/** Uploads are staged here: inside the project (same filesystem, so the link is cheap) but out of the file tree. */
function uploadTempDir(projectDir: string): string {
  const dir = join(projectDir, ".hyperframes", "upload-tmp");
  mkdirSync(dir, { recursive: true });
  return dir;
}

/** A staging path that keeps the file's extension, which the media check needs to know what to probe. */
export function uploadTempPath(projectDir: string, fileName: string): string {
  const dot = fileName.lastIndexOf(".");
  const ext = dot > 0 ? fileName.slice(dot) : "";
  return join(uploadTempDir(projectDir), `.upload-${randomUUID()}${ext}`);
}

const STALE_UPLOAD_TEMP_MS = 6 * 60 * 60 * 1000;

/** Remove staging files a crash left behind. An upload still running is younger than the threshold. */
export function sweepUploadTemps(projectDir: string, now = Date.now()): void {
  const dir = join(projectDir, ".hyperframes", "upload-tmp");
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return;
  }
  for (const name of names) {
    const path = join(dir, name);
    try {
      if (now - statSync(path).mtimeMs >= STALE_UPLOAD_TEMP_MS) rmSync(path, { force: true });
    } catch {
      // Raced with another upload or already gone.
    }
  }
}
