import { z } from "zod";
import { boundary, text } from "./shared";
import { resolveKeyAndName } from "../../domain/experiment-name";
import { METRIC_TYPES, METRIC_TYPES_LIST } from "../../domain/metric-types";

export const newExperimentPrompt = {
  description:
    "Create an A/B experiment (component or code-level) or a flag, then implement variant B: guided component, change, metric, and an auto-suggested name, key and description",
  argsSchema: {
    component: z
      .string()
      .optional()
      .describe(
        "Path to the React component to test, relative to the app's detour-experiments.config.json (e.g. src/components/Header.tsx)",
      ),
    bChanges: z
      .string()
      .optional()
      .describe(
        "What variant B changes, and the user action or metric it should move",
      ),
    name: z
      .string()
      .optional()
      .describe(
        "Human-readable name shown on the dashboard, at most 60 characters (e.g. Header promo banner). The key is derived from it.",
      ),
    key: z
      .string()
      .optional()
      .describe(
        "Key used in code and bucketing (e.g. HeaderPromoBanner). Derived from the name if omitted; it can never change later.",
      ),
    metric: z
      .string()
      .optional()
      .describe(
        "Primary metric event key logged with logOutcome (e.g. cta_click)",
      ),
    metricType: z
      .enum(METRIC_TYPES)
      .optional()
      .describe(`Statistical model: ${METRIC_TYPES_LIST}`),
    kind: z
      .enum(["experiment", "flag"])
      .optional()
      .describe(
        "experiment (default): variants of a component or of code; flag: a feature flag, off (A) and on (B), or more values",
      ),
  },
  build(
    args: {
      component?: string;
      bChanges?: string;
      name?: string;
      key?: string;
      metric?: string;
      metricType?:
        | "conversion"
        | "count"
        | "mean"
        | "funnel"
        | "ratio"
        | "retention";
      kind?: "experiment" | "flag";
    },
    cli: string
  ) {
    const identity =
      args.name || args.key
        ? resolveKeyAndName({ name: args.name, key: args.key })
        : undefined;
    const identityStatus = identity
      ? `Provided: ${identity.name ? `name "${identity.name}", ` : ""}key "${identity.key}"${identity.name ? "" : " (propose a human-readable name for it)"}`
      : "Missing — propose a name, its derived key and a one-sentence description";

    return text(`${boundary(cli)}

## Goal: new-experiment
Declare an experiment or flag with \`scaffold_experiment\`, then write the code it leaves to you.

### Inputs (ask in plain chat for what is missing, with a default)
1. **What to vary.** ${args.kind === "flag" ? 'A flag (kind: "flag").' : args.component ? `The component "${args.component}".` : "A component (its file becomes the variants, and every existing import keeps working), or code paths inside one or more files (a code-level experiment, no component), or a flag: off (A) and on (B), or more values via `variants`."}
2. **What B changes and what it should move.** ${args.bChanges || args.metric ? "Provided." : "Missing."} The metric is the App Event name logged with \`logOutcome\` (lowercase, digits and _). Models: conversion (a tap), mean (\`value\`: revenue, duration), funnel (\`step\`: 1..N), ratio (numerator and denominator metrics), retention (logged each time the user returns; the dashboard measures days since the first exposure).
3. **Name, key and description.** ${identityStatus}.
   - Name: human-readable, at most 60 characters; it can be renamed later.
   - Key: derived from the name (accents stripped, words capitalized, spaces and punctuation dropped), e.g. "Header promo banner" → key \`HeaderPromoBanner\`. It names the declaration and seeds bucketing, so it can **never change**. Pass \`key\` only when the developer wants a different one.
   - Description: one plain sentence, at most 160 characters: what B changes and which event it should move.
   - Optional \`variantLabels\` (at most 40 characters each), e.g. \`{ "A": "Buy now", "B": "Get it today" }\`.

### Scaffold
Call MCP tool \`scaffold_experiment\` with \`name\`, \`description\`, \`metric\`${args.metricType ? `, \`metricType: "${args.metricType}"\`` : ""}, and:
- a component experiment: \`component\` (relative to detour-experiments.config.json). The component's code moves into \`<Base>.A.tsx\`, \`<Base>.B.tsx\` (\`variants: ["A","B","C"]\` for more arms), and \`<Base>.tsx\` itself becomes the experiment file: it holds the declaration and renders the assigned variant. It is committed and yours to edit, and every existing \`import "./<Base>"\` keeps resolving to it. A platform file (\`<Base>.ios.tsx\`) moves into the variants too, as \`<Base>.A.ios.tsx\`, \`<Base>.B.ios.tsx\`; the experiment file is always the neutral \`<Base>.tsx\`.
- a code-level experiment: no \`component\`; optional \`dir\`.
- a flag: \`kind: "flag"\`, optional \`variants\` (default \`["A","B"]\`; A is the flag off), \`defaultVariant\` (default \`"A"\`) and \`dir\`.
Pre-register targetMde, alpha and power in this call when the developer has them in mind, and guardrailMetrics only when the developer asks for guardrails: the plan locks at the first production exposure.

Read the result, don't rediscover it: \`declaration.file\` and \`declaration.exportName\` name the declaration; if \`registry.status\` is \`"manual"\`, apply \`registry.instructions\` to the registry. \`dashboardRecord\` says whether the dashboard record exists: \`"failed"\` means the files were written but the record was not (\`dashboardWarning\` has the reason); once the cause is fixed, create it with \`create_experiment\`, since the scaffold refuses a key that is already declared.

### Implement
- **Component experiment:** edit \`scaffold.paths.B\` (and C, …) to make the change. Every arm receives A's props — the experiment file type-checks that each one accepts them — and must have the same named exports (\`run_doctor\` reports a difference). A variant imports the declaration from \`./<Base>\`, the experiment file, which imports the variant back: read the declaration only while rendering (inside the component), never at module top level. To add an arm later, add the letter to \`variants\`, create \`<Base>.<Letter>.tsx\` (one per platform, if the other letters have platform files), and import and render it in the experiment file.
- **Code-level experiment:** branch where the change lives:
  \`\`\`tsx
  import { useExperiment } from "@swmansion/react-native-detour-experiments";
  import { <ExportName> } from "<path to the declaration>";
  const { variant, logOutcome } = useExperiment(<ExportName>); // variant is typed from the declaration
  \`\`\`
- **Flag:** \`const { enabled, variant } = useFeatureFlag(<ExportName>);\` \`enabled\` is \`variant !== "A"\`; branch on \`variant\` when the flag has more values than A and B.
- **Payloads (optional):** when the arms differ only in data (copy, a price, a limit), add \`payloads: { A: {...}, B: {...} }\` to the declaration (a flag's are keyed by variant too) as JSON literals, one object per variant, and read \`const { payload } = useExperiment(<ExportName>)\`. The dashboard can override the values without a release.
- **Outcomes:** \`const { logOutcome } = useExperiment(<ExportName>)\` inside the variant, then \`logOutcome({ metric: "<metric>" })\` where the user acts (\`value\` for a mean, \`step\` for a funnel; a retention metric needs neither). Only declared metrics type-check. Log the same metrics in every arm.
- **Tag the element that fires each outcome**, so capture draws its event box on the dashboard's screens board: spread \`{...triggerAnchorProps("<metric>")}\` (imported from \`@swmansion/react-native-detour-experiments\`) on the element whose \`on*\` handler calls \`logOutcome\`, e.g. \`<Pressable onPress={buy} {...triggerAnchorProps("purchase")}>\`. It adds a \`testID\` in development builds only. When one metric fires from several elements on a screen, give each element its own key, \`triggerAnchorProps("<metric>", "<key>")\` (lowercase letters, digits, _ and -, at most 32 characters), and pass the same \`anchor: "<key>"\` to the \`logOutcome\` it fires. If the element already has a \`testID\`, keep it and skip the tag: the tag would replace it in development builds, where e2e tests may rely on it, and capture finds the element by its literal \`testID\` instead.
- **Exposure** is logged by the hook on mount. For list rows or anything shown later than it mounts, the declaration takes \`exposure: "manual"\`; then call \`logExposure()\` when it becomes visible, in every arm.

### Verify and hand over
1. Call \`run_doctor\` with the key, and fix what it reports.
2. Optionally preview with \`mock_experiment\` and read it with \`get_experiment_stats\` \`includeDev: true\` — never conclude from mock data.
3. An experiment's record starts at a 0% rollout: no End User is enrolled and everyone sees A; do not pass \`rolloutPercent\`. Tell the developer to ship a build with the experiment; only after that, and when they ask, raise it with \`set_rollout\`. The rollout is the share of End Users enrolled, and the enrolled are split evenly over every variant, A included (a flag's over every variant but A, so a flag's rollout is the share with it on): 100 puts everyone in the test, not on B. \`update_experiment\` \`variantWeights\` sets another split of the enrolled; to give one variant to everyone, conclude with it as the winner.`);
  },
} as const;
