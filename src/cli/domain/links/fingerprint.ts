import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { ExecFn } from "../../../mcp/device";
import type { DoctorCheck } from "../doctor";
import type { AppProject } from "./project";

export type FingerprintSourceKind = "project-debug-keystore" | "home-debug-keystore" | "gradle-signing-report" | "keystore" | "apk";

export type FingerprintSource = { kind: FingerprintSourceKind; path?: string; variant?: string; alias?: string };

/** The dashboard's two Android fields: Debug Certificates, and the one Production certificate. */
export type DashboardCertificateField = "debug_certificates" | "production_certificate";

/** One SHA-256, with every place it was found. Two sources can share a key, so they share an entry. */
export type Fingerprint = {
  sha256: string;
  dashboardField: DashboardCertificateField;
  signs: string[];
  sources: FingerprintSource[];
};

/** A key the CLI cannot read locally, and where its fingerprint is shown instead. */
export type RemoteKey = { kind: "eas" | "play-app-signing"; signs: string[]; where: string };

export type FingerprintReport = {
  fingerprints: Fingerprint[];
  remote: RemoteKey[];
  checks: DoctorCheck[];
};

/** 32 octets as uppercase hex joined by colons, the format the dashboard and `assetlinks.json` use. */
export function normalizeSha256(raw: string): string | null {
  const hex = raw.replace(/[^0-9a-f]/gi, "");
  if (hex.length !== 64) return null;
  return (hex.toUpperCase().match(/.{2}/g) ?? []).join(":");
}

/** Every `SHA256:` line in `keytool -list -v` or `keytool -printcert` output. */
export function parseKeytool(stdout: string): { alias?: string; sha256: string }[] {
  const found: { alias?: string; sha256: string }[] = [];
  let alias: string | undefined;
  for (const line of stdout.split("\n")) {
    const aliasMatch = /^Alias name:\s*(.+)$/.exec(line.trim());
    if (aliasMatch?.[1]) alias = aliasMatch[1].trim();
    const shaMatch = /^SHA-?256:\s*([0-9A-Fa-f:]+)\s*$/.exec(line.trim());
    const sha256 = shaMatch?.[1] ? normalizeSha256(shaMatch[1]) : null;
    if (sha256) found.push({ ...(alias ? { alias } : {}), sha256 });
  }
  return found;
}

/** One `Variant:` block of `./gradlew signingReport` per entry; blocks with `Config: none` are skipped. */
export function parseSigningReport(stdout: string): { module?: string; variant: string; store?: string; alias?: string; sha256: string }[] {
  const found: { module?: string; variant: string; store?: string; alias?: string; sha256: string }[] = [];
  let module: string | undefined;
  let current: { variant?: string; store?: string; alias?: string } = {};
  for (const raw of stdout.split("\n")) {
    const line = raw.trim();
    const task = /^> Task :(.+):signingReport$/.exec(line);
    if (task?.[1]) module = task[1];
    const field = /^(Variant|Store|Alias|SHA-256|SHA256):\s*(.*)$/.exec(line);
    if (!field) continue;
    const [, key, value = ""] = field;
    if (key === "Variant") current = { variant: value.trim() };
    else if (key === "Store") current.store = value.trim();
    else if (key === "Alias") current.alias = value.trim();
    else {
      const sha256 = normalizeSha256(value);
      if (sha256 && current.variant) {
        found.push({
          ...(module ? { module } : {}),
          variant: current.variant,
          ...(current.store ? { store: current.store } : {}),
          ...(current.alias ? { alias: current.alias } : {}),
          sha256,
        });
      }
    }
  }
  return found;
}

/** `Signer #n certificate SHA-256 digest:` lines from `apksigner verify --print-certs`. */
export function parseApksigner(stdout: string): string[] {
  return [...stdout.matchAll(/certificate SHA-256 digest:\s*([0-9a-fA-F:]+)/g)]
    .map((match) => normalizeSha256(match[1] ?? ""))
    .filter((value): value is string => value !== null);
}

function errorOutput(error: unknown): string {
  const { message, stdout, stderr } = (error ?? {}) as { message?: string; stdout?: unknown; stderr?: unknown };
  return [message, stdout, stderr].filter(Boolean).map(String).join("\n");
}

/** Whether a failed run means the tool itself is missing, as opposed to failing on its input. */
function isMissingTool(error: unknown): boolean {
  return /ENOENT|Unable to locate a Java Runtime|No Java runtime present/i.test(errorOutput(error));
}

const JDK_MISSING: DoctorCheck = {
  id: "jdk-missing",
  level: "warn",
  message: "keytool is not available, so keystore fingerprints were not read.",
  fix: "Install a JDK (for example `brew install --cask zulu@17`) and make sure `keytool` is on the PATH.",
};

