/**
 * Shared validators for prompts, flags and MCP inputs. Each returns an error message, or undefined
 * when the value is acceptable.
 */

/** The dashboard's limit for a new key; older, longer keys still resolve. */
export const EXPERIMENT_KEY_MAX_LENGTH = 64;
/**
 * The dashboard's key rule. The key names the declaration and seeds bucketing,
 * so it starts with a letter and never changes.
 */
const KEY_PATTERN = /^[A-Za-z][A-Za-z0-9_-]*$/;
/**
 * An outcome is an App Event and a metric is its name, so a metric is held to
 * the dashboard's App Event name rule; any other name could never be logged.
 */
export const METRIC_NAME_PATTERN = /^[a-z0-9_]{1,64}$/;
export const METRIC_NAME_RULE =
  "Use lowercase letters, digits and _ only, at most 64 (e.g. cta_click): outcomes are App Events, and the dashboard rejects any other event name.";

export function validateExperimentKey(value: string): string | undefined {
  const key = value.trim();
  if (!key) return "Experiment key is required.";
  if (!KEY_PATTERN.test(key)) {
    return "Use letters, digits, - or _ only, starting with a letter (e.g. PromoBanner).";
  }
  if (key.length > EXPERIMENT_KEY_MAX_LENGTH) {
    return `Keep the key to ${EXPERIMENT_KEY_MAX_LENGTH} characters or fewer (it has ${key.length}).`;
  }
  return undefined;
}

export function validateMetricName(value: string): string | undefined {
  const name = value.trim();
  if (!name) return "Metric name is required.";
  if (!METRIC_NAME_PATTERN.test(name)) return METRIC_NAME_RULE;
  return undefined;
}

export function validateComponentPath(value: string): string | undefined {
  const componentPath = value.trim();
  if (!componentPath) return "Component path is required.";
  if (!/\.(tsx|jsx)$/.test(componentPath)) {
    return "Point at a component file (.tsx or .jsx).";
  }
  return undefined;
}

export function validateNonEmpty(label: string) {
  return (value: string): string | undefined =>
    value.trim() ? undefined : `${label} is required.`;
}

/** Validates a comma separated list, e.g. funnel step names. */
export function validateCommaList(label: string, minItems = 2) {
  return (value: string): string | undefined => {
    const items = value
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    if (items.length < minItems) {
      return `${label}: enter at least ${minItems} comma separated names.`;
    }
    return undefined;
  };
}

export function validatePercent(value: string): string | undefined {
  const raw = value.trim();
  if (!raw) return "A rollout percent is required.";
  const pct = Number(raw);
  if (!Number.isFinite(pct)) return "Enter a number between 0 and 100.";
  if (pct < 0 || pct > 100) return "Rollout percent must be between 0 and 100.";
  return undefined;
}
