import type { CliUI } from "../ui/contract";
import { defaultExec, type ExecFn } from "../../mcp/device";
import { runLinksDoctor, type LinksPlatform } from "../domain/links/doctor";
import { androidHosts, iosHosts, readProject } from "../domain/links/project";
import type { LinksTarget } from "../domain/links/target";
import { createJsonEmitter } from "../util/json-output";
import { renderChecks } from "../util/render-checks";

export type LinksDoctorFlags = {
  url?: string;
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

export async function runLinksDoctorCommand(ui: CliUI, target: LinksTarget, flags: LinksDoctorFlags): Promise<void> {
  const json = createJsonEmitter(Boolean(flags.json), ui);
  if (!json.enabled) ui.intro(flags.url ? `links doctor — ${flags.url}` : "links doctor — deep-link setup");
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
