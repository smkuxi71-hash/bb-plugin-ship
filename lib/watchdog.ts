// Сторож Ship: дешёвый периодический супервайзер процесса.
// Детерминированная часть собирает компактную сводку и замечает простой,
// повторы и ожидания; LLM вызывается только на короткую сводку (свежий
// скрытый поток), возвращает строгий JSON и может только безопасно помочь
// (kick/cleanup/free_space/archive_done/notify_root), не трогая гейты владельца.
import { z } from "zod";
import { extractJsonBlock } from "./engine";

export const watchdogActionTypes = [
  "notify_root",
  "kick",
  "cleanup",
  "free_space",
  "archive_done",
] as const;

export const watchdogSignalSchema = z.object({
  kind: z.enum([
    "stalled",
    "repeated_failures",
    "waiting_owner",
    "waiting_resource",
    "error",
    "provider_issue",
    "queue_blocked",
  ]),
  runId: z.string().nullable().optional(),
  reason: z.string(),
  severity: z.enum(["info", "warn", "critical"]),
});
export type WatchdogSignal = z.infer<typeof watchdogSignalSchema>;

export const supervisorActionSchema = z.object({
  type: z.enum(watchdogActionTypes),
  runId: z.string().optional(),
  comment: z.string().max(1000).optional(),
});

export const supervisorRunSchema = z.object({
  runId: z.string(),
  state: z.enum(["ok", "risk", "stuck"]),
  note: z.string().max(600).default(""),
});

export const supervisorVerdictSchema = z.object({
  status: z.enum(["ok", "attention", "stuck"]),
  summary: z.string().trim().min(1).max(1200),
  runs: z.array(supervisorRunSchema).max(30).default([]),
  processNote: z.string().max(1200).nullable().optional(),
  actions: z.array(supervisorActionSchema).max(8).default([]),
});
export type SupervisorVerdict = z.infer<typeof supervisorVerdictSchema>;

export const watchdogStateSchema = z.object({
  at: z.number(),
  outcome: z.enum(["idle", "ok", "attention", "stuck", "error", "disabled"]),
  summary: z.string().default(""),
  processNote: z.string().nullable().optional(),
  signals: z.array(watchdogSignalSchema).default([]),
  runs: z.array(supervisorRunSchema).default([]),
  actionsApplied: z.array(z.string()).default([]),
  threadId: z.string().nullable().optional(),
  durationMs: z.number().optional(),
  nextCheckAt: z.number().nullable().optional(),
  signature: z.string().optional(),
});
export type WatchdogState = z.infer<typeof watchdogStateSchema>;

export type WatchdogRunFacts = {
  id: string;
  slug: string;
  title: string;
  projectId: string;
  stage: string;
  waitReason: string | null;
  error: string | null;
  updatedAt: number;
  lastEventAt: number | null;
  lastEventType: string | null;
  recentEventTypes: string[];
  chipActivityAt: number | null;
  activeChips: Array<{
    id: string;
    purpose: string;
    partId: string | null;
    status: string;
    updatedAt: number;
    threadUpdatedAt?: number | null;
    issue?: string | null;
    contextUsed?: number | null;
    contextWindow?: number | null;
  }>;
  pendingGates: Array<{
    id: string;
    kind: string;
    createdAt: number;
  }>;
  parts: Array<{ id: string; status: string; attempts: number }>;
  planReviewAttempts: number;
  failureEventsRecent: number;
  taskExcerpt: string;
  verifyCommands: string[];
};

export type WatchdogSnapshot = {
  generatedAt: number;
  runs: WatchdogRunFacts[];
  queue: {
    paused: boolean;
    holdActive: boolean;
    activeCount: number;
    maxActiveRuns: number;
    queuedCount: number;
    waitReason: string | null;
    nextTaskTitle: string | null;
  };
  disk: { freeGb: number | null; minFreeGb: number; ok: boolean };
  memory: {
    available: boolean;
    availableGb: number | null;
    bookedGb: number | null;
    budgetGb: number | null;
    leaseHolders: string[];
  };
  signals: WatchdogSignal[];
};

export type WatchdogSignalInput = {
  now: number;
  stallMs: number;
  gateWaitMs: number;
  runs: WatchdogRunFacts[];
  queue: WatchdogSnapshot["queue"];
  disk: WatchdogSnapshot["disk"];
  memory: WatchdogSnapshot["memory"];
};

function minutes(ms: number): string {
  return `${Math.max(0, Math.round(ms / 60_000))} мин`;
}

