import type { CliUI } from "../ui/contract";
import type { ProjectConfig } from "../domain/config";
import { authFor } from "../domain/credentials";
import {
  assertNotConcluded,
  getExperiment,
  listExperiments,
  patchExperiment,
} from "../domain/dashboard";
import { resolveCliCommand } from "../domain/resolve-cli";
import { pickKey } from "../ui/pick-key";
import { createJsonEmitter } from "../util/json-output";

function pauseConsequence(kind?: string): string {
  return kind === "flag"
    ? "The flag will be off until continued."
    : "Users will receive variant A until continued.";
}

export async function runPauseCommand(
  ui: CliUI,
  projectConfig: ProjectConfig,
  opts: { id?: string; yes?: boolean; json?: boolean }
): Promise<void> {
  const config = authFor(projectConfig);
  const json = createJsonEmitter(Boolean(opts.json), ui);
  const canAsk = !opts.yes && !json.enabled;
  if (!json.enabled) ui.intro("detour pause");

  let id = opts.id;
  if (!id) {
    const experiments = (await listExperiments(config)).filter(
      (e) => e.status === "running"
    );
    if (experiments.length === 0) throw new Error("No running experiments or flags");
    id = await pickKey(ui, {
      command: "pause",
      canAsk,
      question: "Select experiment or flag to pause",
      options: experiments.map((e) => ({
        label: `${e.key} (${e.kind ?? "experiment"}, ${e.status})`,
        value: e.key,
      })),
    });
  }

  const current = await getExperiment(id, config);
  assertNotConcluded(current, resolveCliCommand(projectConfig.dir));

  if (canAsk) {
    const ok = await ui.confirm(`Pause ${id}? ${pauseConsequence(current.kind)}`, {
      defaultYes: true,
    });
    if (!ok) {
      ui.outro("Cancelled");
      json.emit({ ok: false, command: "pause", cancelled: true });
      return;
    }
  }

  await patchExperiment(
    {
      key: id,
      status: "paused",
      winner: null,
    },
    config
  );

  const verified = await getExperiment(id, config);
  if (!json.enabled) {
    ui.note(`Status: ${verified.status}`, "Verified");
    ui.outro(`Paused ${id}. Resume with: ${resolveCliCommand(projectConfig.dir)} continue ${id}`);
  }

  json.emit({
    ok: true,
    command: "pause",
    experimentKey: id,
    experiment: verified,
  });
}

export async function runContinueCommand(
  ui: CliUI,
  projectConfig: ProjectConfig,
  opts: { id?: string; yes?: boolean; json?: boolean }
): Promise<void> {
  const config = authFor(projectConfig);
  const json = createJsonEmitter(Boolean(opts.json), ui);
  const canAsk = !opts.yes && !json.enabled;
  if (!json.enabled) ui.intro("detour continue");

  let id = opts.id;
  if (!id) {
    const experiments = (await listExperiments(config)).filter(
      (e) => e.status === "paused"
    );
    if (experiments.length === 0) throw new Error("No paused experiments or flags");
    id = await pickKey(ui, {
      command: "continue",
      canAsk,
      question: "Select experiment or flag to continue",
      options: experiments.map((e) => ({
        label: `${e.key} (${e.kind ?? "experiment"}, ${e.status})`,
        value: e.key,
      })),
    });
  }

  const current = await getExperiment(id, config);
  assertNotConcluded(current, resolveCliCommand(projectConfig.dir));

  if (canAsk) {
    const ok = await ui.confirm(`Resume ${id} and continue collecting events?`, {
      defaultYes: true,
    });
    if (!ok) {
      ui.outro("Cancelled");
      json.emit({ ok: false, command: "continue", cancelled: true });
      return;
    }
  }

  await patchExperiment(
    {
      key: id,
      status: "running",
      winner: null,
    },
    config
  );

  const verified = await getExperiment(id, config);
  if (!json.enabled) {
    ui.note(
      `Status: ${verified.status}` +
        (verified.rolloutPercent != null
          ? ` · rollout ${verified.rolloutPercent}%`
          : ""),
      "Verified"
    );
    ui.outro(`Resumed ${id}. Hint: ${resolveCliCommand(projectConfig.dir)} stats ${id}`);
  }

  json.emit({
    ok: true,
    command: "continue",
    experimentKey: id,
    experiment: verified,
  });
}
