/**
 * While a component experiment runs, `<Base>.tsx` is the experiment file: it holds the declaration and
 * the component that renders the assigned variant. `detour-experiments new` writes it once.
 */
import fs from "node:fs";
import path from "node:path";
import type { SourceFile } from "ts-morph";
import { PACKAGE_NAME } from "../../constants";
import { readVariantExports, resolveComponentExport } from "./component-exports";
import { experimentDeclarationStatement } from "./declaration-source";
import type { RegistryEntry } from "./registry";

/** The segment Metro picks a file by: `Header.ios.tsx` is `Header` on iOS. */
export const PLATFORMS = ["ios", "android", "native", "web"] as const;
export type Platform = (typeof PLATFORMS)[number];

const PLATFORM_SEGMENT = `(?:\\.(${PLATFORMS.join("|")}))?`;

/** One file of a variant: `<Base>.<Letter>.<ext>`, or `<Base>.<Letter>.<platform>.<ext>`. */
export type VariantFile = {
  letter: string;
  /** Null for the neutral file, which every platform without its own file resolves to. */
  platform: Platform | null;
  file: string;
};

type VariantInfo = VariantFile & { source: string };

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function isIdentifier(name: string): boolean {
  return /^[A-Za-z_$][\w$]*$/.test(name);
}

function platformOrder(platform: Platform | null): number {
  return platform ? PLATFORMS.indexOf(platform) + 1 : 0;
}

/**
 * The variant files on disk for a component base, by letter, each letter's neutral file first.
 * The letter comes before the platform, so Metro picks the platform file for each arm.
 */
export function variantFilesOf(base: string): Map<string, VariantFile[]> {
  const dir = path.dirname(base);
  const pattern = new RegExp(`^${escapeRegExp(path.basename(base))}\\.([A-Z])${PLATFORM_SEGMENT}\\.(tsx|jsx)$`);
  const files = new Map<string, VariantFile[]>();
  if (!fs.existsSync(dir)) return files;
  for (const name of fs.readdirSync(dir).sort()) {
    const match = pattern.exec(name);
    if (!match) continue;
    const letter = match[1]!;
    const ofLetter = files.get(letter) ?? [];
    ofLetter.push({ letter, platform: (match[2] as Platform | undefined) ?? null, file: path.join(dir, name) });
    files.set(letter, ofLetter);
  }
  for (const ofLetter of files.values()) ofLetter.sort((a, b) => platformOrder(a.platform) - platformOrder(b.platform));
  return files;
}

/**
 * The platform files of a component on disk, `<Base>.<platform>.<ext>`. Metro
 * resolves `./<Base>` to one of them before it tries `<Base>.<ext>`.
 */
export function platformFilesOf(base: string): Array<{ platform: Platform; file: string }> {
  const dir = path.dirname(base);
  const pattern = new RegExp(`^${escapeRegExp(path.basename(base))}\\.(${PLATFORMS.join("|")})\\.(tsx|ts|jsx|js)$`);
  if (!fs.existsSync(dir)) return [];
  return fs
    .readdirSync(dir)
    .sort()
    .flatMap((name) => {
      const match = pattern.exec(name);
      return match ? [{ platform: match[1] as Platform, file: path.join(dir, name) }] : [];
    });
}

/** The files a component is on disk: `<Base>.<ext>` when it exists, and its platform files. */
export function componentFilesOf(componentFile: string): Array<{ platform: Platform | null; file: string }> {
  const base = componentFile.slice(0, -path.extname(componentFile).length);
  return [...(fs.existsSync(componentFile) ? [{ platform: null, file: componentFile }] : []), ...platformFilesOf(base)];
}

/** A component file's path without its platform segment: `Header.ios.tsx` is a file of `Header.tsx`. */
export function neutralPathOf(componentFile: string): string {
  const extension = path.extname(componentFile);
  const stem = componentFile.slice(0, -extension.length);
  const platform = PLATFORMS.find((candidate) => stem.endsWith(`.${candidate}`));
  return platform ? `${stem.slice(0, -platform.length - 1)}${extension}` : componentFile;
}

/**
 * The component a file is the experiment file of, as `./<Base>`: a `<Base>.tsx` or `.jsx` that
 * imports, or sits beside, a variant file of its own base name.
 */
