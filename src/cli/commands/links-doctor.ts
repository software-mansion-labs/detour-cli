import type { CliUI } from "../ui/contract";
import { defaultExec, type ExecFn } from "../../mcp/device";
import { runLinksDoctor, type LinksPlatform } from "../domain/links/doctor";
import { probeAndroid, probeIosSimulator, type DeviceProbeResult } from "../domain/links/device-probe";
import { androidHosts, iosHosts, readProject } from "../domain/links/project";
import type { LinksTarget } from "../domain/links/target";
import { createJsonEmitter } from "../util/json-output";
import { renderChecks } from "../util/render-checks";

export type LinksDoctorFlags = {
  url?: string;
  device?: boolean;
  deviceId?: string;
  platform?: LinksPlatform;
  offline?: boolean;
  json?: boolean;
};

export type LinksDoctorDeps = { exec?: ExecFn; fetchImpl?: typeof fetch; home?: string };

/** Accepts the `--platform` values; anything else fails before any work. */
export function parsePlatform(raw: string | undefined): LinksPlatform | undefined {
  if (raw === undefined) return undefined;
  if (raw === "ios" || raw === "android") return raw;
  throw new Error(`--platform takes ios or android (received "${raw}").`);
}

/** The `--json` payload; the MCP `run_links_doctor` tool returns the same object. */
export async function linksDoctorReport(target: LinksTarget, flags: LinksDoctorFlags, deps: LinksDoctorDeps = {}) {
  const exec = deps.exec ?? defaultExec;
  const project = await readProject(target.projectDir, { exec });
  const report = await runLinksDoctor({
    project,
    exec,
    auth: target.auth,
    ...(flags.url ? { url: flags.url } : {}),
    ...(flags.platform ? { platform: flags.platform } : {}),
    ...(flags.offline ? { offline: true } : {}),
    ...(deps.fetchImpl ? { fetchImpl: deps.fetchImpl } : {}),
    ...(deps.home ? { home: deps.home } : {}),
  });
  const { ios, android } = project;
  return {
    ok: report.ok,
    command: "links doctor",
    project: {
      kind: project.kind,
      ...(ios ? { ios: { ...(ios.bundleId ? { bundleId: ios.bundleId } : {}), ...(ios.teamId ? { teamId: ios.teamId } : {}), hosts: iosHosts(ios) } } : {}),
      ...(android ? { android: { ...(android.packageName ? { packageName: android.packageName } : {}), hosts: androidHosts(android) } } : {}),
      ...(project.sdk ? { sdk: project.sdk } : {}),
    },
    hosts: report.hosts,
    checks: report.checks,
    skipped: report.skipped,
  };
}

/** iOS when a simulator is booted (on a Mac), else Android; one platform in the project decides first. */
async function pickDevicePlatform(project: Awaited<ReturnType<typeof readProject>>, exec: ExecFn): Promise<LinksPlatform> {
  if (project.ios && !project.android) return "ios";
  if (project.android && !project.ios) return "android";
  if (process.platform === "darwin") {
    try {
      const { stdout } = await exec("xcrun", ["simctl", "list", "devices", "booted", "-j"], { timeout: 15_000 });
      if (/"state"\s*:\s*"Booted"/.test(String(stdout))) return "ios";
    } catch {
      // No Xcode: try Android.
    }
  }
  return "android";
}

/** The `--device --json` payload; the MCP `test_link_on_device` tool returns the same object. */
export async function linksDeviceReport(target: LinksTarget, flags: { url: string; platform?: LinksPlatform; deviceId?: string }, deps: LinksDoctorDeps = {}) {
  const exec = deps.exec ?? defaultExec;
  let url: URL;
  try {
    url = new URL(flags.url);
  } catch {
    throw new Error(`Not a URL: ${flags.url}`);
  }
  const project = await readProject(target.projectDir, { exec });
  const platform = flags.platform ?? (await pickDevicePlatform(project, exec));
  const common = { url, exec, ...(flags.deviceId ? { deviceId: flags.deviceId } : {}), ...(deps.fetchImpl ? { fetchImpl: deps.fetchImpl } : {}), ...(deps.home ? { home: deps.home } : {}) };
  const result: DeviceProbeResult =
    platform === "ios"
      ? await probeIosSimulator({ ...common, ...(project.ios?.bundleId ? { bundleId: project.ios.bundleId } : {}) })
      : await probeAndroid({ ...common, ...(project.android?.packageName ? { packageName: project.android.packageName } : {}) });
  return {
    ok: result.landedIn === "app",
    command: "links doctor --device",
    url: url.toString(),
    ...result,
  };
}

const LANDED: Record<DeviceProbeResult["landedIn"], string> = {
  app: "The link opened the app.",
  browser: "The link opened the browser, not the app.",
  chooser: "Android showed an app chooser: the host is not verified for the app.",
  "other-app": "Another app took the link.",
  unknown: "The CLI could not tell where the link went.",
};

export async function runLinksDoctorCommand(ui: CliUI, target: LinksTarget, flags: LinksDoctorFlags): Promise<void> {
  const json = createJsonEmitter(Boolean(flags.json), ui);
  if (flags.device) {
    if (!flags.url) throw new Error("--device needs a link to open: links doctor <url> --device.");
    if (!json.enabled) ui.intro(`detour links doctor --device — ${flags.url}`);
    const report = await linksDeviceReport(target, { url: flags.url, ...(flags.platform ? { platform: flags.platform } : {}), ...(flags.deviceId ? { deviceId: flags.deviceId } : {}) });
    if (!json.enabled) {
      ui.note(`${LANDED[report.landedIn]}${report.handler ? ` (${report.handler})` : ""}`, `${report.platform} · ${report.device.name}`);
      if (report.checks.length > 0) renderChecks(ui, report.checks, { label: "Device test", groupOf: () => "Why" });
      else ui.outro("Device test: passed");
    }
    json.emit(report);
    if (!report.ok) process.exitCode = 1;
    return;
  }
  if (!json.enabled) ui.intro(flags.url ? `detour links doctor — ${flags.url}` : "detour links doctor — deep-link setup");
  const report = await linksDoctorReport(target, flags);
  if (!json.enabled) {
    const { ios, android } = report.project;
    ui.note(
      [
        `Project: ${report.project.kind}`,
        ...(ios ? [`iOS: ${ios.bundleId ?? "?"}${ios.teamId ? ` (Team ${ios.teamId})` : ""} → ${ios.hosts.join(", ") || "no hosts"}`] : []),
        ...(android ? [`Android: ${android.packageName ?? "?"} → ${android.hosts.join(", ") || "no hosts"}`] : []),
        ...(report.skipped.length > 0 ? [`Skipped: ${report.skipped.join("; ")}`] : []),
      ].join("\n"),
      "Read from the project"
    );
    renderChecks(ui, report.checks, {
      label: "Links doctor",
      groupOf: (check) => (check.id.startsWith("ios") || check.id.startsWith("aasa") ? "iOS" : check.id.startsWith("android") || check.id.startsWith("assetlinks") || check.id.startsWith("dal") || check.id === "jdk-missing" ? "Android" : "Setup"),
    });
  }
  json.emit(report);
  if (!report.ok) process.exitCode = 1;
}
