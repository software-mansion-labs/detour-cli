import { BASE_SETUP, type SetupItem } from "../../domain/setup";
import { boundary, cliInvocation, text } from "./shared";

function describeItem(item: SetupItem): string {
  return `**${item.consumer}** — ${item.why}\n\`\`\`\n${item.snippet}\n\`\`\``;
}

/**
 * Sets an app up: the config, the registry and the provider. Detour Experiments reports the provider
 * edit but never makes it, because only someone reading the app knows where its root is.
 */
export const setupExperimentsPrompt = {
  description:
    "Set an app up: run the CLI's init and add the provider at the app root. Verify with run_doctor",
  argsSchema: {},
  build(_args: Record<string, never>, cli: string) {
    return text(`${boundary(cli)}

## Goal: setup-experiments
Set this app up. Feature flags, code-level experiments and component experiments all need the same thing: the config, the registry and the provider.

### CLI invocation
${cliInvocation(cli)}

### Steps
1. If there is no \`detour-experiments.config.json\` in the app's directory, run \`${cli} init --yes --json\` there (add \`--app-id <id>\` when the developer knows the App; \`--library\` for a shared package that only declares experiments). It installs the package, writes two files — the config and an empty registry — and adds the Detour Experiments entry to the editors' MCP configs. An editor with no project-level config (Antigravity, Windsurf) has only a global file in the home directory, outside the repository: \`--yes\` updates it only when it already holds this app's entry, and otherwise skips that editor; the developer adds it by running \`${cli} init\` interactively. \`mcpMerges\` lists each editor file with its status (\`created\`, \`updated\`, \`unchanged\`, or \`skipped\` for such a global file), and \`--skip-mcp-config\` writes none of them. With no stored App it writes the config without \`appId\` and lists \`login\` in \`nextSteps\`; with several it stops before changing anything and asks for \`--app-id\`. When a CLI Key is already stored for the App, init checks it with the dashboard: a rejected key makes \`loggedIn\` false and puts \`login\` in \`nextSteps\`; if the dashboard could not be reached, \`nextSteps\` says so and lists \`${cli} whoami\` to run later. Ask the developer to run \`${cli} login\` in their terminal whenever it is needed: a person finishes it in a browser (sign in, choose the App, click "Authorize CLI"; the CLI waits up to 5 minutes), so you cannot, and it adds the App to the config.
2. ${BASE_SETUP.map(describeItem).join("\n\n")}
3. Call MCP tool \`run_doctor\` and fix every \`error\`. Flags (\`useFeatureFlag\`), code-level experiments (\`useExperiment\`) and component experiments (\`scaffold_experiment\` with \`component\`) work from here: no resolver, bundler or test-runner configuration is involved.`);
  },
} as const;
