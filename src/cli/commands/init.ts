import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import pc from "picocolors";
import type { CliUI } from "../ui/contract";
import { CLI_PACKAGE_NAME, PACKAGE_NAME, SETUP_DOCS_URL } from "../../constants";
import { APP_ID_ENV, BASE_URL, CLI_KEY_ENV } from "../../config";
import { CLI_VERSION } from "../../version";
import { readAppEnv, type EnvValue } from "../domain/app-env";
import { CONFIG_FILENAME, readConfigFile } from "../domain/config";
import {
  appLabel,
  getCredentials,
  hasStoredCredentials,
  readCredentialsFile,
  saveAppNames,
  storedAppLabel,
} from "../domain/credentials";
import { getWhoAmI, whoAmINames } from "../domain/dashboard";
import { chooseAdapters } from "../domain/init-adapters";
import { writeMcpConfigs } from "../domain/init-mcp-write";
import { addSdkCommand, declaresReactNative, declaresSdk, detectPackageManager } from "../domain/package-manager";
import { resolveCliCommand } from "../domain/resolve-cli";
import { createJsonEmitter } from "../util/json-output";
import { runLoginCommand } from "./login";

type InitFlags = {
  yes?: boolean;
  json?: boolean;
  /** The dashboard App; otherwise picked from stored credentials, or by logging in. */
  appId?: string;
  /** A shared package's config: no App, used only to run `detour doctor`. */
  library?: boolean;
  /** Where editor MCP configs are written; default the git toplevel. */
  editorRoot?: string;
  skipMcpConfig?: boolean;
  /** Do not add the package to package.json. */
  skipInstall?: boolean;
};

type InstallResult =
  | { status: "present" | "skipped" | "installed"; command: string }
  | { status: "failed"; command: string; message: string };

/** Adds the package to `dir` with its package manager, unless package.json already declares it. */
async function installSdk(ui: CliUI, dir: string, flags: InitFlags, interactive: boolean, quiet: boolean): Promise<InstallResult | null> {
  if (!fs.existsSync(path.join(dir, "package.json"))) return null;
  const argv = addSdkCommand(detectPackageManager(dir));
  const command = argv.join(" ");
  if (declaresSdk(dir)) return { status: "present", command };
  if (flags.skipInstall || (interactive && !(await ui.confirm(`Install ${PACKAGE_NAME} with \`${command}\`?`, { defaultYes: true })))) {
    return { status: "skipped", command };
  }

  if (!quiet) ui.log(pc.cyan(`Running ${command}`));
  const result = spawnSync(argv[0]!, argv.slice(1), {
    cwd: dir,
    stdio: quiet ? "pipe" : "inherit",
    encoding: "utf8",
    shell: process.platform === "win32",
  });
  if (result.status === 0) return { status: "installed", command };
  const message = result.error?.message ?? (result.stderr?.trim() || `exited with code ${result.status}`);
  return { status: "failed", command, message };
}

/** Any of these makes `init` exit 1. */
type Incomplete = "install_failed" | "not_logged_in" | "key_rejected" | "app_mismatch" | "no_tsconfig";

/** Runs before any write, so a wrong directory is left untouched. */
function assertAppPackage(dir: string, library: boolean): void {
  const manifest = path.join(dir, "package.json");
  if (!fs.existsSync(manifest)) {
    throw new Error(`No package.json in ${dir}. Run init in the root of the Expo or React Native app.`);
  }
  if (!library && !declaresReactNative(dir)) {
    throw new Error(
      `${manifest} declares neither expo nor react-native. Run init in the root of the Expo or React Native app, ` +
        "or pass --library for a shared package that only declares experiments."
    );
  }
}

/** The canonical shape that `detour new` edits. */
const EMPTY_REGISTRY = `import { defineRegistry } from "${PACKAGE_NAME}";

export default defineRegistry([]);
`;