/** `apksigner` on the PATH, else the newest one in the Android SDK's build-tools. */
export function findApksigner(env: NodeJS.ProcessEnv = process.env, home = os.homedir()): string | undefined {
  const sdkRoots = [env["ANDROID_HOME"], env["ANDROID_SDK_ROOT"], path.join(home, "Library", "Android", "sdk"), path.join(home, "Android", "Sdk")].filter(
    (root): root is string => Boolean(root)
  );
  for (const root of sdkRoots) {
    const buildTools = path.join(root, "build-tools");
    if (!fs.existsSync(buildTools)) continue;
    const versions = fs.readdirSync(buildTools).sort((a, b) => b.localeCompare(a, undefined, { numeric: true }));
    for (const version of versions) {
      const candidate = path.join(buildTools, version, "apksigner");
      if (fs.existsSync(candidate)) return candidate;
    }
  }
  return undefined;
}

/** What a debug or release keystore signs, from the docs' "Finding your Android SHA-256" table. */
const SIGNS = {
  projectDebug: [
    "npx expo run:android / npx react-native run-android",
    'eas build with "withoutCredentials": true',
    "release builds while android/app/build.gradle still signs release with signingConfigs.debug",
  ],
  homeDebug: ["Flutter debug builds", "native Android debug builds (Android Studio, ./gradlew assembleDebug)"],
} as const;

export type FingerprintOptions = {
  project: AppProject;
  exec: ExecFn;
  apk?: string;
  keystore?: { path: string; alias?: string; storepass: string };
  /** Runs `./gradlew signingReport`, which can take minutes on a cold Gradle daemon. */
  gradle?: boolean;
  variant?: string;
  home?: string;
  apksigner?: string;
};

