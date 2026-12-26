import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import nock from "nock";
import { runCli } from "./index.js";
import { captureOutput, createTestSyncRegistry } from "./test-helpers.js";
import type { CapturedOutput } from "./test-helpers.js";
import { JsonlStorage } from "../core/storage/jsonl-storage.js";
import type { Task } from "../types.js";
import { trapHttp } from "../test-utils/http-trap.js";

vi.mock("../core/github/remote.js", async (importOriginal) => {
  const original =
    await importOriginal<typeof import("../core/github/remote.js")>();
  return {
    ...original,
    getGitHubRepo: vi.fn(() => ({ owner: "test-owner", repo: "test-repo" })),
  };
});

vi.mock("./git.js", async (importOriginal) => {
  const original = await importOriginal<typeof import("./git.js")>();
  return { ...original, verifyCommitExists: vi.fn().mockReturnValue(true) };
});

vi.mock("node:child_process", async (importOriginal) => {
  const original = await importOriginal<typeof import("node:child_process")>();
  return {
    ...original,
    execSync: vi.fn((cmd: string) => {
      if (cmd.includes("gh auth token")) {
        throw new Error("gh not authenticated");
      }
      if (cmd.includes("git merge-base --is-ancestor")) {
        throw new Error("not ancestor");
      }
      return "";
    }),
  };
});

const BOARD_HINT = /board card; move it through the board API/;

