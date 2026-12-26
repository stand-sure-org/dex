import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import nock from "nock";
import { TaskService } from "./task-service.js";
import { JsonlStorage } from "./storage/jsonl-storage.js";
import { SyncRegistry } from "./sync/index.js";
import { GitHubSyncService } from "./github/index.js";
import { ShortcutSyncService } from "./shortcut/index.js";
import { ValidationError } from "../errors.js";
import type { Task, TaskStore } from "../types.js";
import { trapHttp } from "../test-utils/http-trap.js";
import {
  setupShortcutMock,
  createMemberFixture,
  createTeamFixture,
  createWorkflowFixture,
  createStoryFixture,
} from "../test-utils/shortcut-mock.js";

vi.mock("node:child_process", async (importOriginal) => {
  const original = await importOriginal<typeof import("node:child_process")>();
  return {
    ...original,
    execSync: vi.fn((cmd: string) => {
      if (cmd.includes("git merge-base --is-ancestor")) {
        throw new Error("not ancestor");
      }
      return "";
    }),
  };
});

const GH = "https://api.github.com";

function task(overrides: Partial<Task> = {}): Task {
  const now = new Date().toISOString();
  return {
    id: "task0001",
    parent_id: null,
    name: "A task",
    description: "private description",
    completed: false,
    priority: 1,
    result: null,
    metadata: null,
    created_at: now,
    updated_at: now,
    started_at: null,
    completed_at: null,
    blockedBy: [],
    blocks: [],
    children: [],
    ...overrides,
  };
}

function github(owner = "test-owner", repo = "test-repo"): GitHubSyncService {
  return new GitHubSyncService({ repo: { owner, repo }, token: "t" });
}

function shortcut(): ShortcutSyncService {
  return new ShortcutSyncService({
    token: "t",
    workspace: "test-workspace",
    team: "test-team",
  });
}

/** Capture issue create/update payloads sent to a repo. */
function captureIssues(owner: string, repo: string, issueNumber = 7) {
  const sent: Array<{ method: string; body: Record<string, unknown> }> = [];
  const scope = nock(GH).persist();
  scope.get(`/repos/${owner}/${repo}/issues`).query(true).reply(200, []);
  scope
    .post(`/repos/${owner}/${repo}/issues`, (body) => {
      sent.push({ method: "POST", body });
      return true;
    })
    .reply(201, {
      number: issueNumber,
      html_url: `https://github.com/${owner}/${repo}/issues/${issueNumber}`,
    });
  scope.get(`/repos/${owner}/${repo}/issues/${issueNumber}`).reply(200, {
    number: issueNumber,
    title: "old title",
    body: "old body",
    state: "open",
    labels: [{ name: "user-label" }],
  });
  scope
    .patch(`/repos/${owner}/${repo}/issues/${issueNumber}`, (body) => {
      sent.push({ method: "PATCH", body });
      return true;
    })
    .reply(200, { number: issueNumber });
  return sent;
}

afterEach(() => {
  nock.cleanAll();
  vi.restoreAllMocks();
});

