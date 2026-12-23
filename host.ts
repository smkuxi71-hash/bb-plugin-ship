import {zcodeSpeed} from "./lib/speed-host";
import { archiveNativeCodex, assertWorktreeAbsent, completedCodexRollout, historyIdentity, withLocalCodex } from "./lib/codex-archive-host";
import { applySoloText } from "./lib/solo-git";
import { compatible, liveEvidence } from "./lib/compatibility";
import { oneShot } from "./lib/pi-text";
import { checkSoloWorktree, inspectGit } from "./lib/route-host";
// Host-часть плагина Ship: выполняется на машине, где лежит рабочая копия.
// Детерминированные операции: команды Verify, git-worktree, слияния, бронь памяти.
import { execFile } from "node:child_process";
import { mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, resolve } from "node:path";
import { experimental_defineHostEntry } from "@get-bb/plugin-sdk";
import { hostContract, hostSignals } from "./lib/contract";

type ExecResult = {
  code: number;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  missing: boolean;
};

const MAX_OUTPUT = 200_000;

/** Каталоги, где может лежать CLI bb (host worker не наследует PATH приложения). */
function extraPathDirs(): string[] {
  const dirs: string[] = [];
  const candidates = [
    process.env.BB_CLI,
    "/Applications/bb.app/Contents/Resources/app.asar.unpacked/node_modules/bb-app/host-daemon/dist/bb",
    `${process.env.HOME ?? ""}/.local/bin/bb`,
    "/opt/homebrew/bin/bb",
    "/usr/local/bin/bb",
  ];
  for (const candidate of candidates) {
    if (!candidate) continue;
    const dir = dirname(candidate);
    if (dir && dir !== "." && !dirs.includes(dir)) dirs.push(dir);
  }
  return dirs;
}

function commandEnv(): NodeJS.ProcessEnv {
  const dirs = extraPathDirs();
  const base = process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin";
  return { ...process.env, PATH: [...dirs, base].join(":") };
}

function clip(text: string): string {
  if (text.length <= MAX_OUTPUT) return text;
  return `${text.slice(0, MAX_OUTPUT)}\n…[обрезано ${text.length - MAX_OUTPUT} символов]`;
}

function run(
  file: string,
  args: string[],
  options: { cwd?: string; timeoutMs?: number },
): Promise<ExecResult> {
  return new Promise((resolvePromise) => {
    execFile(
      file,
      args,
      {
        cwd: options.cwd,
        timeout: options.timeoutMs ?? 30_000,
        maxBuffer: 8 * 1024 * 1024,
        env: commandEnv(),
      },
      (error, stdout, stderr) => {
        const out = clip(String(stdout ?? ""));
        const err = clip(String(stderr ?? ""));
        if (!error) {
          resolvePromise({
            code: 0,
            stdout: out,
            stderr: err,
            timedOut: false,
            missing: false,
          });
          return;
        }
        const nodeError = error as NodeJS.ErrnoException & {
          code?: string | number;
          killed?: boolean;
          signal?: string | null;
        };
        if (nodeError.code === "ENOENT") {
          resolvePromise({
            code: 127,
            stdout: out,
            stderr: err || `${file}: команда не найдена`,
            timedOut: false,
            missing: true,
          });
          return;
        }
        const numeric = typeof nodeError.code === "number" ? nodeError.code : 1;
        resolvePromise({
          code: numeric,
          stdout: out,
          stderr: err || String(nodeError.message ?? error),
          timedOut: nodeError.killed === true || nodeError.signal != null,
          missing: false,
        });
      },
    );
  });
}

async function pathExists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
}

