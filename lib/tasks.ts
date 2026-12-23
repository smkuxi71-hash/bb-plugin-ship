// Чистая логика задач Ship и Пульта: приоритеты и очередь, связка запуска
// со статусом задачи, разбор вывода `bd list` и `mac-ram-lease status`,
// экранирование для shell. Никакой БД и runtime — данные на входе, результат на выходе.
import type { TaskRow, TaskStatus } from "./store";
import type { MemoryState } from "./view";

// Строка открытой задачи из `bd list --status open --json` после нормализации.
export type BdTaskRow = {
  bdId: string;
  title: string;
  description: string;
  priority: number;
};

const PRIORITY_RANK: Record<string, number> = { P0: 0, P1: 1, P2: 2, P3: 3, P4: 4 };

/** P0 → 0 … P4 → 4; неизвестный приоритет → 2 (как P2). */
export function priorityRank(priority: string): number {
  return PRIORITY_RANK[priority] ?? 2;
}

/** Приоритет из BD (число 0–4 или строка «P0»–«P4») → число 0–4; неизвестное → 2. */
export function bdPriorityToNumber(priority: string | number | null | undefined): number {
  if (typeof priority === "number") {
    return Number.isInteger(priority) && priority >= 0 && priority <= 4
      ? priority
      : 2;
  }
  if (typeof priority === "string") {
    const normalized = priority.trim().toUpperCase();
    if (/^P[0-4]$/.test(normalized)) return Number(normalized[1]);
    if (/^[0-4]$/.test(normalized)) return Number(normalized);
  }
  return 2;
}

/** Только queued-задачи: по возрастанию приоритета, затем по времени создания. */
export function sortQueued(tasks: TaskRow[]): TaskRow[] {
  return tasks
    .filter((task) => task.status === "queued")
    .sort(
      (a, b) =>
        priorityRank(a.priority) - priorityRank(b.priority) ||
        a.createdAt - b.createdAt,
    );
}

/** Первая задача для запуска или null, если очередь пуста. */
export function pickNextTask(tasks: TaskRow[]): TaskRow | null {
  return sortQueued(tasks)[0] ?? null;
}

export type QueueDecision = {
  next: TaskRow | null;
  reason: string;
  waitReason: string | null;
  skipped: Array<{ taskId: string; title: string; reason: string }>;
};

/**
 * Объяснение выбора следующей задачи (как автопорядок Herdr): почему эта
 * карточка, что мешает запуску сейчас и почему остальные ждут.
 */
export function explainNextTask(
  tasks: TaskRow[],
  context: {
    paused?: boolean;
    holdActive?: boolean;
    activeCount?: number;
    maxActiveRuns?: number;
  } = {},
): QueueDecision {
  const queued = sortQueued(tasks);
  const next = queued[0] ?? null;
  const waitReason = context.paused
    ? "Очередь Ship на паузе"
    : context.holdActive
      ? "Действует общая пауза (hold)"
      : (context.maxActiveRuns ?? 0) > 0 &&
          (context.activeCount ?? 0) >= (context.maxActiveRuns ?? 0)
        ? `Занят лимит одновременных запусков (${context.maxActiveRuns})`
        : null;
  const reason =
    waitReason !== null
      ? waitReason
      : next === null
        ? "Очередь пуста"
        : `Приоритет ${next.priority}, раньше создана${next.bdId ? `, BD ${next.bdId}` : ""}`;
  return {
    next,
    reason,
    waitReason,
    skipped: queued.slice(1).map((task) => ({
      taskId: task.id,
      title: task.title,
      reason: `ниже приоритетом или создана позже (${task.priority})`,
    })),
  };
}

/** Стадия Ship-запуска → статус связанной задачи. */
export function mapRunToTaskStatus(run: {
  stage: string;
  pendingGates?: number;
}): TaskStatus {
  if (run.stage === "done") return "done";
  if (run.stage === "stopped") return "stopped";
  if (run.stage === "blocked" || (run.pendingGates ?? 0) > 0) {
    return "waiting_gate";
  }
  return "running";
}

/** Разбор JSON из `bd list --status open --json`; пустой или битый вывод → []. */
export function parseBdList(stdout: string): BdTaskRow[] {
  const trimmed = stdout.trim();
  if (!trimmed) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) return [];
  const rows: BdTaskRow[] = [];
  for (const item of parsed) {
    if (typeof item !== "object" || item === null) continue;
    const record = item as Record<string, unknown>;
    const bdId = typeof record.id === "string" ? record.id.trim() : "";
    if (!bdId) continue;
    rows.push({
      bdId,
      title: record.title == null ? "" : String(record.title),
      description:
        typeof record.description === "string" ? record.description : "",
      priority: bdPriorityToNumber(record.priority as string | number),
    });
  }
  return rows;
}

/** Только те строки BD, для которых в проекте ещё нет задачи с таким bd_id. */
export function dedupeBdTasks(
  existingTasks: TaskRow[],
  bdRows: BdTaskRow[],
  projectId: string,
): BdTaskRow[] {
  const knownBdIds = new Set(
    existingTasks
      .filter((task) => task.projectId === projectId && task.bdId)
      .map((task) => task.bdId as string),
  );
  return bdRows.filter((row) => !knownBdIds.has(row.bdId));
}

/** Безопасное одинарное экранирование значения для shell. */
export function shellQuote(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`;
}

type MemoryLeaseRaw = Record<string, unknown>;

function toLease(lease: MemoryLeaseRaw): {
  holder: string;
  gb: number;
  note?: string;
} {
  const gbRaw = typeof lease.gb === "number" ? lease.gb : Number(lease.gb ?? 0);
  return {
    holder: lease.holder == null ? "" : String(lease.holder),
    gb: Number.isFinite(gbRaw) ? gbRaw : 0,
    ...(typeof lease.note === "string" && lease.note ? { note: lease.note } : {}),
  };
}

/**
 * Разбор JSON из `mac-ram-lease status --json` в состояние памяти для Пульта.
 * Пустой или битый вывод → { available: false, error }.
 */
export function parseMemoryLeaseStatus(stdout: string): MemoryState {
  const unavailable = (error: string): MemoryState => ({
    available: false,
    error,
    leases: [],
  });
  const trimmed = stdout.trim();
  if (!trimmed) {
    return unavailable("mac-ram-lease status не вернул вывод");
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return unavailable("не удалось разобрать вывод mac-ram-lease status");
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return unavailable("неожиданный формат вывода mac-ram-lease status");
  }
  const record = parsed as Record<string, unknown>;
  const memory = (
    typeof record.memory === "object" && record.memory !== null && !Array.isArray(record.memory)
      ? record.memory
      : {}
  ) as Record<string, unknown>;
  const leases = Array.isArray(record.leases)
    ? record.leases
        .filter(
          (lease): lease is MemoryLeaseRaw =>
            typeof lease === "object" && lease !== null,
        )
        .map(toLease)
    : [];
  const state: MemoryState = { available: true, leases };
  if (typeof record.budget_gb === "number") state.budgetGb = record.budget_gb;
  if (typeof record.booked_gb === "number") state.bookedGb = record.booked_gb;
  if (typeof memory.available_gb === "number") {
    state.availableGb = memory.available_gb;
  }
  if (typeof memory.total_gb === "number") state.totalGb = memory.total_gb;
  if (typeof memory.pressure_level === "number") {
    state.pressureLevel = memory.pressure_level;
  }
  if (typeof memory.disk_free_gb === "number") {
    state.diskFreeGb = memory.disk_free_gb;
  }
  return state;
}
