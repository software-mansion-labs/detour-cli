import { newExperimentPrompt } from "./new-experiment";
import { concludeExperimentPrompt } from "./conclude-experiment";
import { setupExperimentsPrompt } from "./setup-experiments";
import { captureScreensPrompt } from "./capture-screens";

export * from "./shared";
export * from "./new-experiment";
export * from "./conclude-experiment";
export * from "./setup-experiments";
export * from "./capture-screens";

/** One prompt per code edit the CLI leaves to the LLM. */
export const MCP_PROMPTS = {
  "new-experiment": newExperimentPrompt,
  "conclude-experiment": concludeExperimentPrompt,
  "setup-experiments": setupExperimentsPrompt,
  "capture-screens": captureScreensPrompt,
} as const;
