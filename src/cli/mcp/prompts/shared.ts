/** The ownership rules every prompt opens with; `cli` is the prefix from `resolveCliCommand`. */
export function boundary(cli: string): string {
  return `## Ownership boundary & Host LLM Guidance
- **This MCP server (\`detour-experiments\`)** is bound to one app's detour-experiments.config.json for its experiment tools; the links tools (run_links_doctor, get_signing_fingerprints, the short-link and stats tools) need no config and take projectDir and appId. Its tools create files, read the registry, and report on existing code; they return exactly what the matching \`${cli} … --json\` command prints. Prefer them over shelling out.
- **Detour Experiments CLI** is the complete no-MCP fallback (\`${cli} init|new|doctor|conclude|stats|pause|continue --json\`). It never connects to an LLM.
- **You (the host LLM)** make every edit to existing code: implementing a variant, cleaning up leftovers, wiring setup. The tools say exactly where; do not re-discover with grep what a tool result already located.
- Never claim local files changed unless a tool result reported it or you edited them yourself.
- Safety: confirm with the user before pause/continue/rollout/complete, file deletion, or \`conclude_experiment\`.
- **Interaction Style**:
  * Ask for missing information in plain chat text. Explain WHY it is needed and offer a concrete default the developer can accept or edit.
  * Do **not** call host structured-question, elicitation, or multiple-choice tools (AskQuestion and similar). Those tools require each question to have 2–4 labeled options and reject free-form fields (name, path, metric). A question with fewer than 2 options is discarded and the developer never sees it.
  * Use a structured-choice tool only when the developer must pick among 2–4 genuinely distinct alternatives, each with a distinct label. Never invent a filler second option.
  * If you already have a single recommended path, state it as the approach you are taking and continue. Do not wrap a single recommendation as a question.`;
}

/** Where and how to run a CLI command; `cli` is the prefix from `resolveCliCommand` for the bound app. */
export function cliInvocation(cli: string): string {
  return `Run a command that has no MCP tool from the app's directory (where detour-experiments.config.json is) as \`${cli} <command>\`: that is how this project runs the CLI. From elsewhere, pass \`--config <path to detour-experiments.config.json>\`.`;
}

/** `capture --yes` skips the CLI's development-data question, so an agent needs the answer first. */
export const DEV_DATA_CONFIRMED =
  "the developer has told you that the app on that device holds development data only, with no real user data (ask them: `--yes` skips the CLI's own question)";

export function text(body: string) {
  return {
    messages: [
      {
        role: "user" as const,
        content: {
          type: "text" as const,
          text: body,
        },
      },
    ],
  };
}
