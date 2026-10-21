import type { DashboardGuardrailMetric, DashboardMetricDef } from "./dashboard";
import { assertGuardrailType, assertMetricType } from "./metric-types";
import { DIRECTION_WITH_METRICS, asMetricDirection } from "./stat-params";

/** `--metrics name[:type[:direction]],…`: the first is primary, and the type defaults to conversion. */
export function parseMetricsFlag(raw: string): DashboardMetricDef[] {
  const metrics: DashboardMetricDef[] = [];
  for (const entry of raw.split(",").map((s) => s.trim()).filter(Boolean)) {
    const [name = "", type, rawDirection, ...rest] = entry.split(":").map((s) => s.trim());
    if (!name) continue;
    const direction = asMetricDirection(rawDirection);
    if (rest.length > 0 || (rawDirection !== undefined && !direction)) {
      throw new Error(`Invalid --metrics entry "${entry}": the direction must be increase or decrease.`);
    }
    metrics.push({
      name,
      type: assertMetricType(type || "conversion", `--metrics entry "${entry}": the type`),
      isPrimary: metrics.length === 0,
      ...(direction ? { direction } : {}),
    });
  }
  return metrics;
}

/** Why `--metric` and `--metric-type` are refused beside `--metrics`: the dashboard would drop them. */
const METRIC_WITH_METRICS =
  "--metric and --metric-type describe one metric. With --metrics, the first entry is the primary metric and its type is the second segment (e.g. cta_click:conversion).";

/** The only `type` entry's index. With none or several there is no telling which one `flag` means. */
function onlyEntryOf(metrics: readonly DashboardMetricDef[], type: "ratio" | "funnel", flag: string): number {
  const matching = metrics.flatMap((metric, index) => (metric.type === type ? [index] : []));
  if (matching.length === 1) return matching[0]!;
  if (matching.length === 0) {
    const example = type === "ratio" ? "clicks:ratio" : "checkout:funnel";
    throw new Error(`${flag} needs a ${type} metric in --metrics (e.g. ${example}).`);
  }
  const names = matching.map((index) => metrics[index]!.name).join(", ");
  throw new Error(`${flag} fits one ${type} metric, and --metrics lists ${matching.length} (${names}).`);
}

export type MetricFlags = {
  metrics: string;
  metric?: string | undefined;
  metricType?: string | undefined;
  direction?: string | undefined;
  denominator?: string | undefined;
  /** Comma-separated step names. */
  funnelSteps?: string | undefined;
};

/**
 * The whole entries `--metrics` stands for: `--denominator` goes onto its one ratio entry and
 * `--funnel-steps` onto its one funnel entry. A flag the dashboard would drop beside the list is refused.
 */
export function metricsFromFlags(flags: MetricFlags): DashboardMetricDef[] {
  if (flags.metric || flags.metricType) throw new Error(METRIC_WITH_METRICS);
  if (flags.direction) throw new Error(DIRECTION_WITH_METRICS);
  const metrics = parseMetricsFlag(flags.metrics);
  if (flags.denominator) {
    const index = onlyEntryOf(metrics, "ratio", "--denominator");
    metrics[index] = { ...metrics[index]!, denominator: flags.denominator };
  }
  if (flags.funnelSteps) {
    const index = onlyEntryOf(metrics, "funnel", "--funnel-steps");
    const funnelSteps = flags.funnelSteps.split(",").map((step) => step.trim()).filter(Boolean);
    metrics[index] = { ...metrics[index]!, funnelSteps };
  }
  return metrics;
}

/**
 * Refuses the metrics and guardrails a create would be refused for, so `new` fails before it writes a file.
 * Same rules as detour-website `normalizeMetrics` and `assignGuardrailOwners`; change both together.
 */
export function assertMetricsAccepted(
  metrics: readonly DashboardMetricDef[],
  guardrailMetrics: readonly DashboardGuardrailMetric[] = []
): void {
  for (const metric of metrics) {
    if (metric.type === "ratio" && !metric.denominator?.trim()) {
      throw new Error(`Ratio metric "${metric.name}" needs a denominator metric (--denominator, or the entry's denominator).`);
    }
    if (!metric.isGuardrail || metric.isPrimary) continue;
    if (!metric.direction) {
      throw new Error(`Guardrail metric "${metric.name}" needs a direction: increase or decrease.`);
    }
    assertGuardrailType(metric.name, metric.type);
  }
  for (const guardrail of guardrailMetrics) {
    const owner = metrics.find((metric) => metric.name === guardrail.name && !metric.isPrimary);
    if (!owner) continue;
    assertGuardrailType(owner.name, owner.type);
    if (owner.direction && owner.direction !== guardrail.direction) {
      throw new Error(
        `"${owner.name}" is given two directions: ${owner.direction} among the metrics and ${guardrail.direction} among the guardrails.`
      );
    }
  }
}

/**
 * Fills each metric's unset fields from the stored metric of the same name; a primary metric is never
 * a guardrail. Pass `keepGuardrails: false` with a new `guardrailMetrics`: the dashboard merges both.
 */
export function carryOverMetricFields(
  next: readonly DashboardMetricDef[],
  stored: readonly DashboardMetricDef[] | null | undefined,
  { keepGuardrails = true }: { keepGuardrails?: boolean } = {}
): DashboardMetricDef[] {
  const byName = new Map((stored ?? []).map((m) => [m.name, m]));
  return next.map((metric) => {
    const previous = byName.get(metric.name);
    if (!previous) return metric;
    const merged: DashboardMetricDef = { ...metric };
    if (merged.label === undefined && previous.label !== undefined) {
      merged.label = previous.label;
    }
    if (merged.direction === undefined && previous.direction !== undefined) {
      merged.direction = previous.direction;
    }
    if (
      keepGuardrails &&
      merged.isGuardrail === undefined &&
      previous.isGuardrail &&
      !merged.isPrimary
    ) {
      merged.isGuardrail = true;
    }
    if (
      merged.denominator === undefined &&
      merged.type === "ratio" &&
      previous.denominator !== undefined
    ) {
      merged.denominator = previous.denominator;
    }
    if (
      merged.funnelSteps === undefined &&
      merged.type === "funnel" &&
      previous.funnelSteps !== undefined
    ) {
      merged.funnelSteps = previous.funnelSteps;
    }
    return merged;
  });
}
