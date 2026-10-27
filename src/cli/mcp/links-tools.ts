import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { linksDoctorReport } from "../commands/links-doctor";
import { linksFingerprintReport } from "../commands/links-fingerprint";
import { resolveLinksTarget, type LinksTarget } from "../domain/links/target";
import { bindingAuth, wrapTool, type McpBinding } from "./handlers";

/** Every links tool, in the order `mcpInstructions` lists them. */
export const LINKS_TOOL_NAMES = ["run_links_doctor", "get_signing_fingerprints"] as const;

const projectDirSchema = z
  .string()
  .optional()
  .describe("The app's directory (default: the bound config's directory, else the server's working directory)");

const appIdSchema = z
  .string()
  .optional()
  .describe("The App to act on (default: the bound config's, else EXPO_PUBLIC_DETOUR_APP_ID, else the only stored App)");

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
    "run_links_doctor",
    {
      description: `Check the app's deep-link setup: read its bundle ID, Team ID, associated domains, package name and intent filters (Expo config, Xcode project, AndroidManifest.xml, Gradle), then compare them with the apple-app-site-association and assetlinks.json its link hosts serve, Apple's CDN copy, Google's Digital Asset Links verdict, the local signing keys and, when logged in, the App's link host on the dashboard. With url, also checks that iOS would open that path in the app. Every check has an id, a level and a fix; skipped lists what did not run. Equivalent to ${cli} links doctor --json. Reports only: apply the fixes yourself, then run it again until there are no errors.`,
      inputSchema: {
        projectDir: projectDirSchema,
        appId: appIdSchema,
        url: z.string().optional().describe("A link to check, e.g. https://acme.godetour.link/abc123/promo"),
        platform: z.enum(["ios", "android"]).optional().describe("Check only one platform"),
        offline: z.boolean().optional().describe("Skip every network check"),
      },
    },
    async (args) =>
      wrapTool(() =>
        linksDoctorReport(linksTargetFor(binding, args), {
          ...(args.url ? { url: args.url } : {}),
          ...(args.platform ? { platform: args.platform } : {}),
          ...(args.offline ? { offline: true } : {}),
        })
      )
  );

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
