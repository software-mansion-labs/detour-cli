import crypto from "node:crypto";
import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";

const run = promisify(execFile);

const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

export function isPng(bytes: Buffer): boolean {
  return bytes.subarray(0, PNG_MAGIC.length).equals(PNG_MAGIC);
}

export function sha256(bytes: Buffer): string {
  return crypto.createHash("sha256").update(bytes).digest("hex");
}

/** IHDR is always the first chunk, so width/height sit at a fixed offset. */
export function pngSize(bytes: Buffer): { width: number; height: number } {
  if (!isPng(bytes) || bytes.length < 24) {
    throw new Error("Not a PNG");
  }
  return { width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20) };
}

/**
 * Uses `sips`, which ships with macOS, so downscaling costs no install.
 * Elsewhere the original is kept and the upload size cap does the rest.
 */
export async function downscalePng(bytes: Buffer, maxEdge = 900): Promise<Buffer> {
  const { width, height } = pngSize(bytes);
  if (Math.max(width, height) <= maxEdge) return bytes;
  if (process.platform !== "darwin") return bytes;

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "detour-experiments-shot-"));
  const file = path.join(dir, "shot.png");
  try {
    fs.writeFileSync(file, bytes);
    await run("sips", ["-Z", String(maxEdge), file], { timeout: 30_000 });
    const resized = fs.readFileSync(file);
    return isPng(resized) && resized.length > 0 ? resized : bytes;
  } catch {
    return bytes;
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
