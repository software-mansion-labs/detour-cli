import type { DashboardStats } from "./dashboard";

/** The dashboard's sample ratio check, as its stats carry it. */
export type SampleRatioCheck = NonNullable<DashboardStats["sampleRatio"]>;

/** The decision the dashboard gives when the check has failed. */
export const SPLIT_MISMATCH_DECISION = "srm";

/** The dashboard's verdict for it, in the dashboard's words. */
export const SPLIT_MISMATCH_HEADLINE =
  "Don't act on this: the split doesn't match the traffic setting.";

/** What usually makes a recorded split differ from the configured one. */
const SPLIT_MISMATCH_CAUSES = [
  "The exposure is logged somewhere only one Variant's screen reaches, so the other Variants are recorded less often.",
  "A build of the app assigns End Users differently from this traffic setting.",
];

/**
 * Whether the stats' decision is a failed sample ratio check, which is no result at all. Only an
 * experiment's is: a flag's failed check never becomes the decision.
 */
export function hasSplitMismatch(stats: Pick<DashboardStats, "decision">): boolean {
  return stats.decision === SPLIT_MISMATCH_DECISION;
}

function wholePercent(part: number, total: number): string {
  return `${total > 0 ? Math.round((part / total) * 100) : 0}%`;
}

/** "Expected A 50% · B 50%, recorded A 73% · B 27% of 220 End Users." */
export function splitMismatchNumbers(check: SampleRatioCheck): string {
  const split = (counts: Record<string, number>) =>
    Object.keys(check.expected)
      .map((variant) => `${variant} ${wholePercent(counts[variant] ?? 0, check.total)}`)
      .join(" · ");
  const users = `${check.total.toLocaleString("en-US")} End ${check.total === 1 ? "User" : "Users"}`;
  return `Expected ${split(check.expected)}, recorded ${split(check.observed)} of ${users}.`;
}

/**
 * The warning for a failed check: both splits and the usual causes, under the dashboard's verdict
 * when the check is the decision. Empty while the check has not failed.
 */
export function splitMismatchLines(stats: Pick<DashboardStats, "decision" | "sampleRatio">): string[] {
  const check = stats.sampleRatio;
  if (check?.status !== "mismatch") return [];
  return [
    hasSplitMismatch(stats) ? SPLIT_MISMATCH_HEADLINE : "The split doesn't match the traffic setting.",
    splitMismatchNumbers(check),
    "It is usually one of two things:",
    ...SPLIT_MISMATCH_CAUSES.map((cause) => `- ${cause}`),
  ];
}

/** Why a non-interactive conclude is refused, and how to go through with it. */
export function splitMismatchRefusal(
  key: string,
  stats: Pick<DashboardStats, "decision" | "sampleRatio">,
  how: string
): string {
  const [, ...detail] = splitMismatchLines(stats);
  return [
    `Cannot conclude experiment "${key}": the split doesn't match the traffic setting, so its results can't be trusted.`,
    ...detail,
    how,
  ].join("\n");
}

/** What a caller is told to pass to go through with a refused conclusion. */
export type ConcludeHow = { force: string; override: string };

export type ConcludeRefusal = {
  /** `srm`: the split can't be trusted. `keep_running`: there is no result yet. */
  reason: "srm" | "keep_running";
  message: string;
};

/**
 * Why an item's stats stop it being concluded, or null: the one rule for the CLI and the MCP tools.
 * An `srm` decision needs `force`. `keep_running` needs `override` or `force`, and never stops a flag.
 */
export function concludeRefusal(
  key: string,
  stats: Pick<DashboardStats, "decision" | "decisionReason" | "sampleRatio">,
  { override = false, force = false, isFlag = false }: { override?: boolean; force?: boolean; isFlag?: boolean },
  how: ConcludeHow
): ConcludeRefusal | null {
  if (hasSplitMismatch(stats) && !force) {
    return { reason: "srm", message: splitMismatchRefusal(key, stats, how.force) };
  }
  if (!isFlag && stats.decision === "keep_running" && !override && !force) {
    return {
      reason: "keep_running",
      message:
        `Cannot conclude experiment "${key}": statistical decision is "keep_running".\n` +
        `Reason: ${stats.decisionReason ?? "Insufficient data / significance not reached."}\n` +
        how.override,
    };
  }
  return null;
}
