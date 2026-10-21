import type { CliUI } from "../ui/contract";
import type { ProjectConfig } from "../domain/config";
import { authFor } from "../domain/credentials";
import {
  experimentPageUrl,
  getExperimentStats,
  listExperiments,
  resetExperimentEventsStep,
} from "../domain/dashboard";
import { registryKeys } from "../domain/registry";
import { resolveCliCommand } from "../domain/resolve-cli";
import { pickKey } from "../ui/pick-key";
import { createJsonEmitter } from "../util/json-output";

type ResetFlags = {
  id?: string | undefined;
  yes?: boolean | undefined;
  json?: boolean | undefined;
  force?: boolean | undefined;
  /** Remove only the exposures the `mock` command generated. */
  mockOnly?: boolean | undefined;
};

/**
 * The dashboard removes one batch of exposures per request, so the request is repeated until none
 * is left. A failure throws, with or without --json, so the command exits non-zero.
 */
export async function runResetCommand(
  ui: CliUI,
  projectConfig: ProjectConfig,
  flags: ResetFlags = {}
): Promise<void> {
  const yes = Boolean(flags.yes);
  const mockOnly = Boolean(flags.mockOnly);
  const exposures = mockOnly ? "mock exposures" : "exposures";
  const json = createJsonEmitter(Boolean(flags.json), ui);
  const config = authFor(projectConfig);
  const canAsk = !yes && !json.enabled;

  if (!json.enabled) {
    ui.intro("detour-experiments reset — clear collected experiment events on dashboard");
  }

  let experimentKey = flags.id;
  if (!experimentKey) {
    const dashboard = await listExperiments(config).catch((err) => { console.error(err); return [] });
    const keys = [
      ...new Set([
        ...registryKeys(projectConfig),
        ...dashboard.map((e) => e.key),
      ]),
    ];

    if (keys.length === 0) {
      throw new Error(`No experiments found to reset. Run: ${resolveCliCommand(projectConfig.dir)} new experiment`);
    }

    experimentKey = await pickKey(ui, {
      command: "reset",
      canAsk,
      question: "Select experiment whose events to reset",
      options: keys.map((k) => ({ label: k, value: k })),
    });
  }

  if (canAsk) {
    try {
      const stats = await getExperimentStats(experimentKey, config);
      const received = stats.devExposures + stats.prodExposures;
      const confirmed = await ui.confirm(
        mockOnly
          ? `Delete the mock exposures of experiment "${experimentKey}"? (Real exposures stay. Mock outcomes are App Events and stay too, but results never count them.)`
          : `Experiment "${experimentKey}" has ${received} recorded exposure(s). Delete them to reset its results? (Outcomes are App Events and stay.)`
      );
      if (!confirmed) {
        ui.outro("Reset cancelled.");
        return;
      }
    } catch {
      const confirmed = await ui.confirm(
        `Delete the ${exposures} of experiment "${experimentKey}" on the dashboard${mockOnly ? "? (Mock outcomes stay, but results never count them.)" : " to reset its results?"}`
      );
      if (!confirmed) {
        ui.outro("Reset cancelled.");
        return;
      }
    }
  }

  let removedExposures = 0;
  let done = false;
  while (!done) {
    const label =
      removedExposures === 0
        ? `Resetting collected events for "${experimentKey}" on dashboard`
        : `Removed ${removedExposures.toLocaleString("en-US")} ${exposures} so far; removing more`;
    let step: Awaited<ReturnType<typeof resetExperimentEventsStep>>;
    try {
      step = await ui.spinner(label, () => resetExperimentEventsStep(experimentKey, config, { mockOnly }));
    } catch (err) {
      const failure = err instanceof Error ? err : new Error(String(err));
      const removed =
        removedExposures > 0 ? ` after removing ${removedExposures.toLocaleString("en-US")} ${exposures}` : "";
      failure.message = `Failed to reset experiment events${removed}: ${failure.message}`;
      throw failure;
    }
    removedExposures += step.removedExposures;
    done = step.done;
  }

  const pageUrl = await experimentPageUrl(experimentKey, config);

  if (!json.enabled) {
    ui.note(
      `Cleared ${removedExposures.toLocaleString("en-US")} ${mockOnly ? "mock " : ""}exposure(s) for "${experimentKey}".`,
      "Success"
    );
    ui.outro(
      `${experimentKey} data reset · Populate fresh data with: ${resolveCliCommand(projectConfig.dir)} mock ${experimentKey}`
    );
    ui.log(pageUrl);
  }

  json.emit({
    ok: true,
    command: "reset",
    experimentKey,
    mockOnly,
    removedExposures,
    pageUrl,
  });
}