describe("TaskService local_only and public_summary", () => {
  let dir: string;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "dex-local-only-"));
  });

  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const service = (opts: { defaultLocalOnly?: boolean } = {}) =>
    new TaskService({ storage: new JsonlStorage(dir), ...opts });

  it("creates a local_only task on request, and stock tasks otherwise", async () => {
    const s = service();
    expect((await s.create({ name: "x", local_only: true })).local_only).toBe(
      true,
    );
    expect((await s.create({ name: "y" })).local_only).toBeFalsy();
  });

  it("makes every new task local_only when defaultLocalOnly is set", async () => {
    const s = service({ defaultLocalOnly: true });
    expect((await s.create({ name: "x" })).local_only).toBe(true);
    await expect(s.create({ name: "y", local_only: false })).rejects.toThrow(
      ValidationError,
    );
  });

  it("refuses to clear local_only through update", async () => {
    const s = service();
    const t = await s.create({ name: "x", local_only: true });
    await expect(s.update({ id: t.id, local_only: false })).rejects.toThrow(
      /local.only.*publish/i,
    );
    expect((await s.get(t.id))!.local_only).toBe(true);
  });

  it("allows setting local_only and public_summary through update", async () => {
    const s = service();
    const t = await s.create({ name: "x" });
    const u = await s.update({
      id: t.id,
      local_only: true,
      public_summary: "Safe to share",
    });
    expect(u.local_only).toBe(true);
    expect(u.public_summary).toBe("Safe to share");
  });

  it("markPublished clears local_only and records the issue", async () => {
    const s = service();
    const t = await s.create({ name: "x", local_only: true });
    const p = await s.markPublished(t.id, {
      issueNumber: 3,
      issueUrl: "https://github.com/pub/repo/issues/3",
      repo: "pub/repo",
      state: "open",
      published: true,
    });
    expect(p.local_only).toBe(false);
    expect(p.metadata?.github).toMatchObject({
      repo: "pub/repo",
      issueNumber: 3,
      published: true,
    });
  });
});

describe("no HTTP for local_only tasks", () => {
  let dir: string;
  let s: TaskService;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "dex-local-only-http-"));
    const registry = new SyncRegistry();
    registry.register(github());
    registry.register(shortcut());
    s = new TaskService({
      storage: new JsonlStorage(dir),
      syncRegistry: registry,
    });
  });

  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("the trap sees requests for a stock task (sanity check)", async () => {
    const trap = trapHttp();
    vi.spyOn(console, "warn").mockImplementation(() => {});
    await s.create({ name: "stock" });
    expect(trap.calls.length).toBeGreaterThan(0);
  });

  it("on_change sync after create, update, start, complete", async () => {
    const trap = trapHttp();
    const t = await s.create({ name: "secret", local_only: true });
    await s.update({ id: t.id, description: "more secret" });
    await s.start(t.id);
    await s.complete(t.id, "done secretly");
    const child = await s.create({ name: "child of secret", parent_id: t.id });
    await s.update({ id: child.id, name: "renamed child" });
    expect(trap.calls).toEqual([]);
  });

  it("a child private only through its parent, when it leaves that parent", async () => {
    const trap = trapHttp();
    const secret = await s.create({ name: "secret", local_only: true });
    const a = await s.create({ name: "a", parent_id: secret.id });
    const b = await s.create({ name: "b", parent_id: secret.id });
    const leaf = await s.create({ name: "leaf", parent_id: a.id });
    expect(a.local_only).toBeFalsy();

    // Off the parent, or under a public one: neither publishes the task
    const loose = await s.update({ id: a.id, parent_id: null });
    expect(loose).toMatchObject({ parent_id: null, local_only: true });
    await s.update({ id: leaf.id, name: "renamed leaf" });
    const open = await new TaskService({
      storage: new JsonlStorage(dir),
      syncRegistry: null,
    }).create({ name: "public" });
    const moved = await s.update({ id: b.id, parent_id: open.id });
    expect(moved).toMatchObject({ parent_id: open.id, local_only: true });

    expect(trap.calls).toEqual([]);
  });

  it("a public child that leaves a public parent stays public", async () => {
    const quiet = new TaskService({
      storage: new JsonlStorage(dir),
      syncRegistry: null,
    });
    const parent = await quiet.create({ name: "parent" });
    const child = await quiet.create({ name: "child", parent_id: parent.id });
    const loose = await quiet.update({ id: child.id, parent_id: null });
    expect(loose.local_only).toBeFalsy();
  });

  it("closing remote items on delete", async () => {
    const t = await s.create({
      name: "was synced once",
      metadata: {
        github: {
          issueNumber: 5,
          issueUrl: "https://github.com/test-owner/test-repo/issues/5",
          repo: "test-owner/test-repo",
        },
        shortcut: {
          storyId: 9,
          storyUrl: "https://app.shortcut.com/w/story/9",
          workspace: "w",
        },
      },
      local_only: true,
    });
    const trap = trapHttp();
    await s.delete(t.id);
    expect(trap.calls).toEqual([]);
  });

  it("GitHub syncTask, syncAll and closeRemote", async () => {
    const parent = task({ id: "par00001", local_only: true });
    const child = task({ id: "chi00001", parent_id: "par00001" });
    const withIssue = task({
      id: "iss00001",
      local_only: true,
      metadata: {
        github: {
          issueNumber: 5,
          issueUrl: "https://github.com/test-owner/test-repo/issues/5",
          repo: "test-owner/test-repo",
        },
      },
    });
    const store: TaskStore = { tasks: [parent, child, withIssue] };
    const trap = trapHttp();
    const gh = github();

    expect(await gh.syncTask(parent, store)).toBeNull();
    expect(await gh.syncTask(child, store)).toBeNull();
    expect(await gh.syncTask(withIssue, store)).toBeNull();
    expect(await gh.syncAll(store)).toEqual([]);
    await gh.closeRemote(withIssue);
    expect(trap.calls).toEqual([]);
  });

  it("Shortcut syncTask, syncAll and closeRemote", async () => {
    const parent = task({ id: "par00001", local_only: true });
    const child = task({ id: "chi00001", parent_id: "par00001" });
    const withStory = task({
      id: "sto00001",
      local_only: true,
      metadata: {
        shortcut: {
          storyId: 9,
          storyUrl: "https://app.shortcut.com/w/story/9",
          workspace: "w",
        },
      },
    });
    const store: TaskStore = { tasks: [parent, child, withStory] };
    const trap = trapHttp();
    const sc = shortcut();

    expect(await sc.syncTask(parent, store)).toBeNull();
    expect(await sc.syncTask(child, store)).toBeNull();
    expect(await sc.syncAll(store)).toEqual([]);
    await sc.closeRemote(withStory);
    expect(trap.calls).toEqual([]);
  });
});

