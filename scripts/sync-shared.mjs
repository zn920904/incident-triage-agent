// Copies the files in shared/ into each server's src/shared/, with a header saying where they come from.
// Each server keeps its own package.json and node_modules, so the copy compiles against that server's SDK.
//   node scripts/sync-shared.mjs          write the copies
//   node scripts/sync-shared.mjs --check  exit 1 if any copy is missing or differs (for CI)
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const REPO = join(dirname(fileURLToPath(import.meta.url)), "..");
const SHARED = join(REPO, "shared");
const SERVERS = ["log-mcp", "jira-mcp", "docs-mcp", "email-mcp"];
const check = process.argv.includes("--check");
// Files only some servers use; every other file goes to all of them.
const ONLY = { "pii.ts": ["log-mcp", "email-mcp"] };

const header = (file) =>
  `// GENERATED from shared/${file} by scripts/sync-shared.mjs. Do not edit here: edit shared/${file} and run "npm run sync-shared".\n`;

let stale = 0;
for (const file of readdirSync(SHARED).filter((f) => f.endsWith(".ts"))) {
  const content = header(file) + readFileSync(join(SHARED, file), "utf8");
  for (const server of ONLY[file] ?? SERVERS) {
    const target = join(REPO, "servers", server, "src", "shared", file);
    const current = existsSync(target) ? readFileSync(target, "utf8") : null;
    if (current === content) continue;
    if (check) {
      console.error(`out of date: servers/${server}/src/shared/${file}`);
      stale++;
    } else {
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, content);
      console.log(`wrote servers/${server}/src/shared/${file}`);
    }
  }
}
if (check && stale) {
  console.error(`${stale} shared file(s) out of date. Run "npm run sync-shared".`);
  process.exit(1);
}
if (check) console.log("shared files are in sync");
