import type { ScreenMap } from "../types/screen-map";
import { experimentsApiUrl, dashboardHeaders, type DashboardAuth } from "../dashboardApi";
import { DashboardHttpError, dashboardFetch, readJson, withTermsLink } from "../cli/domain/dashboard";

/**
 * Response of `GET /api/experiments/terms`. Copy of detour-website `ExperimentsTermsStatus`
 * (`experimentsTermsServerService.ts`); change both together.
 */
export type ExperimentsTermsStatus = {
  /** True only for `requiredVersion`; an older acceptance does not count. */
  accepted: boolean;
  requiredVersion: string;
  /** Can be older than `requiredVersion`. */
  acceptedVersion: string | null;
  documents: { termsUrl: string; dpaUrl: string; trainingUrl: string };
  /** Null before the first acceptance. */
  trainingEnabled: boolean | null;
};

/** Read-only: an owner or admin accepts the terms in the dashboard's Experiments tab, never the CLI. */
export async function fetchTermsStatus(auth?: DashboardAuth): Promise<ExperimentsTermsStatus> {
  return readJson<ExperimentsTermsStatus>(
    await dashboardFetch(`${experimentsApiUrl()}/terms`, { headers: dashboardHeaders(auth) })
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

export function publishScreenMap(
  map: ScreenMap,
  assets: Map<string, Buffer>,
  auth?: DashboardAuth
): Promise<{ uploaded: number; skipped: number }> {
  return withTermsLink(() => uploadAndCommit(map, assets, auth), auth);
}

/** Uploads only the assets the dashboard lacks. On `asset_missing` it uploads those and commits again. */
async function uploadAndCommit(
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
