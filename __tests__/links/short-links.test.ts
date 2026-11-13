import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import {
  linksBaseReport,
  linksCreateReport,
  linksDeleteReport,
  linksListReport,
  linksStatsReport,
  linksUpdateReport,
} from "../../src/cli/commands/links-short";
import { linksDoctorReport } from "../../src/cli/commands/links-doctor";
import { bindConfig } from "../../src/cli/mcp/handlers";
import { createMcpServer } from "../../src/cli/mcp/server";
import { LINKS_TOOL_NAMES } from "../../src/cli/mcp/links-tools";
import { statsRange } from "../../src/cli/domain/links/stats";
import { resolveLinksTarget } from "../../src/cli/domain/links/target";
import { fixtureDir } from "./helpers";

const APP_ID = "11111111-2222-4333-8444-555555555555";
const LINK = {
  id: "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee",
  hash: "Xy12",
  url: "https://acme.godetour.link/abc123Xy12",
  parameters: "/products/42",
  name: "Summer",
  metadata: null,
  link_id: "l1",
  created_at: "2026-10-01T10:00:00.000Z",
};

type Call = { method: string; url: URL; body?: unknown; headers: Record<string, string> };
type Answer = { status: number; body?: unknown; headers?: Record<string, string> };

/** Records every call and answers from `respond`. */
function recorder(respond: (call: Call) => Answer) {
  const calls: Call[] = [];
  const fetchImpl = (async (input: string | URL, init?: RequestInit) => {
    const call: Call = {
      method: init?.method ?? "GET",
      url: new URL(String(input)),
      headers: (init?.headers ?? {}) as Record<string, string>,
      ...(init?.body ? { body: JSON.parse(String(init.body)) } : {}),
    };
    calls.push(call);
    const answer = respond(call);
    return new Response(answer.body === undefined ? "" : JSON.stringify(answer.body), { status: answer.status, headers: answer.headers ?? {} });
  }) as typeof fetch;
  return { calls, fetchImpl };
}

function dashboard(call: Call): Answer {
  const route = `${call.method} ${call.url.pathname}`;
  if (route === "GET /api/manage/short-links") return { status: 200, body: [LINK, { ...LINK, id: "x", hash: "Zz99", name: "Winter", url: "https://acme.godetour.link/abc123Zz99" }] };
  if (route === "POST /api/manage/short-links") return { status: 201, body: { ...LINK, ...(call.body as object) } };
  if (route === "PATCH /api/manage/short-links") return { status: 200, body: { ...LINK, ...(call.body as object) } };
  if (route === "DELETE /api/manage/short-links") return { status: 200, body: { id: call.url.searchParams.get("id"), deleted: true } };
  if (route === "GET /api/manage/links") return { status: 200, body: { id: "l1", url: "https://acme.godetour.link/abc123", redirect_url: null, params_pass_strategy: null, specific_params: null, created_at: "", app_hash: "abc123" } };
  if (route === "GET /api/analytics/stats") {
    return {
      status: 200,
      body: {
        meta: { total_rows: 2, returned_rows: 2, limit: 1000, offset: 0, truncated: false, next_offset: null },
        rows: [
          { date: "2026-10-01", short_link: LINK.url, clicks: 3 },
          { date: "2026-10-01", short_link: "https://acme.godetour.link/abc123Zz99", clicks: 1 },
        ],
      },
    };
  }
  return { status: 404, body: { error: "not found" } };
}

const target = () => resolveLinksTarget({ appId: APP_ID, cwd: os.tmpdir() });

