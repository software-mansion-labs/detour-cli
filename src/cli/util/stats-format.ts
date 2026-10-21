import type { DashboardExperiment, DashboardStats, DashboardTreatment } from "../domain/dashboard";
import { splitMismatchLines } from "../domain/split-check";

/** The experiment fields the summary reads, beside its stats. */
export type StatsExperimentContext = Pick<DashboardExperiment, "statPlan" | "firstCountedExposureAt">;

function pct(value: number | null | undefined): string {
  return value == null ? "n/a" : `${(value * 100).toFixed(1)}%`;
}

function signedPct(value: number): string {
  return `${value > 0 ? "+" : ""}${(value * 100).toFixed(1)}%`;
}

function pValue(value: number | null | undefined): string {
  return value == null ? "n/a" : value.toFixed(4);
}

/** Confidence interval on relative lift, e.g. "95% CI: [+0.2%, +5.8%]". */
function formatConfidenceInterval(ci: NonNullable<DashboardTreatment["confidenceInterval"]>): string {
  const level = Number((ci.confidenceLevel * 100).toFixed(1));
  return `${level}% CI: [${signedPct(ci.relative[0])}, ${signedPct(ci.relative[1])}]`;
}

/** Decision status plus the reason the server gave for it. */
export function formatDecision(stats: DashboardStats): string {
  return `Decision: ${stats.decision} (${stats.decisionReason})`;
}

/** One treatment against A: its decision, its lift with the interval, and both p-values. */
function formatTreatment(letter: string, treatment: DashboardTreatment): string[] {
  const guardrail = treatment.blockingGuardrail ? ` (guardrail ${treatment.blockingGuardrail} failed)` : "";
  const interval = treatment.confidenceInterval ? ` (${formatConfidenceInterval(treatment.confidenceInterval)})` : "";
  return [
    `Variant ${letter} vs A: ${treatment.decision}${guardrail}`,
    `  Lift: ${treatment.lift === null ? "n/a" : signedPct(treatment.lift)}${interval}`,
    `  p-values: fixed ${pValue(treatment.pValue)}, sequential ${pValue(treatment.sequentialPValue)}`,
  ];
}

/** Statistical significance: a block per treatment in letter order, then the sample size progress. */
export function formatSignificance(stats: DashboardStats): string[] {
  return [
    ...Object.keys(stats.treatments)
      .sort()
      .flatMap((letter) => formatTreatment(letter, stats.treatments[letter]!)),
    ...(stats.sampleSizeProgress === null
      ? []
      : [`Sample progress: ${(stats.sampleSizeProgress * 100).toFixed(0)}%`]),
  ];
}

/**
 * The parameters the verdict was computed with, printed beside it. Values that were not
 * pre-registered are marked as defaults, and the sample size as planned or estimated.
 */
export function formatStatParams(
  stats: DashboardStats,
  experiment?: StatsExperimentContext | null
): string {
  const params = stats.statParams;
  const mark = (preRegistered: boolean) => (preRegistered ? "" : " (default)");
  const parts = [
    `\u03b1=${params.alpha}${mark(params.preRegistered.alpha)}`,
    `power=${(params.power * 100).toFixed(0)}%${mark(params.preRegistered.power)}`,
    `MDE=${(params.targetMde * 100).toFixed(1)}%${mark(params.preRegistered.targetMde)}`,
  ];
  if (params.alphaPerComparison !== params.alpha) {
    parts.push(`\u03b1/comparison=${params.alphaPerComparison.toFixed(4)}`);
  }
  if (stats.requiredSampleSize) {
    const source = params.preRegistered.requiredSampleSize ? "planned" : "estimated";
    parts.push(`n=${stats.requiredSampleSize.perVariant.toLocaleString("en-US")}/variant (${source})`);
  }
  const baseline = experiment?.statPlan?.baseline;
  if (baseline) {
    const value =
      baseline.type === "proportion"
        ? pct(baseline.rate)
        : `${baseline.mean}\u00b1${baseline.stdDev}`;
    const origin =
      baseline.source === "historical" && experiment?.statPlan?.windowDays
        ? `${experiment.statPlan.windowDays}d`
        : "manual";
    parts.push(`baseline=${value} (${origin})`);
  }
  return `Parameters: ${parts.join(" \u00b7 ")}`;
}

/**
 * Whether the statistical plan is locked, and since when: from the first counted production
 * exposure on, changing it needs `update --unlock`. `cli` is the command prefix from `resolveCliCommand`.
 */
export function formatPlanLock(
  cli: string,
  experiment?: StatsExperimentContext | null
): string | null {
  if (!experiment?.firstCountedExposureAt) return null;
  const since = experiment.firstCountedExposureAt.slice(0, 10);
  return `Plan locked since ${since} (first counted production exposure); change it with ${cli} update --unlock`;
}

/**
 * Full stats summary used by `detour-experiments stats`.
 * A split mismatch comes first: after a failed check the numbers below prove nothing.
 */
export function formatStatsSummary(
  stats: DashboardStats,
  cli: string,
  experiment?: StatsExperimentContext | null
): string[] {
  const variantKeys = Object.keys(stats.variants);
  const exposuresLine =
    "Exposures: " +
    variantKeys.map((v) => `${v} ${stats.variants[v]!.exposures}`).join(" / ");
  const conversionRateLine =
    "Conversion rate: " +
    variantKeys.map((v) => `${v} ${pct(stats.variants[v]!.conversionRate)}`).join(" / ");

  return [
    ...splitMismatchLines(stats),
    formatDecision(stats),
    formatStatParams(stats, experiment),
    formatPlanLock(cli, experiment),
    exposuresLine,
    conversionRateLine,
    ...formatSignificance(stats),
  ].filter((line): line is string => line !== null);
}