export function componentOfExperimentFile(source: SourceFile): string | null {
  const file = source.getFilePath();
  const match = /^(.+)\.(tsx|jsx)$/.exec(path.basename(file));
  if (!match) return null;
  const name = match[1]!;
  const variantImport = new RegExp(`^\\./${escapeRegExp(name)}\\.[A-Z]${PLATFORM_SEGMENT}(\\.(tsx|jsx))?$`);
  const isExperimentFile =
    [...source.getImportDeclarations(), ...source.getExportDeclarations()].some((declaration) =>
      variantImport.test(declaration.getModuleSpecifierValue() ?? "")
    ) || variantFilesOf(path.join(path.dirname(file), name)).size > 0;
  return isExperimentFile ? `./${name}` : null;
}

/** The absolute component base (no extension) an experiment entry replaces. */
export function componentBase(entry: RegistryEntry): string | null {
  return entry.component ? path.resolve(path.dirname(entry.file), entry.component) : null;
}

const RESERVED = new Set([
  "break", "case", "catch", "class", "const", "continue", "debugger", "default", "delete", "do", "else", "enum",
  "export", "extends", "false", "finally", "for", "function", "if", "import", "in", "instanceof", "new", "null",
  "return", "super", "switch", "this", "throw", "true", "try", "typeof", "var", "void", "while", "with", "yield",
  "let", "static", "implements", "interface", "package", "private", "protected", "public", "await",
]);

/**
 * The component's name inside the experiment file: the file's name, or the first segment of a
 * dotted one, capitalized because the function calls a hook.
 */
function componentFunctionName(componentName: string): string {
  const first = componentName.split(".")[0] ?? componentName;
  const candidate = isIdentifier(first)
    ? first
    : componentName
        .split(/[^A-Za-z0-9_$]+/)
        .filter(Boolean)
        .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
        .join("");
  const name = candidate.charAt(0).toUpperCase() + candidate.slice(1);
  return isIdentifier(name) && !RESERVED.has(name) ? name : "ExperimentComponent";
}

type ComponentExport = { isDefault: boolean; exportName: string };

/** The export of a component (or variant) file that is the component, or why it cannot be told. */
function componentExportOf(source: string, componentName: string, fileName: string): ComponentExport | { error: string } {
  const resolution = resolveComponentExport(source, componentName, fileName);
  if (resolution.ok) return resolution;
  const candidates = resolution.candidates.length > 0 ? ` Exports found: ${resolution.candidates.join(", ")}.` : "";
  return { error: `Cannot tell which export of ${fileName} is the component: ${resolution.reason}.${candidates}` };
}

/** The component's name in the experiment file. A named export keeps its name, so importers still find it. */
function functionNameFor(component: ComponentExport, componentName: string): string {
  return component.isDefault ? componentFunctionName(componentName) : component.exportName;
}

/** Why a file cannot become a component experiment, checked before anything is written. */
export function componentExperimentProblem(componentFile: string, source: string): string | null {
  const extension = path.extname(componentFile);
  if (extension !== ".tsx" && extension !== ".jsx") {
    return `${path.basename(componentFile)} is not a .tsx or .jsx file. A component experiment replaces a component; for other code, declare a code-level experiment (no --component).`;
  }
  const fileName = path.basename(componentFile);
  const component = componentExportOf(source, path.basename(neutralPathOf(componentFile), extension), fileName);
  return "error" in component ? component.error : null;
}

/** The identifiers the experiment file itself declares or imports. */
function ownIdentifiers(variants: readonly string[]): string[] {
  return ["createElement", "defineExperiment", "useExperiment", "VariantProps", ...variants.map((letter) => `Variant${letter}`)];
}

/**
 * The name an experiment file exports its declaration under. A preferred name already used by
 * `source` (the component's, or variant A's) or by the file itself gets an `Experiment` suffix.
 */
export function experimentFileExportName(input: {
  source: string;
  componentName: string;
  preferred: string;
  variants: readonly string[];
}): string {
  const fileName = `${input.componentName}.tsx`;
  const component = componentExportOf(input.source, input.componentName, fileName);
  const taken = new Set([
    ...("error" in component ? [] : [functionNameFor(component, input.componentName)]),
    ...readVariantExports(input.source, fileName).names,
    ...ownIdentifiers(input.variants),
  ]);
  return taken.has(input.preferred) ? `${input.preferred}Experiment` : input.preferred;
}

