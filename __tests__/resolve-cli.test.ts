import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { CLI_PACKAGE_NAME, PACKAGE_NAME } from "../src/constants";
import { resolveMcpEntry } from "../src/cli/domain/mcp-entry";
import type { PackageManager } from "../src/cli/domain/package-manager";
import { cliCommandFor, isCliInstalled, resolveCliCommand } from "../src/cli/domain/resolve-cli";

const MANAGERS: PackageManager[] = ["npm", "pnpm", "yarn", "bun"];

const LOCKFILES: Record<PackageManager, string> = {
  npm: "package-lock.json",
  pnpm: "pnpm-lock.yaml",
  yarn: "yarn.lock",
  bun: "bun.lock",
};

const dirs: string[] = [];

/** A fresh project directory with `manager`'s lockfile, removed after each test. */
function project(manager: PackageManager): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "detour-cli-project-"));
  dirs.push(dir);
  fs.writeFileSync(path.join(dir, LOCKFILES[manager]), "");
  return dir;
}

/** Puts the CLI's bin in `dir/node_modules/.bin`, as an install does. */
function installCli(dir: string): void {
  const binDir = path.join(dir, "node_modules", ".bin");
  fs.mkdirSync(binDir, { recursive: true });
  fs.writeFileSync(path.join(binDir, "detour"), "");
}

afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe("cliCommandFor", () => {
  it("downloads the CLI package, never the SDK, when the CLI is not installed", () => {
    assert.equal(cliCommandFor("npm", false), `npx ${CLI_PACKAGE_NAME}`);
    assert.equal(cliCommandFor("pnpm", false), `pnpm dlx ${CLI_PACKAGE_NAME}`);
    assert.equal(cliCommandFor("yarn", false), `npx ${CLI_PACKAGE_NAME}`);
    assert.equal(cliCommandFor("bun", false), `bunx ${CLI_PACKAGE_NAME}`);
    for (const manager of MANAGERS) assert.doesNotMatch(cliCommandFor(manager, false), new RegExp(PACKAGE_NAME));
  });

  it("runs the installed detour bin when the CLI is installed", () => {
    assert.equal(cliCommandFor("npm", true), "npx detour");
    assert.equal(cliCommandFor("pnpm", true), "pnpm exec detour");
    assert.equal(cliCommandFor("yarn", true), "yarn detour");
    assert.equal(cliCommandFor("bun", true), "bunx detour");
  });
});

describe("resolveCliCommand", () => {
  it("downloads the CLI package in a project without it", () => {
    assert.equal(resolveCliCommand(project("pnpm")), `pnpm dlx ${CLI_PACKAGE_NAME}`);
  });

  it("runs the installed bin in a project with it", () => {
    const dir = project("yarn");
    installCli(dir);
    assert.equal(resolveCliCommand(dir), "yarn detour");
  });

  it("finds a bin hoisted to a monorepo root", () => {
    const root = project("npm");
    installCli(root);
    const app = path.join(root, "apps", "mobile");
    fs.mkdirSync(app, { recursive: true });
    assert.equal(isCliInstalled(app), true);
    assert.equal(resolveCliCommand(app), "npx detour");
  });
});

describe("resolveMcpEntry", () => {
  it("starts the MCP server from the CLI package under every package manager", () => {
    assert.deepEqual(resolveMcpEntry({ packageManager: "npm", configArg: "detour-experiments.config.json" }), {
      command: "npx",
      args: [CLI_PACKAGE_NAME, "mcp", "--config", "detour-experiments.config.json"],
    });
    assert.deepEqual(resolveMcpEntry({ packageManager: "pnpm", configArg: "apps/mobile/detour-experiments.config.json" }), {
      command: "pnpm",
      args: ["dlx", CLI_PACKAGE_NAME, "mcp", "--config", "apps/mobile/detour-experiments.config.json"],
    });
    assert.deepEqual(resolveMcpEntry({ packageManager: "yarn", configArg: "c.json" }), {
      command: "npx",
      args: [CLI_PACKAGE_NAME, "mcp", "--config", "c.json"],
    });
    assert.deepEqual(resolveMcpEntry({ packageManager: "bun", configArg: "c.json" }), {
      command: "bunx",
      args: [CLI_PACKAGE_NAME, "mcp", "--config", "c.json"],
    });
  });
});
