/**
 * The filesystem tools. Each runs the CLI's own command function and returns
 * the object its `--json` prints, so the MCP and the CLI cannot drift apart.
 */
import path from "node:path";
import type { CliUI } from "../ui/contract";
import { runConcludeCommand, WinnerRequiredError } from "../commands/conclude";
import { doctorReport } from "../commands/doctor";
import { runMockCommand, type MockFlags } from "../commands/mock";
import { runNewCommand, type NewCancelled, type NewReport } from "../commands/new";
import { ConfigError, loadConfig, readConfigFile, type ProjectConfig } from "../domain/config";
import { resolveCliCommand } from "../domain/resolve-cli";
import { authFor, getCredentials } from "../domain/credentials";
import {
  errorFields,
  type DashboardGuardrailMetric,
  type DashboardMetricDef,
  type MetricDirection,
} from "../domain/dashboard";
import { runDoctor } from "../domain/doctor";
import { assessCapture, neighbourSummaries, type CaptureAssessment } from "../domain/capture-plan";
import type { Platform } from "../../mcp/device";
import {
  loadStagedAssets,
  missingStagedAssets,
  readStagedMap,
  readStagedReport,
} from "../domain/staged-screens";
import { publishScreenMap } from "../../mcp/publish";
import { DEV_DATA_CONFIRMED } from "./prompts/shared";
import { APP_MAP_KEY, type ScreenMap } from "../../types/screen-map";

/** What a server is bound to: the config from `detour mcp --config`, or none. */
export type McpBinding = {
  config: ProjectConfig | null;
  /** The prefix from `resolveCliCommand`, for the config's directory or else the server's. */
  cli: string;
  /** Why there is no config; the filesystem tools report it. */
  problem?: string;
};

/**
 * The config `detour mcp` serves: `--config` when given (an explicit pointer
 * that must load), else the nearest one above `cwd`, if any.
 */
export function bindConfig(opts: { cwd: string; configPath?: string | undefined }): McpBinding {
  try {
    const config = loadConfig(opts);
    return { config, cli: resolveCliCommand(config.dir) };
  } catch (error) {
    if (opts.configPath || !(error instanceof ConfigError)) throw error;
    return { config: null, cli: resolveCliCommand(opts.cwd), problem: error.message };
  }
}

/** The bound config as it is on disk now: `login` can add its App while the server runs. */
function currentConfig(binding: McpBinding): ProjectConfig | null {
  return binding.config ? readConfigFile(binding.config.path) : null;
}

export function requireConfig(binding: McpBinding): ProjectConfig {
  const config = currentConfig(binding);
  if (config) return config;
  throw new Error(
    `This Detour Experiments MCP server is not bound to a detour-experiments.config.json. ${binding.problem ?? ""}\n` +
      `Start it as \`${binding.cli} mcp --config <path to detour-experiments.config.json>\`; \`${binding.cli} init\` writes that entry into the editor's MCP config.`
  );
}

/** The bound App's keys as stored now, or only `DETOUR_CLI_KEY` when there is no App. Read at each call. */
export function bindingAuth(binding: McpBinding): { cliApiKey?: string | undefined; appId?: string | undefined } {
  const appId = currentConfig(binding)?.appId;
  return { ...(appId ? { appId } : {}), ...getCredentials(appId) };
}

/**
 * A UI for running a command on behalf of a tool. It prints nothing, since stdout is the MCP
 * channel, and a command that would have to ask fails with the question instead.
 */
function toolUI(): CliUI {
  const refuse = async (question: string): Promise<never> => {
    throw new Error(`This needs an answer the tool cannot give: "${question}" Pass it as an argument.`);
  };
  return {
    intro() {},
    outro() {},
    note() {},
    snippet() {},
    log() {},
    error() {},
    confirm: async (_question, opts) => opts?.defaultYes ?? false,
    select: (question) => refuse(question),
    text: (question) => refuse(question),
    spinner: (_label, work) => work(),
    openUrl: async () => {},
  };
}

function toolText(payload: unknown, isError = false) {
  const text = typeof payload === "string" ? payload : JSON.stringify(payload, null, 2);
  return {
    content: [{ type: "text" as const, text }],
    ...(isError ? { isError: true } : {}),
  };
}

export function wrapTool(fn: () => Promise<unknown> | unknown) {
  return (async () => {
    try {
      return toolText(await fn());
    } catch (error) {
      return toolText(
        {
          ok: false,
          error: error instanceof Error ? error.message : String(error),
          ...errorFields(error),
        },
        true
      );
    }
  })();
}

export type MetricInput = {
  name: string;
  type?: string | undefined;
  label?: string | undefined;
  isGuardrail?: boolean | undefined;
  direction?: MetricDirection | undefined;
  denominator?: string | undefined;
  funnelSteps?: string[] | undefined;
};

