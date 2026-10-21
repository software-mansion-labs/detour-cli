import type { ScreenMap } from "../types/screen-map";
import { experimentsApiUrl, dashboardHeaders, type DashboardAuth } from "../dashboardApi";
import {
  DashboardHttpError,
  dashboardFetch,
  experimentPageUrl,
  experimentsPageUrl,
  readJson,
} from "../cli/domain/dashboard";

type ScreenshotConsent = {
  version: number;
  grantedAt: string;
  method: "dashboard" | "tty";
};

export type ConsentStatus = {
  granted: boolean;
  requiredVersion: number;
  consent: ScreenshotConsent | null;
};

export const CONSENT_QUESTIONS = [
  "Is this a mobile app development environment, with no sensitive or production data on the simulator or device?",
  "Do you agree to upload screenshots of this app to Detour, where every Member of this Organization can see them?",
] as const;

/**
 * Where a Member grants Screenshot Consent: the Screens section of an
 * experiment's page, or the App's experiments list when no key is at hand.
 */
export function consentPageUrl(auth?: DashboardAuth, experimentKey?: string): Promise<string> {
  return experimentKey
    ? experimentPageUrl(experimentKey, auth)
    : experimentsPageUrl(auth);
}

export async function fetchConsent(auth?: DashboardAuth): Promise<ConsentStatus> {
  return readJson<ConsentStatus>(
    await dashboardFetch(`${experimentsApiUrl()}/consent/screenshots`, { headers: dashboardHeaders(auth) })
  );
}

/** Only ever called from a TTY-gated command; the MCP server cannot reach it. */
export async function grantConsent(
  auth?: DashboardAuth
): Promise<{ consent: ScreenshotConsent }> {
  return readJson<{ consent: ScreenshotConsent }>(
    await dashboardFetch(`${experimentsApiUrl()}/consent/screenshots`, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...dashboardHeaders(auth) },
      body: JSON.stringify({
        devEnvNoSensitiveData: true,
        uploadScreenshots: true,
        method: "tty",
      }),
    })
  );
}

async function checkAssets(hashes: string[], auth?: DashboardAuth): Promise<string[]> {
  const { missing } = await readJson<{ missing: string[] }>(
    await dashboardFetch(`${experimentsApiUrl()}/screens/assets/check`, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...dashboardHeaders(auth) },
      body: JSON.stringify({ hashes }),
    })
  );
  return missing;
}

async function putAsset(
  hash: string,
  bytes: Buffer,
  auth?: DashboardAuth
): Promise<"created" | "exists"> {
  const { status } = await readJson<{ status: "created" | "exists" }>(
    await dashboardFetch(`${experimentsApiUrl()}/screens/assets/${hash}`, {
      method: "PUT",
      headers: { "Content-Type": "image/png", ...dashboardHeaders(auth) },
      body: new Uint8Array(bytes),
    })
  );
  return status;
}

async function postMap(map: ScreenMap, auth?: DashboardAuth): Promise<void> {
  await readJson(
    await dashboardFetch(
      `${experimentsApiUrl()}/experiments/${encodeURIComponent(map.experimentKey)}/screens`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json", ...dashboardHeaders(auth) },
        body: JSON.stringify(map),
      }
    )
  );
}

/**
 * Uploads only what the dashboard is missing, then commits the map. A commit refused with
 * `asset_missing` re-uploads those assets and commits once more.
 */
export async function publishScreenMap(
  map: ScreenMap,
  assets: Map<string, Buffer>,
  auth?: DashboardAuth
): Promise<{ uploaded: number; skipped: number }> {
  const hashes = [...assets.keys()];
  let uploaded = await uploadAssets(await checkAssets(hashes, auth), assets, auth);

  try {
    await postMap(map, auth);
  } catch (error) {
    const missing = error instanceof DashboardHttpError && error.code === "asset_missing"
      ? error.details["missing"]
      : undefined;
    if (!Array.isArray(missing)) throw error;
    uploaded += await uploadAssets(missing.map(String), assets, auth);
    await postMap(map, auth);
  }
  return { uploaded, skipped: hashes.length - uploaded };
}

async function uploadAssets(
  hashes: string[],
  assets: Map<string, Buffer>,
  auth?: DashboardAuth
): Promise<number> {
  let uploaded = 0;
  for (const hash of hashes) {
    const bytes = assets.get(hash);
    if (!bytes) continue;
    if ((await putAsset(hash, bytes, auth)) === "created") uploaded += 1;
  }
  return uploaded;
}
