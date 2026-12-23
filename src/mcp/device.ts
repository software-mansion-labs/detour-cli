import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";

const run = promisify(execFile);

export type Platform = "ios" | "android";

export type DeviceInfo = { id: string; name: string; platform: Platform };

export type UiElement = {
  /** The platform's name for the kind of element, such as `AXTextField`. */
  role?: string;
  testId?: string;
  label?: string;
  text?: string;
  /** Normalized 0..1 of the screen, matching Argent's describe/gesture space. */
  frame: { x: number; y: number; width: number; height: number };
};

export type DeviceDriver = {
  readonly name: "argent" | "simctl" | "adb";
  readonly platform: Platform;
  /** Resolves to null when no usable device is booted. */
  device(): Promise<DeviceInfo | null>;
  openUrl(url: string): Promise<void>;
  screenshot(): Promise<Buffer>;
  /** Present only when the driver can interact; deep links alone cannot reach list rows. */
  tap?(x: number, y: number): Promise<void>;
  /** Present only when the driver can read the view hierarchy, which anchors need. */
  elements?(): Promise<UiElement[]>;
  /** A real settle signal, when the driver has one. */
  awaitIdle?(timeoutMs?: number): Promise<void>;
  freezeStatusBar?(): Promise<void>;
  restoreStatusBar?(): Promise<void>;
};

export type ExecFn = (
  file: string,
  args: string[],
  options?: { encoding?: "buffer" | "utf8"; maxBuffer?: number; timeout?: number }
) => Promise<{ stdout: string | Buffer; stderr: string | Buffer }>;

const MAX_OUTPUT = 64 * 1024 * 1024;

const defaultExec: ExecFn = (file, args, options) =>
  run(file, args, {
    maxBuffer: MAX_OUTPUT,
    timeout: options?.timeout ?? 60_000,
    ...(options?.encoding === "buffer" ? { encoding: "buffer" as const } : {}),
  }) as ReturnType<ExecFn>;

function asString(value: string | Buffer): string {
  return typeof value === "string" ? value : value.toString("utf8");
}

function asBuffer(value: string | Buffer): Buffer {
  return Buffer.isBuffer(value) ? value : Buffer.from(value, "binary");
}

function errorText(error: unknown): string {
  if (error instanceof Error) {
    const { stdout, stderr } = error as { stdout?: string | Buffer; stderr?: string | Buffer };
    return [error.message, stdout && asString(stdout), stderr && asString(stderr)].filter(Boolean).join("\n");
  }
  return String(error);
}

/** A deep link the device would not open, in words that name the scheme and the way out. */
export class DeepLinkError extends Error {
  override readonly name = "DeepLinkError";
}

const UNHANDLED_LINK: Record<Platform, RegExp> = {
  ios: /-10814|failed to open|LSApplicationNotFound/i,
  android: /unable to resolve Intent|No Activity found/i,
};

function deepLinkError(platform: Platform, url: string, raw: string): DeepLinkError {
  const scheme = url.slice(0, Math.max(url.indexOf(":"), 0));
  if (UNHANDLED_LINK[platform].test(raw)) {
    return new DeepLinkError(
      `No app on the ${platform === "ios" ? "simulator" : "device"} opens "${scheme}://" links. ` +
        `Install a development build of the app, which registers the "${scheme}" scheme, with \`npx expo run:${platform}\`, then run capture again.`
    );
  }
  return new DeepLinkError(`Could not open ${url} on the device: ${raw.trim()}`);
}

/** The app that shows simulator windows: Simulator, or DeviceHub from Xcode 27. */
const SIMULATOR_APPS = ["Simulator", "DeviceHub"];

/** Puts the simulator window in front, where the iOS "Open in …?" alert needs a tap. Never fails. */
async function bringSimulatorToFront(exec: ExecFn, hostPlatform: NodeJS.Platform): Promise<void> {
  if (hostPlatform !== "darwin") return;
  for (const app of SIMULATOR_APPS) {
    try {
      await exec("open", ["-a", app], { timeout: 5_000 });
      return;
    } catch {
      // The deep link still opens; the alert just stays behind other windows.
    }
  }
}

