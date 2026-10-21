import path from "node:path";
import { PACKAGE_NAME } from "../../constants";
import type { PackageManager } from "./package-manager";
import { cliCommandFor } from "./resolve-cli";

export const LOCAL_MCP_ARGS = [PACKAGE_NAME, "mcp"];

/**
 * One Detour Experiments MCP server in an editor's config: `detour-experiments mcp --config <path>`,
 * bound to one app. `name` is the server's key; it defaults to `detour-experiments`.
 */
export type McpEntry = {
  name?: string;
  command: string;
  args: string[];
};

export const DEFAULT_ENTRY_NAME = "detour-experiments";

/**
 * Editors expose a tool as `mcp__<server>__<tool>` and reject ids over 64
 * characters. The longest tool name here is 26, which leaves 31 for the server.
 */
export const MAX_ENTRY_NAME_LENGTH = 31;

export function posixRel(from: string, to: string): string {
  return path.relative(path.resolve(from), path.resolve(to)).split(path.sep).join("/");
}

/** The download form of `cliCommandFor`, so an editor runs the package without an install. */
function runnerFor(pm: PackageManager): { command: string; args: string[] } {
  const [command, ...args] = cliCommandFor(pm, false).split(" ");
  return { command: command!, args: [...args, "mcp"] };
}

/**
 * `<runner> <PACKAGE_NAME> mcp --config <configArg>`. `configArg` is the path as the editor will pass it:
 * relative to the editor root, or absolute.
 */
export function resolveMcpEntry(args: {
  packageManager: PackageManager;
  configArg: string;
}): McpEntry {
  const runner = runnerFor(args.packageManager);
  return { command: runner.command, args: [...runner.args, "--config", args.configArg] };
}

/** The `--config` value in an entry's args, if it has one. */
export function configArgOf(args: readonly string[] | null | undefined): string | null {
  if (!args) return null;
  const index = args.indexOf("--config");
  return index >= 0 ? (args[index + 1] ?? null) : null;
}

export function entryNameOf(entry: McpEntry): string {
  return entry.name ?? DEFAULT_ENTRY_NAME;
}

export function createServerEntry(
  entry: McpEntry,
  options?: { type?: string }
): Record<string, unknown> {
  return {
    ...(options?.type ? { type: options.type } : {}),
    command: entry.command,
    args: entry.args,
  };
}
