import fs from "node:fs";
import path from "node:path";
import type { ExecFn } from "../../../mcp/device";
import type { DoctorCheck } from "../doctor";

export type ProjectKind = "expo" | "react-native" | "flutter" | "ios" | "android" | "unknown";

export type IosIdentity = {
  bundleId?: string;
  teamId?: string;
  /** Entries as written, e.g. `applinks:acme.godetour.link?mode=developer`. */
  associatedDomains: string[];
  /** The file each value was read from, relative to the project. */
  sources: { bundleId?: string; teamId?: string; associatedDomains?: string };
};

export type IntentFilterData = {
  scheme?: string;
  host?: string;
  path?: string;
  pathPrefix?: string;
  pathPattern?: string;
};

export type IntentFilter = {
  autoVerify: boolean;
  actions: string[];
  categories: string[];
  data: IntentFilterData[];
};

export type AndroidIdentity = {
  packageName?: string;
  intentFilters: IntentFilter[];
  minSdk?: number;
  /** The Gradle project root (`android/` in React Native, the project itself in native Android). */
  gradleDir?: string;
  sources: { packageName?: string; intentFilters?: string; minSdk?: string };
};

export type AppProject = {
  kind: ProjectKind;
  dir: string;
  ios?: IosIdentity;
  android?: AndroidIdentity;
  /** Whether a Detour SDK is a dependency, and of which kind. */
  sdk?: string;
  /** Env files holding `EXPO_PUBLIC_DETOUR_*`, React Native only. */
  detourEnv: { appId: boolean; apiKey: boolean; files: string[] };
  checks: DoctorCheck[];
};

const SKIP_DIRS = new Set(["node_modules", "Pods", "build", ".git", "DerivedData", ".gradle", ".expo", "dist"]);

function readText(file: string): string | undefined {
  try {
    return fs.readFileSync(file, "utf8");
  } catch {
    return undefined;
  }
}

function readJsonFile(file: string): unknown {
  const text = readText(file);
  if (text === undefined) return undefined;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

function asStringValue(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function asList(value: unknown): unknown[] {
  if (value === undefined || value === null) return [];
  return Array.isArray(value) ? value : [value];
}

/** Files under `dir` whose name passes `match`, at most `depth` levels down, skipping build output. */
export function findFiles(dir: string, match: (name: string) => boolean, depth = 4): string[] {
  const found: string[] = [];
  const walk = (current: string, level: number) => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(current, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) {
        if (!SKIP_DIRS.has(entry.name) && level < depth) walk(full, level + 1);
      } else if (match(entry.name)) {
        found.push(full);
      }
    }
  };
  walk(dir, 0);
  return found.sort();
}

function packageDeps(dir: string): Record<string, unknown> {
  const pkg = asRecord(readJsonFile(path.join(dir, "package.json")));
  return { ...asRecord(pkg?.["dependencies"]), ...asRecord(pkg?.["devDependencies"]) };
}

export function detectKind(dir: string): ProjectKind {
  const deps = packageDeps(dir);
  const has = (name: string) => fs.existsSync(path.join(dir, name));
  if (has("pubspec.yaml")) return "flutter";
  if ("expo" in deps && (has("app.json") || ["js", "ts", "mjs", "cjs"].some((ext) => has(`app.config.${ext}`)))) {
    return "expo";
  }
  if ("react-native" in deps) return "react-native";
  if (findFiles(dir, (name) => name.endsWith(".pbxproj"), 2).length > 0) return "ios";
  if (has("settings.gradle") || has("settings.gradle.kts")) return "android";
  return "unknown";
}

/** `com.apple.developer.associated-domains` from an `.entitlements` plist. */
export function parseEntitlementsDomains(plist: string): string[] {
  const match = /<key>\s*com\.apple\.developer\.associated-domains\s*<\/key>\s*<array>([\s\S]*?)<\/array>/.exec(plist);
  if (!match?.[1]) return [];
  return [...match[1].matchAll(/<string>\s*([^<]*?)\s*<\/string>/g)].map((m) => m[1] ?? "").filter(Boolean);
}