function gitToplevel(cwd: string): string | null {
  const result = spawnSync("git", ["rev-parse", "--show-toplevel"], { cwd, encoding: "utf8" });
  return result.status === 0 ? result.stdout.trim() : null;
}

/** The App of a run that cannot ask: `--app-id`, else the app's `.env` one, else the only stored one. */
function appIdWithoutAsking(flags: InitFlags, envAppId: string | undefined): string | undefined {
  if (flags.appId) return flags.appId;
  if (envAppId) return envAppId;
  const credentials = readCredentialsFile();
  const stored = Object.keys(credentials).sort();
  if (stored.length > 1) {
    const labels = stored.map((appId) => appLabel(appId, credentials[appId]));
    throw new Error(`Credentials hold several Apps (${labels.join(", ")}). Pass --app-id <id>.`);
  }
  return stored[0];
}

/** How long the picker waits for an App's names before it shows the App by its ID. */
const NAME_LOOKUP_MS = 3000;

/** Stores the dashboard's names for stored Apps that have none; offline, they stay without. */
async function lookUpMissingNames(): Promise<void> {
  const unnamed = Object.entries(readCredentialsFile()).filter(([, entry]) => !entry.appName && entry.cliApiKey);
  await Promise.all(
    unnamed.map(async ([appId, entry]) => {
      const timeout = new Promise<null>((resolve) => setTimeout(resolve, NAME_LOOKUP_MS, null).unref());
      const names = await Promise.race([whoAmINames(appId, entry.cliApiKey!), timeout]);
      if (names) saveAppNames(appId, names);
    })
  );
}

/**
 * Which App the config names: the flag, a stored one, or a login (`viaLogin`). The picker preselects the
 * app's `.env` App when it is stored; a `.env` App without a stored key goes straight to its login.
 */
async function askAppId(
  ui: CliUI,
  cwd: string,
  flags: InitFlags,
  envApp: EnvValue | undefined
): Promise<{ appId: string; viaLogin: boolean }> {
  if (flags.appId) return { appId: flags.appId, viaLogin: false };
  if (envApp && !hasStoredCredentials(envApp.value)) return { appId: envApp.value, viaLogin: false };
  if (Object.keys(readCredentialsFile()).length > 0) {
    await lookUpMissingNames();
    const credentials = readCredentialsFile();
    const LOGIN = "\0login";
    const label = (appId: string) =>
      appId === envApp?.value
        ? `${appLabel(appId, credentials[appId])} — the App ${envApp.file} uses`
        : appLabel(appId, credentials[appId]);
    const choice = await ui.select(
      "Which dashboard App is this?",
      [
        ...Object.keys(credentials)
          .sort()
          .map((appId) => ({ label: label(appId), value: appId })),
        { label: "Log in to another App", value: LOGIN },
      ],
      envApp ? { initialValue: envApp.value } : {}
    );
    if (choice !== LOGIN) return { appId: choice, viaLogin: false };
  }
  return { appId: (await runLoginCommand(ui, cwd, { leaveConfig: true })).appId, viaLogin: true };
}

/**
 * Installs the package, writes the config and an empty registry, and registers the editors' MCP server.
 * A prompt for the App comes last, so a login's `.env` lines stay in view.
 */