/** Deterministic status bar keeps re-captures byte-identical and the board tidy. */
function frozenStatusBar(target: string): string[] {
  return [
    "simctl",
    "status_bar",
    target,
    "override",
    "--time",
    "9:41",
    "--batteryState",
    "charged",
    "--batteryLevel",
    "100",
    "--cellularBars",
    "4",
  ];
}

function clearedStatusBar(target: string): string[] {
  return ["simctl", "status_bar", target, "clear"];
}

/** `deviceId` picks a booted simulator by UDID; without it, `device()` pins the first booted one. */
export class IosSimctlDriver implements DeviceDriver {
  readonly name = "simctl" as const;
  readonly platform = "ios" as const;
  private fronted = false;

  constructor(
    private readonly exec: ExecFn = defaultExec,
    private deviceId?: string,
    private readonly hostPlatform: NodeJS.Platform = process.platform
  ) {}

  private get target(): string {
    return this.deviceId ?? "booted";
  }

  async device(): Promise<DeviceInfo | null> {
    try {
      const { stdout } = await this.exec("xcrun", ["simctl", "list", "devices", "booted", "-j"]);
      const parsed = JSON.parse(asString(stdout)) as {
        devices?: Record<string, Array<{ udid: string; name: string; state: string }>>;
      };
      for (const entries of Object.values(parsed.devices ?? {})) {
        const booted = entries.find(
          (entry) => entry.state === "Booted" && (this.deviceId === undefined || entry.udid === this.deviceId)
        );
        if (booted) {
          this.deviceId = booted.udid;
          return { id: booted.udid, name: booted.name, platform: "ios" };
        }
      }
    } catch {
      return null;
    }
    return null;
  }

  /** Fronts the simulator for the first link only: that is the one iOS asks about, and the developer taps. */
  async openUrl(url: string): Promise<void> {
    if (!this.fronted) await bringSimulatorToFront(this.exec, this.hostPlatform);
    this.fronted = true;
    try {
      await this.exec("xcrun", ["simctl", "openurl", this.target, url]);
    } catch (error) {
      throw deepLinkError("ios", url, errorText(error));
    }
  }

  /** Shoots to a temporary file: simctl in Xcode 27.3 takes "-" as a file name, not as stdout. */
  async screenshot(): Promise<Buffer> {
    const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "detour-shot-"));
    const file = path.join(dir, "screen.png");
    try {
      await this.exec("xcrun", ["simctl", "io", this.target, "screenshot", "--type=png", file]);
      return await fs.promises.readFile(file);
    } finally {
      await fs.promises.rm(dir, { recursive: true, force: true });
    }
  }

  async freezeStatusBar(): Promise<void> {
    await this.exec("xcrun", frozenStatusBar(this.target));
  }

  async restoreStatusBar(): Promise<void> {
    await this.exec("xcrun", clearedStatusBar(this.target));
  }
}

/**
 * `deviceId` picks an attached device by serial (`adb -s`); without it, `device()` pins the first attached
 * one, as adb refuses a command with no `-s` while several are attached.
 */
export class AndroidAdbDriver implements DeviceDriver {
  readonly name = "adb" as const;
  readonly platform = "android" as const;

  constructor(
    private readonly exec: ExecFn = defaultExec,
    private deviceId?: string
  ) {}

  private adb(args: string[], options?: Parameters<ExecFn>[2]) {
    return this.exec("adb", this.deviceId ? ["-s", this.deviceId, ...args] : args, options);
  }

