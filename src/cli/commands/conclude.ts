import type { CliUI } from "../ui/contract";
import { requireAppId, type ProjectConfig } from "../domain/config";
import { getCredentials } from "../domain/credentials";
import { concludeDeclared, type ConcludeOutcome } from "../domain/conclude";
import type { ConclusionEvidence } from "../domain/conclusion";
import {
  getExperiment,
  getExperimentStats,
  listExperiments,
  patchExperiment,
  type DashboardStats,
} from "../domain/dashboard";
import { openProgram } from "../domain/program";
import { readRegistry } from "../domain/registry";
import { concludeRefusal, splitMismatchLines } from "../domain/split-check";
import { pickKey } from "../ui/pick-key";
import { createJsonEmitter } from "../util/json-output";
import { formatDecision, formatSignificance } from "../util/stats-format";

export type ConcludeFlags = {
  yes?: boolean;
  json?: boolean;
  force?: boolean;
  override?: boolean;
  winner?: string;
  keepLoser?: boolean;
  id?: string;
};

/** Lift and p-value come from the winner's own comparison with A; A has none. */
function evidenceFrom(stats: DashboardStats, winner: string): ConclusionEvidence {
  const rates: Record<string, number> = {};
  const exposures: Record<string, number> = {};
  for (const [letter, arm] of Object.entries(stats.variants)) {
    rates[letter] = arm.conversionRate;
    exposures[letter] = arm.exposures;
  }
  const n = Object.values(exposures).reduce((sum, count) => sum + count, 0);
  const treatment = stats.treatments[winner];

  return {
    ...(stats.metric ? { metric: stats.metric } : {}),
    rates,
    exposures,
    ...(treatment?.lift != null ? { lift: treatment.lift } : {}),
    ...(n > 0 ? { n } : {}),
    ...(treatment?.pValue != null ? { pValue: treatment.pValue } : {}),
  };
}

function describeOutcome(outcome: ConcludeOutcome): string[] {
  return [
    ...outcome.actions,
    ...(outcome.leftovers.length > 0
      ? ["", "Leftovers to clean up:", ...outcome.leftovers.map((l) => `  ${l.file}:${l.line}  ${l.text}`)]
      : []),
  ];
}

/** A non-interactive run with no winner to conclude with: neither passed nor chosen on the dashboard. */
export class WinnerRequiredError extends Error {
  constructor(
    readonly experimentKey: string,
    readonly letters: string[]
  ) {
    super(`Non-interactive \`conclude\` requires --winner ${letters.join("|")} (CLI does not recommend winners)`);
  }
}

/** Why a winner other than the one the dashboard concluded with is refused without `--force`. */
function differentWinnerMessage(key: string, dashboardWinner: string, winner: string): string {
  return (
    `"${key}" is already concluded on the dashboard with ${dashboardWinner}, not ${winner}. ` +
    `Leave out --winner to remove it from the code with ${dashboardWinner}, or pass --force to change the winner to ${winner}.`
  );
}

/**
 * After a failed split check a person at the prompt is asked, any other run refused; an item the dashboard
 * concluded is removed with its winner, past every refusal. A dashboard read error stops the run.
 */
