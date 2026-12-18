// Child process used by jsonl-concurrency.test.ts. Runs the TypeScript
// sources directly (Node strips the types) and edits one task through
// TaskService, the same read -> mutate -> write path that `dex edit` uses.
//
// Usage:
//   node concurrent-edit-child.mjs <storageDir> <taskId> <newName>
//   node concurrent-edit-child.mjs <storageDir> --create <parentId> <name>
//   node concurrent-edit-child.mjs <storageDir> --board-set <taskId> <version> <key>
//     Compare-and-set {<key>: true} into metadata.board, as `dex board set`
//     does. Exits 3 on VersionMismatchError, so a test can tell a lost race
//     from any other failure.
import { registerHooks } from "node:module";

// Source files import each other as "./x.js"; point those at "./x.ts".
registerHooks({
  resolve(specifier, context, nextResolve) {
    try {
      return nextResolve(specifier, context);
    } catch (err) {
      if (specifier.startsWith(".") && specifier.endsWith(".js")) {
        return nextResolve(specifier.slice(0, -3) + ".ts", context);
      }
      throw err;
    }
  },
});

const [storageDir, ...args] = process.argv.slice(2);

const { JsonlStorage } = await import("../jsonl-storage.ts");
const { TaskService } = await import("../../task-service.ts");
const { VersionMismatchError } = await import("../../../errors.ts");

const service = new TaskService({
  storage: new JsonlStorage({ path: storageDir }),
  syncRegistry: null,
});
if (args[0] === "--board-set") {
  try {
    await service.boardSet(args[1], {
      ifVersion: Number(args[2]),
      patch: { [args[3]]: true },
    });
  } catch (err) {
    if (err instanceof VersionMismatchError) {
      process.exit(3);
    }
    throw err;
  }
} else if (args[0] === "--create") {
  await service.create({ parent_id: args[1], name: args[2] });
} else {
  await service.update({ id: args[0], name: args[1] });
}