export default experimental_defineHostEntry({
  contract: hostContract,
  experimental_signals: hostSignals,
  handlers: {
    zcodeSpeed:({cwd,since})=>zcodeSpeed(cwd,since),
    async analyzeText({ kind, text, hostId }) {
      if (!compatible(liveEvidence, hostId) || !process.env.SHIP_PI_AI_ROOT)
        throw Error("Нет допуска к модельному клиенту");
      return oneShot(process.env.SHIP_PI_AI_ROOT, kind, text, new AbortController());
    },
    applySoloText: ({cwd,operation,publish})=>applySoloText(cwd,operation,publish),
    checkSoloWorktree: ({repo,cwd,branch,head}) => checkSoloWorktree(repo,cwd,branch,head),
    inspectCandidate: ({ cwd, base, head }) => inspectGit(cwd, base, head),
    async runCommand({ cwd, command, timeoutMs }, context) {
      // bash -lc перечитывает профиль и может перетереть PATH; добавляем
      // каталог CLI bb внутрь самой команды, после профиля.
      const dirs = extraPathDirs();
      const prefix =
        dirs.length > 0
          ? `export PATH=${JSON.stringify(dirs.join(":"))}:"$PATH"\n`
          : "";
      const result = await run("bash", ["-lc", prefix + command], {
        cwd,
        timeoutMs: Math.min(timeoutMs ?? 600_000, 1_500_000),
      });
      if (context.signal.aborted) {
        return {
          exitCode: 130,
          stdout: result.stdout,
          stderr: `${result.stderr}\n[отменено]`,
          timedOut: result.timedOut,
        };
      }
      return {
        exitCode: result.code,
        stdout: result.stdout,
        stderr: result.stderr,
        timedOut: result.timedOut,
      };
    },

    async worktreeAdd({ repoPath, path, branch, baseRef }) {
      if (await pathExists(path)) {
        return { path, created: false };
      }
      await mkdir(dirname(path), { recursive: true });
      const branchExists = await run(
        "git",
        ["-C", repoPath, "show-ref", "--verify", "--quiet", `refs/heads/${branch}`],
        {},
      );
      const args =
        branchExists.code === 0
          ? ["-C", repoPath, "worktree", "add", path, branch]
          : ["-C", repoPath, "worktree", "add", "-b", branch, path, baseRef];
      const result = await run("git", args, { timeoutMs: 120_000 });
      if (result.code !== 0) {
        throw new Error(
          `git worktree add не удался (${result.code}): ${result.stderr || result.stdout}`,
        );
      }
      return { path, created: true };
    },

    async writeFile({ path, content, encoding }) {
      const target = isAbsolute(path) ? path : resolve(path);
      await mkdir(dirname(target), { recursive: true });
      if (encoding === "base64") {
        await writeFile(target, Buffer.from(content, "base64"));
      } else {
        await writeFile(target, content, "utf8");
      }
      return { path: target };
    },

    async readTextFile({ path }) {
      try {
        const content = await readFile(path, "utf8");
        return { exists: true, content };
      } catch {
        return { exists: false, content: null };
      }
    },

    async commitAll({ cwd, message, paths }) {
      const addArgs =
        paths && paths.length > 0
          ? ["-C", cwd, "add", "-A", "--", ...paths]
          : ["-C", cwd, "add", "-A"];
      const add = await run("git", addArgs, { timeoutMs: 60_000 });
      if (add.code !== 0) {
        throw new Error(`git add не удался: ${add.stderr || add.stdout}`);
      }
      const staged = await run("git", ["-C", cwd, "diff", "--cached", "--quiet"], {});
      let committed = false;
      let detail = "";
      if (staged.code !== 0) {
        const commit = await run(
          "git",
          [
            "-C",
            cwd,
            "-c",
            "user.name=Ship Conductor",
            "-c",
            "user.email=ship@local",
            "commit",
            "-m",
            message,
          ],
          { timeoutMs: 60_000 },
        );
        if (commit.code !== 0) {
          throw new Error(`git commit не удался: ${commit.stderr || commit.stdout}`);
        }
        committed = true;
        detail = commit.stdout;
      }
      const head = await run("git", ["-C", cwd, "rev-parse", "HEAD"], {});
      return {
        committed,
        head: head.stdout.trim(),
        detail: clip(detail),
      };
    },

    async mergeBranch({ cwd, branch, message }) {
      const merge = await run(
        "git",
        [
          "-C",
          cwd,
          "-c",
          "user.name=Ship Conductor",
          "-c",
          "user.email=ship@local",
          "merge",
          "--no-ff",
          "--no-edit",
          "-m",
          message,
          branch,
        ],
        { timeoutMs: 120_000 },
      );
      if (merge.code === 0) {
        const head = await run("git", ["-C", cwd, "rev-parse", "HEAD"], {});
        return {
          merged: true,
          conflict: false,
          output: clip(`${merge.stdout}${merge.stderr}`),
          head: head.stdout.trim(),
        };
      }
      const conflicts = await run(
        "git",
        ["-C", cwd, "diff", "--name-only", "--diff-filter=U"],
        {},
      );
      const conflict = conflicts.stdout.trim() !== "";
      if (conflict) {
        await run("git", ["-C", cwd, "merge", "--abort"], {});
      }
      const head = await run("git", ["-C", cwd, "rev-parse", "HEAD"], {});
      return {
        merged: false,
        conflict,
        output: clip(`${merge.stdout}${merge.stderr}`),
        head: head.stdout.trim(),
      };
    },

    async diffNames({ cwd, baseRef, headRef }) {
      const result = await run(
        "git",
        ["-C", cwd, "diff", "--name-only", baseRef, headRef],
        { timeoutMs: 60_000 },
      );
      if (result.code !== 0) return { files: [] };
      return {
        files: result.stdout
          .split("\n")
          .map((line) => line.trim())
          .filter((line) => line !== ""),
      };
    },

    async diffStat({ cwd, baseRef, headRef }) {
      const result = await run(
        "git",
        ["-C", cwd, "diff", "--stat", baseRef, headRef],
        { timeoutMs: 60_000 },
      );
      return { text: clip(result.stdout || result.stderr) };
    },

    async revParse({ cwd, ref }) {
      const result = await run("git", ["-C", cwd, "rev-parse", ref], {});
      if (result.code !== 0) {
        throw new Error(`git rev-parse ${ref} не удался: ${result.stderr}`);
      }
      return { sha: result.stdout.trim() };
    },

    async worktreeStatus({ cwd }) {
      const head = await run("git", ["-C", cwd, "rev-parse", "HEAD"], {
        timeoutMs: 30_000,
      });
      if (head.code !== 0) {
        throw new Error(
          `git rev-parse HEAD не удался: ${head.stderr || head.stdout}`,
        );
      }
      const status = await run(
        "git",
        ["-C", cwd, "status", "--porcelain", "-z", "--no-renames", "--untracked-files=all"],
        { timeoutMs: 30_000 },
      );
      if (status.code !== 0) {
        throw new Error(
          `git status не удался: ${status.stderr || status.stdout}`,
        );
      }
      if(status.stdout && !status.stdout.endsWith("\0"))throw Error("Неполный список файлов рабочей копии");
      const lines = status.stdout
        .split("\0")
        .filter((line) => line !== "");
      return {
        head: head.stdout.trim(),
        dirty: lines.length > 0,
        files: lines.length,
        paths: lines.map(line=>line.slice(3)),
      };
    },

    async worktreeCheckout({ cwd, ref }) {
      const status = await run(
        "git",
        ["-C", cwd, "status", "--porcelain", "--untracked-files=all"],
        { timeoutMs: 30_000 },
      );
      if (status.code !== 0) {
        throw new Error(
          `git status не удался: ${status.stderr || status.stdout}`,
        );
      }
      if (status.stdout.trim() !== "") {
        throw new Error(
          "Нельзя обновить worktree: есть незакоммиченные изменения",
        );
      }
      const reset = await run("git", ["-C", cwd, "reset", "--hard", ref], {
        timeoutMs: 60_000,
      });
      if (reset.code !== 0) {
        throw new Error(
          `git reset --hard не удался: ${reset.stderr || reset.stdout}`,
        );
      }
      const head = await run("git", ["-C", cwd, "rev-parse", "HEAD"], {
        timeoutMs: 30_000,
      });
      if (head.code !== 0) {
        throw new Error(
          `git rev-parse HEAD не удался: ${head.stderr || head.stdout}`,
        );
      }
      return { head: head.stdout.trim() };
    },

    async archiveCodexSession(input) {
      const assertRemoved = async () => {
        await assertWorktreeAbsent(input.worktree);
        const trees = await run("git", ["-C",input.repoPath,"worktree","list","--porcelain","-z"], {timeoutMs:3000});
        if (trees.code !== 0 || !trees.stdout.endsWith("\0") ||
            trees.stdout.split("\0").includes("worktree " + input.worktree))
          throw Error("Git не подтвердил освобождение рабочей копии");
        const ref = await run("git", ["-C",input.repoPath,"show-ref","--verify","--hash","refs/heads/"+input.branch],
          {timeoutMs:3000});
        if (ref.code !== 0 || ref.stdout.trim() !== input.savedHead)
          throw Error("Сохранённая ветка чипа недоступна");
        return ref.stdout.trim();
      };
      return withLocalCodex(input.repoPath, call => archiveNativeCodex(input, call, {
        now:Date.now, assertRemoved,
        completedRollout:(path, archived)=>completedCodexRollout(path, archived, input),
        fingerprintHistory:path=>historyIdentity(path, Date.now(), input.completedAt, async file=>{
          const result = await run("/usr/sbin/lsof", ["-t","--",file], {timeoutMs:3000});
          return result.code === 1 && !result.timedOut && !result.missing && !result.stdout && !result.stderr;
        }),
      }));
    },

    async worktreeRemove({ repoPath, path }): Promise<{
      removed: boolean;
      freedMb: number;
      existed?: boolean;
      preservedCommit?: string;
      preservedFiles?: number;
    savedHead?: string;
      error?: string;
    }> {
      if (!(await pathExists(path))) {
        return { removed: true, freedMb: 0, existed: false };
      }
      let preservedCommit: string | undefined;
      let preservedFiles: number | undefined;
      const status = await run(
        "git",
        ["-C", path, "status", "--porcelain", "--untracked-files=all"],
        { timeoutMs: 30_000 },
      );
      if (status.code === 0 && status.stdout.trim() !== "") {
        preservedFiles = status.stdout
          .split("\n")
          .filter((line) => line.trim() !== "").length;
        const add = await run("git", ["-C", path, "add", "-A"], {
          timeoutMs: 60_000,
        });
        if (add.code !== 0) {
          return {
            removed: false,
            freedMb: 0,
            existed: true,
            error: `не удалось сохранить незакоммиченные изменения: ${add.stderr || add.stdout}`,
          };
        }
        const commit = await run(
          "git",
          [
            "-C",
            path,
            "-c",
            "user.name=Ship Conductor",
            "-c",
            "user.email=ship@local",
            "commit",
            "-m",
            "Ship: сохранить незакоммиченные изменения перед очисткой worktree",
            "--no-verify",
          ],
          { timeoutMs: 60_000 },
        );
        if (commit.code !== 0) {
          return {
            removed: false,
            freedMb: 0,
            existed: true,
            error: `не удалось закоммитить незакоммиченные изменения: ${commit.stderr || commit.stdout}`,
          };
        }
        const head = await run("git", ["-C", path, "rev-parse", "HEAD"], {
          timeoutMs: 30_000,
        });
        preservedCommit = head.stdout.trim() || undefined;
      }
      const cleanHead = status.code === 0 && !status.stdout.trim()
        ? (await run("git", ["-C", path, "rev-parse", "--verify", "HEAD"], {timeoutMs:3000})).stdout.trim()
        : preservedCommit;
      let freedMb = 0;
      const size = await run("du", ["-sk", path], { timeoutMs: 30_000 });
      if (size.code === 0) {
        const kb = Number(size.stdout.trim().split(/\s+/u)[0]);
        if (Number.isFinite(kb) && kb > 0) freedMb = Math.round(kb / 1024);
      }
      const remove = await run(
        "git",
        ["-C", repoPath, "worktree", "remove", "--force", path],
        { timeoutMs: 120_000 },
      );
      let error: string | undefined;
      if (remove.code !== 0) {
        error = (remove.stderr || remove.stdout).trim();
      }
      if (await pathExists(path)) {
        // Каталог мог быть не зарегистрирован как worktree (или git отказался
        // из-за блокировки); путь уже проверен сервером как каталог запуска.
        try {
          await rm(path, { recursive: true, force: true });
        } catch (cause) {
          error = cause instanceof Error ? cause.message : String(cause);
        }
      }
      await run("git", ["-C", repoPath, "worktree", "prune"], {
        timeoutMs: 30_000,
      });
      const gone = !(await pathExists(path));
      return {
        removed: gone,
        freedMb: gone ? freedMb : 0,
        existed: true,
        ...(gone && remove.code === 0 && status.code === 0 && cleanHead && /^[0-9a-f]{40}$/.test(cleanHead)
          ? {savedHead:cleanHead} : {}),
        ...(preservedCommit ? { preservedCommit } : {}),
        ...(preservedFiles !== undefined ? { preservedFiles } : {}),
        ...(gone && !error ? {} : { error: error ?? "каталог не удалён" }),
      };
    },

    async admissionCheck({ cwd }): Promise<{
      diskFreeGb: number | null;
      memoryAvailable: boolean;
      memoryError?: string;
      availableGb?: number;
      bookedGb?: number;
      budgetGb?: number;
      pressureLevel?: number;
      leaseHolders: string[];
    }> {
      let diskFreeGb: number | null = null;
      const df = await run("df", ["-Pk", cwd], { timeoutMs: 15_000 });
      if (df.code === 0) {
        const lines = df.stdout.trim().split("\n");
        const last = lines[lines.length - 1] ?? "";
        const columns = last.trim().split(/\s+/u);
        const availableKb = Number(columns[3]);
        if (Number.isFinite(availableKb) && availableKb >= 0) {
          diskFreeGb = availableKb / 1024 / 1024;
        }
      }
      const status = await run("mac-ram-lease", ["status", "--json"], {
        timeoutMs: 20_000,
      });
      if (status.missing) {
        return {
          diskFreeGb,
          memoryAvailable: false,
          memoryError: "mac-ram-lease не установлен",
          leaseHolders: [],
        };
      }
      if (status.code !== 0) {
        return {
          diskFreeGb,
          memoryAvailable: false,
          memoryError:
            status.stderr.trim() || `mac-ram-lease status: код ${status.code}`,
          leaseHolders: [],
        };
      }
      try {
        const parsed = JSON.parse(status.stdout) as Record<string, unknown>;
        const memory = (
          typeof parsed.memory === "object" && parsed.memory !== null
            ? parsed.memory
            : {}
        ) as Record<string, unknown>;
        const leases = Array.isArray(parsed.leases) ? parsed.leases : [];
        const leaseHolders = leases
          .map((lease) =>
            lease && typeof lease === "object"
              ? (lease as Record<string, unknown>).holder
              : null,
          )
          .filter((holder): holder is string => typeof holder === "string");
        const out: {
          diskFreeGb: number | null;
          memoryAvailable: boolean;
          memoryError?: string;
          availableGb?: number;
          bookedGb?: number;
          budgetGb?: number;
          pressureLevel?: number;
          leaseHolders: string[];
        } = { diskFreeGb, memoryAvailable: true, leaseHolders };
        if (typeof memory.available_gb === "number") out.availableGb = memory.available_gb;
        if (typeof parsed.booked_gb === "number") out.bookedGb = parsed.booked_gb;
        if (typeof parsed.budget_gb === "number") out.budgetGb = parsed.budget_gb;
        if (typeof memory.pressure_level === "number") {
          out.pressureLevel = memory.pressure_level;
        }
        return out;
      } catch {
        return {
          diskFreeGb,
          memoryAvailable: false,
          memoryError: "не удалось разобрать mac-ram-lease status --json",
          leaseHolders: [],
        };
      }
    },

    async memoryLease({ action, holder, sessions, heavy, note }): Promise<{
      grant: "granted" | "busy" | "missing" | "error";
      message: string;
    }> {
      if (action === "release") {
        const result = await run("mac-ram-lease", ["release", "--holder", holder], {
          timeoutMs: 60_000,
        });
        if (result.missing) {
          return { grant: "missing", message: "mac-ram-lease не установлен" };
        }
        return {
          grant: result.code === 0 ? "granted" : "error",
          message: clip(`${result.stdout}${result.stderr}`),
        };
      }
      const result = await run(
        "mac-ram-lease",
        [
          "acquire",
          "--holder",
          holder,
          "--sessions",
          String(sessions ?? 1),
          "--min-sessions",
          "2",
          ...(heavy ? ["--heavy", "1"] : []),
          "--note",
          note ?? holder,
        ],
        { timeoutMs: 60_000 },
      );
      if (result.missing) {
        return { grant: "missing", message: "mac-ram-lease не установлен" };
      }
      if (result.code === 0) {
        return { grant: "granted", message: clip(result.stdout) };
      }
      if (result.code === 75) {
        return { grant: "busy", message: clip(`${result.stdout}${result.stderr}`) };
      }
      return {
        grant: "error",
        message: clip(`${result.stdout}${result.stderr}`),
      };
    },
  },
});
