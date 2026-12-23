import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { pathToFileURL } from "node:url";
import assert from "node:assert/strict";
import { FAKE_APP_ID, FAKE_FLAG_KEY, GOOD_KEY, closedPortUrl, startFakeDashboard, type FakeDashboard } from "./helpers/fake-dashboard";

const REPO = path.resolve(__dirname, "..");
const CLI = path.join(REPO, "src", "cli", "index.ts");
/** Passed by URL: the CLI runs in temp directories where `tsx` cannot be found by name. */
const TSX = pathToFileURL(path.join(REPO, "node_modules", "tsx", "dist", "loader.mjs")).href;
const REDIRECT = pathToFileURL(path.join(__dirname, "fixtures", "redirect-dashboard.ts")).href;
const OTHER_APP_ID = "99999999-8888-7777-6666-555555555555";

type Run = { status: number | null; stdout: string; stderr: string; json: Record<string, unknown> };

let dashboard: FakeDashboard;
let tmp: string;

function freshDir(prefix: string): string {
  return fs.mkdtempSync(path.join(tmp, prefix));
}

function homeWith(keys: Record<string, string> = {}): string {
  const home = freshDir("home-");
  const file = path.join(home, ".config", "detour-experiments", "credentials.json");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const entries = Object.fromEntries(Object.entries(keys).map(([appId, cliApiKey]) => [appId, { cliApiKey }]));
  fs.writeFileSync(file, JSON.stringify(entries));
  return home;
}

function project(dependencies: Record<string, string> | null, opts: { tsconfig?: boolean } = {}): string {
  const dir = freshDir("app-");
  if (dependencies) fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name: "app", dependencies }));
  if (opts.tsconfig !== false) fs.writeFileSync(path.join(dir, "tsconfig.json"), "{}");
  return dir;
}

function lastJson(stdout: string): Record<string, unknown> {
  try {
    return JSON.parse(stdout.trim().split("\n").pop() ?? "") as Record<string, unknown>;
  } catch {
    return {};
  }
}

/** Clears Detour variables and the npm user agent, so the test shell cannot change the result. */
function run(args: string[], opts: { cwd: string; home: string; env?: Record<string, string> }): Promise<Run> {
  const env: NodeJS.ProcessEnv = { ...process.env, HOME: opts.home, USERPROFILE: opts.home, npm_config_user_agent: "" };
  delete env["XDG_CONFIG_HOME"];
  for (const name of ["DETOUR_CLI_KEY", "EXPO_PUBLIC_DETOUR_APP_ID"]) delete env[name];
  Object.assign(env, { DETOUR_TEST_DASHBOARD: dashboard.url, ...opts.env });
  return new Promise((resolve) => {
    const child = spawn(process.execPath, ["--import", TSX, "--import", REDIRECT, CLI, ...args], { cwd: opts.cwd, env });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk: Buffer) => (stdout += chunk.toString()));
    child.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString()));
    child.on("close", (status) => {
      resolve({ status, stdout, stderr, json: lastJson(stdout) });
    });
  });
}

before(async () => {
  dashboard = await startFakeDashboard();
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "detour-exit-"));
});

after(async () => {
  await dashboard.close();
  fs.rmSync(tmp, { recursive: true, force: true });
});

describe("whoami exit codes", { timeout: 60_000 }, () => {
  it("exits 0 with status verified for a key the dashboard accepts", async () => {
    const result = await run(["whoami", "--json"], { cwd: freshDir("cwd-"), home: homeWith(), env: { EXPO_PUBLIC_DETOUR_APP_ID: FAKE_APP_ID, DETOUR_CLI_KEY: GOOD_KEY } });
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual([result.json["ok"], result.json["status"], result.json["loggedIn"]], [true, "verified", true]);
  });

  it("exits 1 with status no_key when no key is stored", async () => {
    const result = await run(["whoami", "--json"], { cwd: freshDir("cwd-"), home: homeWith() });
    assert.equal(result.status, 1);
    assert.deepEqual([result.json["ok"], result.json["status"], result.json["loggedIn"]], [false, "no_key", false]);
  });

  it("exits 1 with status rejected for a key the dashboard rejects", async () => {
    const result = await run(["whoami", "--json"], { cwd: freshDir("cwd-"), home: homeWith({ [FAKE_APP_ID]: "garbage" }), env: { EXPO_PUBLIC_DETOUR_APP_ID: FAKE_APP_ID } });
    assert.equal(result.status, 1);
    assert.equal(result.json["status"], "rejected");
  });

  it("exits 1 with status unverified, not logged in, when the dashboard is unreachable", async () => {
    const result = await run(["whoami", "--json"], {
      cwd: freshDir("cwd-"),
      home: homeWith({ [FAKE_APP_ID]: GOOD_KEY }),
      env: { EXPO_PUBLIC_DETOUR_APP_ID: FAKE_APP_ID, DETOUR_TEST_DASHBOARD: await closedPortUrl() },
    });
    assert.equal(result.status, 1);
    assert.deepEqual([result.json["status"], result.json["loggedIn"]], ["unverified", false]);
  });

  it("checks the only stored App outside any config", async () => {
    const result = await run(["whoami", "--json"], { cwd: freshDir("cwd-"), home: homeWith({ [FAKE_APP_ID]: GOOD_KEY }) });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.json["appId"], FAKE_APP_ID);
  });

  it("exits 1 with status no_app outside any config when several Apps are stored", async () => {
    const result = await run(["whoami", "--json"], { cwd: freshDir("cwd-"), home: homeWith({ [FAKE_APP_ID]: GOOD_KEY, [OTHER_APP_ID]: "other" }) });
    assert.equal(result.status, 1);
    assert.equal(result.json["status"], "no_app");
  });
});

