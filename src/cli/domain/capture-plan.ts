import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";

import type { DashboardAuth } from "../../dashboardApi";
import { buildCaptureUrl, forcedVariants, maxShotsFor, plannedShotCount } from "../../mcp/capture";
import {
  metroPorts,
  readMetroStatus,
  resolveDriver,
  type DeviceDriver,
  type DeviceInfo,
  type MetroStatus,
  type Platform,
} from "../../mcp/device";
import { fetchTermsStatus } from "../../mcp/publish";
import { configFlag, dependsOnExpoRouter, resolveAppDir, shellArg, type ProjectConfig } from "./config";
import {
  DashboardHttpError,
  experimentsPageUrl,
  listExperiments,
  termsAcceptStep,
  termsNotAccepted,
} from "./dashboard";
import type { AnchorWarningId } from "./anchor-pairing";
import type { Project } from "ts-morph";
import { openProgram } from "./program";
import { findReferences, hookCallSites } from "./references";
import { readRegistry } from "./registry";
import { resolveCliCommand } from "./resolve-cli";
import { componentBase, experimentFileErrors, variantFilesOf } from "./experiment-file";
import {
  APP_TARGET,
  buildScreenPlan,
  canonicalPath,
  enumerateRoutes,
  routeParams,
  toPosix,
  type CaptureTarget,
  type FlagSite,
  type PlanExperiment,
  type ScreenPlan,
} from "./screen-graph";

type VariantLetter = string;

type CaptureIssueLevel = "error" | "warn" | "info";

export type CaptureIssueId =
  | "cli-key-missing"
  | "cli-key-rejected"
  | "terms-not-accepted"
  | "terms-unknown"
  | "no-expo-router"
  | "no-routes"
  | "registry-invalid"
  | "registry-empty"
  | "unknown-key"
  | "flag-no-call-sites"
  | "no-focus-screen"
  | "scheme-missing"
  | "device-missing"
  | "dev-build-missing"
  | "dev-build-unconfirmed"
  | "dynamic-params"
  | "param-unused"
  | "too-many-shots"
  | "dashboard-unreachable"
  | AnchorWarningId;

/**
 * A superset of `DoctorCheck` in `doctor.ts`, so these can be shown as doctor checks.
 * Distinct from the runtime `CaptureBlocker` in `mcp/capture.ts`.
 */
export type CaptureIssue = {
  id: CaptureIssueId;
  level: CaptureIssueLevel;
  message: string;
  fix: string;
  experimentKey?: string;
  route?: string;
  file?: string;
  params?: string[];
};

type CaptureScreenPreview = {
  route: string;
  title: string;
  role: "focus" | "neighbour";
  sourceFile: string;
  params: Array<{ name: string; value?: string; known: boolean }>;
  experiments: Array<{ key: string; kind: "experiment" | "flag"; variants: VariantLetter[] }>;
  triggerCount: number;
  /** The URL capture will actually open, or null when a param has no value. */
  deepLink: string | null;
};

export type CaptureAssessment = {
  ok: boolean;
  /** The config this plan was made for. */
  configPath: string;
  /** The Expo Router app directory, relative to the config. */
  appDir: string | null;
  target: CaptureTarget | null;
  targetKind: CaptureTarget["kind"] | null;
  knownKeys: { experiments: string[]; flags: string[] };
  platform: Platform;
  scheme: string | null;
  /** The Expo app's name, as iOS shows it in "Open in …?". */
  appName: string | null;
  device: DeviceInfo | null;
  /** Null when the terms could not be checked. */
  terms: { accepted: boolean; requiredVersion: string } | null;
  routes: string[];
  plan: ScreenPlan | null;
  screens: CaptureScreenPreview[];
  /** The value capture fills each dynamic segment with, by route: `routeParams`, else `params`. */
  routeParams: Record<string, Record<string, string>>;
  blockers: CaptureIssue[];
  /** The capture command as this project runs the CLI, with the flags this assessment resolved. */
  command: string | null;
};

