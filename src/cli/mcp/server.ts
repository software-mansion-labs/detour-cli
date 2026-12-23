import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import {
  getParseErrorMessage,
  normalizeObjectSchema,
  safeParseAsync,
} from "@modelcontextprotocol/sdk/server/zod-compat.js";
import { ErrorCode, GetPromptRequestSchema, McpError } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { EXPERIMENTS_DIR } from "../../config";
import { APP_MAP_KEY } from "../../types/screen-map";
import { CLI_VERSION } from "../../version";
import {
  completeExperimentRemote,
  continueExperiment,
  createExperiment,
  dashboardHealth,
  experimentsPageUrl,
  getExperiment,
  getExperimentScreens,
  getExperimentStats,
  listExperiments,
  METRIC_DIRECTIONS,
  patchExperiment,
  pauseExperiment,
  resetExperimentEvents,
  setRollout,
  termsAcceptStep,
  termsNotAccepted,
} from "../domain/dashboard";
import { fetchTermsStatus } from "../../mcp/publish";
import { carryOverMetricFields } from "../domain/metric-defs";
import { STAT_RANGES } from "../domain/stat-params";
import { METRIC_TYPES } from "../domain/metric-types";
import { METRIC_NAME_PATTERN, METRIC_NAME_RULE } from "../domain/validate";
import { VARIANT_LETTERS_RULE, variantLettersProblem } from "../domain/variant-letters";
import {
  EXPERIMENT_DESCRIPTION_MAX_LENGTH,
  EXPERIMENT_NAME_MAX_LENGTH,
  VARIANT_LABEL_MAX_LENGTH,
  experimentIdentityProblem,
  resolveKeyAndName,
  validateDescription,
  validateExperimentName,
} from "../domain/experiment-name";
import { MCP_PROMPTS } from "./prompts";
import { DEV_DATA_CONFIRMED } from "./prompts/shared";
import {
  handleCaptureScreens,
  handleConcludeExperiment,
  handlePlanScreenCapture,
  handlePublishScreenMap,
  handleRunDoctor,
  handleScaffoldExperiment,
  handleMockExperiment,
  bindingAuth,
  requireConfig,
  wrapTool,
  type McpBinding,
} from "./handlers";

export const MCP_TOOL_NAMES = [
  "scaffold_experiment",
  "run_doctor",
  "conclude_experiment",
  "health",
  "get_workflow_guide",
  "list_experiments",
  "get_experiment",
  "get_experiment_stats",
  "create_experiment",
  "update_experiment",
  "pause_experiment",
  "continue_experiment",
  "set_rollout",
  "complete_experiment_remote",
  "reset_experiment_events",
  "mock_experiment",
  "get_capture_status",
  "plan_screen_capture",
  "capture_screens",
  "publish_screen_map",
  "get_experiment_screens",
] as const;

/** The server's instructions, with every command spelled as `cli`, the prefix from `resolveCliCommand`. */
export function mcpInstructions(cli: string): string {
  return `Detour Experiments — A/B testing and feature flags for Expo & React Native.

This stdio MCP server is bound to one app's detour-experiments.config.json (\`${cli} mcp --config <path>\`, which \`${cli} init\` writes into the editor's MCP config). It owns repository files and dashboard state (via REST). It does not spawn \`detour-experiments …\` and does not use an LLM. Every filesystem tool returns exactly what the matching CLI command prints with --json.

How Detour Experiments sees an app: detour-experiments.config.json points at a registry (\`export default defineRegistry([...])\`), the registry lists declarations (\`defineExperiment\` / \`defineFlag\`, every field a literal), and a component experiment is one committed file beside its variants: the component's code moves into Header.A.tsx, Header.B.tsx, … and Header.tsx is the experiment file, which holds the declaration and renders the assigned variant. Every \`import "./Header"\` keeps resolving to it, with no configuration.

Filesystem tools:
- scaffold_experiment — declare an experiment (with a component: variant files and the experiment file; without: code-level) or a flag, add it to the registry, create the dashboard record (CLI: ${cli} new experiment|flag)
- run_doctor — check the config, registry, experiment files, provider and setup (reports; never edits) (CLI: ${cli} doctor)
- conclude_experiment — restore the winner as the component, delete the experiment's own files, remove its registry entry, and report every leftover reference (CLI: ${cli} conclude)
- mock_experiment — synthetic dev-tagged events for a preview (CLI: ${cli} mock)

Dashboard tools (REST; the App's CLI Key from \`${cli} login\`, or DETOUR_CLI_KEY):
- list_experiments / get_experiment / get_experiment_stats
- create_experiment — dashboard record only; to declare in code use scaffold_experiment
- update_experiment / pause_experiment / continue_experiment / set_rollout / complete_experiment_remote / reset_experiment_events

Screen capture tools (visual screen graph):
- get_capture_status — has this App's Organization accepted the Experiments terms, which uploads need
- plan_screen_capture — which screens will be shot, the deep link for each, and any blockers
- capture_screens — checks prerequisites and returns the CLI command to run
- publish_screen_map — upload the staged screenshots and commit the map for a captured key
- get_experiment_screens — read the captured graph back from the dashboard
Each takes app: true in place of a key, for a map of every screen of the App (CLI: ${cli} capture --app): one
screenshot per route, published even when some screens could not be reached.
This server CANNOT drive a simulator. Screenshots are taken by '${cli} capture <Key>' against a
booted device. Plan here, then run '${cli} capture <Key> --yes' yourself when your shell is on the
machine with the booted device, the Experiments terms are accepted, ${DEV_DATA_CONFIRMED}
and every dynamic route in the plan has its values in routeParams (the returned
command carries them as --param flags), or hand the command to the developer; never
report screens as captured unless a tool or command result said so. Capture requires an
Expo Router project, a development build running on a booted device, a scheme in app.json / app.config.*,
and the Experiments terms accepted by an owner or admin in the dashboard's Experiments tab (only a person can accept them).
The CLI drives the device with Argent when it is installed: it taps the iOS "Open in <app>?" deep-link alert,
detects sign-in screens and places event boxes. Without it the CLI falls back to xcrun simctl or adb and the
developer taps that alert by hand. Recommend installing Argent (npx @swmansion/argent@latest init -y); in Claude
Desktop, the Code tab's iOS Simulator pane shows the device. If you have a tool that controls the simulator, you
may watch the device while capture runs and tap Open on that alert.

The CLI and this server leave code edits to you: the tools create files and report on existing code, and the prompts (new-experiment, conclude-experiment, setup-experiments, capture-screens) say what to change.

Workflow:
1. Setup once per app: prompt \`setup-experiments\` adds <DetourExperimentsProvider> at the app root, with the registry and the App's config, which is all that flags and every kind of experiment need. Verify with run_doctor.
2. scaffold_experiment with name, description, component and metric. The component's file, <Component>.tsx, is now the experiment file; the component's code is in the variants.
3. Implement B in <Component>.B.tsx; log the same metrics in every variant: const { logOutcome } = useExperiment(<Declaration>).
4. run_doctor.
5. New experiments register at a 0% rollout: no End User is enrolled and everyone gets A. After the developer ships a build with the experiment: set_rollout. The rollout is the share of End Users enrolled, and the enrolled are split evenly over every variant, A included, unless update_experiment variantWeights set another split: 100 puts everyone in the test, not on B. To give one variant to everyone, conclude with it as the winner. The statistical plan locks at the first production exposure; set it on scaffold. An app decides its variants and flags once per launch, so any dashboard change (rollout, pause, winner, a flag's value) reaches a device one cold start after the device fetches it, never mid-session (an app that sets refreshTimeoutMs on the provider waits for the fetch at launch, so it applies at the very next cold start): to see it in development, reload the app, and once more if the first reload still shows the old value.
6. get_experiment_stats (production only; after mock, pass includeDev: true and range: "all" — never conclude from dev data).
7. conclude_experiment, then clean up every reported leftover (prompt conclude-experiment).

Missing inputs (experiment name, component path, metric, which experiment to act on) are free-form. Ask in plain chat and suggest a default. Do not call host structured-question / elicitation tools unless the developer must pick among 2–4 genuinely distinct labeled options. Those tools reject questions with fewer than 2 options and cannot collect free-form strings. If you have one recommended path, state it and continue.`;
}

