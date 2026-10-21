import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { CLI_KEY_ENV } from "../../config";
import { requireAppId, type ProjectConfig } from "./config";

/**
 * An App's keys in the user-level `~/.config/detour-experiments/credentials.json`, keyed by App ID.
 * The field names are the names in the file, which people read too.
 */
export type AppCredentials = {
  /** The CLI Key, for the CLI and MCP. Never shipped in the app. */
  cliApiKey?: string | undefined;
  /**
   * The App's Publishable Key, which the app uses as `EXPO_PUBLIC_DETOUR_API_KEY`. The CLI needs
   * it only to log App Events (`detour-experiments mock`).
   */
  detourApiKey?: string | undefined;
};

/** The names `whoami` gave the App at login, so a picker can show them offline. Older entries lack them. */
export type AppNames = {
  appName?: string | undefined;
  organizationName?: string | undefined;
};

/** One entry in the file: the App's keys and, when known, its names. */
export type StoredApp = AppCredentials & AppNames;

type CredentialsFile = Record<string, StoredApp>;

export function credentialsPath(): string {
  return path.join(os.homedir(), ".config", "detour-experiments", "credentials.json");
}

/** The file as it is on disk: App ID to whatever is stored under it. */
function readRawEntries(): Record<string, unknown> {
  const file = credentialsPath();
  if (!fs.existsSync(file)) return {};
  try {
    const parsed = JSON.parse(fs.readFileSync(file, "utf8")) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

const STORED_FIELDS = ["cliApiKey", "detourApiKey", "appName", "organizationName"] as const;

/** The fields an entry holds under the names above, and nothing else it may carry. */
function knownFields(entry: unknown): StoredApp {
  const stored = entry && typeof entry === "object" ? (entry as Record<string, unknown>) : {};
  const known: StoredApp = {};
  for (const field of STORED_FIELDS) {
    const value = stored[field];
    if (typeof value === "string" && value) known[field] = value;
  }
  return known;
}

/** Every App with a key in the file. An entry with no key under these names is not listed. */
export function readCredentialsFile(): CredentialsFile {
  const credentials: CredentialsFile = {};
  for (const [appId, entry] of Object.entries(readRawEntries())) {
    const known = knownFields(entry);
    if (known.cliApiKey || known.detourApiKey) credentials[appId] = known;
  }
  return credentials;
}

/**
 * Apps in the file with no key under the current names. The next save drops them, so `login`
 * names them first.
 */
export function unreadableCredentialApps(): string[] {
  const readable = readCredentialsFile();
  return Object.keys(readRawEntries()).filter((appId) => !(appId in readable)).sort();
}

/** The keys for an App. `DETOUR_CLI_KEY` overrides the stored CLI Key. */
export function getCredentials(appId: string | undefined): AppCredentials {
  const stored = appId ? readCredentialsFile()[appId] : undefined;
  const cliApiKey = process.env[CLI_KEY_ENV] || stored?.cliApiKey;
  const detourApiKey = stored?.detourApiKey;
  return {
    ...(cliApiKey ? { cliApiKey } : {}),
    ...(detourApiKey ? { detourApiKey } : {}),
  };
}

export function hasStoredCredentials(appId: string): boolean {
  return Boolean(readCredentialsFile()[appId]?.cliApiKey);
}

function writeCredentialsFile(credentials: CredentialsFile): string {
  const file = credentialsPath();
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  fs.writeFileSync(file, `${JSON.stringify(credentials, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
  fs.chmodSync(file, 0o600);
  return file;
}

/** Replaces an App's entry with its keys and names, readable by this user only. Returns the file path. */
export function saveCredentials(appId: string, entry: StoredApp): string {
  return writeCredentialsFile({ ...readCredentialsFile(), [appId]: knownFields(entry) });
}

/** Adds names to an App already in the file; an App with no entry is left out. */
export function saveAppNames(appId: string, names: AppNames): void {
  const credentials = readCredentialsFile();
  const stored = credentials[appId];
  if (!stored) return;
  writeCredentialsFile({ ...credentials, [appId]: knownFields({ ...stored, ...names }) });
}

/** "Org / App name (abcd1234…)", without "Org / " when it is unknown, else the bare App ID. */
export function appLabel(appId: string, names: AppNames = {}): string {
  if (!names.appName) return appId;
  const id = appId.length > 8 ? `${appId.slice(0, 8)}…` : appId;
  return `${names.organizationName ? `${names.organizationName} / ` : ""}${names.appName} (${id})`;
}

/** `appLabel` with the names stored for the App. */
export function storedAppLabel(appId: string): string {
  return appLabel(appId, readCredentialsFile()[appId]);
}

/** An App and its keys: what every dashboard call needs. */
export type AppAuth = AppCredentials & { appId: string };

/** The config's App with its stored keys. Refuses a config with no App, naming `appId`. */
export function authFor(config: ProjectConfig): AppAuth {
  const appId = requireAppId(config);
  return { appId, ...getCredentials(appId) };
}
