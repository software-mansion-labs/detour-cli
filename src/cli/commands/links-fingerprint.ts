import type { CliUI } from "../ui/contract";
import { defaultExec, type ExecFn } from "../../mcp/device";
import { readProject } from "../domain/links/project";
import { readFingerprints, type Fingerprint } from "../domain/links/fingerprint";
import { pushSigningIdentity, type SigningIdentityResult } from "../domain/links/api";
import { requireLinksAuth, type LinksTarget } from "../domain/links/target";
import { resolveCliCommand } from "../domain/resolve-cli";
import { createJsonEmitter } from "../util/json-output";
import { renderChecks } from "../util/render-checks";

export type LinksFingerprintFlags = {
  apk?: string;
  keystore?: string;
  alias?: string;
  storepass?: string;
  gradle?: boolean;
  variant?: string;
  push?: boolean;
  production?: boolean;
  yes?: boolean;
  json?: boolean;
};

const FIELD_LABEL = {
  debug_certificates: "Debug Certificates",
  production_certificate: "Production certificate",
} as const;

/** The `--json` payload; the MCP `get_signing_fingerprints` tool returns the same object. */
export async function linksFingerprintReport(
  target: LinksTarget,
  flags: LinksFingerprintFlags,
  deps: { exec?: ExecFn; home?: string } = {}
) {
  const exec = deps.exec ?? defaultExec;
  const project = await readProject(target.projectDir, { exec });
  if (flags.keystore && !flags.storepass) throw new Error("--keystore needs --storepass.");
  const report = await readFingerprints({
    project,
    exec,
    ...(flags.apk ? { apk: flags.apk } : {}),
    ...(flags.keystore ? { keystore: { path: flags.keystore, storepass: flags.storepass!, ...(flags.alias ? { alias: flags.alias } : {}) } } : {}),
    ...(flags.gradle ? { gradle: true } : {}),
    ...(flags.variant ? { variant: flags.variant } : {}),
    ...(deps.home ? { home: deps.home } : {}),
  });
  return {
    ok: !report.checks.some((check) => check.level === "error"),
    command: "links fingerprint",
    project: { kind: project.kind, ...(project.android?.packageName ? { packageName: project.android.packageName } : {}) },
    ...report,
  };
}

function describeFingerprint(fingerprint: Fingerprint): string {
  const sources = fingerprint.sources.map((source) => [source.kind, source.variant, source.path].filter(Boolean).join(" ")).join("; ");
  return [
    fingerprint.sha256,
    `  Dashboard field: ${FIELD_LABEL[fingerprint.dashboardField]}`,
    `  Signs: ${fingerprint.signs.join("; ")}`,
    `  From: ${sources}`,
  ].join("\n");
}

/** Prints the fingerprints; with `--push`, sends them to the dashboard after asking. */
export async function runLinksFingerprintCommand(ui: CliUI, target: LinksTarget, flags: LinksFingerprintFlags): Promise<void> {
  const json = createJsonEmitter(Boolean(flags.json), ui);
  const cli = resolveCliCommand(target.projectDir);
  if (!json.enabled) ui.intro("detour links fingerprint — Android signing keys");
  const report = await linksFingerprintReport(target, flags);

  let pushed: SigningIdentityResult | undefined;
  if (flags.push) {
    const auth = requireLinksAuth(target, cli);
    const debug = report.fingerprints.filter((f) => f.dashboardField === "debug_certificates").map((f) => f.sha256);
    const production = report.fingerprints.filter((f) => f.dashboardField === "production_certificate").map((f) => f.sha256);
    if (flags.production && production.length !== 1) {
      throw new Error(
        `--production sends one Production certificate, but ${production.length} were found. Pass the release keystore with --keystore, or the store build with --apk.`
      );
    }
    const certificateFingerprints = flags.production ? debug : [...debug, ...production];
    if (certificateFingerprints.length === 0 && !flags.production) throw new Error("No fingerprints were found to send.");
    const summary = [
      ...certificateFingerprints.map((sha) => `Debug Certificates += ${sha}`),
      ...(flags.production ? [`Production certificate = ${production[0]}`] : []),
    ].join("\n");
    if (!json.enabled) ui.note(summary, "Send to the dashboard");
    if (!(await ui.confirm("Send these fingerprints to the dashboard?", { defaultYes: Boolean(flags.yes) }))) {
      throw new Error("Not sent.");
    }
    pushed = await pushSigningIdentity(
      { auth, cli },
      {
        ...(report.project.packageName ? { packageName: report.project.packageName } : {}),
        ...(certificateFingerprints.length > 0 ? { certificateFingerprints } : {}),
        ...(flags.production ? { productionCertificate: production[0]! } : {}),
      }
    );
  }

  if (!json.enabled) {
    for (const fingerprint of report.fingerprints) ui.note(describeFingerprint(fingerprint), fingerprint.sources[0]?.kind ?? "key");
    for (const key of report.remote) ui.note(`Signs: ${key.signs.join("; ")}\n${key.where}`, `${key.kind} (not readable locally)`);
    if (pushed) {
      ui.log(pushed.missing.length > 0 ? `Sent. The dashboard still lacks: ${pushed.missing.join(", ")}.` : "Sent.");
      if (pushed.publishFailed) ui.error("The dashboard saved the fingerprints but could not republish assetlinks.json. Save the Android form in the dashboard once.");
    }
    renderChecks(ui, report.checks, { label: "Fingerprint", groupOf: () => "Checks" });
  }
  json.emit({ ...report, ...(pushed ? { pushed } : {}) });
}
