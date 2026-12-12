// The person's side of learnings: list, review and drop. Deliberately not an MCP tool, so a model can never
// approve its own notes. Usage (in servers/docs-mcp):
//   npm run learnings -- list [service]
//   npm run learnings -- review <service> <n> --by <name>
//   npm run learnings -- drop <service> <n>
import { SERVICES, learningsDir, readNotes, review } from "./learnings.js";

const [cmd, ...args] = process.argv.slice(2);
const usage = "usage: learnings list [service] | review <service> <n> --by <name> | drop <service> <n>";

try {
  if (cmd === "list") {
    for (const service of args[0] ? [args[0]] : SERVICES) {
      const notes = readNotes(service);
      if (!notes.length) continue;
      console.log(service);
      for (const x of notes) console.log(`  ${x.n}. [${x.reviewed ? `reviewed by ${x.by}` : "UNREVIEWED"} ${x.date}] ${x.text}`);
    }
    console.error(`(notes folder: ${learningsDir()})`);
  } else if (cmd === "review") {
    const at = args.indexOf("--by");
    const by = at >= 0 ? args[at + 1] : undefined;
    if (!by) { console.error(usage); process.exit(2); }
    console.log(review(args[0], Number(args[1]), by, true));
  } else if (cmd === "drop") {
    console.log(review(args[0], Number(args[1]), "", false));
  } else {
    console.error(usage);
    process.exit(2);
  }
} catch (err) {
  console.error(`error: ${(err as Error).message}`);
  process.exit(1);
}
