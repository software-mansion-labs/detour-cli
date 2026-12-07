import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { runLoginCommand } from "../src/cli/commands/login";
import { credentialsPath, readCredentialsFile } from "../src/cli/domain/credentials";
import {
  FAKE_APP_ID,
  GOOD_KEY,
  closedPortUrl,
  recordingUI,
  startFakeDashboard,
  type FakeDashboard,
} from "./helpers/fake-dashboard";
import { redirectDashboard } from "./fixtures/redirect-dashboard";

const PUBLISHABLE_KEY = "publishable-key-0123456789";

async function answerLogin(lines: string[], params: Record<string, string>, state?: string): Promise<Response> {
  let loginUrl: URL | undefined;
  for (let attempt = 0; attempt < 100 && !loginUrl; attempt++) {
    const line = lines.find((entry) => entry.includes("/cli-login?"));
    if (line) loginUrl = new URL(line.slice(line.indexOf("http")));
    else await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.ok(loginUrl, "login printed no URL");
  const callback = new URL(loginUrl.searchParams.get("callback")!);
  callback.searchParams.set("state", state ?? loginUrl.searchParams.get("state")!);
  for (const [name, value] of Object.entries(params)) callback.searchParams.set(name, value);
  return fetch(callback);
}

describe("login", () => {
  let dashboard: FakeDashboard;
  let cwd: string;
  let restoreFetch: () => void;

  beforeEach(async () => {
    dashboard = await startFakeDashboard();
    restoreFetch = redirectDashboard(dashboard.url);
    cwd = fs.mkdtempSync(path.join(os.tmpdir(), "detour-login-"));
  });

  afterEach(async () => {
    await dashboard.close();
    restoreFetch();
    fs.rmSync(credentialsPath(), { force: true });
  });

  it("stores a key the dashboard accepts, with the App's names, and prints no key", async () => {
    const ui = recordingUI();
    const login = runLoginCommand(ui, cwd);
    const forged = await answerLogin(ui.lines, { cliKey: "x", appId: FAKE_APP_ID, publishableKey: "y" }, "wrong-state");
    assert.equal(forged.status, 400);
    const page = await answerLogin(ui.lines, { cliKey: GOOD_KEY, appId: FAKE_APP_ID, publishableKey: PUBLISHABLE_KEY });
    assert.equal(page.status, 200);
    assert.equal(page.headers.get("cache-control"), "no-store");
    assert.equal(page.headers.get("referrer-policy"), "no-referrer");
    const result = await login;
    assert.equal(result.appId, FAKE_APP_ID);
    assert.deepEqual(readCredentialsFile()[FAKE_APP_ID], {
      cliApiKey: GOOD_KEY,
      detourApiKey: PUBLISHABLE_KEY,
      appName: "Test App",
      organizationName: "Test Org",
    });
    const output = ui.lines.join("\n");
    assert.ok(!output.includes(GOOD_KEY) && !output.includes(PUBLISHABLE_KEY));
  });

  it("refuses a key the dashboard rejects, stores nothing and tells the browser", async () => {
    const ui = recordingUI();
    const refused = assert.rejects(runLoginCommand(ui, cwd), /did not accept the CLI Key.*Nothing was stored/);
    const page = await answerLogin(ui.lines, { cliKey: "garbage", appId: FAKE_APP_ID, publishableKey: PUBLISHABLE_KEY });
    assert.equal(page.status, 400);
    assert.match(await page.text(), /Login failed/);
    await refused;
    assert.equal(fs.existsSync(credentialsPath()), false);
  });

  it("refuses a key it cannot check and stores nothing", async () => {
    restoreFetch();
    restoreFetch = redirectDashboard(await closedPortUrl());
    const ui = recordingUI();
    const refused = assert.rejects(runLoginCommand(ui, cwd), /Could not check the CLI Key.*Nothing was stored/);
    await answerLogin(ui.lines, { cliKey: GOOD_KEY, appId: FAKE_APP_ID, publishableKey: PUBLISHABLE_KEY });
    await refused;
    assert.equal(fs.existsSync(credentialsPath()), false);
  });
});
