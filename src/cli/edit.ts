import type { CliOptions } from "./utils.js";
import { createService, failCli, formatCliError } from "./utils.js";
import { NotFoundError, ValidationError } from "../errors.js";
import type { Task } from "../types.js";
import { colors } from "./colors.js";
import type { ParsedArgs } from "./args.js";
import {
  getBooleanFlag,
  getStringFlag,
  parseArgs,
  parseIntFlag,
} from "./args.js";
import { formatTask } from "./formatting.js";
import { getCommitInfo, verifyCommitExists } from "./git.js";
import { withoutBoard } from "../core/board.js";
import { parsePatch, parseVersion } from "./board.js";

const USAGE =
  'Usage: dex edit <task-id> [-n "new name"] [--if-version <n> [--board-patch <json>]]';

/** The new parent: an id, null to clear it (--no-parent), undefined to keep it. */
function parseParentFlags(
  flags: ParsedArgs["flags"],
): string | null | undefined {
  const clear = getBooleanFlag(flags, "no-parent");
  if (flags.parent === undefined) return clear ? null : undefined;
  if (clear) {
    throw new ValidationError(
      "--parent and --no-parent can't be used together",
      USAGE,
    );
  }
  const parent = getStringFlag(flags, "parent");
  if (parent === undefined) {
    // Not taken as "clear it": a forgotten value would detach the task
    throw new ValidationError(
      "--parent needs a task ID; use --no-parent to clear the parent",
      USAGE,
    );
  }
  return parent;
}

