import fs from "node:fs";
import path from "node:path";
import type { CliUI } from "../ui/contract";
import { requireAppId, resolveAppDir, type ProjectConfig } from "../domain/config";
import { getCredentials, storedAppLabel } from "../domain/credentials";
import {
  createExperiment,
  getExperiment,
  getExperimentStats,
  experimentPageUrl,
  experimentsPageUrl,
  termsAcceptStep,
  termsNotAccepted,
  termsRequiredError,
  DashboardHttpError,
  type DashboardExperiment,
  type DashboardMetricDef,
} from "../domain/dashboard";
import {
  declarationExportName,
  declarationFileName,
  experimentDeclarationSource,
  flagDeclarationSource,
} from "../domain/declaration-source";
import { assertMetricType, METRIC_TYPE_CHOICES } from "../domain/metric-types";
import { openProgram, parseFile } from "../domain/program";
import {
  componentExperimentProblem,
  componentFilesOf,
  componentOfExperimentFile,
  experimentFileExportName,
  experimentFileSourceFor,
  neutralPathOf,
  variantFilesOf,
} from "../domain/experiment-file";
import { declarationCalls, readRegistry } from "../domain/registry";
import { addToRegistry, moduleSpecifierFor, type RegistryEdit } from "../domain/registry-edit";
import { scaffoldDeclaredVariants, type ScaffoldMetricInfo } from "../domain/scaffold";
import { expoRouterRouteOf, routeFileGuidance, toPosix } from "../domain/screen-graph";
import { resolveCliCommand } from "../domain/resolve-cli";
import { assertMetricsAccepted, metricsFromFlags } from "../domain/metric-defs";
import { buildNewExperimentGuidance } from "../domain/next-steps";
import { createJsonEmitter } from "../util/json-output";
import { fetchTermsStatus } from "../../mcp/publish";
import {
  experimentIdentityProblem,
  humanizeExperimentKey,
  resolveKeyAndName,
  validateDescription,
  validateExperimentName,
  validateVariantLabels,
} from "../domain/experiment-name";
import {
  validateCommaList,
  validateComponentPath,
  validateExperimentKey,
  validateMetricName,
} from "../domain/validate";
import { parseDirectionFlag, parseStatParamFlags, type StatParamFlags } from "../domain/stat-params";
import { VARIANT_LETTERS_RULE, variantLettersProblem } from "../domain/variant-letters";

export type NewContext = {
  /** Where relative `--component` and `--dir` paths start. */
  cwd: string;
  config: ProjectConfig;
};

export type NewFlags = StatParamFlags & {
  kind: "experiment" | "flag";
  yes?: boolean;
  json?: boolean;
  force?: boolean;
  /** The human name ("Header promo banner"); a key-shaped name with no key is the key. */
  name?: string;
  /** The key; derived from `name` when absent. */
  key?: string;
  description?: string;
  /** Experiments: the component the experiment replaces. */
  component?: string;
  /** Where the declaration goes when there is no component; default: the registry's folder. */
  dir?: string;
  variants?: string;
  metric?: string;
  metricType?: string;
  /** Which way `metric` gets better: `increase` (default) or `decrease`. */
  direction?: string;
  denominator?: string;
  funnelSteps?: string;
  metrics?: string;
  /** Structured metric models (MCP); take precedence over the metric flags. */
  metricDefs?: DashboardMetricDef[];
  /** Display labels by variant letter, e.g. `{ B: "Get it today" }`. */
  variantLabels?: Record<string, string>;
  /** Flags: the declared default, one of the variants. */
  defaultVariant?: string;
  onExisting?: "fail" | "overwrite";
};

type KeyResolution =
  | { action: "proceed"; key: string; keyChangedFrom?: string }
  | { action: "overwrite"; key: string; existing?: DashboardExperiment; exposures: Record<string, number> }
  | { action: "cancel" };

type Auth = { cliApiKey?: string | undefined; appId: string };

/**
 * Call before the first prompt or file write. When the terms cannot be read, it passes and the
 * create request refuses instead.
 */
