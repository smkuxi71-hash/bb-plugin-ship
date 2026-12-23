import { execFileSync } from "node:child_process";
import { mkdtemp, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import hostEntry from "../host";

const handlers = (hostEntry as unknown as {
  handlers: {
    worktreeRemove(input: { repoPath: string; path: string }): Promise<{
      removed: boolean;
      freedMb: number;
      existed?: boolean;
      preservedCommit?: string;
      preservedFiles?: number;
      savedHead?: string;
      error?: string;
    }>;
  };
}).handlers;

function git(cwd: string, ...args: string[]) {
  return execFileSync("git", ["-C", cwd, ...args], {
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Test",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "Test",
      GIT_COMMITTER_EMAIL: "test@example.com",
    },
  }).trim();
}

describe("host worktreeRemove сохраняет незакоммиченные изменения", () => {
  it("коммитит грязный worktree в его ветку перед удалением", async () => {
    const dir = await mkdtemp(join(tmpdir(), "ship-worktree-remove-"));
    const repo = join(dir, "repo");
    execFileSync("mkdir", ["-p", repo]);
    git(repo, "init", "-b", "main");
    await writeFile(join(repo, "tracked.txt"), "base\n");
    git(repo, "add", "tracked.txt");
    git(repo, "commit", "-m", "base");
    const worktree = join(dir, "wt");
    git(repo, "worktree", "add", "-b", "chip-branch", worktree, "HEAD");
    await writeFile(join(worktree, "tracked.txt"), "changed\n");
    await writeFile(join(worktree, "new-file.txt"), "new\n");

    const result = await handlers.worktreeRemove({ repoPath: repo, path: worktree });
    expect(result.removed).toBe(true);
    expect(result.preservedCommit).toBeTruthy();
    expect(result.preservedFiles).toBeGreaterThanOrEqual(2);
    expect(existsSync(worktree)).toBe(false);
    expect(git(repo, "show", "chip-branch:tracked.txt")).toBe("changed");
    expect(git(repo, "show", "chip-branch:new-file.txt")).toBe("new");
    expect(git(repo, "rev-parse", "chip-branch")).toBe(result.preservedCommit);
    expect(result.savedHead).toBe(result.preservedCommit);
  });
});
