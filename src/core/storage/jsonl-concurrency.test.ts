import { describe, it, expect, beforeEach, afterEach } from "vitest";
import * as fs from "node:fs";
import * as path from "node:path";
import * as os from "node:os";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { JsonlStorage } from "./jsonl-storage.js";
import type { Task } from "../../types.js";
import { ConflictError, StorageError } from "../../errors.js";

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

function rawLines(dir: string): Record<string, unknown>[] {
  const file = path.join(dir, "tasks.jsonl");
  return fs
    .readFileSync(file, "utf-8")
    .split("\n")
    .filter((l) => l.trim())
    .map((l) => JSON.parse(l) as Record<string, unknown>);
}

function findTask(store: { tasks: Task[] }, id: string): Task | undefined {
  return store.tasks.find((t) => t.id === id);
}

describe("JsonlStorage concurrent writers", () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "dex-jsonl-conc-"));
    new JsonlStorage(tempDir).write({
      tasks: [createTask("aaaa0001"), createTask("bbbb0002")],
    });
  });

  afterEach(() => {
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  it("keeps both edits when two instances edit different tasks", () => {
    const a = new JsonlStorage(tempDir);
    const b = new JsonlStorage(tempDir);
    const storeA = a.read();
    const storeB = b.read();

    findTask(storeA, "aaaa0001")!.name = "edited by A";
    findTask(storeB, "bbbb0002")!.name = "edited by B";

    a.write(storeA);
    b.write(storeB);

    const result = new JsonlStorage(tempDir).read();
    expect(findTask(result, "aaaa0001")!.name).toBe("edited by A");
    expect(findTask(result, "bbbb0002")!.name).toBe("edited by B");
  });

  it("throws ConflictError when two instances edit the same task", () => {
    const a = new JsonlStorage(tempDir);
    const b = new JsonlStorage(tempDir);
    const storeA = a.read();
    const storeB = b.read();

    findTask(storeA, "aaaa0001")!.name = "edited by A";
    findTask(storeB, "aaaa0001")!.name = "edited by B";

    a.write(storeA);
    expect(() => b.write(storeB)).toThrow(ConflictError);
    expect(() => b.write(storeB)).toThrow(/aaaa0001/);

    const result = new JsonlStorage(tempDir).read();
    expect(findTask(result, "aaaa0001")!.name).toBe("edited by A");
  });

  it("keeps a task created by another instance after this one read", () => {
    const a = new JsonlStorage(tempDir);
    const b = new JsonlStorage(tempDir);
    const storeA = a.read();

    const storeB = b.read();
    storeB.tasks.push(createTask("cccc0003", { name: "created by B" }));
    b.write(storeB);

    findTask(storeA, "aaaa0001")!.name = "edited by A";
    a.write(storeA);

    const result = new JsonlStorage(tempDir).read();
    expect(findTask(result, "cccc0003")?.name).toBe("created by B");
    expect(findTask(result, "aaaa0001")!.name).toBe("edited by A");
  });

  it("applies a delete by one instance and an edit by another", () => {
    const a = new JsonlStorage(tempDir);
    const b = new JsonlStorage(tempDir);
    const storeA = a.read();
    const storeB = b.read();

    storeA.tasks = storeA.tasks.filter((t) => t.id !== "aaaa0001");
    findTask(storeB, "bbbb0002")!.name = "edited by B";

    a.write(storeA);
    b.write(storeB);

    const result = new JsonlStorage(tempDir).read();
    expect(findTask(result, "aaaa0001")).toBeUndefined();
    expect(findTask(result, "bbbb0002")!.name).toBe("edited by B");
  });

  it("throws ConflictError when deleting a task another instance changed", () => {
    const a = new JsonlStorage(tempDir);
    const b = new JsonlStorage(tempDir);
    const storeA = a.read();
    const storeB = b.read();

    findTask(storeA, "aaaa0001")!.name = "edited by A";
    storeB.tasks = storeB.tasks.filter((t) => t.id !== "aaaa0001");

    a.write(storeA);
    expect(() => b.write(storeB)).toThrow(ConflictError);
    expect(findTask(new JsonlStorage(tempDir).read(), "aaaa0001")!.name).toBe(
      "edited by A",
    );
  });

  it("does not resurrect a task deleted by another instance", () => {
    const a = new JsonlStorage(tempDir);
    const b = new JsonlStorage(tempDir);
    const storeA = a.read();
    const storeB = b.read();

    storeA.tasks = storeA.tasks.filter((t) => t.id !== "aaaa0001");
    a.write(storeA);

    findTask(storeB, "bbbb0002")!.name = "edited by B";
    b.write(storeB);

    const result = new JsonlStorage(tempDir).read();
    expect(findTask(result, "aaaa0001")).toBeUndefined();
    expect(findTask(result, "bbbb0002")!.name).toBe("edited by B");
  });

  it("lets the same store object be written twice", () => {
    const a = new JsonlStorage(tempDir);
    const store = a.read();
    findTask(store, "aaaa0001")!.name = "first";
    a.write(store);
    findTask(store, "aaaa0001")!.name = "second";
    a.write(store);

    expect(findTask(new JsonlStorage(tempDir).read(), "aaaa0001")!.name).toBe(
      "second",
    );
  });

  it("uses the latest read as baseline for a store object it did not return", () => {
    const a = new JsonlStorage(tempDir);
    const b = new JsonlStorage(tempDir);
    const read = a.read();

    const storeB = b.read();
    findTask(storeB, "bbbb0002")!.name = "edited by B";
    b.write(storeB);

    // A builds a fresh store object (as executeArchive does)
    const rebuilt = {
      tasks: read.tasks
        .filter((t) => t.id !== "aaaa0001")
        .map((t) => ({ ...t })),
    };
    a.write(rebuilt);

    const result = new JsonlStorage(tempDir).read();
    expect(findTask(result, "aaaa0001")).toBeUndefined();
    expect(findTask(result, "bbbb0002")!.name).toBe("edited by B");
  });

  it("treats every task as new when this instance never read, so existing ones conflict", () => {
    const fresh = new JsonlStorage(tempDir);
    expect(() =>
      fresh.write({
        tasks: [createTask("aaaa0001", { name: "blind overwrite" })],
      }),
    ).toThrow(ConflictError);

    // ...but a genuinely new task is added without dropping the others
    new JsonlStorage(tempDir).write({ tasks: [createTask("dddd0004")] });
    const ids = new JsonlStorage(tempDir)
      .read()
      .tasks.map((t) => t.id)
      .sort();
    expect(ids).toEqual(["aaaa0001", "bbbb0002", "dddd0004"]);
  });

  it("leaves no temp or lock files behind", () => {
    const a = new JsonlStorage(tempDir);
    const store = a.read();
    findTask(store, "aaaa0001")!.name = "edited";
    a.write(store);

    expect(fs.readdirSync(tempDir).sort()).toEqual(["tasks.jsonl"]);
  });
});