export function detectWatchdogSignals(
  input: WatchdogSignalInput,
): WatchdogSignal[] {
  const signals: WatchdogSignal[] = [];
  const { now, stallMs, gateWaitMs } = input;
  for (const run of input.runs) {
    for (const chip of run.activeChips) {
      const label = `Чип ${chip.purpose}${chip.partId ? ` (${chip.partId})` : ""}`;
      if (chip.issue) {
        signals.push({
          kind: "provider_issue",
          runId: run.id,
          severity: /limit|quota|error|failed|переполн|лимит/iu.test(chip.issue)
            ? "critical"
            : "warn",
          reason: `${label}: ${chip.issue}`,
        });
      }
      if (
        typeof chip.contextUsed === "number" &&
        typeof chip.contextWindow === "number" &&
        chip.contextWindow > 0 &&
        chip.contextUsed / chip.contextWindow >= 0.9
      ) {
        signals.push({
          kind: "provider_issue",
          runId: run.id,
          severity: "critical",
          reason: `${label}: контекст ${Math.round(chip.contextUsed / 1000)} тыс. из ${Math.round(chip.contextWindow / 1000)} тыс. токенов — близко к лимиту окна`,
        });
      }
    }
    if (run.pendingGates.length > 0) {
      for (const gate of run.pendingGates) {
        const age = now - gate.createdAt;
        signals.push({
          kind: "waiting_owner",
          runId: run.id,
          severity: age >= gateWaitMs ? "warn" : "info",
          reason: `Гейт ${gate.kind} ждёт решения владельца ${minutes(age)}`,
        });
      }
    }
    if (run.error && run.error.trim() !== "") {
      signals.push({
        kind: "error",
        runId: run.id,
        severity: "warn",
        reason: `Ошибка запуска: ${run.error.trim().slice(0, 240)}`,
      });
    }
    const maxAttempts = run.parts.reduce(
      (max, part) => Math.max(max, part.attempts),
      0,
    );
    const planStage =
      run.stage === "plan" ||
      run.stage === "plan_review" ||
      run.stage === "plan_gate";
    const planRetries = planStage ? run.planReviewAttempts : 0;
    if (run.failureEventsRecent >= 3 || maxAttempts >= 2 || planRetries >= 2) {
      signals.push({
        kind: "repeated_failures",
        runId: run.id,
        severity: "warn",
        reason: `Повторные возвраты/сбои: неудач за окно ${run.failureEventsRecent}, попыток части ${maxAttempts}${planRetries > 0 ? `, ревью плана ${planRetries}` : ""}`,
      });
    }
    if (run.waitReason && /диск|брон|памят|hold|пауз/iu.test(run.waitReason)) {
      signals.push({
        kind: "waiting_resource",
        runId: run.id,
        severity: "warn",
        reason: `Ожидание ресурса: ${run.waitReason}`,
      });
    }
    const chipTimes = run.activeChips.flatMap((chip) => [
      chip.updatedAt,
      chip.threadUpdatedAt ?? 0,
    ]);
    const progressAt = Math.max(
      run.lastEventAt ?? 0,
      run.chipActivityAt ?? 0,
      ...chipTimes,
    );
    const age = progressAt > 0 ? now - progressAt : now - run.updatedAt;
    const onlyOwnerGate =
      run.pendingGates.length > 0 &&
      run.activeChips.length === 0 &&
      !run.waitReason?.includes("дирижёр");
    if (age >= stallMs && !onlyOwnerGate) {
      signals.push({
        kind: "stalled",
        runId: run.id,
        severity: "critical",
        reason: `Нет прогресса ${minutes(age)} на этапе ${run.stage}${run.waitReason ? ` (${run.waitReason})` : ""}`,
      });
    }
  }
  if (input.queue.queuedCount > 0 && input.queue.waitReason) {
    signals.push({
      kind: "queue_blocked",
      severity: "warn",
      reason: `Очередь ждёт (${input.queue.queuedCount} задач): ${input.queue.waitReason}`,
    });
  }
  return signals;
}

export function watchdogSignature(signals: WatchdogSignal[]): string {
  return signals
    .map((signal) => `${signal.kind}:${signal.runId ?? "-"}`)
    .sort()
    .join("|");
}

export function hasCriticalSignal(signals: WatchdogSignal[]): boolean {
  return signals.some((signal) => signal.severity === "critical");
}

export function buildWatchdogSnapshot(input: WatchdogSignalInput): WatchdogSnapshot {
  return {
    generatedAt: input.now,
    runs: input.runs,
    queue: input.queue,
    disk: input.disk,
    memory: input.memory,
    signals: detectWatchdogSignals(input),
  };
}

