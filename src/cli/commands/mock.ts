import pc from "picocolors";
import type { CliUI } from "../ui/contract";
import { pickKey } from "../ui/pick-key";
import { PUBLISHABLE_KEY_ENV } from "../../config";
import type { ProjectConfig } from "../domain/config";
import { authFor } from "../domain/credentials";
import {
  experimentPageUrl,
  getConfigVersion,
  getExperiment,
  listExperiments,
  postAppEvents,
  postExposures,
} from "../domain/dashboard";
import { registryEntries } from "../domain/registry";
import { resolveCliCommand } from "../domain/resolve-cli";
import {
  describeAudience,
  generateMockEvents,
  MAX_MOCK_DAYS,
  hasCustomSplit,
  mockRefusal,
  putsAllWeightOnA,
  type MockType,
  MOCK_TYPES,
  toMockUploads,
  trafficOf,
} from "../domain/mock";
import { createJsonEmitter } from "../util/json-output";

export type MockFlags = {
  id?: string | undefined;
  type?: string | undefined;
  variants?: string[] | string | undefined;
  users?: number | undefined;
  days?: number | undefined;
  events?: number | undefined;
  metric?: string | undefined;
  denom?: string | undefined;
  metrics?: string | undefined;
  split?: number | undefined;
  weights?: Record<string, number> | string | undefined;
  variantWeights?: Record<string, number> | string | undefined;
  rates?: Record<string, number> | string | undefined;
  rateA?: number | undefined;
  rateB?: number | undefined;
  rateC?: number | undefined;
  rateD?: number | undefined;
  means?: Record<string, number> | string | undefined;
  meanA?: number | undefined;
  meanB?: number | undefined;
  meanC?: number | undefined;
  stds?: Record<string, number> | string | undefined;
  stdA?: number | undefined;
  stdB?: number | undefined;
  stdC?: number | undefined;
  funnelSteps?: string | undefined;
  stepRates?: Record<string, number[] | string> | string | undefined;
  stepRatesA?: string | undefined;
  stepRatesB?: string | undefined;
  stepRatesC?: string | undefined;
  milestones?: string | undefined;
  yes?: boolean | undefined;
  json?: boolean | undefined;
  force?: boolean | undefined;
  [key: string]: unknown;
};

/**
 * Enrolls every device in the audience, whatever the rollout, and splits them as passed, else as the
 * dashboard does when it has these variants and not all weight on A, else evenly. Outcomes need the key.
 */
