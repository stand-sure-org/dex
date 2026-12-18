import * as fs from "node:fs";
import * as path from "node:path";
import { randomUUID } from "node:crypto";
import type { Task, TaskStore } from "../../types.js";
import { TaskSchema } from "../../types.js";
import {
  ConflictError,
  DataCorruptionError,
  NotFoundError,
  StorageError,
  VersionMismatchError,
} from "../../errors.js";
import type { StorageEngine, WriteOptions } from "./engine.js";
import type { ArchiveConfig } from "../config.js";
import { getStoragePath, type StorageMode } from "./paths.js";
import {
  logArchiveEvent,
  planAutoArchive,
  type AutoArchivePlan,
} from "../auto-archive.js";
import { ArchiveStorage } from "./archive-storage.js";
import {
  assertOnlyReferenceChanges,
  canonicalJson,
  mergeTaskFields,
} from "./task-merge.js";

export interface JsonlStorageOptions {
  /** Explicit storage path (overrides mode) */
  path?: string;
  /** Storage mode: "in-repo" (default) or "centralized" */
  mode?: StorageMode;
  /** Archive configuration for auto-archiving */
  archiveConfig?: ArchiveConfig;
  /** How long write() waits for the lock before giving up (default 10 s) */
  lockTimeoutMs?: number;
  /** Age after which a lock is treated as abandoned (default 30 s) */
  staleLockMs?: number;
}

const DEFAULT_LOCK_TIMEOUT_MS = 10_000;
const DEFAULT_STALE_LOCK_MS = 30_000;

/** Per task id: its content as read (canonical JSON, without version) and its version. */
type Baseline = Map<string, { content: string; version?: number }>;

const sleepCell = new Int32Array(new SharedArrayBuffer(4));
function sleepSync(ms: number): void {
  Atomics.wait(sleepCell, 0, 0, ms);
}

/** A task's content for comparison: everything but `version`, undefined dropped. */
function taskContent(task: Task): string {
  const { version: _version, ...rest } = task;
  return canonicalJson(JSON.parse(JSON.stringify(rest)));
}

