import fs from "node:fs";
import path from "node:path";
import { PACKAGE_NAME } from "../../constants";
import { componentFilesOf, neutralPathOf, variantFilesOf, type Platform } from "./experiment-file";
import { resolveCliCommand } from "./resolve-cli";
import { expoRouterRouteOf, routeFileGuidance, toPosix } from "./screen-graph";
import { MAX_VARIANTS, MIN_VARIANTS, variantLetters } from "./variant-letters";

export type ScaffoldMetricInfo = {
  name: string;
  type?: string | undefined;
  denominator?: string | undefined;
  funnelSteps?: string[] | undefined;
};

/**
 * The on-disk contract: single upper-case letters, contiguous from A, as many as the dashboard takes.
 * `detour-experiments doctor` rejects a gap later, so one is rejected here.
 */
function normalizeVariantLetters(variants: string[] | undefined): string[] {
  if (!variants || variants.length === 0) return ["A", "B"];

  const letters: string[] = [];
  for (const raw of variants) {
    const letter = raw.trim().toUpperCase();
    if (!/^[A-Z]$/.test(letter)) {
      throw new Error(
        `Invalid variant "${raw}". Variants are single letters, contiguous from A (e.g. A,B,C).`
      );
    }
    if (!letters.includes(letter)) letters.push(letter);
  }
  letters.sort();

  if (letters.length < MIN_VARIANTS) {
    throw new Error(
      `An experiment needs at least ${MIN_VARIANTS} variants, got ${letters.join(", ") || "none"}.`
    );
  }
  if (letters.length > MAX_VARIANTS) {
    throw new Error(`An experiment has at most ${MAX_VARIANTS} variants, got ${letters.join(", ")}.`);
  }
  const expected = variantLetters(letters.length);
  const missing = expected.find((letter, i) => letters[i] !== letter);
  if (missing) {
    throw new Error(
      `Missing variant ${missing}. Variants must be contiguous from A, got ${letters.join(", ")}.`
    );
  }
  return letters;
}

function outcomeExample(metric: ScaffoldMetricInfo): string {
  switch (metric.type?.toLowerCase()) {
    case "mean":
      return `logOutcome({ metric: "${metric.name}", value: 19.99 });`;
    case "funnel": {
      const steps = metric.funnelSteps?.length
        ? metric.funnelSteps.map((step, i) => `${i + 1} = ${step}`).join(", ")
        : "1..N";
      return `logOutcome({ metric: "${metric.name}", step: 1 }); // steps: ${steps}`;
    }
    case "ratio":
      return `logOutcome({ metric: "${metric.name}" }); and logOutcome({ metric: "${metric.denominator ?? "impressions"}" });`;
    case "retention":
      return `logOutcome({ metric: "${metric.name}" }); // each time the user returns`;
    default:
      return `logOutcome({ metric: "${metric.name}" });`;
  }
}

const VARIANT_A_HEADER = "/**\n * Variant A, the control baseline. Every variant must log the same metrics.\n */\n";

function variantHeader(opts: {
  letter: string;
  exportName: string;
  declarationImport: string;
  metrics: ScaffoldMetricInfo[];
}): string {
  if (opts.letter === "A") return VARIANT_A_HEADER;
  return [
    "/**",
    ` * Variant ${opts.letter} — edit this file.`,
    " * Log outcomes through the experiment's hook:",
    ` *   import { useExperiment } from "${PACKAGE_NAME}";`,
    ` *   import { ${opts.exportName} } from "${opts.declarationImport}";`,
    ` *   const { logOutcome } = useExperiment(${opts.exportName});`,
    ...opts.metrics.map((metric) => ` *   ${outcomeExample(metric)}`),
    " * Every variant must log the same metrics (detour-experiments doctor checks it).",
    " */",
    "",
  ].join("\n");
}

type DeclaredScaffoldResult = {
  /**
   * Every variant letter to its file, relative to `displayRoot`: its neutral file, or its first
   * platform file when it has no neutral one.
   */
  paths: Record<string, string>;
  /** The component's path, where the experiment file goes, relative to `displayRoot`. */
  entryPath: string;
  created: boolean;
  /** False when the component was not there: variants were kept, or seeded from variant A or a stub. */
  sourceExisted: boolean;
};

