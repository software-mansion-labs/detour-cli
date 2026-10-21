/**
 * An experiment's human name can change; its key never does. `experimentKeyFromName` and
 * `humanizeExperimentKey` are copies of detour-website `lib/experiments/keys.ts`: change both together.
 */
import { EXPERIMENT_KEY_MAX_LENGTH, validateExperimentKey } from "./validate";

/** The dashboard's limit for a name, trimmed. */
export const EXPERIMENT_NAME_MAX_LENGTH = 60;
/** The dashboard's limit for a description. */
export const EXPERIMENT_DESCRIPTION_MAX_LENGTH = 160;
/** The dashboard's limit for a variant label. */
export const VARIANT_LABEL_MAX_LENGTH = 40;

/**
 * Letters NFKD leaves whole, spelled in ASCII: Polish ł, and the ligatures and
 * letters of other Latin alphabets that have no combining-mark form.
 */
const LETTER_SPELLINGS: Readonly<Record<string, string>> = {
  ł: "l",
  Ł: "L",
  ß: "ss",
  ẞ: "SS",
  æ: "ae",
  Æ: "AE",
  œ: "oe",
  Œ: "OE",
  ø: "o",
  Ø: "O",
  đ: "d",
  Đ: "D",
  ð: "d",
  Ð: "D",
  þ: "th",
  Þ: "TH",
  ı: "i",
};

/**
 * The key a new experiment gets from its name: "Header promo banner" is `HeaderPromoBanner`.
 * Returns "" when the name has no letters; the caller then needs an explicit key.
 */
export function experimentKeyFromName(name: string): string {
  const ascii = name
    .normalize("NFKD")
    .replace(/\p{M}/gu, "")
    // eslint-disable-next-line no-control-regex
    .replace(/[^\x00-\x7F]/g, (char) => LETTER_SPELLINGS[char] ?? " ");
  return ascii
    .split(/[^A-Za-z0-9]+/)
    .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
    .join("")
    .replace(/^[^A-Za-z]+/, "")
    .slice(0, EXPERIMENT_KEY_MAX_LENGTH);
}

function isAcronym(word: string): boolean {
  return !/[a-z]/.test(word) && /[A-Z].*[A-Z]/.test(word);
}

/**
 * The name the dashboard gives an experiment created with only a key, in sentence case.
 * The CLI never sends it; it only shows what the dashboard derives.
 */
export function humanizeExperimentKey(key: string): string {
  const sentence = key
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/([A-Z])([A-Z][a-z])/g, "$1 $2")
    .replace(/[_-]/g, " ")
    .split(" ")
    .filter(Boolean)
    .map((word) => (isAcronym(word) ? word : word.toLowerCase()))
    .join(" ");
  return (sentence.charAt(0).toUpperCase() + sentence.slice(1))
    .slice(0, EXPERIMENT_NAME_MAX_LENGTH)
    .replace(/ +$/, "");
}

export function validateExperimentName(value: string): string | undefined {
  const name = value.trim();
  if (!name) return "Experiment name is required.";
  if (name.length > EXPERIMENT_NAME_MAX_LENGTH) {
    return `Keep the name to ${EXPERIMENT_NAME_MAX_LENGTH} characters or fewer (it has ${name.length}).`;
  }
  return undefined;
}

/** A description is optional; blank means none. */
export function validateDescription(value: string): string | undefined {
  const description = value.trim();
  if (description.length > EXPERIMENT_DESCRIPTION_MAX_LENGTH) {
    return `Keep the description to ${EXPERIMENT_DESCRIPTION_MAX_LENGTH} characters or fewer (it has ${description.length}): one sentence on what B changes and which event it should move.`;
  }
  return undefined;
}

/** Labels by variant letter; each letter must be one of `variants`. */
export function validateVariantLabels(
  labels: Readonly<Record<string, string>>,
  variants: readonly string[]
): string | undefined {
  for (const [letter, label] of Object.entries(labels)) {
    if (!variants.includes(letter)) {
      return `variantLabels names "${letter}", which is not one of the variants ${variants.join(", ")}.`;
    }
    if (label.trim().length > VARIANT_LABEL_MAX_LENGTH) {
      return `variantLabels.${letter} must be at most ${VARIANT_LABEL_MAX_LENGTH} characters.`;
    }
  }
  return undefined;
}

/** The key rule before the length limit: what a pre-name `--name` looked like. */
const KEY_SHAPE = /^[A-Za-z][A-Za-z0-9_-]*$/;

export type ExperimentIdentity = {
  key: string;
  /** The human name, when one was given; absent, the dashboard derives it from the key. */
  name?: string;
  /** Where the key came from: `--key`, a key-shaped `--name` (legacy), or a slug of the name. */
  keySource: "key" | "name" | "slug";
};

/**
 * An explicit key wins. Otherwise a name shaped like a key is the key and no name is sent;
 * otherwise the key is `experimentKeyFromName(name)`. Nothing is validated here.
 */
export function resolveKeyAndName(input: {
  name?: string | undefined;
  key?: string | undefined;
}): ExperimentIdentity {
  const name = input.name?.trim() || undefined;
  const key = input.key?.trim() || undefined;
  if (key) return { key, ...(name ? { name } : {}), keySource: "key" };
  if (!name) return { key: "", keySource: "key" };
  if (KEY_SHAPE.test(name)) return { key: name, keySource: "name" };
  return { key: experimentKeyFromName(name), name, keySource: "slug" };
}

/** Why the identity can't create an experiment, or undefined when it can. */
export function experimentIdentityProblem(identity: ExperimentIdentity): string | undefined {
  if (identity.name !== undefined) {
    const nameProblem = validateExperimentName(identity.name);
    if (nameProblem) return `Invalid experiment name "${identity.name}": ${nameProblem}`;
  }
  if (identity.keySource === "slug" && !identity.key) {
    return `Could not derive a key from the name "${identity.name}": it needs at least one letter. Pass a key explicitly (e.g. PromoBanner).`;
  }
  if (!identity.key) return "An experiment name or key is required.";
  const keyProblem = validateExperimentKey(identity.key);
  if (keyProblem) {
    return identity.keySource === "slug"
      ? `The key "${identity.key}" derived from the name "${identity.name}" is not usable: ${keyProblem} Pass a key explicitly.`
      : `Invalid experiment key "${identity.key}": ${keyProblem}`;
  }
  return undefined;
}