export async function runMockCommand(
  ui: CliUI,
  projectConfig: ProjectConfig,
  flags: MockFlags = {}
): Promise<Record<string, unknown>> {
  const yes = Boolean(flags.yes);
  const json = createJsonEmitter(Boolean(flags.json), ui);
  const config = authFor(projectConfig);
  const cli = resolveCliCommand(projectConfig.dir);

  if (!json.enabled) {
    ui.intro("detour-experiments mock — generate synthetic experiment data");
  }

  const declared = registryEntries(projectConfig);

  let experimentKey = flags.id;
  if (!experimentKey) {
    const dashboard = await listExperiments(config).catch(() => []);
    const keys = [
      ...new Set([
        ...declared.map((entry) => entry.key),
        ...dashboard.map((e) => e.key),
      ]),
    ];

    if (keys.length === 0) {
      throw new Error(
        `No experiments found in local code or dashboard to mock. Run: ${cli} new experiment`
      );
    }

    experimentKey = await pickKey(ui, {
      command: "mock",
      canAsk: !yes && !json.enabled,
      question: "Select experiment to populate with mock data",
      options: keys.map((k) => ({ label: k, value: k })),
    });
  }

  const experimentRecord = await getExperiment(experimentKey, config).catch((err) => console.error(err));
  const declaration = declared.find((entry) => entry.key === experimentKey);

  if (experimentRecord) {
    const refusal = mockRefusal(experimentRecord);
    if (refusal) throw new Error(refusal);
  }

  let variants: string[] | undefined;
  if (flags.variants) {
    if (Array.isArray(flags.variants)) {
      variants = flags.variants;
    } else if (typeof flags.variants === "string") {
      variants = flags.variants
        .split(/[,;\s]+/)
        .map((s) => s.trim().toUpperCase())
        .filter((s) => /^[A-Z]$/.test(s));
    }
  }
  if (!variants || variants.length === 0) {
    if (experimentRecord?.variants && experimentRecord.variants.length > 0) {
      variants = experimentRecord.variants;
    } else if (declaration && declaration.variants.length > 0) {
      variants = declaration.variants;
    } else {
      variants = ["A", "B"];
    }
  }

  let mockType: MockType | undefined;
  if (flags.type) {
    const lower = flags.type.toLowerCase();
    if (lower === "count" || lower === "binary") {
      mockType = "conversion";
    } else if (MOCK_TYPES.includes(lower as MockType)) {
      mockType = lower as MockType;
    } else {
      throw new Error(
        `Invalid mock type "${flags.type}". Supported types: ${MOCK_TYPES.join(", ")}`
      );
    }
  }

  if (!mockType && experimentRecord?.metricType) {
    const recType = experimentRecord.metricType.toLowerCase();
    if (recType === "count" || recType === "binary") {
      mockType = "conversion";
    } else if (MOCK_TYPES.includes(recType as MockType)) {
      mockType = recType as MockType;
    }
  }

  if (!mockType) {
    mockType = yes
      ? "conversion"
      : await ui.select<MockType>("Select mock data model", [
        {
          label:
            "1. Conversion — Binary click/conversion rate (0 or 1)",
          value: "conversion",
        },
        {
          label:
            "2. Funnel — Multi-step conversion flow (value = step number)",
          value: "funnel",
        },
        {
          label:
            "3. Mean — Continuous numeric metric like revenue/clicks (value = numeric amount)",
          value: "mean",
        },
        {
          label:
            "4. Ratio — Ratio between two metrics (numerator & denominator)",
          value: "ratio",
        },
        {
          label:
            "5. Retention — Return rate across days since the first exposure",
          value: "retention",
        },
      ]);
  }

  const resolvedMetric = flags.metric ?? experimentRecord?.metric;
  const resolvedDenom = flags.denom ?? experimentRecord?.denominatorMetric;
  const resolvedFunnelSteps =
    flags.funnelSteps ??
    (experimentRecord?.funnelSteps && Array.isArray(experimentRecord.funnelSteps)
      ? experimentRecord.funnelSteps.join(",")
      : undefined);

  const users = flags.users !== undefined && flags.users > 0 ? flags.users : 100;
  const requestedDays = flags.days !== undefined && flags.days > 0 ? flags.days : MAX_MOCK_DAYS;
  const days = Math.min(requestedDays, MAX_MOCK_DAYS);
  if (requestedDays > MAX_MOCK_DAYS && !json.enabled) {
    ui.note(
      `The dashboard moves timestamps older than ${MAX_MOCK_DAYS} days to their arrival time, so mock data covers the last ${MAX_MOCK_DAYS} days.`,
      "--days"
    );
  }

  const weights = flags.weights ?? flags.variantWeights;
  const customSplit = hasCustomSplit({ split: flags.split, weights }, variants);
  const traffic = experimentRecord ? trafficOf(experimentRecord) : undefined;
  const followsDashboard =
    !customSplit &&
    traffic !== undefined &&
    traffic.variants.length === variants.length &&
    traffic.variants.every((variant) => variants.includes(variant));
  const allOnA = !customSplit && experimentRecord ? putsAllWeightOnA(experimentRecord) : false;
  const split = customSplit ? "custom" : followsDashboard && !allOnA ? "dashboard" : "even";
  const audience = experimentRecord?.audience ?? null;

  const result = generateMockEvents({
    experimentKey,
    type: mockType,
    variants,
    users,
    days,
    ...(flags.events !== undefined ? { events: flags.events } : {}),
    ...(resolvedMetric ? { metric: resolvedMetric } : {}),
    ...(resolvedDenom ? { denom: resolvedDenom } : {}),
    ...(flags.metrics ? { metrics: flags.metrics } : {}),
    ...(flags.split !== undefined ? { split: flags.split } : {}),
    ...(weights !== undefined ? { weights } : {}),
    ...(traffic ? { traffic } : {}),
    ...(audience ? { audience } : {}),
    ...(flags.rates ? { rates: flags.rates } : {}),
    ...(flags.rateA !== undefined ? { rateA: flags.rateA } : {}),
    ...(flags.rateB !== undefined ? { rateB: flags.rateB } : {}),
    ...(flags.rateC !== undefined ? { rateC: flags.rateC } : {}),
    ...(flags.rateD !== undefined ? { rateD: flags.rateD } : {}),
    ...(flags.means ? { means: flags.means } : {}),
    ...(flags.meanA !== undefined ? { meanA: flags.meanA } : {}),
    ...(flags.meanB !== undefined ? { meanB: flags.meanB } : {}),
    ...(flags.meanC !== undefined ? { meanC: flags.meanC } : {}),
    ...(flags.stds ? { stds: flags.stds } : {}),
    ...(flags.stdA !== undefined ? { stdA: flags.stdA } : {}),
    ...(flags.stdB !== undefined ? { stdB: flags.stdB } : {}),
    ...(flags.stdC !== undefined ? { stdC: flags.stdC } : {}),
    ...(resolvedFunnelSteps ? { funnelSteps: resolvedFunnelSteps } : {}),
    ...(flags.stepRates ? { stepRates: flags.stepRates } : {}),
    ...(flags.stepRatesA ? { stepRatesA: flags.stepRatesA } : {}),
    ...(flags.stepRatesB ? { stepRatesB: flags.stepRatesB } : {}),
    ...(flags.stepRatesC ? { stepRatesC: flags.stepRatesC } : {}),
    ...(flags.milestones ? { milestones: flags.milestones } : {}),
  });

  const inAudience = result.users - result.outsideAudience;
  if (audience && inAudience === 0) {
    throw new Error(
      `None of the ${result.users} mock devices is in the audience (${describeAudience(audience)}), so there is nothing to upload.`
    );
  }
  const audienceNote =
    audience && result.outsideAudience > 0
      ? `${result.outsideAudience} of ${result.users} mock devices are outside the audience (${describeAudience(audience)}) and produced no events.`
      : null;
  const splitNote =
    customSplit && experimentRecord
      ? "This split is the one you passed, not the one set on the dashboard, so the dashboard's split check will flag the difference."
      : allOnA
        ? "The item puts all its weight on A, so mock splits the devices equally across the variants."
        : null;

  const detourApiKey =
    config.detourApiKey ?? process.env[PUBLISHABLE_KEY_ENV];
  const hasOutcomes = result.events.some((event) => event.type === "outcome" && event.metric);
  let uploadError: string | null = null;
  let uploaded: {
    exposures: { accepted: number; ignored: number; rejected: number };
    outcomes: { accepted: number; duplicates: number; rejected: number } | null;
  } | null = null;
  await ui.spinner(
    `Uploading ${result.totalEvents} mock events (${result.type}) to dashboard`,
    async () => {
      try {
        const configVersion = await getConfigVersion(config);
        const { exposures, appEvents } = toMockUploads(result.events, configVersion);
        const exposureResult = await postExposures(exposures, config);
        const outcomeResult =
          detourApiKey && appEvents.length > 0
            ? await postAppEvents(
                appEvents,
                { detourApiKey, appId: config.appId },
                "detour-experiments-mock"
              )
            : null;
        uploaded = {
          exposures: {
            accepted: exposureResult.accepted,
            ignored: exposureResult.ignored,
            rejected: exposureResult.rejected.length,
          },
          outcomes: outcomeResult && {
            accepted: outcomeResult.accepted,
            duplicates: outcomeResult.duplicates,
            rejected: outcomeResult.rejected.length,
          },
        };
      } catch (err) {
        uploadError = err instanceof Error ? err.message : String(err);
      }
    }
  );
  const outcomesSkipped = !detourApiKey && hasOutcomes;

  const kind = experimentRecord?.kind ?? declaration?.kind;
  const pageUrl = await experimentPageUrl(experimentKey, config, {
    ...(kind ? { kind } : {}),
    query: { includeDev: "true" },
  });

  if (!json.enabled) {
    if (uploadError) {
      ui.note(
        `Generated ${result.totalEvents} events locally, but dashboard upload failed: ${uploadError}`,
        pc.yellow("Dashboard Warning")
      );
    } else {
      const expBreakdown = variants
        .map((v) => `${result.exposures[v] ?? 0} ${v}`)
        .join(" / ");
      ui.note(
        result.summary.description,
        `Generated ${result.totalEvents} events (${expBreakdown} exposures)`
      );
      if (audienceNote) ui.note(audienceNote, "Audience");
      if (splitNote) ui.note(splitNote, "Split");
      ui.note(
        [
          `${pc.yellow("Mock exposures are tagged as dev events.")} Enable the ${pc.bold(pc.yellow('"Include development events"'))} toggle in the dashboard, or run ${pc.bold(`${cli} stats ${experimentKey} --include-dev`)}.`,
          "Mock outcomes are real App Events tagged `detour-experiments-mock` and `isDev`: they also show in the App's Detour analytics and stay after a reset, but production results never count them.",
        ].join("\n"),
        pc.yellow("Warning")
      );
      if (outcomesSkipped) {
        ui.note(
          `No Publishable Key stored for this App, so only exposures were uploaded. Run \`${cli} login\` again to enable mock outcomes.`,
          pc.yellow("Outcomes skipped")
        );
      }
    }
    ui.outro(
      `${experimentKey} (${result.type}) mock data ready · ${cli} stats ${experimentKey}`
    );
    ui.log(pageUrl);
  }

  const payload = {
    ok: true,
    command: "mock",
    experimentKey,
    type: result.type,
    metric: result.metric,
    variants,
    users: result.users,
    outsideAudience: result.outsideAudience,
    ...(audienceNote ? { audienceNote } : {}),
    split,
    ...(splitNote ? { splitNote } : {}),
    days: result.days,
    exposures: result.exposures,
    outcomes: result.outcomes,
    totalEvents: result.totalEvents,
    summary: result.summary,
    taggedAsDev: true,
    dashboardWarning: uploadError,
    uploaded,
    ...(outcomesSkipped ? { outcomesSkipped: `no Publishable Key; run ${cli} login` } : {}),
    pageUrl,
    nextSteps: [
      `Call get_experiment_stats with key: ${experimentKey}, includeDev: true, range: "all" (CLI: ${cli} stats ${experimentKey} --include-dev). Default prod-only stats will be empty.`,
      `On the dashboard, enable "Include development events" (pageUrl already has includeDev=true).`,
      "Treat this as a preview dataset. Do not conclude or ship from mock/dev stats.",
    ],
  };
  json.emit(payload);
  return payload;
}
