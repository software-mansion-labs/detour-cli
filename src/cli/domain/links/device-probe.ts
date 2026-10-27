import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { AndroidAdbDriver, IosSimctlDriver, type DeviceInfo, type ExecFn } from "../../../mcp/device";
import type { DoctorCheck } from "../doctor";
import { detailMatchesUrl, parseAasa } from "./aasa";
import { findApksigner, parseApksigner, parseKeytool } from "./fingerprint";
import { parseAssetLinks, fetchWellKnown } from "./well-known";
import { parsePlistXml, unarchive } from "./keyed-archive";

export type LandedIn = "app" | "browser" | "chooser" | "other-app" | "unknown";

export type DeviceProbeResult = {
  platform: "ios" | "android";
  device: DeviceInfo;
  landedIn: LandedIn;
  /** The bundle ID or package that took the link, when the device said. */
  handler?: string;
  checks: DoctorCheck[];
};

export type DeviceProbeOptions = {
  url: URL;
  exec: ExecFn;
  deviceId?: string;
  fetchImpl?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  now?: () => Date;
  home?: string;
};

const SAFARI = "com.apple.mobilesafari";
const BROWSERS = /chrome|browser|firefox|opera|brave|edge|samsung\.android\.app\.sbrowser|duckduckgo/i;
const RESOLVERS = /ResolverActivity|intentresolver|ChooserActivity/i;

const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

function text(value: string | Buffer): string {
  return typeof value === "string" ? value : value.toString("utf8");
}

function unknownResult(reason: string): DoctorCheck {
  return {
    id: "device-result-unknown",
    level: "info",
    message: `The device's output was not recognized (${reason}), so the CLI cannot say where the link went.`,
    fix: "Look at the device: an app screen means it worked, a browser tab that it did not.",
  };
}

/** `log show` wants local time as `YYYY-MM-DD HH:MM:SS`. */
function logTimestamp(date: Date): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

/** The app `lsd` opened for the link: its first `Sending request to open "<id>"` line. */
export function parseLsdHandler(log: string): string | undefined {
  return /Sending request to open "([^"]+)"/.exec(log)?.[1];
}

/** One `swcd` record of an app and a host, as the simulator stores it in `swc.db`. */
export type SwcEntry = {
  service: string;
  host: string;
  appID: string;
  modeOfOperation?: number;
  lastChecked?: string;
  error?: string;
};

/** The applinks entries of an unarchived `swc.db`. */
export function swcEntries(root: unknown): SwcEntry[] {
  const entries = (root as { entries?: unknown } | null)?.entries;
  if (!Array.isArray(entries)) return [];
  return entries.flatMap((raw: Record<string, unknown>) => {
    const domain = raw["domain"] as { host?: unknown; modeOfOperation?: unknown } | null;
    const appID = (raw["appID"] as { rawValue?: unknown } | null)?.rawValue;
    if (typeof domain?.host !== "string" || typeof appID !== "string" || typeof raw["service"] !== "string") return [];
    const entry: SwcEntry = { service: raw["service"], host: domain.host.toLowerCase(), appID };
    if (typeof domain.modeOfOperation === "number") entry.modeOfOperation = domain.modeOfOperation;
    const checked = raw["lastCheckedDate"];
    if (checked instanceof Date && checked.getUTCFullYear() < 3000) entry.lastChecked = checked.toISOString();
    const errorJson = raw["lastErrorJSON"];
    if (Buffer.isBuffer(errorJson)) {
      try {
        const parsed = JSON.parse(errorJson.toString("utf8")) as { u?: { NSDebugDescription?: string; UnderlyingError?: string } };
        entry.error = parsed.u?.NSDebugDescription ?? parsed.u?.UnderlyingError ?? errorJson.toString("utf8");
      } catch {
        entry.error = errorJson.toString("utf8");
      }
    }
    return [entry];
  });
}

/** The simulator's `swc.db`, which `swcd` writes; unreadable or absent gives null. */
async function readSwcDb(exec: ExecFn, udid: string, home: string): Promise<SwcEntry[] | null> {
  const daemons = path.join(home, "Library", "Developer", "CoreSimulator", "Devices", udid, "data", "Containers", "Data", "InternalDaemon");
  let file: string | undefined;
  try {
    file = fs
      .readdirSync(daemons)
      .map((dir) => path.join(daemons, dir, "com.apple.SharedWebCredentials", "swc.db"))
      .find((candidate) => fs.existsSync(candidate));
  } catch {
    return null;
  }
  if (!file) return null;
  try {
    const { stdout } = await exec("plutil", ["-convert", "xml1", "-o", "-", file], { timeout: 30_000 });
    return swcEntries(unarchive(parsePlistXml(text(stdout))));
  } catch {
    return null;
  }
}

