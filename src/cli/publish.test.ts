import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import nock from "nock";
import { runCli } from "./index.js";
import type { CliTestFixture } from "./test-helpers.js";
import {
  createCliTestFixture,
  createTestSyncRegistry,
  TASK_ID_REGEX,
} from "./test-helpers.js";
import type { SyncRegistry } from "../core/sync/index.js";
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

describe("local-only tasks and dex publish (CLI)", () => {
  let fixture: CliTestFixture;
  let syncRegistry: SyncRegistry;
  let originalToken: string | undefined;

  beforeEach(() => {
    fixture = createCliTestFixture();
    originalToken = process.env.GITHUB_TOKEN;
    process.env.GITHUB_TOKEN = "test-token";
    syncRegistry = createTestSyncRegistry({ github: {}, shortcut: {} });
  });

  afterEach(() => {
    fixture.cleanup();
    nock.cleanAll();
    if (originalToken !== undefined) {
      process.env.GITHUB_TOKEN = originalToken;
    } else {
      delete process.env.GITHUB_TOKEN;
    }
    vi.restoreAllMocks();
  });

  function stdout(): string {
    return fixture.output.stdout.join("\n");
  }
  function stderr(): string {
    return fixture.output.stderr.join("\n");
  }
  function clearOutput(): void {
    fixture.output.stdout.length = 0;
    fixture.output.stderr.length = 0;
  }

  /** Run without sync services (so creating tasks makes no HTTP calls). */
  async function runLocal(args: string[]): Promise<void> {
    await runCli(args, { storage: fixture.storage });
  }

  async function run(args: string[]): Promise<void> {
    await runCli(args, { storage: fixture.storage, syncRegistry });
  }

  async function expectExit(promise: Promise<void>): Promise<void> {
    await expect(promise).rejects.toThrow("process.exit called");
  }

  async function create(args: string[]): Promise<string> {
    await runLocal(["create", ...args]);
    const id = stdout().match(TASK_ID_REGEX)?.[1];
    if (!id) throw new Error(`no task id in: ${stdout()}`);
    clearOutput();
    return id;
  }

  async function getTask(id: string): Promise<Task> {
    const store = await fixture.storage.readAsync();
    return store.tasks.find((t) => t.id === id)!;
  }

  describe("create and edit", () => {
    it("dex create --local-only marks the task local_only", async () => {
      const id = await create(["Secret", "--local-only"]);
      expect((await getTask(id)).local_only).toBe(true);
      const stock = await create(["Stock"]);
      expect((await getTask(stock)).local_only).toBeFalsy();
    });

    it("dex create uses default_local_only from options", async () => {
      await runCli(["create", "Default"], {
        storage: fixture.storage,
        defaultLocalOnly: true,
      });
      const id = stdout().match(TASK_ID_REGEX)![1];
      expect((await getTask(id)).local_only).toBe(true);
    });

    it("dex edit --public-summary and --local-only set the fields", async () => {
      const id = await create(["Task"]);
      await runLocal([
        "edit",
        id,
        "--public-summary",
        "Shareable",
        "--local-only",
      ]);
      const t = await getTask(id);
      expect(t.public_summary).toBe("Shareable");
      expect(t.local_only).toBe(true);
    });
  });

  describe("dex sync", () => {
    it("makes no HTTP calls for local_only tasks (sync all)", async () => {
      const id = await create(["Secret", "--local-only"]);
      await create(["Secret child", "--parent", id]);
      const trap = trapHttp();
      await run(["sync"]);
      expect(trap.calls).toEqual([]);
    });

    it("refuses a local_only task by id, with no HTTP calls", async () => {
      const id = await create(["Secret", "--local-only"]);
      const child = await create(["Secret child", "--parent", id]);
      const trap = trapHttp();
      await expectExit(run(["sync", id]));
      expect(stderr()).toMatch(/local-only/);
      clearOutput();
      await expectExit(run(["sync", child]));
      expect(stderr()).toMatch(/local-only/);
      expect(trap.calls).toEqual([]);
    });
  });

  describe("dex export", () => {
    it("refuses local_only tasks and their subtasks, with no HTTP calls", async () => {
      const id = await create(["Secret", "--local-only"]);
      const child = await create(["Secret child", "--parent", id]);
      const trap = trapHttp();
      await run(["export", id, child]);
      expect(stderr()).toMatch(new RegExp(`${id}.*local-only`));
      expect(stderr()).toMatch(new RegExp(`${child}.*local-only`));
      expect(trap.calls).toEqual([]);
    });
  });

  describe("dex publish", () => {
    function mockCreate(owner: string, repo: string, number: number) {
      const sent: Array<Record<string, unknown>> = [];
      nock("https://api.github.com")
        .post(`/repos/${owner}/${repo}/issues`, (body) => {
          sent.push(body);
          return true;
        })
        .reply(201, {
          number,
          html_url: `https://github.com/${owner}/${repo}/issues/${number}`,
        });
      return sent;
    }

    it("refuses a task without public_summary", async () => {
      const id = await create(["Secret", "--local-only"]);
      const trap = trapHttp();
      await expectExit(run(["publish", id, "--repo", "pub-owner/pub-repo"]));
      expect(stderr()).toMatch(/public.summary/i);
      expect(trap.calls).toEqual([]);
      expect((await getTask(id)).local_only).toBe(true);
    });

    it("refuses without --repo", async () => {
      const id = await create(["Secret", "--local-only"]);
      await runLocal(["edit", id, "--public-summary", "Shareable"]);
      clearOutput();
      const trap = trapHttp();
      await expectExit(run(["publish", id]));
      expect(stderr()).toMatch(/--repo/);
      expect(trap.calls).toEqual([]);
    });

    it("creates the issue in the given repo with only name and public_summary", async () => {
      const id = await create([
        "Public name",
        "--local-only",
        "--description",
        "private description",
      ]);
      await create(["Private subtask", "--parent", id]);
      await runLocal(["edit", id, "--public-summary", "What we can say"]);
      clearOutput();
      const sent = mockCreate("pub-owner", "pub-repo", 42);
      const trap = trapHttp();

      await run(["publish", id, "--repo", "pub-owner/pub-repo", "--json"]);

      expect(trap.calls).toEqual([]);
      expect(sent).toEqual([
        expect.objectContaining({
          title: "Public name",
          body: "What we can say",
        }),
      ]);
      expect(JSON.stringify(sent)).not.toMatch(/private|Private/);

      const output = JSON.parse(stdout());
      expect(output).toMatchObject({
        id,
        issueNumber: 42,
        issueUrl: "https://github.com/pub-owner/pub-repo/issues/42",
        repo: "pub-owner/pub-repo",
      });

      const t = await getTask(id);
      expect(t.local_only).toBe(false);
      expect(t.metadata?.github).toMatchObject({
        issueNumber: 42,
        repo: "pub-owner/pub-repo",
        published: true,
      });
    });

    it("refuses a task that is already published", async () => {
      const id = await create(["Public name", "--local-only"]);
      await runLocal(["edit", id, "--public-summary", "Summary"]);
      mockCreate("pub-owner", "pub-repo", 42);
      await run(["publish", id, "--repo", "pub-owner/pub-repo"]);
      clearOutput();

      const trap = trapHttp();
      await expectExit(run(["publish", id, "--repo", "pub-owner/pub-repo"]));
      expect(stderr()).toMatch(/already published/i);
      expect(trap.calls).toEqual([]);
    });

    it("refuses a subtask", async () => {
      const parent = await create(["Parent", "--local-only"]);
      const child = await create(["Child", "--parent", parent]);
      await runLocal(["edit", child, "--public-summary", "Summary"]);
      clearOutput();
      const trap = trapHttp();
      await expectExit(run(["publish", child, "--repo", "pub-owner/pub-repo"]));
      expect(stderr()).toMatch(/subtask/i);
      expect(trap.calls).toEqual([]);
    });
  });

  describe("help", () => {
    it("dex help lists publish and the new flags", async () => {
      await runLocal(["help"]);
      expect(stdout()).toMatch(/publish <id> --repo/);
      expect(stdout()).toMatch(/--local-only/);
      expect(stdout()).toMatch(/--public-summary/);
    });

    it("subcommand help documents the new flags", async () => {
      await runLocal(["publish", "--help"]);
      expect(stdout()).toMatch(/--repo/);
      expect(stdout()).toMatch(/--json/);
      clearOutput();
      await runLocal(["create", "--help"]);
      expect(stdout()).toMatch(/--local-only/);
      clearOutput();
      await runLocal(["edit", "--help"]);
      expect(stdout()).toMatch(/--public-summary/);
      expect(stdout()).toMatch(/--local-only/);
    });
  });
});