export type ScaffoldExperimentInput = {
  /** `experiment` (default) or `flag`. */
  kind?: "experiment" | "flag";
  /** The human name; the key is derived from it unless `key` is given. */
  name?: string;
  key?: string;
  description?: string;
  variantLabels?: Record<string, string>;
  /** The component to split into variants, relative to the config's directory. */
  component?: string;
  /** Where a code-level experiment or flag is declared, relative to the config's directory. */
  dir?: string;
  variants?: string[];
  metric?: string;
  metricType?: string;
  /** Which way `metric` gets better. */
  direction?: MetricDirection;
  denominator?: string;
  funnelSteps?: string[];
  metrics?: MetricInput[];
  /** A flag's variant before remote config arrives: one of `variants`. */
  defaultVariant?: string;
  targetMde?: number;
  alpha?: number;
  power?: number;
  requiredSampleSize?: number;
  guardrailMetrics?: DashboardGuardrailMetric[];
  force?: boolean;
  onExisting?: "fail" | "overwrite";
};

function metricDefs(metrics: MetricInput[]): DashboardMetricDef[] {
  return metrics.map((m) => ({
    name: m.name,
    type: m.type || "conversion",
    ...(m.label ? { label: m.label } : {}),
    ...(m.isGuardrail !== undefined ? { isGuardrail: m.isGuardrail } : {}),
    ...(m.direction ? { direction: m.direction } : {}),
    ...(m.denominator ? { denominator: m.denominator } : {}),
    ...(m.funnelSteps && m.funnelSteps.length > 0 ? { funnelSteps: m.funnelSteps } : {}),
  }));
}

/** `scaffold_experiment`: `detour new experiment|flag --yes --json`. */
export async function handleScaffoldExperiment(
  config: ProjectConfig,
  input: ScaffoldExperimentInput
): Promise<NewReport | NewCancelled> {
  const number = (value: number | undefined) => (value === undefined ? undefined : String(value));
  const optional = <T>(name: string, value: T | undefined) => (value === undefined ? {} : { [name]: value });
  return runNewCommand(
    toolUI(),
    { cwd: config.dir, config },
    {
      kind: input.kind ?? "experiment",
      yes: true,
      ...optional("name", input.name),
      ...optional("key", input.key),
      ...optional("description", input.description),
      ...optional("variantLabels", input.variantLabels),
      ...optional("component", input.component),
      ...optional("dir", input.dir),
      ...optional("variants", input.variants?.join(",")),
      ...optional("metric", input.metric),
      ...optional("metricType", input.metricType),
      ...optional("direction", input.direction),
      ...optional("denominator", input.denominator),
      ...optional("funnelSteps", input.funnelSteps?.join(",")),
      ...(input.metrics?.length ? { metricDefs: metricDefs(input.metrics) } : {}),
      ...optional("defaultVariant", input.defaultVariant),
      ...optional("targetMde", number(input.targetMde)),
      ...optional("alpha", number(input.alpha)),
      ...optional("power", number(input.power)),
      ...optional("requiredSampleSize", number(input.requiredSampleSize)),
      ...optional(
        "guardrailMetrics",
        input.guardrailMetrics?.map((guardrail) => `${guardrail.name}:${guardrail.direction}`).join(",")
      ),
      ...optional("force", input.force),
      ...optional("onExisting", input.onExisting),
    }
  );
}

export type RunDoctorInput = {
  experimentKey?: string;
  offline?: boolean;
};

/** `run_doctor`: `detour doctor --json`. */
export async function handleRunDoctor(
  config: ProjectConfig,
  input: RunDoctorInput = {}
): Promise<ReturnType<typeof doctorReport>> {
  const auth = config.appId ? { appId: config.appId, ...getCredentials(config.appId) } : undefined;
  const report = await runDoctor({
    config,
    ...(input.experimentKey ? { experimentKey: input.experimentKey } : {}),
    ...(input.offline !== undefined ? { offline: input.offline } : {}),
    ...(auth ? { auth } : {}),
  });
  return doctorReport(report, input.experimentKey);
}

export type ConcludeExperimentInput = {
  experimentKey: string;
  /** Required unless the dashboard has concluded the item with a winner, which is then the default. */
  winner?: string | undefined;
  keepLoser?: boolean;
  /** Conclude despite a `keep_running` decision; only when the developer said so. */
  override?: boolean;
  /** Conclude despite a failed sample ratio check (`srm`); only when the developer said so. */
  force?: boolean;
};

