/**
 * The files `detour-experiments new` writes: one declaration per experiment or flag, every
 * field a literal so the CLI can read it back.
 */
import { PACKAGE_NAME } from "../../constants";

/** A declaration's export name: the key as a PascalCase identifier. */
export function declarationExportName(key: string): string {
  const name = key
    .split(/[^A-Za-z0-9_$]+/)
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join("");
  return /^[A-Za-z_$]/.test(name) ? name : `_${name}`;
}

/** A standalone declaration's file, for a code-level experiment and a flag alike. */
export function declarationFileName(key: string): string {
  return `${key}.ts`;
}

function stringList(values: readonly string[]): string {
  return `[${values.map((value) => JSON.stringify(value)).join(", ")}]`;
}

/** The `export const … = defineExperiment({ … });` statement, every field a literal. */
export function experimentDeclarationStatement(input: {
  key: string;
  exportName: string;
  variants: readonly string[];
  metrics: readonly string[];
}): string {
  const isDefaultVariants = input.variants.join(",") === "A,B";
  const fields = [
    `  key: ${JSON.stringify(input.key)},`,
    ...(isDefaultVariants ? [] : [`  variants: ${stringList(input.variants)},`]),
    `  metrics: ${stringList(input.metrics)},`,
  ];
  return `export const ${input.exportName} = defineExperiment({
${fields.join("\n")}
});`;
}

/** A code-level experiment's file: the declaration alone. */
export function experimentDeclarationSource(input: {
  key: string;
  variants: readonly string[];
  metrics: readonly string[];
}): string {
  return `import { defineExperiment } from "${PACKAGE_NAME}";

${experimentDeclarationStatement({ ...input, exportName: declarationExportName(input.key) })}
`;
}

/** A flag's file. `variants` is left out when it is A and B, and `default` when it is A. */
export function flagDeclarationSource(input: {
  key: string;
  variants: readonly string[];
  defaultVariant: string;
}): string {
  const isDefaultVariants = input.variants.join(",") === "A,B";
  const fields = [
    `  key: ${JSON.stringify(input.key)},`,
    ...(isDefaultVariants ? [] : [`  variants: ${stringList(input.variants)},`]),
    ...(input.defaultVariant === "A" ? [] : [`  default: ${JSON.stringify(input.defaultVariant)},`]),
  ];
  return `import { defineFlag } from "${PACKAGE_NAME}";

export const ${declarationExportName(input.key)} = defineFlag({
${fields.join("\n")}
});
`;
}
