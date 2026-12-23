import {
  experimentsApiUrl,
  dashboardHeaders,
  screenMapUrl,
  type DashboardAuth,
} from "../../dashboardApi";
import { BASE_URL } from "../../config";

export const METRIC_DIRECTIONS = ["increase", "decrease"] as const;

/** The way a metric gets better. */
export type MetricDirection = (typeof METRIC_DIRECTIONS)[number];

/** A guardrail that is not one of the listed metrics. Its direction has no default. */
export type DashboardGuardrailMetric = { name: string; direction: MetricDirection };

export type DashboardMetricDef = {
  name: string;
  type: string;
  label?: string | undefined;
  isPrimary?: boolean | undefined;
  /** Also a guardrail; the dashboard then requires a `direction`. */
  isGuardrail?: boolean | undefined;
  /** Absent is `increase` for the primary metric. */
  direction?: MetricDirection | undefined;
  denominator?: string | undefined;
  funnelSteps?: string[] | undefined;
};

import type { AppNames } from "./credentials";
import { resolveCliCommand } from "./resolve-cli";
import { concludeRefusal } from "./split-check";

/**
 * The planner's inputs when the parameters were chosen (`experiments.stat_plan`).
 * Only explains them; the stored parameters stay the source of truth.
 */
export type DashboardStatPlan = {
  solveFor: "sampleSize" | "mde";
  preset: "standard" | "highStakes" | "exploratory" | "custom";
  baseline:
    | { type: "proportion"; rate: number; source: "historical" | "manual" }
    | { type: "mean"; mean: number; stdDev: number; source: "historical" | "manual" };
  windowDays: number | null;
  dailyDevices: number | null;
  availableUsers: number | null;
  plannedAt: string;
};

export type DashboardExperiment = {
  key: string;
  /** The human name. Absent from dashboards older than names. */
  name?: string | undefined;
  kind?: "experiment" | "flag" | undefined;
  description?: string | undefined;
  status: string;
  rolloutPercent?: number | undefined;
  variantWeights?: Record<string, number> | null | undefined;
  variants?: string[] | null | undefined;
  /** Display labels by variant letter, e.g. `{ B: "Get it today" }`. */
  variantLabels?: Record<string, string> | null | undefined;
  /** What remote config sends with each variant, by letter. */
  payloads?: Record<string, Record<string, unknown>> | null | undefined;
  winner?: string | null | undefined;
  /**
   * The devices it is limited to: conditions a device must all match. Null is
   * everyone. Set on the dashboard only; no command sends one.
   */
  audience?: { attribute: string; operator: string; values: string[] }[] | null | undefined;
  metric?: string | null | undefined;
  metricType?: string | null | undefined;
  denominatorMetric?: string | null | undefined;
  funnelSteps?: string[] | null | undefined;
  metricsConfig?: DashboardMetricDef[] | null | undefined;
  targetMde?: number | null | undefined;
  alpha?: number | null | undefined;
  power?: number | null | undefined;
  requiredSampleSize?: number | null | undefined;
  guardrailMetrics?: DashboardGuardrailMetric[] | null | undefined;
  statPlan?: DashboardStatPlan | null | undefined;
  /** When the first production Exposure arrived. */
  firstExposureAt?: string | null | undefined;
  /**
   * When the first production Exposure of a counted traffic setting arrived. From then on the
   * statistical parameters are locked: changing them needs `unlockStats`.
   */
  firstCountedExposureAt?: string | null | undefined;
  paths?: ({ A?: string | undefined; B?: string | undefined; entry?: string | undefined } & Record<string, string | undefined>) | null | undefined;
};

/** One guardrail metric of one treatment, compared with A. */
export type DashboardGuardrailResult = {
  name: string;
  rateControl: number;
  rateTreatment: number;
  lift: number | null;
  pValue: number | null;
  sequentialPValue: number | null;
  status: "pass" | "fail" | "pending";
  reason: string;
};

/**
 * `ship_<variant>` is lower case, for any arm; `ship_a` keeps the control. `srm` is an experiment's
 * failed sample ratio check: there is no result to act on.
 */
export type DashboardDecision = "keep_running" | "no_difference" | "srm" | `ship_${string}`;

/** How one treatment compares with A on the stats' metric. */
export type DashboardTreatment = {
  lift: number | null;
  pValue: number | null;
  sequentialPValue: number | null;
  zScore: number | null;
  confidenceInterval: {
    absolute: [number, number];
    relative: [number, number];
    confidenceLevel: number;
  } | null;
  requiredSampleSize: { perVariant: number; total: number } | null;
  decision: DashboardDecision;
  decisionReason: string;
  /** The guardrail that rejected this treatment, when one did. */
  blockingGuardrail?: string | undefined;
  guardrails: DashboardGuardrailResult[];
};