describe("JsonlStorage task version", () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "dex-jsonl-ver-"));
  });

  afterEach(() => {
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  function versionOf(id: string): unknown {
    return rawLines(tempDir).find((t) => t.id === id)?.version;
  }

  it("sets version 1 on new tasks, bumps on change, keeps unchanged", () => {
    const storage = new JsonlStorage(tempDir);
    const store = storage.read();
    store.tasks.push(createTask("aaaa0001"), createTask("bbbb0002"));
    storage.write(store);

    expect(versionOf("aaaa0001")).toBe(1);
    expect(versionOf("bbbb0002")).toBe(1);

    const s2 = storage.read();
    findTask(s2, "aaaa0001")!.name = "changed once";
    storage.write(s2);
    expect(versionOf("aaaa0001")).toBe(2);
    expect(versionOf("bbbb0002")).toBe(1);

    const other = new JsonlStorage(tempDir);
    const s3 = other.read();
    expect(findTask(s3, "aaaa0001")!.version).toBe(2);
    findTask(s3, "aaaa0001")!.description = "changed twice";
    other.write(s3);
    expect(versionOf("aaaa0001")).toBe(3);
    expect(versionOf("bbbb0002")).toBe(1);
  });

  it("does not bump versions on a write that changes nothing", () => {
    const storage = new JsonlStorage(tempDir);
    const store = storage.read();
    store.tasks.push(createTask("aaaa0001"));
    storage.write(store);

    storage.write(storage.read());
    storage.write(storage.read());
    expect(versionOf("aaaa0001")).toBe(1);
  });

  it("ignores a version set by the caller", () => {
    const storage = new JsonlStorage(tempDir);
    const store = storage.read();
    store.tasks.push(createTask("aaaa0001", { version: 42 }));
    storage.write(store);
    expect(versionOf("aaaa0001")).toBe(1);

    const s2 = storage.read();
    findTask(s2, "aaaa0001")!.version = 99;
    storage.write(s2);
    expect(versionOf("aaaa0001")).toBe(1);
  });

  it("reads tasks without a version (older files)", () => {
    fs.writeFileSync(
      path.join(tempDir, "tasks.jsonl"),
      JSON.stringify(createTask("aaaa0001")) + "\n",
    );
    const storage = new JsonlStorage(tempDir);
    const store = storage.read();
    expect(findTask(store, "aaaa0001")!.version).toBeUndefined();

    findTask(store, "aaaa0001")!.name = "changed";
    storage.write(store);
    expect(versionOf("aaaa0001")).toBe(1);
  });
});