async function servedAasaAppIds(host: string, url: URL, fetchImpl: typeof fetch | undefined): Promise<{ appIDs: string[]; matching: string[] } | null> {
  const result = await fetchWellKnown(host, "apple-app-site-association", fetchImpl);
  const aasa = result.json ? parseAasa(result.json) : null;
  if (!aasa) return null;
  return {
    appIDs: aasa.details.flatMap((detail) => detail.appIDs),
    matching: aasa.details.filter((detail) => detailMatchesUrl(detail, url)).flatMap((detail) => detail.appIDs),
  };
}

/** Opens `url` on a booted iOS simulator, as a tap would, and reads where it went and why. */
export async function probeIosSimulator(opts: DeviceProbeOptions & { bundleId?: string }): Promise<DeviceProbeResult> {
  const { exec, url } = opts;
  const sleep = opts.sleep ?? defaultSleep;
  const driver = new IosSimctlDriver(exec, opts.deviceId);
  const device = await driver.device();
  if (!device) throw new Error("No booted iOS simulator. Boot one (open -a Simulator), install the app, and run this again.");
  const checks: DoctorCheck[] = [];

  if (opts.bundleId) {
    try {
      await exec("xcrun", ["simctl", "get_app_container", device.id, opts.bundleId], { timeout: 30_000 });
    } catch {
      checks.push({
        id: "device-app-not-installed",
        level: "error",
        message: `${opts.bundleId} is not installed on ${device.name}, so the link opens in Safari.`,
        fix: "Install a build of the app on the simulator (e.g. npx expo run:ios), wait about a minute, and run this again.",
      });
    }
  }

  const started = (opts.now ?? (() => new Date()))();
  await exec("xcrun", ["simctl", "openurl", device.id, url.toString()], { timeout: 30_000 });
  await sleep(2500);
  let handler: string | undefined;
  try {
    const { stdout } = await exec(
      "xcrun",
      ["simctl", "spawn", device.id, "log", "show", "--style", "compact", "--start", logTimestamp(new Date(started.getTime() - 1000)), "--predicate", 'process == "lsd"'],
      { timeout: 60_000 }
    );
    handler = parseLsdHandler(text(stdout));
  } catch {
    handler = undefined;
  }

  const landedIn: LandedIn = !handler ? "unknown" : handler === opts.bundleId ? "app" : handler === SAFARI ? "browser" : "other-app";
  if (landedIn === "unknown") checks.push(unknownResult("no lsd line after openurl"));
  if (landedIn === "app" || !opts.bundleId || checks.some((c) => c.id === "device-app-not-installed")) {
    return { platform: "ios", device, landedIn, ...(handler ? { handler } : {}), checks };
  }

  const host = url.host.toLowerCase();
  const entries = await readSwcDb(exec, device.id, opts.home ?? os.homedir());
  const entry = entries?.find((item) => item.service === "applinks" && item.host === host && item.appID.endsWith(`.${opts.bundleId}`));
  if (entries === null) {
    checks.push(unknownResult("swc.db could not be read"));
  } else if (!entry) {
    checks.push({
      id: "swc-entry-pending",
      level: "info",
      message: `The simulator has no record of ${host} for ${opts.bundleId}: swcd writes it about 40 s after install, and never if the build lacks applinks:${host}.`,
      fix: "Wait a minute after installing and run this again. If it stays missing, check the build's associated domains (links doctor).",
    });
  } else {
    const served = await servedAasaAppIds(host, url, opts.fetchImpl);
    if (entry.error) {
      checks.push({
        id: "device-aasa-error",
        level: "error",
        message: `The simulator's last AASA fetch for ${host} failed: ${entry.error}`,
        fix: "Fix what links doctor reports for this host, then reinstall the app so the simulator fetches again.",
      });
    }
    if (served && !served.appIDs.includes(entry.appID)) {
      checks.push({
        id: "device-team-id-mismatch",
        level: "error",
        message: `The installed app is signed as ${entry.appID}, but the AASA for ${host} lists ${served.appIDs.join(", ") || "no apps"}.`,
        fix: `Set the Team ID in Dashboard › App configuration › iOS to ${entry.appID.split(".")[0]}, or sign the app with the team the dashboard has.`,
      });
    } else if (served && !served.matching.includes(entry.appID)) {
      checks.push({
        id: "aasa-path-unmatched",
        level: "error",
        message: `${url.pathname} matches none of the paths the AASA lists for ${entry.appID}, so iOS opens it in Safari.`,
        fix: "Use a link under the App's path (see Dashboard › Link settings).",
      });
    }
    if (checks.length === 0) {
      checks.push(
        unknownResult(
          `the simulator verified ${host} for ${entry.appID}${entry.lastChecked ? ` at ${entry.lastChecked}` : ""}${entry.modeOfOperation ? ` (mode ${entry.modeOfOperation})` : ""}, but ${handler} took the link`
        )
      );
    }
  }
  return { platform: "ios", device, landedIn, ...(handler ? { handler } : {}), checks };
}

