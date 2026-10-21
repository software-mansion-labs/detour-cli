import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { createMcpServer } from "../mcp/server";
import { bindConfig } from "../mcp/handlers";

export { MCP_TOOL_NAMES, createMcpServer, mcpInstructions } from "../mcp/server";
export {
  bindConfig,
  handleConcludeExperiment,
  handleRunDoctor,
  handleScaffoldExperiment,
} from "../mcp/handlers";
export type {
  ConcludeExperimentInput,
  McpBinding,
  MetricInput,
  RunDoctorInput,
  ScaffoldExperimentInput,
} from "../mcp/handlers";

/**
 * A stdio server bound to one app's config. An explicit `--config` must load. Without one the
 * server still starts, so the dashboard tools work and the filesystem tools say what is missing.
 */
export async function runMcpCommand(cwd: string, configPath?: string): Promise<void> {
  const server = createMcpServer(bindConfig({ cwd, configPath }));
  const transport = new StdioServerTransport();
  await server.connect(transport);
}
