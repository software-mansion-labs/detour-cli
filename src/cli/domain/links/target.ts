import path from "node:path";
import { APP_ID_ENV } from "../../../config";
import type { DashboardAuth } from "../../../dashboardApi";
import { getCredentials, readCredentialsFile, storedAppLabel } from "../credentials";

/** What a links command acts on: a project directory, and the App when one could be chosen. */
export type LinksTarget = {
  projectDir: string;
  appId?: string;
  auth: DashboardAuth;
};

/**
 * Links commands work without `detour-experiments.config.json`. The App is `appId`, else the bound
 * config's, else `EXPO_PUBLIC_DETOUR_APP_ID`, else the only stored App.
 */
export function resolveLinksTarget(opts: {
  projectDir?: string | undefined;
  appId?: string | undefined;
  configAppId?: string | undefined;
  cwd?: string;
}): LinksTarget {
  const projectDir = path.resolve(opts.cwd ?? process.cwd(), opts.projectDir ?? ".");
  const stored = Object.keys(readCredentialsFile());
  const appId =
    opts.appId || opts.configAppId || process.env[APP_ID_ENV] || (stored.length === 1 ? stored[0] : undefined);
  const auth: DashboardAuth = { ...(appId ? { appId } : {}), ...getCredentials(appId) };
  return { projectDir, ...(appId ? { appId } : {}), auth };
}

/** Throws unless the target names an App with a CLI Key; the message says how to get one. */
export function requireLinksAuth(target: LinksTarget, cli: string): Required<Pick<DashboardAuth, "appId" | "cliApiKey">> {
  const { appId, cliApiKey } = target.auth;
  if (!appId) {
    const stored = Object.keys(readCredentialsFile());
    const choices = stored.length > 1 ? ` Stored Apps: ${stored.map((id) => `${storedAppLabel(id)} (${id})`).join(", ")}.` : "";
    throw new Error(`No App chosen: pass --app-id, set ${APP_ID_ENV}, or run \`${cli} login\`.${choices}`);
  }
  if (!cliApiKey) throw new Error(`No CLI Key for App "${storedAppLabel(appId)}". Run \`${cli} login\`.`);
  return { appId, cliApiKey };
}
