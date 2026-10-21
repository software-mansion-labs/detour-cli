import fs from "node:fs";
import path from "node:path";
import { APP_ID_ENV, PUBLISHABLE_KEY_ENV } from "../../config";

/** The `.env*` files an Expo app loads, by its development precedence, then the production ones. */
const ENV_FILES = [".env.development.local", ".env.local", ".env.development", ".env", ".env.production.local", ".env.production"];

/** A variable's value and the file, relative to the app, that set it. */
export type EnvValue = { value: string; file: string };

export type AppEnv = { appId?: EnvValue; apiKey?: EnvValue };

/** `name`'s value in one dotenv file's text, its last line winning as in dotenv; empty counts as unset. */
function valueIn(text: string, name: string): string | undefined {
  let value: string | undefined;
  for (const line of text.split(/\r?\n/)) {
    const match = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(line);
    if (match?.[1] !== name) continue;
    const raw = match[2]!.trim();
    const quoted = /^(["'])(.*?)\1/.exec(raw);
    value = quoted ? quoted[2]! : raw.replace(/\s+#.*$/, "").trim();
  }
  return value || undefined;
}

function envValue(dir: string, name: string): EnvValue | undefined {
  for (const file of ENV_FILES) {
    let text: string;
    try {
      text = fs.readFileSync(path.join(dir, file), "utf8");
    } catch {
      continue;
    }
    const value = valueIn(text, name);
    if (value) return { value, file };
  }
  return undefined;
}

/** The App ID and Publishable Key the Expo app in `dir` reads from its `.env*` files. */
export function readAppEnv(dir: string): AppEnv {
  const appId = envValue(dir, APP_ID_ENV);
  const apiKey = envValue(dir, PUBLISHABLE_KEY_ENV);
  return { ...(appId ? { appId } : {}), ...(apiKey ? { apiKey } : {}) };
}
