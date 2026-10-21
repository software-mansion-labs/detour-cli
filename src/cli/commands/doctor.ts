import type { CliUI } from "../ui/contract";
import type { ProjectConfig } from "../domain/config";
import { getCredentials } from "../domain/credentials";
import { createJsonEmitter } from "../util/json-output";
import { runDoctor, type DoctorCheck, type DoctorReport } from "../domain/doctor";

type DoctorFlags = {
  id?: string;
  offline?: boolean;
  json?: boolean;
};

/** The `--json` payload; the MCP `run_doctor` tool returns the same object. */
export function doctorReport(report: DoctorReport, experimentKey?: string) {
  return {
    ok: report.ok,
    command: "doctor",
    ...(experimentKey ? { experimentKey } : {}),
    checks: report.checks,
  };
}

export async function runDoctorCommand(
  ui: CliUI,
  config: ProjectConfig,
  flags: DoctorFlags = {}
): Promise<DoctorReport> {
  const json = createJsonEmitter(Boolean(flags.json), ui);

  if (!json.enabled) {
    ui.intro(flags.id ? `detour-experiments doctor — diagnosing ${flags.id}` : "detour-experiments doctor — project diagnosis");
  }

  const auth = config.appId ? { appId: config.appId, ...getCredentials(config.appId) } : undefined;
  const report = await runDoctor({
    config,
    ...(flags.id ? { experimentKey: flags.id } : {}),
    ...(flags.offline !== undefined ? { offline: flags.offline } : {}),
    ...(auth ? { auth } : {}),
  });

  if (!json.enabled) {
    const grouped = new Map<string, DoctorCheck[]>();
    for (const check of report.checks) {
      const group = check.experimentKey ?? "Project Setup";
      grouped.set(group, [...(grouped.get(group) ?? []), check]);
    }
    for (const [group, checks] of grouped) {
      const lines: string[] = [];
      for (const check of checks) {
        const icon = check.level === "error" ? "✗" : check.level === "warn" ? "⚠" : "ℹ";
        const loc = check.file ? ` (${check.file}${check.line ? `:${check.line}` : ""})` : "";
        lines.push(`${icon} [${check.id}] ${check.message}${loc}`);
        if (check.fix) lines.push(`  Fix: ${check.fix.split("\n").join("\n       ")}`);
      }
      ui.note(lines.join("\n"), group);
    }

    if (report.ok) {
      const warnings = report.checks.filter((c) => c.level === "warn").length;
      const notes = report.checks.filter((c) => c.level === "info").length;
      const listed = [
        ...(warnings > 0 ? [`${warnings} warning(s)`] : []),
        ...(notes > 0 ? [`${notes} note(s)`] : []),
      ].join(" and ");
      ui.outro(listed ? `Doctor: no errors; ${listed} listed above.` : "Doctor: all checks passed");
    } else {
      const errorCount = report.checks.filter((c) => c.level === "error").length;
      ui.error(`Doctor: ${errorCount} error(s) found. See details above.`);
    }
  }

  json.emit(doctorReport(report, flags.id));
  if (!report.ok) process.exitCode = 1;
  return report;
}