type AssessCaptureOptions = {
  config: ProjectConfig;
  experimentKey?: string;
  /** Plan every screen of the App (`--app`) instead of one key's; `experimentKey` and `hops` are ignored. */
  app?: boolean;
  platform?: Platform;
  scheme?: string;
  routeParams?: Record<string, Record<string, string>>;
  /** Values by segment name, for every route that has the segment; `routeParams` wins for its route. */
  params?: Record<string, string>;
  /** The App's keys; the terms and dashboard checks need them. */
  auth?: DashboardAuth;
  /**
   * Probe the device and check for a development build, once nothing else blocks the capture. The MCP
   * server skips it: it would shell out to xcrun/adb.
   */
  probeDevice?: boolean;
  /** Only a plan is wanted: it shoots and uploads nothing, so unaccepted terms are a warning. */
  planOnly?: boolean;
  /** How far from the screens under test to plan; 0 is `--no-neighbours`. */
  hops?: number;
  /** The `--device` UDID or serial: the probe looks for it and `command` carries it. */
  deviceId?: string;
  /** False is `--no-publish`, which `command` then carries. */
  publish?: boolean;
  /** The driver to probe with, or a function resolving it, called only when the probe runs. */
  driver?: DeviceDriver | null | (() => Promise<DeviceDriver | null>);
  // Seams, so tests need neither a network nor a booted device.
  fetchTermsImpl?: typeof fetchTermsStatus;
  listExperimentsImpl?: typeof listExperiments;
  metroStatusImpl?: () => Promise<MetroStatus>;
};

/**
 * What the registry declares, in the shapes the screen graph plans with: an experiment by every
 * file that references its declaration, a flag by its hook call sites.
 */
export function declaredTargets(config: ProjectConfig): {
  project: Project;
  experiments: PlanExperiment[];
  flagSites: FlagSite[];
  flagKeys: string[];
  errors: string[];
} {
  const project = openProgram(config, { withTsconfigFiles: true });
  const registry = readRegistry(project, config);
  const root = canonicalPath(config.dir);
  const rel = (file: string) => toPosix(path.relative(root, canonicalPath(file)));
  const experiments: PlanExperiment[] = [];
  const flagSites: FlagSite[] = [];
  const flagKeys: string[] = [];
  for (const entry of registry.entries) {
    if (entry.kind === "flag") {
      flagKeys.push(entry.key);
      for (const site of hookCallSites(project, entry, "useFeatureFlag")) {
        flagSites.push({
          flagKey: entry.key,
          file: rel(site.file),
          line: site.line,
          variants: [...entry.variants],
          ...(entry.default !== undefined ? { defaultVariant: entry.default } : {}),
        });
      }
      continue;
    }
    const paths: Record<string, string> = {};
    const files = new Set<string>();
    const base = componentBase(entry);
    if (base) {
      for (const [letter, variantFiles] of variantFilesOf(base)) {
        if (!entry.variants.includes(letter)) continue;
        paths[letter] = rel(variantFiles[0]!.file);
        for (const { file } of variantFiles) files.add(rel(file));
      }
      files.add(rel(entry.file));
    }
    for (const reference of findReferences(project, entry)) {
      if (!registry.registryFiles.includes(reference.file)) files.add(rel(reference.file));
    }
    experiments.push({
      key: entry.key,
      exposure: entry.exposure,
      variants: [...entry.variants],
      metrics: [...entry.metrics],
      paths,
      files: [...files].sort(),
    });
  }
  const errors = [
    ...registry.errors,
    ...registry.entries.flatMap((entry) => experimentFileErrors(entry, rel)),
  ];
  return { project, experiments, flagSites, flagKeys, errors };
}

type ExpoConfig = { scheme?: string | string[]; name?: string };

type ExpoConfigModule = {
  getConfig: (projectRoot: string, options: { skipSDKVersionRequirement: boolean }) => { exp: ExpoConfig };
};

/**
 * The project's own `@expo/config`. Under pnpm it is not hoisted, so it is only
 * reachable through `expo`, which depends on it.
 */
function requireExpoConfig(projectRoot: string): ExpoConfigModule | null {
  const fromProject = createRequire(path.join(projectRoot, "package.json"));
  try {
    return fromProject("@expo/config") as ExpoConfigModule;
  } catch {
    // Not hoisted; try through expo.
  }
  try {
    return createRequire(fromProject.resolve("expo/package.json"))("@expo/config") as ExpoConfigModule;
  } catch {
    return null;
  }
}

function firstScheme(scheme: string | string[] | undefined): string | null {
  return (Array.isArray(scheme) ? scheme[0] : scheme) ?? null;
}