type RegisteredPrompt = {
  enabled: boolean;
  argsSchema?: object;
  callback: (args: unknown, extra: unknown) => unknown;
};

function patchPromptGetArgumentDefaults(server: McpServer) {
  const internal = server as unknown as {
    _registeredPrompts: Record<string, RegisteredPrompt>;
    server: {
      setRequestHandler: (
        schema: unknown,
        handler: (
          request: {
            params: { name: string; arguments?: Record<string, string> };
          },
          extra: unknown
        ) => unknown
      ) => void;
    };
  };

  internal.server.setRequestHandler(
    GetPromptRequestSchema,
    async (request, extra) => {
      const prompt = internal._registeredPrompts[request.params.name];
      if (!prompt) {
        throw new McpError(
          ErrorCode.InvalidParams,
          `Prompt "${request.params.name}" not found`
        );
      }
      const rawArgs = request.params.arguments ?? {};
      if (prompt.argsSchema) {
        const schema = normalizeObjectSchema(
          prompt.argsSchema as Parameters<typeof normalizeObjectSchema>[0]
        );
        if (schema) {
          const parsed = await safeParseAsync(schema, rawArgs);
          if (!parsed.success) {
            throw new McpError(
              ErrorCode.InvalidParams,
              `Invalid arguments for prompt "${request.params.name}": ${getParseErrorMessage(parsed.error)}`
            );
          }
        }
      }
      return prompt.callback(rawArgs, extra);
    }
  );
}

const metricTypeEnum = z.enum(METRIC_TYPES);

const neighboursSchema = z
  .boolean()
  .optional()
  .describe(
    "false: plan and capture only the screens under test, without the screens one hop away (the CLI's --no-neighbours). Default true"
  );

const appSchema = z
  .boolean()
  .optional()
  .describe(
    "true: every screen of the App instead of one key's (the CLI's --app), one screenshot per route with each experiment at A and each flag at its default. Leave the key out"
  );

/** Any single upper-case letter, not only A or B, so A/B/n experiments can be concluded. */
const variantLetterSchema = z
  .string()
  .regex(/^[A-Z]$/, "Variant must be a single upper-case letter (e.g. A, B, C)");

/** A metric is the name of the App Event its outcomes are logged as. */
const metricNameSchema = z
  .string()
  .regex(METRIC_NAME_PATTERN, METRIC_NAME_RULE);

const metricDirectionEnum = z.enum(METRIC_DIRECTIONS);

const statParamSchema = {
  targetMde: z
    .number()
    .min(STAT_RANGES.targetMde.min)
    .max(STAT_RANGES.targetMde.max)
    .describe("Minimum detectable effect, as a relative lift (default 0.05)"),
  alpha: z
    .number()
    .min(STAT_RANGES.alpha.min)
    .max(STAT_RANGES.alpha.max)
    .describe("Two-sided significance level (default 0.05)"),
  power: z
    .number()
    .min(STAT_RANGES.power.min)
    .max(STAT_RANGES.power.max)
    .describe("Statistical power (default 0.8)"),
  requiredSampleSize: z
    .number()
    .int()
    .min(STAT_RANGES.requiredSampleSize.min)
    .describe("Override the computed total sample size across all arms"),
  guardrailMetrics: z
    .array(z.object({ name: metricNameSchema, direction: metricDirectionEnum }))
    .describe(
      'Metrics that must not get worse, each with the way it gets better, e.g. [{ name: "crash", direction: "decrease" }]. A guardrail that is also one of the metrics is flagged there instead (isGuardrail with a direction). Pass guardrails only when the developer asks for them.'
    ),
} as const;

const metricDirectionSchema = metricDirectionEnum
  .optional()
  .describe("Which way the primary metric gets better: increase (default) or decrease");

/**
 * Confirms changing a locked statistical plan. Only for a change the developer
 * explicitly asked for on an experiment that already has real users.
 */
const unlockStatsSchema = z
  .boolean()
  .optional()
  .describe(
    "Set true only when the developer explicitly asked to change the statistical plan (targetMde, alpha, power, requiredSampleSize, guardrails, or the primary metric) of an experiment that already has production traffic. Without it such a change fails with code \"conflict\" and details.lock \"stat_params\"."
  );

/** The five pre-registered statistical parameters, all optional. */
const optionalStatParams = {
  targetMde: statParamSchema.targetMde.optional(),
  alpha: statParamSchema.alpha.optional(),
  power: statParamSchema.power.optional(),
  requiredSampleSize: statParamSchema.requiredSampleSize.optional(),
  guardrailMetrics: statParamSchema.guardrailMetrics.optional(),
};

/** The human name; see `resolveKeyAndName` for how the key follows from it. */
const experimentNameSchema = z
  .string()
  .describe(
    `Human-readable name, at most ${EXPERIMENT_NAME_MAX_LENGTH} characters (e.g. "Header promo banner"). The key is derived from it (HeaderPromoBanner) unless key is passed; a name with no spaces that is already key-shaped is used as the key verbatim.`
  );