/** Literal build settings from `project.pbxproj`; values with `$(…)` are left out. */
function pbxValues(pbx: string, key: string): string[] {
  const values = [...pbx.matchAll(new RegExp(`\\b${key}\\s*=\\s*"?([^";\\n]+?)"?\\s*;`, "g"))].map((m) => (m[1] ?? "").trim());
  return [...new Set(values.filter((value) => value && !value.includes("$(")))];
}

/** The app target's bundle ID: extensions and test targets extend it, so the shortest literal wins. */
export function pickBundleId(ids: string[]): string | undefined {
  const candidates = ids.filter((id) => !/tests$/i.test(id));
  return candidates.sort((a, b) => a.length - b.length)[0];
}

function rel(dir: string, file: string): string {
  return path.relative(dir, file) || path.basename(file);
}

/** Reads the iOS identity from an Xcode project under `iosDir`. */
export function readNativeIos(dir: string, iosDir: string): IosIdentity | undefined {
  const pbxFiles = findFiles(iosDir, (name) => name === "project.pbxproj", 3).filter((file) => !file.includes("/Pods/"));
  if (pbxFiles.length === 0) return undefined;
  const pbxFile = pbxFiles[0]!;
  const pbx = readText(pbxFile) ?? "";
  const identity: IosIdentity = { associatedDomains: [], sources: {} };

  const bundleId = pickBundleId(pbxValues(pbx, "PRODUCT_BUNDLE_IDENTIFIER"));
  if (bundleId) {
    identity.bundleId = bundleId;
    identity.sources.bundleId = rel(dir, pbxFile);
  }
  const teamId = pbxValues(pbx, "DEVELOPMENT_TEAM")[0];
  if (teamId) {
    identity.teamId = teamId;
    identity.sources.teamId = rel(dir, pbxFile);
  }

  const referenced = pbxValues(pbx, "CODE_SIGN_ENTITLEMENTS").map((entry) => path.join(path.dirname(path.dirname(pbxFile)), entry));
  const entitlements = [
    ...referenced.filter((file) => fs.existsSync(file)),
    ...findFiles(iosDir, (name) => name.endsWith(".entitlements"), 3),
  ];
  for (const file of entitlements) {
    const domains = parseEntitlementsDomains(readText(file) ?? "");
    if (domains.length > 0) {
      identity.associatedDomains = domains;
      identity.sources.associatedDomains = rel(dir, file);
      break;
    }
  }
  return identity;
}

function xmlAttr(tag: string, name: string): string | undefined {
  const match = new RegExp(`${name.replace(":", "\\:")}\\s*=\\s*"([^"]*)"`).exec(tag);
  return match?.[1];
}

/** Every `<intent-filter>` in an `AndroidManifest.xml`. */
export function parseManifestIntentFilters(manifest: string): IntentFilter[] {
  const withoutComments = manifest.replace(/<!--[\s\S]*?-->/g, "");
  return [...withoutComments.matchAll(/<intent-filter\b([^>]*)>([\s\S]*?)<\/intent-filter>/g)].map((match) => {
    const open = match[1] ?? "";
    const body = match[2] ?? "";
    const tags = (name: string) => [...body.matchAll(new RegExp(`<${name}\\b[^>]*>`, "g"))].map((m) => m[0]);
    const data = tags("data").map((tag) => {
      const entry: IntentFilterData = {};
      for (const key of ["scheme", "host", "path", "pathPrefix", "pathPattern"] as const) {
        const value = xmlAttr(tag, `android:${key}`);
        if (value !== undefined) entry[key] = value;
      }
      return entry;
    });
    return {
      autoVerify: xmlAttr(open, "android:autoVerify") === "true",
      actions: tags("action").map((tag) => xmlAttr(tag, "android:name") ?? "").filter(Boolean),
      categories: tags("category").map((tag) => xmlAttr(tag, "android:name") ?? "").filter(Boolean),
      data,
    };
  });
}

