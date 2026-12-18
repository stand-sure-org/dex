import { describe, it, expect, afterEach } from "vitest";
import type { Task } from "../types.js";
import { TaskService } from "../core/task-service.js";
import type { McpTestContext } from "./test-helpers.js";
import {
  createMcpTestContext,
  parseToolResponse,
  isErrorResult,
} from "./test-helpers.js";

describe("MCP tools and local_only", () => {
  let ctx: McpTestContext;

  afterEach(async () => {
    await ctx.cleanup();
  });

  async function create(args: Record<string, unknown>) {
    return ctx.client.callTool({
      name: "create_task",
      arguments: { description: "Description", ...args },
    });
  }

  async function update(args: Record<string, unknown>) {
    return ctx.client.callTool({ name: "update_task", arguments: args });
  }

  it("create_task accepts local_only and public_summary", async () => {
    ctx = await createMcpTestContext();
    const task = parseToolResponse<Task>(
      await create({
        name: "Secret",
        local_only: true,
        public_summary: "Shareable",
      }),
    );
    expect(task.local_only).toBe(true);
    expect(task.public_summary).toBe("Shareable");
  });

  it("create_task makes tasks local_only when default_local_only is on", async () => {
    ctx = await createMcpTestContext({ defaultLocalOnly: true });
    const task = parseToolResponse<Task>(await create({ name: "Secret" }));
    expect(task.local_only).toBe(true);
    expect(isErrorResult(await create({ name: "x", local_only: false }))).toBe(
      true,
    );
  });

  it("update_task cannot clear local_only", async () => {
    ctx = await createMcpTestContext();
    const task = parseToolResponse<Task>(
      await create({ name: "Secret", local_only: true }),
    );
    const result = await update({ id: task.id, local_only: false });
    expect(isErrorResult(result)).toBe(true);
    expect(JSON.stringify(result)).toMatch(/dex publish/);
  });

  it("update_task can set local_only and public_summary", async () => {
    ctx = await createMcpTestContext();
    const task = parseToolResponse<Task>(await create({ name: "Stock" }));
    const updated = parseToolResponse<Task>(
      await update({
        id: task.id,
        local_only: true,
        public_summary: "Shareable",
      }),
    );
    expect(updated.local_only).toBe(true);
    expect(updated.public_summary).toBe("Shareable");
  });

  it("update_task with commit_sha keeps the published GitHub metadata", async () => {
    ctx = await createMcpTestContext();
    const task = parseToolResponse<Task>(
      await create({ name: "Public", public_summary: "Summary" }),
    );
    await new TaskService(ctx.storage).markPublished(task.id, {
      issueNumber: 4,
      issueUrl: "https://github.com/pub/repo/issues/4",
      repo: "pub/repo",
      published: true,
    });
    const updated = parseToolResponse<Task>(
      await update({ id: task.id, completed: true, commit_sha: "abc1234" }),
    );
    expect(updated.metadata?.github).toMatchObject({
      repo: "pub/repo",
      published: true,
    });
    expect(updated.metadata?.commit?.sha).toBe("abc1234");
  });
});
