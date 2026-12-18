import * as fs from "node:fs";
import * as path from "node:path";
import * as os from "node:os";
import type { Task, TaskStore } from "../../types.js";
import { TaskSchema } from "../../types.js";
import { DataCorruptionError, StorageError } from "../../errors.js";
import type { StorageEngine, WriteOptions } from "./engine.js";
import { getStoragePath, type StorageMode } from "./paths.js";
import { migrateFromSingleFile } from "./migrations.js";

/**
 * Expand ~ to home directory in a path.
 */
function expandTilde(filepath: string): string {
  if (filepath.startsWith("~/") || filepath === "~") {
    return path.join(os.homedir(), filepath.slice(1));
  }
  return filepath;
}

export interface FileStorageOptions {
  /** Explicit storage path (overrides mode) */
  path?: string;
  /** Storage mode: "in-repo" (default) or "centralized" */
  mode?: StorageMode;
}

export class FileStorage implements StorageEngine {
  private storagePath: string;

  constructor(options?: string | FileStorageOptions) {
    if (typeof options === "string") {
      // Backward compatibility: accept path as string
      this.storagePath = expandTilde(options);
    } else if (options?.path) {
      this.storagePath = expandTilde(options.path);
    } else {
      this.storagePath = getStoragePath(options?.mode);
    }
  }

  private get tasksDir(): string {
    return path.join(this.storagePath, "tasks");
  }

  private ensureDirectory(): void {
    fs.mkdirSync(this.tasksDir, { recursive: true });
  }

  read(): TaskStore {
    // Check for old format and migrate if needed
    migrateFromSingleFile(this.storagePath, (store) => this.write(store));

    if (!fs.existsSync(this.tasksDir)) {
      return { tasks: [] };
    }

    let files: string[];
    try {
      files = fs.readdirSync(this.tasksDir).filter((f) => f.endsWith(".json"));
    } catch {
      return { tasks: [] };
    }

    const tasks: Task[] = [];
    for (const file of files) {
      const filePath = path.join(this.tasksDir, file);
      let content: string;
      try {
        content = fs.readFileSync(filePath, "utf-8");
      } catch {
        continue;
      }

      if (!content.trim()) {
        throw new DataCorruptionError(filePath, undefined, "File is empty");
      }

      let data: unknown;
      try {
        data = JSON.parse(content);
      } catch (parseErr) {
        const errorMessage =
          parseErr instanceof Error ? parseErr.message : String(parseErr);
        throw new DataCorruptionError(
          filePath,
          parseErr instanceof Error ? parseErr : undefined,
          `Invalid JSON: ${errorMessage}`,
        );
      }

      const result = TaskSchema.safeParse(data);
      if (!result.success) {
        throw new DataCorruptionError(
          filePath,
          undefined,
          `Invalid schema: ${result.error.message}`,
        );
      }

      tasks.push(result.data);
    }

    return { tasks };
  }

  write(store: TaskStore, options?: WriteOptions): void {
    if (options?.expectVersion) {
      // No lock and no versions here: never pretend the check was made
      throw new StorageError(
        "Compare-and-set writes need the JSONL storage (FileStorage has no write lock)",
        undefined,
        "Use the default tasks.jsonl storage for board cards",
      );
    }
    this.ensureDirectory();

    // Get existing task IDs from files
    const existingFiles = fs.existsSync(this.tasksDir)
      ? fs.readdirSync(this.tasksDir).filter((f) => f.endsWith(".json"))
      : [];
    const existingIds = new Set(
      existingFiles.map((f) => f.replace(".json", "")),
    );

    // Write/update tasks
    const currentIds = new Set<string>();
    for (const task of store.tasks) {
      currentIds.add(task.id);
      const taskPath = path.join(this.tasksDir, `${task.id}.json`);
      try {
        fs.writeFileSync(taskPath, JSON.stringify(task, null, 2), "utf-8");
      } catch (err) {
        const originalError = err instanceof Error ? err : undefined;
        throw new StorageError(
          `Failed to write task "${task.id}" to "${taskPath}"`,
          originalError,
          "Check file permissions and available disk space",
        );
      }
    }

    // Delete removed tasks
    for (const id of existingIds) {
      if (!currentIds.has(id)) {
        try {
          fs.unlinkSync(path.join(this.tasksDir, `${id}.json`));
        } catch {
          // Ignore deletion errors - file may have already been removed
        }
      }
    }
  }

  getIdentifier(): string {
    return this.storagePath;
  }

  /**
   * @deprecated Use getIdentifier() instead. Kept for backward compatibility.
   */
  getPath(): string {
    return this.getIdentifier();
  }

  /**
   * Async read implementation (wraps synchronous read)
   */
  async readAsync(): Promise<TaskStore> {
    return this.read();
  }

  /**
   * Async write implementation (wraps synchronous write)
   */
  async writeAsync(store: TaskStore, options?: WriteOptions): Promise<void> {
    this.write(store, options);
  }

  /**
   * File storage supports synchronous operations
   */
  isSync(): boolean {
    return true;
  }
}

// Backward compatibility alias
export const TaskStorage = FileStorage;
