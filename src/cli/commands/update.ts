import type { CliUI } from "../ui/contract";
import type { ProjectConfig } from "../domain/config";
import { authFor } from "../domain/credentials";
import {
  getExperiment,
  isStatLockError,
  patchExperiment,
  experimentPageUrl,
} from "../domain/dashboard";
import { carryOverMetricFields, metricsFromFlags } from "../domain/metric-defs";
import { registryEntries } from "../domain/registry";
import { resolveCliCommand } from "../domain/resolve-cli";
import {
  dashboardVariants,
  describeVariantSync,
  planVariantSync,
  variantDifference,
  type VariantSync,
} from "../domain/variant-sync";
import { createJsonEmitter } from "../util/json-output";
import {
  validateCommaList,
  validateExperimentKey,
  validateMetricName,
  validateNonEmpty,
  validatePercent,
} from "../domain/validate";
import { parseDirectionFlag, parseStatParamFlags, type StatParamFlags } from "../domain/stat-params";
import { validateDescription, validateExperimentName } from "../domain/experiment-name";
import { assertMetricType, METRIC_TYPE_CHOICES } from "../domain/metric-types";

type UpdateFlags = StatParamFlags & {
  id?: string;
  metric?: string;
  metricType?: string;
  /** Which way the primary metric gets better: `increase` or `decrease`. */
  direction?: string;
  denominator?: string;
  funnelSteps?: string;
  metrics?: string;
  /** The human name; the key never changes. */
  name?: string;
  description?: string;
  rollout?: number;
  weights?: string;
  variantWeights?: string;
  /** Send the declared variants to the dashboard, with what its removed letters held. */
  syncVariants?: boolean;
  /** Change the statistical plan of an experiment that already has users. */
  unlock?: boolean;
  yes?: boolean;
  json?: boolean;
};

export function parseWeights(value: string, availableVariants?: string[]): Record<string, number> {
  const weights: Record<string, number> = {};
  const segments = value.split(",").map((s) => s.trim()).filter(Boolean);

  if (segments.length === 0) {
    throw new Error("Weights specification cannot be empty.");
  }

  const isKeyValue = segments.every((s) => s.includes("="));
  if (isKeyValue) {
    for (const segment of segments) {
      const [k, v] = segment.split("=");
      const key = k?.trim().toUpperCase();
      const num = Number(v?.trim());
      if (!key || !Number.isFinite(num) || num < 0) {
        throw new Error(
          `Invalid weight pair "${segment}". Format must be <Variant>=<Weight> (e.g. A=40,B=30,C=30).`
        );
      }
      weights[key] = num;
    }
  } else {
    const letters =
      availableVariants && availableVariants.length >= segments.length
        ? availableVariants
        : segments.map((_, i) => String.fromCharCode(65 + i));

    for (let i = 0; i < segments.length; i++) {
      const num = Number(segments[i]);
      const key = letters[i]!;
      if (!Number.isFinite(num) || num < 0) {
        throw new Error(`Invalid weight value "${segments[i]}". Must be a non-negative number.`);
      }
      weights[key] = num;
    }
  }

  return weights;
}

/**
 * `--weights` for an item with `variants`: a weight for each of them, and for no other letter.
 * `even` is null: it clears the weights, so the enrolled are split evenly again.
 */
function weightsFor(experimentKey: string, raw: string, variants: string[]): Record<string, number> | null {
  if (raw.trim().toLowerCase() === "even") return null;
  const weights = parseWeights(raw, variants);
  const unknown = Object.keys(weights).filter((letter) => !variants.includes(letter));
  if (unknown.length > 0) {
    throw new Error(
      `--weights names ${unknown.join(", ")}, which is not one of the variants of "${experimentKey}" (${variants.join(", ")}).`
    );
  }
  const missing = variants.filter((letter) => !(letter in weights));
  if (missing.length > 0) {
    throw new Error(`--weights leaves out ${missing.join(", ")}: give a weight to each of ${variants.join(", ")}.`);
  }
  return weights;
}

