import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { linksDeviceReport, linksDoctorReport } from "../commands/links-doctor";
import { linksFingerprintReport } from "../commands/links-fingerprint";
import {
  linksBaseReport,
  linksCreateReport,
  linksDeleteReport,
  linksListReport,
  linksStatsReport,
  linksUpdateReport,
} from "../commands/links-short";
import { LINK_STAT_PLATFORMS, LINK_STAT_TYPES } from "../domain/links/stats";
import { resolveLinksTarget, type LinksTarget } from "../domain/links/target";
import { bindingAuth, wrapTool, type McpBinding } from "./handlers";

/** Every links tool, in the order `mcpInstructions` lists them. */
export const LINKS_TOOL_NAMES = [
  "run_links_doctor",
  "test_link_on_device",
  "get_signing_fingerprints",
  "list_short_links",
  "create_short_link",
  "update_short_link",
  "delete_short_link",
  "get_link_settings",
  "get_link_stats",
] as const;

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
      annotations: { readOnlyHint: true },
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
    "test_link_on_device",
    {
      description: `Open a link on a booted iOS simulator or a connected Android device, as a tap would, and report where it landed: landedIn app, browser, chooser, other-app or unknown, with the handler and, when it missed the app, checks saying why (the simulator's swc.db record vs the AASA Team ID, Android's App Link verification state, the installed APK's key vs assetlinks.json). Every run counts as a real click in the link stats. The app must be installed first. Equivalent to ${cli} links doctor <url> --device --json.`,
      inputSchema: {
        projectDir: projectDirSchema,
        url: z.string().describe("The link to open, e.g. https://acme.godetour.link/abc123/promo"),
        platform: z.enum(["ios", "android"]).optional().describe("Default: the project's only platform, else a booted iOS simulator, else Android"),
        deviceId: z.string().optional().describe("A simulator UDID or an adb serial"),
      },
    },
    async (args) =>
      wrapTool(() =>
        linksDeviceReport(linksTargetFor(binding, args), {
          url: args.url,
          ...(args.platform ? { platform: args.platform } : {}),
          ...(args.deviceId ? { deviceId: args.deviceId } : {}),
        })
      )
  );

  server.registerTool(
    "get_signing_fingerprints",
    {
      description: `Android signing SHA-256 fingerprints, in the dashboard's format, with which builds each key signs and which dashboard field it belongs in (Debug Certificates or Production certificate). Reads the project's and the home debug keystore, optionally \`./gradlew signingReport\` (gradle: true, slow) and an APK or AAB. Keys it cannot read (EAS, Play App Signing) are listed in remote with where to find them. Equivalent to ${cli} links fingerprint --json. Sending fingerprints to the dashboard is CLI-only: ask the developer to run ${cli} links fingerprint --push.`,
      annotations: { readOnlyHint: true },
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
  const metadataSchema = z
    .record(z.string(), z.unknown())
    .describe("Link preview metadata: { title?, description?, openGraph?: { title?, description?, url?, images?: [{ url, alt? }] }, twitter?: { card?, title?, description?, images?: [{ url }] } }");
  const refSchema = z.string().describe("The short link's id, hash or URL");
  const webOnlyUrlSchema = z.url({ protocol: /^https?$/ }).describe("A web page the link always opens in the browser, e.g. https://acme.com/promo");
  const writeNote = "Confirm with the developer before calling.";

  server.registerTool(
    "list_short_links",
    {
      description: `The App's short links, newest first (at most 1000), each with url, parameters (the path and query it opens), name, metadata, id and hash. search filters by name, parameters, URL or hash. Needs a CLI Key (${cli} login). Equivalent to ${cli} links list --json.`,
      annotations: { readOnlyHint: true },
      inputSchema: { appId: appIdSchema, search: z.string().optional() },
    },
    async (args) => wrapTool(() => linksListReport(linksTargetFor(binding, args), args.search ? { search: args.search } : {}))
  );

  server.registerTool(
    "create_short_link",
    {
      description: `Create a short link on the App's link host. Pass exactly one of parameters, the path and query the link opens in the app (e.g. "/products/42?ref=summer"), and webOnlyUrl, a web page it always opens in the browser. The free plan holds 50 short links. ${writeNote} Equivalent to ${cli} links create --json.`,
      annotations: { destructiveHint: false },
      inputSchema: {
        appId: appIdSchema,
        parameters: z.string().min(1).optional().describe('The path and query the link opens, e.g. "/products/42?ref=summer"'),
        webOnlyUrl: webOnlyUrlSchema.optional(),
        name: z.string().optional().describe("A label shown in the dashboard"),
        metadata: metadataSchema.optional(),
      },
    },
    async (args) =>
      wrapTool(() =>
        linksCreateReport(linksTargetFor(binding, args), {
          ...(args.parameters !== undefined ? { parameters: args.parameters } : {}),
          ...(args.webOnlyUrl !== undefined ? { webOnlyUrl: args.webOnlyUrl } : {}),
          ...(args.name !== undefined ? { name: args.name } : {}),
          ...(args.metadata !== undefined ? { metadata: args.metadata } : {}),
        })
      )
  );

  server.registerTool(
    "update_short_link",
    {
      description: `Change a short link's parameters, webOnlyUrl, name or metadata. Absent fields stay as they are; null clears name or metadata. parameters changes only on a link that opens the app, webOnlyUrl only on a web-only link. The URL never changes. ${writeNote} Equivalent to ${cli} links update --json.`,
      annotations: { destructiveHint: true, idempotentHint: true },
      inputSchema: {
        appId: appIdSchema,
        ref: refSchema,
        parameters: z.string().min(1).optional(),
        webOnlyUrl: webOnlyUrlSchema.optional(),
        name: z.string().nullable().optional(),
        metadata: metadataSchema.nullable().optional(),
      },
    },
    async (args) =>
      wrapTool(() =>
        linksUpdateReport(linksTargetFor(binding, args), {
          ref: args.ref,
          ...(args.parameters !== undefined ? { parameters: args.parameters } : {}),
          ...(args.webOnlyUrl !== undefined ? { webOnlyUrl: args.webOnlyUrl } : {}),
          ...(args.name !== undefined ? { name: args.name } : {}),
          ...(args.metadata !== undefined ? { metadata: args.metadata } : {}),
        })
      )
  );

  server.registerTool(
    "delete_short_link",
    {
      description: `Delete a short link; whoever opens it afterwards gets the App's fallback. It cannot be undone. ${writeNote} Equivalent to ${cli} links delete --yes --json.`,
      annotations: { destructiveHint: true },
      inputSchema: { appId: appIdSchema, ref: refSchema },
    },
    async (args) => wrapTool(() => linksDeleteReport(linksTargetFor(binding, args), { ref: args.ref }))
  );

  server.registerTool(
    "get_link_settings",
    {
      description: `The App's base link: url (https://<host>/<appHash>), app_hash, the fallback redirect_url and how parameters pass through. Equivalent to ${cli} links base --json.`,
      annotations: { readOnlyHint: true },
      inputSchema: { appId: appIdSchema },
    },
    async (args) => wrapTool(() => linksBaseReport(linksTargetFor(binding, args)))
  );

  server.registerTool(
    "get_link_stats",
    {
      description: `Daily link stats, one row per day. type overview (default): clicks, opens of the installed app, fallback redirects, organic and non-organic installs, retention. type links: per short link and parameter (short_link, path, clicks, matched_installs, fallbacks); shortLink filters those rows. type events: App Events per name and platform. links and events need a paid plan. The range defaults to the last 30 days and is at most 120. meta.truncated means more rows exist: pass all: true. Equivalent to ${cli} links stats --json.`,
      annotations: { readOnlyHint: true },
      inputSchema: {
        appId: appIdSchema,
        type: z.enum(LINK_STAT_TYPES).optional(),
        since: z.string().optional().describe("First day, e.g. 2026-10-01"),
        until: z.string().optional().describe("Last day (default: today)"),
        platform: z.enum(LINK_STAT_PLATFORMS).optional(),
        shortLink: z.string().optional().describe("A short link's hash or URL; implies type links"),
        all: z.boolean().optional().describe("Every row, up to 10 000"),
      },
    },
    async (args) =>
      wrapTool(() =>
        linksStatsReport(linksTargetFor(binding, args), {
          ...(args.type ? { type: args.type } : {}),
          ...(args.since ? { since: args.since } : {}),
          ...(args.until ? { until: args.until } : {}),
          ...(args.platform ? { platform: args.platform } : {}),
          ...(args.shortLink ? { shortLink: args.shortLink } : {}),
          ...(args.all ? { all: true } : {}),
        })
      )
  );
}
