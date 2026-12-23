import { describe, expect, it } from "vitest";
import {
  collectRunWorktrees,
  isArchiveCandidate,
  isTerminalRunStage,
  worktreeAllowed,
} from "../lib/archive";

describe("архив завершённых Ship-запусков", () => {
  it("терминальными считаются только done и stopped", () => {
    expect(isTerminalRunStage("done")).toBe(true);
    expect(isTerminalRunStage("stopped")).toBe(true);
    expect(isTerminalRunStage("wave")).toBe(false);
    expect(isTerminalRunStage("blocked")).toBe(false);
  });

  it("collectRunWorktrees собирает срез и worktree чипов без дублей", () => {
    const paths = collectRunWorktrees(
      { slicePath: "/w/run-a" },
      [
        { worktree: "/w/run-a-root" },
        { worktree: "/w/run-a-writer" },
        { worktree: "/w/run-a" },
        { worktree: null },
        { worktree: "/w/run-a-writer" },
      ],
    );
    expect(paths).toEqual([
      "/w/run-a",
      "/w/run-a-root",
      "/w/run-a-writer",
    ]);
  });

  it("collectRunWorktrees добавляет worktree корневого потока <slug>-root", () => {
    const paths = collectRunWorktrees(
      {
        slicePath: "/w/run-b",
        slug: "run-b",
        worktreesRoot: "/w",
        rootThreadId: "thr_root",
      },
      [{ worktree: "/w/run-b-writer" }],
    );
    expect(paths).toContain("/w/run-b-root");
    expect(paths).toContain("/w/run-b-writer");
    // Без корневого потока путь <slug>-root не добавляется.
    expect(
      collectRunWorktrees(
        { slicePath: "/w/run-b", slug: "run-b", worktreesRoot: "/w" },
        [],
      ),
    ).toEqual(["/w/run-b"]);
  });

  it("worktreeAllowed не выпускает удаление за пределы каталога", () => {
    expect(worktreeAllowed("/work/run-a", "/work")).toBe(true);
    expect(worktreeAllowed("/work/run-a/sub", "/work/")).toBe(true);
    expect(worktreeAllowed("/work2/run-a", "/work")).toBe(false);
    expect(worktreeAllowed("/etc/passwd", "/work")).toBe(false);
    expect(worktreeAllowed("/work", "/work")).toBe(true);
    expect(worktreeAllowed("/work/run-a", "")).toBe(false);
  });

  it("isArchiveCandidate: срок, терминальность, активные чипы и идемпотентность", () => {
    const hour = 60 * 60 * 1000;
    const now = 1_700_000_000_000;
    const base = { stage: "done", updatedAt: now, finishedAt: now - 25 * hour };
    expect(isArchiveCandidate(base, now, 24)).toBe(true);
    expect(isArchiveCandidate({ ...base, finishedAt: now - 2 * hour }, now, 24)).toBe(false);
    expect(isArchiveCandidate({ ...base, stage: "wave" }, now, 24)).toBe(false);
    expect(isArchiveCandidate({ ...base, archivedAt: now - hour }, now, 24)).toBe(false);
    expect(isArchiveCandidate({ ...base, runningChips: 1 }, now, 24)).toBe(false);
    // 0 часов — архивировать сразу, отрицательный срок не архивирует.
    expect(isArchiveCandidate({ ...base, finishedAt: now }, now, 0)).toBe(true);
    expect(isArchiveCandidate(base, now, -1)).toBe(false);
  });
});