const experimentKeySchema = z
  .string()
  .describe(
    "Key used in code (it names the declaration) and in bucketing: a letter, then letters, digits, - or _, at most 64 (e.g. HeaderPromoBanner). It never changes once created. Omit to derive it from name."
  );

const descriptionSchema = z
  .string()
  .max(EXPERIMENT_DESCRIPTION_MAX_LENGTH)
  .describe(
    `One plain-language sentence, at most ${EXPERIMENT_DESCRIPTION_MAX_LENGTH} characters: what changes in B and which event it should move (e.g. "Shows a 'Get it today' badge on the product page to lift purchases.")`
  );

/** Throws the way `detour new` rejects a bad name or key. */
function resolveIdentityOrThrow(input: { name?: string | undefined; key?: string | undefined }) {
  const identity = resolveKeyAndName(input);
  const problem = experimentIdentityProblem(identity);
  if (problem) throw new Error(problem);
  return identity;
}

function checkDescription(description: string | undefined): void {
  if (description === undefined) return;
  const problem = validateDescription(description);
  if (problem) throw new Error(`Invalid description: ${problem}`);
}

function checkVariants(variants: string[] | undefined): void {
  if (variants === undefined) return;
  const problem = variantLettersProblem(variants);
  if (problem) throw new Error(problem);
}

const METRIC_SHORTHAND_FIELDS = ["metric", "metricType", "metricDirection", "denominatorMetric", "funnelSteps"] as const;

/** Refuses a shorthand metric field beside `metricsConfig`: the dashboard would drop it. */
function checkMetricFields(
  args: { metricsConfig?: unknown } & Partial<Record<(typeof METRIC_SHORTHAND_FIELDS)[number], unknown>>
): void {
  if (args.metricsConfig === undefined) return;
  const mixed = METRIC_SHORTHAND_FIELDS.filter((field) => args[field] !== undefined);
  if (mixed.length === 0) return;
  throw new Error(
    `metricsConfig lists every metric whole, so ${mixed.join(", ")} beside it would be dropped. ` +
      "Put the value in the metric's metricsConfig entry (type, direction, denominator, funnelSteps), or send no metricsConfig."
  );
}

const metricsConfigDescription =
  "Every metric, each entry whole. Not together with metric, metricType, metricDirection, denominatorMetric or funnelSteps, which describe the primary metric alone";

const variantsDescription = `Variant letters, ${VARIANT_LETTERS_RULE} (e.g. ["A", "B", "C"])`;

const metricDefSchema = z.object({
  name: metricNameSchema.describe("The App Event logged for it, via logOutcome, or via DetourAnalytics.logEvent with { isDev: __DEV__ } in its data"),
  type: metricTypeEnum.optional().describe("Statistical metric model"),
  label: z.string().optional().describe("Human-readable display label"),
  isPrimary: z.boolean().optional(),
  isGuardrail: z
    .boolean()
    .optional()
    .describe("Also a guardrail: it must not get worse. Needs a direction, and is never the primary metric. Set it only when the developer asks for a guardrail"),
  direction: metricDirectionEnum
    .optional()
    .describe("The way it gets better. Required with isGuardrail; increase by default for the primary metric"),
  denominator: metricNameSchema.optional().describe("Denominator metric for ratio models"),
  funnelSteps: z
    .array(z.string())
    .optional()
    .describe("Ordered step names for funnel models"),
});

/**
 * `create_experiment` always sends the key, so a dashboard older than names still creates it.
 * `update_experiment` defaults each metric's model, which the dashboard requires.
 */