describe("links short links and stats", () => {
  beforeEach(() => {
    process.env["DETOUR_CLI_KEY"] = "cli_test";
  });
  afterEach(() => {
    delete process.env["DETOUR_CLI_KEY"];
  });

  it("sends the CLI Key and the App ID", async () => {
    const { calls, fetchImpl } = recorder(dashboard);
    await linksListReport(target(), {}, { fetchImpl });
    assert.equal(calls[0]?.headers["Authorization"], "Bearer cli_test");
    assert.equal(calls[0]?.headers["X-App-ID"], APP_ID);
  });

  it("lists and searches short links", async () => {
    const { fetchImpl } = recorder(dashboard);
    assert.equal((await linksListReport(target(), {}, { fetchImpl })).count, 2);
    const found = await linksListReport(target(), { search: "winter" }, { fetchImpl });
    assert.deepEqual(found.shortLinks.map((l) => l.hash), ["Zz99"]);
  });

  it("creates, updates by hash and deletes by URL", async () => {
    const { calls, fetchImpl } = recorder(dashboard);
    const created = await linksCreateReport(target(), { parameters: "/sale", name: "Sale" }, { fetchImpl });
    assert.equal(created.shortLink.parameters, "/sale");
    await linksUpdateReport(target(), { ref: "Xy12", name: null }, { fetchImpl });
    assert.deepEqual(calls[calls.length - 1]?.body, { id: LINK.id, name: null });
    const deleted = await linksDeleteReport(target(), { ref: "https://acme.godetour.link/abc123Zz99" }, { fetchImpl });
    assert.equal(deleted.id, "x");
    assert.equal(calls[calls.length - 1]?.url.searchParams.get("id"), "x");
  });

  it("creates and updates a web-only link with web_only_url and no parameters", async () => {
    const { calls, fetchImpl } = recorder(dashboard);
    await linksCreateReport(target(), { webOnlyUrl: "https://acme.com/promo" }, { fetchImpl });
    assert.deepEqual(calls[0]?.body, { web_only_url: "https://acme.com/promo" });
    await linksUpdateReport(target(), { ref: LINK.id, webOnlyUrl: "https://acme.com/b" }, { fetchImpl });
    assert.deepEqual(calls[1]?.body, { id: LINK.id, web_only_url: "https://acme.com/b" });
    await assert.rejects(linksCreateReport(target(), { parameters: "/sale", webOnlyUrl: "https://acme.com" }, { fetchImpl }), /not both/);
    await assert.rejects(linksCreateReport(target(), {}, { fetchImpl }), /parameters the link opens/);
    await assert.rejects(linksUpdateReport(target(), { ref: LINK.id, parameters: "/a", webOnlyUrl: "https://acme.com" }, { fetchImpl }), /not both/);
    assert.equal(calls.length, 2);
  });

  it("refuses an update with nothing to change and an unknown link", async () => {
    const { fetchImpl } = recorder(dashboard);
    await assert.rejects(linksUpdateReport(target(), { ref: LINK.id }, { fetchImpl }), /Nothing to update/);
    await assert.rejects(linksDeleteReport(target(), { ref: "nope" }, { fetchImpl }), /No short link/);
  });

  it("asks for the stats range and filters rows by short link", async () => {
    const { calls, fetchImpl } = recorder(dashboard);
    const now = new Date("2026-10-27T12:00:00Z");
    const report = await linksStatsReport(target(), { shortLink: "Xy12" }, { fetchImpl, now });
    assert.equal(report.type, "links");
    assert.deepEqual(report.range, { since: "2026-09-28", until: "2026-10-27" });
    assert.deepEqual(report.rows.map((row) => row["clicks"]), [3]);
    const byUrl = await linksStatsReport(target(), { shortLink: "https://acme.godetour.link/abc123Zz99/" }, { fetchImpl, now });
    assert.deepEqual(byUrl.rows.map((row) => row["clicks"]), [1]);
    await assert.rejects(linksStatsReport(target(), { shortLink: "y12" }, { fetchImpl, now }), /No short link with hash or id "y12"/);
    const query = calls.find((call) => call.url.pathname === "/api/analytics/stats")!.url.searchParams;
    assert.equal(query.get("type"), "links");
    assert.equal(query.get("envelope"), "true");
    assert.equal(query.get("startDate"), "2026-09-28");
  });

  it("keeps a range within 120 days", () => {
    assert.throws(() => statsRange("2026-01-01", "2026-10-01"), /at most 120 days/);
    assert.throws(() => statsRange("2026-10-02", "2026-10-01"), /after --until/);
    assert.deepEqual(statsRange("2026-06-04", "2026-10-01"), { since: "2026-06-04", until: "2026-10-01" });
  });

  it("explains 401, 402 and 403 for links", async () => {
    const answer = (status: number, body: unknown) => recorder(() => ({ status, body })).fetchImpl;
    await assert.rejects(linksListReport(target(), {}, { fetchImpl: answer(401, { error: "Invalid API Key", code: "unauthorized" }) }), /login/);
    await assert.rejects(linksCreateReport(target(), { parameters: "/x" }, { fetchImpl: answer(402, { error: "Short link limit reached (50 on free plan)" }) }), /paid plan/);
    await assert.rejects(linksCreateReport(target(), { parameters: "/x" }, { fetchImpl: answer(403, { error: "This change needs an owner or admin, or a Secret Key", code: "forbidden" }) }), /owner or admin/);
  });

  it("retries once after a short 429", async () => {
    let first = true;
    const { calls, fetchImpl } = recorder((call) => {
      if (first) {
        first = false;
        return { status: 429, body: { error: "Rate limit exceeded", code: "rate_limited" }, headers: { "Retry-After": "0" } };
      }
      return dashboard(call);
    });
    await linksBaseReport(target(), { fetchImpl });
    assert.equal(calls.length, 2);
  });

  it("names the way to log in when there is no CLI Key", async () => {
    delete process.env["DETOUR_CLI_KEY"];
    await assert.rejects(linksListReport(target(), {}), /No CLI Key/);
  });
});