/**
 * Moves a component, with its platform files, into `<Base>.<Letter>` files so the experiment file can
 * take its place. `force` overwrites variants, unless the component is gone: they are its only copy.
 */
export function scaffoldDeclaredVariants(opts: {
  /** Absolute path of the component file, or of one of its platform files. */
  componentFile: string;
  /** The Expo Router app dir, if any: route files there cannot be experiments. */
  appDir: string | null;
  displayRoot: string;
  exportName: string;
  /** How a variant imports the declaration. */
  declarationImport: string;
  variants?: string[] | undefined;
  metrics: ScaffoldMetricInfo[];
  force?: boolean | undefined;
}): DeclaredScaffoldResult {
  const full = neutralPathOf(path.resolve(opts.componentFile));
  const dir = path.dirname(full);
  const ext = path.extname(full);
  const name = path.basename(full, ext);
  const base = path.join(dir, name);
  const rel = (file: string) => toPosix(path.relative(opts.displayRoot, file));

  const route = opts.appDir ? expoRouterRouteOf(opts.appDir, full) : null;
  if (route) throw new Error(routeFileGuidance(resolveCliCommand(opts.displayRoot), rel(full), route));

  const letters = normalizeVariantLetters(opts.variants);
  const paths = () => {
    const onDisk = variantFilesOf(base);
    return Object.fromEntries(letters.map((letter) => [letter, rel(onDisk.get(letter)?.[0]?.file ?? `${base}.${letter}${ext}`)]));
  };

  const componentFiles = componentFilesOf(full);
  const variantFiles = variantFilesOf(base);
  const existing = letters.filter((letter) => variantFiles.has(letter));

  const sourceExisted = componentFiles.length > 0;
  const kept = sourceExisted ? [] : existing;
  if (kept.length === letters.length) {
    return { paths: paths(), entryPath: rel(full), created: false, sourceExisted: false };
  }
  if (existing.length > 0 && !opts.force) {
    throw new Error(
      sourceExisted
        ? `Variant files already exist beside ${rel(full)} (${existing.join(", ")}). Pass --force to overwrite them with ${rel(full)}.`
        : `${rel(full)} is gone and only some of its variant files exist (${existing.join(", ")}). Pass --force to keep them and write the missing ones.`
    );
  }

  let seeds: Array<{ platform: Platform | null; extension: string; source: string }> = [
    { platform: null, extension: ext, source: `export default function ${name}() {\n  return null;\n}\n` },
  ];
  if (sourceExisted) {
    seeds = componentFiles.map(({ platform, file }) => ({
      platform,
      extension: path.extname(file),
      source: fs.readFileSync(file, "utf8"),
    }));
  } else if (kept.includes("A")) {
    seeds = variantFiles.get("A")!.map(({ platform, file }) => {
      const variantA = fs.readFileSync(file, "utf8");
      return {
        platform,
        extension: path.extname(file),
        source: variantA.startsWith(VARIANT_A_HEADER) ? variantA.slice(VARIANT_A_HEADER.length) : variantA,
      };
    });
  }

  fs.mkdirSync(dir, { recursive: true });
  for (const letter of letters) {
    if (kept.includes(letter)) continue;
    for (const stale of variantFiles.get(letter) ?? []) fs.unlinkSync(stale.file);
    const header = variantHeader({
      letter,
      exportName: opts.exportName,
      declarationImport: opts.declarationImport,
      metrics: opts.metrics,
    });
    for (const seed of seeds) {
      const platform = seed.platform ? `.${seed.platform}` : "";
      fs.writeFileSync(`${base}.${letter}${platform}${seed.extension}`, `${header}${seed.source}`, "utf8");
    }
  }
  for (const { file } of componentFiles) fs.unlinkSync(file);

  return { paths: paths(), entryPath: rel(full), created: true, sourceExisted };
}