async function requireTermsAccepted(auth: Auth, noun: string): Promise<void> {
  if (!auth.cliApiKey) return;
  const status = await fetchTermsStatus(auth).catch(() => null);
  if (!status || status.accepted) return;
  const acceptUrl = await experimentsPageUrl(auth);
  throw termsRequiredError(
    [
      `${termsNotAccepted(status.acceptedVersion)}, so no ${noun} can be created yet. No files were written.`,
      "",
      termsAcceptStep(acceptUrl),
    ].join("\n"),
    { acceptUrl, requiredVersion: status.requiredVersion }
  );
}

/** The create was refused after the files were written: `requireTermsAccepted` could not read the terms. */
function termsRefusedAfterWrite(refusal: DashboardHttpError): DashboardHttpError {
  return new DashboardHttpError(
    refusal.status,
    refusal.code,
    [
      refusal.message,
      "",
      "The files were still written, and `new` refuses a key that is already declared: once the terms are accepted, create the record on the dashboard or with the create_experiment MCP tool.",
    ].join("\n"),
    refusal.details
  );
}

function baseOf(componentFile: string): string {
  return componentFile.slice(0, -path.extname(componentFile).length);
}

/**
 * The source a component experiment is checked and named from: the component, variant A when
 * it is already split, or the stub the scaffold writes when it does not exist yet.
 */
function componentSourceFor(componentFile: string): string {
  const file = (componentFilesOf(componentFile)[0] ?? variantFilesOf(baseOf(componentFile)).get("A")?.[0])?.file;
  return file
    ? fs.readFileSync(file, "utf8")
    : `export default function ${path.basename(baseOf(componentFile))}() {\n  return null;\n}\n`;
}

/**
 * Why a component file that already declares something cannot become an
 * experiment: it is one already, or the declaration has to move out first.
 */
function declaringFileProblem(file: string, shown: string): string | null {
  const source = parseFile(file);
  const [declared] = declarationCalls(source);
  if (!declared) return null;
  return componentOfExperimentFile(source)
    ? `${shown} is already an experiment file: a component holds one experiment at a time. Conclude it first.`
    : `${shown} declares ${declared.kind === "defineFlag" ? "a flag" : "an experiment"} inline. Move the declaration to its own file first.`;
}

type LocalConflict = { reason: string; advice: string };

/**
 * Where the key is already taken on this machine: the registry, or, for a
 * standalone declaration, a module named `<Key>` in the folder it would go to.
 */
function localConflict(config: ProjectConfig, key: string, standaloneDir: string | null): LocalConflict | null {
  const taken = readRegistry(openProgram(config), config).entries.find((entry) => entry.key === key);
  if (taken) return { reason: `it is already declared in ${taken.file}`, advice: "Pick another key." };
  if (!standaloneDir) return null;
  const existing = ["ts", "tsx", "js", "jsx"]
    .map((extension) => path.join(standaloneDir, `${key}.${extension}`))
    .find((file) => fs.existsSync(file));
  if (existing) {
    return { reason: `${existing} already exists`, advice: "Pass --dir to declare it elsewhere, or choose another key." };
  }
  return null;
}

/**
 * `standaloneDir` is where a standalone declaration would go; null for a component experiment.
 * Overwriting replaces the dashboard record: a declaration on disk is never overwritten.
 */