  async device(): Promise<DeviceInfo | null> {
    try {
      const { stdout } = await this.exec("adb", ["devices"]);
      const ids = asString(stdout)
        .split("\n")
        .slice(1)
        .map((entry) => entry.trim())
        .filter((entry) => entry.endsWith("device"))
        .map((entry) => entry.split(/\s+/)[0] ?? "");
      const id = ids.find((candidate) => candidate && (this.deviceId === undefined || candidate === this.deviceId));
      if (!id) return null;
      this.deviceId = id;
      return { id, name: id, platform: "android" };
    } catch {
      return null;
    }
  }

  /** `am start` reports an intent nothing handles on stdout and still exits 0. */
  async openUrl(url: string): Promise<void> {
    let output: string;
    try {
      const { stdout, stderr } = await this.adb(["shell", "am", "start", "-a", "android.intent.action.VIEW", "-d", url]);
      output = `${asString(stdout)}\n${asString(stderr)}`;
    } catch (error) {
      throw deepLinkError("android", url, errorText(error));
    }
    if (/^Error:/m.test(output)) throw deepLinkError("android", url, output);
  }

  async screenshot(): Promise<Buffer> {
    const { stdout } = await this.adb(["exec-out", "screencap", "-p"], {
      encoding: "buffer",
    });
    return asBuffer(stdout);
  }
}

/** Runs Argent without installing it; only ever used after the developer agreed to the download. */
export const ARGENT_DOWNLOAD_COMMAND = ["npx", "--yes", "@swmansion/argent@latest"];

/** The installed Argent: on the PATH or in `cwd`'s node_modules. Null when it is not installed. */
export async function resolveArgentCommand(
  exec: ExecFn = defaultExec,
  customCommand?: string[],
  cwd: string = process.cwd()
): Promise<string[] | null> {
  if (customCommand && customCommand.length > 0) return customCommand;
  try {
    await exec("which", ["argent"]);
    return ["argent"];
  } catch {
    const local = path.join(cwd, "node_modules", ".bin", "argent");
    return fs.existsSync(local) ? [local] : null;
  }
}

/**
 * Runs Argent as `argent run <tool> [flags]`; every tool needs `--udid`.
 * Tool names and output shapes were read off `argent tools describe` against a real install.
 */
/** A `list-devices` entry: iOS carries `udid` and `name`, Android `serial`, `avdName` and `model`. */
type ArgentDeviceEntry = {
  platform: string;
  udid?: string;
  serial?: string;
  name?: string;
  avdName?: string;
  model?: string;
  state: string;
};

/** The id every Argent tool takes as `--udid`, whatever the platform calls it. */
function argentDeviceId(entry: ArgentDeviceEntry): string | undefined {
  return entry.udid ?? entry.serial;
}

export class ArgentDriver implements DeviceDriver {
  readonly name = "argent" as const;

  private tools: string[] = [];
  private udid: string | null = null;
  private info: DeviceInfo | null = null;
  private statusBarFrozen = false;
  private rawDescribe: boolean | null = null;

  constructor(
    readonly platform: Platform,
    private readonly exec: ExecFn = defaultExec,
    private readonly command: string[] = ["argent"],
    private readonly deviceId?: string,
    private readonly hostPlatform: NodeJS.Platform = process.platform
  ) {}

  private async invoke(args: string[]): Promise<string> {
    const [file, ...prefix] = this.command;
    if (file === undefined) throw new Error("Argent command is empty");
    const { stdout } = await this.exec(file, [...prefix, ...args], { timeout: 180_000 });
    return asString(stdout);
  }

  async discover(): Promise<string[]> {
    if (this.tools.length > 0) return this.tools;
    try {
      const stdout = await this.invoke(["tools"]);
      this.tools = [...stdout.matchAll(/^\s{2}([a-z][a-z0-9-]{2,40})\s{2,}/gm)].map(
        (match) => match[1] ?? ""
      );
    } catch {
      this.tools = [];
    }
    return this.tools;
  }

  private has(tool: string): boolean {
    return this.tools.includes(tool);
  }

  async available(): Promise<boolean> {
    await this.discover();
    if (!["screenshot", "open-url", "list-devices"].every((tool) => this.has(tool))) {
      return false;
    }
    return (await this.device()) !== null;
  }

