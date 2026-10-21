import { z } from "zod";
import { PACKAGE_NAME } from "../../../constants";
import { boundary, text } from "./shared";

export const concludeExperimentPrompt = {
  description:
    "Weigh the server's decision, conclude an experiment, and clean up every leftover reference conclude reports",
  argsSchema: {
    id: z
      .string()
      .optional()
      .describe("Experiment key to conclude (e.g. PromoBanner). If omitted, list experiments and ask."),
  },
  build(args: { id?: string }, cli: string) {
    return text(`${boundary(cli)}

## Goal: conclude-experiment
Pick the winner from production evidence, conclude, and finish the code cleanup conclude reports.

### Decide
1. Resolve the key (${args.id ? `"${args.id}"` : "call list_experiments and ask the developer in plain text"}).
2. Call \`get_experiment\`. If its \`status\` is \`completed\` and it has a \`winner\`, the developer already concluded it on the dashboard: skip the rest of Decide, confirm with them that you are removing it from the code with that winner, and call \`conclude_experiment\` without \`winner\` (it uses the dashboard's and passes the \`keep_running\` and \`srm\` refusals). Otherwise call \`get_experiment_stats\` (production only — no \`includeDev\`). The stats are per variant: \`variants.<LETTER>\` has each arm's counts, and \`treatments.<LETTER>\` compares every arm but A with A (\`lift\`, \`confidenceInterval\`, \`pValue\`, \`sequentialPValue\`, \`decision\`, \`decisionReason\`, \`guardrails\`). Read the top-level \`decision\` and \`decisionReason\`:
   - \`keep_running\`: not enough data or significance. Say so; \`conclude_experiment\` refuses unless the developer explicitly asks to override.
   - \`ship_<letter>\`: that arm is significantly better. Report its lift, sequential p-value and CI from \`treatments.<LETTER>\`; do not assume B.
   - \`ship_a\`: the treatments regressed or broke a guardrail. Each treatment's \`decisionReason\` says which; \`blockingGuardrail\` names the guardrail that rejected it, and \`guardrails\` has its rate beside A's (\`rateTreatment\`, \`rateControl\`).
   - \`no_difference\`: the sample size is reached with no significant difference.
   - \`srm\`: the sample ratio check failed: the recorded split (\`sampleRatio.observed\`) doesn't match the traffic setting (\`sampleRatio.expected\`), so no arm can be called better. Report both splits and the two usual causes (the exposure is logged where only one variant's screen reaches; a build assigns differently). Do not recommend a winner; \`conclude_experiment\` refuses unless the developer explicitly asks to force it.
3. Get explicit confirmation of the winning letter. Offer every letter the experiment declares.

### Conclude
Call \`conclude_experiment\` with \`experimentKey\` and \`winner\` (no \`winner\` for an item already concluded on the dashboard; \`override: true\` only if the developer asked to overrule \`keep_running\`, \`force: true\` only if they asked to conclude despite \`srm\`). It restores the winner as the component, in place of the experiment file and with a concluded-experiment docblock (a platform-split winner goes back to \`<Base>.<platform>.tsx\`, and \`<Base>.tsx\` is deleted unless the winner has a neutral file); deletes the variant files (or, for a code-level experiment, its declaration), removes the registry entry when it can, and marks the dashboard completed.

### Clean up — this is your part
Work from the result; do not grep for what it already found:
- \`cleanup.leftovers\`: every remaining reference to the declaration, found before anything was deleted, in this app and in every other app in the repo that has a detour-experiments.config.json. Each is \`file:line\` relative to this app's config. Typical ones: a re-export (\`export { <Key> } from "./<Base>"\`) — delete it; the restored component importing the declaration from \`./<Base>\`, which is now itself — delete the import and what used it; another app's registry entry and import — delete both; a \`useExperiment(<Key>)\` call in a code-level experiment — keep the winner's code path and remove the hook and the losing branches.
- Also in \`cleanup.leftovers\`, in the same files: the code that depends on the declaration. That is every use of a function destructured from its \`useExperiment\` / \`useFeatureFlag\` result (\`logOutcome(...)\`, \`logExposure()\`), every \`{...triggerAnchorProps(...)}\` whose metric is one of the experiment's, and the \`${PACKAGE_NAME}\` import when nothing else in the file uses it. Delete them with the hook; keep an event only if the developer still wants it, logged with \`DetourAnalytics.logEvent\` and \`{ isDev: __DEV__ }\` in its data, so the dashboard keeps development events out of results. An import that other code still needs is not listed: drop only the names left unused. Until every listed line is dealt with the app does not build, or crashes where the removed declaration is read.
- Not detected at all: code outside the variant files that only the losing variants used, such as a prop or a branch added to a shared component for them. Find it and remove it.
- \`cleanup.nextSteps\`: the same facts as instructions, plus anything conclude could not do itself (\`registry.status: "manual"\` carries the exact registry lines to remove; a declaration file that declares other things too is left for you to edit).
- Keep the docblock the result wrote at the top of the restored component.

Then call \`run_doctor\` until it is clean, and \`get_experiment\` to confirm the status is completed. Remind the developer to ship the result (e.g. \`eas update\`).`);
  },
} as const;