async function resolveKey(
  ui: CliUI,
  config: ProjectConfig,
  initialKey: string,
  flags: NewFlags,
  auth: Auth,
  standaloneDir: string | null
): Promise<KeyResolution> {
  let currentKey = initialKey;

  while (true) {
    const local = localConflict(config, currentKey, standaloneDir);
    let remote: DashboardExperiment | null = null;
    let exposures: Record<string, number> = {};

    if (auth.cliApiKey) {
      try {
        remote = await getExperiment(currentKey, auth);
        try {
          const stats = await getExperimentStats(currentKey, auth);
          exposures = Object.fromEntries(
            Object.entries(stats.variants ?? {}).map(([letter, arm]) => [letter, arm?.exposures ?? 0])
          );
        } catch {
          // Exposure counts only decorate the conflict report.
        }
      } catch (err) {
        if (!(err instanceof DashboardHttpError && err.status === 404) && !flags.json) {
          ui.note(
            `Could not check the dashboard for this key; proceeding with the local check only.\n${err instanceof Error ? err.message : String(err)}`,
            "Dashboard check skipped"
          );
        }
        remote = null;
      }
    } else if (!flags.json && !flags.yes) {
      ui.note(`No CLI Key for App "${storedAppLabel(auth.appId)}" (run \`${resolveCliCommand(config.dir)} login\`); skipping the dashboard check.`, "Offline");
    }

    if (!local && !remote) {
      return {
        action: "proceed",
        key: currentKey,
        ...(currentKey !== initialKey ? { keyChangedFrom: initialKey } : {}),
      };
    }

    if (flags.yes || flags.json) {
      if (!local && flags.onExisting === "overwrite") {
        return { action: "overwrite", key: currentKey, ...(remote ? { existing: remote } : {}), exposures };
      }
      const where = local ? `locally: ${local.reason}` : "on the dashboard";
      throw new Error(
        `"${currentKey}" already exists ${where}. ` +
          (local ? local.advice : "Use --on-existing overwrite to replace it, or pick another key.")
      );
    }

    const exposureSummary = Object.entries(exposures).map(([letter, count]) => `${letter} ${count}`).join(" / ");
    const total = Object.values(exposures).reduce((sum, count) => sum + count, 0);
    ui.note(
      local
        ? `"${currentKey}" is taken: ${local.reason}. ${local.advice}`
        : `"${currentKey}" already exists on the dashboard (status: ${remote!.status}, exposures: ${exposureSummary || "none"}).`,
      "Key conflict"
    );

    const options: Array<{ label: string; value: "use_another" | "overwrite" | "cancel" }> = [
      { label: "› Use another key", value: "use_another" },
      ...(local
        ? []
        : [{ label: `  Overwrite "${currentKey}" — replaces the record and DELETES all collected events`, value: "overwrite" as const }]),
      { label: "  Cancel — nothing will be written", value: "cancel" },
    ];
    const choice = await ui.select("How would you like to resolve this conflict?", options);

    if (choice === "use_another") {
      const next = await ui.text("Enter a new key:", {
        validate: validateExperimentKey,
        placeholder: `${currentKey}V2`,
      });
      if (next.trim()) currentKey = next.trim();
      continue;
    }
    if (choice === "overwrite") {
      const sure = await ui.confirm(
        `Are you sure you want to overwrite "${currentKey}"? All ${total} events will be deleted. This cannot be undone.`,
        { defaultYes: false }
      );
      if (sure) {
        return { action: "overwrite", key: currentKey, ...(remote ? { existing: remote } : {}), exposures };
      }
      continue;
    }
    return { action: "cancel" };
  }
}

/**
 * The metric models, from flags or prompts. The first is primary.
 * The dashboard never treats the primary metric as a guardrail.
 */
