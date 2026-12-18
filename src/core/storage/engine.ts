import type { TaskStore } from "../../types.js";

/** Options for a single write. */
export interface WriteOptions {
  /**
   * Compare-and-set precondition: write only if this task's `version` in
   * storage, read under the write lock, equals `version` (a task without a
   * version counts as 0). Otherwise throw VersionMismatchError and write
   * nothing. Engines that cannot check it under a lock must refuse.
   */
  expectVersion?: { id: string; version: number };
}

/**
 * Storage engine interface for persisting tasks.
 *
 * Current implementation:
 * - File system (FileStorage) - supports both sync and async operations
 *
 * Note: All storage backends must implement both sync and async methods.
 * The async methods are used by the MCP server and CLI async operations.
 */
export interface StorageEngine {
  /**
   * Read all tasks from storage (synchronous).
   * For async backends, this will throw an error.
   * @returns TaskStore containing all tasks
   * @throws {StorageError} If storage cannot be read or is async-only
   * @throws {DataCorruptionError} If stored data is corrupted
   */
  read(): TaskStore;

  /**
   * Write tasks to storage (synchronous).
   * For async backends, this will throw an error.
   * @param store The task store to persist
   * @param options Per-write options, e.g. a compare-and-set precondition
   * @throws {StorageError} If storage cannot be written or is async-only
   * @throws {VersionMismatchError} If options.expectVersion does not hold
   */
  write(store: TaskStore, options?: WriteOptions): void;

  /**
   * Read all tasks from storage (asynchronous).
   * All storage backends must implement this.
   * @returns Promise resolving to TaskStore containing all tasks
   * @throws {StorageError} If storage cannot be read
   * @throws {DataCorruptionError} If stored data is corrupted
   */
  readAsync(): Promise<TaskStore>;

  /**
   * Write tasks to storage (asynchronous).
   * All storage backends must implement this.
   * @param store The task store to persist
   * @returns Promise that resolves when write is complete
   * @param options Per-write options, e.g. a compare-and-set precondition
   * @throws {StorageError} If storage cannot be written
   * @throws {VersionMismatchError} If options.expectVersion does not hold
   */
  writeAsync(store: TaskStore, options?: WriteOptions): Promise<void>;

  /**
   * Get a human-readable identifier for this storage backend.
   * For file storage: returns the directory path
   * @returns Storage identifier string
   */
  getIdentifier(): string;

  /**
   * Check if this storage backend supports synchronous operations.
   * @returns true if read() and write() are supported, false if async-only
   */
  isSync(): boolean;
}
