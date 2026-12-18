import type { Task, TaskMetadata } from "../types.js";
import { ValidationError } from "../errors.js";

/**
 * Board cards: tasks carrying `metadata.board`, an object owned by the board
 * supervisor. dex knows no columns or rules; it only keeps the object, lets
 * `dex board set` (and nothing else) write it, and refuses the lifecycle
 * operations the board drives (start, complete, delete, archive) unless forced.
 */

export type BoardPatch = Record<string, unknown>;

export const BOARD_CARD_HINT =
  "this is a board card; move it through the board API";

export function isBoardCard(task: Pick<Task, "metadata">): boolean {
  const board = task.metadata?.board;
  return board !== undefined && board !== null;
}

export function isPlainObject(value: unknown): value is BoardPatch {
  return (
    typeof value === "object" &&
    value !== null &&
    !Array.isArray(value) &&
    Object.getPrototypeOf(value) === Object.prototype
  );
}

/** Shallow merge: each key of the patch is set, a null value deletes it. */
export function applyBoardPatch(board: unknown, patch: BoardPatch): BoardPatch {
  // A stored board that is not an object (only possible if written by hand)
  // is replaced
  const next: BoardPatch = isPlainObject(board) ? { ...board } : {};
  for (const [key, value] of Object.entries(patch)) {
    if (value === null) {
      delete next[key];
    } else {
      next[key] = value;
    }
  }
  return next;
}

/**
 * Throw unless `force`, when any of `tasks` is a board card.
 * `action` is the verb shown, e.g. "start".
 */
export function assertNoBoardCards(
  tasks: Task[],
  action: string,
  force?: boolean,
): void {
  if (force) return;
  const card = tasks.find(isBoardCard);
  if (!card) return;
  throw new ValidationError(
    `Cannot ${action} task ${card.id}: ${BOARD_CARD_HINT}`,
    "Use --force (CLI) or force: true (MCP) to do it anyway",
  );
}

/** Metadata without `board`, for callers that merge a metadata snapshot. */
export function withoutBoard(
  metadata: TaskMetadata | undefined,
): Exclude<TaskMetadata, null> {
  const { board: _board, ...rest } = metadata ?? {};
  return rest;
}

export function boardWriteRefused(): ValidationError {
  return new ValidationError(
    "metadata.board can only be written by `dex board set`",
    "Use `dex board set <id> --if-version <n> --patch <json>`",
  );
}
