import { createWriteStream } from "node:fs";
import { mkdir, rename, rm } from "node:fs/promises";
import { dirname } from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { METADATA_TIMEOUT_MS, USER_AGENT } from "./constants.js";

export class HttpError extends Error {
  constructor(
    message: string,
    readonly url: string,
    readonly status?: number,
  ) {
    super(message);
    this.name = "HttpError";
  }
}

async function request(url: string, timeoutMs: number): Promise<Response> {
  let res: Response;
  try {
    res = await globalThis.fetch(url, {
      headers: { "user-agent": USER_AGENT },
      signal: AbortSignal.timeout(timeoutMs),
      redirect: "follow",
    });
  } catch (err) {
    throw new HttpError(`Request to ${url} failed: ${(err as Error).message}`, url);
  }
  if (!res.ok) {
    throw new HttpError(`Request to ${url} failed with HTTP ${res.status}`, url, res.status);
  }
  return res;
}

export async function fetchJson(url: string, timeoutMs = METADATA_TIMEOUT_MS): Promise<unknown> {
  const res = await request(url, timeoutMs);
  const text = await res.text();
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new HttpError(`Response from ${url} is not valid JSON`, url, res.status);
  }
}

export async function fetchText(url: string, timeoutMs = METADATA_TIMEOUT_MS): Promise<string> {
  const res = await request(url, timeoutMs);
  return res.text();
}

export type ProgressFn = (received: number, total: number | undefined) => void;

/**
 * Stream a file to disk. Writes to `<dest>.part` first and renames on success,
 * so an interrupted download never leaves a truncated archive behind.
 * If the server sends Content-Length, the received size is verified against it.
 */
export async function downloadFile(
  url: string,
  dest: string,
  opts: { timeoutMs?: number; onProgress?: ProgressFn } = {},
): Promise<{ bytes: number }> {
  const res = await request(url, opts.timeoutMs ?? 30 * 60_000);
  if (!res.body) throw new HttpError(`Empty response body from ${url}`, url, res.status);

  const lengthHeader = res.headers.get("content-length");
  const total = lengthHeader ? Number(lengthHeader) : undefined;
  let received = 0;

  await mkdir(dirname(dest), { recursive: true });
  const partPath = `${dest}.part`;
  const counter = new Transform({
    transform(chunk: Buffer, _enc, cb) {
      received += chunk.length;
      opts.onProgress?.(received, total);
      cb(null, chunk);
    },
  });

  try {
    await pipeline(
      Readable.fromWeb(res.body as import("node:stream/web").ReadableStream<Uint8Array>),
      counter,
      createWriteStream(partPath),
    );
    if (total !== undefined && Number.isFinite(total) && received !== total) {
      throw new HttpError(`Download of ${url} is incomplete: got ${received} of ${total} bytes`, url, res.status);
    }
    await rename(partPath, dest);
  } catch (err) {
    await rm(partPath, { force: true });
    throw err;
  }
  return { bytes: received };
}