  async device(): Promise<DeviceInfo | null> {
    if (this.info) return this.info;
    await this.discover();
    if (!this.has("list-devices")) return null;
    try {
      const parsed = JSON.parse(await this.invoke(["run", "list-devices"])) as {
        devices?: ArgentDeviceEntry[];
      };
      const booted = (parsed.devices ?? []).find((entry) => {
        const matchesPlatform =
          (entry.platform ?? "").toLowerCase() === this.platform.toLowerCase();
        const isOnline = ["booted", "device", "online"].includes(
          (entry.state ?? "").toLowerCase()
        );
        const id = argentDeviceId(entry);
        return Boolean(id) && matchesPlatform && isOnline && (this.deviceId === undefined || id === this.deviceId);
      });
      if (!booted) return null;
      const id = argentDeviceId(booted)!;
      this.udid = id;
      this.info = { id, name: booted.name ?? booted.avdName ?? booted.model ?? id, platform: this.platform };
      return this.info;
    } catch {
      return null;
    }
  }

  private async requireUdid(): Promise<string> {
    if (this.udid) return this.udid;
    const device = await this.device();
    if (!device) throw new Error("Argent reports no booted device");
    return device.id;
  }

  /** An Argent that taps answers the iOS alert itself, so the simulator window stays where it is. */
  async openUrl(url: string): Promise<void> {
    const udid = await this.requireUdid();
    if (this.platform === "ios" && !this.has("gesture-tap")) await bringSimulatorToFront(this.exec, this.hostPlatform);
    try {
      await this.invoke(["run", "open-url", "--udid", udid, "--url", url]);
    } catch (error) {
      throw deepLinkError(this.platform, url, errorText(error));
    }
  }

  /** `screenshot` writes a file and prints its path rather than emitting bytes. */
  async screenshot(): Promise<Buffer> {
    const udid = await this.requireUdid();
    const stdout = await this.invoke([
      "run",
      "screenshot",
      "--udid",
      udid,
      "--scale",
      "1.0",
      "--includeImageInContext",
      "false",
    ]);
    const match = /Saved screenshot:\s*(\S.*\.png)/.exec(stdout);
    const file = match?.[1]?.trim();
    if (!file) throw new Error(`Could not find the screenshot path in: ${stdout.slice(0, 200)}`);
    return fs.readFileSync(file);
  }

  async tap(x: number, y: number): Promise<void> {
    const udid = await this.requireUdid();
    if (!this.has("gesture-tap")) throw new Error("Argent exposes no gesture-tap tool");
    await this.invoke(["run", "gesture-tap", "--udid", udid, "--x", String(x), "--y", String(y)]);
  }

  /** Argent polls the same tree `describe` reads, so this is a real settle signal. */
  async awaitIdle(timeoutMs = 6_000): Promise<void> {
    if (!this.has("await-screen-idle")) return;
    const udid = await this.requireUdid();
    try {
      await this.invoke([
        "run",
        "await-screen-idle",
        "--udid",
        udid,
        "--timeoutMs",
        String(timeoutMs),
      ]);
    } catch {
      // A screen that never settles is still worth photographing.
    }
  }

  /** Argent has no status bar tool, so an iOS simulator gets simctl's; any other device keeps its own. */
  async freezeStatusBar(): Promise<void> {
    if (this.platform !== "ios") return;
    const udid = await this.requireUdid();
    try {
      await this.exec("xcrun", frozenStatusBar(udid));
      this.statusBarFrozen = true;
    } catch {
      // Not a simulator, or no Xcode tools: the shots keep the live status bar.
    }
  }

  async restoreStatusBar(): Promise<void> {
    if (!this.statusBarFrozen) return;
    this.statusBarFrozen = false;
    try {
      await this.exec("xcrun", clearedStatusBar(await this.requireUdid()));
    } catch {
      // The override ends with the simulator session anyway.
    }
  }

