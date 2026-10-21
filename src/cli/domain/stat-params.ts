import { METRIC_DIRECTIONS, type DashboardGuardrailMetric, type MetricDirection } from "./dashboard";
import { validateMetricName } from "./validate";

/**
 * Bounds for the statistical parameters an experiment pre-registers. A copy of detour-website
 * `lib/experiments/stats/defaults.ts`, the source of truth the server checks against.
 */
export const STAT_RANGES = {
  targetMde: { min: 0.001, max: 5.0 },
  alpha: { min: 0.001, max: 0.2 },
  power: { min: 0.5, max: 0.99 },
  requiredSampleSize: { min: 10 },
} as const;

export type StatParamName = keyof typeof STAT_RANGES;

export type StatParamFlags = {
  targetMde?: string | undefined;
  alpha?: string | undefined;
  power?: string | undefined;
  requiredSampleSize?: string | undefined;
  guardrailMetrics?: string | undefined;
};

export type StatParams = {
  targetMde?: number;
  alpha?: number;
  power?: number;
  requiredSampleSize?: number;
  guardrailMetrics?: DashboardGuardrailMetric[];
};

/** `increase` or `decrease`, or undefined for anything else. */
export function asMetricDirection(raw: string | undefined): MetricDirection | undefined {
  const value = raw?.trim().toLowerCase();
  return METRIC_DIRECTIONS.find((direction) => direction === value);
}

/** Why `--direction` is refused beside `--metrics`, where it would be silently dropped. */
export const DIRECTION_WITH_METRICS =
  "--direction goes with --metric. With --metrics, give each metric its direction as a third segment (e.g. load_time:mean:decrease).";

/** `--direction`: which way the primary metric gets better. */
export function parseDirectionFlag(raw: string): MetricDirection {
  const direction = asMetricDirection(raw);
  if (!direction) throw new Error(`--direction must be increase or decrease (received "${raw}").`);
  return direction;
}

/** `--guardrail-metrics crash:decrease,anr:decrease`: every guardrail says which way is better. */
function parseGuardrailMetrics(raw: string): DashboardGuardrailMetric[] {
  const entries = raw.split(",").map((s) => s.trim()).filter(Boolean);
  if (entries.length === 0) {
    throw new Error("--guardrail-metrics: enter at least one guardrail, as name:direction (e.g. crash:decrease).");
  }
  const guardrails: DashboardGuardrailMetric[] = [];
  for (const entry of entries) {
    const [rawName = "", rawDirection, ...rest] = entry.split(":");
    const name = rawName.trim();
    const problem = validateMetricName(name);
    if (problem) throw new Error(`--guardrail-metrics: invalid metric "${name}": ${problem}`);
    const direction = rest.length === 0 ? asMetricDirection(rawDirection) : undefined;
    if (!direction) {
      throw new Error(
        `--guardrail-metrics: "${entry}" needs a direction: ${name}:decrease when lower is better, ${name}:increase when higher is.`
      );
    }
    if (guardrails.some((guardrail) => guardrail.name === name)) {
      throw new Error(`--guardrail-metrics names "${name}" twice.`);
    }
    guardrails.push({ name, direction });
  }
  return guardrails;
}

/** `--target-mde` and friends arrive as strings; citty has no number type here. */
export function parseStatNumber(name: StatParamName, raw: string): number {
  const value = Number(raw.trim());
  const range = STAT_RANGES[name];
  const max = "max" in range ? range.max : undefined;
  const bounds = max === undefined ? `at least ${range.min}` : `between ${range.min} and ${max}`;
  if (!Number.isFinite(value)) {
    throw new Error(`--${FLAG_NAMES[name]} must be a number ${bounds} (received "${raw}").`);
  }
  if (value < range.min || (max !== undefined && value > max)) {
    throw new Error(`--${FLAG_NAMES[name]} must be ${bounds} (received ${value}).`);
  }
  return value;
}

const FLAG_NAMES: Record<StatParamName, string> = {
  targetMde: "target-mde",
  alpha: "alpha",
  power: "power",
  requiredSampleSize: "required-sample-size",
};

/**
 * Turns the raw stat flags into a body fragment. Throws on the first out-of-range value, so the
 * developer sees the bad flag and not a 400 from the dashboard.
 */
export function parseStatParamFlags(flags: StatParamFlags): StatParams {
  const params: StatParams = {};
  if (flags.targetMde !== undefined) {
    params.targetMde = parseStatNumber("targetMde", flags.targetMde);
  }
  if (flags.alpha !== undefined) {
    params.alpha = parseStatNumber("alpha", flags.alpha);
  }
  if (flags.power !== undefined) {
    params.power = parseStatNumber("power", flags.power);
  }
  if (flags.requiredSampleSize !== undefined) {
    params.requiredSampleSize = parseStatNumber(
      "requiredSampleSize",
      flags.requiredSampleSize
    );
    if (!Number.isInteger(params.requiredSampleSize)) {
      throw new Error("--required-sample-size must be a whole number.");
    }
  }
  if (flags.guardrailMetrics !== undefined) {
    params.guardrailMetrics = parseGuardrailMetrics(flags.guardrailMetrics);
  }
  return params;
}

/** Flag descriptions, shared by `new` and `update` so their help text matches. */
export const STAT_FLAG_ARGS = {
  targetMde: {
    type: "string",
    description: `Minimum detectable effect as a relative lift (${STAT_RANGES.targetMde.min}-${STAT_RANGES.targetMde.max}, default 0.05)`,
    alias: "target-mde",
  },
  alpha: {
    type: "string",
    description: `Two-sided significance level (${STAT_RANGES.alpha.min}-${STAT_RANGES.alpha.max}, default 0.05)`,
  },
  power: {
    type: "string",
    description: `Statistical power (${STAT_RANGES.power.min}-${STAT_RANGES.power.max}, default 0.8)`,
  },
  requiredSampleSize: {
    type: "string",
    description: `Override the computed total sample size (min ${STAT_RANGES.requiredSampleSize.min})`,
    alias: "required-sample-size",
  },
  guardrailMetrics: {
    type: "string",
    description:
      "Comma-separated guardrails, each name:direction, where the direction is the way it gets better (e.g. crash:decrease,anr:decrease)",
    alias: "guardrail-metrics",
  },
} as const;
