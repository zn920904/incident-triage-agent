// email-mcp Streamable HTTP entry point (default port 3204). Same tools as the stdio entry; state is built once
// and shared by every session. Usage: MCP_API_KEY=... npm run start:http (HOST, PORT, RATE_LIMIT_PER_MINUTE optional).
import { NAME, VERSION, setup } from "./setup.js";
import { httpOptionsFromEnv, startHttpServer } from "./shared/http-transport.js";
import { installProcessGuards } from "./shared/observability.js";
import { logger } from "./runtime.js";

installProcessGuards(logger);

try {
  const { register, banner, health } = await setup();
  startHttpServer({ name: NAME, version: VERSION, register, health, logger }, httpOptionsFromEnv(3204), banner);
} catch (err) {
  logger.error("startup_failed", { error: (err as Error).message });
  process.exit(1);
}