async function collectMetrics(ui: CliUI, flags: NewFlags, interactive: boolean): Promise<DashboardMetricDef[]> {
  const metrics: DashboardMetricDef[] = [];

  if (flags.metricDefs && flags.metricDefs.length > 0) {
    metrics.push(
      ...flags.metricDefs.map(({ isGuardrail, ...metric }, index) => ({
        ...metric,
        type: assertMetricType(metric.type || "conversion", `Metric ${metric.name}'s type`),
        isPrimary: index === 0,
        ...(isGuardrail && index !== 0 ? { isGuardrail: true } : {}),
      }))
    );
  } else if (flags.metrics) {
    metrics.push(...metricsFromFlags({ ...flags, metrics: flags.metrics }));
  }

  if (metrics.length === 0) {
    const type: string = flags.metricType
      ? assertMetricType(flags.metricType, "--metric-type")
      : interactive
        ? await ui.select<string>("What type of metric model?", METRIC_TYPE_CHOICES)
        : "conversion";
    let denominator = flags.denominator;
    let funnelSteps = flags.funnelSteps?.split(",").map((s) => s.trim()).filter(Boolean);
    let name: string;

    if (type === "ratio") {
      name = flags.metric ?? (await ui.text("What is the numerator metric?", { placeholder: "clicks", validate: validateMetricName }));
      denominator ??= await ui.text("What is the denominator metric?", { placeholder: "impressions", validate: validateMetricName });
    } else if (type === "funnel") {
      name = flags.metric ?? (await ui.text("What is the primary funnel metric name?", { placeholder: "checkout_flow", validate: validateMetricName }));
      if (!funnelSteps && interactive) {
        const raw = await ui.text("Enter funnel step names (comma separated):", {
          placeholder: "View Product, Add to Cart, Purchase",
          validate: validateCommaList("Funnel steps"),
        });
        funnelSteps = raw.split(",").map((s) => s.trim()).filter(Boolean);
      }
    } else {
      name = flags.metric ?? (await ui.text("What do you want to measure?", {
        placeholder: type === "mean" ? "purchase_amount" : "cta_click",
        validate: validateMetricName,
      }));
    }
    metrics.push({
      name,
      type,
      isPrimary: true,
      ...(flags.direction ? { direction: parseDirectionFlag(flags.direction) } : {}),
      ...(denominator ? { denominator } : {}),
      ...(funnelSteps && funnelSteps.length > 0 ? { funnelSteps } : {}),
    });

    let more = interactive
      ? await ui.confirm("Would you like to track additional secondary metrics?", { defaultYes: false })
      : false;
    while (more) {
      const secType = await ui.select<string>("Select secondary metric type:", METRIC_TYPE_CHOICES);
      const secName = await ui.text("Metric name:", {
        placeholder: secType === "mean" ? "order_revenue" : "secondary_click",
        validate: validateMetricName,
      });
      let secDenominator: string | undefined;
      let secSteps: string[] | undefined;
      if (secType === "ratio") {
        secDenominator = await ui.text("Denominator metric:", { placeholder: "impressions", validate: validateMetricName });
      } else if (secType === "funnel") {
        const raw = await ui.text("Funnel step names:", {
          placeholder: "Step 1, Step 2, Step 3",
          validate: validateCommaList("Funnel steps"),
        });
        secSteps = raw.split(",").map((s) => s.trim()).filter(Boolean);
      }
      if (secName) {
        metrics.push({
          name: secName,
          type: secType,
          isPrimary: false,
          ...(secDenominator ? { denominator: secDenominator } : {}),
          ...(secSteps && secSteps.length > 0 ? { funnelSteps: secSteps } : {}),
        });
      }
      more = await ui.confirm("Add another metric?", { defaultYes: false });
    }
  }

  if (metrics.length === 0) throw new Error("At least one metric is required. Pass --metric or --metrics.");
  for (const metric of metrics) {
    const problem = validateMetricName(metric.name);
    if (problem) throw new Error(`Invalid metric "${metric.name}": ${problem}`);
    if (metric.denominator) {
      const denominatorProblem = validateMetricName(metric.denominator);
      if (denominatorProblem) throw new Error(`Invalid denominator metric "${metric.denominator}": ${denominatorProblem}`);
    }
  }
  return metrics;
}

/** The metric names the declaration lists: every metric, and every ratio's denominator. */
function declaredMetricNames(metrics: DashboardMetricDef[]): string[] {
  const names: string[] = [];
  for (const metric of metrics) {
    for (const name of [metric.name, metric.denominator]) {
      if (name && !names.includes(name)) names.push(name);
    }
  }
  return names;
}

/** A flag's `--default`: one of its variants, A when not given. */
function parseDefaultVariant(raw: string | undefined, variants: readonly string[]): string {
  const letter = raw?.trim().toUpperCase() || "A";
  if (!variants.includes(letter)) {
    throw new Error(
      `Invalid --default "${raw}". Use one of the flag's variants (${variants.join(", ")}): A is the flag off.`
    );
  }
  return letter;
}

/**
 * Starting traffic that serves the declared default: off for A, everyone on the default otherwise.
 * Past two variants weights say it, since a rollout would spread users across every variant but A.
 */
function flagStartingTraffic(
  variants: readonly string[],
  defaultVariant: string
): { rolloutPercent: number; variantWeights?: Record<string, number> } {
  if (defaultVariant === "A") return { rolloutPercent: 0 };
  if (variants.length <= 2) return { rolloutPercent: 100 };
  return {
    rolloutPercent: 100,
    variantWeights: Object.fromEntries(variants.map((letter) => [letter, letter === defaultVariant ? 1 : 0])),
  };
}

function parseVariantLetters(raw: string | undefined): string[] {
  const letters = raw ? raw.split(",").map((s) => s.trim().toUpperCase()).filter(Boolean) : ["A", "B"];
  if (variantLettersProblem(letters)) {
    throw new Error(`Invalid --variants "${raw}". Use ${VARIANT_LETTERS_RULE} (e.g. A,B,C).`);
  }
  return letters;
}