export async function runConcludeCommand(
  ui: CliUI,
  config: ProjectConfig,
  flags: ConcludeFlags = {}
): Promise<Record<string, unknown>> {
  const yes = Boolean(flags.yes);
  const json = createJsonEmitter(Boolean(flags.json), ui);
  const appId = requireAppId(config);
  const auth = { appId, ...getCredentials(appId) };
  const canAsk = !yes && !json.enabled;

  if (!json.enabled) ui.intro("detour-experiments conclude");

  const project = openProgram(config, { withTsconfigFiles: true });
  const registry = readRegistry(project, config);

  let experimentKey = flags.id;
  if (!experimentKey) {
    const dashboard = await listExperiments(auth).catch(() => []);
    const keys = [
      ...new Set([
        ...registry.entries.map((e) => e.key),
        ...dashboard.map((e) => e.key),
      ]),
    ];
    if (keys.length === 0) throw new Error("No experiments or flags found in the registry or on the dashboard.");
    experimentKey = await pickKey(ui, {
      command: "conclude",
      canAsk,
      question: "Select experiment or flag to conclude",
      options: keys.map((k) => ({ label: k, value: k })),
    });
  }

  const entry = registry.entries.find((e) => e.key === experimentKey);
  const [experiment, stats] = await Promise.all([
    getExperiment(experimentKey, auth),
    getExperimentStats(experimentKey, auth),
  ]);

  const dashboardWinner = experiment.status === "completed" && experiment.winner ? experiment.winner : undefined;
  if (dashboardWinner && flags.winner && flags.winner !== dashboardWinner && !flags.force) {
    throw new Error(differentWinnerMessage(experimentKey, dashboardWinner, flags.winner));
  }

  if (!json.enabled) {
    if (!dashboardWinner) {
      ui.note(
        "This command shows the dashboard's statistics and decision, then concludes with the variant you name: pass `--winner <letter>`, or pick it when asked. It never picks a winner for you.",
        "You choose the winner"
      );
    }
    ui.note(
      [
        `Key: ${experimentKey}`,
        `Dashboard status: ${experiment.status}`,
        entry ? `Declared in: ${entry.file}` : "Registry: not declared",
        `Exposures: ${Object.entries(stats.variants).map(([v, s]) => `${v} ${s.exposures}`).join(" / ")}`,
        formatDecision(stats),
        ...formatSignificance(stats),
      ].join("\n"),
      "Evidence"
    );
  }

  const isFlag = (entry?.kind ?? experiment.kind) === "flag";

  const refusal = dashboardWinner
    ? null
    : concludeRefusal(
        experimentKey,
        stats,
        { ...(flags.override !== undefined ? { override: flags.override } : {}), ...(flags.force !== undefined ? { force: flags.force } : {}), isFlag },
        {
          force: "Use --force to conclude anyway.",
          override: "Use --override (or --force) to force conclusion anyway.",
        }
      );
  const asks = refusal?.reason === "srm" && canAsk;
  if (refusal && !asks) throw new Error(refusal.message);
  const warning = splitMismatchLines(stats);
  if (warning.length > 0 && !json.enabled) ui.note(warning.join("\n"), "Check the split");
  if (asks && !(await ui.confirm(`Conclude ${experimentKey} anyway?`, { defaultYes: false }))) {
    ui.outro("Cancelled");
    return { ok: false, command: "conclude", experimentKey, cancelled: true };
  }

  const letters = entry?.variants ?? experiment.variants ?? ["A", "B"];
  let winner = flags.winner ?? dashboardWinner;
  if (!winner) {
    if (!canAsk) throw new WinnerRequiredError(experimentKey, letters);
    winner = await ui.select("Select winning variant", letters.map((v) => ({ label: `Variant ${v}`, value: v })));
  }
  const alreadyConcluded = winner === dashboardWinner;
  if (alreadyConcluded && !json.enabled) {
    ui.note(`Already concluded on the dashboard with ${winner}; removing it from the code.`);
  }
  const evidence = evidenceFrom(stats, winner);

  if (!entry) {
    if (!alreadyConcluded) await patchExperiment({ key: experimentKey, winner, status: "completed" }, auth);
    if (!json.enabled) {
      ui.outro(
        `${alreadyConcluded ? `${experimentKey} was already concluded with ${winner}` : `Dashboard marked ${experimentKey} → ${winner}`}. Nothing is declared in the registry to clean up.`
      );
    }
    const payload = {
      ok: true,
      command: "conclude",
      experimentKey,
      winner,
      ...(alreadyConcluded ? { alreadyConcluded } : {}),
      mode: "dashboard-only",
      removeLoser: false,
      stats,
    };
    json.emit(payload);
    return payload;
  }

  const outcome = await ui.spinner("Applying conclusion", () =>
    concludeDeclared({
      config,
      project,
      entry,
      winner: winner!,
      keepLoser: Boolean(flags.keepLoser),
      evidence,
      auth,
    })
  );

  if (!json.enabled) {
    const lines = describeOutcome(outcome);
    if (lines.length > 0) ui.note(lines.join("\n"), "Actions");
    if (outcome.nextSteps.length > 0) {
      ui.note(outcome.nextSteps.map((step, i) => `${i + 1}. ${step}`).join("\n"), "Cleanup required");
    }
    if (outcome.mode === "dashboard-only") {
      ui.note(outcome.suggestedDocblock, "Suggested docblock");
    }
    ui.note(
      `${outcome.nextSteps.length > 0 ? "Once the cleanup above is done and the app builds, ship the result" : "Ship the result"}, e.g. eas update --channel production --message "conclude ${experimentKey} → ${winner}"`,
      "Next steps"
    );
    ui.outro(
      outcome.mode === "full"
        ? `Concluded ${experimentKey} → ${winner}`
        : `Concluded ${experimentKey} → ${winner} (dashboard only)`
    );
  }

  const payload = {
    ok: true,
    command: "conclude",
    experimentKey,
    winner,
    ...(alreadyConcluded ? { alreadyConcluded } : {}),
    mode: outcome.mode,
    removeLoser: outcome.mode === "full",
    actions: outcome.actions,
    ...(outcome.entryPath ? { entryPath: outcome.entryPath } : {}),
    registry: outcome.registry,
    cleanup: {
      leftovers: outcome.leftovers,
      suggestedDocblock: outcome.suggestedDocblock,
      nextSteps: outcome.nextSteps,
    },
    stats,
  };
  json.emit(payload);
  return payload;
}
