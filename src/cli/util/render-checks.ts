import type { CliUI } from "../ui/contract";
import type { DoctorCheck } from "../domain/doctor";

/** Prints checks as notes, one per group, then a one-line verdict. `label` names the command. */
export function renderChecks(
  ui: CliUI,
  checks: DoctorCheck[],
  opts: { label: string; groupOf: (check: DoctorCheck) => string }
): void {
  const grouped = new Map<string, DoctorCheck[]>();
  for (const check of checks) {
    const group = opts.groupOf(check);
    grouped.set(group, [...(grouped.get(group) ?? []), check]);
  }
  for (const [group, items] of grouped) {
    const lines: string[] = [];
    for (const check of items) {
      const icon = check.level === "error" ? "✗" : check.level === "warn" ? "⚠" : "ℹ";
      const loc = check.file ? ` (${check.file}${check.line ? `:${check.line}` : ""})` : "";
      lines.push(`${icon} [${check.id}] ${check.message}${loc}`);
      if (check.fix) lines.push(`  Fix: ${check.fix.split("\n").join("\n       ")}`);
    }
    ui.note(lines.join("\n"), group);
  }

  const errors = checks.filter((c) => c.level === "error").length;
  if (errors > 0) {
    ui.error(`${opts.label}: ${errors} error(s) found. See details above.`);
    return;
  }
  const warnings = checks.filter((c) => c.level === "warn").length;
  const notes = checks.filter((c) => c.level === "info").length;
  const listed = [
    ...(warnings > 0 ? [`${warnings} warning(s)`] : []),
    ...(notes > 0 ? [`${notes} note(s)`] : []),
  ].join(" and ");
  ui.outro(listed ? `${opts.label}: no errors; ${listed} listed above.` : `${opts.label}: all checks passed`);
}