/** `conclude_experiment`: `detour conclude <Key> [--winner <letter>] --yes --json`. */
export async function handleConcludeExperiment(config: ProjectConfig, input: ConcludeExperimentInput) {
  try {
    return await runConcludeCommand(toolUI(), config, {
      yes: true,
      id: input.experimentKey,
      ...(input.winner ? { winner: input.winner } : {}),
      ...(input.keepLoser !== undefined ? { keepLoser: input.keepLoser } : {}),
      ...(input.override !== undefined ? { override: input.override } : {}),
      ...(input.force !== undefined ? { force: input.force } : {}),
    });
  } catch (error) {
    if (!(error instanceof WinnerRequiredError)) throw error;
    const message =
      `conclude_experiment needs \`winner\` (${error.letters.join(", ")}): "${error.experimentKey}" is not concluded on the dashboard, ` +
      "and the tool never picks a winner. Ask the developer which variant won.";
    throw Object.assign(new Error(message), { cause: error });
  }
}

/** The CLI's mock flags, with lists also accepted as arrays. */
export type MockExperimentInput = {
  key?: string | undefined;
  id?: string | undefined;
  funnelSteps?: string[] | string | undefined;
  milestones?: number[] | string | undefined;
  [option: string]: unknown;
};

/** `mock_experiment`: `detour mock <Key> --yes --json`. */
export function handleMockExperiment(config: ProjectConfig, input: MockExperimentInput) {
  const { key, id, funnelSteps, milestones, ...rest } = input;
  const experimentKey = key ?? id;
  if (!experimentKey) throw new Error("Experiment key is required for mock_experiment.");
  return runMockCommand(toolUI(), config, {
    ...(rest as MockFlags),
    id: experimentKey,
    yes: true,
    ...(funnelSteps ? { funnelSteps: Array.isArray(funnelSteps) ? funnelSteps.join(",") : funnelSteps } : {}),
    ...(milestones ? { milestones: Array.isArray(milestones) ? milestones.join(",") : milestones } : {}),
  });
}

type ScreenCaptureInput = {
  experimentKey?: string;
  /** Every screen of the App instead of one key's; the command gets `--app`. */
  app?: boolean;
  platform?: Platform;
  scheme?: string;
  routeParams?: Record<string, Record<string, string>>;
  /** False plans only the screens under test, and the command gets `--no-neighbours`. */
  neighbours?: boolean;
};

/**
 * Shared by both capture tools. `probeDevice` is false: shelling out to xcrun or adb on every
 * planning call is slow and can hang, and the CLI checks the device itself.
 */
function surveyCapture(
  config: ProjectConfig,
  input: ScreenCaptureInput,
  planOnly: boolean
): Promise<CaptureAssessment> {
  const auth = config.appId ? { appId: config.appId, ...getCredentials(config.appId) } : {};
  return assessCapture({
    config,
    auth,
    probeDevice: false,
    planOnly,
    ...(input.experimentKey ? { experimentKey: input.experimentKey } : {}),
    ...(input.app ? { app: true } : {}),
    ...(input.platform ? { platform: input.platform } : {}),
    ...(input.scheme ? { scheme: input.scheme } : {}),
    ...(input.routeParams ? { routeParams: input.routeParams } : {}),
    ...(input.neighbours === false ? { hops: 0 } : {}),
  });
}

/** How a capture tool's result names what it is about. */
function captureSubject(input: ScreenCaptureInput): { app: true } | { experimentKey?: string } {
  if (input.app) return { app: true };
  return input.experimentKey ? { experimentKey: input.experimentKey } : {};
}

export async function handlePlanScreenCapture(config: ProjectConfig, input: ScreenCaptureInput): Promise<unknown> {
  const assessment = await surveyCapture(config, input, true);
  return {
    ok: assessment.ok,
    command: "plan_screen_capture",
    ...captureSubject(input),
    targetKind: assessment.targetKind,
    appDir: assessment.appDir,
    knownKeys: assessment.knownKeys,
    terms: assessment.terms,
    scheme: assessment.scheme,
    routes: assessment.routes,
    screens: assessment.screens,
    neighbours: neighbourSummaries(assessment.screens),
    plan: assessment.plan,
    blockers: assessment.blockers,
    cliCommand: assessment.command,
  };
}

/**
 * Who runs the CLI command. The CLI takes a dynamic route's values only at its prompts, which a run with
 * `--yes` skips: a key's plan with one goes to the developer's terminal, the whole App's leaves it out.
 */
