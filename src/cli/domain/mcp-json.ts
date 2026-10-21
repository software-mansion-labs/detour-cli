import fs from "node:fs";
import path from "node:path";

export function dirExists(dir: string): boolean {
  try {
    return fs.statSync(dir).isDirectory();
  } catch {
    return false;
  }
}

export function readJsonObject(filePath: string): Record<string, unknown> {
  if (!fs.existsSync(filePath)) return {};
  try {
    const raw = JSON.parse(fs.readFileSync(filePath, "utf8")) as unknown;
    if (raw && typeof raw === "object" && !Array.isArray(raw)) {
      return raw as Record<string, unknown>;
    }
  } catch {
    // fall through
  }
  return {};
}

/**
 * Like readJsonObject, but refuses files that exist and are not plain JSON
 * objects (JSONC comments, trailing commas, …) so a write never clobbers them.
 */
export function readJsonObjectForWrite(filePath: string): Record<string, unknown> {
  if (!fs.existsSync(filePath)) return {};
  const content = fs.readFileSync(filePath, "utf8");
  if (!content.trim()) return {};
  let raw: unknown;
  try {
    raw = JSON.parse(content);
  } catch {
    throw new Error(
      `${filePath} is not plain JSON (comments or trailing commas?); add the detour-experiments server manually`
    );
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error(`${filePath} is not a JSON object; add the detour-experiments server manually`);
  }
  return raw as Record<string, unknown>;
}

export function writeJsonObject(filePath: string, obj: Record<string, unknown>): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, `${JSON.stringify(obj, null, 2)}\n`, "utf8");
}
