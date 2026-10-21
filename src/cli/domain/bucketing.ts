/** Which map of the remote config a rule is in. It decides the split of a rule without weights. */
export type RuleKind = "experiment" | "flag";

type SplitRule = { variants: readonly string[]; variantWeights?: Record<string, number> | undefined };

/**
 * The weights the enrolled are split by. A rule without any splits them evenly: an experiment over
 * every variant, a flag over every variant but A. Copy of the SDK's `ruleWeights`.
 */
function ruleWeights(rule: SplitRule, kind: RuleKind): Record<string, number> {
  const weights = rule.variantWeights;
  if (weights && rule.variants.some((variant) => (weights[variant] ?? 0) > 0)) {
    return weights;
  }
  return Object.fromEntries(rule.variants.map((variant) => [variant, kind === "flag" && variant === "A" ? 0 : 1]));
}

/** The variant a bucket (0 to 99) gets: the buckets are shared out by weight, in `variants` order. */
function bucketToMultiVariant(
  bucket: number,
  variants: readonly string[],
  weights: Readonly<Record<string, number>>
): string {
  if (variants.length === 0) {
    return "A";
  }

  const weightOf = (variant: string) => Math.max(0, weights[variant] ?? 0);
  const totalWeight = variants.reduce((sum, variant) => sum + weightOf(variant), 0);
  if (totalWeight > 0) {
    const position = (bucket / 100) * totalWeight;
    let cumulative = 0;
    for (const variant of variants) {
      cumulative += weightOf(variant);
      if (position < cumulative) {
        return variant;
      }
    }
    return variants[variants.length - 1]!;
  }

  const index = Math.floor((bucket * variants.length) / 100);
  return variants[Math.min(index, variants.length - 1)]!;
}

/** The variant an enrolled device in `bucket` (0 to 99) gets. Matches the SDK, so `mock` deals alike. */
export function bucketVariant(bucket: number, rule: SplitRule, kind: RuleKind): string {
  return bucketToMultiVariant(bucket, rule.variants, ruleWeights(rule, kind));
}