/** Reads every fingerprint the CLI can find locally, and names the keys it cannot read. */
export async function readFingerprints(opts: FingerprintOptions): Promise<FingerprintReport> {
  const { project, exec } = opts;
  const home = opts.home ?? os.homedir();
  const checks: DoctorCheck[] = [];
  const byHash = new Map<string, Fingerprint>();
  let jdkMissing = false;

  const add = (sha256: string, field: DashboardCertificateField, signs: readonly string[], source: FingerprintSource) => {
    const existing = byHash.get(sha256);
    if (existing) {
      existing.sources.push(source);
      existing.signs.push(...signs.filter((item) => !existing.signs.includes(item)));
      if (field === "production_certificate") existing.dashboardField = field;
      return;
    }
    byHash.set(sha256, { sha256, dashboardField: field, signs: [...signs], sources: [source] });
  };

  const keytool = async (args: string[]): Promise<string | null> => {
    if (jdkMissing) return null;
    try {
      const { stdout } = await exec("keytool", args, { timeout: 30_000 });
      return String(stdout);
    } catch (error) {
      if (isMissingTool(error)) {
        jdkMissing = true;
        checks.push(JDK_MISSING);
      } else {
        checks.push({
          id: "keystore-unreadable",
          level: "warn",
          message: `keytool could not read ${args.includes("-jarfile") ? args[args.indexOf("-jarfile") + 1] : args[args.indexOf("-keystore") + 1]}: ${errorOutput(error).split("\n").find(Boolean) ?? "unknown error"}`,
          fix: "Check the path, the alias and the store password.",
        });
      }
      return null;
    }
  };

  const rel = (file: string) => {
    const inProject = path.relative(project.dir, file);
    if (inProject && !inProject.startsWith("..") && !path.isAbsolute(inProject)) return inProject;
    return file.startsWith(home) ? `~${file.slice(home.length)}` : file;
  };

  const gradleDir = project.android?.gradleDir;
  const projectKeystore = gradleDir ? path.join(gradleDir, "app", "debug.keystore") : undefined;
  if (projectKeystore && fs.existsSync(projectKeystore)) {
    const stdout = await keytool(["-list", "-v", "-keystore", projectKeystore, "-storepass", "android"]);
    for (const entry of stdout ? parseKeytool(stdout) : []) {
      add(entry.sha256, "debug_certificates", SIGNS.projectDebug, { kind: "project-debug-keystore", path: rel(projectKeystore), ...(entry.alias ? { alias: entry.alias } : {}) });
    }
  }

  if ((project.kind === "expo" || project.kind === "react-native") && !(projectKeystore && fs.existsSync(projectKeystore))) {
    checks.push({
      id: "project-debug-keystore-missing",
      level: "info",
      message: "There is no android/app/debug.keystore yet, so the key local debug builds use is unknown.",
      fix: project.kind === "expo" ? "Run `npx expo prebuild -p android` (or `npx expo run:android`) once, then run this again." : "Build the app once, then run this again.",
    });
  }

  const homeKeystore = path.join(home, ".android", "debug.keystore");
  if (["flutter", "android", "unknown"].includes(project.kind) && fs.existsSync(homeKeystore)) {
    const stdout = await keytool(["-list", "-v", "-keystore", homeKeystore, "-storepass", "android"]);
    for (const entry of stdout ? parseKeytool(stdout) : []) {
      add(entry.sha256, "debug_certificates", SIGNS.homeDebug, { kind: "home-debug-keystore", path: rel(homeKeystore), ...(entry.alias ? { alias: entry.alias } : {}) });
    }
  }

  if (opts.gradle && gradleDir) {
    const gradlew = path.join(gradleDir, process.platform === "win32" ? "gradlew.bat" : "gradlew");
    try {
      const { stdout } = await exec(gradlew, ["signingReport", "-q", "--console=plain"], { timeout: 600_000, cwd: gradleDir });
      for (const entry of parseSigningReport(String(stdout))) {
        if (opts.variant && entry.variant !== opts.variant) continue;
        const release = /release/i.test(entry.variant) && !/debug\.keystore$/.test(entry.store ?? "");
        add(entry.sha256, release ? "production_certificate" : "debug_certificates", [`${entry.module ? `${entry.module}:` : ""}${entry.variant} builds`], {
          kind: "gradle-signing-report",
          variant: entry.variant,
          ...(entry.store ? { path: rel(entry.store) } : {}),
          ...(entry.alias ? { alias: entry.alias } : {}),
        });
      }
    } catch (error) {
      checks.push({
        id: "gradle-signing-report-failed",
        level: "warn",
        message: `./gradlew signingReport failed: ${errorOutput(error).split("\n").find(Boolean) ?? "unknown error"}`,
        fix: `Run \`./gradlew signingReport\` in ${rel(gradleDir)} to see the Gradle error.`,
      });
    }
  }

  if (opts.keystore) {
    const args = ["-list", "-v", "-keystore", opts.keystore.path, "-storepass", opts.keystore.storepass, ...(opts.keystore.alias ? ["-alias", opts.keystore.alias] : [])];
    const stdout = await keytool(args);
    for (const entry of stdout ? parseKeytool(stdout) : []) {
      add(entry.sha256, "production_certificate", [`builds signed with ${path.basename(opts.keystore.path)}${entry.alias ? ` (alias ${entry.alias})` : ""}`], {
        kind: "keystore",
        path: rel(path.resolve(opts.keystore.path)),
        ...(entry.alias ? { alias: entry.alias } : {}),
      });
    }
  }

  if (opts.apk) {
    const file = path.resolve(project.dir, opts.apk);
    if (!fs.existsSync(file)) throw new Error(`No such file: ${opts.apk}`);
    const source: FingerprintSource = { kind: "apk", path: rel(file) };
    const signs = [`this file (${path.basename(file)})`];
    const fieldFor = (sha256: string) => byHash.get(sha256)?.dashboardField ?? "production_certificate";
    const apksigner = file.endsWith(".apk") ? (opts.apksigner ?? findApksigner()) : undefined;
    if (apksigner) {
      try {
        const { stdout } = await exec(apksigner, ["verify", "--print-certs", file], { timeout: 60_000 });
        for (const sha256 of parseApksigner(String(stdout))) add(sha256, fieldFor(sha256), signs, source);
      } catch (error) {
        checks.push({
          id: "apk-unreadable",
          level: "warn",
          message: `apksigner could not read ${rel(file)}: ${errorOutput(error).split("\n").find(Boolean) ?? "unknown error"}`,
          fix: "Check that the file is a signed APK.",
        });
      }
    } else {
      if (file.endsWith(".apk")) {
        checks.push({
          id: "apksigner-missing",
          level: "info",
          message: "apksigner was not found, so keytool read the APK; it sees only v1 (JAR) signatures.",
          fix: "Install Android SDK build-tools, or set ANDROID_HOME.",
        });
      }
      const stdout = await keytool(["-printcert", "-jarfile", file]);
      for (const entry of stdout ? parseKeytool(stdout) : []) add(entry.sha256, fieldFor(entry.sha256), signs, source);
    }
  }

  const remote: RemoteKey[] = [];
  if (project.android || opts.apk) {
    if (project.kind === "expo" || fs.existsSync(path.join(project.dir, "eas.json"))) {
      remote.push({
        kind: "eas",
        signs: ["eas build, any profile, including development"],
        where: "`eas credentials -p android` shows its SHA-256; `eas integrations:detour:connect` can send it to Detour.",
      });
    }
    remote.push({
      kind: "play-app-signing",
      signs: ["installs from Google Play, any track"],
      where: "Play Console › Protected with Play › Manage Play app signing › App signing key certificate (not the upload key).",
    });
  }

  if (!project.android && !opts.apk) {
    checks.push({
      id: "android-not-found",
      level: "info",
      message: "No Android project was found here, so only --apk or --keystore can be read.",
    });
  }

  return { fingerprints: [...byHash.values()], remote, checks };
}
