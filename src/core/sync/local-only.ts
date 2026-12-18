import type { Task } from "../../types.js";

/**
 * True if a task must stay local: it, or any of its ancestors, is marked
 * local_only. Every sync integration checks this before sending anything,
 * and leaves such tasks out of what it renders for their parents.
 */
export function isLocalOnly(task: Task, tasks: Task[]): boolean {
  const seen = new Set<string>();
  let current: Task | undefined = task;
  while (current && !seen.has(current.id)) {
    if (current.local_only) return true;
    seen.add(current.id);
    const parentId: string | null = current.parent_id;
    current = parentId ? tasks.find((t) => t.id === parentId) : undefined;
  }
  return false;
}

/**
 * True if a task has a public summary. Such tasks are rendered remotely as
 * their name and public_summary only: no description, result or subtasks.
 */
export function hasPublicSummary(
  task: Task,
): task is Task & { public_summary: string } {
  return typeof task.public_summary === "string" && task.public_summary !== "";
}