/** Evaluates `app.config.*` through `@expo/config` as Expo does, else parses `app.json`. Never throws. */
function readExpoField<T>(projectRoot: string, pick: (exp: ExpoConfig) => T | null): T | null {
  try {
    const expoConfig = requireExpoConfig(projectRoot);
    if (expoConfig) {
      const value = pick(expoConfig.getConfig(projectRoot, { skipSDKVersionRequirement: true }).exp);
      if (value) return value;
    }
  } catch {
    // Fall through to app.json.
  }

  const appJsonPath = path.join(projectRoot, "app.json");
  if (!fs.existsSync(appJsonPath)) return null;
  try {
    const parsed = JSON.parse(fs.readFileSync(appJsonPath, "utf8")) as { expo?: ExpoConfig };
    return parsed.expo ? pick(parsed.expo) : null;
  } catch {
    return null;
  }
}

export function readScheme(projectRoot: string): string | null {
  return readExpoField(projectRoot, (exp) => firstScheme(exp.scheme));
}

export function readAppName(projectRoot: string): string | null {
  return readExpoField(projectRoot, (exp) => (typeof exp.name === "string" && exp.name ? exp.name : null));
}

/** The iOS alert that confirms a deep link from outside the app. */
export function openInAlert(appName: string | null): string {
  return `"Open in ${appName ? `“${appName}”` : "<your app>"}?"`;
}

/** What may stop capture on a screen one hop from the screens under test, as far as the code shows. */
export function neighbourSummaries(screens: CaptureScreenPreview[]): Array<{
  route: string;
  title: string;
  deepLink: string | null;
  mayBlock: string[];
}> {
  return screens
    .filter((screen) => screen.role === "neighbour")
    .map((screen) => {
      const missing = screen.params.filter((param) => !param.known).map((param) => param.name);
      return {
        route: screen.route,
        title: screen.title,
        deepLink: screen.deepLink,
        mayBlock: [
          ...(missing.length > 0 ? [`no value for ${missing.join(", ")} (routeParams)`] : []),
          ...(screen.deepLink === null && missing.length === 0 ? ["no deep link (no URL scheme)"] : []),
        ],
      };
    });
}

/** A reply without a `code` can be a whole HTML page, so only its status is shown. */
function termsCheckFailure(error: unknown): string {
  if (!(error instanceof DashboardHttpError)) {
    return `Could not reach the dashboard to check the Experiments terms: ${errText(error)}`;
  }
  const reason = error.code ? errText(error) : `HTTP ${error.status}`;
  return `The dashboard did not report the Experiments terms: ${reason}`;
}

function noAppDirIssue(config: ProjectConfig): CaptureIssue {
  const why =
    " Screen capture reaches screens by deep link and derives them from Expo Router file conventions, so it only supports Expo Router projects.";
  if (config.appDir) {
    return {
      id: "no-expo-router",
      level: "error",
      message: `The config's appDir "${path.relative(config.dir, config.appDir)}" does not exist.${why}`,
      fix: `Point "appDir" in ${config.path} at the Expo Router app directory.`,
    };
  }
  if (dependsOnExpoRouter(config.dir)) {
    return {
      id: "no-expo-router",
      level: "error",
      message: `No Expo Router app directory: looked for "app" and "src/app" beside ${config.path}.${why}`,
      fix: `Set "appDir" in ${config.path} if the routes live elsewhere.`,
    };
  }
  return {
    id: "no-expo-router",
    level: "error",
    message: `This app does not depend on expo-router, and ${config.path} names no "appDir".${why}`,
    fix: `A React Navigation or AppRegistry app has no route files to enumerate, so capture cannot plan it. If this app does have Expo Router route files, set "appDir" in ${config.path}.`,
  };
}

type Declared = Pick<ReturnType<typeof declaredTargets>, "project" | "experiments" | "flagSites" | "flagKeys">;

/**
 * The registry's targets, or the issue that kept them from being read. Opening the program is the slow
 * part of a plan, so an app with no route to plan skips it.
 */
function readDeclared(config: ProjectConfig, cli: string): { declared: Declared | null; issue: CaptureIssue | null } {
  try {
    const declared = declaredTargets(config);
    return {
      declared,
      issue:
        declared.errors.length > 0
          ? {
              id: "registry-invalid",
              level: "error",
              message: `The registry or an experiment file has problems:\n${declared.errors.map((e) => `  - ${e}`).join("\n")}`,
              fix: `Fix them; \`${cli} doctor\` reports the same list.`,
            }
          : null,
    };
  } catch (error) {
    return {
      declared: null,
      issue: {
        id: "registry-invalid",
        level: "error",
        message: `Could not read the registry ${config.registryPath}: ${errText(error)}`,
        fix: `Check "registry" and "tsconfig" in ${config.path}.`,
      },
    };
  }
}