/**
 * The component `am start -W` reports. With `--debug-link` the report above it has its own
 * `Activity:` lines without a package, so the last `package/activity` one wins.
 */
export function parseAmStartActivity(stdout: string): string | undefined {
  return [...stdout.matchAll(/^\s*Activity:\s*(\S+\/\S+)/gm)].pop()?.[1];
}

/** The package of the frontmost standard task in `dumpsys activity activities`. */
export function parseTopTaskPackage(stdout: string): string | undefined {
  return /\* Task\{[^}]*type=standard A=\d+:([\w.]+)/.exec(stdout)?.[1];
}

/** `pm get-app-links <pkg>`: the signing certificates, and each host's state as printed. */
export function parseAppLinks(stdout: string): { signatures: string[]; states: Record<string, string> } {
  const signatures = (/Signatures:\s*\[([^\]]*)\]/.exec(stdout)?.[1] ?? "")
    .split(",")
    .map((value) => value.trim().toUpperCase())
    .filter((value) => /^([0-9A-F]{2}:){31}[0-9A-F]{2}$/.test(value));
  const states: Record<string, string> = {};
  const section = stdout.split(/Domain verification state:/)[1] ?? "";
  for (const match of section.matchAll(/^\s+([a-z0-9*.-]+\.[a-z0-9-]+):\s*(\S+)\s*$/gim)) states[match[1]!.toLowerCase()] = match[2]!;
  return { signatures, states };
}

/** States that mean Android will open the host in the app; any other is reported as printed. */
const VERIFIED_STATES = new Set(["verified", "approved", "system_configured"]);