/** `applicationId` and `minSdk` from a module's `build.gradle` or `build.gradle.kts`. */
export function parseGradle(gradle: string): { applicationId?: string; minSdk?: number } {
  const result: { applicationId?: string; minSdk?: number } = {};
  const applicationId = /\bapplicationId\s*(?:=\s*)?["']([^"']+)["']/.exec(gradle)?.[1];
  if (applicationId) result.applicationId = applicationId;
  const minSdk = /\bminSdk(?:Version)?\s*(?:=\s*)?(\d+)/.exec(gradle)?.[1];
  if (minSdk) result.minSdk = Number(minSdk);
  return result;
}

/** Reads the Android identity from a Gradle project rooted at `gradleDir`. */
export function readNativeAndroid(dir: string, gradleDir: string): AndroidIdentity | undefined {
  const manifests = [
    path.join(gradleDir, "app", "src", "main", "AndroidManifest.xml"),
    ...findFiles(gradleDir, (name) => name === "AndroidManifest.xml", 5).filter((file) => file.includes(`${path.sep}src${path.sep}main${path.sep}`)),
  ].filter((file) => fs.existsSync(file));
  const gradleFiles = ["build.gradle", "build.gradle.kts"].map((name) => path.join(gradleDir, "app", name)).filter((file) => fs.existsSync(file));
  if (manifests.length === 0 && gradleFiles.length === 0) return undefined;

  const identity: AndroidIdentity = { intentFilters: [], gradleDir, sources: {} };
  const manifest = manifests[0];
  if (manifest) {
    identity.intentFilters = parseManifestIntentFilters(readText(manifest) ?? "");
    identity.sources.intentFilters = rel(dir, manifest);
    const packageAttr = xmlAttr(/<manifest\b[^>]*>/.exec(readText(manifest) ?? "")?.[0] ?? "", "package");
    if (packageAttr) {
      identity.packageName = packageAttr;
      identity.sources.packageName = rel(dir, manifest);
    }
  }
  const gradleFile = gradleFiles[0];
  if (gradleFile) {
    const gradle = parseGradle(readText(gradleFile) ?? "");
    if (gradle.applicationId) {
      identity.packageName = gradle.applicationId;
      identity.sources.packageName = rel(dir, gradleFile);
    }
    const rootGradle = ["build.gradle", "build.gradle.kts"].map((name) => readText(path.join(gradleDir, name)) ?? "").join("\n");
    const minSdk = gradle.minSdk ?? parseGradle(rootGradle).minSdk;
    if (minSdk) {
      identity.minSdk = minSdk;
      identity.sources.minSdk = rel(dir, gradleFile);
    }
  }
  return identity;
}

/** An Expo `android.intentFilters` entry, in manifest terms. */
export function expoIntentFilter(entry: unknown): IntentFilter {
  const record = asRecord(entry) ?? {};
  return {
    autoVerify: record["autoVerify"] === true,
    actions: asList(record["action"]).map((value) => (String(value).includes(".") ? String(value) : `android.intent.action.${String(value)}`)),
    categories: asList(record["category"]).map((value) => (String(value).includes(".") ? String(value) : `android.intent.category.${String(value)}`)),
    data: asList(record["data"]).map((value) => {
      const data = asRecord(value) ?? {};
      const entry: IntentFilterData = {};
      for (const key of ["scheme", "host", "path", "pathPrefix", "pathPattern"] as const) {
        const field = asStringValue(data[key]);
        if (field) entry[key] = field;
      }
      return entry;
    }),
  };
}