/** Reads `--param` values: `name=value` for every route with that segment, `/route:name=value` for one. */
export function parseParamFlags(flags: string[]): {
  params: Record<string, string>;
  routeParams: Record<string, Record<string, string>>;
} {
  const params: Record<string, string> = {};
  const byRoute: Record<string, Record<string, string>> = {};
  for (const flag of flags) {
    const colon = flag.startsWith("/") ? flag.indexOf(":") : -1;
    const pair = flag.slice(colon + 1);
    const equals = pair.indexOf("=");
    if ((flag.startsWith("/") && colon === -1) || equals <= 0 || equals === pair.length - 1) {
      throw new Error(`--param takes name=value or /route:name=value, not "${flag}".`);
    }
    const name = pair.slice(0, equals);
    const value = pair.slice(equals + 1);
    if (colon === -1) params[name] = value;
    else (byRoute[flag.slice(0, colon)] ??= {})[name] = value;
  }
  return { params, routeParams: byRoute };
}

/** The `--param` flags that hand these values back to the capture command. */
function paramFlags(params: Record<string, string>, byRoute: Record<string, Record<string, string>>): string {
  const flags = [
    ...Object.entries(params).map(([name, value]) => `${name}=${value}`),
    ...Object.entries(byRoute).flatMap(([route, values]) =>
      Object.entries(values).map(([name, value]) => `${route}:${name}=${value}`)
    ),
  ];
  return flags.map((flag) => ` --param ${shellArg(flag)}`).join("");
}

/**
 * Pre-flight assessment for screen capture. Never throws for a user-facing condition: each one
 * becomes a blocker. The dashboard is optional: it only names flags that exist remotely.
 */
