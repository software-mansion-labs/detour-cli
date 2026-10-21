import fs from "node:fs";
import path from "node:path";
import { homedir } from "node:os";
import {
  DEFAULT_ENTRY_NAME,
  createServerEntry,
  entryNameOf,
  type McpEntry,
} from "./mcp-entry";
import {
  dirExists,
  readJsonObject,
  readJsonObjectForWrite,
  writeJsonObject,
} from "./mcp-json";
import {
  zedAdapter,
  openCodeAdapter,
  codexAdapter,
} from "./mcp-custom-adapters";

export { LOCAL_MCP_ARGS, createServerEntry } from "./mcp-entry";

export { zedAdapter, openCodeAdapter, codexAdapter };

export interface McpConfigAdapter {
  name: string;
  detect(root?: string): boolean;
  projectPath(root: string): string | null;
  globalPath(): string | null;
  write(
    configPath: string,
    projectRoot: string,
    entry: McpEntry,
  ): { status: "created" | "updated" | "unchanged"; path: string };
  hasEntry(configPath: string): boolean;
  /** The args of the server named `name` (default `detour-experiments`), or null when there is none. */
  readArgs(configPath: string, name?: string): string[] | null;
}

interface StandardJsonAdapterSpec {
  name: string;
  /** Project config path relative to the root, or null when the tool only reads a global config. */
  projectRel: string | null;
  globalPath: () => string | null;
  detect: (root: string) => boolean;
  /** Top-level key holding the server map. */
  serversKey?: string;
  serverType?: string;
}

function createStandardJsonAdapter(
  spec: StandardJsonAdapterSpec,
): McpConfigAdapter {
  const serversKey = spec.serversKey ?? "mcpServers";
  return {
    name: spec.name,
    detect(root = process.cwd()) {
      return spec.detect(root);
    },
    projectPath(root: string) {
      return spec.projectRel === null ? null : path.join(root, spec.projectRel);
    },
    globalPath() {
      return spec.globalPath();
    },
    hasEntry(configPath: string) {
      const data = readJsonObject(configPath);
      const servers = data[serversKey] as Record<string, unknown> | undefined;
      return Boolean(servers && servers[DEFAULT_ENTRY_NAME]);
    },
    readArgs(configPath: string, name = DEFAULT_ENTRY_NAME) {
      const servers = readJsonObject(configPath)[serversKey] as Record<string, { args?: unknown }> | undefined;
      const args = servers?.[name]?.args;
      return Array.isArray(args) ? args.map(String) : null;
    },
    write(configPath: string, projectRoot: string, entry: McpEntry) {
      void projectRoot;
      const created = !fs.existsSync(configPath);
      const existing = readJsonObjectForWrite(configPath);
      const existingServers =
        (existing[serversKey] as Record<string, unknown> | undefined) ?? {};
      const name = entryNameOf(entry);
      const server = createServerEntry(
        entry,
        spec.serverType ? { type: spec.serverType } : undefined,
      );

      if (
        !created &&
        JSON.stringify(existingServers[name]) === JSON.stringify(server)
      ) {
        return { status: "unchanged", path: configPath };
      }

      writeJsonObject(configPath, {
        ...existing,
        [serversKey]: { ...existingServers, [name]: server },
      });

      return { status: created ? "created" : "updated", path: configPath };
    },
  };
}

function inHomeOrRoot(root: string, rel: string): boolean {
  return (
    dirExists(path.join(root, rel)) || dirExists(path.join(homedir(), rel))
  );
}

function vscodeUserDir(): string {
  if (process.platform === "darwin") {
    return path.join(
      homedir(),
      "Library",
      "Application Support",
      "Code",
      "User",
    );
  }
  if (process.platform === "win32") {
    return path.join(
      process.env["APPDATA"] ?? path.join(homedir(), "AppData", "Roaming"),
      "Code",
      "User",
    );
  }
  return path.join(homedir(), ".config", "Code", "User");
}

export const cursorAdapter = createStandardJsonAdapter({
  name: "Cursor",
  projectRel: path.join(".cursor", "mcp.json"),
  globalPath: () => path.join(homedir(), ".cursor", "mcp.json"),
  detect: (root) => inHomeOrRoot(root, ".cursor"),
});
export const claudeAdapter = createStandardJsonAdapter({
  name: "Claude Code",
  projectRel: ".mcp.json",
  globalPath: () => path.join(homedir(), ".claude.json"),
  detect: (root) =>
    inHomeOrRoot(root, ".claude") ||
    fs.existsSync(path.join(root, ".mcp.json")) ||
    fs.existsSync(path.join(homedir(), ".claude.json")),
  serverType: "stdio",
});
// VS Code's mcp.json keys servers under `servers`, not `mcpServers`.
export const vscodeAdapter = createStandardJsonAdapter({
  name: "VS Code",
  projectRel: path.join(".vscode", "mcp.json"),
  globalPath: () => path.join(vscodeUserDir(), "mcp.json"),
  detect: (root) => inHomeOrRoot(root, ".vscode"),
  serversKey: "servers",
  serverType: "stdio",
});
// Windsurf has no project-level MCP config.
export const windsurfAdapter = createStandardJsonAdapter({
  name: "Windsurf",
  projectRel: null,
  globalPath: () =>
    path.join(homedir(), ".codeium", "windsurf", "mcp_config.json"),
  detect: () => dirExists(path.join(homedir(), ".codeium", "windsurf")),
});
// Antigravity has no project-level MCP config (only global + plugins). It
// shares ~/.gemini with Gemini CLI, so detect its own subdirectories.
export const antigravityAdapter = createStandardJsonAdapter({
  name: "Antigravity",
  projectRel: null,
  globalPath: () =>
    path.join(homedir(), ".gemini", "config", "mcp_config.json"),
  detect: () =>
    ["config", "antigravity", "antigravity-ide"].some((d) =>
      dirExists(path.join(homedir(), ".gemini", d)),
    ),
});

export const ALL_ADAPTERS: McpConfigAdapter[] = [
  cursorAdapter,
  claudeAdapter,
  vscodeAdapter,
  antigravityAdapter,
  windsurfAdapter,
  zedAdapter,
  openCodeAdapter,
  codexAdapter,
];

export function detectAdapters(searchRoot = process.cwd()): McpConfigAdapter[] {
  return ALL_ADAPTERS.filter((a) => a.detect(searchRoot));
}
