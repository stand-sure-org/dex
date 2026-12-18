import type { CliOptions } from "./utils.js";
import { createService, formatCliError } from "./utils.js";
import { colors } from "./colors.js";
import { getBooleanFlag, getStringFlag, parseArgs } from "./args.js";
import {
  GitHubSyncService,
  getGitHubIssueNumber,
  parseRepoString,
} from "../core/github/index.js";
import { getGitHubToken } from "../core/github/token.js";
import { hasPublicSummary } from "../core/sync/index.js";
import { loadConfig } from "../core/config.js";

const USAGE = "Usage: dex publish <task-id> --repo owner/name [--json]";

function fail(message: string, json: boolean): never {
  if (json) {
    console.error(JSON.stringify({ error: message }));
  } else {
    console.error(`${colors.red}Error:${colors.reset} ${message}`);
  }
  process.exit(1);
}

export async function publishCommand(
  args: string[],
  options: CliOptions,
): Promise<void> {
  const { positional, flags } = parseArgs(
    args,
    {
      repo: { hasValue: true },
      json: { hasValue: false },
      help: { short: "h", hasValue: false },
    },
    "publish",
  );

  if (getBooleanFlag(flags, "help")) {
    console.log(`${colors.bold}dex publish${colors.reset} - Make a task public as a GitHub issue

${colors.bold}USAGE:${colors.reset}
  dex publish <task-id> --repo owner/name [--json]

${colors.bold}ARGUMENTS:${colors.reset}
  <task-id>                  Task to publish (a root task, not a subtask)

${colors.bold}OPTIONS:${colors.reset}
  --repo <owner/name>        Repository to create the issue in (required;
                             not inferred from the git remote)
  --json                     Output the result as JSON
  -h, --help                 Show this help message

${colors.bold}WHAT IS SENT:${colors.reset}
  Only the task name (as the title) and its public summary (as the body).
  Never the description, result, subtasks or metadata. The task must have
  a public summary: set one with dex edit <id> --public-summary "...".

  Publishing clears local-only. Later syncs of the task go to the same
  repo and keep sending only the name and public summary.

${colors.bold}EXAMPLE:${colors.reset}
  dex edit abc123 --public-summary "Fixes login errors for SSO users"
  dex publish abc123 --repo acme/widgets
`);
    return;
  }

  const json = getBooleanFlag(flags, "json");
  const id = positional[0];
  if (!id) {
    fail(`Task ID is required\n${USAGE}`, json);
  }

  const repoArg = getStringFlag(flags, "repo");
  if (!repoArg) {
    fail(`--repo owner/name is required\n${USAGE}`, json);
  }
  const repo = parseRepoString(repoArg);
  if (!repo) {
    fail(`Invalid --repo "${repoArg}": expected owner/name`, json);
  }

  const service = createService(options);
  const task = await service.get(id);
  if (!task) {
    fail(`Task ${id} not found`, json);
  }
  if (task.parent_id) {
    fail(
      `Task ${id} is a subtask; only root tasks can be published (subtasks are never sent with a published task)`,
      json,
    );
  }
  const issueNumber = getGitHubIssueNumber(task);
  if (issueNumber) {
    fail(
      `Task ${id} is already published (${task.metadata?.github?.repo ?? "GitHub"} #${issueNumber})`,
      json,
    );
  }
  if (!hasPublicSummary(task)) {
    fail(
      `Task ${id} has no public summary; set one with: dex edit ${id} --public-summary "..."`,
      json,
    );
  }

  const config = loadConfig({ storagePath: options.storage.getIdentifier() });
  const tokenEnv = config.sync?.github?.token_env || "GITHUB_TOKEN";
  const token = getGitHubToken(tokenEnv);
  if (!token) {
    fail(
      `GitHub token not found. Set ${tokenEnv} or authenticate with: gh auth login`,
      json,
    );
  }

  try {
    const github = new GitHubSyncService({
      repo,
      token,
      labelPrefix: config.sync?.github?.label_prefix,
      storagePath: options.storage.getIdentifier(),
    });
    const metadata = await github.publishTask(task);
    await service.markPublished(task.id, metadata);

    if (json) {
      console.log(
        JSON.stringify(
          {
            id: task.id,
            issueNumber: metadata.issueNumber,
            issueUrl: metadata.issueUrl,
            repo: metadata.repo,
          },
          null,
          2,
        ),
      );
    } else {
      console.log(
        `${colors.green}Published${colors.reset} task ${colors.bold}${task.id}${colors.reset} to ${colors.cyan}${metadata.repo}${colors.reset}`,
      );
      console.log(`  ${colors.dim}${metadata.issueUrl}${colors.reset}`);
    }
  } catch (err) {
    if (json) {
      fail(err instanceof Error ? err.message : String(err), true);
    }
    console.error(formatCliError(err));
    process.exit(1);
  }
}
