import { APP_ID_ENV, BASE_URL, CLI_KEY_ENV } from "./config";
import { APP_MAP_KEY } from "./types/screen-map";

/** The CLI Key and the App it belongs to: every Detour Experiments route needs both. */
export type DashboardAuth = {
  cliApiKey?: string | undefined;
  appId?: string | undefined;
};

export function experimentsApiUrl(): string {
  return `${BASE_URL}/api/experiments`;
}

/**
 * Where a key's Screen Map is committed and read. The whole App's route is a proposed contract:
 * detour-website has no `/api/experiments/screens` yet.
 */
export function screenMapUrl(experimentKey: string): string {
  return experimentKey === APP_MAP_KEY
    ? `${experimentsApiUrl()}/screens`
    : `${experimentsApiUrl()}/experiments/${encodeURIComponent(experimentKey)}/screens`;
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