  /** Newer Argents print a frame for every element only with `--raw`; older ones have no such flag. */
  private async describeFlags(): Promise<string[]> {
    if (this.rawDescribe === null) {
      try {
        this.rawDescribe = /--raw\b/.test(await this.invoke(["run", "describe", "--help"]));
      } catch {
        this.rawDescribe = false;
      }
    }
    return this.rawDescribe ? ["--raw"] : [];
  }

  async elements(): Promise<UiElement[]> {
    if (!this.has("describe")) return [];
    const udid = await this.requireUdid();
    try {
      const flags = await this.describeFlags();
      const parsed = JSON.parse(await this.invoke(["run", "describe", "--udid", udid, ...flags])) as {
        description?: string;
      };
      return parseDescribeTree(parsed.description ?? "");
    } catch {
      return [];
    }
  }
}

const FRAME_AT_END = /\s*\((-?[\d.]+),\s*(-?[\d.]+),\s*(-?[\d.]+),\s*(-?[\d.]+)\)\s*$/;
const FLAGS_AT_END = /\s*\[[a-z0-9=,-]*\]$/i;
/** Anchored at the start too: an element with no label begins with its first attribute. */
const ATTR_AT_END = /(?:^|\s+)(id|identifier|testID|value|hint)="((?:[^"\\]|\\.)*)"$/i;
/** A package-qualified Android resource-id, e.g. `com.example.app:id/submit`. */
const RESOURCE_ID_PREFIX = /^[A-Za-z][\w.]*:id\//;

/** Argent escapes backslashes and control characters, but not quotes. */
function unescapeDescribe(value: string): string {
  return value.replace(/\\(.)/g, (_, ch: string) =>
    ch === "n" ? "\n" : ch === "r" ? "\r" : ch === "t" ? "\t" : ch
  );
}

/**
 * Splits `"label" value="…"` into its parts. Argent writes a label's quotes unescaped, so the
 * label runs to the quote before ` value="`, or to the last quote when there is no value.
 */
function labelAndValue(rest: string): { label?: string; value?: string } {
  if (!rest.startsWith('"')) {
    const value = /^value="(.*)"$/s.exec(rest);
    return value?.[1] ? { value: unescapeDescribe(value[1]) } : {};
  }
  const marker = rest.indexOf('" value="', 1);
  if (marker !== -1 && rest.endsWith('"')) {
    return {
      label: unescapeDescribe(rest.slice(1, marker)),
      value: unescapeDescribe(rest.slice(marker + '" value="'.length, -1)),
    };
  }
  const close = rest.lastIndexOf('"');
  return close > 0 ? { label: unescapeDescribe(rest.slice(1, close)) } : {};
}

/**
 * Parses `describe` output: one element per line, already in normalized coordinates.
 * A line is read from the right, because a label may itself contain quotes.
 */
export function parseDescribeTree(description: string): UiElement[] {
  const elements: UiElement[] = [];

  for (const rawLine of description.split("\n")) {
    const frameMatch = FRAME_AT_END.exec(rawLine);
    if (!frameMatch) continue;
    const head = /^\s*([A-Za-z][\w.]*)(?:\s+(.*))?$/.exec(rawLine.slice(0, frameMatch.index));
    if (!head || head[1] === "ROOT") continue;

    const [, x, y, width, height] = frameMatch;
    const frame = { x: Number(x), y: Number(y), width: Number(width), height: Number(height) };
    if (!Object.values(frame).every(Number.isFinite)) continue;
    if (frame.width <= 0 || frame.height <= 0) continue;

    let rest = (head[2] ?? "").trim().replace(FLAGS_AT_END, "");
    const element: UiElement = { frame, ...(head[1] ? { role: head[1] } : {}) };

    let value: string | undefined;
    let attr: RegExpExecArray | null;
    while ((attr = ATTR_AT_END.exec(rest)) !== null) {
      const content = unescapeDescribe(attr[2] ?? "");
      const name = attr[1]?.toLowerCase();
      if (name === "value") value = content;
      else if (name !== "hint" && content) element.testId = content.replace(RESOURCE_ID_PREFIX, "");
      rest = rest.slice(0, attr.index);
    }

    const parts = labelAndValue(rest.trim());
    if (parts.label) element.label = parts.label;
    const text = value ?? parts.value;
    if (text) element.text = text;
    elements.push(element);
  }
  return elements;
}

