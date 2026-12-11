// email-mcp stdio entry point (Claude Desktop starts this as a child process). Logs go to stderr and the log file only.
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { installProcessGuards } from "./shared/observability.js";
import { config, logger } from "./runtime.js";
import { NAME, VERSION, setup } from "./setup.js";

installProcessGuards(logger);

async function main() {
  const { register, banner } = await setup();
  const server = new McpServer({ name: NAME, version: VERSION });
  register(server);
  await server.connect(new StdioServerTransport());
  logger.info("server_started", { transport: "stdio", detail: banner, log_file: config.logFile ?? "stderr only" });
}

main().catch((err) => {
  logger.error("startup_failed", { error: (err as Error).message });
  process.exit(1);
});