/**
 * When the dashboard refuses a change to a locked plan, asks before resending
 * with `unlockStats`. With --yes or --json the lock error stands.
 */
async function patchWithUnlockPrompt(
  ui: CliUI,
  patch: { key: string } & Record<string, unknown>,
  config: Parameters<typeof patchExperiment>[1],
  unlock: boolean
) {
  try {
    return await patchExperiment(patch, config);
  } catch (error) {
    if (unlock || !isStatLockError(error)) throw error;
    const changed = Array.isArray(error.details["changed"])
      ? (error.details["changed"] as unknown[]).join(", ")
      : "its statistical plan";
    let confirmed = false;
    try {
      confirmed = await ui.confirm(
        `Real users are already in ${patch.key}, so changing ${changed} now lets the results pick the test. Change it anyway?`,
        { defaultYes: false }
      );
    } catch {
      // Non-interactive runs can't answer; the lock error has the hint.
    }
    if (!confirmed) throw error;
    return patchExperiment({ ...patch, unlockStats: true }, config);
  }
}

/** Variants are added and removed in the declaration; `--sync-variants` sends its list to the dashboard. */
export async function runUpdateCommand(
  ui: CliUI,
  projectConfig: ProjectConfig,
  flags: UpdateFlags = {}
): Promise<void> {
  const yes = Boolean(flags.yes);
  const json = createJsonEmitter(Boolean(flags.json), ui);
  const config = authFor(projectConfig);
  const statParams = parseStatParamFlags(flags);
  const direction = flags.direction === undefined ? undefined : parseDirectionFlag(flags.direction);
  const listed = flags.metrics ? metricsFromFlags({ ...flags, metrics: flags.metrics }) : undefined;

  const experimentKey =
    flags.id ??
    (await ui.text("Which experiment or flag to update?", {
      placeholder: "PromoBanner",
      validate: validateExperimentKey,
    }));

  if (!json.enabled) {
    ui.intro(`detour update ${experimentKey}`);
  }

  const existing = await getExperiment(experimentKey, config);
  if (!existing) {
    throw new Error(`No experiment or flag "${experimentKey}" on the dashboard.`);
  }

  const patch: { key: string } & Record<string, unknown> = {
    key: experimentKey,
  };

  if (flags.name) {
    const problem = validateExperimentName(flags.name);
    if (problem) throw new Error(`Invalid name "${flags.name}": ${problem}`);
    patch["name"] = flags.name.trim();
  }
  if (flags.description) {
    const problem = validateDescription(flags.description);
    if (problem) throw new Error(`Invalid description: ${problem}`);
    patch["description"] = flags.description.trim();
  }
  if (flags.rollout !== undefined) patch["rolloutPercent"] = flags.rollout;
  Object.assign(patch, statParams);
  if (flags.unlock) patch["unlockStats"] = true;

  for (const name of [...(listed ?? []).map((m) => m.name), flags.metric, flags.denominator]) {
    const problem = name === undefined ? undefined : validateMetricName(name);
    if (problem) throw new Error(`Invalid metric "${name}": ${problem}`);
  }

  if (listed) {
    patch["metricsConfig"] = carryOverMetricFields(listed, existing.metricsConfig, {
      keepGuardrails: statParams.guardrailMetrics === undefined,
    });
  } else {
    if (flags.metric) patch["metric"] = flags.metric;
    if (flags.metricType) patch["metricType"] = assertMetricType(flags.metricType, "--metric-type");
    if (direction) patch["metricDirection"] = direction;
    if (flags.denominator) patch["denominatorMetric"] = flags.denominator;
    if (flags.funnelSteps) {
      patch["funnelSteps"] = flags.funnelSteps
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
    }
  }

  const declared = registryEntries(projectConfig).find((entry) => entry.key === experimentKey);
  if (flags.syncVariants && !declared) {
    throw new Error(`"${experimentKey}" is not declared in the registry, so there are no variants to sync.`);
  }
  const planned = declared ? planVariantSync(existing, declared.variants) : null;
  const warnings: string[] = [];
  let variantSync: VariantSync | undefined;
  if (planned && flags.syncVariants) {
    variantSync = planned.sync;
    Object.assign(patch, planned.patch);
    if (!json.enabled) for (const line of describeVariantSync(planned.sync)) ui.log(line);
  } else if (planned) {
    warnings.push(variantDifference(resolveCliCommand(projectConfig.dir), experimentKey, existing, declared!.variants));
    if (!json.enabled) ui.log(warnings[0]!);
  }
  const variants = variantSync?.to ?? dashboardVariants(existing);

  const rawWeights = flags.weights ?? flags.variantWeights;
  if (rawWeights) patch["variantWeights"] = weightsFor(experimentKey, rawWeights, variants);

  if (
    !flags.metric &&
    !flags.metricType &&
    !direction &&
    !flags.metrics &&
    !flags.name &&
    !flags.description &&
    flags.rollout === undefined &&
    !rawWeights &&
    !flags.syncVariants &&
    Object.keys(statParams).length === 0 &&
    !yes
  ) {
    const action = await ui.select("What do you want to update?", [
      { label: "1. Primary Metric & Model", value: "metric" },
      { label: "2. Name", value: "name" },
      { label: "3. Description", value: "desc" },
      { label: "4. Rollout Percent (share of End Users enrolled)", value: "rollout" },
      { label: "5. Variant Weights (split of the enrolled)", value: "weights" },
    ]);

    if (action === "metric") {
      const metricType = await ui.select<string>("Select chart/metric model:", METRIC_TYPE_CHOICES);
      const metric = await ui.text("Metric name:", {
        placeholder: existing.metric ?? "cta_click",
        validate: validateMetricName,
      });
      patch["metric"] = metric;
      patch["metricType"] = metricType;

      if (metricType === "ratio") {
        const denom = await ui.text("Denominator metric:", {
          placeholder: existing.denominatorMetric ?? "impressions",
          validate: validateMetricName,
        });
        patch["denominatorMetric"] = denom;
      } else if (metricType === "funnel") {
        const rawSteps = await ui.text("Funnel step names (comma separated):", {
          placeholder: existing.funnelSteps?.join(", ") ?? "View Item, Add to Cart, Purchase",
          validate: validateCommaList("Funnel steps"),
        });
        patch["funnelSteps"] = rawSteps
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean);
      }
    } else if (action === "name") {
      const name = await ui.text("New name:", {
        placeholder: existing.name ?? "Header promo banner",
        validate: validateExperimentName,
      });
      patch["name"] = name.trim();
    } else if (action === "desc") {
      const description = await ui.text("New description:", {
        placeholder: existing.description ?? "",
        validate: (value) => validateNonEmpty("Description")(value) ?? validateDescription(value),
      });
      patch["description"] = description.trim();
    } else if (action === "rollout") {
      const pct = await ui.text("New rollout percent (0-100):", {
        placeholder: String(existing.rolloutPercent ?? 0),
        validate: validatePercent,
      });
      patch["rolloutPercent"] = Number(pct);
    } else if (action === "weights") {
      const raw = await ui.text("Enter variant weights (e.g. A=40,B=30,C=30), or `even` for the even split:", {
        placeholder: variants.map((v) => `${v}=${Math.round(100 / variants.length)}`).join(","),
        validate: (val) => {
          try {
            weightsFor(experimentKey, val, variants);
            return undefined;
          } catch (e) {
            return e instanceof Error ? e.message : String(e);
          }
        },
      });
      patch["variantWeights"] = weightsFor(experimentKey, raw, variants);
    }
  }

  const updated = await patchWithUnlockPrompt(ui, patch, config, Boolean(flags.unlock));

  const pageUrl = await experimentPageUrl(experimentKey, config, {
    kind: updated.kind,
  });
  if (!json.enabled) {
    ui.outro(`Updated ${updated.kind === "flag" ? "flag" : "experiment"} ${experimentKey}`);
    ui.log(pageUrl);
  }

  json.emit({
    ok: true,
    command: "update",
    experimentKey,
    experiment: updated,
    pageUrl,
    ...(variantSync ? { variantSync } : {}),
    warnings,
  });
}
