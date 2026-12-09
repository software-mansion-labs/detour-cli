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

async function loginUrlOf(lines: string[]): Promise<URL> {
  for (let attempt = 0; attempt < 100; attempt++) {
    const line = lines.find((entry) => entry.includes("/cli-login?"));
    if (line) return new URL(line.slice(line.indexOf("http")));
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.fail("login printed no URL");
}

/** Opens the callback the way /cli-login redirects to it. */
async function answerLogin(lines: string[], params: Record<string, string>, state?: string): Promise<Response> {
  const loginUrl = await loginUrlOf(lines);
  const callback = new URL(loginUrl.searchParams.get("callback")!);
  callback.searchParams.set("state", state ?? loginUrl.searchParams.get("state")!);
  for (const [name, value] of Object.entries(params)) callback.searchParams.set(name, value);
  return fetch(callback);
}

/** What "Authorize CLI" does: a code bound to the login URL's challenge, sent to the callback. */
async function authorize(
  dashboard: FakeDashboard,
  lines: string[],
  keys = { cliKey: GOOD_KEY, appId: FAKE_APP_ID, publishableKey: PUBLISHABLE_KEY }
): Promise<{ page: Response; code: string }> {
  const loginUrl = await loginUrlOf(lines);
  const challenge = loginUrl.searchParams.get("code_challenge");
  assert.match(challenge ?? "", /^[A-Za-z0-9_-]{43}$/);
  const code = dashboard.issueLoginCode(challenge!, keys);
  return { page: await answerLogin(lines, { code }), code };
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

  it("trades the code for a key the dashboard accepts, stores it with the App's names, and prints no key", async () => {
    const ui = recordingUI();
    const login = runLoginCommand(ui, cwd);
    const forged = await answerLogin(ui.lines, { code: "x" }, "wrong-state");
    assert.equal(forged.status, 400);
    const { page } = await authorize(dashboard, ui.lines);
    assert.equal(page.status, 200);
    assert.equal(page.headers.get("cache-control"), "no-store");
    assert.equal(page.headers.get("referrer-policy"), "no-referrer");
    const result = await login;
    assert.equal(result.appId, FAKE_APP_ID);
    assert.equal(dashboard.exchanges(), 1);
    assert.deepEqual(readCredentialsFile()[FAKE_APP_ID], {
      cliApiKey: GOOD_KEY,
      detourApiKey: PUBLISHABLE_KEY,
      appName: "Test App",
      organizationName: "Test Org",
    });
    const output = ui.lines.join("\n");
    assert.ok(!output.includes(GOOD_KEY) && !output.includes(PUBLISHABLE_KEY));
  });

  it("puts no key in the login URL or the callback", async () => {
    const ui = recordingUI();
    const login = runLoginCommand(ui, cwd);
    const loginUrl = await loginUrlOf(ui.lines);
    assert.deepEqual([...loginUrl.searchParams.keys()].sort(), ["callback", "code_challenge", "state"]);
    const { page } = await authorize(dashboard, ui.lines);
    assert.ok(!page.url.includes(GOOD_KEY) && !page.url.includes(PUBLISHABLE_KEY));
    await login;
  });

  it("ignores keys in the callback, as CLI 0.6.1 took them, and keeps waiting for a code", async () => {
    const ui = recordingUI();
    const login = runLoginCommand(ui, cwd);
    const page = await answerLogin(ui.lines, { cliKey: "x", appId: FAKE_APP_ID, publishableKey: "y" });
    assert.equal(page.status, 400);
    assert.match(await page.text(), /did not send the CLI a login code/);
    await authorize(dashboard, ui.lines);
    await login;
    assert.equal(readCredentialsFile()[FAKE_APP_ID]?.cliApiKey, GOOD_KEY);
  });

  it("refuses a code the dashboard does not trade, stores nothing and tells the browser", async () => {
    const ui = recordingUI();
    const refused = assert.rejects(runLoginCommand(ui, cwd), /did not accept the login code.*Nothing was stored/);
    const page = await answerLogin(ui.lines, { code: "never-issued" });
    assert.equal(page.status, 400);
    assert.match(await page.text(), /Login failed/);
    await refused;
    assert.equal(dashboard.exchanges(), 0);
    assert.equal(fs.existsSync(credentialsPath()), false);
  });

  it("answers a second callback that arrives during the first with 409, and trades the code once", async () => {
    const ui = recordingUI();
    const login = runLoginCommand(ui, cwd);
    const loginUrl = await loginUrlOf(ui.lines);
    const code = dashboard.issueLoginCode(loginUrl.searchParams.get("code_challenge")!, {
      cliKey: GOOD_KEY,
      appId: FAKE_APP_ID,
      publishableKey: PUBLISHABLE_KEY,
    });
    const statuses = (await Promise.all([answerLogin(ui.lines, { code }), answerLogin(ui.lines, { code })])).map(
      (page) => page.status
    );
    assert.deepEqual(statuses.sort(), [200, 409]);
    await login;
    assert.equal(dashboard.exchanges(), 1);
  });

  it("refuses a key the dashboard rejects, stores nothing and tells the browser", async () => {
    const ui = recordingUI();
    const refused = assert.rejects(runLoginCommand(ui, cwd), /did not accept the CLI Key.*Nothing was stored/);
    const { page } = await authorize(dashboard, ui.lines, {
      cliKey: "garbage",
      appId: FAKE_APP_ID,
      publishableKey: PUBLISHABLE_KEY,
    });
    assert.equal(page.status, 400);
    assert.match(await page.text(), /Login failed/);
    await refused;
    assert.equal(fs.existsSync(credentialsPath()), false);
  });

  it("stores nothing when the dashboard cannot be reached to trade the code", async () => {
    restoreFetch();
    restoreFetch = redirectDashboard(await closedPortUrl());
    const ui = recordingUI();
    const refused = assert.rejects(runLoginCommand(ui, cwd), /Could not reach the dashboard.*Nothing was stored/);
    await answerLogin(ui.lines, { code: "any-code" });
    await refused;
    assert.equal(fs.existsSync(credentialsPath()), false);
  });

  for (const { name, status, body, message } of [
    {
      name: "the Member's CLI Key cap, with the dashboard's own text",
      status: 409,
      body: JSON.stringify({
        error: "You already have 20 active CLI Keys for this App. Revoke one you no longer use.",
        code: "quota_exceeded",
      }),
      message: /refused the login \(HTTP 409\): You already have 20 active CLI Keys.*Nothing was stored/,
    },
    {
      name: "the exchange rate limit",
      status: 429,
      body: JSON.stringify({ error: "Rate limit exceeded", code: "rate_limited" }),
      message: /Too many logins from this address \(HTTP 429\).*Nothing was stored/,
    },
    {
      name: "a server error",
      status: 500,
      body: JSON.stringify({ error: "Internal error", code: "internal_error" }),
      message: /refused the login \(HTTP 500\): Internal error\. Nothing was stored/,
    },
    {
      name: "an answer without the keys",
      status: 200,
      body: JSON.stringify({ appId: FAKE_APP_ID }),
      message: /answered the login without the App's keys.*Nothing was stored/,
    },
    {
      name: "an answer that is not JSON",
      status: 200,
      body: "<html>gateway</html>",
      message: /answered the login without the App's keys.*Nothing was stored/,
    },
  ]) {
    it(`names ${name} and stores nothing`, async () => {
      dashboard.failNextExchange(status, body);
      const ui = recordingUI();
      const refused = assert.rejects(runLoginCommand(ui, cwd), (error: Error) => {
        assert.match(error.message, message);
        assert.doesNotMatch(error.message, /Could not reach|expired, was used already/);
        return true;
      });
      const { page } = await authorize(dashboard, ui.lines);
      assert.equal(page.status, 400);
      assert.doesNotMatch(await page.text(), /<html>gateway/);
      await refused;
      assert.equal(fs.existsSync(credentialsPath()), false);
    });
  }
});
