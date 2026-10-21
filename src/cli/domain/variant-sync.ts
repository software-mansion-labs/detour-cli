import type { DashboardExperiment } from "./dashboard";

const PRUNED_FIELDS = ["variantLabels", "payloads", "variantWeights"] as const;

const FIELD_NOUNS: Record<(typeof PRUNED_FIELDS)[number], string> = {
  variantLabels: "its label",
  payloads: "its payload",
  variantWeights: "its weight",
};

export type VariantSync = {
  from: string[];
  to: string[];
  /** By field: the removed letters it held an entry for. */
  dropped: Record<(typeof PRUNED_FIELDS)[number], string[]>;
};

/** The record's variants in letter order; the dashboard's own default when it sends none. */
export function dashboardVariants(existing: DashboardExperiment): string[] {
  return [...(existing.variants ?? ["A", "B"])].sort();
}

/**
 * The patch that makes the dashboard's variants the declared ones, or null when they agree. The
 * dashboard refuses a label, payload or weight of a letter it no longer has, so they go with it.
 */
export function planVariantSync(
  existing: DashboardExperiment,
  declared: readonly string[]
): { sync: VariantSync; patch: Record<string, unknown> } | null {
  const from = dashboardVariants(existing);
  if (from.join(",") === declared.join(",")) return null;

  const patch: Record<string, unknown> = { variants: [...declared] };
  const dropped: VariantSync["dropped"] = { variantLabels: [], payloads: [], variantWeights: [] };
  for (const field of PRUNED_FIELDS) {
    const stored: Record<string, unknown> = existing[field] ?? {};
    const removed = Object.keys(stored).filter((letter) => !declared.includes(letter));
    if (removed.length === 0) continue;
    dropped[field] = removed.sort();
    const kept = Object.entries(stored).filter(([letter]) => declared.includes(letter));
    const empty = field === "variantWeights" ? !kept.some(([, weight]) => Number(weight) > 0) : kept.length === 0;
    patch[field] = empty ? null : Object.fromEntries(kept);
  }
  return { sync: { from, to: [...declared], dropped }, patch };
}

/** What a sync changed, one line each, for a person to read. */
export function describeVariantSync(sync: VariantSync): string[] {
  const lines = [`Variants: ${sync.from.join(", ")} → ${sync.to.join(", ")} (from the declaration)`];
  for (const letter of sync.from.filter((l) => !sync.to.includes(l))) {
    const nouns = PRUNED_FIELDS.filter((field) => sync.dropped[field].includes(letter)).map((field) => FIELD_NOUNS[field]);
    if (nouns.length > 0) lines.push(`Dropped with ${letter}: ${nouns.join(", ")}`);
  }
  return lines;
}

/** Why the dashboard's variants differ from the declared ones, and the `cli` command that sends them. */
export function variantDifference(
  cli: string,
  experimentKey: string,
  existing: DashboardExperiment,
  declared: readonly string[]
): string {
  const remote = dashboardVariants(existing).join(", ");
  return `The declaration of "${experimentKey}" has variants ${declared.join(", ")}; the dashboard has ${remote}. Run \`${cli} update ${experimentKey} --sync-variants\` to send the declared ones.`;
}
