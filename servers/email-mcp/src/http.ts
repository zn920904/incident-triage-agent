// email-mcp Streamable HTTP entry point (default port 3204). Same tools as the stdio entry; state is built once
// and shared by every session. Usage: MCP_API_KEY=... npm run start:http (HOST, PORT, RATE_LIMIT_PER_MINUTE optional).
import { NAME, VERSION, setup } from "./setup.js";
import { httpOptionsFromEnv, startHttpServer } from "./shared/http-transport.js";

try {
  const { register, banner } = await setup();
  startHttpServer({ name: NAME, version: VERSION, register }, httpOptionsFromEnv(3204), banner);
} catch (err) {
  process.stderr.write(`[${NAME}-http] fatal: ${(err as Error).message}\n`);
  process.exit(1);
}
