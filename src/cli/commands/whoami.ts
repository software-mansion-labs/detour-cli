import pc from "picocolors";
import type { CliUI } from "../ui/contract";
import type { ProjectConfig } from "../domain/config";
import { getCredentials, storedAppLabel } from "../domain/credentials";
import { dashboardBaseUrl, dashboardHeaders, type DashboardAuth } from "../../dashboardApi";
import { APP_ID_ENV, CLI_KEY_ENV } from "../../config";
import { getWhoAmI } from "../domain/dashboard";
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
  return `Not logged in: the dashboard at ${dashboardBaseUrl()} rejected the CLI Key for App "${storedAppLabel(app)}". Run \`${cli} login\` to store a new one.${fromEnv}`;
}

/** `config` is null outside any app: only `DETOUR_CLI_KEY` can then say who is logged in. */
export async function runWhoAmICommand(
  ui: CliUI,
  config: ProjectConfig | null,
  opts: WhoAmIOpts = {}
): Promise<void> {
  const json = createJsonEmitter(Boolean(opts.json), ui);
  const appId = config?.appId;
  const auth = { ...(appId ? { appId } : {}), ...getCredentials(appId) };
  const info = await getWhoAmI(auth);

  if (!info.loggedIn) {
    const message = notLoggedInMessage(auth, resolveCliCommand(config?.dir ?? process.cwd()));
    if (!json.enabled) {
      ui.log(message);
    }
    json.emit({
      ok: true,
      command: "whoami",
      loggedIn: false,
      message,
    });
    return;
  }

  const user = info.user || "User";
  const dashboardUrl = info.dashboardUrl || `${dashboardBaseUrl()}/`;

  if (!json.enabled) {
    ui.log(`App: ${pc.bold(user)}${info.role ? ` (${info.role})` : ""}`);
    ui.log(`Dashboard: ${pc.cyan(dashboardUrl)}`);
    if (info.error) ui.log(pc.yellow(`Not verified: ${info.error}`));
  }

  json.emit({
    ok: true,
    command: "whoami",
    loggedIn: true,
    user,
    appId: info.appId,
    ...(info.appName ? { appName: info.appName } : {}),
    ...(info.organization ? { organization: info.organization } : {}),
    ...(info.role ? { role: info.role } : {}),
    dashboardUrl,
    ...(info.error ? { error: info.error } : {}),
  });
}
