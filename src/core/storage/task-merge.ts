import { ConflictError } from "../../errors.js";

/**
 * Field-level three-way merge of one task, used by JsonlStorage when this
 * process and another both changed the same task since it was read.
 *
 * Works on plain JSON objects (no `version`), compared by canonical JSON.
 */

type JsonObject = Record<string, unknown>;

/** Fields that are pure bookkeeping: when both changed them, the later wins. */
const LATER_WINS_FIELDS = new Set(["updated_at"]);

/** Fields holding objects whose sub-keys are merged one level down. */
const NESTED_FIELDS = new Set(["metadata"]);

/** JSON with sorted keys, so key order never counts as a change. */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map(canonicalJson).join(",")}]`;
  }
  if (value !== null && typeof value === "object") {
    const entries = Object.keys(value)
      .sort()
      .map(
        (k) =>
          `${JSON.stringify(k)}:${canonicalJson((value as JsonObject)[k])}`,
      );
    return `{${entries.join(",")}}`;
  }
  // undefined stays undefined, so "absent" equals "absent"
  return JSON.stringify(value);
}

function same(a: unknown, b: unknown): boolean {
  return canonicalJson(a) === canonicalJson(b);
}

function isStringList(value: unknown): value is string[] | undefined {
  return (
    value === undefined ||
    (Array.isArray(value) && value.every((v) => typeof v === "string"))
  );
}

function isObjectOrNull(value: unknown): value is JsonObject | null {
  return (
    value === null ||
    value === undefined ||
    (typeof value === "object" && !Array.isArray(value))
  );
}

/**
 * Merge two edits of a list of ids as sets:
 * (base ∪ added by either) − removed by either, keeping base order, then
 * their additions (already in the file), then ours.
 */
export function mergeIdLists(
  base: string[] = [],
  ours: string[] = [],
  theirs: string[] = [],
): string[] {
  const removed = new Set([
    ...base.filter((id) => !ours.includes(id)),
    ...base.filter((id) => !theirs.includes(id)),
  ]);
  const result: string[] = [];
  for (const id of [...base, ...theirs, ...ours]) {
    if (!removed.has(id) && !result.includes(id)) {
      result.push(id);
    }
  }
  return result;
}

function unionKeys(...objects: JsonObject[]): string[] {
  const keys: string[] = [];
  for (const obj of objects) {
    for (const key of Object.keys(obj)) {
      if (!keys.includes(key)) keys.push(key);
    }
  }
  return keys;
}

function mergeObjects(
  taskId: string,
  base: JsonObject,
  ours: JsonObject,
  theirs: JsonObject,
  prefix: string,
): JsonObject {
  const result: JsonObject = {};
  for (const key of unionKeys(ours, theirs, base)) {
    const b = base[key];
    const o = ours[key];
    const t = theirs[key];
    const field = `${prefix}${key}`;
    let value: unknown;

    if (same(o, b)) {
      value = t;
    } else if (same(t, b) || same(o, t)) {
      value = o;
    } else if (
      isStringList(b) &&
      isStringList(o) &&
      isStringList(t) &&
      (o !== undefined || t !== undefined)
    ) {
      value = mergeIdLists(b, o, t);
    } else if (
      prefix === "" &&
      LATER_WINS_FIELDS.has(key) &&
      typeof o === "string" &&
      typeof t === "string"
    ) {
      value = Date.parse(o) >= Date.parse(t) ? o : t;
    } else if (
      prefix === "" &&
      NESTED_FIELDS.has(key) &&
      isObjectOrNull(b) &&
      isObjectOrNull(o) &&
      isObjectOrNull(t)
    ) {
      const merged = mergeObjects(
        taskId,
        b ?? {},
        o ?? {},
        t ?? {},
        `${field}.`,
      );
      value =
        Object.keys(merged).length === 0 && (o === null || t === null)
          ? null
          : merged;
    } else {
      throw new ConflictError(taskId, { field });
    }

    if (value !== undefined) {
      result[key] = value;
    }
  }
  return result;
}

/**
 * Merge a task changed both by us and by another process since `base`.
 * Throws ConflictError naming the first field both changed incompatibly.
 */
export function mergeTaskFields(
  taskId: string,
  base: JsonObject,
  ours: JsonObject,
  theirs: JsonObject,
): JsonObject {
  return mergeObjects(taskId, base, ours, theirs, "");
}

/**
 * Throw ConflictError unless `theirs` differs from `base` only in id lists
 * and bookkeeping fields, i.e. the other process only adjusted references
 * (as creating a subtask or a blocker does), so deleting the task is safe.
 */
export function assertOnlyReferenceChanges(
  taskId: string,
  base: JsonObject,
  theirs: JsonObject,
): void {
  for (const key of unionKeys(base, theirs)) {
    const b = base[key];
    const t = theirs[key];
    if (same(b, t)) continue;
    if (LATER_WINS_FIELDS.has(key)) continue;
    if (isStringList(b) && isStringList(t)) continue;
    throw new ConflictError(taskId, { field: key });
  }
}