export async function assessCapture(options: AssessCaptureOptions): Promise<CaptureAssessment> {
  const {
    config,
    app = false,
    platform = "ios",
    routeParams: suppliedParams = {},
    params: namedParams = {},
    auth = {},
    probeDevice = true,
    planOnly = false,
    hops,
    fetchTermsImpl = fetchTermsStatus,
    listExperimentsImpl = listExperiments,
  } = options;
  const experimentKey = app ? undefined : options.experimentKey;
  const projectRoot = config.dir;
  const cli = resolveCliCommand(projectRoot);

  const blockers: CaptureIssue[] = [];
  const add = (issue: CaptureIssue): void => {
    blockers.push(issue);
  };

  let terms: { accepted: boolean; requiredVersion: string } | null = null;
  const keyLevel: CaptureIssueLevel = planOnly ? "warn" : "error";
  const keyNote = planOnly ? " The plan does not need it; running the capture does." : "";
  if (!auth.cliApiKey) {
    add({
      id: "cli-key-missing",
      level: keyLevel,
      message: `No CLI Key for this App, so capture can neither check the Experiments terms nor upload.${keyNote}`,
      fix: `Run \`${cli} login\`, or set DETOUR_CLI_KEY.`,
    });
  } else {
    try {
      const status = await fetchTermsImpl(auth);
      terms = { accepted: status.accepted, requiredVersion: status.requiredVersion };
      if (!status.accepted) {
        const notAccepted = termsNotAccepted(status.acceptedVersion);
        add({
          id: "terms-not-accepted",
          level: keyLevel,
          message: planOnly
            ? `${notAccepted}. The plan does not need them; running the capture does.`
            : `${notAccepted}, so screenshots can't be taken or uploaded.`,
          fix: termsAcceptStep(await experimentsPageUrl(auth)),
        });
      }
    } catch (error) {
      const rejected = error instanceof DashboardHttpError && (error.status === 401 || error.code === "unauthorized");
      add(
        rejected
          ? {
              id: "cli-key-rejected",
              level: keyLevel,
              message: `The dashboard rejected this App's CLI Key.${keyNote}`,
              fix: `Run \`${cli} login\` to get a new CLI Key for this App.`,
            }
          : {
              id: "terms-unknown",
              level: keyLevel,
              message: termsCheckFailure(error),
              fix: "Capture runs only once the dashboard confirms that an owner or admin accepted the Experiments terms. Run it again when the dashboard answers.",
            }
      );
    }
  }

  const appDir = resolveAppDir(config);
  const routes = enumerateRoutes(appDir, projectRoot, platform);
  const hasRoutes = routes.length > 0;

  if (!appDir) {
    add(noAppDirIssue(config));
  } else if (!hasRoutes) {
    add({
      id: "no-routes",
      level: "error",
      message: `"${path.relative(projectRoot, appDir)}" exists but contains no route files — only layouts, or nothing at all.`,
      fix: "Add at least one screen file (for example app/index.tsx) before capturing.",
    });
  }

  const { declared, issue: registryIssue } = hasRoutes ? readDeclared(config, cli) : { declared: null, issue: null };
  if (registryIssue) add(registryIssue);
  const project = declared?.project ?? null;
  const experiments = declared?.experiments ?? [];
  const flagSites = declared?.flagSites ?? [];
  const flagKeys = declared?.flagKeys ?? [];
  if (hasRoutes && !app && experiments.length === 0 && flagSites.length === 0 && !registryIssue) {
    add({
      id: "registry-empty",
      level: "warn",
      message:
        "The registry declares no experiment and no flag with a useFeatureFlag call site, so there is nothing to capture.",
      fix: `Declare one with \`${cli} new experiment <Key> --component <path>\` or \`${cli} new flag <Key>\`.`,
    });
  }

  let dashboardFlagKeys: string[] = [];
  if (hasRoutes && auth.cliApiKey && auth.appId) {
    try {
      const remote = await listExperimentsImpl(auth);
      dashboardFlagKeys = remote.filter((item) => item.kind === "flag").map((item) => item.key);
    } catch (error) {
      add({
        id: "dashboard-unreachable",
        level: "warn",
        message: `Could not list dashboard experiments: ${errText(error)}`,
        fix: "Key resolution is limited to the registry.",
      });
    }
  }

  const knownKeys = {
    experiments: experiments.map((item) => item.key).sort(),
    flags: [...new Set([...flagKeys, ...dashboardFlagKeys])].sort(),
  };

  let target: CaptureTarget | null = app ? APP_TARGET : null;
  if (hasRoutes && experimentKey !== undefined) {
    const experiment = experiments.find((item) => item.key === experimentKey);
    const sites = flagSites.filter((site) => site.flagKey === experimentKey);

    if (experiment) {
      target = { kind: "experiment", key: experimentKey, experiment };
    } else if (sites.length > 0) {
      target = { kind: "flag", key: experimentKey, sites };
    } else if (flagKeys.includes(experimentKey) || dashboardFlagKeys.includes(experimentKey)) {
      add({
        id: "flag-no-call-sites",
        level: "error",
        experimentKey,
        message: flagKeys.includes(experimentKey)
          ? `"${experimentKey}" is declared, but nothing calls useFeatureFlag with its declaration. Capture needs a call site to know which screens the flag affects.`
          : `"${experimentKey}" is a feature flag on the dashboard, but the registry does not declare it. Capture needs its declaration and a useFeatureFlag call site.`,
        fix: `Call useFeatureFlag(<its declaration>) directly in the screen or component it gates. A project-local wrapper hook around useFeatureFlag is not detected.`,
      });
    } else {
      add({
        id: "unknown-key",
        level: "error",
        experimentKey,
        message:
          `Unknown key "${experimentKey}". ` +
          `Known experiments: ${fmtList(knownKeys.experiments)}. ` +
          `Known flags: ${fmtList(knownKeys.flags)}.`,
        fix: "Declare it and add it to the registry if you expected it here, or check the key spelling.",
      });
    }
  }

  let plan: ScreenPlan | null = null;
  if (target && project) {
    plan = buildScreenPlan({
      project,
      root: projectRoot,
      appDir,
      platform,
      experiments,
      target,
      flagSites,
      ...(hops !== undefined && target.kind !== "app" ? { hops } : {}),
    });

    for (const warning of plan.anchorWarnings ?? []) {
      add({
        id: warning.id,
        level: "warn",
        message: warning.message,
        fix: warning.fix,
        file: warning.sourceFile,
        ...(warning.route === undefined ? {} : { route: warning.route }),
      });
    }

    if (target.kind !== "app" && !plan.screens.some((screen) => screen.role === "focus")) {
      add({
        id: "no-focus-screen",
        level: "error",
        experimentKey: target.key,
        message:
          target.kind === "experiment"
            ? `No route imports any variant of "${target.key}", so there is no screen to capture.`
            : `No route reaches a useFeatureFlag call for "${target.key}", so there is no screen to capture.`,
        fix: `Check that a screen under the app directory imports it (import depth is limited to 6), and that \`${cli} doctor\` reports no problem with its experiment file.`,
      });
    }
  }

  const scheme = options.scheme ?? readScheme(projectRoot);
  if (scheme === null) {
    add({
      id: "scheme-missing",
      level: "error",
      message: "No expo.scheme in app.json / app.config.*. Capture reaches screens by deep link, so it needs a URL scheme.",
      fix: 'Add "scheme" to the expo section of app.json or app.config.*, or pass --scheme <value>.',
    });
  }

  let device: DeviceInfo | null = null;
  if (probeDevice && !blockers.some((issue) => issue.level === "error")) {
    let driver: DeviceDriver | null;
    try {
      driver =
        options.driver === undefined
          ? (await resolveDriver({ platform, deviceId: options.deviceId })).driver
          : typeof options.driver === "function"
            ? await options.driver()
            : options.driver;
    } catch {
      driver = null;
    }
    if (driver) {
      try {
        device = (await driver.device()) ?? null;
      } catch {
        device = null;
      }
    } else {
      add(deviceMissing(platform, options.deviceId));
    }
    if (device && !planOnly) {
      const issue = devBuildIssue(await (options.metroStatusImpl ?? readMetroStatus)(), platform, device);
      if (issue) add(issue);
    }
  }

  const screens: CaptureScreenPreview[] = (plan?.screens ?? []).map((screen) => {
    const supplied = suppliedParams[screen.route] ?? {};
    const params = routeParams(screen.route).map((name) => {
      const value = supplied[name] ?? namedParams[name];
      return {
        name,
        ...(value !== undefined && value !== "" ? { value } : {}),
        known: value !== undefined && value !== "",
      };
    });

    const resolved: Record<string, string> = {};
    for (const param of params) {
      if (param.value !== undefined) resolved[param.name] = param.value;
    }

    return {
      route: screen.route,
      title: screen.title,
      role: screen.role,
      sourceFile: screen.sourceFile,
      params,
      experiments: screen.experiments.map((item) => ({
        key: item.key,
        kind: item.kind,
        variants: item.variants,
      })),
      triggerCount: screen.triggers.length,
      deepLink:
        scheme === null
          ? null
          : buildCaptureUrl({
              scheme,
              route: screen.route,
              params: resolved,
              force:
                target?.kind === "app"
                  ? forcedVariants(screen, target.key, "A")
                  : target
                    ? { [target.key]: "A" as VariantLetter }
                    : {},
            }),
    };
  });

  for (const screen of screens) {
    const missing = screen.params.filter((param) => !param.known).map((param) => param.name);
    if (missing.length === 0) continue;
    add({
      id: "dynamic-params",
      level: "warn",
      route: screen.route,
      params: missing,
      message: `"${screen.route}" has dynamic segment${missing.length > 1 ? "s" : ""} ${fmtList(missing)} with no value, so it cannot be deep-linked.`,
      fix: `Pass ${missing.map((name) => `--param ${name}=<value>`).join(" ")} (MCP: routeParams), or leave it blank at the prompt and walk to the screen yourself while capture waits.`,
    });
  }

  const segments = new Set(screens.flatMap((screen) => screen.params.map((param) => param.name)));
  const unused = [
    ...Object.keys(namedParams).filter((name) => !segments.has(name)),
    ...Object.entries(suppliedParams).flatMap(([route, values]) => unusedRouteParams(route, values, screens)),
  ];
  if (plan && unused.length > 0) {
    add({
      id: "param-unused",
      level: "warn",
      params: unused,
      message: `No planned screen takes ${fmtList(unused)}, so ${unused.length > 1 ? "those values are" : "that value is"} not used.`,
      fix: "Check the spelling against the dynamic segments in the plan, for example [id] in /item/[id].",
    });
  }

  const resolvedParams: Record<string, Record<string, string>> = {};
  for (const screen of screens) {
    const known = screen.params.flatMap((param) => (param.value === undefined ? [] : [[param.name, param.value] as const]));
    if (known.length > 0) resolvedParams[screen.route] = Object.fromEntries(known);
  }

  const shotCount = plan ? plannedShotCount(plan) : 0;
  const maxShots = plan ? maxShotsFor(plan) : 0;
  if (plan && shotCount > maxShots) {
    add({
      id: "too-many-shots",
      level: "error",
      message: `The plan takes ${shotCount} screenshots, and a Screen Map holds at most ${maxShots}, so the dashboard would refuse it after the upload.`,
      fix:
        plan.targetKind === "app"
          ? `Capture the screens that matter with \`${cli} capture <Key>\` instead: a map of the whole App holds one screenshot per route.`
          : hops === 0
            ? "The screens under test alone take too many: split the experiment so each one covers fewer screens."
            : "Add --no-neighbours to capture only the screens under test.",
    });
  }

  const ok = !blockers.some((issue) => issue.level === "error");

  return {
    ok,
    configPath: config.path,
    appDir: appDir ? toPosix(path.relative(projectRoot, appDir)) : null,
    target,
    targetKind: target?.kind ?? null,
    knownKeys,
    platform,
    scheme,
    appName: readAppName(projectRoot),
    device,
    terms,
    routes: routes.map((route) => route.route),
    plan,
    screens,
    routeParams: resolvedParams,
    blockers,
    command: target
      ? `${cli} capture ${target.kind === "app" ? "--app" : target.key}` +
        (platform === "android" ? " --platform android" : "") +
        (options.deviceId ? ` --device ${shellArg(options.deviceId)}` : "") +
        (options.scheme ? ` --scheme ${options.scheme}` : "") +
        (hops === 0 && target.kind !== "app" ? " --no-neighbours" : "") +
        (options.publish === false ? " --no-publish" : "") +
        paramFlags(namedParams, suppliedParams) +
        configFlag(config)
      : null,
  };
}

