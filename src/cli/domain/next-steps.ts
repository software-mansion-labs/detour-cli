import type { DashboardExperiment } from "./dashboard";
import { validateExperimentKey, validateMetricName } from "./validate";

/**
 * Input for what to do after `detour-experiments new` and the MCP `scaffold_experiment`. A new
 * experiment registers at 0% rollout, so no End User is enrolled until someone raises it.
 */
export type NewExperimentGuidanceInput = {
  /** A validated experiment key; anything else throws. */
  experimentKey: string;
  /** The primary metric; must pass the metric name rule. */
  metric: string;
  /** Variant letters as scaffolded, A first. */
  variants: readonly string[];
  /** How to invoke the CLI here, from `resolveCliCommand`. */
  cli: string;
  /** Variant files by letter, relative to the config. */
  paths: Readonly<Record<string, string>>;
  pageUrl?: string | undefined;
};

export type NewExperimentGuidance = {
  warnings: string[];
  nextSteps: string[];
};

const VARIANT_LETTER = /^[A-Z]$/;

type Split = Pick<DashboardExperiment, "variants" | "variantWeights">;

/** The variants the weights give a share. None is no weights: ones that add up to nothing count as none. */
function weightedVariants(exp: Split): string[] {
  const weights = exp.variantWeights ?? {};
  return (exp.variants ?? ["A", "B"]).filter((letter) => (weights[letter] ?? 0) > 0);
}

/**
 * True for a running experiment that splits nobody: its rollout is 0, or its weights give only A a share.
 * The dashboard counts no result then: detour-website's `isCountedSetting`; change both together.
 */
export function isRolloutPending(
  exp: Split & Pick<DashboardExperiment, "kind" | "status" | "rolloutPercent" | "winner">
): boolean {
  if (exp.kind === "flag") return false;
  if (exp.status !== "running" || exp.winner) return false;
  if ((exp.rolloutPercent ?? 0) <= 0) return true;
  const weighted = weightedVariants(exp);
  return weighted.length > 0 && weighted.every((letter) => letter === "A");
}

function treatmentLetters(variants: readonly string[]): string[] {
  const treatments = variants.filter((letter) => VARIANT_LETTER.test(letter) && letter !== "A");
  return treatments.length > 0 ? treatments : ["B"];
}

function joinLetters(letters: readonly string[]): string {
  return letters.length <= 2
    ? letters.join(" and ")
    : `${letters.slice(0, -1).join(", ")} and ${letters[letters.length - 1]}`;
}

/** Why `isRolloutPending` holds: at 0% nobody is enrolled; above it the weights keep the enrolled on A. */
export function rolloutPendingWarning(variants: readonly string[], rolloutPercent = 0): string {
  if (rolloutPercent <= 0) return "No End User is enrolled until the rollout is raised, so everyone gets A.";
  const treatments = treatmentLetters(variants);
  return `The weights put every enrolled End User on A, so ${joinLetters(treatments)} ${treatments.length === 1 ? "gets" : "get"} none and no result is counted.`;
}

/** The CLI command that enrolls every End User. A lower number enrolls that share. */
export function raiseRolloutCommand(cli: string, experimentKey: string): string {
  return `${cli} update ${experimentKey} --rollout 100`;
}

/** `raiseRolloutCommand` with what it does to `exp`, for the line that offers it. */
export function raiseRolloutAdvice(cli: string, exp: Split & Pick<DashboardExperiment, "key">): string {
  const split =
    weightedVariants(exp).length > 0
      ? "by its weights"
      : `evenly over ${joinLetters(["A", ...treatmentLetters(exp.variants ?? [])])}`;
  return `${raiseRolloutCommand(cli, exp.key)} (enrolls every End User and splits them ${split}; a lower number enrolls that share)`;
}

/** The CLI command that sets the smallest lift the test plan detects; `<lift>` is a placeholder. */
export function planCommand(cli: string, experimentKey: string): string {
  return `${cli} update ${experimentKey} --target-mde <lift>`;
}

/** The CLI command that clears the weights, for an experiment whose weights keep the enrolled on A. */
export function evenSplitCommand(cli: string, experimentKey: string): string {
  return `${cli} update ${experimentKey} --weights even`;
}

function assertSafe(experimentKey: string, metric: string): void {
  const keyProblem = validateExperimentKey(experimentKey);
  if (keyProblem) throw new Error(`Invalid experiment key "${experimentKey}": ${keyProblem}`);
  const metricProblem = validateMetricName(metric);
  if (metricProblem) throw new Error(`Invalid metric "${metric}": ${metricProblem}`);
}

/** Throws on an unvalidated key or metric: the steps are read by people and agents alike. */
export function buildNewExperimentGuidance(
  input: NewExperimentGuidanceInput
): NewExperimentGuidance {
  assertSafe(input.experimentKey, input.metric);
  const key = input.experimentKey;
  const treatments = treatmentLetters(input.variants);
  const treatmentList = joinLetters(treatments);
  const variantNoun = treatments.length === 1 ? "variant" : "variants";
  const warnings = [rolloutPendingWarning(input.variants)];

  const cli = input.cli;
  const treatmentPaths = treatments
    .map((letter) => input.paths[letter])
    .filter((p): p is string => Boolean(p));
  const editTarget =
    treatmentPaths.length > 0
      ? `${treatmentPaths.join(" and ")} (${variantNoun} ${treatmentList})`
      : `${variantNoun} ${treatmentList}`;
  const raise = `When you want End Users in the experiment: ${raiseRolloutAdvice(cli, { key, variants: [...input.variants] })}`;
  const plan = `Set the test plan before raising the rollout, as it locks at the first production exposure: ${planCommand(cli, key)} (e.g. 0.05 for a 5% lift; see --alpha, --power)`;
  return {
    warnings,
    nextSteps: [
      `Edit ${editTarget}, and add logOutcome({ metric: "${input.metric}" }) to every variant, A included: the scaffold does not insert the call (it comes from the experiment's useExperiment hook). Then run: ${cli} doctor ${key}`,
      `Ship a build with the experiment, e.g. eas update --channel production --message "start ${key}"`,
      input.pageUrl ? `${plan} — or plan it on the dashboard's Test plan: ${input.pageUrl}` : plan,
      input.pageUrl
        ? `${raise} — or set the rollout on the dashboard: ${input.pageUrl}`
        : raise,
    ],
  };
}
