import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import nock from "nock";
import { TaskService } from "./task-service.js";
import { JsonlStorage } from "./storage/jsonl-storage.js";
import { SyncRegistry } from "./sync/index.js";
import { GitHubSyncService } from "./github/index.js";
import { planAutoArchive } from "./auto-archive.js";
import {
  NotFoundError,
  ValidationError,
  VersionMismatchError,
} from "../errors.js";
import type { Task } from "../types.js";
import { trapHttp } from "../test-utils/http-trap.js";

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

const BOARD_HINT = /board card; move it through the board API/;

describe("TaskService board cards", () => {
  let tempDir: string;
  let storage: JsonlStorage;
  let service: TaskService;

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "dex-board-"));
    storage = new JsonlStorage({ path: tempDir });
    service = new TaskService({ storage, syncRegistry: null });
  });

  afterEach(() => {
    fs.rmSync(tempDir, { recursive: true, force: true });
    nock.cleanAll();
  });

  function raw(id: string): Task {
    return new JsonlStorage({ path: tempDir })
      .read()
      .tasks.find((t) => t.id === id)!;
  }

  /** A task that is a board card at version 2. */
  async function card(board: Record<string, unknown> = { column: "todo" }) {
    const t = await service.create({ name: "Card", local_only: true });
    expect(t.version).toBe(1);
    return service.boardSet(t.id, { ifVersion: 1, patch: board });
  }

  describe("boardSet", () => {
    it("creates metadata.board when the task has none, and bumps version", async () => {
      const t = await service.create({ name: "Card" });
      const after = await service.boardSet(t.id, {
        ifVersion: 1,
        patch: { column: "todo", wip: 2 },
      });
      expect(after.metadata?.board).toEqual({ column: "todo", wip: 2 });
      expect(after.version).toBe(2);
      expect(raw(t.id).metadata?.board).toEqual({ column: "todo", wip: 2 });
    });

    it("merges one level deep: keys set, null deletes, nested objects replaced", async () => {
      const c = await card({
        column: "todo",
        owner: "a",
        meta: { x: 1, y: 2 },
      });
      const after = await service.boardSet(c.id, {
        ifVersion: 2,
        patch: { column: "doing", owner: null, meta: { z: 3 }, added: [1] },
      });
      expect(after.metadata?.board).toEqual({
        column: "doing",
        meta: { z: 3 },
        added: [1],
      });
      expect(after.version).toBe(3);
    });

    it("keeps an emptied board as {} so the task stays a board card", async () => {
      const c = await card({ column: "todo" });
      const after = await service.boardSet(c.id, {
        ifVersion: 2,
        patch: { column: null },
      });
      expect(after.metadata?.board).toEqual({});
      await expect(service.start(c.id)).rejects.toThrow(BOARD_HINT);
    });

    it("keeps the rest of metadata", async () => {
      const t = await service.create({ name: "Card" });
      await service.update({
        id: t.id,
        metadata: { commit: { sha: "abc1234" } },
      });
      const after = await service.boardSet(t.id, {
        ifVersion: 2,
        patch: { column: "todo" },
      });
      expect(after.metadata?.commit?.sha).toBe("abc1234");
      expect(after.metadata?.board).toEqual({ column: "todo" });
    });

    it("rejects a patch that is not a JSON object", async () => {
      const t = await service.create({ name: "Card" });
      for (const patch of [null, [], "x", 3]) {
        await expect(
          service.boardSet(t.id, {
            ifVersion: 1,
            patch: patch as unknown as Record<string, unknown>,
          }),
        ).rejects.toBeInstanceOf(ValidationError);
      }
      expect(raw(t.id).version).toBe(1);
    });

    it("refuses a stale version and writes nothing", async () => {
      const c = await card();
      let caught: unknown;
      try {
        await service.boardSet(c.id, {
          ifVersion: 1,
          patch: { column: "doing" },
        });
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(VersionMismatchError);
      expect(caught).toMatchObject({ expected: 1, actual: 2 });
      expect(raw(c.id).metadata?.board).toEqual({ column: "todo" });
      expect(raw(c.id).version).toBe(2);
    });

    it("refuses when another process moved the card after this one read it", async () => {
      const c = await card();
      // Another process (its own storage instance) wins the race first
      const other = new TaskService({
        storage: new JsonlStorage({ path: tempDir }),
        syncRegistry: null,
      });
      // Make this service's storage read version 2 before the other write
      await storage.readAsync();
      await other.boardSet(c.id, { ifVersion: 2, patch: { column: "doing" } });
      await expect(
        service.boardSet(c.id, { ifVersion: 2, patch: { column: "done" } }),
      ).rejects.toBeInstanceOf(VersionMismatchError);
      expect(raw(c.id).metadata?.board).toEqual({ column: "doing" });
    });

    it("reads a file whose board is null or not an object, and repairs it on set", async () => {
      const t = await service.create({ name: "Card" });
      const u = await service.create({ name: "Other" });
      const file = path.join(tempDir, "tasks.jsonl");
      const lines = fs
        .readFileSync(file, "utf-8")
        .trim()
        .split("\n")
        .map((l) => JSON.parse(l) as Record<string, unknown>)
        .map((l) => ({
          ...l,
          metadata: { board: l.id === t.id ? null : "junk" },
        }));
      fs.writeFileSync(file, lines.map((l) => JSON.stringify(l)).join("\n"));

      const tasks = new JsonlStorage({ path: tempDir }).read().tasks;
      expect(tasks).toHaveLength(2);
      // null is no board: not a card
      await service.start(t.id);
      const after = await service.boardSet(u.id, {
        ifVersion: 1,
        patch: { column: "x" },
      });
      expect(after.metadata?.board).toEqual({ column: "x" });
    });

    it("throws NotFoundError for an unknown task", async () => {
      await expect(
        service.boardSet("nope0000", { ifVersion: 0, patch: {} }),
      ).rejects.toBeInstanceOf(NotFoundError);
    });

    it("--complete completes in the same single write (version bumps once)", async () => {
      const c = await card();
      const after = await service.boardSet(c.id, {
        ifVersion: 2,
        patch: { column: "done" },
        complete: true,
      });
      expect(after.version).toBe(3);
      expect(after.completed).toBe(true);
      expect(after.completed_at).toBeTruthy();
      expect(after.started_at).toBeTruthy();
      expect(after.result).toBeNull();
      expect(after.metadata?.board).toEqual({ column: "done" });
      expect(raw(c.id)).toMatchObject({ version: 3, completed: true });
    });

    it("--complete takes an optional result", async () => {
      const c = await card();
      const after = await service.boardSet(c.id, {
        ifVersion: 2,
        patch: {},
        complete: true,
        result: "shipped",
      });
      expect(after.result).toBe("shipped");
    });

    it("--complete refuses a card with pending subtasks, like dex complete", async () => {
      const c = await card();
      await service.create({ name: "Sub", parent_id: c.id });
      const v = raw(c.id).version!;
      await expect(
        service.boardSet(c.id, { ifVersion: v, patch: {}, complete: true }),
      ).rejects.toThrow(/subtask/);
    });

    it("never syncs, even for a task that is not local_only", async () => {
      const registry = new SyncRegistry();
      registry.register(
        new GitHubSyncService({
          repo: { owner: "o", repo: "r" },
          token: "t",
        }),
      );
      const synced = new TaskService({ storage, syncRegistry: registry });
      const plain = await new TaskService({
        storage,
        syncRegistry: null,
      }).create({ name: "Public card" });
      expect(plain.local_only).toBeFalsy();

      const trap = trapHttp();
      await synced.boardSet(plain.id, {
        ifVersion: 1,
        patch: { column: "todo" },
      });
      await synced.boardSet(plain.id, {
        ifVersion: 2,
        patch: { column: "done" },
        complete: true,
      });
      expect(trap.calls).toEqual([]);

      // Control: an ordinary update of the same task does reach the trap
      await synced.update({ id: plain.id, name: "renamed" });
      expect(trap.calls.length).toBeGreaterThan(0);
    });
  });

  describe("metadata.board is written only by boardSet", () => {
    it("update refuses a metadata.board that differs from the stored one", async () => {
      const c = await card();
      await expect(
        service.update({
          id: c.id,
          metadata: { board: { column: "hacked" } },
        }),
      ).rejects.toThrow(/dex board set/);
      expect(raw(c.id).metadata?.board).toEqual({ column: "todo" });
    });

    it("update refuses adding metadata.board to a plain task", async () => {
      const t = await service.create({ name: "Plain" });
      await expect(
        service.update({ id: t.id, metadata: { board: {} } }),
      ).rejects.toThrow(/dex board set/);
    });

    it("update keeps the stored board when the new metadata leaves it out", async () => {
      const c = await card();
      await service.update({
        id: c.id,
        metadata: { commit: { sha: "abc1234" } },
      });
      expect(raw(c.id).metadata).toEqual({
        board: { column: "todo" },
        commit: { sha: "abc1234" },
      });
      await service.update({ id: c.id, metadata: null });
      expect(raw(c.id).metadata).toEqual({ board: { column: "todo" } });
    });

    it("update accepts metadata carrying the unchanged board", async () => {
      const c = await card();
      await service.update({
        id: c.id,
        metadata: { ...c.metadata, commit: { sha: "abc1234" } },
      });
      expect(raw(c.id).metadata?.board).toEqual({ column: "todo" });
    });

    it("complete with commit metadata cannot overwrite a newer board", async () => {
      const c = await card();
      await service.boardSet(c.id, { ifVersion: 2, patch: { column: "x" } });
      await service.complete(
        c.id,
        "done",
        { commit: { sha: "abc1234" } },
        { force: true },
      );
      expect(raw(c.id).metadata?.board).toEqual({ column: "x" });
      expect(raw(c.id).metadata?.commit?.sha).toBe("abc1234");
    });

    it("create refuses metadata.board", async () => {
      await expect(
        service.create({ name: "Card", metadata: { board: { column: "x" } } }),
      ).rejects.toThrow(/dex board set/);
    });
  });

  describe("guard rails on board cards", () => {
    it("refuses start unless forced", async () => {
      const c = await card();
      await expect(service.start(c.id)).rejects.toThrow(BOARD_HINT);
      expect(raw(c.id).started_at).toBeNull();
      const started = await service.start(c.id, { force: true });
      expect(started.started_at).toBeTruthy();
    });

    it("refuses complete unless forced", async () => {
      const c = await card();
      await expect(service.complete(c.id, "r")).rejects.toThrow(BOARD_HINT);
      expect(raw(c.id).completed).toBe(false);
      await service.complete(c.id, "r", undefined, { force: true });
      expect(raw(c.id).completed).toBe(true);
    });

    it("refuses delete unless forced, also via a parent", async () => {
      const parent = await service.create({ name: "Parent" });
      const c = await service.create({ name: "Card", parent_id: parent.id });
      await service.boardSet(c.id, { ifVersion: 1, patch: { column: "x" } });

      await expect(service.delete(c.id)).rejects.toThrow(BOARD_HINT);
      await expect(service.delete(parent.id)).rejects.toThrow(BOARD_HINT);
      expect(raw(c.id)).toBeDefined();

      await service.delete(parent.id, { force: true });
      expect(raw(c.id)).toBeUndefined();
    });

    it("refuses archive unless forced", async () => {
      const c = await card();
      await service.boardSet(c.id, {
        ifVersion: 2,
        patch: {},
        complete: true,
      });
      await expect(service.archive(c.id)).rejects.toThrow(BOARD_HINT);
      expect(raw(c.id)).toBeDefined();
      const result = await service.archive(c.id, { force: true });
      expect(result.totalCount).toBe(1);
      expect(raw(c.id)).toBeUndefined();
    });

    it("bulk archive skips board cards", async () => {
      const c = await card();
      await service.boardSet(c.id, { ifVersion: 2, patch: {}, complete: true });
      const plain = await service.create({ name: "Plain" });
      await service.complete(plain.id, "done");

      const result = await service.bulkArchive({ archiveAllCompleted: true });
      expect(result?.archivedTasks.map((t) => t.id)).toEqual([plain.id]);
      expect(raw(c.id)).toBeDefined();
    });

    it("bulk archive leaves a board card's completed subtasks with it", async () => {
      const c = await service.create({ name: "Card" });
      const sub = await service.create({ name: "Sub", parent_id: c.id });
      await service.complete(sub.id, "done");
      const v = raw(c.id).version!;
      await service.boardSet(c.id, { ifVersion: v, patch: {}, complete: true });

      const result = await service.bulkArchive({ archiveAllCompleted: true });
      expect(result).toBeNull();
      expect(raw(sub.id)).toBeDefined();
      expect(raw(c.id)).toBeDefined();
    });

    it("update refuses lifecycle changes (as MCP update_task does them) unless forced", async () => {
      const c = await card();
      await expect(
        service.update({ id: c.id, completed: true }),
      ).rejects.toThrow(BOARD_HINT);
      await expect(
        service.update({ id: c.id, started_at: new Date().toISOString() }),
      ).rejects.toThrow(BOARD_HINT);
      await expect(service.update({ id: c.id, delete: true })).rejects.toThrow(
        BOARD_HINT,
      );
      expect(raw(c.id)).toMatchObject({ completed: false, started_at: null });

      await service.update({ id: c.id, completed: true, force: true });
      expect(raw(c.id).completed).toBe(true);
    });

    it("update allows ordinary edits of a board card", async () => {
      const c = await card();
      await service.update({ id: c.id, name: "Renamed", description: "d" });
      expect(raw(c.id).name).toBe("Renamed");
    });

    it("leaves tasks without a board alone", async () => {
      const t = await service.create({ name: "Plain" });
      await service.start(t.id);
      await service.complete(t.id, "done");
      await service.archive(t.id);
      const u = await service.create({ name: "Plain 2" });
      await service.delete(u.id);
    });

    it("auto-archive never archives a board card", () => {
      const old = "2020-01-01T00:00:00.000Z";
      const base = {
        parent_id: null,
        description: "",
        priority: 1,
        completed: true,
        result: null,
        created_at: old,
        updated_at: old,
        started_at: old,
        completed_at: old,
        blockedBy: [],
        blocks: [],
        children: [],
      };
      const tasks: Task[] = [
        { ...base, id: "card0001", name: "card", metadata: { board: {} } },
        { ...base, id: "plain001", name: "plain", metadata: null },
      ];
      const plan = planAutoArchive(tasks, {
        auto: true,
        age_days: 1,
        keep_recent: 0,
      });
      expect(plan?.archivedIds).toEqual(["plain001"]);
      expect(plan?.remainingTasks.map((t) => t.id)).toEqual(["card0001"]);
    });
  });

  // board-milestones D13: one compare-and-set for text, parent, blockers and
  // metadata.board, so a PATCH is never half applied.
  describe("update with ifVersion", () => {
    it("writes text, parent, blockers and the board patch in one write", async () => {
      const c = await card();
      const parent = await service.create({ name: "Milestone" });
      const blocker = await service.create({ name: "Blocker" });

      const after = await service.update(
        {
          id: c.id,
          name: "Renamed",
          description: "New text",
          priority: 3,
          parent_id: parent.id,
          add_blocked_by: [blocker.id],
        },
        { ifVersion: 2, boardPatch: { column: "doing", points: 3 } },
      );

      expect(after.version).toBe(3);
      const stored = raw(c.id);
      expect(stored).toMatchObject({
        name: "Renamed",
        description: "New text",
        priority: 3,
        parent_id: parent.id,
        blockedBy: [blocker.id],
        version: 3,
      });
      expect(stored.metadata?.board).toEqual({ column: "doing", points: 3 });
      expect(raw(blocker.id).blocks).toEqual([c.id]);
    });

    it("refuses a stale version and writes nothing", async () => {
      const c = await card();
      const blocker = await service.create({ name: "Blocker" });
      await expect(
        service.update(
          { id: c.id, name: "Renamed", add_blocked_by: [blocker.id] },
          { ifVersion: 1, boardPatch: { column: "doing" } },
        ),
      ).rejects.toMatchObject({ expected: 1, actual: 2 });

      expect(raw(c.id)).toMatchObject({
        name: "Card",
        blockedBy: [],
        version: 2,
      });
      expect(raw(c.id).metadata?.board).toEqual({ column: "todo" });
      expect(raw(blocker.id).blocks).toEqual([]);
    });

    it("of two edits on one version, one wins and the other writes nothing", async () => {
      const c = await card();
      const other = new TaskService({
        storage: new JsonlStorage({ path: tempDir }),
        syncRegistry: null,
      });
      await storage.readAsync();
      await other.update(
        { id: c.id, name: "First" },
        { ifVersion: 2, boardPatch: { lane: "a" } },
      );
      await expect(
        service.update(
          { id: c.id, description: "Second" },
          { ifVersion: 2, boardPatch: { column: "done" } },
        ),
      ).rejects.toBeInstanceOf(VersionMismatchError);

      expect(raw(c.id)).toMatchObject({
        name: "First",
        description: "",
        version: 3,
      });
      expect(raw(c.id).metadata?.board).toEqual({ column: "todo", lane: "a" });
    });

    it("a refused part (unknown blocker) leaves the rest unwritten", async () => {
      const c = await card();
      await expect(
        service.update(
          { id: c.id, name: "Renamed", add_blocked_by: ["nosuch00"] },
          { ifVersion: 2, boardPatch: { column: "doing" } },
        ),
      ).rejects.toBeInstanceOf(NotFoundError);
      expect(raw(c.id)).toMatchObject({ name: "Card", version: 2 });
      expect(raw(c.id).metadata?.board).toEqual({ column: "todo" });
    });

    it("works without a board patch, and creates the board on a plain task", async () => {
      const t = await service.create({ name: "Plain" });
      await service.update({ id: t.id, name: "A" }, { ifVersion: 1 });
      expect(raw(t.id)).toMatchObject({ name: "A", version: 2 });
      expect(raw(t.id).metadata?.board).toBeUndefined();

      await service.update(
        { id: t.id },
        { ifVersion: 2, boardPatch: { kind: "milestone" } },
      );
      expect(raw(t.id).metadata?.board).toEqual({ kind: "milestone" });
    });

    it("refuses a board patch without ifVersion, or one that is not an object", async () => {
      const c = await card();
      await expect(
        service.update({ id: c.id }, { boardPatch: { column: "doing" } }),
      ).rejects.toBeInstanceOf(ValidationError);
      await expect(
        service.update(
          { id: c.id },
          {
            ifVersion: 2,
            boardPatch: [] as unknown as Record<string, unknown>,
          },
        ),
      ).rejects.toBeInstanceOf(ValidationError);
      await expect(
        service.update({ id: c.id }, { ifVersion: -1 }),
      ).rejects.toBeInstanceOf(ValidationError);
      expect(raw(c.id).version).toBe(2);
    });

    it("clears the parent with the rest of the edit, and bumps both tasks once", async () => {
      const parent = await service.create({ name: "Milestone" });
      const c = await card();
      await service.update(
        { id: c.id, parent_id: parent.id },
        { ifVersion: 2 },
      );
      const before = raw(parent.id).version!;
      expect(raw(parent.id).children).toEqual([c.id]);

      await service.update(
        { id: c.id, name: "Loose", parent_id: null },
        { ifVersion: 3, boardPatch: { points: 2 } },
      );

      expect(raw(c.id)).toMatchObject({
        name: "Loose",
        parent_id: null,
        version: 4,
      });
      expect(raw(c.id).metadata?.board).toEqual({ column: "todo", points: 2 });
      expect(raw(parent.id)).toMatchObject({
        children: [],
        version: before + 1,
      });
    });

    it("a stale version leaves the parent link as it was, on both tasks", async () => {
      const parent = await service.create({ name: "Milestone" });
      const c = await card();
      await service.update(
        { id: c.id, parent_id: parent.id },
        { ifVersion: 2 },
      );
      await expect(
        service.update({ id: c.id, parent_id: null }, { ifVersion: 2 }),
      ).rejects.toBeInstanceOf(VersionMismatchError);
      expect(raw(c.id)).toMatchObject({ parent_id: parent.id, version: 3 });
      expect(raw(parent.id).children).toEqual([c.id]);
    });

    it("clearing a parent keeps a sibling another process added meanwhile", async () => {
      const parent = await service.create({ name: "Milestone" });
      const c = await card();
      await service.update(
        { id: c.id, parent_id: parent.id },
        { ifVersion: 2 },
      );
      const otherStorage = new JsonlStorage({ path: tempDir });
      const other = new TaskService({
        storage: otherStorage,
        syncRegistry: null,
      });
      // The sibling lands after this process read the store
      const read = storage.readAsync.bind(storage);
      let sibling: Task | undefined;
      vi.spyOn(storage, "readAsync").mockImplementationOnce(async () => {
        const store = await read();
        sibling = await other.create({ name: "Sibling", parent_id: parent.id });
        return store;
      });

      await service.update({ id: c.id, parent_id: null }, { ifVersion: 3 });

      expect(raw(c.id).parent_id).toBeNull();
      expect(raw(parent.id).children).toEqual([sibling!.id]);
    });

    it("never syncs, like board set", async () => {
      const registry = new SyncRegistry();
      registry.register(
        new GitHubSyncService({ repo: { owner: "o", repo: "r" }, token: "t" }),
      );
      const synced = new TaskService({ storage, syncRegistry: registry });
      const plain = await new TaskService({
        storage,
        syncRegistry: null,
      }).create({
        name: "Public card",
      });

      const trap = trapHttp();
      await synced.update(
        { id: plain.id, name: "renamed" },
        { ifVersion: 1, boardPatch: { column: "todo" } },
      );
      expect(trap.calls).toEqual([]);
    });
  });
});
