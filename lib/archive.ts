// Чистые правила архива завершённых Ship-запусков.
// Архив убирает рабочие копии (worktrees), чтобы завершённые запуски не
// занимали диск; ветка среза, досье, события и история в БД сохраняются.
import type { ChipRow, RunState } from "./types";

export function isTerminalRunStage(stage: string): boolean {
  return stage === "done" || stage === "stopped";
}

/** Все рабочие копии запуска: срез и worktree каждого чипа (без дублей). */
export function collectRunWorktrees(
  state: Pick<RunState, "slicePath"> &
    Partial<Pick<RunState, "slug" | "worktreesRoot" | "rootThreadId">>,
  chips: Array<Pick<ChipRow, "worktree">>,
): string[] {
  const paths = new Set<string>();
  if (state.slicePath.trim() !== "") paths.add(state.slicePath.trim());
  for (const chip of chips) {
    const path = chip.worktree?.trim();
    if (path) paths.add(path);
  }
  // Корневой поток команды создаётся до чипов и не попадает в таблицу chips:
  // его worktree лежит рядом со срезом как <slug>-root.
  if (state.rootThreadId && state.slug && state.worktreesRoot) {
    const root = state.worktreesRoot.replace(/\/+$/u, "");
    if (root !== "" && state.slug.trim() !== "") {
      paths.add(`${root}/${state.slug.trim()}-root`);
    }
  }
  return [...paths];
}

/** Путь можно удалять только внутри каталога worktreesRoot. */
export function worktreeAllowed(path: string, root: string): boolean {
  const normalizedRoot = root.replace(/\/+$/u, "");
  const normalizedPath = path.replace(/\/+$/u, "");
  if (normalizedRoot === "" || normalizedPath === "") return false;
  return (
    normalizedPath === normalizedRoot ||
    normalizedPath.startsWith(`${normalizedRoot}/`)
  );
}

/**
 * Пора ли архивировать запуск: только терминальный, без активных чипов,
 * ещё не в архиве и прошёл срок хранения (в часах).
 */
export function isArchiveCandidate(
  run: {
    stage: string;
    archivedAt?: number | null;
    finishedAt?: number | null;
    updatedAt: number;
    runningChips?: number;
  },
  now: number,
  afterHours: number,
): boolean {
  if (!isTerminalRunStage(run.stage)) return false;
  if (run.archivedAt != null) return false;
  if ((run.runningChips ?? 0) > 0) return false;
  if (!(afterHours >= 0)) return false;
  const endedAt = run.finishedAt ?? run.updatedAt;
  return now - endedAt >= afterHours * 60 * 60 * 1000;
}