/**
 * The experiment file's source for a component whose variants are on disk; `base` is absolute, with no
 * extension. Imports name no platform, so a letter's files must all export the component alike.
 */
export function experimentFileSourceFor(input: {
  base: string;
  key: string;
  /** From `experimentFileExportName`. */
  exportName: string;
  variants: readonly string[];
  metrics: readonly string[];
}): string {
  const componentName = path.basename(input.base);
  const onDisk = variantFilesOf(input.base);
  const variants = input.variants.map((letter) => {
    const file = onDisk.get(letter)?.[0]?.file;
    if (!file) throw new Error(`Variant ${letter} of ${componentName} has no file.`);
    const component = componentExportOf(fs.readFileSync(file, "utf8"), componentName, path.basename(file));
    if ("error" in component) throw new Error(component.error);
    return { letter, file, component };
  });

  const a = variants[0]!;
  return buildExperimentFileSource({
    key: input.key,
    exportName: input.exportName,
    functionName: functionNameFor(a.component, componentName),
    typed: path.extname(a.file) === ".tsx",
    declaredVariants: input.variants,
    metrics: input.metrics,
    variants: variants.map((variant) => ({
      letter: variant.letter,
      importClause: variant.component.isDefault
        ? `Variant${variant.letter}`
        : `{ ${variant.component.exportName} as Variant${variant.letter} }`,
      importPath: `./${componentName}.${variant.letter}`,
    })),
  });
}

/**
 * `typed` is false for a `.jsx` component. The file calls `createElement`, not JSX, so it compiles
 * under every `jsx` setting with no unused React import.
 */
export function buildExperimentFileSource(input: {
  key: string;
  exportName: string;
  functionName: string;
  typed: boolean;
  declaredVariants: readonly string[];
  metrics: readonly string[];
  variants: Array<{ letter: string; importClause: string; importPath: string }>;
}): string {
  const [a, ...others] = input.variants;
  if (!a) throw new Error("An experiment file needs at least one variant.");
  const variantImports = input.variants.map((v) => `import ${v.importClause} from "${v.importPath}";`).join("\n");
  const branches = others
    .map((v) => `  if (variant === "${v.letter}") return createElement(Variant${v.letter}, props);\n`)
    .join("");
  const props = input.typed ? `props: VariantProps<typeof Variant${a.letter}>` : "props";
  const sdkImports = input.typed ? "defineExperiment, useExperiment, type VariantProps" : "defineExperiment, useExperiment";

  return `"use client";

import { createElement } from "react";
import { ${sdkImports} } from "${PACKAGE_NAME}";
${variantImports}

${experimentDeclarationStatement({
  key: input.key,
  exportName: input.exportName,
  variants: input.declaredVariants,
  metrics: input.metrics,
})}

// Named exports come from variant A for every arm, so all variants must export the same names.
export * from "${a.importPath}";

export function ${input.functionName}(${props}) {
  const { variant } = useExperiment(${input.exportName});

${branches}  return createElement(Variant${a.letter}, props);
}

export default ${input.functionName};
`;
}

/**
 * Every variant file must export the same names: the experiment file re-exports variant A's named
 * exports for every arm.
 */
function exportSymmetryErrors(
  key: string,
  variants: VariantInfo[],
  display: (file: string) => string
): string[] {
  const errors: string[] = [];
  const named = (names: Set<string>) => [...names].filter((name) => name !== "default").sort();
  const [a, ...rest] = variants;
  if (!a) return errors;
  const aExports = readVariantExports(a.source, path.basename(a.file)).names;
  for (const variant of rest) {
    const vExports = readVariantExports(variant.source, path.basename(variant.file)).names;
    for (const name of named(vExports)) {
      if (!aExports.has(name)) {
        errors.push(
          `"${key}": "${name}" is exported from Variant ${variant.letter} (${display(variant.file)}) but not from Variant A (${display(a.file)}). Importers resolve named exports from Variant A, so this one would be missing for everyone.`
        );
      }
    }
    for (const name of named(aExports)) {
      if (!vExports.has(name)) {
        errors.push(
          `"${key}": "${name}" is exported from Variant A (${display(a.file)}) but not from Variant ${variant.letter} (${display(variant.file)}). Importers always receive Variant A's value, so users in ${variant.letter} would render against the wrong one.`
        );
      }
    }
  }
  return errors;
}