export type NewReport = {
  ok: true;
  command: "new";
  kind: "experiment" | "flag";
  experimentKey: string;
  name: string;
  description?: string;
  declaration: { file: string; exportName: string };
  registry: RegistryEdit;
  scaffold?: { paths: Record<string, string>; entryPath: string; created: boolean; sourceExisted: boolean };
  dashboardRecord: "created" | "overwritten" | "failed";
  keyChangedFrom?: string;
  overwrittenStats?: { exposures: Record<string, number> };
  metrics?: DashboardMetricDef[];
  dashboardWarning: string | null;
  warnings: string[];
  nextSteps: string[];
  pageUrl: string;
};

export type NewCancelled = { ok: true; command: "new"; cancelled: true; message: string };

/** The line of human output that says what became of the dashboard record. */
function dashboardRecordLine(record: NewReport["dashboardRecord"], rolloutPercent: number | undefined): string {
  if (record === "failed") {
    return "✗ Dashboard record NOT created (the reason is above). The files were still written, and `new` refuses a key that is already declared: fix the cause, then create the record on the dashboard or with the create_experiment MCP tool.";
  }
  const rollout = rolloutPercent === undefined ? "" : ` at a ${rolloutPercent}% rollout`;
  return record === "overwritten"
    ? `✓ Dashboard record replaced${rollout}: the old record's exposures were deleted.`
    : `✓ Dashboard record created${rollout}.`;
}

/**
 * Validates everything before the first write, then writes the declaration, the registry entry and
 * the dashboard record. With `--component`, the component's own file becomes the experiment file.
 */