describe("local_only subtasks of a synced parent", () => {
  it("are left out of the GitHub issue body", async () => {
    const parent = task({ id: "par00001", name: "Parent", children: [] });
    const shown = task({
      id: "sub00001",
      name: "Visible subtask",
      parent_id: "par00001",
    });
    const hidden = task({
      id: "sub00002",
      name: "Hidden subtask",
      description: "hidden description",
      parent_id: "par00001",
      local_only: true,
    });
    const hiddenChild = task({
      id: "sub00003",
      name: "Hidden grandchild",
      parent_id: "sub00002",
    });
    const sent = captureIssues("test-owner", "test-repo");

    await github().syncTask(parent, {
      tasks: [parent, shown, hidden, hiddenChild],
    });

    expect(sent).toHaveLength(1);
    const body = String(sent[0].body.body);
    expect(body).toContain("Visible subtask");
    expect(body).not.toMatch(/Hidden|sub00002|sub00003|hidden description/);
  });

  it("are not created as Shortcut sub-stories", async () => {
    const parent = task({ id: "par00001", name: "Parent" });
    const shown = task({
      id: "sub00001",
      name: "Visible subtask",
      parent_id: "par00001",
    });
    const hidden = task({
      id: "sub00002",
      name: "Hidden subtask",
      parent_id: "par00001",
      local_only: true,
    });

    const sc = setupShortcutMock();
    sc.getCurrentMember(createMemberFixture());
    sc.listGroups([createTeamFixture()]);
    sc.getGroup("test-team-uuid", createTeamFixture());
    sc.getWorkflow(500000000, createWorkflowFixture({ id: 500000000 }));
    sc.searchStories([]);
    sc.listLabels([{ id: 1, name: "dex" }]);
    const names: string[] = [];
    nock("https://api.app.shortcut.com")
      .persist()
      .post("/api/v3/stories", (body: { name: string }) => {
        names.push(body.name);
        return true;
      })
      .reply(
        201,
        createStoryFixture({ id: 1000, name: "x", labels: [{ name: "dex" }] }),
      );

    await shortcut().syncTask(parent, { tasks: [parent, shown, hidden] });

    expect(names).toContain("Parent");
    expect(names).toContain("Visible subtask");
    expect(names).not.toContain("Hidden subtask");
  });
});

