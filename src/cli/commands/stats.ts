import type { CliUI } from "../ui/contract";
import type { ProjectConfig } from "../domain/config";
import { authFor } from "../domain/credentials";
import {
  experimentPageUrl,
  getExperiment,
  getExperimentStats,
  listExperiments,
  type DashboardExperiment,
} from "../domain/dashboard";
import {
  evenSplitCommand,
  isRolloutPending,
  raiseRolloutAdvice,
  rolloutPendingWarning,
} from "../domain/next-steps";
import { resolveCliCommand } from "../domain/resolve-cli";
import { pickKey } from "../ui/pick-key";
import { createJsonEmitter } from "../util/json-output";
import { formatStatsSummary } from "../util/stats-format";

/** "Header promo · HeaderPromo (running)"; just the key on dashboards older than names. */
export function experimentPickerLabel(
  experiment: Pick<DashboardExperiment, "key" | "name" | "status">
): string {
  const name = experiment.name?.trim();
  return name
    ? `${name} · ${experiment.key} (${experiment.status})`
    : `${experiment.key} (${experiment.status})`;
}

/**
 * `includeDev` also counts development traffic, such as `detour-experiments mock` data.
 * The stats and the experiment are fetched separately, so either failing leaves the other to show.
 */
export async function runStatsCommand(
  ui: CliUI,
  projectConfig: ProjectConfig,
  opts: {
    id?: string;
    yes?: boolean;
    printOnly?: boolean;
    json?: boolean;
    includeDev?: boolean;
  }
): Promise<void> {
  const config = authFor(projectConfig);
  const json = createJsonEmitter(Boolean(opts.json), ui);
  if (!json.enabled) ui.intro("detour-experiments stats");

  let id = opts.id;
  if (!id) {
    const experiments = await listExperiments(config);
    if (experiments.length === 0) throw new Error("No experiments on dashboard");
    id = await pickKey(ui, {
      command: "stats",
      canAsk: !opts.yes && !json.enabled,
      question: "Select experiment",
      options: experiments.map((e) => ({ label: experimentPickerLabel(e), value: e.key })),
    });
  }

  const includeDev = Boolean(opts.includeDev);
  const [stats, experiment] = await Promise.all([
    getExperimentStats(id, config, { includeDev }).catch((err) =>
      console.error(err)
    ),
    getExperiment(id, config).catch(() => null),
  ]);

  const url = await experimentPageUrl(id, config, {
    query: includeDev ? { includeDev: "true" } : {},
  });
  const warnings: string[] = [];
  let pending: { title: string; fix: string } | null = null;
  if (experiment && isRolloutPending(experiment)) {
    const cli = resolveCliCommand(projectConfig.dir);
    const rolloutPercent = experiment.rolloutPercent ?? 0;
    warnings.push(rolloutPendingWarning(experiment.variants ?? ["A", "B"], rolloutPercent));
    pending =
      rolloutPercent > 0
        ? {
            title: "All weight is on A",
            fix: `Give another variant a weight, or clear the weights for an even split: ${evenSplitCommand(cli, experiment.key)}`,
          }
        : {
            title: "Rollout is 0%",
            fix: `Once a build with the experiment has shipped, raise it with: ${raiseRolloutAdvice(cli, experiment)}`,
          };
  }

  if (!json.enabled) {
    if (stats) {
      ui.note(formatStatsSummary(stats, resolveCliCommand(projectConfig.dir), experiment).join("\n"), `Stats: ${id}`);
    }
    if (pending) ui.note(`${warnings.join("\n")}\n${pending.fix}`, pending.title);
    if (opts.printOnly) {
      ui.log(url);
    } else {
      await ui.openUrl(url);
    }
    ui.outro(`The link above is the dashboard page for ${id}.`);
  }

  json.emit({
    ok: true,
    command: "stats",
    experimentKey: id,
    url,
    stats,
    statPlan: experiment?.statPlan ?? null,
    firstExposureAt: experiment?.firstExposureAt ?? null,
    firstCountedExposureAt: experiment?.firstCountedExposureAt ?? null,
    warnings,
  });
}
