import crypto from "node:crypto";

export type WellKnownFile = "apple-app-site-association" | "assetlinks.json";

/** What one fetch of a `.well-known` file returned. `json` is set only for a 200 with a JSON body. */
export type WellKnownResult = {
  url: string;
  status: number | null;
  location?: string;
  json?: unknown;
  /** The dashboard's 404 for a host with no App, `{"error":"No entry found"}`. */
  detourNoEntry?: boolean;
  error?: string;
};

/** A User-Agent no server special-cases, as TN3155 suggests for checking that nothing blocks Apple's fetch. */
export function randomUserAgent(): string {
  return `links-doctor-${crypto.randomBytes(4).toString("hex")}`;
}

async function fetchJson(url: string, fetchImpl: typeof fetch, headers: Record<string, string> = {}): Promise<WellKnownResult> {
  let response: Response;
  try {
    response = await fetchImpl(url, { redirect: "manual", headers: { "User-Agent": randomUserAgent(), ...headers } });
  } catch (error) {
    const cause = (error as { cause?: { code?: string; message?: string } }).cause;
    return { url, status: null, error: cause?.code ?? cause?.message ?? (error instanceof Error ? error.message : String(error)) };
  }
  const result: WellKnownResult = { url, status: response.status };
  const location = response.headers.get("location");
  if (location) result.location = location;
  const text = await response.text().catch(() => "");
  try {
    const json = JSON.parse(text) as unknown;
    if (response.status === 200) result.json = json;
    if (response.status === 404 && (json as { error?: unknown } | null)?.error === "No entry found") result.detourNoEntry = true;
  } catch {
    if (response.status === 200) result.error = "the body is not JSON";
  }
  return result;
}

/** `https://<host>/.well-known/<file>`, without following redirects: Apple and Google do not follow them. */
export function fetchWellKnown(host: string, file: WellKnownFile, fetchImpl: typeof fetch = fetch): Promise<WellKnownResult> {
  return fetchJson(`https://${host}/.well-known/${file}`, fetchImpl);
}

/** The copy of a host's AASA that Apple's CDN serves to devices. */
export function fetchAppleCdnAasa(host: string, fetchImpl: typeof fetch = fetch): Promise<WellKnownResult> {
  return fetchJson(`https://app-site-association.cdn-apple.com/a/v1/${host}`, fetchImpl);
}

/** Google's Digital Asset Links verdict for one app and key; `linked` is false when Google omits it. */
export async function checkDigitalAssetLink(
  host: string,
  packageName: string,
  sha256: string,
  fetchImpl: typeof fetch = fetch
): Promise<{ linked: boolean; error?: string }> {
  const url = new URL("https://digitalassetlinks.googleapis.com/v1/assetlinks:check");
  url.searchParams.set("source.web.site", `https://${host}`);
  url.searchParams.set("relation", "delegate_permission/common.handle_all_urls");
  url.searchParams.set("target.androidApp.packageName", packageName);
  url.searchParams.set("target.androidApp.certificate.sha256Fingerprint", sha256);
  try {
    const response = await fetchImpl(url);
    const body = (await response.json().catch(() => ({}))) as { linked?: boolean; error?: { message?: string } };
    if (!response.ok) return { linked: false, error: body.error?.message ?? `HTTP ${response.status}` };
    return { linked: body.linked === true };
  } catch (error) {
    return { linked: false, error: error instanceof Error ? error.message : String(error) };
  }
}

/** The package names and fingerprints an `assetlinks.json` grants `handle_all_urls` to. */
export function parseAssetLinks(json: unknown): { packageName: string; fingerprints: string[] }[] {
  if (!Array.isArray(json)) return [];
  return json
    .filter((statement: { relation?: unknown }) => Array.isArray(statement.relation) && statement.relation.includes("delegate_permission/common.handle_all_urls"))
    .map((statement: { target?: { namespace?: unknown; package_name?: unknown; sha256_cert_fingerprints?: unknown } }) => ({
      namespace: statement.target?.namespace,
      packageName: typeof statement.target?.package_name === "string" ? statement.target.package_name : "",
      fingerprints: Array.isArray(statement.target?.sha256_cert_fingerprints)
        ? statement.target.sha256_cert_fingerprints.filter((item): item is string => typeof item === "string").map((item) => item.toUpperCase())
        : [],
    }))
    .filter((entry) => entry.namespace === "android_app" && entry.packageName)
    .map(({ packageName, fingerprints }) => ({ packageName, fingerprints }));
}
