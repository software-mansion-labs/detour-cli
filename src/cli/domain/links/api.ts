import { BASE_URL } from "../../../config";
import { dashboardHeaders, type DashboardAuth } from "../../../dashboardApi";
import { DashboardHttpError, dashboardFetch } from "../dashboard";

/** What to do about a dashboard error code on a links route; `cli` is the command prefix. */
function linksHint(code: string | null, status: number, cli: string): string | undefined {
  const hints: Record<string, string> = {
    unauthorized: `The key or App ID was rejected. Run \`${cli} login\` to get a CLI Key for this App.`,
    forbidden: "Changing short links or the signing identity needs an owner or admin; the CLI Key acts as the Member who created it.",
    payment_required: "This needs a paid plan: per-link and per-event stats, and more than 50 short links, are not on the free plan.",
    rate_limited: "Too many requests; wait a minute and try again.",
  };
  if (code && hints[code]) return hints[code];
  if (status === 402) return hints["payment_required"];
  if (status === 401) return hints["unauthorized"];
  if (status === 403) return hints["forbidden"];
  return undefined;
}

/** The body of a 2xx response; otherwise a `DashboardHttpError` with a links-specific hint. */
async function readLinksJson<T>(response: Response, cli: string): Promise<T> {
  if (response.ok) return (await response.json()) as T;
  const text = await response.text();
  let code: string | null = null;
  let message = text || response.statusText;
  let details: Record<string, unknown> = {};
  try {
    const parsed = JSON.parse(text) as unknown;
    if (parsed && typeof parsed === "object") {
      const { error, code: parsedCode, ...rest } = parsed as Record<string, unknown>;
      if (typeof parsedCode === "string") code = parsedCode;
      if (typeof error === "string") message = error;
      details = rest;
    }
  } catch {
    // not json
  }
  const issues = Array.isArray(details["issues"])
    ? (details["issues"] as { path?: unknown; message?: unknown }[]).map((issue) => `\n  ${String(issue.path ?? "")}: ${String(issue.message ?? "")}`).join("")
    : "";
  const hint = linksHint(code, response.status, cli);
  throw new DashboardHttpError(response.status, code, `Dashboard error (${response.status}): ${message}${issues}${hint ? `\n${hint}` : ""}`, details);
}

export type LinksRequest = {
  auth: DashboardAuth;
  cli: string;
  fetchImpl?: typeof fetch;
};

/** One call to a links route. A 429 is retried once when the dashboard asks to wait 10 s or less. */
export async function linksCall<T>(
  req: LinksRequest,
  method: "GET" | "POST" | "PATCH" | "DELETE",
  route: string,
  opts: { query?: Record<string, string | undefined>; body?: unknown; text?: boolean } = {}
): Promise<{ data: T; headers: Headers }> {
  const url = new URL(`${BASE_URL}${route}`);
  for (const [key, value] of Object.entries(opts.query ?? {})) {
    if (value !== undefined) url.searchParams.set(key, value);
  }
  const init: RequestInit = {
    method,
    headers: {
      ...dashboardHeaders(req.auth),
      ...(opts.body !== undefined ? { "Content-Type": "application/json" } : {}),
    },
    ...(opts.body !== undefined ? { body: JSON.stringify(opts.body) } : {}),
  };
  const send = () => (req.fetchImpl ? req.fetchImpl(url, init) : dashboardFetch(url.toString(), init));
  let response = await send();
  if (response.status === 429) {
    const wait = Number(response.headers.get("retry-after"));
    if (Number.isFinite(wait) && wait >= 0 && wait <= 10) {
      await new Promise((resolve) => setTimeout(resolve, wait * 1000));
      response = await send();
    }
  }
  if (opts.text && response.ok) return { data: (await response.text()) as T, headers: response.headers };
  return { data: await readLinksJson<T>(response, req.cli), headers: response.headers };
}

/** The body `PATCH /api/manage/signing-identity` takes; absent fields are left as they are. */
export type SigningIdentityInput = {
  bundleId?: string;
  teamId?: string;
  packageName?: string;
  certificateFingerprints?: string[];
  productionCertificate?: string;
  appStoreId?: string;
};

export type SigningIdentityResult = { missing: string[]; publishFailed: boolean };

/** Fills in the App's signing identity. Team ID, bundle ID and package name are written only when empty. */
export async function pushSigningIdentity(req: LinksRequest, input: SigningIdentityInput): Promise<SigningIdentityResult> {
  const { data } = await linksCall<SigningIdentityResult>(req, "PATCH", "/api/manage/signing-identity", { body: input });
  return data;
}
