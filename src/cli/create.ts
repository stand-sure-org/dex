import type { CliOptions } from "./utils.js";
import { createService, failCli, formatCliError } from "./utils.js";
import { ValidationError } from "../errors.js";
import { colors } from "./colors.js";
import {
  getBooleanFlag,
  getStringFlag,
  parseArgs,
  parseIntFlag,
} from "./args.js";
import { formatTaskShow } from "./show.js";

export async function createCommand(
  args: string[],
  options: CliOptions,
): Promise<void> {
  const { positional, flags } = parseArgs(
    args,
    {
      name: { short: "n", hasValue: true },
      description: { short: "d", hasValue: true },
      priority: { short: "p", hasValue: true },
      parent: { hasValue: true },
      "blocked-by": { short: "b", hasValue: true },
      "local-only": { hasValue: false },
      "public-summary": { hasValue: true },
      json: { hasValue: false },
      help: { short: "h", hasValue: false },
    },
    "create",
  );

  if (getBooleanFlag(flags, "help")) {
    console.log(`${colors.bold}dex create${colors.reset} - Create a new task

${colors.bold}USAGE:${colors.reset}
  dex create "name" [--description "details"] [options]
  dex create -n "name" [--description "details"] [options]

${colors.bold}OPTIONS:${colors.reset}
  -n, --name <text>          Task name (or use positional arg)
  -d, --description <text>   Task description/details (optional)
  -p, --priority <n>         Priority level (lower = higher priority, default: 1)
  --parent <id>              Parent task ID (creates subtask)
  -b, --blocked-by <ids>     Comma-separated task IDs that block this task
  --local-only               Never sync or export this task (until dex publish)
  --public-summary <text>    Text safe to share; the only body sent to GitHub
  --json                     Print the created task (with id and version) as
                             JSON; errors also go to stdout as a JSON object
  -h, --help                 Show this help message

${colors.bold}EXAMPLES:${colors.reset}
  dex create "Fix login bug"
  dex create "Fix login bug" --description "Users report 500 errors on /login"
  dex create "Write tests" --description "Cover auth module" -p 2
  dex create "Subtask" --description "Part of bigger task" --parent abc123
  dex create "Deploy" --description "Release to prod" --blocked-by abc123,def456
  dex create "Draft idea" --local-only
`);
    return;
  }

  // Accept name from positional arg or -n flag
  const name = positional[0] || getStringFlag(flags, "name");
  const description = getStringFlag(flags, "description");
  const json = getBooleanFlag(flags, "json");

  if (!name) {
    if (json) {
      failCli(
        new ValidationError(
          "name is required",
          'Usage: dex create "task name" [--description "details"]',
        ),
        true,
      );
    }
    console.error(`${colors.red}Error:${colors.reset} name is required`);
    console.error(`Usage: dex create "task name" [--description "details"]`);
    process.exit(1);
  }

  // Parse blocked-by as comma-separated list
  const blockedByStr = getStringFlag(flags, "blocked-by");
  const blockedBy = blockedByStr
    ? blockedByStr
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean)
    : undefined;

  const service = createService(options);
  let task;
  try {
    task = await service.create({
      name,
      description,
      parent_id: getStringFlag(flags, "parent"),
      priority: parseIntFlag(flags, "priority"),
      blocked_by: blockedBy,
      local_only: getBooleanFlag(flags, "local-only") || undefined,
      public_summary: getStringFlag(flags, "public-summary"),
    });
  } catch (err) {
    if (json) failCli(err, true);
    console.error(formatCliError(err));
    process.exit(1);
  }

  if (json) {
    console.log(JSON.stringify(task, null, 2));
    return;
  }

  try {
    // Fetch related info for richer output
    const ancestors = await service.getAncestors(task.id);
    const blockedByTasks = await service.getIncompleteBlockers(task.id);

    console.log(
      `${colors.green}Created${colors.reset} task ${colors.bold}${task.id}${colors.reset}`,
    );
    console.log(formatTaskShow(task, { ancestors, blockedByTasks }));
  } catch (err) {
    console.error(formatCliError(err));
    process.exit(1);
  }
}
