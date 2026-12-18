import { describe, it, expect, beforeEach, afterEach } from "vitest";
import * as fs from "node:fs";
import * as path from "node:path";
import * as os from "node:os";
import { JsonlStorage } from "./jsonl-storage.js";
import { FileStorage } from "./file-storage.js";
import type { Task } from "../../types.js";
import {
  NotFoundError,
  StorageError,
  VersionMismatchError,
} from "../../errors.js";

function createTask(id: string, overrides: Partial<Task> = {}): Task {
  const now = new Date().toISOString();
  return {
    id,
    name: `Task ${id}`,
    description: "",
    completed: false,
    priority: 1,
    created_at: now,
    updated_at: now,
    started_at: null,
    completed_at: null,
    result: null,
    blocks: [],
    blockedBy: [],
    children: [],
    parent_id: null,
    metadata: null,
    ...overrides,
  };
}

function findTask(store: { tasks: Task[] }, id: string): Task {
  return store.tasks.find((t) => t.id === id)!;
}

describe("JsonlStorage expectVersion (compare-and-set)", () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "dex-jsonl-cas-"));
    new JsonlStorage(tempDir).write({ tasks: [createTask("aaaa0001")] });
    // version 1 after the first write
  });

  afterEach(() => {
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  it("writes when the task's version in the file is the expected one", () => {
    const s = new JsonlStorage(tempDir);
    const store = s.read();
    findTask(store, "aaaa0001").name = "cas";
    s.write(store, { expectVersion: { id: "aaaa0001", version: 1 } });

    const after = findTask(new JsonlStorage(tempDir).read(), "aaaa0001");
    expect(after.name).toBe("cas");
    expect(after.version).toBe(2);
  });

  it("checks against the file re-read under the lock, not against what was read", () => {
    const a = new JsonlStorage(tempDir);
    const b = new JsonlStorage(tempDir);
    const storeA = a.read();
    const storeB = b.read();

    // Both read version 1; each changes a different field, which F6 alone
    // would merge without complaint.
    findTask(storeA, "aaaa0001").name = "by A";
    findTask(storeB, "aaaa0001").description = "by B";

    a.write(storeA, { expectVersion: { id: "aaaa0001", version: 1 } });

    let caught: unknown;
    try {
      b.write(storeB, { expectVersion: { id: "aaaa0001", version: 1 } });
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(VersionMismatchError);
    expect((caught as VersionMismatchError).expected).toBe(1);
    expect((caught as VersionMismatchError).actual).toBe(2);
    expect((caught as VersionMismatchError).taskId).toBe("aaaa0001");

    const after = findTask(new JsonlStorage(tempDir).read(), "aaaa0001");
    expect(after.name).toBe("by A");
    expect(after.description).toBe("");
    expect(after.version).toBe(2);
  });

  it("counts a missing version as 0", () => {
    // A file written before versioning existed
    fs.writeFileSync(
      path.join(tempDir, "tasks.jsonl"),
      JSON.stringify(createTask("aaaa0001")) + "\n",
    );
    const s = new JsonlStorage(tempDir);
    const store = s.read();
    findTask(store, "aaaa0001").name = "first";
    expect(() =>
      s.write(store, { expectVersion: { id: "aaaa0001", version: 1 } }),
    ).toThrow(VersionMismatchError);
    s.write(store, { expectVersion: { id: "aaaa0001", version: 0 } });
    expect(findTask(new JsonlStorage(tempDir).read(), "aaaa0001").version).toBe(
      1,
    );
  });

  it("throws NotFoundError when the task is gone from the file", () => {
    const a = new JsonlStorage(tempDir);
    const b = new JsonlStorage(tempDir);
    const storeA = a.read();
    const storeB = b.read();
    storeB.tasks = [];
    b.write(storeB);

    findTask(storeA, "aaaa0001").name = "too late";
    expect(() =>
      a.write(storeA, { expectVersion: { id: "aaaa0001", version: 1 } }),
    ).toThrow(NotFoundError);
    expect(new JsonlStorage(tempDir).read().tasks).toEqual([]);
  });

  it("leaves the lock released after a mismatch", () => {
    const s = new JsonlStorage(tempDir);
    const store = s.read();
    findTask(store, "aaaa0001").name = "x";
    expect(() =>
      s.write(store, { expectVersion: { id: "aaaa0001", version: 7 } }),
    ).toThrow(VersionMismatchError);
    expect(fs.readdirSync(tempDir)).toEqual(["tasks.jsonl"]);
  });

  it("applies the check on writeAsync too", async () => {
    const s = new JsonlStorage(tempDir);
    const store = s.read();
    findTask(store, "aaaa0001").name = "x";
    await expect(
      s.writeAsync(store, { expectVersion: { id: "aaaa0001", version: 3 } }),
    ).rejects.toBeInstanceOf(VersionMismatchError);
  });
});

describe("FileStorage expectVersion", () => {
  it("refuses a compare-and-set write instead of skipping the check", () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "dex-file-cas-"));
    try {
      const s = new FileStorage(tempDir);
      s.write({ tasks: [createTask("aaaa0001")] });
      const store = s.read();
      expect(() =>
        s.write(store, { expectVersion: { id: "aaaa0001", version: 0 } }),
      ).toThrow(StorageError);
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });
});