/** Where Metro may listen: `RCT_METRO_PORT` alone when set, as React Native reads it, else 8081–8090. */
export function metroPorts(): number[] {
  const port = Number(process.env["RCT_METRO_PORT"]);
  if (Number.isInteger(port) && port > 0) return [port];
  return Array.from({ length: 10 }, (_, index) => 8081 + index);
}

/**
 * Whether a development build is running: it connects to Metro and shows up in its debugger targets.
 * `no-app`: Metro lists no target yet; `unknown`: Metro runs but would not list its targets.
 */
export type MetroStatus = "connected" | "no-app" | "not-running" | "unknown";

const METRO_RANK: Record<MetroStatus, number> = { connected: 3, unknown: 2, "no-app": 1, "not-running": 0 };

/** Probes every port in parallel; the most reassuring answer among the Metros that run wins. */
export async function readMetroStatus(ports: number[] = metroPorts(), fetchImpl: typeof fetch = fetch): Promise<MetroStatus> {
  const statuses = await Promise.all(ports.map((port) => readMetroStatusAt(port, fetchImpl)));
  return statuses.reduce<MetroStatus>((best, status) => (METRO_RANK[status] > METRO_RANK[best] ? status : best), "not-running");
}

async function readMetroStatusAt(port: number, fetchImpl: typeof fetch): Promise<MetroStatus> {
  const base = `http://localhost:${port}`;
  try {
    const status = await fetchImpl(`${base}/status`, { signal: AbortSignal.timeout(1_000) });
    if (!(await status.text()).includes("packager-status:running")) return "not-running";
  } catch {
    return "not-running";
  }
  try {
    const targets = (await (await fetchImpl(`${base}/json/list`, { signal: AbortSignal.timeout(2_000) })).json()) as unknown;
    if (!Array.isArray(targets)) return "unknown";
    return targets.length > 0 ? "connected" : "no-app";
  } catch {
    return "unknown";
  }
}

/**
 * Why the capture runs without Argent, or `used`. `declined`: the developer would not download it;
 * `unavailable`: it is installed but did not see the device.
 */
export type ArgentStatus = "used" | "not-installed" | "declined" | "unavailable";

export type DriverChoice = { driver: DeviceDriver | null; argent: ArgentStatus };

/**
 * Argent when it is installed and sees the device, else simctl or adb. An Argent that is not installed
 * is downloaded only when `askToDownload` agrees; a run that cannot ask passes none.
 */
export async function resolveDriver(options: {
  platform: Platform;
  deviceId?: string | undefined;
  exec?: ExecFn;
  argentCommand?: string[];
  askToDownload?: (() => Promise<boolean>) | undefined;
  cwd?: string;
}): Promise<DriverChoice> {
  const { platform, deviceId, exec = defaultExec } = options;

  let argent: ArgentStatus = "not-installed";
  let command = await resolveArgentCommand(exec, options.argentCommand, options.cwd);
  if (!command && options.askToDownload) {
    if (await options.askToDownload()) command = ARGENT_DOWNLOAD_COMMAND;
    else argent = "declined";
  }
  if (command) {
    const driver = new ArgentDriver(platform, exec, command, deviceId);
    if (await driver.available()) return { driver, argent: "used" };
    argent = "unavailable";
  }

  const fallback: DeviceDriver =
    platform === "ios" ? new IosSimctlDriver(exec, deviceId) : new AndroidAdbDriver(exec, deviceId);
  return { driver: (await fallback.device()) ? fallback : null, argent };
}