function baselineOf(tasks: Task[]): Baseline {
  return new Map(
    tasks.map((t) => [t.id, { content: taskContent(t), version: t.version }]),
  );
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    // EPERM: the process exists but belongs to someone else
    return (err as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

export class JsonlStorage implements StorageEngine {
  private storagePath: string;
  private archiveConfig?: ArchiveConfig;
  private lockTimeoutMs: number;
  private staleLockMs: number;
  /** What each store returned by read() looked like when read (or last written). */
  private baselines = new WeakMap<TaskStore, Baseline>();
  /** Baseline for stores this instance did not return (e.g. built by the caller). */
  private latestBaseline: Baseline = new Map();

  constructor(options?: string | JsonlStorageOptions) {
    this.storagePath =
      typeof options === "string"
        ? options
        : (options?.path ?? getStoragePath(options?.mode));
    const opts = typeof options === "object" ? options : undefined;
    this.archiveConfig = opts?.archiveConfig;
    this.lockTimeoutMs = opts?.lockTimeoutMs ?? DEFAULT_LOCK_TIMEOUT_MS;
    this.staleLockMs = opts?.staleLockMs ?? DEFAULT_STALE_LOCK_MS;
  }

  private get tasksFile(): string {
    return path.join(this.storagePath, "tasks.jsonl");
  }

  private get lockFile(): string {
    return `${this.tasksFile}.lock`;
  }

  private get legacyTasksDir(): string {
    return path.join(this.storagePath, "tasks");
  }

  private ensureDirectory(): void {
    fs.mkdirSync(this.storagePath, { recursive: true });
  }

  private sortTasksById(tasks: Task[]): void {
    tasks.sort((a, b) => a.id.localeCompare(b.id));
  }

  private formatAsJsonl(tasks: Task[]): string {
    if (tasks.length === 0) return "";
    return tasks.map((task) => JSON.stringify(task)).join("\n") + "\n";
  }

  /**
   * Migrate from file-per-task format (tasks/*.json) to JSONL format.
   * Only runs if tasks.jsonl doesn't exist and tasks/ directory does.
   * Backs up the old tasks/ directory to tasks.bak.
   */
  private migrateFromFilePerTask(): void {
    // Skip if JSONL file already exists or legacy directory doesn't exist
    if (fs.existsSync(this.tasksFile) || !fs.existsSync(this.legacyTasksDir)) {
      return;
    }

    // Skip if legacy path is not a directory
    try {
      if (!fs.statSync(this.legacyTasksDir).isDirectory()) return;
    } catch {
      return;
    }

    // Read all tasks from file-per-task format
    const files = fs
      .readdirSync(this.legacyTasksDir)
      .filter((f) => f.endsWith(".json"));

    const tasks: Task[] = [];
    for (const file of files) {
      const filePath = path.join(this.legacyTasksDir, file);
      try {
        const content = fs.readFileSync(filePath, "utf-8");
        if (!content.trim()) continue;

        const data = JSON.parse(content);
        const result = TaskSchema.safeParse(data);
        if (result.success) {
          tasks.push(result.data);
        }
      } catch {
        // Skip invalid files during migration
      }
    }

    // Write to JSONL format
    this.ensureDirectory();
    this.sortTasksById(tasks);
    fs.writeFileSync(this.tasksFile, this.formatAsJsonl(tasks), "utf-8");

    // Backup the old tasks directory (use timestamp if tasks.bak exists)
    const backupPath = fs.existsSync(path.join(this.storagePath, "tasks.bak"))
      ? path.join(this.storagePath, `tasks.bak.${Date.now()}`)
      : path.join(this.storagePath, "tasks.bak");
    fs.renameSync(this.legacyTasksDir, backupPath);
  }

  /**
   * Read all tasks. Also records what was read, so a later write() of this
   * store can tell its own changes from changes other processes made since.
   */
  read(): TaskStore {
    // Check for and perform migration from file-per-task format
    this.migrateFromFilePerTask();

    const store: TaskStore = { tasks: this.readTasksFromFile() };
    const baseline = baselineOf(store.tasks);
    this.baselines.set(store, baseline);
    this.latestBaseline = baseline;
    return store;
  }

  /** Parse tasks.jsonl, without touching any baseline. */
  private readTasksFromFile(): Task[] {
    if (!fs.existsSync(this.tasksFile)) {
      return [];
    }

    let content: string;
    try {
      content = fs.readFileSync(this.tasksFile, "utf-8");
    } catch (err) {
      const originalError = err instanceof Error ? err : undefined;
      throw new StorageError(
        `Failed to read tasks from "${this.tasksFile}"`,
        originalError,
        "Check file permissions",
      );
    }

    if (!content.trim()) {
      return [];
    }

    const tasks: Task[] = [];
    const lines = content.split("\n");

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i].trim();
      if (!line) continue;

      let data: unknown;
      try {
        data = JSON.parse(line);
      } catch (parseErr) {
        const errorMessage =
          parseErr instanceof Error ? parseErr.message : String(parseErr);
        throw new DataCorruptionError(
          this.tasksFile,
          parseErr instanceof Error ? parseErr : undefined,
          `Invalid JSON on line ${i + 1}: ${errorMessage}`,
        );
      }

      const result = TaskSchema.safeParse(data);
      if (!result.success) {
        throw new DataCorruptionError(
          this.tasksFile,
          undefined,
          `Invalid schema on line ${i + 1}: ${result.error.message}`,
        );
      }

      tasks.push(result.data);
    }

    this.sortTasksById(tasks);
    return tasks;
  }

  /**
   * Write the changes this store holds, relative to what was read into it.
   *
   * Under an exclusive lock, the file is re-read and merged per task: tasks
   * this store changed, added or removed are applied; every other task is
   * taken as it is in the file now, so concurrent processes keep each
   * other's edits. A task changed both here and by another process since
   * the read throws ConflictError and nothing is written.
   *
   * Storage owns `version`: each task whose content changes gets the version
   * it had in the file plus one (new tasks get 1).
   *
   * With `options.expectVersion`, the write is a compare-and-set: the
   * task's version in the file as re-read under the lock must equal the
   * expected one (absent counts as 0), else VersionMismatchError is thrown
   * and nothing is written. Checking the fresh file under the lock, not the
   * value this process read, is what lets only one of two racing writers
   * that both read version N succeed.
   *
   * Afterwards `store.tasks` holds what was written.
   */
  write(store: TaskStore, options?: WriteOptions): void {
    this.writeLocked(store, false, options);
  }

  private writeLocked(
    store: TaskStore,
    autoArchive: boolean,
    options?: WriteOptions,
  ): void {
    this.ensureDirectory();
    const baseline = this.baselines.get(store) ?? this.latestBaseline;

    const lockContent = this.acquireLock();
    try {
      const current = this.readTasksFromFile();
      if (options?.expectVersion) {
        this.checkVersion(current, options.expectVersion);
      }
      let { tasks, bumped } = this.merge(store.tasks, baseline, current);

      let plan: AutoArchivePlan | null = null;
      if (autoArchive) {
        ({ tasks, plan } = this.planArchive(tasks, bumped));
      }

      // Archive first, so tasks are never missing from both files; undo it
      // if the tasks file cannot be written.
      const undoArchive = plan ? this.appendArchive(plan) : undefined;
      try {
        this.writeTasksFile(tasks);
      } catch (err) {
        undoArchive?.();
        throw err;
      }
      if (plan) {
        logArchiveEvent(this.storagePath, plan.archivedIds, plan.archivedNames);
      }
      this.adoptWritten(store, tasks);
    } finally {
      this.releaseLock(lockContent);
    }
  }

  /** The compare-and-set precondition, against the file as re-read. */
  private checkVersion(
    current: Task[],
    expected: { id: string; version: number },
  ): void {
    const task = current.find((t) => t.id === expected.id);
    if (!task) {
      throw new NotFoundError("Task", expected.id);
    }
    const actual = task.version ?? 0;
    if (actual !== expected.version) {
      throw new VersionMismatchError(expected.id, expected.version, actual);
    }
  }

  /**
   * Three-way merge of `ours` against `baseline`, onto `current`.
   * Returns the merged tasks and the ids whose version was bumped.
   */
  private merge(
    ours: Task[],
    baseline: Baseline,
    current: Task[],
  ): { tasks: Task[]; bumped: Set<string> } {
    const currentById = new Map(current.map((t) => [t.id, t]));
    const oursIds = new Set(ours.map((t) => t.id));
    const result = new Map(current.map((t) => [t.id, t]));
    const bumped = new Set<string>();

    for (const task of ours) {
      const mine = taskContent(task);
      const base = baseline.get(task.id);
      if (base && base.content === mine) {
        // Not changed here: keep the file's version (even if gone)
        continue;
      }
      const theirs = currentById.get(task.id);
      const theirsContent = theirs ? taskContent(theirs) : undefined;
      if (theirsContent === mine) {
        // Already in the file exactly as we want it
        continue;
      }

      let merged: Task;
      if (theirsContent === base?.content) {
        merged = task;
      } else if (!base || !theirs || theirsContent === undefined) {
        // Created by both, or deleted by them while we changed it
        throw new ConflictError(task.id);
      } else {
        merged = mergeTaskFields(
          task.id,
          JSON.parse(base.content) as Record<string, unknown>,
          JSON.parse(mine) as Record<string, unknown>,
          JSON.parse(theirsContent) as Record<string, unknown>,
        ) as Task;
      }
      const version = (theirs?.version ?? base?.version ?? 0) + 1;
      result.set(task.id, { ...merged, version });
      bumped.add(task.id);
    }

    for (const [id, base] of baseline) {
      if (oursIds.has(id)) continue;
      const theirs = currentById.get(id);
      if (!theirs) continue;
      const theirsContent = taskContent(theirs);
      if (theirsContent !== base.content) {
        assertOnlyReferenceChanges(
          id,
          JSON.parse(base.content) as Record<string, unknown>,
          JSON.parse(theirsContent) as Record<string, unknown>,
        );
      }
      result.delete(id);
    }

    const tasks = [...result.values()];
    this.sortTasksById(tasks);
    return { tasks, bumped };
  }

  /**
   * Run auto-archive planning on the merged tasks. Tasks whose references
   * the archive cleans up get a version bump, unless already bumped.
   */
  private planArchive(
    tasks: Task[],
    bumped: Set<string>,
  ): { tasks: Task[]; plan: AutoArchivePlan | null } {
    const before = new Map(tasks.map((t) => [t.id, taskContent(t)]));
    // Plan on copies: cleanup edits remaining tasks in place
    const plan = planAutoArchive(
      tasks.map((t) => structuredClone(t)),
      this.archiveConfig,
    );
    if (!plan) return { tasks, plan: null };

    const remaining = plan.remainingTasks.map((t) =>
      bumped.has(t.id) || before.get(t.id) === taskContent(t)
        ? t
        : { ...t, version: (t.version ?? 0) + 1 },
    );
    return { tasks: remaining, plan };
  }

  /** Append the plan's tasks to the archive; returns a function undoing it. */
  private appendArchive(plan: AutoArchivePlan): () => void {
    const archive = new ArchiveStorage({ path: this.storagePath });
    const archiveFile = path.join(this.storagePath, "archive.jsonl");
    const existed = fs.existsSync(archiveFile);
    const previous = existed ? archive.readArchive() : undefined;

    archive.appendArchive(plan.tasksToArchive);

    return () => {
      try {
        if (previous) {
          archive.writeArchive(previous);
        } else {
          fs.rmSync(archiveFile, { force: true });
        }
      } catch {
        // Best effort: the tasks file was not written either way
      }
    };
  }

  /**
   * Make `store` hold what was written, keeping the caller's task objects
   * where their content is what was written, and record it as the baseline.
   */
  private adoptWritten(store: TaskStore, written: Task[]): void {
    const oursById = new Map(store.tasks.map((t) => [t.id, t]));
    const tasks = written.map((w) => {
      const mine = oursById.get(w.id);
      if (!mine || taskContent(mine) !== taskContent(w)) return w;
      if (w.version === undefined) {
        delete mine.version;
      } else {
        mine.version = w.version;
      }
      return mine;
    });
    store.tasks.splice(0, store.tasks.length, ...tasks);

    const baseline = baselineOf(written);
    this.baselines.set(store, baseline);
    this.latestBaseline = baseline;
  }

  /** Atomically replace tasks.jsonl, via a temp file unique to this writer. */
  private writeTasksFile(tasks: Task[]): void {
    const tempFile = `${this.tasksFile}.${process.pid}.${randomUUID()}.tmp`;
    try {
      fs.writeFileSync(tempFile, this.formatAsJsonl(tasks), "utf-8");
      fs.renameSync(tempFile, this.tasksFile);
    } catch (err) {
      this.cleanupTempFile(tempFile);
      const originalError = err instanceof Error ? err : undefined;
      throw new StorageError(
        `Failed to write tasks to "${this.tasksFile}"`,
        originalError,
        "Check file permissions and available disk space",
      );
    }
  }

  /**
   * Take the exclusive write lock, waiting for another holder up to
   * lockTimeoutMs. Returns the content written to the lock file.
   */
  private acquireLock(): string {
    const deadline = Date.now() + this.lockTimeoutMs;
    for (;;) {
      const content = JSON.stringify({
        pid: process.pid,
        timestamp: new Date().toISOString(),
      });
      try {
        const fd = fs.openSync(this.lockFile, "wx");
        try {
          fs.writeSync(fd, content);
        } finally {
          fs.closeSync(fd);
        }
        return content;
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "EEXIST") {
          throw new StorageError(
            `Failed to create lock file "${this.lockFile}"`,
            err instanceof Error ? err : undefined,
          );
        }
      }

      if (this.removeLockIfStale()) continue;

      if (Date.now() >= deadline) {
        throw new StorageError(
          `Timed out after ${this.lockTimeoutMs} ms waiting for the lock "${this.lockFile}"`,
          undefined,
          `Another dex process is writing tasks. If none is running, delete "${this.lockFile}"`,
        );
      }
      sleepSync(10 + Math.floor(Math.random() * 15));
    }
  }

  /**
   * Remove the lock if its holder is gone or it is older than staleLockMs.
   * Returns true when the lock is gone and acquiring should be retried now.
   */
  private removeLockIfStale(): boolean {
    let content: string;
    let mtimeMs: number;
    try {
      content = fs.readFileSync(this.lockFile, "utf-8");
      mtimeMs = fs.statSync(this.lockFile).mtimeMs;
    } catch (err) {
      return (err as NodeJS.ErrnoException).code === "ENOENT";
    }

    let pid: number | undefined;
    let timestamp = Number.NaN;
    try {
      const data = JSON.parse(content) as {
        pid?: unknown;
        timestamp?: unknown;
      };
      if (typeof data.pid === "number" && Number.isInteger(data.pid)) {
        pid = data.pid;
      }
      if (typeof data.timestamp === "string") {
        timestamp = Date.parse(data.timestamp);
      }
    } catch {
      // Empty or partly written: the holder may still be writing it; judge by age
    }

    const age = Date.now() - (Number.isFinite(timestamp) ? timestamp : mtimeMs);
    const stale =
      age > this.staleLockMs || (pid !== undefined && !isProcessAlive(pid));
    if (!stale) return false;

    try {
      // Only remove the lock we judged, not one taken over in the meantime
      if (fs.readFileSync(this.lockFile, "utf-8") === content) {
        fs.unlinkSync(this.lockFile);
      }
    } catch {
      // Gone already, or another process removed it first
    }
    return true;
  }

  private releaseLock(content: string): void {
    try {
      if (fs.readFileSync(this.lockFile, "utf-8") === content) {
        fs.unlinkSync(this.lockFile);
      }
    } catch {
      // Already gone
    }
  }

  private cleanupTempFile(tempFile: string): void {
    try {
      if (fs.existsSync(tempFile)) {
        fs.unlinkSync(tempFile);
      }
    } catch {
      // Ignore cleanup errors
    }
  }

  getIdentifier(): string {
    return this.storagePath;
  }

  /**
   * Async read implementation (wraps synchronous read)
   */
  async readAsync(): Promise<TaskStore> {
    return this.read();
  }

  /**
   * Async write implementation (wraps synchronous write).
   * Also performs auto-archiving if enabled: on the merged tasks, under the
   * write lock, so a conflict leaves both the tasks and the archive file
   * unchanged and two processes never archive the same task.
   */
  async writeAsync(store: TaskStore, options?: WriteOptions): Promise<void> {
    this.writeLocked(store, true, options);
  }

  /**
   * JSONL storage supports synchronous operations
   */
  isSync(): boolean {
    return true;
  }
}
