import fs from "node:fs";
import path from "node:path";
import type { Project } from "ts-morph";
import { PACKAGE_NAME } from "../../constants";
import type { DashboardAuth } from "../../dashboardApi";
import type { ProjectConfig } from "./config";
import {
  buildSuggestedDocblock,
  hasConcludedDocblock,
  prependSuggestedDocblock,
  type ConclusionEvidence,
} from "./conclusion";
import { patchExperiment } from "./dashboard";
import { componentBase, variantFilesOf, type VariantFile } from "./experiment-file";
import { findReferencesEverywhere, type Reference } from "./references";
import type { RegistryEntry } from "./registry";
import { removeFromRegistry, type RegistryEdit } from "./registry-edit";
import { toPosix } from "./screen-graph";

export type Leftover = {
  /** Relative to the config's directory. */
  file: string;
  line: number;
  text: string;
};

export type ConcludeOutcome = {
  mode: "full" | "dashboard-only";
  actions: string[];
  /**
   * The restored component, relative to the config's directory: its neutral file, or its first
   * platform file when it has no neutral one.
   */
  entryPath?: string;
  registry: RegistryEdit | null;
  /** References outside the experiment's own files, found before anything was deleted. */
  leftovers: Leftover[];
  suggestedDocblock: string;
  nextSteps: string[];
};

/** Whether the declaration's file exports anything else, and so must be edited rather than deleted. */
function declaresOthers(project: Project, entry: RegistryEntry): boolean {
  const file = project.getSourceFile(entry.file) ?? project.addSourceFileAtPathIfExists(entry.file);
  if (!file) return false;
  return [...file.getExportedDeclarations().keys()].some((name) => name !== entry.exportName);
}

/**
 * Concludes a declared experiment or flag; `keepLoser` marks only the dashboard. The dashboard is updated
 * before any file, so a refused update leaves the code alone. The registry is the first file edited.
 */