/** Copy of detour-website `ExperimentStats` in `lib/experiments/types.ts`; change both together. */
export type DashboardStats = {
  metric: string | null;
  /** By variant letter; A is always one of them. */
  variants: Record<string, { exposures: number; converters: number; conversionRate: number }>;
  /** By variant letter, for every variant but A. */
  treatments: Record<string, DashboardTreatment>;
  /** The item's decision, combined from its treatments'. */
  decision: DashboardDecision;
  decisionReason: string;
  insufficientData: boolean;
  /** Counted exposures; `devExposures` and `prodExposures` count every one received. */
  totalExposures: number;
  devExposures: number;
  prodExposures: number;
  requiredSampleSize: { perVariant: number; total: number } | null;
  sampleSizeProgress: number | null;
  /** The statistical inputs the decision was computed with. */
  statParams: {
    targetMde: number;
    alpha: number;
    alphaPerComparison: number;
    power: number;
    preRegistered: { targetMde: boolean; alpha: boolean; power: boolean; requiredSampleSize: boolean };
  };
  /**
   * Whether the counted End Users are split as the traffic settings they were assigned under split
   * them. `pending` under 100 End Users. A flag's can fail without `decision` saying so.
   */
  sampleRatio: {
    status: "pending" | "ok" | "mismatch";
    total: number;
    /** By variant: how many of `total` the split gives it. */
    expected: Record<string, number>;
    /** By variant: how many were recorded in it. */
    observed: Record<string, number>;
    chiSquare: number | null;
    pValue: number | null;
  };
  /** A completed experiment's results, frozen when it completed. */
  frozen?: boolean | undefined;
};

export class DashboardHttpError extends Error {
  readonly status: number;
  readonly code: string | null;
  /** The error body's other fields, e.g. `missing` on `asset_missing`. */
  readonly details: Record<string, unknown>;

