import { describe, it, expect, beforeEach, afterEach } from "vitest";
import type { Task } from "../types.js";
import type { McpTestContext } from "./test-helpers.js";
import {
  createMcpTestContext,
  parseToolResponse,
  isErrorResult,
} from "./test-helpers.js";

const BOARD_HINT = /board card; move it through the board API/;

describe("MCP update_task and board cards", () => {
  let ctx: McpTestContext;
  let id: string;

  beforeEach(async () => {
    ctx = await createMcpTestContext();
    const created = parseToolResponse<Task>(
      await ctx.client.callTool({
        name: "create_task",
        arguments: { name: "Card", description: "d" },
      }),
    );
    id = created.id;
    // Seed the board directly (FileStorage cannot do compare-and-set)
    const store = await ctx.storage.readAsync();
    const task = store.tasks.find((t) => t.id === id)!;
    task.metadata = { board: { column: "todo" } };
    await ctx.storage.writeAsync(store);
  });

  afterEach(async () => {
    await ctx.cleanup();
  });

  async function update(args: Record<string, unknown>) {
    return ctx.client.callTool({
      name: "update_task",
      arguments: { id, ...args },
    });
  }

  async function stored(): Promise<Task | undefined> {
    return (await ctx.storage.readAsync()).tasks.find((t) => t.id === id);
  }

  it("refuses completed: true with the board hint", async () => {
    const result = await update({ completed: true, result: "r" });
    expect(isErrorResult(result)).toBe(true);
    expect(JSON.stringify(result)).toMatch(BOARD_HINT);
    expect((await stored())!.completed).toBe(false);
  });

  it("refuses started_at", async () => {
    const result = await update({ started_at: new Date().toISOString() });
    expect(isErrorResult(result)).toBe(true);
    expect(JSON.stringify(result)).toMatch(BOARD_HINT);
  });

  it("refuses delete", async () => {
    const result = await update({ delete: true });
    expect(isErrorResult(result)).toBe(true);
    expect(JSON.stringify(result)).toMatch(BOARD_HINT);
    expect(await stored()).toBeDefined();
  });

  it("force: true gets past the guard", async () => {
    const done = parseToolResponse<Task>(
      await update({ completed: true, result: "r", force: true }),
    );
    expect(done.completed).toBe(true);
    const result = await update({ delete: true, force: true });
    expect(isErrorResult(result)).toBe(false);
    expect(await stored()).toBeUndefined();
  });

  it("allows ordinary edits", async () => {
    const result = await update({ name: "Renamed" });
    expect(isErrorResult(result)).toBe(false);
    expect((await stored())!.name).toBe("Renamed");
  });

  it("commit_sha keeps metadata.board", async () => {
    await update({ commit_sha: "abc1234" });
    expect((await stored())!.metadata).toMatchObject({
      board: { column: "todo" },
      commit: { sha: "abc1234" },
    });
  });

  it("refuses a metadata argument instead of writing metadata.board", async () => {
    const result = await update({ metadata: { board: { column: "hacked" } } });
    expect(isErrorResult(result)).toBe(true);
    expect(JSON.stringify(result)).toMatch(/dex board set/);
    expect((await stored())!.metadata?.board).toEqual({ column: "todo" });
  });
});
