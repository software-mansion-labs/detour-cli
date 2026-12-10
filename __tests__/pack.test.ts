import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import { builtinModules } from "node:module";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";

const REPO = path.resolve(__dirname, "..");

/** `npm pack` runs `prepack`, so the tarball holds a fresh `dist`. */
let tmp: string;
let pkgDir: string;
let packedFiles: string[];

function packageOf(specifier: string): string {
  const parts = specifier.split("/");
  return specifier.startsWith("@") ? parts.slice(0, 2).join("/") : parts[0]!;
}

function jsFiles(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return jsFiles(full);
    return entry.name.endsWith(".js") ? [full] : [];
  });
}

function runCli(args: string[], env: NodeJS.ProcessEnv = {}) {
  return spawnSync(process.execPath, [path.join(pkgDir, "bin", "detour.js"), ...args], {
    cwd: tmp,
    encoding: "utf8",
    env: { ...process.env, ...env },
  });
}

describe("the npm package", { timeout: 180_000 }, () => {
  before(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), "detour-cli-pack-"));
    const out = execFileSync("npm", ["pack", "--json", "--pack-destination", tmp], {
      cwd: REPO,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
    const [packed] = JSON.parse(out.slice(out.indexOf("["))) as Array<{ filename: string; files: Array<{ path: string }> }>;
    packedFiles = packed!.files.map((file) => file.path);
    execFileSync("tar", ["-xzf", path.join(tmp, packed!.filename), "-C", tmp]);
    pkgDir = path.join(tmp, "package");
    fs.symlinkSync(path.join(REPO, "node_modules"), path.join(pkgDir, "node_modules"), "dir");
  });

  after(() => {
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it("ships the bin, the compiled CLI and nothing from src", () => {
    for (const file of ["bin/detour.js", "dist/cli/index.js", "package.json", "README.md"]) {
      assert.ok(packedFiles.includes(file), `${file} is missing from the tarball`);
    }
    assert.deepEqual(packedFiles.filter((file) => file.startsWith("src/") || file === "detour-cli"), []);
  });

  it("runs from the unpacked tarball and prints the bare version, in CI too", () => {
    const version = (JSON.parse(fs.readFileSync(path.join(REPO, "package.json"), "utf8")) as { version: string }).version;
    for (const env of [{ CI: "" }, { CI: "true", GITHUB_ACTIONS: "true" }]) {
      const result = runCli(["--version"], env);
      assert.equal(result.status, 0, result.stderr);
      assert.equal(result.stdout, `${version}\n`);
    }
  });

  it("answers whoami --json with one JSON object and a failing exit code when not logged in", () => {
    const home = fs.mkdtempSync(path.join(tmp, "home-"));
    const result = runCli(["whoami", "--json"], { HOME: home, USERPROFILE: home });
    assert.equal(result.status, 1, result.stderr);
    const payload = JSON.parse(result.stdout) as { ok: boolean; command: string; loggedIn: boolean };
    assert.deepEqual([payload.ok, payload.command, payload.loggedIn], [false, "whoami", false]);
  });

  it("loads the ESM-only `open` the way login does", () => {
    const script = `require("./dist/cli/util/esm.js").importEsm("open").then((m) => process.stdout.write(typeof m.default))`;
    const result = spawnSync(process.execPath, ["-e", script], { cwd: pkgDir, encoding: "utf8" });
    assert.equal(result.stdout, "function", result.stderr);
  });

  it("needs at runtime only Node builtins and its own dependencies", () => {
    const manifest = JSON.parse(fs.readFileSync(path.join(pkgDir, "package.json"), "utf8")) as {
      dependencies: Record<string, string>;
    };
    const allowed = new Set([...Object.keys(manifest.dependencies), ...builtinModules]);
    const missing = new Set<string>();
    for (const file of jsFiles(path.join(pkgDir, "dist"))) {
      const source = fs.readFileSync(file, "utf8");
      for (const match of source.matchAll(/(?:\brequire|importEsm\))\("([^"]+)"\)/g)) {
        const specifier = match[1]!;
        if (specifier.startsWith(".") || specifier.startsWith("node:")) continue;
        if (!allowed.has(packageOf(specifier))) missing.add(`${specifier} (${path.relative(pkgDir, file)})`);
      }
    }
    assert.deepEqual([...missing], []);
  });
});
