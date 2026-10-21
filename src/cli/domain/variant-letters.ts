/** The dashboard's bounds on how many variants an experiment or flag has. */
export const MIN_VARIANTS = 2;
export const MAX_VARIANTS = 6;

export const VARIANT_LETTERS_RULE = `${MIN_VARIANTS} to ${MAX_VARIANTS} letters, contiguous from A`;

/** The first `count` variant letters: A, B, C… */
export function variantLetters(count: number): string[] {
  return Array.from({ length: count }, (_, i) => String.fromCharCode(65 + i));
}

/** Why the dashboard would refuse `letters` as an item's variants, or undefined. Order counts. */
export function variantLettersProblem(letters: readonly unknown[]): string | undefined {
  const valid =
    letters.length >= MIN_VARIANTS &&
    letters.length <= MAX_VARIANTS &&
    letters.join(",") === variantLetters(letters.length).join(",");
  return valid ? undefined : `Variants must be ${VARIANT_LETTERS_RULE} (got ${JSON.stringify(letters)}).`;
}