/** The targets a bundle is built for, and the platform files each one resolves to before the neutral file. */
const TARGETS: Record<string, readonly Platform[]> = {
  ios: ["ios", "native"],
  android: ["android", "native"],
  web: ["web"],
};

/**
 * A letter that resolves to no file on a platform where another letter resolves: that arm cannot be
 * bundled there. A neutral file resolves on every platform.
 */
function platformCoverageErrors(
  entry: RegistryEntry,
  base: string,
  onDisk: Map<string, VariantFile[]>,
  display: (file: string) => string
): string[] {
  const errors: string[] = [];
  const declaredFiles = entry.variants.flatMap((letter) => onDisk.get(letter) ?? []);
  for (const [target, platforms] of Object.entries(TARGETS)) {
    const resolved =
      declaredFiles.find((file) => file.platform && platforms.includes(file.platform)) ??
      declaredFiles.find((file) => !file.platform);
    if (!resolved) continue;
    for (const letter of entry.variants) {
      const files = onDisk.get(letter);
      if (!files || files.some((file) => !file.platform || platforms.includes(file.platform))) continue;
      const extension = path.extname(files[0]!.file);
      errors.push(
        `"${entry.key}": Variant ${letter} has no file for ${target}, where Variant ${resolved.letter} resolves to ${display(resolved.file)}. Add ${display(`${base}.${letter}.${target}${extension}`)}, or a neutral ${display(`${base}.${letter}${extension}`)}.`
      );
    }
  }
  return errors;
}

/**
 * What is wrong between a component experiment's file and its variants on disk. Nothing regenerates
 * the experiment file, so these are the only guard that it still renders every declared arm.
 */
export function experimentFileErrors(entry: RegistryEntry, display: (file: string) => string): string[] {
  const base = componentBase(entry);
  if (!base) return [];
  const componentName = path.basename(base);
  const errors: string[] = [];
  const onDisk = variantFilesOf(base);
  const declared = entry.variants.join(", ");

  for (const letter of entry.variants) {
    if (!onDisk.has(letter)) {
      errors.push(
        `"${entry.key}" (${display(entry.file)}) declares ${declared}, but ${display(`${base}.${letter}${path.extname(entry.file)}`)} is missing.`
      );
    }
  }
  for (const [letter, files] of onDisk) {
    if (entry.variants.includes(letter)) continue;
    for (const { file } of files) {
      errors.push(
        `${display(file)} is not declared: "${entry.key}" declares ${declared}. Add "${letter}" to its variants, or delete the file.`
      );
    }
  }
  const files = entry.variants.flatMap((letter) => onDisk.get(letter) ?? []);
  const extensions = new Set([...onDisk.values()].flat().map(({ file }) => path.extname(file)));
  if (extensions.size > 1) {
    errors.push(`"${entry.key}": the variants mix .tsx and .jsx; use one.`);
  }
  for (const sibling of platformFilesOf(base)) {
    errors.push(
      `"${entry.key}": ${display(sibling.file)} is beside the experiment file ${display(entry.file)}. On ${sibling.platform} "./${componentName}" resolves to it, so the experiment is skipped there. ` +
        `Move it into the variants (${componentName}.A.${sibling.platform}${path.extname(sibling.file)}, and one for every other letter), or delete it.`
    );
  }
  errors.push(...platformCoverageErrors(entry, base, onDisk, display));
  if (errors.length > 0) return errors;

  const variants: VariantInfo[] = files.map((variant) => ({ ...variant, source: fs.readFileSync(variant.file, "utf8") }));
  for (const variant of variants) {
    const component = componentExportOf(variant.source, componentName, path.basename(variant.file));
    if ("error" in component) errors.push(component.error);
  }
  errors.push(...exportSymmetryErrors(entry.key, variants, display));

  const source = fs.readFileSync(entry.file, "utf8");
  for (const letter of entry.variants) {
    const specifier = `./${componentName}.${letter}`;
    if (!new RegExp(`["']${escapeRegExp(specifier)}(\\.(tsx|jsx))?["']`).test(source)) {
      errors.push(
        `${display(entry.file)} never imports ${display(onDisk.get(letter)![0]!.file)}, so Variant ${letter} of "${entry.key}" is never rendered. Import "${specifier}" and render it when variant === "${letter}".`
      );
    }
  }
  return errors;
}