/** Single-quotes a value for the device's shell, which `adb shell` hands the joined command to. */
function shellQuote(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`;
}

/** Opens `url` on a connected Android device without naming the package, and reads where it went and why. */
export async function probeAndroid(opts: DeviceProbeOptions & { packageName?: string; apksigner?: string }): Promise<DeviceProbeResult> {
  const { exec, url } = opts;
  const driver = new AndroidAdbDriver(exec, opts.deviceId);
  const device = await driver.device();
  if (!device) throw new Error("No Android device or emulator is attached (adb devices). Start one, install the app, and run this again.");
  const adb = (args: string[], timeout = 60_000) => exec("adb", ["-s", device.id, ...args], { timeout });
  const checks: DoctorCheck[] = [];
  const pkg = opts.packageName;

  let apkPath: string | undefined;
  if (pkg) {
    try {
      const { stdout } = await adb(["shell", "pm", "path", pkg]);
      apkPath = /package:(\S+base\.apk)/.exec(text(stdout))?.[1] ?? /package:(\S+)/.exec(text(stdout))?.[1];
    } catch {
      apkPath = undefined;
    }
    if (!apkPath) {
      checks.push({
        id: "device-app-not-installed",
        level: "error",
        message: `${pkg} is not installed on ${device.name}, so the link opens in the browser.`,
        fix: "Install a build of the app (e.g. npx expo run:android) and run this again.",
      });
    }
  }

  const intent = ["-a", "android.intent.action.VIEW", "-c", "android.intent.category.BROWSABLE", "-d", shellQuote(url.toString())];
  let debugReport: string | undefined;
  const sdk = await adb(["shell", "getprop", "ro.build.version.sdk"], 15_000).then(
    ({ stdout }) => Number(text(stdout).trim()) || 0,
    () => 0
  );
  let output = "";
  if (sdk >= 37) {
    try {
      output = text((await adb(["shell", "am", "start", "--debug-link", "-W", ...intent])).stdout);
      if (/Unknown option|Error: Unknown/i.test(output)) output = "";
      else debugReport = output;
    } catch {
      output = "";
    }
  }
  if (!output) output = text((await adb(["shell", "am", "start", "-W", ...intent])).stdout);

  const activity = parseAmStartActivity(output);
  let handler = activity?.split("/")[0];
  if (handler && /permissioncontroller/.test(handler)) {
    try {
      handler = parseTopTaskPackage(text((await adb(["shell", "dumpsys", "activity", "activities"])).stdout)) ?? handler;
    } catch {
      // Keeps the permission dialog as the handler.
    }
  }
  const landedIn: LandedIn = !activity
    ? "unknown"
    : RESOLVERS.test(activity) && handler === activity.split("/")[0]
      ? "chooser"
      : handler === pkg
        ? "app"
        : handler && BROWSERS.test(handler)
          ? "browser"
          : "other-app";
  if (landedIn === "unknown") checks.push(unknownResult("am start printed no Activity line"));
  if (debugReport) {
    const resolution = /Resolution:\s*(.+)/.exec(debugReport)?.[1]?.trim();
    if (resolution && landedIn !== "app") {
      checks.push({ id: "device-link-resolution", level: "info", message: `Android's own explanation: ${resolution}` });
    }
  }
  if (landedIn === "app" || !pkg || !apkPath) return { platform: "android", device, landedIn, ...(handler ? { handler } : {}), checks };

  const host = url.host.toLowerCase();
  let signatures: string[] = [];
  try {
    const appLinks = parseAppLinks(text((await adb(["shell", "pm", "get-app-links", pkg])).stdout));
    signatures = appLinks.signatures;
    const state = appLinks.states[host];
    if (state === undefined) {
      checks.push({
        id: "device-host-not-declared",
        level: "error",
        message: `The installed ${pkg} declares no App Link for ${host}.`,
        fix: "Check the intent filters with links doctor, then rebuild and reinstall.",
      });
    } else if (!VERIFIED_STATES.has(state)) {
      checks.push({
        id: "device-domain-unverified",
        level: "error",
        message: `Android has not verified ${host} for ${pkg} (state: ${state}).`,
        fix: `Fix what links doctor reports, then run \`adb shell pm verify-app-links --re-verify ${pkg}\` and wait a few seconds.`,
      });
    }
  } catch {
    checks.push(unknownResult("pm get-app-links failed"));
  }

  const served = await fetchWellKnown(host, "assetlinks.json", opts.fetchImpl);
  const listed = parseAssetLinks(served.json).find((entry) => entry.packageName === pkg)?.fingerprints ?? [];
  const installed = signatures.length > 0 ? signatures : await installedFingerprints(exec, device.id, apkPath, opts.apksigner);
  if (served.json === undefined) {
    checks.push({
      id: "device-assetlinks-unavailable",
      level: "error",
      message: `${served.url} is not served (${served.status ?? served.error}), so Android cannot verify ${host}.`,
      fix: "Run links doctor for this project to see why.",
    });
  } else if (installed.length > 0 && !installed.some((sha) => listed.includes(sha))) {
    checks.push({
      id: "device-fingerprint-mismatch",
      level: "error",
      message: `The installed app is signed with ${installed[0]}, which assetlinks.json for ${host} does not list.`,
      fix: "Add it under Debug Certificates (or Production certificate) in Dashboard › App configuration › Android, or run `links fingerprint --apk <the APK> --push`.",
    });
  }
  return { platform: "android", device, landedIn, ...(handler ? { handler } : {}), checks };
}

/** Pulls the installed APK and reads its signing certificate; empty when a tool is missing. */
async function installedFingerprints(exec: ExecFn, serial: string, apkPath: string, apksigner?: string): Promise<string[]> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "detour-apk-"));
  const local = path.join(dir, "base.apk");
  try {
    await exec("adb", ["-s", serial, "pull", apkPath, local], { timeout: 120_000 });
    const signer = apksigner ?? findApksigner();
    if (signer) return parseApksigner(text((await exec(signer, ["verify", "--print-certs", local], { timeout: 60_000 })).stdout));
    return parseKeytool(text((await exec("keytool", ["-printcert", "-jarfile", local], { timeout: 30_000 })).stdout)).map((entry) => entry.sha256);
  } catch {
    return [];
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
