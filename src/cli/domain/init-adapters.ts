import * as p from "@clack/prompts";
import pc from "picocolors";
import {
  ALL_ADAPTERS,
  detectAdapters,
  type McpConfigAdapter,
} from "./mcp-adapters";

interface AdapterSelection {
  selected: McpConfigAdapter[];
  detected: McpConfigAdapter[];
}

function previouslyConfiguredAdapters(
  eligible: McpConfigAdapter[],
  projectRoot: string
): McpConfigAdapter[] {
  return eligible.filter((a) => {
    const proj = a.projectPath(projectRoot);
    if (proj && a.hasEntry(proj)) return true;
    const glob = a.globalPath();
    if (glob && a.hasEntry(glob)) return true;
    return false;
  });
}

export async function chooseAdapters(opts: {
  nonInteractive: boolean;
  projectRoot: string;
}): Promise<AdapterSelection> {
  const eligible = ALL_ADAPTERS;
  const detected = detectAdapters(opts.projectRoot);
  const detectedNames = detected.map((a) => a.name);
  const previouslyConfigured = previouslyConfiguredAdapters(eligible, opts.projectRoot);
  const previouslyConfiguredNames = previouslyConfigured.map((a) => a.name);
  const preselected = [...detected, ...previouslyConfigured.filter((a) => !detected.includes(a))];

  if (opts.nonInteractive) {
    return {
      selected: preselected.length > 0 ? preselected : [eligible[0]!, eligible[1]!],
      detected,
    };
  }

  const choices = eligible.map((a) => {
    const parts: string[] = [];
    if (detectedNames.includes(a.name)) parts.push("detected");
    else if (previouslyConfiguredNames.includes(a.name)) parts.push("already configured");

    const hasProject = a.projectPath(opts.projectRoot) != null;
    const hasGlobal = a.globalPath() != null;
    if (!hasProject && hasGlobal) {
      parts.push(pc.italic(pc.cyan(`ⓘ will be installed into ${a.name}'s global config, outside this repository`)));
    } else if (hasProject && !hasGlobal) {
      parts.push(pc.italic(pc.cyan(`ⓘ will be installed into ${a.name}'s project config`)));
    }

    return {
      value: a,
      label: a.name,
      ...(parts.length > 0 ? { hint: parts.join(", ") } : {}),
    };
  });

  p.log.message(pc.dim("  Use arrow keys to move, space to toggle, enter to confirm."));

  const selected = await p.multiselect({
    message: "Which editors should Detour Experiments be configured for?",
    options: choices,
    initialValues: preselected,
    required: false,
  });

  if (p.isCancel(selected)) {
    p.cancel("Operation cancelled.");
    process.exit(130);
  }

  return { selected: selected as McpConfigAdapter[], detected };
}
