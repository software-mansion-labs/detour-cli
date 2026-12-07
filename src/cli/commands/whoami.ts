import pc from "picocolors";
import type { CliUI } from "../ui/contract";
import type { ProjectConfig } from "../domain/config";
import { getCredentials, readCredentialsFile, storedAppLabel } from "../domain/credentials";
import { dashboardHeaders, type DashboardAuth } from "../../dashboardApi";
import { APP_ID_ENV, BASE_URL, CLI_KEY_ENV } from "../../config";
import { getWhoAmI, type WhoAmIStatus } from "../domain/dashboard";
import { resolveCliCommand } from "../domain/resolve-cli";
import { createJsonEmitter } from "../util/json-output";

type WhoAmIOpts = {
  json?: boolean;
};

/**
 * Why `getWhoAmI` answered "not logged in", read from the headers it sends: it asks the dashboard
 * only with a key and an App, so with both the dashboard rejected the key (HTTP 401).
 */
function notLoggedInMessage(auth: DashboardAuth, cli: string): string {
  const sent = dashboardHeaders(auth);
  const app = sent["X-App-ID"];
  const noApp = `no App is named here (no detour-experiments.config.json with an "appId", and no ${APP_ID_ENV})`;
  if (!sent["Authorization"]) {
    return app
      ? `Not logged in: no CLI Key for App "${app}". Run \`${cli} login\`.`
      : `Not logged in: no CLI Key, and ${noApp}. Run \`${cli} login\`.`;
  }
  if (!app) return `Not logged in: ${CLI_KEY_ENV} is set, but ${noApp}, so the dashboard was not asked.`;
  const fromEnv = process.env[CLI_KEY_ENV] ? ` ${CLI_KEY_ENV} is set and overrides the stored key: unset or replace it too.` : "";
  return `Not logged in: the dashboard at ${BASE_URL} rejected the CLI Key for App "${storedAppLabel(app)}". Run \`${cli} login\` to store a new one.${fromEnv}`;
}

/** `no_app`: no App is named here and several are stored, so whoami cannot pick one. */
type WhoAmICommandStatus = WhoAmIStatus | "no_app";

function chooseApp(config: ProjectConfig | null): { appId?: string; onlyStored: boolean; stored: string[] } {
  const credentials = readCredentialsFile();
  const stored = Object.keys(credentials).filter((appId) => credentials[appId]?.cliApiKey).sort();
  const named = config?.appId ?? process.env[APP_ID_ENV];
  if (named) return { appId: named, onlyStored: false, stored };
  return stored.length === 1 ? { appId: stored[0]!, onlyStored: true, stored } : { onlyStored: false, stored };
}

/** `config` is null outside any app. */
export async function runWhoAmICommand(
  ui: CliUI,
  config: ProjectConfig | null,
  opts: WhoAmIOpts = {}
): Promise<void> {
  const json = createJsonEmitter(Boolean(opts.json), ui);
  const cli = resolveCliCommand(config?.dir ?? process.cwd());
  const { appId, onlyStored, stored } = chooseApp(config);

  if (!appId && stored.length > 1 && !process.env[CLI_KEY_ENV]) {
    const message =
      `No App is named here, and credentials hold several Apps (${stored.map(storedAppLabel).join(", ")}). ` +
      `Run \`${cli} whoami\` in the app's directory, pass --config <path>, or set ${APP_ID_ENV}.`;
    finish(ui, json, "no_app", { message });
    return;
  }

  const auth = { ...(appId ? { appId } : {}), ...getCredentials(appId) };
  const info = await getWhoAmI(auth);

  if (!info.loggedIn) {
    const message = notLoggedInMessage(auth, cli);
    finish(ui, json, info.status, { message });
    return;
  }

  const user = info.user || "User";
  const dashboardUrl = info.dashboardUrl || `${BASE_URL}/`;

  if (!json.enabled) {
    ui.log(`App: ${pc.bold(user)}${info.role ? ` (${info.role})` : ""}`);
    if (onlyStored) ui.log(pc.dim("No App is named here; this is the only App with a stored CLI Key."));
    ui.log(`Dashboard: ${pc.cyan(dashboardUrl)}`);
    if (info.error) ui.log(pc.yellow(`Not verified: ${info.error}`));
  }

  finish(ui, json, info.status, {
    user,
    appId: info.appId,
    ...(info.appName ? { appName: info.appName } : {}),
    ...(info.organization ? { organization: info.organization } : {}),
    ...(info.role ? { role: info.role } : {}),
    dashboardUrl,
    ...(info.error ? { error: info.error } : {}),
  });
}

function finish(
  ui: CliUI,
  json: ReturnType<typeof createJsonEmitter>,
  status: WhoAmICommandStatus,
  fields: Record<string, unknown> & { message?: string }
): void {
  const verified = status === "verified";
  if (!json.enabled && fields.message) ui.log(fields.message);
  json.emit({ ok: verified, command: "whoami", status, loggedIn: verified, ...fields });
  if (!verified) process.exitCode = 1;
}