function deviceMissing(platform: Platform, deviceId: string | undefined): CaptureIssue {
  if (deviceId) {
    return {
      id: "device-missing",
      level: "error",
      message:
        platform === "ios" ? `No booted iOS simulator with UDID ${deviceId}.` : `No attached Android device with serial ${deviceId}.`,
      fix:
        platform === "ios"
          ? "Boot it, or pass a UDID from `xcrun simctl list devices booted`. Without --device, capture uses the first booted simulator."
          : "Start it, or pass a serial from `adb devices`. Without --device, capture uses the first attached device.",
    };
  }
  return {
    id: "device-missing",
    level: "error",
    message: platform === "ios" ? "No booted iOS simulator." : "No attached Android device or running emulator.",
    fix: platform === "ios" ? "Start one with: npx expo run:ios" : "Start an emulator, then check: adb devices",
  };
}

/**
 * A release build ignores the deep link that forces a variant. Only a missing Metro blocks: an app that is
 * closed, or a JSC or dev-client launcher, lists no debugger target, and capture opens it anyway.
 */
function devBuildIssue(status: MetroStatus, platform: Platform, device: DeviceInfo): CaptureIssue | null {
  const ports = metroPorts();
  const where = ports.length === 1 ? `localhost:${ports[0]}` : `localhost:${ports[0]}–${ports[ports.length - 1]}`;
  const run = `\`npx expo run:${platform}\``;
  if (status === "not-running") {
    return {
      id: "dev-build-missing",
      level: "error",
      message:
        `No Metro bundler answers on ${where}, so no development build is running on ${device.name}. ` +
        "A release build cannot force variants, so every shot would show the same one.",
      fix: `Run a development build with ${run} (or \`npx expo start\` for one already installed) and keep Metro running. If Metro uses another port, set RCT_METRO_PORT.`,
    };
  }
  if (status === "no-app") {
    return {
      id: "dev-build-unconfirmed",
      level: "warn",
      message: `Metro is running, but no app is connected to it yet. Capture will open the app on ${device.name} by deep link.`,
      fix: `If all variants come out identical, check that the app on ${device.name} is a development build (${run}).`,
    };
  }
  return null;
}

function errText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** What `values` for `route` no planned screen takes: the route itself, or `route:name` per stray name. */
function unusedRouteParams(route: string, values: Record<string, string>, screens: CaptureScreenPreview[]): string[] {
  const screen = screens.find((candidate) => candidate.route === route);
  if (!screen) return [route];
  const segments = new Set(screen.params.map((param) => param.name));
  return Object.keys(values)
    .filter((name) => !segments.has(name))
    .map((name) => `${route}:${name}`);
}

function fmtList(values: string[]): string {
  return values.length > 0 ? values.map((value) => `"${value}"`).join(", ") : "(none)";
}