describe("board cards (CLI)", () => {
  let tempDir: string;
  let storage: JsonlStorage;
  let output: CapturedOutput;
  let mockExit: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "dex-cli-board-"));
    storage = new JsonlStorage({ path: tempDir });
    output = captureOutput();
    mockExit = vi.spyOn(process, "exit").mockImplementation((() => {
      throw new Error("process.exit called");
    }) as () => never);
  });

  afterEach(() => {
    output.restore();
    mockExit.mockRestore();
    nock.cleanAll();
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  const stdout = () => output.stdout.join("\n");
  const stderr = () => output.stderr.join("\n");
  function clear(): void {
    output.stdout.length = 0;
    output.stderr.length = 0;
  }

  async function run(args: string[]): Promise<void> {
    await runCli(args, { storage });
  }

  async function expectExit(promise: Promise<void>): Promise<void> {
    await expect(promise).rejects.toThrow("process.exit called");
  }

  function json<T = Record<string, unknown>>(): T {
    return JSON.parse(stdout()) as T;
  }

  function raw(id: string): Task | undefined {
    return new JsonlStorage({ path: tempDir })
      .read()
      .tasks.find((t) => t.id === id);
  }

  async function create(name = "Card"): Promise<string> {
    await run(["create", name, "--json"]);
    const id = json<Task>().id;
    clear();
    return id;
  }

  /** A board card at version 2. */
  async function card(): Promise<string> {
    const id = await create();
    await run([
      "board",
      "set",
      id,
      "--if-version",
      "1",
      "--patch",
      '{"column":"todo"}',
    ]);
    clear();
    return id;
  }

  describe("dex board set", () => {
    it("--json prints the resulting task with id and version", async () => {
      const id = await create();
      await run([
        "board",
        "set",
        id,
        "--if-version",
        "1",
        "--patch",
        '{"column":"todo","wip":3}',
        "--json",
      ]);
      const task = json<Task>();
      expect(task.id).toBe(id);
      expect(task.version).toBe(2);
      expect(task.metadata?.board).toEqual({ column: "todo", wip: 3 });
      expect(raw(id)!.metadata?.board).toEqual({ column: "todo", wip: 3 });
    });

    it("merges one level deep and deletes keys set to null", async () => {
      const id = await card();
      await run([
        "board",
        "set",
        id,
        "--if-version",
        "2",
        "--patch",
        '{"column":null,"lane":"fast"}',
      ]);
      expect(raw(id)!.metadata?.board).toEqual({ lane: "fast" });
      expect(stdout()).toContain(id);
    });

    it("refuses a stale version: non-zero exit, version error JSON on stdout", async () => {
      const id = await card();
      await expectExit(
        run([
          "board",
          "set",
          id,
          "--if-version",
          "1",
          "--patch",
          '{"column":"doing"}',
          "--json",
        ]),
      );
      expect(json()).toEqual({ error: "version", expected: 1, actual: 2 });
      expect(stderr()).toMatch(/version 2, not 1/);
      expect(raw(id)!.metadata?.board).toEqual({ column: "todo" });
      expect(raw(id)!.version).toBe(2);
    });

    it("refuses a stale version without --json on stderr only", async () => {
      const id = await card();
      await expectExit(
        run(["board", "set", id, "--if-version", "5", "--patch", "{}"]),
      );
      expect(stderr()).toMatch(/version 2, not 5/);
      expect(stdout()).toBe("");
    });

    it("--complete completes in one write (version bumps once)", async () => {
      const id = await card();
      await run([
        "board",
        "set",
        id,
        "--if-version",
        "2",
        "--patch",
        '{"column":"done"}',
        "--complete",
        "--result",
        "merged",
        "--json",
      ]);
      const task = json<Task>();
      expect(task).toMatchObject({
        version: 3,
        completed: true,
        result: "merged",
      });
      expect(raw(id)).toMatchObject({ version: 3, completed: true });
    });

    it("--complete works without --result", async () => {
      const id = await card();
      await run([
        "board",
        "set",
        id,
        "--if-version",
        "2",
        "--patch",
        "{}",
        "--complete",
      ]);
      expect(raw(id)!.completed).toBe(true);
    });

    it("rejects bad input with a JSON error under --json", async () => {
      const id = await create();
      const cases: string[][] = [
        ["board", "set", id, "--patch", "{}", "--json"],
        ["board", "set", id, "--if-version", "x", "--patch", "{}", "--json"],
        ["board", "set", id, "--if-version", "1", "--json"],
        ["board", "set", id, "--if-version", "1", "--patch", "{", "--json"],
        ["board", "set", id, "--if-version", "1", "--patch", "[1]", "--json"],
        ["board", "set", "--if-version", "1", "--patch", "{}", "--json"],
        ["board", "set", "nope0000", "--if-version", "1", "--patch", "{}"],
      ];
      for (const args of cases) {
        clear();
        await expectExit(run(args));
        if (args.includes("--json")) {
          expect(typeof json().error).toBe("string");
        }
        expect(stderr()).toMatch(/Error/);
      }
      expect(raw(id)!.version).toBe(1);
    });

    it("rejects an unknown board subcommand", async () => {
      await expectExit(run(["board", "move", "x"]));
      expect(stderr()).toMatch(/board set/);
    });

    it("makes no HTTP calls even for a task that is not local_only", async () => {
      const id = await create("Public");
      expect(raw(id)!.local_only).toBeFalsy();
      const syncRegistry = createTestSyncRegistry({ github: {}, shortcut: {} });
      const trap = trapHttp();
      await runCli(
        [
          "board",
          "set",
          id,
          "--if-version",
          "1",
          "--patch",
          '{"column":"done"}',
          "--complete",
        ],
        { storage, syncRegistry },
      );
      expect(trap.calls).toEqual([]);
      expect(raw(id)!.completed).toBe(true);
    });

    it("shows help", async () => {
      await run(["board", "set", "--help"]);
      expect(stdout()).toMatch(/--if-version/);
      expect(stdout()).toMatch(/--patch/);
      expect(stdout()).toMatch(/--complete/);
    });
  });

  describe("--json on create and edit (F7)", () => {
    it("create --json prints the task with id and version", async () => {
      await run(["create", "New", "--description", "d", "--json"]);
      const task = json<Task>();
      expect(task.name).toBe("New");
      expect(task.version).toBe(1);
      expect(raw(task.id)).toBeDefined();
    });

    it("create keeps its human output without --json", async () => {
      await run(["create", "New"]);
      expect(stdout()).toMatch(/Created/);
      expect(() => JSON.parse(stdout())).toThrow();
    });

    it("create --json reports errors as JSON on stdout and exits non-zero", async () => {
      await expectExit(run(["create", "--json"]));
      expect(typeof json().error).toBe("string");
      clear();
      await expectExit(
        run(["create", "Sub", "--parent", "nope0000", "--json"]),
      );
      expect(json().error).toMatch(/nope0000/);
      expect(stderr()).toMatch(/Error/);
    });

    it("edit --json prints the task with its new version", async () => {
      const id = await create();
      await run(["edit", id, "-n", "Renamed", "--json"]);
      const task = json<Task>();
      expect(task).toMatchObject({ id, name: "Renamed", version: 2 });
    });

    it("edit --json reports a missing task as JSON", async () => {
      await expectExit(run(["edit", "nope0000", "-n", "x", "--json"]));
      expect(json().error).toMatch(/nope0000/);
    });

    it("edit keeps its human output without --json", async () => {
      const id = await create();
      await run(["edit", id, "-n", "Renamed"]);
      expect(stdout()).toMatch(/Updated/);
    });
  });

  // board-milestones D13
  describe("dex edit --if-version", () => {
    it("writes text, blockers and the board patch in one write", async () => {
      const id = await card();
      const blocker = await create("Blocker");
      await run([
        "edit",
        id,
        "--if-version",
        "2",
        "-n",
        "Renamed",
        "--add-blocker",
        blocker,
        "--board-patch",
        '{"column":"doing","points":2}',
        "--json",
      ]);
      expect(json<Task>()).toMatchObject({
        id,
        name: "Renamed",
        blockedBy: [blocker],
        version: 3,
      });
      expect(raw(id)!.metadata?.board).toEqual({ column: "doing", points: 2 });
    });

    it("--no-parent takes a card off its parent", async () => {
      const parent = await create("Milestone");
      const id = await card();
      await run(["edit", id, "--if-version", "2", "--parent", parent]);
      clear();
      await run(["edit", id, "--if-version", "3", "--no-parent", "--json"]);
      expect(json<Task>()).toMatchObject({ id, parent_id: null, version: 4 });
      expect(raw(id)!.parent_id).toBeNull();
      expect(raw(parent)!.children).toEqual([]);
    });

    it("refuses an empty --parent, and --parent with --no-parent", async () => {
      const parent = await create("Milestone");
      const id = await card();
      await run(["edit", id, "--if-version", "2", "--parent", parent]);
      for (const args of [
        ["--json", "--parent", ""],
        ["--json", "--parent"],
        ["--json", "--parent", parent, "--no-parent"],
      ]) {
        clear();
        await expectExit(run(["edit", id, "--if-version", "3", ...args]));
        expect(String(json().error)).toContain("--no-parent");
      }
      expect(raw(id)!).toMatchObject({ parent_id: parent, version: 3 });
    });

    it("a stale version exits 3 with the version error JSON and writes nothing", async () => {
      const id = await card();
      await expectExit(
        run(["edit", id, "--if-version", "1", "-n", "x", "--json"]),
      );
      expect(mockExit).toHaveBeenCalledWith(3);
      expect(json()).toEqual({ error: "version", expected: 1, actual: 2 });
      expect(raw(id)!).toMatchObject({ name: "Card", version: 2 });
    });

    it("refuses --board-patch without --if-version, and bad values", async () => {
      const id = await card();
      for (const args of [
        ["--board-patch", '{"column":"doing"}'],
        ["--if-version", "two", "-n", "x"],
        ["--if-version", "2", "--board-patch", "[1]"],
        ["--if-version", "2", "--board-patch", "{nope"],
      ]) {
        clear();
        await expectExit(run(["edit", id, ...args, "--json"]));
        expect(json().error).toBeTruthy();
      }
      expect(raw(id)!.version).toBe(2);
    });

    it("makes no HTTP calls even for a task that is not local_only", async () => {
      const id = await create("Public");
      expect(raw(id)!.local_only).toBeFalsy();
      const syncRegistry = createTestSyncRegistry({ github: {}, shortcut: {} });
      const trap = trapHttp();
      await runCli(["edit", id, "--if-version", "1", "-n", "Renamed"], {
        storage,
        syncRegistry,
      });
      expect(trap.calls).toEqual([]);
      expect(raw(id)!.name).toBe("Renamed");
    });
  });

  describe("guard rails on board cards (F8)", () => {
    it("dex start refuses, --force works", async () => {
      const id = await card();
      await expectExit(run(["start", id]));
      expect(stderr()).toMatch(BOARD_HINT);
      await run(["start", id, "--force"]);
      expect(raw(id)!.started_at).toBeTruthy();
    });

    it("dex complete refuses, --force works", async () => {
      const id = await card();
      await expectExit(run(["complete", id, "--result", "r"]));
      expect(stderr()).toMatch(BOARD_HINT);
      expect(raw(id)!.completed).toBe(false);
      await run(["complete", id, "--result", "r", "--force"]);
      expect(raw(id)!.completed).toBe(true);
    });

    it("dex delete refuses, --force works", async () => {
      const id = await card();
      await expectExit(run(["delete", id]));
      expect(stderr()).toMatch(BOARD_HINT);
      expect(raw(id)).toBeDefined();
      await run(["delete", id, "--force"]);
      expect(raw(id)).toBeUndefined();
    });

    it("dex archive refuses, --force works", async () => {
      const id = await card();
      await run([
        "board",
        "set",
        id,
        "--if-version",
        "2",
        "--patch",
        "{}",
        "--complete",
      ]);
      clear();
      await expectExit(run(["archive", id]));
      expect(stderr()).toMatch(BOARD_HINT);
      expect(raw(id)).toBeDefined();
      await run(["archive", id, "--force"]);
      expect(raw(id)).toBeUndefined();
    });

    it("dex edit (with and without --commit) keeps metadata.board", async () => {
      const id = await card();
      await run(["edit", id, "-n", "Renamed"]);
      await run(["edit", id, "--commit", "abc1234"]);
      expect(raw(id)!.metadata).toMatchObject({
        board: { column: "todo" },
        commit: { sha: "abc1234" },
      });
    });

    it("exits 3 on a version mismatch, 1 on other errors", async () => {
      const id = await card();
      await expectExit(
        run(["board", "set", id, "--if-version", "1", "--patch", "{}"]),
      );
      expect(mockExit).toHaveBeenLastCalledWith(3);
      await expectExit(
        run(["board", "set", id, "--if-version", "2", "--patch", "[]"]),
      );
      expect(mockExit).toHaveBeenLastCalledWith(1);
    });

    it("dex archive --completed skips board cards", async () => {
      const id = await card();
      await run([
        "board",
        "set",
        id,
        "--if-version",
        "2",
        "--patch",
        "{}",
        "--complete",
      ]);
      clear();
      await run(["archive", "--completed"]);
      expect(raw(id)).toBeDefined();
    });
  });
});