describe("init --yes exit codes", { timeout: 120_000 }, () => {
  const quiet = ["init", "--yes", "--json", "--skip-mcp-config"];

  it("exits 0 when the setup is complete", async () => {
    const result = await run([...quiet, "--skip-install", "--app-id", FAKE_APP_ID], { cwd: project({ expo: "*" }), home: homeWith({ [FAKE_APP_ID]: GOOD_KEY }) });
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.equal(result.json["ok"], true);
  });

  it("refuses a directory without package.json and writes nothing", async () => {
    const dir = project(null, { tsconfig: false });
    const result = await run(quiet, { cwd: dir, home: homeWith() });
    assert.equal(result.status, 1);
    assert.match(String(result.json["error"]), /No package\.json/);
    assert.deepEqual(fs.readdirSync(dir), []);
  });

  it("refuses a package that is not an Expo or React Native app, unless --library", async () => {
    const dir = project({ lodash: "*" });
    const refused = await run(quiet, { cwd: dir, home: homeWith() });
    assert.equal(refused.status, 1);
    assert.match(String(refused.json["error"]), /declares neither expo nor react-native/);
    assert.equal(fs.existsSync(path.join(dir, "detour-experiments.config.json")), false);
    const library = await run([...quiet, "--skip-install", "--library"], { cwd: dir, home: homeWith() });
    assert.equal(library.status, 0, library.stdout + library.stderr);
  });

  it("exits 1 with install_failed when the package manager fails", async () => {
    const bin = freshDir("bin-");
    fs.writeFileSync(path.join(bin, "npm"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
    const result = await run([...quiet, "--app-id", FAKE_APP_ID], {
      cwd: project({ expo: "*" }),
      home: homeWith({ [FAKE_APP_ID]: GOOD_KEY }),
      env: { PATH: `${bin}${path.delimiter}${process.env["PATH"]}` },
    });
    assert.equal(result.status, 1);
    assert.deepEqual(result.json["incomplete"], ["install_failed"]);
  });

  it("exits 1 with not_logged_in when no App is stored", async () => {
    const result = await run([...quiet, "--skip-install"], { cwd: project({ expo: "*" }), home: homeWith() });
    assert.equal(result.status, 1);
    assert.deepEqual(result.json["incomplete"], ["not_logged_in"]);
  });

  it("exits 1 with key_rejected when the stored key is rejected", async () => {
    const result = await run([...quiet, "--skip-install", "--app-id", FAKE_APP_ID], { cwd: project({ expo: "*" }), home: homeWith({ [FAKE_APP_ID]: "garbage" }) });
    assert.equal(result.status, 1);
    assert.deepEqual(result.json["incomplete"], ["key_rejected"]);
  });

  it("exits 0 on the App's key in DETOUR_CLI_KEY, with none stored", async () => {
    const result = await run([...quiet, "--skip-install", "--app-id", FAKE_APP_ID], {
      cwd: project({ expo: "*" }),
      home: homeWith(),
      env: { DETOUR_CLI_KEY: GOOD_KEY },
    });
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.equal(result.json["loggedIn"], true);
  });

  it("exits 1 with key_rejected, naming DETOUR_CLI_KEY, when its key is rejected", async () => {
    const result = await run([...quiet, "--skip-install", "--app-id", FAKE_APP_ID], {
      cwd: project({ expo: "*" }),
      home: homeWith({ [FAKE_APP_ID]: GOOD_KEY }),
      env: { DETOUR_CLI_KEY: "garbage" },
    });
    assert.equal(result.status, 1);
    assert.deepEqual(result.json["incomplete"], ["key_rejected"]);
    assert.match(JSON.stringify(result.json["nextSteps"]), /rejected the CLI Key in DETOUR_CLI_KEY.*unset it and run/);
  });

  it("writes no tsconfig path that does not exist, and exits 1 with no_tsconfig", async () => {
    const dir = project({ expo: "*" }, { tsconfig: false });
    const result = await run([...quiet, "--skip-install", "--app-id", FAKE_APP_ID], { cwd: dir, home: homeWith({ [FAKE_APP_ID]: GOOD_KEY }) });
    assert.equal(result.status, 1);
    assert.deepEqual(result.json["incomplete"], ["no_tsconfig"]);
    const config = JSON.parse(fs.readFileSync(path.join(dir, "detour-experiments.config.json"), "utf8")) as Record<string, unknown>;
    assert.equal("tsconfig" in config, false);
  });
});

describe("capture --param on the command line", { timeout: 60_000 }, () => {
  it("takes the flag several times and plans the deep links with the values", async () => {
    const dir = project({ expo: "*", "expo-router": "*" });
    const files: Record<string, string> = {
      "app.json": JSON.stringify({ expo: { name: "Shop", scheme: "shop" } }),
      "detour-experiments.config.json": JSON.stringify({ appId: FAKE_APP_ID, registry: "./experiments.ts" }),
      "experiments.ts": 'import { defineRegistry } from "@swmansion/react-native-detour-experiments";\nexport default defineRegistry([]);\n',
      "app/user/[id].tsx": "export default function User() { return null; }\n",
      "app/order/[id].tsx": "export default function Order() { return null; }\n",
    };
    for (const [file, content] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
      fs.writeFileSync(path.join(dir, file), content);
    }
    const result = await run(["capture", "--app", "--plan", "--json", "--param", "id=42", "--param=/order/[id]:id=7"], {
      cwd: dir,
      home: homeWith({ [FAKE_APP_ID]: GOOD_KEY }),
    });
    assert.equal(result.status, 0, result.stdout + result.stderr);
    const screens = result.json["screens"] as Array<{ deepLink: string }>;
    assert.deepEqual(screens.map((screen) => screen.deepLink), ["shop://order/7", "shop://user/42"]);
    assert.match(String(result.json["cliCommand"]), /capture --app --param id=42 --param '\/order\/\[id\]:id=7'$/);
  });

  it("prints a next command that keeps --device and --no-publish from a plan run", async () => {
    const dir = project({ expo: "*", "expo-router": "*" });
    const files: Record<string, string> = {
      "app.json": JSON.stringify({ expo: { name: "Shop", scheme: "shop" } }),
      "detour-experiments.config.json": JSON.stringify({ appId: FAKE_APP_ID, registry: "./experiments.ts" }),
      "experiments.ts": 'import { defineRegistry } from "@swmansion/react-native-detour-experiments";\nexport default defineRegistry([]);\n',
      "app/index.tsx": "export default function Home() { return null; }\n",
    };
    for (const [file, content] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
      fs.writeFileSync(path.join(dir, file), content);
    }
    const result = await run(["capture", "--app", "--plan", "--json", "--device", "UDID-9", "--no-publish"], {
      cwd: dir,
      home: homeWith({ [FAKE_APP_ID]: GOOD_KEY }),
    });
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.match(String(result.json["cliCommand"]), /capture --app --device UDID-9 --no-publish$/);
  });
});

describe("init editor MCP configs", { timeout: 60_000 }, () => {
  it("lists the MCP files it wrote in its summary", async () => {
    const result = await run(["init", "--yes", "--skip-install", "--app-id", FAKE_APP_ID], {
      cwd: project({ expo: "*" }),
      home: homeWith({ [FAKE_APP_ID]: GOOD_KEY }),
      env: { NO_COLOR: "1" },
    });
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.match(result.stdout, /Created .*\.mcp\.json/);
  });
});

describe("update on a flag", { timeout: 60_000 }, () => {
  it("names it a flag in the summary and links its Feature flags page", async () => {
    const dir = project({ expo: "*" });
    const home = homeWith({ [FAKE_APP_ID]: GOOD_KEY });
    const init = await run(["init", "--yes", "--json", "--skip-mcp-config", "--skip-install", "--app-id", FAKE_APP_ID], { cwd: dir, home });
    assert.equal(init.status, 0, init.stdout + init.stderr);
    const result = await run(["update", FAKE_FLAG_KEY, "--rollout", "50", "--yes"], { cwd: dir, home, env: { NO_COLOR: "1" } });
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.match(result.stdout, new RegExp(`Updated flag ${FAKE_FLAG_KEY}`));
    assert.match(result.stdout, new RegExp(`feature-flags/${FAKE_FLAG_KEY}`));
  });
});
