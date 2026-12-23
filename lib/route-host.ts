import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { realpath } from "node:fs/promises";
import { resolve } from "node:path";
import type { Change } from "./controls";

const exec = promisify(execFile);
export async function inspectGit(cwd: string, base: string, head: string): Promise<Change[]> {
  if (
    ![base, head].every((s) => /^[0-9a-f]{40}$/.test(s)) ||
    (await realpath(cwd)) !== resolve(cwd)
  )
    throw Error("Нужны канонический каталог и SHA");
  const git = async (...args: string[]) => {
    const r = await exec("git", ["--no-replace-objects", "-C", cwd, ...args], {
      encoding: "buffer",
      maxBuffer: 1_000_000,
      timeout: 10000,
    });
    return new TextDecoder("utf-8", { fatal: true }).decode(r.stdout);
  };
  if((await git("rev-parse","--show-toplevel")).trim()!==resolve(cwd))
    throw Error("Проверять можно только корень рабочей копии");
  if((await git("cat-file","-t",base)).trim()!=="commit" || (await git("cat-file","-t",head)).trim()!=="commit")
    throw Error("Ожидались два коммита");
  await git("merge-base","--is-ancestor",base,head);
  const raw = (
    await git(
      "diff",
      "--raw",
      "--no-ext-diff",
      "--no-textconv",
      "--no-abbrev",
      "--no-renames",
      "-z",
      base,
      head,
      "--",
    )
  ).split("\0");
  if (raw.pop() !== "" || raw.length % 2 || raw.length > 200) throw Error("Неполный diff");
  const changes: Change[] = [];
  const blob = async (oid: string) => {
    if (!/^[0-9a-f]{40}$/.test(oid) || /^0+$/.test(oid)) return null;
    const size = Number(await git("cat-file", "-s", oid));
    if (size > 64000) return null;
    const text = await git("cat-file", "blob", oid);
    return text.includes("\0") ? null : text;
  };
  for (let i = 0; i < raw.length; i += 2) {
    const [oldMode, mode, a, b, status] = raw[i].slice(1).split(" ");
    if (!raw[i + 1] || !status) throw Error("Некорректный diff");
    changes.push({
      path: raw[i + 1],
      oldMode,
      mode,
      status,
      before: oldMode === "100644" ? await blob(a) : null,
      after: mode === "100644" ? await blob(b) : null,
    });
  }
  return changes;
}


export async function checkSoloWorktree(repo: string, cwd: string, branch: string, head: string) {
  const git = async (path: string, ...args: string[]) =>
    (await exec("git", ["--no-replace-objects", "-C", path, ...args], {timeout:10000, maxBuffer:1_000_000})).stdout.trim();
  if ((await realpath(cwd)) !== resolve(cwd) ||
      await git(cwd, "rev-parse", "--show-toplevel") !== resolve(cwd) ||
      await git(cwd, "rev-parse", "--path-format=absolute", "--git-common-dir") !==
        await git(repo, "rev-parse", "--path-format=absolute", "--git-common-dir") ||
      await git(cwd, "symbolic-ref", "HEAD") !== "refs/heads/" + branch)
    throw Error("Рабочая копия Solo не соответствует проекту и ветке");
  if (await git(cwd, "rev-parse", "HEAD") !== head ||
      await git(cwd, "-c", "core.fsmonitor=false", "status", "--porcelain=v1", "--untracked-files=all"))
    throw Error("Рабочая копия Solo изменилась или содержит незакоммиченные файлы");
  return true as const;
}
