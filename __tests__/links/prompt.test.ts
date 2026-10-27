import assert from "node:assert/strict";
import os from "node:os";
import { describe, it } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { bindConfig } from "../../src/cli/mcp/handlers";
import { createMcpServer } from "../../src/cli/mcp/server";

describe("setup-deep-links prompt", () => {
  it("is listed, and get_workflow_guide returns its text", async () => {
    const server = createMcpServer(bindConfig({ cwd: os.tmpdir() }));
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    const client = new Client({ name: "test", version: "0" });
    await client.connect(clientTransport);

    const prompts = (await client.listPrompts()).prompts.map((prompt) => prompt.name);
    assert.ok(prompts.includes("setup-deep-links"));

    const prompt = await client.getPrompt({ name: "setup-deep-links", arguments: { platform: "expo" } });
    const body = (prompt.messages[0]?.content as { text: string }).text;
    assert.match(body, /detour-onboarding/);
    assert.match(body, /The developer named the platform: expo/);

    const guide = (await client.callTool({ name: "get_workflow_guide", arguments: { goal: "setup-deep-links" } })) as { content: { text: string }[] };
    assert.match(guide.content[0]!.text, /run_links_doctor/);
  });
});