/** Every `appleTeamId` anywhere in `eas.json`, e.g. under `submit.production.ios`. */
function easTeamId(dir: string): string | undefined {
  const found: string[] = [];
  const walk = (value: unknown) => {
    const record = asRecord(value);
    if (!record) return;
    for (const [key, child] of Object.entries(record)) {
      if (key === "appleTeamId" && typeof child === "string") found.push(child);
      else walk(child);
    }
  };
  walk(readJsonFile(path.join(dir, "eas.json")));
  return found[0];
}

/** The public Expo config: `app.json`, or `expo config` when the config is code. */
async function readExpoConfig(
  dir: string,
  exec: ExecFn | undefined
): Promise<{ config: Record<string, unknown>; source: string; dynamic: boolean } | undefined> {
  const dynamicFile = ["ts", "js", "mjs", "cjs"].map((ext) => `app.config.${ext}`).find((name) => fs.existsSync(path.join(dir, name)));
  if (dynamicFile && exec && fs.existsSync(path.join(dir, "node_modules", "expo"))) {
    try {
      const { stdout } = await exec("npx", ["--no-install", "expo", "config", "--json", "--type", "public"], { timeout: 60_000, cwd: dir });
      const parsed = asRecord(JSON.parse(String(stdout)));
      const config = asRecord(parsed?.["exp"]) ?? parsed;
      if (config) return { config, source: dynamicFile, dynamic: false };
    } catch {
      // Falls back to app.json below.
    }
  }
  const appJson = asRecord(readJsonFile(path.join(dir, "app.json")));
  if (appJson) return { config: asRecord(appJson["expo"]) ?? appJson, source: "app.json", dynamic: Boolean(dynamicFile) };
  return undefined;
}

function readExpo(dir: string, config: Record<string, unknown>, source: string): { ios: IosIdentity; android: AndroidIdentity } {
  const ios = asRecord(config["ios"]) ?? {};
  const android = asRecord(config["android"]) ?? {};
  const iosIdentity: IosIdentity = {
    associatedDomains: asList(ios["associatedDomains"]).map(String),
    sources: { associatedDomains: source },
  };
  const bundleId = asStringValue(ios["bundleIdentifier"]);
  if (bundleId) {
    iosIdentity.bundleId = bundleId;
    iosIdentity.sources.bundleId = source;
  }
  const teamId = asStringValue(ios["appleTeamId"]) ?? easTeamId(dir);
  if (teamId) {
    iosIdentity.teamId = teamId;
    iosIdentity.sources.teamId = asStringValue(ios["appleTeamId"]) ? source : "eas.json";
  }
  const androidIdentity: AndroidIdentity = {
    intentFilters: asList(android["intentFilters"]).map(expoIntentFilter),
    sources: { intentFilters: source },
  };
  const packageName = asStringValue(android["package"]);
  if (packageName) {
    androidIdentity.packageName = packageName;
    androidIdentity.sources.packageName = source;
  }
  const gradleDir = path.join(dir, "android");
  if (fs.existsSync(gradleDir)) androidIdentity.gradleDir = gradleDir;
  return { ios: iosIdentity, android: androidIdentity };
}

/** Which Detour SDK the project depends on, if any. */
function detectSdk(dir: string, kind: ProjectKind): string | undefined {
  const deps = packageDeps(dir);
  if ("@swmansion/react-native-detour" in deps) return "@swmansion/react-native-detour";
  const manifests = [
    "pubspec.yaml",
    "Podfile",
    "Package.swift",
    ...findFiles(dir, (name) => /^build\.gradle(\.kts)?$/.test(name) || name === "project.pbxproj" || name === "Package.resolved", 4).map((file) => path.relative(dir, file)),
  ];
  if (kind === "expo" || kind === "react-native") return undefined;
  for (const name of manifests) {
    const text = readText(path.join(dir, name));
    const hit = text && /(android-detour|ios-detour|detour[_-]flutter|com\.swmansion\.detour|swmansion\/detour)/i.exec(text);
    if (hit) return hit[1];
  }
  return undefined;
}