export async function editCommand(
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
      "no-parent": { hasValue: false },
      "add-blocker": { hasValue: true },
      "remove-blocker": { hasValue: true },
      commit: { short: "c", hasValue: true },
      "local-only": { hasValue: false },
      "public-summary": { hasValue: true },
      "if-version": { hasValue: true },
      "board-patch": { hasValue: true },
      json: { hasValue: false },
      help: { short: "h", hasValue: false },
    },
    "edit",
  );

  if (getBooleanFlag(flags, "help")) {
    console.log(`${colors.bold}dex edit${colors.reset} - Edit an existing task

${colors.bold}USAGE:${colors.reset}
  dex edit <task-id> [options]

${colors.bold}ARGUMENTS:${colors.reset}
  <task-id>                  Task ID to edit (required)

${colors.bold}OPTIONS:${colors.reset}
  -n, --name <text>          New task name
  -d, --description <text>   New task description/details
  -p, --priority <n>         New priority level
  --parent <id>              New parent task ID
  --no-parent                Remove the task from its parent. A task that was
                             local-only through its parent stays local-only
  --add-blocker <ids>        Comma-separated task IDs to add as blockers
  --remove-blocker <ids>     Comma-separated task IDs to remove as blockers
  -c, --commit <sha>         Link a git commit to the task
  --local-only               Mark the task local-only (only dex publish undoes it)
  --public-summary <text>    Text safe to share; the only body sent to GitHub
  --if-version <n>           Compare-and-set: write only if the task is at
                             version <n>, checked under the storage lock. The
                             whole edit is one write and is never synced.
                             Exit 3 on a version mismatch, as for board set
  --board-patch <json>       With --if-version: merged into metadata.board one
                             level deep, as dex board set --patch does
  --json                     Print the updated task (with id and version) as
                             JSON; errors also go to stdout as a JSON object
  -h, --help                 Show this help message

${colors.bold}NOTES:${colors.reset}
  metadata.board (board cards) is written only by dex board set and by
  dex edit --if-version --board-patch.

${colors.bold}EXAMPLE:${colors.reset}
  dex edit abc123 -n "Updated name"
  dex edit abc123 -p 1
  dex edit abc123 --description "More details about the task"
  dex edit abc123 --add-blocker def456
  dex edit abc123 --remove-blocker def456
  dex edit abc123 --no-parent
  dex edit abc123 --commit a1b2c3d
  dex edit abc123 --public-summary "Fixes login errors for SSO users"
  dex edit abc123 --if-version 4 -n "New name" --add-blocker def456 \\
    --board-patch '{"points":3}' --json
`);
    return;
  }

  const id = positional[0];
  const json = getBooleanFlag(flags, "json");

  if (!id) {
    if (json) {
      failCli(
        new ValidationError(
          "Task ID is required",
          'Usage: dex edit <task-id> [-n "new name"]',
        ),
        true,
      );
    }
    console.error(`${colors.red}Error:${colors.reset} Task ID is required`);
    console.error(`Usage: dex edit <task-id> [-n "new name"]`);
    process.exit(1);
  }

  // Parse blocker flags as comma-separated lists
  const addBlockerStr = getStringFlag(flags, "add-blocker");
  const addBlockedBy = addBlockerStr
    ? addBlockerStr
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean)
    : undefined;

  const removeBlockerStr = getStringFlag(flags, "remove-blocker");
  const removeBlockedBy = removeBlockerStr
    ? removeBlockerStr
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean)
    : undefined;

  const commitSha = getStringFlag(flags, "commit");

  let parentId: string | null | undefined;
  let ifVersion: number | undefined;
  let boardPatch: Record<string, unknown> | undefined;
  try {
    parentId = parseParentFlags(flags);
    // Not getStringFlag: an empty value must be an error, not absent
    const versionFlag = flags["if-version"];
    const patchFlag = flags["board-patch"];
    if (versionFlag !== undefined) {
      ifVersion = parseVersion(
        typeof versionFlag === "string" ? versionFlag : "",
        USAGE,
      );
    }
    if (patchFlag !== undefined) {
      if (ifVersion === undefined) {
        throw new ValidationError(
          "--board-patch needs --if-version <n>",
          USAGE,
        );
      }
      boardPatch = parsePatch(
        typeof patchFlag === "string" ? patchFlag : undefined,
        "--board-patch",
        USAGE,
      );
    }
  } catch (err) {
    failCli(err, json);
  }

  // Verify commit exists if provided
  if (commitSha && !verifyCommitExists(commitSha)) {
    if (json) {
      failCli(
        new ValidationError(
          `Commit ${commitSha} not found in local repository`,
          `Verify the SHA exists with: git rev-parse --verify ${commitSha}`,
        ),
        true,
      );
    }
    console.error(
      `${colors.red}Error:${colors.reset} Commit ${colors.bold}${commitSha}${colors.reset} not found in local repository`,
    );
    console.error(
      `  Verify the SHA exists with: ${colors.cyan}git rev-parse --verify ${commitSha}${colors.reset}`,
    );
    process.exit(1);
  }

  const service = createService(options);
  let existingTask: Task | null;
  try {
    // Fetch existing task to merge metadata
    existingTask = await service.get(id);
  } catch (err) {
    if (json) failCli(err, true);
    console.error(formatCliError(err));
    process.exit(1);
  }
  if (!existingTask) {
    if (json) failCli(new NotFoundError("Task", id), true);
    console.error(`${colors.red}Error:${colors.reset} Task ${id} not found`);
    process.exit(1);
  }

  let task: Task;
  try {
    // Build metadata update if commit provided
    let metadata = undefined;
    if (commitSha) {
      metadata = {
        // metadata.board is left out: update() keeps it as stored
        ...withoutBoard(existingTask.metadata),
        commit: {
          ...getCommitInfo(commitSha),
          timestamp: new Date().toISOString(),
        },
      };
    }

    task = await service.update(
      {
        id,
        name: getStringFlag(flags, "name"),
        description: getStringFlag(flags, "description"),
        parent_id: parentId,
        priority: parseIntFlag(flags, "priority"),
        add_blocked_by: addBlockedBy,
        remove_blocked_by: removeBlockedBy,
        metadata,
        local_only: getBooleanFlag(flags, "local-only") || undefined,
        public_summary: getStringFlag(flags, "public-summary"),
      },
      { ifVersion, boardPatch },
    );
  } catch (err) {
    // Exit 3 on a version mismatch, 1 otherwise
    failCli(err, json);
  }

  if (json) {
    // Re-read: storage may have merged other processes' changes in
    console.log(JSON.stringify((await service.get(id)) ?? task, null, 2));
    return;
  }
  console.log(
    `${colors.green}Updated${colors.reset} task ${colors.bold}${id}${colors.reset}`,
  );
  console.log(formatTask(task, {}));
}
