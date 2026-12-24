import type { CliOptions } from "./utils.js";
import { failCli } from "./utils.js";
import { colors } from "./colors.js";
import { getBooleanFlag, getStringFlag, parseArgs } from "./args.js";
import { formatTaskShow } from "./show.js";
import { TaskService } from "../core/task-service.js";
import { isPlainObject } from "../core/board.js";
import { ValidationError } from "../errors.js";
import type { Task } from "../types.js";

const USAGE =
  "Usage: dex board set <task-id> --if-version <n> --patch <json> [--complete] [--result <text>] [--json]";

const HELP = `${colors.bold}dex board set${colors.reset} - Change a board card (compare-and-set)

${colors.bold}USAGE:${colors.reset}
  dex board set <task-id> --if-version <n> --patch <json> [--complete] [--result <text>] [--json]

${colors.bold}ARGUMENTS:${colors.reset}
  <task-id>                  Task to change

${colors.bold}OPTIONS:${colors.reset}
  --if-version <n>           Write only if the task is at version <n> (required;
                             a task without a version is at 0). Checked under
                             the storage lock, so of two writers that both read
                             version <n>, exactly one succeeds.
  --patch <json>             JSON object merged into metadata.board one level
                             deep: each key is set, a key set to null is
                             deleted (required; {} changes nothing but the
                             version). Creates metadata.board if absent.
  --complete                 Also complete the task, in the same write
  --result <text>            Result text to record with --complete (optional)
  --json                     Print the resulting task (with id and version) as
                             JSON; errors also go to stdout as a JSON object
  -h, --help                 Show this help message

${colors.bold}NOTES:${colors.reset}
  This is the only command that writes metadata.board. Its contents belong to
  the board; dex does not interpret them. A task with metadata.board is a
  board card: dex start, complete, delete and archive refuse it without
  --force. board set never syncs to GitHub or Shortcut.

  Exit codes: 0 written; 3 version mismatch (nothing written; with --json
  stdout has {"error":"version","expected":<n>,"actual":<m>}); 1 any other
  error (with --json stdout has {"error":"<message>"}).

${colors.bold}EXAMPLES:${colors.reset}
  dex board set abc123 --if-version 4 --patch '{"column":"doing"}'
  dex board set abc123 --if-version 5 --patch '{"column":"done","owner":null}' --complete --json
`;

export async function boardCommand(
  args: string[],
  options: CliOptions,
): Promise<void> {
  const sub = args[0];
  if (sub === "set") {
    return await boardSetCommand(args.slice(1), options);
  }
  if (sub === "--help" || sub === "-h" || sub === "help") {
    console.log(HELP);
    return;
  }
  failCli(
    new ValidationError(
      sub ? `Unknown board command: ${sub}` : "A board command is required",
      USAGE,
    ),
    args.includes("--json"),
  );
}

/** A JSON object flag value; `flag` names it in errors. */
export function parsePatch(
  text: string | undefined,
  flag = "--patch",
  usage = USAGE,
): Record<string, unknown> {
  if (text === undefined) {
    throw new ValidationError(`${flag} <json> is required`, usage);
  }
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch (err) {
    throw new ValidationError(
      `${flag} is not valid JSON: ${err instanceof Error ? err.message : String(err)}`,
      usage,
    );
  }
  if (!isPlainObject(value)) {
    throw new ValidationError(`${flag} must be a JSON object`, usage);
  }
  return value;
}

/** A --if-version flag value: a whole number >= 0. */
export function parseVersion(text: string | undefined, usage = USAGE): number {
  if (text === undefined) {
    throw new ValidationError("--if-version <n> is required", usage);
  }
  if (!/^\d+$/.test(text)) {
    throw new ValidationError(
      `Invalid --if-version "${text}": expected a whole number >= 0`,
      usage,
    );
  }
  return Number(text);
}

async function boardSetCommand(
  args: string[],
  options: CliOptions,
): Promise<void> {
  const { positional, flags } = parseArgs(
    args,
    {
      "if-version": { hasValue: true },
      patch: { hasValue: true },
      complete: { hasValue: false },
      result: { short: "r", hasValue: true },
      json: { hasValue: false },
      help: { short: "h", hasValue: false },
    },
    "board set",
  );

  if (getBooleanFlag(flags, "help")) {
    console.log(HELP);
    return;
  }

  const json = getBooleanFlag(flags, "json");
  let task: Task;
  try {
    const id = positional[0];
    if (!id) {
      throw new ValidationError("Task ID is required", USAGE);
    }
    const ifVersion = parseVersion(getStringFlag(flags, "if-version"));
    // Not getStringFlag: an empty patch value must be an error, not absent
    const patchFlag = flags.patch;
    const patch = parsePatch(
      typeof patchFlag === "string" ? patchFlag : undefined,
    );

    // No sync registry: a board write is never sent anywhere
    const service = new TaskService({
      storage: options.storage,
      syncRegistry: null,
    });
    task = await service.boardSet(id, {
      ifVersion,
      patch,
      complete: getBooleanFlag(flags, "complete"),
      result: getStringFlag(flags, "result"),
    });
  } catch (err) {
    failCli(err, json);
  }

  if (json) {
    console.log(JSON.stringify(task, null, 2));
    return;
  }
  console.log(
    `${colors.green}Updated${colors.reset} board card ${colors.bold}${task.id}${colors.reset} (version ${task.version ?? 0})`,
  );
  console.log(formatTaskShow(task));
}