export async function concludeDeclared(input: {
  config: ProjectConfig;
  /** Opened with every tsconfig file, so references in other packages are found. */
  project: Project;
  entry: RegistryEntry;
  winner: string;
  keepLoser: boolean;
  evidence?: ConclusionEvidence | undefined;
  auth: DashboardAuth;
}): Promise<ConcludeOutcome> {
  const { config, project, entry, winner } = input;
  const rel = (file: string) => toPosix(path.relative(config.dir, file));

  const noun = entry.kind === "flag" ? "flag" : "experiment";
  if (!entry.variants.includes(winner)) {
    throw new Error(`Winner "${winner}" is not a variant of "${entry.key}". Declared variants: ${entry.variants.join(", ")}.`);
  }

  const base = componentBase(entry);
  const variantFiles = base ? variantFilesOf(base) : new Map<string, VariantFile[]>();
  const winnerFiles = variantFiles.get(winner) ?? [];
  if (base && winnerFiles.length === 0) {
    throw new Error(`Variant ${winner} of "${entry.key}" has no file beside ${rel(base)}.`);
  }
  const restored = new Map(
    winnerFiles.map(({ file, platform }) => [file, `${base}${platform ? `.${platform}` : ""}${path.extname(file)}`])
  );
  const occupied = [...restored.values()].find((target) => target !== entry.file && fs.existsSync(target));
  if (occupied && !input.keepLoser) throw new Error(`Refusing to conclude: ${rel(occupied)} already exists.`);
  const entryPath = winnerFiles[0] ? restored.get(winnerFiles[0].file) : undefined;
  const experimentFileIsReplaced = [...restored.values()].includes(entry.file);
  const keepDeclarationFile = !base && declaresOthers(project, entry);

  const suggestedDocblock = buildSuggestedDocblock({
    experimentKey: entry.key,
    winner,
    ...(input.evidence ? { evidence: input.evidence } : {}),
  });

  const deleted = new Set<string>([...[...variantFiles.values()].flat().map(({ file }) => file), entry.file]);
  for (const file of restored.keys()) deleted.delete(file);
  const references = findReferencesEverywhere(config, project, entry, entry.metrics).filter(
    (reference: Reference) => !deleted.has(reference.file)
  );
  const restoredOffsets = new Map<string, number>();

  await patchExperiment(
    {
      key: entry.key,
      winner,
      status: "completed",
      ...(entryPath && !input.keepLoser ? { paths: { entry: rel(entryPath) } } : {}),
    },
    input.auth
  );

  const actions: string[] = [];
  let registry: RegistryEdit | null = null;

  if (!input.keepLoser) {
    registry = removeFromRegistry(project, config, entry);
    for (const [file, target] of restored) {
      const source = fs.readFileSync(file, "utf8");
      const component = hasConcludedDocblock(source) ? source : prependSuggestedDocblock(source, suggestedDocblock);
      restoredOffsets.set(file, component.split("\n").length - source.split("\n").length);
      fs.writeFileSync(target, component, "utf8");
      actions.push(`restore ${rel(target)} from variant ${winner}`);
    }
    for (const { letter, file } of [...variantFiles.values()].flat()) {
      fs.unlinkSync(file);
      actions.push(`delete ${letter === winner ? "winner" : "loser"}: ${rel(file)}`);
    }
    if (!keepDeclarationFile && !experimentFileIsReplaced && fs.existsSync(entry.file)) {
      fs.unlinkSync(entry.file);
      actions.push(`delete ${base ? "experiment file" : "declaration"}: ${rel(entry.file)}`);
    }
    if (registry.status === "edited") actions.push(`remove "${entry.key}" from ${rel(registry.file)}`);
  }

  const leftovers: Leftover[] = references
    .filter((reference) => !(registry?.status === "edited" && reference.file === registry.file))
    .map((reference) => {
      const target = input.keepLoser ? undefined : restored.get(reference.file);
      return target
        ? { file: rel(target), line: reference.line + (restoredOffsets.get(reference.file) ?? 0), text: reference.text }
        : { file: rel(reference.file), line: reference.line, text: reference.text };
    });

  const nextSteps: string[] = [];
  if (input.keepLoser) {
    if (base) {
      for (const [file, target] of restored) {
        nextSteps.push(
          target === entry.file
            ? `Replace the experiment file ${rel(target)} with ${rel(file)} and add the docblock below.`
            : `Rename ${rel(file)} to ${rel(target)} and add the docblock below.`
        );
      }
      for (const { letter, file } of [...variantFiles.values()].flat()) {
        if (letter !== winner) nextSteps.push(`Delete the loser ${rel(file)}.`);
      }
      nextSteps.push(
        experimentFileIsReplaced
          ? `Remove "${entry.exportName}" from the registry.`
          : `Delete the experiment file ${rel(entry.file)} and its registry entry.`
      );
    } else {
      nextSteps.push(`Delete the declaration "${entry.exportName}" in ${rel(entry.file)} and its registry entry.`);
    }
  } else {
    if (keepDeclarationFile) {
      nextSteps.push(`Remove the "${entry.exportName}" declaration from ${rel(entry.file)}; the file declares other things too.`);
    }
    if (registry?.status === "manual") nextSteps.push(...registry.instructions);
  }
  for (const leftover of leftovers) {
    nextSteps.push(
      base
        ? `Remove the leftover at ${leftover.file}:${leftover.line}: ${leftover.text}`
        : `Keep variant ${winner}'s code path and drop the ${noun} at ${leftover.file}:${leftover.line}: ${leftover.text}`
    );
  }
  if (leftovers.length > 0 && entry.kind !== "flag") {
    nextSteps.push(
      "Clean up every listed line, not only the uses of the declaration: the list also holds the code that depends on it, namely the uses of " +
        "what its hook returned, such as `logOutcome(...)` (log the event with DetourAnalytics.logEvent instead, with `{ isDev: __DEV__ }` in its data, if it is still wanted), " +
        `the \`{...triggerAnchorProps(...)}\` props for its metrics, and the \`${PACKAGE_NAME}\` import once nothing else uses it ` +
        "(an import other code still needs is not listed: drop only the names left unused)." +
        (input.keepLoser || keepDeclarationFile
          ? ""
          : " Until then the app does not build, or crashes at those lines: the declaration they read is gone.")
    );
  }
  if (base) {
    const losers = entry.variants.filter((letter) => letter !== winner);
    nextSteps.push(
      `Check the code outside the variant files for what only ${losers.length === 1 ? "variant" : "variants"} ${losers.join(", ")} used, such as a prop or a branch added to a shared component: conclude does not detect it, so it is yours to remove.`
    );
  }

  return {
    mode: input.keepLoser ? "dashboard-only" : "full",
    actions,
    ...(entryPath ? { entryPath: rel(entryPath) } : {}),
    registry: registry ? { ...registry, file: rel(registry.file) } : null,
    leftovers,
    suggestedDocblock,
    nextSteps,
  };
}
