import type { ProjectConfig } from "../domain/config";
import { authFor, storedAppLabel } from "../domain/credentials";
import { resolveCliCommand } from "../domain/resolve-cli";
import {
  CONSENT_QUESTIONS,
  consentPageUrl,
  fetchConsent,
  grantConsent,
} from "../../mcp/publish";

/**
 * Requires a TTY and ignores `--yes`, `--ci` and `--json`. An agent's shell is not a TTY,
 * so it cannot answer the consent questions for the developer.
 */
export async function runCaptureConsentCommand(config: ProjectConfig): Promise<void> {
  const auth = authFor(config);
  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    throw new Error(
      [
        `\`${resolveCliCommand(config.dir)} capture-consent\` must be run by a person in a real terminal.`,
        "",
        "It cannot be answered by an agent or in CI, because it is the consent",
        "gate for uploading screenshots of your app.",
        "",
        `Run it yourself in a terminal, or grant it in the Screens section at ${await consentPageUrl(auth)}`,
      ].join("\n")
    );
  }

  if (!auth.cliApiKey) {
    throw new Error(
      [
        `No CLI Key for App "${storedAppLabel(auth.appId)}". Consent is stored on your App, so this needs its key.`,
        "",
        `Run \`${resolveCliCommand(config.dir)} login\`, or set DETOUR_CLI_KEY.`,
      ].join("\n")
    );
  }

  const existing = await fetchConsent(auth);
  if (existing.granted) {
    process.stdout.write(
      `Screenshot capture is already allowed for this App (granted ${existing.consent?.grantedAt}).\n`
    );
    return;
  }

  const { createClackUI } = await import("../ui/clack");
  const ui = createClackUI();
  ui.intro("detour-experiments capture-consent");

  for (const question of CONSENT_QUESTIONS) {
    const answer = await ui.confirm(question, { defaultYes: false });
    if (!answer) {
      ui.outro("Screenshot capture not enabled.");
      return;
    }
  }

  await grantConsent(auth);
  ui.outro(
    `Screenshot capture enabled. Manage it in the Screens section at ${await consentPageUrl(auth)}`
  );
}