describe("JsonlStorage write lock", () => {
  let tempDir: string;
  let lockFile: string;

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "dex-jsonl-lock-"));
    lockFile = path.join(tempDir, "tasks.jsonl.lock");
  });

  afterEach(() => {
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  /** A pid that is not running: spawn a process and let it exit. */
  async function deadPid(): Promise<number> {
    const child = spawn(process.execPath, ["-e", ""]);
    const pid = child.pid!;
    await new Promise((resolve) => child.on("exit", resolve));
    return pid;
  }

  it("clears a lock left by a dead process and writes", async () => {
    const pid = await deadPid();
    fs.writeFileSync(
      lockFile,
      JSON.stringify({ pid, timestamp: new Date().toISOString() }),
    );

    const storage = new JsonlStorage({ path: tempDir, lockTimeoutMs: 2000 });
    const store = storage.read();
    store.tasks.push(createTask("aaaa0001"));
    storage.write(store);

    expect(findTask(new JsonlStorage(tempDir).read(), "aaaa0001")).toBeTruthy();
    expect(fs.existsSync(lockFile)).toBe(false);
  });

  it("clears a lock older than the stale age even if its pid is alive", () => {
    fs.writeFileSync(
      lockFile,
      JSON.stringify({
        pid: process.pid,
        timestamp: new Date(Date.now() - 60_000).toISOString(),
      }),
    );
    const old = new Date(Date.now() - 60_000);
    fs.utimesSync(lockFile, old, old);

    const storage = new JsonlStorage({ path: tempDir, lockTimeoutMs: 2000 });
    const store = storage.read();
    store.tasks.push(createTask("aaaa0001"));
    storage.write(store);

    expect(findTask(new JsonlStorage(tempDir).read(), "aaaa0001")).toBeTruthy();
  });

  it("waits on a live, fresh lock and then throws StorageError", () => {
    fs.writeFileSync(
      lockFile,
      JSON.stringify({ pid: process.pid, timestamp: new Date().toISOString() }),
    );

    const storage = new JsonlStorage({ path: tempDir, lockTimeoutMs: 300 });
    const store = storage.read();
    store.tasks.push(createTask("aaaa0001"));

    const started = Date.now();
    expect(() => storage.write(store)).toThrow(StorageError);
    expect(Date.now() - started).toBeGreaterThanOrEqual(250);

    // The other holder's lock is left alone, and nothing was written
    expect(fs.existsSync(lockFile)).toBe(true);
    expect(fs.existsSync(path.join(tempDir, "tasks.jsonl"))).toBe(false);
  });
});

const childScript = fileURLToPath(
  new URL("./test-fixtures/concurrent-edit-child.mjs", import.meta.url),
);

function runChild(
  args: string[],
): Promise<{ args: string[]; code: number | null; stderr: string }> {
  return new Promise((resolve) => {
    const child = spawn(
      process.execPath,
      ["--no-warnings", childScript, ...args],
      { stdio: ["ignore", "ignore", "pipe"] },
    );
    let stderr = "";
    child.stderr.on("data", (d) => (stderr += String(d)));
    child.on("close", (code) => resolve({ args, code, stderr }));
  });
}