export function createMcpServer(binding: McpBinding): McpServer {
  const auth = () => bindingAuth(binding);
  /** The bound config, or the error explaining how to bind one. */
  const config = () => requireConfig(binding);
  const cli = binding.cli;

  const server = new McpServer(
    {
      name: "detour-experiments",
      version: CLI_VERSION,
    },
    {
      instructions: mcpInstructions(cli),
    }
  );

  server.registerTool(
    "scaffold_experiment",
    {
      description:
        `Declare an experiment or a flag in code, add it to the registry, and create its dashboard record. kind "experiment" (default) with component: the component's code moves into one variant file per arm (A/B, or A/B/C/... via variants), and <Base>.tsx becomes the experiment file, which declares the experiment and renders the assigned variant. kind "experiment" without component: a code-level experiment, declared in dir (default the registry's folder), used through useExperiment. kind "flag": a flag declared in dir, with variants A and B (A is the flag off) or more via variants; read with useFeatureFlag, which returns enabled (variant !== "A"), variant and payload. Its dashboard record starts where defaultVariant says: off for A, everyone on that variant otherwise. Experiments register at a 0% rollout (no End User is enrolled, everyone sees A); once the developer has shipped a build with the experiment, enroll End Users with set_rollout: the enrolled are split evenly over every variant, A included. Pre-register the statistical parameters the developer has in mind (targetMde, alpha, power, requiredSampleSize; guardrailMetrics only when the developer asks for guardrails) in THIS call: they lock at the first production exposure, and changing them later needs unlockStats. Give it a human-readable name (at most 60 characters) and a one-sentence description (at most 160); the key is derived from the name ("Header promo banner" → HeaderPromoBanner) unless key is passed, and it never changes. When the registry is not in the canonical shape, the result's registry.instructions say what to add. Returns what ${cli} new experiment|flag --yes --json prints.`,
      inputSchema: {
        kind: z.enum(["experiment", "flag"]).optional().describe("experiment (default) or flag"),
        name: experimentNameSchema.optional(),
        key: experimentKeySchema.optional(),
        description: descriptionSchema.optional(),
        variantLabels: z
          .record(z.string(), z.string().max(VARIANT_LABEL_MAX_LENGTH))
          .optional()
          .describe(
            `Short display label per variant letter, at most ${VARIANT_LABEL_MAX_LENGTH} characters each (e.g. { "A": "Buy now", "B": "Get it today" })`
          ),
        component: z
          .string()
          .optional()
          .describe("Component to split into variants, relative to the app's detour-experiments.config.json (e.g. src/components/Header.tsx). Omit for a code-level experiment or a flag."),
        dir: z
          .string()
          .optional()
          .describe("Where to declare a code-level experiment or a flag, relative to the app's detour-experiments.config.json (default: the registry's folder)"),
        variants: z
          .array(z.string())
          .optional()
          .describe(`${variantsDescription}. Defaults to ["A", "B"].`),
        metric: metricNameSchema
          .optional()
          .describe("Primary metric event key (experiments: required unless metrics is provided)"),
        metricType: metricTypeEnum.optional().describe("Primary metric model (default conversion)"),
        direction: metricDirectionSchema,
        denominator: metricNameSchema.optional().describe("Denominator metric when metricType is ratio"),
        funnelSteps: z.array(z.string()).optional().describe("Funnel step names when metricType is funnel"),
        metrics: z.array(metricDefSchema).optional().describe("Full multi-metric configuration"),
        defaultVariant: variantLetterSchema
          .optional()
          .describe('Flags: the variant the hook returns before remote config arrives, one of variants (default "A", the flag off)'),
        ...optionalStatParams,
        force: z.boolean().optional().describe("Overwrite existing variant files beside the component"),
        onExisting: z
          .enum(["fail", "overwrite"])
          .optional()
          .describe("Dashboard conflict behavior if the key already exists"),
      },
    },
    async (args) =>
      wrapTool(() =>
        handleScaffoldExperiment(config(), {
          ...args,
          ...(args.metrics
            ? {
                metrics: args.metrics.map((m) => ({
                  name: m.name,
                  ...(m.type ? { type: m.type } : {}),
                  ...(m.label ? { label: m.label } : {}),
                  ...(m.isGuardrail !== undefined ? { isGuardrail: m.isGuardrail } : {}),
                  ...(m.direction ? { direction: m.direction } : {}),
                  ...(m.denominator ? { denominator: m.denominator } : {}),
                  ...(m.funnelSteps ? { funnelSteps: m.funnelSteps } : {}),
                })),
              }
            : {}),
        } as Parameters<typeof handleScaffoldExperiment>[1])
      )
  );

  server.registerTool(
    "run_doctor",
    {
      description:
        `Check the config, registry, experiment files, provider and setup, and compare declarations with the dashboard. A CLI Key the dashboard rejects is one error, dashboard-auth, in place of that comparison: the developer has to run ${cli} login. Equivalent to ${cli} doctor --json. Reports only: apply the fixes it lists yourself.`,
      inputSchema: {
        experimentKey: z.string().optional().describe("Limit diagnosis to one experiment key"),
        offline: z.boolean().optional().describe("Skip dashboard and network checks"),
      },
    },
    async (args) =>
      wrapTool(() =>
        handleRunDoctor(config(), {
          ...(args.experimentKey ? { experimentKey: args.experimentKey } : {}),
          ...(args.offline !== undefined ? { offline: args.offline } : {}),
        })
      )
  );

  server.registerTool(
    "conclude_experiment",
    {
      description:
        `Conclude an experiment: restore the winning variant as the component, in place of the experiment file (with a concluded-experiment docblock), delete the variant files, remove its registry entry, and mark the dashboard completed. Every other reference to the declaration — in this app and in every other app whose detour-experiments.config.json is in the repo — is found before anything is deleted and returned as cleanup.leftovers, with cleanup.nextSteps: clean those up yourself. The leftovers include the code that depends on the declaration in those files: uses of the functions destructured from its hook (logOutcome(...), logExposure()), triggerAnchorProps(...) for its metrics, and the package import once nothing else uses it. Code added outside the variant files for the losing variants, such as a prop on a shared component, is not detected: find and remove it yourself. Refuses while the statistical decision is keep_running unless override is set, and after a failed sample ratio check (decision srm) unless force is set. An item already concluded on the dashboard with a winner (get_experiment: status completed) is removed from the code with that winner, past both refusals: leave out winner. Returns what ${cli} conclude <Key> --winner <letter> --yes --json prints.`,
      inputSchema: {
        experimentKey: z.string().describe("Experiment key to conclude"),
        winner: variantLetterSchema
          .optional()
          .describe(
            "Winning variant letter (e.g. A, B, C). Required unless the dashboard has concluded the item, whose winner is then used; a different one needs force"
          ),
        keepLoser: z
          .boolean()
          .optional()
          .describe("Change no file: mark the dashboard and return the manual steps"),
        override: z
          .boolean()
          .optional()
          .describe("Conclude despite a keep_running decision; only when the developer explicitly said so"),
        force: z
          .boolean()
          .optional()
          .describe(
            "Conclude despite a failed sample ratio check (decision srm: the recorded split doesn't match the traffic setting), or with a winner other than the one the dashboard concluded with; only when the developer explicitly said so"
          ),
      },
    },
    async (args) =>
      wrapTool(() =>
        handleConcludeExperiment(config(), {
          experimentKey: args.experimentKey,
          ...(args.winner ? { winner: args.winner } : {}),
          ...(args.keepLoser !== undefined ? { keepLoser: args.keepLoser } : {}),
          ...(args.override !== undefined ? { override: args.override } : {}),
          ...(args.force !== undefined ? { force: args.force } : {}),
        })
      )
  );

  server.registerTool(
    "health",
    {
      description: "Quick dashboard health check with experiment counts",
      inputSchema: {},
    },
    async () => wrapTool(() => dashboardHealth(auth()))
  );

  server.registerTool(
    "get_workflow_guide",
    {
      description:
        "Retrieve canonical step-by-step instructions, CLI recipes, and best practices for common tasks (e.g., creating experiments, concluding, debugging, mocking).",
      inputSchema: {
        goal: z
          .enum(["new-experiment", "conclude-experiment", "setup-experiments", "capture-screens"])
          .describe("The specific workflow task you want guidance on"),
        component: z.string().optional(),
        name: z.string().optional().describe("Human-readable experiment name"),
        key: z.string().optional().describe("Experiment key, when the developer chose one"),
        metric: z.string().optional(),
        metricType: metricTypeEnum.optional(),
        winner: variantLetterSchema.optional(),
      },
    },
    async (args) =>
      wrapTool(() => {
        const promptDef = MCP_PROMPTS[args.goal as keyof typeof MCP_PROMPTS];
        if (!promptDef) {
          throw new Error(`Unknown workflow goal "${args.goal}"`);
        }
        const result = promptDef.build(args as never, cli);
        return result.messages.map((m) => m.content.text).join("\n\n---\n\n");
      })
  );

  server.registerTool(
    "list_experiments",
    {
      description:
        "List all registered experiments and flags with current status, rollout %, metrics, and sample sizes",
      inputSchema: {},
    },
    async () =>
      wrapTool(async () => {
        const experiments = await listExperiments(auth());
        return { data: experiments };
      })
  );

  server.registerTool(
    "get_experiment",
    {
      description:
        "Get metadata for a single experiment or flag by key (status, rollout, metrics config, statistical parameters)",
      inputSchema: {
        key: z.string().describe("PascalCase experiment key (e.g. PromoBanner)"),
      },
    },
    async ({ key }) =>
      wrapTool(async () => {
        const experiment = await getExperiment(key, auth());
        return { data: experiment };
      })
  );

  server.registerTool(
    "get_experiment_stats",
    {
      description:
        `Get statistical telemetry and decision evaluation. The numbers are per variant: variants.<LETTER> has each arm's exposures, converters and conversionRate; treatments.<LETTER> compares every arm but A with A (lift, confidenceInterval, pValue, sequentialPValue, decision, decisionReason, guardrails). The top-level decision combines the treatments' (ship_<letter> names the arm to ship; ship_a keeps the control). decision srm means the sample ratio check failed (sampleRatio has the expected and recorded split): the results can't be trusted, so report that instead of a winner. Default is production events only — mock (\`${cli} mock\`), simulator, and override events are excluded. After mock or when inspecting local/dev traffic you MUST pass includeDev: true (and range: "all" if events span multiple days) or exposures will be 0 even though upload succeeded. includeDev results are a preview; do not conclude or ship from them.`,
      inputSchema: {
        key: z.string().describe("PascalCase experiment key (e.g. PromoBanner)"),
        metric: z.string().optional().describe("Specific metric name (defaults to primary)"),
        range: z.enum(["24h", "7d", "30d", "90d", "all"]).optional(),
        channel: z.string().optional(),
        includeDev: z
          .boolean()
          .optional()
          .describe(
            `Include mock/simulator/override events (source: mock|devOverride, or isDev: true). Default false = prod-only. Required after ${cli} mock; otherwise the query looks empty. Do not use includeDev=true results to conclude an experiment.`
          ),
      },
    },
    async ({ key, metric, range, channel, includeDev }) =>
      wrapTool(async () => {
        const stats = await getExperimentStats(key, auth(), {
          ...(metric ? { metric } : {}),
          ...(range ? { range } : {}),
          ...(channel ? { channel } : {}),
          ...(includeDev !== undefined ? { includeDev } : {}),
        });
        return { data: stats };
      })
  );

  server.registerTool(
    "mock_experiment",
    {
      description:
        "Populate an experiment with realistic synthetic events (conversion, funnel, mean, ratio, retention) to preview dashboard charts and verify data models. Supports all declared variants (A/B, A/B/C, etc.). Devices are spread over platforms, app and OS versions, locales and channels. Works at any rollout and while the item is paused: every device in the item's audience is enrolled, as at a 100% rollout, and split as the dashboard has it, or equally across the variants when all the weight is on A. Refused only for a concluded item. Mock exposures and outcomes are tagged as dev traffic and excluded from default production stats.",
      inputSchema: {
        key: z.string().describe("Experiment identifier/key to populate (e.g. HomeScreenLayout)"),
        type: metricTypeEnum
          .optional()
          .describe("Simulation statistical model; count simulates a conversion (default: matches experiment's metricType or conversion)"),
        variants: z
          .array(z.string())
          .optional()
          .describe("Variant letters to simulate (e.g. ['A', 'B', 'C']). Defaults to auto-detecting all arms."),
        weights: z
          .record(z.string(), z.number())
          .optional()
          .describe(
            "Weights that split the enrolled devices, in place of the item's own split (e.g. { A: 33, B: 33, C: 34 }). Omit to follow the split set on the dashboard, which is what keeps its split check passing."
          ),
        users: z
          .number()
          .int()
          .positive()
          .optional()
          .describe("Number of synthetic users to simulate (default: 100)"),
        days: z
          .number()
          .int()
          .positive()
          .max(7)
          .optional()
          .describe("Number of days to span events over (default: 7, max: 7)"),
        events: z
          .number()
          .int()
          .positive()
          .optional()
          .describe("Target maximum outcome events"),
        metric: z.string().optional().describe("Primary metric event key"),
        denom: z.string().optional().describe("Denominator metric key (for ratio model)"),
        rates: z
          .record(z.string(), z.number())
          .optional()
          .describe("Conversion / click rates per variant letter (e.g. { A: 0.16, B: 0.23, C: 0.20 })"),
        means: z
          .record(z.string(), z.number())
          .optional()
          .describe("Mean numeric values per variant letter (e.g. { A: 24.5, B: 34.2, C: 28.0 })"),
        stds: z
          .record(z.string(), z.number())
          .optional()
          .describe("Standard deviations per variant letter (e.g. { A: 8.0, B: 10.5, C: 9.0 })"),
        rateA: z.number().optional().describe("Rate for Variant A"),
        rateB: z.number().optional().describe("Rate for Variant B"),
        rateC: z.number().optional().describe("Rate for Variant C"),
        meanA: z.number().optional().describe("Mean value for Variant A"),
        meanB: z.number().optional().describe("Mean value for Variant B"),
        meanC: z.number().optional().describe("Mean value for Variant C"),
        stdA: z.number().optional().describe("Std dev for Variant A"),
        stdB: z.number().optional().describe("Std dev for Variant B"),
        stdC: z.number().optional().describe("Std dev for Variant C"),
        split: z
          .number()
          .min(0)
          .max(1)
          .optional()
          .describe("Variant A's share of the enrolled devices of an A/B item, 0 to 1 (default: the split set on the dashboard)"),
        funnelSteps: z.array(z.string()).optional().describe("Step names for funnel model"),
        milestones: z.array(z.number()).optional().describe("Retention milestone days"),
      },
    },
    async (args) =>
      wrapTool(async () => {
        return handleMockExperiment(config(), args);
      })
  );

  server.registerTool(
    "create_experiment",
    {
      description:
        `DASHBOARD METADATA RECORD ONLY. Creates or updates an experiment or flag record on the remote dashboard. Pass a human-readable name (the key is derived from it unless key is passed) and a one-sentence description. Experiments and flags both start at a 0% rollout: no End User is enrolled and everyone gets A, so a flag starts off. Do not pass rolloutPercent unless the developer asked to start live traffic — raise it later with set_rollout. WARNING: this tool does NOT create, edit, or scaffold local variant files on disk. To scaffold an A/B test in your codebase, use scaffold_experiment (or CLI '${cli} new experiment'). Use ifExists to specify conflict behavior ('update' patches metadata preserving telemetry; 'overwrite' recreates record from scratch and DELETES all collected telemetry). With 'update', the statistical plan of an experiment that already has production traffic is locked just as in update_experiment; pass unlockStats only if the developer asked to change it.`,
      inputSchema: {
        name: experimentNameSchema.optional(),
        key: experimentKeySchema
          .optional()
          .describe(
            "Unique experiment or flag key used in code (a letter, then letters, digits, - or _, at most 64). Omit to derive it from name; pass name, key, or both."
          ),
        ifExists: z.enum(["fail", "update", "overwrite"]).optional(),
        description: descriptionSchema.optional(),
        kind: z.enum(["experiment", "flag"]).optional(),
        metric: metricNameSchema.optional(),
        metricType: metricTypeEnum.optional(),
        metricDirection: metricDirectionSchema,
        denominatorMetric: metricNameSchema.optional(),
        funnelSteps: z.array(z.string()).optional(),
        metricsConfig: z.array(metricDefSchema).optional().describe(metricsConfigDescription),
        ...optionalStatParams,
        unlockStats: unlockStatsSchema,
        rolloutPercent: z
          .number()
          .min(0)
          .max(100)
          .optional()
          .describe(
            "Percent of End Users enrolled; the rest get A. The enrolled are split by variantWeights, or evenly without them: an experiment over every variant, A included, and a flag over every variant but A, so a flag's rollout is the share with it on. Omit it for a new experiment or flag: both start at 0."
          ),
        variants: z
          .array(z.string())
          .optional()
          .describe(`${variantsDescription}. Defaults to ["A", "B"].`),
        variantWeights: z
          .record(z.string(), z.number())
          .optional()
          .describe("How the enrolled are split: a weight per variant letter, A included (e.g. { A: 50, B: 25, C: 25 }). Omit it for the even split."),
        paths: z
          .record(z.string(), z.string())
          .optional()
          .describe("Variant letter → screen file, for every arm (A, B, C, …), plus entry"),
      },
    },
    async (args) =>
      wrapTool(async () => {
        const identity = resolveIdentityOrThrow({ name: args.name, key: args.key });
        checkDescription(args.description);
        checkVariants(args.variants);
        checkMetricFields(args);
        const result = await createExperiment(
          {
            key: identity.key,
            ...(identity.name ? { name: identity.name } : {}),
            ...(args.description ? { description: args.description.trim() } : {}),
            ...(args.kind ? { kind: args.kind } : {}),
            ...(args.metric ? { metric: args.metric } : {}),
            ...(args.metricType ? { metricType: args.metricType } : {}),
            ...(args.metricDirection ? { metricDirection: args.metricDirection } : {}),
            ...(args.denominatorMetric
              ? { denominatorMetric: args.denominatorMetric }
              : {}),
            ...(args.funnelSteps ? { funnelSteps: args.funnelSteps } : {}),
            ...(args.metricsConfig
              ? {
                  metricsConfig: args.metricsConfig.map((m) => ({
                    name: m.name,
                    type: m.type || "conversion",
                    ...(m.label ? { label: m.label } : {}),
                    ...(m.isPrimary !== undefined ? { isPrimary: m.isPrimary } : {}),
                    ...(m.isGuardrail !== undefined
                      ? { isGuardrail: m.isGuardrail }
                      : {}),
                    ...(m.direction ? { direction: m.direction } : {}),
                    ...(m.denominator ? { denominator: m.denominator } : {}),
                    ...(m.funnelSteps ? { funnelSteps: m.funnelSteps } : {}),
                  })),
                }
              : {}),
            ...(args.targetMde !== undefined ? { targetMde: args.targetMde } : {}),
            ...(args.alpha !== undefined ? { alpha: args.alpha } : {}),
            ...(args.power !== undefined ? { power: args.power } : {}),
            ...(args.requiredSampleSize !== undefined
              ? { requiredSampleSize: args.requiredSampleSize }
              : {}),
            ...(args.guardrailMetrics ? { guardrailMetrics: args.guardrailMetrics } : {}),
            ...(args.unlockStats ? { unlockStats: true } : {}),
            ...(args.rolloutPercent !== undefined
              ? { rolloutPercent: args.rolloutPercent }
              : {}),
            ...(args.variants ? { variants: args.variants } : {}),
            ...(args.variantWeights ? { variantWeights: args.variantWeights } : {}),
            ...(args.paths ? { paths: args.paths } : {}),
          },
          auth(),
          { ifExists: args.ifExists ?? "update" }
        );
        return {
          data: result.experiment,
          ...(result.existed !== undefined ? { existed: result.existed } : {}),
        };
      })
  );

  server.registerTool(
    "update_experiment",
    {
      description:
        "Update experiment settings, metrics, models, statistical parameters, funnel steps, rollout percentage or variant weights on the remote dashboard. Does not modify local files. rolloutPercent and variantWeights are two separate settings: the share of End Users enrolled, and how the enrolled are split. Once an experiment has production (non-dev) traffic its statistical plan is locked: targetMde, alpha, power, requiredSampleSize, the guardrails, the primary metric's definition, and which variants are compared with A (adding or dropping one through variants or variantWeights; reweighting and all weight on A stay free). A change to any of them fails with code \"conflict\" and details.lock \"stat_params\" unless unlockStats is true; ask the developer before setting it. A metricsConfig entry that leaves out isGuardrail, direction, label, denominator or funnelSteps keeps the stored value for that metric, except isGuardrail when guardrailMetrics is also passed: then guardrailMetrics alone sets the guardrails.",
      inputSchema: {
        key: z.string().describe("The experiment's key; it never changes"),
        name: z
          .string()
          .optional()
          .describe(`New human-readable name, at most ${EXPERIMENT_NAME_MAX_LENGTH} characters. Renaming keeps the key.`),
        description: descriptionSchema.optional(),
        metric: metricNameSchema.optional(),
        metricType: metricTypeEnum.optional(),
        metricDirection: metricDirectionSchema,
        denominatorMetric: metricNameSchema.optional(),
        funnelSteps: z.array(z.string()).optional(),
        metricsConfig: z.array(metricDefSchema).optional().describe(metricsConfigDescription),
        ...optionalStatParams,
        unlockStats: unlockStatsSchema,
        rolloutPercent: z
          .number()
          .min(0)
          .max(100)
          .optional()
          .describe("Percent of End Users enrolled; the rest get A. It leaves the split of the enrolled as it is."),
        variants: z
          .array(z.string())
          .optional()
          .describe(
            `${variantsDescription}. Removing one is refused while variantLabels, payloads or variantWeights still name it: send those without it in the same call, or run ${cli} update <key> --sync-variants.`
          ),
        variantWeights: z
          .record(z.string(), z.number())
          .nullable()
          .optional()
          .describe(
            "How the enrolled are split: a weight per variant letter, A included (e.g. { A: 50, B: 25, C: 25 }). It leaves the rollout as it is. null clears the weights, back to the even split: an experiment's over every variant, a flag's over every variant but A."
          ),
        variantLabels: z
          .record(z.string(), z.string())
          .optional()
          .describe('Display labels by variant letter (e.g. { B: "Get it today" }); replaces the stored labels'),
        paths: z.record(z.string(), z.string()).optional(),
      },
    },
    async (args) =>
      wrapTool(async () => {
        const { key, metricsConfig, ...rest } = args;
        if (rest.name !== undefined) {
          const problem = validateExperimentName(rest.name);
          if (problem) throw new Error(`Invalid name "${rest.name}": ${problem}`);
          rest.name = rest.name.trim();
        }
        checkDescription(rest.description);
        checkVariants(rest.variants);
        checkMetricFields(args);
        const patch: { key: string } & Record<string, unknown> = { key };
        for (const [k, v] of Object.entries(rest)) {
          if (v !== undefined) patch[k] = v;
        }
        if (metricsConfig) {
          const stored = await getExperiment(key, auth());
          patch["metricsConfig"] = carryOverMetricFields(
            metricsConfig.map((m) => ({ ...m, type: m.type || "conversion" })),
            stored.metricsConfig,
            { keepGuardrails: args.guardrailMetrics === undefined }
          );
        }
        const experiment = await patchExperiment(patch, auth());
        return { data: experiment };
      })
  );

  server.registerTool(
    "pause_experiment",
    {
      description:
        "Remote dashboard control: pause experiment to serve variant A to 100% of users without modifying local files. A device applies this one cold start after it fetches it, never mid-session. To resume, call continue_experiment. Refuses a concluded experiment: only the Dashboard reopens one.",
      inputSchema: {
        key: z.string(),
      },
    },
    async ({ key }) =>
      wrapTool(async () => {
        const experiment = await pauseExperiment(key, auth(), cli);
        return { data: experiment };
      })
  );

  server.registerTool(
    "continue_experiment",
    {
      description:
        "Remote dashboard control: resume dynamic variant allocation for a paused experiment. Does not modify local files. Refuses a concluded experiment: only the Dashboard reopens one.",
      inputSchema: {
        key: z.string(),
      },
    },
    async ({ key }) =>
      wrapTool(async () => {
        const experiment = await continueExperiment(key, auth(), cli);
        return { data: experiment };
      })
  );

  server.registerTool(
    "set_rollout",
    {
      description:
        "Remote dashboard control: set rollout percentage 0-100 without modifying local code. The rollout is the share of End Users enrolled; a device outside it is held on A and sends no exposure. The enrolled are split by variantWeights (set with update_experiment); without weights an experiment's are split evenly over every variant, A included, and a feature flag's over every variant but A, so a flag's rollout is the share with the flag on. 100 on an experiment puts everyone in the test, not on B: to give one variant to everyone, conclude with it as the winner. Raising the rollout enrolls more devices and moves none already enrolled. New experiments start at 0%; call this when the developer is ready to start the test. A device applies the new percentage one cold start after it fetches it, never mid-session.",
      inputSchema: {
        key: z.string(),
        rolloutPercent: z.number().min(0).max(100),
      },
    },
    async ({ key, rolloutPercent }) =>
      wrapTool(async () => {
        const experiment = await setRollout(key, rolloutPercent, auth());
        return { data: experiment };
      })
  );

  server.registerTool(
    "complete_experiment_remote",
    {
      description:
        `Remote dashboard state only: mark experiment completed with a winner on the dashboard (locks remote assignment). DOES NOT modify repository files or remove loser variants. Rejects an experiment whose statistical decision is 'keep_running' unless override: true or force: true, and one with a failed sample ratio check (decision 'srm') unless force: true, as '${cli} conclude' does. A flag has no verdict to wait for, so 'keep_running' never stops one. To clean up code variants, use conclude_experiment.`,
      inputSchema: {
        key: z.string(),
        winner: variantLetterSchema,
        override: z.boolean().optional(),
        force: z.boolean().optional(),
      },
    },
    async ({ key, winner, override, force }) =>
      wrapTool(async () => {
        const experiment = await completeExperimentRemote(
          key,
          winner,
          { override: override === true, force: force === true },
          auth()
        );
        return { data: experiment };
      })
  );

  server.registerTool(
    "reset_experiment_events",
    {
      description:
        `Dashboard telemetry only: reset an experiment's results by deleting its exposures. Outcomes are the App's App Events and stay, but without exposures they no longer count toward this experiment. A completed experiment keeps serving its frozen results. Does not delete experiment configuration or touch local code. With mockOnly, deletes only the exposures mock_experiment generated and keeps real ones; mock outcomes stay, but results never count them. CLI equivalent: '${cli} reset <key>' (with --mock).`,
      inputSchema: {
        key: z.string(),
        mockOnly: z.boolean().optional(),
      },
    },
    async ({ key, mockOnly }) => wrapTool(() => resetExperimentEvents(key, auth(), { mockOnly }))
  );

  server.registerTool(
    "get_capture_status",
    {
      description:
        `Report whether this App's Organization has accepted the Experiments terms, which creating experiments and flags and uploading screenshots need, and the dashboard page where an owner or admin accepts them. Capturing screens requires running local CLI '${cli} capture <key>'.`,
      inputSchema: {},
    },
    async () =>
      wrapTool(async () => {
        const terms = await fetchTermsStatus(auth());
        const acceptUrl = await experimentsPageUrl(auth());
        return {
          accepted: terms.accepted,
          requiredVersion: terms.requiredVersion,
          acceptedVersion: terms.acceptedVersion,
          acceptUrl,
          ...(terms.accepted
            ? {}
            : {
                acceptInstruction: `${termsNotAccepted(terms.acceptedVersion)}. ${termsAcceptStep(acceptUrl)}`,
              }),
          instructions:
            `To capture screenshots from a simulator/emulator, run \`${cli} capture <experimentKey> --yes\` from a shell on the machine with the booted device once ${DEV_DATA_CONFIRMED}, or have the developer run \`${cli} capture <experimentKey>\` in their terminal.`,
        };
      })
  );

  server.registerTool(
    "plan_screen_capture",
    {
      description:
        `Build the screen capture plan for an experiment or feature flag, or with app: true for every screen of the App: which routes will be visited, the variant letters photographed on each (a flag's declared variants, as an experiment's), the deep link used for each, which dynamic route params still need values, and every blocker that would stop '${cli} capture' before it starts. Unaccepted Experiments terms and a missing CLI Key are warn-level blockers here: the plan does not need them, the capture does. neighbours lists the screens one hop from the screens under test, which capture also photographs so the board shows how users reach them, each with mayBlock: what the code shows may stop it (a dynamic segment without a value, no deep link). Whether a screen needs sign-in is only known when capture runs. Read-only; does not touch a device.`,
      inputSchema: {
        experimentKey: z
          .string()
          .optional()
          .describe("Experiment or flag key. Omit to list what is capturable."),
        app: appSchema,
        platform: z.enum(["ios", "android"]).optional(),
        scheme: z.string().optional().describe("Overrides expo.scheme from app.json"),
        routeParams: z
          .record(z.string(), z.record(z.string(), z.string()))
          .optional()
          .describe('Values for dynamic segments, keyed by route: {"/playlist/[playlist]": {"playlist": "37i9"}}'),
        neighbours: neighboursSchema,
      },
    },
    async (args) =>
      wrapTool(() =>
        handlePlanScreenCapture(config(), {
          ...(args.experimentKey ? { experimentKey: args.experimentKey } : {}),
          ...(args.app ? { app: true } : {}),
          ...(args.platform ? { platform: args.platform } : {}),
          ...(args.scheme ? { scheme: args.scheme } : {}),
          ...(args.routeParams ? { routeParams: args.routeParams } : {}),
          ...(args.neighbours !== undefined ? { neighbours: args.neighbours } : {}),
        })
      )
  );

  server.registerTool(
    "capture_screens",
    {
      description:
        `Check every prerequisite for capturing experiment or flag screenshots, or with app: true every screen of the App, and return the exact CLI command to run. Actual capture runs locally via '${cli} capture <key>' or '${cli} capture --app' — this server cannot drive a simulator. The CLI itself checks the device and that a development build is running before it shoots.`,
      inputSchema: {
        experimentKey: z.string().optional().describe("Experiment or flag key; required unless app is true"),
        app: appSchema,
        platform: z.enum(["ios", "android"]).optional(),
        routeParams: z
          .record(z.string(), z.record(z.string(), z.string()))
          .optional()
          .describe("Values for dynamic segments, keyed by route"),
        scheme: z.string().optional(),
        neighbours: neighboursSchema,
      },
    },
    async (args) =>
      wrapTool(async () => {
        if (!args.experimentKey === !args.app) {
          throw new Error("Pass either experimentKey or app: true to capture_screens.");
        }
        const terms = await fetchTermsStatus(auth()).catch(() => null);
        if (terms && !terms.accepted) {
          const acceptUrl = await experimentsPageUrl(auth());
          return {
            status: "terms_required",
            acceptUrl,
            instruction: `${termsNotAccepted(terms.acceptedVersion)}, so screenshots can't be taken or uploaded. ${termsAcceptStep(acceptUrl)}`,
          };
        }
        return handleCaptureScreens(config(), {
          ...(args.experimentKey ? { experimentKey: args.experimentKey } : {}),
          ...(args.app ? { app: true } : {}),
          ...(args.platform ? { platform: args.platform } : {}),
          ...(args.scheme ? { scheme: args.scheme } : {}),
          ...(args.routeParams ? { routeParams: args.routeParams } : {}),
          ...(args.neighbours !== undefined ? { neighbours: args.neighbours } : {}),
        });
      })
  );

  server.registerTool(
    "publish_screen_map",
    {
      description:
        `Publish a local capture to the dashboard: uploads the staged screenshots, then commits the screen map. Pass just the experimentKey to publish what '${cli} capture <Key>' left in ${EXPERIMENTS_DIR}/screens/, or an inline map whose assets are already staged there. Idempotent — assets the dashboard already holds are not re-uploaded. Also returns the capture's captureWarnings (such as a screen that looks identical across variants: most likely a release build, else fine when the variants differ only in logic) and unlocatedTriggers (triggers with something to tap but no box, by screen): add a triggerAnchorProps tag to each one's firing element, then capture again.`,
      inputSchema: {
        experimentKey: z
          .string()
          .optional()
          .describe(`Publish the staged ${EXPERIMENTS_DIR}/screens/<key>.map.json`),
        app: z
          .boolean()
          .optional()
          .describe(`true: publish the map of the whole App, staged as ${EXPERIMENTS_DIR}/screens/_app.map.json by '${cli} capture --app'`),
        map: z
          .any()
          .optional()
          .describe(
            `Inline screen map with every field the dashboard requires: version, experimentKey, generatedAt, capture, screens and edges — the shape '${cli} capture' writes to ${EXPERIMENTS_DIR}/screens/<key>.map.json. Its shots must still be staged in ${EXPERIMENTS_DIR}/screens/.`
          ),
      },
    },
    async ({ experimentKey, app, map }) =>
      wrapTool(() =>
        handlePublishScreenMap(config(), {
          ...(experimentKey ? { experimentKey } : {}),
          ...(app ? { app } : {}),
          ...(map ? { map } : {}),
        })
      )
  );

  server.registerTool(
    "get_experiment_screens",
    {
      description:
        "Retrieve the screen map recorded on the dashboard for an experiment, or with app: true for the whole App: its screens and trigger coordinates, a signed URL per screenshot (assetUrls, valid for an hour), every version (newest first) and which one is frozen with the results. status is not_found (no such experiment), no_map (nothing published yet) or unknown_version.",
      inputSchema: {
        key: z.string().optional().describe("Experiment or flag key; required unless app is true"),
        app: z.boolean().optional().describe("true: the map of the whole App, published by 'capture --app'"),
        versionId: z.string().optional(),
      },
    },
    async ({ key, app, versionId }) =>
      wrapTool(() => {
        if (!key === !app) throw new Error("Pass either key or app: true to get_experiment_screens.");
        return getExperimentScreens(key ?? APP_MAP_KEY, auth(), versionId);
      })
  );

  server.registerResource(
    "capabilities",
    "detour-experiments://capabilities",
    {
      description: "Detour Experiments MCP capabilities",
      mimeType: "application/json",
    },
    async () => ({
      contents: [
        {
          uri: "detour-experiments://capabilities",
          mimeType: "application/json",
          text: JSON.stringify(
            {
              name: "detour-experiments",
              auth: `The bound config's appId with the CLI Key from ${cli} login (~/.config/detour-experiments/credentials.json), or DETOUR_CLI_KEY`,
              config: binding.config?.path ?? null,
              tools: [...MCP_TOOL_NAMES],
              prompts: Object.keys(MCP_PROMPTS),
              cli: `${cli} (deterministic; never connects to an LLM)`,
            },
            null,
            2
          ),
        },
      ],
    })
  );

  for (const [name, def] of Object.entries(MCP_PROMPTS)) {
    server.registerPrompt(
      name,
      {
        title: name,
        description: def.description,
        argsSchema: def.argsSchema as Record<string, z.ZodTypeAny>,
      },
      async (args) => def.build(args as never, cli)
    );
  }

  patchPromptGetArgumentDefaults(server);

  return server;
}
