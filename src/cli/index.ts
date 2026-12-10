import {
  defineCommand,
  renderUsage,
  runMain,
  type ArgsDef,
  type CommandDef,
} from "citty";
import fs from "node:fs";
import path from "node:path";
import pc from "picocolors";
import type { CliUI } from "./ui/contract";
import { createLoggingUI } from "./ui/logging";
import { runInitCommand } from "./commands/init";
import { runNewCommand } from "./commands/new";
import { runUpdateCommand } from "./commands/update";
import { runConcludeCommand } from "./commands/conclude";
import { runContinueCommand, runPauseCommand } from "./commands/pause";
import { runStatsCommand } from "./commands/stats";
import { runLoginCommand } from "./commands/login";
import { runMockCommand } from "./commands/mock";
import { mockFlagsFromArgs } from "./commands/mock-args";
import { METRIC_TYPES_LIST } from "./domain/metric-types";
import { runResetCommand } from "./commands/reset";
import { runDoctorCommand } from "./commands/doctor";
import { runMcpCommand } from "./commands/mcp";
import { runCaptureCommand } from "./commands/capture";
import { runWhoAmICommand } from "./commands/whoami";
import { runLinksFingerprintCommand } from "./commands/links-fingerprint";
import { parsePlatform, runLinksDoctorCommand } from "./commands/links-doctor";
import {
  runLinksBaseCommand,
  runLinksCreateCommand,
  runLinksDeleteCommand,
  runLinksListCommand,
  runLinksStatsCommand,
  runLinksUpdateCommand,
} from "./commands/links-short";
import { parseMetadataArg } from "./domain/links/short-links";
import { LINK_STAT_PLATFORMS, LINK_STAT_TYPES } from "./domain/links/stats";
import { resolveLinksTarget, type LinksTarget } from "./domain/links/target";
import { CLI_VERSION } from "../version";
import { CLI_NAME } from "../constants";
import { STAT_FLAG_ARGS, type StatParamFlags } from "./domain/stat-params";
import { VARIANT_LETTERS_RULE } from "./domain/variant-letters";
import { errorFields } from "./domain/dashboard";
import {
  extractConfigFlag,
  findConfigPath,
  loadConfig,
  type ProjectConfig,
} from "./domain/config";

/** The global `--config <path>`, taken out of argv before citty sees it. */
let globalConfigPath: string | undefined;

/** The config a command runs against: `--config`, else the nearest one. */
function commandConfig(): ProjectConfig {
  return loadConfig({ cwd: process.cwd(), configPath: globalConfigPath });
}

/** Like `commandConfig`, but null when there is none to find. */
function optionalConfig(): ProjectConfig | null {
  if (!globalConfigPath && !findConfigPath(process.cwd())) return null;
  return commandConfig();
}