export async function runInitCommand(ui: CliUI, cwd: string, flags: InitFlags = {}): Promise<void> {
  const json = createJsonEmitter(Boolean(flags.json), ui);
  const interactive = !flags.yes && !json.enabled;
  const dir = path.resolve(cwd);
  const configPath = path.join(dir, CONFIG_FILENAME);
  const created: string[] = [];
  const rel = (file: string) => path.relative(dir, file).split(path.sep).join("/") || ".";

  if (!json.enabled) ui.intro(`detour init — ${CLI_PACKAGE_NAME} v${CLI_VERSION}`);
  assertAppPackage(dir, Boolean(flags.library));

  const needsApp = !fs.existsSync(configPath) && !flags.library;
  const envApp = needsApp && !flags.appId ? readAppEnv(dir).appId : undefined;
  const unasked = needsApp && !interactive ? appIdWithoutAsking(flags, envApp?.value) : undefined;

  const install = await installSdk(ui, dir, flags, interactive, json.enabled);
  if (install?.status === "failed" && !json.enabled) ui.note(install.message, `${install.command} failed`);

  const editorRoot = path.resolve(dir, flags.editorRoot ?? gitToplevel(dir) ?? dir);
  let mcpMerges: Array<{ path: string; status: string; name: string }> = [];
  if (!flags.skipMcpConfig) {
    const { selected } = await chooseAdapters({ nonInteractive: !interactive, projectRoot: editorRoot });
    const result = writeMcpConfigs({ selectedAdapters: selected, editorRoot, configPath, skipNewGlobal: !interactive });
    mcpMerges = result.merges;
    if (!json.enabled && result.lines.length > 0) ui.note(result.lines.join("\n"), "MCP server");
  }

  let appId: string | undefined;
  let viaLogin = false;
  if (fs.existsSync(configPath)) {
    const existing = readConfigFile(configPath);
    appId = existing.appId;
    if (!json.enabled) ui.log(`${CONFIG_FILENAME} already exists; keeping it.`);
  } else {
    const asked = needsApp && interactive ? await askAppId(ui, dir, flags, envApp) : undefined;
    appId = asked?.appId ?? unasked;
    viaLogin = asked?.viaLogin ?? false;
    if (envApp && appId === envApp.value && !json.enabled) {
      ui.log(
        getCredentials(appId).cliApiKey
          ? `Using App "${storedAppLabel(appId)}": ${envApp.file} sets ${APP_ID_ENV} to it.`
          : `The app uses App "${appId}" (${APP_ID_ENV} in ${envApp.file}), and no CLI Key is stored for it: log in to that App.`
      );
    }
    const registry = fs.existsSync(path.join(dir, "src")) ? "./src/experiments.ts" : "./experiments.ts";
    const hasTsconfig = fs.existsSync(path.join(dir, "tsconfig.json"));
    const config = { ...(appId ? { appId } : {}), registry, ...(hasTsconfig ? { tsconfig: "./tsconfig.json" } : {}) };
    fs.writeFileSync(configPath, `${JSON.stringify(config, null, 2)}\n`, "utf8");
    created.push(configPath);
  }

  const { registryPath, tsconfigPath } = readConfigFile(configPath);
  if (!fs.existsSync(registryPath)) {
    fs.mkdirSync(path.dirname(registryPath), { recursive: true });
    fs.writeFileSync(registryPath, EMPTY_REGISTRY, "utf8");
    created.push(registryPath);
  }

  const library = !appId && Boolean(flags.library);
  const cliApiKey = appId ? getCredentials(appId).cliApiKey : undefined;
  const fromEnv = Boolean(process.env[CLI_KEY_ENV]);
  let loggedIn = appId ? Boolean(cliApiKey) : library;
  let rejected = false;
  let mismatch = false;
  let uncheckedBecause: string | undefined;
  if (appId && loggedIn && !viaLogin) {
    const check = await getWhoAmI({ appId, cliApiKey });
    rejected = !check.loggedIn;
    loggedIn = check.loggedIn;
    uncheckedBecause = check.error;
  }
  const label = appId ? storedAppLabel(appId) : undefined;
  const rejection = `The dashboard at ${BASE_URL} rejected the CLI Key ${fromEnv ? `in ${CLI_KEY_ENV}` : "stored"} for App "${label}".`;
  const relogin = fromEnv
    ? `Set ${CLI_KEY_ENV} to a CLI Key of that App, or unset it and run \`${resolveCliCommand(dir)} login\`.`
    : `Run \`${resolveCliCommand(dir)} login\` to store a new one.`;
  if (appId && !loggedIn && interactive && !(rejected && fromEnv)) {
    if (rejected) ui.log(`${rejection} Log in again to store a new one.`);
    const login = await runLoginCommand(ui, dir, { leaveConfig: true });
    loggedIn = login.appId === appId;
    mismatch = !loggedIn;
    if (!loggedIn) {
      ui.note(`Logged in to App "${storedAppLabel(login.appId)}", but ${CONFIG_FILENAME} names "${label}".`, "App mismatch");
    }
  }

  const cli = resolveCliCommand(dir);
  const tsconfigMissing = !fs.existsSync(tsconfigPath);
  const incomplete: Incomplete[] = [
    ...(install?.status === "failed" ? (["install_failed"] as const) : []),
    ...(mismatch ? (["app_mismatch"] as const) : []),
    ...(appId && !loggedIn && !mismatch ? [rejected ? ("key_rejected" as const) : ("not_logged_in" as const)] : []),
    ...(!appId && !library ? (["not_logged_in"] as const) : []),
    ...(tsconfigMissing ? (["no_tsconfig"] as const) : []),
  ];
  const nextSteps = [
    ...(install && install.status !== "present" && install.status !== "installed" ? [`Run \`${install.command}\`.`] : []),
    ...(appId && !loggedIn
      ? [rejected ? `${rejection} ${relogin}` : `Run \`${cli} login\` to store the App's CLI Key.`]
      : []),
    ...(uncheckedBecause
      ? [
          `The CLI Key ${fromEnv ? `in ${CLI_KEY_ENV}` : "stored"} for App "${label}" could not be checked (${uncheckedBecause}). Run \`${cli} whoami\` later to confirm it works.`,
        ]
      : []),
    ...(!appId && !library
      ? [`Run \`${cli} login\`: it stores the App's CLI Key and adds the App to ${CONFIG_FILENAME}.`]
      : []),
    ...(tsconfigMissing
      ? [
          `Add ${rel(tsconfigPath)}: the registry is resolved through it. In an Expo app run \`npx expo customize tsconfig.json\`.`,
        ]
      : []),
    ...(!library
      ? [
          `Wrap the app root in \`<DetourExperimentsProvider registry={registry} detourConfig={detourConfig}>\` (${SETUP_DOCS_URL}), then run \`${cli} doctor\` to verify. Until the provider is there, doctor prints the full snippet.`,
          `Feature flags and experiments need nothing more: \`${cli} new flag <Key>\`.`,
          `For a component experiment: \`${cli} new experiment <Key> --component <path>\`.`,
        ]
      : []),
  ];

  if (!json.enabled) {
    const shown = (file: string) => pc.cyan(path.relative(dir, file).startsWith("..") ? file : rel(file));
    const mcpWith = (status: string) => mcpMerges.filter((merge) => merge.status === status).map((merge) => merge.path);
    const createdAll = [...created, ...mcpWith("created")];
    const updated = mcpWith("updated");
    const summary =
      [
        createdAll.length > 0 ? `Created ${createdAll.map(shown).join(", ")}` : "",
        updated.length > 0 ? `${createdAll.length > 0 ? "updated" : "Updated"} ${updated.map(shown).join(", ")}` : "",
      ]
        .filter(Boolean)
        .join("; ") || "Nothing to change (already initialized)";
    ui.outro(
      [
        `${incomplete.length > 0 ? pc.yellow("!") : pc.green("✓")} ${summary}`,
        ...nextSteps.map((step) => `  • ${step}`),
      ].join("\n")
    );
  }

  if (incomplete.length > 0) process.exitCode = 1;
  json.emit({
    ok: incomplete.length === 0,
    ...(incomplete.length > 0 ? { incomplete } : {}),
    command: "init",
    configPath,
    registryPath,
    created,
    ...(appId ? { appId } : library ? { library: true } : {}),
    install,
    loggedIn,
    editorRoot,
    mcpMerges,
    nextSteps,
  });
}