describe("JsonlStorage with parallel processes", () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "dex-jsonl-proc-"));
  });

  afterEach(() => {
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  it("keeps every edit when 10 processes edit different tasks at once", async () => {
    const ids = Array.from(
      { length: 10 },
      (_, i) => `task${String(i).padStart(4, "0")}`,
    );
    new JsonlStorage(tempDir).write({ tasks: ids.map((id) => createTask(id)) });

    const results = await Promise.all(
      ids.map((id) => runChild([tempDir, id, `edited ${id}`])),
    );
    expect(results.filter((r) => r.code !== 0)).toEqual([]);

    const store = new JsonlStorage(tempDir).read();
    for (const id of ids) {
      expect(findTask(store, id)!.name).toBe(`edited ${id}`);
      expect(findTask(store, id)!.version).toBe(2);
    }
    expect(fs.readdirSync(tempDir).sort()).toEqual(["tasks.jsonl"]);
  }, 30_000);

  it("keeps every child when 10 processes create subtasks of one parent at once", async () => {
    new JsonlStorage(tempDir).write({ tasks: [createTask("parent01")] });

    const names = Array.from({ length: 10 }, (_, i) => `child ${i}`);
    const results = await Promise.all(
      names.map((name) => runChild([tempDir, "--create", "parent01", name])),
    );
    expect(results.filter((r) => r.code !== 0)).toEqual([]);

    const store = new JsonlStorage(tempDir).read();
    const children = store.tasks.filter((t) => t.parent_id === "parent01");
    expect(children.map((t) => t.name).sort()).toEqual([...names].sort());
    expect([...findTask(store, "parent01")!.children].sort()).toEqual(
      children.map((t) => t.id).sort(),
    );
  }, 30_000);

  it("lets exactly one of 10 processes win a board set on the same version", async () => {
    new JsonlStorage(tempDir).write({
      tasks: [createTask("card0001", { metadata: { board: { col: "a" } } })],
    });
    // version 1 now. Each child read version 1 and asks for it. Without the
    // check under the lock, losers would get F6's ConflictError (exit 1) or
    // succeed; with it, every loser gets VersionMismatchError (exit 3).
    const keys = Array.from({ length: 10 }, (_, i) => `k${i}`);
    const results = await Promise.all(
      keys.map((key) =>
        runChild([tempDir, "--board-set", "card0001", "1", key]),
      ),
    );

    const winners = results.filter((r) => r.code === 0);
    const losers = results.filter((r) => r.code !== 0);
    expect(winners).toHaveLength(1);
    // Every loser lost the race (exit 3), none failed some other way
    expect(losers.map((r) => [r.code, r.stderr])).toEqual(
      losers.map(() => [3, ""]),
    );

    const card = findTask(new JsonlStorage(tempDir).read(), "card0001")!;
    expect(card.version).toBe(2);
    const winnerKey = winners[0].args[4];
    expect(card.metadata?.board).toEqual({ col: "a", [winnerKey]: true });
    expect(fs.readdirSync(tempDir).sort()).toEqual(["tasks.jsonl"]);
  }, 30_000);
});

describe("JsonlStorage field-level merge", () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "dex-jsonl-field-"));
    new JsonlStorage(tempDir).write({
      tasks: [
        createTask("aaaa0001", {
          blockedBy: ["x1", "x2"],
          updated_at: "2026-01-01T00:00:00.000Z",
        }),
        createTask("bbbb0002"),
      ],
    });
  });

  afterEach(() => {
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  /** Two instances that both read the same state. */
  function twoReaders() {
    const a = new JsonlStorage(tempDir);
    const b = new JsonlStorage(tempDir);
    const storeA = a.read();
    const storeB = b.read();
    return {
      a,
      b,
      storeA,
      storeB,
      taskA: findTask(storeA, "aaaa0001")!,
      taskB: findTask(storeB, "aaaa0001")!,
    };
  }

  function result(): Task {
    return findTask(new JsonlStorage(tempDir).read(), "aaaa0001")!;
  }

  it("keeps edits of different fields of one task by both", () => {
    const { a, b, storeA, storeB, taskA, taskB } = twoReaders();
    taskA.name = "renamed by A";
    taskB.priority = 7;
    a.write(storeA);
    b.write(storeB);

    const t = result();
    expect(t.name).toBe("renamed by A");
    expect(t.priority).toBe(7);
    expect(t.version).toBe(3);
  });

  it("still conflicts when both change the same field differently", () => {
    const { a, b, storeA, storeB, taskA, taskB } = twoReaders();
    taskA.priority = 5;
    taskB.priority = 9;
    a.write(storeA);
    expect(() => b.write(storeB)).toThrow(ConflictError);
    expect(() => b.write(storeB)).toThrow(
      /aaaa0001.*priority|priority.*aaaa0001/,
    );
    expect(result().priority).toBe(5);
  });

  it("merges id lists as sets when one side removes and the other adds", () => {
    const { a, b, storeA, storeB, taskA, taskB } = twoReaders();
    taskA.blockedBy = ["x2", "x3"]; // removes x1, adds x3
    taskB.blockedBy = ["x1", "x2", "x4"]; // adds x4
    a.write(storeA);
    b.write(storeB);

    expect(result().blockedBy).toEqual(["x2", "x3", "x4"]);
  });

  it("takes the later updated_at when both changed it", () => {
    const { a, b, storeA, storeB, taskA, taskB } = twoReaders();
    taskA.name = "A";
    taskA.updated_at = "2026-03-01T00:00:00.000Z";
    taskB.priority = 3;
    taskB.updated_at = "2026-02-01T00:00:00.000Z";
    a.write(storeA);
    b.write(storeB);

    const t = result();
    expect(t.updated_at).toBe("2026-03-01T00:00:00.000Z");
    expect(t.name).toBe("A");
    expect(t.priority).toBe(3);
  });

  it("merges different metadata sub-keys, conflicts on the same one", () => {
    const github = {
      issueNumber: 1,
      issueUrl: "https://github.com/o/r/issues/1",
      repo: "o/r",
    };
    const shortcut = {
      storyId: 2,
      storyUrl: "https://app.shortcut.com/w/story/2",
      workspace: "w",
    };
    const first = twoReaders();
    first.taskA.metadata = { github };
    first.taskB.metadata = { shortcut };
    first.a.write(first.storeA);
    first.b.write(first.storeB);
    expect(result().metadata).toEqual({ github, shortcut });

    const second = twoReaders();
    second.taskA.metadata = {
      ...second.taskA.metadata,
      github: { ...github, issueNumber: 5 },
    };
    second.taskB.metadata = {
      ...second.taskB.metadata,
      github: { ...github, issueNumber: 6 },
    };
    second.a.write(second.storeA);
    expect(() => second.b.write(second.storeB)).toThrow(ConflictError);
  });

  it("deletes a task whose id lists alone were changed by the other side", () => {
    const { a, b, storeA, storeB, taskA } = twoReaders();
    taskA.blockedBy = [...taskA.blockedBy, "x9"];
    taskA.updated_at = "2026-04-01T00:00:00.000Z";
    a.write(storeA);

    storeB.tasks = storeB.tasks.filter((t) => t.id !== "aaaa0001");
    b.write(storeB);
    expect(
      findTask(new JsonlStorage(tempDir).read(), "aaaa0001"),
    ).toBeUndefined();
  });
});