export function supervisorPrompt(snapshot: WatchdogSnapshot): string {
  const compact = {
    generatedAt: snapshot.generatedAt,
    signals: snapshot.signals,
    disk: snapshot.disk,
    memory: snapshot.memory,
    queue: snapshot.queue,
    runs: snapshot.runs.map((run) => ({
      id: run.id,
      slug: run.slug,
      title: run.title.slice(0, 140),
      stage: run.stage,
      waitReason: run.waitReason,
      error: run.error,
      ageSec: Math.round((snapshot.generatedAt - (run.lastEventAt ?? run.updatedAt)) / 1000),
      lastEventType: run.lastEventType,
      recentEventTypes: run.recentEventTypes.slice(-8),
      activeChips: run.activeChips.map((chip) => ({
        id: chip.id,
        purpose: chip.purpose,
        partId: chip.partId,
        status: chip.status,
        ageSec: Math.round((snapshot.generatedAt - chip.updatedAt) / 1000),
        threadAgeSec: chip.threadUpdatedAt
          ? Math.round((snapshot.generatedAt - chip.threadUpdatedAt) / 1000)
          : null,
        issue: chip.issue ?? null,
        contextUsed: chip.contextUsed ?? null,
        contextWindow: chip.contextWindow ?? null,
      })),
      pendingGates: run.pendingGates.map((gate) => ({
        kind: gate.kind,
        ageSec: Math.round((snapshot.generatedAt - gate.createdAt) / 1000),
      })),
      parts: run.parts.map((part) => `${part.id}:${part.status}${part.attempts > 0 ? `(${part.attempts})` : ""}`),
      planReviewAttempts:
        run.stage === "plan" ||
        run.stage === "plan_review" ||
        run.stage === "plan_gate"
          ? run.planReviewAttempts
          : 0,
      failureEventsRecent: run.failureEventsRecent,
      taskExcerpt: run.taskExcerpt.slice(0, 500),
      verifyCommands: run.verifyCommands.slice(0, 6),
    })),
  };
  return [
    "Ты — дежурный супервайзер Ship (технический директор процесса).",
    "Проверь компактную сводку активных запусков: идёт ли работа, нет ли застоя, бессмысленных циклов, скрытых ошибок, проблем с ресурсами или процессом.",
    "Ничего не меняй в файлах, не запускай команды, не одобряй гейты владельца и не выдумывай факты.",
    "Можно предложить только безопасные действия: notify_root (короткое уведомление корневому дирижёру запуска), kick (разбудить движок), cleanup (убрать отработавшие worktrees), free_space (освободить диск/архив/брони), archive_done (архивировать завершённые).",
    "Верни ТОЛЬКО один JSON-блок ```json ... ``` без текста вокруг:",
    '{"status":"ok|attention|stuck","summary":"1-2 предложения о состоянии","runs":[{"runId":"ship-...","state":"ok|risk|stuck","note":"кратко"}],"processNote":"что улучшить в процессе (необязательно, до 300 символов)","actions":[{"type":"notify_root|kick|cleanup|free_space|archive_done","runId":"ship-...","comment":"почему"}]}',
    "Если всё идёт штатно — status ok, actions пустой. Не предлагай остановку запуска и не вмешивайся без реальной причины.",
    "signals — уже отфильтрованные детерминированные сигналы; старые возвраты плана после выхода в волну и служебные уведомления сторожа не считай циклом. Смотри на текущие активные чипы и свежие события.",
    "Сводка:",
    "```json",
    JSON.stringify(compact),
    "```",
  ].join("\n");
}

export function parseSupervisorVerdict(text: string): SupervisorVerdict | null {
  const block = extractJsonBlock(text);
  if (block === null || typeof block !== "object") return null;
  const parsed = supervisorVerdictSchema.safeParse(block);
  return parsed.success ? parsed.data : null;
}

export function watchdogStateText(state: WatchdogState | null): string {
  if (state === null) return "Сторож: проверок ещё не было";
  const when = new Date(state.at).toLocaleString("ru-RU");
  const lines = [
    `Сторож: ${state.outcome} · ${when}${state.durationMs ? ` · ${Math.round(state.durationMs / 1000)} с` : ""}`,
  ];
  if (state.summary) lines.push(state.summary);
  if (state.processNote) lines.push(`Процесс: ${state.processNote}`);
  for (const signal of state.signals) {
    lines.push(`- [${signal.severity}] ${signal.reason}`);
  }
  for (const run of state.runs) {
    if (run.note) lines.push(`- ${run.runId} ${run.state}: ${run.note}`);
  }
  if (state.actionsApplied.length > 0) {
    lines.push(`Действия: ${state.actionsApplied.join(", ")}`);
  }
  return lines.join("\n");
}