  constructor(
    status: number,
    code: string | null,
    message: string,
    details: Record<string, unknown> = {}
  ) {
    super(message);
    this.name = "DashboardHttpError";
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

/**
 * What to do about a dashboard error code, appended to its message.
 * Its commands are spelled for the working directory: the code has no project root here.
 */
function errorHint(code: string): string | undefined {
  const cli = resolveCliCommand(process.cwd());
  const hints: Record<string, string> = {
    unauthorized: `The key or App ID was rejected. Run \`${cli} login\` to get a CLI Key for this App.`,
    payment_required: "This App's plan doesn't include experiments.",
    forbidden:
      "Changing experiments or screenshots needs an owner or admin; the CLI Key acts as the Member who created it.",
    terms_required: `${termsNotAccepted()}. ${termsAcceptStep()}`,
    quota_exceeded: "A Screen Map holds at most 60 screenshots, and an App at most 250 MB.",
    payload_too_large: "A screenshot must be at most 2 MB.",
    rate_limited: "Too many requests; wait a minute and try again.",
  };
  return hints[code];
}

/** A dashboard error's `code` and body fields, so a caller can branch on them instead of the message. */
export function errorFields(error: unknown): {
  code?: string;
  details?: Record<string, unknown>;
} {
  if (!(error instanceof DashboardHttpError)) return {};
  return {
    ...(error.code ? { code: error.code } : {}),
    ...(Object.keys(error.details).length > 0 ? { details: error.details } : {}),
  };
}

/** `acceptedVersion` is set when the Organization accepted only an earlier version of the terms. */
export function termsNotAccepted(acceptedVersion?: string | null): string {
  const earlier = acceptedVersion ? " (it accepted an earlier version)" : "";
  return `This Organization hasn't accepted the current Experiments terms${earlier}`;
}

/** Ends with the URL when one is given, so a terminal can still open it. */
export function termsAcceptStep(acceptUrl?: string): string {
  const open = acceptUrl ? ` Open ${acceptUrl}` : "";
  return `An owner or admin accepts them in the dashboard's Experiments tab; the CLI and coding agents cannot.${open}`;
}

/** The CLI's own refusal, shaped like the dashboard's so `--json` and MCP callers branch on one `code`. */
export function termsRequiredError(
  message: string,
  details: { acceptUrl: string; requiredVersion: string }
): DashboardHttpError {
  return new DashboardHttpError(403, "terms_required", message, details);
}

/** Rethrows a `terms_required` error with the acceptance page URL in its message and `details.acceptUrl`. */
export async function withTermsLink<T>(call: () => Promise<T>, auth?: DashboardAuth): Promise<T> {
  try {
    return await call();
  } catch (error) {
    if (!(error instanceof DashboardHttpError) || error.code !== "terms_required") throw error;
    const acceptUrl = await experimentsPageUrl(auth).catch(() => null);
    if (!acceptUrl) throw error;
    throw new DashboardHttpError(error.status, error.code, `${error.message}\n${acceptUrl}`, {
      ...error.details,
      acceptUrl,
    });
  }
}

/** Appended to the dashboard's conflict when the statistical plan is locked. */
const STAT_LOCK_HINT =
  "Real users are already in this experiment, so its statistical plan is locked. Re-run with --unlock (MCP: unlockStats: true) to change it anyway.";

/**
 * Whether the dashboard refused to change a locked statistical plan: the parameters, guardrails, primary
 * metric or compared variants of an experiment that already has production traffic.
 */
export function isStatLockError(error: unknown): error is DashboardHttpError {
  return (
    error instanceof DashboardHttpError &&
    error.code === "conflict" &&
    error.details["lock"] === "stat_params"
  );
}

const MAX_PLAIN_ERROR = 300;

/** A failed reply's body when it is a short line of text; a page of HTML or a long body gives "". */
function plainErrorBody(text: string): string {
  const body = text.trim();
  return body.startsWith("<") || body.length > MAX_PLAIN_ERROR ? "" : body;
}

/**
 * The body of a 2xx response; otherwise a `DashboardHttpError` carrying the
 * dashboard's `{ error, code, ...details }` envelope.
 */
export async function readJson<T>(response: Response): Promise<T> {
  if (!response.ok) {
    const text = await response.text();
    let code: string | null = null;
    let message = plainErrorBody(text) || response.statusText || "no details";
    let details: Record<string, unknown> = {};
    let enveloped = false;
    try {
      const parsed = JSON.parse(text);
      if (parsed && typeof parsed === "object") {
        const { error, code: parsedCode, ...rest } = parsed as Record<string, unknown>;
        if (typeof parsedCode === "string") code = parsedCode;
        if (typeof error === "string") message = error;
        details = rest;
        enveloped = true;
      }
    } catch {
      // not json
    }
    const hint =
      code === "conflict" && details["lock"] === "stat_params"
        ? STAT_LOCK_HINT
        : code
          ? errorHint(code)
          : response.status === 404 && !enveloped
            ? `The dashboard at ${BASE_URL} has no such endpoint, so it may not support this command yet.`
            : undefined;
    throw new DashboardHttpError(
      response.status,
      code,
      `Dashboard error (${response.status}): ${message}${hint ? `\n${hint}` : ""}`,
      details
    );
  }
  return (await response.json()) as T;
}

export type { DashboardAuth };

const TLS_TRUST_CODES = new Set([
  "SELF_SIGNED_CERT_IN_CHAIN",
  "DEPTH_ZERO_SELF_SIGNED_CERT",
  "UNABLE_TO_VERIFY_LEAF_SIGNATURE",
  "CERT_HAS_EXPIRED",
]);

/**
 * Undici reports every network failure as `fetch failed` and keeps the useful
 * part (`code`, `message`) on `error.cause`, which a bare `error.message` drops.
 */
export function describeFetchError(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  const cause = (error as { cause?: { code?: unknown; message?: unknown } } | null)?.cause;
  const code = typeof cause?.code === "string" ? cause.code : undefined;
  const detail = code ?? (typeof cause?.message === "string" ? cause.message : undefined);
  if (!detail) return message;

  let hint: string | undefined;
  if (code && TLS_TRUST_CODES.has(code)) {
    hint =
      "Node does not trust the dashboard's certificate. For a local mkcert dashboard run with " +
      '`NODE_OPTIONS=--use-system-ca` or `NODE_EXTRA_CA_CERTS="$(mkcert -CAROOT)/rootCA.pem"`.';
  } else if (code === "ECONNREFUSED") {
    hint = `Is the dashboard running at \`${BASE_URL}\`?`;
  }
  return hint ? `${message}: ${detail}. ${hint}` : `${message}: ${detail}`;
}

/** `fetch`, with network failures rethrown under a message that names their cause. */
export async function dashboardFetch(url: string, init?: RequestInit): Promise<Response> {
  try {
    return await fetch(url, init);
  } catch (error) {
    throw Object.assign(new Error(describeFetchError(error)), { cause: error });
  }
}

/** An Experiment as `/api/experiments/experiments` returns it. */
type ExperimentRecord = Omit<DashboardExperiment, "metric" | "metricType" | "denominatorMetric" | "funnelSteps" | "metricsConfig"> & {
  metrics?: DashboardMetricDef[] | null | undefined;
};

/**
 * The dashboard keeps every metric in `metrics`; the CLI and MCP tools still
 * read the primary one through the flat `metric*` fields, so both are filled.
 */
function toDashboardExperiment(record: ExperimentRecord): DashboardExperiment {
  const { metrics, ...rest } = record;
  const primary = metrics?.find((m) => m.isPrimary) ?? metrics?.[0];
  return {
    ...rest,
    metric: primary?.name ?? null,
    metricType: primary?.type ?? null,
    denominatorMetric: primary?.denominator ?? null,
    funnelSteps: primary?.funnelSteps ?? null,
    metricsConfig: metrics ?? null,
  };
}

/** The dashboard's write bodies call the metric list `metrics`; an unknown field is dropped silently. */
function toWriteBody<T extends { metricsConfig?: unknown }>(body: T) {
  const { metricsConfig, ...rest } = body;
  return metricsConfig === undefined ? rest : { ...rest, metrics: metricsConfig };
}

/** Why the dashboard is not up, or null when it is. */
async function healthProblem(auth?: DashboardAuth): Promise<string | null> {
  try {
    const res = await dashboardFetch(`${experimentsApiUrl()}/health`, {
      headers: dashboardHeaders(auth),
    });
    return res.ok ? null : `Dashboard unreachable (HTTP ${res.status})`;
  } catch (error) {
    return `Dashboard unreachable: ${error instanceof Error ? error.message : String(error)}`;
  }
}

/** Whether the dashboard is up. Public: it says nothing about the key. */
export async function healthCheck(auth?: DashboardAuth): Promise<boolean> {
  return (await healthProblem(auth)) === null;
}

/** Up, and the key and App ID work: listing experiments is the check. */
export async function dashboardHealth(auth?: DashboardAuth): Promise<{
  ok: boolean;
  experimentCount: number;
  error?: string;
}> {
  const problem = await healthProblem(auth);
  if (problem) {
    return { ok: false, experimentCount: 0, error: problem };
  }
  try {
    const experiments = await listExperiments(auth);
    return { ok: true, experimentCount: experiments.length };
  } catch (error) {
    return {
      ok: false,
      experimentCount: 0,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

export async function listExperiments(auth?: DashboardAuth): Promise<DashboardExperiment[]> {
  const data = await readJson<{ experiments: ExperimentRecord[] }>(
    await dashboardFetch(`${experimentsApiUrl()}/experiments`, {
      headers: dashboardHeaders(auth),
    })
  );
  return (data.experiments ?? []).map(toDashboardExperiment);
}

export async function getExperiment(
  key: string,
  auth?: DashboardAuth
): Promise<DashboardExperiment> {
  const data = await readJson<{ experiment: ExperimentRecord }>(
    await dashboardFetch(`${experimentsApiUrl()}/experiments/${encodeURIComponent(key)}`, {
      headers: dashboardHeaders(auth),
    })
  );
  return toDashboardExperiment(data.experiment);
}

/**
 * The current version of the App's remote config. The dashboard counts an Exposure under the
 * traffic settings of the version it carries, so a made-up one must carry this to be counted.
 */
export async function getConfigVersion(auth?: DashboardAuth): Promise<number> {
  const data = await readJson<{ version?: unknown }>(
    await dashboardFetch(`${experimentsApiUrl()}/remote-config`, {
      headers: dashboardHeaders(auth),
    })
  );
  if (typeof data.version !== "number") {
    throw new Error("The dashboard's remote config has no config version.");
  }
  return data.version;
}

type ExperimentStatsQuery = {
  metric?: string | undefined;
  range?: string | undefined;
  channel?: string | undefined;
  includeDev?: boolean | undefined;
};

export async function getExperimentStats(
  key: string,
  auth?: DashboardAuth,
  query: ExperimentStatsQuery = {}
): Promise<DashboardStats> {
  const params = new URLSearchParams();
  if (query.metric) params.set("metric", query.metric);
  if (query.range) params.set("range", query.range);
  if (query.channel) params.set("channel", query.channel);
  if (query.includeDev) params.set("includeDev", "true");
  const qs = params.toString();
  const suffix = qs ? `?${qs}` : "";
  const data = await readJson<{ stats: DashboardStats; frozen?: boolean }>(
    await dashboardFetch(
      `${experimentsApiUrl()}/experiments/${encodeURIComponent(key)}/stats${suffix}`,
      {
        headers: dashboardHeaders(auth),
      }
    )
  );
  return { ...data.stats, ...(data.frozen !== undefined ? { frozen: data.frozen } : {}) };
}

type CreateExperimentOptions = {
  ifExists?: "fail" | "update" | "overwrite";
  /** Told the count so far each time an overwrite has to be sent again. */
  onRemovingExposures?: (removedExposures: number) => void;
};

/**
 * Without `name` the dashboard derives one from `key`. An overwrite is sent again while the dashboard
 * answers `done: false`: it is still removing the old record's exposures, one batch per request.
 */
export async function createExperiment(
  body: {
    /**
     * Always sent, even when a name is: a dashboard older than names derives
     * nothing and drops `name`.
     */
    key: string;
    name?: string | undefined;
    description?: string | undefined;
    kind?: "experiment" | "flag" | undefined;
    metric?: string | undefined;
    metricType?: string | undefined;
    metricDirection?: MetricDirection | undefined;
    denominatorMetric?: string | undefined;
    funnelSteps?: string[] | undefined;
    metricsConfig?: DashboardMetricDef[] | undefined;
    targetMde?: number | undefined;
    alpha?: number | undefined;
    power?: number | undefined;
    requiredSampleSize?: number | undefined;
    guardrailMetrics?: DashboardGuardrailMetric[] | undefined;
    statPlan?: DashboardStatPlan | null | undefined;
    unlockStats?: boolean | undefined;
    rolloutPercent?: number | undefined;
    variants?: string[] | undefined;
    variantWeights?: Record<string, number> | undefined;
    variantLabels?: Record<string, string> | undefined;
    paths?: ({ A?: string | undefined; B?: string | undefined; entry?: string | undefined } & Record<string, string | undefined>) | null | undefined;
  },
  auth?: DashboardAuth,
  options?: CreateExperimentOptions
): Promise<{ experiment: DashboardExperiment; existed?: boolean }> {
  const payload = {
    ...toWriteBody(body),
    ...(options?.ifExists ? { ifExists: options.ifExists } : {}),
  };
  let removedExposures = 0;
  for (;;) {
    const data = await withTermsLink(
      async () =>
        readJson<{
          experiment?: ExperimentRecord;
          existed?: boolean;
          removedExposures?: number;
          done?: boolean;
        }>(
          await dashboardFetch(`${experimentsApiUrl()}/experiments`, {
            method: "POST",
            headers: { "Content-Type": "application/json", ...dashboardHeaders(auth) },
            body: JSON.stringify(payload),
          })
        ),
      auth
    );
    if (data.experiment) {
      return {
        experiment: toDashboardExperiment(data.experiment),
        ...(data.existed !== undefined ? { existed: data.existed } : {}),
      };
    }
    if (data.done !== false) {
      throw new Error(`The dashboard answered the create of "${body.key}" without the experiment.`);
    }
    removedExposures += data.removedExposures ?? 0;
    options?.onRemovingExposures?.(removedExposures);
  }
}

/** `body.key` names the Experiment; the rest is the patch. */
export async function patchExperiment(
  body: { key: string } & Record<string, unknown>,
  auth?: DashboardAuth
): Promise<DashboardExperiment> {
  const { key, ...patch } = body;
  const data = await withTermsLink(
    async () =>
      readJson<{ experiment: ExperimentRecord }>(
        await dashboardFetch(`${experimentsApiUrl()}/experiments/${encodeURIComponent(key)}`, {
          method: "PATCH",
          headers: { "Content-Type": "application/json", ...dashboardHeaders(auth) },
          body: JSON.stringify(toWriteBody(patch)),
        })
      ),
    auth
  );
  return toDashboardExperiment(data.experiment);
}

/** An event as `detour mock` generates it, before it is split for upload. */
export type DashboardEventInput = {
  type?: "exposure" | "outcome";
  experimentKey: string;
  variant: "A" | "B" | string;
  userId?: string;
  source?: string;
  isDev?: boolean;
  timestamp?: number;
  metric?: string;
  value?: number;
  /** Funnel position, 1-based. */
  step?: number;
  /** What the mock device says about itself; see `mockDeviceAttributes`. */
  platform?: "ios" | "android";
  appVersion?: string;
  osVersion?: string;
  locale?: string;
  updateId?: string;
  channel?: string;
  runtimeVersion?: string;
  isEmbedded?: boolean;
  context?: Record<string, unknown>;
};

/** One Exposure as `POST /api/experiments/exposures` takes it. The dashboard stores an `id` once per App. */
export type ExposureInput = {
  type: "exposure";
  id: string;
  experimentKey: string;
  variant: string;
  deviceId: string;
  source?: string;
  isDev?: boolean;
  /** The remote config version it was assigned under; see {@link getConfigVersion}. */
  configVersion?: number;
  timestamp?: number;
  platform?: "ios" | "android";
  appVersion?: string;
  osVersion?: string;
  locale?: string;
  channel?: string;
  isEmbedded?: boolean;
};

/** One App Event as `POST /api/analytics/event` takes it: an Outcome is one. */
export type AppEventInput = {
  event_id: string;
  event_name: string;
  timestamp: string;
  device_id: string;
  platform: "ios" | "android";
  data?: Record<string, unknown>;
};

type IngestRejection = { index: number; error: string };

/** The dashboard's per-request batch limits. */
const EXPOSURES_PER_REQUEST = 50;
const APP_EVENTS_PER_REQUEST = 100;

function chunk<T>(items: T[], size: number): T[][] {
  const chunks: T[][] = [];
  for (let i = 0; i < items.length; i += size) chunks.push(items.slice(i, i + size));
  return chunks;
}

/**
 * Stores Exposures. The key must be the App's Publishable Key or a CLI Key whose Member is an
 * owner or admin. `rejected` indexes are into `exposures`.
 */
export async function postExposures(
  exposures: ExposureInput[],
  auth?: DashboardAuth
): Promise<{ accepted: number; ignored: number; rejected: IngestRejection[] }> {
  const total = { accepted: 0, ignored: 0, rejected: [] as IngestRejection[] };
  let offset = 0;
  for (const batch of chunk(exposures, EXPOSURES_PER_REQUEST)) {
    const result = await readJson<{
      accepted: number;
      ignored: number;
      rejected: IngestRejection[];
    }>(
      await dashboardFetch(`${experimentsApiUrl()}/exposures`, {
        method: "POST",
        headers: { "Content-Type": "application/json", ...dashboardHeaders(auth) },
        body: JSON.stringify({ events: batch }),
      })
    );
    total.accepted += result.accepted;
    total.ignored += result.ignored;
    for (const r of result.rejected ?? []) total.rejected.push({ ...r, index: r.index + offset });
    offset += batch.length;
  }
  return total;
}

/**
 * Stores App Events through Detour's analytics ingest. Only the App's Publishable Key may log
 * them. `sdk` is recorded as the events' `sdk_source`.
 */
export async function postAppEvents(
  events: AppEventInput[],
  auth: { detourApiKey: string; appId?: string | undefined },
  sdk: string
): Promise<{ accepted: number; duplicates: number; rejected: IngestRejection[] }> {
  const total = { accepted: 0, duplicates: 0, rejected: [] as IngestRejection[] };
  let offset = 0;
  for (const batch of chunk(events, APP_EVENTS_PER_REQUEST)) {
    const result = await readJson<{
      accepted: number;
      duplicates: number;
      rejected: IngestRejection[];
    }>(
      await dashboardFetch(`${BASE_URL}/api/analytics/event`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          ...dashboardHeaders({ appId: auth.appId }),
          Authorization: `Bearer ${auth.detourApiKey}`,
          "X-SDK": sdk,
        },
        body: JSON.stringify({ events: batch }),
      })
    );
    total.accepted += result.accepted;
    total.duplicates += result.duplicates;
    for (const r of result.rejected ?? []) total.rejected.push({ ...r, index: r.index + offset });
    offset += batch.length;
  }
  return total;
}

/**
 * One request of a reset. The dashboard removes exposures for a bounded time per request, and only
 * an explicit `done: false` means some are left and the request is to be sent again.
 */
export async function resetExperimentEventsStep(
  key: string,
  auth?: DashboardAuth,
  options: { mockOnly?: boolean | undefined } = {}
): Promise<{ removedExposures: number; done: boolean }> {
  const query = options.mockOnly ? "?source=mock" : "";
  const data = await readJson<{ removedExposures: number; done?: boolean }>(
    await dashboardFetch(`${experimentsApiUrl()}/experiments/${encodeURIComponent(key)}/exposures${query}`, {
      method: "DELETE",
      headers: dashboardHeaders(auth),
    })
  );
  return { removedExposures: data.removedExposures, done: data.done !== false };
}

/**
 * Deletes the Experiment's Exposures, which resets its results: all of them, or with `mockOnly`
 * those `mock` generated. Outcomes are App Events other features read, so they stay.
 */
export async function resetExperimentEvents(
  key: string,
  auth?: DashboardAuth,
  options: { mockOnly?: boolean | undefined } = {}
): Promise<{ ok: true; key: string; removedExposures: number }> {
  let removedExposures = 0;
  for (;;) {
    const step = await resetExperimentEventsStep(key, auth, options);
    removedExposures += step.removedExposures;
    if (step.done) return { ok: true, key, removedExposures };
  }
}

/** Pause and continue refuse a concluded item: only the Dashboard reopens one, and it drops the Winner. */
export function assertNotConcluded(experiment: DashboardExperiment, cli: string): void {
  if (experiment.status !== "completed" && !experiment.winner) return;
  throw new Error(
    `Experiment ${experiment.key} is concluded. Reopen it on the Dashboard (Actions → Continue), ` +
      `or run ${cli} conclude ${experiment.key} to remove it from the code.`
  );
}

/** `cli`: the command prefix for the project; the working directory's when omitted. */
export async function pauseExperiment(
  key: string,
  auth?: DashboardAuth,
  cli: string = resolveCliCommand(process.cwd())
): Promise<DashboardExperiment> {
  assertNotConcluded(await getExperiment(key, auth), cli);
  return patchExperiment({ key, status: "paused", winner: null }, auth);
}

/** `cli`: the command prefix for the project; the working directory's when omitted. */
export async function continueExperiment(
  key: string,
  auth?: DashboardAuth,
  cli: string = resolveCliCommand(process.cwd())
): Promise<DashboardExperiment> {
  assertNotConcluded(await getExperiment(key, auth), cli);
  return patchExperiment({ key, winner: null, status: "running" }, auth);
}

export async function setRollout(
  key: string,
  rolloutPercent: number,
  auth?: DashboardAuth
): Promise<DashboardExperiment> {
  return patchExperiment({ key, rolloutPercent }, auth);
}

/**
 * Marks the experiment completed with a Winner, unless `concludeRefusal` stops it. An item whose
 * kind cannot be read is held to an experiment's rule.
 */
export async function completeExperimentRemote(
  key: string,
  winner: string,
  { override = false, force = false }: { override?: boolean; force?: boolean } = {},
  auth?: DashboardAuth
): Promise<DashboardExperiment> {
  const [stats, experiment] = await Promise.all([
    getExperimentStats(key, auth),
    getExperiment(key, auth).catch(() => undefined),
  ]);
  const refusal = concludeRefusal(
    key,
    stats,
    { override, force, isFlag: experiment?.kind === "flag" },
    {
      force: "Pass force: true (or CLI --force) to conclude anyway.",
      override: "Pass override: true or force: true (CLI --override or --force) to conclude anyway.",
    }
  );
  if (refusal) throw new Error(refusal.message);
  return patchExperiment({ key, winner, status: "completed" }, auth);
}

type ExperimentScreensResult = {
  /**
   * `no_map`: the experiment exists but nothing was published for it yet;
   * `unknown_version`: `versionId` isn't one of its versions.
   */
  status: "found" | "not_found" | "no_map" | "unknown_version";
  experimentKey: string;
  versionId?: string;
  generatedAt?: string;
  screens: unknown[];
  /** Newest first. */
  versions?: unknown[];
  /** Whether this is the version frozen with the experiment's results. */
  frozen?: boolean;
  latest?: string;
  /** A signed URL per screenshot hash, valid for an hour. */
  assetUrls?: Record<string, string>;
};

/** Codes of detour-website `experimentsErrors.ts` for the screens 404s; change both together. */
const SCREENS_STATUS_BY_CODE: Record<string, ExperimentScreensResult["status"]> = {
  no_screen_map: "no_map",
  unknown_screen_map_version: "unknown_version",
};

/**
 * The dashboard answers 404 for three cases; its error `code` tells them apart.
 * `APP_MAP_KEY` as the key reads the map of the whole App.
 */
export async function getExperimentScreens(
  key: string,
  auth?: DashboardAuth,
  versionId?: string
): Promise<ExperimentScreensResult> {
  const params = versionId ? `?version=${encodeURIComponent(versionId)}` : "";
  try {
    const data = await readJson<{
      map?: { experimentKey?: string; generatedAt?: string; screens?: unknown[] };
      versionId?: string;
      versions?: unknown[];
      frozen?: boolean;
      latest?: string;
      assetUrls?: Record<string, string>;
    }>(
      await dashboardFetch(`${screenMapUrl(key)}${params}`, { headers: dashboardHeaders(auth) })
    );
    return {
      status: "found",
      experimentKey: data.map?.experimentKey ?? key,
      ...(data.versionId ? { versionId: data.versionId } : {}),
      ...(data.map?.generatedAt ? { generatedAt: data.map.generatedAt } : {}),
      screens: data.map?.screens ?? [],
      ...(data.versions ? { versions: data.versions } : {}),
      ...(data.frozen !== undefined ? { frozen: data.frozen } : {}),
      ...(data.latest ? { latest: data.latest } : {}),
      ...(data.assetUrls ? { assetUrls: data.assetUrls } : {}),
    };
  } catch (error) {
    if (error instanceof DashboardHttpError && error.status === 404) {
      const status = SCREENS_STATUS_BY_CODE[error.code ?? ""] ?? "not_found";
      return { status, experimentKey: key, screens: [] };
    }
    throw error;
  }
}

/**
 * `no_key`: there was no key or no App, so the dashboard was not asked.
 * `unverified`: the dashboard did not answer, for example offline.
 */
export type WhoAmIStatus = "verified" | "no_key" | "rejected" | "unverified";

export type WhoAmIResult = {
  /** Stays true offline, with `error` set: only a missing or rejected key makes it false. */
  loggedIn: boolean;
  status: WhoAmIStatus;
  user?: string | undefined;
  appId?: string | undefined;
  appName?: string | undefined;
  organization?: string | undefined;
  role?: string | undefined;
  /** The Organization's dashboard root, ending in `/`. */
  dashboardUrl?: string | undefined;
  /** Set when the dashboard couldn't confirm the key: offline, or an error other than a rejected key. */
  error?: string | undefined;
};

/** `GET /api/experiments/whoami`: the App and Organization the key acts on, and as whom. */
type WhoAmIResponse = {
  app: { id: string; name: string };
  organization: { id: string; name: string; subdomain: string };
  actor: { kind: string; role?: string; keyLabel?: string };
  dashboardUrl?: string;
};

/** Offline, it answers from the stored credentials and sets `error`. */
export async function getWhoAmI(auth?: DashboardAuth): Promise<WhoAmIResult> {
  const headers = dashboardHeaders(auth);
  const appId = headers["X-App-ID"];
  if (!headers["Authorization"] || !appId) {
    return { loggedIn: false, status: "no_key" };
  }

  let res: Response;
  try {
    res = await dashboardFetch(`${experimentsApiUrl()}/whoami`, { headers });
  } catch (error) {
    return {
      loggedIn: true,
      status: "unverified",
      user: appId,
      appId,
      dashboardUrl: `${BASE_URL}/`,
      error: `Dashboard unreachable: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
  if (res.status === 401) {
    return { loggedIn: false, status: "rejected" };
  }
  try {
    const data = await readJson<WhoAmIResponse>(res);
    return {
      loggedIn: true,
      status: "verified",
      user: `${data.organization.name} / ${data.app.name}`,
      appId: data.app.id,
      appName: data.app.name,
      organization: data.organization.name,
      ...(data.actor.role ? { role: data.actor.role } : {}),
      dashboardUrl: data.dashboardUrl ?? `${BASE_URL}/`,
    };
  } catch (error) {
    return {
      loggedIn: true,
      status: "unverified",
      user: appId,
      appId,
      dashboardUrl: `${BASE_URL}/`,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

/** What `/api/experiments/cli-login/exchange` trades a login code for. */
export type LoginKeys = { cliKey: string; appId: string; publishableKey: string };

/**
 * Why a login code was not traded for keys. `refused` carries the dashboard's own
 * `error` text in `serverMessage`, without the hints `readJson` adds for other routes.
 */
export class LoginExchangeError extends Error {
  readonly reason: "unreachable" | "refused" | "invalid_response";
  readonly status: number | undefined;
  readonly code: string | undefined;
  readonly serverMessage: string | undefined;

  constructor(
    reason: LoginExchangeError["reason"],
    message: string,
    details: { status?: number; code?: string; serverMessage?: string } = {}
  ) {
    super(message);
    this.name = "LoginExchangeError";
    this.reason = reason;
    this.status = details.status;
    this.code = details.code;
    this.serverMessage = details.serverMessage;
  }
}

/**
 * Trades the one-time code /cli-login sent to the callback for the App's keys. The code
 * works once and only with the verifier whose challenge the login URL carried.
 */
export async function exchangeLoginCode(code: string, codeVerifier: string): Promise<LoginKeys> {
  let res: Response;
  try {
    res = await dashboardFetch(`${experimentsApiUrl()}/cli-login/exchange`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ code, codeVerifier }),
    });
  } catch (error) {
    throw new LoginExchangeError("unreachable", error instanceof Error ? error.message : String(error));
  }

  const text = await res.text().catch(() => "");
  let body: unknown = null;
  try {
    body = JSON.parse(text);
  } catch {
    // Checked below: an error page or a proxy's answer is not JSON.
  }
  const fields = body && typeof body === "object" ? (body as Record<string, unknown>) : {};

  if (!res.ok) {
    const serverMessage = typeof fields["error"] === "string" ? fields["error"] : undefined;
    throw new LoginExchangeError("refused", serverMessage ?? `HTTP ${res.status}`, {
      status: res.status,
      ...(typeof fields["code"] === "string" ? { code: fields["code"] } : {}),
      ...(serverMessage ? { serverMessage } : {}),
    });
  }

  const { cliKey, appId, publishableKey } = fields;
  if (typeof cliKey !== "string" || typeof appId !== "string" || typeof publishableKey !== "string") {
    throw new LoginExchangeError("invalid_response", "The dashboard answered the login without the App's keys.", {
      status: res.status,
    });
  }
  return { cliKey, appId, publishableKey };
}

/** The App's names as the dashboard gives them for its CLI Key; null when it cannot say, as offline. */
export async function whoAmINames(appId: string, cliApiKey: string): Promise<AppNames | null> {
  const info = await getWhoAmI({ appId, cliApiKey });
  if (info.status !== "verified" || info.appId !== appId || !info.appName) return null;
  return { appName: info.appName, ...(info.organization ? { organizationName: info.organization } : {}) };
}

const dashboardRoots = new Map<string, Promise<string>>();

/** The Organization's dashboard root for this App, asked of whoami once per process. */
function dashboardRoot(auth?: DashboardAuth): Promise<string> {
  const appId = dashboardHeaders(auth)["X-App-ID"] ?? "";
  let root = dashboardRoots.get(appId);
  if (!root) {
    root = getWhoAmI(auth).then(
      (info) => info.dashboardUrl ?? `${BASE_URL}/`
    );
    dashboardRoots.set(appId, root);
  }
  return root;
}

/** The dashboard home for this App, where the map of the whole App is shown. */
export async function homePageUrl(auth?: DashboardAuth): Promise<string> {
  const url = new URL(await dashboardRoot(auth));
  const appId = dashboardHeaders(auth)["X-App-ID"];
  if (appId) url.searchParams.set("app", appId);
  return url.toString();
}

export async function experimentsPageUrl(auth?: DashboardAuth): Promise<string> {
  const url = new URL("experiments", await dashboardRoot(auth));
  const appId = dashboardHeaders(auth)["X-App-ID"];
  if (appId) url.searchParams.set("app", appId);
  return url.toString();
}

/**
 * The experiment's (or flag's) page on the dashboard, for this App. `range=all`
 * matches the stats the CLI prints, which the API computes over all time.
 */
export async function experimentPageUrl(
  key: string,
  auth?: DashboardAuth,
  options: { kind?: "experiment" | "flag" | undefined; query?: Record<string, string> } = {}
): Promise<string> {
  const root = await dashboardRoot(auth);
  const section = options.kind === "flag" ? "feature-flags" : "experiments";
  const url = new URL(`${section}/${encodeURIComponent(key)}`, root);
  const appId = dashboardHeaders(auth)["X-App-ID"];
  if (appId) url.searchParams.set("app", appId);
  url.searchParams.set("range", "all");
  for (const [name, value] of Object.entries(options.query ?? {})) {
    url.searchParams.set(name, value);
  }
  return url.toString();
}