function captureInstruction(assessment: CaptureAssessment): string {
  const dynamic = assessment.screens.filter((screen) => screen.params.length > 0).map((screen) => screen.route);
  if (assessment.ok && assessment.targetKind === "app" && dynamic.length > 0) {
    return `Screenshot capture runs locally against a booted simulator or emulator. Run \`${assessment.command} --yes\` yourself when your shell is on the machine with that device and ${DEV_DATA_CONFIRMED}: it publishes the map without a screenshot for ${dynamic.join(", ")}, whose values the CLI asks for only at its prompts. To include them, give \`${assessment.command}\` to the developer for their terminal, with those values.`;
  }
  const handOver = `give \`${assessment.command}\` to the developer for their terminal, with the values for ${dynamic.join(", ")}: the CLI asks for them at its prompts, and a run that cannot ask leaves those screens without a screenshot.`;
  if (!assessment.ok) {
    return dynamic.length > 0
      ? `Capture cannot run yet — resolve the blockers below, then ${handOver}`
      : "Capture cannot run yet — resolve the blockers below, then run the cliCommand (with --yes when you run it yourself).";
  }
  return dynamic.length > 0
    ? `Screenshot capture runs locally against a booted simulator or emulator. Do not run it yourself: ${handOver}`
    : `Screenshot capture runs locally against a booted simulator or emulator. Run \`${assessment.command} --yes\` yourself when your shell is on the machine with that device and ${DEV_DATA_CONFIRMED}, or give \`${assessment.command}\` to the developer for their terminal.`;
}

/**
 * This server cannot drive a simulator, so it returns the CLI command to run instead.
 * `routeParams` are echoed back for the developer to type at the CLI's prompts.
 */
export async function handleCaptureScreens(config: ProjectConfig, input: ScreenCaptureInput): Promise<unknown> {
  const assessment = await surveyCapture(config, input, false);
  return {
    ok: assessment.ok,
    command: "capture_screens",
    ...captureSubject(input),
    targetKind: assessment.targetKind,
    platform: assessment.platform,
    scheme: assessment.scheme,
    knownKeys: assessment.knownKeys,
    screens: assessment.screens,
    blockers: assessment.blockers,
    routeParams: input.routeParams ?? {},
    cliCommand: assessment.command,
    instruction: captureInstruction(assessment),
  };
}

type PublishScreenMapInput = {
  experimentKey?: string;
  /** Publish the staged map of the whole App. */
  app?: boolean;
  map?: unknown;
};

/** An inline map's empty `experimentKey` is the whole App's only when the caller said `app`. */
function asScreenMap(value: unknown, app: boolean): ScreenMap {
  const key = value && typeof value === "object" ? (value as ScreenMap).experimentKey : undefined;
  if (typeof key !== "string" || (key === APP_MAP_KEY) !== app) {
    throw new Error(
      app
        ? `Invalid screen map: with app, experimentKey must be "${APP_MAP_KEY}"`
        : "Invalid screen map: missing experimentKey"
    );
  }
  if (!Array.isArray((value as ScreenMap).screens)) {
    throw new Error("Invalid screen map: missing screens array");
  }
  return value as ScreenMap;
}

/**
 * Uploads the staged PNGs, then commits the map. An inline map still reads its assets from
 * `.detour-experiments/screens/` beside the config: only that directory maps a hash to its bytes.
 */
export async function handlePublishScreenMap(
  config: ProjectConfig,
  input: PublishScreenMapInput
): Promise<Record<string, unknown>> {
  const app = Boolean(input.app);
  if (app && input.experimentKey) {
    throw new Error("Pass either experimentKey or app to publish_screen_map, not both.");
  }
  if (!input.map && !input.experimentKey && !app) {
    throw new Error("Pass experimentKey, app (or an inline map) to publish_screen_map.");
  }
  const root = config.dir;
  const map = input.map ? asScreenMap(input.map, app) : readStagedMap(root, app ? APP_MAP_KEY : input.experimentKey!);

  const assets = loadStagedAssets(root, map);
  const missing = missingStagedAssets(root, map, assets);
  if (missing.length > 0) {
    throw new Error(
      `${missing.length} screenshot${missing.length === 1 ? "" : "s"} referenced by the ` +
        `screen map ${missing.length === 1 ? "is" : "are"} not staged locally:\n` +
        missing.map((file) => `  ${path.relative(root, file) || file}`).join("\n") +
        `\nRe-run \`${resolveCliCommand(root)} capture ${app ? "--app" : map.experimentKey}\` to reshoot them, then publish again.`
    );
  }

  const { uploaded, skipped } = await publishScreenMap(map, assets, authFor(config));
  const report = readStagedReport(root, map);
  return {
    ok: true,
    command: "publish_screen_map",
    status: "published",
    ...(app ? { app } : { experimentKey: map.experimentKey }),
    uploaded,
    skipped,
    ...(report
      ? {
          captureWarnings: report.warnings,
          unlocatedTriggers: report.unlocated,
        }
      : {}),
  };
}
