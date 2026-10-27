import { newExperimentPrompt } from "./new-experiment";
import { concludeExperimentPrompt } from "./conclude-experiment";
import { setupExperimentsPrompt } from "./setup-experiments";
import { captureScreensPrompt } from "./capture-screens";
import { setupDeepLinksPrompt } from "./setup-deep-links";

export * from "./shared";
export * from "./new-experiment";
export * from "./conclude-experiment";
export * from "./setup-experiments";
export * from "./capture-screens";
export * from "./setup-deep-links";

/** One prompt per code edit the CLI leaves to the LLM. */
export const MCP_PROMPTS = {
  "new-experiment": newExperimentPrompt,
  "conclude-experiment": concludeExperimentPrompt,
  "setup-experiments": setupExperimentsPrompt,
  "capture-screens": captureScreensPrompt,
  "setup-deep-links": setupDeepLinksPrompt,
} as const;