export async function runNewCommand(
  ui: CliUI,
  ctx: NewContext,
  flags: NewFlags
): Promise<NewReport | NewCancelled> {
  const { config } = ctx;
  const isFlag = flags.kind === "flag";
  const noun = isFlag ? "flag" : "experiment";
  const yes = Boolean(flags.yes);
  const json = createJsonEmitter(Boolean(flags.json), ui);
  const interactive = !yes && !json.enabled;

  if (yes && !flags.name && !flags.key) {
    throw new Error(`Non-interactive \`new ${noun}\` requires a key (or --name).`);
  }
  if (yes && !isFlag && !flags.metric && !flags.metrics && !flags.metricDefs?.length) {
    throw new Error("Non-interactive `new experiment` requires --metric (or --metrics).");
  }
  if (flags.component && flags.dir) {
    throw new Error("Pass --component or --dir, not both: a component experiment is declared beside its component.");
  }
  if (isFlag && flags.component) throw new Error("A flag has no component; use --dir to choose where it is declared.");

  const appId = requireAppId(config);
  const auth: Auth = { appId, ...getCredentials(appId) };
  const statParams = isFlag ? {} : parseStatParamFlags(flags);
  const variants = parseVariantLetters(flags.variants);
  const defaultVariant = isFlag ? parseDefaultVariant(flags.defaultVariant, variants) : "A";
  const variantLabels = flags.variantLabels
    ? Object.fromEntries(
        Object.entries(flags.variantLabels)
          .map(([letter, label]) => [letter.trim().toUpperCase(), label.trim()] as const)
          .filter(([, label]) => label)
      )
    : undefined;
  if (variantLabels) {
    const problem = validateVariantLabels(variantLabels, variants);
    if (problem) throw new Error(problem);
  }

  if (!json.enabled) {
    ui.intro(`detour-experiments new ${noun}`);
  }
  await requireTermsAccepted(auth, noun);

  let identity = resolveKeyAndName({ name: flags.name, key: flags.key });
  let description = flags.description?.trim() || undefined;
  if (!flags.name && !flags.key) {
    const name = await ui.text(`What should we call the ${noun}?`, {
      placeholder: isFlag ? "Dark mode" : "Header promo banner",
      validate: validateExperimentName,
    });
    const proposed = resolveKeyAndName({ name }).key;
    const key = await ui.text("Key (used in code; it can't change later):", {
      ...(proposed ? { defaultValue: proposed } : {}),
      placeholder: proposed || (isFlag ? "DarkMode" : "HeaderPromoBanner"),
      validate: validateExperimentKey,
    });
    identity = resolveKeyAndName({ name, key });
    if (description === undefined) {
      const typed = await ui.text(
        isFlag
          ? "Short description (optional): what the flag turns on"
          : "Short description (optional): what B changes and which event it should move",
        { validate: validateDescription }
      );
      description = typed.trim() || undefined;
    }
  }

  const identityProblem = experimentIdentityProblem(identity);
  if (identityProblem) throw new Error(identityProblem);
  const descriptionProblem = validateDescription(description ?? "");
  if (descriptionProblem) throw new Error(`Invalid description: ${descriptionProblem}`);

  const rel = (file: string) => toPosix(path.relative(config.dir, file));
  const componentFile = flags.component ? neutralPathOf(path.resolve(ctx.cwd, flags.component)) : null;
  if (componentFile) {
    const problem = validateComponentPath(flags.component!);
    if (problem) throw new Error(`Invalid component path "${flags.component}": ${problem}`);
    const appDir = resolveAppDir(config);
    const route = appDir ? expoRouterRouteOf(appDir, componentFile) : null;
    if (route) throw new Error(routeFileGuidance(resolveCliCommand(config.dir), rel(componentFile), route));
    const files = componentFilesOf(componentFile);
    for (const { file } of files) {
      const unusable = declaringFileProblem(file, rel(file)) ?? componentExperimentProblem(file, fs.readFileSync(file, "utf8"));
      if (unusable) throw new Error(unusable);
    }
    if (files.length === 0) {
      const unusable = componentExperimentProblem(componentFile, componentSourceFor(componentFile));
      if (unusable) throw new Error(unusable);
    }
  }
  const declarationDir = componentFile
    ? path.dirname(componentFile)
    : flags.dir
      ? path.resolve(ctx.cwd, flags.dir)
      : path.dirname(config.registryPath);

  const metrics = isFlag ? [] : await collectMetrics(ui, flags, interactive);
  assertMetricsAccepted(metrics, statParams.guardrailMetrics);
  const primary = metrics.find((m) => m.isPrimary) ?? metrics[0];

  const resolution = await resolveKey(ui, config, identity.key, flags, auth, componentFile ? null : declarationDir);
  if (resolution.action === "cancel") {
    const cancelled: NewCancelled = { ok: true, command: "new", cancelled: true, message: `Creating the ${noun} was cancelled.` };
    if (json.enabled) json.emit(cancelled);
    else ui.log("Cancelled. No files written.");
    return cancelled;
  }
  const key = resolution.key;
  const declarationFile = componentFile ?? path.join(declarationDir, declarationFileName(key));
  const base = componentFile ? baseOf(componentFile) : null;
  const exportName = base
    ? experimentFileExportName({
        source: componentSourceFor(componentFile!),
        componentName: path.basename(base),
        preferred: declarationExportName(key),
        variants,
      })
    : declarationExportName(key);

  fs.mkdirSync(declarationDir, { recursive: true });
  let scaffold: NewReport["scaffold"];
  if (!componentFile) {
    fs.writeFileSync(
      declarationFile,
      isFlag
        ? flagDeclarationSource({ key, variants, defaultVariant })
        : experimentDeclarationSource({ key, variants, metrics: declaredMetricNames(metrics) }),
      "utf8"
    );
  } else {
    const scaffoldMetrics: ScaffoldMetricInfo[] = metrics.map((m) => ({
      name: m.name,
      type: m.type,
      ...(m.denominator ? { denominator: m.denominator } : {}),
      ...(m.funnelSteps ? { funnelSteps: m.funnelSteps } : {}),
    }));
    scaffold = scaffoldDeclaredVariants({
      componentFile,
      appDir: resolveAppDir(config),
      displayRoot: config.dir,
      exportName,
      declarationImport: `./${path.basename(base!)}`,
      variants,
      metrics: scaffoldMetrics,
      force: Boolean(flags.force),
    });
    fs.writeFileSync(
      declarationFile,
      experimentFileSourceFor({ base: base!, key, exportName, variants, metrics: declaredMetricNames(metrics) }),
      "utf8"
    );
    if (!json.enabled) {
      const written = [...variantFilesOf(base!).values()].flat().map(({ file }) => rel(file));
      ui.log(`Created ${written.join(", ")}; ${rel(declarationFile)} is now the experiment file`);
    }
  }

  const registry = addToRegistry(openProgram(config), config, { file: declarationFile, exportName, key });

  let dashboardWarning: string | null = null;
  let registeredName: string | undefined;
  let registeredRollout: number | undefined;
  try {
    const created = await createExperiment(
      {
        key,
        ...(identity.name ? { name: identity.name } : {}),
        ...(description ? { description } : {}),
        kind: isFlag ? "flag" : "experiment",
        ...(metrics.length > 0 ? { metricsConfig: metrics } : {}),
        ...statParams,
        variants,
        ...(isFlag ? flagStartingTraffic(variants, defaultVariant) : {}),
        ...(variantLabels && Object.keys(variantLabels).length > 0 ? { variantLabels } : {}),
        ...(scaffold ? { paths: { ...scaffold.paths, entry: scaffold.entryPath } } : {}),
      },
      auth,
      {
        ifExists: resolution.action === "overwrite" ? "overwrite" : "fail",
        onRemovingExposures: (removed) => {
          if (!json.enabled) {
            ui.log(`Removed ${removed.toLocaleString("en-US")} exposures of the old record so far; removing more`);
          }
        },
      }
    );
    registeredName = created.experiment.name;
    registeredRollout = created.experiment.rolloutPercent;
  } catch (err) {
    if (err instanceof DashboardHttpError && err.code === "terms_required") throw termsRefusedAfterWrite(err);
    dashboardWarning = err instanceof Error ? err.message : String(err);
    if (!json.enabled) ui.note(dashboardWarning, "Dashboard record not created");
  }

  const name = registeredName ?? identity.name ?? humanizeExperimentKey(key);
  const pageUrl = await experimentPageUrl(key, auth, { kind: isFlag ? "flag" : "experiment" });
  const cli = resolveCliCommand(config.dir);
  const program = openProgram(config);
  const declarationImport = moduleSpecifierFor(program, config.registryPath, declarationFile);
  const warnings: string[] = [];
  const nextSteps: string[] = [];

  if (registry.status === "manual") {
    nextSteps.push(`Add the ${noun} to the registry:\n${registry.instructions.join("\n")}`);
  }
  if (isFlag) {
    nextSteps.push(
      `Read it with useFeatureFlag(${exportName}) (import { ${exportName} } from "${declarationImport}"); it logs its exposure on mount.`
    );
  } else if (scaffold) {
    warnings.push(
      `${scaffold.entryPath} is now the experiment file: its code moved into the variant files, and it declares the experiment and renders the assigned variant. Imports of it are unchanged.`
    );
    const guidance = buildNewExperimentGuidance({
      cli,
      experimentKey: key,
      metric: primary!.name,
      variants,
      paths: scaffold.paths,
      pageUrl,
    });
    warnings.push(...guidance.warnings);
    nextSteps.push(...guidance.nextSteps);
  } else {
    nextSteps.push(
      `Branch on it in code: const { variant, logOutcome } = useExperiment(${exportName}) (import { ${exportName} } from "${declarationImport}").`
    );
    const guidance = buildNewExperimentGuidance({
      cli,
      experimentKey: key,
      metric: primary!.name,
      variants,
      paths: {},
      pageUrl,
    });
    warnings.push(...guidance.warnings);
    nextSteps.push(...guidance.nextSteps.slice(1));
  }
  if (dashboardWarning) warnings.push(`The dashboard record was not created: ${dashboardWarning}`);

  const report: NewReport = {
    ok: true,
    command: "new",
    kind: flags.kind,
    experimentKey: key,
    name,
    ...(description ? { description } : {}),
    declaration: { file: rel(declarationFile), exportName },
    registry: { ...registry, file: rel(registry.file) },
    ...(scaffold ? { scaffold } : {}),
    dashboardRecord: dashboardWarning ? "failed" : resolution.action === "overwrite" ? "overwritten" : "created",
    ...(resolution.action === "proceed" && resolution.keyChangedFrom ? { keyChangedFrom: resolution.keyChangedFrom } : {}),
    ...(resolution.action === "overwrite" ? { overwrittenStats: { exposures: resolution.exposures } } : {}),
    ...(isFlag ? {} : { metrics }),
    dashboardWarning,
    warnings,
    nextSteps,
    pageUrl,
  };

  if (json.enabled) {
    json.emit(report);
  } else {
    ui.note([...nextSteps.map((step, i) => `${i + 1}. ${step}`), "", ...warnings].join("\n"), "Next steps");
    ui.outro(
      `${name} (key ${key}) declared in ${rel(declarationFile)}\n   ${dashboardRecordLine(report.dashboardRecord, registeredRollout)}`
    );
  }
  return report;
}