function readDetourEnv(dir: string): AppProject["detourEnv"] {
  const files = (fs.existsSync(dir) ? fs.readdirSync(dir) : []).filter((name) => /^\.env(\..+)?$/.test(name) && !name.endsWith(".example"));
  const env = { appId: false, apiKey: false, files: [] as string[] };
  for (const name of files) {
    const text = readText(path.join(dir, name)) ?? "";
    const appId = /^\s*EXPO_PUBLIC_DETOUR_APP_ID\s*=\s*\S+/m.test(text);
    const apiKey = /^\s*EXPO_PUBLIC_DETOUR_API_KEY\s*=\s*\S+/m.test(text);
    if (appId || apiKey) env.files.push(name);
    env.appId ||= appId;
    env.apiKey ||= apiKey;
  }
  return env;
}

/** Reads what the CLI can learn about the app's links from its files. It reports; it never edits. */
export async function readProject(dir: string, opts: { exec?: ExecFn } = {}): Promise<AppProject> {
  const kind = detectKind(dir);
  const project: AppProject = { kind, dir, detourEnv: readDetourEnv(dir), checks: [] };

  if (kind === "expo") {
    const expo = await readExpoConfig(dir, opts.exec);
    if (expo) {
      Object.assign(project, readExpo(dir, expo.config, expo.source));
      if (expo.dynamic) {
        project.checks.push({
          id: "expo-config-dynamic",
          level: "warn",
          message: "app.config.* could not be evaluated, so only app.json was read.",
          fix: "Install dependencies (so `npx expo config` runs), or check the values in app.config.* by hand.",
        });
      }
    }
  } else if (kind === "react-native" || kind === "flutter") {
    const ios = readNativeIos(dir, path.join(dir, "ios"));
    const android = readNativeAndroid(dir, path.join(dir, "android"));
    if (ios) project.ios = ios;
    if (android) project.android = android;
  } else if (kind === "ios") {
    const ios = readNativeIos(dir, dir);
    if (ios) project.ios = ios;
  } else if (kind === "android") {
    const android = readNativeAndroid(dir, dir);
    if (android) project.android = android;
  }

  const sdk = detectSdk(dir, kind);
  if (sdk) project.sdk = sdk;
  return project;
}

/** An `applinks:` entry's host, and whether it carries a port or `?mode=developer`. */
export function parseAssociatedDomain(entry: string): { service: string; host: string; port?: string; mode?: string } {
  const [service = "", rest = ""] = entry.split(/:(.*)/s);
  const [hostPort = "", query = ""] = rest.split("?");
  const [host = "", port] = hostPort.split(":");
  const mode = /(?:^|&)mode=([^&]+)/.exec(query)?.[1];
  return { service, host: host.toLowerCase(), ...(port ? { port } : {}), ...(mode ? { mode } : {}) };
}

/** A filter Android verifies: VIEW, BROWSABLE and DEFAULT, with an http(s) scheme. */
export function isWebLinkFilter(filter: IntentFilter): boolean {
  return (
    filter.actions.includes("android.intent.action.VIEW") &&
    filter.categories.includes("android.intent.category.BROWSABLE") &&
    filter.categories.includes("android.intent.category.DEFAULT") &&
    filter.data.some((data) => data.scheme === "https" || data.scheme === "http")
  );
}

/** The hosts of a project's web-link intent filters. */
export function androidHosts(identity: AndroidIdentity): string[] {
  const hosts = identity.intentFilters.filter(isWebLinkFilter).flatMap((filter) => filter.data.map((data) => data.host?.toLowerCase()).filter((host): host is string => Boolean(host)));
  return [...new Set(hosts)];
}

/** The hosts of a project's `applinks:` entries. */
export function iosHosts(identity: IosIdentity): string[] {
  return [
    ...new Set(
      identity.associatedDomains
        .map(parseAssociatedDomain)
        .filter((entry) => entry.service === "applinks" && entry.host)
        .map((entry) => entry.host)
    ),
  ];
}
