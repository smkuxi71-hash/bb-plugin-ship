import { describe, expect, it } from "vitest";
import { MAX_SHIP_TASK_CHARS, startInputSchema } from "../lib/types";
import { startRpcInputSchema } from "../lib/view";

describe("лимит текста задачи Ship", () => {
  it("принимает длинный текст >20k и до 100k, отклоняет больше лимита", () => {
    const base = { task: "x".repeat(MAX_SHIP_TASK_CHARS), projectId: "proj_1" };
    expect(MAX_SHIP_TASK_CHARS).toBe(100_000);
    expect(startRpcInputSchema.safeParse({ ...base, task: "x".repeat(20_001) }).success).toBe(true);
    expect(startInputSchema.safeParse(base).success).toBe(true);
    expect(
      startRpcInputSchema.safeParse({ ...base, task: "x".repeat(MAX_SHIP_TASK_CHARS + 1) }).success,
    ).toBe(false);
  });
});
