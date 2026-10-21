import path from "node:path";
import pc from "picocolors";
import type { McpConfigAdapter } from "./mcp-adapters";
import {
  DEFAULT_ENTRY_NAME,
  MAX_ENTRY_NAME_LENGTH,
  configArgOf,
  posixRel,
  resolveMcpEntry,
  type McpEntry,
} from "./mcp-entry";
import { detectPackageManager } from "./package-manager";
import { resolveCliCommand } from "./resolve-cli";

interface McpWriteResult {
  adapters: McpConfigAdapter[];
  lines: string[];
  merges: Array<{ path: string; status: string; name: string }>;
}

/**
 * The entry for one editor config. A project config's path is relative to the editor root, where
 * the editor starts the server; a global config has no root, so the path is absolute.
 */
export function resolveMcpWriteEntry(
  editorRoot: string,
  configPath: string,
  opts: { global?: boolean } = {}
): McpEntry {
  return resolveMcpEntry({
    packageManager: detectPackageManager(editorRoot),
    configArg: opts.global ? path.resolve(configPath) : posixRel(editorRoot, configPath),
  });
}

/**
 * `detour-experiments`, unless that entry already serves another config: then
 * `detour-experiments-<config directory name>`, shortened to what editors accept in a tool id.
 */
function entryNameFor(adapter: McpConfigAdapter, target: string, entry: McpEntry, configPath: string): string {
  const existing = configArgOf(adapter.readArgs(target, DEFAULT_ENTRY_NAME));
  if (!existing || existing === configArgOf(entry.args)) return DEFAULT_ENTRY_NAME;
  const sameConfig = configArgOf(entry.args);
  const isFree = (candidate: string) => {
    const taken = configArgOf(adapter.readArgs(target, candidate));
    return !taken || taken === sameConfig;
  };
  const directory = path.basename(path.dirname(path.resolve(configPath)));
  const name = `${DEFAULT_ENTRY_NAME}-${directory}`.slice(0, MAX_ENTRY_NAME_LENGTH).replace(/-+$/, "");
  if (isFree(name)) return name;
  for (let n = 2; n <= 9; n++) {
    const numbered = `${name.slice(0, MAX_ENTRY_NAME_LENGTH - 2)}-${n}`;
    if (isFree(numbered)) return numbered;
  }
  return name;
}

/**
 * `editorRoot` is where project editor configs live: the git toplevel by default. `configPath` is
 * the `detour-experiments.config.json` the server binds to.
 */
export function writeMcpConfigs(args: {
  selectedAdapters: McpConfigAdapter[];
  editorRoot: string;
  configPath: string;
  /** Skip, as status `skipped`, an editor with only a global config that holds no entry for this config. */
  skipNewGlobal?: boolean;
}): McpWriteResult {
  const { selectedAdapters, editorRoot, configPath } = args;
  const lines: string[] = [];
  const merges: McpWriteResult["merges"] = [];

  for (const adapter of selectedAdapters) {
    const projectPath = adapter.projectPath(editorRoot);
    const target = projectPath ?? adapter.globalPath();
    if (!target) {
      lines.push(`${pc.yellow("-")} ${adapter.name} ${pc.dim("(no config path)")}`);
      continue;
    }
    const base = resolveMcpWriteEntry(editorRoot, configPath, { global: !projectPath });
    const name = entryNameFor(adapter, target, base, configPath);
    if (!projectPath && args.skipNewGlobal && configArgOf(adapter.readArgs(target, name)) !== configArgOf(base.args)) {
      merges.push({ path: target, status: "skipped", name });
      lines.push(
        `${pc.yellow("-")} ${adapter.name} skipped: its MCP config is a global file in your home directory, outside this repository (${target}). ` +
          `To add it, run \`${resolveCliCommand(path.dirname(path.resolve(configPath)))} init\` interactively and pick ${adapter.name}, or add a "${name}" server running ` +
          `\`${[base.command, ...base.args].join(" ")}\` to that file by hand.`
      );
      continue;
    }
    try {
      const res = adapter.write(target, editorRoot, { ...base, name });
      merges.push({ path: target, status: res.status, name });
      const outside = projectPath ? "" : `${pc.yellow("global file in your home directory, outside this repository:")} `;
      lines.push(`${pc.green("+")} ${adapter.name} ${outside}${pc.dim(`${target} (${name})`)}`);
    } catch (err) {
      lines.push(`${pc.red("x")} ${adapter.name}: ${pc.dim(String(err))}`);
    }
  }

  return { adapters: selectedAdapters, lines, merges };
}