/** An MCP client connected in memory to a server bound to no config. */
async function connectedClient(cwd: string): Promise<Client> {
  const server = createMcpServer(bindConfig({ cwd }));
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  const client = new Client({ name: "test", version: "0" });
  await client.connect(clientTransport);
  return client;
}

async function callTool(client: Client, name: string, args: Record<string, unknown>): Promise<unknown> {
  const result = (await client.callTool({ name, arguments: args })) as { content: { text: string }[] };
  return JSON.parse(result.content[0]!.text);
}

describe("links MCP twins", () => {
  const saved = globalThis.fetch;
  beforeEach(() => {
    process.env["DETOUR_CLI_KEY"] = "cli_test";
    globalThis.fetch = recorder(dashboard).fetchImpl;
  });
  afterEach(() => {
    delete process.env["DETOUR_CLI_KEY"];
    globalThis.fetch = saved;
  });

  it("lists every links tool", async () => {
    const client = await connectedClient(os.tmpdir());
    const names = (await client.listTools()).tools.map((tool) => tool.name);
    for (const name of LINKS_TOOL_NAMES) assert.ok(names.includes(name), name);
  });

  it("marks delete_short_link destructive and the read tools read-only", async () => {
    const client = await connectedClient(os.tmpdir());
    const annotations = Object.fromEntries((await client.listTools()).tools.map((tool) => [tool.name, tool.annotations]));
    assert.equal(annotations["delete_short_link"]?.destructiveHint, true);
    assert.equal(annotations["list_short_links"]?.readOnlyHint, true);
  });

  it("returns what the command prints with --json, without a detour-experiments config", async () => {
    const dir = fixtureDir({ "package.json": "{}" });
    const client = await connectedClient(dir);
    const t = resolveLinksTarget({ appId: APP_ID, cwd: dir });
    const now = new Date();
    assert.deepEqual(await callTool(client, "list_short_links", { appId: APP_ID }), await linksListReport(t, {}));
    assert.deepEqual(await callTool(client, "get_link_settings", { appId: APP_ID }), await linksBaseReport(t));
    assert.deepEqual(await callTool(client, "create_short_link", { appId: APP_ID, parameters: "/a" }), await linksCreateReport(t, { parameters: "/a" }));
    assert.deepEqual(await callTool(client, "update_short_link", { appId: APP_ID, ref: "Xy12", name: "B" }), await linksUpdateReport(t, { ref: "Xy12", name: "B" }));
    assert.deepEqual(await callTool(client, "delete_short_link", { appId: APP_ID, ref: "Xy12" }), await linksDeleteReport(t, { ref: "Xy12" }));
    assert.deepEqual(await callTool(client, "get_link_stats", { appId: APP_ID, type: "links" }), await linksStatsReport(t, { type: "links" }, { now }));
    assert.deepEqual(await callTool(client, "run_links_doctor", { offline: true }), await linksDoctorReport(t, { offline: true }));
  });

  it("finds stored credentials for the only stored App", async () => {
    delete process.env["DETOUR_CLI_KEY"];
    const file = path.join(os.homedir(), ".config", "detour-experiments", "credentials.json");
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ [APP_ID]: { cliApiKey: "stored_key" } }));
    try {
      const t = resolveLinksTarget({ cwd: os.tmpdir() });
      assert.equal(t.appId, APP_ID);
      assert.equal(t.auth.cliApiKey, "stored_key");
    } finally {
      fs.rmSync(file);
    }
  });
});
