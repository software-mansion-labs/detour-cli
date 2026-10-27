import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { linksFingerprintReport } from "../commands/links-fingerprint";
import { resolveLinksTarget, type LinksTarget } from "../domain/links/target";
import { bindingAuth, wrapTool, type McpBinding } from "./handlers";

/** Every links tool, in the order `mcpInstructions` lists them. */
export const LINKS_TOOL_NAMES = ["get_signing_fingerprints"] as const;

const projectDirSchema = z
  .string()
  .optional()
  .describe("The app's directory (default: the bound config's directory, else the server's working directory)");

/** Links tools need no detour-experiments.config.json: the App and the directory resolve per call. */
export function linksTargetFor(binding: McpBinding, args: { projectDir?: string | undefined; appId?: string | undefined }): LinksTarget {
  return resolveLinksTarget({
    projectDir: args.projectDir,
    appId: args.appId,
    configAppId: bindingAuth(binding).appId,
    cwd: binding.config?.dir ?? process.cwd(),
  });
}

/** Registers the links tools; each returns what the matching `links … --json` command prints. */
export function registerLinksTools(server: McpServer, binding: McpBinding): void {
  const cli = binding.cli;

  server.registerTool(
    "get_signing_fingerprints",
    {
      description: `Android signing SHA-256 fingerprints, in the dashboard's format, with which builds each key signs and which dashboard field it belongs in (Debug Certificates or Production certificate). Reads the project's and the home debug keystore, optionally \`./gradlew signingReport\` (gradle: true, slow) and an APK or AAB. Keys it cannot read (EAS, Play App Signing) are listed in remote with where to find them. Equivalent to ${cli} links fingerprint --json. Sending fingerprints to the dashboard is CLI-only: ask the developer to run ${cli} links fingerprint --push.`,
      inputSchema: {
        projectDir: projectDirSchema,
        apk: z.string().optional().describe("An APK or AAB to read the signing certificate from"),
        gradle: z.boolean().optional().describe("Also run ./gradlew signingReport (can take minutes)"),
        variant: z.string().optional().describe("With gradle: only this build variant, e.g. release"),
      },
    },
    async (args) =>
      wrapTool(() =>
        linksFingerprintReport(linksTargetFor(binding, args), {
          ...(args.apk ? { apk: args.apk } : {}),
          ...(args.gradle ? { gradle: true } : {}),
          ...(args.variant ? { variant: args.variant } : {}),
        })
      )
  );
}
