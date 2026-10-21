/** Copy of detour-website `METRIC_TYPES` (`lib/experiments/types.ts`); change both together. */
export const METRIC_TYPES = ["conversion", "count", "mean", "funnel", "ratio", "retention"] as const;

export type MetricType = (typeof METRIC_TYPES)[number];

/** For help texts: "conversion, count, mean, funnel, ratio, retention". */
export const METRIC_TYPES_LIST = METRIC_TYPES.join(", ");

export function isMetricType(value: string): value is MetricType {
  return (METRIC_TYPES as readonly string[]).includes(value);
}

/** Refuses an unknown model before anything is written; `flag` names where it came from. */
export function assertMetricType(value: string, flag: string): MetricType {
  if (isMetricType(value)) return value;
  throw new Error(`${flag} "${value}" is not a metric model. Use one of: ${METRIC_TYPES_LIST}.`);
}

/** The interactive pickers' entries, one per model. */
export const METRIC_TYPE_CHOICES: { label: string; value: MetricType }[] = [
  { label: "1. Conversion (e.g. button clicks, boolean conversions)", value: "conversion" },
  { label: "2. Count (tested like a conversion: the share of users with the event)", value: "count" },
  { label: "3. Mean (e.g. continuous numeric values like revenue, play duration)", value: "mean" },
  { label: "4. Funnel (e.g. multi-step sequential progression)", value: "funnel" },
  { label: "5. Ratio (e.g. clicks per impression, shares per view)", value: "ratio" },
  { label: "6. Retention (e.g. return rates over days)", value: "retention" },
];

/** Guardrails are tested as the share of exposed users with the event. Same rule as detour-website's. */
const GUARDRAIL_TYPES: readonly MetricType[] = ["conversion", "count"];

/** Refuses a guardrail the dashboard would refuse, before anything is written. */
export function assertGuardrailType(name: string, type: string): void {
  if ((GUARDRAIL_TYPES as readonly string[]).includes(type)) return;
  throw new Error(
    `Guardrail metric "${name}" is a ${type} metric. A guardrail is tested as the share of users with the event, so it must be a conversion or count metric.`
  );
}