describe("JsonlStorage auto-archive under the lock", () => {
  let tempDir: string;
  const archiveConfig = { auto: true, age_days: 0, keep_recent: 0 };
  const longAgo = "2025-01-01T00:00:00.000Z";

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "dex-jsonl-arch-"));
    new JsonlStorage(tempDir).write({
      tasks: [
        createTask("aaaa0001"),
        createTask("done0001", { completed: true, completed_at: longAgo }),
      ],
    });
  });

  afterEach(() => {
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  const archiveFile = () => path.join(tempDir, "archive.jsonl");

  it("leaves the archive untouched when the write conflicts", async () => {
    const a = new JsonlStorage({ path: tempDir, archiveConfig });
    const b = new JsonlStorage(tempDir);
    const storeA = await a.readAsync();
    const storeB = b.read();

    findTask(storeB, "aaaa0001")!.name = "B";
    b.write(storeB);

    findTask(storeA, "aaaa0001")!.name = "A";
    await expect(a.writeAsync(storeA)).rejects.toThrow(ConflictError);

    expect(fs.existsSync(archiveFile())).toBe(false);
    const after = new JsonlStorage(tempDir).read();
    expect(findTask(after, "done0001")).toBeTruthy();
    expect(findTask(after, "aaaa0001")!.name).toBe("B");
  });

  it("archives on the merged result, once, across two writers", async () => {
    const a = new JsonlStorage({ path: tempDir, archiveConfig });
    const b = new JsonlStorage({ path: tempDir, archiveConfig });
    const storeA = await a.readAsync();
    const storeB = await b.readAsync();

    findTask(storeA, "aaaa0001")!.name = "A";
    await a.writeAsync(storeA);
    findTask(storeB, "aaaa0001")!.priority = 4;
    await b.writeAsync(storeB);

    const archived = fs
      .readFileSync(archiveFile(), "utf-8")
      .split("\n")
      .filter((l) => l.trim())
      .map((l) => (JSON.parse(l) as { id: string }).id);
    expect(archived).toEqual(["done0001"]);

    const after = new JsonlStorage(tempDir).read();
    expect(findTask(after, "done0001")).toBeUndefined();
    expect(findTask(after, "aaaa0001")!.name).toBe("A");
    expect(findTask(after, "aaaa0001")!.priority).toBe(4);
    expect(storeB.tasks.map((t) => t.id)).toEqual(["aaaa0001"]);
  });
});
