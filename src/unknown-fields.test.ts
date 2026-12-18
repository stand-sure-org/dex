import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { runCli } from "./cli/index.js";
import type { CliTestFixture } from "./cli/test-helpers.js";
import {
  createCliTestFixture,
  createTaskAndGetId,
} from "./cli/test-helpers.js";
import { JsonlStorage } from "./core/storage/jsonl-storage.js";
import { ArchiveStorage } from "./core/storage/archive-storage.js";
import * as gitModule from "./cli/git.js";

vi.mock("./cli/git.js", async (importOriginal) => {
  const original = await importOriginal<typeof import("./cli/git.js")>();
  return {
    ...original,
    verifyCommitExists: vi.fn().mockReturnValue(true),
  };
});

type Json = Record<string, unknown>;

// Other tools keep their own fields on a task. dex rewrites the whole file on every
// change, so a field it drops while reading is lost for good.
describe("fields dex does not know", () => {
  // Not "board": metadata.board makes a task a board card (F8), whose start,
  // complete and archive are refused; board cards are covered in board tests
  const board = { column: "ready", claim: { by: "dev-1", lease: 3 } };
  const github = {
    issueNumber: 42,
    issueUrl: "https://github.com/o/r/issues/42",
    repo: "o/r",
    nodeId: "from-a-newer-version",
  };

  let fixture: CliTestFixture;
  let dir: string;
  let id: string;

  const lines = (file: string): Json[] =>
    fs
      .readFileSync(path.join(dir, file), "utf-8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as Json);

  const run = (...args: string[]) => runCli(args, { storage: fixture.storage });

  const taskOnDisk = (): Json =>
    lines("tasks.jsonl").find((task) => task.id === id)!;

  beforeEach(async () => {
    vi.mocked(gitModule.verifyCommitExists).mockReturnValue(true);
    fixture = createCliTestFixture();
    // The shared fixture uses the old one-file-per-task storage; dex itself uses JSONL
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "dex-unknown-fields-"));
    const storage = new JsonlStorage(dir) as unknown;
    fixture = { ...fixture, storage: storage as CliTestFixture["storage"] };
    id = await createTaskAndGetId(fixture, "A card");

    const tasks = lines("tasks.jsonl").map((task) => ({
      ...task,
      local_only: true,
      metadata: { github, kanban: board },
    }));
    fs.writeFileSync(
      path.join(dir, "tasks.jsonl"),
      tasks.map((task) => JSON.stringify(task)).join("\n") + "\n",
    );
  });

  afterEach(() => {
    fixture.cleanup();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const expectKept = (task: Json) => {
    expect(task.local_only).toBe(true);
    expect(task.metadata).toMatchObject({ github, kanban: board });
  };

  it("survive a change to another task", async () => {
    await createTaskAndGetId(fixture, "Another");
    expectKept(taskOnDisk());
  });

  it("survive edit, with and without a commit", async () => {
    await run("edit", id, "-n", "Renamed");
    expect(taskOnDisk().name).toBe("Renamed");
    expectKept(taskOnDisk());

    await run("edit", id, "--commit", "abc123");
    expectKept(taskOnDisk());
  });

  it("survive start and complete", async () => {
    await run("start", id);
    expectKept(taskOnDisk());

    await run("complete", id, "-r", "Done", "--no-commit");
    expect(taskOnDisk().completed).toBe(true);
    expectKept(taskOnDisk());
  });

  it("survive completing with a commit, which is added to the metadata", async () => {
    await run("complete", id, "-r", "Done", "--commit", "abc123");
    expectKept(taskOnDisk());
    expect(taskOnDisk().metadata).toMatchObject({ commit: { sha: "abc123" } });
  });

  it("survive archiving, and later changes to the archive", async () => {
    await run("complete", id, "-r", "Done", "--no-commit");
    await run("archive", id);

    expectKept(lines("archive.jsonl")[0]);

    const archive = new ArchiveStorage({ path: dir });
    archive.writeArchive(archive.readArchive());
    expectKept(lines("archive.jsonl")[0]);
  });
});
