import type { CliUI } from "../ui/contract";
import type { ProjectConfig } from "../domain/config";
import { getCredentials } from "../domain/credentials";
import { createJsonEmitter } from "../util/json-output";
import { renderChecks } from "../util/render-checks";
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
    renderChecks(ui, report.checks, {
      label: "Doctor",
      groupOf: (check: DoctorCheck) => check.experimentKey ?? "Project Setup",
    });
  }

  json.emit(doctorReport(report, flags.id));
  if (!report.ok) process.exitCode = 1;
  return report;
}