function asString(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function asBool(value: unknown): boolean {
  return Boolean(value);
}

/** `--winner` as one upper-case letter. A value that is not a letter fails instead of being dropped. */
function winnerLetter(raw: string | undefined): string | undefined {
  const winner = raw?.trim().toUpperCase();
  if (!winner) return undefined;
  if (!/^[A-Z]$/.test(winner)) {
    throw new Error(`--winner takes one variant letter, such as A or B (received "${raw}").`);
  }
  return winner;
}

/**
 * Shared by `new` and `update`. The values stay strings here: the commands parse and
 * range-check them, so a bad value fails before any file or network write.
 */
function readStatFlags(args: Record<string, unknown>): StatParamFlags {
  const flags: StatParamFlags = {};
  for (const name of Object.keys(STAT_FLAG_ARGS) as (keyof StatParamFlags)[]) {
    const value = asString(args[name]);
    if (value !== undefined) flags[name] = value;
  }
  return flags;
}

/**
 * Reports a command's error once, without citty's stack trace; `DETOUR_EXPERIMENTS_DEBUG=1` shows it.
 * With `--json` the failure also goes to stdout, which must stay parseable.
 */
function guarded<T extends ArgsDef>(def: CommandDef<T>): CommandDef<T> {
  const run = def.run;
  return {
    ...def,
    async run(context) {
      try {
        await run?.(context);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (asBool(context.args["json"])) {
          process.stdout.write(
            `${JSON.stringify({ ok: false, command: def.meta && "name" in def.meta ? def.meta.name : undefined, error: message, ...errorFields(error) })}\n`
          );
        }
        console.error(`\n${pc.red("✗")} ${message}\n`);
        if (
          process.env["DETOUR_EXPERIMENTS_DEBUG"] &&
          error instanceof Error &&
          error.stack
        ) {
          console.error(pc.dim(error.stack));
        }
        process.exit(1);
      }
    },
  };
}

async function createUI(opts: {
  yes: boolean;
  force: boolean;
  json?: boolean;
  printOnly?: boolean;
}): Promise<CliUI> {
  const interactive =
    Boolean(process.stdin.isTTY && process.stdout.isTTY) &&
    !opts.yes &&
    !opts.json;
  if (!interactive) {
    return createLoggingUI({
      yes: opts.yes || Boolean(opts.json),
      force: opts.force,
      json: Boolean(opts.json),
      ...(opts.printOnly !== undefined ? { printOnly: opts.printOnly } : {}),
    });
  }

  try {
    const { createClackUI } = await import("./ui/clack");
    return createClackUI();
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.warn(
      `Falling back to non-interactive prompts (Clack could not start: ${message})`
    );
    return createLoggingUI({
      yes: opts.yes,
      force: opts.force,
      json: Boolean(opts.json),
      ...(opts.printOnly !== undefined ? { printOnly: opts.printOnly } : {}),
    });
  }
}

const sharedFlags = {
  yes: {
    type: "boolean" as const,
    description: "Non-interactive defaults",
    default: false,
    alias: "y",
  },
  force: {
    type: "boolean" as const,
    description: "Allow a step a command otherwise refuses (see each command)",
    default: false,
  },
  ci: {
    type: "boolean" as const,
    description: "Alias of --yes for CI",
    default: false,
  },
  json: {
    type: "boolean" as const,
    description: "Emit a single JSON result object on stdout (for AI hosts)",
    default: false,
  },
};

/** Shared by every `links` command; none of them needs detour-experiments.config.json. */
const linksFlags = {
  appId: {
    type: "string" as const,
    description: "The App to act on (default: the config's, else EXPO_PUBLIC_DETOUR_APP_ID, else the only stored App)",
    alias: "app-id",
  },
  cwd: {
    type: "string" as const,
    description: "The app's directory (default: the current directory)",
  },
};

/** Reads an `@file` argument relative to the current directory. */
function readArgFile(file: string): string {
  return fs.readFileSync(path.resolve(process.cwd(), file), "utf8");
}

/** The project and App a `links` command acts on. */
function linksTarget(args: Record<string, unknown>): LinksTarget {
  const configAppId = (() => {
    try {
      return optionalConfig()?.appId;
    } catch {
      return undefined;
    }
  })();
  return resolveLinksTarget({ projectDir: asString(args["cwd"]), appId: asString(args["appId"]), configAppId });
}

/** Name, key and description, shared by `new experiment` and `new flag`. */
const identityArgs = {
  key: {
    type: "positional" as const,
    description: "Key used in code and bucketing (e.g. HeaderPromoBanner); it can't change later",
    required: false,
  },
  name: {
    type: "string" as const,
    description:
      'Human-readable name, up to 60 characters (e.g. "Header promo banner"); the key is derived from it when no key is given',
  },
  description: {
    type: "string" as const,
    description: "One sentence, up to 160 characters",
  },
  onExisting: {
    type: "string" as const,
    description: "If the key already exists on the dashboard: fail (default) or overwrite",
    alias: "on-existing",
  },
};

async function runNew(kind: "experiment" | "flag", args: Record<string, unknown>): Promise<void> {
  const yes = asBool(args["yes"] || args["ci"]);
  const force = asBool(args["force"]);
  const json = asBool(args["json"]);
  const ui = await createUI({ yes, force, json });
  const config = commandConfig();
  const optional = (name: string) => {
    const value = asString(args[name]);
    return value ? { [name]: value } : {};
  };
  const onExisting = asString(args["onExisting"]);
  await runNewCommand(
    ui,
    { cwd: process.cwd(), config },
    {
      kind,
      yes,
      force,
      json,
      ...optional("key"),
      ...optional("name"),
      ...optional("description"),
      ...optional("component"),
      ...optional("dir"),
      ...optional("variants"),
      ...optional("metric"),
      ...optional("metricType"),
      ...optional("direction"),
      ...optional("denominator"),
      ...optional("funnelSteps"),
      ...optional("metrics"),
      ...(kind === "flag" && asString(args["default"]) ? { defaultVariant: asString(args["default"])! } : {}),
      ...(onExisting === "overwrite" || onExisting === "fail" ? { onExisting } : {}),
      ...readStatFlags(args),
    }
  );
}

const mainCommand = defineCommand({
  meta: {
    name: CLI_NAME,
    description:
      "Detour — A/B tests, feature flags and deep links for Expo, React Native and native apps (deterministic CLI, no LLM)",
    version: CLI_VERSION,
  },
  subCommands: {
    init: guarded(
      defineCommand({
        meta: {
          name: "init",
          description:
            "Point Detour Experiments at the app in this directory: install the package, write detour-experiments.config.json, an empty registry and the editors' MCP entry",
        },
        args: {
          ...sharedFlags,
          appId: {
            type: "string",
            description: "The dashboard App this app belongs to (default: from stored credentials, or log in)",
            alias: "app-id",
          },
          library: {
            type: "boolean",
            description: "A shared package: no App; the config only runs doctor",
            default: false,
          },
          editorRoot: {
            type: "string",
            description: "Where editor MCP configs live (default: the git toplevel)",
            alias: "editor-root",
          },
          skipMcpConfig: {
            type: "boolean",
            description:
              "Do not write editor MCP configs. An editor whose only config is a global file in your home directory (Antigravity, Windsurf) is written when picked interactively; --yes writes it only when it already holds this app's entry",
            default: false,
            alias: "skip-mcp-config",
          },
          skipInstall: {
            type: "boolean",
            description: "Do not install the package with the project's package manager",
            default: false,
            alias: "skip-install",
          },
        },
        async run({ args }) {
          const yes = asBool(args["yes"] || args["ci"]);
          const force = asBool(args["force"]);
          const json = asBool(args["json"]);
          const ui = await createUI({ yes, force, json });
          const appId = asString(args["appId"]);
          const editorRoot = asString(args["editorRoot"]);
          await runInitCommand(ui, process.cwd(), {
            yes,
            json,
            library: asBool(args["library"]),
            skipMcpConfig: asBool(args["skipMcpConfig"]),
            skipInstall: asBool(args["skipInstall"]),
            ...(appId ? { appId } : {}),
            ...(editorRoot ? { editorRoot } : {}),
          });
        },
      })
    ),
    new: defineCommand({
      meta: {
        name: "new",
        description: "Declare a new experiment or flag, register it, and create its dashboard record",
      },
      subCommands: {
        experiment: guarded(
          defineCommand({
            meta: {
              name: "experiment",
              description:
                "Declare an experiment; with --component, move the component into variant files and make its file the experiment file",
            },
            args: {
              ...sharedFlags,
              ...identityArgs,
              component: {
                type: "string",
                description: "The component the experiment replaces (its variants go beside it, and its file becomes the experiment file)",
              },
              dir: {
                type: "string",
                description: "Where to declare a code-level experiment (default: the registry's folder)",
              },
              variants: {
                type: "string",
                description: `Comma-separated variants: ${VARIANT_LETTERS_RULE} (default A,B)`,
              },
              metric: { type: "string", description: "Metric to measure" },
              metricType: {
                type: "string",
                description: `Metric model (${METRIC_TYPES_LIST})`,
                alias: "metric-type",
              },
              direction: {
                type: "string",
                description: "Which way --metric gets better: increase (default) or decrease",
              },
              denominator: {
                type: "string",
                description: "Denominator of the ratio metric: --metric, or the one ratio entry of --metrics",
                alias: "denom",
              },
              funnelSteps: {
                type: "string",
                description: "Comma-separated step names of the funnel metric: --metric, or the one funnel entry of --metrics",
                alias: "funnel-steps",
              },
              metrics: {
                type: "string",
                description:
                "Metrics as name[:type[:direction]], the first primary (e.g. cta_click:conversion,load_time:mean:decrease)",
              },
              ...STAT_FLAG_ARGS,
            },
            async run({ args }) {
              await runNew("experiment", args);
            },
          })
        ),
        flag: guarded(
          defineCommand({
            meta: { name: "flag", description: "Declare a feature flag" },
            args: {
              ...sharedFlags,
              ...identityArgs,
              variants: {
                type: "string",
                description: `Comma-separated variants: ${VARIANT_LETTERS_RULE} (default A,B). A is the flag off`,
              },
              default: {
                type: "string",
                description: "The variant the hook returns before remote config arrives (default A, the flag off)",
              },
              dir: {
                type: "string",
                description: "Where to declare the flag (default: the registry's folder)",
              },
            },
            async run({ args }) {
              await runNew("flag", args);
            },
          })
        ),
      },
    }),
    update: guarded(
      defineCommand({
        meta: {
          name: "update",
          description: "Update an experiment or a flag: rollout, weights, name, metrics",
        },
        args: {
          ...sharedFlags,
          id: { type: "positional", description: "Experiment or flag key", required: false },
          metric: { type: "string", description: "Primary metric name" },
          metricType: {
            type: "string",
            description: `Metric model (${METRIC_TYPES_LIST})`,
            alias: "metric-type",
          },
          direction: {
            type: "string",
            description: "Which way the primary metric gets better: increase or decrease",
          },
          denominator: {
            type: "string",
            description: "Denominator of the ratio metric: --metric, or the one ratio entry of --metrics",
            alias: "denom",
          },
          funnelSteps: {
            type: "string",
            description: "Comma-separated step names of the funnel metric: --metric, or the one funnel entry of --metrics",
            alias: "funnel-steps",
          },
          metrics: {
            type: "string",
            description:
                "Metrics as name[:type[:direction]], the first primary (e.g. cta_click:conversion,load_time:mean:decrease)",
          },
          name: { type: "string", description: "Human-readable name, up to 60 characters (the key never changes)" },
          description: {
            type: "string",
            description: "One sentence, up to 160 characters: what B changes and which event it should move",
          },
          rollout: { type: "string", description: "Percent of End Users enrolled (0-100); the rest get A" },
          weights: {
            type: "string",
            description:
              "How the enrolled are split, A included (e.g. A=40,B=30,C=30), or even for the default even split",
          },
          variantWeights: {
            type: "string",
            description: "Alias of --weights",
            alias: "variant-weights",
          },
          syncVariants: {
            type: "boolean",
            description:
              "Send the declared variants to the dashboard, and drop the labels, payloads and weights of removed ones",
            alias: "sync-variants",
          },
          ...STAT_FLAG_ARGS,
          unlock: {
            type: "boolean",
            description:
              "Change the statistical plan (parameters, guardrails, primary metric, compared variants) of an experiment that already has real users",
          },
        },
        async run({ args }) {
          const yes = asBool(args["yes"] || args["ci"]);
          const force = asBool(args["force"]);
          const json = asBool(args["json"]);
          const ui = await createUI({ yes, force, json });
          const id = asString(args["id"]);
          const metric = asString(args["metric"]);
          const metricType = asString(args["metricType"]);
          const direction = asString(args["direction"]);
          const denominator = asString(args["denominator"]);
          const funnelSteps = asString(args["funnelSteps"]);
          const metrics = asString(args["metrics"]);
          const name = asString(args["name"]);
          const description = asString(args["description"]);
          const rollout = args["rollout"] !== undefined ? Number(args["rollout"]) : undefined;
          const weights = asString(args["weights"]);
          const variantWeights = asString(args["variantWeights"]);
          await runUpdateCommand(ui, commandConfig(), {
            yes,
            json,
            ...(id ? { id } : {}),
            ...(metric ? { metric } : {}),
            ...(metricType ? { metricType } : {}),
            ...(direction ? { direction } : {}),
            ...(denominator ? { denominator } : {}),
            ...(funnelSteps ? { funnelSteps } : {}),
            ...(metrics ? { metrics } : {}),
            ...(name ? { name } : {}),
            ...(description ? { description } : {}),
            ...(rollout !== undefined ? { rollout } : {}),
            ...(weights ? { weights } : {}),
            ...(variantWeights ? { variantWeights } : {}),
            ...(asBool(args["syncVariants"]) ? { syncVariants: true } : {}),
            ...(asBool(args["unlock"]) ? { unlock: true } : {}),
            ...readStatFlags(args),
          });
        },
      })
    ),
    conclude: guarded(
      defineCommand({
        meta: {
          name: "conclude",
          description:
            "Conclude an experiment or flag: mark the winner on the dashboard, restore the winning variant as the component, delete the experiment's own files and registry entry, and list the references left to clean up",
        },
        args: {
          ...sharedFlags,
          id: { type: "positional", description: "Experiment or flag key", required: false },
          winner: {
            type: "string",
            description:
              "Winning variant letter, e.g. A, B, C (required with --yes, unless the dashboard has concluded the item: its winner is used)",
          },
          keepLoser: {
            type: "boolean",
            description: "Change no file: mark the dashboard only, and list the manual steps",
            default: false,
            alias: "keep-loser",
          },
          override: {
            type: "boolean",
            description:
              "Force conclusion even if statistical decision is keep_running (--force also concludes after a failed sample ratio check)",
            default: false,
          },
        },
        async run({ args }) {
          const yes = asBool(args["yes"] || args["ci"]);
          const force = asBool(args["force"]);
          const override = asBool(args["override"]);
          const json = asBool(args["json"]);
          const ui = await createUI({ yes, force, json });
          const winner = winnerLetter(asString(args["winner"]));
          const id = asString(args["id"]);
          await runConcludeCommand(ui, commandConfig(), {
            yes,
            force,
            override,
            json,
            keepLoser: asBool(args["keepLoser"]),
            ...(id ? { id } : {}),
            ...(winner ? { winner } : {}),
          });
        },
      })
    ),
    pause: guarded(
      defineCommand({
        meta: { name: "pause", description: "Pause an experiment (falls back to A) or a flag (turns off)" },
        args: {
          ...sharedFlags,
          id: { type: "positional", description: "Experiment or flag key", required: false },
        },
        async run({ args }) {
          const yes = asBool(args["yes"] || args["ci"]);
          const json = asBool(args["json"]);
          const ui = await createUI({
            yes,
            force: asBool(args["force"]),
            json,
          });
          const id = asString(args["id"]);
          await runPauseCommand(ui, commandConfig(), {
            yes,
            json,
            ...(id ? { id } : {}),
          });
        },
      })
    ),
    continue: guarded(
      defineCommand({
        meta: { name: "continue", description: "Resume a paused experiment or flag" },
        args: {
          ...sharedFlags,
          id: { type: "positional", description: "Experiment or flag key", required: false },
        },
        async run({ args }) {
          const yes = asBool(args["yes"] || args["ci"]);
          const json = asBool(args["json"]);
          const ui = await createUI({
            yes,
            force: asBool(args["force"]),
            json,
          });
          const id = asString(args["id"]);
          await runContinueCommand(ui, commandConfig(), {
            yes,
            json,
            ...(id ? { id } : {}),
          });
        },
      })
    ),
    capture: guarded(
      defineCommand({
        meta: {
          name: "capture",
          description: "Screenshot the experiment's screens from a booted device",
        },
        args: {
          yes: sharedFlags.yes,
          ci: sharedFlags.ci,
          json: sharedFlags.json,
          id: { type: "positional", description: "Experiment or flag key", required: false },
          platform: { type: "string", description: "ios (default) or android" },
          device: {
            type: "string",
            description: "Simulator UDID or Android serial to capture on (default: the first booted device)",
          },
          scheme: { type: "string", description: "Deep-link scheme (defaults to app.json)" },
          neighbours: {
            type: "boolean",
            description: "Capture only the screens under test, not the screens one hop away",
            default: true,
          },
          publish: {
            type: "boolean",
            description: "Keep the screenshots in .detour-experiments/screens without uploading them",
            default: true,
          },
          plan: {
            type: "boolean",
            description: "Print the screen plan and exit, without touching a device",
            default: false,
          },
          "dry-run": {
            type: "boolean",
            description: "Alias for --plan",
            default: false,
          },
        },
        async run({ args }) {
          const yes = asBool(args["yes"] || args["ci"]);
          const json = asBool(args["json"]);
          const ui = await createUI({ yes, force: false, json });
          const id = asString(args["id"]);
          const platform = asString(args["platform"]);
          const scheme = asString(args["scheme"]);
          const device = asString(args["device"]);
          const { status } = await runCaptureCommand(ui, commandConfig(), {
            ...(id ? { id } : {}),
            ...(platform ? { platform } : {}),
            ...(scheme ? { scheme } : {}),
            ...(device ? { device } : {}),
            publish: args["publish"] !== false,
            neighbours: args["neighbours"] !== false,
            planOnly: asBool(args["plan"] || args["dry-run"]),
            yes,
            json,
          });
          if (status === "blocked" || status === "incomplete") process.exitCode = 1;
        },
      })
    ),
    stats: guarded(
      defineCommand({
        meta: {
          name: "stats",
          description: "Print an experiment's decision and statistics, and open its dashboard page",
        },
        args: {
          ...sharedFlags,
          id: { type: "positional", description: "Experiment key", required: false },
          printOnly: {
            type: "boolean",
            description: "Print URL without opening browser",
            default: false,
            alias: "print-only",
          },
          includeDev: {
            type: "boolean",
            description: "Include development traffic, such as mock data",
            default: false,
            alias: "include-dev",
          },
        },
        async run({ args }) {
          const yes = asBool(args["yes"] || args["ci"]);
          const json = asBool(args["json"]);
          const printOnly = asBool(args["printOnly"] || args["ci"] || json);
          const ui = await createUI({
            yes,
            force: asBool(args["force"]),
            json,
            printOnly,
          });
          const id = asString(args["id"]);
          await runStatsCommand(ui, commandConfig(), {
            yes,
            printOnly,
            json,
            includeDev: asBool(args["includeDev"]),
            ...(id ? { id } : {}),
          });
        },
      })
    ),
    mock: guarded(
      defineCommand({
        meta: {
          name: "mock",
          description:
            "Fill an experiment with random plausible data (conversion, funnel, mean, ratio, retention)",
        },
        args: {
          ...sharedFlags,
          id: {
            type: "positional",
            description: "Experiment or flag key",
            required: false,
          },
          type: {
            type: "string",
            description:
              "Mock data model: conversion | funnel | mean | ratio | retention",
            alias: "t",
          },
          users: {
            type: "string",
            description: "Number of simulated users (default: 100)",
            alias: "u",
          },
          days: {
            type: "string",
            description: "Number of days to span events over (default: 7, max: 7)",
            alias: "d",
          },
          events: {
            type: "string",
            description: "Target maximum or total outcome events",
            alias: "e",
          },
          metric: {
            type: "string",
            description: "Custom metric name",
            alias: "m",
          },
          denom: {
            type: "string",
            description: "Denominator metric name (for ratio models)",
          },
          denominator: {
            type: "string",
            description: "Alias for --denom",
          },
          metrics: {
            type: "string",
            description:
              "Multi-metric configuration (e.g. cta_click:conversion,revenue:mean)",
          },
          split: {
            type: "string",
            description:
              "Variant A's share of the enrolled devices, between 0.0 and 1.0 (default: the split set on the dashboard)",
            alias: "s",
          },
          variants: {
            type: "string",
            description:
              "Comma-separated variant letters (e.g. A,B,C; defaults to auto-detected or A,B)",
            alias: "v",
          },
          weights: {
            type: "string",
            description:
              "Weights that split the enrolled devices (e.g. A:33,B:33,C:34 or 33,33,34; default: the split set on the dashboard)",
            alias: "w",
          },
          variantWeights: {
            type: "string",
            description: "Alias for --weights",
          },
          "variant-weights": {
            type: "string",
            description: "Alias for --weights",
          },
          rates: {
            type: "string",
            description:
              "Conversion rates per variant (e.g. A:0.16,B:0.23,C:0.20 or 0.16,0.23,0.20)",
          },
          rateA: {
            type: "string",
            description: "Conversion/success rate for variant A (0.0 to 1.0)",
          },
          "rate-a": {
            type: "string",
            description: "Alias for --rateA",
          },
          rateB: {
            type: "string",
            description: "Conversion/success rate for variant B (0.0 to 1.0)",
          },
          "rate-b": {
            type: "string",
            description: "Alias for --rateB",
          },
          rateC: {
            type: "string",
            description: "Conversion/success rate for variant C (0.0 to 1.0)",
          },
          "rate-c": {
            type: "string",
            description: "Alias for --rateC",
          },
          means: {
            type: "string",
            description:
              "Mean numeric values per variant (e.g. A:24.5,B:34.2,C:28.0 or 24.5,34.2,28.0)",
          },
          meanA: {
            type: "string",
            description: "Mean numeric value for variant A",
          },
          "mean-a": {
            type: "string",
            description: "Alias for --meanA",
          },
          meanB: {
            type: "string",
            description: "Mean numeric value for variant B",
          },
          "mean-b": {
            type: "string",
            description: "Alias for --meanB",
          },
          meanC: {
            type: "string",
            description: "Mean numeric value for variant C",
          },
          "mean-c": {
            type: "string",
            description: "Alias for --meanC",
          },
          stds: {
            type: "string",
            description:
              "Standard deviations per variant (e.g. A:8,B:10.5,C:9 or 8,10.5,9)",
          },
          stdA: {
            type: "string",
            description: "Standard deviation for variant A",
          },
          "std-a": {
            type: "string",
            description: "Alias for --stdA",
          },
          stdB: {
            type: "string",
            description: "Standard deviation for variant B",
          },
          "std-b": {
            type: "string",
            description: "Alias for --stdB",
          },
          stdC: {
            type: "string",
            description: "Standard deviation for variant C",
          },
          "std-c": {
            type: "string",
            description: "Alias for --stdC",
          },
          funnelSteps: {
            type: "string",
            description: "Comma-separated step names for funnel models",
          },
          "funnel-steps": {
            type: "string",
            description: "Alias for --funnelSteps",
          },
          stepRates: {
            type: "string",
            description:
              "Per-variant conversion rates per step (e.g. A:1,0.5,0.2;B:1,0.7,0.4)",
          },
          "step-rates": {
            type: "string",
            description: "Alias for --stepRates",
          },
          stepRatesA: {
            type: "string",
            description:
              "Comma-separated conversion rates per step for variant A",
          },
          "step-rates-a": {
            type: "string",
            description: "Alias for --stepRatesA",
          },
          stepRatesB: {
            type: "string",
            description:
              "Comma-separated conversion rates per step for variant B",
          },
          "step-rates-b": {
            type: "string",
            description: "Alias for --stepRatesB",
          },
          stepRatesC: {
            type: "string",
            description:
              "Comma-separated conversion rates per step for variant C",
          },
          "step-rates-c": {
            type: "string",
            description: "Alias for --stepRatesC",
          },
          milestones: {
            type: "string",
            description:
              "Comma-separated retention milestone days (e.g. 1,3,7,14,30)",
          },
        },
        async run({ args }) {
          const yes = asBool(args["yes"] || args["ci"]);
          const force = asBool(args["force"]);
          const json = asBool(args["json"]);
          const ui = await createUI({ yes, force, json });
          await runMockCommand(ui, commandConfig(), {
            yes,
            force,
            json,
            ...mockFlagsFromArgs(args),
          });
        },
      })
    ),
    reset: guarded(
      defineCommand({
        meta: {
          name: "reset",
          description:
            "Reset an experiment's results by deleting its exposures on the dashboard (outcomes are App Events and stay)",
        },
        args: {
          ...sharedFlags,
          id: {
            type: "positional",
            description: "Experiment key",
            required: false,
          },
          mock: {
            type: "boolean",
            description: "Delete only the exposures the mock command generated; real ones stay",
          },
        },
        async run({ args }) {
          const yes = asBool(args["yes"] || args["ci"]);
          const force = asBool(args["force"]);
          const json = asBool(args["json"]);
          const ui = await createUI({ yes, force, json });
          const id = asString(args["id"]);

          await runResetCommand(ui, commandConfig(), {
            yes,
            force,
            json,
            mockOnly: asBool(args["mock"]),
            ...(id ? { id } : {}),
          });
        },
      })
    ),
    login: guarded(
      defineCommand({
        meta: {
          name: "login",
          description:
            "Log in via the web dashboard and save the App's keys to ~/.config/detour-experiments/credentials.json. A person finishes it in a browser: sign in, choose the App, click \"Authorize CLI\" (--yes and --json print the URL instead of opening it)",
        },
        args: {
          ...sharedFlags,
          port: {
            type: "string",
            description: "Local port for login callback server",
          },
        },
        async run({ args }) {
          const yes = asBool(args["yes"] || args["ci"]);
          const json = asBool(args["json"]);
          const ui = await createUI({
            yes,
            force: asBool(args["force"]),
            json,
          });
          const portStr = asString(args["port"]);
          const port = portStr ? parseInt(portStr, 10) : undefined;
          await runLoginCommand(ui, process.cwd(), {
            yes,
            json,
            ...(port ? { port } : {}),
            configPath: globalConfigPath,
          });
        },
      })
    ),
    whoami: guarded(
      defineCommand({
        meta: {
          name: "whoami",
          description: "Print the Organization and App the CLI is logged in to here, with the dashboard link",
        },
        args: {
          ...sharedFlags,
        },
        async run({ args }) {
          const yes = asBool(args["yes"] || args["ci"]);
          const force = asBool(args["force"]);
          const json = asBool(args["json"]);
          const ui = await createUI({ yes, force, json });
          await runWhoAmICommand(ui, optionalConfig(), { json });
        },
      })
    ),
    doctor: guarded(
      defineCommand({
        meta: {
          name: "doctor",
          description:
            "Check the config, registry, experiment files, provider and setup, and compare declarations with the dashboard",
        },
        args: {
          ...sharedFlags,
          id: {
            type: "positional",
            description: "Experiment or flag key to diagnose (optional)",
            required: false,
          },
          offline: {
            type: "boolean",
            description: "Skip dashboard and network checks",
          },
        },
        async run({ args }) {
          const yes = asBool(args["yes"] || args["ci"]);
          const force = asBool(args["force"]);
          const json = asBool(args["json"]);
          const ui = await createUI({ yes, force, json });
          const id = asString(args["id"]);
          const offline = asBool(args["offline"]);

          await runDoctorCommand(ui, commandConfig(), {
            json,
            ...(id ? { id } : {}),
            ...(offline ? { offline: true } : {}),
          });
        },
      })
    ),
    links: defineCommand({
      meta: {
        name: "links",
        description: "Deep links: check the app's link setup, read signing fingerprints, manage short links and their stats",
      },
      subCommands: {
        doctor: guarded(
          defineCommand({
            meta: {
              name: "doctor",
              description: "Check the app's deep-link config against the AASA and assetlinks.json its link hosts serve",
            },
            args: {
              ...sharedFlags,
              ...linksFlags,
              url: { type: "positional", description: "A link to check, e.g. https://acme.godetour.link/abc123/promo", required: false },
              platform: { type: "string", description: "Check only ios or android" },
              offline: { type: "boolean", description: "Skip every network check" },
              device: { type: "boolean", description: "Open the link on a booted iOS simulator or a connected Android device and say where it went (counts as a click)" },
              deviceId: { type: "string", description: "With --device: a simulator UDID or an adb serial", alias: "device-id" },
            },
            async run({ args }) {
              const json = asBool(args["json"]);
              const ui = await createUI({ yes: asBool(args["yes"] || args["ci"]), force: false, json });
              const url = asString(args["url"]);
              const platform = parsePlatform(asString(args["platform"]));
              await runLinksDoctorCommand(ui, linksTarget(args), {
                json,
                ...(url ? { url } : {}),
                ...(platform ? { platform } : {}),
                ...(asBool(args["offline"]) ? { offline: true } : {}),
                ...(asBool(args["device"]) ? { device: true } : {}),
                ...(asString(args["deviceId"]) ? { deviceId: asString(args["deviceId"])! } : {}),
              });
            },
          })
        ),
        fingerprint: guarded(
          defineCommand({
            meta: {
              name: "fingerprint",
              description: "Print Android signing SHA-256 fingerprints for the dashboard, and which builds each key signs",
            },
            args: {
              ...sharedFlags,
              ...linksFlags,
              apk: { type: "string", description: "Read the signing certificate of this APK or AAB" },
              keystore: { type: "string", description: "Read a release keystore (needs --storepass)" },
              alias: { type: "string", description: "With --keystore: the key alias" },
              storepass: { type: "string", description: "With --keystore: the store password" },
              gradle: { type: "boolean", description: "Also run ./gradlew signingReport (can take minutes)" },
              variant: { type: "string", description: "With --gradle: only this build variant, e.g. release" },
              push: { type: "boolean", description: "Send the fingerprints to the dashboard (asks first; needs login)" },
              production: { type: "boolean", description: "With --push: also set the Production certificate (exactly one release key)" },
            },
            async run({ args }) {
              const yes = asBool(args["yes"] || args["ci"]);
              const json = asBool(args["json"]);
              const ui = await createUI({ yes, force: false, json });
              const optional = (name: string) => {
                const value = asString(args[name]);
                return value ? { [name]: value } : {};
              };
              await runLinksFingerprintCommand(ui, linksTarget(args), {
                yes,
                json,
                ...optional("apk"),
                ...optional("keystore"),
                ...optional("alias"),
                ...optional("storepass"),
                ...optional("variant"),
                ...(asBool(args["gradle"]) ? { gradle: true } : {}),
                ...(asBool(args["push"]) ? { push: true } : {}),
                ...(asBool(args["production"]) ? { production: true } : {}),
              });
            },
          })
        ),
        list: guarded(
          defineCommand({
            meta: { name: "list", description: "List the App's short links, newest first" },
            args: { ...sharedFlags, ...linksFlags, search: { type: "string", description: "Only links whose name, parameters, URL or hash contain this" } },
            async run({ args }) {
              const json = asBool(args["json"]);
              const ui = await createUI({ yes: true, force: false, json });
              const search = asString(args["search"]);
              await runLinksListCommand(ui, linksTarget(args), { json, ...(search ? { search } : {}) });
            },
          })
        ),
        create: guarded(
          defineCommand({
            meta: { name: "create", description: "Create a short link that opens a path in the app, or a web page with --web-only-url" },
            args: {
              ...sharedFlags,
              ...linksFlags,
              parameters: { type: "positional", description: 'The path and query the link opens, e.g. "/products/42?ref=summer"', required: false },
              webOnlyUrl: { type: "string", description: "Instead of parameters: a web page the link always opens in the browser", alias: "web-only-url" },
              name: { type: "string", description: "A label shown in the dashboard" },
              metadata: { type: "string", description: "Link preview metadata as JSON, or @file with JSON" },
            },
            async run({ args }) {
              const yes = asBool(args["yes"] || args["ci"]);
              const json = asBool(args["json"]);
              const ui = await createUI({ yes, force: false, json });
              const name = asString(args["name"]);
              const metadata = asString(args["metadata"]);
              const parameters = asString(args["parameters"]);
              const webOnlyUrl = asString(args["webOnlyUrl"]);
              await runLinksCreateCommand(ui, linksTarget(args), {
                yes,
                json,
                ...(parameters !== undefined ? { parameters } : {}),
                ...(webOnlyUrl !== undefined ? { webOnlyUrl } : {}),
                ...(name !== undefined ? { name } : {}),
                ...(metadata !== undefined ? { metadata: parseMetadataArg(metadata, readArgFile) } : {}),
              });
            },
          })
        ),
        update: guarded(
          defineCommand({
            meta: { name: "update", description: "Change a short link's parameters, web-only URL, name or metadata" },
            args: {
              ...sharedFlags,
              ...linksFlags,
              ref: { type: "positional", description: "The short link's id, hash or URL", required: true },
              parameters: { type: "string", description: "The path and query the link opens" },
              webOnlyUrl: { type: "string", description: "The web page a web-only link opens", alias: "web-only-url" },
              name: { type: "string", description: 'A new label ("" clears it)' },
              metadata: { type: "string", description: "Link preview metadata as JSON, or @file with JSON (null clears it)" },
              clearMetadata: { type: "boolean", description: "Remove the link preview metadata", alias: "clear-metadata" },
            },
            async run({ args }) {
              const yes = asBool(args["yes"] || args["ci"]);
              const json = asBool(args["json"]);
              const ui = await createUI({ yes, force: false, json });
              const parameters = asString(args["parameters"]);
              const webOnlyUrl = asString(args["webOnlyUrl"]);
              const name = asString(args["name"]);
              const metadata = asString(args["metadata"]);
              await runLinksUpdateCommand(ui, linksTarget(args), {
                yes,
                json,
                ref: asString(args["ref"]) ?? "",
                ...(parameters !== undefined ? { parameters } : {}),
                ...(webOnlyUrl !== undefined ? { webOnlyUrl } : {}),
                ...(name !== undefined ? { name: name === "" ? null : name } : {}),
                ...(asBool(args["clearMetadata"]) ? { metadata: null } : metadata !== undefined ? { metadata: parseMetadataArg(metadata, readArgFile) } : {}),
              });
            },
          })
        ),
        delete: guarded(
          defineCommand({
            meta: { name: "delete", description: "Delete a short link (asks first; --yes skips the question)" },
            args: { ...sharedFlags, ...linksFlags, ref: { type: "positional", description: "The short link's id, hash or URL", required: true } },
            async run({ args }) {
              const yes = asBool(args["yes"] || args["ci"]);
              const json = asBool(args["json"]);
              if (json && !yes) throw new Error("links delete --json needs --yes.");
              const ui = await createUI({ yes, force: false, json });
              await runLinksDeleteCommand(ui, linksTarget(args), { yes, json, ref: asString(args["ref"]) ?? "" });
            },
          })
        ),
        base: guarded(
          defineCommand({
            meta: { name: "base", description: "Show the App's base link, app hash and fallback" },
            args: { ...sharedFlags, ...linksFlags },
            async run({ args }) {
              const json = asBool(args["json"]);
              const ui = await createUI({ yes: true, force: false, json });
              await runLinksBaseCommand(ui, linksTarget(args), { json });
            },
          })
        ),
        stats: guarded(
          defineCommand({
            meta: { name: "stats", description: "Daily link stats: overview, per short link (links) or per App Event (events)" },
            args: {
              ...sharedFlags,
              ...linksFlags,
              type: { type: "string", description: "overview (default), links or events; links and events need a paid plan" },
              since: { type: "string", description: "First day, e.g. 2026-10-01 (default: 30 days ago)" },
              until: { type: "string", description: "Last day (default: today); at most 120 days in all" },
              platform: { type: "string", description: "all (default), ios or android" },
              shortLink: { type: "string", description: "Only this short link's rows (hash or URL); implies --type links", alias: "short-link" },
              format: { type: "string", description: "json (default) or csv, printed as the dashboard exports it" },
              all: { type: "boolean", description: "Every row, up to 10 000, instead of the first 1000" },
            },
            async run({ args }) {
              const json = asBool(args["json"]);
              const ui = await createUI({ yes: true, force: false, json });
              const pick = <T extends string>(name: string, allowed: readonly T[]): T | undefined => {
                const value = asString(args[name]);
                if (value === undefined) return undefined;
                if (!(allowed as readonly string[]).includes(value)) throw new Error(`--${name} takes ${allowed.join(", ")} (received "${value}").`);
                return value as T;
              };
              const type = pick("type", LINK_STAT_TYPES);
              const platform = pick("platform", LINK_STAT_PLATFORMS);
              const format = pick("format", ["json", "csv"] as const);
              const since = asString(args["since"]);
              const until = asString(args["until"]);
              const shortLink = asString(args["shortLink"]);
              await runLinksStatsCommand(ui, linksTarget(args), {
                json,
                ...(type ? { type } : {}),
                ...(platform ? { platform } : {}),
                ...(format ? { format } : {}),
                ...(since ? { since } : {}),
                ...(until ? { until } : {}),
                ...(shortLink ? { shortLink } : {}),
                ...(asBool(args["all"]) ? { all: true } : {}),
              });
            },
          })
        ),
      },
    }),
    mcp: defineCommand({
      meta: {
        name: "mcp",
        description:
          "Start a stdio MCP server bound to one app's detour-experiments.config.json (--config, or the nearest one)",
      },
      async run() {
        await runMcpCommand(process.cwd(), globalConfigPath);
      },
    }),
  },
});

/** What `--help` prints below a command's options, by command name, or `parent name` for a subcommand. */
export const USAGE_REQUIREMENTS: Record<string, string> = {
  "links doctor":
    "Nothing for the file and network checks. With --device: a booted iOS simulator (Xcode) or a device in adb devices, with the app installed.",
  "links fingerprint": "A JDK (keytool). With --apk: Android SDK build-tools (apksigner). With --push: a CLI Key (login) of an owner or admin.",
  "links list": "A CLI Key (login) for the App.",
  "links create": "A CLI Key (login) of an owner or admin. The free plan holds 50 short links.",
  "links update": "A CLI Key (login) of an owner or admin.",
  "links delete": "A CLI Key (login) of an owner or admin.",
  "links base": "A CLI Key (login) for the App.",
  "links stats": "A CLI Key (login) for the App. --type links and --type events need a paid plan.",
  capture:
    "An Expo Router app with a URL scheme, a development build running on a booted simulator or emulator (with Metro), a CLI Key (login), and the Experiments terms accepted in the dashboard by an owner or admin.",
};

/** citty's usage, plus the command's requirements. */
export async function renderUsageWithRequirements<T extends ArgsDef>(cmd: CommandDef<T>, parent?: CommandDef<T>): Promise<string> {
  const meta = typeof cmd.meta === "function" ? await cmd.meta() : await cmd.meta;
  const parentMeta = parent ? (typeof parent.meta === "function" ? await parent.meta() : await parent.meta) : undefined;
  const requires = meta?.name ? (USAGE_REQUIREMENTS[`${parentMeta?.name ?? ""} ${meta.name}`] ?? USAGE_REQUIREMENTS[meta.name]) : undefined;
  const usage = await renderUsage(cmd, parent);
  return requires ? `${usage}\n${pc.underline(pc.bold("REQUIRES"))}\n\n  ${requires}\n` : usage;
}

export async function main(argv = process.argv.slice(2)): Promise<void> {
  const extracted = extractConfigFlag(argv);
  globalConfigPath = extracted.configPath;
  await runMain(mainCommand, {
    rawArgs: extracted.argv,
    showUsage: async (cmd, parent) => {
      console.log(`${await renderUsageWithRequirements(cmd, parent)}\n`);
    },
  });
}

if (require.main === module) {
  main().catch((error: unknown) => {
    const message = error instanceof Error ? error.message : String(error);
    console.error(message);
    process.exit(1);
  });
}
