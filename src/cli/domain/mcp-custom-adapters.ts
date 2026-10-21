import fs from "node:fs";
import path from "node:path";
import { homedir } from "node:os";
import { DEFAULT_ENTRY_NAME, entryNameOf, type McpEntry } from "./mcp-entry";
import { dirExists, readJsonObject, readJsonObjectForWrite, writeJsonObject } from "./mcp-json";
import type { McpConfigAdapter } from "./mcp-adapters";

function tomlStringArray(items: string[]): string {
  return `[${items.map((item) => `"${item}"`).join(", ")}]`;
}

/** Drops `[mcp_servers.<name>]` and its subtables, up to the next unrelated table header. */
function stripTomlServer(content: string, name: string): string {
  const kept: string[] = [];
  let inServer = false;
  for (const line of content.split("\n")) {
    const header = line.match(/^\s*\[\[?\s*([^\]]+?)\s*\]\]?\s*(#.*)?$/);
    if (header) {
      const table = header[1]!;
      inServer = table === `mcp_servers.${name}` || table.startsWith(`mcp_servers.${name}.`);
    }
    if (!inServer) kept.push(line);
  }
  return kept.join("\n");
}

function tomlServerSection(content: string, name: string): string {
  const lines = content.split("\n");
  const start = lines.findIndex((l) => l.trim().replace(/\s*#.*$/, "") === `[mcp_servers.${name}]`);
  if (start < 0) return "";
  const end = lines.findIndex((l, i) => i > start && /^\s*\[/.test(l));
  return lines.slice(start, end < 0 ? undefined : end).join("\n");
}

export const zedAdapter: McpConfigAdapter = {
  name: "Zed",
  detect(root = process.cwd()) {
    return dirExists(path.join(root, ".zed")) || dirExists(path.join(homedir(), ".config", "zed"));
  },
  projectPath(root: string) {
    return path.join(root, ".zed", "settings.json");
  },
  globalPath() {
    return path.join(homedir(), ".config", "zed", "settings.json");
  },
  hasEntry(configPath: string) {
    const data = readJsonObject(configPath);
    const servers = data["context_servers"] as Record<string, unknown> | undefined;
    return Boolean(servers && servers[DEFAULT_ENTRY_NAME]);
  },
  readArgs(configPath: string, name = DEFAULT_ENTRY_NAME) {
    const servers = readJsonObject(configPath)["context_servers"] as Record<string, { args?: unknown }> | undefined;
    const args = servers?.[name]?.args;
    return Array.isArray(args) ? args.map(String) : null;
  },
  write(configPath: string, projectRoot: string, entry: McpEntry) {
    void projectRoot;
    const created = !fs.existsSync(configPath);
    const existing = readJsonObjectForWrite(configPath);
    const existingServers = (existing["context_servers"] as Record<string, unknown> | undefined) ?? {};
    const name = entryNameOf(entry);
    const newEntry = {
      source: "custom",
      command: entry.command,
      args: entry.args,
    };

    const mergedServers: Record<string, unknown> = {
      ...existingServers,
      [name]: newEntry,
    };

    if (
      !created &&
      JSON.stringify(existingServers[name]) === JSON.stringify(newEntry)
    ) {
      return { status: "unchanged", path: configPath };
    }

    writeJsonObject(configPath, {
      ...existing,
      context_servers: mergedServers,
    });

    return { status: created ? "created" : "updated", path: configPath };
  },
};

export const openCodeAdapter: McpConfigAdapter = {
  name: "opencode",
  detect(root = process.cwd()) {
    return (
      dirExists(path.join(root, ".opencode")) ||
      fs.existsSync(path.join(root, "opencode.json")) ||
      dirExists(path.join(homedir(), ".config", "opencode"))
    );
  },
  projectPath(root: string) {
    return path.join(root, "opencode.json");
  },
  globalPath() {
    return path.join(homedir(), ".config", "opencode", "opencode.json");
  },
  hasEntry(configPath: string) {
    const data = readJsonObject(configPath);
    const mcp = data["mcp"] as Record<string, unknown> | undefined;
    return Boolean(mcp && mcp[DEFAULT_ENTRY_NAME]);
  },
  readArgs(configPath: string, name = DEFAULT_ENTRY_NAME) {
    const mcp = readJsonObject(configPath)["mcp"] as Record<string, { command?: unknown }> | undefined;
    const command = mcp?.[name]?.command;
    return Array.isArray(command) ? command.slice(1).map(String) : null;
  },
  write(configPath: string, projectRoot: string, entry: McpEntry) {
    void projectRoot;
    const created = !fs.existsSync(configPath);
    const existing = readJsonObjectForWrite(configPath);
    const existingMcp = (existing["mcp"] as Record<string, unknown> | undefined) ?? {};
    const name = entryNameOf(entry);
    const localEntry = {
      type: "local",
      command: [entry.command, ...entry.args],
    };

    const nextMcp: Record<string, unknown> = {
      ...existingMcp,
      [name]: localEntry,
    };

    if (
      !created &&
      JSON.stringify(existingMcp[name]) === JSON.stringify(localEntry)
    ) {
      return { status: "unchanged", path: configPath };
    }

    writeJsonObject(configPath, {
      ...(!existing["$schema"] ? { $schema: "https://opencode.ai/config.json" } : {}),
      ...existing,
      mcp: nextMcp,
    });

    return { status: created ? "created" : "updated", path: configPath };
  },
};

export const codexAdapter: McpConfigAdapter = {
  name: "Codex",
  detect(root = process.cwd()) {
    return dirExists(path.join(root, ".codex")) || dirExists(path.join(homedir(), ".codex"));
  },
  projectPath(root: string) {
    return path.join(root, ".codex", "config.toml");
  },
  globalPath() {
    return path.join(homedir(), ".codex", "config.toml");
  },
  hasEntry(configPath: string) {
    if (!fs.existsSync(configPath)) return false;
    return tomlServerSection(fs.readFileSync(configPath, "utf8"), DEFAULT_ENTRY_NAME) !== "";
  },
  readArgs(configPath: string, name = DEFAULT_ENTRY_NAME) {
    if (!fs.existsSync(configPath)) return null;
    const section = tomlServerSection(fs.readFileSync(configPath, "utf8"), name);
    const line = /^\s*args\s*=\s*\[(.*)\]\s*$/m.exec(section);
    if (!line) return null;
    return [...(line[1] ?? "").matchAll(/"((?:[^"\\]|\\.)*)"/g)].map((m) => m[1]!);
  },
  write(configPath: string, projectRoot: string, entry: McpEntry) {
    void projectRoot;
    const created = !fs.existsSync(configPath);
    const content = created ? "" : fs.readFileSync(configPath, "utf8");
    const name = entryNameOf(entry);
    const argsLine = `args = ${tomlStringArray(entry.args)}\n`;
    const stdioSection = `[mcp_servers.${name}]\ncommand = "${entry.command}"\n${argsLine}`;
    const stripped = stripTomlServer(content, name).replace(/\n{3,}/g, "\n\n").trimEnd();
    const expected = stripped ? `${stripped}\n\n${stdioSection}` : stdioSection;
    const existingSection = tomlServerSection(content, name);
    const unchanged = !created && existingSection.trimEnd() === stdioSection.trimEnd();

    if (unchanged) {
      return { status: "unchanged", path: configPath };
    }

    fs.mkdirSync(path.dirname(configPath), { recursive: true });
    fs.writeFileSync(configPath, expected.endsWith("\n") ? expected : `${expected}\n`, "utf8");
    return { status: created ? "created" : "updated", path: configPath };
  },
};