describe("publishing and public_summary rendering", () => {
  it("publishTask sends only the name and public_summary to the given repo", async () => {
    const t = task({
      name: "Public name",
      description: "private description",
      result: "private result",
      public_summary: "What the world may know",
      local_only: true,
    });
    const sent = captureIssues("pub-owner", "pub-repo", 12);
    const trap = trapHttp();

    const meta = await github("pub-owner", "pub-repo").publishTask(t);

    expect(trap.calls).toEqual([]);
    expect(sent).toHaveLength(1);
    expect(sent[0].body.title).toBe("Public name");
    expect(sent[0].body.body).toBe("What the world may know");
    expect(sent[0].body.labels ?? []).toEqual([]);
    expect(meta).toMatchObject({
      issueNumber: 12,
      repo: "pub-owner/pub-repo",
      published: true,
    });
  });

  it("later syncs of a published task go to its repo and render only name and public_summary", async () => {
    const parent = task({
      id: "pub00001",
      name: "Public name",
      description: "private description",
      result: "private result",
      public_summary: "What the world may know",
      metadata: {
        github: {
          issueNumber: 12,
          issueUrl: "https://github.com/pub-owner/pub-repo/issues/12",
          repo: "pub-owner/pub-repo",
          published: true,
        },
      },
    });
    const sub = task({
      id: "sub00001",
      name: "Stock subtask",
      parent_id: "pub00001",
    });
    const sent = captureIssues("pub-owner", "pub-repo", 12);
    const trap = trapHttp();
    const gh = github("test-owner", "test-repo");

    const one = await gh.syncTask(parent, { tasks: [parent, sub] });
    const all = await gh.syncAll({ tasks: [parent, sub] });

    expect(trap.calls).toEqual([]);
    expect(sent.length).toBeGreaterThan(0);
    for (const { body } of sent) {
      expect(body.title).toBe("Public name");
      expect(body.body).toBe("What the world may know");
      expect(body.labels).toEqual(["user-label"]);
    }
    for (const result of [one, all[0]]) {
      expect(result!.metadata).toMatchObject({
        repo: "pub-owner/pub-repo",
        issueNumber: 12,
        published: true,
      });
    }
  });

  it("a stock-synced task with public_summary renders only name and public_summary", async () => {
    const t = task({
      name: "Public name",
      description: "private description",
      public_summary: "Shareable summary",
    });
    const sent = captureIssues("test-owner", "test-repo");

    await github().syncTask(t, { tasks: [t] });

    expect(sent).toHaveLength(1);
    expect(sent[0].body.title).toBe("Public name");
    expect(sent[0].body.body).toBe("Shareable summary");
  });
});

describe("metadata never sent to GitHub", () => {
  const secretMetadata = {
    board: { column: "secret-column", lane: "secret-lane" },
    somethingElse: "secret-unknown",
  } as unknown as Task["metadata"];

  function assertNoSecrets(sent: Array<{ body: Record<string, unknown> }>) {
    expect(sent.length).toBeGreaterThan(0);
    for (const { body } of sent) {
      const text = JSON.stringify([body.title, body.body, body.labels]);
      expect(text).not.toMatch(/secret|board/);
    }
  }

  it("for stock tasks", async () => {
    const t = task({ name: "Stock", metadata: secretMetadata });
    const sent = captureIssues("test-owner", "test-repo");
    await github().syncTask(t, { tasks: [t] });
    assertNoSecrets(sent);
  });

  it("for published tasks", async () => {
    const t = task({
      name: "Published",
      public_summary: "Summary",
      metadata: secretMetadata,
    });
    const sent = captureIssues("pub-owner", "pub-repo", 12);
    const meta = await github("pub-owner", "pub-repo").publishTask(t);
    const published = task({
      ...t,
      metadata: { ...t.metadata, github: meta },
    });
    await github().syncTask(published, { tasks: [published] });
    assertNoSecrets(sent);
  });
});
