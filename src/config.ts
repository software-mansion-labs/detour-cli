/** Beside `detour-experiments.config.json`. Holds only capture staging, and ignores itself. */
export const EXPERIMENTS_DIR = ".detour-experiments";

/** Hosted Detour Experiments dashboard; `DASHBOARD_URL_ENV` overrides it. */
export const BASE_URL =
  "https://detour-website-git-darwin-integration-v2-software-mansion.vercel.app";

/**
 * Env var holding the CLI Key for the CLI and MCP. It overrides the key `login` stored.
 * It has no `EXPO_PUBLIC_` prefix on purpose, so it can never be inlined into an app bundle.
 */
export const CLI_KEY_ENV = "DETOUR_CLI_KEY";

/** Env var holding the app's Publishable Key. Expo inlines `EXPO_PUBLIC_*` only in the app's own files. */
export const PUBLISHABLE_KEY_ENV = "EXPO_PUBLIC_DETOUR_API_KEY";

/** Env var holding the App ID. The app and the CLI read the same one. */
export const APP_ID_ENV = "EXPO_PUBLIC_DETOUR_APP_ID";

/** Env var naming another dashboard than the hosted one, for the CLI and MCP. */
export const DASHBOARD_URL_ENV = "EXPO_PUBLIC_DETOUR_DASHBOARD_URL";

/**
 * Env var holding a Vercel Deployment Protection bypass secret, for protected staging and preview dashboards.
 * Like `CLI_KEY_ENV` it has no `EXPO_PUBLIC_` prefix, so Expo can never inline the secret into an app bundle.
 */
export const PROTECTION_BYPASS_ENV = "VERCEL_PROTECTION_BYPASS";
