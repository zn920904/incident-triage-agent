// Email-MCP stdio entry point (Claude Desktop starts this as a child process).
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { NAME, VERSION, setup } from "./setup.js";

async function main() {
  const { register, banner } = await setup();
  const server = new McpServer({ name: NAME, version: VERSION });
  register(server);
  await server.connect(new StdioServerTransport());
  process.stderr.write(`[${NAME}] ${banner}\n`);
}

main().catch((err) => {
  process.stderr.write(`[${NAME}] fatal: ${(err as Error).message}\n`);
  process.exit(1);
});
