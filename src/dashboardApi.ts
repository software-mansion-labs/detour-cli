import { APP_ID_ENV, BASE_URL, CLI_KEY_ENV } from "./config";

/** The CLI Key and the App it belongs to: every Detour Experiments route needs both. */
export type DashboardAuth = {
  cliApiKey?: string | undefined;
  appId?: string | undefined;
};

export function experimentsApiUrl(): string {
  return `${BASE_URL}/api/experiments`;
}

/** Headers for a dashboard call, falling back to `DETOUR_CLI_KEY` and `EXPO_PUBLIC_DETOUR_APP_ID`. */
export function dashboardHeaders(auth?: DashboardAuth): Record<string, string> {
  const cliApiKey = auth?.cliApiKey ?? process.env[CLI_KEY_ENV];
  const appId = auth?.appId ?? process.env[APP_ID_ENV];
  return {
    ...(cliApiKey ? { Authorization: `Bearer ${cliApiKey}` } : {}),
    ...(appId ? { "X-App-ID": appId } : {}),
  };
}
