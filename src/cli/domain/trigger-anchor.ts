/** Copy of the SDK's trigger test id prefix; change both together. */
const TRIGGER_TESTID_PREFIX = "detour-experiments-trigger:";

/** Lowercase letters, digits, `_` and `-`, 1–32 characters. */
export const TRIGGER_ANCHOR_KEY_PATTERN = /^[a-z0-9_-]{1,32}$/;

export function isValidTriggerAnchorKey(key: string): boolean {
  return TRIGGER_ANCHOR_KEY_PATTERN.test(key);
}

/** The test id capture looks for. An invalid key falls back to the metric-only id, as in the SDK. */
export function triggerTestId(metric: string, key?: string): string {
  const base = `${TRIGGER_TESTID_PREFIX}${metric}`;
  return key !== undefined && isValidTriggerAnchorKey(key) ? `${base}:${key}` : base;
}
